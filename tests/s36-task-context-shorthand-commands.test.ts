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
  SESSION_CONTEXT_SHORTHAND_COMMANDS,
  parseSessionContextResumeArgs,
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

const EXCLUDED_SESSION_SUBCOMMANDS = [
  'list',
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

describe('Slice 36: WorkSession-Context Shorthand Commands ($<command> without $session)', () => {
  it('surfaces session-context shorthands in $ autocomplete only inside work session context or Inbox, keeps non-applicable subcommands excluded, preserves ACP commands outside session context, and completes arguments', async () => {
    const dir = await makeTempDir('orc-s36-autocomplete-');
    const signal = new AbortController().signal;

    // 1. Outside work session context (Main deck without activeWorkSession)
    const ac = new OrcAutocompleteProvider({
      cwd: dir,
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: [
        { name: '/status', description: 'ACP agent status' },
        { name: '/resume', description: 'ACP agent resume' },
      ],
      domainSlugs: ['default'],
      sessionCodes: ['S-1'],
      taskKeys: [],
      providerIds: ['openai'],
    });

    const outsideSug = await ac.getSuggestions(['$'], 0, 1, { signal });
    const outsideItems = outsideSug?.items ?? [];
    const outsideNames = outsideItems.map((i) => i.value);
    for (const cmd of ['archive', 'pause', 'complete', 'cancel', 'rename', 'show', 'policy', 'ack']) {
      expect(outsideNames, `outside session context should not expose $${cmd}`).not.toContain(cmd);
    }
    for (const excluded of EXCLUDED_SESSION_SUBCOMMANDS) {
      expect(outsideNames, `excluded subcommand $${excluded} must never appear top-level`).not.toContain(
        excluded,
      );
    }
    // ACP commands with matching names remain accessible outside session context
    const acpStatusOutside = outsideItems.find((i) => i.value === 'status');
    expect(acpStatusOutside?.description).toContain('[ACP]');
    expect(await ac.getSuggestions(['$policy '], 0, '$policy '.length, { signal })).toBeNull();
    expect(await ac.getSuggestions(['$status '], 0, '$status '.length, { signal })).toBeNull();
    expect(await ac.getSuggestions(['$resume '], 0, '$resume '.length, { signal })).toBeNull();

    // 2. Inside work session context (activeWorkSession set)
    ac.update({
      cwd: dir,
      activeMode: 'work_session',
      activeWorkSession: {
        code: 'S-1',
        title: 'Fix API gateway',
        status: 'active',
        allowedNextStatuses: ['waiting', 'paused', 'cancelled'],
      },
      promptTemplates: [],
      acpCommands: [{ name: '/status', description: 'ACP agent status' }],
      domainSlugs: ['default'],
      sessionCodes: ['S-1'],
      taskKeys: [],
      providerIds: ['openai'],
    });

    const insideSug = await ac.getSuggestions(['$'], 0, 1, { signal });
    const insideItems = insideSug?.items ?? [];
    const insideNames = insideItems.map((i) => i.value);
    expect(SESSION_CONTEXT_SHORTHAND_COMMANDS.map((c) => c.name)).toEqual([...EXPECTED_SHORTHANDS]);
    for (const cmd of EXPECTED_SHORTHANDS) {
      const entry = insideItems.find((i) => i.value === cmd);
      expect(entry, `inside session context should expose $${cmd}`).toBeDefined();
      expect(entry!.description).toContain('[Session S-1]');
    }
    // Session-context shorthands appear pinned at top before general commands
    expect(insideNames.indexOf('board')).toBeGreaterThan(0);
    expect(insideNames.indexOf('archive')).toBeLessThan(insideNames.indexOf('board'));
    for (const excluded of EXCLUDED_SESSION_SUBCOMMANDS) {
      expect(insideNames).not.toContain(excluded);
    }

    // Argument completions inside work session context
    const policyArg1 = await ac.getSuggestions(['$policy '], 0, '$policy '.length, { signal });
    expect((policyArg1?.items ?? []).map((i) => i.value)).toContain('style=sage');
    expect((policyArg1?.items ?? []).map((i) => i.value)).toContain('gate=plan_approval');

    const policyArg2 = await ac.getSuggestions(['$policy style=sage '], 0, '$policy style=sage '.length, {
      signal,
    });
    const policyArg2Values = (policyArg2?.items ?? []).map((i) => i.value);
    expect(policyArg2Values).toContain('style=sage gate=none');
    expect(policyArg2Values.some((v) => v.includes('style=orchestrator'))).toBe(false);

    const statusArg = await ac.getSuggestions(['$status '], 0, '$status '.length, { signal });
    expect((statusArg?.items ?? []).map((i) => i.value)).toEqual([
      'waiting',
      'paused',
      'cancelled',
    ]);
    expect(await ac.getSuggestions(['$status waiting '], 0, '$status waiting '.length, { signal })).toBeNull();

    const resumeArg = await ac.getSuggestions(['$resume '], 0, '$resume '.length, { signal });
    expect((resumeArg?.items ?? []).map((i) => i.value)).toEqual(['--retry-failed']);

    // 3. Session Inbox scope exposes remaining session-context shorthands without duplicating quick actions
    ac.update({
      cwd: dir,
      scope: 'inbox',
      activeMode: 'main',
      activeWorkSession: {
        code: 'S-1',
        title: 'Fix API gateway',
        status: 'waiting',
        allowedNextStatuses: ['done', 'active', 'paused'],
      },
      inboxSelectedHandoff: {
        handoffId: 'h_1',
        sessionCode: 'S-1',
        sessionTitle: 'Fix API gateway',
        actions: [
          { id: 'done', label: '验收完成', kind: 'complete', recommended: true },
          { id: 'ack', label: '标记已读', kind: 'dismiss' },
        ],
      },
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['default'],
      sessionCodes: ['S-1'],
      taskKeys: [],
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

  it('executes all applicable current-session shorthands in Main TUI strictly on activeWorkSession, preserves $exit/$new and rejects non-applicable subcommands', async () => {
    const dir = await makeTempDir('orc-s36-main-tui-');
    const seenPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      seenPrompts.push(req.input);
      return { text: `ok: ${req.input.slice(0, 40)}` };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('default');
      const s1 = app.workSessions.createWorkSession({
        title: '主任务一号',
        goal: 'First session',
        style: 'sage',
      });
      const s2 = app.workSessions.createWorkSession({
        title: '主任务二号',
        goal: 'Second session',
        style: 'orchestrator',
      });

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      // Outside work session context: shorthands warn and do NOT mutate sessions
      await ctrl.handleSubmit('$archive');
      await ctrl.handleSubmit('$pause');
      await ctrl.handleSubmit('$rename 不该生效');
      expect(app.workSessions.getWorkSession(s1.code).archivedAt).toBeUndefined();
      expect(app.workSessions.getWorkSession(s1.code).title).toBe('主任务一号');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('requires an active work session context');

      // Outside work session context: ACP command `/status` is NOT shadowed
      (ctrl as unknown as { acpCommands: Array<{ name: string; description?: string }> }).acpCommands = [
        { name: '/status', description: 'ACP agent status' },
      ];
      await ctrl.handleSubmit('$status');
      expect(seenPrompts.some((p) => p.includes('/status'))).toBe(true);

      // Seed pending handoffs for both work sessions after the main-session turn
      for (const s of [s1, s2]) {
        app.store.createSessionHandoff({
          domainId: domain.id,
          workSessionId: s.id,
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
          headline: `汇报 ${s.code}`,
          summaryMarkdown: `会话 ${s.code} 待处置`,
          summarySource: 'heuristic',
        });
      }

      // Enter work session context for S-1
      await ctrl.handleSubmit(`$session use ${s1.code}`);
      expect(ctrl.getActiveWorkSession()?.code).toBe(s1.code);

      // $show displays S-1 overview
      await ctrl.handleSubmit('$show');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain(`${s1.code}: 主任务一号`);

      // $rename strictly targets activeWorkSession even if new title starts with another session code
      await ctrl.handleSubmit(`$rename ${s2.code} 迁移方案`);
      expect(app.workSessions.getWorkSession(s1.code).title).toBe(`${s2.code} 迁移方案`);
      expect(app.workSessions.getWorkSession(s2.code).title).toBe('主任务二号');

      // $policy updates activeWorkSession style & verification axes
      await ctrl.handleSubmit('$policy style=orchestrator verify=strict 降复杂度');
      const afterPolicy = app.workSessions.getWorkSession(s1.code);
      expect(afterPolicy.policy.style).toBe('orchestrator');
      expect(afterPolicy.policy.verificationMode).toBe('strict');

      // $status transitions activeWorkSession (and shadows ACP /status inside session context)
      await ctrl.handleSubmit('$status waiting 等待验证');
      expect(app.workSessions.getWorkSession(s1.code).status).toBe('waiting');

      // $pause strictly pauses activeWorkSession even if reason starts with S-2
      await ctrl.handleSubmit(`$pause ${s2.code} 依赖未就绪`);
      expect(app.workSessions.getWorkSession(s1.code).status).toBe('paused');
      expect(app.workSessions.getWorkSession(s2.code).status).toBe('active');

      // $resume resumes activeWorkSession from breakpoint with note
      await ctrl.handleSubmit('$resume :: 继续验证接口');
      await app.workSessionRunner.waitForSessions([s1.id]);
      expect(seenPrompts.some((p) => p.includes('继续验证接口'))).toBe(true);

      // $ack dismisses ONLY S-1's pending handoff, leaving S-2 untouched
      await ctrl.handleSubmit('$ack');
      const remainingHandoffs = app.handoffs.listPending('default').map((h) => h.sessionCode);
      expect(remainingHandoffs).not.toContain(s1.code);
      expect(remainingHandoffs).toContain(s2.code);

      // $complete completes S-1 (strips optional leading `::`)
      await ctrl.handleSubmit('$complete :: 单元测试全部通过');
      const completedS1 = app.workSessions.getWorkSession(s1.code);
      expect(completedS1.status).toBe('done');
      expect(completedS1.verificationSummary).toBe('单元测试全部通过');

      // Excluded subcommands inside session context must NOT act as shorthands
      for (const bad of ['$list', '$archives', '$unarchive S-1', '$auto off', '$reply hello', '$rm', '$prune']) {
        await ctrl.handleSubmit(bad);
      }
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(2);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain("Unknown command '$list'");
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain("Unknown command '$rm'");

      // $archive opens confirmation dialog, then confirming archives S-1 and clears focus back to Main Session
      await ctrl.handleSubmit('$archive 收尾归档');
      expect(ctrl.isArchiveConfirmOpen()).toBe(true);
      expect(app.workSessions.getWorkSession(s1.code).archivedAt).toBeUndefined();
      term.sendInput('y');
      expect(app.workSessions.getWorkSession(s1.code).archivedAt).toBeDefined();
      expect(ctrl.getActiveWorkSession()).toBeUndefined();

      // Switch to S-2: verify $cancel strictly targets S-2, $new starts a fresh Main session (not a WorkSession), and $exit quits TUI
      await ctrl.handleSubmit(`$session use ${s2.code}`);
      await ctrl.handleSubmit(`$cancel ${s1.code} 不再推进`);
      expect(app.workSessions.getWorkSession(s2.code).status).toBe('cancelled');

      await ctrl.handleSubmit('$new 新主会话');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(app.workSessions.listWorkSessions('default').map((s) => s.code)).toEqual([s2.code]);

      // Re-enter S-2 and verify $exit still stops TUI rather than acting as `$session exit`
      await ctrl.handleSubmit(`$session use ${s2.code}`);
      expect(ctrl.getActiveWorkSession()?.code).toBe(s2.code);
      await ctrl.handleSubmit('$exit');
      expect((ctrl as unknown as { closed: boolean }).closed).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('classifies session-context shorthands cleanly during busy turns and in orc-control readonly checks', () => {
    const busyInSession = { hasActiveWorkSession: true, acpCommandNames: new Set(['status']) };
    const busyNoSession = { hasActiveWorkSession: false, acpCommandNames: new Set(['status']) };

    expect(classifyBusySubmission('$show', busyInSession)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$ack', busyInSession)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    for (const cmd of ['$archive', '$pause', '$resume', '$complete', '$cancel', '$rename foo', '$policy style=sage', '$status waiting']) {
      expect(classifyBusySubmission(cmd, busyInSession).kind, cmd).toBe('blocked');
    }

    // Outside work session context: ACP /status queues, non-ACP shorthand blocks with session-context hint
    expect(classifyBusySubmission('$status', busyNoSession)).toEqual({ kind: 'queue' });
    const outsideArchive = classifyBusySubmission('$archive', busyNoSession);
    expect(outsideArchive.kind).toBe('blocked');
    if (outsideArchive.kind === 'blocked') {
      expect(outsideArchive.reason).toContain('active work session context');
    }

    expect(isReadOnlyOrcSlashCommand('$show')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$archive')).toBe(false);
    expect(parseSessionContextResumeArgs('--retry-failed :: retry step 2')).toEqual({
      resetFailed: true,
      prompt: 'retry step 2',
    });
    expect(parseSessionContextResumeArgs('continue from here')).toEqual({
      resetFailed: false,
      prompt: 'continue from here',
    });
  });

  it('supports all current-session shorthands directly inside Ctrl+N Session Inbox without mis-targeting sibling sessions', async () => {
    const dir = await makeTempDir('orc-s36-inbox-');
    const seenPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      seenPrompts.push(req.input);
      return { text: 'resumed in inbox' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('default');
      const s1 = app.workSessions.createWorkSession({ title: '收件箱任务一', goal: 'One', style: 'sage' });
      const s2 = app.workSessions.createWorkSession({ title: '收件箱任务二', goal: 'Two', style: 'sage' });
      const s3 = app.workSessions.createWorkSession({ title: '收件箱任务三', goal: 'Three', style: 'sage' });
      for (const s of [s1, s2, s3]) {
        app.store.createSessionHandoff({
          domainId: domain.id,
          workSessionId: s.id,
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
          headline: `汇报 ${s.code}`,
          summaryMarkdown: `结论：${s.code} 完成汇报`,
          summarySource: 'heuristic',
        });
      }

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });
      void ctrl.run();

      term.sendInput('\x0e');
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      const inbox = ctrl.getInboxOverlay()!;
      const firstCode = inbox.getSelectedHandoff()!.sessionCode;
      const siblingCode = [s1.code, s2.code, s3.code].find((c) => c !== firstCode)!;

      // Autocomplete inside Inbox surfaces `$pause` and `$rename`
      for (const ch of '$pa') term.sendInput(ch);
      await waitFor(() => inbox.getComposerEditor().isShowingAutocomplete());
      expect(stripAnsi(inbox.render(120).join('\n'))).toContain('pause');
      term.sendInput('\x1b');
      term.sendInput('\x03');

      // $rename strictly renames selected session even when starting with siblingCode
      for (const ch of `$rename ${siblingCode} 复核通过`) term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => app.workSessions.getWorkSession(firstCode).title === `${siblingCode} 复核通过`);
      expect(app.workSessions.getWorkSession(siblingCode).title).not.toBe(`${siblingCode} 复核通过`);

      // $show reports selected session inline
      for (const ch of '$show') term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => inbox.getFeedback()?.level === 'info');
      expect(inbox.getFeedback()?.message).toContain(firstCode);

      // $policy updates selected session policy
      for (const ch of '$policy style=orchestrator') term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => app.workSessions.getWorkSession(firstCode).policy.style === 'orchestrator');

      // $status transitions selected session
      for (const ch of '$status waiting') term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => app.workSessions.getWorkSession(firstCode).status === 'waiting');

      // $pause pauses selected session (strictly, even with siblingCode in reason)
      for (const ch of `$pause ${siblingCode} 等待中`) term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('run_command');
      term.sendInput('\r');
      await waitFor(() => app.workSessions.getWorkSession(firstCode).status === 'paused');
      expect(app.workSessions.getWorkSession(siblingCode).status).toBe('active');

      // $archive confirms and archives ONLY selected session even when reason starts with siblingCode
      for (const ch of `$archive ${siblingCode} 已转交`) term.sendInput(ch);
      term.sendInput('\r');
      await waitFor(() => inbox.getPendingArchiveConfirm()?.sessionCode === firstCode);
      term.sendInput('y');
      await waitFor(() => Boolean(app.store.getWorkSessionByRef(firstCode)?.archivedAt));
      expect(app.store.getWorkSessionByRef(siblingCode)?.archivedAt).toBeUndefined();

      // Next selected session: test $resume :: <note>
      const secondCode = inbox.getSelectedHandoff()!.sessionCode;
      for (const ch of '$resume :: 补充边界用例') term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('resume_session');
      term.sendInput('\r');
      await waitFor(() => seenPrompts.some((p) => p.includes('补充边界用例')));
      const secondSession = app.workSessions.getWorkSession(secondCode);
      await app.workSessionRunner.waitForSessions([secondSession.id]);

      // Remaining selected session: test $cancel <reason>
      const thirdCode = inbox.getSelectedHandoff()!.sessionCode;
      for (const ch of '$cancel 重复需求') term.sendInput(ch);
      term.sendInput('\r');
      expect(inbox.getPendingSubmitConfirm()?.actionType).toBe('cancel_session');
      term.sendInput('\r');
      await waitFor(() => app.workSessions.getWorkSession(thirdCode).status === 'cancelled');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports session-context shorthands in plain REPL and guards them outside session context', async () => {
    const dir = await makeTempDir('orc-s36-repl-');
    const seenPrompts: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      seenPrompts.push(req.input);
      return { text: 'repl resumed' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('default');
      const s1 = app.workSessions.createWorkSession({ title: 'REPL 任务', goal: 'Test REPL', style: 'sage' });
      const s2 = app.workSessions.createWorkSession({ title: 'REPL 旁任务', goal: 'Other', style: 'sage' });
      for (const s of [s1, s2]) {
        app.store.createSessionHandoff({
          domainId: domain.id,
          workSessionId: s.id,
          workSessionStatus: 'waiting',
          outcome: 'awaiting_action',
          headline: `REPL 汇报 ${s.code}`,
          summaryMarkdown: `REPL ${s.code}`,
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
        await sendLine(`$session use ${s1.code}`);
        await sendLine('$show');
        await sendLine(`$rename ${s2.code} 新名`);
        await sendLine('$policy style=orchestrator');
        await sendLine('$status waiting');
        await sendLine('$pause 等接口');
        input.write('$resume :: 接着做\n');
        await waitFor(() => seenPrompts.some((p) => p.includes('接着做')));
        await new Promise((r) => setTimeout(r, 40));
        await sendLine('$ack');
        await sendLine('$complete :: 完成验收');
        await sendLine('$archive 归档');
        await sendLine('y');
        await sendLine(`$session use ${s2.code}`);
        await sendLine('$cancel 取消旁任务');
        await sendLine('$exit');
        await replPromise;
      } finally {
        process.stdout.write = origWrite;
      }

      const plainOut = stripAnsi(chunks.join(''));
      expect(plainOut).toContain('requires an active work session context');
      expect(app.workSessions.getWorkSession(s1.code).title).toBe(`${s2.code} 新名`);
      expect(app.workSessions.getWorkSession(s2.code).title).toBe('REPL 旁任务');
      expect(app.workSessions.getWorkSession(s1.code).policy.style).toBe('orchestrator');
      expect(app.workSessions.getWorkSession(s1.code).status).toBe('done');
      expect(app.workSessions.getWorkSession(s1.code).archivedAt).toBeDefined();
      expect(app.workSessions.getWorkSession(s2.code).status).toBe('cancelled');
      expect(app.handoffs.listPending('default').map((h) => h.sessionCode)).not.toContain(s1.code);
      expect(seenPrompts.some((p) => p.includes('接着做'))).toBe(true);
      // Outside-context `$archive` MUST NOT have been sent to LLM
      expect(seenPrompts.some((p) => p.includes('$archive'))).toBe(false);
    } finally {
      await app.close();
    }
  });
});
