import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { LATEST_MIGRATION_VERSION } from '../src/adapters/storage/sqlite-store.js';
import {
  executeDecisionSlashCommand,
  sanitizeGeneratedSessionTitle,
} from '../src/app/decision-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type { WorkSessionRunnerEvent } from '../src/app/work-session-runner.js';
import type { WorkSessionServiceEvent } from '../src/app/work-session-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { hasExplicitPresetLaunchTitle } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s60-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class SpyTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 136, rows = 30) {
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
  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }
  sendInput(data: string): void {
    this.onInput?.(data);
  }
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

function createSeededApp(bridge: FakeBridge, cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s60-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge,
    env: {},
  });
  app.agents.addProvider({
    id: 'fast-llm',
    name: 'Fast LLM',
    kind: 'openai-compatible',
    baseUrl: 'https://fast.local/v1',
    defaultModel: 'fast-mini',
    models: ['fast-mini'],
    apiKey: 'sk-test-key',
    enabled: true,
  });
  app.agents.useProvider('fast-llm');
  app.agents.setDefaultHarnessKind('native');
  app.domains.update('personal', { defaultCwd: cwd });
  openApps.push(app);
  return app;
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S60: Async intent-driven WorkSession title generation via DecisionService', () => {
  it('supports DecisionService session_title scenario, audit persistence (v15), sanitization, and $decision commands', async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(15);
    expect(sanitizeGeneratedSessionTitle('标题：“orc 任务自动生成意图标题。”')).toBe(
      'orc 任务自动生成意图标题',
    );

    const cwd = makeTempDir('orc-s60-dec-');
    let llmCalls = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:session_title]')) {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            title: '「orc 任务自动生成意图标题」',
            confidence: 'high',
            rationale: '提炼核心目标',
          }),
          model: 'fast-mini',
        };
      }
      return { text: 'ok' };
    });

    const app = createSeededApp(bridge, cwd);
    const domain = app.domains.resolve();

    const outcome = await app.decisions.decideSessionTitle(
      {
        goal: 'orc : 任务创建后，先基于 agent 理解意图、生成 title ，任务列表显示这个 title',
        preset: 'shape',
        cwd,
      },
      { domainId: domain.id, cwd },
    );

    expect(outcome.scenario).toBe('session_title');
    expect(outcome.source).toBe('decision_llm');
    expect(outcome.result.title).toBe('「orc 任务自动生成意图标题」');
    expect(llmCalls).toBe(1);

    const logs = app.decisions.listLogs({ domainSlug: domain.slug, scenario: 'session_title' });
    expect(logs.length).toBe(1);
    expect(logs[0]!.scenario).toBe('session_title');

    // $decision test session_title dry-run works without persisting extra audit rows
    const testRes = await executeDecisionSlashCommand(
      app.decisions,
      app.store,
      'test session_title 修复登录 token 过期报 500 并补单测',
      { domainSlug: domain.slug, domainId: domain.id, cwd },
    );
    expect(testRes.ok).toBe(true);
    expect(testRes.title).toContain('[session_title]');

    // Toggle scenario off via $decision scenario session_title off -> falls back cleanly
    const toggleRes = await executeDecisionSlashCommand(
      app.decisions,
      app.store,
      'scenario session_title off',
      { domainSlug: domain.slug, domainId: domain.id, cwd },
    );
    expect(toggleRes.ok).toBe(true);
    const disabledOutcome = await app.decisions.decideSessionTitle(
      { goal: '排查超时问题', fallbackTitle: '排查超时问题' },
      { domainId: domain.id, cwd },
    );
    expect(disabledOutcome.source).toBe('fallback');
    expect(disabledOutcome.fallbackReason).toBe('scenario_disabled:session_title');
    expect(disabledOutcome.result.title).toBe('排查超时问题');
  });

  it('generates title asynchronously after WorkSession creation, updates DB + LiveView, and skips explicit titles', async () => {
    const cwd = makeTempDir('orc-s60-async-');
    let titleCallCount = 0;
    let releaseTitle!: () => void;
    const titleGate = new Promise<void>((resolve) => {
      releaseTitle = resolve;
    });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:session_title]')) {
        titleCallCount += 1;
        await titleGate;
        return {
          text: JSON.stringify({
            title: 'orc 任务自动生成意图标题',
            confidence: 'high',
            rationale: '理解用户核心需求',
          }),
          model: 'fast-mini',
        };
      }
      await turnGate;
      return { text: '已完成处理。' };
    });

    const app = createSeededApp(bridge, cwd);

    // 1. Explicit title (e.g. `title :: goal` or createWorkSession({ title })) must NOT trigger session_title
    expect(hasExplicitPresetLaunchTitle('自定义短标题 :: 详细的长需求说明内容')).toBe(true);
    expect(
      hasExplicitPresetLaunchTitle(
        'orc : 任务创建后，先基于 agent 理解意图、生成 title ，任务列表显示这个 title',
      ),
    ).toBe(false);

    const explicitWs = app.workSessions.createWorkSession({
      title: '自定义短标题',
      goal: '详细的长需求说明内容',
      cwd,
    });
    await app.workSessions.waitForPendingTitles();
    expect(titleCallCount).toBe(0);
    expect(explicitWs.title).toBe('自定义短标题');

    // 2. Implicit title via dispatchTurn starts immediately with placeholder, then updates DB + LiveView + emits events
    const serviceEvents: WorkSessionServiceEvent[] = [];
    const runnerEvents: WorkSessionRunnerEvent[] = [];
    app.workSessions.subscribe((ev) => serviceEvents.push(ev));
    app.workSessionRunner.subscribe((ev) => runnerEvents.push(ev));

    const rawGoal =
      'orc : 任务创建后，先基于 agent 理解意图、生成 title ，任务列表显示这个 title';
    const handle = app.workSessionRunner.dispatchTurn({
      goal: rawGoal,
      input: rawGoal,
      preset: 'shape',
      cwd,
      useWorktree: false,
      emitHandoff: false,
    });

    // Returns immediately with rule-based placeholder title (non-blocking)
    expect(handle.session.title).toBe(rawGoal);
    expect(app.workSessionRunner.getLiveView(handle.session.id)?.sessionTitle).toBe(rawGoal);

    // Release async title generation while turn is still running
    releaseTitle();
    await app.workSessions.waitForPendingTitles();

    const updatedWs = app.workSessions.getWorkSession(handle.session.id);
    expect(updatedWs.title).toBe('orc 任务自动生成意图标题');
    expect(app.store.getSession(updatedWs.transcriptSessionId)?.title).toBe(
      `[${updatedWs.code}] orc 任务自动生成意图标题`,
    );
    expect(app.workSessionRunner.getLiveView(handle.session.id)?.sessionTitle).toBe(
      'orc 任务自动生成意图标题',
    );
    expect(serviceEvents).toHaveLength(1);
    expect(serviceEvents[0]!.source).toBe('auto');
    expect(serviceEvents[0]!.previousTitle).toBe(rawGoal);
    expect(serviceEvents[0]!.session.title).toBe('orc 任务自动生成意图标题');
    expect(
      runnerEvents.some(
        (e) =>
          e.kind === 'updated' &&
          e.workSessionId === handle.session.id &&
          e.view.sessionTitle === 'orc 任务自动生成意图标题',
      ),
    ).toBe(true);

    releaseTurn();
    const finished = await handle.promise;
    expect(finished.session.title).toBe('orc 任务自动生成意图标题');
    expect(titleCallCount).toBe(1);
  });

  it('never overwrites a manual rename performed while async title generation is in flight, and falls back silently on errors', async () => {
    const cwd = makeTempDir('orc-s60-guard-');
    let resolveDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      resolveDelayed = resolve;
    });
    let failMode = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:session_title]')) {
        if (failMode) {
          throw new Error('simulated timeout');
        }
        await delayedGate;
        return {
          text: JSON.stringify({
            title: '延迟到达的自动标题',
            confidence: 'high',
            rationale: '自动生成',
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createSeededApp(bridge, cwd);

    // 1. Manual rename wins over in-flight auto-title
    const ws = app.workSessions.createWorkSession({
      goal: '帮我把整个鉴权模块的错误码统一重构一下',
      cwd,
    });
    const manual = app.workSessions.renameWorkSession(ws.id, '用户手动指定的标题');
    expect(manual.title).toBe('用户手动指定的标题');

    resolveDelayed();
    await app.workSessions.waitForPendingTitles();
    expect(app.workSessions.getWorkSession(ws.id).title).toBe('用户手动指定的标题');

    // 2. LLM failure silently preserves rule-based fallback title
    failMode = true;
    const ws2 = app.workSessions.createWorkSession({
      goal: '请帮我排查队列堆积导致内存上涨的原因',
      cwd,
    });
    const placeholder = ws2.title;
    await app.workSessions.waitForPendingTitles();
    expect(app.workSessions.getWorkSession(ws2.id).title).toBe(placeholder);
  });

  it('live-refreshes the TUI Sessions sidebar when async title generation completes for $shape', async () => {
    const cwd = makeTempDir('orc-s60-tui-');
    let releaseTitle!: () => void;
    const titleGate = new Promise<void>((resolve) => {
      releaseTitle = resolve;
    });

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:session_title]')) {
        await titleGate;
        return {
          text: JSON.stringify({
            title: '自动生成任务标题',
            confidence: 'high',
            rationale: '提炼意图',
          }),
          model: 'fast-mini',
        };
      }
      return { text: '对齐简报已就绪。' };
    });

    const app = createSeededApp(bridge, cwd);
    const term = new SpyTerminal(140, 30);
    const ctrl = new OrcTuiController(app, {
      terminal: term,
      cwd,
      showSessionSidebar: true,
    });

    try {
      const longPrompt =
        '请帮我给 orc 实现任务创建后先基于 agent 理解意图再生成标题并在列表展示的能力';
      await (
        ctrl as unknown as { handleSubmit: (text: string) => Promise<void> }
      ).handleSubmit(`$shape --no-worktree ${longPrompt}`);

      // Before async title finishes, sidebar shows the rule-based placeholder
      const sidebarBefore = stripAnsi(
        (ctrl as unknown as { taskSidebar: { render: (w: number) => string[] } }).taskSidebar
          .render(44)
          .join('\n'),
      );
      expect(sidebarBefore).toContain('S-1');
      expect(sidebarBefore).not.toContain('自动生成任务标题');

      // Release async title generation -> sidebar refreshes automatically
      releaseTitle();
      await app.workSessions.waitForPendingTitles();

      const sidebarAfter = stripAnsi(
        (ctrl as unknown as { taskSidebar: { render: (w: number) => string[] } }).taskSidebar
          .render(44)
          .join('\n'),
      );
      expect(sidebarAfter).toContain('S-1');
      expect(sidebarAfter).toContain('自动生成任务标题');
    } finally {
      ctrl.stop();
    }
  });

  it('triggers async session_title on main_offload fast-path (write intercept) without duplicating when main_route already generated a title', async () => {
    const cwd = makeTempDir('orc-s60-main-');
    const seenTitleGoals: string[] = [];
    let routeMode: 'dispatch_new' | 'direct_then_write' = 'dispatch_new';

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:main_route]')) {
        if (routeMode === 'dispatch_new') {
          return {
            text: JSON.stringify({
              action: 'dispatch_new',
              preset: 'fix',
              requireWorktree: false,
              suggestedTitle: '路由已生成的精准标题',
              confidence: 'high',
              rationale: '明确修 bug',
            }),
            model: 'fast-mini',
          };
        }
        return {
          text: JSON.stringify({
            action: 'direct',
            requireWorktree: false,
            confidence: 'high',
            rationale: '先在 Main 探索',
          }),
          model: 'fast-mini',
        };
      }
      if (req.systemPrompt?.includes('[orc:decision:session_title]')) {
        seenTitleGoals.push(req.input);
        return {
          text: JSON.stringify({
            title: '脱手补生成的精准标题',
            confidence: 'high',
            rationale: '补生成标题',
          }),
          model: 'fast-mini',
        };
      }
      if (routeMode === 'direct_then_write' && req.mainReadonlyGuard) {
        const handler = buildPermissionHandler({
          mode: 'auto',
          mainReadonlyGuard: req.mainReadonlyGuard,
        });
        await handler(
          { toolName: 'edit_file', toolKind: 'edit', title: 'edit src/config.ts', input: { path: 'src/config.ts' } },
          req.signal ?? new AbortController().signal,
        );
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      return { text: 'done' };
    });

    const app = createSeededApp(bridge, cwd);
    const domain = app.domains.resolve();

    // 1. main_route LLM already produced suggestedTitle -> session_title must NOT be called redundantly
    const routed = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      cwd,
      input: '修复 login.ts 空指针并补单测',
    }).promise;
    expect(routed.outcome).toBe('offloaded');
    expect(routed.offloadedWorkSession?.title).toBe('路由已生成的精准标题');
    await app.workSessions.waitForPendingTitles();
    expect(seenTitleGoals).toHaveLength(0);
    await app.workSessionRunner.waitForSessions();

    // 2. main_offload fast-path (workspace_write_attempt) -> triggers async session_title to upgrade placeholder
    routeMode = 'direct_then_write';
    const offloaded = await app.mainRunner.dispatchTurn({
      domainSlug: domain.slug,
      cwd,
      input: '帮我把整个配置加载和默认值合并的逻辑重新梳理改造一下',
      permissionMode: 'auto',
    }).promise;
    expect(offloaded.outcome).toBe('offloaded');
    expect(offloaded.offloadReason).toBe('workspace_write_attempt');
    await app.workSessions.waitForPendingTitles();
    expect(seenTitleGoals).toHaveLength(1);
    expect(app.workSessions.getWorkSession(offloaded.offloadedWorkSession!.id).title).toBe(
      '脱手补生成的精准标题',
    );
    await app.workSessionRunner.waitForSessions();
  });
});
