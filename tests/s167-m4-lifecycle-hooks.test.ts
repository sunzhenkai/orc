import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { runCliEntrypoint } from '../src/cli/bin.js';
import {
  LIFECYCLE_HOOK_EVENTS,
  redactLifecycleHookPayload,
  type LifecycleHookEventPayload,
} from '../src/domain/lifecycle-hooks.js';
import { resolveSettingCommand } from '../src/domain/setting-command.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openServers: Array<http.Server | https.Server> = [];
const openIpcServers: OrcIpcServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackApp(app: OrcApp): OrcApp {
  openApps.push(app);
  return app;
}

async function listenHttp(
  handler: http.RequestListener,
): Promise<{ readonly server: http.Server; readonly url: string; readonly port: number }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP server');
  return { server, url: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

async function generateEphemeralTlsCerts(dir: string): Promise<{
  readonly caCertPath: string;
  readonly serverKeyPem: string;
  readonly serverCertPem: string;
}> {
  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.crt');
  const srvKey = path.join(dir, 'server.key');
  const srvCsr = path.join(dir, 'server.csr');
  const srvCert = path.join(dir, 'server.crt');
  const extFile = path.join(dir, 'server.ext');

  await fs.writeFile(
    extFile,
    [
      'authorityKeyIdentifier=keyid,issuer',
      'basicConstraints=CA:FALSE',
      'keyUsage = digitalSignature, keyEncipherment',
      'subjectAltName = @alt_names',
      '[alt_names]',
      'IP.1 = 127.0.0.1',
      'DNS.1 = localhost',
    ].join('\n'),
    'utf8',
  );

  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '1', '-subj', '/CN=Orc Hook Test CA'],
    { stdio: 'ignore' },
  );
  execFileSync(
    'openssl',
    ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1'],
    { stdio: 'ignore' },
  );
  execFileSync(
    'openssl',
    ['x509', '-req', '-in', srvCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-days', '1', '-extfile', extFile],
    { stdio: 'ignore' },
  );

  return {
    caCertPath: caCert,
    serverKeyPem: await fs.readFile(srvKey, 'utf8'),
    serverCertPem: await fs.readFile(srvCert, 'utf8'),
  };
}

