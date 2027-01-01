import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnixBridge } from '../src/adapters/harnix/bridge.js';
import { runOrcMcpBridge } from '../src/adapters/ipc/mcp-bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import type { ReviewReport } from '../src/domain/review.js';
import type { AgentPluginContext, OrcProcessControlPort } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function initGitRepo(prefix = 'orc-s48-repo-'): Promise<string> {
  const dir = await makeTempDir(prefix);
  await git(dir, 'init', '-b', 'main');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test User');
  return dir;
}

class MemoryTerminal implements Terminal {
  columns = 132;
  rows = 36;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  start(): void {}
  stop(): void {}
  drainInput(): Promise<void> {
    return Promise.resolve();
  }
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function captureCli(
  createApp: () => ReturnType<typeof createOrcApp>,
  argv: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined; error?: unknown }> {
  let stdout = '';
  let stderr = '';
  process.exitCode = undefined;
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const cli = buildCli(createApp);
    await cli.parseAsync(['node', 'orc', ...argv]);
    return { stdout, stderr, exitCode: process.exitCode };
  } catch (error) {
    return { stdout, stderr, exitCode: process.exitCode, error };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe('s48: Providers, ACP readonly deprecation, Roles/Council, Review storage/empty, IPC & MCP bridge', () => {
  it('validates provider kind, preserves secretRef on update, syncs fallback on disable/remove, prevents cross-provider model leakage (A7/A8/B9)', async () => {
    const secrets = new MemorySecretStore();
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', secrets, bridge });
    try {
      // A7: invalid provider kind rejected
      expect(() =>
        app.agents.addProvider({
          id: 'bad',
          name: 'Bad',
          kind: 'invalid-kind' as 'openai-compatible',
          baseUrl: 'https://example.com/v1',
          defaultModel: 'm1',
        }),
      ).toThrow(/Invalid provider kind/u);

      // A7: updating existing provider without apiKey preserves secretRef & apiKeyEnv
      const p1 = app.agents.addProvider({
        id: 'alpha',
        name: 'Alpha',
        kind: 'openai-compatible',
        baseUrl: 'https://alpha.example.com/v1',
        defaultModel: 'alpha-1',
        apiKey: 'sk-alpha-secret',
        apiKeyEnv: 'ALPHA_API_KEY',
      });
      expect(p1.secretRef).toBe('provider:alpha:apiKey');

      const p1Updated = app.agents.addProvider({
        id: 'alpha',
        name: 'Alpha Updated',
        kind: 'openai-compatible',
        baseUrl: 'https://alpha2.example.com/v1',
        defaultModel: 'alpha-2',
      });
      expect(p1Updated.secretRef).toBe('provider:alpha:apiKey');
      expect(p1Updated.apiKeyEnv).toBe('ALPHA_API_KEY');
      expect(secrets.get('provider:alpha:apiKey')).toBe('sk-alpha-secret');

      app.agents.addProvider({
        id: 'beta',
        name: 'Beta',
        kind: 'anthropic',
        baseUrl: 'https://beta.example.com',
        defaultModel: 'claude-beta',
        apiKey: 'sk-beta-secret',
      });
      app.agents.setDefaultHarnessKind('native');
      app.agents.useProvider('alpha');
      app.agents.updateHarnixSettings({
        native: { providerInstanceId: 'alpha', model: 'alpha-custom-model' },
      });

      // A8: overriding providerId to 'beta' without model must NOT inherit alpha's kindSettings.model
      const domain = app.domains.resolve('default');
      const resolvedBeta = app.agents.resolveBinding({
        domain,
        overrideBinding: { harnessKind: 'native', providerId: 'beta' },
      });
      expect(resolvedBeta.binding.providerId).toBe('beta');
      expect(resolvedBeta.binding.model).toBe('claude-beta');

      // Save preset pointing to alpha and activate it, then disable alpha -> fallback to beta + clear preset
      app.agents.saveAgentPreset({
        id: 'alpha-fast',
        binding: { harnessKind: 'native', providerId: 'alpha', model: 'alpha-2' },
        reasoningEffort: 'low',
        activate: true,
      });
      expect(app.agents.getActiveAgentPresetId()).toBe('alpha-fast');

      app.agents.setProviderEnabled('alpha', false);
      expect(app.agents.getActiveProviderId()).toBe('beta');
      expect(app.agents.getHarnixSettings().native.providerInstanceId).toBe('beta');
      expect(app.agents.getActiveAgentPresetId()).toBeUndefined();

      // Remove remaining beta -> harnix native providerInstanceId cleared cleanly (no dangling ref)
      expect(app.agents.removeProvider('beta')).toBe(true);
      expect(app.agents.getActiveProviderId()).toBeUndefined();
      expect(app.agents.getHarnixSettings().native.providerInstanceId).toBeUndefined();

      // Disabled ACP agent rejected in resolveBinding
      app.agents.updateHarnixSettings({
        acp: {
          agents: {
            codex: {
              id: 'codex',
              name: 'Codex',
              enabled: false,
              command: 'codex',
              args: [],
              envPassthrough: [],
              cwdPolicy: 'session',
              initTimeoutMs: 5000,
              promptTimeoutMs: 10000,
              idleTimeoutMs: 10000,
              permission: {
                mode: 'ask',
                allowRead: true,
                allowSearch: true,
                allowFetch: true,
                allowWrite: false,
                allowExecute: false,
              },
            },
          },
        },
      });
      expect(() =>
        app.agents.resolveBinding({
          domain,
          overrideBinding: { harnessKind: 'acp', acpAgentId: 'codex' },
        }),
      ).toThrow(/disabled/u);

      // B9: missing env API key raises explicit error instead of sending empty key
      const realBridge = new HarnixBridge(new MemorySecretStore());
      const missingEnvVar = 'ORC_TEST_MISSING_KEY_S48_XYZ';
      delete process.env[missingEnvVar];
      await expect(
        realBridge.execute({
          sessionId: 's_b9',
          cwd: process.cwd(),
          input: 'hi',
          binding: { harnessKind: 'native', providerId: 'envonly', model: 'm1', permissionMode: 'readonly' },
          settings: app.agents.getHarnixSettings(),
          provider: {
            id: 'envonly',
            name: 'Env Only',
            kind: 'openai-compatible',
            baseUrl: 'https://example.invalid/v1',
            apiKeyEnv: missingEnvVar,
            defaultModel: 'm1',
            models: ['m1'],
            enabled: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        }),
      ).rejects.toThrow(new RegExp(missingEnvVar, 'u'));
    } finally {
      await app.close();
    }
  });

  it('deprecates --readonly-only and removes misleading ro/rw display per D-5 (A9)', async () => {
    const orcHome = await makeTempDir('orc-s48-a9-');
    const setupApp = () => {
      const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'k',
      });
      app.agents.updateHarnixSettings({
        acp: {
          agents: {
            codex: {
              id: 'codex',
              name: 'Codex',
              enabled: true,
              command: 'codex',
              args: [],
              envPassthrough: [],
              cwdPolicy: 'session',
              initTimeoutMs: 5000,
              promptTimeoutMs: 10000,
              idleTimeoutMs: 10000,
              permission: {
                mode: 'ask',
                allowRead: true,
                allowSearch: true,
                allowFetch: true,
                allowWrite: false,
                allowExecute: false,
              },
            },
          },
        },
      });
      return app;
    };

    const listRes = await captureCli(setupApp, ['agent', 'list']);
    expect(listRes.error).toBeUndefined();
    expect(listRes.stdout).toContain('via permissionMode');
    expect(listRes.stdout).not.toMatch(/codex\s+\S+\s+\S+\s+ro\b/u);

    const depRes = await captureCli(setupApp, ['agent', 'use', 'acp', '--readonly-only']);
    expect(depRes.error).toBeInstanceOf(Error);
    expect((depRes.error as Error).message).toContain('--permission readonly');

    const useNativeRes = await captureCli(setupApp, [
      'agent',
      'use',
      'native',
      '--provider',
      'openai',
      '--global',
      '-y',
      '--json',
    ]);
    expect(useNativeRes.error).toBeUndefined();
    expect(JSON.parse(useNativeRes.stdout)).toMatchObject({ defaultKind: 'native' });
  });

  it('hardens council preset creation, single-seat degradation, master abort persistence, and specialist write-gate (B5/B6)', async () => {
    const masterStarted = createDeferred<void>();
    const masterAbort = new AbortController();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Synthesize')) {
        masterStarted.resolve();
        await new Promise<void>((_res, rej) => {
          req.signal?.addEventListener('abort', () => rej(new Error('Aborted')), { once: true });
        });
      }
      return { text: `Seat output for ${req.binding.model ?? req.binding.providerId}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'k',
      });
      app.agents.setDefaultHarnessKind('native');

      // B6: unknown council preset rejected unless create: true
      expect(() => app.roles.useCouncilPreset('typo-preset')).toThrow(/not found/u);
      const created = app.roles.useCouncilPreset('fast', undefined, { create: true });
      expect(created.council?.activePreset).toBe('fast');

      const session = app.chat.createMainSession({ domainSlug: 'default', title: 'Council test' });

      // Partial degradation: valid seat runs, broken seat recorded as failed (not whole-run crash)
      const okBridge = new FakeBridge(async (req) => ({
        text: req.input.includes('Seat Responses') ? 'Final synthesis' : 'Valid seat analysis',
      }));
      const appOk = createOrcApp({ dbPath: ':memory:', bridge: okBridge });
      try {
        appOk.agents.addProvider({
          id: 'openai',
          name: 'OpenAI',
          kind: 'openai-compatible',
          baseUrl: 'https://example.com/v1',
          defaultModel: 'gpt-4o',
          apiKey: 'k',
        });
        appOk.agents.setDefaultHarnessKind('native');
        appOk.roles.setCouncilMaster({ harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' });
        appOk.roles.setCouncilSeat(
          'valid-seat',
          { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
          { preset: 'mixed' },
        );
        appOk.roles.setCouncilSeat(
          'broken-seat',
          { harnessKind: 'native', providerId: 'nonexistent-provider', model: 'x' },
          { preset: 'mixed', skipValidation: true },
        );
        const sesOk = appOk.chat.createMainSession({ domainSlug: 'default' });
        const councilRes = await appOk.delegations.runCouncil('Compare designs', {
          domainSlug: 'default',
          parentSessionId: sesOk.id,
          preset: 'mixed',
        });
        expect(councilRes.payload.seats).toHaveLength(2);
        expect(councilRes.payload.seats.find((s) => s.name === 'valid-seat')?.status).toBe('completed');
        expect(councilRes.payload.seats.find((s) => s.name === 'broken-seat')?.status).toBe('failed');
        expect(councilRes.warnings.some((w) => w.includes('broken-seat'))).toBe(true);
      } finally {
        await appOk.close();
      }

      // Master abort persists completed seatResults in councilPayload
      const abortBridge = new FakeBridge(async (req) => {
        if (req.sessionId.endsWith('_master')) {
          masterStarted.resolve();
          return await new Promise<never>((_res, rej) => {
            req.signal?.addEventListener('abort', () => rej(new Error('Aborted')), { once: true });
          });
        }
        return { text: 'Completed seat response' };
      });
      const appAbort = createOrcApp({ dbPath: ':memory:', bridge: abortBridge });
      try {
        appAbort.agents.addProvider({
          id: 'openai',
          name: 'OpenAI',
          kind: 'openai-compatible',
          baseUrl: 'https://example.com/v1',
          defaultModel: 'gpt-4o',
          apiKey: 'k',
        });
        appAbort.agents.setDefaultHarnessKind('native');
        appAbort.roles.setCouncilMaster({ harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' });
        appAbort.roles.setCouncilSeat(
          'architect',
          { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
          { preset: 'solo' },
        );
        const sesAbort = appAbort.chat.createMainSession({ domainSlug: 'default' });
        const runPromise = appAbort.delegations.runCouncil('Analyze', {
          domainSlug: 'default',
          parentSessionId: sesAbort.id,
          preset: 'solo',
          signal: masterAbort.signal,
        });
        await masterStarted.promise;
        masterAbort.abort();
        await expect(runPromise).rejects.toThrow();

        const rows = appAbort.store.listRoleDelegations({ roleId: 'council', limit: 5 });
        expect(rows[0]?.status).toBe('cancelled');
        expect(rows[0]?.councilPayload?.seats).toHaveLength(1);
        expect(rows[0]?.councilPayload?.seats[0]?.status).toBe('completed');
        expect(rows[0]?.councilPayload?.seats[0]?.content).toContain('Completed seat response');
      } finally {
        await appAbort.close();
      }

      // B5: specialist forwards isWorkspaceReadOnly to bridge.execute
      let observedReadOnly: boolean | undefined;
      const gateBridge = new FakeBridge(async (req) => {
        observedReadOnly = req.isWorkspaceReadOnly?.();
        return { text: 'Checked under write gate.' };
      });
      const appGate = createOrcApp({ dbPath: ':memory:', bridge: gateBridge });
      try {
        appGate.agents.addProvider({
          id: 'openai',
          name: 'OpenAI',
          kind: 'openai-compatible',
          baseUrl: 'https://example.com/v1',
          defaultModel: 'gpt-4o',
          apiKey: 'k',
        });
        appGate.agents.setDefaultHarnessKind('native');
        await appGate.delegations.runSpecialist('fixer', 'Attempt fix', {
          domainSlug: 'default',
          parentSessionId: session.id,
          permissionMode: 'auto',
          isWorkspaceReadOnly: () => true,
        });
        expect(observedReadOnly).toBe(true);
      } finally {
        await appGate.close();
      }
    } finally {
      await app.close();
    }
  });

  it('persists reviews under orcHome cleanly, avoids same-day overwrites, supports --save-dir, and marks empty output as error/exit 1 (A12)', async () => {
    const repo = await initGitRepo('orc-s48-rev-');
    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'init');
    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a = 2;\n', 'utf8');

    const orcHome = await makeTempDir('orc-s48-rev-home-');
    let nextOutput = '```json\n{"comments":[],"warnings":["[verified] a.ts:1 checked"]}\n```';
    const bridge = new FakeBridge(async () => ({ text: nextOutput }));

    const makeApp = () => {
      const app = createOrcApp({ orcHome, bridge });
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'k',
      });
      app.agents.setDefaultHarnessKind('native');
      return app;
    };

    const app = makeApp();
    try {
      // Two default --save runs on the same day go to orcHome, never dirty repo, and do not overwrite each other
      const r1 = await app.review.runReview({ cwd: repo, mode: 'uncommitted', save: true });
      const r2 = await app.review.runReview({ cwd: repo, mode: 'uncommitted', save: true });

      expect(r1.savedFiles).toBeDefined();
      expect(r2.savedFiles).toBeDefined();
      expect(r1.savedFiles!.outDir).toContain(path.join(orcHome, 'reviews'));
      expect(r1.savedFiles!.outDir).not.toBe(r2.savedFiles!.outDir);

      // Git working tree has only a.ts (no docs/reviews pollution)
      const gitStatus = await git(repo, 'status', '--porcelain');
      expect(gitStatus).toBe('M a.ts');
      await expect(fs.access(path.join(repo, 'docs', 'reviews'))).rejects.toThrow();

      // raw.json includes savedFiles
      const raw1 = JSON.parse(await fs.readFile(r1.savedFiles!.rawPath, 'utf8')) as ReviewReport;
      expect(raw1.savedFiles?.reviewPath).toBe(r1.savedFiles!.reviewPath);

      // INDEX.md appends both rows instead of overwriting
      const indexMd = await fs.readFile(r1.savedFiles!.indexPath, 'utf8');
      const dataRows = indexMd
        .split('\n')
        .filter((l) => l.startsWith('| ') && !l.startsWith('| 日期 ') && !l.startsWith('|---'));
      expect(dataRows).toHaveLength(2);

      // Explicit --save-dir writes into requested directory inside repo
      const r3 = await app.review.runReview({
        cwd: repo,
        mode: 'uncommitted',
        save: true,
        saveDir: 'docs/reviews',
      });
      expect(r3.savedFiles!.outDir).toMatch(/^docs\/reviews\//u);
      await fs.access(path.resolve(repo, r3.savedFiles!.reviewPath));

      // Empty model output -> status: 'empty', explicitNoFindings: false, non-zero CLI exit & ⚠ in INDEX
      nextOutput = '   \n  ';
      const rEmpty = await app.review.runReview({ cwd: repo, mode: 'uncommitted', save: true });
      expect(rEmpty.status).toBe('empty');
      expect(rEmpty.explicitNoFindings).toBe(false);
      const indexAfterEmpty = await fs.readFile(rEmpty.savedFiles!.indexPath, 'utf8');
      expect(indexAfterEmpty).toContain('⚠');
    } finally {
      await app.close();
    }

    // CLI exits with code 1 and ok:false on empty review output
    const cliEmpty = await captureCli(makeApp, ['review', 'uncommitted', '--cwd', repo, '--json']);
    expect(cliEmpty.exitCode).toBe(1);
    const parsedEmpty = JSON.parse(cliEmpty.stdout) as { ok: boolean; report: ReviewReport };
    expect(parsedEmpty.ok).toBe(false);
    expect(parsedEmpty.report.status).toBe('empty');
  });

  it('omits phantom ACP plugin prompt without mcpServers, enforces IPC write gate, supports concurrent MCP calls + cancellation, and cleans IPC file on TUI stop (B11/B13)', async () => {
    const capturedPrompts: Array<string | undefined> = [];
    const bridge = new FakeBridge(async (req) => {
      capturedPrompts.push(req.systemPrompt);
      return { text: 'OK' };
    });

    const app = createOrcApp({ dbPath: ':memory:', bridge });
    try {
      app.agents.updateHarnixSettings({
        defaultKind: 'acp',
        acp: {
          defaultAgentId: 'codex',
          agents: {
            codex: {
              id: 'codex',
              name: 'Codex',
              enabled: true,
              command: 'codex',
              args: [],
              envPassthrough: [],
              cwdPolicy: 'session',
              initTimeoutMs: 5000,
              promptTimeoutMs: 10000,
              idleTimeoutMs: 10000,
              permission: {
                mode: 'ask',
                allowRead: true,
                allowSearch: true,
                allowFetch: true,
                allowWrite: false,
                allowExecute: false,
              },
            },
          },
        },
      });
      const domain = app.domains.resolve('default');
      const session = app.chat.createMainSession({ domainSlug: 'default' });

      // B11: ACP without mcpServers gets NO phantom plugin prompt
      await app.chat.sendMessage({ sessionId: session.id, input: 'hi without mcp' });
      expect(capturedPrompts[0] ?? '').not.toContain('orc_get_state');
      expect(capturedPrompts[0] ?? '').not.toContain('task_set_tree');

      // ACP WITH mcpServers DOES receive plugin prompt
      await app.chat.sendMessage({
        sessionId: session.id,
        input: 'hi with mcp',
        mcpServers: [{ name: 'orc', command: process.execPath, args: ['mcp-bridge'], env: [] }],
      });
      expect(capturedPrompts[1] ?? '').toContain('task_set_tree');

      // B11 + B13: OrcIpcServer enforces isWorkspaceReadOnly + concurrent MCP calls & cancellation
      const slowStarted = createDeferred<void>();
      const slowAbortedDeferred = createDeferred<void>();
      let slowAborted = false;
      app.plugins.register({
        id: 'test-slow',
        name: 'Test Slow',
        description: 'Test slow & fast cancellable tools',
        modes: ['main', 'work_session'],
        createTools: () => [
          {
            pluginId: 'test-slow',
            name: 'test_slow_tool',
            description: 'Slow cancellable tool',
            parameters: { type: 'object', properties: {} },
            tier: 'readonly',
            execute: async (_args, execCtx) => {
              slowStarted.resolve();
              return await new Promise((resolve) => {
                execCtx.signal.addEventListener(
                  'abort',
                  () => {
                    slowAborted = true;
                    slowAbortedDeferred.resolve();
                    resolve({ content: 'aborted', isError: true });
                  },
                  { once: true },
                );
              });
            },
          },
          {
            pluginId: 'test-slow',
            name: 'test_fast_tool',
            description: 'Fast tool',
            parameters: { type: 'object', properties: {} },
            tier: 'readonly',
            execute: async () => ({ content: 'fast-ok', isError: false }),
          },
        ],
      });

      let writeGated = true;
      const processControl: OrcProcessControlPort = {
        getState: () => ({
          activeView: 'main',
          defaultSessionStyle: 'orchestrator',
          mainReasoningEffort: 'low',
          domain: { id: domain.id, slug: domain.slug, name: domain.name, cwd: session.cwd },
          domains: [{ slug: domain.slug, name: domain.name, isActive: true }],
          sessionId: session.id,
          sessionTitle: session.title,
          activeAgentLabel: 'acp:codex',
          permissionMode: 'auto',
          reasoningEffort: 'medium',
          tasksSummary: { scopeType: 'main', scopeId: session.id, total: 0, completed: 0, inProgress: 0 },
        }),
        executeCommand: async (cmd) => ({ ok: true, output: `ran:${cmd}`, stateChanged: true }),
      };

      const ipc = new OrcIpcServer({
        registry: app.plugins,
        getContext: (): AgentPluginContext => ({
          mode: 'work_session',
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: session.id,
          cwd: session.cwd,
          permissionMode: 'auto',
          processControl,
        }),
        isWorkspaceReadOnly: () => writeGated,
      });

      const url = await ipc.start();
      try {
        // Side-effect tool blocked by isWorkspaceReadOnly even in auto mode
        const blockedRes = await fetch(`${url}/tools/call`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ipc.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: 'orc_exec_command',
            arguments: { command: '$main style orchestrator' },
          }),
        });
        const blockedBody = (await blockedRes.json()) as { result: { content: string; isError: boolean } };
        expect(blockedBody.result.isError).toBe(true);
        expect(blockedBody.result.content).toContain('read-only phase gate');

        // B13: MCP bridge handles concurrent fast call while slow call is blocked, then cancels slow call
        const inStream = new PassThrough();
        const outStream = new PassThrough();
        const responses: Array<Record<string, unknown>> = [];
        let buf = '';
        const fastReceived = createDeferred<void>();
        outStream.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as Record<string, unknown>;
            responses.push(parsed);
            if (parsed['id'] === 2) fastReceived.resolve();
          }
        });

        const bridgeDone = runOrcMcpBridge({
          ipcUrl: url,
          ipcToken: ipc.token,
          input: inStream,
          output: outStream,
        });

        // Send slow request id=1
        inStream.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'test_slow_tool', arguments: {} },
          })}\n`,
        );
        await slowStarted.promise;

        // Send fast request id=2 while id=1 is still pending -> MUST return immediately!
        inStream.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'test_fast_tool', arguments: {} },
          })}\n`,
        );
        await fastReceived.promise;
        expect(responses.some((r) => r['id'] === 2)).toBe(true);

        // Send notifications/cancelled for id=1 -> aborts server-side signal and lets bridge finish cleanly
        inStream.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: 1 },
          })}\n`,
        );
        inStream.end();
        await Promise.all([bridgeDone, slowAbortedDeferred.promise]);
        expect(slowAborted).toBe(true);
      } finally {
        await ipc.close();
      }

      // B11: TUI ensureIpcServer single-flight + config file cleaned up after run() resolves
      const terminal = new MemoryTerminal();
      const controller = new OrcTuiController(app, { terminal });
      const runPromise = controller.run();
      const ctrlInternals = controller as unknown as {
        ensureIpcServer: () => Promise<OrcIpcServer>;
      };
      const [srv1, srv2] = await Promise.all([
        ctrlInternals.ensureIpcServer(),
        ctrlInternals.ensureIpcServer(),
      ]);
      expect(srv1).toBe(srv2);
      const cfgPath = srv1.configPath!;
      await fs.access(cfgPath);
      controller.stop();
      await runPromise;
      await expect(fs.access(cfgPath)).rejects.toThrow();
    } finally {
      await app.close();
    }
  });
});
