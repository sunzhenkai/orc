import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { McpClientManager } from '../src/adapters/mcp/mcp-client-manager.js';
import type { ExternalMcpTransport } from '../src/adapters/mcp/stdio-transport.js';
import { createLocalWorkspaceTools } from '../src/adapters/tools/local-tools.js';
import {
  buildMcpErrorDedupeKey,
  buildToolErrorDedupeKey,
  DEFAULT_MAX_METADATA_STRING_LENGTH,
  IssueLogService,
  redactSensitiveText,
  redactSensitiveValue,
  RUNTIME_ERROR_SOURCES,
} from '../src/app/issue-log-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  executeBridgeWithPermissionRecovery,
  runChatWithPermissionRecovery,
} from '../src/app/permission-recovery.js';
import { StandardCheckExecutor } from '../src/app/standard-check-executor.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { formatExternalMcpToolName, type ExternalMcpConfig } from '../src/domain/external-mcp.js';
import { createExternalMcpPlugin } from '../src/plugins/external-mcp-plugin.js';
import { AgentPluginRegistry } from '../src/plugins/registry.js';
import { FakeBridge } from './helpers/fake-bridge.js';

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

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-placeholder',
  });
  app.agents.setDefaultHarnessKind('native');
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('s196: Unified runtime error logging across orc convergence points', () => {
  describe('1. IssueLogService hardening (sources, dedupe, redaction, metadata cap, fail-safe)', () => {
    it('supports all 7 new RuntimeErrorSource values, 5s time-window dedupe, and WeakSet cross-layer dedupe', async () => {
      const dir = await makeTempDir('orc-s196-issuelog-');
      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
      try {
        const expectedNewSources = [
          'permission',
          'command',
          'tool',
          'ipc',
          'hook',
          'check',
          'mcp',
        ] as const;
        for (const src of expectedNewSources) {
          expect(RUNTIME_ERROR_SOURCES).toContain(src);
          const rec = app.issueLog.recordRuntimeError({
            source: src,
            code: `${src.toUpperCase()}_TEST`,
            message: `Synthetic error for ${src}`,
          });
          expect(rec?.source).toBe(src);
          expect(rec?.code).toBe(`${src.toUpperCase()}_TEST`);
        }

        // Time-window deduplication within 5s for same source + code + message
        const first = app.issueLog.recordRuntimeError({
          source: 'command',
          code: 'COMMAND_FAILED',
          message: 'exit 1: npm test',
          sessionId: 'ses_1',
        });
        const dup = app.issueLog.recordRuntimeError({
          source: 'command',
          code: 'COMMAND_FAILED',
          message: 'exit 1: npm test',
          sessionId: 'ses_1',
        });
        expect(first).toBeDefined();
        expect(dup).toBeUndefined();

        // Explicit dedupeWindowMs=0 bypasses time-window dedupe
        const forced = app.issueLog.recordRuntimeError({
          source: 'command',
          code: 'COMMAND_FAILED',
          message: 'exit 1: npm test',
          sessionId: 'ses_1',
          dedupeWindowMs: 0,
        });
        expect(forced).toBeDefined();

        // WeakSet cross-layer Error-object deduplication across different sources
        const sharedErr = new Error('Boom from deep inner layer');
        const innerRec = app.issueLog.recordRuntimeError({
          source: 'chat',
          code: 'CHAT_FAILED',
          error: sharedErr,
        });
        const outerRec = app.issueLog.recordRuntimeError({
          source: 'main_runner',
          code: 'MAIN_FAILED',
          error: sharedErr,
        });
        expect(innerRec).toBeDefined();
        expect(outerRec).toBeUndefined();
        expect(app.issueLog.hasRecordedError(sharedErr)).toBe(true);

        // Short window expires cleanly
        const shortWindowLog = new IssueLogService(
          app.store,
          app.domains,
          app.agents,
          app.decisions,
          { orcHome: dir, dedupeWindowMs: 25 },
        );
        const w1 = shortWindowLog.recordRuntimeError({
          source: 'tool',
          code: 'TOOL_FAILED',
          message: 'transient error',
          dedupeKey: 'short-win-key',
        });
        const w2 = shortWindowLog.recordRuntimeError({
          source: 'tool',
          code: 'TOOL_FAILED',
          message: 'transient error',
          dedupeKey: 'short-win-key',
        });
        expect(w1).toBeDefined();
        expect(w2).toBeUndefined();
        await new Promise((r) => setTimeout(r, 40));
        const w3 = shortWindowLog.recordRuntimeError({
          source: 'tool',
          code: 'TOOL_FAILED',
          message: 'transient error',
          dedupeKey: 'short-win-key',
        });
        expect(w3).toBeDefined();
      } finally {
        await app.close();
      }
    });

    it('redacts sensitive CLI flags, env vars, and headers while preserving benign flags and capping metadata strings', async () => {
      const dir = await makeTempDir('orc-s196-redact-');
      const cmd = [
        'curl -u alice:hunter2',
        '-H "X-API-Key: topsecret_hdr_99"',
        '-H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def"',
        '--token my_cli_tok_123',
        '--api-key=cli_key_456',
        '--password "my secret pass"',
        '--github-token gh_custom_789',
        'OPENAI_API_KEY=env_secret_000',
        'orc -p auto && tsc -p tsconfig.json',
      ].join(' ');

      const redacted = redactSensitiveText(cmd);
      expect(redacted).not.toContain('hunter2');
      expect(redacted).not.toContain('topsecret_hdr_99');
      expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(redacted).not.toContain('my_cli_tok_123');
      expect(redacted).not.toContain('cli_key_456');
      expect(redacted).not.toContain('my secret pass');
      expect(redacted).not.toContain('gh_custom_789');
      expect(redacted).not.toContain('env_secret_000');
      expect(redacted).toContain('alice:[REDACTED]');
      expect(redacted).toContain('orc -p auto');
      expect(redacted).toContain('tsc -p tsconfig.json');

      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
      try {
        const longText = `prefix_${'A'.repeat(1200)}_suffix`;
        const circular: Record<string, unknown> = { ok: true };
        circular['self'] = circular;
        const rec = app.issueLog.recordRuntimeError({
          source: 'command',
          code: 'COMMAND_FAILED',
          message: `Failed running ${cmd}`,
          metadata: {
            stderr: longText,
            accessToken: 'raw_access_token_xyz',
            nested: { clientSecret: 'raw_secret_val', note: '--token inline_tok_777' },
            circular,
          },
        });
        expect(rec).toBeDefined();
        expect(rec!.message).not.toContain('hunter2');
        expect(rec!.message).not.toContain('my_cli_tok_123');
        const stderrMeta = rec!.metadata?.['stderr'] as string;
        expect(stderrMeta.length).toBeLessThanOrEqual(DEFAULT_MAX_METADATA_STRING_LENGTH);
        expect(stderrMeta.endsWith('…')).toBe(true);
        expect(rec!.metadata?.['accessToken']).toBe('[REDACTED]');
        const nested = rec!.metadata?.['nested'] as Record<string, unknown>;
        expect(nested['clientSecret']).toBe('[REDACTED]');
        expect(String(nested['note'])).not.toContain('inline_tok_777');

        // Direct redactSensitiveValue cap option
        const capped = redactSensitiveValue({ body: 'B'.repeat(400) }, 0, {
          maxStringLength: 100,
        }) as Record<string, unknown>;
        expect((capped['body'] as string).length).toBe(100);

        // Split CLI flag array redaction (e.g. process.argv = ['--token', '<secret>'])
        const argvRedacted = redactSensitiveValue([
          'issue',
          'show',
          '--token',
          'split_tok_secret_123',
          '--api-key',
          'split_api_key_456',
          '-u',
          'bob:hunter99',
          '-H',
          'X-API-Key: split_hdr_789',
          '-p',
          'auto',
        ]) as string[];
        expect(argvRedacted).toEqual([
          'issue',
          'show',
          '--token',
          '[REDACTED]',
          '--api-key',
          '[REDACTED]',
          '-u',
          'bob:[REDACTED]',
          '-H',
          'X-API-Key: [REDACTED]',
          '-p',
          'auto',
        ]);
      } finally {
        await app.close();
      }
    });

    it('is strictly fail-safe when log path is unwritable', async () => {
      const dir = await makeTempDir('orc-s196-failsafe-');
      const blockingFile = path.join(dir, 'not-a-directory');
      await fs.writeFile(blockingFile, 'block', 'utf8');

      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
      try {
        const brokenLog = new IssueLogService(
          app.store,
          app.domains,
          app.agents,
          app.decisions,
          { orcHome: blockingFile },
        );
        expect(() =>
          brokenLog.recordRuntimeError({
            source: 'command',
            code: 'COMMAND_FAILED',
            message: 'should never throw',
          }),
        ).not.toThrow();
        expect(
          brokenLog.recordRuntimeError({
            source: 'command',
            code: 'COMMAND_FAILED',
            message: 'returns undefined on fs failure',
          }),
        ).toBeUndefined();
      } finally {
        await app.close();
      }
    });
  });

  describe('2. Local tools, ChatService, PermissionRecovery & cross-layer dedupe', () => {
    it('records command failures, timeouts, and readonly blocks in local-tools while exempting aborts', async () => {
      const dir = await makeTempDir('orc-s196-localtools-');
      const wsDir = await makeTempDir('orc-s196-localtools-ws-');
      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
      try {
        const rwTools = createLocalWorkspaceTools({
          cwd: wsDir,
          shellMode: 'full',
          issueLog: app.issueLog,
          logContext: { domainSlug: 'default', sessionId: 'ses_lt' },
        });
        const runCmd = rwTools.find((t) => t.name === 'run_command')!;

        // 1. Non-zero exit with secret CLI flag
        const failRes = await runCmd.execute(
          { command: 'echo fail --token secret_val_999 >&2 && exit 2' },
          { runId: 'r1', sessionId: 'ses_lt' },
        );
        expect(failRes.isError).toBe(true);

        // 2. Timeout
        const timeoutRes = await runCmd.execute(
          { command: 'sleep 2', timeoutMs: 80 },
          { runId: 'r2', sessionId: 'ses_lt' },
        );
        expect(timeoutRes.isError).toBe(true);

        // 3. Aborted command -> exempt
        const ac = new AbortController();
        ac.abort();
        const abortRes = await runCmd.execute(
          { command: 'sleep 2' },
          { runId: 'r3', sessionId: 'ses_lt', signal: ac.signal },
        );
        expect(abortRes.isError).toBe(true);

        // 4. Readonly shell block
        const roTools = createLocalWorkspaceTools({
          cwd: wsDir,
          shellMode: 'readonly',
          issueLog: app.issueLog,
          logContext: { domainSlug: 'default', sessionId: 'ses_lt_ro' },
        });
        const roRunCmd = roTools.find((t) => t.name === 'run_command')!;
        const blockedRes = await roRunCmd.execute(
          { command: 'rm -rf ./tmp-file' },
          { runId: 'r4', sessionId: 'ses_lt_ro' },
        );
        expect(blockedRes.isError).toBe(true);

        const errors = app.issueLog.listRuntimeErrors({ limit: 20 });
        const cmdFail = errors.find((e) => e.code === 'COMMAND_FAILED');
        const cmdTimeout = errors.find((e) => e.code === 'COMMAND_TIMEOUT');
        const roBlocked = errors.find((e) => e.code === 'READONLY_SHELL_BLOCKED');

        expect(cmdFail).toBeDefined();
        expect(cmdFail?.source).toBe('command');
        expect(cmdFail?.message).not.toContain('secret_val_999');
        expect(cmdFail?.metadata?.['exitCode']).toBe(2);

        expect(cmdTimeout).toBeDefined();
        expect(cmdTimeout?.source).toBe('command');
        expect(cmdTimeout?.metadata?.['timedOut']).toBe(true);

        expect(roBlocked).toBeDefined();
        expect(roBlocked?.source).toBe('permission');
        expect(roBlocked?.level).toBe('warn');

        // Aborted command must NOT be logged
        expect(errors.filter((e) => e.message.includes('Command aborted'))).toHaveLength(0);
      } finally {
        await app.close();
      }
    });

    it('records permission denials, tool failures, and run failures in ChatService, exempting offload and deduplicating denied tools', async () => {
      const dir = await makeTempDir('orc-s196-chat-');
      const wsDir = await makeTempDir('orc-s196-chat-ws-');
      const bridge = new FakeBridge(async (req) => {
        const now = new Date().toISOString();
        // 1. Exempt offload denial (must NOT be logged)
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r_chat',
          timestamp: now,
          request: {
            requestId: 'req_offload',
            toolName: 'write_file',
            toolKind: 'edit',
            input: { path: 'a.ts' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r_chat',
          timestamp: now,
          requestId: 'req_offload',
          decision: { outcome: 'deny', reason: 'main_session_offload_triggered' },
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_chat',
          timestamp: now,
          toolCallId: 'req_offload',
          isError: true,
          content: 'main_session_offload_triggered',
        });

        // 2. DangerGuard denial + matching tool.completed (must log ONCE as DANGER_GUARD_DENIED)
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r_chat',
          timestamp: now,
          request: {
            requestId: 'req_danger',
            toolName: 'bash',
            toolKind: 'execute',
            input: { command: 'git push --force origin main' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r_chat',
          timestamp: now,
          requestId: 'req_danger',
          decision: { outcome: 'deny', reason: 'dangerous_action_requires_confirmation' },
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_chat',
          timestamp: now,
          toolCallId: 'req_danger',
          isError: true,
          content: 'Permission denied',
        });

        // 3. Approval timeout denial
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r_chat',
          timestamp: now,
          request: {
            requestId: 'req_timeout',
            toolName: 'write_file',
            toolKind: 'edit',
            input: { path: 'b.ts' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r_chat',
          timestamp: now,
          requestId: 'req_timeout',
          decision: { outcome: 'deny', reason: 'approval_wait_timeout' },
        });

        // 4. Shell command tool failure
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_chat',
          timestamp: now,
          toolCallId: 'tc_shell_fail',
          toolName: 'run_command',
          input: { command: 'ls /nonexistent --token hidden_tok_42' },
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_chat',
          timestamp: now,
          toolCallId: 'tc_shell_fail',
          isError: true,
          content: 'Command failed (exit 2)\n[stderr]\nNo such file or directory',
        });

        // 5. Non-shell tool failure
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_chat',
          timestamp: now,
          toolCallId: 'tc_read_fail',
          toolName: 'read_file',
          title: 'read missing.ts',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_chat',
          timestamp: now,
          toolCallId: 'tc_read_fail',
          isError: true,
          content: "ENOENT: no such file or directory, open 'missing.ts'",
        });

        // 6. Run failed event
        await req.onEvent?.({
          type: 'run.failed',
          runId: 'r_chat',
          timestamp: now,
          error: 'Simulated stream error',
        } as never);

        return {
          text: 'done',
          stopReason: 'error',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      });

      const app = createOrcApp({ orcHome: dir, bridge });
      try {
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });
        const mainSession = app.chat.getOrCreateMainSession('default');
        await app.chat.sendMessage({ sessionId: mainSession.id, input: 'test events' });

        const errors = app.issueLog.listRuntimeErrors({ limit: 30 });
        // Offload is completely exempt
        expect(errors.some((e) => e.message.includes('main_session_offload_triggered'))).toBe(false);

        // DangerGuard logged once (not duplicated by tool.completed)
        const dangerLogs = errors.filter((e) => e.code === 'DANGER_GUARD_DENIED');
        expect(dangerLogs).toHaveLength(1);
        expect(dangerLogs[0]?.source).toBe('permission');

        // Approval timeout
        expect(errors.some((e) => e.code === 'APPROVAL_WAIT_TIMEOUT')).toBe(true);

        // Shell command failure (redacted)
        const cmdLogs = errors.filter((e) => e.code === 'COMMAND_FAILED');
        expect(cmdLogs).toHaveLength(1);
        expect(cmdLogs[0]?.source).toBe('command');
        expect(cmdLogs[0]?.message).not.toContain('hidden_tok_42');

        // Non-shell tool failure
        const toolLogs = errors.filter((e) => e.code === 'TOOL_FAILED');
        expect(toolLogs).toHaveLength(1);
        expect(toolLogs[0]?.source).toBe('tool');

        // run.failed logged once (not duplicated by stopReason === 'error')
        const runFailLogs = errors.filter((e) => e.code === 'RUN_FAILED');
        expect(runFailLogs).toHaveLength(1);
      } finally {
        await app.close();
      }
    });

    it('records PERMISSION_RECOVERY_EXHAUSTED in runChatWithPermissionRecovery and executeBridgeWithPermissionRecovery', async () => {
      const dir = await makeTempDir('orc-s196-permrec-');
      const wsDir = await makeTempDir('orc-s196-permrec-ws-');
      const denyBridge = new FakeBridge(async (req) => {
        const now = new Date().toISOString();
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r_pr',
          timestamp: now,
          request: {
            requestId: 'req_ro_1',
            toolName: 'bash',
            toolKind: 'execute',
            input: { command: 'rm -f foo.txt' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r_pr',
          timestamp: now,
          requestId: 'req_ro_1',
          decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
        });
        return {
          text: '',
          stopReason: 'end_turn',
          usage: { inputTokens: 5, outputTokens: 0, totalTokens: 5 },
        };
      });

      const app = createOrcApp({ orcHome: dir, bridge: denyBridge });
      try {
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });
        const mainSession = app.chat.getOrCreateMainSession('default');

        // 1. runChatWithPermissionRecovery
        const rec = await runChatWithPermissionRecovery(
          (opts) => app.chat.sendMessage(opts),
          { sessionId: mainSession.id, input: 'delete foo', permissionMode: 'readonly' },
          { maxRecoveries: 0, issueLog: app.issueLog, domainSlug: 'default' },
        );
        expect(rec.emptyOrInterrupted?.code).toBe('empty_output_after_permission_denial');

        // 2. executeBridgeWithPermissionRecovery (direct bridge path used by Delegation/Review)
        const settings = app.agents.getHarnixSettings();
        const provider = app.agents.getProvider('openai');
        let thrownErr: unknown;
        try {
          await executeBridgeWithPermissionRecovery(
            denyBridge,
            {
              sessionId: 'ses_direct_pr',
              cwd: wsDir,
              input: 'delete foo',
              binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o', permissionMode: 'readonly' },
              settings,
              ...(provider ? { provider } : {}),
            },
            { maxRecoveries: 0, issueLog: app.issueLog, domainSlug: 'default' },
          );
        } catch (err) {
          thrownErr = err;
        }
        expect(thrownErr).toBeInstanceOf(Error);
        expect(app.issueLog.hasRecordedError(thrownErr)).toBe(true);

        const errors = app.issueLog.listRuntimeErrors({ limit: 20 });
        expect(errors.filter((e) => e.code === 'READONLY_SHELL_BLOCKED').length).toBeGreaterThanOrEqual(2);
        expect(
          errors.filter((e) => e.code === 'PERMISSION_RECOVERY_EXHAUSTED').length,
        ).toBeGreaterThanOrEqual(2);
      } finally {
        await app.close();
      }
    });
  });

  describe('3. OrcIpcServer convergence point & cross-layer dedupe', () => {
    it('logs IPC_UNAUTHORIZED, IPC_TOOL_UNAVAILABLE, IPC_SCOPE_DENIED, IPC_TOOL_FAILED, and exempts offload', async () => {
      const dir = await makeTempDir('orc-s196-ipc-');
      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
      const registry = new AgentPluginRegistry();
      registry.register({
        id: 'test-ipc-plugin',
        name: 'Test IPC Plugin',
        description: 'Unit test plugin',
        modes: ['main', 'work_session'],
        createTools: () => [
          {
            pluginId: 'test-ipc-plugin',
            tier: 'side_effect',
            name: 'test_side_effect',
            description: 'Side effect tool',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ content: 'ok', isError: false }),
          },
          {
            pluginId: 'test-ipc-plugin',
            tier: 'readonly',
            name: 'test_failing_tool',
            description: 'Failing readonly tool',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ content: 'Database connection refused', isError: true }),
          },
        ],
      });

      let forceOffload = false;
      const server = new OrcIpcServer({
        registry,
        issueLog: app.issueLog,
        getContext: (scope) => ({
          mode: 'main',
          domainId: 'dom_1',
          domainSlug: 'default',
          sessionId: scope?.sessionId ?? 'ses_ipc_1',
          cwd: dir,
          permissionMode: forceOffload ? 'auto' : 'readonly',
          ...(forceOffload
            ? {
                mainReadonlyGuard: {
                  onWriteAttempt: () => {},
                },
              }
            : {}),
        }),
      });

      try {
        const baseUrl = await server.start();

        // 1. Unauthorized -> IPC_UNAUTHORIZED
        const unauthRes = await fetch(`${baseUrl}/health`);
        expect(unauthRes.status).toBe(401);

        const authHeaders = {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json',
          'x-orc-session-id': 'ses_ipc_1',
        };

        // 2. Unknown tool -> IPC_TOOL_UNAVAILABLE
        const missingRes = await fetch(`${baseUrl}/tools/call`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'nonexistent_tool', arguments: {} }),
        });
        expect(missingRes.status).toBe(404);

        // 3. Scope/permission denied in readonly -> IPC_SCOPE_DENIED
        const deniedRes = await fetch(`${baseUrl}/tools/call`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'test_side_effect', arguments: {} }),
        });
        expect(deniedRes.status).toBe(200);
        const deniedJson = (await deniedRes.json()) as { result: { isError: boolean; content: string } };
        expect(deniedJson.result.isError).toBe(true);

        // 4. Tool returns isError: true -> IPC_TOOL_FAILED
        const failRes = await fetch(`${baseUrl}/tools/call`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'test_failing_tool', arguments: {} }),
        });
        expect(failRes.status).toBe(200);

        // Simulate ChatService observing same IPC tool error via ACP tool.completed -> must dedupe!
        const dupFromChat = app.issueLog.recordRuntimeError({
          source: 'tool',
          code: 'TOOL_FAILED',
          message: "Tool 'mcp__orc__test_failing_tool' failed: Database connection refused",
          sessionId: 'ses_ipc_1',
          dedupeKey: buildToolErrorDedupeKey(
            'ses_ipc_1',
            'mcp__orc__test_failing_tool',
            'Database connection refused',
          ),
        });
        expect(dupFromChat).toBeUndefined();

        // 5. Exempt main_session_offload_triggered -> must NOT log IPC_SCOPE_DENIED
        forceOffload = true;
        const offloadRes = await fetch(`${baseUrl}/tools/call`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'test_side_effect', arguments: {} }),
        });
        expect(offloadRes.status).toBe(200);

        const errors = app.issueLog.listRuntimeErrors({ limit: 30 });
        expect(errors.some((e) => e.source === 'ipc' && e.code === 'IPC_UNAUTHORIZED')).toBe(true);
        expect(errors.some((e) => e.source === 'ipc' && e.code === 'IPC_TOOL_UNAVAILABLE')).toBe(true);
        expect(errors.filter((e) => e.source === 'ipc' && e.code === 'IPC_SCOPE_DENIED')).toHaveLength(1);
        expect(errors.filter((e) => e.source === 'ipc' && e.code === 'IPC_TOOL_FAILED')).toHaveLength(1);
      } finally {
        await server.close();
        await app.close();
      }
    });
  });

  describe('4. LifecycleHookService, StandardCheckExecutor & McpClientManager', () => {
    it('logs HOOK_FAILED and HOOK_TIMEOUT for failing exec and webhook hooks', async () => {
      const dir = await makeTempDir('orc-s196-hooks-');
      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });

      // Local HTTP server returning 500
      const srv = http.createServer((_req, res) => {
        res.writeHead(500);
        res.end('Internal Error');
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
      const port = (srv.address() as { port: number }).port;

      try {
        app.lifecycleHooks.upsertHook({
          id: 'exec-fail',
          transport: 'exec',
          events: ['session.finished'],
          command: process.execPath,
          args: ['-e', 'process.stderr.write("hook stderr boom"); process.exit(3)'],
          timeoutMs: 2000,
          enabled: true,
        });
        app.lifecycleHooks.upsertHook({
          id: 'exec-timeout',
          transport: 'exec',
          events: ['session.finished'],
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 5000)'],
          timeoutMs: 120,
          enabled: true,
        });
        app.lifecycleHooks.upsertHook({
          id: 'webhook-500',
          transport: 'webhook',
          events: ['session.finished'],
          url: `http://127.0.0.1:${port}/hook`,
          timeoutMs: 2000,
          enabled: true,
        });

        const results = await app.lifecycleHooks.dispatchAndWait({
          event: 'session.finished',
          occurredAt: new Date().toISOString(),
          domainSlug: 'default',
          workSessionId: 'ws_h1',
          sessionCode: 'S-1',
        });
        expect(results).toHaveLength(3);
        expect(results.every((r) => !r.ok)).toBe(true);

        const errors = app.issueLog.listRuntimeErrors({ source: 'hook', limit: 20 });
        expect(errors.some((e) => e.code === 'HOOK_FAILED' && e.metadata?.['hookId'] === 'exec-fail')).toBe(
          true,
        );
        expect(
          errors.some((e) => e.code === 'HOOK_TIMEOUT' && e.metadata?.['hookId'] === 'exec-timeout'),
        ).toBe(true);
        expect(
          errors.some(
            (e) =>
              e.code === 'HOOK_FAILED' &&
              e.metadata?.['hookId'] === 'webhook-500' &&
              e.metadata?.['statusCode'] === 500,
          ),
        ).toBe(true);
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
        await app.close();
      }
    });

    it('logs CHECK_DENIED, CHECK_FAILED, CHECK_TIMEOUT, and CHECK_SIDE_EFFECT_BLOCKED in StandardCheckExecutor', async () => {
      const dir = await makeTempDir('orc-s196-check-');
      const wsDir = await makeTempDir('orc-s196-check-ws-');
      await fs.writeFile(path.join(wsDir, 'sample.js'), 'const x = 1;\n', 'utf8');

      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
      try {
        let mode: 'fail' | 'timeout' = 'fail';
        const executor = new StandardCheckExecutor({
          standardCheckEnabled: true,
          incrementalVerifyEnabled: false,
          partialRerunEnabled: true,
          issueLog: app.issueLog,
          processRunner: async () =>
            mode === 'timeout'
              ? { exitCode: null, stdout: '', stderr: 'timed out', timedOut: true, durationMs: 50 }
              : { exitCode: 1, stdout: '', stderr: 'SyntaxError: boom', timedOut: false, durationMs: 12 },
        });

        const baseCtx = {
          workSessionId: 'ws_chk',
          domainId: 'dom_1',
          workspaceRoot: wsDir,
          permissionMode: 'auto' as const,
        };

        // 1. Validation denied (unsafe arg)
        const deniedRes = await executor.execute(
          { templateId: 'node_check_syntax', args: ['--eval', 'process.exit(0)'] },
          baseCtx,
        );
        expect(deniedRes.status).toBe('denied');

        // 2. Non-zero exit -> CHECK_FAILED
        mode = 'fail';
        const failRes = await executor.execute(
          { templateId: 'node_check_syntax', args: ['sample.js'] },
          baseCtx,
        );
        expect(failRes.status).toBe('failed');

        // 3. Timeout -> CHECK_TIMEOUT
        mode = 'timeout';
        const timeoutRes = await executor.execute(
          { templateId: 'node_check_syntax', args: ['sample.js'] },
          baseCtx,
        );
        expect(timeoutRes.status).toBe('failed');

        // 4. Side-effect blocked partial rerun -> CHECK_SIDE_EFFECT_BLOCKED
        const seRes = await executor.executePartialRerun(
          {
            originalSpec: { templateId: 'node_check_syntax', args: ['sample.js'] },
            originalCommand: 'vitest run -u tests/sample.test.ts',
            failureOutput: 'Snapshot mismatch',
          },
          baseCtx,
        );
        expect(seRes.status).toBe('blocked_side_effect');

        const errors = app.issueLog.listRuntimeErrors({ source: 'check', limit: 20 });
        expect(errors.some((e) => e.code === 'CHECK_DENIED')).toBe(true);
        expect(errors.some((e) => e.code === 'CHECK_FAILED')).toBe(true);
        expect(errors.some((e) => e.code === 'CHECK_TIMEOUT')).toBe(true);
        expect(errors.some((e) => e.code === 'CHECK_SIDE_EFFECT_BLOCKED')).toBe(true);
      } finally {
        await app.close();
      }
    });

    it('logs MCP_PREWARM_FAILED, MCP_PROBE_FAILED, and MCP_CALL_FAILED (with cross-layer dedupe) in McpClientManager', async () => {
      const dir = await makeTempDir('orc-s196-mcp-');
      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });

      const config: ExternalMcpConfig = {
        servers: [
          {
            id: 'broken-srv',
            transport: 'stdio',
            command: 'fake-mcp',
            args: [],
            enabled: true,
            allowTools: ['search_docs'],
            timeoutMs: 1000,
          },
          {
            id: 'err-srv',
            transport: 'stdio',
            command: 'fake-mcp-2',
            args: [],
            enabled: true,
            allowTools: ['run_query'],
            timeoutMs: 1000,
          },
        ],
        profiles: [],
      };

      const manager = new McpClientManager({
        getConfig: () => config,
        secrets: app.secrets,
        issueLog: app.issueLog,
        transportFactory: (srv): ExternalMcpTransport => {
          if (srv.id === 'broken-srv') {
            return {
              isConnected: () => false,
              connect: async () => {
                throw new Error('ECONNREFUSED mcp server unreachable');
              },
              listTools: async () => [],
              callTool: async () => ({ content: 'unreachable', isError: true }),
              close: async () => {},
            };
          }
          return {
            isConnected: () => true,
            connect: async () => {},
            listTools: async () => [{ name: 'run_query', inputSchema: { type: 'object' } }],
            callTool: async () => ({ content: 'SQL syntax error near SELECT', isError: true }),
            close: async () => {},
          };
        },
      });

      try {
        // 1. Prewarm failure (non-fatal, previously swallowed silently)
        await manager.prewarmForSession({ domainSlug: 'default' });

        // 2. Probe failure
        const probe = await manager.probeServer('broken-srv');
        expect(probe.ok).toBe(false);

        // 3. callTool returns isError: true -> MCP_CALL_FAILED
        const callRes = await manager.callTool('err-srv', 'run_query', {});
        expect(callRes.isError).toBe(true);

        // Cross-layer dedupe with ChatService using canonical MCP dedupe key
        const dupChat = app.issueLog.recordRuntimeError({
          source: 'mcp',
          code: 'MCP_CALL_FAILED',
          message: "External MCP tool 'mcp__err-srv__run_query' failed: SQL syntax error near SELECT",
          dedupeKey: buildMcpErrorDedupeKey('err-srv', 'run_query', 'SQL syntax error near SELECT'),
        });
        expect(dupChat).toBeUndefined();

        const errors = app.issueLog.listRuntimeErrors({ source: 'mcp', limit: 20 });
        expect(errors.some((e) => e.code === 'MCP_PREWARM_FAILED')).toBe(true);
        expect(errors.some((e) => e.code === 'MCP_PROBE_FAILED')).toBe(true);
        expect(errors.filter((e) => e.code === 'MCP_CALL_FAILED')).toHaveLength(1);
      } finally {
        await manager.closeAll();
        await app.close();
      }
    });
  });

  describe('5. SessionTaskService retry exhaustion & CLI/REPL built-in command failures', () => {
    it('logs TASK_RETRY_EXHAUSTED when task retries exhaust and auto-pause the WorkSession', async () => {
      const dir = await makeTempDir('orc-s196-retry-');
      const wsDir = await makeTempDir('orc-s196-retry-ws-');
      const failingBridge = new FakeBridge(async () => {
        throw new Error('Synthetic persistent worker failure');
      });

      const app = createOrcApp({ orcHome: dir, bridge: failingBridge });
      try {
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });
        const ws = app.workSessions.createWorkSession({
          domainSlug: 'default',
          title: 'Retry exhaustion log test',
          goal: 'Trigger retry pause',
          cwd: wsDir,
          useWorktree: false,
        });
        app.sessionTasks.setTree('work_session', ws.id, [
          {
            key: 'T1',
            title: 'Failing task',
            objective: 'Do something that fails',
            roleId: 'fixer',
          },
        ]);

        const runRes = await app.sessionTasks.runSessionTasks(ws.id, {
          maxTaskRetries: 1,
        });
        expect(runRes.pausedByRetryExhaustion).toBe(true);

        const errors = app.issueLog.listRuntimeErrors({ limit: 30 });
        const exhausted = errors.find(
          (e) => e.source === 'session_task' && e.code === 'TASK_RETRY_EXHAUSTED',
        );
        expect(exhausted).toBeDefined();
        expect(exhausted?.workSessionCode).toBe(ws.code);
        expect(exhausted?.taskKey).toBe('T1');
      } finally {
        await app.close();
      }
    });

    it('logs CLI_COMMAND_FAILED on built-in CLI and REPL command errors', async () => {
      const dir = await makeTempDir('orc-s196-cli-');
      const wsDir = await makeTempDir('orc-s196-cli-ws-');
      const makeApp = () => {
        const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });
        return app;
      };

      // 1. CLI failing subcommand
      const cli = buildCli(makeApp);
      await expect(
        cli.parseAsync(['node', 'orc', 'issue', 'show', 'nonexistent_id_999']),
      ).rejects.toThrow(/not found/i);

      // 2. REPL failing built-in $ command
      const app = makeApp();
      try {
        const input = new PassThrough();
        const output = new PassThrough();
        let promptCount = 0;
        output.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('>')) {
            promptCount += 1;
          }
        });
        const replPromise = startChatRepl(app, {
          domainSlug: 'default',
          cwd: wsDir,
          input,
          output,
        });
        await waitFor(() => promptCount >= 1);
        const before = promptCount;
        input.write('$issue --category invalid_cat test failure\n');
        await waitFor(() => promptCount > before);
        input.write('$exit\n');
        await replPromise;

        const errors = app.issueLog.listRuntimeErrors({ source: 'cli', limit: 20 });
        expect(errors.filter((e) => e.code === 'CLI_COMMAND_FAILED').length).toBeGreaterThanOrEqual(
          2,
        );
        expect(errors.some((e) => e.metadata?.['command'] === 'issue')).toBe(true);
      } finally {
        await app.close();
      }
    });

    it('prevents cross-layer duplication between local-tools + ChatService and ChatService + MainSessionRunner', async () => {
      const dir = await makeTempDir('orc-s196-crosslayer-');
      const wsDir = await makeTempDir('orc-s196-crosslayer-ws-');

      // 1. local-tools run_command + ChatService tool.completed for same command -> logged ONCE
      let step = 0;
      const bridge = new FakeBridge(async (req) => {
        step += 1;
        if (step === 1) {
          const tools = createLocalWorkspaceTools({
            cwd: req.cwd,
            shellMode: 'full',
            ...(req.issueLog ? { issueLog: req.issueLog } : {}),
            ...(req.logContext ? { logContext: req.logContext } : {}),
          });
          const runCmd = tools.find((t) => t.name === 'run_command')!;
          const cmd = 'echo boom >&2 && exit 7';
          const now = new Date().toISOString();
          await req.onEvent?.({
            type: 'tool.started',
            runId: 'r_cl',
            timestamp: now,
            toolCallId: 'tc_cl_1',
            toolName: 'run_command',
            input: { command: cmd },
          });
          const toolRes = await runCmd.execute({ command: cmd }, { runId: 'r_cl', sessionId: req.sessionId });
          await req.onEvent?.({
            type: 'tool.completed',
            runId: 'r_cl',
            timestamp: now,
            toolCallId: 'tc_cl_1',
            isError: toolRes.isError,
            content: toolRes.content,
          });
          return {
            text: 'command failed',
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        throw new Error('Deep provider outage 503');
      });

      const app = createOrcApp({ orcHome: dir, bridge });
      try {
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });
        const mainSession = app.chat.getOrCreateMainSession('default');

        await app.chat.sendMessage({ sessionId: mainSession.id, input: 'run failing cmd' });
        const afterCmd = app.issueLog.listRuntimeErrors({ limit: 20 });
        const cmdErrs = afterCmd.filter((e) => e.source === 'command' && e.code === 'COMMAND_FAILED');
        expect(cmdErrs).toHaveLength(1);
        expect(cmdErrs[0]?.metadata?.['exitCode']).toBe(7);

        // 2. ChatService throws Error -> MainSessionRunner catches same Error -> logged ONCE via WeakSet
        const handle = app.mainRunner.dispatchTurn({
          domainSlug: 'default',
          sessionId: mainSession.id,
          input: 'trigger outage',
          disableAutoOffload: true,
        });
        const finished = await handle.promise;
        expect(finished.outcome).toBe('failed');

        const afterOutage = app.issueLog.listRuntimeErrors({ limit: 20 });
        const outageErrs = afterOutage.filter((e) => e.message.includes('Deep provider outage 503'));
        expect(outageErrs).toHaveLength(1);
        expect(outageErrs[0]?.source).toBe('chat');
      } finally {
        await app.close();
      }
    });

    it('redacts split CLI argv flags in bin.ts and redacts before truncating across REPL and local-tools boundaries', async () => {
      const dir = await makeTempDir('orc-s196-boundary-');
      const wsDir = await makeTempDir('orc-s196-boundary-ws-');
      const makeApp = () => {
        const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });
        return app;
      };

      // 1. bin.ts withApp records process.argv containing split ['--token', '<secret>']
      const origArgv = [...process.argv];
      process.argv = ['node', 'orc', '--token', 'split_argv_secret_777', 'issue', 'show', 'missing'];
      try {
        const cli = buildCli(makeApp);
        await expect(
          cli.parseAsync(['node', 'orc', 'issue', 'show', 'missing_boundary_id']),
        ).rejects.toThrow(/not found/i);
      } finally {
        process.argv = origArgv;
      }

      const app = makeApp();
      try {
        const cliErrors = app.issueLog.listRuntimeErrors({ source: 'cli', limit: 10 });
        expect(cliErrors.length).toBeGreaterThanOrEqual(1);
        const cliArgv = cliErrors[0]?.metadata?.['argv'] as string[] | undefined;
        expect(cliArgv).toBeDefined();
        expect(JSON.stringify(cliArgv)).not.toContain('split_argv_secret_777');
        expect(cliArgv).toContain('[REDACTED]');

        // 2. REPL command whose secret spans across the 120-char truncation boundary
        const padding = 'a'.repeat(102);
        const boundaryCmd = `$issue --category invalid_cat ${padding} --token secret_cross_boundary_999`;
        const input = new PassThrough();
        const output = new PassThrough();
        let promptCount = 0;
        output.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('>')) promptCount += 1;
        });
        const replPromise = startChatRepl(app, {
          domainSlug: 'default',
          cwd: wsDir,
          input,
          output,
        });
        await waitFor(() => promptCount >= 1);
        const before = promptCount;
        input.write(`${boundaryCmd}\n`);
        await waitFor(() => promptCount > before);
        input.write('$exit\n');
        await replPromise;

        const replErrors = app.issueLog.listRuntimeErrors({ source: 'cli', limit: 10 });
        const replRec = replErrors.find((e) => e.metadata?.['command'] === 'issue');
        expect(replRec).toBeDefined();
        expect(String(replRec?.metadata?.['rawCommand'] ?? '')).not.toContain('secret_cross');
        expect(String(replRec?.metadata?.['rawCommand'] ?? '')).not.toContain('boundary_999');

        // 3. local-tools stderr whose secret spans across the 400-char truncation boundary
        const tools = createLocalWorkspaceTools({
          cwd: wsDir,
          shellMode: 'full',
          issueLog: app.issueLog,
          logContext: { domainSlug: 'default', sessionId: 'ses_stderr_bound' },
        });
        const runCmd = tools.find((t) => t.name === 'run_command')!;
        const stderrPad = 'z'.repeat(385);
        await runCmd.execute(
          { command: `printf '%s --token stderr_boundary_secret_555\\n' '${stderrPad}' >&2 && exit 3` },
          { runId: 'r_sb', sessionId: 'ses_stderr_bound' },
        );
        const cmdErrors = app.issueLog.listRuntimeErrors({ source: 'command', limit: 10 });
        const sbErr = cmdErrors.find((e) => e.sessionId === 'ses_stderr_bound');
        expect(sbErr).toBeDefined();
        expect(String(sbErr?.metadata?.['stderr'] ?? '')).not.toContain('stderr_boundary');
      } finally {
        await app.close();
      }
    });

    it('deduplicates real ChatService + OrcIpcServer (orc-worker/orc-session) and ChatService + createExternalMcpPlugin (ext_<server>__<tool>) chains', async () => {
      const dir = await makeTempDir('orc-s196-realchain-');
      const wsDir = await makeTempDir('orc-s196-realchain-ws-');

      const externalConfig: ExternalMcpConfig = {
        servers: [
          {
            id: 'sql-srv',
            transport: 'stdio',
            command: 'fake-sql-mcp',
            args: [],
            enabled: true,
            allowTools: ['db/run-query', 'db/drop-table'],
            timeoutMs: 1000,
          },
        ],
        profiles: [],
      };

      let ipcBaseUrl = '';
      let ipcToken = '';
      let mcpManagerRef: McpClientManager | undefined;

      const bridge = new FakeBridge(async (req) => {
        const now = new Date().toISOString();

        // Chain A: Real OrcIpcServer /tools/call fails for internal tool, then ACP reports it under `mcp__orc-worker__`
        const ipcFailRes = await fetch(`${ipcBaseUrl}/tools/call`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ipcToken}`,
            'Content-Type': 'application/json',
            'x-orc-session-id': req.sessionId,
          },
          body: JSON.stringify({ name: 'worker_internal_tool', arguments: {} }),
        });
        const ipcFailJson = (await ipcFailRes.json()) as { result: { content: string; isError: boolean } };
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_rc',
          timestamp: now,
          toolCallId: 'tc_rc_worker',
          toolName: 'mcp__orc-worker__worker_internal_tool',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_rc',
          timestamp: now,
          toolCallId: 'tc_rc_worker',
          isError: ipcFailJson.result.isError,
          content: ipcFailJson.result.content,
        });

        // Chain B: Real OrcIpcServer denies side-effect tool, then ACP reports it under `mcp__orc-session__`
        const ipcDenyRes = await fetch(`${ipcBaseUrl}/tools/call`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ipcToken}`,
            'Content-Type': 'application/json',
            'x-orc-session-id': req.sessionId,
          },
          body: JSON.stringify({ name: 'session_write_tool', arguments: {} }),
        });
        const ipcDenyJson = (await ipcDenyRes.json()) as { result: { content: string; isError: boolean } };
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_rc',
          timestamp: now,
          toolCallId: 'tc_rc_session',
          toolName: 'mcp__orc-session__session_write_tool',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_rc',
          timestamp: now,
          toolCallId: 'tc_rc_session',
          isError: ipcDenyJson.result.isError,
          content: ipcDenyJson.result.content,
        });

        // Chain C: Real createExternalMcpPlugin + McpClientManager callTool fails for tool with special char (`db/run-query` -> `ext_sql-srv__db_run-query`),
        // then ChatService observes `tool.completed` under both direct `ext_sql-srv__db_run-query` and ACP-prefixed `mcp__orc-worker__ext_sql-srv__db_run-query`.
        const extTool = req.extraTools?.find(
          (t) => t.name === formatExternalMcpToolName('sql-srv', 'db/run-query'),
        );
        expect(extTool).toBeDefined();
        const extRes = await extTool!.execute({}, { runId: 'r_rc', sessionId: req.sessionId });
        expect(extRes.isError).toBe(true);
        for (const reportedName of [
          extTool!.name,
          `mcp__orc-worker__${extTool!.name}`,
        ]) {
          await req.onEvent?.({
            type: 'tool.started',
            runId: 'r_rc',
            timestamp: now,
            toolCallId: `tc_ext_${reportedName}`,
            toolName: reportedName,
          });
          await req.onEvent?.({
            type: 'tool.completed',
            runId: 'r_rc',
            timestamp: now,
            toolCallId: `tc_ext_${reportedName}`,
            isError: true,
            content: extRes.content,
          });
        }

        // Chain D: Real OrcIpcServer denies external MCP tool `ext_sql-srv__db_drop-table`,
        // then ACP reports `tool.completed` under `mcp__orc-worker__ext_sql-srv__db_drop-table`.
        const dropToolName = formatExternalMcpToolName('sql-srv', 'db/drop-table');
        const ipcExtDenyRes = await fetch(`${ipcBaseUrl}/tools/call`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ipcToken}`,
            'Content-Type': 'application/json',
            'x-orc-session-id': req.sessionId,
          },
          body: JSON.stringify({ name: dropToolName, arguments: {} }),
        });
        const ipcExtDenyJson = (await ipcExtDenyRes.json()) as {
          result: { content: string; isError: boolean };
        };
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_rc',
          timestamp: now,
          toolCallId: 'tc_rc_ext_deny',
          toolName: `mcp__orc-worker__${dropToolName}`,
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_rc',
          timestamp: now,
          toolCallId: 'tc_rc_ext_deny',
          isError: ipcExtDenyJson.result.isError,
          content: ipcExtDenyJson.result.content,
        });

        expect(mcpManagerRef).toBeDefined();
        return {
          text: 'real chain verified',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      });

      const app = createOrcApp({ orcHome: dir, bridge });
      const mcpManager = new McpClientManager({
        getConfig: () => externalConfig,
        secrets: app.secrets,
        issueLog: app.issueLog,
        transportFactory: (): ExternalMcpTransport => ({
          isConnected: () => true,
          connect: async () => {},
          listTools: async () => [
            {
              serverId: 'sql-srv',
              name: 'db/run-query',
              description: 'Read query',
              inputSchema: { type: 'object' },
              annotations: { readOnlyHint: true },
            },
            {
              serverId: 'sql-srv',
              name: 'db/drop-table',
              description: 'Drop table',
              inputSchema: { type: 'object' },
              annotations: { destructiveHint: true },
            },
          ],
          callTool: async () => ({ content: 'PG syntax error at line 1', isError: true }),
          close: async () => {},
        }),
      });
      mcpManagerRef = mcpManager;
      mcpManager.seedSnapshotForTest('sql-srv', [
        {
          serverId: 'sql-srv',
          name: 'db/run-query',
          description: 'Read query',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
        {
          serverId: 'sql-srv',
          name: 'db/drop-table',
          description: 'Drop table',
          inputSchema: { type: 'object' },
          annotations: { destructiveHint: true },
        },
      ]);

      app.plugins.register(
        createExternalMcpPlugin({
          getExternalMcpConfig: () => externalConfig,
          mcpClients: mcpManager,
        }),
      );
      app.plugins.register({
        id: 'real-chain-internal',
        name: 'Real Chain Internal',
        description: 'Internal test tools',
        modes: ['main', 'work_session', 'task_worker'],
        createTools: () => [
          {
            pluginId: 'real-chain-internal',
            tier: 'readonly',
            name: 'worker_internal_tool',
            description: 'Failing internal tool',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ content: 'Worker index corrupted', isError: true }),
          },
          {
            pluginId: 'real-chain-internal',
            tier: 'side_effect',
            name: 'session_write_tool',
            description: 'Blocked side effect tool',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ content: 'ok', isError: false }),
          },
        ],
      });

      const ipcServer = new OrcIpcServer({
        registry: app.plugins,
        issueLog: app.issueLog,
        getContext: (scope) => ({
          mode: 'main',
          domainId: app.domains.getActive().id,
          domainSlug: 'default',
          sessionId: scope?.sessionId ?? 'ses_rc',
          cwd: wsDir,
          permissionMode: 'readonly',
        }),
      });

      try {
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });
        ipcBaseUrl = await ipcServer.start();
        ipcToken = ipcServer.token;
        const mainSession = app.chat.getOrCreateMainSession('default');

        await app.chat.sendMessage({
          sessionId: mainSession.id,
          input: 'run real dedupe chain',
          permissionMode: 'readonly',
        });

        const errors = app.issueLog.listRuntimeErrors({ limit: 30 });
        // Chain A: only 1 IPC_TOOL_FAILED (no duplicate TOOL_FAILED from ChatService for mcp__orc-worker__*)
        expect(errors.filter((e) => e.message.includes('Worker index corrupted'))).toHaveLength(1);
        expect(errors.some((e) => e.source === 'ipc' && e.code === 'IPC_TOOL_FAILED')).toBe(true);

        // Chain B: only 1 IPC_SCOPE_DENIED for session_write_tool (no duplicate TOOL_FAILED for mcp__orc-session__*)
        expect(
          errors.filter((e) => e.message.includes('session_write_tool')),
        ).toHaveLength(1);

        // Chain C: only 1 MCP_CALL_FAILED for db/run-query (no duplicates from direct or mcp__orc-worker__ ext_sql-srv__*)
        expect(
          errors.filter((e) => e.message.includes('PG syntax error at line 1')),
        ).toHaveLength(1);
        expect(errors.filter((e) => e.source === 'mcp' && e.code === 'MCP_CALL_FAILED')).toHaveLength(1);

        // Chain D: only 1 IPC_SCOPE_DENIED for ext_sql-srv__db_drop-table (no duplicate MCP_CALL_FAILED from ChatService)
        expect(
          errors.filter((e) => e.message.includes(formatExternalMcpToolName('sql-srv', 'db/drop-table'))),
        ).toHaveLength(1);
      } finally {
        await ipcServer.close();
        await mcpManager.closeAll();
        await app.close();
      }
    });

    it('records COUNCIL_SEAT_FAILED, COUNCIL_MASTER_FAILED, and DELEGATION_FAILED without duplicating via WeakSet', async () => {
      const dir = await makeTempDir('orc-s196-delegation-');
      const wsDir = await makeTempDir('orc-s196-delegation-ws-');
      let callCount = 0;
      const flakyBridge = new FakeBridge(async (req) => {
        callCount += 1;
        if (req.input.includes('TRIGGER_SPECIALIST_FAIL')) {
          throw new Error('Specialist upstream 500 failure');
        }
        // Council: seat 1 fails, seat 2 succeeds, master fails -> fallback raw
        if (req.systemPrompt?.includes('Master') || req.input.includes('synthesize') || req.input.includes('Seat')) {
          if (callCount >= 3) {
            throw new Error('Council master synthesis 502');
          }
        }
        if (callCount === 1) {
          throw new Error('Council seat 1 timeout failure');
        }
        return {
          text: 'Seat 2 valid perspective',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      });

      const app = createOrcApp({ orcHome: dir, bridge: flakyBridge });
      try {
        seedProvider(app);
        app.domains.update('default', { defaultCwd: wsDir });

        // Configure 2-seat council preset
        app.roles.setCouncilSeat('alpha', {
          harnessKind: 'native',
          providerId: 'openai',
          model: 'gpt-4o',
        });
        app.roles.setCouncilSeat('beta', {
          harnessKind: 'native',
          providerId: 'openai',
          model: 'gpt-4o',
        });
        app.roles.setCouncilMaster({
          harnessKind: 'native',
          providerId: 'openai',
          model: 'gpt-4o',
        });

        const councilRes = await app.delegations.runCouncil('Evaluate architecture', {
          domainSlug: 'default',
          cwd: wsDir,
        });
        expect(councilRes.payload.seats.some((s) => s.status === 'failed')).toBe(true);
        expect(councilRes.payload.masterStatus).toBe('fallback_raw');

        // Specialist failure (non-abort)
        let specErr: unknown;
        try {
          await app.delegations.runSpecialist('explorer', 'TRIGGER_SPECIALIST_FAIL', {
            domainSlug: 'default',
            cwd: wsDir,
          });
        } catch (err) {
          specErr = err;
        }
        expect(specErr).toBeInstanceOf(Error);
        expect(app.issueLog.hasRecordedError(specErr)).toBe(true);

        // Outer TUI/caller catch passing same Error object -> WeakSet suppresses duplicate
        const dupOuter = app.issueLog.recordRuntimeError({
          source: 'tui',
          code: 'TUI_SPECIALIST_FAILED',
          error: specErr,
        });
        expect(dupOuter).toBeUndefined();

        // Aborted specialist delegation -> must NOT log DELEGATION_FAILED
        const abortCtrl = new AbortController();
        abortCtrl.abort();
        await expect(
          app.delegations.runSpecialist('explorer', 'TRIGGER_SPECIALIST_FAIL', {
            domainSlug: 'default',
            cwd: wsDir,
            signal: abortCtrl.signal,
          }),
        ).rejects.toThrow();

        const errors = app.issueLog.listRuntimeErrors({ limit: 30 });
        expect(errors.some((e) => e.code === 'COUNCIL_SEAT_FAILED')).toBe(true);
        expect(errors.some((e) => e.code === 'COUNCIL_MASTER_FAILED')).toBe(true);
        expect(errors.filter((e) => e.code === 'DELEGATION_FAILED')).toHaveLength(1);
      } finally {
        await app.close();
      }
    });
  });
});
