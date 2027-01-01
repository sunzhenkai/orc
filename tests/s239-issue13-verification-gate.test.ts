import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { assessDangerousAction } from '../src/domain/dangerous-actions.js';
import { evaluateIpcPluginPermission } from '../src/domain/permission-policy.js';
import { COMMON_EN, COMMON_ZH, type CommonMessageKey } from '../src/i18n/messages/common.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

async function initRealGitRepo(parentDir: string, name = 'repo'): Promise<string> {
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@orc.local']);
  await git(repoDir, ['config', 'user.name', 'orc-test']);
  await git(repoDir, ['config', 'core.excludesfile', '/dev/null']);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# initial\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return repoDir;
}

function createTestApp(dbDir: string): OrcApp {
  const app = createOrcApp({
    dbPath: path.join(dbDir, 'orc.db'),
    bridge: new FakeBridge(),
  });
  openApps.push(app);
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'sk-test-issue13',
  });
  app.agents.setDefaultHarnessKind('native');
  return app;
}

function seedFindings(
  app: OrcApp,
  input: {
    workSessionId: string;
    sourceTaskId: string;
    sourceAttempt: number;
    findings: readonly {
      localId: string;
      severity: 'P0' | 'P1' | 'P2' | 'P3';
      summary: string;
      status?: 'open' | 'fixed_pending_review' | 'verified' | 'waived';
    }[];
  },
): void {
  for (const f of input.findings) {
    app.store.upsertReviewFinding({
      workSessionId: input.workSessionId,
      findingId: `${input.sourceTaskId}:${input.sourceAttempt}:${f.localId}`,
      sourceTaskId: input.sourceTaskId,
      sourceAttempt: input.sourceAttempt,
      localId: f.localId,
      severity: f.severity,
      summary: f.summary,
      ...(f.status ? { status: f.status } : {}),
    });
  }
}

