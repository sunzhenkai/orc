import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrcApp } from '../src/app/orc-app.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import type { SessionHandoffView } from '../src/domain/types.js';

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

function makeHandoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2026-12-31T04:50:00.000Z';
  return {
    id: 'hof_s205',
    domainId: 'dom_1',
    workSessionId: 'wses_s205',
    sessionCode: 'S-205',
    sessionTitle: '推进 DemoApp #376 评审整改与验收',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: '待确认收口',
    summaryMarkdown: '**结论**：整改已完成，可验收完成。',
    artifacts: [],
    quickActions: [],
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 1200,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeOverlay(handoff: SessionHandoffView): {
  readonly overlay: TaskInboxOverlayComponent;
  readonly emitted: TaskInboxAction[];
} {
  const emitted: TaskInboxAction[] = [];
  const overlay = new TaskInboxOverlayComponent(
    { domainSlug: 'personal', handoffs: [handoff], busy: false },
    (action) => emitted.push(action),
    () => {},
  );
  overlay.focused = true;
  return { overlay, emitted };
}

describe('Inbox System Actions separation, composer exact label match, and orphan run recovery', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders inferred dispositions and System Actions on separate rows and hides inferred row when empty', () => {
    const withSuggestions = makeHandoff({
      quickActions: [
        { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一' },
        { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'dismiss', label: '标已读', kind: 'dismiss' },
      ],
    });
    const renderedBoth = stripAnsi(makeOverlay(withSuggestions).overlay.render(120).join('\n'));
    const linesBoth = renderedBoth.split('\n');
    const suggestionLine = linesBoth.find((l) => l.includes('1:方案一'));
    const systemLine = linesBoth.find((l) => l.includes('d:验收完成'));
    expect(suggestionLine).toBeDefined();
    expect(systemLine).toBeDefined();
    expect(suggestionLine).not.toBe(systemLine);
    expect(suggestionLine).not.toContain('d:验收完成');
    expect(systemLine).not.toContain('1:方案一');

    // System-only handoff (no inferred replies): only System Actions row is rendered; Shift+Tab -> Enter runs d:验收完成 directly
    const systemOnly = makeHandoff({
      quickActions: [
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'dismiss', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    });
    const { overlay, emitted } = makeOverlay(systemOnly);
    const renderedSysOnly = stripAnsi(overlay.render(120).join('\n'));
    expect(renderedSysOnly).toContain('d:验收完成');
    expect(renderedSysOnly).not.toContain('Custom input');
    expect(renderedSysOnly).not.toContain('自定义输入');

    overlay.handleInput('\x1b[Z'); // Shift+Tab -> focuses d:验收完成
    expect(overlay.getFocusedQuickAction()?.kind).toBe('complete');
    overlay.handleInput('\r');
    expect(overlay.getFeedback()).toBeUndefined();
    expect(emitted).toEqual([
      { type: 'complete_session', handoffId: 'hof_s205', sessionCode: 'S-205' },
    ]);
  });

  it('triggers System Action directly when typing exact label (验收完成) or $验收完成 in composer, while keeping longer sentences as replies', () => {
    const handoff = makeHandoff({
      quickActions: [
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'dismiss', label: '标已读', kind: 'dismiss' },
      ],
    });
    const { overlay, emitted } = makeOverlay(handoff);

    // 1. Exact label in composer -> complete_session (not reply_session!)
    overlay.handleInput('验收完成');
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      { type: 'complete_session', handoffId: 'hof_s205', sessionCode: 'S-205' },
    ]);

    // 2. $验收完成 -> complete_session
    emitted.length = 0;
    overlay.handleInput('$验收完成');
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      { type: 'complete_session', handoffId: 'hof_s205', sessionCode: 'S-205' },
    ]);

    // 3. Longer sentence containing 验收完成 -> still sent as normal reply_session
    emitted.length = 0;
    overlay.handleInput('验收完成前先补个单测');
    overlay.handleInput('\r');
    expect(emitted).toEqual([
      {
        type: 'reply_session',
        handoffId: 'hof_s205',
        sessionCode: 'S-205',
        prompt: '验收完成前先补个单测',
      },
    ]);
  });

  it('reclaims orphaned running rows in runs table for waiting WorkSessions on recoverStaleRuns() and unblocks session_complete gate', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-orphan-run-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'orc.db');
    const app = new OrcApp({ dbPath, cwd: dir, recoverOnStart: false });
    try {
      const domain = app.domains.resolve();
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'S-205 orphan run recovery test',
        goal: 'Verify stale running worker runs are reclaimed',
        cwd: dir,
      });
      const workerSession = app.store.createSession({
        domainId: domain.id,
        kind: 'task_worker',
        title: 'worker-T13',
        agentRef: 'native:mock',
        cwd: dir,
      });
      const task = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'T13-MERGE-MAIN',
        title: 'Merge main',
        status: 'done',
      });
      app.store.updateSessionTask(task.id, {
        workerSessionId: workerSession.id,
        status: 'done',
      });
      // Simulate a crashed process leaving a `runs` record stuck in `running` while the WorkSession is already `waiting`
      const orphanRun = app.store.createRun({
        sessionId: workerSession.id,
        workSessionId: ws.id,
        sessionTaskId: task.id,
        harnessKind: 'native',
        agentRef: 'native:mock',
        status: 'running',
      });
      app.workSessions.transitionWorkSession(ws.id, 'waiting', {
        actor: 'system',
        reason: 'Waiting for user confirmation',
      });

      // Before recovery: verification gate is blocked by the orphaned running worker run
      const gateBefore = app.workSessions.evaluateVerificationGate(ws.id, {
        targetKind: 'session_complete',
      });
      expect(gateBefore.allowed).toBe(false);
      expect(gateBefore.blockers.some((b) => b.kind === 'active_worker_run')).toBe(true);

      // Recovery reclaims orphaned run even though ws.status === 'waiting'
      const recovered = app.recoverStaleRuns();
      expect(recovered.recoveredRunCount).toBe(1);
      const runAfter = app.store.listRunsBySession(workerSession.id, 5).find((r) => r.id === orphanRun.id);
      expect(runAfter?.status).toBe('cancelled');
      expect(runAfter?.finishedAt).toBeTruthy();

      // After recovery: verification gate passes cleanly
      const gateAfter = app.workSessions.evaluateVerificationGate(ws.id, {
        targetKind: 'session_complete',
      });
      expect(gateAfter.allowed).toBe(true);
    } finally {
      app.close();
    }
  });

  it('does not fail session_complete with Workspace snapshot proof incomplete when cleaned-up worktree directory no longer exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-deleted-wt-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'orc.db');
    const deletedWtPath = path.join(dir, 'already-removed-worktree');
    const app = new OrcApp({ dbPath, cwd: dir, recoverOnStart: false });
    try {
      const domain = app.domains.resolve();
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Cleaned worktree completion test',
        goal: 'Verify cleaned-up worktree directory does not block completion',
        cwd: deletedWtPath,
      });
      app.workSessions.transitionWorkSession(ws.id, 'waiting', {
        actor: 'system',
        reason: 'Ready for acceptance',
      });

      const gate = app.workSessions.evaluateVerificationGate(ws.id, {
        targetKind: 'session_complete',
      });
      expect(gate.allowed).toBe(true);
      expect(gate.blockers).toEqual([]);
      expect(gate.reason ?? '').not.toContain('Workspace snapshot proof incomplete');
    } finally {
      app.close();
    }
  });
});
