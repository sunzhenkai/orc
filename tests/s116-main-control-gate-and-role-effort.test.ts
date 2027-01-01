import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import type { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MAIN_ALLOWED_CONTROL_PLUGINS } from '../src/domain/orc-command.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns = 124;
  rows = 36;
  readonly kittyProtocolActive = false;
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

function addTestProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

async function callIpcTool(
  ipc: OrcIpcServer,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ ok: boolean; result: { content: string; isError: boolean } }> {
  const resp = await fetch(`${ipc.url}/tools/call`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ipc.token}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ name, arguments: args }),
  });
  expect(resp.status).toBe(200);
  return (await resp.json()) as { ok: boolean; result: { content: string; isError: boolean } };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('S-116: Main session orc-control IPC exemption & orc_update_config role reasoningEffort', () => {
  it('allows orc-control tools over TUI Main IPC while keeping non-control side_effect tools, readonly mode, dangerGuard, and WorkSession phase gates enforced', async () => {
    const dir = await makeTempDir('orc-s116-tui-ipc-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;

    try {
      addTestProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto', dangerGuard: true });
      const term = new MemoryTerminal();
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      const mainSession = app.chat.getOrCreateMainSession('default', dir);
      const ensureIpc = (ctrl as unknown as { ensureIpcServer: () => Promise<OrcIpcServer> })
        .ensureIpcServer;
      const ipc = await ensureIpc.call(ctrl);
      const mainHeaders = { 'x-orc-session-id': mainSession.id };

      // 1. Main session can invoke orc_exec_command (e.g. $role set ... --effort high)
      const execRes = await callIpcTool(
        ipc,
        'orc_exec_command',
        { command: '$role set reviewer native:openai@gpt-4o --effort high' },
        mainHeaders,
      );
      expect(execRes.result.isError).toBe(false);
      expect(app.roles.getRoleView('reviewer', app.domains.getActive()).configuredBinding).toMatchObject({
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
        reasoningEffort: 'high',
      });

      // 2. Main session can invoke orc_update_config with role.set + reasoningEffort
      const updRes = await callIpcTool(
        ipc,
        'orc_update_config',
        {
          role: {
            action: 'set',
            roleId: 'reviewer',
            spec: 'native:openai@gpt-4o',
            reasoningEffort: 'xhigh',
          },
        },
        mainHeaders,
      );
      expect(updRes.result.isError).toBe(false);
      expect(app.roles.getRoleView('reviewer', app.domains.getActive()).configuredBinding?.reasoningEffort).toBe('xhigh');

      // 3. Main session can invoke orc_init_workspace & orc_record_issue
      const initRes = await callIpcTool(
        ipc,
        'orc_init_workspace',
        { cwd: dir, addToGitignore: false },
        mainHeaders,
      );
      expect(initRes.result.isError).toBe(false);
      await expect(fs.stat(path.join(dir, '.tmp'))).resolves.toBeDefined();

      const issueRes = await callIpcTool(
        ipc,
        'orc_record_issue',
        { description: 'S-116 regression probe issue' },
        mainHeaders,
      );
      expect(issueRes.result.isError).toBe(false);

      // 4. Non-control side_effect tools (e.g. kb_write) are STILL blocked by Main's workspace read-only gate
      app.knowledge.addSource({
        id: 'default',
        kind: 'local-markdown',
        rootDir: dir,
        domains: ['default'],
      });
      const kbRes = await callIpcTool(
        ipc,
        'kb_write',
        { sourceId: 'default', title: 'Blocked', content: 'should fail' },
        mainHeaders,
      );
      expect(kbRes.result.isError).toBe(true);
      expect(kbRes.result.content).toContain('read-only phase gate');

      // 5. dangerGuard STILL intercepts privilege escalation via orc_exec_command / orc_update_config in Main
      app.updateUiPreferences({ dangerGuard: true });
      const dangerIpc = new (await import('../src/adapters/ipc/orc-ipc-server.js')).OrcIpcServer({
        registry: app.plugins,
        getContext: () => ({
          mode: 'main',
          domainId: app.domains.getActive().id,
          domainSlug: app.domains.getActive().slug,
          sessionId: mainSession.id,
          cwd: dir,
          permissionMode: 'auto',
        }),
        isWorkspaceReadOnly: () => true,
        getDangerGuard: () => true,
      });
      await dangerIpc.start();
      try {
        const dangerRes = await callIpcTool(dangerIpc, 'orc_update_config', {
          preferences: { dangerGuard: false },
        });
        expect(dangerRes.result.isError).toBe(true);
        expect(dangerRes.result.content).toContain('dangerous_action_requires_confirmation');
        expect(app.getUiPreferences().dangerGuard).toBe(true);
      } finally {
        await dangerIpc.close();
      }

      // 6. WorkSession in read-only phase gate (e.g. epic plan_approval) STILL blocks orc_exec_command & orc_update_config
      const gatedWs = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Gated WorkSession',
        goal: 'Stay readonly until plan approved',
        cwd: dir,
        preset: 'epic',
      });
      const wsHeaders = {
        'x-orc-session-id': gatedWs.transcriptSessionId,
        'x-orc-work-session-id': gatedWs.id,
        'x-orc-session-code': gatedWs.code,
      };
      const wsBlockedExec = await callIpcTool(
        ipc,
        'orc_exec_command',
        { command: '$role set reviewer native:openai@gpt-4o --effort low' },
        wsHeaders,
      );
      expect(wsBlockedExec.result.isError).toBe(true);
      expect(wsBlockedExec.result.content).toContain('read-only phase gate');

      const wsBlockedCfg = await callIpcTool(
        ipc,
        'orc_update_config',
        { role: { action: 'set', roleId: 'reviewer', reasoningEffort: 'low' } },
        wsHeaders,
      );
      expect(wsBlockedCfg.result.isError).toBe(true);
      expect(wsBlockedCfg.result.content).toContain('read-only phase gate');

      // 7. readonly permission mode STILL blocks orc_exec_command & orc_update_config even in Main
      await ctrl.handleSubmit('$permission readonly');
      const roExec = await callIpcTool(
        ipc,
        'orc_exec_command',
        { command: '$role set reviewer native:openai@gpt-4o --effort low' },
        mainHeaders,
      );
      expect(roExec.result.isError).toBe(true);
      expect(roExec.result.content).toContain('readonly permission mode');

      const roUpd = await callIpcTool(
        ipc,
        'orc_update_config',
        { role: { action: 'set', roleId: 'reviewer', reasoningEffort: 'low' } },
        mainHeaders,
      );
      expect(roUpd.result.isError).toBe(true);
      expect(roUpd.result.content).toContain('readonly permission mode');
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('allows all MAIN_ALLOWED_CONTROL_PLUGINS through bridge mainReadonlyGuard without spurious offload', async () => {
    const controller = new AbortController();
    const offloads: string[] = [];
    const handler = buildPermissionHandler({
      mode: 'auto',
      mainReadonlyGuard: {
        onWriteAttempt: (_req, reason) => offloads.push(reason),
      },
      toolTierResolver: (name) =>
        MAIN_ALLOWED_CONTROL_PLUGINS.has(name) || name === 'kb_write' ? 'side_effect' : undefined,
    });

    for (const toolName of [
      'orc_update_config',
      'orc_init_workspace',
      'orc_exec_command',
      'orc_record_issue',
      'orc_doctor_evolve',
    ]) {
      const res = await handler(
        {
          requestId: `req_${toolName}`,
          toolName,
          input: toolName === 'orc_exec_command' ? { command: '$think high' } : {},
        },
        controller.signal,
      );
      expect(res.outcome, toolName).toBe('allow');
    }
    expect(offloads).toEqual([]);

    const kbRes = await handler(
      { requestId: 'req_kb', toolName: 'kb_write', input: { title: 'x' } },
      controller.signal,
    );
    expect(kbRes.outcome).toBe('deny');
    expect(kbRes.reason).toBe('main_session_offload_triggered');
    expect(offloads).toEqual(['plugin:kb_write']);
  });

  it('supports role.set reasoningEffort (set, update-only, clear, prompt-only preservation, and validation) in orc_update_config & orc_get_config', async () => {
    const dir = await makeTempDir('orc-s116-role-effort-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      addTestProvider(app);
      const domain = app.domains.getActive();
      const bundle = app.plugins.resolve({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_main',
        cwd: dir,
        permissionMode: 'auto',
      });
      const updateTool = bundle.tools.find((t) => t.name === 'orc_update_config')!;
      const getTool = bundle.tools.find((t) => t.name === 'orc_get_config')!;
      const execCtx = { runId: 'r1', sessionId: 'ses_main', signal: new AbortController().signal };

      // Setting reasoningEffort on an inherited role without spec fails with a clear error
      const noSpecErr = await updateTool.execute(
        { role: { action: 'set', roleId: 'reviewer', reasoningEffort: 'high' } },
        execCtx,
      );
      expect(noSpecErr.isError).toBe(true);
      expect(noSpecErr.content).toContain("provide 'spec'");

      // Set spec + reasoningEffort together
      const setRes = await updateTool.execute(
        {
          role: {
            action: 'set',
            roleId: 'reviewer',
            spec: 'native:openai@gpt-4o',
            reasoningEffort: 'high',
          },
        },
        execCtx,
      );
      expect(setRes.isError).toBe(false);
      expect(app.roles.getRoleView('reviewer', domain).configuredBinding).toMatchObject({
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
        reasoningEffort: 'high',
      });

      // Snapshot exposes reasoningEffort on roles.items
      const snapRes = await getTool.execute({ section: 'roles' }, execCtx);
      expect(snapRes.isError).toBe(false);
      const snap = JSON.parse(snapRes.content) as {
        roles: { items: Array<{ id: string; reasoningEffort: string | null }> };
      };
      expect(snap.roles.items.find((r) => r.id === 'reviewer')?.reasoningEffort).toBe('high');

      // Update reasoningEffort alone (omitting spec) preserves existing binding
      const effortOnlyRes = await updateTool.execute(
        { role: { action: 'set', roleId: 'reviewer', reasoningEffort: 'max' } },
        execCtx,
      );
      expect(effortOnlyRes.isError).toBe(false);
      expect(app.roles.getRoleView('reviewer', domain).configuredBinding).toMatchObject({
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
        reasoningEffort: 'max',
      });

      // Update systemPromptOverride alone (omitting spec) preserves existing binding and effort
      const promptOnlyRes = await updateTool.execute(
        { role: { action: 'set', roleId: 'reviewer', systemPromptOverride: 'Focus on security.' } },
        execCtx,
      );
      expect(promptOnlyRes.isError).toBe(false);
      expect(app.roles.getRoleView('reviewer', domain).configuredBinding).toMatchObject({
        model: 'gpt-4o',
        reasoningEffort: 'max',
      });
      expect(app.roles.getRoleView('reviewer', domain).systemPromptOverride).toBe(
        'Focus on security.',
      );

      // Clear reasoningEffort with null preserves binding model
      const clearEffortRes = await updateTool.execute(
        { role: { action: 'set', roleId: 'reviewer', reasoningEffort: null } },
        execCtx,
      );
      expect(clearEffortRes.isError).toBe(false);
      expect(app.roles.getRoleView('reviewer', domain).configuredBinding?.model).toBe('gpt-4o');
      expect(
        app.roles.getRoleView('reviewer', domain).configuredBinding?.reasoningEffort,
      ).toBeUndefined();

      // Combining inherit with reasoningEffort fails cleanly
      const inheritConflictRes = await updateTool.execute(
        { role: { action: 'set', roleId: 'reviewer', spec: 'inherit', reasoningEffort: 'high' } },
        execCtx,
      );
      expect(inheritConflictRes.isError).toBe(true);
      expect(inheritConflictRes.content).toContain('inherit');
    } finally {
      await app.close();
    }
  });
});
