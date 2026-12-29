import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPermissionHandler,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import type { BoardSessionRow } from '../src/cli/tui/components/board-overlay.js';
import {
  TaskSidebarComponent,
  type SessionSidebarLiveMeta,
} from '../src/cli/tui/components/task-sidebar.js';
import { formatHumanToolAction } from '../src/cli/tui/theme.js';
import {
  inferDefaultSpecialistRole,
  normalizeSpecialistRoleId,
  type SessionTaskTreeNode,
  type WorkSession,
} from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

function makeTempDir(prefix = 'orc-s120-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  constructor(columns = 132, rows = 30) {
    this.columns = columns;
    this.rows = rows;
  }
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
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

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason?: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-s120',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

function makeSession(overrides: Partial<WorkSession> = {}): WorkSession {
  const now = new Date().toISOString();
  return {
    id: 'wses_s120_1',
    domainId: 'dom_personal',
    code: 'S-120',
    title: '任务会话纯编排与侧边栏展示',
    goal: '拆任务交给 role 并动态调整',
    status: 'active',
    policy: {
      style: 'sage',
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'quick',
    },
    autoCreated: false,
    cwd: '/tmp/demo',
    transcriptSessionId: 'ses_s120_1',
    activePlanVersion: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTaskNode(overrides: Partial<SessionTaskTreeNode> = {}): SessionTaskTreeNode {
  const now = new Date().toISOString();
  return {
    id: 'tsk_s120_1',
    scopeType: 'work_session',
    scopeId: 'wses_s120_1',
    key: 'T1',
    position: 0,
    title: '排查架构现状',
    objective: '排查架构',
    acceptance: '输出定位清单',
    dependsOn: [],
    roleId: 'explorer',
    status: 'done',
    artifacts: [],
    attempts: 1,
    createdAt: now,
    updatedAt: now,
    depth: 0,
    children: [],
    ...overrides,
  };
}

afterEach(async () => {
  while (openControllers.length > 0) {
    openControllers.pop()!.stop();
  }
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-120: WorkSession Orchestration-Only, Sidebar Task Roles & Dynamic Task Adaptation', () => {
  it('mechanically blocks direct workspace writes in WorkSession while allowing orchestration plugins and writable role Task Workers', async () => {
    const dir = makeTempDir('orc-s120-guard-');
    const observedGuards: Array<{
      readonly mode: string;
      readonly hasOrchestrationGuard: boolean;
      readonly editOutcome?: string;
      readonly editReason?: string;
      readonly readShellOutcome?: string;
      readonly writeShellOutcome?: string;
      readonly dangerousShellOutcome?: string;
      readonly dangerousShellReason?: string;
      readonly taskRunPluginOutcome?: string;
    }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const isWorker = req.input.includes('# Task Execution Brief:');
      const signal = new AbortController().signal;
      const permHandler = buildPermissionHandler({
        mode: 'auto',
        ...(req.isWorkspaceReadOnly ? { isWorkspaceReadOnly: req.isWorkspaceReadOnly } : {}),
        ...(req.isOrchestrationOnly ? { isOrchestrationOnly: req.isOrchestrationOnly } : {}),
        ...(req.toolTierResolver ? { toolTierResolver: req.toolTierResolver } : {}),
      });

      const editDec = await permHandler(
        { requestId: 'e1', toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/a.ts' } },
        signal,
      );
      const roShellDec = await permHandler(
        {
          requestId: 's1',
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: 'git status' },
        },
        signal,
      );
      const writeShellDec = await permHandler(
        {
          requestId: 's2',
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: 'pnpm test' },
        },
        signal,
      );
      const dangerousShellDec = await permHandler(
        {
          requestId: 's3',
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: 'rm -rf /tmp/x' },
        },
        signal,
      );
      const taskRunDec = await permHandler(
        {
          requestId: 'p1',
          toolName: 'mcp__orc__task_run',
          toolKind: 'execute',
          input: { mode: 'next_wave' },
        },
        signal,
      );

      observedGuards.push({
        mode: isWorker ? 'task_worker' : 'work_session',
        hasOrchestrationGuard: Boolean(req.isOrchestrationOnly?.()),
        editOutcome: editDec.outcome,
        ...(editDec.reason ? { editReason: editDec.reason } : {}),
        readShellOutcome: roShellDec.outcome,
        writeShellOutcome: writeShellDec.outcome,
        dangerousShellOutcome: dangerousShellDec.outcome,
        ...(dangerousShellDec.reason ? { dangerousShellReason: dangerousShellDec.reason } : {}),
        taskRunPluginOutcome: taskRunDec.outcome,
      });

      if (!isWorker) {
        const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
        // WorkSession orchestrates: split task with '@fixer' prefix normalization & execute wave
        const setRes = await tools.get('task_set_tree')!.execute(
          {
            tasks: [
              {
                key: 'T1',
                title: '实现核心逻辑',
                objective: '修改 src/a.ts 并运行测试',
                roleId: '@fixer',
              },
            ],
          },
          { runId: 'r_set', sessionId: req.sessionId, signal },
        );
        expect(setRes.isError).toBe(false);

        const waveRes = await tools.get('task_run')!.execute(
          {},
          { runId: 'r_run', sessionId: req.sessionId, signal },
        );
        expect(waveRes.isError).toBe(false);
        const wave = JSON.parse(waveRes.content) as {
          mode: string;
          executed: Array<{ key: string; effectiveRoleId?: string; outputExcerpt?: string }>;
          allDone: boolean;
        };
        expect(wave.mode).toBe('next_wave');
        expect(wave.executed[0]?.key).toBe('T1');
        expect(wave.executed[0]?.effectiveRoleId).toBe('fixer');
        expect(wave.executed[0]?.outputExcerpt).toContain('Implemented src/a.ts');
        expect(wave.allDone).toBe(true);
        return { text: '已通过 @fixer 完成 T1 并验证通过。' };
      }

      return { text: '## Summary\nImplemented src/a.ts cleanly.\n\n## Artifacts\n- src/a.ts' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvider(app);
    app.updateUiPreferences({ permissionMode: 'auto' });

    const finished = await app.workSessionRunner.dispatchTurn({
      preset: 'ship',
      title: '纯编排门禁测试',
      goal: '修改 src/a.ts',
      input: '修改 src/a.ts',
      cwd: dir,
    }).promise;

    expect(finished.outcome).toBe('completed');
    const wsGuard = observedGuards.find((g) => g.mode === 'work_session');
    const workerGuard = observedGuards.find((g) => g.mode === 'task_worker');

    // WorkSession orchestration-only guard mechanically blocks direct workspace file edits while
    // passing shell execute to dangerGuard + auto/ask and allowing orc orchestration plugins.
    expect(wsGuard).toMatchObject({
      hasOrchestrationGuard: true,
      editOutcome: 'deny',
      editReason: 'work_session_orchestration_only',
      readShellOutcome: 'allow',
      writeShellOutcome: 'allow',
      dangerousShellOutcome: 'deny',
      dangerousShellReason: 'dangerous_action_requires_confirmation',
      taskRunPluginOutcome: 'allow',
    });

    // @fixer Task Worker is NOT blocked by orchestration-only guard and can edit & run tests
    expect(workerGuard).toMatchObject({
      hasOrchestrationGuard: false,
      editOutcome: 'allow',
      writeShellOutcome: 'allow',
      dangerousShellOutcome: 'deny',
      dangerousShellReason: 'dangerous_action_requires_confirmation',
    });

    // WorkSession system prompts for simple/ship must instruct orchestration-only, never direct editing
    const ws = app.workSessions.getWorkSession(finished.session.id);
    const wsBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: ws.domainId,
      domainSlug: 'personal',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(wsBundle.systemPrompt).toContain('Orchestration-Only');
    expect(wsBundle.systemPrompt).not.toContain('Direct Completion Allowed');
    expect(wsBundle.systemPrompt).not.toContain('implement the focused change directly');
  });

  it('auto-recovers with orchestration guidance when WorkSession hits work_session_orchestration_only denial', async () => {
    const dir = makeTempDir('orc-s120-recover-');
    const seenInputs: string[] = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenInputs.push(req.input);
      if (seenInputs.length === 1) {
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r1',
          timestamp: new Date().toISOString(),
          request: { requestId: 'req_1', toolName: 'edit_file', title: 'src/demo.ts' },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r1',
          timestamp: new Date().toISOString(),
          requestId: 'req_1',
          decision: { outcome: 'deny', reason: 'work_session_orchestration_only' },
        });
        return { text: '' };
      }
      return { text: '收到，已改为拆解任务并交给 @fixer 执行。' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvider(app);

    const res = await app.workSessionRunner.dispatchTurn({
      title: '测试自动恢复',
      goal: '修改 demo.ts',
      input: '修改 demo.ts',
      cwd: dir,
    }).promise;

    expect(res.outcome).toBe('completed');
    expect(seenInputs).toHaveLength(2);
    expect(seenInputs[1]).toContain('任务会话纯编排门禁拦截恢复');
    expect(seenInputs[1]).toContain('task_run');
  });

  it.each(['recover', 'denied', 'retry-empty', 'empty', 'cancelled', 'error', 'abort'] as const)(
    'handles worker empty output with no more than one recovery (%s)',
    async (scenario) => {
      const dir = makeTempDir();
      const controller = new AbortController();
      const bridge = new FakeBridge(async (req) => {
        if (scenario === 'empty') return { text: '' };
        const first = bridge.calls.length === 1;
        if (!first && scenario === 'retry-empty') return { text: '' };
        if (!first && scenario === 'recover') return { text: 'Recovered' };
        const command = first ? 'cat first --token private-value ' + 'x'.repeat(220) : 'cat second';
        const base = { runId: 'r', timestamp: new Date().toISOString() };
        await req.onEvent?.({
          ...base, type: 'permission.requested',
          request: { requestId: 'p', toolName: 'shell', title: 'Execute', input: { command } },
        });
        await req.onEvent?.({
          ...base, type: 'permission.resolved', requestId: 'p',
          decision: { outcome: 'deny', reason: 'readonly' },
        });
        if (scenario === 'abort') controller.abort();
        return { text: '', stopReason: scenario === 'error' || scenario === 'cancelled' ? scenario : 'completed' };
      });
      const app = createOrcApp({ orcHome: dir, bridge });
      openApps.push(app);
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({ title: 'Worker', goal: 'Inspect', cwd: dir });
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'T1', title: 'Inspect', objective: 'Read files', roleId: 'explorer',
      });
      const run = app.sessionTasks.runTask(ws.id, 'T1', {
        permissionMode: 'readonly', signal: controller.signal,
      });
      if (scenario === 'recover') await expect(run).resolves.toMatchObject({ rawOutput: 'Recovered' });
      else await expect(run).rejects.toThrow();
      const task = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
      expect(task.attempts).toBe(scenario === 'abort' ? 0 : 1);
      expect(task.status).toBe(scenario === 'recover' ? 'done' : scenario === 'abort' ? 'pending' : 'failed');
      const retry = scenario === 'recover' || scenario === 'denied' || scenario === 'retry-empty';
      expect(bridge.calls).toHaveLength(retry ? 2 : 1);
      if (!retry) return;
      for (const call of bridge.calls) {
        expect(call.sessionId).toBe(task.workerSessionId);
        expect(call.concurrencyLane).toBe('worker');
        expect(call.binding.permissionMode).toBe('readonly');
        expect(call.signal).toBe(controller.signal);
      }
      const prompt = bridge.calls[1]!.input;
      expect(prompt).toContain('cat first');
      expect(prompt).toContain('read_file');
      expect(prompt).not.toContain('private-value');
      expect(prompt).not.toContain('x'.repeat(161));
      expect(app.chat.listMessages(task.workerSessionId!).filter(m => m.role === 'user')).toHaveLength(1);
      if (scenario !== 'recover') expect(task.error).toContain('cat first');
    },
  );
  it('routes simple Q&A and lightweight $research directly in WorkSession prompts while keeping write isolation for ship', async () => {
    const dir = makeTempDir('orc-s126-prompts-');
    const app = createOrcApp({
      orcHome: dir,
      bridge: new FakeBridge(async () => ({ text: '直接回答' })),
      handoffDistillTimeoutMs: 50,
    });
    openApps.push(app);
    seedProvider(app);

    for (const preset of [undefined, 'research', 'ship', 'fix', 'epic'] as const) {
      const res = await app.workSessionRunner.dispatchTurn({
        ...(preset ? { preset } : {}),
        title: `prompt-${preset ?? 'simple'}`,
        goal: '测试 prompt',
        input: preset === 'research' ? '$research 解释配置' : '解释一下这个概念',
        cwd: dir,
      }).promise;
      const ws = app.workSessions.getWorkSession(res.session.id);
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
      expect(bundle.systemPrompt).toContain('Orchestration-Only');
      expect(bundle.systemPrompt).toContain('session_complete');
      expect(bundle.systemPrompt).not.toContain('Decompose EVERY task');
      expect(bundle.systemPrompt).not.toContain('Direct Completion Allowed');
      if (preset === undefined || preset === 'research' || preset === 'ship') {
        expect(bundle.systemPrompt).toContain('Direct Answer for Simple Q&A');
        expect(bundle.systemPrompt).toContain('Direct Delivery for Simple Q&A');
      } else {
        expect(bundle.systemPrompt).not.toContain('Direct Answer for Simple Q&A');
        expect(bundle.systemPrompt).not.toContain('Direct Delivery for Simple Q&A');
        expect(bundle.systemPrompt).not.toContain(
          'simple Q&A and lightweight read-only lookups are delivered directly without workers',
        );
      }
      if (preset === 'research') {
        expect(bundle.systemPrompt).toContain('lightweight/focused read-only questions');
      }
      if (preset === 'ship') {
        expect(bundle.systemPrompt).toContain('$ship');
        expect(bundle.systemPrompt).toContain('task_run');
        expect(bundle.systemPrompt).toContain('pure question or lightweight read-only lookup');
      }
    }
  });

  it('decouples non-dangerous shell from orchestration-only while keeping phaseGate strict and guiding recovery without misrouting to readonly @explorer', async () => {
    const dir = makeTempDir('orc-s126-shell-recover-');
    const shellCmd = 'which orc; readlink -f "$(which orc)"';
    const permHandler = buildPermissionHandler({
      mode: 'auto',
      isOrchestrationOnly: () => true,
    });
    const orchestrationShellDec = await permHandler(
      {
        requestId: 'req_real',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: shellCmd },
      },
      new AbortController().signal,
    );
    expect(orchestrationShellDec.outcome).toBe('allow');

    const phaseGateHandler = buildPermissionHandler({
      mode: 'auto',
      isWorkspaceReadOnly: () => true,
      isOrchestrationOnly: () => true,
    });
    const phaseGateDec = await phaseGateHandler(
      {
        requestId: 'req_phase_gate',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: shellCmd },
      },
      new AbortController().signal,
    );
    expect(phaseGateDec.outcome).toBe('deny');
    expect(phaseGateDec.reason).toBe('workspace_readonly_phase_gate');

    const seenInputs: string[] = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenInputs.push(req.input);
      if (seenInputs.length === 1) {
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r1',
          timestamp: new Date().toISOString(),
          request: { requestId: 'req_1', toolName: 'run_command', title: shellCmd },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r1',
          timestamp: new Date().toISOString(),
          requestId: 'req_1',
          decision: { outcome: 'deny', reason: 'work_session_orchestration_only' },
        });
        return { text: '' };
      }
      return { text: '已用只读方式直接回答。' };
    });
    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvider(app);

    const res = await app.workSessionRunner.dispatchTurn({
      title: '只读提问',
      goal: '查看配置',
      input: shellCmd,
      cwd: dir,
    }).promise;
    expect(res.outcome).toBe('completed');
    expect(seenInputs).toHaveLength(2);
    expect(seenInputs[1]).toContain('任务会话纯编排门禁拦截恢复');
    expect(seenInputs[1]).toContain('未通过只读白名单校验');
    expect(seenInputs[1]).toContain('read_file');
    expect(seenInputs[1]).toContain('session_complete');
    expect(seenInputs[1]).toContain('**不要**拆 Task 或调用 `task_run`');
    expect(seenInputs[1]).toContain('@helper');
    expect(seenInputs[1]).not.toContain('如 `@fixer`/`@designer`/`@explorer`');
  });

  it('fails safe to strong delegation prompt for mixed denials, empty toolName, and unlocked $research edit_file denial', async () => {
    const strongMarker = '**不要**拆 Task 或调用 `task_run`';
    const cases: Array<{
      readonly name: string;
      readonly preset?: 'research';
      readonly denials: Array<{ toolName: string; title: string }>;
    }> = [
      {
        name: 'mixed edit_file + run_command',
        denials: [
          { toolName: 'edit_file', title: 'src/a.ts' },
          { toolName: 'run_command', title: 'pnpm build' },
        ],
      },
      {
        name: 'empty toolName',
        denials: [{ toolName: '', title: 'unknown tool' }],
      },
      {
        name: 'unlocked $research edit_file',
        preset: 'research',
        denials: [{ toolName: 'edit_file', title: 'src/b.ts' }],
      },
    ];

    for (const c of cases) {
      const dir = makeTempDir('orc-s126-failsafe-');
      const seenInputs: string[] = [];
      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        seenInputs.push(req.input);
        if (seenInputs.length === 1) {
          for (let i = 0; i < c.denials.length; i += 1) {
            const d = c.denials[i]!;
            const requestId = `req_${i}`;
            await req.onEvent?.({
              type: 'permission.requested',
              runId: 'r1',
              timestamp: new Date().toISOString(),
              request: { requestId, toolName: d.toolName, title: d.title },
            });
            await req.onEvent?.({
              type: 'permission.resolved',
              runId: 'r1',
              timestamp: new Date().toISOString(),
              requestId,
              decision: { outcome: 'deny', reason: 'work_session_orchestration_only' },
            });
          }
          return { text: '' };
        }
        return { text: '已改为委派任务执行。' };
      });
      const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
      openApps.push(app);
      seedProvider(app);

      const res = await app.workSessionRunner.dispatchTurn({
        ...(c.preset ? { preset: c.preset, policy: { phaseGate: 'none' } } : {}),
        title: c.name,
        goal: c.name,
        input: c.name,
        cwd: dir,
      }).promise;
      if (c.preset === 'research') {
        const ws = app.workSessions.getWorkSession(res.session.id);
        expect(ws.policy.phaseGate).toBe('none');
      }
      expect(res.outcome).toBe('completed');
      expect(seenInputs).toHaveLength(2);
      expect(seenInputs[1]).toContain('任务会话纯编排门禁拦截恢复');
      expect(seenInputs[1]).toContain('task_run');
      expect(seenInputs[1]).not.toContain(strongMarker);
    }
  });

  it('delivers pure Q&A via session_complete directly with zero tasks and zero workers', async () => {
    const dir = makeTempDir('orc-s126-direct-complete-');
    let completeIsError: boolean | undefined;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
      const completeRes = await completeTool!.execute(
        { verificationSummary: '只读直答完成', reason: '纯提问直接交付' },
        { runId: 'r_complete', sessionId: req.sessionId, signal: req.signal },
      );
      completeIsError = completeRes.isError;
      return { text: '这是直接回答。' };
    });
    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvider(app);

    const res = await app.workSessionRunner.dispatchTurn({
      title: '纯提问',
      goal: '什么是 WorkSession',
      input: '什么是 WorkSession？',
      cwd: dir,
    }).promise;
    expect(completeIsError).toBe(false);
    const ws = app.workSessions.getWorkSession(res.session.id);
    expect(ws.status).toBe('done');
    expect(app.store.listSessionTasks('work_session', ws.id)).toHaveLength(0);
  });

  it('normalizes specialist role inputs and infers safe default roles without locking mutating tasks to readonly', () => {
    expect(normalizeSpecialistRoleId('@Fixer')).toBe('fixer');
    expect(normalizeSpecialistRoleId('role:designer')).toBe('designer');
    expect(normalizeSpecialistRoleId('explorer')).toBe('explorer');
    expect(normalizeSpecialistRoleId('unknown')).toBeUndefined();

    expect(inferDefaultSpecialistRole({ title: '调研 auth 模块调用链' })).toBe('explorer');
    expect(inferDefaultSpecialistRole({ title: '独立代码评审 PR diff' })).toBe('reviewer');
    expect(inferDefaultSpecialistRole({ title: '架构设计与方案权衡' })).toBe('oracle');
    expect(inferDefaultSpecialistRole({ title: '优化侧边栏布局样式' })).toBe('designer');
    // Mixed read+write task must route to writable fixer/designer, never readonly explorer
    expect(inferDefaultSpecialistRole({ title: '调研并修复登录空指针问题' })).toBe('fixer');
    expect(inferDefaultSpecialistRole({ title: '调研并优化前端组件交互' })).toBe('designer');
  });

  it('supports dynamic task adaptation from wave results: remediation replacing failed task, revised task_retry, task_replan preserving done work, and safe task_remove', async () => {
    const dir = makeTempDir('orc-s120-dynamic-');
    const workerBriefs: Array<{ readonly key: string; readonly input: string; readonly sys?: string }> = [];
    let t2Attempts = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const m = /Task Execution Brief:\s+\S+\s+·\s+(\S+)/u.exec(req.input);
      const key = m?.[1] ?? 'UNKNOWN';
      workerBriefs.push({ key, input: req.input, ...(req.systemPrompt ? { sys: req.systemPrompt } : {}) });

      if (key === 'T1') {
        return {
          text: '## Summary\nFound legacy cache layer and missing UI badge.\n\n## Artifacts\n- src/cache.ts',
        };
      }
      if (key === 'T2') {
        t2Attempts += 1;
        if (t2Attempts === 1) {
          throw new Error('CSS layout mismatch in sidebar');
        }
        return {
          text: '## Summary\nFixed sidebar layout via designer.\n\n## Artifacts\n- src/sidebar.ts',
        };
      }
      if (key === 'T3') {
        throw new Error('Legacy schema unsupported');
      }
      if (key === 'T3_FIX') {
        return {
          text: '## Summary\nAdded backward-compatible schema migration.\n\n## Artifacts\n- src/migrate.ts',
        };
      }
      return {
        text: `## Summary\nVerified ${key} cleanly.\n\n## Artifacts\n- tests/${key.toLowerCase()}.test.ts`,
      };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: '动态任务闭环测试',
      goal: '根据波次结果调整任务列表',
      preset: 'shape',
      cwd: dir,
    });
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
    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const execCtx = {
      runId: 'r_dyn',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // 0. Calling task_run({}) with no tasks returns actionable guidance instead of direct execution
    const emptyRun = await byName.get('task_run')!.execute({ sessionRef: ws.code }, execCtx);
    expect(emptyRun.isError).toBe(true);
    expect(emptyRun.content).toContain('task_set_tree');

    // 1. Seed initial task list: T1(@explorer) -> T2(@fixer) -> T_UNUSED(@fixer)
    await byName.get('task_set_tree')!.execute(
      {
        sessionRef: ws.code,
        tasks: [
          { key: 'T1', title: '摸底现状', objective: '查找缓存和侧边栏代码', roleId: 'explorer' },
          { key: 'T2', title: '调整侧边栏', objective: '修复宽度截断', dependsOn: ['T1'], roleId: 'fixer' },
          { key: 'T_UNUSED', title: '待评估项', objective: '可能不需要', dependsOn: ['T2'], roleId: 'fixer' },
        ],
      },
      execCtx,
    );

    // 2. Default task_run({}) runs ONLY wave 1 (T1) and returns full wave report + remainingTasks
    const w1 = JSON.parse(
      (await byName.get('task_run')!.execute({ sessionRef: ws.code }, execCtx)).content,
    ) as {
      mode: string;
      executed: Array<{ key: string; effectiveRoleId: string; outputExcerpt: string }>;
      remainingTasks: Array<{ key: string; status: string; roleId?: string }>;
      nextRunnableKeys: string[];
      adaptationGuidance: string;
    };
    expect(w1.mode).toBe('next_wave');
    expect(w1.executed.map((e) => e.key)).toEqual(['T1']);
    expect(w1.executed[0]?.effectiveRoleId).toBe('explorer');
    expect(w1.executed[0]?.outputExcerpt).toContain('Found legacy cache layer');
    expect(w1.remainingTasks.map((t) => t.key)).toEqual(['T2', 'T_UNUSED']);
    expect(w1.adaptationGuidance).toContain('task_replan');

    // 3. task_set_tree blocks accidental overwrite of completed T1 unless replaceCompleted=true
    const overwriteBlocked = await byName.get('task_set_tree')!.execute(
      { sessionRef: ws.code, tasks: [{ key: 'X1', title: '覆写' }] },
      execCtx,
    );
    expect(overwriteBlocked.isError).toBe(true);
    expect(overwriteBlocked.content).toContain('task_replan');

    // 4. Based on T1 findings, replan remaining tasks via task_replan while preserving completed T1
    const replanRes = JSON.parse(
      (
        await byName.get('task_replan')!.execute(
          {
            sessionRef: ws.code,
            tasks: [
              { key: 'T2', title: '修复侧边栏布局', objective: '调整渲染宽度', dependsOn: ['T1'], roleId: 'fixer' },
              { key: 'T3', title: '兼容旧表结构', objective: '检查旧表', dependsOn: ['T2'], roleId: 'fixer' },
              { key: 'T4', title: '独立评审验收', objective: '审查所有改动', dependsOn: ['T3'], roleId: 'reviewer' },
              { key: 'T_EXTRA', title: '临时清理项', objective: '可删除', dependsOn: ['T3'], roleId: 'fixer' },
            ],
          },
          execCtx,
        )
      ).content,
    ) as { keptKeys: string[]; removedKeys: string[]; createdKeys: string[] };
    expect(replanRes.keptKeys).toEqual(['T1']);
    expect(replanRes.removedKeys).toEqual(['T2', 'T_UNUSED']);
    expect(replanRes.createdKeys).toEqual(['T2', 'T3', 'T4', 'T_EXTRA']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')?.status).toBe('done');

    // 5. Dynamically remove T_EXTRA (verifying DAG integrity remains intact)
    const rmRes = await byName.get('task_remove')!.execute(
      { sessionRef: ws.code, taskRef: 'T_EXTRA' },
      execCtx,
    );
    expect(rmRes.isError).toBe(false);

    // 6. Wave 2 runs T2 -> fails; wave report flags failedKeys=['T2'] and blockedKeys=['T3', 'T4']
    const w2Raw = await byName.get('task_run')!.execute({ sessionRef: ws.code }, execCtx);
    expect(w2Raw.isError).toBe(true);
    const w2 = JSON.parse(w2Raw.content) as {
      failedKeys: string[];
      blockedKeys: string[];
      adaptationGuidance: string;
    };
    expect(w2.failedKeys).toEqual(['T2']);
    expect(w2.blockedKeys).toEqual(['T3', 'T4']);
    expect(w2.adaptationGuidance).toContain('task_retry');

    // 7. Reassign T2 to @designer with revised guidance via task_retry -> succeeds!
    const retryRes = await byName.get('task_retry')!.execute(
      {
        sessionRef: ws.code,
        taskRef: 'T2',
        roleId: '@designer',
        note: '使用 pi-tui visibleWidth 控制宽度，优先保留 @role 标签',
      },
      execCtx,
    );
    expect(retryRes.isError).toBe(false);
    const retriedTask = JSON.parse(retryRes.content) as { status: string; roleId: string };
    expect(retriedTask.status).toBe('done');
    expect(retriedTask.roleId).toBe('designer');
    const t2RetryBrief = workerBriefs.filter((b) => b.key === 'T2').pop()!;
    expect(t2RetryBrief.input).toContain('## Orchestrator Guidance');
    expect(t2RetryBrief.input).toContain('visibleWidth');
    expect(t2RetryBrief.sys).toContain('Role: Designer');

    // 8. Wave 3 runs T3 -> fails, blocking T4. Orchestrator inserts remediation T3_FIX superseding T3!
    const w3Raw = await byName.get('task_run')!.execute({ sessionRef: ws.code }, execCtx);
    expect(w3Raw.isError).toBe(true);
    const insertFixRes = JSON.parse(
      (
        await byName.get('task_insert')!.execute(
          {
            sessionRef: ws.code,
            key: 'T3_FIX',
            title: '改用向后兼容迁移脚本',
            taskKind: 'remediation',
            afterTaskKeys: ['T3'],
            roleId: 'fixer',
          },
          execCtx,
        )
      ).content,
    ) as { task: { key: string; dependsOn: string[] }; rewiredTasks: Array<{ key: string; status: string; dependsOn: string[] }> };
    // T3_FIX inherits T3's upstream dependency (T2), supersedes T3 (marked skipped), and rewires T4 -> dependsOn ['T3_FIX']
    expect(insertFixRes.task.dependsOn).toEqual(['T2']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T3')?.status).toBe('skipped');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T4')?.dependsOn).toEqual(['T3_FIX']);

    // 9. Wave 4 executes T3_FIX (unblocked!) -> Wave 5 executes T4 (@reviewer) -> allDone=true!
    const w4 = JSON.parse(
      (await byName.get('task_run')!.execute({ sessionRef: ws.code }, execCtx)).content,
    ) as { executed: Array<{ key: string }>; nextRunnableKeys: string[] };
    expect(w4.executed.map((e) => e.key)).toEqual(['T3_FIX']);
    expect(w4.nextRunnableKeys).toEqual(['T4']);

    const w5 = JSON.parse(
      (await byName.get('task_run')!.execute({ sessionRef: ws.code }, execCtx)).content,
    ) as { executed: Array<{ key: string; effectiveRoleId: string }>; allDone: boolean };
    expect(w5.executed.map((e) => e.key)).toEqual(['T4']);
    expect(w5.executed[0]?.effectiveRoleId).toBe('reviewer');
    expect(w5.allDone).toBe(true);
    expect(formatHumanToolAction('task_replan')).toBe('正在动态调整任务列表');
  });

  it('displays tasks with their assigned & live running roles across narrow/standard/wide sidebar widths and live-updates via SessionTaskService events', async () => {
    // 1. Unit render test across 32 / 36 / 48 sidebar widths: every role-assigned task shows @role regardless of status
    const ws = makeSession({ id: 'ws_ui', code: 'S-120', title: '编排可视化升级' });
    const t1 = makeTaskNode({
      id: 't1',
      scopeId: ws.id,
      key: 'T1',
      title: '侦察代码仓库结构',
      roleId: 'explorer',
      status: 'done',
    });
    const t2 = makeTaskNode({
      id: 't2',
      scopeId: ws.id,
      key: 'T2',
      title: '实现纯编排门禁',
      roleId: 'fixer',
      status: 'in_progress',
    });
    const t3 = makeTaskNode({
      id: 't3',
      scopeId: ws.id,
      key: 'T3',
      title: '独立代码评审',
      roleId: 'reviewer',
      status: 'pending',
    });
    const row: BoardSessionRow = {
      session: ws,
      completedTasks: 1,
      totalTasks: 3,
      taskTree: [t1, t2, t3],
      isActive: true,
    };
    const now = Date.now();
    const liveMap = new Map<string, SessionSidebarLiveMeta>([
      [
        ws.id,
        {
          startedAt: now - 15_000,
          activeRoleLabel: '@fixer',
          activeRoles: [
            { roleId: 'fixer', label: '@fixer', detail: 'T2', startedAt: now - 7_000, source: 'task' },
          ],
          runningTasksById: new Map([
            ['t2', { roleId: 'fixer', roleLabel: '@fixer', startedAt: now - 7_000 }],
          ]),
          waitingApproval: false,
          queuedCount: 0,
        },
      ],
    ]);

    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        main: { running: false, isActive: false },
        sessions: [row],
        activeWorkSessionId: ws.id,
        currentPermissionMode: 'auto',
        busy: false,
        liveByWorkSessionId: liveMap,
        spinnerTick: 0,
      },
      () => {},
      () => {},
    );

    for (const width of [32, 36, 48]) {
      const rendered = sidebar.render(width, 20);
      for (const line of rendered) {
        expect(visibleWidth(line), `width=${width}`).toBeLessThanOrEqual(width);
      }
      const plain = rendered.map(stripAnsi).join('\n');
      expect(plain, `width=${width}`).toContain('1/3');
      expect(plain, `width=${width}`).toContain('@explorer');
      expect(plain, `width=${width}`).toContain('@fixer');
      expect(plain, `width=${width}`).toContain('@reviewer');
    }

    // 2. End-to-end live update in OrcTuiController when SessionTaskService runs tasks directly (no IPC callbacks needed)
    const dir = makeTempDir('orc-s120-tui-');
    const started = new Deferred<void>();
    const release = new Deferred<void>();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('# Task Execution Brief:')) {
        started.resolve();
        await release.promise;
        return { text: '## Summary\nDone.\n\n## Artifacts\n- src/ui.ts' };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({
      orcHome: dir,
      dbPath: path.join(dir, 'orc.db'),
      bridge,
      handoffDistillTimeoutMs: 50,
    });
    openApps.push(app);
    seedProvider(app);
    app.domains.update('personal', { defaultCwd: dir });

    const liveWs = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: '侧边栏实时联动验证',
      goal: '验证任务和运行角色实时展示',
      cwd: dir,
    });
    const ctrl = new OrcTuiController(app, {
      domainSlug: 'personal',
      cwd: dir,
      workSessionRef: liveWs.code,
      terminal: new MemoryTerminal(132, 30),
    });
    openControllers.push(ctrl);

    const renderSidebarPlain = () =>
      (ctrl as unknown as { taskSidebar: TaskSidebarComponent }).taskSidebar
        .render(38, 22)
        .map(stripAnsi)
        .join('\n');

    // Add task WITHOUT explicit roleId -> auto-inferred as @designer on run & rendered live in sidebar!
    app.sessionTasks.insertDynamicTask(liveWs.id, {
      key: 'T1',
      title: '优化侧边栏组件渲染',
      objective: '完善侧边栏 UI 渲染',
    });
    expect(renderSidebarPlain()).toContain('T1');

    const runPromise = app.sessionTasks.runTask(liveWs.id, 'T1', { permissionMode: 'auto' });
    await started.promise;

    const duringPlain = renderSidebarPlain();
    expect(duringPlain).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] T1 /u);
    expect(duringPlain).toContain('@designer');

    release.resolve();
    await runPromise;

    const afterPlain = renderSidebarPlain();
    expect(afterPlain).toContain('✓ T1 ');
    expect(afterPlain).toContain('@designer');
  });
});
