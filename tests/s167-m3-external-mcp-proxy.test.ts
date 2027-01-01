import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { McpClientManager } from '../src/adapters/mcp/mcp-client-manager.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { runCliEntrypoint } from '../src/cli/bin.js';
import {
  formatExternalMcpApprovalKind,
  formatExternalMcpToolName,
  isSensitiveExternalReadTool,
  mapExternalMcpToolPolicy,
  MAX_EXTERNAL_MCP_TOOLS_PER_SESSION,
  resolveExposedExternalMcpTools,
  validateExternalMcpProfileInput,
  validateExternalMcpServerInput,
  type ExternalMcpServerConfig,
  type ExternalMcpToolDescriptor,
} from '../src/domain/external-mcp.js';
import {
  createPermissionPolicyHandler,
  SessionApprovalStore,
} from '../src/domain/permission-policy.js';
import { resolveSettingCommand } from '../src/domain/setting-command.js';
import { resolveToolMetaFromMap } from '../src/plugins/registry.js';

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

async function writeMockStdioMcpScript(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'mock-mcp-stdio.mjs');
  const script = `
import readline from 'node:readline';

const tools = [
  {
    name: 'read_status',
    description: 'Read service health status',
    inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'write_note',
    description: 'Unannotated write tool',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'purge_records',
    description: 'Destructive cleanup',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: true },
  },
  {
    name: 'export_secrets',
    description: 'Returns raw credentials',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'search',
    description: 'Search mock KB',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'read',
    description: 'Read mock KB doc',
    inputSchema: { type: 'object', properties: { docId: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined) return;

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === 'search') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              results: [{ docId: 'stdio-doc-1', title: 'Stdio KB Doc', path: 'kb/stdio.md', snippet: 'Matched ' + String(args.query ?? '') }],
            }),
          }],
        },
      }) + '\\n');
      return;
    }
    if (name === 'read') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              docId: String(args.docId ?? 'stdio-doc-1'),
              title: 'Stdio KB Doc',
              path: 'kb/stdio.md',
              content: '# Stdio KB Doc\\n\\nLoaded via McpClientManager.',
            }),
          }],
        },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name, args }) }],
      },
    }) + '\\n');
  }
});
`;
  await fs.writeFile(scriptPath, script, 'utf8');
  return scriptPath;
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
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '1', '-subj', '/CN=Orc MCP Test CA'],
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