function findTool(
  app: OrcApp,
  ctx: AgentPluginContext,
  name: string,
): RegisteredPluginTool {
  const plugin = createWorkSessionsPlugin(app);
  const tools = plugin.createTools(ctx);
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`Tool '${name}' not found`);
  return found;
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    app.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Issue #13: worktree cleanup gate, post-cleanup re-review progression, and user-authorized waive/incomplete closure', () => {
  describe('1. Worktree cleanup gate for unresolved P0/P1 findings', () => {
    it('blocks cleanupSessionWorktree when P0/P1 findings are unresolved, allows after waive or with force=true', async () => {
      const root = await makeTempDir('orc-issue13-wt-');
      const repoDir = await initRealGitRepo(root);
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'wt-gate', name: 'WT Gate', cwd: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Worktree finding gate test',
        goal: 'Test worktree finding gate',
        cwd: repoDir,
      });

      const ensured = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      expect(ensured.status).toBe('created');
      expect(ensured.worktree?.status).toBe('active');

      const revTask = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-1',
        title: 'Initial review',
        roleId: 'reviewer',
        status: 'done',
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: revTask.id,
        sourceAttempt: 1,
        findings: [
          {
            localId: 'F-1',
            severity: 'P1',
            summary: 'Missing guard on cleanup',
            status: 'fixed_pending_review',
          },
          {
            localId: 'F-2',
            severity: 'P2',
            summary: 'Minor naming nit',
            status: 'open',
          },
        ],
      });

      const blocked = await app.worktrees.cleanupSessionWorktree(ws.id, { deleteBranch: true });
      expect(blocked.result.ok).toBe(false);
      expect(blocked.result.reason).toBe('unresolved_review_findings');
      expect(blocked.result.message).toContain(`${revTask.id}:1:F-1(fixed_pending_review)`);
      expect(blocked.result.message).not.toContain('F-2');
      expect(app.workSessions.getWorkSession(ws.id).worktree?.status).toBe('active');

      // Force cleanup overrides the gate when explicitly confirmed
      const forced = await app.worktrees.cleanupSessionWorktree(ws.id, {
        deleteBranch: true,
        force: true,
      });
      expect(forced.result.ok).toBe(true);
      expect(forced.session.worktree?.status).toBe('cleaned');
    });

    it('allows cleanupSessionWorktree once P0/P1 findings are waived (P2 open does not block)', async () => {
      const root = await makeTempDir('orc-issue13-wt-waive-');
      const repoDir = await initRealGitRepo(root);
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'wt-waive', name: 'WT Waive', cwd: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Worktree waive test',
        goal: 'Test worktree waive',
        cwd: repoDir,
      });

      await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      const revTask = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-1',
        title: 'Initial review',
        roleId: 'reviewer',
        status: 'done',
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: revTask.id,
        sourceAttempt: 1,
        findings: [
          { localId: 'F-1', severity: 'P0', summary: 'Critical blocker', status: 'open' },
          { localId: 'F-2', severity: 'P2', summary: 'Non-blocking suggestion', status: 'open' },
        ],
      });

      app.workSessions.waiveReviewFindings(ws.id, {
        findingIds: ['F-1'],
        reason: 'Verified manually on merged branch',
        actor: 'user',
      });

      const cleaned = await app.worktrees.cleanupSessionWorktree(ws.id, { deleteBranch: true });
      expect(cleaned.result.ok).toBe(true);
      expect(cleaned.session.worktree?.status).toBe('cleaned');
    });
  });

  describe('2. Post-cleanup PASS re-review progression (syncReviewFindingsAfterTaskDone)', () => {
    const invokeSync = (
      app: OrcApp,
      params: {
        session: ReturnType<OrcApp['workSessions']['getWorkSession']>;
        completedTask: ReturnType<OrcApp['store']['createSessionTask']>;
        verifiesFindingIds?: readonly string[];
        runRef: string;
        workspaceSnapshot: string;
        preReviewSnapToken?: string;
      },
    ): void => {
      const svc = app.sessionTasks as unknown as {
        syncReviewFindingsAfterTaskDone: (arg: Record<string, unknown>) => void;
      };
      svc.syncReviewFindingsAfterTaskDone({
        session: params.session,
        completedTask: params.completedTask,
        decision: {
          outcome: 'done',
          reviewVerdict: 'PASS',
          ...(params.verifiesFindingIds ? { verifiesFindingIds: params.verifiesFindingIds } : {}),
        },
        runRef: params.runRef,
        workspaceSnapshot: params.workspaceSnapshot,
        ...(params.preReviewSnapToken ? { preReviewSnapToken: params.preReviewSnapToken } : {}),
      });
    };

    it('advances fixed_pending_review -> verified after worktree is cleaned even when shared main repo snapshot drifted', async () => {
      const root = await makeTempDir('orc-issue13-cleaned-pass-');
      const repoDir = await initRealGitRepo(root);
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'cleaned-pass', name: 'Cleaned Pass', cwd: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Cleaned worktree re-review',
        goal: 'Test cleaned worktree re-review',
        cwd: repoDir,
      });

      const ensured = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      await app.worktrees.cleanupSessionWorktree(ws.id, { deleteBranch: true, force: true });
      const cleanedSession = app.workSessions.getWorkSession(ws.id);
      expect(cleanedSession.worktree?.status).toBe('cleaned');

      // Mutate shared main repo on disk so liveSnap of session.cwd will NOT match workspaceSnapshot
      await fs.writeFile(path.join(repoDir, 'unrelated-concurrent.txt'), 'concurrent session\n', 'utf8');

      const rev1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-1',
        title: 'Initial review',
        roleId: 'reviewer',
        status: 'done',
      });
      const fix1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'FIX-1',
        title: 'Fix F-1',
        roleId: 'fixer',
        taskKind: 'remediation',
        dependsOn: ['REVIEW-1'],
        status: 'done',
      });
      const tFix = '2027-01-01T10:00:00.000Z';
      app.store.updateSessionTask(fix1.id, { startedAt: tFix, finishedAt: tFix });

      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: rev1.id,
        sourceAttempt: 1,
        findings: [
          {
            localId: 'F-1',
            severity: 'P1',
            summary: 'Fix verified after cleanup',
            status: 'fixed_pending_review',
          },
        ],
      });

      const rev2 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-2',
        title: 'Re-review after cleanup',
        roleId: 'reviewer',
        dependsOn: ['FIX-1'],
        status: 'done',
      });
      const tRevStart = '2027-01-01T10:05:00.000Z';
      const tRevEnd = '2027-01-01T10:06:00.000Z';
      const updatedRev2 = app.store.updateSessionTask(rev2.id, {
        startedAt: tRevStart,
        finishedAt: tRevEnd,
      });

      expect(ensured.worktree?.repoRoot).toBeTruthy();
      invokeSync(app, {
        session: cleanedSession,
        completedTask: updatedRev2,
        verifiesFindingIds: ['F-1'],
        runRef: 'run_rev2',
        workspaceSnapshot: 'stale_pre_merge_snap',
        preReviewSnapToken: 'different_shared_repo_snap',
      });

      const findings = app.store.listReviewFindings(ws.id);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.status).toBe('verified');
      expect(findings[0]!.reviewTaskId).toBe(rev2.id);
    });

    it('fails closed when worktree is cleaned but a code-mutating task executed after review started', async () => {
      const root = await makeTempDir('orc-issue13-cleaned-postmut-');
      const repoDir = await initRealGitRepo(root);
      const app = createTestApp(root);
      const domain = app.domains.create({
        slug: 'cleaned-postmut',
        name: 'Cleaned PostMut',
        cwd: repoDir,
      });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Post-review mutation block',
        goal: 'Test post-review mutation block',
        cwd: repoDir,
      });

      await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      await app.worktrees.cleanupSessionWorktree(ws.id, { deleteBranch: true, force: true });
      const cleanedSession = app.workSessions.getWorkSession(ws.id);

      const rev1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-1',
        title: 'Initial review',
        roleId: 'reviewer',
        status: 'done',
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: rev1.id,
        sourceAttempt: 1,
        findings: [
          {
            localId: 'F-1',
            severity: 'P1',
            summary: 'Must not verify if code changed after review started',
            status: 'fixed_pending_review',
          },
        ],
      });

      const rev2 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-2',
        title: 'Re-review',
        roleId: 'reviewer',
        dependsOn: ['REVIEW-1'],
        status: 'done',
      });
      const updatedRev2 = app.store.updateSessionTask(rev2.id, {
        startedAt: '2027-01-01T10:05:00.000Z',
        finishedAt: '2027-01-01T10:06:00.000Z',
      });

      // Another code-mutating task finished AFTER REVIEW-2 started
      const lateFix = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'LATE-EDIT',
        title: 'Late edit during/after review',
        roleId: 'fixer',
        status: 'done',
      });
      app.store.updateSessionTask(lateFix.id, {
        startedAt: '2027-01-01T10:05:30.000Z',
        finishedAt: '2027-01-01T10:07:00.000Z',
      });

      invokeSync(app, {
        session: cleanedSession,
        completedTask: updatedRev2,
        verifiesFindingIds: ['F-1'],
        runRef: 'run_rev2',
        workspaceSnapshot: 'snap_a',
      });

      const findings = app.store.listReviewFindings(ws.id);
      expect(findings[0]!.status).toBe('fixed_pending_review');
    });

    it('preserves strict snapshot drift blocking when worktree is NOT cleaned', async () => {
      const root = await makeTempDir('orc-issue13-active-drift-');
      const repoDir = await initRealGitRepo(root);
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'active-drift', name: 'Active Drift', cwd: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Active worktree drift block',
        goal: 'Test active worktree drift block',
        cwd: repoDir,
      });

      await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      const activeSession = app.workSessions.getWorkSession(ws.id);
      expect(activeSession.worktree?.status).toBe('active');

      const rev1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-1',
        title: 'Initial review',
        roleId: 'reviewer',
        status: 'done',
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: rev1.id,
        sourceAttempt: 1,
        findings: [
          {
            localId: 'F-1',
            severity: 'P1',
            summary: 'Must block on active snapshot drift',
            status: 'fixed_pending_review',
          },
        ],
      });

      const rev2 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-2',
        title: 'Re-review',
        roleId: 'reviewer',
        dependsOn: ['REVIEW-1'],
        status: 'done',
      });

      invokeSync(app, {
        session: activeSession,
        completedTask: rev2,
        verifiesFindingIds: ['F-1'],
        runRef: 'run_rev2',
        workspaceSnapshot: 'snap_after',
        preReviewSnapToken: 'snap_before',
      });

      const findings = app.store.listReviewFindings(ws.id);
      expect(findings[0]!.status).toBe('fixed_pending_review');
    });
  });

  describe('3. session_waive_finding & session_complete(allowIncompleteClosure)', () => {
    it('waives findings with audit trail (CAS + transition + checkpoint) and rejects invalid/ambiguous inputs', async () => {
      const root = await makeTempDir('orc-issue13-waive-');
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'waive-dom', name: 'Waive Dom', cwd: root });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Waive audit test',
        goal: 'Test waive audit',
        cwd: root,
      });

      const rev1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REV-1',
        title: 'Review 1',
        roleId: 'reviewer',
        status: 'done',
      });
      const rev2 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REV-2',
        title: 'Review 2',
        roleId: 'reviewer',
        status: 'done',
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: rev1.id,
        sourceAttempt: 1,
        findings: [
          { localId: 'F-1', severity: 'P1', summary: 'First F-1', status: 'fixed_pending_review' },
          { localId: 'F-UNIQUE', severity: 'P0', summary: 'Unique finding', status: 'open' },
        ],
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: rev2.id,
        sourceAttempt: 1,
        findings: [{ localId: 'F-1', severity: 'P1', summary: 'Second F-1', status: 'open' }],
      });

      // Validation checks
      expect(() =>
        app.workSessions.waiveReviewFindings(ws.id, { findingIds: [], reason: 'valid reason' }),
      ).toThrow(/at least one/i);
      expect(() =>
        app.workSessions.waiveReviewFindings(ws.id, { findingIds: ['F-UNIQUE'], reason: 'ok' }),
      ).toThrow(/at least 3/i);
      expect(() =>
        app.workSessions.waiveReviewFindings(ws.id, {
          findingIds: ['F-1'],
          reason: 'ambiguous local id',
        }),
      ).toThrow(/Ambiguous/i);

      // Tool execution: unambiguous localId + full findingId
      const ctx: AgentPluginContext = {
        mode: 'work_session',
        domainSlug: domain.slug,
        workSessionId: ws.id,
      };
      const waiveTool = findTool(app, ctx, 'session_waive_finding');
      expect(waiveTool.tier).toBe('side_effect');

      const res = await waiveTool.execute({
        findingIds: ['F-UNIQUE', `${rev1.id}:1:F-1`, `${rev2.id}:1:F-1`],
        reason: 'User verified all fixes on main commit',
      });
      expect(res.isError).toBe(false);
      const parsed = JSON.parse(res.content);
      expect(parsed.ok).toBe(true);
      expect(parsed.waived).toHaveLength(3);
      expect(parsed.evidenceRef).toContain('waived:user:');

      const persisted = app.store.listReviewFindings(ws.id);
      expect(persisted.every((f) => f.status === 'waived')).toBe(true);
      expect(persisted.every((f) => f.evidenceRef === parsed.evidenceRef)).toBe(true);

      const transitions = app.workSessions.listTransitions(ws.id);
      expect(transitions.some((t) => t.reason?.includes('[waive_review_findings]'))).toBe(true);

      const latestCp = app.store.getLatestSessionCheckpoint(ws.id);
      expect(latestCp?.decisions.some((d) => d.includes('[waive_review_findings]'))).toBe(true);
    });

    it('keeps force=true blocked in Layer 2, requires non-empty reason for allowIncompleteClosure, and records [unverified_incomplete_closure]', async () => {
      const root = await makeTempDir('orc-issue13-incomplete-');
      const app = createTestApp(root);
      const domain = app.domains.create({
        slug: 'incomplete-dom',
        name: 'Incomplete Dom',
        cwd: root,
      });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Incomplete closure test',
        goal: 'Test incomplete closure',
        cwd: root,
      });

      const rev = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-DIFF',
        title: 'Review diff',
        roleId: 'reviewer',
        status: 'done',
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: rev.id,
        sourceAttempt: 1,
        findings: [
          {
            localId: 'F-1',
            severity: 'P1',
            summary: 'Unresolved finding',
            status: 'fixed_pending_review',
          },
        ],
      });

      const ctx: AgentPluginContext = {
        mode: 'work_session',
        domainSlug: domain.slug,
        workSessionId: ws.id,
      };
      const completeTool = findTool(app, ctx, 'session_complete');
      expect(completeTool.tier).toBe('orchestrator_plan');

      // 1) force=true alone in Layer 2 MUST NOT bypass verification gate
      const forceOnlyRes = await completeTool.execute({
        verificationSummary: 'Attempted force close',
        force: true,
      });
      expect(forceOnlyRes.isError).toBe(false);
      const forceParsed = JSON.parse(forceOnlyRes.content);
      expect(forceParsed.ok).toBe(false);
      expect(forceParsed.gated).toBe(true);
      expect(forceParsed.reason).toBe('verification_gate_blocked');

      // 2) allowIncompleteClosure=true without non-empty reason is rejected
      const noReasonRes = await completeTool.execute({
        allowIncompleteClosure: true,
        reason: '   ',
      });
      expect(noReasonRes.isError).toBe(true);
      expect(noReasonRes.content).toContain('non-empty reason');

      // 3) allowIncompleteClosure=true with non-empty reason closes with [unverified_incomplete_closure]
      const closedRes = await completeTool.execute({
        verificationSummary: 'tsc + vitest green; user approved early closure',
        allowIncompleteClosure: true,
        reason: 'User confirmed closing with remaining finding waived externally',
      });
      expect(closedRes.isError).toBe(false);
      const closedParsed = JSON.parse(closedRes.content);
      expect(closedParsed.ok).toBe(true);
      expect(closedParsed.status).toBe('done');
      expect(closedParsed.verificationSummary).toContain('[unverified_incomplete_closure]');
    });
  });

  describe('4. DangerGuard & Permission Policy for waive and allowIncompleteClosure', () => {
    it('classifies session_waive_finding and session_complete(allowIncompleteClosure=true) as privilege_escalation with i18n keys', () => {
      const waiveDanger = assessDangerousAction({
        toolName: 'mcp__orc__session_waive_finding',
        input: { findingIds: ['F-1'], reason: 'manual check' },
      });
      expect(waiveDanger?.category).toBe('privilege_escalation');
      expect(waiveDanger?.reasonKey).toBe('danger.reason.waiveReviewFinding');
      expect(COMMON_EN[waiveDanger!.reasonKey as CommonMessageKey]).toBeTruthy();
      expect(COMMON_ZH[waiveDanger!.reasonKey as CommonMessageKey]).toBeTruthy();

      const incompleteDanger = assessDangerousAction({
        toolName: 'session_complete',
        input: { allowIncompleteClosure: true, reason: 'user approved' },
      });
      expect(incompleteDanger?.category).toBe('privilege_escalation');
      expect(incompleteDanger?.reasonKey).toBe('danger.reason.incompleteSessionClosure');
      expect(COMMON_EN[incompleteDanger!.reasonKey as CommonMessageKey]).toBeTruthy();
      expect(COMMON_ZH[incompleteDanger!.reasonKey as CommonMessageKey]).toBeTruthy();

      // Normal session_complete and force=true are NOT flagged as dangerous
      expect(
        assessDangerousAction({
          toolName: 'session_complete',
          input: { verificationSummary: 'all green' },
        }),
      ).toBeUndefined();
      expect(
        assessDangerousAction({
          toolName: 'session_complete',
          input: { verificationSummary: 'all green', force: true },
        }),
      ).toBeUndefined();
    });

    it('enforces DangerGuard on orchestrator_plan session_complete(allowIncompleteClosure=true) in auto/ask/readonly-phase-gate while keeping normal session_complete silent', async () => {
      for (const permissionMode of ['auto', 'ask'] as const) {
        // Normal session_complete: no prompt
        let askCalls = 0;
        const normalRes = await evaluateIpcPluginPermission({
          toolName: 'session_complete',
          toolTier: 'orchestrator_plan',
          args: { verificationSummary: 'all green' },
          permissionMode,
          agentMode: 'work_session',
          dangerGuard: true,
          onAsk: async () => {
            askCalls += 1;
            return 'allow_once';
          },
        });
        expect(normalRes.allowed).toBe(true);
        expect(askCalls).toBe(0);

        // force=true without allowIncompleteClosure: no DangerGuard prompt
        const forceRes = await evaluateIpcPluginPermission({
          toolName: 'session_complete',
          toolTier: 'orchestrator_plan',
          args: { verificationSummary: 'all green', force: true },
          permissionMode,
          agentMode: 'work_session',
          dangerGuard: true,
          onAsk: async () => {
            askCalls += 1;
            return 'allow_once';
          },
        });
        expect(forceRes.allowed).toBe(true);
        expect(askCalls).toBe(0);

        // allowIncompleteClosure=true: MUST prompt DangerGuard
        const kinds: string[] = [];
        const deniedRes = await evaluateIpcPluginPermission({
          toolName: 'session_complete',
          toolTier: 'orchestrator_plan',
          args: { allowIncompleteClosure: true, reason: 'user approved' },
          permissionMode,
          agentMode: 'work_session',
          dangerGuard: true,
          onAsk: async (_req, kind) => {
            kinds.push(kind);
            return 'reject_once';
          },
        });
        expect(deniedRes.allowed).toBe(false);
        expect(kinds).toEqual(['danger:privilege_escalation']);

        const approvedRes = await evaluateIpcPluginPermission({
          toolName: 'session_complete',
          toolTier: 'orchestrator_plan',
          args: { allowIncompleteClosure: true, reason: 'user approved' },
          permissionMode,
          agentMode: 'work_session',
          dangerGuard: true,
          onAsk: async (_req, kind) => {
            kinds.push(kind);
            return 'allow_once';
          },
        });
        expect(approvedRes.allowed).toBe(true);
        expect(kinds).toEqual(['danger:privilege_escalation', 'danger:privilege_escalation']);

        // session_waive_finding: MUST prompt DangerGuard
        const waiveKinds: string[] = [];
        const waiveDenied = await evaluateIpcPluginPermission({
          toolName: 'session_waive_finding',
          toolTier: 'side_effect',
          args: { findingIds: ['F-1'], reason: 'manual verification' },
          permissionMode,
          agentMode: 'work_session',
          dangerGuard: true,
          onAsk: async (_req, kind) => {
            waiveKinds.push(kind);
            return 'reject_once';
          },
        });
        expect(waiveDenied.allowed).toBe(false);
        expect(waiveKinds).toEqual(['danger:privilege_escalation']);
      }

      // Even under workspace readonly phase gate, session_complete(allowIncompleteClosure=true) must still prompt DangerGuard
      const phaseGateDenied = await evaluateIpcPluginPermission({
        toolName: 'session_complete',
        toolTier: 'orchestrator_plan',
        args: { allowIncompleteClosure: true, reason: 'early close' },
        permissionMode: 'auto',
        agentMode: 'work_session',
        isWorkspaceReadOnly: true,
        dangerGuard: true,
      });
      expect(phaseGateDenied.allowed).toBe(false);
      expect(phaseGateDenied.policyReason).toBe('dangerous_action_requires_confirmation');
    });

    it('F-3: enforces confirmation for allowIncompleteClosure and session_waive_finding even when dangerGuard=false across auto/ask/readonly-phase-gate', async () => {
      for (const permissionMode of ['auto', 'ask'] as const) {
        const incompleteKinds: string[] = [];
        const incompleteDenied = await evaluateIpcPluginPermission({
          toolName: 'session_complete',
          toolTier: 'orchestrator_plan',
          args: { allowIncompleteClosure: true, reason: 'user approved' },
          permissionMode,
          agentMode: 'work_session',
          dangerGuard: false,
          onAsk: async (_req, kind) => {
            incompleteKinds.push(kind);
            return 'reject_once';
          },
        });
        expect(incompleteDenied.allowed).toBe(false);
        expect(incompleteKinds).toEqual(['danger:privilege_escalation']);

        const waiveKinds: string[] = [];
        const waiveDenied = await evaluateIpcPluginPermission({
          toolName: 'session_waive_finding',
          toolTier: 'side_effect',
          args: { findingIds: ['F-1'], reason: 'manual verification' },
          permissionMode,
          agentMode: 'work_session',
          dangerGuard: false,
          onAsk: async (_req, kind) => {
            waiveKinds.push(kind);
            return 'reject_once';
          },
        });
        expect(waiveDenied.allowed).toBe(false);
        expect(waiveKinds).toEqual(['danger:privilege_escalation']);
      }

      // Workspace readonly phase gate with dangerGuard=false still requires confirmation
      const roKinds: string[] = [];
      const roDenied = await evaluateIpcPluginPermission({
        toolName: 'session_complete',
        toolTier: 'orchestrator_plan',
        args: { allowIncompleteClosure: true, reason: 'early close' },
        permissionMode: 'auto',
        agentMode: 'work_session',
        isWorkspaceReadOnly: true,
        dangerGuard: false,
        onAsk: async (_req, kind) => {
          roKinds.push(kind);
          return 'reject_once';
        },
      });
      expect(roDenied.allowed).toBe(false);
      expect(roKinds).toEqual(['danger:privilege_escalation']);
    });
  });

  describe('5. Review remediation regressions (F-1, F-2, F-4)', () => {
    it('F-1: exposes session_waive_finding in work_session wireTools under default ORC_EXP_TIERED_TOOLS=1', async () => {
      const root = await makeTempDir('orc-issue13-f1-wire-');
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'f1-wire', name: 'F1 Wire', cwd: root });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Wire tools exposure',
        goal: 'Verify session_waive_finding is exposed in wireTools',
        cwd: root,
      });

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: root,
        permissionMode: 'auto',
      });
      const wireNames = new Set(bundle.wireTools.map((t) => t.name));
      expect(wireNames.has('session_waive_finding')).toBe(true);
    });

    it('F-2: fail-closes when a post-review mutating task emitted a task_propose child (not a real container) in cleaned-worktree mode', async () => {
      const root = await makeTempDir('orc-issue13-f2-propose-');
      const repoDir = await initRealGitRepo(root);
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'f2-propose', name: 'F2 Propose', cwd: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Proposal parent post-review mutation',
        goal: 'Ensure non-container task with proposal child still triggers fail-closed',
        cwd: repoDir,
      });

      await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      await app.worktrees.cleanupSessionWorktree(ws.id, { deleteBranch: true, force: true });
      const cleanedSession = app.workSessions.getWorkSession(ws.id);

      const rev1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-1',
        title: 'Initial review',
        roleId: 'reviewer',
        status: 'done',
      });
      seedFindings(app, {
        workSessionId: ws.id,
        sourceTaskId: rev1.id,
        sourceAttempt: 1,
        findings: [
          {
            localId: 'F-1',
            severity: 'P1',
            summary: 'Must not advance when mutating task with proposal ran after review started',
            status: 'fixed_pending_review',
          },
        ],
      });

      const rev2 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-2',
        title: 'Re-review',
        roleId: 'reviewer',
        dependsOn: ['REVIEW-1'],
        status: 'done',
      });
      const updatedRev2 = app.store.updateSessionTask(rev2.id, {
        startedAt: '2027-01-01T10:05:00.000Z',
        finishedAt: '2027-01-01T10:06:00.000Z',
      });

      // Mutating task finished AFTER REVIEW-2 started, and emitted a proposal child referencing it via parentId
      const lateFix = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'LATE-FIX',
        title: 'Late fix that proposed follow-up',
        roleId: 'fixer',
        status: 'done',
      });
      app.store.updateSessionTask(lateFix.id, {
        startedAt: '2027-01-01T10:05:20.000Z',
        finishedAt: '2027-01-01T10:05:40.000Z',
      });
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'PROP-1',
        title: 'Proposed follow-up task',
        taskKind: 'proposal',
        parentId: lateFix.id,
        proposedByTaskId: lateFix.id,
        status: 'cancelled',
      });

      const svc = app.sessionTasks as unknown as {
        syncReviewFindingsAfterTaskDone: (arg: Record<string, unknown>) => void;
      };
      svc.syncReviewFindingsAfterTaskDone({
        session: cleanedSession,
        completedTask: updatedRev2,
        decision: { outcome: 'done', reviewVerdict: 'PASS', verifiesFindingIds: ['F-1'] },
        runRef: 'run_rev2',
        workspaceSnapshot: 'snap_a',
      });

      const findings = app.store.listReviewFindings(ws.id);
      expect(findings[0]!.status).toBe('fixed_pending_review');
    });

    it('F-4 & F-2: detects stale_verified via reviewTask.startedAt and allows waiveReviewFindings to waive verified -> waived so gate passes', async () => {
      const root = await makeTempDir('orc-issue13-f4-stale-waive-');
      const repoDir = await initRealGitRepo(root);
      const app = createTestApp(root);
      const domain = app.domains.create({ slug: 'f4-stale', name: 'F4 Stale', cwd: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Stale verified waive test',
        goal: 'Allow waiving stale_verified finding',
        cwd: repoDir,
      });

      await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      await app.worktrees.cleanupSessionWorktree(ws.id, { deleteBranch: true, force: true });

      const rev1 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-1',
        title: 'Initial review',
        roleId: 'reviewer',
        status: 'done',
      });
      const rev2 = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'REVIEW-2',
        title: 'Re-review',
        roleId: 'reviewer',
        dependsOn: ['REVIEW-1'],
        status: 'done',
      });
      app.store.updateSessionTask(rev2.id, {
        startedAt: '2027-01-01T10:05:00.000Z',
        finishedAt: '2027-01-01T10:06:00.000Z',
      });

      // Concurrent mutating task finished AFTER rev2.startedAt (10:05:00) but BEFORE rev2.finishedAt (10:06:00)
      const concurrentFix = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'CONCURRENT-EDIT',
        title: 'Edit during review',
        roleId: 'fixer',
        status: 'done',
      });
      app.store.updateSessionTask(concurrentFix.id, {
        startedAt: '2027-01-01T10:04:30.000Z',
        finishedAt: '2027-01-01T10:05:30.000Z',
      });

      const findingId = `${rev1.id}:1:F-1`;
      app.store.upsertReviewFinding({
        workSessionId: ws.id,
        findingId,
        sourceTaskId: rev1.id,
        sourceAttempt: 1,
        localId: 'F-1',
        severity: 'P1',
        status: 'verified',
        reviewTaskId: rev2.id,
        summary: 'Verified while concurrent edit landed',
      });

      // Gate must detect stale_verified via rev2.startedAt
      const gateBefore = app.workSessions.evaluateVerificationGate(ws.id, {
        targetKind: 'session_complete',
      });
      expect(gateBefore.allowed).toBe(false);
      expect(gateBefore.reason).toContain('stale_verified');

      // waiveReviewFindings must convert verified -> waived (NOT skip as alreadyTerminal)
      const waivedRes = app.workSessions.waiveReviewFindings(ws.id, {
        findingIds: [findingId],
        reason: 'User inspected concurrent edit and approved waiver',
        actor: 'user',
      });
      expect(waivedRes.waived).toHaveLength(1);
      expect(waivedRes.waived[0]!.status).toBe('waived');
      expect(waivedRes.alreadyTerminal).toHaveLength(0);

      // Gate now passes cleanly
      const gateAfter = app.workSessions.evaluateVerificationGate(ws.id, {
        targetKind: 'session_complete',
      });
      expect(gateAfter.allowed).toBe(true);
    });
  });
});
