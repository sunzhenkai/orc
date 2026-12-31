import { describe, expect, it, vi, afterEach } from 'vitest';
import { visibleWidth } from '@mariozechner/pi-tui';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import type { WorkSessionLiveStream } from '../src/app/work-session-runner.js';
import { t } from '../src/i18n/index.js';

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function makeStream(overrides?: Partial<WorkSessionLiveStream>): WorkSessionLiveStream {
  return {
    agentLabel: 'assistant',
    thinking: '',
    text: 'ok',
    tools: [],
    planEntries: [],
    warnings: [],
    status: 'streaming',
    ...overrides,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

describe('S-224: You message timestamp in MessageFeed', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults createdAt on live addUserMessage and renders subtle HH:mm:ss', () => {
    vi.useFakeTimers();
    const now = new Date(2026, 11, 31, 17, 10, 28);
    vi.setSystemTime(now);

    const you = t('tui.feed.you');
    const feed = new MessageFeedComponent();
    const item = feed.addUserMessage('批准方案 v1 并继续实施', 'chat');

    expect(item.createdAt).toBe(now.toISOString());
    const rendered = feed.render(100);
    const headerPlain = stripAnsi(rendered[0]!).trimEnd();
    expect(headerPlain).toBe(`┃ ${you} · 17:10:28`);
    expect(rendered[0]!).toContain('17:10:28');
    // Subtle styling wraps the separator + timestamp in ANSI sequences
    expect(rendered[0]!).not.toBe(headerPlain);
  });

  it('formats stored history timestamps for same day, past day in same year, and past year', () => {
    vi.useFakeTimers();
    const now = new Date(2026, 11, 31, 17, 10, 28);
    vi.setSystemTime(now);

    const sameDay = new Date(2026, 11, 31, 9, 5, 7);
    const pastDaySameYear = new Date(2026, 10, 3, 14, 22, 59);
    const pastYear = new Date(2025, 11, 30, 8, 1, 45);

    const you = t('tui.feed.you');
    const feed = new MessageFeedComponent();
    feed.loadHistory(
      [
        {
          id: 'm1',
          sessionId: 'ses_1',
          role: 'user',
          content: 'same day message',
          createdAt: sameDay.toISOString(),
        },
        {
          id: 'm2',
          sessionId: 'ses_1',
          role: 'user',
          content: 'past day message',
          createdAt: pastDaySameYear.toISOString(),
        },
        {
          id: 'm3',
          sessionId: 'ses_1',
          role: 'user',
          content: 'past year message',
          createdAt: pastYear.toISOString(),
        },
      ],
      'chat',
    );

    const plainLines = feed.render(100).map((l) => stripAnsi(l).trimEnd());
    expect(plainLines).toContain(`┃ ${you} · ${pad2(9)}:${pad2(5)}:${pad2(7)}`);
    expect(plainLines).toContain(`┃ ${you} · 11-03 14:22`);
    expect(plainLines).toContain(`┃ ${you} · 2025-12-30 08:01`);
  });

  it('coexists with task/skill/attach tags, auto-summary headers, and truncates safely on narrow widths', () => {
    vi.useFakeTimers();
    const now = new Date(2026, 11, 31, 17, 10, 28);
    vi.setSystemTime(now);

    const you = t('tui.feed.you');
    const feed = new MessageFeedComponent();
    feed.addUserMessage(
      '修一下登录超时',
      'task',
      ['src/auth.ts'],
      ['way2fix'],
      [{ code: 'S-5', title: '修一下登录超时' }],
      { createdAt: new Date(2026, 11, 31, 16, 45, 9).toISOString() },
    );
    feed.addUserMessage(
      '自动总结后台会话汇报：S-4 (/commit-push)',
      'chat',
      undefined,
      undefined,
      [{ code: 'S-4', title: '/commit-push' }],
      { createdAt: new Date(2026, 11, 30, 20, 3, 0).toISOString() },
    );

    const wide = feed.render(120);
    const widePlain = wide.map((l) => stripAnsi(l).trimEnd());
    expect(widePlain).toContain(`┃ ${you} [S-5 · 修一下登录超时] [/way2fix] [@src/auth.ts] · 16:45:09`);
    expect(widePlain).toContain(`┃ ${you} [S-4 · /commit-push] · 12-30 20:03`);
    expect(widePlain.some((l) => l.includes('自动总结后台会话汇报：S-4'))).toBe(false);

    const narrow = feed.render(32);
    for (const line of narrow) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(32);
    }
  });

  it('preserves startedAt when attaching a live stream and preserves createdAt across metadata updates and snapshot/restore', () => {
    vi.useFakeTimers();
    const now = new Date(2026, 11, 31, 17, 10, 28);
    vi.setSystemTime(now);

    const streamStarted = new Date(2026, 11, 31, 16, 1, 2);
    const you = t('tui.feed.you');
    const feed = new MessageFeedComponent();
    feed.attachBackgroundLiveView(
      {
        userInput: 'background prompt',
        startedAt: streamStarted.getTime(),
        stream: makeStream(),
      },
      'task',
    );

    const items = feed.getItems();
    const userItem = items.find((i) => i.kind === 'user');
    expect(userItem?.kind).toBe('user');
    if (!userItem || userItem.kind !== 'user') throw new Error('expected user item');
    expect(userItem.createdAt).toBe(streamStarted.toISOString());

    const updated = feed.updateUserMessageMetadata(userItem.id, {
      tasks: [{ code: 'S-7', title: '测试标题' }],
    });
    expect(updated?.createdAt).toBe(streamStarted.toISOString());

    const snapshot = feed.snapshot();
    const restored = new MessageFeedComponent();
    restored.restore(snapshot);
    const plainLines = restored.render(100).map((l) => stripAnsi(l).trimEnd());
    expect(plainLines).toContain(`┃ ${you} [S-7 · 测试标题] · 16:01:02`);
  });

  it('omits timestamp suffix when createdAt is empty or invalid', () => {
    const you = t('tui.feed.you');
    const feed = new MessageFeedComponent();
    feed.addUserMessage('no valid ts', 'chat', undefined, undefined, undefined, {
      createdAt: 'not-a-date',
    });
    const headerPlain = stripAnsi(feed.render(80)[0]!).trimEnd();
    expect(headerPlain).toBe(`┃ ${you}`);
  });
});
