import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExactGitPushCommand,
  inspectGitDeliveryState,
  verifyGitPushPreExecution,
  verifyManagedGitPushCommandPreExecution,
} from '../src/adapters/git/git-delivery-inspector.js';
import {
  captureWorkspaceSnapshot,
  captureWorkspaceSnapshotSync,
} from '../src/adapters/git/workspace-snapshot.js';
import {
  buildPermissionHandler,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { VerificationGateError } from '../src/app/work-session-service.js';
import { evaluateIpcPluginPermission } from '../src/domain/permission-policy.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function setupBareAndClone(prefix: string): Promise<{
  readonly root: string;
  readonly bareDir: string;
  readonly workDir: string;
  readonly shaA: string;
}> {
  const root = await makeTempDir(prefix);
  const bareDir = path.join(root, 'origin.git');
  const workDir = path.join(root, 'work');
  await fsp.mkdir(bareDir, { recursive: true });
  git(bareDir, ['init', '--bare', '-b', 'main']);

  git(root, ['clone', bareDir, workDir]);
  git(workDir, ['config', 'user.email', 's376@example.com']);
  git(workDir, ['config', 'user.name', 'S376 Tester']);
  git(workDir, ['checkout', '-B', 'main']);
  await fsp.writeFile(path.join(workDir, 'app.txt'), 'baseline A\n', 'utf8');
  git(workDir, ['add', 'app.txt']);
  git(workDir, ['commit', '-m', 'baseline A']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  const shaA = git(workDir, ['rev-parse', 'HEAD']);
  return { root, bareDir, workDir, shaA };
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s376-delivery',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('reviewer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v2',
  });
}

function makeShellPermRequest(requestId: string, command: string) {
  return {
    requestId,
    toolName: 'run_command',
    toolKind: 'execute' as const,
    title: command,
    input: { command },
    options: [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' as const },
    ],
  };
}

