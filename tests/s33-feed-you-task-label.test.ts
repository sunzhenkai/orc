import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { t } from '../src/i18n/index.js';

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

describe('S33: You header work session id + title badge', () => {
  it('renders work session id + title on You header, handles multi-session/long titles safely, and preserves live/history attribution', () => {
    const you = t('tui.feed.you');
    const tsRe = / · \d{2}:\d{2}:\d{2}$/;
    const stripTs = (line: string) => line.replace(tsRe, '');
    const feed = new MessageFeedComponent();
    feed.addUserMessage('今天天气如何？', 'chat');
    feed.addUserMessage(
      '确认执行：grepom push -- -u origin HEAD',
      'chat',
      undefined,
      undefined,
      [{ code: 'S-4', title: '/commit-push' }],
    );
    feed.addUserMessage(
      '/way2fix 修一下登录超时',
      'chat',
      ['src/auth.ts'],
      ['way2fix'],
      [
        { code: 'S-5', title: '修一下登录超时' },
        { code: 's-5', title: 'duplicate ignored' },
      ],
    );
    feed.addUserMessage(
      '自动合并总结 4 条后台会话汇报：S-1, S-2, S-3, S-4',
      'chat',
      undefined,
      undefined,
      [
        { code: 'S-1', title: '一个非常非常非常非常非常非常长的中文任务标题需要被优雅截断' },
        { code: 'S-2', title: '清理缓存' },
        { code: 'S-3', title: '修单测' },
        { code: 'S-4', title: '/commit-push' },
      ],
    );

    const lines = feed.render(110);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(110);
    }
    const plainLines = lines.map((l) => stripAnsi(l).trimEnd());

    expect(plainLines.find((l) => l.startsWith(`┃ ${you} · `))).toMatch(
      new RegExp(`^┃ ${you} · \\d{2}:\\d{2}:\\d{2}$`),
    );
    expect(plainLines.find((l) => l.startsWith(`┃ ${you} [S-4 · /commit-push]`))).toMatch(
      new RegExp(`^┃ ${you} \\[S-4 · /commit-push\\] · \\d{2}:\\d{2}:\\d{2}$`),
    );
    expect(
      plainLines.find((l) => l.startsWith(`┃ ${you} [S-5 · 修一下登录超时]`)),
    ).toMatch(
      new RegExp(
        `^┃ ${you} \\[S-5 · 修一下登录超时\\] \\[/way2fix\\] \\[@src/auth\\.ts\\] · \\d{2}:\\d{2}:\\d{2}$`,
      ),
    );
    const multiHeader = plainLines.find((l) => l.startsWith(`┃ ${you} [S-1 · `));
    expect(multiHeader).toBeDefined();
    expect(multiHeader).toContain('S-2 · 清理缓存');
    expect(multiHeader).toContain('S-3 · 修单测');
    expect(multiHeader).toContain('+1');
    expect(multiHeader).toMatch(tsRe);
    expect(plainLines.some((l) => l.includes('自动合并总结 4 条后台会话汇报'))).toBe(false);

    // loadHistory resolves per-message session refs via callback and omits redundant auto-summary body when badge is shown
    const liveFeed = new MessageFeedComponent();
    liveFeed.loadHistory(
      [
        {
          id: 'm1',
          sessionId: 'ses_main',
          role: 'user',
          content: '自动总结后台会话汇报：S-4 (/commit-push)',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'm2',
          sessionId: 'ses_main',
          role: 'user',
          content: '自动总结后台会话汇报：S-99 (已删除会话)',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'm3',
          sessionId: 'ses_main',
          role: 'user',
          content: '普通聊天',
          createdAt: new Date().toISOString(),
        },
      ],
      'chat',
      'Main',
      {
        resolveUserTasks: (msg) =>
          msg.content.includes('S-4') ? [{ code: 'S-4', title: '/commit-push' }] : undefined,
      },
    );
    const histPlain = liveFeed.render(100).map((l) => stripAnsi(l).trimEnd());
    expect(histPlain.map(stripTs)).toContain(`┃ ${you} [S-4 · /commit-push]`);
    expect(histPlain.some((l) => l.includes('自动总结后台会话汇报：S-4 (/commit-push)'))).toBe(false);
    // Fallback: when session ref cannot be resolved, keep body text so the You header is not left bare
    expect(histPlain).toContain('┃ 自动总结后台会话汇报：S-99 (已删除会话)');
    expect(histPlain.map(stripTs)).toContain(`┃ ${you}`);
  });

  it('shows concrete work session id + title on You headers across auto-summary, $do reply, referenced chat, session switch, and Ctrl+X return', async () => {
    const dir = await makeTempDir('orc-s33-you-task-');
    // Seed a real /commit-push skill in workspace so we also verify auto-summary does not falsely tag [/commit-push]
    const skillDir = path.join(dir, '.agents', 'skills', 'commit-push');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: commit-push\ndescription: Commit and push changes\n---\nCommit and push.\n',
      'utf8',
    );

    const turn1Gate = new Deferred<string>();
    const turn2Gate = new Deferred<string>();
    let sessionTurnCount = 0;
    let digestCount = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        if (sessionTurnCount === 1) {
          return {
            text: JSON.stringify({
              headline: '已在本地提交并通过密钥扫描，等待确认推送',
              conclusion: '本地提交完成，停在推送前待确认。',
              outputs: ['commit bbfa8aa'],
              nextStep: '请确认是否推送到 origin/main。',
              quickActions: [
                {
                  id: '1',
                  label: '推送到 origin/main',
                  kind: 'reply',
                  prompt: '选 1：确认执行：grepom push -- -u origin HEAD，将当前 main 分支（bbfa8aa）推送到 origin/main',
                  recommended: true,
                },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            headline: '已成功推送至 origin/main',
            conclusion: '推送完成。',
            outputs: ['origin/main updated'],
            nextStep: '全部完成，可标记完结。',
          }),
        };
      }
      if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
        digestCount += 1;
        return {
          text:
            digestCount === 1
              ? 'S-1（/commit-push）：本地已提交，停在推送前待确认。请确认 [1] 推送到 origin/main。'
              : 'S-1（/commit-push）：已推送到 origin/main。',
        };
      }
      if (req.input.includes('归档变更并提交') || req.input.includes('确认执行：grepom push')) {
        sessionTurnCount += 1;
        return { text: await (sessionTurnCount === 1 ? turn1Gate.promise : turn2Gate.promise) };
      }
      return { text: '好的，收到。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const you = t('tui.feed.you');
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: true,
        autoSummaryDebounceMs: 20,
      });
      try {
        void ctrl.run();

        // 1. Dispatch background work session S-1 with title `/commit-push`
        await (
          ctrl as unknown as {
            dispatchWorkSessionInBackground(
              input: string,
              opts: Record<string, unknown>,
            ): Promise<void>;
          }
        ).dispatchWorkSessionInBackground('归档变更并提交', {
          title: '/commit-push',
          autoTitle: false,
          goal: '归档变更并提交',
        });
        expect(app.workSessions.listWorkSessions('default').map((s) => `${s.code}:${s.title}`)).toEqual([
          'S-1:/commit-push',
        ]);

        // Finish turn 1 -> triggers auto-summary in Main Session
        turn1Gate.resolve(
          [
            '## 本地提交与密钥扫描完成',
            '',
            '归档 transit-delete-expiry-https 与同步 INDEX 的改动已在本地 main 分支提交（bbfa8aa）并通过密钥扫描，当前停在推送前待确认。',
            '请确认是否推送到 origin/main：',
            '```orc-quick-actions',
            JSON.stringify([
              {
                label: '确认推送到 origin/main',
                prompt: '选 1：确认执行：grepom push -- -u origin HEAD，将当前 main 分支（bbfa8aa）推送到 origin/main',
                recommended: true,
              },
              {
                label: '暂不推送，仅保留本地 main',
                prompt: '暂不推送，仅保留本地 main',
              },
            ]),
            '```',
          ].join('\n'),
        );
        await app.workSessionRunner.waitForSessions(['S-1']);
        await waitFor(() => digestCount === 1 && !ctrl.isBusy());

        // 2. Execute `$do 1` -> dispatches confirmation reply back to S-1 in background
        await ctrl.handleSubmit('$do 1');
        await waitFor(() => sessionTurnCount === 2);

        // Finish turn 2 -> triggers second auto-summary in Main Session
        turn2Gate.resolve('推送成功：origin/main 已更新到 bbfa8aa。');
        await app.workSessionRunner.waitForSessions(['S-1']);
        await waitFor(() => digestCount === 2 && !ctrl.isBusy());

        // 3. Explicit session reference chat + unrelated chat in Main Session via $orc
        await ctrl.handleSubmit('$orc 帮我确认下 S-1 是否已推送');
        await ctrl.handleSubmit('$orc 今天天气如何？');

        const feedLines = ctrl.feed.render(130).map((l) => stripAnsi(l).trimEnd());

        // Inspect exact You headers paired with their following body lines
        const tsRe = / · \d{2}:\d{2}:\d{2}$/;
        const stripTs = (line: string) => line.replace(tsRe, '');
        const headerBodyPairs: Array<{ header: string; body: string }> = [];
        for (let i = 0; i < feedLines.length - 1; i += 1) {
          if (feedLines[i]!.startsWith(`┃ ${you}`)) {
            expect(feedLines[i]!).toMatch(tsRe);
            headerBodyPairs.push({ header: stripTs(feedLines[i]!), body: feedLines[i + 1]! });
          }
        }

        // Initial background dispatch
        expect(headerBodyPairs[0]).toEqual({
          header: `┃ ${you} [S-1 · /commit-push]`,
          body: '┃ 归档变更并提交',
        });
        // First auto-summary (concrete session badge, no spurious [/commit-push] skill tag, no duplicate body line)
        expect(headerBodyPairs[1]).toEqual({
          header: `┃ ${you} [S-1 · /commit-push]`,
          body: '',
        });
        // $do 1 background reply
        expect(headerBodyPairs[2]).toEqual({
          header: `┃ ${you} [S-1 · /commit-push]`,
          body: '┃ 选 1：确认执行：grepom push -- -u origin HEAD，将当前 main 分支（bbfa8aa）推送到 origin/main',
        });
        // Second auto-summary (omits duplicate body line)
        expect(headerBodyPairs[3]).toEqual({
          header: `┃ ${you} [S-1 · /commit-push]`,
          body: '',
        });
        expect(feedLines.some((l) => l.includes('自动总结后台会话汇报：S-1'))).toBe(false);
        // Explicit reference to S-1 in Main Session ($orc)
        expect(headerBodyPairs[4]).toEqual({
          header: `┃ ${you} [S-1 · /commit-push]`,
          body: '┃ $orc 帮我确认下 S-1 是否已推送',
        });
        // Unrelated Main Session chat ($orc) stays clean without any session badge
        expect(headerBodyPairs[5]).toEqual({
          header: `┃ ${you}`,
          body: '┃ $orc 今天天气如何？',
        });

        // 4. Inside S-1's own dedicated view -> does not redundantly stamp [S-1 · ...] on every self turn
        await ctrl.handleSubmit('$session use S-1');
        const sessionFeedLines = ctrl.feed.render(130).map((l) => stripAnsi(l).trimEnd());
        const sessionYouHeaders = sessionFeedLines.filter((l) => l.startsWith(`┃ ${you}`));
        expect(sessionYouHeaders.length).toBeGreaterThanOrEqual(2);
        expect(sessionYouHeaders.every((h) => tsRe.test(h) && stripTs(h) === `┃ ${you}`)).toBe(true);

        // 5. Return to Main Session via Ctrl+X -> reloaded history still preserves [S-1 · /commit-push]
        term.sendInput('\x18');
        const reloadedMainLines = ctrl.feed.render(130).map((l) => stripAnsi(l).trimEnd());
        const reloadedPairs: Array<{ header: string; body: string }> = [];
        for (let i = 0; i < reloadedMainLines.length - 1; i += 1) {
          if (reloadedMainLines[i]!.startsWith(`┃ ${you}`)) {
            expect(reloadedMainLines[i]!).toMatch(tsRe);
            reloadedPairs.push({
              header: stripTs(reloadedMainLines[i]!),
              body: reloadedMainLines[i + 1]!,
            });
          }
        }
        expect(
          reloadedPairs.some(
            (p) => p.header === `┃ ${you} [S-1 · /commit-push]` && p.body === '',
          ),
        ).toBe(true);
        expect(reloadedMainLines.some((l) => l.includes('自动总结后台会话汇报：S-1'))).toBe(false);
        expect(
          reloadedPairs.some(
            (p) =>
              p.header === `┃ ${you} [S-1 · /commit-push]` &&
              p.body === '┃ $orc 帮我确认下 S-1 是否已推送',
          ),
        ).toBe(true);
        expect(
          reloadedPairs.some(
            (p) => p.header === `┃ ${you}` && p.body === '┃ $orc 今天天气如何？',
          ),
        ).toBe(true);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});
