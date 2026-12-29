import { stripVTControlCharacters as plain } from 'node:util';
import { visibleWidth } from '@mariozechner/pi-tui';
import { expect, it } from 'vitest';
import { MainSessionRunner } from '../src/app/main-session-runner.js';
import { WorkSessionRunner } from '../src/app/work-session-runner.js';
import { MessageFeedComponent, type ToolCallItem } from '../src/cli/tui/components/message-feed.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import { withLocale } from '../src/domain/i18n.js';
import {
  extractCollapsedToolErrorLine,
  formatCompactTaskError,
  formatToolCompletedOutput,
} from '../src/domain/tool-error-summary.js';

const denial = 'Execution turn returned empty output after permission denial (read_file).';
const wave = JSON.stringify({
  executed: [
    { key: 'T1', status: 'failed', error: denial },
    { key: 'T2', status: 'failed', error: 'timeout' },
    { key: 'T3', status: 'done', outputExcerpt: 'x'.repeat(900) },
  ],
  failedKeys: ['T1', 'T2'],
  id: 'aaaaaaaa-bbbb-cccc-dddd-eee918bc5548',
  padding: 'x'.repeat(571),
}, null, 2);
const summary = 'task_run: 2 failed — T1: permission denied (read_file); T2: timeout';

it('summarizes failed keys and executed failures before truncating wave JSON', () => {
  expect(wave.slice(-600)).toMatch(/^918bc5548",/);
  expect(formatToolCompletedOutput(wave)).toBe(summary);
  expect(formatToolCompletedOutput('{"failedKeys":["T1"]}')).toBe('task_run: 1 failed — T1');
  expect(formatToolCompletedOutput('{"executed":[{"key":"T2","status":"failed"}]}'))
    .toBe('task_run: 1 failed — T2');
});

it('produces identical completed tool errors in main and work sessions', () => {
  const event = { type: 'tool.completed', toolCallId: 'call', content: wave, isError: true };
  for (const Runner of [MainSessionRunner, WorkSessionRunner]) {
    const tool: ToolCallItem = { id: 'call', name: 'task_run', status: 'running', startedAt: Date.now() };
    const run = { view: { stream: { tools: [tool] } }, toolById: new Map([[tool.id, tool]]), followUpQueue: [] };
    const context = { emit() {}, snapshotView: () => run.view };
    const handler = Runner === MainSessionRunner
      ? MainSessionRunner.prototype['handleMainEvent']
      : WorkSessionRunner.prototype['applyHarnessEvent'];
    Reflect.apply(handler, context, [run, event]);
    expect(tool.status).toBe('error');
    expect(tool.output).toBe(summary);
  }
});

it('keeps error heads and complete trailing lines, respecting exact boundaries', () => {
  expect(formatToolCompletedOutput('denied\nsecond', { isError: true, maxChars: 9 })).toBe('denied');
  expect(formatToolCompletedOutput('first\nlast', { maxChars: 6 })).toBe('last');
  expect(formatToolCompletedOutput('first\nlast', { maxChars: 4 })).toBe('last');
  expect(formatToolCompletedOutput('{broken}')).toBe('{broken}');
  expect(formatToolCompletedOutput('{"error":"stop","message":"later"}', { maxChars: 6 })).toBe('stop');
  expect(formatCompactTaskError('a\nb', 3)).toBe('a b');
});

it('renders the first useful collapsed error line without punctuation or UUID debris', () => {
  const feed = new MessageFeedComponent();
  const output = '{\n [\n ,\n " \n918bc5548",\n\x1b[31m权限拒绝\x1b[0m\n}';
  feed.startAssistantMessage('test').tools.push({
    id: 'call', name: 'task_run', startedAt: Date.now(), status: 'error', output,
  });
  expect(extractCollapsedToolErrorLine(output, 2)).toBe('权限');
  expect(extractCollapsedToolErrorLine(']\n},')).toBe('');
  expect(plain(feed.render(90).join('\n'))).toContain('↳ 权限拒绝');
});

it('renders separate failed and blocked counts and fits permission errors to the terminal', () => {
  const roots = ['failed', 'failed', 'blocked'].map((status, i) => ({
    id: String(i), key: 'T' + (i + 1), title: '读取', status, depth: 0,
    children: [], dependsOn: [], error: status === 'failed' ? denial : undefined,
  }));
  const strip = new MissionStripComponent({
    tasks: roots, taskTree: { roots, flat: roots, summary: { done: 0, total: 3, failed: 2, blocked: 1 } },
    runningSinceByTaskKey: new Map(), activeToolByTaskKey: new Map(), expandDetails: true,
  } as ConstructorParameters<typeof MissionStripComponent>[0]);
  const rendered = withLocale('en-US', () => plain(strip.render(120).join('\n')));
  expect(rendered).toContain('2 failed · 1 blocked');
  expect(rendered).toContain('permission denied (read_file).');
  const narrow = withLocale('zh-CN', () => strip.render(48));
  expect(plain(narrow.join('\n'))).toContain('2 失败 · 1 阻塞');
  expect(plain(narrow.join('\n'))).toContain('permission denied');
  expect(narrow.every(line => visibleWidth(line) <= 48)).toBe(true);
});

it('keeps 80 characters per failure while respecting the overall preview limit', () => {
  const reason = 'permission denied (rg --files src/cli/tui/components) ' + 'x'.repeat(50);
  const content = JSON.stringify({
    executed: [{ key: 'T1', status: 'failed', error: reason }],
  });
  const expected = 'task_run: 1 failed — T1: ' + reason.slice(0, 80);
  expect(formatToolCompletedOutput(content)).toBe(expected);
  expect(formatToolCompletedOutput(content, { maxChars: 64 })).toBe(expected.slice(0, 64));
});