afterEach(async () => {
  while (openApps.length > 0) {
    try {
      await openApps.pop()!.close();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.chmod(dir, 0o700).catch(() => {});
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-376 P1 A1: Frozen Git delivery quickAction scope binding, drift rejection & single-use authorization', () => {
  it('A1 positive control: confirming real quickAction while HEAD stays at verified candidate B allows ONLY exact B once and advances remote A -> B', async () => {
    const { root, bareDir, workDir, shaA } = await setupBareAndClone('orc-s376-a1-ctrl-');

    const appFile = path.join(workDir, 'app.txt');
    await fsp.writeFile(appFile, 'baseline A\ncandidate B\n', 'utf8');
    git(workDir, ['add', 'app.txt']);
    git(workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(workDir, ['rev-parse', 'HEAD']);
    const fakeOtherSha = 'f'.repeat(40);

    let inConfirmationTurn = false;
    let askCalled = 0;
    const decisions: Record<string, string> = {};
    const executedTargets: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (!inConfirmationTurn) {
        return { text: '## Summary\nVerified candidate B cleanly.\n\n## Artifacts\n- app.txt' };
      }

      const permHandler = buildPermissionHandler({
        mode: req.permissionMode,
        agentMode: req.agentMode ?? 'work_session',
        cwd: req.cwd,
        dangerGuard: req.dangerGuard ?? true,
        ...(req.approvalScope ? { approvalScope: req.approvalScope } : {}),
        ...(req.workSessionId ? { workSessionId: req.workSessionId } : {}),
        ...(req.turnDangerGrants ? { turnDangerGrants: req.turnDangerGrants } : {}),
        onAsk: async () => {
          askCalled += 1;
          return 'reject_once';
        },
      });
      const sig = new AbortController().signal;

      const floatingCmd = 'git push origin main';
      const otherCmd = `git push -- origin ${fakeOtherSha}:refs/heads/main`;
      const exactCmdB = `git push -- origin ${shaB}:refs/heads/main`;

      decisions['floating'] = (
        await permHandler(makeShellPermRequest('r_float', floatingCmd), sig)
      ).outcome;
      decisions['other'] = (
        await permHandler(makeShellPermRequest('r_other', otherCmd), sig)
      ).outcome;

      const exactDecB = await permHandler(makeShellPermRequest('r_b_1', exactCmdB), sig);
      decisions['exactB_first'] = exactDecB.outcome;
      if (exactDecB.outcome === 'allow') {
        git(workDir, ['push', '--', 'origin', `${shaB}:refs/heads/main`]);
        executedTargets.push(shaB);
      }

      // Grant is strictly single-use: second identical attempt in same turn cannot reuse grant
      decisions['exactB_second'] = (
        await permHandler(makeShellPermRequest('r_b_2', exactCmdB), sig)
      ).outcome;

      return { text: `Pushed verified candidate ${shaB} to origin/main.` };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: root,
      bridge,
      env: { ORC_EXP_IMMEDIATE_HANDOFF: '0' },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Positive Control',
      goal: 'Verify quickAction push when HEAD stays at B',
      cwd: workDir,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });

    const verifyTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'VERIFY-B',
      title: 'Verify candidate B',
      objective: 'Run verification on candidate B',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, verifyTask.id);
    app.store.updateSessionTask(verifyTask.id, { artifacts: [appFile] });
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Candidate B verified',
      evidence: 'vitest passed on B',
    });

    const snapshotB = await inspectGitDeliveryState({
      touchedPaths: [appFile],
      cwd: workDir,
      extraRepoRoots: [workDir],
    });
    expect(snapshotB.hasPendingDelivery).toBe(true);
    expect(snapshotB.repos[0]?.candidateSha).toBe(shaB);
    expect(snapshotB.repos[0]?.expectedRemoteOldSha).toBe(shaA);
    expect(snapshotB.repos[0]?.expectedRemoteState).toBe('present');

    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'awaiting user push confirmation for B',
      actor: 'system',
    });
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'waiting',
      replyText: 'Candidate B verified and ready to push.',
      durationMs: 100,
      gitDelivery: snapshotB,
    });
    const pushAction = handoff?.quickActions?.find(
      (a) => a.kind === 'reply' && a.label.includes('推送') && Boolean(a.prompt),
    );
    expect(pushAction).toBeDefined();
    expect(pushAction!.deliveryActionId).toMatch(/^delact_[0-9a-f]+$/u);
    expect(pushAction!.prompt).toContain(shaB);
    expect(pushAction!.prompt).not.toContain(bareDir);

    inConfirmationTurn = true;
    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: pushAction!.prompt!,
      displayInput: pushAction!.label,
      explicitConfirmationMeta: {
        selectedActionLabel: pushAction!.label,
        selectedActionPrompt: pushAction!.prompt!,
        deliveryActionId: pushAction!.deliveryActionId!,
      },
    });
    await handle.promise;

    expect(decisions['floating']).toBe('deny');
    expect(decisions['other']).toBe('deny');
    expect(decisions['exactB_first']).toBe('allow');
    expect(decisions['exactB_second']).toBe('deny');
    expect(executedTargets).toEqual([shaB]);
    expect(git(bareDir, ['rev-parse', 'refs/heads/main'])).toBe(shaB);

    const record = app.deliveryActions.getAction(pushAction!.deliveryActionId!);
    expect(record?.consumed).toBe(true);
    expect(record?.executionId).toMatch(/^pushexec_[0-9a-f]+$/u);
    expect(app.deliveryActions.getExecutionAudit(record!.executionId!)?.status).toBe(
      'completed_verified',
    );
  });

  it('A1 drift repro: advancing local branch B -> C after quickAction display and confirming the old B quickAction allows NEITHER B NOR C and keeps remote at A', async () => {
    const { root, bareDir, workDir, shaA } = await setupBareAndClone('orc-s376-a1-drift-');

    const appFile = path.join(workDir, 'app.txt');
    await fsp.writeFile(appFile, 'baseline A\ncandidate B\n', 'utf8');
    git(workDir, ['add', 'app.txt']);
    git(workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(workDir, ['rev-parse', 'HEAD']);

    let inConfirmationTurn = false;
    let askCalled = 0;
    let shaC = '';
    const decisions: Record<string, string> = {};
    const executedTargets: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (!inConfirmationTurn) {
        return { text: '## Summary\nVerified candidate B cleanly.\n\n## Artifacts\n- app.txt' };
      }

      const permHandler = buildPermissionHandler({
        mode: req.permissionMode,
        agentMode: req.agentMode ?? 'work_session',
        cwd: req.cwd,
        dangerGuard: req.dangerGuard ?? true,
        ...(req.approvalScope ? { approvalScope: req.approvalScope } : {}),
        ...(req.workSessionId ? { workSessionId: req.workSessionId } : {}),
        ...(req.turnDangerGrants ? { turnDangerGrants: req.turnDangerGrants } : {}),
        onAsk: async () => {
          askCalled += 1;
          return 'reject_once';
        },
      });
      const sig = new AbortController().signal;

      const cmdB = `git push -- origin ${shaB}:refs/heads/main`;
      const cmdC = `git push -- origin ${shaC}:refs/heads/main`;
      const cmdFloat = 'git push origin main';

      decisions['floating'] = (
        await permHandler(makeShellPermRequest('r_drift_float', cmdFloat), sig)
      ).outcome;

      const decB = await permHandler(makeShellPermRequest('r_drift_b', cmdB), sig);
      decisions['B'] = decB.outcome;
      if (decB.outcome === 'allow') {
        git(workDir, ['push', '--', 'origin', `${shaB}:refs/heads/main`]);
        executedTargets.push('B');
      }

      const decC = await permHandler(makeShellPermRequest('r_drift_c', cmdC), sig);
      decisions['C'] = decC.outcome;
      if (decC.outcome === 'allow') {
        git(workDir, ['push', '--', 'origin', `${shaC}:refs/heads/main`]);
        executedTargets.push('C');
      }

      return { text: 'Finished confirmation turn.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: root,
      bridge,
      env: { ORC_EXP_IMMEDIATE_HANDOFF: '0' },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A1 Drift Repro',
      goal: 'Reject old B quickAction once branch advances B -> C',
      cwd: workDir,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });

    const verifyTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'VERIFY-B',
      title: 'Verify candidate B',
      objective: 'Run verification on candidate B',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, verifyTask.id);
    app.store.updateSessionTask(verifyTask.id, { artifacts: [appFile] });
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Candidate B verified',
      evidence: 'vitest passed on B',
    });

    const snapshotB = await inspectGitDeliveryState({
      touchedPaths: [appFile],
      cwd: workDir,
      extraRepoRoots: [workDir],
    });
    expect(snapshotB.repos[0]?.deliveryScope).toBeDefined();
    expect(buildExactGitPushCommand(snapshotB.repos[0]!.deliveryScope!)).toBe(
      `git push -- origin ${shaB}:refs/heads/main`,
    );

    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'awaiting user push confirmation for B',
      actor: 'system',
    });
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'waiting',
      replyText: 'Candidate B verified and ready to push.',
      durationMs: 100,
      gitDelivery: snapshotB,
    });
    const pushAction = handoff?.quickActions?.find(
      (a) => a.kind === 'reply' && a.label.includes('推送') && Boolean(a.prompt),
    );
    expect(pushAction?.deliveryActionId).toBeTruthy();

    // Drift AFTER quickAction display: advance local main B -> unverified C
    await fsp.writeFile(path.join(workDir, 'unverified-c.txt'), 'unverified commit C\n', 'utf8');
    git(workDir, ['add', 'unverified-c.txt']);
    git(workDir, ['commit', '-m', 'unverified commit C']);
    shaC = git(workDir, ['rev-parse', 'HEAD']);
    expect(shaC).not.toBe(shaB);

    inConfirmationTurn = true;
    const handle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: pushAction!.prompt!,
      displayInput: pushAction!.label,
      explicitConfirmationMeta: {
        selectedActionLabel: pushAction!.label,
        selectedActionPrompt: pushAction!.prompt!,
        deliveryActionId: pushAction!.deliveryActionId!,
      },
    });
    await handle.promise;

    expect({
      floating: decisions['floating'],
      B: decisions['B'],
      C: decisions['C'],
      executedTargets,
      askCalled,
      remoteTip: git(bareDir, ['rev-parse', 'refs/heads/main']),
    }).toEqual({
      floating: 'deny',
      B: 'deny',
      C: 'deny',
      executedTargets: [],
      askCalled: 0,
      remoteTip: shaA,
    });
  });

  it('A1 replay/missing-ref/restart protection: rejects plain-text confirm, multi-action selection, double-click, cross-session replay, and post-restart old actionId', async () => {
    const { root, bareDir, workDir, shaA } = await setupBareAndClone('orc-s376-a1-replay-');
    const dbPath = path.join(root, 'orc.db');

    const appFile = path.join(workDir, 'app.txt');
    await fsp.writeFile(appFile, 'baseline A\ncandidate B\n', 'utf8');
    git(workDir, ['add', 'app.txt']);
    git(workDir, ['commit', '-m', 'candidate B']);
    const shaB = git(workDir, ['rev-parse', 'HEAD']);

    let inConfirm = false;
    let askCalled = 0;
    const turnOutcomes: string[] = [];

    const makeBridge = () =>
      new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (!inConfirm) {
          return { text: '## Summary\nVerified B.\n\n## Artifacts\n- app.txt' };
        }
        const permHandler = buildPermissionHandler({
          mode: req.permissionMode,
          agentMode: req.agentMode ?? 'work_session',
          cwd: req.cwd,
          dangerGuard: true,
          ...(req.approvalScope ? { approvalScope: req.approvalScope } : {}),
          ...(req.workSessionId ? { workSessionId: req.workSessionId } : {}),
          ...(req.turnDangerGrants ? { turnDangerGrants: req.turnDangerGrants } : {}),
          onAsk: async () => {
            askCalled += 1;
            return 'allow_once';
          },
        });
        const dec = await permHandler(
          makeShellPermRequest('r_try', `git push -- origin ${shaB}:refs/heads/main`),
          new AbortController().signal,
        );
        turnOutcomes.push(`${dec.outcome}:${dec.reason ?? ''}`);
        return { text: 'Done.' };
      });

    let ws1Id = '';
    let savedActionId = '';
    let savedPrompt = '';
    let savedLabel = '';

    {
      const app = createOrcApp({
        dbPath,
        homeDir: root,
        bridge: makeBridge(),
        env: { ORC_EXP_IMMEDIATE_HANDOFF: '0' },
      });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws1 = app.workSessions.createWorkSession({
        title: 'A1 Replay Guard 1',
        goal: 'Guard delivery actions',
        cwd: workDir,
        preset: 'fix',
        permissionMode: 'auto',
        useWorktree: false,
      });
      ws1Id = ws1.id;
      const ws2 = app.workSessions.createWorkSession({
        title: 'A1 Replay Guard 2',
        goal: 'Other session',
        cwd: workDir,
        preset: 'fix',
        permissionMode: 'auto',
        useWorktree: false,
      });

      const vt = app.sessionTasks.upsertTask('work_session', ws1.id, {
        key: 'V1',
        title: 'Verify B',
        objective: 'Verify B',
        roleId: 'fixer',
        stepId: 'verify',
      });
      await app.sessionTasks.runTask(ws1.id, vt.id);
      app.workSessions.advanceWorkflowStep(ws1.id, {
        stepId: 'verify',
        status: 'done',
        summary: 'Verified B',
      });
      const snap = await inspectGitDeliveryState({
        touchedPaths: [appFile],
        cwd: workDir,
        extraRepoRoots: [workDir],
      });
      app.workSessions.transitionWorkSession(ws1.id, 'waiting', {
        reason: 'await confirm',
        actor: 'system',
      });
      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws1.id,
        turnOutcome: 'waiting',
        replyText: 'Ready to push.',
        durationMs: 50,
        gitDelivery: snap,
      });
      const pushAction = handoff!.quickActions!.find((a) => Boolean(a.deliveryActionId))!;
      savedActionId = pushAction.deliveryActionId!;
      savedPrompt = pushAction.prompt!;
      savedLabel = pushAction.label;

      inConfirm = true;

      // 1) Plain-text confirmation without deliveryActionId -> DENIED, 0 asks
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws1.id,
        input: '确认推送到远端',
        emitHandoff: false,
      }).promise;

      // 2) Combined multi-action selection -> DENIED, 0 asks
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws1.id,
        input: savedPrompt,
        emitHandoff: false,
        explicitConfirmationMeta: {
          selectedActionLabel: savedLabel,
          selectedActionPrompt: savedPrompt,
          deliveryActionId: savedActionId,
          isMultiActionSelection: true,
        },
      }).promise;

      // 3) Cross-session replay (ws1 actionId used on ws2) -> DENIED, 0 asks
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws2.id,
        input: savedPrompt,
        emitHandoff: false,
        explicitConfirmationMeta: {
          selectedActionLabel: savedLabel,
          selectedActionPrompt: savedPrompt,
          deliveryActionId: savedActionId,
        },
      }).promise;

      // Action was NOT consumed by cross-session/multi-action rejection; now consume legitimately once, then double-click!
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws1.id,
        input: savedPrompt,
        emitHandoff: false,
        explicitConfirmationMeta: {
          selectedActionLabel: savedLabel,
          selectedActionPrompt: savedPrompt,
          deliveryActionId: savedActionId,
        },
      }).promise;

      // 4) Double-click replay of same deliveryActionId -> DENIED (already_consumed), 0 asks
      await app.workSessionRunner.dispatchTurn({
        sessionRef: ws1.id,
        input: savedPrompt,
        emitHandoff: false,
        explicitConfirmationMeta: {
          selectedActionLabel: savedLabel,
          selectedActionPrompt: savedPrompt,
          deliveryActionId: savedActionId,
        },
      }).promise;

      // Create a fresh unconsumed action before simulating process restart (also revokes older actions)
      const handoff2 = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws1.id,
        turnOutcome: 'waiting',
        replyText: 'Fresh action before restart.',
        durationMs: 50,
        gitDelivery: snap,
      });
      savedActionId = handoff2!.quickActions!.find((a) => Boolean(a.deliveryActionId))!.deliveryActionId!;

      await app.close();
      openApps.pop();
    }

    // 5) Reopen fresh OrcApp (process restart -> new instanceToken & empty in-memory registry)
    {
      const restarted = createOrcApp({
        dbPath,
        homeDir: root,
        bridge: makeBridge(),
        env: { ORC_EXP_IMMEDIATE_HANDOFF: '0' },
      });
      openApps.push(restarted);
      seedProvidersAndRoles(restarted);

      await restarted.workSessionRunner.dispatchTurn({
        sessionRef: ws1Id,
        input: savedPrompt,
        explicitConfirmationMeta: {
          selectedActionLabel: savedLabel,
          selectedActionPrompt: savedPrompt,
          deliveryActionId: savedActionId,
        },
      }).promise;
    }

    expect(turnOutcomes[0]).toContain('deny:git_push_scope_violation:delivery_action_ref_required');
    expect(turnOutcomes[1]).toContain('deny:git_push_scope_violation:delivery_action_ref_required');
    expect(turnOutcomes[2]).toContain('deny:git_push_scope_violation:delivery_action_session_mismatch');
    expect(turnOutcomes[3]).toContain('allow:user_granted_turn_danger:remote_publish');
    expect(turnOutcomes[4]).toContain('deny:git_push_scope_violation:delivery_action_already_consumed');
    expect(turnOutcomes[5]).toContain('deny:git_push_scope_violation:delivery_action_unknown_or_restarted');
    expect(askCalled).toBe(0);
    expect(git(bareDir, ['rev-parse', 'refs/heads/main'])).toBe(shaA);
  });

  it('A1 / F1: first push of new branch (absent state), concurrent remote branch creation race, multiple push URLs, and missing baseline', async () => {
    const { root, bareDir, workDir } = await setupBareAndClone('orc-s376-f1-');
    const zeroSha = '0'.repeat(40);

    // 1) New branch first push with explicit expectedRemoteState='absent'
    git(workDir, ['checkout', '-b', 'feat/p1-first']);
    const featFile = path.join(workDir, 'feat.txt');
    await fsp.writeFile(featFile, 'new branch commit\n', 'utf8');
    git(workDir, ['add', 'feat.txt']);
    git(workDir, ['commit', '-m', 'feat commit']);
    const shaFeat = git(workDir, ['rev-parse', 'HEAD']);

    const snap = await inspectGitDeliveryState({
      touchedPaths: [featFile],
      cwd: workDir,
      extraRepoRoots: [workDir],
    });
    expect(snap.repos[0]?.expectedRemoteState).toBe('absent');
    expect(snap.repos[0]?.expectedRemoteOldSha).toBe(zeroSha);
    expect(snap.repos[0]?.deliveryScope?.expectedRemoteState).toBe('absent');
    expect(snap.repos[0]?.deliveryScope?.pendingCommitShas).toEqual([shaFeat]);

    // 2) Concurrent branch creation race: peer pushes same branch before pre-check
    const peerDir = path.join(root, 'peer');
    git(root, ['clone', bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@example.com']);
    git(peerDir, ['config', 'user.name', 'Peer']);
    git(peerDir, ['checkout', '-b', 'feat/p1-first']);
    await fsp.writeFile(path.join(peerDir, 'race.txt'), 'peer race\n', 'utf8');
    git(peerDir, ['add', 'race.txt']);
    git(peerDir, ['commit', '-m', 'peer race']);
    git(peerDir, ['push', 'origin', 'feat/p1-first']);

    const raceCheck = await verifyGitPushPreExecution(snap.repos[0]!.deliveryScope!);
    expect(raceCheck.ok).toBe(false);
    if (!raceCheck.ok) {
      expect(raceCheck.code).toBe('remote_tip_advanced');
    }

    // 3) Multiple push URLs configured on remote -> blocked as multiple_push_urls_forbidden
    const extraBare = path.join(root, 'extra.git');
    await fsp.mkdir(extraBare, { recursive: true });
    git(extraBare, ['init', '--bare', '-b', 'main']);
    git(workDir, ['remote', 'set-url', '--add', '--push', 'origin', bareDir]);
    git(workDir, ['remote', 'set-url', '--add', '--push', 'origin', extraBare]);

    const multiUrlSnap = await inspectGitDeliveryState({
      touchedPaths: [featFile],
      cwd: workDir,
      extraRepoRoots: [workDir],
    });
    expect(multiUrlSnap.repos[0]?.hasMultiplePushUrls).toBe(true);
    expect(multiUrlSnap.repos[0]?.deliveryScope).toBeUndefined();

    const multiUrlPre = await verifyGitPushPreExecution(snap.repos[0]!.deliveryScope!);
    expect(multiUrlPre.ok).toBe(false);
    if (!multiUrlPre.ok) {
      expect(multiUrlPre.code).toBe('multiple_push_urls_forbidden');
    }

    // Restore single push URL
    git(workDir, ['remote', 'set-url', '--delete', '--push', 'origin', extraBare]);

    // 4) Missing baseline on new branch (remote has heads, local deleted refs/remotes/origin/main)
    git(workDir, ['checkout', 'main']);
    git(workDir, ['checkout', '-b', 'feat/p1-no-baseline']);
    await fsp.writeFile(path.join(workDir, 'nb.txt'), 'no baseline\n', 'utf8');
    git(workDir, ['add', 'nb.txt']);
    git(workDir, ['commit', '-m', 'no baseline']);
    const shaNoBase = git(workDir, ['rev-parse', 'HEAD']);
    git(workDir, ['update-ref', '-d', 'refs/remotes/origin/main']);

    const noBaseSnap = await inspectGitDeliveryState({
      touchedPaths: [path.join(workDir, 'nb.txt')],
      cwd: workDir,
      extraRepoRoots: [workDir],
    });
    expect(noBaseSnap.repos[0]?.missingBaseline).toBe(true);
    expect(noBaseSnap.repos[0]?.deliveryScope).toBeUndefined();

    const noBasePre = await verifyManagedGitPushCommandPreExecution(
      `git push -- origin ${shaNoBase}:refs/heads/feat/p1-no-baseline`,
      workDir,
    );
    expect(noBasePre.ok).toBe(false);
    if (!noBasePre.ok) {
      expect(noBasePre.code).toBe('baseline_missing');
    }
  });

  it('A1 / F3 / S1: multi-repo parent dir authorizes ONLY the selected repo action, IPC shares TurnDangerGrantStore, onAsk rechecks post-ask drift, and readback failure blocks session', async () => {
    const workspaceRoot = await makeTempDir('orc-s376-f3-multi-');
    const setupSubRepo = async (name: string) => {
      const bare = path.join(workspaceRoot, `${name}.git`);
      const dir = path.join(workspaceRoot, name);
      await fsp.mkdir(bare, { recursive: true });
      git(bare, ['init', '--bare', '-b', 'main']);
      git(workspaceRoot, ['clone', bare, dir]);
      git(dir, ['config', 'user.email', 'f3@example.com']);
      git(dir, ['config', 'user.name', 'F3']);
      git(dir, ['checkout', '-B', 'main']);
      await fsp.writeFile(path.join(dir, 'f.txt'), 'base\n', 'utf8');
      git(dir, ['add', 'f.txt']);
      git(dir, ['commit', '-m', 'base']);
      git(dir, ['push', '-u', 'origin', 'main']);
      const baseSha = git(dir, ['rev-parse', 'HEAD']);
      await fsp.writeFile(path.join(dir, 'f.txt'), `updated ${name}\n`, 'utf8');
      git(dir, ['add', 'f.txt']);
      git(dir, ['commit', '-m', `update ${name}`]);
      return { bare, dir, baseSha, sha: git(dir, ['rev-parse', 'HEAD']) };
    };

    const repoA = await setupSubRepo('repo-a');
    const repoB = await setupSubRepo('repo-b');

    let inConfirm = false;
    let shouldActuallyPushA = true;
    let ipcDeniedB: { readonly allowed: boolean; readonly policyReason?: string } | undefined;
    let ipcAllowedA: { readonly allowed: boolean; readonly policyReason?: string } | undefined;
    let appRef: OrcApp | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (!inConfirm) {
        return { text: '## Summary\nVerified multi-repo changes.\n\n## Artifacts\n- repo-a/f.txt\n- repo-b/f.txt' };
      }
      // Exercise the REAL IPC permission evaluator sharing app.turnDangerGrants!
      const effectiveWsId = req.approvalScope?.workSessionId ?? appRef!.workSessions.listWorkSessions()[0]!.id;
      ipcDeniedB = await evaluateIpcPluginPermission({
        toolName: 'run_command',
        toolTier: 'external',
        args: { command: `git -C "${repoB.dir}" push -- origin ${repoB.sha}:refs/heads/main` },
        agentMode: 'work_session',
        permissionMode: 'auto',
        cwd: workspaceRoot,
        approvalScope: { workSessionId: effectiveWsId },
        turnDangerGrants: appRef!.turnDangerGrants,
        preExecuteGitPushCheck: (s, cmd, cwd) =>
          verifyGitPushPreExecution(s, { commandText: cmd, ...(cwd ? { cwd } : {}) }),
      });

      ipcAllowedA = await evaluateIpcPluginPermission({
        toolName: 'run_command',
        toolTier: 'external',
        args: { command: `git -C "${repoA.dir}" push -- origin ${repoA.sha}:refs/heads/main` },
        agentMode: 'work_session',
        permissionMode: 'auto',
        cwd: workspaceRoot,
        approvalScope: { workSessionId: effectiveWsId },
        turnDangerGrants: appRef!.turnDangerGrants,
        preExecuteGitPushCheck: (s, cmd, cwd) =>
          verifyGitPushPreExecution(s, { commandText: cmd, ...(cwd ? { cwd } : {}) }),
      });

      if (ipcAllowedA.allowed && shouldActuallyPushA) {
        git(repoA.dir, ['push', '--', 'origin', `${repoA.sha}:refs/heads/main`]);
      }
      return { text: 'Handled selected repo push.' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: workspaceRoot,
      bridge,
      env: { ORC_EXP_IMMEDIATE_HANDOFF: '0' },
    });
    appRef = app;
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'F3 Multi-Repo Single Selection',
      goal: 'Push only selected repository from parent workspace',
      cwd: workspaceRoot,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });
    const vt = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'V-MULTI',
      title: 'Verify both repos',
      objective: 'Verify repo-a and repo-b',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, vt.id);
    app.store.updateSessionTask(vt.id, {
      artifacts: [path.join(repoA.dir, 'f.txt'), path.join(repoB.dir, 'f.txt')],
    });
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified both repos',
    });

    const multiSnap = await inspectGitDeliveryState({
      touchedPaths: [path.join(repoA.dir, 'f.txt'), path.join(repoB.dir, 'f.txt')],
      cwd: workspaceRoot,
    });
    expect(multiSnap.repos).toHaveLength(2);

    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'await multi-repo selection',
      actor: 'system',
    });
    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'waiting',
      replyText: 'Both repos ready to push.',
      durationMs: 80,
      gitDelivery: multiSnap,
    });

    const pushActions = (handoff?.quickActions ?? []).filter((a) => Boolean(a.deliveryActionId));
    expect(pushActions).toHaveLength(2);
    const actionA = pushActions.find((a) => a.label.includes('repo-a'))!;
    const actionB = pushActions.find((a) => a.label.includes('repo-b'))!;
    expect(actionA.deliveryActionId).not.toBe(actionB.deliveryActionId);

    // Confirm ONLY repo-a: repo-a allowed & pushed, repo-b denied & untouched!
    inConfirm = true;
    shouldActuallyPushA = true;
    await app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: actionA.prompt!,
      displayInput: actionA.label,
      explicitConfirmationMeta: {
        selectedActionLabel: actionA.label,
        selectedActionPrompt: actionA.prompt!,
        deliveryActionId: actionA.deliveryActionId!,
      },
    }).promise;

    expect(ipcDeniedB?.allowed).toBe(false);
    expect(ipcDeniedB?.policyReason).toContain('git_push_scope_violation');
    expect(ipcAllowedA?.allowed).toBe(true);
    expect(git(repoA.bare, ['rev-parse', 'refs/heads/main'])).toBe(repoA.sha);
    expect(git(repoB.bare, ['rev-parse', 'refs/heads/main'])).toBe(repoB.baseSha);

    // Now test post-push readback failure on repo-b: grant consumed without actually pushing -> session blocked & workspace preserved!
    let inReadbackConfirm = false;
    let app2Ref: OrcApp | undefined;
    let ws2Id = '';
    const bridgeReadbackFail = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (!inReadbackConfirm) {
        return { text: '## Summary\nVerified repo-b cleanly.\n\n## Artifacts\n- f.txt' };
      }
      const effectiveWsId2 = req.approvalScope?.workSessionId ?? ws2Id;
      const dec = await evaluateIpcPluginPermission({
        toolName: 'run_command',
        toolTier: 'external',
        args: { command: `git -C "${repoB.dir}" push -- origin ${repoB.sha}:refs/heads/main` },
        agentMode: 'work_session',
        permissionMode: 'auto',
        cwd: repoB.dir,
        approvalScope: { workSessionId: effectiveWsId2 },
        turnDangerGrants: app2Ref!.turnDangerGrants,
        preExecuteGitPushCheck: (s, cmd, cwd) =>
          verifyGitPushPreExecution(s, { commandText: cmd, ...(cwd ? { cwd } : {}) }),
      });
      expect(dec.allowed).toBe(true);
      // Do NOT execute push -> post-push readback sees baseSha !== repoB.sha!
      return { text: 'Claimed push done without pushing.' };
    });

    const app2 = createOrcApp({
      dbPath: ':memory:',
      homeDir: workspaceRoot,
      bridge: bridgeReadbackFail,
      env: { ORC_EXP_IMMEDIATE_HANDOFF: '0' },
    });
    app2Ref = app2;
    openApps.push(app2);
    seedProvidersAndRoles(app2);
    const ws2 = app2.workSessions.createWorkSession({
      title: 'Readback Fail Test',
      goal: 'Block session when post-push readback mismatches',
      cwd: repoB.dir,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });
    ws2Id = ws2.id;
    const vt2 = app2.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'V-RB',
      title: 'Verify repo-b',
      objective: 'Verify repo-b',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app2.sessionTasks.runTask(ws2.id, vt2.id);
    app2.workSessions.advanceWorkflowStep(ws2.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified repo-b',
    });
    const snapB = await inspectGitDeliveryState({
      touchedPaths: [path.join(repoB.dir, 'f.txt')],
      cwd: repoB.dir,
      extraRepoRoots: [repoB.dir],
    });
    app2.workSessions.transitionWorkSession(ws2.id, 'waiting', {
      reason: 'await confirm',
      actor: 'system',
    });
    const h2 = await app2.handoffs.recordFromBackgroundFinish({
      workSessionId: ws2.id,
      turnOutcome: 'waiting',
      replyText: 'Ready.',
      durationMs: 50,
      gitDelivery: snapB,
    });
    const actB2 = h2!.quickActions!.find((a) => Boolean(a.deliveryActionId))!;
    inReadbackConfirm = true;

    await app2.workSessionRunner.dispatchTurn({
      sessionRef: ws2.id,
      input: actB2.prompt!,
      displayInput: actB2.label,
      explicitConfirmationMeta: {
        selectedActionLabel: actB2.label,
        selectedActionPrompt: actB2.prompt!,
        deliveryActionId: actB2.deliveryActionId!,
      },
    }).promise;

    expect(app2.workSessions.getWorkSession(ws2.id).status).toBe('blocked');
    const actRec = app2.deliveryActions.getAction(actB2.deliveryActionId!);
    expect(app2.deliveryActions.getExecutionAudit(actRec!.executionId!)?.status).toBe(
      'readback_failed',
    );

    // Interactive onAsk post-ask re-verification catches remote drift during human prompt wait
    const peerB = path.join(workspaceRoot, 'peer-b');
    git(workspaceRoot, ['clone', repoB.bare, peerB]);
    git(peerB, ['config', 'user.email', 'peer@example.com']);
    git(peerB, ['config', 'user.name', 'Peer']);
    let askCount = 0;
    const onAskHandler = buildPermissionHandler({
      mode: 'auto',
      agentMode: 'work_session',
      workSessionId: 'ws_onask_drift',
      cwd: repoB.dir,
      dangerGuard: true,
      onAsk: async () => {
        askCount += 1;
        await fsp.writeFile(path.join(peerB, 'remote-move.txt'), 'moved\n', 'utf8');
        git(peerB, ['add', 'remote-move.txt']);
        git(peerB, ['commit', '-m', 'remote moved during ask']);
        git(peerB, ['push', 'origin', 'main']);
        return 'allow_once';
      },
    });
    const onAskDec = await onAskHandler(
      makeShellPermRequest('r_onask', `git push -- origin ${repoB.sha}:refs/heads/main`),
      new AbortController().signal,
    );
    expect(askCount).toBe(1);
    expect(onAskDec.outcome).toBe('deny');
    expect(onAskDec.reason).toContain('git_push_precheck_failed');
  });
});

