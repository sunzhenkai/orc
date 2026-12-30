import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessRunResult } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { MAX_FEED_CACHE_SESSIONS, OrcTuiController } from '../src/cli/tui/app.js';
import type { ComposerStatus } from '../src/cli/tui/components/composer-dock.js';
import type { MissionStripState } from '../src/cli/tui/components/mission-strip.js';
import type { StatusLineState } from '../src/cli/tui/components/status-line.js';
import type { TaskSidebarState } from '../src/cli/tui/components/task-sidebar.js';
import type { WorkSession } from '../src/domain/types.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

function makeTempDir(prefix = 'orc-s172-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns = 120;
  rows = 36;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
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

class FakeBridge implements AgentExecutionPort {
  listDescriptors = () => [];
  discoverLocalAcpAgents = async () => [];
  probe = async () => ({ kind: 'native' as const, ok: true, message: 'ok' });
  probeAcpModels = async () => ({ availableModels: [], source: 'none' as const });
  execute = async (_req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> => {
    const result: HarnessRunResult = {
      runId: 'run_1',
      text: 'ok',
      stopReason: 'completed',
      messages: [],
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, turns: 1 },
    };
    return { result, warnings: [] };
  };
  closeSession = async () => {};
  closeAll = async () => {};
}

function createTestHarness() {
  const cwd = makeTempDir('orc-s172-cwd-');
  const orcHome = makeTempDir('orc-s172-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge: new FakeBridge(),
    handoffDistillTimeoutMs: 50,
  });
  openApps.push(app);

  app.agents.addProvider({
    id: 'openai',
    kind: 'openai-compatible',
    name: 'OpenAI',
    baseUrl: 'https://fake.local/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
    apiKey: 'sk-test-fake',
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
  app.domains.update('personal', { defaultCwd: cwd });

  const controller = new OrcTuiController(app, {
    cwd,
    terminal: new MemoryTerminal(),
    autoSummaryOnFinish: false,
  });
  openControllers.push(controller);

  return { app, controller, cwd };
}

type ControllerInternals = {
  mainSession: { readonly id: string };
  activeWorkSession: WorkSession | undefined;
  activeFeedSessionId: string;
  spinnerTick: number;
  busy: boolean;
  busyStartedAt: number | undefined;
  sessionsDirty: boolean;
  inboxDirty: boolean;
  fgLiveUsage:
    | {
        readonly sessionId: string;
        readonly workSessionId?: string;
        readonly taskId?: string;
        contextTokens?: number;
        contextWindow?: number;
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
      }
    | undefined;
  readonly runningSinceByTaskKey: Map<string, number>;
  readonly activeToolByTaskKey: Map<string, string>;
  readonly feedCacheBySessionId: Map<
    string,
    {
      readonly items: readonly unknown[];
      readonly syncedDbMessageCount: number;
      readonly lastSyncedMessageId?: string;
    }
  >;
  renderLiveTick: () => void;
  invalidateTokenUsageCaches: (workSessionId?: string) => void;
  openBoardOverlay: () => void;
  loadActiveSessionHistory: (opts?: { deferLiveAttach?: boolean; skipSavePrevious?: boolean }) => void;
  appendToSessionFeed: (
    sessionId: string,
    append: (feed: OrcTuiController['feed']) => void,
  ) => void;
};

afterEach(async () => {
  vi.restoreAllMocks();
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

describe('S172 — TUI zero-SQLite renderLiveTick and Feed LRU cap', () => {
  it('executes 0 SQLite queries on repeated renderLiveTick() (with and without board overlay) while preserving MissionStrip/StatusLine/Sidebar state', () => {
    const { app, controller, cwd } = createTestHarness();
    const internals = controller as unknown as ControllerInternals;

    // Create an active WorkSession with tasks, plan, checkpoint, running delegations, and handoff
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Zero-SQLite tick session',
      goal: 'Verify live tick does zero SQLite queries',
      cwd,
      style: 'orchestrator',
      preset: 'epic',
    });

    const tasks = app.sessionTasks.replaceExecutableTasks(ws.id, [
      { key: 'T1', title: 'Audit renderLiveTick', objective: 'Find SQLite calls' },
      { key: 'T2', title: 'Cache MissionStrip snapshot', objective: 'Eliminate tick DB queries' },
    ]);
    expect(tasks.length).toBe(2);

    const plan = app.store.createSessionPlan({
      workSessionId: ws.id,
      markdown: '## Goal\nZero SQLite on live tick',
      sections: {
        goal: 'Zero SQLite on live tick',
        constraints: [],
        steps: ['Cache snapshot', 'Verify zero prepare calls'],
        acceptance: ['0 SQLite queries on renderLiveTick'],
      },
    });

    const checkpoint = app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'active',
      decisions: ['Cache MissionStrip DB snapshot'],
      blockers: [],
      nextAction: 'Run renderLiveTick benchmark',
      contextSummary: 'Mid-flight checkpoint',
    });

    // Seed one running delegation on the WorkSession and one on Main
    app.store.createRoleDelegation({
      id: 'dlg_ws_running_1',
      domainId: ws.domainId,
      workSessionId: ws.id,
      roleId: 'explorer',
      mode: 'background',
      prompt: 'Inspect TUI hotpath',
      bindingLabel: 'native:openai@gpt-4o',
      status: 'running',
      ownerPid: process.pid,
      ownerToken: 'test-token',
    });
    app.store.createRoleDelegation({
      id: 'dlg_main_running_1',
      domainId: ws.domainId,
      roleId: 'reviewer',
      mode: 'background',
      prompt: 'Review main diff',
      bindingLabel: 'native:openai@gpt-4o',
      status: 'running',
      ownerPid: process.pid,
      ownerToken: 'test-token',
    });

    app.store.createSessionHandoff({
      domainId: ws.domainId,
      workSessionId: ws.id,
      workSessionStatus: 'active',
      outcome: 'awaiting_action',
      headline: 'Pending verification',
      summaryMarkdown: 'Ready to inspect',
      quickActions: [{ id: 'done', label: '完成', kind: 'complete' }],
      summarySource: 'heuristic',
    });

    // Focus the WorkSession and run initial refreshUi() to warm caches
    internals.activeWorkSession = ws;
    internals.loadActiveSessionHistory();
    controller.refreshUi();

    // Simulate active foreground streaming + running task tool + live token usage
    internals.busy = true;
    internals.busyStartedAt = Date.now() - 2500;
    internals.runningSinceByTaskKey.set(tasks[0]!.id, Date.now() - 1000);
    internals.activeToolByTaskKey.set(tasks[0]!.id, 'read_file');
    internals.fgLiveUsage = {
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      contextTokens: 1234,
      usage: { inputTokens: 500, outputTokens: 250, totalTokens: 750 },
    };
    const streamingItem = controller.feed.startAssistantMessage('native:openai@gpt-4o');
    streamingItem.text = 'Streaming live delta...';

    // Spy on DatabaseSync.prototype.prepare AFTER initial refreshUi()
    const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare');

    // Even if dirty flags are flipped before a tick, renderLiveTick() must NOT touch SQLite
    internals.sessionsDirty = true;
    internals.inboxDirty = true;

    for (let i = 1; i <= 15; i += 1) {
      internals.spinnerTick = i;
      internals.renderLiveTick();
    }

    expect(prepareSpy).toHaveBeenCalledTimes(0);

    // Verify MissionStrip preserved DB snapshot and overlaid fresh live fields
    const missionState = (
      controller.missionStrip as unknown as { state: MissionStripState }
    ).state;
    expect(missionState.session?.id).toBe(ws.id);
    expect(missionState.tasks.length).toBe(2);
    expect(missionState.taskTree?.summary.total).toBe(2);
    expect(missionState.plan?.id).toBe(plan.id);
    expect(missionState.latestCheckpoint?.id).toBe(checkpoint.id);
    expect(missionState.activeDelegations?.length).toBe(1);
    expect(missionState.activeDelegations?.[0]?.roleId).toBe('explorer');
    expect(missionState.roleSummary?.some((r) => r.roleId === 'explorer')).toBe(true);
    expect(missionState.spinnerTick).toBe(15);
    expect(missionState.activeToolByTaskKey.get(tasks[0]!.id)).toBe('read_file');
    expect(missionState.sessionTokenUsage?.totalTokens).toBeGreaterThanOrEqual(750);
    expect(missionState.totalDurationMs).toBeGreaterThan(0);
    expect(missionState.isTotalDurationLive).toBe(true);

    // Verify StatusLine preserved cached activeSessionHandoffCount
    const statusState = (controller.statusLine as unknown as { state: StatusLineState }).state;
    expect(statusState.activeSessionHandoffCount).toBe(1);

    // Verify TaskSidebar preserved cached running delegations for both WorkSession and Main
    const sidebarState = (controller.taskSidebar as unknown as { state: TaskSidebarState }).state;
    const wsLiveMeta = sidebarState.liveByWorkSessionId.get(ws.id);
    expect(wsLiveMeta?.activeRoles?.some((r) => r.roleId === 'explorer')).toBe(true);
    expect(sidebarState.main.activeRoles?.some((r) => r.roleId === 'reviewer')).toBe(true);

    // Open board overlay (allowed to query SQLite once on open + refreshUi), then verify ticks stay 0 SQLite
    internals.openBoardOverlay();
    controller.refreshUi();
    prepareSpy.mockClear();

    internals.sessionsDirty = true;
    internals.inboxDirty = true;
    for (let i = 16; i <= 25; i += 1) {
      internals.spinnerTick = i;
      internals.renderLiveTick();
    }
    expect(prepareSpy).toHaveBeenCalledTimes(0);

    const missionAfterBoardTicks = (
      controller.missionStrip as unknown as { state: MissionStripState }
    ).state;
    expect(missionAfterBoardTicks.spinnerTick).toBe(25);
    expect(missionAfterBoardTicks.tasks.length).toBe(2);
    expect(missionAfterBoardTicks.latestCheckpoint?.id).toBe(checkpoint.id);

    // Switch to a second WorkSession and verify refreshUi() updates the MissionStrip snapshot cleanly
    const ws2 = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Second session',
      goal: 'Separate snapshot',
      cwd,
      style: 'sage',
      preset: 'quick',
    });
    internals.activeWorkSession = ws2;
    internals.loadActiveSessionHistory();
    controller.refreshUi();

    prepareSpy.mockClear();
    internals.spinnerTick = 30;
    internals.renderLiveTick();
    expect(prepareSpy).toHaveBeenCalledTimes(0);

    const missionWs2 = (
      controller.missionStrip as unknown as { state: MissionStripState }
    ).state;
    expect(missionWs2.session?.id).toBe(ws2.id);
    expect(missionWs2.tasks.length).toBe(0);
    expect(missionWs2.latestCheckpoint).toBeUndefined();
    expect(missionWs2.plan).toBeUndefined();
    expect(missionWs2.spinnerTick).toBe(30);
  });

  it('caps feedCacheBySessionId with LRU eviction while preserving active session and MRU entries', () => {
    const { app, controller, cwd } = createTestHarness();
    const internals = controller as unknown as ControllerInternals;

    const totalSessions = MAX_FEED_CACHE_SESSIONS + 6;
    const sessions: WorkSession[] = [];
    for (let i = 0; i < totalSessions; i += 1) {
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: `LRU session ${i}`,
        goal: `Goal ${i}`,
        cwd,
        style: 'sage',
        preset: 'quick',
      });
      app.store.appendMessage({
        sessionId: ws.transcriptSessionId,
        role: 'user',
        content: `Hello from session ${i}`,
      });
      sessions.push(ws);
    }

    // Populate cache by visiting sessions 0..totalSessions-1 sequentially
    for (const ws of sessions) {
      internals.activeWorkSession = ws;
      internals.loadActiveSessionHistory();
    }

    // Cache size must never exceed MAX_FEED_CACHE_SESSIONS
    expect(internals.feedCacheBySessionId.size).toBeLessThanOrEqual(MAX_FEED_CACHE_SESSIONS);

    // Pin session[0] as active, ensure it's in the cache, and then append to MAX_FEED_CACHE_SESSIONS + 3 OTHER sessions
    const pinnedActive = sessions[0]!;
    internals.activeWorkSession = pinnedActive;
    internals.loadActiveSessionHistory();
    expect(internals.activeFeedSessionId).toBe(pinnedActive.transcriptSessionId);
    // Ensure active session snapshot is present in cache
    internals.appendToSessionFeed(sessions[1]!.transcriptSessionId, (feed) => {
      feed.addNotice('info', 'Notice 1');
    });
    // Switch to session 1 and back to session 0 so session 0 is stored in feedCacheBySessionId
    internals.activeWorkSession = sessions[1]!;
    internals.loadActiveSessionHistory();
    internals.activeWorkSession = pinnedActive;
    internals.loadActiveSessionHistory();
    expect(internals.feedCacheBySessionId.has(pinnedActive.transcriptSessionId)).toBe(true);

    // Touch session[2] before writing many newer sessions, then touch session[2] again right before cap overflow
    // First fill cache with sessions 3..(MAX_FEED_CACHE_SESSIONS + 4) via appendToSessionFeed while pinnedActive stays active
    for (let i = 2; i < totalSessions; i += 1) {
      internals.appendToSessionFeed(sessions[i]!.transcriptSessionId, (feed) => {
        feed.addNotice('info', `Background notice ${i}`);
      });
    }

    // Cache size must stay strictly <= MAX_FEED_CACHE_SESSIONS
    expect(internals.feedCacheBySessionId.size).toBe(MAX_FEED_CACHE_SESSIONS);
    // Active session must NEVER be evicted even though it became the oldest entry in the map
    expect(internals.feedCacheBySessionId.has(pinnedActive.transcriptSessionId)).toBe(true);
    // Most recent (MAX_FEED_CACHE_SESSIONS - 1) sessions must be retained
    for (let i = totalSessions - (MAX_FEED_CACHE_SESSIONS - 1); i < totalSessions; i += 1) {
      expect(internals.feedCacheBySessionId.has(sessions[i]!.transcriptSessionId)).toBe(true);
    }
    // Older unaccessed background sessions must have been evicted
    expect(internals.feedCacheBySessionId.has(sessions[1]!.transcriptSessionId)).toBe(false);
    expect(internals.feedCacheBySessionId.has(sessions[2]!.transcriptSessionId)).toBe(false);

    // Verify LRU promotion on access: access the oldest non-active entry, then insert one new entry ->
    // the promoted entry must survive while the next-oldest entry is evicted
    const oldestNonActiveKey = [...internals.feedCacheBySessionId.keys()].find(
      (k) => k !== internals.activeFeedSessionId,
    )!;
    const secondOldestNonActiveKey = [...internals.feedCacheBySessionId.keys()].find(
      (k) => k !== internals.activeFeedSessionId && k !== oldestNonActiveKey,
    )!;
    expect(oldestNonActiveKey).toBeTruthy();
    expect(secondOldestNonActiveKey).toBeTruthy();

    // Access oldestNonActiveKey via appendToSessionFeed (promotes it to MRU)
    internals.appendToSessionFeed(oldestNonActiveKey, (feed) => {
      feed.addNotice('info', 'Promote oldest to MRU');
    });
    // Now insert an evicted session back in -> should evict secondOldestNonActiveKey, NOT oldestNonActiveKey
    internals.appendToSessionFeed(sessions[1]!.transcriptSessionId, (feed) => {
      feed.addNotice('info', 'Re-insert evicted session');
    });

    expect(internals.feedCacheBySessionId.size).toBe(MAX_FEED_CACHE_SESSIONS);
    expect(internals.feedCacheBySessionId.has(pinnedActive.transcriptSessionId)).toBe(true);
    expect(internals.feedCacheBySessionId.has(oldestNonActiveKey)).toBe(true);
    expect(internals.feedCacheBySessionId.has(secondOldestNonActiveKey)).toBe(false);
  });

  it('preserves last-known persisted token usage across invalidateTokenUsageCaches + renderLiveTick with 0 SQLite queries and reloads on refreshUi()', () => {
    const { app, controller, cwd } = createTestHarness();
    const internals = controller as unknown as ControllerInternals;

    // Seed persisted token usage on Main session (400 tokens)
    const mainRun = app.store.createRun({
      sessionId: internals.mainSession.id,
      harnessKind: 'native',
      agentRef: 'native:openai@gpt-4o',
    });
    app.store.finishRun(mainRun.id, {
      status: 'completed',
      usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 },
    });

    // Create WorkSession with a task and seed persisted orchestrator (1000) + task (600) tokens
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Token cache invalidation session',
      goal: 'Preserve persisted token totals across renderLiveTick',
      cwd,
      style: 'orchestrator',
      preset: 'epic',
    });
    const tasks = app.sessionTasks.replaceExecutableTasks(ws.id, [
      { key: 'T1', title: 'Worker task', objective: 'Produce persisted task tokens' },
    ]);
    const taskId = tasks[0]!.id;

    const wsOrchRun = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      harnessKind: 'native',
      agentRef: 'native:openai@gpt-4o',
    });
    app.store.finishRun(wsOrchRun.id, {
      status: 'completed',
      usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000 },
    });

    const wsTaskRun = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: taskId,
      harnessKind: 'native',
      agentRef: 'native:openai@gpt-4o',
    });
    app.store.finishRun(wsTaskRun.id, {
      status: 'completed',
      usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 },
    });

    // Focus WorkSession and warm caches via initial refreshUi()
    internals.activeWorkSession = ws;
    internals.loadActiveSessionHistory();
    internals.invalidateTokenUsageCaches();
    controller.refreshUi();

    const readUiTokenMetrics = () => {
      const mission = (controller.missionStrip as unknown as { state: MissionStripState }).state;
      const composer = (controller.composer as unknown as { status: ComposerStatus }).status;
      const sidebar = (controller.taskSidebar as unknown as { state: TaskSidebarState }).state;
      return {
        missionTotal: mission.sessionTokenUsage?.totalTokens,
        missionTask: mission.taskTokenUsageById?.get(taskId)?.totalTokens,
        composerTotal: composer.sessionTokenUsage?.totalTokens,
        mainTotal: sidebar.mainTokenUsage?.totalTokens,
      };
    };

    expect(readUiTokenMetrics()).toEqual({
      missionTotal: 1600,
      missionTask: 600,
      composerTotal: 1600,
      mainTotal: 400,
    });

    // Spy on SQLite after initial refreshUi()
    const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare');

    // 1. Trigger invalidateTokenUsageCaches(ws.id) (as on task_event run.started / WorkSessionRunnerEvent updated)
    internals.invalidateTokenUsageCaches(ws.id);
    for (let i = 1; i <= 5; i += 1) {
      internals.spinnerTick = i;
      internals.renderLiveTick();
    }
    expect(prepareSpy).toHaveBeenCalledTimes(0);
    expect(readUiTokenMetrics()).toEqual({
      missionTotal: 1600,
      missionTask: 600,
      composerTotal: 1600,
      mainTotal: 400,
    });

    // 2. Also verify global invalidateTokenUsageCaches() (both WS and Main dirty) still preserves cached values on tick
    internals.invalidateTokenUsageCaches();
    internals.spinnerTick = 6;
    internals.renderLiveTick();
    expect(prepareSpy).toHaveBeenCalledTimes(0);
    expect(readUiTokenMetrics()).toEqual({
      missionTotal: 1600,
      missionTask: 600,
      composerTotal: 1600,
      mainTotal: 400,
    });

    // 3. Persist new runs and verify next refreshUi() reloads fresh DB totals cleanly
    prepareSpy.mockRestore();
    const wsExtraRun = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      harnessKind: 'native',
      agentRef: 'native:openai@gpt-4o',
    });
    app.store.finishRun(wsExtraRun.id, {
      status: 'completed',
      usage: { inputTokens: 350, outputTokens: 150, totalTokens: 500 },
    });
    const mainExtraRun = app.store.createRun({
      sessionId: internals.mainSession.id,
      harnessKind: 'native',
      agentRef: 'native:openai@gpt-4o',
    });
    app.store.finishRun(mainExtraRun.id, {
      status: 'completed',
      usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
    });

    controller.refreshUi();
    expect(readUiTokenMetrics()).toEqual({
      missionTotal: 2100,
      missionTask: 600,
      composerTotal: 2100,
      mainTotal: 700,
    });
  });
});
