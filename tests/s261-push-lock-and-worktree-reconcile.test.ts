import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireRepoDeliveryLock,
  DELIVERY_LOCK_FILENAME,
  RepoDeliveryLockTimeoutError,
  withRepoDeliveryLock,
} from '../src/adapters/git/delivery-lock.js';
import {
  parseGitPushTargetFromCommand,
  verifyRemoteRefSynced,
} from '../src/adapters/git/remote-sync.js';
import { executeLocalDeliveryAction } from '../src/app/local-delivery-executor.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { runChatWithPermissionRecovery } from '../src/app/permission-recovery.js';
import { evaluateWorkerOutcome } from '../src/domain/task-outcome-evaluator.js';
import type { SessionQuickAction } from '../src/domain/types.js';
import { isBenignReadOnlyShellDenial } from '../src/domain/work-session-state-machine.js';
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
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'orc-test',
      GIT_AUTHOR_EMAIL: 'orc-test@example.com',
      GIT_COMMITTER_NAME: 'orc-test',
      GIT_COMMITTER_EMAIL: 'orc-test@example.com',
    },
  });
  return stdout.trim();
}

async function initRepoWithBareRemote(
  parentDir: string,
  name = 'repo',
): Promise<{ readonly repoDir: string; readonly remoteDir: string }> {
  const remoteDir = path.join(parentDir, `${name}.git`);
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(remoteDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '-b', 'main']);
  await git(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# s261\n', 'utf8');
  await git(repoDir, ['add', 'README.md']);
  await git(repoDir, ['commit', '-m', 'chore: init']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);
  return { repoDir, remoteDir };
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'mock-openai',
    name: 'Mock OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9999/v1',
    defaultModel: 'mock-model',
    models: ['mock-model'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-261 P1: push false-positive fix, delivery lock & session_complete worktree reconciliation', () => {
  describe('1. Push rejection false-positive prevention & remote ref reconciliation', () => {
    it('does not trigger false-positive git_push_rejected when compound command fails on a non-push segment or tool output is truncated', () => {
      const truncatedCompound = evaluateWorkerOutcome({
        taskKey: 'S261-TRUNC-COMPOUND',
        taskTitle: 'Push and run post-checks',
        replyText: '## Summary\nPushed main and ran post-check.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: 'git push origin main && npm run lint',
            started: true,
            completed: true,
            exitCode: 1,
            output:
              "The tool's output was truncated due to being too long.\n\nLint failed: unused variable in foo.ts",
          },
        ],
      });

      expect(truncatedCompound.outcome).toBe('done');
      expect(truncatedCompound.errorCategory).not.toBe('git_push_rejected');
      expect(truncatedCompound.ambiguousPushOutcome?.truncatedOutput).toBe(true);
      expect(truncatedCompound.ambiguousPushOutcome?.compoundCommand).toBe(true);
      expect(truncatedCompound.advisoryWarnings?.[0]).toContain('ambiguous_push_outcome');

      const prePushSegmentFailed = evaluateWorkerOutcome({
        taskKey: 'S261-PRE-PUSH-FAIL',
        taskTitle: 'Test then push',
        replyText: '## Summary\nTests failed before push ran.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: 'npm test && git push origin main',
            started: true,
            completed: true,
            exitCode: 1,
            output: 'FAIL tests/app.test.ts\nAssertionError: expected 1 to be 2',
          },
        ],
      });

      expect(prePushSegmentFailed.outcome).toBe('done');
      expect(prePushSegmentFailed.errorCategory).not.toBe('git_push_rejected');
      expect(prePushSegmentFailed.ambiguousPushOutcome?.compoundCommand).toBe(true);
      expect(prePushSegmentFailed.ambiguousPushOutcome?.truncatedOutput).toBe(false);

      const truncatedStandalone = evaluateWorkerOutcome({
        taskKey: 'S261-TRUNC-STANDALONE',
        taskTitle: 'Push main',
        replyText: '## Summary\nPushed main.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: 'git push origin main',
            started: true,
            completed: true,
            exitCode: 1,
            output: "The tool's output was truncated due to being too long.",
          },
        ],
      });

      expect(truncatedStandalone.outcome).toBe('done');
      expect(truncatedStandalone.errorCategory).not.toBe('git_push_rejected');
      expect(truncatedStandalone.ambiguousPushOutcome?.truncatedOutput).toBe(true);
    });

    it('still classifies confirmed push rejection even when output is truncated or part of a compound command', () => {
      const confirmedRejected = evaluateWorkerOutcome({
        taskKey: 'S261-CONFIRMED-REJ',
        taskTitle: 'Push main',
        replyText: '## Summary\nPush rejected.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: 'git push origin main && echo done',
            started: true,
            completed: true,
            exitCode: 1,
            output:
              "The tool's output was truncated.\n ! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs to 'origin'",
          },
        ],
      });

      expect(confirmedRejected.outcome).toBe('failed');
      expect(confirmedRejected.errorCategory).toBe('git_push_rejected');
    });

    it('reconciles ambiguous push outcomes using read-only verifyRemoteRefSynced (synced vs not_synced)', async () => {
      const tmp = await makeTempDir('orc-s261-remote-sync-');
      const { repoDir } = await initRepoWithBareRemote(tmp);

      // Case A: HEAD is synced with origin/main
      const syncedCheck = await verifyRemoteRefSynced(repoDir);
      expect(syncedCheck.status).toBe('synced');
      expect(syncedCheck.localSha).toBe(syncedCheck.remoteSha);

      const syncedOutcome = evaluateWorkerOutcome({
        taskKey: 'S261-RECONCILED-SYNCED',
        taskTitle: 'Push main',
        replyText: '## Summary\nPushed main.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: 'git push origin main && echo done',
            started: true,
            completed: true,
            exitCode: 1,
            output: "The tool's output was truncated.",
          },
        ],
        remotePushVerification: { status: syncedCheck.status, detail: syncedCheck.detail },
      });
      expect(syncedOutcome.outcome).toBe('done');
      expect(syncedOutcome.errorCategory).toBeUndefined();
      expect(syncedOutcome.ambiguousPushOutcome).toBeUndefined();

      // Case B: local commit not pushed -> remote ref is not synced
      await fs.writeFile(path.join(repoDir, 'unpushed.txt'), 'hello\n', 'utf8');
      await git(repoDir, ['add', 'unpushed.txt']);
      await git(repoDir, ['commit', '-m', 'feat: local unpushed commit']);

      const notSyncedCheck = await verifyRemoteRefSynced(repoDir);
      expect(notSyncedCheck.status).toBe('not_synced');
      expect(notSyncedCheck.localSha).not.toBe(notSyncedCheck.remoteSha);

      const mismatchOutcome = evaluateWorkerOutcome({
        taskKey: 'S261-RECONCILED-MISMATCH',
        taskTitle: 'Push main',
        replyText: '## Summary\nTried pushing.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: 'git push origin main && echo done',
            started: true,
            completed: true,
            exitCode: 1,
            output: "The tool's output was truncated.",
          },
        ],
        remotePushVerification: { status: notSyncedCheck.status, detail: notSyncedCheck.detail },
      });
      expect(mismatchOutcome.outcome).toBe('failed');
      expect(mismatchOutcome.errorCategory).toBe('remote_mismatch');
    });
  });

  describe('2. Per-repo delivery lock (.git/.orc-delivery.lock)', () => {
    it('serializes concurrent deliveries across main checkout and linked worktree sharing the same .git dir', async () => {
      const tmp = await makeTempDir('orc-s261-lock-serial-');
      const { repoDir } = await initRepoWithBareRemote(tmp);
      const wtDir = path.join(tmp, 'wt-1');
      await git(repoDir, ['worktree', 'add', '-b', 'feat/wt-lock', wtDir, 'main']);

      const events: string[] = [];
      let activeInside = 0;
      let maxConcurrent = 0;

      const task1 = withRepoDeliveryLock(
        repoDir,
        async (handle) => {
          expect(handle.lockPath).toBe(path.join(repoDir, '.git', DELIVERY_LOCK_FILENAME));
          activeInside += 1;
          maxConcurrent = Math.max(maxConcurrent, activeInside);
          events.push('t1:enter');
          await new Promise((r) => setTimeout(r, 80));
          events.push('t1:exit');
          activeInside -= 1;
        },
        { owner: 'S-1', waitTimeoutMs: 2000, pollIntervalMs: 15 },
      );

      // Slight stagger so task1 acquires first, then task2 contends from the linked worktree
      await new Promise((r) => setTimeout(r, 15));
      const task2 = withRepoDeliveryLock(
        wtDir,
        async (handle) => {
          expect(handle.lockPath).toBe(path.join(repoDir, '.git', DELIVERY_LOCK_FILENAME));
          activeInside += 1;
          maxConcurrent = Math.max(maxConcurrent, activeInside);
          events.push('t2:enter');
          await new Promise((r) => setTimeout(r, 30));
          events.push('t2:exit');
          activeInside -= 1;
        },
        { owner: 'S-2', waitTimeoutMs: 2000, pollIntervalMs: 15 },
      );

      await Promise.all([task1, task2]);
      expect(maxConcurrent).toBe(1);
      expect(events).toEqual(['t1:enter', 't1:exit', 't2:enter', 't2:exit']);
    });

    it('recovers stale locks from dead PID or expired TTL and refuses to delete a taken-over lock', async () => {
      const tmp = await makeTempDir('orc-s261-lock-stale-');
      const { repoDir } = await initRepoWithBareRemote(tmp);
      const lockPath = path.join(repoDir, '.git', DELIVERY_LOCK_FILENAME);

      // 1) Dead PID stale lock recovery
      await fs.writeFile(
        lockPath,
        `${JSON.stringify({
          pid: 999999,
          acquiredAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          owner: 'dead-session',
          token: 'dead-token',
        })}\n`,
        'utf8',
      );

      const handleAfterDeadPid = await acquireRepoDeliveryLock(repoDir, {
        owner: 'S-recover-pid',
        isPidAlive: () => false,
      });
      expect(handleAfterDeadPid.recoveredStaleLock).toBe(true);
      await handleAfterDeadPid.release();

      // 2) Expired TTL stale lock recovery + safe release of superseded holder
      let fakeNow = 1_000_000;
      const firstHolder = await acquireRepoDeliveryLock(repoDir, {
        owner: 'S-slow-holder',
        ttlMs: 500,
        now: () => fakeNow,
        isPidAlive: () => true,
      });

      // Advance clock past TTL; second holder recovers the expired lock
      fakeNow += 1_000;
      const secondHolder = await acquireRepoDeliveryLock(repoDir, {
        owner: 'S-takeover',
        ttlMs: 60_000,
        now: () => fakeNow,
        isPidAlive: () => true,
      });
      expect(secondHolder.recoveredStaleLock).toBe(true);

      // Slow first holder now calls release() — must NOT delete secondHolder's lock!
      await firstHolder.release();
      const rawStillPresent = await fs.readFile(lockPath, 'utf8');
      expect(rawStillPresent).toContain(secondHolder.record.token);

      // Active lock blocks third contender until timeout
      const waitStart = Date.now();
      await expect(
        acquireRepoDeliveryLock(repoDir, {
          owner: 'S-contender',
          waitTimeoutMs: 60,
          pollIntervalMs: 15,
          now: () => fakeNow + (Date.now() - waitStart),
          isPidAlive: () => true,
        }),
      ).rejects.toThrow(RepoDeliveryLockTimeoutError);

      await secondHolder.release();
    });

    it('wires per-repo delivery lock into executeLocalDeliveryAction to serialize git push', async () => {
      const tmp = await makeTempDir('orc-s261-local-delivery-lock-');
      const { repoDir } = await initRepoWithBareRemote(tmp);
      await fs.writeFile(path.join(repoDir, 'feature.txt'), 'ok\n', 'utf8');
      await git(repoDir, ['add', 'feature.txt']);
      await git(repoDir, ['commit', '-m', 'feat: add feature']);

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: tmp,
        bridge: new FakeBridge(),
        env: {},
      });
      openApps.push(app);
      seedProvider(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Local delivery lock test',
        goal: 'Push under lock',
        cwd: repoDir,
      });

      // Hold the lock externally so executeLocalDeliveryAction fails with lock timeout
      const externalLock = await acquireRepoDeliveryLock(repoDir, { owner: 'S-other' });
      try {
        const action: SessionQuickAction = {
          id: '1',
          label: '推送到远端',
          kind: 'local_delivery',
          directDelivery: {
            repoPaths: [repoDir],
            push: true,
            secretScan: false,
            completeSession: false,
          },
        };

        const blocked = await executeLocalDeliveryAction({
          sessionRef: ws.id,
          action,
          handoffs: app.handoffs,
          workSessions: app.workSessions,
          deliveryLockOptions: { waitTimeoutMs: 60, pollIntervalMs: 15 },
        });
        expect(blocked.ok).toBe(false);
        expect(blocked.stage).toBe('git_push');
        expect(blocked.error).toContain('交付锁');
      } finally {
        await externalLock.release();
      }
    });
  });

  describe('4. session_complete worktree status reconciliation', () => {
    it('reconciles worktree.status from active to cleaned when worktreePath is already absent on disk', async () => {
      const tmp = await makeTempDir('orc-s261-wt-reconcile-');
      const { repoDir } = await initRepoWithBareRemote(tmp);

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: tmp,
        bridge: new FakeBridge(),
        env: {},
      });
      openApps.push(app);
      seedProvider(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Reconcile removed worktree',
        goal: 'Verify session_complete reconciles stale active worktree',
        cwd: repoDir,
        preset: 'quick',
      });

      const provisioned = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      expect(provisioned.worktree?.status).toBe('active');
      const wtPath = provisioned.worktree!.worktreePath;

      // Manually remove the worktree directory on disk while SQLite still thinks status='active'
      await git(repoDir, ['worktree', 'remove', '--force', wtPath]);
      expect(app.workSessions.getWorkSession(ws.id).worktree?.status).toBe('active');

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: ws.domainId,
        domainSlug: app.domains.getActive().slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        cwd: repoDir,
        permissionMode: 'auto',
      });
      const completeTool = bundle.tools.find((t) => t.name === 'session_complete')!;
      const res = await completeTool.execute(
        {
          sessionRef: ws.id,
          verificationSummary: 'Verified cleanly after manual worktree removal.',
        },
        {
          runId: 'run-s261-reconcile',
          sessionId: ws.transcriptSessionId,
          signal: new AbortController().signal,
        },
      );

      expect(res.isError).toBe(false);
      const finished = app.workSessions.getWorkSession(ws.id);
      expect(finished.status).toBe('done');
      expect(finished.worktree?.status).toBe('cleaned');
      expect(finished.worktree?.cleanedAt).toBeTruthy();
      expect(path.resolve(finished.cwd)).toBe(path.resolve(repoDir));
    });

    it('F-1: marks worktree missing and blocks session_complete when worktreePath is removed with unmerged commits, and reconciles via completeWorkSession', async () => {
      const tmp = await makeTempDir('orc-s261-f1-unmerged-');
      const { repoDir } = await initRepoWithBareRemote(tmp);

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: tmp,
        bridge: new FakeBridge(),
        env: {},
      });
      openApps.push(app);
      seedProvider(app);

      // Case A: Unmerged commit on branch -> removed directory MUST reconcile to 'missing' and block session_complete
      const wsUnmerged = app.workSessions.createWorkSession({
        title: 'Unmerged removed worktree',
        goal: 'Ensure unmerged branch is not silently marked cleaned',
        cwd: repoDir,
        preset: 'quick',
      });
      const provA = await app.worktrees.ensureSessionWorktree(wsUnmerged.id, { useWorktree: true });
      const wtPathA = provA.worktree!.worktreePath;
      await fs.writeFile(path.join(wtPathA, 'unmerged.txt'), 'important work\n', 'utf8');
      await git(wtPathA, ['add', 'unmerged.txt']);
      await git(wtPathA, ['commit', '-m', 'feat: unmerged commit']);
      await git(repoDir, ['worktree', 'remove', '--force', wtPathA]);

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: wsUnmerged.domainId,
        domainSlug: app.domains.getActive().slug,
        sessionId: wsUnmerged.transcriptSessionId,
        workSessionId: wsUnmerged.id,
        cwd: repoDir,
        permissionMode: 'auto',
      });
      const completeTool = bundle.tools.find((t) => t.name === 'session_complete')!;
      const gatedRes = await completeTool.execute(
        {
          sessionRef: wsUnmerged.id,
          verificationSummary: 'Attempting close with unmerged removed worktree.',
        },
        {
          runId: 'run-s261-f1-unmerged',
          sessionId: wsUnmerged.transcriptSessionId,
          signal: new AbortController().signal,
        },
      );
      const gatedBody = JSON.parse(gatedRes.content) as {
        ok: boolean;
        gated: boolean;
        reason: string;
        pendingRepos: Array<{ pendingItems: string[] }>;
      };
      expect(gatedBody.ok).toBe(false);
      expect(gatedBody.gated).toBe(true);
      expect(gatedBody.reason).toBe('delivery_gate_pending_git_changes');
      expect(gatedBody.pendingRepos[0]?.pendingItems).toContain('unmerged_branch');
      expect(app.workSessions.getWorkSession(wsUnmerged.id).worktree?.status).toBe('missing');

      // Case B: completeWorkSession (used by local-delivery-executor via completeSessionFromMain)
      // reconciles a merged/clean absent worktree to 'cleaned'.
      const wsClean = app.workSessions.createWorkSession({
        title: 'Clean removed worktree via completeWorkSession',
        goal: 'Reconcile via completeWorkSession',
        cwd: repoDir,
        preset: 'quick',
      });
      const provB = await app.worktrees.ensureSessionWorktree(wsClean.id, { useWorktree: true });
      await git(repoDir, ['worktree', 'remove', '--force', provB.worktree!.worktreePath]);
      const completed = app.workSessions.completeWorkSession(wsClean.id, {
        verificationSummary: 'Completed via direct path',
        actor: 'user',
      });
      expect(completed.status).toBe('done');
      expect(completed.worktree?.status).toBe('cleaned');
    });
  });

  describe('5. Review findings F-2, F-3, F-4, F-5 regressions', () => {
    it('F-2: concurrent stale-lock reclaim race maintains mutual exclusion and cleans up .reclaim lock', async () => {
      const tmp = await makeTempDir('orc-s261-f2-race-');
      const { repoDir } = await initRepoWithBareRemote(tmp);
      const lockPath = path.join(repoDir, '.git', DELIVERY_LOCK_FILENAME);

      // Plant a stale dead-PID lock
      await fs.writeFile(
        lockPath,
        `${JSON.stringify({
          pid: 999998,
          acquiredAt: new Date(Date.now() - 120_000).toISOString(),
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
          owner: 'dead-race-owner',
          token: 'stale-race-token',
        })}\n`,
        'utf8',
      );

      let active = 0;
      let maxConcurrent = 0;
      let completedCount = 0;

      await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          withRepoDeliveryLock(
            repoDir,
            async () => {
              active += 1;
              maxConcurrent = Math.max(maxConcurrent, active);
              await new Promise((r) => setTimeout(r, 20));
              completedCount += 1;
              active -= 1;
            },
            {
              owner: `S-race-${idx}`,
              waitTimeoutMs: 5_000,
              pollIntervalMs: 10,
              isPidAlive: (pid) => pid === process.pid,
            },
          ),
        ),
      );

      expect(maxConcurrent).toBe(1);
      expect(completedCount).toBe(6);
      await expect(fs.stat(`${lockPath}.reclaim`)).rejects.toThrow();
    });

    it('F-3: parses git -C / cd / explicit remote+refspec for verifyRemoteRefSynced and clears prior rejection when synced', async () => {
      const tmp = await makeTempDir('orc-s261-f3-push-');
      const { repoDir } = await initRepoWithBareRemote(tmp);
      const otherDir = await makeTempDir('orc-s261-f3-other-');

      const parsedC = parseGitPushTargetFromCommand(
        `git -C "${repoDir}" push -u origin HEAD:main && echo ok`,
        otherDir,
      );
      expect(parsedC.cwd).toBe(path.resolve(repoDir));
      expect(parsedC.remote).toBe('origin');
      expect(parsedC.refspec).toBe('HEAD:main');

      const parsedCd = parseGitPushTargetFromCommand(
        `cd '${repoDir}' && git push upstream feat:refs/heads/main`,
        otherDir,
      );
      expect(parsedCd.cwd).toBe(path.resolve(repoDir));
      expect(parsedCd.remote).toBe('upstream');
      expect(parsedCd.refspec).toBe('feat:refs/heads/main');

      // Verify remote sync from a non-existent primaryRoot using command target + fallbackCwd
      const missingWtPath = path.join(tmp, 'deleted-worktree');
      const synced = await verifyRemoteRefSynced(missingWtPath, {
        command: `git -C "${repoDir}" push origin HEAD:main && npm run postcheck`,
        fallbackCwd: repoDir,
      });
      expect(synced.status).toBe('synced');

      // Prior confirmed rejection followed by subsequent ambiguous push -> first pass exposes ambiguousPushOutcome,
      // second pass with remotePushVerification='synced' clears unresolvedPushRejection and returns 'done'.
      const toolExecs = [
        {
          toolName: 'run_command',
          command: `git -C "${repoDir}" push origin main`,
          started: true,
          completed: true,
          exitCode: 1,
          output: ' ! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs',
        },
        {
          toolName: 'run_command',
          command: `git -C "${repoDir}" push origin HEAD:main && echo done`,
          started: true,
          completed: true,
          exitCode: 1,
          output: "The tool's output was truncated due to being too long.",
        },
      ] as const;

      const firstPass = evaluateWorkerOutcome({
        taskKey: 'S261-F3-RETRY',
        taskTitle: 'Rebase and push',
        replyText: '## Summary\nRebased and pushed.',
        toolExecutions: toolExecs,
      });
      expect(firstPass.ambiguousPushOutcome?.command).toContain('push origin HEAD:main');

      const secondPass = evaluateWorkerOutcome({
        taskKey: 'S261-F3-RETRY',
        taskTitle: 'Rebase and push',
        replyText: '## Summary\nRebased and pushed.',
        toolExecutions: toolExecs,
        remotePushVerification: { status: synced.status, detail: synced.detail },
      });
      expect(secondPass.outcome).toBe('done');
      expect(secondPass.errorCategory).toBeUndefined();
    });

    it('F-4: rejects mutating shell commands in isBenignReadOnlyShellDenial and preserves non-exempt denials across recovery turns', async () => {
      for (const cmd of [
        'touch newfile.txt',
        'mkdir -p dist/out',
        'rmdir olddir',
        'ln -s a b',
        'echo secret > out.txt',
        'echo more >> out.txt',
      ]) {
        expect(
          isBenignReadOnlyShellDenial({
            toolName: 'run_command',
            commandSummary: cmd,
            reason: 'readonly_shell_denied',
          }),
          cmd,
        ).toBe(false);
      }

      expect(
        isBenignReadOnlyShellDenial({
          toolName: 'run_command',
          commandSummary: 'git status 2>/dev/null',
          reason: 'readonly_shell_denied',
        }),
      ).toBe(true);

      // Verify runChatWithPermissionRecovery preserves non-exempt deniedPermissions from earlier turns
      let turn = 0;
      const writeDenial = {
        toolName: 'write_file',
        toolTitle: 'Write src/app.ts',
        commandSummary: 'write_file src/app.ts',
        reason: 'workspace_readonly_phase_gate',
      };
      const recovered = await runChatWithPermissionRecovery(
        async () => {
          turn += 1;
          if (turn === 1) {
            return {
              sessionId: 'ses_f4',
              runId: 'run_f4_1',
              reply: { id: 'm1', sessionId: 'ses_f4', role: 'assistant', content: '', createdAt: '' },
              stopReason: 'end_turn',
              warnings: [],
              deniedPermissions: [writeDenial],
            };
          }
          return {
            sessionId: 'ses_f4',
            runId: 'run_f4_2',
            reply: {
              id: 'm2',
              sessionId: 'ses_f4',
              role: 'assistant',
              content: '## Summary\nRecovered summary.',
              createdAt: '',
            },
            stopReason: 'end_turn',
            warnings: [],
            deniedPermissions: [],
          };
        },
        { sessionId: 'ses_f4', input: 'Inspect repo' },
        { canRecover: () => true, maxRecoveries: 1 },
      );

      expect(recovered.recoveries).toBe(1);
      expect(recovered.result.deniedPermissions).toHaveLength(1);
      expect(recovered.result.deniedPermissions?.[0]?.toolName).toBe('write_file');
    });

    it('F-5: Vitest guardrail prevents WorktreeService from provisioning worktrees in the host orc repo even with env: {}', async () => {
      const tmp = await makeTempDir('orc-s261-f5-guard-');
      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: tmp,
        bridge: new FakeBridge(),
        env: {},
      });
      openApps.push(app);
      seedProvider(app);

      const ws = app.workSessions.createWorkSession({
        title: 'Accidental host repo session',
        goal: 'Must be blocked by vitest host repo guardrail',
        cwd: process.cwd(),
      });

      const res = await app.worktrees.ensureSessionWorktree(ws.id, { useWorktree: true });
      expect(res.status).toBe('skipped');
      expect(res.reason).toBe('vitest_host_repo_guard');
    });
  });
});
