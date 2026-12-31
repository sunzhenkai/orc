import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Markdown, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { TaskInboxOverlayComponent } from '../src/cli/tui/components/task-inbox-overlay.js';
import { dimBackdropLine } from '../src/cli/tui/layout-safety.js';
import { normalizeMarkdownForTerminal } from '../src/cli/tui/markdown-utils.js';
import { buildMarkdownTheme, palette } from '../src/cli/tui/theme.js';
import type { SessionHandoffView } from '../src/domain/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class FakeBridge implements AgentExecutionPort {
  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
    ) => Promise<{ text: string; thinking?: string }> | { text: string; thinking?: string },
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const out = await this.handler(request);
    return {
      result: {
        runId: `run_${Date.now()}`,
        sessionId: request.sessionId,
        text: out.text,
        thinking: out.thinking ?? '',
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0, inputTokens: 16, outputTokens: 16, totalTokens: 32 },
      },
      warnings: [],
    };
  }

  listDescriptors() {
    return [];
  }
  async discoverLocalAcpAgents() {
    return [];
  }
  async probe() {
    return { ok: true, kind: 'native' as const, message: 'ok' };
  }
  async probeAcpModels() {
    return { availableModels: [], source: 'none' as const };
  }
  async closeSession(): Promise<void> {}
  async closeAll(): Promise<void> {}
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 140, rows = 38) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
  }

  stop(): void {}
  async drainInput(): Promise<void> {}
  write(_data: string): void {}
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}

  sendInput(data: string): void {
    this.onInput?.(data);
  }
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
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
}