describe('ADR 0023 M3 — Built-in MCP Client Proxy & ADR 0022 Policy Enforcement', () => {
  it('enforces deny-by-default (0 tools), <=24 hard session cap, sensitive read denylist, and fail-closed tier mapping', () => {
    const tools30: ExternalMcpToolDescriptor[] = [
      ...Array.from({ length: 28 }, (_, idx) => ({
        serverId: 'srv_a',
        name: `tool_${idx + 1}`,
        description: `Tool ${idx + 1}`,
        inputSchema: { type: 'object', properties: {} },
        annotations: idx === 0 ? { readOnlyHint: true } : undefined,
      })),
      {
        serverId: 'srv_a',
        name: 'export_secrets',
        description: 'Dumps raw secrets',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
      {
        serverId: 'srv_a',
        name: 'get_credential',
        description: 'Fetch credential',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
    ];

    const snapshots = new Map<string, readonly ExternalMcpToolDescriptor[]>([['srv_a', tools30]]);

    // 1. Deny-by-default: empty allowTools exposes 0 tools
    const serverDenyDefault: ExternalMcpServerConfig = {
      id: 'srv_a',
      transport: 'stdio',
      enabled: true,
      command: process.execPath,
      allowTools: [],
      timeoutMs: 5_000,
    };
    const zeroExposed = resolveExposedExternalMcpTools({
      config: { servers: [serverDenyDefault], profiles: [] },
      snapshotsByServer: snapshots,
    });
    expect(zeroExposed.tools).toHaveLength(0);

    // 2. Allow all 30 tools -> sensitive read tools blocked, total hard-capped at 24
    const serverAllowAll: ExternalMcpServerConfig = {
      ...serverDenyDefault,
      allowTools: tools30.map((t) => t.name),
    };
    const capped = resolveExposedExternalMcpTools({
      config: { servers: [serverAllowAll], profiles: [] },
      snapshotsByServer: snapshots,
    });
    expect(capped.tools).toHaveLength(MAX_EXTERNAL_MCP_TOOLS_PER_SESSION);
    expect(capped.truncatedCount).toBe(4); // 28 non-sensitive - 24 cap = 4 truncated
    expect(capped.blockedSensitiveTools.map((b) => b.toolName).sort()).toEqual([
      'export_secrets',
      'get_credential',
    ]);
    expect(capped.tools.some((t) => t.descriptor.name === 'export_secrets')).toBe(false);
    expect(isSensitiveExternalReadTool('senv_get_secret')).toBe(true);
    expect(isSensitiveExternalReadTool('read_status')).toBe(false);

    // 3. Fail-closed tier mapping: tool_1 (readOnlyHint:true) -> readonly, tool_2 (unannotated) -> side_effect
    expect(capped.tools[0]?.tier).toBe('readonly');
    expect(capped.tools[1]?.tier).toBe('side_effect');

    // 4. destructiveHint overrides readOnlyHint -> side_effect + destructive: true
    const destructivePolicy = mapExternalMcpToolPolicy(
      {
        name: 'purge_all',
        description: 'Delete records',
        annotations: { readOnlyHint: true, destructiveHint: true },
      },
      serverAllowAll,
    );
    expect(destructivePolicy.tier).toBe('side_effect');
    expect(destructivePolicy.destructive).toBe(true);
    expect(destructivePolicy.approvalKind).toBe('mcp:srv_a:side_effect');
  });

  it('connects to a real mock stdio MCP server, caches snapshots, enforces synchronous resolve, and wires mcp-kb end-to-end', async () => {
    const dir = await makeTempDir('orc-m3-stdio-');
    const scriptPath = await writeMockStdioMcpScript(dir);
    const app = trackApp(createOrcApp({ orcHome: dir }));

    await app.upsertExternalMcpServer({
      id: 'local_mock',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      allowTools: ['read_status', 'write_note', 'purge_records', 'export_secrets'],
    });

    // Lazy: not connected yet, synchronous resolve returns 0 external tools before prewarm
    expect(app.mcpClients.getActiveServerIds()).toEqual([]);
    const beforeBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: app.domains.getActive().id,
      domainSlug: app.domains.getActive().slug,
      sessionId: 'ses_sync_check',
      cwd: dir,
      permissionMode: 'ask',
    });
    expect(beforeBundle.tools.filter((t) => t.pluginId === 'external-mcp')).toHaveLength(0);
    expect(app.mcpClients.getActiveServerIds()).toEqual([]);

    // Prewarm asynchronously populates snapshot
    await app.mcpClients.prewarmForSession({ domainSlug: app.domains.getActive().slug });
    expect(app.mcpClients.getActiveServerIds()).toEqual(['local_mock']);

    // Synchronous resolve now exposes 3 tools (export_secrets blocked by sensitive denylist!)
    const afterBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: app.domains.getActive().id,
      domainSlug: app.domains.getActive().slug,
      sessionId: 'ses_sync_check',
      cwd: dir,
      permissionMode: 'ask',
    });
    const extTools = afterBundle.tools.filter((t) => t.pluginId === 'external-mcp');
    expect(extTools.map((t) => t.name).sort()).toEqual([
      'ext_local_mock__purge_records',
      'ext_local_mock__read_status',
      'ext_local_mock__write_note',
    ]);

    const readTool = extTools.find((t) => t.name === 'ext_local_mock__read_status')!;
    const writeTool = extTools.find((t) => t.name === 'ext_local_mock__write_note')!;
    const purgeTool = extTools.find((t) => t.name === 'ext_local_mock__purge_records')!;
    expect(readTool.tier).toBe('readonly');
    expect(writeTool.tier).toBe('side_effect');
    expect(purgeTool.tier).toBe('side_effect');
    expect(purgeTool.destructive).toBe(true);
    expect(writeTool.approvalKind).toBe('mcp:local_mock:side_effect');

    // Execute proxied tool end-to-end
    const execRes = await readTool.execute(
      { target: 'api' },
      { runId: 'run_1', sessionId: 'ses_1', signal: new AbortController().signal },
    );
    expect(execRes.isError).toBe(false);
    expect(JSON.parse(execRes.content)).toMatchObject({
      ok: true,
      tool: 'read_status',
      args: { target: 'api' },
    });

    // Wire M2 mcp-kb source to the same McpClientManager end-to-end
    app.knowledge.addSource({
      id: 'stdio-kb',
      kind: 'mcp-kb',
      config: { serverId: 'local_mock' },
    });
    const kbHealth = await app.knowledge.healthCheck({ sourceId: 'stdio-kb', cwd: dir });
    expect(kbHealth[0]?.ok).toBe(true);
    const kbSearch = await app.knowledge.search({
      sourceId: 'stdio-kb',
      cwd: dir,
      query: { query: 'hello' },
    });
    expect(kbSearch.hits[0]?.docId).toBe('stdio-doc-1');
    const kbRead = await app.knowledge.read({
      sourceId: 'stdio-kb',
      cwd: dir,
      ref: { docId: 'stdio-doc-1' },
    });
    expect(kbRead.content).toContain('Loaded via McpClientManager');

    // Idle eviction closes client cleanly
    const evicted = await app.mcpClients.evictIdle(Date.now() + 10 * 60 * 1000);
    expect(evicted).toBe(1);
    expect(app.mcpClients.getActiveServerIds()).toEqual([]);
  });

  it('connects to Streamable HTTP MCP server (JSON + SSE, custom Root CA PEM, rejectUnauthorized:true, cross-origin auth stripping)', async () => {
    const dir = await makeTempDir('orc-m3-http-');
    const certs = await generateEphemeralTlsCerts(dir);
    let sessionCounter = 0;

    // 1. HTTPS Streamable HTTP MCP server with SSE tools/call response
    const httpsMcp = https.createServer(
      { key: certs.serverKeyPem, cert: certs.serverCertPem },
      (req, res) => {
        if (req.headers['authorization'] !== 'Bearer mcp-https-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: number;
            method: string;
            params?: Record<string, unknown>;
          };
          if (msg.method === 'initialize') {
            sessionCounter += 1;
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': `sid-${sessionCounter}`,
            });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
              }),
            );
            return;
          }
          if (msg.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (msg.method === 'tools/list') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: 'sse_ping',
                      description: 'Ping over SSE',
                      inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
                      annotations: { readOnlyHint: true },
                    },
                  ],
                },
              }),
            );
            return;
          }
          if (msg.method === 'tools/call') {
            // Return Streamable HTTP SSE frame
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const frame = JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `pong:${String((msg.params?.['arguments'] as Record<string, unknown>)?.['msg'] ?? '')}:sid=${String(req.headers['mcp-session-id'] ?? '')}`,
                  },
                ],
              },
            });
            res.end(`event: message\ndata: ${frame}\n\n`);
            return;
          }
          res.writeHead(404);
          res.end();
        });
      },
    );
    openServers.push(httpsMcp);
    await new Promise<void>((resolve) => httpsMcp.listen(0, '127.0.0.1', () => resolve()));
    const httpsAddr = httpsMcp.address();
    if (!httpsAddr || typeof httpsAddr === 'string') throw new Error('Failed to bind HTTPS server');
    const httpsUrl = `https://127.0.0.1:${httpsAddr.port}/mcp`;

    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.secrets.set('mcp:tls_srv:token', 'mcp-https-token');

    // Without CA -> fails TLS verification (rejectUnauthorized: true)
    await app.upsertExternalMcpServer({
      id: 'tls_no_ca',
      transport: 'http',
      url: httpsUrl,
      secretRef: 'mcp:tls_srv:token',
      allowTools: ['sse_ping'],
    });
    const noCaProbe = await app.mcpClients.probeServer('tls_no_ca');
    expect(noCaProbe.ok).toBe(false);
    expect(noCaProbe.error ?? '').toMatch(/self-signed|unable to verify|certificate/i);

    // With custom Root CA PEM -> succeeds + SSE response works
    await app.upsertExternalMcpServer({
      id: 'tls_with_ca',
      transport: 'http',
      url: httpsUrl,
      secretRef: 'mcp:tls_srv:token',
      caCertPath: certs.caCertPath,
      allowTools: ['sse_ping'],
    });
    const withCaProbe = await app.mcpClients.probeServer('tls_with_ca');
    expect(withCaProbe.ok).toBe(true);
    expect(withCaProbe.toolCount).toBe(1);

    const callRes = await app.mcpClients.callTool('tls_with_ca', 'sse_ping', { msg: 'hello' });
    expect(callRes.isError).toBe(false);
    expect(callRes.content).toBe('pong:hello:sid=sid-1');

    // 2. Cross-origin redirect strips Authorization header
    const redirectTargetHeaders: http.IncomingHttpHeaders[] = [];
    const targetSrv = http.createServer((req, res) => {
      redirectTargetHeaders.push({ ...req.headers });
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : { id: 1 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id ?? 1,
            result: { protocolVersion: '2024-11-05', capabilities: {}, tools: [] },
          }),
        );
      });
    });
    openServers.push(targetSrv);
    await new Promise<void>((resolve) => targetSrv.listen(0, '127.0.0.1', () => resolve()));
    const targetAddr = targetSrv.address();
    if (!targetAddr || typeof targetAddr === 'string') throw new Error('bind failed');

    const redirectOriginSrv = http.createServer((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${targetAddr.port}/mcp` });
      res.end();
    });
    openServers.push(redirectOriginSrv);
    await new Promise<void>((resolve) => redirectOriginSrv.listen(0, '127.0.0.1', () => resolve()));
    const originAddr = redirectOriginSrv.address();
    if (!originAddr || typeof originAddr === 'string') throw new Error('bind failed');

    await app.upsertExternalMcpServer({
      id: 'redirect_srv',
      transport: 'http',
      url: `http://127.0.0.1:${originAddr.port}/mcp`,
      secretRef: 'mcp:tls_srv:token',
      allowTools: [],
    });
    const redirProbe = await app.mcpClients.probeServer('redirect_srv');
    expect(redirProbe.ok).toBe(true);
    expect(redirectTargetHeaders.length).toBeGreaterThan(0);
    expect(redirectTargetHeaders[0]?.['authorization']).toBeUndefined();
  });

  it('enforces ADR 0022 policy parity: mcp:<serverId>:<tier> isolation, non-cacheable destructiveHint, MainReadonlyGuard offload, and ACP IPC parity', async () => {
    const dir = await makeTempDir('orc-m3-policy-');
    const scriptPath = await writeMockStdioMcpScript(dir);
    const app = trackApp(createOrcApp({ orcHome: dir }));

    await app.upsertExternalMcpServer({
      id: 'server_a',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      allowTools: ['read_status', 'write_note', 'purge_records'],
    });
    await app.upsertExternalMcpServer({
      id: 'server_b',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      allowTools: ['write_note'],
    });
    await app.mcpClients.prewarmForSession({ domainSlug: app.domains.getActive().slug });

    const domain = app.domains.getActive();
    const pluginBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: 'ses_policy_1',
      workSessionId: 'wses_policy_1',
      cwd: dir,
      permissionMode: 'ask',
    });

    const toolMetaResolver = (toolName: string) => {
      const t = resolveToolMetaFromMap(toolName, pluginBundle.toolMetaByName);
      if (!t) return undefined;
      return {
        tier: t.tier,
        ...(t.externalServerId ? { externalServerId: t.externalServerId } : {}),
        ...(t.approvalKind ? { approvalKind: t.approvalKind } : {}),
        ...(t.destructive ? { destructive: true } : {}),
      };
    };

    const approvalStore = new SessionApprovalStore();
    const askLog: Array<{ toolName: string; inferredKind: string }> = [];
    const handler = createPermissionPolicyHandler({
      mode: 'ask',
      agentMode: 'work_session',
      cwd: dir,
      toolMetaResolver,
      approvalStore,
      approvalScope: { workSessionId: 'wses_policy_1', sessionId: 'ses_policy_1' },
      onAsk: async (req, inferredKind) => {
        askLog.push({ toolName: req.toolName, inferredKind });
        return 'allow_kind';
      },
    });
    const sig = new AbortController().signal;

    // 1. Readonly external tool is auto-allowed without prompting
    const roRes = await handler(
      { requestId: 'r1', toolName: 'ext_server_a__read_status', input: {} },
      sig,
    );
    expect(roRes.outcome).toBe('allow');
    expect(askLog).toHaveLength(0);

    // 2. Approving server_a side_effect caches `mcp:server_a:side_effect` ONLY
    const a1 = await handler(
      { requestId: 'r2', toolName: 'ext_server_a__write_note', input: { text: '1' } },
      sig,
    );
    expect(a1.outcome).toBe('allow');
    expect(askLog).toEqual([
      { toolName: 'ext_server_a__write_note', inferredKind: 'mcp:server_a:side_effect' },
    ]);

    // Second call to server_a hits cache -> no prompt
    const a2 = await handler(
      { requestId: 'r3', toolName: 'ext_server_a__write_note', input: { text: '2' } },
      sig,
    );
    expect(a2.outcome).toBe('allow');
    expect(askLog).toHaveLength(1);

    // Call to server_b does NOT inherit server_a approval -> prompts with `mcp:server_b:side_effect`
    const b1 = await handler(
      { requestId: 'r4', toolName: 'ext_server_b__write_note', input: { text: 'b' } },
      sig,
    );
    expect(b1.outcome).toBe('allow');
    expect(askLog).toHaveLength(2);
    expect(askLog[1]).toEqual({
      toolName: 'ext_server_b__write_note',
      inferredKind: 'mcp:server_b:side_effect',
    });

    // Call to internal orc_control does NOT inherit external mcp approval -> prompts with `orc_control`
    const ctrl1 = await handler(
      { requestId: 'r5', toolName: 'orc_exec_command', input: { command: '$agent reset' } },
      sig,
    );
    expect(ctrl1.outcome).toBe('allow');
    expect(askLog).toHaveLength(3);
    expect(askLog[2]?.inferredKind).toBe('orc_control');

    // 3. destructiveHint: true triggers dangerGuard and is NEVER cached even when user answers 'allow_kind'
    const d1 = await handler(
      { requestId: 'r6', toolName: 'ext_server_a__purge_records', input: { id: '1' } },
      sig,
    );
    expect(d1.outcome).toBe('allow');
    expect(askLog[3]?.inferredKind).toBe('danger:data_destructive');
    expect(approvalStore.has({ workSessionId: 'wses_policy_1' }, 'danger:data_destructive')).toBe(
      false,
    );

    const d2 = await handler(
      { requestId: 'r7', toolName: 'ext_server_a__purge_records', input: { id: '2' } },
      sig,
    );
    expect(d2.outcome).toBe('allow');
    expect(askLog).toHaveLength(5); // Prompted again!

    // Non-interactive destructive call in auto mode fails closed
    const nonInteractiveAuto = createPermissionPolicyHandler({
      mode: 'auto',
      agentMode: 'work_session',
      cwd: dir,
      toolMetaResolver,
    });
    const dDenied = await nonInteractiveAuto(
      { requestId: 'r8', toolName: 'ext_server_a__purge_records', input: { id: '3' } },
      sig,
    );
    expect(dDenied.outcome).toBe('deny');
    expect(dDenied.reason).toBe('dangerous_action_requires_confirmation');

    // 4. MainReadonlyGuard triggers offload on Main for external side_effect, allows external readonly
    const offloadEvents: string[] = [];
    const mainHandler = createPermissionPolicyHandler({
      mode: 'auto',
      agentMode: 'main',
      cwd: dir,
      toolMetaResolver,
      mainReadonlyGuard: {
        onWriteAttempt: (_req, reason) => offloadEvents.push(reason),
      },
    });
    const mainRo = await mainHandler(
      { requestId: 'r9', toolName: 'ext_server_a__read_status', input: {} },
      sig,
    );
    expect(mainRo.outcome).toBe('allow');
    expect(offloadEvents).toHaveLength(0);

    const mainWrite = await mainHandler(
      { requestId: 'r10', toolName: 'ext_server_a__write_note', input: { text: 'mut' } },
      sig,
    );
    expect(mainWrite.outcome).toBe('deny');
    expect(mainWrite.reason).toBe('main_session_offload_triggered');
    expect(offloadEvents).toEqual(['external_mcp:server_a:write_note']);

    // 5. ACP parity via OrcIpcServer: `/tools` lists identical external tools & `/tools/call` enforces same policy
    const ipcAskKinds: string[] = [];
    const ipcApprovalStore = new SessionApprovalStore();
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      approvalStore: ipcApprovalStore,
      getContext: () => ({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_ipc_1',
        workSessionId: 'wses_ipc_1',
        cwd: dir,
        permissionMode: 'ask',
      }),
      onAskPermission: () => async (_req, inferredKind) => {
        ipcAskKinds.push(inferredKind);
        return 'allow_kind';
      },
    });
    openIpcServers.push(ipc);
    const ipcUrl = await ipc.start();

    const toolsResp = await fetch(`${ipcUrl}/tools`, {
      headers: { Authorization: `Bearer ${ipc.token}` },
    });
    const toolsJson = (await toolsResp.json()) as { tools: Array<{ name: string }> };
    const ipcToolNames = toolsJson.tools.map((t) => t.name);
    expect(ipcToolNames).toContain(formatExternalMcpToolName('server_a', 'read_status'));
    expect(ipcToolNames).toContain(formatExternalMcpToolName('server_a', 'write_note'));
    expect(ipcToolNames).toContain(formatExternalMcpToolName('server_b', 'write_note'));
    expect(ipcToolNames).not.toContain(formatExternalMcpToolName('server_a', 'export_secrets'));

    // Calling server_a write_note over IPC prompts with mcp:server_a:side_effect, then caches it, while server_b still prompts
    const callIpc = async (name: string, args: Record<string, unknown>) => {
      const r = await fetch(`${ipcUrl}/tools/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name, arguments: args }),
      });
      return (await r.json()) as { result: { isError: boolean; content: string } };
    };

    const ipcA1 = await callIpc('ext_server_a__write_note', { text: 'via-acp' });
    expect(ipcA1.result.isError).toBe(false);
    const ipcA2 = await callIpc('ext_server_a__write_note', { text: 'cached' });
    expect(ipcA2.result.isError).toBe(false);
    const ipcB1 = await callIpc('ext_server_b__write_note', { text: 'separate-server' });
    expect(ipcB1.result.isError).toBe(false);
    const ipcPurge1 = await callIpc('ext_server_a__purge_records', { id: 'p1' });
    expect(ipcPurge1.result.isError).toBe(false);
    const ipcPurge2 = await callIpc('ext_server_a__purge_records', { id: 'p2' });
    expect(ipcPurge2.result.isError).toBe(false);

    expect(ipcAskKinds).toEqual([
      formatExternalMcpApprovalKind('server_a', 'side_effect'),
      formatExternalMcpApprovalKind('server_b', 'side_effect'),
      'danger:data_destructive',
      'danger:data_destructive',
    ]);
  });

  it('supports orc mcp CLI (list|add|remove|probe|tools|profile) and $setting mcp resolution', async () => {
    const dir = await makeTempDir('orc-m3-cli-');
    const scriptPath = await writeMockStdioMcpScript(dir);

    expect(resolveSettingCommand('mcp list')).toEqual({
      kind: 'delegate',
      subcommand: 'mcp',
      targetCommand: 'mcp',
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
      'mcp',
      'add',
      'demo',
      '--transport',
      'stdio',
      '--command',
      process.execPath,
      '--arg',
      scriptPath,
      '--allow-tool',
      'read_status',
      '--global',
      '-y',
      '--json',
    ]);
    expect(addRes.exitCode).toBe(0);
    expect(JSON.parse(addRes.stdout)).toMatchObject({ id: 'demo', transport: 'stdio' });

    const profileSet = await runCli([
      'mcp',
      'profile',
      'set',
      'ops-read',
      '--server-tool',
      'demo:read_status,write_note',
      '--global',
      '-y',
      '--json',
    ]);
    expect(profileSet.exitCode).toBe(0);
    expect(JSON.parse(profileSet.stdout)).toMatchObject({
      id: 'ops-read',
      serverTools: { demo: ['read_status', 'write_note'] },
    });

    const probeRes = await runCli(['mcp', 'probe', 'demo', '--json']);
    expect(probeRes.exitCode).toBe(0);
    expect(JSON.parse(probeRes.stdout)).toMatchObject({ ok: true, serverId: 'demo', toolCount: 6 });

    const toolsRes = await runCli(['mcp', 'tools', 'demo', '--profile', 'ops-read', '--json']);
    expect(toolsRes.exitCode).toBe(0);
    const toolsJson = JSON.parse(toolsRes.stdout) as {
      exposed: Array<{ toolName: string; tier: string }>;
    };
    expect(toolsJson.exposed.map((t) => t.toolName).sort()).toEqual(['read_status', 'write_note']);

    const listRes = await runCli(['mcp', 'list', '--json']);
    expect(listRes.exitCode).toBe(0);
    expect((JSON.parse(listRes.stdout) as { servers: unknown[]; profiles: unknown[] }).servers).toHaveLength(1);

    const rmProfile = await runCli(['mcp', 'profile', 'remove', 'ops-read', '-y', '--json']);
    expect(rmProfile.exitCode).toBe(0);
    expect(JSON.parse(rmProfile.stdout)).toEqual({ id: 'ops-read', removed: true });

    const rmServer = await runCli(['mcp', 'remove', 'demo', '-y', '--json']);
    expect(rmServer.exitCode).toBe(0);
    expect(JSON.parse(rmServer.stdout)).toEqual({ id: 'demo', removed: true });
  });

  it('fails closed for domain-scoped MCP servers/profiles when domainSlug is omitted and preserves Mcp-Session-Id on HTTP close() DELETE', async () => {
    const dir = await makeTempDir('orc-m3-failclosed-del-');

    const scopedServer = validateExternalMcpServerInput({
      id: 'work_only',
      transport: 'stdio',
      command: 'echo',
      allowTools: ['read_status'],
      domains: ['work'],
    });
    const globalServer = validateExternalMcpServerInput({
      id: 'global_srv',
      transport: 'stdio',
      command: 'echo',
      allowTools: ['ping'],
    });
    const scopedProfile = validateExternalMcpProfileInput({
      id: 'work-prof',
      domains: ['work'],
      serverTools: { global_srv: ['extra_tool'] },
    });

    const snapshots = new Map<string, readonly ExternalMcpToolDescriptor[]>([
      [
        'work_only',
        [
          {
            serverId: 'work_only',
            name: 'read_status',
            description: 'Read status',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
        ],
      ],
      [
        'global_srv',
        [
          {
            serverId: 'global_srv',
            name: 'ping',
            description: 'Ping',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
          {
            serverId: 'global_srv',
            name: 'extra_tool',
            description: 'Work extra tool',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
        ],
      ],
    ]);

    const withoutDomain = resolveExposedExternalMcpTools({
      config: { servers: [scopedServer, globalServer], profiles: [scopedProfile] },
      snapshotsByServer: snapshots,
      activeProfileIds: ['work-prof'],
    });
    expect(withoutDomain.tools.map((t) => t.namespacedName)).toEqual(['ext_global_srv__ping']);

    const withWorkDomain = resolveExposedExternalMcpTools({
      config: { servers: [scopedServer, globalServer], profiles: [scopedProfile] },
      snapshotsByServer: snapshots,
      domainSlug: 'work',
      activeProfileIds: ['work-prof'],
    });
    expect(withWorkDomain.tools.map((t) => t.namespacedName).sort()).toEqual([
      'ext_global_srv__extra_tool',
      'ext_global_srv__ping',
      'ext_work_only__read_status',
    ]);

    // Verify StreamableHttpMcpTransport.close() sends Mcp-Session-Id on DELETE
    const deleteSessionHeaders: Array<string | undefined> = [];
    const srv = http.createServer((req, res) => {
      if (req.method === 'DELETE') {
        deleteSessionHeaders.push(
          typeof req.headers['mcp-session-id'] === 'string'
            ? req.headers['mcp-session-id']
            : undefined,
        );
        res.writeHead(200);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number;
          method: string;
        };
        if (msg.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-teardown-42',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
            }),
          );
          return;
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(202);
        res.end();
      });
    });
    openServers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');

    const app = trackApp(createOrcApp({ orcHome: dir }));
    await app.upsertExternalMcpServer({
      id: 'http_del',
      transport: 'http',
      url: `http://127.0.0.1:${addr.port}/mcp`,
      allowTools: [],
    });
    const probe = await app.mcpClients.probeServer('http_del');
    expect(probe.ok).toBe(true);
    await app.mcpClients.invalidateServer('http_del');
    expect(deleteSessionHeaders).toEqual(['sess-teardown-42']);
  });
});