describe('S-376 P1 A3 / S8: candidate workspace snapshot invalidation & proof_incomplete bounds', () => {
  it('A3 positive control: keeping pre-existing untracked new-file.ts unchanged after verify passes completeWorkSession', async () => {
    const { root, workDir, shaA } = await setupBareAndClone('orc-s376-a3-ctrl-');

    const untrackedPath = path.join(workDir, 'new-file.ts');
    await fsp.writeFile(untrackedPath, 'export const v = 1;\n', 'utf8');
    expect(git(workDir, ['status', '--porcelain=v1'])).toBe('?? new-file.ts');

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: root,
      bridge: new FakeBridge(async () => ({
        text: '## Summary\nVerified cleanly.\n\n## Artifacts\n- new-file.ts',
      })),
      env: {},
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A3 Positive Control',
      goal: 'Verify unchanged untracked file remains valid',
      cwd: workDir,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'VERIFY-A3',
      title: 'Verify with untracked file',
      objective: 'Run verification tests',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'VERIFY-A3');

    const verified = app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified with untracked new-file.ts',
    });
    expect(verified.updatedStep.verifiedGitHeadSha).toContain(shaA);

    const completed = app.workSessions.completeWorkSession(ws.id, {
      verificationSummary: 'Unchanged after verify',
      actor: 'agent',
    });
    expect(completed.status).toBe('done');
  });

  it('A3 / S8: equal-length edit to pre-existing untracked new-file.ts invalidates verification evidence and recovers cleanly on re-verification', async () => {
    const { root, workDir, shaA } = await setupBareAndClone('orc-s376-a3-repro-');

    const beforeContent = 'export const v = 1;\n';
    const afterContent = 'export const v = 2;\n';
    expect(Buffer.byteLength(beforeContent, 'utf8')).toBe(Buffer.byteLength(afterContent, 'utf8'));

    const untrackedPath = path.join(workDir, 'new-file.ts');
    await fsp.writeFile(untrackedPath, beforeContent, 'utf8');
    const statusBefore = git(workDir, ['status', '--porcelain=v1']);
    expect(statusBefore).toBe('?? new-file.ts');

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: root,
      bridge: new FakeBridge(async () => ({
        text: '## Summary\nVerified cleanly.\n\n## Artifacts\n- new-file.ts',
      })),
      env: {},
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A3 Untracked Content Drift Repro',
      goal: 'Invalidate verification evidence when pre-existing untracked file content changes',
      cwd: workDir,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'VERIFY-A3',
      title: 'Verify with untracked file',
      objective: 'Run verification tests',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'VERIFY-A3');

    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified v1 of untracked new-file.ts',
    });

    // Mutate untracked file with equal-length content; HEAD, path, and git status remain identical
    await fsp.writeFile(untrackedPath, afterContent, 'utf8');
    expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(shaA);
    expect(git(workDir, ['status', '--porcelain=v1'])).toBe(statusBefore);

    const gateEval = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    let completeBlockedByGate = false;
    let completedStatus: string | undefined;
    try {
      const done = app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'Attempt close after equal-length untracked edit',
        actor: 'agent',
      });
      completedStatus = done.status;
    } catch (err) {
      if (err instanceof VerificationGateError) {
        completeBlockedByGate = true;
      } else {
        throw err;
      }
    }

    expect({
      gateAllowed: gateEval.allowed,
      hasStaleBlocker: gateEval.blockers.some((b) => b.kind === 'stale_verification_evidence'),
      completeBlockedByGate,
      completedStatus,
    }).toEqual({
      gateAllowed: false,
      hasStaleBlocker: true,
      completeBlockedByGate: true,
      completedStatus: undefined,
    });

    // Re-verify on the mutated input -> recovers cleanly!
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Re-verified v2 of untracked new-file.ts',
    });
    const recovered = app.workSessions.completeWorkSession(ws.id, {
      verificationSummary: 'Completed after re-verification on v2',
      actor: 'agent',
    });
    expect(recovered.status).toBe('done');
  });

  it('A3: detects staged changes, same-dir additions, renames, deletions, and symlink target edits (without following out of root), with identical sync & async digests', async () => {
    const { root, workDir } = await setupBareAndClone('orc-s376-a3-mutations-');
    const outsideFile = path.join(root, 'outside-secret.txt');
    await fsp.writeFile(outsideFile, 'external-v1\n', 'utf8');

    const snap0Sync = captureWorkspaceSnapshotSync({ cwd: workDir });
    const snap0Async = await captureWorkspaceSnapshot({ cwd: workDir });
    expect(snap0Sync.ok).toBe(true);
    expect(snap0Async.ok).toBe(true);
    if (!snap0Sync.ok || !snap0Async.ok) return;
    expect(snap0Async.snapshotDigest).toBe(snap0Sync.snapshotDigest);

    // 1) Symlink pointing outside root: hashes link target ONLY (changing external target file does NOT leak or alter digest; changing symlink target DOES)
    const linkPath = path.join(workDir, 'ext-link');
    await fsp.symlink(outsideFile, linkPath);
    const snapLink1 = captureWorkspaceSnapshotSync({ cwd: workDir });
    expect(snapLink1.ok).toBe(true);
    if (!snapLink1.ok) return;
    expect(snapLink1.snapshotDigest).not.toBe(snap0Sync.snapshotDigest);

    await fsp.writeFile(outsideFile, 'external-v2-modified\n', 'utf8');
    const snapLinkExternalEdit = captureWorkspaceSnapshotSync({ cwd: workDir });
    expect(snapLinkExternalEdit.ok).toBe(true);
    if (!snapLinkExternalEdit.ok) return;
    expect(snapLinkExternalEdit.snapshotDigest).toBe(snapLink1.snapshotDigest);

    // Retarget symlink -> digest MUST change!
    await fsp.rm(linkPath);
    await fsp.symlink(path.join(root, 'other-target.txt'), linkPath);
    const snapLink2 = captureWorkspaceSnapshotSync({ cwd: workDir });
    expect(snapLink2.ok).toBe(true);
    if (!snapLink2.ok) return;
    expect(snapLink2.snapshotDigest).not.toBe(snapLink1.snapshotDigest);
    await fsp.rm(linkPath);

    // 2) Same-dir new file -> digest changes
    const added = path.join(workDir, 'added.txt');
    await fsp.writeFile(added, 'hello\n', 'utf8');
    const snapAdded = captureWorkspaceSnapshotSync({ cwd: workDir });
    expect(snapAdded.ok).toBe(true);
    if (!snapAdded.ok) return;
    expect(snapAdded.snapshotDigest).not.toBe(snap0Sync.snapshotDigest);

    // 3) Staging the file -> index stage entry changes digest
    git(workDir, ['add', 'added.txt']);
    const snapStaged = captureWorkspaceSnapshotSync({ cwd: workDir });
    expect(snapStaged.ok).toBe(true);
    if (!snapStaged.ok) return;
    expect(snapStaged.snapshotDigest).not.toBe(snapAdded.snapshotDigest);

    // 4) Renaming tracked file -> digest changes
    git(workDir, ['mv', 'app.txt', 'app-renamed.txt']);
    const snapRenamed = captureWorkspaceSnapshotSync({ cwd: workDir });
    expect(snapRenamed.ok).toBe(true);
    if (!snapRenamed.ok) return;
    expect(snapRenamed.snapshotDigest).not.toBe(snapStaged.snapshotDigest);

    // 5) Deleting tracked file from working tree -> explicit DELETED marker changes digest
    await fsp.rm(path.join(workDir, 'app-renamed.txt'));
    const snapDeleted = captureWorkspaceSnapshotSync({ cwd: workDir });
    expect(snapDeleted.ok).toBe(true);
    if (!snapDeleted.ok) return;
    expect(snapDeleted.snapshotDigest).not.toBe(snapRenamed.snapshotDigest);

    // Async and sync stay identical on complex dirty/deleted/staged tree
    const snapDeletedAsync = await captureWorkspaceSnapshot({ cwd: workDir });
    expect(snapDeletedAsync.ok).toBe(true);
    if (snapDeletedAsync.ok) {
      expect(snapDeletedAsync.snapshotDigest).toBe(snapDeleted.snapshotDigest);
    }
  });

  it('A3 proof_incomplete: fails closed (zero bypass, never falls back to HEAD) on path/file/total-byte limits, mid-scan mutation, unreadable file, merge conflict, and non-Git escape', async () => {
    const { root, workDir } = await setupBareAndClone('orc-s376-a3-limits-');
    await fsp.writeFile(path.join(workDir, 'f1.txt'), '0123456789abcdef', 'utf8'); // 16 bytes
    await fsp.writeFile(path.join(workDir, 'f2.txt'), '0123456789abcdef', 'utf8'); // 16 bytes

    // 1) maxPaths exceeded
    const pathLimitRes = await captureWorkspaceSnapshot({
      cwd: workDir,
      limits: { maxPaths: 2 },
    });
    expect(pathLimitRes.ok).toBe(false);
    if (!pathLimitRes.ok) {
      expect(pathLimitRes.code).toBe('proof_incomplete');
      expect(pathLimitRes.reasonCode).toBe('path_limit_exceeded');
    }

    // 2) maxFileBytes exceeded
    const fileLimitRes = await captureWorkspaceSnapshot({
      cwd: workDir,
      limits: { maxFileBytes: 8 },
    });
    expect(fileLimitRes.ok).toBe(false);
    if (!fileLimitRes.ok) {
      expect(fileLimitRes.code).toBe('proof_incomplete');
      expect(fileLimitRes.reasonCode).toBe('file_size_limit_exceeded');
    }

    // 3) maxTotalBytes exceeded
    const totalLimitRes = await captureWorkspaceSnapshot({
      cwd: workDir,
      limits: { maxTotalBytes: 20 },
    });
    expect(totalLimitRes.ok).toBe(false);
    if (!totalLimitRes.ok) {
      expect(totalLimitRes.code).toBe('proof_incomplete');
      expect(totalLimitRes.reasonCode).toBe('total_bytes_limit_exceeded');
    }

    // 4) Mid-scan concurrent mutation
    const mutRes = await captureWorkspaceSnapshot({
      cwd: workDir,
      onBeforePostScanVerify: async () => {
        await fsp.writeFile(path.join(workDir, 'mid-scan.txt'), 'changed mid scan\n', 'utf8');
      },
    });
    expect(mutRes.ok).toBe(false);
    if (!mutRes.ok) {
      expect(mutRes.code).toBe('proof_incomplete');
      expect(mutRes.reasonCode).toBe('concurrent_mutation');
    }
    await fsp.rm(path.join(workDir, 'mid-scan.txt'));

    // 5) Unreadable file -> proof_incomplete (skip chmod assertion only if running as uid 0)
    const unreadableFile = path.join(workDir, 'secret-unreadable.txt');
    await fsp.writeFile(unreadableFile, 'cannot read\n', 'utf8');
    await fsp.chmod(unreadableFile, 0o000);
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      const unreadRes = captureWorkspaceSnapshotSync({ cwd: workDir });
      expect(unreadRes.ok).toBe(false);
      if (!unreadRes.ok) {
        expect(unreadRes.code).toBe('proof_incomplete');
        expect(unreadRes.reasonCode).toBe('file_unreadable');
      }
    }
    await fsp.chmod(unreadableFile, 0o600);
    await fsp.rm(unreadableFile);

    // 6) Merge conflict marker blocks WorkSessionService verify & complete (zero fallback to HEAD!)
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: root,
      bridge: new FakeBridge(async () => ({ text: '## Summary\nDone.\n\n## Artifacts\n- 无' })),
      env: {},
    });
    openApps.push(app);
    seedProvidersAndRoles(app);
    const ws = app.workSessions.createWorkSession({
      title: 'A3 Proof Incomplete Gate',
      goal: 'Block verify and complete when snapshot is proof_incomplete',
      cwd: workDir,
      preset: 'fix',
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'V-INC',
      title: 'Verify',
      objective: 'Verify',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, 'V-INC');

    // Inject MERGE_HEAD to simulate unresolved merge conflict
    const mergeHeadPath = path.join(workDir, '.git', 'MERGE_HEAD');
    await fsp.writeFile(mergeHeadPath, `${'a'.repeat(40)}\n`, 'utf8');

    const evalInc = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(evalInc.allowed).toBe(false);
    expect(evalInc.blockingKeys).toContain('proof_incomplete');
    expect(() =>
      app.workSessions.advanceWorkflowStep(ws.id, {
        stepId: 'verify',
        status: 'done',
        summary: 'try verify during conflict',
      }),
    ).toThrow(VerificationGateError);
    expect(() =>
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'try complete during conflict',
      }),
    ).toThrow(VerificationGateError);

    await fsp.rm(mergeHeadPath);

    // 7) Non-Git directory: hashes declared inputs cleanly and rejects path escape
    const nonGitDir = await makeTempDir('orc-s376-nongit-');
    await fsp.writeFile(path.join(nonGitDir, 'input.txt'), 'v1', 'utf8');
    const nonGitOk = captureWorkspaceSnapshotSync({
      cwd: nonGitDir,
      explicitInputPaths: ['input.txt'],
    });
    expect(nonGitOk.ok).toBe(true);
    if (nonGitOk.ok) {
      expect(nonGitOk.isGitRepo).toBe(false);
      expect(nonGitOk.fileCount).toBe(1);
    }
    const nonGitEscape = captureWorkspaceSnapshotSync({
      cwd: nonGitDir,
      explicitInputPaths: ['../escape.txt'],
    });
    expect(nonGitEscape.ok).toBe(false);
    if (!nonGitEscape.ok) {
      expect(nonGitEscape.code).toBe('proof_incomplete');
      expect(nonGitEscape.reasonCode).toBe('path_escape');
    }
  });

  it('P1-1 (A1): TaskInboxOverlay forwards deliveryActionId on single selection and flags isMultiActionSelection on multi-reply', async () => {
    const now = new Date().toISOString();
    const handoff = {
      id: 'hnd_p1_1',
      workSessionId: 'wses_p1_1',
      sessionCode: 'S-901',
      sessionTitle: 'Frozen Push Action',
      domainId: 'dom_default',
      domainSlug: 'default',
      workSessionStatus: 'waiting' as const,
      currentSessionStatus: 'waiting' as const,
      outcome: 'awaiting_action' as const,
      headline: '等待确认推送',
      summaryMarkdown: '已验证待推送提交。',
      waitingFor: '确认推送',
      nextSuggestions: [],
      quickActions: [
        {
          id: '1',
          label: '确认推送 repo-a',
          kind: 'reply' as const,
          prompt: '确认推送 repo-a',
          recommended: true,
          deliveryActionId: 'dlv_act_single_1',
        },
        {
          id: '2',
          label: '补充发布说明',
          kind: 'reply' as const,
          prompt: '补充发布说明后再收尾',
        },
      ],
      summarySource: 'heuristic' as const,
      deliveryState: 'pending' as const,
      durationMs: 100,
      createdAt: now,
      updatedAt: now,
    };

    // 1) Single selection in Quick Action Bar ('1' + Enter) forwards deliveryActionId without isMultiActionSelection
    const emittedSingle: TaskInboxAction[] = [];
    const overlay1 = new TaskInboxOverlayComponent(
      {
        domainSlug: 'default',
        handoffs: [handoff],
        busy: false,
        fullReplyByWorkSessionId: new Map(),
        contextMarkdownByWorkSessionId: new Map(),
      },
      (action) => emittedSingle.push(action),
      () => {},
    );
    overlay1.focused = true;
    overlay1.handleInput('\x1b[Z'); // Focus Quick Action Bar (recommended '1' is pre-selected)
    expect(overlay1.getSelectedReplyIds()).toEqual(['1']);
    overlay1.handleInput('\r');
    expect(emittedSingle).toHaveLength(1);
    expect(emittedSingle[0]?.type).toBe('reply_session');
    if (emittedSingle[0]?.type === 'reply_session') {
      expect(emittedSingle[0].deliveryActionId).toBe('dlv_act_single_1');
      expect(emittedSingle[0].isMultiActionSelection).toBeUndefined();
    }

    // 2) Multi-selection in Quick Action Bar (default '1' + '2' + Enter) sets isMultiActionSelection: true and omits deliveryActionId
    const emittedMulti: TaskInboxAction[] = [];
    const overlay2 = new TaskInboxOverlayComponent(
      {
        domainSlug: 'default',
        handoffs: [handoff],
        busy: false,
        fullReplyByWorkSessionId: new Map(),
        contextMarkdownByWorkSessionId: new Map(),
      },
      (action) => emittedMulti.push(action),
      () => {},
    );
    overlay2.focused = true;
    overlay2.handleInput('\x1b[Z'); // Focus Quick Action Bar (recommended '1' is pre-selected)
    overlay2.handleInput('2'); // Add action '2' -> ['1', '2']
    expect(overlay2.getSelectedReplyIds()).toEqual(['1', '2']);
    overlay2.handleInput('\r');
    expect(emittedMulti).toHaveLength(1);
    expect(emittedMulti[0]?.type).toBe('reply_session');
    if (emittedMulti[0]?.type === 'reply_session') {
      expect(emittedMulti[0].isMultiActionSelection).toBe(true);
      expect(emittedMulti[0].deliveryActionId).toBeUndefined();
    }

    // 3) Composer multi-reply ('1+2' + Enter) sets isMultiActionSelection: true and omits deliveryActionId
    const emittedComposerMulti: TaskInboxAction[] = [];
    const overlay3 = new TaskInboxOverlayComponent(
      {
        domainSlug: 'default',
        handoffs: [handoff],
        busy: false,
        fullReplyByWorkSessionId: new Map(),
        contextMarkdownByWorkSessionId: new Map(),
      },
      (action) => emittedComposerMulti.push(action),
      () => {},
    );
    overlay3.focused = true;
    for (const ch of '$1+2') overlay3.handleInput(ch);
    overlay3.handleInput('\r');
    expect(emittedComposerMulti).toHaveLength(1);
    expect(emittedComposerMulti[0]?.type).toBe('reply_session');
    if (emittedComposerMulti[0]?.type === 'reply_session') {
      expect(emittedComposerMulti[0].isMultiActionSelection).toBe(true);
      expect(emittedComposerMulti[0].deliveryActionId).toBeUndefined();
    }
  });

  it('P1-2 (A1/F3): parent Git repo with nested child repo-b allows confirming unchanged repo-b and rejects drifted repo-b', async () => {
    const { root: parentRoot, workDir: parentGitDir } = await setupBareAndClone('orc-s376-p1-2-parent-');
    const bareChild = path.join(parentRoot, 'child-origin.git');
    const childDir = path.join(parentGitDir, 'repo-b');
    await fsp.mkdir(bareChild, { recursive: true });
    git(bareChild, ['init', '--bare', '-b', 'main']);
    git(parentGitDir, ['clone', bareChild, childDir]);
    git(childDir, ['config', 'user.email', 's376@example.com']);
    git(childDir, ['config', 'user.name', 'S376 Tester']);
    git(childDir, ['checkout', '-B', 'main']);
    await fsp.writeFile(path.join(childDir, 'child.txt'), 'child A\n', 'utf8');
    git(childDir, ['add', 'child.txt']);
    git(childDir, ['commit', '-m', 'child A']);
    git(childDir, ['push', '-u', 'origin', 'main']);

    // Commit B in nested child repo-b (parentGitDir stays clean on its own HEAD)
    await fsp.writeFile(path.join(childDir, 'child.txt'), 'child B\n', 'utf8');
    git(childDir, ['add', 'child.txt']);
    git(childDir, ['commit', '-m', 'child B']);
    const shaChildB = git(childDir, ['rev-parse', 'HEAD']);

    // Ignore repo-b in parent so parent's working tree is clean for verify step
    await fsp.writeFile(path.join(parentGitDir, '.gitignore'), 'repo-b/\n', 'utf8');
    git(parentGitDir, ['add', '.gitignore']);
    git(parentGitDir, ['commit', '-m', 'ignore nested repo-b']);

    let pushCommand = '';
    const turnOutcomes: string[] = [];
    let inConfirm = false;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (!inConfirm) return { text: '## Summary\nVerified.\n\n## Artifacts\n- 无' };
      const handler = buildPermissionHandler({
        mode: 'auto',
        agentMode: 'work_session',
        cwd: childDir,
        approvalScope: req.approvalScope,
        turnDangerGrants: req.turnDangerGrants,
        onAsk: async () => 'deny',
      });
      const res = await handler(
        makeShellPermRequest(`req_p12_${turnOutcomes.length}`, pushCommand),
        req.signal,
      );
      turnOutcomes.push(`${res.outcome}:${res.reason ?? ''}`);
      return { text: 'done' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: parentRoot,
      bridge,
      env: { ORC_EXP_IMMEDIATE_HANDOFF: '0' },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Parent Git + Nested Child Repo',
      goal: 'Push child repo-b safely when parent dir is also a Git repo',
      cwd: parentGitDir,
      preset: 'fix',
      useWorktree: false,
    });
    const vt = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'V1',
      title: 'Verify child repo-b',
      objective: 'Verify child repo-b',
      roleId: 'fixer',
      stepId: 'verify',
    });
    await app.sessionTasks.runTask(ws.id, vt.id);
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'verify',
      status: 'done',
      summary: 'Verified child repo-b',
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'await confirm',
      actor: 'system',
    });

    const snap = await inspectGitDeliveryState({
      touchedPaths: [path.join(childDir, 'child.txt')],
      cwd: parentGitDir,
      extraRepoRoots: [childDir],
    });
    const handoff1 = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'waiting',
      replyText: 'Ready to push repo-b.',
      durationMs: 50,
      gitDelivery: snap,
    });
    const childAction1 = handoff1!.quickActions!.find((a) => Boolean(a.deliveryActionId))!;
    expect(childAction1).toBeDefined();

    // 1) Unchanged repo-b confirmation MUST succeed (not blocked by parent's verifiedGitHeadSha!)
    inConfirm = true;
    pushCommand = `git push -- origin ${shaChildB}:refs/heads/main`;
    await app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: childAction1.prompt!,
      emitHandoff: false,
      explicitConfirmationMeta: {
        selectedActionLabel: childAction1.label,
        selectedActionPrompt: childAction1.prompt!,
        deliveryActionId: childAction1.deliveryActionId!,
      },
    }).promise;
    expect(turnOutcomes[0]).toContain('allow:user_granted_turn_danger:remote_publish');

    // 2) Fresh action for repo-b, then repo-b drifts to commit C -> MUST be rejected!
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'await confirm 2',
      actor: 'system',
    });
    const handoff2 = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'waiting',
      replyText: 'Ready to push repo-b again.',
      durationMs: 50,
      gitDelivery: snap,
    });
    const childAction2 = handoff2!.quickActions!.find((a) => Boolean(a.deliveryActionId))!;
    await fsp.writeFile(path.join(childDir, 'child.txt'), 'child C drifted\n', 'utf8');
    git(childDir, ['add', 'child.txt']);
    git(childDir, ['commit', '-m', 'child C drift']);

    await app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: childAction2.prompt!,
      emitHandoff: false,
      explicitConfirmationMeta: {
        selectedActionLabel: childAction2.label,
        selectedActionPrompt: childAction2.prompt!,
        deliveryActionId: childAction2.deliveryActionId!,
      },
    }).promise;
    expect(turnOutcomes[1]).toContain('deny:git_push_scope_violation:delivery_action_drifted');
  });

  it('P2-6 (A1): non-confirmation onAsk rejects pushing unverified candidate SHA C when session verified SHA is B', async () => {
    const { workDir } = await setupBareAndClone('orc-s376-p2-6-onask-');
    await fsp.writeFile(path.join(workDir, 'app.txt'), 'verified B\n', 'utf8');
    git(workDir, ['add', 'app.txt']);
    git(workDir, ['commit', '-m', 'commit B']);
    const shaB = git(workDir, ['rev-parse', 'HEAD']);

    await fsp.writeFile(path.join(workDir, 'app.txt'), 'unverified C\n', 'utf8');
    git(workDir, ['add', 'app.txt']);
    git(workDir, ['commit', '-m', 'commit C']);
    const shaC = git(workDir, ['rev-parse', 'HEAD']);

    const pushC = `git push -- origin ${shaC}:refs/heads/main`;
    const pushB = `git push -- origin ${shaB}:refs/heads/main`;

    // Direct pre-execution check with expectedVerifiedCandidateSha=shaB rejects unverified shaC
    const checkC = await verifyManagedGitPushCommandPreExecution(pushC, workDir, {
      expectedVerifiedCandidateSha: shaB,
    });
    expect(checkC.ok).toBe(false);
    expect(checkC.code).toBe('push_scope_mismatch');

    // Permission handler in non-confirmation turn (with onAsk returning allow_once) MUST deny unverified shaC before asking!
    let askCount = 0;
    const handler = buildPermissionHandler({
      mode: 'auto',
      agentMode: 'work_session',
      cwd: workDir,
      resolveVerifiedCandidateSha: () => shaB,
      onAsk: async () => {
        askCount += 1;
        return 'allow_once';
      },
    });
    const resC = await handler(makeShellPermRequest('req_p26_c', pushC), new AbortController().signal);
    expect(resC.outcome).toBe('deny');
    expect(resC.reason).toContain('git_push_precheck_failed:push_scope_mismatch');
    expect(askCount).toBe(0);

    // When HEAD is back on verified shaB, pushing shaB reaches onAsk and succeeds
    git(workDir, ['reset', '--hard', shaB]);
    const resB = await handler(makeShellPermRequest('req_p26_b', pushB), new AbortController().signal);
    expect(resB.outcome).toBe('allow');
    expect(askCount).toBe(1);
  });
});
