import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController, classifyBusySubmission } from '../src/cli/tui/app.js';
import {
  OrcAutocompleteProvider,
  TASK_CONTEXT_SHORTHAND_COMMANDS,
  parseTaskContextResumeArgs,
} from '../src/cli/tui/commands.js';
import { isReadOnlyOrcSlashCommand } from '../src/plugins/orc-control-plugin.js';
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
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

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

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 132, rows = 36) {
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
  app.agents.setDefaultHarnessKind('native');
}

const EXPECTED_SHORTHANDS = [
  'archive',
  'pause',
  'resume',
  'complete',
  'cancel',
  'rename',
  'show',
  'policy',
  'status',
  'ack',
] as const;

const EXCLUDED_TASK_SUBCOMMANDS = [
  'list',
  'bg',
  'archives',
  'archived',
  'unarchive',
  'auto',
  'reply',
  'rm',
  'delete',
  'del',
  'abort',
  'prune',
  'clean',
] as const;

describe('Slice 36: Task-Context Shorthand Commands ($<command> without $task)', () => {
  it('surfaces task-context shorthands in $ autocomplete only inside task context or Inbox, keeps non-applicable subcommands excluded, preserves ACP commands outside task context, and completes arguments', async () => {
    const dir = await makeTempDir('orc-s36-autocomplete-');
    const signal = new AbortController().signal;

    // 1. Outside task context (Main Orchestrator deck without activeTask)
    const ac = new OrcAutocompleteProvider({
      cwd: dir,
      activeMode: 'orchestrator',
      promptTemplates: [],
      acpCommands: [
        { name: '/status', description: 'ACP agent status' },
        { name: '/resume', description: 'ACP agent resume' },
      ],
      domainSlugs: ['personal'],
      taskCodes: ['P-1'],
      subtaskKeys: [],
      providerIds: ['openai'],
    });

    const outsideSug = await ac.getSuggestions(['$'], 0, 1, { signal });
    const outsideItems = outsideSug?.items ?? [];
    const outsideNames = outsideItems.map((i) => i.value);
    for (const cmd of ['archive', 'pause', 'complete', 'cancel', 'rename', 'show', 'policy', 'ack']) {
      expect(outsideNames, `outside task context should not expose $${cmd}`).not.toContain(cmd);
    }
    for (const excluded of EXCLUDED_TASK_SUBCOMMANDS) {
      expect(outsideNames, `excluded subcommand $${excluded} must never appear top-level`).not.toContain(
        excluded,
      );
    }
    // ACP commands with matching names remain accessible outside task context
    const acpStatusOutside = outsideItems.find((i) => i.value === 'status');
    expect(acpStatusOutside?.description).toContain('[ACP]');
    expect(await ac.getSuggestions(['$policy '], 0, '$policy '.length, { signal })).toBeNull();
    expect(await ac.getSuggestions(['$status '], 0, '$status '.length, { signal })).toBeNull();
    expect(await ac.getSuggestions(['$resume '], 0, '$resume '.length, { signal })).toBeNull();

    // 2. Inside task context (activeTask set)
    ac.update({
      cwd: dir,
      activeMode: 'orchestrator',
      activeTask: {
        code: 'P-1',
        title: 'Fix API gateway',
        status: 'draft',
        allowedNextStatuses: ['exploring', 'running', 'cancelled'],
      },
      promptTemplates: [],
      acpCommands: [{ name: '/status', description: 'ACP agent status' }],
      domainSlugs: ['personal'],
      taskCodes: ['P-1'],
      subtaskKeys: [],
      providerIds: ['openai'],
    });

    const insideSug = await ac.getSuggestions(['$'], 0, 1, { signal });
    const insideItems = insideSug?.items ?? [];
    const insideNames = insideItems.map((i) => i.value);
    expect(TASK_CONTEXT_SHORTHAND_COMMANDS.map((c) => c.name)).toEqual([...EXPECTED_SHORTHANDS]);
    for (const cmd of EXPECTED_SHORTHANDS) {
      const entry = insideItems.find((i) => i.value === cmd);
      expect(entry, `inside task context should expose $${cmd}`).toBeDefined();
      expect(entry!.description).toContain('[Task P-1]');
    }
    // Task-context shorthands appear pinned at top before general commands
    expect(insideNames.indexOf('archive')).toBeLessThan(insideNames.indexOf('switch'));
    for (const excluded of EXCLUDED_TASK_SUBCOMMANDS) {
      expect(insideNames).not.toContain(excluded);
    }

    // Argument completions inside task context
    const policyArg1 = await ac.getSuggestions(['$policy '], 0, '$policy '.length, { signal });
    expect((policyArg1?.items ?? []).map((i) => i.value)).toContain('simple');
    expect((policyArg1?.items ?? []).map((i) => i.value)).toContain('plan=light');

    const policyArg2 = await ac.getSuggestions(['$policy plan=light '], 0, '$policy plan=light '.length, {
      signal,
    });
    const policyArg2Values = (policyArg2?.items ?? []).map((i) => i.value);
    expect(policyArg2Values).toContain('plan=light exec=direct');
    expect(policyArg2Values.some((v) => v.includes('plan=formal'))).toBe(false);

    const statusArg = await ac.getSuggestions(['$status '], 0, '$status '.length, { signal });
    expect((statusArg?.items ?? []).map((i) => i.value)).toEqual([
      'exploring',
      'running',
      'cancelled',
    ]);
    expect(await ac.getSuggestions(['$status running '], 0, '$status running '.length, { signal })).toBeNull();

    const resumeArg = await ac.getSuggestions(['$resume '], 0, '$resume '.length, { signal });
    expect((resumeArg?.items ?? []).map((i) => i.value)).toEqual(['--retry-failed']);

    // 3. Task Inbox scope exposes remaining task-context shorthands without duplicating quick actions
    ac.update({
      cwd: dir,
      scope: 'inbox',
      activeMode: 'orchestrator',
      activeTask: {
        code: 'P-1',
        title: 'Fix API gateway',
        status: 'verifying',
        allowedNextStatuses: ['completed', 'running', 'paused'],
      },
      inboxSelectedHandoff: {
        handoffId: 'h_1',
        taskCode: 'P-1',
        taskTitle: 'Fix API gateway',
        actions: [
          { id: 'done', label: '验收完成', kind: 'complete', recommended: true },
          { id: 'ack', label: '标记已读', kind: 'dismiss' },
        ],
      },
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['personal'],
      taskCodes: ['P-1'],
      subtaskKeys: [],
      providerIds: ['openai'],
    });
    const inboxSug = await ac.getSuggestions(['$'], 0, 1, { signal });
    const inboxNames = (inboxSug?.items ?? []).map((i) => i.value);
    expect(new Set(inboxNames).size).toBe(inboxNames.length);
    for (const cmd of EXPECTED_SHORTHANDS) {
      expect(inboxNames, `Inbox should expose $${cmd}`).toContain(cmd);
    }
    expect(inboxNames.indexOf('ack')).toBeLessThan(inboxNames.indexOf('view'));
    expect(inboxNames.indexOf('view')).toBeLessThan(inboxNames.indexOf('pause'));
  });

  it('executes all applicable current-task shorthands in Main TUI strictly on activeTask, preserves $exit/$new and rejects non-applicable subcommands', async () => {
    const dir = await makeTempDir('orc-s36-main-tui-');
    const seenPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      seenPrompts.push(req.input);
      return { text: `ok: ${req.input.slice(0, 40)}` };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('personal');
      const t1 = app.planner.createTask({
        title: '主任务一号',
        problem: 'First task',
        tier: 'medium',
      });
      const t2 = app.planner.createTask({
        title: '主任务二号',
        problem: 'Second task',
        tier: 'simple',
      });

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      // Outside task context: shorthands warn and do NOT mutate tasks
      await ctrl.handleSubmit('$archive');
      await ctrl.handleSubmit('$pause');
      await ctrl.handleSubmit('$rename 不该生效');
      expect(app.planner.getTask(t1.code).archivedAt).toBeUndefined();
      expect(app.planner.getTask(t1.code).title).toBe('主任务一号');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('requires an active task context');

      // Outside task context: ACP command `/status` is NOT shadowed
      (ctrl as unknown as { acpCommands: Array<{ name: string; description?: string }> }).acpCommands = [
        { name: '/status', description: 'ACP agent status' },
      ];
      await ctrl.handleSubmit('$status');
      expect(seenPrompts.some((p) => p.includes('/status'))).toBe(true);

      // Seed pending handoffs for both tasks after the main-session turn
      for (const t of [t1, t2]) {
        app.store.createTaskHandoff({
          domainId: domain.id,
          taskId: t.id,
          taskStatus: 'verifying',
          outcome: 'awaiting_action',
          headline: `汇报 ${t.code}`,
          summaryMarkdown: `任务 ${t.code} 待处置`,
          summarySource: 'heuristic',
        });
      }

      // Enter task context for P-1
      await ctrl.handleSubmit(`$task use ${t1.code}`);
      expect(ctrl.getActiveTask()?.code).toBe(t1.code);

      // $show displays P-1 overview
      await ctrl.handleSubmit('$show');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain(`${t1.code}: 主任务一号`);

      // $rename strictly targets activeTask even if new title starts with another task code
      await ctrl.handleSubmit(`$rename ${t2.code} 迁移方案`);
      expect(app.planner.getTask(t1.code).title).toBe(`${t2.code} 迁移方案`);
      expect(app.planner.getTask(t2.code).title).toBe('主任务二号');

      // $policy updates activeTask tier & axes
      await ctrl.handleSubmit('$policy simple plan=light verify=strict 降复杂度');
      const afterPolicy = app.planner.getTask(t1.code);
      expect(afterPolicy.policy.planMode).toBe('light');
      expect(afterPolicy.policy.verificationMode).toBe('strict');

      // $status transitions activeTask (and shadows ACP /status inside task context)
      await ctrl.handleSubmit('$status running 开始执行');
      expect(app.planner.getTask(t1.code).status).toBe('running');

      // $pause strictly pauses activeTask even if reason starts with P-2
      await ctrl.handleSubmit(`$pause ${t2.code} 依赖未就绪`);
      expect(app.planner.getTask(t1.code).status).toBe('paused');
      expect(app.planner.getTask(t2.code).status).toBe('draft');

      // $resume resumes activeTask from breakpoint with note
      await ctrl.handleSubmit('$resume :: 继续验证接口');
      await app.backgroundTasks.waitForTasks([t1.id]);
      expect(seenPrompts.some((p) => p.includes('继续验证接口'))).toBe(true);

      // $ack dismisses ONLY P-1's pending handoff, leaving P-2 untouched
      await ctrl.handleSubmit('$ack');
      const remainingHandoffs = app.handoffs.listPending('personal').map((h) => h.taskCode);
      expect(remainingHandoffs).not.toContain(t1.code);
      expect(remainingHandoffs).toContain(t2.code);

      // $complete completes P-1 (strips optional leading `::`)
      await ctrl.handleSubmit('$complete :: 单元测试全部通过');
      const completedT1 = app.planner.getTask(t1.code);
      expect(completedT1.status).toBe('completed');
      expect(completedT1.verificationSummary).toBe('单元测试全部通过');

      // Excluded subcommands inside task context must NOT act as shorthands
      const prevAuto = app.getUiPreferences().autoTrackOrchestratorTasks;
      for (const bad of ['$list', '$bg 新后台任务', '$archives', '$unarchive P-1', '$auto off', '$reply hello', '$rm', '$prune']) {
        await ctrl.handleSubmit(bad);
      }
      expect(app.getUiPreferences().autoTrackOrchestratorTasks).toBe(prevAuto);
      expect(app.planner.listTasks('personal')).toHaveLength(2);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain("Unknown command '$list'");
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain("Unknown command '$rm'");

      // $archive archives P-1 and clears focus back to Main Session
      await ctrl.handleSubmit('$archive 收尾归档');
      expect(app.planner.getTask(t1.code).archivedAt).toBeDefined();
      expect(ctrl.getActiveTask()).toBeUndefined();

      // Switch to P-2: verify $cancel strictly targets P-2, $new starts a session (not a task), and $exit quits TUI
      await ctrl.handleSubmit(`$task use ${t2.code}`);
      await ctrl.handleSubmit(`$cancel ${t1.code} 不再推进`);
      expect(app.planner.getTask(t2.code).status).toBe('cancelled');

      await ctrl.handleSubmit('$new 新主会话');
      expect(ctrl.getActiveTask()).toBeUndefined();
      expect(app.planner.listTasks('personal').map((t) => t.code)).toEqual([t2.code]);

      // Re-enter P-2 and verify $exit still stops TUI rather than acting as `$task exit`
      await ctrl.handleSubmit(`$task use ${t2.code}`);
      expect(ctrl.getActiveTask()?.code).toBe(t2.code);
      await ctrl.handleSubmit('$exit');
      expect((ctrl as unknown as { closed: boolean }).closed).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('classifies task-context shorthands cleanly during busy turns and in orc-control readonly checks', () => {
    const busyInTask = { hasActiveTask: true, acpCommandNames: new Set(['status']) };
    const busyNoTask = { hasActiveTask: false, acpCommandNames: new Set(['status']) };

    expect(classifyBusySubmission('$show', busyInTask)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$ack', busyInTask)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    for (const cmd of ['$archive', '$pause', '$resume', '$complete', '$cancel', '$rename foo', '$policy simple', '$status running']) {
      expect(classifyBusySubmission(cmd, busyInTask).kind, cmd).toBe('blocked');
    }

    // Outside task context: ACP /status queues, non-ACP shorthand blocks with task-context hint
    expect(classifyBusySubmission('$status', busyNoTask)).toEqual({ kind: 'queue' });
    const outsideArchive = classifyBusySubmission('$archive', busyNoTask);
    expect(outsideArchive.kind).toBe('blocked');
    if (outsideArchive.kind === 'blocked') {
      expect(outsideArchive.reason).toContain('active task context');
    }

    expect(isReadOnlyOrcSlashCommand('$show')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$archive')).toBe(false);
    expect(parseTaskContextResumeArgs('--retry-failed :: retry step 2')).toEqual({
      resetFailed: true,
      prompt: 'retry step 2',
    });
    expect(parseTaskContextResumeArgs('continue from here')).toEqual({
      resetFailed: false,
      prompt: 'continue from here',
    });
  });

  it('supports all current-task shorthands directly inside Ctrl+N Task Inbox without mis-targeting sibling tasks', async () => {
    const dir = await makeTempDir('orc-s36-inbox-');
    const seenPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      seenPrompts.push(req.input);
      return { text: 'resumed in inbox' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('personal');
      const t1 = app.planner.createTask({ title: '收件箱任务一', problem: 'One', tier: 'medium' });
      const t2 = app.planner.createTask({ title: '收件箱任务二', problem: 'Two', tier: 'simple' });
      const t3 = app.planner.createTask({ title: '收件箱任务三', problem: 'Three', tier: 'simple' });
      for (const t of [t1, t2, t3]) {
        app.store.createTaskHandoff({
          domainId: domain.id,
          taskId: t.id,
          taskStatus: 'verifying',
          outcome: 'awaiting_action',
          headline: `汇报 ${t.code}`,
          summaryMarkdown: `结论：${t.code} 完成汇报`,
          summarySource: 'heuristic',
        });
      }

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inbox = ctrl.getInboxOverlay()!;
      const firstCode = inbox.getSelectedHandoff()!.taskCode;
      const siblingCode = [t1.code, t2.code, t3.code].find((c) => c !== firstCode)!;

      // Autocomplete inside Inbox surfaces `$pause` and `$rename`
      for (const ch of '$pa') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      expect(stripAnsi(inbox.render(120).join('\n'))).toContain('pause');
      term.sendInput('\x1b');
      term.sendInput('\x03');

      // $rename strictly renames selected task even when starting with siblingCode
      for (const ch of `$rename ${siblingCode} 复核通过`) term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => app.planner.getTask(firstCode).title === `${siblingCode} 复核通过`);
      expect(app.planner.getTask(siblingCode).title).not.toBe(`${siblingCode} 复核通过`);

      // $show reports selected task inline
      for (const ch of '$show') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => inbox.getFeedback()?.level === 'info');
      expect(inbox.getFeedback()?.message).toContain(firstCode);

      // $policy updates selected task policy
      for (const ch of '$policy simple') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => app.planner.getTask(firstCode).tier === 'simple');

      // $status transitions selected task
      for (const ch of '$status running') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => app.planner.getTask(firstCode).status === 'running');

      // $pause pauses selected task (strictly, even with siblingCode in reason)
      for (const ch of `$pause ${siblingCode} 等待中`) term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => app.planner.getTask(firstCode).status === 'paused');
      expect(app.planner.getTask(siblingCode).status).toBe('draft');

      // $archive archives ONLY selected task even when reason starts with siblingCode
      for (const ch of `$archive ${siblingCode} 已转交`) term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => Boolean(app.store.getTaskByRef(firstCode)?.archivedAt));
      expect(app.store.getTaskByRef(siblingCode)?.archivedAt).toBeUndefined();

      // Next selected task: test $resume :: <note>
      const secondCode = inbox.getSelectedHandoff()!.taskCode;
      for (const ch of '$resume :: 补充边界用例') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => seenPrompts.some((p) => p.includes('补充边界用例')));
      const secondTask = app.planner.getTask(secondCode);
      await app.backgroundTasks.waitForTasks([secondTask.id]);

      // Remaining selected task: test $cancel <reason>
      const thirdCode = inbox.getSelectedHandoff()!.taskCode;
      for (const ch of '$cancel 重复需求') term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => app.planner.getTask(thirdCode).status === 'cancelled');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports task-context shorthands in plain REPL and guards them outside task context', async () => {
    const dir = await makeTempDir('orc-s36-repl-');
    const seenPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      seenPrompts.push(req.input);
      return { text: 'repl resumed' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('personal');
      const t1 = app.planner.createTask({ title: 'REPL 任务', problem: 'Test REPL', tier: 'medium' });
      const t2 = app.planner.createTask({ title: 'REPL 旁任务', problem: 'Other', tier: 'simple' });
      for (const t of [t1, t2]) {
        app.store.createTaskHandoff({
          domainId: domain.id,
          taskId: t.id,
          taskStatus: 'verifying',
          outcome: 'awaiting_action',
          headline: `REPL 汇报 ${t.code}`,
          summaryMarkdown: `REPL ${t.code}`,
          summarySource: 'heuristic',
        });
      }

      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      const sendLine = async (line: string, delayMs = 25) => {
        input.write(`${line}\n`);
        await new Promise((r) => setTimeout(r, delayMs));
      };

      try {
        const replPromise = startChatRepl(app, { cwd: dir, input, output });
        await new Promise((r) => setTimeout(r, 25));
        await sendLine('$archive');
        await sendLine(`$task use ${t1.code}`);
        await sendLine('$show');
        await sendLine(`$rename ${t2.code} 新名`);
        await sendLine('$policy simple');
        await sendLine('$status running');
        await sendLine('$pause 等接口');
        input.write('$resume :: 接着做\n');
        await waitFor(() => seenPrompts.some((p) => p.includes('接着做')));
        await new Promise((r) => setTimeout(r, 40));
        await sendLine('$ack');
        await sendLine('$complete :: 完成验收');
        await sendLine('$archive 归档');
        await sendLine(`$task use ${t2.code}`);
        await sendLine('$cancel 取消旁任务');
        await sendLine('$exit');
        await replPromise;
      } finally {
        process.stdout.write = origWrite;
      }

      const plainOut = stripAnsi(chunks.join(''));
      expect(plainOut).toContain('requires an active task context');
      expect(app.planner.getTask(t1.code).title).toBe(`${t2.code} 新名`);
      expect(app.planner.getTask(t2.code).title).toBe('REPL 旁任务');
      expect(app.planner.getTask(t1.code).tier).toBe('simple');
      expect(app.planner.getTask(t1.code).status).toBe('completed');
      expect(app.planner.getTask(t1.code).archivedAt).toBeDefined();
      expect(app.planner.getTask(t2.code).status).toBe('cancelled');
      expect(app.handoffs.listPending('personal').map((h) => h.taskCode)).not.toContain(t1.code);
      expect(seenPrompts.some((p) => p.includes('接着做'))).toBe(true);
      // Outside-context `$archive` MUST NOT have been sent to LLM
      expect(seenPrompts.some((p) => p.includes('$archive'))).toBe(false);
    } finally {
      await app.close();
    }
  });
});