afterEach(async () => {
  while (openIpcServers.length > 0) {
    const ipc = openIpcServers.pop()!;
    await ipc.close().catch(() => {});
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    await app.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  process.exitCode = 0;
  vi.restoreAllMocks();
});

describe('ADR 0023 M4 — Declarative Lifecycle Hooks (Webhook & Exec)', () => {
  it('dispatches all 4 lifecycle events with 0 LLM tokens and redacted payloads across Webhook and Exec transports', async () => {
    const dir = await makeTempDir('orc-m4-all4-');
    const execOutFile = path.join(dir, 'exec-events.jsonl');
    const execScript = path.join(dir, 'capture-hook.mjs');
    await fs.writeFile(
      execScript,
      `
import fs from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(execOutFile)}, input.trim() + '\\n', 'utf8');
});
`,
      'utf8',
    );

    const receivedWebhooks: Array<{
      readonly headers: http.IncomingHttpHeaders;
      readonly body: LifecycleHookEventPayload;
    }> = [];

    const webhookSrv = await listenHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as LifecycleHookEventPayload;
        receivedWebhooks.push({ headers: { ...req.headers }, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const bridge = new FakeBridge(async () => ({
      text: 'Completed work with token ghp_1234567890abcdefghijklmno',
    }));

    const app = trackApp(createOrcApp({ orcHome: dir, bridge }));
    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      apiKey: 'test-key',
    });
    app.agents.setDefaultHarnessKind('native');
    app.secrets.set('hook:notify:token', 'hook-push-token-123');

    app.lifecycleHooks.upsertHook({
      id: 'wh_all',
      transport: 'webhook',
      events: [...LIFECYCLE_HOOK_EVENTS],
      url: `${webhookSrv.url}/notify`,
      secretRef: 'hook:notify:token',
    });
    app.lifecycleHooks.upsertHook({
      id: 'exec_all',
      transport: 'exec',
      events: [...LIFECYCLE_HOOK_EVENTS],
      command: process.execPath,
      args: [execScript],
    });

    // 1, 2, 3: Running a WorkSession turn triggers session.waiting, handoff.created, and session.finished
    const handle = app.workSessionRunner.dispatchTurn({
      input: 'Check status',
      cwd: dir,
      useWorktree: false,
    });
    const fin = await handle.promise;
    expect(fin.error).toBeUndefined();
    expect(fin.outcome).toBe('completed');
    expect(fin.handoff).toBeDefined();

    // 4: permission.waiting emitted via OrcIpcServer + deduped by requestId
    const domain = app.domains.getActive();
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: () => ({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: handle.session.transcriptSessionId,
        workSessionId: handle.session.id,
        sessionCode: handle.session.code,
        cwd: dir,
        permissionMode: 'ask',
      }),
      onAskPermission: () => async () => 'deny',
      onPermissionWaiting: (permReq, inferredKind, scope) => {
        app.lifecycleHooks.notifyPermissionWaiting({
          requestId: permReq.requestId,
          toolName: permReq.toolName,
          inferredKind,
          ...(permReq.title ? { title: permReq.title } : {}),
          domainSlug: domain.slug,
          ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
        });
      },
    });
    openIpcServers.push(ipc);
    const ipcUrl = await ipc.start();
    await fetch(`${ipcUrl}/tools/call`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ipc.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'orc_exec_command',
        arguments: { command: '$agent reset' },
      }),
    });

    await app.lifecycleHooks.drain();

    const webhookEvents = new Set(receivedWebhooks.map((r) => r.body.event));
    expect([...webhookEvents].sort()).toEqual([...LIFECYCLE_HOOK_EVENTS].sort());

    // Verify SecretStore auth header was injected on webhook
    expect(receivedWebhooks[0]?.headers['authorization']).toBe('Bearer hook-push-token-123');

    // Verify secrets in summary/payload were scrubbed
    const serializedWebhooks = JSON.stringify(receivedWebhooks.map((r) => r.body));
    expect(serializedWebhooks).not.toContain('ghp_1234567890abcdefghijklmno');

    // Verify Exec hook received all 4 events on stdin
    const execLines = (await fs.readFile(execOutFile, 'utf8')).trim().split('\n');
    const execEvents = new Set(
      execLines.map((line) => (JSON.parse(line) as LifecycleHookEventPayload).event),
    );
    expect(execEvents.has('session.waiting')).toBe(true);
    expect(execEvents.has('handoff.created')).toBe(true);
    expect(execEvents.has('session.finished')).toBe(true);
    expect(execEvents.has('permission.waiting')).toBe(true);

    // Explicit redaction check on metadata & text
    const redacted = redactLifecycleHookPayload({
      event: 'session.finished',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
      metadata: { apiKey: 'plain-key', nested: { token: 'secret-tok', safe: 'ok' } },
    });
    expect(redacted.summary).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect((redacted.metadata as Record<string, unknown>)['apiKey']).toBe('<redacted>');
    expect(((redacted.metadata as Record<string, Record<string, unknown>>)['nested'])?.['token']).toBe('<redacted>');
    expect(((redacted.metadata as Record<string, Record<string, unknown>>)['nested'])?.['safe']).toBe('ok');
  });

  it('isolates hung/failing Webhook and Exec hooks with strict per-hook timeouts without blocking callers', async () => {
    const dir = await makeTempDir('orc-m4-timeout-');
    const hungSrv = await listenHttp((_req, _res) => {
      // Intentionally never respond
    });
    const sleepScript = path.join(dir, 'slow-hook.mjs');
    await fs.writeFile(sleepScript, 'setTimeout(() => {}, 10_000);\n', 'utf8');

    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.lifecycleHooks.upsertHook({
      id: 'hung_webhook',
      transport: 'webhook',
      events: ['session.finished'],
      url: `${hungSrv.url}/hang`,
      timeoutMs: 200,
    });
    app.lifecycleHooks.upsertHook({
      id: 'hung_exec',
      transport: 'exec',
      events: ['session.finished'],
      command: process.execPath,
      args: [sleepScript],
      timeoutMs: 200,
    });

    const started = Date.now();
    const results = await app.lifecycleHooks.dispatchAndWait({
      event: 'session.finished',
      occurredAt: new Date().toISOString(),
      sessionCode: 'S-1',
    });
    const elapsed = Date.now() - started;

    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.timedOut).toBe(true);
    }
    expect(elapsed).toBeLessThan(3_000);
  });

  it('enforces custom Root CA PEM merging (rejectUnauthorized:true) and strips Authorization on cross-origin redirects', async () => {
    const dir = await makeTempDir('orc-m4-tls-redir-');
    const certs = await generateEphemeralTlsCerts(dir);

    const httpsSrv = https.createServer(
      { key: certs.serverKeyPem, cert: certs.serverCertPem },
      (req, res) => {
        if (req.headers['authorization'] !== 'Bearer tls-hook-secret') {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200);
        res.end('ok');
      },
    );
    openServers.push(httpsSrv);
    await new Promise<void>((resolve) => httpsSrv.listen(0, '127.0.0.1', () => resolve()));
    const httpsAddr = httpsSrv.address();
    if (!httpsAddr || typeof httpsAddr === 'string') throw new Error('bind failed');
    const httpsUrl = `https://127.0.0.1:${httpsAddr.port}/hook`;

    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.secrets.set('hook:tls:token', 'tls-hook-secret');

    // Without CA -> rejected by TLS verification
    app.lifecycleHooks.upsertHook({
      id: 'https_no_ca',
      transport: 'webhook',
      events: ['handoff.created'],
      url: httpsUrl,
      secretRef: 'hook:tls:token',
    });
    const noCaRes = await app.lifecycleHooks.testHook('https_no_ca');
    expect(noCaRes.ok).toBe(false);
    expect(noCaRes.error ?? '').toMatch(/self-signed|unable to verify|certificate/i);

    // With custom Root CA PEM -> succeeds
    app.lifecycleHooks.upsertHook({
      id: 'https_with_ca',
      transport: 'webhook',
      events: ['handoff.created'],
      url: httpsUrl,
      secretRef: 'hook:tls:token',
      caCertPath: certs.caCertPath,
    });
    const withCaRes = await app.lifecycleHooks.testHook('https_with_ca');
    expect(withCaRes.ok).toBe(true);
    expect(withCaRes.statusCode).toBe(200);

    // Cross-origin redirect strips Authorization & X-Api-Key
    const targetHeaders: http.IncomingHttpHeaders[] = [];
    const targetSrv = await listenHttp((req, res) => {
      targetHeaders.push({ ...req.headers });
      res.writeHead(200);
      res.end('ok');
    });
    const originSrv = await listenHttp((_req, res) => {
      res.writeHead(307, { Location: `${targetSrv.url}/landed` });
      res.end();
    });

    app.lifecycleHooks.upsertHook({
      id: 'redir_hook',
      transport: 'webhook',
      events: ['handoff.created'],
      url: `${originSrv.url}/start`,
      secretRef: 'hook:tls:token',
      headers: { 'X-Api-Key': 'raw-secret', 'X-Safe': 'kept' },
    });
    const redirRes = await app.lifecycleHooks.testHook('redir_hook');
    expect(redirRes.ok).toBe(true);
    expect(targetHeaders[0]?.['authorization']).toBeUndefined();
    expect(targetHeaders[0]?.['x-api-key']).toBeUndefined();
    expect(targetHeaders[0]?.['x-safe']).toBe('kept');
  });

  it('supports orc hook CLI (list|add|enable|disable|test|remove) and $setting hook resolution', async () => {
    const dir = await makeTempDir('orc-m4-cli-');
    const srv = await listenHttp((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });

    expect(resolveSettingCommand('hook list')).toEqual({
      kind: 'delegate',
      subcommand: 'hook',
      targetCommand: 'hook',
      targetRest: 'list',
    });

    const runCli = async (
      args: readonly string[],
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
      let stdout = '';
      let stderr = '';
      const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdout += String(chunk);
        return true;
      });
      const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderr += String(chunk);
        return true;
      });
      process.exitCode = 0;
      try {
        await runCliEntrypoint(['node', 'orc', ...args], () => createOrcApp({ orcHome: dir }));
        return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
      }
    };

    const addRes = await runCli([
      'hook',
      'add',
      'alerts',
      '--transport',
      'webhook',
      '--event',
      'handoff.created,session.finished',
      '--url',
      `${srv.url}/alert`,
      '--global',
      '-y',
      '--json',
    ]);
    expect(addRes.exitCode).toBe(0);
    expect(JSON.parse(addRes.stdout)).toMatchObject({ id: 'alerts', enabled: true });

    const disableRes = await runCli(['hook', 'disable', 'alerts', '-y', '--json']);
    expect(disableRes.exitCode).toBe(0);
    expect(JSON.parse(disableRes.stdout)).toMatchObject({ id: 'alerts', enabled: false });

    const enableRes = await runCli(['hook', 'enable', 'alerts', '-y', '--json']);
    expect(enableRes.exitCode).toBe(0);
    expect(JSON.parse(enableRes.stdout)).toMatchObject({ id: 'alerts', enabled: true });

    const testRes = await runCli(['hook', 'test', 'alerts', '--json']);
    expect(testRes.exitCode).toBe(0);
    expect(JSON.parse(testRes.stdout)).toMatchObject({ hookId: 'alerts', ok: true, statusCode: 200 });

    const listRes = await runCli(['hook', 'list', '--json']);
    expect(listRes.exitCode).toBe(0);
    expect((JSON.parse(listRes.stdout) as { hooks: unknown[] }).hooks).toHaveLength(1);

    const rmRes = await runCli(['hook', 'remove', 'alerts', '-y', '--json']);
    expect(rmRes.exitCode).toBe(0);
    expect(JSON.parse(rmRes.stdout)).toEqual({ id: 'alerts', removed: true });
  });

  it('fails closed for domain-scoped lifecycle hooks when event.domainSlug is omitted', async () => {
    const dir = await makeTempDir('orc-m4-domain-failclosed-');
    const receivedIds: string[] = [];
    const srv = await listenHttp((req, res) => {
      const hookId = typeof req.headers['x-orc-hook-id'] === 'string' ? req.headers['x-orc-hook-id'] : '';
      receivedIds.push(hookId);
      res.writeHead(200);
      res.end('ok');
    });

    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.lifecycleHooks.upsertHook({
      id: 'work_only',
      transport: 'webhook',
      events: ['session.waiting'],
      domains: ['work'],
      url: `${srv.url}/work`,
    });
    app.lifecycleHooks.upsertHook({
      id: 'global_hook',
      transport: 'webhook',
      events: ['session.waiting'],
      url: `${srv.url}/global`,
    });

    // Event without domainSlug MUST NOT trigger domain-scoped 'work_only', only 'global_hook'
    const resWithoutDomain = await app.lifecycleHooks.dispatchAndWait({
      event: 'session.waiting',
      occurredAt: new Date().toISOString(),
      headline: 'No domain attached',
    });
    expect(resWithoutDomain.map((r) => r.hookId)).toEqual(['global_hook']);
    expect(receivedIds).toEqual(['global_hook']);

    // Event with matching domainSlug triggers both
    const resWithWork = await app.lifecycleHooks.dispatchAndWait({
      event: 'session.waiting',
      occurredAt: new Date().toISOString(),
      domainSlug: 'work',
      headline: 'Work domain event',
    });
    expect(resWithWork.map((r) => r.hookId).sort()).toEqual(['global_hook', 'work_only']);
  });
});
