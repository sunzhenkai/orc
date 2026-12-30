import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { executeDecisionSlashCommand } from '../src/app/decision-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { ORC_USER_MESSAGE_SUMMARIZER_MARKER } from '../src/app/user-message-summarizer.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import type { NoticeFeedItem, UserFeedItem } from '../src/cli/tui/components/message-feed.js';
import { ORC_DECISION_MARKER } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

class MemoryTerminal implements Terminal {
  columns = 128;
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

class Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (err: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function seedFastProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'deepseek',
    name: 'DeepSeek',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'deepseek-v4.1-flash',
    apiKey: 'test-key',
  });
  app.agents.useProvider('deepseek');
  app.agents.setDefaultHarnessKind('native');
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('S-183: Main optimistic render + backfill & main_route slow classification governance', () => {
  it('optimistically renders user message + transient notice before classifyDefaultWorkSessionLaunch settles, then backfills metadata in-place without duplicating', async () => {
    const dir = await makeTempDir('orc-s183-optimistic-basic-');
    await fs.writeFile(path.join(dir, 'README.md'), '# demo\n', 'utf8');
    await fs.mkdir(path.join(dir, '.agents', 'skills', 'demo-skill'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill\n---\n',
      'utf8',
    );

    const classifyStarted = new Deferred<void>();
    const classifyGate = new Deferred<string>();
    const summaryGate = new Deferred<string>();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:default_work_session_launch]')) {
        classifyStarted.resolve();
        return { text: await classifyGate.promise };
      }
      if (req.systemPrompt?.includes(ORC_USER_MESSAGE_SUMMARIZER_MARKER)) {
        return { text: await summaryGate.promise };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '{}' };
      }
      return { text: 'done' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedFastProvider(app);
    const term = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });

    try {
      ctrl.tui.start();
      const longPrompt =
        '请按 /demo-skill 把 @README.md 中的保存按钮文案改为提交并补测\n第二行详细背景说明\n第三行验收口径说明\n第四行补充要求';

      // Start submission without awaiting — optimistic render MUST happen synchronously before classification resolves
      const submitPromise = ctrl.handleSubmit(longPrompt);

      const itemsBefore = ctrl.feed.getItems();
      const userItemsBefore = itemsBefore.filter((i): i is UserFeedItem => i.kind === 'user');
      const pendingNoticesBefore = itemsBefore.filter(
        (i): i is NoticeFeedItem =>
          i.kind === 'notice' && Boolean(i.transient && i.dedupKey?.startsWith('pending:main-dispatch:')),
      );
      expect(userItemsBefore).toHaveLength(1);
      expect(userItemsBefore[0]!.text).toBe(longPrompt);
      expect(userItemsBefore[0]!.tasks).toBeUndefined();
      expect(pendingNoticesBefore).toHaveLength(1);
      expect(pendingNoticesBefore[0]!.title).toContain('正在智能规划并派发');

      const optimisticId = userItemsBefore[0]!.id;
      const renderedBefore = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(renderedBefore).toContain('正在智能规划并派发');

      await classifyStarted.promise;
      classifyGate.resolve(
        JSON.stringify({
          preset: 'ship',
          complexity: 'simple',
          requireWorktree: true,
          confidence: 'high',
          rationale: '明确小改',
        }),
      );
      await submitPromise;

      const itemsAfter = ctrl.feed.getItems();
      const userItemsAfter = itemsAfter.filter((i): i is UserFeedItem => i.kind === 'user');
      const pendingNoticesAfter = itemsAfter.filter(
        (i): i is NoticeFeedItem =>
          i.kind === 'notice' && Boolean(i.dedupKey?.startsWith('pending:main-dispatch:')),
      );
      // MUST backfill the exact same user item in-place (no duplicate user message)
      expect(userItemsAfter).toHaveLength(1);
      expect(userItemsAfter[0]!.id).toBe(optimisticId);
      expect(userItemsAfter[0]!.tasks?.[0]?.code).toBe('S-1');
      expect(userItemsAfter[0]!.attachedFiles).toEqual(['README.md']);
      expect(userItemsAfter[0]!.activatedSkills).toEqual(['demo-skill']);
      // Transient placeholder notice MUST be removed and replaced by formal Dispatched notice
      expect(pendingNoticesAfter).toHaveLength(0);

      const renderedAfter = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(renderedAfter).not.toContain('正在智能规划并派发');
      expect(renderedAfter).toContain('S-1');
      expect(renderedAfter).toContain('@README.md');
      expect(renderedAfter).toContain('/demo-skill');
      expect(renderedAfter).toContain('Dispatched $ship session S-1');

      // Verify Main user message summary was scheduled and updates in-place
      summaryGate.resolve(JSON.stringify({ summary: '调整 README 保存按钮文案并补测' }));
      await waitFor(() =>
        stripAnsi(ctrl.feed.render(120).join('\n')).includes('调整 README 保存按钮文案并补测'),
      );
    } finally {
      ctrl.stop();
    }
  });

  it('keeps concurrent rapid submissions isolated with distinct dedupKeys and backfills accurately on out-of-order completion', async () => {
    const dir = await makeTempDir('orc-s183-concurrent-');
    const gates: Array<{ prompt: string; started: Deferred<void>; gate: Deferred<string> }> = [
      { prompt: '把首页按钮文案改为保存并补测', started: new Deferred(), gate: new Deferred() },
      { prompt: '把设置页提示文案改为已保存并补测', started: new Deferred(), gate: new Deferred() },
    ];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:default_work_session_launch]')) {
        const match = gates.find((g) => req.input.includes(g.prompt));
        if (match) {
          match.started.resolve();
          return { text: await match.gate.promise };
        }
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '{}' };
      }
      return { text: 'done' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedFastProvider(app);
    const term = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });

    try {
      ctrl.tui.start();
      const p1 = ctrl.handleSubmit(gates[0]!.prompt);
      const p2 = ctrl.handleSubmit(gates[1]!.prompt);
      await Promise.all([gates[0]!.started.promise, gates[1]!.started.promise]);

      const midItems = ctrl.feed.getItems();
      const midUsers = midItems.filter((i): i is UserFeedItem => i.kind === 'user');
      const midPending = midItems.filter(
        (i): i is NoticeFeedItem =>
          i.kind === 'notice' && Boolean(i.dedupKey?.startsWith('pending:main-dispatch:')),
      );
      expect(midUsers).toHaveLength(2);
      expect(midPending).toHaveLength(2);
      expect(new Set(midPending.map((n) => n.dedupKey)).size).toBe(2);

      // Finish 2nd submission BEFORE 1st submission
      gates[1]!.gate.resolve(
        JSON.stringify({ preset: 'ship', complexity: 'simple', requireWorktree: true, confidence: 'high', rationale: '小改2' }),
      );
      await p2;

      const afterSecondItems = ctrl.feed.getItems();
      const pendingAfterSecond = afterSecondItems.filter(
        (i): i is NoticeFeedItem =>
          i.kind === 'notice' && Boolean(i.dedupKey?.startsWith('pending:main-dispatch:')),
      );
      expect(pendingAfterSecond).toHaveLength(1);
      expect(pendingAfterSecond[0]!.dedupKey).toBe(midPending[0]!.dedupKey);

      const usersAfterSecond = afterSecondItems.filter((i): i is UserFeedItem => i.kind === 'user');
      expect(usersAfterSecond).toHaveLength(2);
      expect(usersAfterSecond[0]!.tasks).toBeUndefined();
      expect(usersAfterSecond[1]!.tasks?.[0]?.code).toBe('S-1');

      // Finish 1st submission
      gates[0]!.gate.resolve(
        JSON.stringify({ preset: 'ship', complexity: 'simple', requireWorktree: true, confidence: 'high', rationale: '小改1' }),
      );
      await p1;

      const finalItems = ctrl.feed.getItems();
      const finalUsers = finalItems.filter((i): i is UserFeedItem => i.kind === 'user');
      const finalPending = finalItems.filter(
        (i): i is NoticeFeedItem =>
          i.kind === 'notice' && Boolean(i.dedupKey?.startsWith('pending:main-dispatch:')),
      );
      expect(finalUsers).toHaveLength(2);
      expect(finalPending).toHaveLength(0);
      expect(finalUsers[0]!.tasks?.[0]?.code).toBe('S-2');
      expect(finalUsers[1]!.tasks?.[0]?.code).toBe('S-1');
    } finally {
      ctrl.stop();
    }
  });

  it('targets submittedMainSession feed without polluting active view when user switches WorkSession or Domain mid-classification', async () => {
    const dir = await makeTempDir('orc-s183-view-switch-');
    let classifyStarted = new Deferred<void>();
    let classifyGate = new Deferred<string>();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:default_work_session_launch]')) {
        classifyStarted.resolve();
        return { text: await classifyGate.promise };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '{}' };
      }
      return { text: 'done' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedFastProvider(app);
    app.domains.create({ slug: 'other', name: 'Other Domain', defaultCwd: dir });

    // Pre-create an existing WorkSession S-1 in personal domain
    app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Existing session',
      goal: 'Existing goal',
      cwd: dir,
    });

    const term = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });

    try {
      ctrl.tui.start();

      // (a) Switch to WorkSession S-1 while classification is in-flight
      const submitWsPromise = ctrl.handleSubmit('把列表排序文案改为按时间倒序并补测');
      await classifyStarted.promise;

      await ctrl.handleSubmit('$session use S-1');
      expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');

      classifyGate.resolve(
        JSON.stringify({ preset: 'ship', complexity: 'simple', requireWorktree: true, confidence: 'high', rationale: '小改' }),
      );
      await submitWsPromise;

      // Active S-1 feed MUST NOT be polluted by S-2's user message or Dispatched notice
      const s1Rendered = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(s1Rendered).not.toContain('Dispatched $ship session S-2');
      expect(s1Rendered).not.toContain('正在智能规划并派发');

      // Return to Main — single backfilled user item with S-2 and formal Dispatched notice
      await ctrl.handleSubmit('$back');
      const mainUsers1 = ctrl.feed.getItems().filter((i): i is UserFeedItem => i.kind === 'user');
      expect(mainUsers1).toHaveLength(1);
      expect(mainUsers1[0]!.tasks?.[0]?.code).toBe('S-2');
      const mainRendered1 = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(mainRendered1).toContain('Dispatched $ship session S-2');
      expect(mainRendered1).not.toContain('正在智能规划并派发');

      // (b) Switch to another Domain mid-classification
      classifyStarted = new Deferred<void>();
      classifyGate = new Deferred<string>();
      const submitDomainPromise = ctrl.handleSubmit('把导出按钮文案改为下载并补测');
      await classifyStarted.promise;

      await ctrl.handleSubmit('$domain use other');
      expect(app.domains.getActive().slug).toBe('other');

      classifyGate.resolve(
        JSON.stringify({ preset: 'ship', complexity: 'simple', requireWorktree: true, confidence: 'high', rationale: '域内小改' }),
      );
      await submitDomainPromise;

      // Other domain feed MUST NOT be polluted
      const otherRendered = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(otherRendered).not.toContain('把导出按钮文案改为下载并补测');
      expect(otherRendered).not.toContain('Dispatched $ship session S-3');
      expect(otherRendered).not.toContain('正在智能规划并派发');

      // Switch back to personal domain — personal Main feed has backfilled S-3 without duplicates
      await ctrl.handleSubmit('$domain use personal');
      const mainUsers2 = ctrl.feed.getItems().filter((i): i is UserFeedItem => i.kind === 'user');
      expect(mainUsers2).toHaveLength(2);
      expect(mainUsers2[1]!.tasks?.[0]?.code).toBe('S-3');
      const mainRendered2 = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(mainRendered2).toContain('Dispatched $ship session S-3');
      expect(mainRendered2).not.toContain('正在智能规划并派发');
    } finally {
      ctrl.stop();
    }
  });

  it('cleans up transient pending notice via try/finally when dispatch throws or controller closes mid-flight', async () => {
    const dir = await makeTempDir('orc-s183-cleanup-');
    const classifyStarted = new Deferred<void>();
    const classifyGate = new Deferred<string>();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:default_work_session_launch]')) {
        classifyStarted.resolve();
        return { text: await classifyGate.promise };
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '{}' };
      }
      return { text: 'done' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedFastProvider(app);
    const term = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });

    try {
      ctrl.tui.start();

      // (a) dispatchTurn throws -> pending notice must NOT linger and an err notice MUST be appended
      const dispatchSpy = vi
        .spyOn(app.workSessionRunner, 'dispatchTurn')
        .mockImplementationOnce(() => {
          throw new Error('synthetic dispatch failure');
        });

      await expect(ctrl.handleSubmit('修复登录接口报错并补单测')).rejects.toThrow(
        'synthetic dispatch failure',
      );
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const pendingAfterErr = ctrl.feed
        .getItems()
        .filter(
          (i): i is NoticeFeedItem =>
            i.kind === 'notice' && Boolean(i.dedupKey?.startsWith('pending:main-dispatch:')),
        );
      expect(pendingAfterErr).toHaveLength(0);
      const errNoticesAfterFail = ctrl.feed
        .getItems()
        .filter((i): i is NoticeFeedItem => i.kind === 'notice' && i.tone === 'err');
      expect(errNoticesAfterFail).toHaveLength(1);
      expect(errNoticesAfterFail[0]!.title).toContain('后台派发失败');
      expect(errNoticesAfterFail[0]!.body).toContain('synthetic dispatch failure');

      // (b) controller closed mid-classification -> dispatchTurn not called & pending notice cleaned
      const pClose = ctrl.handleSubmit('把确认按钮文案改为继续并补测');
      await classifyStarted.promise;
      expect(
        ctrl.feed
          .getItems()
          .some((i) => i.kind === 'notice' && Boolean(i.dedupKey?.startsWith('pending:main-dispatch:'))),
      ).toBe(true);

      ctrl.stop();
      classifyGate.resolve(
        JSON.stringify({ preset: 'ship', complexity: 'simple', requireWorktree: true, confidence: 'high', rationale: '小改' }),
      );
      await pClose;

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const pendingAfterClose = ctrl.feed
        .getItems()
        .filter(
          (i): i is NoticeFeedItem =>
            i.kind === 'notice' && Boolean(i.dedupKey?.startsWith('pending:main-dispatch:')),
        );
      expect(pendingAfterClose).toHaveLength(0);
    } finally {
      ctrl.stop();
    }
  });

  it('passes tools: [], reasoningEffort: off, and maxTokens: 256 for default launch classification and trips a 5-min circuit after 2 consecutive main_route timeouts', async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir('orc-s183-route-gov-');
    const captured: ExecuteAgentRequest[] = [];
    let shouldHang = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      captured.push(req);
      if (shouldHang) {
        return new Promise((_resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted by timeout')),
            { once: true },
          );
        });
      }
      if (req.systemPrompt?.includes('[orc:decision:default_work_session_launch]')) {
        return {
          text: JSON.stringify({
            preset: 'ship',
            complexity: 'simple',
            requireWorktree: true,
            confidence: 'high',
            rationale: '范围明确的小改',
          }),
        };
      }
      if (req.systemPrompt?.includes('[orc:decision:main_route]')) {
        return {
          text: JSON.stringify({
            action: 'dispatch_new',
            preset: 'ship',
            complexity: 'simple',
            requireWorktree: true,
            suggestedTitle: '调整按钮文案',
            confidence: 'high',
            rationale: '范围明确的小改',
          }),
        };
      }
      if (req.systemPrompt?.includes('[orc:decision:session_title]')) {
        return {
          text: JSON.stringify({
            title: '调整按钮文案',
            confidence: 'high',
            rationale: '简洁标题',
          }),
        };
      }
      return { text: '{}' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedFastProvider(app);
    // Default config has reasoningEffort: 'low'
    app.decisions.updateConfig({ enabled: true, mode: 'auto', reasoningEffort: 'low' });

    // 1. Verify root-cause fixes on classifyDefaultWorkSessionLaunch: tools=[], reasoningEffort='off', maxTokens=256
    const okOut = await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(okOut.source).toBe('decision_llm');
    expect(okOut.result.preset).toBe('ship');
    expect(captured.at(-1)?.tools).toEqual([]);
    expect(captured.at(-1)?.reasoningEffort).toBe('off');
    expect(captured.at(-1)?.maxTokens).toBe(256);

    // Binding a Preset with high reasoningEffort MUST NOT persist binding.reasoningEffort,
    // MUST NOT override `$decision think` (config.reasoningEffort), and MUST NOT break main_route's 'off'
    app.agents.saveAgentPreset({
      id: 'heavy-ds',
      binding: {
        harnessKind: 'native',
        providerId: 'deepseek',
        model: 'deepseek-v4.1-flash',
      },
      reasoningEffort: 'high',
    });
    const boundCfg = app.decisions.setAgentBinding('heavy-ds');
    expect(boundCfg.binding?.reasoningEffort).toBeUndefined();

    app.decisions.updateConfig({ reasoningEffort: 'low' });
    await app.decisions.decideSessionTitle(
      { goal: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(captured.at(-1)?.reasoningEffort).toBe('low');

    await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(captured.at(-1)?.reasoningEffort).toBe('off');
    expect(captured.at(-1)?.maxTokens).toBe(256);
    expect(captured.at(-1)?.tools).toEqual([]);

    // Restore auto mode for consecutive-timeout circuit breaker verification
    app.decisions.updateConfig({ mode: 'auto', binding: null });
    shouldHang = true;
    const callsBeforeTimeouts = captured.length;

    // 2. Timeout #1 (at 2000ms default) -> streak=1, circuit stays closed
    const t1P = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(2_100);
    const t1 = await t1P;
    expect(t1.source).toBe('fallback');
    expect(t1.fallbackReason).toBe('timeout_2000ms');
    expect(captured.length).toBe(callsBeforeTimeouts + 1);

    // 3. Timeout #2 (consecutive) -> opens 5-minute main_route timeout circuit
    const t2P = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(2_100);
    const t2 = await t2P;
    expect(t2.source).toBe('fallback');
    expect(t2.fallbackReason).toBe('timeout_2000ms');
    expect(captured.length).toBe(callsBeforeTimeouts + 2);

    // 4. Call #3 while circuit is open -> 0ms immediate skip without invoking LLM
    const t3 = await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(t3.source).toBe('fallback');
    expect(t3.fallbackReason).toMatch(/^main_route_timeout_circuit_open:\d+s$/);
    expect(t3.latencyMs).toBe(0);
    expect(captured.length).toBe(callsBeforeTimeouts + 2);

    // 5. Fast-path cues STILL work at 0ms while main_route timeout circuit is open
    const fastFix = await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '修复登录报错并补单测', cwd: dir },
      { cwd: dir },
    );
    expect(fastFix.source).toBe('fast_path');
    expect(fastFix.result.preset).toBe('fix');

    // 6. Other decision scenarios (e.g. session_title) are NOT blocked by main_route timeout circuit
    shouldHang = false;
    const titleOut = await app.decisions.decideSessionTitle(
      { goal: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(titleOut.source).toBe('decision_llm');
    expect(titleOut.result.title).toBe('调整按钮文案');
    expect(captured.at(-1)?.tools).toEqual([]);

    // 7. `$decision test main_route` passes forceLlm=true, probes through open circuit, and resets it on success
    const domain = app.domains.getActive();
    const slashProbe = await executeDecisionSlashCommand(
      app.decisions,
      app.store,
      'test main_route 把保存按钮文案改为提交并补测',
      { domainSlug: domain.slug, domainId: domain.id, cwd: dir },
    );
    expect(slashProbe.ok).toBe(true);
    expect(slashProbe.title).toContain('decision_llm');

    // Subsequent normal call now executes LLM cleanly without waiting for cooldown
    const recoveredOut = await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(recoveredOut.source).toBe('decision_llm');
    expect(recoveredOut.result.preset).toBe('ship');

    // 8. Re-trip circuit and verify cooldown auto-recovery after 5 minutes
    shouldHang = true;
    const r1P = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(2_100);
    await r1P;
    const r2P = app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    await vi.advanceTimersByTimeAsync(2_100);
    await r2P;

    const skipped = await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(skipped.fallbackReason).toMatch(/^main_route_timeout_circuit_open:/);

    shouldHang = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
    const afterCooldown = await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: '把保存按钮文案改为提交并补测', cwd: dir },
      { cwd: dir },
    );
    expect(afterCooldown.source).toBe('decision_llm');
    expect(afterCooldown.result.preset).toBe('ship');
  });
});
