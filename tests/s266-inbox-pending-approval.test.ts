import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import type { PermissionRequest } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  TaskInboxOverlayComponent,
  type InboxPendingApprovalInfo,
  type TaskInboxAction,
  type TaskInboxData,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { renderInboxReplyLines } from '../src/cli/tui/inbox-summary-formatter.js';
import { getActiveLocale, setActiveLocale, type Locale } from '../src/domain/i18n.js';
import type { SessionHandoffView } from '../src/domain/types.js';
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

async function withLocale<T>(locale: Locale, fn: () => Promise<T> | T): Promise<T> {
  const prev = getActiveLocale();
  setActiveLocale(locale);
  try {
    return await fn();
  } finally {
    setActiveLocale(prev);
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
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

function makeHandoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2027-01-02T05:00:00.000Z';
  return {
    id: 'hof_s266',
    domainId: 'dom_1',
    workSessionId: 'wses_s266',
    sessionCode: 'S-266',
    sessionTitle: '清理旧 worktree 并收尾',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '等待审批执行高危命令',
    summaryMarkdown: '**结论**：已定位到待清理 worktree，等待审批后继续。',
    artifacts: [],
    quickActions: [
      { id: 'done', label: '验收完成', kind: 'complete', recommended: true },
      { id: 'open', label: '进会话', kind: 'inspect' },
      { id: 'ack', label: '标已读', kind: 'dismiss' },
      { id: 'cancel', label: '取消', kind: 'cancel' },
    ],
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 2500,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('S-266: Session Inbox pending approval display and zero-LLM quick actions', () => {
  it('hides d:验收完成 in buildQuickActionsForHandoff and resolveEffectiveQuickActions when hasPendingApproval is true', () => {
    const built = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      hasPendingApproval: true,
    });
    expect(built.some((a) => a.kind === 'complete')).toBe(false);

    const handoff = makeHandoff();
    const withoutApproval = resolveEffectiveQuickActions(handoff);
    expect(withoutApproval.some((a) => a.kind === 'complete')).toBe(true);

    const withApproval = resolveEffectiveQuickActions(handoff, { hasPendingApproval: true });
    expect(withApproval.some((a) => a.kind === 'complete')).toBe(false);
    expect(withApproval.some((a) => a.kind === 'inspect')).toBe(true);
  });

  it('renders top-pinned pending approval summary card in renderInboxReplyLines with translated danger labels and no bare i18n keys', async () => {
    const pendingApproval: InboxPendingApprovalInfo = {
      requestId: 'req_wt_force_1',
      toolName: 'bash',
      dangerCategory: 'git_destructive',
      dangerReason: 'danger.reason.gitWorktreeForceRemove',
      targetSummary: 'git worktree remove --force .worktrees/old-branch',
      taskKey: 'T-CLEANUP',
      isLive: true,
    };

    await withLocale('zh-CN', () => {
      const rendered = stripAnsi(
        renderInboxReplyLines({
          replyMarkdown: '这是后台会话的原始回复正文。',
          pendingApproval,
          width: 110,
        }).join('\n'),
      );
      expect(rendered).toContain('待审批操作');
      expect(rendered).toContain('改写 / 丢弃 Git 历史');
      expect(rendered).toContain('强制移除 Git worktree');
      expect(rendered).toContain('git worktree remove --force .worktrees/old-branch');
      expect(rendered).toContain('T-CLEANUP');
      expect(rendered).toContain('req_wt_force_1');
      expect(rendered).toContain('[y]');
      expect(rendered).toContain('[n]');
      expect(rendered).toContain('[o]');
      expect(rendered).not.toContain('danger.cat.');
      expect(rendered).not.toContain('danger.reason.');
      // Approval card must appear before the reply body
      expect(rendered.indexOf('待审批操作')).toBeLessThan(rendered.indexOf('这是后台会话的原始回复正文'));
    });

    await withLocale('en-US', () => {
      const rendered = stripAnsi(
        renderInboxReplyLines({
          replyMarkdown: 'Original reply body.',
          pendingApproval: {
            ...pendingApproval,
            dangerReason: 'danger.reason.nonExistentUnknownKey',
            isLive: false,
          },
          width: 110,
        }).join('\n'),
      );
      expect(rendered).toContain('Pending Approval');
      expect(rendered).toContain('Destructive Git');
      expect(rendered).not.toContain('danger.reason.nonExistentUnknownKey');
      expect(rendered).toContain('Not in live approval queue');
      expect(rendered).not.toContain('[y] Approve once');
    });
  });

  it('displays [等审批]/[Approval] badge, hides d:验收完成, and wires y/n/o live approval actions in TaskInboxOverlayComponent', async () => {
    const handoff1 = makeHandoff();
    const handoff2 = makeHandoff({
      id: 'hof_s267',
      workSessionId: 'wses_s267',
      sessionCode: 'S-267',
      sessionTitle: '普通待确认任务',
    });
    const liveApproval: InboxPendingApprovalInfo = {
      requestId: 'req_live_1',
      toolName: 'bash',
      dangerCategory: 'remote_publish',
      dangerReason: 'danger.reason.gitPush',
      targetSummary: 'git push origin main',
      taskKey: 'T-PUSH',
      isLive: true,
    };

    await withLocale('zh-CN', () => {
      const emitted: TaskInboxAction[] = [];
      const overlay = new TaskInboxOverlayComponent(
        {
          domainSlug: 'personal',
          handoffs: [handoff1, handoff2],
          busy: false,
          pendingApprovalByWorkSessionId: new Map([[handoff1.workSessionId, liveApproval]]),
        },
        (action) => emitted.push(action),
        () => {},
      );
      overlay.focused = true;

      const rendered = stripAnsi(overlay.render(120).join('\n'));
      expect(rendered).toContain('[等审批]');
      expect(rendered).toContain('y:批准');
      expect(rendered).toContain('n:拒绝');
      expect(rendered).toContain('o:审批卡');
      expect(rendered).not.toContain('d:验收完成');

      // Shift+Tab into Actions bar -> y:批准 is focused -> Enter arms confirm -> Enter emits approve_pending
      overlay.handleInput('\x1b[Z');
      expect(overlay.getFocusedSystemActionKind()).toBe('approve_pending');
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('approve_pending');
      expect(emitted).toHaveLength(0);
      overlay.handleInput('\r');
      expect(emitted).toEqual([
        {
          type: 'approve_pending',
          handoffId: 'hof_s266',
          sessionCode: 'S-266',
          workSessionId: 'wses_s266',
          requestId: 'req_live_1',
        },
      ]);

      // Press n -> Enter -> Enter emits deny_pending
      emitted.length = 0;
      overlay.handleInput('n');
      expect(overlay.getFocusedSystemActionKind()).toBe('deny_pending');
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('deny_pending');
      overlay.handleInput('\r');
      expect(emitted).toEqual([
        {
          type: 'deny_pending',
          handoffId: 'hof_s266',
          sessionCode: 'S-266',
          workSessionId: 'wses_s266',
          requestId: 'req_live_1',
        },
      ]);

      // Press o -> Enter immediately emits open_approval_card without extra confirm
      emitted.length = 0;
      overlay.handleInput('o');
      expect(overlay.getFocusedSystemActionKind()).toBe('open_approval_card');
      overlay.handleInput('\r');
      expect(emitted).toEqual([
        {
          type: 'open_approval_card',
          handoffId: 'hof_s266',
          sessionCode: 'S-266',
          workSessionId: 'wses_s266',
          requestId: 'req_live_1',
        },
      ]);

      // Pressing d does NOT select or execute complete_session
      emitted.length = 0;
      overlay.handleInput('d');
      expect(overlay.getFocusedQuickAction()?.kind).not.toBe('complete');

      // Updating data to remove pendingApproval invalidates summary cache and restores d:验收完成
      overlay.updateData({
        domainSlug: 'personal',
        handoffs: [handoff1, handoff2],
        busy: false,
        pendingApprovalByWorkSessionId: new Map(),
      });
      const renderedAfter = stripAnsi(overlay.render(120).join('\n'));
      expect(renderedAfter).not.toContain('[等审批]');
      expect(renderedAfter).not.toContain('y:批准');
      expect(renderedAfter).toContain('d:验收完成');
    });

    await withLocale('en-US', () => {
      const overlay = new TaskInboxOverlayComponent(
        {
          domainSlug: 'personal',
          handoffs: [handoff1],
          busy: false,
          pendingApprovalByWorkSessionId: new Map([[handoff1.workSessionId, liveApproval]]),
        },
        () => {},
        () => {},
      );
      overlay.focused = true;
      const renderedEn = stripAnsi(overlay.render(120).join('\n'));
      expect(renderedEn).toContain('[Approval]');
      expect(renderedEn).toContain('y:Approve');
      expect(renderedEn).toContain('n:Deny');
      expect(renderedEn).toContain('o:Card');
    });
  });

  it('collects live & read-only pending approvals in OrcTuiController.buildInboxData, sync-refreshes open Inbox, settles allow_once/deny, handles expired safely, and opens native ApprovalCard', async () => {
    const dir = await makeTempDir('orc-s266-inbox-approval-');
    const bridge = new FakeBridge(async () => ({ text: 'ok' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;

    try {
      seedProvider(app);
      const domain = app.domains.resolve();
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Inbox approval E2E',
        goal: 'Test runtime approval settlement from Inbox',
        cwd: dir,
      });
      app.workSessions.transitionWorkSession(ws.id, 'waiting', {
        actor: 'system',
        reason: 'Waiting for confirmation',
      });
      const handoff = app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: ws.id,
        sessionCode: ws.code,
        sessionTitle: ws.title,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '等待审批',
        summaryMarkdown: '**结论**：等待高危操作审批。',
        artifacts: [],
        quickActions: [{ id: 'done', label: '验收完成', kind: 'complete' }],
        summarySource: 'heuristic',
        deliveryState: 'pending',
        durationMs: 1000,
      });

      // Proposal task in waiting_approval must NOT be treated as user approval
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'PROP-1',
        title: 'Proposed task',
        taskKind: 'proposal',
        status: 'waiting_approval',
      });

      const terminal = new MemoryTerminal();
      ctrl = new OrcTuiController(app, { domainSlug: domain.slug, terminal });
      void ctrl.run();

      const internal = ctrl as unknown as {
        buildInboxData(): TaskInboxData;
        openTaskInboxOverlay(): void;
        handleInboxAction(action: TaskInboxAction): void;
        createPermissionPrompt(source?: {
          workSessionId?: string;
          sessionCode?: string;
          sessionTitle?: string;
        }): (
          request: PermissionRequest,
          inferredKind: string,
          meta?: { timeoutMs?: number; expiresAtMs?: number; signal?: AbortSignal },
        ) => Promise<string>;
        activeInboxOverlay?: TaskInboxOverlayComponent;
        activeApprovalOverlay?: unknown;
        activeOverlay?: unknown;
        activeApprovalEntry?: { request: PermissionRequest };
        approvalQueue: Array<{ request: PermissionRequest }>;
      };

      // Proposal-only waiting_approval does NOT populate pendingApprovalByWorkSessionId
      expect(internal.buildInboxData().pendingApprovalByWorkSessionId?.get(ws.id)).toBeUndefined();

      // Real non-proposal waiting_approval task populates read-only summary (isLive: false)
      const waitingTask = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'T-DANGER',
        title: 'Remove stale worktree',
        taskKind: 'task',
        status: 'waiting_approval',
      });
      const readonlyInfo = internal.buildInboxData().pendingApprovalByWorkSessionId?.get(ws.id);
      expect(readonlyInfo).toBeDefined();
      expect(readonlyInfo?.isLive).toBe(false);
      expect(readonlyInfo?.taskKey).toBe('T-DANGER');

      // Open Inbox overlay BEFORE enqueueing live approval
      internal.openTaskInboxOverlay();
      expect(internal.activeInboxOverlay).toBeDefined();

      // Enqueue a live DangerGuard approval while Inbox is open -> sync-refreshes Inbox with isLive: true
      const promptForWs = internal.createPermissionPrompt({
        workSessionId: ws.id,
        sessionCode: ws.code,
        sessionTitle: ws.title,
      });
      const req1: PermissionRequest = {
        requestId: 'req_git_push_1',
        toolName: 'bash',
        title: 'Run shell command',
        input: { command: 'git push origin main' },
      };
      const decision1Promise = promptForWs(req1, 'danger:remote_publish');

      const liveInfo = internal.buildInboxData().pendingApprovalByWorkSessionId?.get(ws.id);
      expect(liveInfo?.isLive).toBe(true);
      expect(liveInfo?.requestId).toBe('req_git_push_1');
      expect(liveInfo?.dangerCategory).toBe('remote_publish');
      expect(liveInfo?.dangerReason).toBe('danger.reason.gitPush');
      expect(liveInfo?.taskKey).toBe('T-DANGER');
      expect(stripAnsi(internal.activeInboxOverlay!.render(120).join('\n'))).toMatch(
        /y:(?:批准|Approve)/u,
      );

      // Settle via approve_pending -> resolves with allow_once, clears queue, refreshes Inbox
      internal.handleInboxAction({
        type: 'approve_pending',
        handoffId: handoff.id,
        sessionCode: ws.code,
        workSessionId: ws.id,
        requestId: 'req_git_push_1',
      });
      await expect(decision1Promise).resolves.toBe('allow_once');
      expect(internal.approvalQueue).toHaveLength(0);
      expect(internal.activeApprovalEntry).toBeUndefined();
      expect(internal.activeInboxOverlay?.getFeedback()?.level).toBe('ok');

      // Repeating approve_pending on already-settled request safely warns without crashing
      internal.handleInboxAction({
        type: 'approve_pending',
        handoffId: handoff.id,
        sessionCode: ws.code,
        workSessionId: ws.id,
        requestId: 'req_git_push_1',
      });
      expect(internal.activeInboxOverlay?.getFeedback()?.level).toBe('warn');

      // Enqueue a second live approval and deny via deny_pending
      const req2: PermissionRequest = {
        requestId: 'req_rm_rf_2',
        toolName: 'bash',
        title: 'Run shell command',
        input: { command: 'rm -rf ./tmp-dir' },
      };
      const decision2Promise = promptForWs(req2, 'danger:fs_destructive');
      internal.handleInboxAction({
        type: 'deny_pending',
        handoffId: handoff.id,
        sessionCode: ws.code,
        workSessionId: ws.id,
        requestId: 'req_rm_rf_2',
      });
      await expect(decision2Promise).resolves.toBe('deny');

      // Enqueue two approvals (other first, target second) and trigger open_approval_card for target
      app.store.updateSessionTask(waitingTask.id, { status: 'done' });
      const promptForOther = internal.createPermissionPrompt({
        workSessionId: 'wses_other',
        sessionCode: 'S-999',
      });
      const reqOther: PermissionRequest = {
        requestId: 'req_other_3',
        toolName: 'bash',
        title: 'Other command',
        input: { command: 'git push origin other' },
      };
      const reqTarget: PermissionRequest = {
        requestId: 'req_target_4',
        toolName: 'bash',
        title: 'Target command',
        input: { command: 'git worktree remove --force .worktrees/old' },
      };
      const pOther = promptForOther(reqOther, 'danger:remote_publish');
      const pTarget = promptForWs(reqTarget, 'danger:git_destructive');

      internal.handleInboxAction({
        type: 'open_approval_card',
        handoffId: handoff.id,
        sessionCode: ws.code,
        workSessionId: ws.id,
        requestId: 'req_target_4',
      });

      // Inbox closed and native ApprovalCard opened specifically for req_target_4
      expect(internal.activeInboxOverlay).toBeUndefined();
      expect(internal.activeApprovalOverlay).toBeDefined();
      expect(internal.activeOverlay).toBe(internal.activeApprovalOverlay);
      expect(internal.activeApprovalEntry?.request.requestId).toBe('req_target_4');

      // Clean up pending promises
      ctrl.stop();
      await Promise.allSettled([pOther, pTarget]);
      ctrl = undefined;
    } finally {
      ctrl?.stop();
      app.close();
    }
  });
});
