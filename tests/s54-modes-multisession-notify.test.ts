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
import { parseWorkSessionPolicyArguments } from '../src/cli/tui/commands.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import type { BoardSessionRow } from '../src/cli/tui/components/board-overlay.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import {
  TaskSidebarComponent,
  type SessionSidebarLiveMeta,
  type TaskSidebarAction,
} from '../src/cli/tui/components/task-sidebar.js';
import { setActiveLocale } from '../src/domain/i18n.js';
import { DEFAULT_UI_PREFERENCES, type WorkSession } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setActiveLocale('en-US');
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

describe('Slice 54: Default WorkSession Style (Sage vs Orchestrator), Multi-WorkSession Concurrency & Real SessionHandoff Notifications', () => {
  it('runs multiple WorkSessions concurrently in WorkSessionRunner with isolated followUpQueue and single-session cancel', async () => {
    const dir = await makeTempDir('orc-s54-runner-');
    const gateA1 = new Deferred<string>();
    const gateA2 = new Deferred<string>();
    const gateB = new Deferred<string>();
    const seenCalls: Array<{ sessionId: string; input: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenCalls.push({ sessionId: req.sessionId, input: req.input });
      const abortPromise = new Promise<never>((_res, rej) => {
        if (req.signal?.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          rej(err);
          return;
        }
        req.signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            rej(err);
          },
          { once: true },
        );
      });
      if (req.input.includes('alpha-1')) {
        return { text: await Promise.race([gateA1.promise, abortPromise]) };
      }
      if (req.input.includes('alpha-2')) {
        return { text: await Promise.race([gateA2.promise, abortPromise]) };
      }
      if (req.input.includes('beta-1')) {
        return { text: await Promise.race([gateB.promise, abortPromise]) };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const wsA = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Sage Alpha',
        goal: 'alpha-1',
        style: 'sage',
        cwd: dir,
      });
      const wsB = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Orch Beta',
        goal: 'beta-1',
        style: 'orchestrator',
        cwd: dir,
      });

      const hA1 = app.workSessionRunner.dispatchTurn({ sessionRef: wsA.id, input: 'alpha-1' });
      const hB = app.workSessionRunner.dispatchTurn({ sessionRef: wsB.id, input: 'beta-1' });

      await waitFor(() => seenCalls.length === 2);
      expect(app.workSessionRunner.getRunningCount()).toBe(2);
      expect(app.workSessionRunner.isRunning(wsA.id)).toBe(true);
      expect(app.workSessionRunner.isRunning(wsB.id)).toBe(true);

      // Queue follow-up on wsA only
      const hA2 = app.workSessionRunner.dispatchTurn({ sessionRef: wsA.id, input: 'alpha-2' });
      expect(hA2.queued).toBe(true);
      expect(app.workSessionRunner.getLiveView(wsA.id)?.queuedFollowUps).toEqual(['alpha-2']);
      expect(app.workSessionRunner.getLiveView(wsB.id)?.queuedFollowUps).toEqual([]);

      // Cancel ONLY wsA -> wsA drops queued follow-up, wsB stays running and completes cleanly!
      const cancelRes = app.workSessionRunner.pauseOrCancelSession(wsA.id, 'cancel', 'User cancelled A');
      expect(cancelRes.hadRunningJob).toBe(true);
      expect(cancelRes.session.status).toBe('cancelled');
      const a1Res = await hA1.promise;
      expect(a1Res.outcome).toBe('cancelled');
      expect(a1Res.droppedFollowUps).toEqual(['alpha-2']);
      expect(app.workSessionRunner.isRunning(wsA.id)).toBe(false);
      expect(app.workSessionRunner.isRunning(wsB.id)).toBe(true);

      gateB.resolve('beta completed cleanly');
      const bRes = await hB.promise;
      expect(bRes.outcome).toBe('completed');
      expect(bRes.summary).toContain('beta completed cleanly');
    } finally {
      await app.close();
    }
  });

  it('isolates OrcIpcServer sessionAllowedTiers and scoped context across concurrent WorkSessions', async () => {
    const dir = await makeTempDir('orc-s54-ipc-iso-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ipc: OrcIpcServer | undefined;
    try {
      seedProvider(app);
      const domain = app.domains.resolve('default');
      const wsA = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Sage A',
        goal: 'Goal A',
        style: 'sage',
        cwd: dir,
      });
      const wsB = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Orch B',
        goal: 'Goal B',
        style: 'orchestrator',
        cwd: dir,
      });

      const promptsSeen: string[] = [];
      ipc = new OrcIpcServer({
        registry: app.plugins,
        getContext: (scope) => {
          const ws = scope?.workSessionId
            ? app.store.getWorkSessionById(scope.workSessionId)
            : wsA;
          const active = ws ?? wsA;
          return {
            mode: 'work_session',
            domainId: domain.id,
            domainSlug: domain.slug,
            sessionId: active.transcriptSessionId,
            workSessionId: active.id,
            sessionCode: active.code,
            cwd: dir,
            permissionMode: 'ask',
          };
        },
        onAskPermission: (scope) => async (_req, _kind) => {
          promptsSeen.push(scope?.workSessionId ?? 'unknown');
          // Grant allow_kind ONLY for wsA, deny for wsB
          return scope?.workSessionId === wsA.id ? 'allow_kind' : 'deny';
        },
      });
      await ipc.start();

      // First side-effect call from wsA -> prompts and caches allow_kind for wsA only
      const callSideEffect = (ws: WorkSession, reasoningEffort: 'low' | 'medium' | 'high') =>
        fetch(`${ipc!.url}/tools/call`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ipc!.token}`,
            'X-Orc-Work-Session-Id': ws.id,
            'X-Orc-Session-Code': ws.code,
            'X-Orc-Session-Id': ws.transcriptSessionId,
          },
          body: JSON.stringify({
            name: 'orc_update_config',
            arguments: { preferences: { reasoningEffort } },
          }),
        });

      const rA1 = await callSideEffect(wsA, 'high');
      expect(rA1.status).toBe(200);
      expect(promptsSeen).toEqual([wsA.id]);

      // Second side-effect call from wsA -> reuses wsA cached allow_kind without prompting again
      const rA2 = await callSideEffect(wsA, 'low');
      expect(rA2.status).toBe(200);
      expect(promptsSeen).toEqual([wsA.id]);

      // Side-effect call from wsB -> MUST NOT inherit wsA's allow_kind tier; prompts wsB and denies!
      const rB1 = await callSideEffect(wsB, 'medium');
      const rB1Json = (await rB1.json()) as { result?: { isError?: boolean } };
      expect(promptsSeen).toEqual([wsA.id, wsB.id]);
      expect(rB1Json.result?.isError).toBe(true);
    } finally {
      if (ipc) await ipc.close();
      await app.close();
    }
  });

  it('supports defaultSessionStyle (sage vs orchestrator), policy parsing, CLI --style, compact MessageFeed summary, and style preservation across session open/return', async () => {
    const dir = await makeTempDir('orc-s54-modes-');
    expect(DEFAULT_UI_PREFERENCES.defaultSessionStyle).toBe('sage');

    // 1. `$session policy` parsing & CLI `orc session new --style sage --json`
    const parsedPolicy = parseWorkSessionPolicyArguments('style=sage verify=strict 切换为智者模式');
    expect(parsedPolicy.patch.style).toBe('sage');
    expect(parsedPolicy.patch.verificationMode).toBe('strict');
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
        'session',
        'new',
        'Sage CLI Session',
        '--style',
        'sage',
        '--json',
      ]);
    } finally {
      process.stdout.write = origWrite;
    }
    const createdCliSession = JSON.parse(cliOutput) as {
      code: string;
      policy: { style: string };
    };
    expect(createdCliSession.policy.style).toBe('sage');

    // 2. Compact single-line live progress summary on MessageFeedComponent (hides raw tool names until expanded)
    const compactFeed = new MessageFeedComponent();
    compactFeed.setHideToolLogs(true);
    const liveAst = compactFeed.startAssistantMessage('native:openai@gpt-4o');
    liveAst.tools.push(
      {
        id: 'tc_read',
        name: 'read_file',
        title: 'src/index.ts',
        status: 'ok',
        startedAt: Date.now() - 200,
        durationMs: 40,
      },
      {
        id: 'tc_cmd',
        name: 'run_command',
        title: 'pnpm test',
        status: 'running',
        startedAt: Date.now() - 50,
      },
    );
    const compactStreaming = stripAnsi(compactFeed.render(120).join('\n'));
    expect(compactStreaming).toContain('处理中 · 已完成 1/2 步（正在运行检查）');
    expect(compactStreaming).toContain('Ctrl+O 展开明细');
    expect(compactStreaming).not.toContain('run_command');
    expect(compactStreaming).not.toContain('read_file');

    compactFeed.setExpandDetails(true);
    expect(stripAnsi(compactFeed.render(120).join('\n'))).toContain('run_command');
    compactFeed.setExpandDetails(false);

    liveAst.tools[1]!.status = 'ok';
    liveAst.text = '重构与测试已全部完成。';
    liveAst.status = 'done';
    const compactDone = stripAnsi(compactFeed.render(120).join('\n'));
    expect(compactDone).toContain('重构与测试已全部完成。');
    expect(compactDone).toContain('已完成 2 步操作');
    expect(compactDone).not.toContain('run_command');

    // 3. TUI defaultSessionStyle decoupling & policy update mid-flight
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new MemoryTerminal(132, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();

      // Main direct Q&A via $orc does NOT create spurious WorkSessions regardless of defaultSessionStyle
      await ctrl.handleSubmit('$main style orchestrator');
      expect(ctrl.getDefaultSessionStyle()).toBe('orchestrator');
      await ctrl.handleSubmit('$orc 1. 梳理整个支付链路；2. 说明超时重试的核心原理');
      await waitFor(() => !ctrl!.isMainRunning());
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(0);

      // Switch defaultSessionStyle to sage -> opening an Orchestrator WorkSession preserves global defaultSessionStyle='sage'
      await ctrl.handleSubmit('$main style sage');
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      const orchWs = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Explicit Orch WorkSession',
        goal: 'Check defaultSessionStyle preservation',
        style: 'orchestrator',
        cwd: dir,
      });
      await ctrl.handleSubmit(`$session use ${orchWs.code}`);
      expect(ctrl.getActiveWorkSession()?.code).toBe(orchWs.code);
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
      expect(app.getUiPreferences().defaultSessionStyle).toBe('sage');

      // `$session policy style=sage` updates session style mid-flight
      await ctrl.handleSubmit('$session policy style=sage 切为智者流');
      expect(app.workSessions.getWorkSession(orchWs.code).policy.style).toBe('sage');

      // Ctrl+X returns cleanly to Main while preserving defaultSessionStyle='sage'
      term.sendInput('\x18');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.getDefaultSessionStyle()).toBe('sage');
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('delivers global SessionHandoff notifications across all view positions (own session, sibling session, Main, concurrent bg finish) with zero synthetic session-notice hack and disposes via Ctrl+N / $do', async () => {
    const dir = await makeTempDir('orc-s54-notify-all4-');
    const s1Gate = new Deferred<string>();
    const s3Gate = new Deferred<string>();
    let s1FollowUps = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('执行 S1 巡检')) {
        return { text: await s1Gate.promise };
      }
      if (req.input.includes('立即清理缓存')) {
        s1FollowUps += 1;
        return { text: '缓存已清理完毕。' };
      }
      if (req.input.includes('后台分析 S3')) {
        return { text: await s3Gate.promise };
      }
      return { text: `ok: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new MemoryTerminal(136, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      ctrl.tui.start();

      // Create S-1 (running bg) and S-2 (idle sibling session)
      await ctrl.handleSubmit('$main style orchestrator');
      await ctrl.handleSubmit('$ship S1巡检 :: 执行 S1 巡检');
      const s2 = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Sibling Session S2',
        goal: 'Sibling workspace',
        cwd: dir,
      });

      // Position 1: User is INSIDE S-1 itself when S-1 finishes -> StatusLine & Inbox MUST still show S-1
      await ctrl.handleSubmit('$session use S-1');
      expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');
      s1Gate.resolve(
        [
          '巡检完成：发现 18GB 过期缓存。',
          '```orc-quick-actions',
          JSON.stringify([
            { label: '立即清理缓存', prompt: '立即清理缓存', recommended: true },
            { label: '暂不处理', prompt: '暂不处理' },
          ]),
          '```',
        ].join('\n'),
      );
      await app.workSessionRunner.waitForSessions(['S-1']);
      await waitFor(() => ctrl!.getPendingHandoffCount() === 1);

      const inS1Screen = stripAnsi(ctrl.tui.render(136).join('\n'));
      expect(inS1Screen).toContain('S-1');
      expect(inS1Screen).toContain('Ctrl+N');
      expect(inS1Screen).toContain('✦ 1 ready');

      // Position 2: Inside sibling WorkSession S-2 -> StatusLine shows S-1 without polluting S-2 feed
      await ctrl.handleSubmit(`$session use ${s2.code}`);
      const inS2Screen = stripAnsi(ctrl.tui.render(136).join('\n'));
      expect(inS2Screen).toContain('S-1');
      expect(inS2Screen).toContain('✦ 1 ready');
      expect(stripAnsi(ctrl.feed.render(100).join('\n'))).not.toContain('发现 18GB 过期缓存');

      // Position 3: Return to Main (Ctrl+X) -> StatusLine & NotificationService still show real S-1 handoff
      term.sendInput('\x18');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      const inMainScreen = stripAnsi(ctrl.tui.render(136).join('\n'));
      expect(inMainScreen).toContain('S-1');
      expect(inMainScreen).toContain('✦ 1 ready');

      // Position 4: Launch Sage WorkSession S-3 in bg, switch to S-2, let S-3 finish while in S-2!
      await ctrl.handleSubmit('$main style sage');
      await ctrl.handleSubmit('$ship S3分析 :: 后台分析 S3');
      const s3 = app.workSessions.getWorkSession('S-3');
      await waitFor(() => app.workSessionRunner.isRunning(s3.id));

      await ctrl.handleSubmit(`$session use ${s2.code}`);
      s3Gate.resolve('S3 深度分析完成：核心瓶颈在索引扫描。');
      await app.workSessionRunner.waitForSessions([s3.id]);
      await waitFor(() => ctrl!.getPendingHandoffCount() === 2);

      // NotificationService reports ONLY real SessionHandoffs (zero synthetic 'session:<id>' hack!)
      const pendingItems = app.notifications.listAllPending({ domainSlug: 'default' });
      expect(pendingItems).toHaveLength(2);
      expect(pendingItems.map((item) => item.sessionCode).sort()).toEqual(['S-1', 'S-3']);
      expect(pendingItems.every((item) => !item.id.startsWith('session:'))).toBe(true);

      // Open Ctrl+N Inbox from S-2 -> both S-1 and S-3 handoffs appear uniformly
      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inboxPlain = stripAnsi(ctrl.getInboxOverlay()!.render(124).join('\n'));
      expect(inboxPlain).toContain('S-1');
      expect(inboxPlain).toContain('S-3');
      term.sendInput('\x1b'); // close Inbox

      // Dispose S-1 directly from S-2 via `$do S-1 1` -> dispatches reply to S-1 in background!
      await ctrl.handleSubmit('$do S-1 1');
      await waitFor(() => s1FollowUps === 1);
      await app.workSessionRunner.waitForSessions(['S-1']);

      // Dismissing S-3 handoff clears it cleanly from NotificationService
      app.handoffs.dismissForSession(s3.id);
      await waitFor(() =>
        app.notifications
          .listAllPending({ domainSlug: 'default' })
          .every((item) => item.workSessionId !== s3.id),
      );
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('supports concurrent multi-WorkSession switching via Sidebar & $session list --all, selective Esc pause, background approval badge, and exit confirmation guard', async () => {
    const dir = await makeTempDir('orc-s54-multisession-ui-');
    const ws1ApprovalGate = new Deferred<void>();
    const ws1DoneGate = new Deferred<string>();
    const ws2Gate = new Deferred<string>();
    let approvalOutcome: string | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const abortPromise = new Promise<never>((_res, rej) => {
        req.signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            rej(err);
          },
          { once: true },
        );
      });
      if (req.input.includes('session-one-run')) {
        await ws1ApprovalGate.promise;
        if (req.onAskPermission) {
          approvalOutcome = await req.onAskPermission(
            {
              requestId: 'req_s1',
              toolName: 'run_command',
              title: 'echo s1',
              input: { command: 'echo s1' },
            },
            'execute',
          );
        }
        return { text: await Promise.race([ws1DoneGate.promise, abortPromise]) };
      }
      if (req.input.includes('session-two-run')) {
        return { text: await Promise.race([ws2Gate.promise, abortPromise]) };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const term = new MemoryTerminal(136, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      let capturedCard: ApprovalCardComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) capturedCard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      ctrl.tui.start();

      // Launch WorkSession 1 (Sage) & WorkSession 2 (Sage) concurrently
      await ctrl.handleSubmit('$main style sage');
      await ctrl.handleSubmit('$ship 会话一 :: session-one-run');
      const ws1 = app.workSessions.getWorkSession('S-1');
      await waitFor(() => app.workSessionRunner.isRunning(ws1.id));

      await ctrl.handleSubmit('$ship 会话二 :: session-two-run');
      const ws2 = app.workSessions.getWorkSession('S-2');
      await waitFor(() => app.workSessionRunner.isRunning(ws2.id));
      expect(app.workSessionRunner.getRunningCount()).toBe(2);

      // Enter WorkSession 2 while WorkSession 1 keeps running in background
      await ctrl.handleSubmit(`$session use ${ws2.code}`);
      expect(ctrl.getActiveWorkSession()?.id).toBe(ws2.id);

      // Unified Sessions Sidebar renders pinned MAIN row + running WorkSessions with SG tags
      const sidebarPlain = stripAnsi(ctrl.taskSidebar.render(34, 24).join('\n'));
      expect(sidebarPlain).toContain('Sessions');
      expect(sidebarPlain).toContain('MAIN');
      expect(sidebarPlain).toContain('SG');
      expect(sidebarPlain).toContain('S-1');
      expect(sidebarPlain).toContain('S-2');

      // `$session list --all` lists both active WorkSessions
      await ctrl.handleSubmit('$session list --all');
      const listFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(listFeed).toContain("All WorkSessions in 'default'");
      expect(listFeed).toContain('S-1');
      expect(listFeed).toContain('S-2');

      // Trigger approval from background WorkSession S-1 while user is viewing S-2 -> shows [S-1] source badge!
      ws1ApprovalGate.resolve();
      await waitFor(() => ctrl!.tui.hasOverlay() && Boolean(capturedCard));
      const cardPlain = stripAnsi(capturedCard!.render(96).join('\n'));
      expect(cardPlain).toContain('[S-1]');
      term.sendInput('y');
      await waitFor(() => !ctrl!.tui.hasOverlay());
      expect(approvalOutcome).toBe('allow_once');

      // Pressing Esc while viewing S-2 pauses ONLY S-2, keeping S-1 alive!
      term.sendInput('\x1b');
      await waitFor(() => !app.workSessionRunner.isRunning(ws2.id));
      expect(app.workSessionRunner.isRunning(ws2.id)).toBe(false);
      expect(app.workSessionRunner.isRunning(ws1.id)).toBe(true);

      // Graceful exit guard: first `$exit` warns about running background WorkSession S-1 without quitting
      await ctrl.handleSubmit('$exit');
      expect(ctrl.isClosed()).toBe(false);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('background work session(s)');

      // Second `$exit` within 10s pauses S-1 and exits cleanly
      await ctrl.handleSubmit('$exit');
      expect(ctrl.isClosed()).toBe(true);
      await waitFor(() => app.workSessionRunner.getRunningCount() === 0);

      ws1DoneGate.resolve('late');
      ws2Gate.resolve('late');
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('renders unified Sessions TaskSidebar with pinned MAIN row, SG/OR style badges, hit-testing, and keyboard actions within width bounds', () => {
    const now = '2026-12-26T00:00:00.000Z';
    const wsSage: WorkSession = {
      id: 'ws_sage_1',
      domainId: 'dom_personal',
      code: 'S-1',
      title: 'Fix note layout width',
      goal: 'Fix note layout width',
      status: 'active',
      policy: {
        style: 'sage',
        phaseGate: 'none',
        verificationMode: 'quick',
      },
      autoCreated: false,
      cwd: '/tmp',
      transcriptSessionId: 'ses_ws_1',
      activePlanVersion: null,
      createdAt: now,
      updatedAt: now,
    };
    const wsOrch: WorkSession = {
      id: 'ws_orch_2',
      domainId: 'dom_personal',
      code: 'S-2',
      title: 'Refactor storage layer',
      goal: 'Refactor storage layer',
      status: 'done',
      policy: {
        style: 'orchestrator',
        phaseGate: 'none',
        verificationMode: 'strict',
      },
      autoCreated: false,
      cwd: '/tmp',
      transcriptSessionId: 'ses_ws_2',
      activePlanVersion: null,
      createdAt: now,
      updatedAt: now,
    };

    const rows: BoardSessionRow[] = [
      {
        session: wsSage,
        completedTasks: 1,
        totalTasks: 3,
        hasWaitingApprovalTask: false,
        isActive: false,
      },
      {
        session: wsOrch,
        completedTasks: 2,
        totalTasks: 2,
        hasWaitingApprovalTask: false,
        isActive: false,
      },
    ];
    const liveMap = new Map<string, SessionSidebarLiveMeta>([
      [
        wsSage.id,
        {
          startedAt: Date.now() - 4000,
          activeToolName: 'read_file',
          waitingApproval: false,
          queuedCount: 0,
        },
      ],
    ]);

    const actions: TaskSidebarAction[] = [];
    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'default',
        main: { running: false, isActive: true },
        sessions: rows,
        currentPermissionMode: 'auto',
        busy: false,
        liveByWorkSessionId: liveMap,
      },
      (act) => actions.push(act),
      () => {},
    );

    try {
      setActiveLocale('en-US');
      for (const width of [36, 24]) {
        const rendered = sidebar.render(width, 20);
        for (const line of rendered) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
        const plain = rendered.map(stripAnsi).join('\n');
        expect(plain).toContain('◆ Sessions 1/2');
        expect(plain).toContain('MAIN');
        expect(plain).toContain('S-1');
        expect(plain).toContain('SG');
        expect(plain).toContain('S-2');
        expect(plain).toContain('OR');
      }

      // Keyboard navigation: starts on pinned MAIN (-1); 'j' selects S-1; 'p' pauses S-1; 'u' returns to Main
      sidebar.focused = true;
      const focusedPlain = sidebar.render(42, 20).map(stripAnsi).join('\n');
      expect(focusedPlain).toContain('FOCUS');
      expect(focusedPlain).toContain('↵ open');
      expect(focusedPlain).toContain('u Main');

      sidebar.handleInput('j');
      expect(sidebar.getSelectedSession()?.session.code).toBe('S-1');
      sidebar.handleInput('p');
      expect(actions.at(-1)).toEqual({ type: 'pause_session', sessionCode: 'S-1' });

      sidebar.handleInput('j');
      expect(sidebar.getSelectedSession()?.session.code).toBe('S-2');
      sidebar.handleInput('a');
      expect(actions.at(-1)).toEqual({ type: 'archive_session', sessionCode: 'S-2' });

      sidebar.handleInput('u');
      expect(sidebar.getSelectedSession()).toBeUndefined();
      expect(actions.at(-1)).toEqual({ type: 'select_main' });

      // Row click hit-testing activates clicked WorkSession on double-click (1-indexed terminal row)
      const lines = sidebar.render(36, 20).map(stripAnsi);
      const s1RowIdx = lines.findIndex((l) => l.includes('S-1'));
      expect(s1RowIdx).toBeGreaterThan(0);
      const s1PanelRow = s1RowIdx + 1;
      expect(sidebar.handleRowClick(s1PanelRow, 1000)).toBe('selected');
      expect(sidebar.handleRowClick(s1PanelRow, 1100)).toBe('activated');
      expect(actions.at(-1)).toEqual({ type: 'select_session', sessionCode: 'S-1' });
    } finally {
      setActiveLocale('en-US');
    }
  });
});
