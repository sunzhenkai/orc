import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/task-handoff-service.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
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

describe('Slice 27: Post-Turn Human-Readable Task Handoffs, Non-Interruptive Inbox & Main-Session Disposition', () => {
  it('migrates SQLite v5 -> v6 cleanly, deduplicates pending handoffs per task via superseded, and cascades on task deletion', async () => {
    const dir = await makeTempDir('orc-s27-migration-');
    const dbPath = path.join(dir, 'orc.db');

    // Seed a genuine DB then simulate pre-v6 state by dropping task_handoffs & v6 migration record
    const store1 = new SqliteStore({ dbPath });
    const domain = store1.getActiveDomain()!;
    const t = store1.createTask({
      domainId: domain.id,
      domainSlug: domain.slug,
      title: 'Legacy v5 task',
      problem: 'Check migration',
      cwd: dir,
      tier: 'simple',
    });
    store1.db.exec('DROP TABLE task_handoffs; DELETE FROM schema_migrations WHERE version >= 6;');
    store1.close();

    // Reopen -> migration v6 creates task_handoffs with clean FK integrity
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const h1 = app.store.createTaskHandoff({
        domainId: domain.id,
        taskId: t.id,
        taskStatus: 'verifying',
        outcome: 'awaiting_action',
        headline: '第一轮结论',
        summaryMarkdown: '**结论**：第一轮结论',
        summarySource: 'heuristic',
      });
      expect(app.handoffs.listPending('personal').map((h) => h.id)).toEqual([h1.id]);

      // Second pending handoff for the same task automatically supersedes the first
      const h2 = app.store.createTaskHandoff({
        domainId: domain.id,
        taskId: t.id,
        taskStatus: 'verifying',
        outcome: 'awaiting_action',
        headline: '第二轮结论',
        summaryMarkdown: '**结论**：第二轮结论',
        summarySource: 'heuristic',
      });
      expect(app.handoffs.listPending('personal').map((h) => h.id)).toEqual([h2.id]);
      expect(app.store.getTaskHandoffById(h1.id)?.deliveryState).toBe('superseded');

      // Deleting the task (after archiving) cascades cleanly with zero orphan handoffs
      app.backgroundTasks.archiveTask(t.id);
      app.backgroundTasks.abortTask(t.id);
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      expect(app.store.getTaskHandoffById(h2.id)).toBeUndefined();
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('distills rich outputs via lightweight LLM with guaranteed timeout/error fallback, keeps single turns in verifying unless explicitly completed, and records failures cleanly', async () => {
    const dir = await makeTempDir('orc-s27-distill-');
    let distillCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        distillCalls += 1;
        if (req.input.includes('TRIGGER_TIMEOUT')) {
          return new Promise((_resolve, reject) => {
            req.signal?.addEventListener('abort', () => reject(new Error('Distill timeout')), {
              once: true,
            });
          });
        }
        if (req.input.includes('TRIGGER_LLM_ERR')) {
          throw new Error('Upstream 503');
        }
        return {
          text: JSON.stringify({
            headline: '已定位 3 处缓存热点并给出清理顺序',
            conclusion: '分析完 host-a 磁盘占用，/var/lib/docker 与旧构建缓存合计可释放 38GB。',
            outputs: ['推荐清理命令清单（可释放 38GB）', '保留运行中容器卷不影响业务'],
            nextStep: '本轮仅产出清理方案（任务尚未完结），请确认是否执行清理或直接验收完成。',
          }),
        };
      }

      if (req.input.includes('SHORT_TURN')) {
        return { text: '已核对 nginx 配置，端口 8080 监听正常。' };
      }
      if (req.input.includes('VERBOSE_LLM')) {
        return {
          text: [
            '## 详细排查过程',
            '执行 `df -h` 与 `docker system df` 后发现多处空间占用：',
            '```bash',
            'docker builder prune -af',
            'journalctl --vacuum-size=200M',
            '```',
            '总计可安全释放约 38GB 空间，建议先执行无损缓存清理，再由用户决定是否清理旧镜像。'.repeat(4),
            'ARTIFACTS: docs/host-a-cleanup.md',
          ].join('\n'),
        };
      }
      if (req.input.includes('VERBOSE_TIMEOUT')) {
        return {
          text: `## Summary\nTRIGGER_TIMEOUT 已完成巡检，发现 2 个大日志文件。\n${'补充细节 '.repeat(80)}\nARTIFACTS: report/disk.log`,
        };
      }
      if (req.input.includes('VERBOSE_ERR')) {
        return {
          text: `TRIGGER_LLM_ERR 分析完成，已整理清理建议。${'冗余输出 '.repeat(80)}`,
        };
      }
      if (req.input.includes('EXPLICIT_COMPLETE')) {
        const tool = (req.extraTools ?? []).find((t) => t.name === 'orch_complete_task');
        expect(tool).toBeDefined();
        await tool!.execute(
          { verificationSummary: '单测全部通过，改动已确认完成' },
          { runId: 'r_done', sessionId: req.sessionId, signal: new AbortController().signal },
        );
        return { text: '已显式完成该任务。' };
      }
      if (req.input.includes('FAIL_TASK')) {
        throw new Error('SSH connection refused on port 22');
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      handoffDistillTimeoutMs: 220,
    });
    try {
      seedProvider(app);

      // 1. Short plain reply -> fast-path heuristic (0 LLM distill calls), lands in 'verifying' (NOT 'completed')
      const hShort = app.backgroundTasks.dispatchTaskTurn({
        title: '短回复检查',
        input: 'SHORT_TURN',
        tier: 'simple',
      });
      await hShort.promise;
      expect(distillCalls).toBe(0);
      expect(app.planner.getTask(hShort.task.id).status).toBe('verifying');
      const shortHof = app.handoffs.getLatestForTask(hShort.task.id)!;
      expect(shortHof.summarySource).toBe('heuristic');
      expect(shortHof.outcome).toBe('awaiting_action');
      expect(shortHof.deliveryState).toBe('pending');
      expect(shortHof.summaryMarkdown).toContain('**结论**：');
      expect(shortHof.summaryMarkdown).toContain('nginx 配置');

      // 2. Verbose/code reply -> lightweight LLM distillation produces clean 3-section human summary
      const hRich = app.backgroundTasks.dispatchTaskTurn({
        title: 'HOST-A 磁盘清理方案',
        input: 'VERBOSE_LLM',
        tier: 'simple',
      });
      await hRich.promise;
      expect(distillCalls).toBe(1);
      expect(app.planner.getTask(hRich.task.id).status).toBe('verifying');
      const richHof = app.handoffs.getLatestForTask(hRich.task.id)!;
      expect(richHof.summarySource).toBe('llm');
      expect(richHof.headline).toContain('缓存热点');
      expect(richHof.summaryMarkdown).toContain('**结论**：');
      expect(richHof.summaryMarkdown).toContain('**关键产出**：');
      expect(richHof.summaryMarkdown).toContain('**需关注与下一步**：');
      expect(richHof.artifacts).toContain('docs/host-a-cleanup.md');

      // 3. Distillation timeout -> gracefully falls back to heuristic without hanging or failing task
      const hTimeout = app.backgroundTasks.dispatchTaskTurn({
        title: '超时降级验证',
        input: 'VERBOSE_TIMEOUT',
        tier: 'simple',
      });
      await hTimeout.promise;
      expect(app.planner.getTask(hTimeout.task.id).status).toBe('verifying');
      const timeoutHof = app.handoffs.getLatestForTask(hTimeout.task.id)!;
      expect(timeoutHof.summarySource).toBe('heuristic');
      expect(timeoutHof.summaryMarkdown).toContain('2 个大日志文件');
      expect(timeoutHof.artifacts).toContain('report/disk.log');

      // 4. Distillation LLM error -> gracefully falls back to heuristic
      const hLlmErr = app.backgroundTasks.dispatchTaskTurn({
        title: '蒸馏报错降级',
        input: 'VERBOSE_ERR',
        tier: 'simple',
      });
      await hLlmErr.promise;
      const llmErrHof = app.handoffs.getLatestForTask(hLlmErr.task.id)!;
      expect(llmErrHof.summarySource).toBe('heuristic');
      expect(llmErrHof.summaryMarkdown).toContain('分析完成');

      // 5. Explicit orch_complete_task inside turn -> stays 'completed' with outcome 'completed'
      const hDone = app.backgroundTasks.dispatchTaskTurn({
        title: '显式完结任务',
        input: 'EXPLICIT_COMPLETE',
        tier: 'medium',
      });
      await hDone.promise;
      expect(app.planner.getTask(hDone.task.id).status).toBe('completed');
      const doneHof = app.handoffs.getLatestForTask(hDone.task.id)!;
      expect(doneHof.outcome).toBe('completed');

      // 6. Task execution error -> records failed handoff with actionable hint
      const hFail = app.backgroundTasks.dispatchTaskTurn({
        title: '失败任务验证',
        input: 'FAIL_TASK',
        tier: 'simple',
      });
      await hFail.promise;
      expect(app.planner.getTask(hFail.task.id).status).toBe('failed');
      const failHof = app.handoffs.getLatestForTask(hFail.task.id)!;
      expect(failHof.outcome).toBe('failed');
      expect(failHof.summaryMarkdown).toContain('SSH connection refused');
    } finally {
      await app.close();
    }
  });

  it('prevents cross-session feed pollution, supports Ctrl+N Inbox in-place disposition (reply/complete/dismiss), and returns to Main Session via Ctrl+X', async () => {
    const dir = await makeTempDir('orc-s27-tui-inbox-');
    const p1Turn1Gate = new Deferred<string>();
    const p1Turn2Gate = new Deferred<string>();
    const p2Gate = new Deferred<string>();
    let p1Calls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('梳理 host-a') || req.input.includes('按方案清理 docker')) {
        p1Calls += 1;
        if (p1Calls === 1) {
          return { text: await p1Turn1Gate.promise };
        }
        return { text: await p1Turn2Gate.promise };
      }
      if (req.input.includes('梳理 host-b')) {
        return { text: await p2Gate.promise };
      }
      return { text: `reply: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      try {
        void ctrl.run();

        await ctrl.handleSubmit('$switch orchestrator');
        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');

        // Switch user focus into P-2 while P-1 finishes -> P-1 must NOT pollute P-2's feed!
        await ctrl.handleSubmit('$task use P-2');
        expect(ctrl.getActiveTask()?.code).toBe('P-2');

        p1Turn1Gate.resolve('HOST-A 初步梳理完成：docker cache 32GB，是否执行清理？');
        await app.backgroundTasks.waitForTasks(['P-1']);

        const p2FeedPlain = stripAnsi(ctrl.feed.render(100).join('\n'));
        expect(p2FeedPlain).not.toContain('HOST-A 初步梳理完成');
        expect(p2FeedPlain).not.toContain('Background task P-1');
        expect(ctrl.getPendingHandoffCount()).toBe(1);

        // StatusLine inside P-2 shows BOTH `Ctrl+N inbox(1)` AND `Ctrl+X main`!
        const screenInP2 = stripAnsi(ctrl.tui.render(130).join('\n'));
        expect(screenInP2).toContain('Ctrl+X main');
        expect(screenInP2).toContain('Ctrl+N inbox(1)');
        expect(screenInP2).toContain('✦ 1 ready');
        expect(screenInP2).toContain(t('tui.composer.pendingBadge', { count: 1 }));

        // One-key Ctrl+X returns immediately to Orchestrator Main Session!
        term.sendInput('\x18'); // Ctrl+X
        expect(ctrl.getActiveTask()).toBeUndefined();
        expect(ctrl.getConversationMode()).toBe('orchestrator');

        // Finish P-2 as well -> now 2 pending handoffs in Inbox
        p2Gate.resolve('HOST-B 清理建议：清理 Xcode DerivedData 可释放 45GB。');
        await app.backgroundTasks.waitForTasks(['P-2']);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Press Ctrl+N to open interactive TaskInboxOverlay -> width-safe at 110 & 72 cols
        term.sendInput('\x0e'); // Ctrl+N
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const inboxOverlay = ctrl.getInboxOverlay()!;
        expect(inboxOverlay).toBeDefined();
        for (const w of [110, 72]) {
          const lines = inboxOverlay.render(w);
          for (const l of lines) {
            expect(visibleWidth(l)).toBeLessThanOrEqual(w);
          }
        }
        for (const w of [130, 84]) {
          const lines = ctrl.tui.render(w);
          for (const l of lines) {
            expect(visibleWidth(l)).toBeLessThanOrEqual(w);
          }
        }
        const inboxPlain = stripAnsi(inboxOverlay.render(108).join('\n'));
        expect(inboxPlain).toContain('Task Inbox');
        expect(inboxPlain).toContain('P-2');
        expect(inboxPlain).toContain('P-1');
        expect(inboxPlain).toContain(t('task.outcome.awaiting'));
        // Composer Inbox strip keeps action hints visible alongside previews
        const deckPlain = stripAnsi(ctrl.tui.render(130).join('\n'));
        expect(deckPlain).toContain(t('tui.composer.pendingHint'));

        // Shift+Tab -> Quick Action Bar -> press 'd' on first selected item (P-2, newest) -> completes P-2 in-place!
        term.sendInput('\x1b[Z'); // Shift+Tab to Quick Action Bar
        term.sendInput('d');
        expect(app.planner.getTask('P-2').status).toBe('completed');
        expect(ctrl.getPendingHandoffCount()).toBe(1);
        expect(ctrl.getActiveTask()).toBeUndefined();
        expect(ctrl.isInboxOverlayOpen()).toBe(true); // P-1 still pending in overlay

        // Shift+Tab back to always-on Composer on P-1 -> type reply directly & press Enter (no `f` needed)!
        term.sendInput('\x1b[Z'); // Shift+Tab back to Composer
        term.sendInput('按方案清理 docker');
        term.sendInput('\r'); // Enter sends reply in background!

        await waitFor(() => ctrl.getRunningBackgroundTaskCount() === 1);
        expect(ctrl.getActiveTask()).toBeUndefined(); // Still on Main Session!
        expect(ctrl.isInboxOverlayOpen()).toBe(false); // Auto-closed when 0 pending left!
        expect(ctrl.getPendingHandoffCount()).toBe(0);

        p1Turn2Gate.resolve('已执行清理，成功释放 32GB 空间。');
        await app.backgroundTasks.waitForTasks(['P-1']);
        expect(ctrl.getPendingHandoffCount()).toBe(1);
        expect(app.handoffs.getLatestForTask('P-1')!.summaryMarkdown).toContain('释放 32GB');

        // Press Ctrl+N then Shift+Tab + 'v' to inspect P-1 full transcript, then Ctrl+X to jump right back to Main
        term.sendInput('\x0e');
        term.sendInput('\x1b[Z');
        term.sendInput('v');
        expect(ctrl.getActiveTask()?.code).toBe('P-1');
        expect(stripAnsi(ctrl.feed.render(100).join('\n'))).toContain('成功释放 32GB');

        term.sendInput('\x18'); // Ctrl+X back to Main Session!
        expect(ctrl.getActiveTask()).toBeUndefined();
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('supports batch $digest into Main Session history without spurious auto-task creation, queues $digest when Main is busy, and injects pending summaries on next Main turn without swallowing on new bg dispatch', async () => {
    const dir = await makeTempDir('orc-s27-digest-busy-');
    const busyMainGate = new Deferred<string>();
    const p1Gate = new Deferred<string>();
    const p2Gate = new Deferred<string>();
    const mainTurnInputs: Array<{ input: string; systemPrompt?: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('以下是后台任务传回主会话的结构化人话简报')) {
        mainTurnInputs.push({
          input: req.input,
          ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        });
        return { text: `主会话已综合消化：${req.input.slice(0, 60)}` };
      }
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        const reply = await busyMainGate.promise;
        return { text: reply };
      }
      if (req.input.includes('梳理 host-a')) {
        return { text: await p1Gate.promise };
      }
      if (req.input.includes('梳理 host-b')) {
        return { text: await p2Gate.promise };
      }
      if (req.input.includes('梳理 nas')) {
        return { text: 'NAS 建议：清理旧快照释放 120GB。' };
      }
      if (req.input.includes('梳理 router')) {
        return { text: 'Router 日志已轮转。' };
      }
      mainTurnInputs.push({
        input: req.input,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
      });
      return { text: `主会话已综合消化：${req.input.slice(0, 60)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      try {
        void ctrl.run();

        await ctrl.handleSubmit('$switch orchestrator');
        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');

        // 1. Main Session starts an ongoing foreground turn BEFORE P-1 & P-2 finish
        const busyTurnPromise = ctrl.handleSubmit('HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());

        // Now P-1 & P-2 finish WHILE Main Session is actively busy -> zero interruption!
        p1Gate.resolve('HOST-A 建议：清理 docker 缓存释放 32GB。');
        p2Gate.resolve('HOST-B 建议：清理 DerivedData 释放 48GB。');
        await app.backgroundTasks.waitForTasks(['P-1', 'P-2']);
        expect(ctrl.isBusy()).toBe(true);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Pressing Ctrl+N while busy MUST NOT be blocked or interrupt the foreground turn
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        // Submitting `$digest all` from the always-on Inbox composer while busy closes overlay & queues `$digest all`!
        term.sendInput('$digest all');
        term.sendInput('\r');
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
        expect(ctrl.isBusy()).toBe(true);
        expect(ctrl.getQueuedInputs()).toHaveLength(1);
        expect(ctrl.getQueuedInputs()[0]).toContain('P-1');
        expect(ctrl.getQueuedInputs()[0]).toContain('P-2');

        // Release foreground turn -> queued `$digest all` drains automatically!
        busyMainGate.resolve('主会话当前讨论已回复。');
        await busyTurnPromise;
        await waitFor(() => !ctrl.isBusy() && ctrl.getPendingHandoffCount() === 0);

        // Verify digest ran in Main Orchestrator session, persisted in SQLite, did NOT create spurious P-3,
        // and preserved P-1 / P-2 task sessions read-only!
        expect(app.planner.listTasks('personal').map((t) => t.code).sort()).toEqual(['P-1', 'P-2']);
        const mainOrchSes = app.chat.getOrCreateOrchestratorSession(
          app.domains.resolve('personal'),
          dir,
        );
        const mainMessages = app.chat.listMessages(mainOrchSes.id);
        expect(mainMessages.some((m) => m.content.includes('合并消化 2 条后台任务汇报'))).toBe(true);
        expect(mainMessages.some((m) => m.content.includes('主会话已综合消化'))).toBe(true);
        expect(app.handoffs.getLatestForTask('P-1')?.deliveryState).toBe('digested');
        expect(app.handoffs.getLatestForTask('P-2')?.deliveryState).toBe('digested');
        expect(app.chat.listMessages(app.planner.getTask('P-1').orchestratorSessionId).length).toBeGreaterThanOrEqual(2);

        // 2. Ambient next-turn awareness: finish P-3 -> dispatch new P-4 (must NOT swallow P-3) -> then chat inline in Main
        await ctrl.handleSubmit('梳理 nas 磁盘清理方案');
        await app.backgroundTasks.waitForTasks(['P-3']);
        expect(ctrl.getPendingHandoffCount()).toBe(1);

        // Dispatching a new background task P-4 does NOT swallow P-3's pending report
        await ctrl.handleSubmit('梳理 router 日志清理方案');
        await app.backgroundTasks.waitForTasks(['P-4']);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Now send a plain inline question in Main Session -> auto-injects P-3 & P-4 summaries into systemPrompt and marks digested!
        mainTurnInputs.length = 0;
        await ctrl.handleSubmit('解释一下刚才两台机器该先清哪台？');
        expect(mainTurnInputs).toHaveLength(1);
        expect(mainTurnInputs[0]!.systemPrompt).toContain('Pending Background Task Reports');
        expect(mainTurnInputs[0]!.systemPrompt).toContain('P-3');
        expect(mainTurnInputs[0]!.systemPrompt).toContain('P-4');
        expect(ctrl.getPendingHandoffCount()).toBe(0);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('exposes Orchestrator plugin tools (orch_list_handoffs, orch_get_task_result, orch_ack_handoff), CLI (inbox/ack/reply/complete), and REPL ($inbox/$digest/$task reply|ack|complete)', async () => {
    const dir = await makeTempDir('orc-s27-plugin-cli-repl-');
    const dbPath = path.join(dir, 'orc.db');
    const makeBridge = () =>
      new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.input.includes('INSPECT_HANDOFF_TOOLS')) {
          const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
          const ctx = { runId: 'r_tools', sessionId: req.sessionId, signal: new AbortController().signal };
          const listRes = await tools.get('orch_list_handoffs')!.execute({}, ctx);
          expect(listRes.isError).toBe(false);
          const listJson = JSON.parse(listRes.content) as { pendingCount: number; handoffs: Array<{ taskCode: string }> };
          expect(listJson.pendingCount).toBe(1);
          expect(listJson.handoffs[0]!.taskCode).toBe('P-1');

          const resultRes = await tools.get('orch_get_task_result')!.execute(
            { taskRef: 'P-1', includeTranscript: true, maxMessages: 4 },
            ctx,
          );
          expect(resultRes.isError).toBe(false);
          const resultJson = JSON.parse(resultRes.content) as {
            transcript: Array<{ role: string; content: string }>;
            latestHandoff: { summaryMarkdown: string };
          };
          expect(resultJson.transcript.length).toBeGreaterThanOrEqual(2);
          expect(resultJson.latestHandoff.summaryMarkdown).toContain('巡检结果');

          const ackRes = await tools.get('orch_ack_handoff')!.execute(
            { refs: ['P-1'], state: 'digested' },
            ctx,
          );
          expect(ackRes.isError).toBe(false);
          expect((JSON.parse(ackRes.content) as { updatedCount: number }).updatedCount).toBe(1);
          return { text: 'Plugin tools verified.' };
        }
        return { text: `巡检结果：${req.input.slice(0, 60)}` };
      });

    // 1. Plugin tools check
    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
    try {
      seedProvider(app1);
      const h1 = app1.backgroundTasks.dispatchTaskTurn({
        title: '巡检任务',
        input: '梳理服务巡检方案',
        tier: 'medium',
      });
      await h1.promise;
      expect(app1.handoffs.listPending('personal')).toHaveLength(1);

      const orchSes = app1.chat.getOrCreateOrchestratorSession(
        app1.domains.resolve('personal'),
        dir,
      );
      await app1.chat.sendMessage({
        sessionId: orchSes.id,
        agentMode: 'orchestrator',
        input: 'INSPECT_HANDOFF_TOOLS',
        disableAutoTaskCreate: true,
      });
      expect(app1.handoffs.listPending('personal')).toHaveLength(0);
    } finally {
      await app1.close();
    }

    // 2. CLI parity (`orc task reply`, `orc task inbox --json`, `orc task ack --json`, `orc task complete`)
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() }));
      cli.exitOverride();

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'reply', 'P-1', '补充核对内存水位', '--json']);
      const replyJson = JSON.parse(stdoutChunks.join('')) as {
        task: { status: string };
        handoff: { deliveryState: string };
      };
      expect(replyJson.task.status).toBe('verifying');
      expect(replyJson.handoff.deliveryState).toBe('pending');

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'inbox', '--json']);
      const inboxJson = JSON.parse(stdoutChunks.join('')) as { count: number };
      expect(inboxJson.count).toBe(1);

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'ack', 'P-1', '--json']);
      const ackJson = JSON.parse(stdoutChunks.join('')) as { updatedCount: number };
      expect(ackJson.updatedCount).toBe(1);

      // Strict medium task completes cleanly via `orc task complete P-1` using handoff headline!
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'task', 'complete', 'P-1', '--json']);
      const compJson = JSON.parse(stdoutChunks.join('')) as { status: string; verificationSummary: string };
      expect(compJson.status).toBe('completed');
      expect(compJson.verificationSummary.length).toBeGreaterThan(0);
    } finally {
      process.stdout.write = origWrite;
    }

    // 3. Plain REPL parity (`$task reply`, `$inbox`, `$digest`, `$task complete`)
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
    try {
      const h2 = app2.backgroundTasks.dispatchTaskTurn({
        title: 'REPL 待处置任务',
        input: '检查 REPL 汇报',
        tier: 'simple',
      });
      await h2.promise;

      const input = new PassThrough();
      const output = new PassThrough();
      const replOut: string[] = [];
      const origStdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      try {
        const replPromise = startChatRepl(app2, { cwd: dir, input, output });
        await new Promise((r) => setTimeout(r, 20));
        input.write('$inbox\n');
        await new Promise((r) => setTimeout(r, 40));
        input.write('$digest all\n');
        await new Promise((r) => setTimeout(r, 80));
        input.write('$task complete P-2\n');
        await new Promise((r) => setTimeout(r, 40));
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const plain = stripAnsi(replOut.join(''));
      expect(plain).toContain('P-2');
      expect(plain).toContain('Digested 1 handoff(s): P-2');
      expect(plain).toContain('Completed task P-2');
      expect(app2.planner.getTask('P-2').status).toBe('completed');
      expect(app2.handoffs.listPending('personal')).toHaveLength(0);
    } finally {
      await app2.close();
    }
  });

  it('preserves Main Orchestrator and Chat feed content across task inspection and Ctrl+X return, avoids task session overwrite, and keeps $clear intact', async () => {
    const dir = await makeTempDir('orc-s27-ctrlx-preserve-');
    await fs.mkdir(path.join(dir, '.orc', 'prompts'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.orc', 'prompts', 'check.md'),
      'Check status for $ARGUMENTS',
      'utf8',
    );

    const p3LiveGate = new Deferred<string>();
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('梳理 host-a')) {
        return { text: 'HOST-A 方案：清理 docker 缓存。' };
      }
      if (req.input.includes('梳理 host-b')) {
        return { text: 'HOST-B 方案：清理 Xcode 缓存。' };
      }
      if (req.input.includes('梳理 nas')) {
        return { text: await p3LiveGate.promise };
      }
      if (req.input.includes('继续补充 host-a')) {
        return { text: 'HOST-A 补充：再清理 journald 日志。' };
      }
      if (req.input.includes('Check status for P-1')) {
        return { text: 'Template check completed for P-1.' };
      }
      return { text: `reply: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();

        // 1. Orchestrator main session: bg dispatches + Q&A + local shell + $task list -> enter task -> Ctrl+X
        await ctrl.handleSubmit('$switch orchestrator');
        await ctrl.handleSubmit('你好');
        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
        await ctrl.handleSubmit('!echo main_shell_marker');
        await ctrl.handleSubmit('$task list');
        await app.backgroundTasks.waitForTasks(['P-1', 'P-2']);

        await ctrl.handleSubmit('$task use P-1');
        expect(ctrl.getActiveTask()?.code).toBe('P-1');
        const p1Feed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(p1Feed).toContain('HOST-A 方案：清理 docker 缓存');

        // Running $tpl inside P-1 invokes sendChatTurn on task_orchestrator session; must NOT overwrite main orchestratorSession!
        await ctrl.handleSubmit('$tpl:check P-1');
        expect(stripAnsi(ctrl.feed.render(110).join('\n'))).toContain(
          'Template check completed for P-1.',
        );

        term.sendInput('\x18'); // Ctrl+X back to Orchestrator Main Session
        expect(ctrl.getActiveTask()).toBeUndefined();
        expect(ctrl.getConversationMode()).toBe('orchestrator');

        const restoredMainFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(restoredMainFeed).toContain('你好');
        expect(restoredMainFeed).toContain('reply: 你好');
        expect(restoredMainFeed).toContain('梳理 host-a 磁盘清理方案');
        expect(restoredMainFeed).toContain('Auto-tracked task P-1');
        expect(restoredMainFeed).toContain('梳理 host-b 机器磁盘清理方案');
        expect(restoredMainFeed).toContain('Auto-tracked task P-2');
        expect(restoredMainFeed).toContain('main_shell_marker');
        expect(restoredMainFeed).toContain("Tasks in 'personal'");
        expect(restoredMainFeed).toContain('Returned to Orchestrator main session (Ctrl+X).');
        expect(restoredMainFeed).not.toContain('Template check completed for P-1.');

        // Background follow-up while in Main -> re-entering P-1 appends new turn without duplicating earlier turn
        await ctrl.handleSubmit('$task reply P-1 继续补充 host-a 日志');
        await waitFor(() =>
          app.chat
            .listMessages(app.planner.getTask('P-1').orchestratorSessionId)
            .some((m) => m.content.includes('HOST-A 补充：再清理 journald 日志')),
        );
        await app.backgroundTasks.waitForTasks(['P-1']);
        await ctrl.handleSubmit('$task use P-1');
        const p1UpdatedFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(p1UpdatedFeed).toContain('HOST-A 方案：清理 docker 缓存');
        expect(p1UpdatedFeed).toContain('HOST-A 补充：再清理 journald 日志');
        expect(p1UpdatedFeed.match(/HOST-A 方案：清理 docker 缓存/gu)).toHaveLength(1);

        // Live-streaming task viewed -> Ctrl+X -> finishes in background -> re-enter has no duplicate reply
        term.sendInput('\x18');
        await ctrl.handleSubmit('梳理 nas 磁盘清理方案');
        await ctrl.handleSubmit('$task use P-3');
        expect(ctrl.getActiveTask()?.code).toBe('P-3');
        term.sendInput('\x18'); // Ctrl+X while P-3 is still running
        expect(ctrl.getActiveTask()).toBeUndefined();
        p3LiveGate.resolve('NAS 方案：删除过期快照。');
        await app.backgroundTasks.waitForTasks(['P-3']);
        await ctrl.handleSubmit('$task use P-3');
        const p3AfterFinish = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(p3AfterFinish).toContain('NAS 方案：删除过期快照。');
        expect(p3AfterFinish.match(/NAS 方案：删除过期快照。/gu)).toHaveLength(1);
        term.sendInput('\x18');
        expect(stripAnsi(ctrl.feed.render(110).join('\n'))).toContain('梳理 nas 磁盘清理方案');

        // Return to Main, run $clear, visit P-2, then Ctrl+X -> $clear stays cleared
        await ctrl.handleSubmit('$clear');
        await ctrl.handleSubmit('$task use P-2');
        term.sendInput('\x18');
        const clearedMainFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(clearedMainFeed).not.toContain('main_shell_marker');
        expect(clearedMainFeed).not.toContain('reply: 你好');
        expect(clearedMainFeed).toContain('Returned to Orchestrator main session (Ctrl+X).');

        // 2. Chat main session -> enter P-1 -> jump to P-2 -> Ctrl+X returns directly to Chat with original content
        await ctrl.handleSubmit('$switch chat');
        await ctrl.handleSubmit('聊天主会话里的重要上下文');
        expect(stripAnsi(ctrl.feed.render(110).join('\n'))).toContain('聊天主会话里的重要上下文');

        await ctrl.handleSubmit('$task use P-1');
        expect(ctrl.getActiveTask()?.code).toBe('P-1');
        await ctrl.handleSubmit('$task use P-2');
        expect(ctrl.getActiveTask()?.code).toBe('P-2');

        term.sendInput('\x18'); // Ctrl+X returns to Chat (not Orchestrator!)
        expect(ctrl.getActiveTask()).toBeUndefined();
        expect(ctrl.getConversationMode()).toBe('chat');
        const restoredChatFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(restoredChatFeed).toContain('聊天主会话里的重要上下文');
        expect(restoredChatFeed).toContain('reply: 聊天主会话里的重要上下文');
        expect(restoredChatFeed).toContain('Returned to Chat main session (Ctrl+X).');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});