describe('Slice 29: Post-finish Main Auto-Summary, Rich Markdown/CJK Rendering & Session Inbox Visual Polish', () => {
  it('auto-summarizes finished background work sessions when Main is idle, keeps Ctrl+N disposition pending with 已播报/Briefed badge, and avoids duplicate ambient injection', async () => {
    const dir = await makeTempDir('orc-s29-auto-summary-');
    const s1Gate = new Deferred<string>();
    const mainDigestCalls: string[] = [];
    const regularMainCalls: Array<{ input: string; systemPrompt?: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: 'host-a 磁盘排查完成（120G/300G），建议优先 T1+T4',
            conclusion: '当前 host-a 占用 120G/300G，建议优先执行 T1 安全速清与 T4 journald 限额。',
            outputs: ['T1 安全速清：28.4GB', 'T4 防反弹：journald 200M 上限'],
            nextStep: '等待确认是否执行 T1 + T4，可按 d 验收或直接追问。',
          }),
        };
      }
      if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
        mainDigestCalls.push(req.input);
        return {
          text: '主会话自动总结：S-1 已完成 host-a 磁盘分层梳理（120G/300G），推荐先落地**「T1 安全速清 + T4 限额」**方案。',
        };
      }
      if (req.input.includes('梳理 host-a')) {
        return { text: await s1Gate.promise };
      }
      regularMainCalls.push({
        input: req.input,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
      });
      return { text: '收到普通问题。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 25,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        expect(app.workSessions.listWorkSessions('default')).toHaveLength(1);

        // Finish S-1 while Main is idle -> auto-summary runs automatically!
        s1Gate.resolve(
          [
            '## 梳理结果',
            '当前 `/` 占用 **120G/300G**，清理档位如下：',
            '- **T1 安全速清**：28.4GB（docker cache）',
            '- **T2 中风险产物**：46.2GB（旧构建与 Ollama 缓存）',
            '- **T4 防反弹**：journald 上限 200M',
          ].join('\n'),
        );
        await app.workSessionRunner.waitForSessions(['S-1']);

        await waitFor(() => mainDigestCalls.length === 1 && !ctrl.isBusy());

        // Main session persisted the auto-summary & did NOT spawn a spurious work session
        expect(app.workSessions.listWorkSessions('default').map((s) => s.code)).toEqual(['S-1']);
        expect(mainDigestCalls[0]).toContain('什么情况');
        expect(mainDigestCalls[0]).toContain('需要用户干嘛');
        expect(mainDigestCalls[0]).toContain('禁止调用任何工具');
        expect(mainDigestCalls[0]).not.toContain('- 产物：');
        const mainSes = app.chat.getOrCreateMainSession(app.domains.resolve('default'), dir);
        const mainMsgs = app.chat.listMessages(mainSes.id);
        expect(mainMsgs.some((m) => m.content.includes('自动总结后台会话汇报：S-1'))).toBe(true);
        expect(mainMsgs.some((m) => m.content.includes('主会话自动总结：S-1'))).toBe(true);

        // Handoff stays `pending` in Ctrl+N Inbox with `digestedSessionId` set!
        const latest = app.handoffs.getLatestForSession('S-1')!;
        expect(latest.deliveryState).toBe('pending');
        expect(latest.digestedSessionId).toBe(mainSes.id);
        expect(ctrl.getPendingHandoffCount()).toBe(1);
        expect(app.handoffs.listUnsummarizedPending('default')).toHaveLength(0);

        // Opening Ctrl+N shows summarized badge, always-on composer & quick actions without raw `**` or legacy `c 交主会话` clutter
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const inboxPlain = stripAnsi(ctrl.getInboxOverlay()!.render(126).join('\n'));
        expect(inboxPlain).toContain(t('tui.inbox.summarizedPill').trim());
        expect(inboxPlain).not.toContain('**结论**');
        expect(inboxPlain).toContain(t('tui.inbox.systemBarIdle').trim());
        expect(inboxPlain).toContain(t('tui.inbox.chatTitle', { code: 'S-1' }).replace(/^◆\s*/u, ''));
        expect(inboxPlain).not.toContain('c 交主会话');
        expect(inboxPlain).not.toContain('↵/c');

        // Pressing Enter with an empty composer is a no-op (does NOT trigger digest_one or close modal)
        term.sendInput('\r');
        term.sendInput('\n');
        term.sendInput('\x1b[13u');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        expect(mainDigestCalls).toHaveLength(1);

        // Closing Ctrl+N must NOT re-trigger auto-summary
        term.sendInput('\x1b');
        await new Promise((r) => setTimeout(r, 60));
        expect(mainDigestCalls).toHaveLength(1);

        // Sending a regular Main message does NOT duplicate already-summarized S-1 into systemPrompt
        // and does NOT wipe S-1 out of Ctrl+N Inbox before user explicitly disposes it
        await ctrl.handleSubmit('$orc 聊点别的：今天天气如何？');
        expect(regularMainCalls).toHaveLength(1);
        expect(regularMainCalls[0]!.systemPrompt ?? '').not.toContain('Pending Background Work Session Reports');
        expect(ctrl.getPendingHandoffCount()).toBe(1);

        // Explicit Shift+Tab -> `d` selects complete without submitting until Enter -> Enter, which completes S-1 and clears pending count to 0
        term.sendInput('\x0e');
        term.sendInput('\x1b[Z');
        term.sendInput('d');
        expect(app.workSessions.getWorkSession('S-1').status).toBe('waiting');
        expect(ctrl.getPendingHandoffCount()).toBe(1);
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        term.sendInput('\r');
        expect(ctrl.getInboxOverlay()?.getPendingSubmitConfirm()?.actionType).toBe('complete_session');
        term.sendInput('\r');
        expect(app.workSessions.getWorkSession('S-1').status).toBe('done');
        expect(ctrl.getPendingHandoffCount()).toBe(0);
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('coalesces concurrent completions into one batch summary, defers while busy or in sibling work session view, triggers on Ctrl+X return, and avoids retry loops on error', async () => {
    const dir = await makeTempDir('orc-s29-debounce-defer-');
    const s1Gate = new Deferred<string>();
    const s2Gate = new Deferred<string>();
    const s3Gate = new Deferred<string>();
    const busyGate = new Deferred<string>();
    const digestInputs: string[] = [];
    let failNextDigest = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
        digestInputs.push(req.input);
        if (failNextDigest) {
          failNextDigest = false;
          throw new Error('Transient digest error');
        }
        return { text: `批量自动总结完成 (${digestInputs.length})` };
      }
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        return { text: await busyGate.promise };
      }
      if (req.input.includes('梳理 host-a')) return { text: await s1Gate.promise };
      if (req.input.includes('梳理 host-b')) return { text: await s2Gate.promise };
      if (req.input.includes('梳理 nas')) return { text: await s3Gate.promise };
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 300,
      });
      try {
        void ctrl.run();

        // 1. Two sessions finish back-to-back -> debounced into ONE batch Main summary
        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');

        s1Gate.resolve('HOST-A 清理建议：清理 docker 释放 28GB。');
        s2Gate.resolve('HOST-B 清理建议：清理 DerivedData 释放 42GB。');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);

        await waitFor(() => digestInputs.length === 1 && !ctrl.isBusy());
        expect(digestInputs[0]).toContain('S-1');
        expect(digestInputs[0]).toContain('S-2');
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // 2. Sibling session view defers auto-summary until Ctrl+X
        await ctrl.handleSubmit('梳理 nas 磁盘清理方案');
        await ctrl.handleSubmit('$session use S-1');
        expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');

        s3Gate.resolve('NAS 清理建议：删除过期快照释放 120GB。');
        await app.workSessionRunner.waitForSessions(['S-3']);
        await new Promise((r) => setTimeout(r, 380));
        // Must NOT trigger while focused on sibling work session S-1!
        expect(digestInputs).toHaveLength(1);

        // Simulate failure on next auto-summary when returning via Ctrl+X -> tries once, NO infinite retry loop!
        failNextDigest = true;
        term.sendInput('\x18'); // Ctrl+X back to Main
        await waitFor(() => digestInputs.length === 2 && !ctrl.isBusy());

        // Reopening & closing Ctrl+N must NOT retry the failed auto-summary automatically
        term.sendInput('\x0e');
        term.sendInput('\x1b');
        await new Promise((r) => setTimeout(r, 380));
        expect(digestInputs).toHaveLength(2);

        // Manual `$digest S-3` still succeeds cleanly and marks S-3 digested
        await ctrl.handleSubmit('$digest S-3');
        expect(digestInputs).toHaveLength(3);
        expect(digestInputs[2]).toContain('什么情况');
        expect(digestInputs[2]).toContain('需要用户干嘛');
        expect(digestInputs[2]).not.toContain('禁止调用任何工具');
        expect(app.handoffs.getLatestForSession('S-3')?.deliveryState).toBe('digested');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('preserves structured Markdown beyond 260 chars on heuristic fallback and fixes the d complete key hint', async () => {
    const dir = await makeTempDir('orc-s29-heuristic-rich-');
    const longPlan = [
      '## host-a 磁盘清理分层方案',
      '',
      '当前根分区占用 120G/300G，建议按以下四层推进：',
      '- **T1 安全速清（28.4GB）**：清理 docker build cache 与悬空镜像，无业务影响。',
      '- **T2 构建产物与模型缓存（46.2GB）**：旧版本制品与闲置 Ollama 模型，需确认保留策略。',
      '- **T3 历史归档与退役服务（19.8GB）**：逐项确认个人资产与已下线服务目录后清理。',
      '- **T4 防反弹配置**：限制 `journald` 最大 200M 并配置周期性清理任务，防止日志反复打满。',
      '',
      '额外说明：' + '详细路径与核对命令已整理完毕，等待确认执行档位。'.repeat(12),
    ].join('\n');

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        throw new Error('Force heuristic fallback');
      }
      return { text: longPlan };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const handle = app.workSessionRunner.dispatchTurn({
        title: '梳理 host-a 磁盘清理方案',
        goal: '梳理 host-a 磁盘清理方案',
        input: '梳理 host-a 磁盘清理方案',
        style: 'sage',
      });
      await handle.promise;

      const hof = app.handoffs.getLatestForSession(handle.session.id)!;
      expect(hof.summarySource).toBe('heuristic');
      expect(hof.summaryMarkdown.length).toBeGreaterThan(400);
      expect(hof.summaryMarkdown).toContain('T1 安全速清');
      expect(hof.summaryMarkdown).toContain('T2 构建产物与模型缓存');
      expect(hof.summaryMarkdown).toContain('T3 历史归档与退役服务');
      expect(hof.summaryMarkdown).toContain('T4 防反弹配置');
      expect(hof.followUpHint).toContain('$do');
      expect(hof.followUpHint).not.toContain('可按 k 验收完成');
    } finally {
      await app.close();
    }
  });

  it('normalizes CJK punctuation adjacent to **bold** without mutating fenced/inline code and renders TaskInboxOverlay with Markdown, scrolling, full-reply toggle, opaqueBg & backdrop scrim', async () => {
    // 1. Unit-test normalizeMarkdownForTerminal on CommonMark CJK edge cases + code preservation
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';
    try {
      const sampleMd = [
        '推进**「T1 安全速清」**方案，优先（推荐）**在 host-a 落地（T1+T4）**再逐项定夺。',
        '**结论：**当前已完成梳理。',
        '行内代码保留：`推进**「T1」**方案` 与普通**加粗**并存。',
        '```md',
        '推进**「代码块内不改」**原文',
        '```',
      ].join('\n');

      const normalized = normalizeMarkdownForTerminal(sampleMd);
      expect(normalized).toContain('`推进**「T1」**方案`');
      expect(normalized).toContain('推进**「代码块内不改」**原文');

      const md = new Markdown(normalized, 0, 0, buildMarkdownTheme(), { color: palette.ink });
      const renderedMd = md.render(90).join('\n');
      // Code block keeps raw **; prose lines render ANSI bold with ZERO raw **
      const nonCodeLines = renderedMd
        .split('\n')
        .filter((l) => !stripAnsi(l).includes('代码块内不改') && !stripAnsi(l).includes('行内代码保留'));
      expect(stripAnsi(nonCodeLines.join('\n'))).not.toContain('**');
      expect(nonCodeLines.join('\n')).toContain('\x1b[1m');

      // 2. Unit-test TaskInboxOverlayComponent: Markdown, opaqueBg, scrolling, full reply toggle
      const longSummary = [
        '**结论**：已完成 host-a 磁盘占用梳理（120G/300G），推进**「T1 安全速清 + T4 限额」**方案。',
        '',
        '**关键产出**：',
        ...Array.from({ length: 24 }, (_, idx) => `- **条目 ${idx + 1}**：检查路径 \`/var/data/item-${idx + 1}\` 可释放 ${idx + 2}GB`),
        '',
        '**需关注与下一步**：请确认执行档位，可按 d 验收完成或直接追问。',
      ].join('\n');

      const fullReplyText = [
        '## 完整原始回复',
        '',
        '这里是后台工作会话中保存的**「完整详细原始回复」**内容，包含全部命令明细：',
        '- `docker builder prune -af`',
        '- `journalctl --vacuum-size=200M`',
        '',
        ...Array.from({ length: 20 }, (_, idx) => `- 条目 ${idx + 1}：对应清理建议与影响评估`),
      ].join('\n');
      const contextMd = '### 任务上下文\n- S-3 磁盘清理上下文明细';

      const handoff: SessionHandoffView = {
        id: 'hof_test_1',
        domainId: 'dom_1',
        workSessionId: 'wses_1',
        sessionCode: 'S-3',
        sessionTitle: '梳理 host-a 磁盘清理方案',
        workSessionStatus: 'waiting',
        currentSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '已完成 host-a 磁盘分层梳理（120G/300G）',
        summaryMarkdown: longSummary,
        artifacts: ['docs/host-a-disk-cleanup.md'],
        followUpHint: '可按 d 验收完成',
        summarySource: 'llm',
        deliveryState: 'pending',
        digestedSessionId: 'ses_main',
        durationMs: 8600,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const actions: Array<{ readonly type: string; readonly prompt?: string }> = [];
      const overlay = new TaskInboxOverlayComponent(
        {
          domainSlug: 'default',
          handoffs: [handoff],
          busy: false,
          fullReplyByWorkSessionId: new Map([['wses_1', fullReplyText]]),
          contextMarkdownByWorkSessionId: new Map([['wses_1', contextMd]]),
        },
        (action) => {
          actions.push(action);
        },
        () => {},
      );
      overlay.setMaxHeightProvider(() => 28);

      const initialLines = overlay.render(118);
      expect(initialLines.length).toBeGreaterThanOrEqual(20);
      expect(initialLines.length).toBeLessThanOrEqual(28);
      expect(stripAnsi(initialLines[0]!)).toMatch(/^╭.*╮$/u);
      expect(stripAnsi(initialLines[initialLines.length - 1]!)).toMatch(/^╰.*╯$/u);
      for (const line of initialLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(118);
        expect(line).toContain(palette.backdropBgCode);
        expect(line).not.toContain(palette.modalBgCode);
      }

      const initialPlain = stripAnsi(initialLines.join('\n'));
      expect(initialPlain).not.toContain('**结论**');
      expect(initialPlain).not.toContain('**「T1');
      expect(initialPlain).toContain(t('tui.inbox.summarizedPill').trim());
      expect(initialPlain).toContain('▼');
      expect(initialPlain).toContain(t('tui.inbox.systemBarIdle').trim());
      expect(initialPlain).toContain(t('tui.inbox.chatTitle', { code: 'S-3' }).replace(/^◆\s*/u, ''));
      expect(initialPlain).not.toContain('c 交主会话');
      expect(initialPlain).not.toContain('↵/c');
      expect(initialLines.join('\n')).toContain('\x1b[1m');

      // Empty Enter in always-on composer does nothing; typing text + Enter immediately emits reply_session
      overlay.handleInput('\r');
      overlay.handleInput('\n');
      overlay.handleInput('\x1b[13u');
      expect(actions).toHaveLength(0);

      overlay.handleInput('确认推送');
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
      expect(actions).toHaveLength(0);
      overlay.handleInput('\r');
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ type: 'reply_session', prompt: '确认推送' });

      // Shift+Tab moves focus to Quick Action Bar; legacy `c` does NOT directly trigger digest_one
      overlay.handleInput('\x1b[Z');
      expect(overlay.getFocusArea()).toBe('actions');
      overlay.handleInput('c');
      expect(actions.map((a) => a.type)).toEqual(['reply_session']);

      // Returning to composer (`i`) and submitting `$digest` + Enter -> Enter still emits `digest_one`
      overlay.handleInput('i');
      expect(overlay.getFocusArea()).toBe('composer');
      for (const ch of '$digest') overlay.handleInput(ch);
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('digest_one');
      expect(actions.map((a) => a.type)).toEqual(['reply_session']);
      overlay.handleInput('\r');
      expect(actions.map((a) => a.type)).toEqual(['reply_session', 'digest_one']);

      // Return to actions focus for subsequent `k` scroll check below
      overlay.handleInput('\x1b[Z');
      expect(overlay.getFocusArea()).toBe('actions');

      // Empty state also matches backdrop background so rounded corners stay clean
      const emptyOverlay = new TaskInboxOverlayComponent(
        { domainSlug: 'default', handoffs: [], busy: false },
        () => {},
        () => {},
      );
      const emptyLines = emptyOverlay.render(90);
      expect(stripAnsi(emptyLines[0]!)).toMatch(/^╭.*╮$/u);
      expect(stripAnsi(emptyLines[emptyLines.length - 1]!)).toMatch(/^╰.*╯$/u);
      for (const line of emptyLines) {
        expect(line).toContain(palette.backdropBgCode);
        expect(line).not.toContain(palette.modalBgCode);
      }

      // Scroll down via PgDn (`\x1b[6~`) works regardless of focus -> reveals later items & top indicator
      overlay.handleInput('\x1b[6~');
      expect(overlay.getDetailScrollOffset()).toBeGreaterThan(0);
      const scrolledLines = overlay.render(118);
      expect(scrolledLines.length).toBeLessThanOrEqual(28);
      const scrolledPlain = stripAnsi(scrolledLines.join('\n'));
      expect(scrolledPlain).toContain(t('tui.inbox.moreAbove', { count: overlay.getDetailScrollOffset() }));
      expect(scrolledPlain).toContain('条目 18');

      const offsetAfterPage = overlay.getDetailScrollOffset();
      overlay.handleInput('k'); // in Action Bar focus: k scrolls detail up by 1
      expect(overlay.getDetailScrollOffset()).toBe(offsetAfterPage - 1);

      // Toggle to Task Context via `Ctrl+O`, then back to Reply -> resets scroll & renders raw reply directly
      overlay.handleInput('\x0f');
      expect(overlay.getViewMode()).toBe('context');
      expect(overlay.getDetailScrollOffset()).toBe(0);
      const contextPlain = stripAnsi(overlay.render(118).join('\n'));
      expect(contextPlain).toContain('磁盘清理上下文明细');
      expect(contextPlain).toContain(`[${t('tui.inbox.tabContext')}]`);

      overlay.handleInput('\x0f');
      expect(overlay.isShowingFullReply()).toBe(true);
      const fullReplyPlain = stripAnsi(overlay.render(118).join('\n'));
      expect(fullReplyPlain).toContain(`[${t('tui.inbox.tabFull')}]`);

      // 3. Unit-test dimBackdropLine (TrueColor + NO_COLOR fallback + image passthrough)
      const cjkBase = `  ${palette.bold(palette.ink('优先级：**在 host-a 落地 T1 安全速清** 120G/300G'))}`;
      const dimmed = dimBackdropLine(cjkBase, 80);
      expect(visibleWidth(dimmed)).toBe(80);
      expect(stripAnsi(dimmed)).toContain('在 host-a 落地 T1 安全速清');
      expect(dimmed).toContain(palette.backdropBgCode);
      expect(dimmed).toContain(palette.backdropFgCode);

      // Terminal image line untouched
      const kittyLine = '\x1b_Ga=T,f=100;AAAA\x1b\\';
      expect(dimBackdropLine(kittyLine, 80)).toBe(kittyLine);

      // NO_COLOR=1 bypasses scrim cleanly
      process.env['NO_COLOR'] = '1';
      expect(dimBackdropLine('plain line', 40)).toBe('plain line');
      delete process.env['NO_COLOR'];

      // Full TUI composited render with Ctrl+N overlay open at 140x38, 110x32, 72x24
      const dir = await makeTempDir('orc-s29-tui-scrim-');
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(() => ({ text: 'ok' })) });
      try {
        seedProvider(app);
        const domain = app.domains.resolve('default');
        const ws = app.workSessions.createWorkSession({
          domainSlug: 'default',
          title: '梳理 host-a 磁盘清理方案',
          goal: '梳理 host-a 磁盘',
          cwd: dir,
          style: 'sage',
        });
        app.store.createSessionHandoff({
          domainId: domain.id,
          workSessionId: ws.id,
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
          headline: 'host-a 排查完成',
          summaryMarkdown: '**结论**：优先**「T1 安全速清」**落地。',
          summarySource: 'llm',
          deliveryState: 'pending',
          durationMs: 4200,
        });

        for (const [cols, rows] of [
          [140, 38],
          [110, 32],
          [72, 24],
        ] as const) {
          const term = new MemoryTerminal(cols, rows);
          const ctrl = new OrcTuiController(app, {
            cwd: dir,
            terminal: term,
            autoSummaryOnFinish: false,
          });
          try {
            void ctrl.run();
            term.sendInput('\x0e');
            expect(ctrl.isInboxOverlayOpen()).toBe(true);
            const base = ctrl.tui.render(cols);
            const tuiAny = ctrl.tui as unknown as {
              compositeOverlays: (lines: string[], w: number, h: number) => string[];
            };
            const composited = tuiAny.compositeOverlays(base, cols, rows);
            for (const line of composited) {
              expect(visibleWidth(line)).toBeLessThanOrEqual(cols);
            }
            const joined = composited.join('\n');
            expect(joined).toContain(palette.backdropBgCode);
            expect(joined).not.toContain(palette.modalBgCode);
            expect(stripAnsi(joined)).toContain('╭─');
            expect(stripAnsi(joined)).toContain('╰─');
          } finally {
            ctrl.stop();
          }
        }
      } finally {
        await app.close();
      }
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });
});
