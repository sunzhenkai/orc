import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpAgentEntry } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPermissionHandler,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type { WorkSessionLiveView } from '../src/app/work-session-runner.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s149-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-s149',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

const dummyAcpEntry: AcpAgentEntry = {
  id: 'antigravity',
  name: 'Antigravity',
  command: 'agy',
  args: ['acp'],
  enabled: true,
  envPassthrough: [],
  cwdPolicy: 'session',
  initTimeoutMs: 10_000,
  promptTimeoutMs: 0,
  idleTimeoutMs: 120_000,
  permission: {
    mode: 'auto',
    allowRead: true,
    allowSearch: true,
    allowFetch: true,
    allowWrite: true,
    allowExecute: true,
  },
};

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-149: Decouple orchestration-only guard from readonly shell & fix TUI/prompt guidance', () => {
  it('blocks file-write tools with work_session_orchestration_only in auto mode while routing shell execute through acpReadonlyOnly and dangerGuard (deterministic + grey-zone)', async () => {
    const signal = new AbortController().signal;
    const greyZoneCalls: string[] = [];

    const handler = buildPermissionHandler({
      mode: 'auto',
      isOrchestrationOnly: () => true,
      assessGreyZoneDanger: async (req) => {
        const cmd =
          typeof req.input === 'object' && req.input !== null
            ? String(
                (req.input as Record<string, unknown>)['CommandLine'] ??
                  (req.input as Record<string, unknown>)['command'] ??
                  '',
              )
            : '';
        greyZoneCalls.push(cmd);
        if (cmd.includes('python3 -c') || cmd.includes('DELETE FROM')) {
          return {
            category: 'data_destructive',
            reasonKey: 'danger.greyZone',
            matched: cmd,
          };
        }
        return undefined;
      },
    });

    // 1. Direct file write tools and unknown non-read-only tools are still mechanically blocked
    for (const [toolName, toolKind] of [
      ['edit_file', 'edit'],
      ['write_file', 'edit'],
      ['delete_file', 'delete'],
      ['custom_mutate_tool', 'other'],
    ] as const) {
      const dec = await handler(
        { requestId: `w_${toolName}`, toolName, toolKind, input: { path: 'src/demo.ts' } },
        signal,
      );
      expect(dec.outcome, toolName).toBe('deny');
      expect(dec.reason, toolName).toBe('work_session_orchestration_only');
    }

    // 2. Diagnostic scripts and regular non-dangerous commands are allowed in auto mode
    const scriptCmd =
      'python3 /workspace/.agents/skills/ops-diag/scripts/inspect_metrics.py --id 42 --hours 6';
    const scriptDec = await handler(
      {
        requestId: 'exec_script',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: scriptCmd },
      },
      signal,
    );
    expect(scriptDec.outcome).toBe('allow');

    const regularDec = await handler(
      {
        requestId: 'exec_regular',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: 'pnpm typecheck' },
      },
      signal,
    );
    expect(regularDec.outcome).toBe('allow');

    // 3. Deterministic high-risk commands still fail closed via dangerGuard
    for (const cmd of ['rm -rf /tmp/s149-danger', 'git push origin main']) {
      const dec = await handler(
        {
          requestId: `danger_${cmd}`,
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: cmd },
        },
        signal,
      );
      expect(dec.outcome, cmd).toBe('deny');
      expect(dec.reason, cmd).toBe('dangerous_action_requires_confirmation');
    }

    // 4. Grey-zone callback still upgrades ambiguous scripts to require confirmation
    const pyInlineCmd = 'python3 -c "import os; os.remove(\'a.txt\')"';
    for (const cmd of [pyInlineCmd, 'sqlite3 app.db "DELETE FROM items"']) {
      const dec = await handler(
        {
          requestId: `grey_${cmd}`,
          toolName: 'run_command',
          toolKind: 'execute',
          input: { CommandLine: cmd },
        },
        signal,
      );
      expect(dec.outcome, cmd).toBe('deny');
      expect(dec.reason, cmd).toBe('dangerous_action_requires_confirmation');
    }
    expect(greyZoneCalls).toContain(scriptCmd);
    expect(greyZoneCalls).toContain(pyInlineCmd);

    // 5. acpReadonlyOnly is still strictly enforced when enabled
    const acpRoHandler = buildPermissionHandler({
      mode: 'auto',
      acpEntry: dummyAcpEntry,
      acpReadonlyOnly: true,
      isOrchestrationOnly: () => true,
    });
    const acpRoExec = await acpRoHandler(
      {
        requestId: 'acp_ro_exec',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: scriptCmd },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      signal,
    );
    expect(acpRoExec.outcome).toBe('deny');
  });

  it('blocks file edits with work_session_orchestration_only and routes execute to onAsk in ask mode', async () => {
    const signal = new AbortController().signal;
    const asked: Array<{ toolName: string; kind: string }> = [];

    const askHandler = buildPermissionHandler({
      mode: 'ask',
      isOrchestrationOnly: () => true,
      onAsk: async (req, kind) => {
        asked.push({ toolName: req.toolName, kind });
        return 'allow_once';
      },
    });

    const editDec = await askHandler(
      { requestId: 'ask_edit', toolName: 'edit_file', toolKind: 'edit', input: { path: 'a.ts' } },
      signal,
    );
    expect(editDec.outcome).toBe('deny');
    expect(editDec.reason).toBe('work_session_orchestration_only');
    expect(asked).toHaveLength(0);

    const execDec = await askHandler(
      {
        requestId: 'ask_exec',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: 'python3 scripts/check.py' },
      },
      signal,
    );
    expect(execDec.outcome).toBe('allow');
    expect(execDec.reason).toBe('user_allowed_once');
    expect(asked).toEqual([{ toolName: 'run_command', kind: 'execute' }]);

    // Without onAsk, ask mode still fails closed (never silently allows)
    const nonInteractiveAsk = buildPermissionHandler({
      mode: 'ask',
      isOrchestrationOnly: () => true,
    });
    const deniedExec = await nonInteractiveAsk(
      {
        requestId: 'ask_noninteractive',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: 'python3 scripts/check.py' },
      },
      signal,
    );
    expect(deniedExec.outcome).toBe('deny');
    expect(deniedExec.reason).toBe('non_interactive_ask_denied');
  });

  it('keeps phaseGate (isWorkspaceReadOnly) and readonly mode strictly blocking non-whitelisted shell commands', async () => {
    const signal = new AbortController().signal;
    const scriptCmd =
      'python3 /workspace/.agents/skills/ops-diag/scripts/inspect_metrics.py --id 42 --hours 6';

    const phaseGateHandler = buildPermissionHandler({
      mode: 'auto',
      isWorkspaceReadOnly: () => true,
      isOrchestrationOnly: () => true,
    });
    const phaseGateDec = await phaseGateHandler(
      {
        requestId: 'pg_py',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: scriptCmd },
      },
      signal,
    );
    expect(phaseGateDec.outcome).toBe('deny');
    expect(phaseGateDec.reason).toBe('workspace_readonly_phase_gate');

    const readonlyHandler = buildPermissionHandler({
      mode: 'readonly',
      isOrchestrationOnly: () => true,
    });
    const readonlyDec = await readonlyHandler(
      {
        requestId: 'ro_py',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: scriptCmd },
      },
      signal,
    );
    expect(readonlyDec.outcome).toBe('deny');
    expect(readonlyDec.reason).toBe('readonly_shell_denied');
  });

  it('renders distinct single-icon transitionNotes per denial reason and deduplicates legacy leading ↻ icons in MessageFeedComponent', async () => {
    const scenarios = [
      {
        name: 'orchestration-only denial',
        toolName: 'edit_file',
        reason: 'work_session_orchestration_only',
        expectedText: '↻ 检测到任务会话纯编排门禁拦截导致空回复，正在自动续跑…',
        forbiddenText: '只读门禁',
      },
      {
        name: 'phase gate readonly denial',
        toolName: 'run_command',
        reason: 'workspace_readonly_phase_gate',
        expectedText: '↻ 检测到只读门禁拦截导致空回复，正在自动续跑…',
        forbiddenText: '纯编排门禁',
      },
      {
        name: 'non-readonly / empty reason fallback',
        toolName: 'run_command',
        reason: undefined,
        expectedText: '↻ 检测到权限门禁拦截导致空回复，正在自动续跑…',
        forbiddenText: '只读门禁',
      },
    ] as const;

    for (const s of scenarios) {
      const dir = makeTempDir('orc-s149-notes-');
      let turn = 0;
      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        turn += 1;
        if (turn === 1) {
          await req.onEvent?.({
            type: 'permission.requested',
            runId: 'r1',
            sequence: 1,
            timestamp: new Date().toISOString(),
            request: { requestId: 'p1', toolName: s.toolName, title: 'target' },
          });
          await req.onEvent?.({
            type: 'permission.resolved',
            runId: 'r1',
            sequence: 2,
            timestamp: new Date().toISOString(),
            requestId: 'p1',
            decision: s.reason ? { outcome: 'deny', reason: s.reason } : { outcome: 'deny' },
          });
          return { text: '' };
        }
        return { text: '已续跑完成。' };
      });
      const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
      openApps.push(app);
      seedProvider(app);

      let capturedLiveView: WorkSessionLiveView | undefined;
      const unsubscribe = app.workSessionRunner.subscribe((ev) => {
        if ('view' in ev && ev.view && (ev.view.stream.transitionNotes?.length ?? 0) > 0) {
          capturedLiveView = ev.view;
        }
      });

      const handle = app.workSessionRunner.dispatchTurn({
        title: s.name,
        goal: s.name,
        input: s.name,
        cwd: dir,
      });
      const finished = await handle.promise;
      unsubscribe();
      expect(finished.outcome, s.name).toBe('completed');

      expect(capturedLiveView, s.name).toBeDefined();
      expect(capturedLiveView!.stream.transitionNotes).toHaveLength(1);
      expect(capturedLiveView!.stream.transitionNotes![0]!.message.startsWith('↻')).toBe(false);

      const feed = new MessageFeedComponent();
      feed.attachBackgroundLiveView(capturedLiveView!, 'task');
      const rendered = stripAnsi(feed.render(120).join('\n'));
      expect(rendered, s.name).toContain(s.expectedText);
      expect(rendered, s.name).not.toContain('↻ ↻');
      expect(rendered, s.name).not.toContain(s.forbiddenText);
    }

    // Legacy note already carrying leading '↻ ' (or even '↻ ↻ ') is also deduplicated by MessageFeedComponent
    const legacyFeed = new MessageFeedComponent();
    const ast = legacyFeed.startAssistantMessage('native:openai@gpt-4o');
    ast.transitionNotes = [
      { afterToolCount: 0, message: '↻ 旧格式自动续跑提示' },
      { afterToolCount: 0, message: '↻ ↻ 重复前缀提示' },
    ];
    ast.text = '完成';
    ast.status = 'done';
    const legacyOut = stripAnsi(legacyFeed.render(120).join('\n'));
    expect(legacyOut).toContain('↻ 旧格式自动续跑提示');
    expect(legacyOut).toContain('↻ 重复前缀提示');
    expect(legacyOut).not.toContain('↻ ↻');
  });

  it('guides Layer 2 prompts and recovery prompts with @helper/@fixer/@designer and readonly role boundaries instead of routing scripts to @explorer', async () => {
    const dir = makeTempDir('orc-s149-prompts-');
    const seenInputs: string[] = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenInputs.push(req.input);
      if (seenInputs.length === 1) {
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r1',
          sequence: 1,
          timestamp: new Date().toISOString(),
          request: { requestId: 'p1', toolName: 'edit_file', title: 'src/app.ts' },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r1',
          sequence: 2,
          timestamp: new Date().toISOString(),
          requestId: 'p1',
          decision: { outcome: 'deny', reason: 'work_session_orchestration_only' },
        });
        return { text: '' };
      }
      return { text: '已改为委派 @fixer 执行。' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvider(app);

    const finished = await app.workSessionRunner.dispatchTurn({
      preset: 'ship',
      title: '提示引导回归测试',
      goal: '检查 Layer 2 提示与恢复提示',
      input: '修改 src/app.ts',
      cwd: dir,
    }).promise;
    expect(finished.outcome).toBe('completed');
    expect(seenInputs).toHaveLength(2);

    // Recovery prompt guides to writable roles and clarifies readonly role boundary
    const recoveryPrompt = seenInputs[1]!;
    expect(recoveryPrompt).toContain('@fixer');
    expect(recoveryPrompt).toContain('@designer');
    expect(recoveryPrompt).toContain('@helper');
    expect(recoveryPrompt).toContain('严格只读');
    expect(recoveryPrompt).not.toContain('如 `@fixer`/`@designer`/`@explorer`');

    // Layer 2 system prompt includes helper role, readonly role warning, and preserves required anchors
    const ws = app.workSessions.getWorkSession(finished.session.id);
    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'personal',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(bundle.systemPrompt).toContain('Orchestration-Only Discipline');
    expect(bundle.systemPrompt).toContain('Orchestration-only rule');
    expect(bundle.systemPrompt).toContain('Direct Delivery for Simple Q&A');
    expect(bundle.systemPrompt).toContain('Direct Answer for Simple Q&A');
    expect(bundle.systemPrompt).toContain('task_set_tree');
    expect(bundle.systemPrompt).toContain('task_run');
    expect(bundle.systemPrompt).toContain('`helper`');
    expect(bundle.systemPrompt).toContain('`dangerGuard`');
    expect(bundle.systemPrompt).toContain('`explorer`/`oracle`/`reviewer` are strictly read-only roles');
    expect(bundle.systemPrompt).toContain('python3');
  });

  it('uses generic permission-gate recovery prompt (not readonly phase gate) and single-icon transitionNote for non-readonly denials', async () => {
    const scenarios = [
      {
        name: 'dangerous_action_requires_confirmation',
        reason: 'dangerous_action_requires_confirmation',
        title: 'rm -rf /tmp/s149-danger',
      },
      {
        name: 'user_denied',
        reason: 'user_denied',
        title: 'python3 scripts/mutate.py',
      },
      {
        name: 'non_interactive_ask_denied',
        reason: 'non_interactive_ask_denied',
        title: 'python3 scripts/mutate.py',
      },
      {
        name: 'empty reason',
        reason: undefined,
        title: 'python3 scripts/mutate.py',
      },
    ] as const;

    for (const s of scenarios) {
      const dir = makeTempDir('orc-s149-nonro-');
      const seenInputs: string[] = [];
      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        seenInputs.push(req.input);
        if (seenInputs.length === 1) {
          await req.onEvent?.({
            type: 'permission.requested',
            runId: 'r1',
            sequence: 1,
            timestamp: new Date().toISOString(),
            request: { requestId: 'p1', toolName: 'run_command', title: s.title },
          });
          await req.onEvent?.({
            type: 'permission.resolved',
            runId: 'r1',
            sequence: 2,
            timestamp: new Date().toISOString(),
            requestId: 'p1',
            decision: s.reason ? { outcome: 'deny', reason: s.reason } : { outcome: 'deny' },
          });
          return { text: '' };
        }
        return { text: '已向用户汇报拦截原因与确认选项。' };
      });

      const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
      openApps.push(app);
      seedProvider(app);

      let capturedLiveView: WorkSessionLiveView | undefined;
      const unsubscribe = app.workSessionRunner.subscribe((ev) => {
        if ('view' in ev && ev.view && (ev.view.stream.transitionNotes?.length ?? 0) > 0) {
          capturedLiveView = ev.view;
        }
      });

      const finished = await app.workSessionRunner.dispatchTurn({
        title: s.name,
        goal: s.name,
        input: s.name,
        cwd: dir,
      }).promise;
      unsubscribe();

      expect(finished.outcome, s.name).toBe('completed');
      expect(seenInputs, s.name).toHaveLength(2);

      const recoveryPrompt = seenInputs[1]!;
      expect(recoveryPrompt, s.name).toContain('[自动续跑提示 · 权限门禁拦截恢复]');
      expect(recoveryPrompt, s.name).toContain('严禁绕过权限门禁或重试被拒操作');
      expect(recoveryPrompt, s.name).not.toContain('工作区只读阶段门禁');
      expect(recoveryPrompt, s.name).not.toContain('阶段权限门禁拦截恢复');

      expect(capturedLiveView, s.name).toBeDefined();
      expect(capturedLiveView!.stream.transitionNotes, s.name).toHaveLength(1);
      const feed = new MessageFeedComponent();
      feed.attachBackgroundLiveView(capturedLiveView!, 'task');
      const rendered = stripAnsi(feed.render(120).join('\n'));
      expect(rendered, s.name).toContain('↻ 检测到权限门禁拦截导致空回复，正在自动续跑…');
      expect(rendered, s.name).not.toContain('↻ ↻');
    }
  });
});
