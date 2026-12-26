import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import {
  TaskSidebarComponent,
  type SidebarSessionRow,
} from '../src/cli/tui/components/task-sidebar.js';
import { parseTaskPolicyArguments } from '../src/cli/tui/commands.js';
import { setActiveLocale } from '../src/domain/i18n.js';
import { DEFAULT_UI_PREFERENCES, type Task } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 132, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  sendInput(data: string): void {
    this.onInput?.(data);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seedProvider(app: OrcApp): void {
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

describe('Slice 54: Mode Decoupling (Orchestrator vs Sage), Multi-Session Concurrency & Global Notifications', () => {
  it('runs multiple sessions concurrently in SessionRunnerService with isolated followUpQueue and single-session cancel', async () => {
    const dir = await makeTempDir('orc-s54-runner-');
    const gateA1 = new Deferred<string>();
    const gateA2 = new Deferred<string>();
    const gateB = new Deferred<string>();
    const seenCalls: Array<{ sessionId: string; input: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenCalls.push({ sessionId: req.sessionId, input: req.input });
      if (req.input.includes('alpha-1')) return { text: await gateA1.promise };
      if (req.input.includes('alpha-2')) return { text: await gateA2.promise };
      if (req.input.includes('beta-1')) return { text: await gateB.promise };
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('personal');
      const sesA = app.chat.createSageSession({ domainSlug: domain.slug, title: 'Sage Alpha', cwd: dir });
      const sesB = app.chat.createOrchestratorSession({ domainSlug: domain.slug, title: 'Orch Beta', cwd: dir });

      const hA1 = app.sessionRunner.dispatchTurn({ sessionId: sesA.id, input: 'alpha-1', agentMode: 'sage' });
      const hB = app.sessionRunner.dispatchTurn({ sessionId: sesB.id, input: 'beta-1', agentMode: 'orchestrator' });

      await waitFor(() => seenCalls.length === 2);
      expect(app.sessionRunner.getRunningCount()).toBe(2);
      expect(app.sessionRunner.isSessionRunning(sesA.id)).toBe(true);
      expect(app.sessionRunner.isSessionRunning(sesB.id)).toBe(true);

      // Queue follow-up on sesA only
      const hA2 = app.sessionRunner.dispatchTurn({ sessionId: sesA.id, input: 'alpha-2', agentMode: 'sage' });
      expect(hA2.queuedFollowUp).toBe(true);
      expect(app.sessionRunner.getLiveView(sesA.id)?.queuedFollowUps).toEqual(['alpha-2']);
      expect(app.sessionRunner.getLiveView(sesB.id)?.queuedFollowUps).toEqual([]);

      // Cancel ONLY sesA -> sesA drops queued follow-up, sesB stays running and completes cleanly!
      const cancelRes = app.sessionRunner.cancelSession(sesA.id);
      expect(cancelRes.cancelled).toBe(true);
      expect(cancelRes.droppedFollowUps).toEqual(['alpha-2']);
      const a1Res = await hA1.promise;
      expect(a1Res.outcome).toBe('cancelled');
      expect(app.sessionRunner.isSessionRunning(sesA.id)).toBe(false);
      expect(app.sessionRunner.isSessionRunning(sesB.id)).toBe(true);

      gateB.resolve('beta completed cleanly');
      const bRes = await hB.promise;
      expect(bRes.outcome).toBe('completed');
      expect(bRes.replyText).toBe('beta completed cleanly');
    } finally {
      await app.close();
    }
  });

  it('isolates OrcIpcServer sessionAllowedTiers and scoped context across concurrent non-task sessions', async () => {
    const dir = await makeTempDir('orc-s54-ipc-iso-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ipc: OrcIpcServer | undefined;
    try {
      seedProvider(app);
      const domain = app.domains.resolve('personal');
      const sesA = app.chat.createSageSession({ domainSlug: domain.slug, title: 'Sage A', cwd: dir });
      const sesB = app.chat.createOrchestratorSession({ domainSlug: domain.slug, title: 'Orch B', cwd: dir });

      const promptsSeen: string[] = [];
      ipc = new OrcIpcServer({
        registry: app.plugins,
        getContext: (scope) => {
          const ses = scope?.sessionId ? app.store.getSession(scope.sessionId) : undefined;
          return {
            mode: ses?.kind === 'sage' ? 'sage' : 'orchestrator',
            domainId: domain.id,
            domainSlug: domain.slug,
            sessionId: ses?.id ?? sesA.id,
            cwd: dir,
            permissionMode: 'ask',
          };
        },
        onAskPermission: (scope) => async (_req, _kind) => {
          promptsSeen.push(scope?.sessionId ?? 'unknown');
          // Grant allow_kind ONLY for sesA, deny for sesB
          return scope?.sessionId === sesA.id ? 'allow_kind' : 'deny';
        },
      });
      await ipc.start();

      // First side-effect call from sesA -> prompts and caches allow_kind for sesA only
      const callSideEffect = (sessionId: string, reasoningEffort: 'low' | 'medium' | 'high') =>
        fetch(`${ipc!.url}/tools/call`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ipc!.token}`,
            'X-Orc-Session-Id': sessionId,
          },
          body: JSON.stringify({
            name: 'orc_update_config',
            arguments: { reasoningEffort },
          }),
        });

      const rA1 = await callSideEffect(sesA.id, 'high');
      expect(rA1.status).toBe(200);
      expect(promptsSeen).toEqual([sesA.id]);

      // Second side-effect call from sesA -> reuses sesA cached allow_kind without prompting again
      const rA2 = await callSideEffect(sesA.id, 'low');
      expect(rA2.status).toBe(200);
      expect(promptsSeen).toEqual([sesA.id]);

      // Side-effect call from sesB -> MUST NOT inherit sesA's allow_kind tier; prompts sesB and denies!
      const rB1 = await callSideEffect(sesB.id, 'medium');
      const rB1Json = (await rB1.json()) as { result?: { isError?: boolean } };
      expect(promptsSeen).toEqual([sesA.id, sesB.id]);
      expect(rB1Json.result?.isError).toBe(true);
    } finally {
      if (ipc) await ipc.close();
      await app.close();
    }
  });

  it('decouples Orchestrator (human-driven default) vs Sage (agent-driven compact progress), preserves workMode on task open, and exposes workflow controls', async () => {
    const dir = await makeTempDir('orc-s54-modes-');
    expect(DEFAULT_UI_PREFERENCES.autoTrackOrchestratorTasks).toBe(false);

    // 1. $task policy workflow= parsing & CLI `orc task new --workflow sage --json`
    const parsedPolicy = parseTaskPolicyArguments('workflow=sage simple 切换为智者模式');
    expect(parsedPolicy.patch.workflow).toBe('sage');
    expect(parsedPolicy.patch.tier).toBe('simple');
    expect(parsedPolicy.reason).toBe('切换为智者模式');

    const dbPath = path.join(dir, 'cli.db');
    let cliOutput = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      cliOutput += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() }));
      await cli.parseAsync([
        'node',
        'orc',
        'task',
        'new',
        'Sage CLI Task',
        '--workflow',
        'sage',
        '--json',
      ]);
    } finally {
      process.stdout.write = origWrite;
    }
    const createdCliTask = JSON.parse(cliOutput) as { code: string; policy: { workflow: string; requireExplore: boolean } };
    expect(createdCliTask.policy.workflow).toBe('sage');
    expect(createdCliTask.policy.requireExplore).toBe(true);

    // 2. TUI mode decoupling: Orchestrator no regex auto-create by default + transparent tools;
    //    Sage compact single-line live stage summary (no raw tool names) + Ctrl+O expand;
    //    opening a Task preserves global workMode.
    const sageToolGate = new Deferred<string>();
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('sage-live-progress')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_sage',
          sequence: 1,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_read',
          toolName: 'read_file',
          title: 'src/index.ts',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_sage',
          sequence: 2,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_read',
          toolName: 'read_file',
          content: 'ok',
          isError: false,
        });
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_sage',
          sequence: 3,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_cmd',
          toolName: 'run_command',
          title: 'pnpm test',
        });
        const final = await sageToolGate.promise;
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_sage',
          sequence: 4,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_cmd',
          toolName: 'run_command',
          content: 'passed',
          isError: false,
        });
        return { text: final };
      }
      return { text: `replied: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      // Orchestrator default: long prompt does NOT auto-create a Task, and tool logs remain visible
      await ctrl.handleSubmit('$switch orchestrator');
      expect(ctrl.feed.getHideToolLogs()).toBe(false);
      await ctrl.handleSubmit('1. 梳理整个支付链路；2. 重构超时重试并补充集成测试');
      expect(app.planner.listTasks('personal')).toHaveLength(0);

      // Sage mode: compact live single-line activity summary hides raw tool names, Ctrl+O expands
      await ctrl.handleSubmit('$switch sage');
      expect(ctrl.feed.getHideToolLogs()).toBe(true);
      const sageTurn = ctrl.handleSubmit('sage-live-progress');
      await waitFor(() =>
        stripAnsi(ctrl!.feed.render(120).join('\n')).includes('已完成 1/2 步'),
      );
      const compactStreaming = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(compactStreaming).toContain('处理中');
      expect(compactStreaming).toContain('Ctrl+O 展开明细');
      expect(compactStreaming).not.toContain('run_command');
      expect(compactStreaming).not.toContain('read_file');

      // Expand details reveals raw tool cards
      await ctrl.handleSubmit('$expand');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('run_command');
      await ctrl.handleSubmit('$expand');

      sageToolGate.resolve('重构与测试已全部完成。');
      await sageTurn;
      const compactDone = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(compactDone).toContain('重构与测试已全部完成。');
      expect(compactDone).toContain('已完成 2 步操作');
      expect(compactDone).not.toContain('run_command');

      // Opening an Orchestrator Task while global workMode is 'sage' MUST preserve workMode === 'sage'
      const orchTask = app.planner.createTask({
        domainSlug: 'personal',
        title: 'Explicit Orch Task',
        problem: 'Check workMode preservation',
        cwd: dir,
      });
      await ctrl.handleSubmit(`$task use ${orchTask.code}`);
      expect(ctrl.getActiveTask()?.code).toBe(orchTask.code);
      expect(ctrl.getConversationMode()).toBe('sage');
      expect(app.getUiPreferences().workMode).toBe('sage');

      // `$task policy workflow=sage` updates workflow mid-flight
      await ctrl.handleSubmit('$task policy workflow=sage 切为智者流');
      expect(app.planner.getTask(orchTask.code).policy.workflow).toBe('sage');

      // Ctrl+X returns cleanly to Sage session
      term.sendInput('\x18');
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(ctrl.getConversationMode()).toBe('sage');
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('delivers global mode-agnostic & session-agnostic notifications across all 4 positions (own task, sibling task, chat, other sage session) and disposes via Ctrl+N / $do', async () => {
    const dir = await makeTempDir('orc-s54-notify-all4-');
    const p1Gate = new Deferred<string>();
    const sage1Gate = new Deferred<string>();
    let p1FollowUps = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('执行 P1 巡检')) {
        return { text: await p1Gate.promise };
      }
      if (req.input.includes('选 1：立即清理缓存')) {
        p1FollowUps += 1;
        return { text: '缓存已清理完毕。' };
      }
      if (req.input.includes('后台分析 Sage-1')) {
        return { text: await sage1Gate.promise };
      }
      return { text: `ok: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new MemoryTerminal(136, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      // Create P-1 (running bg) and P-2 (idle sibling task)
      await ctrl.handleSubmit('$switch orchestrator');
      await ctrl.handleSubmit('$task bg P1巡检 :: 执行 P1 巡检');
      const p2 = app.planner.createTask({
        domainSlug: 'personal',
        title: 'Sibling Task P2',
        problem: 'Sibling workspace',
        cwd: dir,
      });

      // Position 1: User is INSIDE P-1 itself when P-1 finishes -> Action Strip & Inbox MUST still show P-1 (hideSelfOnlyInbox removed!)
      await ctrl.handleSubmit('$task use P-1');
      expect(ctrl.getActiveTask()?.code).toBe('P-1');
      p1Gate.resolve('巡检完成：发现 18GB 过期缓存。\n- [1] (推荐) 立即清理缓存\n- [2] 暂不处理');
      await app.backgroundTasks.waitForTasks(['P-1']);
      await waitFor(() => ctrl!.getPendingHandoffCount() === 1);

      const inP1Screen = stripAnsi(ctrl.tui.render(136).join('\n'));
      expect(inP1Screen).toContain('P-1');
      expect(inP1Screen).toContain('Ctrl+N');
      expect(inP1Screen).toContain('✦ 1 ready');

      // Position 2: Inside sibling Task P-2 -> global Action Strip & StatusLine show P-1 without polluting P-2 feed
      await ctrl.handleSubmit(`$task use ${p2.code}`);
      const inP2Screen = stripAnsi(ctrl.tui.render(136).join('\n'));
      expect(inP2Screen).toContain('P-1');
      expect(inP2Screen).toContain('✦ 1 ready');
      expect(stripAnsi(ctrl.feed.render(100).join('\n'))).not.toContain('发现 18GB 过期缓存');

      // Position 3: In Chat mode -> global Action Strip, StatusLine & Ctrl+N Inbox ALL show P-1!
      await ctrl.handleSubmit('$switch chat');
      expect(ctrl.getConversationMode()).toBe('chat');
      const inChatScreen = stripAnsi(ctrl.tui.render(136).join('\n'));
      expect(inChatScreen).toContain('P-1');
      expect(inChatScreen).toContain('✦ 1 ready');

      // Position 4: In Sage mode -> start Sage-1, switch to Sage-2, let Sage-1 finish while in Sage-2!
      await ctrl.handleSubmit('$switch sage');
      const sage1 = app.chat.getOrCreateSageSession(app.domains.resolve('personal'), dir);
      const sage1Turn = ctrl.handleSubmit('后台分析 Sage-1');
      await waitFor(() => app.sessionRunner.isSessionRunning(sage1.id));

      await ctrl.handleSubmit('$new Sage 第二会话');
      const inSage2ScreenBefore = stripAnsi(ctrl.tui.render(136).join('\n'));
      expect(inSage2ScreenBefore).toContain('P-1');

      sage1Gate.resolve('Sage-1 深度分析完成：核心瓶颈在索引扫描。');
      await sage1Turn;

      // Both P-1 (task handoff) AND Sage-1 (session notice) appear uniformly in NotificationService & Ctrl+N Inbox!
      expect(ctrl.getPendingHandoffCount()).toBe(2);
      expect(app.notifications.getSessionNotice(sage1.id)).toBeDefined();

      // Open Ctrl+N from Sage-2 -> both Task handoff and Session notice are present
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inboxPlain = stripAnsi(ctrl.getInboxOverlay()!.render(124).join('\n'));
      expect(inboxPlain).toContain('P-1');
      expect(inboxPlain).toContain('Sage#');
      term.sendInput('\x1b'); // close Inbox

      // Dispose P-1 directly from Sage-2 via `$do P-1 1` -> dispatches reply to P-1 in background!
      await ctrl.handleSubmit('$do P-1 1');
      await waitFor(() => p1FollowUps === 1);
      await app.backgroundTasks.waitForTasks(['P-1']);

      // Switching back to Sage-1 automatically dismisses its unread Session notice
      await ctrl.handleSubmit(`$session use ${sage1.id}`);
      expect(app.notifications.getSessionNotice(sage1.id)).toBeUndefined();
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('supports concurrent multi-session switching via Sidebar & $session all, selective Esc cancel, background approval badge, and exit confirmation guard', async () => {
    const dir = await makeTempDir('orc-s54-multisession-ui-');
    const ses1ApprovalGate = new Deferred<void>();
    const ses1DoneGate = new Deferred<string>();
    const ses2Gate = new Deferred<string>();
    let approvalOutcome: string | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('session-one-run')) {
        await ses1ApprovalGate.promise;
        if (req.onAskPermission) {
          approvalOutcome = await req.onAskPermission(
            {
              toolCallId: 'tc_s1',
              toolName: 'run_command',
              title: 'echo s1',
              input: { command: 'echo s1' },
            },
            'execute',
          );
        }
        return { text: await ses1DoneGate.promise };
      }
      if (req.input.includes('session-two-run')) {
        return { text: await ses2Gate.promise };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new MemoryTerminal(136, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedCard: ApprovalCardComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) capturedCard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      ctrl.tui.start();

      // Start Session 1 in Sage
      await ctrl.handleSubmit('$switch sage');
      const ses1 = app.chat.getOrCreateSageSession(app.domains.resolve('personal'), dir);
      const t1 = ctrl.handleSubmit('session-one-run');
      await waitFor(() => app.sessionRunner.isSessionRunning(ses1.id));

      // Create & switch to Session 2 while Session 1 keeps running
      await ctrl.handleSubmit('$new 会话二');
      const ses2 = app.chat.listSageSessions('personal').find((s) => s.id !== ses1.id)!;
      const t2 = ctrl.handleSubmit('session-two-run');
      await waitFor(() => app.sessionRunner.isSessionRunning(ses2.id));
      expect(app.sessionRunner.getRunningCount()).toBe(2);

      // Sidebar renders the top Sessions section with clear section divider and running sessions
      const sidebarPlain = stripAnsi(ctrl.taskSidebar.render(34, 24).join('\n'));
      expect(sidebarPlain).toContain('Sessions');
      expect(sidebarPlain).toContain('SG');

      // `$session list --all` lists sessions with running markers
      await ctrl.handleSubmit('$session list --all');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('▶ running');

      // Trigger approval from background Session 1 while user is viewing Session 2 -> shows [Sage] source badge!
      ses1ApprovalGate.resolve();
      await waitFor(() => ctrl!.tui.hasOverlay() && Boolean(capturedCard));
      const cardPlain = stripAnsi(capturedCard!.render(96).join('\n'));
      expect(cardPlain).toContain('[Sage]');
      term.sendInput('y');
      await waitFor(() => !ctrl!.tui.hasOverlay());
      expect(approvalOutcome).toBe('allow_once');

      // Pressing Esc while viewing Session 2 cancels ONLY Session 2, keeping Session 1 alive!
      term.sendInput('\x1b');
      const r2 = await t2;
      expect(r2).toBeUndefined(); // handleSubmit returns void
      expect(app.sessionRunner.isSessionRunning(ses2.id)).toBe(false);
      expect(app.sessionRunner.isSessionRunning(ses1.id)).toBe(true);

      // Graceful exit guard: first `$exit` warns about running Session 1 without quitting
      await ctrl.handleSubmit('$exit');
      expect(ctrl.isClosed()).toBe(false);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('running session(s)');

      // Second `$exit` within 10s cancels Session 1 and exits cleanly
      await ctrl.handleSubmit('$exit');
      expect(ctrl.isClosed()).toBe(true);
      expect(app.sessionRunner.getRunningCount()).toBe(0);

      ses1DoneGate.resolve('late');
      await t1;
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('labels Sessions and Tasks sections clearly in TaskSidebar, disambiguates duplicate session titles, and shows session detail/footer when selected', () => {
    const fakeTask: Task = {
      id: 'tsk_sidebar_1',
      domainId: 'dom_personal',
      code: 'P-33',
      title: 'demo-app app: stargate note',
      problem: 'Check notes',
      status: 'completed',
      tier: 'simple',
      policy: {
        tier: 'simple',
        workflow: 'orchestrator',
        planMode: 'skip',
        reviewMode: 'off',
        phaseGate: 'none',
        autoApproveTools: false,
      },
      autoCreated: false,
      cwd: '/tmp',
      orchestratorSessionId: 'ses_task_orch',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };

    const sessions: SidebarSessionRow[] = [
      {
        sessionId: 'ses_aaaa1111',
        kind: 'sage',
        title: 'Sage',
        isActive: true,
        isRunning: false,
      },
      {
        sessionId: 'ses_bbbb2222',
        kind: 'orchestrator',
        title: 'Orchestrator',
        isActive: false,
        isRunning: true,
        startedAt: Date.now() - 4000,
        activeToolName: 'read_file',
      },
      {
        sessionId: 'ses_cccc3333',
        kind: 'orchestrator',
        title: 'Orchestrator',
        isActive: false,
        isRunning: false,
        hasUnreadNotice: true,
      },
    ];

    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        tasks: [{ task: fakeTask, completedSubtasks: 0, totalSubtasks: 0, isActive: false }],
        sessions,
        activeSessionId: 'ses_aaaa1111',
        currentPermissionMode: 'auto',
        busy: false,
      },
      () => {},
      () => {},
    );

    try {
      setActiveLocale('en-US');
      for (const width of [34, 24]) {
        const rendered = sidebar.render(width, 20);
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
        const plain = rendered.map(stripAnsi).join('\n');
        expect(plain).toContain('Sessions 3');
        expect(plain).toContain('Tasks 0/1');
        // Duplicate "Orchestrator" titles get short ID suffixes; unique "Sage" row stays clean
        expect(plain).toContain('#2222');
        expect(plain).toContain('#3333');
        const sageRowLine = rendered.map(stripAnsi).find((l) => l.includes('SG Sage')) ?? '';
        expect(sageRowLine).toContain('SG Sage');
        expect(sageRowLine).not.toContain('#1111');
      }

      // Focusing a session shows session detail & session footer instead of task detail/footer
      sidebar.focused = true;
      const renderedIdle = sidebar.render(42, 20).map(stripAnsi).join('\n');
      expect(renderedIdle).toContain('session · Sage #1111 · idle');
      expect(renderedIdle).toContain('↵ use · ↑↓ move');
      expect(renderedIdle).not.toContain('a archive');

      // Move down to the running Orchestrator session (#2222)
      sidebar.handleInput('j');
      const renderedRunning = sidebar.render(48, 20).map(stripAnsi).join('\n');
      expect(renderedRunning).toContain('session · Orch #2222');
      expect(renderedRunning).toContain('read_file');
      expect(renderedRunning).toContain('p cancel');

      // Row hit-testing maps accurately across the labeled dividers
      const lines = sidebar.render(34, 20).map(stripAnsi);
      const sageRowIdx = lines.findIndex((l) => l.includes('SG Sage'));
      const taskRowIdx = lines.findIndex((l) => l.includes('P-33'));
      expect(sageRowIdx).toBeGreaterThan(0);
      expect(taskRowIdx).toBeGreaterThan(sageRowIdx);
      expect(sidebar.getSessionAtRow(sageRowIdx + 1)?.row.sessionId).toBe('ses_aaaa1111');
      expect(sidebar.getTaskAtRow(taskRowIdx + 1)?.row.task.code).toBe('P-33');

      // Chinese locale renders localized section dividers & session detail
      setActiveLocale('zh-CN');
      const zhPlain = sidebar.render(42, 20).map(stripAnsi).join('\n');
      expect(zhPlain).toContain('会话 3');
      expect(zhPlain).toContain('任务 0/1');
      expect(zhPlain).toContain('会话 · Orch #2222');
    } finally {
      setActiveLocale('en-US');
    }
  });
});
