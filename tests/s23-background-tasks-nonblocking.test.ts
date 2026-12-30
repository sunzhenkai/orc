import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPermissionHandler,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import { handleMcpJsonRpcMessage } from '../src/adapters/ipc/mcp-bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import {
  ConcurrencySemaphore,
  ORC_DECISION_MARKER,
  parseBindingSpec,
  parsePresetLaunchArgs,
  resolvePresetLaunchConfig,
  type PluginToolTier,
} from '../src/domain/types.js';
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

  constructor(columns = 130, rows = 36) {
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

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('Slice 23: Non-Blocking Background WorkSessions, Live Inspection & Concurrent Isolation', () => {
  it('enforces Main pre-execution write interception while allowing readonly inspections inline and parses all 5 launch presets cleanly', async () => {
    const offloaded: string[] = [];
    const tiers: Record<string, PluginToolTier> = {
      session_list: 'readonly',
      session_dispatch: 'orchestrator_plan',
      task_run: 'side_effect',
    };
    const handler = buildPermissionHandler({
      mode: 'auto',
      toolTierResolver: (name) => tiers[name.replace(/^.*__/u, '')],
      mainReadonlyGuard: {
        onWriteAttempt: (req) => offloaded.push(req.toolName),
      },
    });
    const ac = new AbortController();

    // Readonly tools & cooperative dispatch stay inline on Main
    for (const req of [
      { toolName: 'read_file', toolKind: 'read', input: { path: 'README.md' } },
      { toolName: 'bash', toolKind: 'execute', input: { command: 'git status' } },
      { toolName: 'mcp__orc__session_list', input: {} },
      { toolName: 'mcp__orc__session_dispatch', input: { prompt: '梳理 host-a 磁盘清理方案' } },
    ]) {
      const dec = await handler(req, ac.signal);
      expect(dec.outcome, req.toolName).toBe('allow');
    }
    expect(offloaded).toEqual([]);

    // Workspace edits & mutating commands trigger immediate pre-execution offload
    for (const req of [
      { toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/index.ts' } },
      { toolName: 'bash', toolKind: 'execute', input: { command: 'pnpm test' } },
      { toolName: 'mcp__orc__task_run', input: {} },
    ]) {
      const dec = await handler(req, ac.signal);
      expect(dec.outcome, req.toolName).toBe('deny');
      expect(dec.reason, req.toolName).toBe('main_session_offload_triggered');
    }
    expect(offloaded).toEqual(['edit_file', 'bash', 'mcp__orc__task_run']);

    // Explicit launch presets parse args & resolve their exact policies
    expect(parsePresetLaunchArgs('梳理 host-a 磁盘清理方案')?.title).toBe('梳理 host-a 磁盘清理方案');
    expect(parsePresetLaunchArgs('梳理 host-b 机器磁盘清理方案')?.title).toBe('梳理 host-b 机器磁盘清理方案');
    expect(resolvePresetLaunchConfig('ship').policy.verificationMode).toBe('quick');
    expect(resolvePresetLaunchConfig('fix').policy.verificationMode).toBe('strict');
    expect(resolvePresetLaunchConfig('epic').policy.phaseGate).toBe('plan_approval');
    expect(resolvePresetLaunchConfig('research').policy.phaseGate).toBe('readonly_only');
    expect(resolvePresetLaunchConfig('research').policy.noWorktree).toBe(true);
  });

  it('dispatches two concurrent background WorkSessions from Main deck without blocking, queuing, hijacking focus, or mixing sessions', async () => {
    const dir = await makeTempDir('orc-s23-two-bg-');
    const hostAGate = new Deferred<string>();
    const hostBGate = new Deferred<string>();
    const startedByPrompt = new Map<string, string>(); // prompt -> sessionId

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('host-a 磁盘清理方案')) {
        startedByPrompt.set('host-a', req.sessionId);
        const text = await hostAGate.promise;
        return { text };
      }
      if (req.input.includes('host-b 机器磁盘清理方案')) {
        startedByPrompt.set('host-b', req.sessionId);
        const text = await hostBGate.promise;
        return { text };
      }
      return { text: `inline-reply: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // Seed an already completed S-1
      const s1 = app.workSessions.createWorkSession({
        title: '$commit-push',
        goal: 'commit and push',
        preset: 'ship',
      });
      app.workSessions.completeWorkSession(s1.id, { verificationSummary: 'pushed' });

      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      // Main deck starts free without trapping focus on completed S-1
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Dispatch session 1 via $bg -> immediately creates S-2 in background without blocking Main
      await ctrl.handleSubmit('$ship 梳理 host-a 磁盘清理方案');
      expect(ctrl.isBusy()).toBe(false);
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.getRunningWorkSessionCount()).toBe(1);

      // Dispatch session 2 immediately while S-2 is STILL running -> creates S-3 concurrently!
      await ctrl.handleSubmit('$ship 梳理 host-b 机器磁盘清理方案');
      expect(ctrl.isBusy()).toBe(false);
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.getRunningWorkSessionCount()).toBe(2);

      await waitFor(() => startedByPrompt.has('host-a') && startedByPrompt.has('host-b'));

      const s2 = app.workSessions.getWorkSession('S-2');
      const s3 = app.workSessions.getWorkSession('S-3');
      expect(s2.status).toBe('active');
      expect(s3.status).toBe('active');
      expect(s2.policy.preset).toBe('ship');
      expect(s3.policy.preset).toBe('ship');
      expect(s2.permissionMode).toBe('ask');
      expect(s3.permissionMode).toBe('ask');
      // Each background WorkSession runs on its own isolated transcriptSessionId!
      expect(startedByPrompt.get('host-a')).toBe(s2.transcriptSessionId);
      expect(startedByPrompt.get('host-b')).toBe(s3.transcriptSessionId);
      expect(s2.transcriptSessionId).not.toBe(s3.transcriptSessionId);

      // Both running background sessions appear in right sidebar & width stays safe at 130 and 84 cols
      for (const width of [130, 84]) {
        const lines = ctrl.tui.render(width);
        for (const l of lines) {
          expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }
      const widePlain = stripAnsi(ctrl.tui.render(130).join('\n'));
      expect(widePlain).toContain('S-2');
      expect(widePlain).toContain('S-3');
      expect(widePlain).toContain('bg:2');
      expect(widePlain).not.toContain('Queued (1)');

      // Main window stays usable for direct Main Q&A via $orc without creating an S-4 session
      await ctrl.handleSubmit('$orc 你好');
      expect(
        app.workSessions
          .listWorkSessions('default')
          .map((s) => s.code)
          .sort(),
      ).toEqual(['S-1', 'S-2', 'S-3']);

      // Finish both background session turns -> land cleanly in 'waiting' (single turn != session done)
      // with isolated histories and persistent Inbox handoffs
      hostAGate.resolve('HOST-A 清理方案：清理 /data/docker build cache 可释放 32GB。');
      hostBGate.resolve('HOST-B 清理方案：清理 ~/Library/Caches 与 Xcode DerivedData 可释放 48GB。');
      await app.workSessionRunner.waitForSessions(['S-2', 'S-3']);

      expect(ctrl.getRunningWorkSessionCount()).toBe(0);
      expect(app.workSessions.getWorkSession('S-2').status).toBe('waiting');
      expect(app.workSessions.getWorkSession('S-3').status).toBe('waiting');

      const s2Msgs = app.chat.listMessages(s2.transcriptSessionId);
      const s3Msgs = app.chat.listMessages(s3.transcriptSessionId);
      expect(s2Msgs.map((m) => m.content).join('\n')).toContain('HOST-A 清理方案');
      expect(s2Msgs.map((m) => m.content).join('\n')).not.toContain('HOST-B 清理方案');
      expect(s3Msgs.map((m) => m.content).join('\n')).toContain('HOST-B 清理方案');
      expect(s3Msgs.map((m) => m.content).join('\n')).not.toContain('HOST-A 清理方案');

      expect(ctrl.getPendingHandoffCount()).toBe(2);
      const afterScreen = stripAnsi(ctrl.tui.render(130).join('\n'));
      expect(afterScreen).toContain(t('tui.composer.pendingBadge', { count: 2 }));
      expect(afterScreen).toContain('S-2');
      expect(afterScreen).toContain('S-3');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports switching into a running background WorkSession to inspect live stream, queuing a per-session follow-up, and pausing one session without stopping siblings', async () => {
    const dir = await makeTempDir('orc-s23-live-switch-');
    const s1Turn1Gate = new Deferred<string>();
    const s2Gate = new Deferred<string>();
    let s1LiveEmitted = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('梳理 host-a')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_s1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_ssh_lnv',
          toolName: 'run_command',
          title: 'ssh host-a df -hT',
        });
        await req.onEvent?.({
          type: 'text.delta',
          runId: 'r_s1',
          timestamp: new Date().toISOString(),
          text: '正在分析 host-a 磁盘占用…',
        });
        s1LiveEmitted = true;
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted by user')),
            { once: true },
          );
          void s1Turn1Gate.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('梳理 host-b')) {
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted')),
            { once: true },
          );
          void s2Gate.promise.then((text) => resolve({ text }));
        });
      }
      return { text: `follow-up done: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      await ctrl.handleSubmit('$ship 梳理 host-a 磁盘清理方案');
      await ctrl.handleSubmit('$ship 梳理 host-b 机器磁盘清理方案');
      await waitFor(() => s1LiveEmitted);

      const selectSidebarCode = (code: string) => {
        term.sendInput('\x12'); // Ctrl+R focus sidebar
        const ordered = ctrl.taskSidebar.getOrderedSessions();
        const targetIdx = ordered.findIndex((r) => r.session.code === code);
        expect(targetIdx).toBeGreaterThanOrEqual(0);
        for (
          let step = 0;
          step < ordered.length + 2 && ctrl.taskSidebar.getSelectedSession()?.session.code !== code;
          step += 1
        ) {
          const curIdx = ctrl.taskSidebar
            .getOrderedSessions()
            .findIndex((r) => r.session.id === ctrl.taskSidebar.getSelectedSession()?.session.id);
          term.sendInput(curIdx < targetIdx ? '\x1b[B' : '\x1b[A');
        }
        expect(ctrl.taskSidebar.getSelectedSession()?.session.code).toBe(code);
      };

      // Switch into running S-1 via Ctrl+R sidebar while BOTH sessions are still running!
      selectSidebarCode('S-1');
      term.sendInput('\r');

      expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');
      const s1FeedPlain = stripAnsi(ctrl.feed.render(92).join('\n'));
      expect(s1FeedPlain).toContain('处理中 · 已完成 0/1 步（正在排查信息）');
      expect(s1FeedPlain).toContain('Ctrl+O 展开明细');
      expect(s1FeedPlain).not.toContain('run_command');
      expect(s1FeedPlain).not.toContain('ssh host-a df -hT');
      expect(s1FeedPlain).toContain('正在分析 host-a 磁盘占用…');

      // Ctrl+O expands raw tool cards in WorkSession; Ctrl+O again collapses back to compact summary
      term.sendInput('\x0f');
      const s1FeedExpanded = stripAnsi(ctrl.feed.render(92).join('\n'));
      expect(s1FeedExpanded).toContain('run_command');
      expect(s1FeedExpanded).toContain('ssh host-a df -hT');
      term.sendInput('\x0f');
      expect(stripAnsi(ctrl.feed.render(92).join('\n'))).not.toContain('run_command');
      // User bubble for the active turn must NOT be duplicated!
      const userOccurrences = s1FeedPlain.split('梳理 host-a 磁盘清理方案').length - 1;
      expect(userOccurrences).toBeLessThanOrEqual(2); // 1 in Entered notice title + 1 user bubble

      // Send a follow-up while focused inside running S-1 -> queues ONLY onto S-1 (does not create S-3!)
      await ctrl.handleSubmit('顺便统计一下 docker 镜像体积');
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(2);
      const s1Screen = stripAnsi(ctrl.tui.render(130).join('\n'));
      expect(s1Screen).toContain('Queued (1)');
      expect(s1Screen).toContain('顺便统计一下 docker 镜像体积');

      // Switch to S-2 -> S-1's follow-up queue is NOT shown on S-2
      selectSidebarCode('S-2');
      term.sendInput('\r');
      expect(ctrl.getActiveWorkSession()?.code).toBe('S-2');
      expect(stripAnsi(ctrl.tui.render(130).join('\n'))).not.toContain('顺便统计一下 docker 镜像体积');

      // Pause ONLY S-1 via sidebar 'p' -> S-1 stops & transitions to paused, S-2 keeps running!
      selectSidebarCode('S-1');
      term.sendInput('p');
      term.sendInput('\x1b'); // unfocus sidebar

      await waitFor(() => !app.workSessionRunner.isRunning(app.workSessions.getWorkSession('S-1').id));
      expect(app.workSessions.getWorkSession('S-1').status).toBe('paused');
      expect(app.workSessionRunner.isRunning(app.workSessions.getWorkSession('S-2').id)).toBe(true);

      // S-2 finishes turn cleanly unaffected by S-1's cancellation (lands in waiting awaiting disposition)
      s2Gate.resolve('HOST-B 方案已完成');
      await app.workSessionRunner.waitForSessions(['S-2']);
      expect(app.workSessions.getWorkSession('S-2').status).toBe('waiting');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('serializes concurrent perm:ask approvals in FIFO ApprovalQueue with [S-x] badges and evicts cancelled session approvals cleanly', async () => {
    const dir = await makeTempDir('orc-s23-approvals-');
    const outcomes = new Map<string, string>();
    let askedCount = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.onAskPermission) {
        askedCount += 1;
        const label = req.input.includes('host-a')
          ? 'host-a'
          : req.input.includes('host-b')
            ? 'host-b'
            : req.input.includes('cancel-me')
              ? 'cancel'
              : 'keep';
        const decision = await req.onAskPermission(
          {
            requestId: `req_${label}`,
            toolName: 'run_command',
            toolKind: 'execute',
            title: `ssh ${label} df -h`,
            input: { command: `ssh ${label} df -h` },
          },
          'execute',
        );
        outcomes.set(label, decision);
        return { text: `${label}: ${decision}` };
      }
      return { text: 'no-ask' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let activeCard: ApprovalCardComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof ApprovalCardComponent) activeCard = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;
      void ctrl.run();

      await ctrl.handleSubmit('$ship 梳理 host-a 磁盘清理方案');
      await waitFor(() => askedCount === 1 && ctrl.getPendingApprovalCount() === 1);
      await ctrl.handleSubmit('$ship 梳理 host-b 机器磁盘清理方案');

      await waitFor(() => askedCount === 2 && ctrl.getPendingApprovalCount() === 2);
      expect(ctrl.tui.hasOverlay()).toBe(true);
      expect(activeCard).toBeDefined();

      // First approval card shows [S-1] and live-updated queue count 1/2 pending
      const card1Lines = activeCard!.render(96);
      for (const l of card1Lines) {
        expect(visibleWidth(l)).toBeLessThanOrEqual(96);
      }
      const card1Plain = stripAnsi(card1Lines.join('\n'));
      expect(card1Plain).toContain('[S-1]');
      expect(card1Plain).toContain('1/2 pending');

      // StatusLine also indicates 2 pending approvals
      expect(stripAnsi(ctrl.tui.render(130).join('\n'))).toContain('▲ 2 approval');

      // Press 'y' -> approves S-1 and IMMEDIATELY surfaces S-2's ApprovalCard!
      term.sendInput('y');
      await waitFor(() => outcomes.get('host-a') === 'allow_once');
      await waitFor(() => ctrl.getPendingApprovalCount() === 1 && ctrl.tui.hasOverlay());

      const card2Plain = stripAnsi(activeCard!.render(96).join('\n'));
      expect(card2Plain).toContain('[S-2]');
      expect(card2Plain).not.toContain('1/2 pending');

      // Press 'y' -> approves S-2, both sessions finish cleanly
      term.sendInput('y');
      await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);
      expect(outcomes.get('host-b')).toBe('allow_once');
      expect(ctrl.getPendingApprovalCount()).toBe(0);
      expect(ctrl.tui.hasOverlay()).toBe(false);

      // Sub-scenario B: pause session S-3 while its approval card is active -> S-4 immediately pops up!
      askedCount = 0;
      await ctrl.handleSubmit('$ship 梳理 cancel-me 磁盘清理方案');
      await waitFor(() => askedCount === 1 && ctrl.getPendingApprovalCount() === 1);
      await ctrl.handleSubmit('$ship 梳理 keep-me 磁盘清理方案');
      await waitFor(() => askedCount === 2 && ctrl.getPendingApprovalCount() === 2);

      const s3BeforeCancel = stripAnsi(activeCard!.render(96).join('\n'));
      expect(s3BeforeCancel).toContain('[S-3]');

      app.workSessionRunner.pauseOrCancelSession('S-3', 'pause', 'Cancel S-3 approval');
      // Wait for S-3 cancellation to evict its active approval card, settle 'deny', and pop S-4
      await waitFor(
        () =>
          outcomes.get('cancel') === 'deny' &&
          stripAnsi(activeCard!.render(96).join('\n')).includes('[S-4]'),
      );
      expect(outcomes.get('cancel')).toBe('deny');

      term.sendInput('y');
      await app.workSessionRunner.waitForSessions(['S-3', 'S-4']);
      expect(outcomes.get('keep')).toBe('allow_once');
      expect(app.workSessions.getWorkSession('S-3').status).toBe('paused');
      expect(app.workSessions.getWorkSession('S-4').status).toBe('waiting');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('enforces ConcurrencySemaphore abort safety, ACP maxConcurrentSessions queueing + prune cleanup, and work-session-scoped IPC header isolation', async () => {
    // 1. Unit test ConcurrencySemaphore with abort while queued
    const sem = new ConcurrencySemaphore(2);
    const g1 = new Deferred<void>();
    const g2 = new Deferred<void>();
    let peak = 0;
    let active = 0;

    const track = async (gate?: Deferred<void>, signal?: AbortSignal): Promise<string> =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          if (gate) await gate.promise;
          return 'ok';
        } finally {
          active -= 1;
        }
      }, signal);

    const r1 = track(g1);
    const r2 = track(g2);
    const ac3 = new AbortController();
    const r3 = track(undefined, ac3.signal);
    const r4 = track();

    await waitFor(() => sem.activeCount === 2 && sem.waitingCount === 2);
    ac3.abort();
    await expect(r3).rejects.toThrow(/cancelled/i);
    expect(sem.waitingCount).toBe(1);

    g1.resolve();
    g2.resolve();
    expect(await Promise.all([r1, r2, r4])).toEqual(['ok', 'ok', 'ok']);
    expect(peak).toBe(2);
    expect(sem.activeCount).toBe(0);

    // 2. 3 concurrent ACP background WorkSessions with bridge-enforced maxConcurrentSessions = 2 -> peak <= 2 + closed on prune
    const dir = await makeTempDir('orc-s23-acp-ipc-');
    const acpSem = new ConcurrencySemaphore(2);
    let acpActive = 0;
    let acpPeak = 0;
    const bridge = new FakeBridge(async (req) =>
      acpSem.run(async () => {
        acpActive += 1;
        acpPeak = Math.max(acpPeak, acpActive);
        await new Promise((r) => setTimeout(r, 40));
        acpActive -= 1;
        return { text: 'acp bg completed' };
      }, req.signal),
    );

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.updateHarnixSettings({
        defaultKind: 'acp',
        acp: {
          defaultAgentId: 'antigravity',
          maxConcurrentSessions: 2,
          agents: {
            antigravity: {
              id: 'antigravity',
              name: 'Antigravity',
              command: 'antigravity',
              args: ['--acp'],
              envPassthrough: [],
              enabled: true,
              permission: {
                defaultDecision: 'allow',
                allowKinds: ['read'],
                denyKinds: [],
                readonlyOnly: false,
              },
            },
          },
        },
      });

      const h1 = app.workSessionRunner.dispatchTurn({
        domainSlug: 'default',
        title: 'ACP Session 1',
        input: '梳理机器 A 清理方案',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });
      const h2 = app.workSessionRunner.dispatchTurn({
        domainSlug: 'default',
        title: 'ACP Session 2',
        input: '梳理机器 B 清理方案',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });
      const h3 = app.workSessionRunner.dispatchTurn({
        domainSlug: 'default',
        title: 'ACP Session 3',
        input: '梳理机器 C 清理方案',
        cwd: dir,
        overrideBinding: parseBindingSpec('acp:antigravity'),
      });

      await app.workSessionRunner.waitForSessions([h1.session.code, h2.session.code, h3.session.code]);
      expect(acpPeak).toBeLessThanOrEqual(2);

      // 3. WorkSession-scoped IPC header routing: MCP call scoped to s1 mutates s1 even when UI focus is s2!
      const s1 = app.workSessions.getWorkSession(h1.session.id);
      const s2 = app.workSessions.getWorkSession(h2.session.id);
      const domain = app.domains.resolve('default');

      const ipc = new OrcIpcServer({
        registry: app.plugins,
        getContext: (scope) => {
          const target = scope?.workSessionId
            ? app.store.getWorkSessionById(scope.workSessionId)
            : s2;
          return {
            mode: 'work_session',
            domainId: domain.id,
            domainSlug: domain.slug,
            sessionId: scope?.sessionId ?? target!.transcriptSessionId,
            workSessionId: target!.id,
            sessionCode: target!.code,
            cwd: dir,
            permissionMode: 'auto',
          };
        },
      });
      const url = await ipc.start();
      try {
        const res = await handleMcpJsonRpcMessage(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'task_set_tree',
              arguments: {
                tasks: [{ id: '1', title: 'Scoped to S1 only', status: 'in_progress' }],
              },
            },
          },
          url,
          ipc.token,
          { sessionId: s1.transcriptSessionId, workSessionId: s1.id, sessionCode: s1.code },
        );
        expect(res).toBeTruthy();
        expect(app.sessionTasks.getTree('work_session', s1.id).summary.total).toBe(1);
        expect(app.sessionTasks.getTree('work_session', s2.id).summary.total).toBe(0);
      } finally {
        await ipc.close();
      }

      // Completing, archiving & pruning closed WorkSessions closes their underlying ACP bridge sessions
      // (s1 intentionally leaves task '1' in_progress to verify IPC scope isolation; align with Q2 explicit user closure)
      for (const h of [h1, h2, h3]) {
        app.workSessions.completeWorkSession(h.session.id, {
          actor: 'user',
          allowIncompleteClosure: true,
        });
        app.workSessionRunner.archiveSession(h.session.id);
      }
      app.workSessionRunner.pruneClosedSessions({ domainSlug: 'default' });
      expect(bridge.closedSessions).toContain(h1.session.transcriptSessionId);
      expect(bridge.closedSessions).toContain(h2.session.transcriptSessionId);
      expect(bridge.closedSessions).toContain(h3.session.transcriptSessionId);
    } finally {
      await app.close();
    }
  });

  it('supports session_dispatch / default bg / $orc direct Main / waiting convergence', async () => {
    const dir = await makeTempDir('orc-s23-tools-boundaries-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('FANOUT_TWO')) {
        const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
        const ctx = {
          runId: 'r_fanout',
          sessionId: req.sessionId,
          signal: new AbortController().signal,
        };
        const d1 = await tools.get('session_dispatch')!.execute(
          { title: 'BG Alpha', prompt: '执行任务 Alpha', preset: 'ship' },
          ctx,
        );
        const d2 = await tools.get('session_dispatch')!.execute(
          { title: 'BG Beta', prompt: '执行任务 Beta', preset: 'fix' },
          ctx,
        );
        expect(d1.isError).toBe(false);
        expect(d2.isError).toBe(false);
        return { text: 'Dispatched BG Alpha and BG Beta.' };
      }
      return { text: `Done: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(124, 32);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      // 1. Direct Main Q&A via $orc stays inline without spawning background WorkSessions
      await ctrl.handleSubmit('$orc 解释一下当前模块结构');
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(0);

      // 2. Explicit $bg dispatches a background WorkSession non-blockingly and converges to 'waiting'
      await ctrl.handleSubmit('$ship 显式后台任务 :: 梳理显式清理方案');
      expect(ctrl.isBusy()).toBe(false);
      await app.workSessionRunner.waitForSessions(['S-1']);
      expect(app.workSessions.getWorkSession('S-1').status).toBe('waiting');

      // 3. Direct Main Q&A via $orc in readonly mode also keeps turns inline without creating WorkSessions
      await ctrl.handleSubmit('$permission readonly');
      await ctrl.handleSubmit('$orc 梳理 host-b 机器磁盘清理方案');
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(1);
      await ctrl.handleSubmit('$permission ask');

      // 4. Main LLM cooperative fan-out via session_dispatch:
      //    single conversational turns converge to 'waiting' (never dangling 'active', never premature 'done')
      const mainSes = app.chat.getOrCreateMainSession(app.domains.resolve('default'), dir);
      await app.chat.sendMessage({
        sessionId: mainSes.id,
        agentMode: 'main',
        input: 'FANOUT_TWO',
      });
      await app.workSessionRunner.waitForSessions();

      const alpha = app.workSessions.listWorkSessions('default').find((s) => s.title === 'BG Alpha');
      const beta = app.workSessions.listWorkSessions('default').find((s) => s.title === 'BG Beta');
      expect(alpha?.status).toBe('waiting');
      expect(beta?.status).toBe('waiting');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('clears composer background status when a focused background WorkSession completes, pauses, or loses focus, and clears Main waiting-approval badge on resolution', async () => {
    const dir = await makeTempDir('orc-s23-composer-clear-');
    const s1Gate = new Deferred<string>();
    const s2Gate = new Deferred<string>();
    const fgAfterApprovalGate = new Deferred<string>();
    let s1ToolStarted = false;
    let s2ToolStarted = false;
    let fgApprovalAsked = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('梳理 host-a')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_s1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_s1_cmd',
          toolName: 'run_command',
          title: 'ssh host-a df -h',
        });
        s1ToolStarted = true;
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted by user')),
            { once: true },
          );
          void s1Gate.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('梳理 host-b')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_s2',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_s2_cmd',
          toolName: 'run_command',
          title: 'ssh host-b df -h',
        });
        s2ToolStarted = true;
        return new Promise((resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted by user')),
            { once: true },
          );
          void s2Gate.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('ASK_FG_PERM') && req.onAskPermission) {
        fgApprovalAsked = true;
        await req.onAskPermission(
          {
            requestId: 'req_fg_perm',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'echo fg',
            input: { command: 'echo fg' },
          },
          'execute',
        );
        const text = await fgAfterApprovalGate.promise;
        return { text };
      }
      return { text: `ok: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      void ctrl.run();

      await ctrl.handleSubmit('$ship 梳理 host-a 磁盘清理方案');
      await waitFor(() => s1ToolStarted);

      // Focus running S-1 -> composer top-right shows spinner + humanized action + Esc pause by default
      await ctrl.handleSubmit('$session use S-1');
      const runningComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(runningComposer).toContain('S-1 · active');
      expect(runningComposer).toContain('S-1 · 正在排查信息');
      expect(runningComposer).not.toContain('S-1 · run_command');
      expect(runningComposer).toContain('Esc pause');
      expect(runningComposer).toContain('Follow up on this session');

      // Ctrl+O expands details -> composer shows raw tool name until toggled back
      term.sendInput('\x0f');
      expect(stripAnsi(ctrl.composer.render(110).join('\n'))).toContain('S-1 · run_command');
      term.sendInput('\x0f');
      expect(stripAnsi(ctrl.composer.render(110).join('\n'))).toContain('S-1 · 正在排查信息');

      // Scenario 1: Focused background session S-1 finishes turn -> composer clears active tool label!
      s1Gate.resolve('HOST-A 清理完成');
      await app.workSessionRunner.waitForSessions(['S-1']);
      expect(app.workSessions.getWorkSession('S-1').status).toBe('waiting');

      const completedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(completedComposer).toContain('S-1 · waiting');
      expect(completedComposer).not.toContain('S-1 · 正在排查信息');
      expect(completedComposer).not.toContain('S-1 · run_command');
      expect(completedComposer).not.toContain('Esc pause');
      expect(completedComposer).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      expect(completedComposer).toContain('permission:ask');
      expect(completedComposer).toContain('Ctrl+X main');

      // Scenario 2: Start S-2, focus it while running, then clear session focus -> composer clears S-2 tool label
      await ctrl.handleSubmit('$session exit');
      await ctrl.handleSubmit('$ship 梳理 host-b 机器磁盘清理方案');
      await waitFor(() => s2ToolStarted);
      await ctrl.handleSubmit('$session use S-2');
      expect(stripAnsi(ctrl.composer.render(110).join('\n'))).toContain('S-2 · 正在排查信息');

      await ctrl.handleSubmit('$session exit');
      const unfocusedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(unfocusedComposer).not.toContain('S-2 · 正在排查信息');
      expect(unfocusedComposer).not.toContain('S-2 · run_command');
      expect(unfocusedComposer).not.toContain('Esc pause');
      expect(unfocusedComposer).toContain('bg:1');

      // Scenario 3: Refocus S-2 and pause via Esc -> composer clears S-2 tool label and shows paused
      await ctrl.handleSubmit('$session use S-2');
      expect(stripAnsi(ctrl.composer.render(110).join('\n'))).toContain('S-2 · 正在排查信息');
      term.sendInput('\x1b'); // Esc pauses active background WorkSession
      await app.workSessionRunner.waitForSessions(['S-2']);
      expect(app.workSessions.getWorkSession('S-2').status).toBe('paused');

      const pausedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(pausedComposer).toContain('S-2 · paused');
      expect(pausedComposer).not.toContain('S-2 · 正在排查信息');
      expect(pausedComposer).not.toContain('S-2 · run_command');
      expect(pausedComposer).not.toContain('Esc pause');
      expect(pausedComposer).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);

      // Scenario 4: Main waiting-approval badge clears after approval resolves while turn is still running
      await ctrl.handleSubmit('$session exit');
      const fgTurn = ctrl.handleSubmit('$orc ASK_FG_PERM');
      await waitFor(() => fgApprovalAsked && ctrl.tui.hasOverlay());
      const waitingComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(waitingComposer).toContain('▲');
      expect(waitingComposer).not.toContain('Esc cancel');

      term.sendInput('y');
      await waitFor(() => !ctrl.tui.hasOverlay());
      const resumedComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(resumedComposer).not.toContain('▲');
      expect(resumedComposer).toContain('Esc cancel');

      fgAfterApprovalGate.resolve('fg done');
      await fgTurn;
      const idleComposer = stripAnsi(ctrl.composer.render(110).join('\n'));
      expect(idleComposer).not.toContain('Esc cancel');
      expect(idleComposer).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      expect(idleComposer).toContain('permission:ask');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});
