import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import {
  ORC_USER_MESSAGE_SUMMARIZER_MARKER,
  UserMessageSummarizer,
  buildFallbackUserMessageSummary,
  parseUserMessageSummaryResponse,
  shouldSummarizeMainUserMessage,
} from '../src/app/user-message-summarizer.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { setActiveLocale } from '../src/domain/i18n.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setActiveLocale('en-US');
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class FakeBridge implements AgentExecutionPort {
  readonly closedSessions: string[] = [];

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
  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }
  async closeAll(): Promise<void> {}
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;

  constructor(columns = 140, rows = 38) {
    this.columns = columns;
    this.rows = rows;
  }

  start(_onInput: (data: string) => void, _onResize: () => void): void {}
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
}

class Deferred<T> {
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

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/gu;
function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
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

const SAMPLE_LONG_PROMPT = [
  'orc "┃ You',
  '┃ ┃ orc sage 模式怎么用？直接输入信息，还是需要命令前缀',
  '┃   ◆ orc · acp:antigravity',
  '┃     ▸ ✓ run_command rg -n "sage" docs/ README.md',
  '┃     ▸ ✓ read_file File README.md · 28ms',
  '┃     ▸ ✓ run_command rg -n "sage" src/ -C 3',
  '┃   ✓ Returned to Main session (Ctrl+X)."',
  '两个点：1. 不需要打印 Returned to Main session 举一反三；2. run_command 这些尽量隐藏，仅在主 session 打印人话',
].join('\n');

describe('S58: Main session long user message compaction & agent summarization', () => {
  it('classifies short vs long user messages and parses JSON or plain-text agent responses', () => {
    expect(shouldSummarizeMainUserMessage('orc sage 模式怎么用？')).toBe(false);
    expect(shouldSummarizeMainUserMessage('line 1\nline 2')).toBe(false);
    expect(shouldSummarizeMainUserMessage('a\nb\nc')).toBe(false);
    expect(shouldSummarizeMainUserMessage(SAMPLE_LONG_PROMPT)).toBe(true);
    expect(shouldSummarizeMainUserMessage('x'.repeat(165))).toBe(true);

    expect(parseUserMessageSummaryResponse('{"summary":"精简主会话显示并隐藏工具日志"}')).toBe(
      '精简主会话显示并隐藏工具日志',
    );
    expect(
      parseUserMessageSummaryResponse('```json\n{"summary": "  总结：优化主会话输出  "}\n```'),
    ).toBe('优化主会话输出');
    expect(parseUserMessageSummaryResponse('直接输出的纯文本简短总结')).toBe(
      '直接输出的纯文本简短总结',
    );
    expect(parseUserMessageSummaryResponse('{"summary": "broken')).toBeNull();

    const fallback = buildFallbackUserMessageSummary(SAMPLE_LONG_PROMPT, 60);
    expect(fallback.length).toBeLessThanOrEqual(60);
    expect(fallback).not.toContain('┃');
  });

  it('summarizes with agent, persists cache across instances, deduplicates concurrent calls, and falls back on error', async () => {
    const dir = await makeTempDir('orc-s58-unit-');
    let llmCalls = 0;
    const seenInputs: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_USER_MESSAGE_SUMMARIZER_MARKER)) {
        llmCalls += 1;
        seenInputs.push(req.input);
        return {
          text: JSON.stringify({
            summary: '隐藏主会话多余切换提示与工具明细，只保留简短人话输出。',
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve();

      // Deduplicate concurrent summarize calls for identical text
      const [r1, r2] = await Promise.all([
        app.userMessageSummarizer.summarize({
          text: SAMPLE_LONG_PROMPT,
          domainId: domain.id,
          cwd: dir,
          workSessionCode: 'S-39',
        }),
        app.userMessageSummarizer.summarize({
          text: SAMPLE_LONG_PROMPT,
          domainId: domain.id,
          cwd: dir,
          workSessionCode: 'S-39',
        }),
      ]);
      expect(llmCalls).toBe(1);
      expect(r1.source).toBe('llm');
      expect(r1.summary).toBe('隐藏主会话多余切换提示与工具明细，只保留简短人话输出。');
      expect(r2.summary).toBe(r1.summary);
      expect(seenInputs[0]).toContain('目标会话：S-39');

      // Persisted cache survives across fresh UserMessageSummarizer instances
      const freshSummarizer = new UserMessageSummarizer(
        app.store,
        app.domains,
        app.agents,
        bridge,
      );
      expect(freshSummarizer.getCachedSummary(SAMPLE_LONG_PROMPT)).toBe(r1.summary);
      const r3 = await freshSummarizer.summarize({
        text: SAMPLE_LONG_PROMPT,
        domainId: domain.id,
        cwd: dir,
      });
      expect(r3.source).toBe('cache');
      expect(llmCalls).toBe(1);

      // Huge pasted text preserves both head and tail when sent to summarizer
      const hugeText = `HEAD_MARKER\n${'A'.repeat(4000)}\n${'B'.repeat(4000)}\nTAIL_REQUEST_MARKER`;
      await app.userMessageSummarizer.summarize({
        text: hugeText,
        domainId: domain.id,
        cwd: dir,
      });
      expect(seenInputs[1]).toContain('HEAD_MARKER');
      expect(seenInputs[1]).toContain('TAIL_REQUEST_MARKER');
    } finally {
      await app.close();
    }

    // ACP fallback closes ephemeral ACP session after summarizing
    const acpDir = await makeTempDir('orc-s58-acp-');
    const acpBridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_USER_MESSAGE_SUMMARIZER_MARKER)) {
        return { text: JSON.stringify({ summary: 'ACP 代理生成的简短摘要。' }) };
      }
      return { text: 'ok' };
    });
    const acpApp = createOrcApp({ orcHome: acpDir, bridge: acpBridge });
    try {
      acpApp.agents.upsertAcpAgent({
        id: 'mock-acp',
        name: 'Mock ACP',
        command: 'mock-acp',
        args: [],
        enabled: true,
      });
      const domain = acpApp.domains.resolve();
      const res = await acpApp.userMessageSummarizer.summarize({
        text: SAMPLE_LONG_PROMPT,
        domainId: domain.id,
        cwd: acpDir,
        sessionBinding: { harnessKind: 'acp', acpAgentId: 'mock-acp' },
      });
      expect(res.source).toBe('llm');
      expect(res.summary).toBe('ACP 代理生成的简短摘要。');
      expect(acpBridge.closedSessions.length).toBe(1);
      expect(acpBridge.closedSessions[0]).toMatch(/^user_msg_sum_/u);
    } finally {
      await acpApp.close();
    }

    // Fallback when agent throws
    const failDir = await makeTempDir('orc-s58-fail-');
    const failingBridge = new FakeBridge(async () => {
      throw new Error('network error');
    });
    const failApp = createOrcApp({ orcHome: failDir, bridge: failingBridge });
    try {
      seedProvider(failApp);
      const domain = failApp.domains.resolve();
      const res = await failApp.userMessageSummarizer.summarize({
        text: SAMPLE_LONG_PROMPT,
        domainId: domain.id,
        cwd: failDir,
      });
      expect(res.source).toBe('heuristic');
      expect(res.summary.length).toBeGreaterThan(0);
    } finally {
      await failApp.close();
    }
  });

  it('compacts long user messages in Main feed, expands with Ctrl+O, and keeps full text in WorkSession feed', () => {
    setActiveLocale('zh-CN');
    const mainFeed = new MessageFeedComponent();
    mainFeed.setCompactLongUserMessages(true);
    mainFeed.addUserMessage('短问题：sage 模式怎么用？', 'sage');
    const longItem = mainFeed.addUserMessage(
      SAMPLE_LONG_PROMPT,
      'sage',
      undefined,
      undefined,
      [{ code: 'S-39', title: '精简主会话显示' }],
      { foreignTaskDispatch: true, compactInFeed: true, summarizing: true },
    );

    const pendingText = stripAnsi(mainFeed.render(110).join('\n'));
    expect(pendingText).toContain('短问题：sage 模式怎么用？');
    expect(pendingText).toContain('总结中…');
    expect(pendingText).not.toContain('read_file File README.md · 28ms');

    mainFeed.updateUserMessageSummary(longItem.id, {
      summary: '优化主会话：去掉多余切换提示并隐藏工具明细，仅打印人话。',
      summarizing: false,
    });
    const summarizedText = stripAnsi(mainFeed.render(110).join('\n'));
    expect(summarizedText).toContain('优化主会话：去掉多余切换提示并隐藏工具明细，仅打印人话。');
    expect(summarizedText).toContain('摘要（原文 8 行 · Ctrl+O 展开原文）');
    expect(summarizedText).not.toContain('read_file File README.md · 28ms');

    // Ctrl+O expands the original full user message in Main
    mainFeed.setExpandDetails(true);
    const expandedText = stripAnsi(mainFeed.render(110).join('\n'));
    expect(expandedText).toContain('read_file File README.md · 28ms');
    expect(expandedText).toContain('Returned to Main session (Ctrl+X)');

    // WorkSession feed (compactLongUserMessages = false) always renders the full message
    const sessionFeed = new MessageFeedComponent();
    sessionFeed.setCompactLongUserMessages(false);
    sessionFeed.addUserMessage(SAMPLE_LONG_PROMPT, 'task');
    const sessionText = stripAnsi(sessionFeed.render(110).join('\n'));
    expect(sessionText).toContain('read_file File README.md · 28ms');
    expect(sessionText).toContain('Returned to Main session (Ctrl+X)');
    expect(sessionText).not.toContain('Ctrl+O 展开原文');
  });

  it('TUI: summarizes long dispatched WorkSession prompts in Main while showing full prompt inside the new WorkSession', async () => {
    const dir = await makeTempDir('orc-s58-tui-bg-');
    const summaryGate = new Deferred<string>();
    const receivedWorkInputs: string[] = [];

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_USER_MESSAGE_SUMMARIZER_MARKER)) {
        const text = await summaryGate.promise;
        return { text };
      }
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '后台任务已完成',
            conclusion: '已处理完毕。',
            outputs: [],
            nextStep: '',
          }),
        };
      }
      receivedWorkInputs.push(req.input);
      return { text: '已按要求完成修改。' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, language: 'zh-CN' });
    app.updateUiPreferences({ language: 'zh-CN' });
    seedProvider(app);
    const tui = new OrcTuiController(app, { cwd: dir, terminal: new MemoryTerminal() });

    try {
      await (tui as unknown as { handleSubmit: (t: string) => Promise<void> }).handleSubmit(
        `$ship --no-worktree ${SAMPLE_LONG_PROMPT}`,
      );

      // Immediately after dispatch, Main shows compact summarizing state instead of all 8 raw lines
      const feed = (tui as unknown as { feed: MessageFeedComponent }).feed;
      const beforeSummary = stripAnsi(feed.render(110).join('\n'));
      expect(beforeSummary).toContain('总结中…');
      expect(beforeSummary).not.toContain('read_file File README.md · 28ms');

      // WorkSession still receives the FULL original prompt
      await waitFor(() => receivedWorkInputs.length >= 1);
      expect(receivedWorkInputs[0]).toContain('read_file File README.md · 28ms');
      expect(receivedWorkInputs[0]).toContain('仅在主 session 打印人话');

      // Switch into the newly created WorkSession BEFORE agent summary resolves
      const sessions = app.workSessions.listWorkSessions(app.domains.resolve().slug);
      expect(sessions.length).toBe(1);
      const ws = sessions[0]!;
      await (tui as unknown as { handleSubmit: (t: string) => Promise<void> }).handleSubmit(
        `$session use ${ws.code}`,
      );

      // Inside the new WorkSession, full raw user prompt IS displayed
      const wsFeedText = stripAnsi(feed.render(140).join('\n'));
      expect(wsFeedText).toContain('read_file File README.md · 28ms');
      expect(wsFeedText).toContain('仅在主 session 打印人话');
      expect(wsFeedText).not.toContain('Ctrl+O 展开原文');

      // Now let the Main agent summary resolve while user is still inside WorkSession
      summaryGate.resolve(
        JSON.stringify({
          summary: '请求优化主会话展示：去除多余返回提示并隐藏工具明细。',
        }),
      );
      await waitFor(() =>
        Boolean(app.userMessageSummarizer.getCachedSummary(SAMPLE_LONG_PROMPT)),
      );
      await new Promise((r) => setTimeout(r, 30));

      // Return to Main — Main feed reflects the completed agent summary cleanly
      await (tui as unknown as { handleSubmit: (t: string) => Promise<void> }).handleSubmit(
        '$back',
      );
      const mainAfterReturn = stripAnsi(feed.render(110).join('\n'));
      expect(mainAfterReturn).toContain('请求优化主会话展示：去除多余返回提示并隐藏工具明细。');
      expect(mainAfterReturn).toContain('摘要（原文 8 行 · Ctrl+O 展开原文）');
      expect(mainAfterReturn).not.toContain('read_file File README.md · 28ms');
    } finally {
      tui.stop();
      await app.close();
    }
  });

  it('TUI: summarizes long direct Main turn messages without truncating the actual prompt sent to the Main agent', async () => {
    const dir = await makeTempDir('orc-s58-tui-main-');
    const receivedMainInputs: string[] = [];

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_USER_MESSAGE_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            summary: '梳理主会话冗余提示与工具明细隐藏需求。',
          }),
        };
      }
      receivedMainInputs.push(req.input);
      return { text: '收到，已整理方案。' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, language: 'zh-CN' });
    app.updateUiPreferences({ language: 'zh-CN' });
    seedProvider(app);
    const tui = new OrcTuiController(app, { cwd: dir, terminal: new MemoryTerminal() });

    try {
      await (tui as unknown as { handleSubmit: (t: string) => Promise<void> }).handleSubmit(
        `$orc ${SAMPLE_LONG_PROMPT}`,
      );

      // Full original prompt reaches Main agent
      expect(receivedMainInputs.length).toBe(1);
      expect(receivedMainInputs[0]).toContain('read_file File README.md · 28ms');

      // Main feed updates in-place with concise agent summary
      const feed = (tui as unknown as { feed: MessageFeedComponent }).feed;
      await waitFor(() =>
        stripAnsi(feed.render(110).join('\n')).includes('梳理主会话冗余提示与工具明细隐藏需求。'),
      );
      const rendered = stripAnsi(feed.render(110).join('\n'));
      expect(rendered).toContain('摘要（原文 8 行 · Ctrl+O 展开原文）');
      expect(rendered).not.toContain('read_file File README.md · 28ms');
    } finally {
      tui.stop();
      await app.close();
    }
  });
});
