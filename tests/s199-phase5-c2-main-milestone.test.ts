import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AcpHarness, HarnessRunResult } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HarnixBridge,
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  containsDangerGrantLeak,
  stripDangerGrantsFromSummary,
} from '../src/domain/history-compactor.js';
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

function seedProvidersAndAcp(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s199-c2',
    defaultModel: 'gpt-5',
    models: ['gpt-5'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.upsertAcpAgent(
    {
      id: 'codex',
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      enabled: true,
      cwdPolicy: 'workspace',
      permission: { allowWrite: false, allowExecute: false },
    },
    true,
  );
  app.agents.setDefaultHarnessKind('acp');
  app.roles.setRoleBinding('orchestrator', {
    harnessKind: 'acp',
    acpAgentId: 'codex',
    model: 'gpt-5',
  });
}

class MilestoneAcpBridge extends FakeBridge {
  readonly requests: ExecuteAgentRequest[] = [];
  constructor(
    private readonly fn: (
      req: ExecuteAgentRequest,
      idx: number,
    ) => Promise<{
      readonly text: string;
      readonly remoteAcpSessionId?: string;
      readonly stopReason?: 'completed' | 'cancelled' | 'error';
      readonly emitBoundSessionId?: string;
      readonly throwError?: Error;
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.requests.length;
    this.requests.push(request);
    this.calls.push(request);
    const out = await this.fn(request, idx);
    if (out.emitBoundSessionId && request.onEvent) {
      await request.onEvent({
        type: 'agent.session_bound',
        remoteSessionId: out.emitBoundSessionId,
      });
    }
    if (out.throwError) {
      throw out.throwError;
    }
    return {
      result: {
        runId: `run_c2_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: out.stopReason ?? 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 4_000,
          outputTokens: 300,
          totalTokens: 4_300,
          contextTokens: 4_000,
          contextWindow: 200_000,
        },
      },
      ...(out.remoteAcpSessionId ? { remoteAcpSessionId: out.remoteAcpSessionId } : {}),
      warnings: [],
    };
  }
}

afterEach(async () => {
  while (openApps.length > 0) {
    try {
      await openApps.pop()!.close();
    } catch {
      // ignore cleanup
    }
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-199 Phase 5 C2 (G7): Main orchestrator milestone checkpoint recovery & controlled ACP switch', () => {
  it('transitions from Phase 3 closeout to Phase 4 with inserted constraints, parallel Git commit detection, danger-grant stripping (0 grant reuse), preserved original history, and at-most-once switch per milestone', async () => {
    const dir = await makeTempDir('orc-s199-c2-p3-to-p4-');
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'c2@example.com']);
    git(dir, ['config', 'user.name', 'C2 Tester']);

    const p3Artifact = path.join(dir, 'src/phase3-feature.ts');
    await fsp.mkdir(path.dirname(p3Artifact), { recursive: true });
    await fsp.writeFile(p3Artifact, 'export const phase3Ready = true;\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'phase3 closeout commit']);
    const phase3CommitSha = git(dir, ['rev-parse', 'HEAD']);

    let nextRemoteSeq = 1;
    const bridge = new MilestoneAcpBridge(async (_req, idx) => {
      if (idx === 0) {
        return {
          text: 'Phase 3 completed and verified.',
          remoteAcpSessionId: 'acp_phase3_orig',
        };
      }
      return {
        text: `Milestone fresh ACP session #${nextRemoteSeq} ready.`,
        remoteAcpSessionId: `acp_phase4_fresh_${nextRemoteSeq++}`,
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndAcp(app);

    const ws = app.workSessions.createWorkSession({
      title: 'S-188 Phase 3 -> Phase 4 milestone',
      goal: 'Complete Phase 3 then continue into Phase 4',
      cwd: dir,
    });

    // Simulate Phase 3 turn on original ACP session
    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      input: 'Close out Phase 3 and record deliverables.',
    });
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('acp_phase3_orig');

    // Seed Phase 3 completed task + artifact + one open follow-up task + one pending proposal
    const tDone = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'P3-1',
      title: 'Phase 3 implementation',
      objective: 'Implement src/phase3-feature.ts',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(tDone.id, {
      status: 'done',
      summary: 'Phase 3 implemented and verified.',
      artifacts: ['src/phase3-feature.ts'],
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'P4-OPEN',
      title: 'Phase 4 budget gate',
      objective: 'Implement Phase 4 budget enforcement',
      roleId: 'fixer',
    });
    app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Phase 4 telemetry proposal',
      objective: 'Add telemetry counter',
      proposedByTaskRef: 'P3-1',
    });

    // Seed active temporary turnDangerGrants on WorkSession (MUST be revoked & NEVER written into checkpoint!)
    app.turnDangerGrants.grantForTurn(ws.id, [
      {
        category: 'remote_publish',
        allowedMatchers: ['git_push'],
        maxUses: 1,
        ttlMs: 60_000,
        reason: 'phase3-push-grant',
      },
    ]);
    expect(app.turnDangerGrants.getActiveGrants(ws.id).length).toBe(1);

    // Save Phase 3 checkpoint with an attempted danger-grant line mixed in -> MUST be sanitized!
    const cp = app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'waiting',
      confirmedIntent: 'Keep Phase 3 artifacts verified',
      criterion: 'All Phase 3 and Phase 4 checks pass',
      decisions: [
        'Use deterministic symbol reads',
        'turnDangerGrants: remote_publish allowedMatchers=["git_push"] ttlMs=60000',
      ],
      blockers: ['Wait for Phase 4 sign-off'],
      nextAction: 'Enter Phase 4 milestone',
      contextSummary:
        'Phase 3 closed cleanly.\nexplicitConfirmationMeta: grantForTurn git_push maxUses=1\nReady for Phase 4.',
    });
    expect(containsDangerGrantLeak(cp.contextSummary)).toBe(false);
    expect(cp.decisions.some((d) => containsDangerGrantLeak(d))).toBe(false);

    // Simulate a parallel commit landing on main BEFORE Phase 4 milestone switch!
    const parallelFile = path.join(dir, 'src/parallel-peer.ts');
    await fsp.writeFile(parallelFile, 'export const peerChange = 42;\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'parallel commit from peer session']);
    const parallelHeadSha = git(dir, ['rev-parse', 'HEAD']);
    expect(parallelHeadSha).not.toBe(phase3CommitSha);

    // Execute controlled Milestone 4 switch with newly inserted constraints
    const switchRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Execute Phase 4 context budget & history compaction with zero regressions',
      newConstraints: [
        'Do not modify vendor packages',
        'Preserve all Phase 3 deliverables',
        'grantForTurn remote_publish allowedMatchers=["git_push"]', // Must also be stripped!
      ],
      sinceCommit: phase3CommitSha,
    });

    expect(switchRes.switched).toBe(true);
    expect(switchRes.status).toBe('switched');
    expect(switchRes.autoSwitchVerified).toBe(true);
    expect(switchRes.previousAcpSessionId).toBe('acp_phase3_orig');
    expect(switchRes.newAcpSessionId).toBe('acp_phase4_fresh_1');
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('acp_phase4_fresh_1');

    // Old turn danger grants MUST be cleared (0 inherited) and NEVER appear in recoveryPrompt!
    expect(app.turnDangerGrants.getActiveGrants(ws.id).length).toBe(0);
    expect(containsDangerGrantLeak(switchRes.verification.recoveryPrompt)).toBe(false);
    expect(switchRes.verification.dangerGrantLinesStripped).toBeGreaterThanOrEqual(1);

    // Verify wire request started a brand-new ACP session with empty wire history and zero replayed tools
    const switchReq = bridge.requests[1]!;
    expect(switchReq.acpSessionId).toBeUndefined();
    expect(switchReq.history).toEqual([]);
    expect(switchReq.input).toContain('Execute Phase 4 context budget');
    expect(switchReq.input).toContain('Do not modify vendor packages');
    expect(switchReq.input).toContain('P4-OPEN');
    expect(switchReq.input).toContain('Phase 4 telemetry proposal');
    expect(switchReq.input).toContain(parallelHeadSha);
    expect(switchReq.input).toContain('parallel commit from peer session');
    expect(switchReq.input).toContain('src/phase3-feature.ts');
    expect(switchReq.input).toContain('task_get_output({ taskRef: "P3-1" })');
    expect(switchReq.input).toContain('Do NOT automatically replay any tool calls');

    // Original Phase 3 transcript messages remain completely intact and queryable in SQLite!
    const allStoredMsgs = app.store.listMessages(ws.transcriptSessionId);
    expect(allStoredMsgs.some((m) => m.content.includes('Close out Phase 3'))).toBe(true);
    expect(allStoredMsgs.some((m) => m.content.includes('Phase 3 completed and verified.'))).toBe(
      true,
    );

    // At-most-once per milestone: second attempt for 'phase-4' is refused without calling bridge!
    const callsBeforeDup = bridge.requests.length;
    const dupRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Duplicate attempt for phase-4',
      sinceCommit: phase3CommitSha,
    });
    expect(dupRes.switched).toBe(false);
    expect(dupRes.status).toBe('preserved_original');
    expect(dupRes.reason).toContain('milestone_already_switched');
    expect(bridge.requests.length).toBe(callsBeforeDup);

    // A genuinely new milestone ('phase-5') IS allowed once
    const p5Res = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-5',
      newGoal: 'Enter Phase 5 long-session efficiency verification',
      sinceCommit: parallelHeadSha,
    });
    expect(p5Res.switched).toBe(true);
    expect(p5Res.previousAcpSessionId).toBe('acp_phase4_fresh_1');
    expect(p5Res.newAcpSessionId).toBe('acp_phase4_fresh_2');
  });

  it('blocks milestone switch and preserves original session in recoverable state on missing checkpoint, active tasks, pending approvals, or unreadable evidence artifacts', async () => {
    const dir = await makeTempDir('orc-s199-c2-guards-');
    const bridge = new MilestoneAcpBridge(async () => ({
      text: 'ok',
      remoteAcpSessionId: 'acp_should_not_switch',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndAcp(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G7 precondition guards',
      goal: 'Verify every missing/blocking item keeps original session intact',
      cwd: dir,
    });
    app.store.updateSession(ws.transcriptSessionId, { acpSessionId: 'acp_orig_guard' });
    app.store.appendMessage({
      sessionId: ws.transcriptSessionId,
      role: 'user',
      content: 'Phase 3 work done.',
    });

    // 1) Missing checkpoint -> refuses switch, preserves acp_orig_guard
    const noCp = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'm-guard',
      newGoal: 'Move to next milestone',
    });
    expect(noCp.switched).toBe(false);
    expect(noCp.status).toBe('recoverable_preserved');
    expect(noCp.verification.missingItems).toContain('missing_checkpoint');
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('acp_orig_guard');
    expect(bridge.requests.length).toBe(0);

    // Seed valid checkpoint
    app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'waiting',
      confirmedIntent: 'Phase 3 intent',
      nextAction: 'Start Phase 4',
      contextSummary: 'Phase 3 summary',
    });

    // 2) Active in_progress task -> refuses switch
    const tRun = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'RUN-1',
      title: 'Running worker',
      objective: 'Still executing',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(tRun.id, { status: 'in_progress' });
    const withActive = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'm-guard',
      newGoal: 'Move to next milestone',
    });
    expect(withActive.switched).toBe(false);
    expect(withActive.verification.missingItems).toContain('active_tasks_running');
    expect(bridge.requests.length).toBe(0);

    // 3) Pending human approval -> refuses switch
    app.store.updateSessionTask(tRun.id, { status: 'waiting_approval' });
    const withAppr = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'm-guard',
      newGoal: 'Move to next milestone',
    });
    expect(withAppr.switched).toBe(false);
    expect(withAppr.verification.missingItems).toContain('pending_approvals_present');
    expect(bridge.requests.length).toBe(0);

    // 4) Unreadable / deleted evidence artifact -> refuses switch
    app.store.updateSessionTask(tRun.id, {
      status: 'done',
      artifacts: ['src/deleted-evidence.ts'],
    });
    const withMissingArt = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'm-guard',
      newGoal: 'Move to next milestone',
    });
    expect(withMissingArt.switched).toBe(false);
    expect(withMissingArt.verification.missingItems).toContain('unreadable_evidence_artifacts');
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('acp_orig_guard');
    expect(bridge.requests.length).toBe(0);
  });

  it('atomically preserves original ACP session on mid-switch disconnect, and degrades to checkpoint-only when adapter cannot safely switch (no auto-replay, no vendor edit)', async () => {
    const dir = await makeTempDir('orc-s199-c2-disconnect-');

    // 1) Mid-switch disconnect (even after agent.session_bound emitted!) rolls back atomically to prior ACP session
    let shouldFailSwitch = true;
    let sameIdMode = false;
    const bridge = new MilestoneAcpBridge(async () => {
      if (shouldFailSwitch) {
        return {
          text: '',
          emitBoundSessionId: 'acp_half_open_broken',
          throwError: new Error('ACP transport disconnected during milestone switch'),
        };
      }
      if (sameIdMode) {
        return {
          text: 'Reused same remote session.',
          remoteAcpSessionId: 'acp_stable_orig',
        };
      }
      return {
        text: 'Recovered cleanly into new ACP session.',
        remoteAcpSessionId: 'acp_recovered_new',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndAcp(app);

    const ws = app.workSessions.createWorkSession({
      title: 'G7 disconnect & adapter fallback',
      goal: 'Verify atomic rollback and checkpoint-only degradation',
      cwd: dir,
    });
    app.store.updateSession(ws.transcriptSessionId, { acpSessionId: 'acp_stable_orig' });
    app.store.appendMessage({
      sessionId: ws.transcriptSessionId,
      role: 'user',
      content: 'Original Phase 3 transcript entry.',
    });
    app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'waiting',
      confirmedIntent: 'Phase 3 complete',
      nextAction: 'Start Phase 4',
      contextSummary: 'Phase 3 verified cleanly.',
    });

    // Disconnect failure -> original ACP session atomically preserved, recoverable, 0 danger grants!
    const failedRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Continue into Phase 4 after checkpoint',
    });
    expect(failedRes.switched).toBe(false);
    expect(failedRes.status).toBe('recoverable_preserved');
    expect(failedRes.autoSwitchVerified).toBe(false);
    expect(failedRes.error).toContain('disconnected');
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('acp_stable_orig');
    expect(app.workSessionRunner.getMilestoneSwitchRecord(ws.id, 'phase-4')).toBeUndefined();

    // Adapter silently returns same ACP session ID -> reports checkpoint_only_unverified_switch!
    shouldFailSwitch = false;
    sameIdMode = true;
    const unverifiedRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Continue into Phase 4 after checkpoint',
    });
    expect(unverifiedRes.switched).toBe(false);
    expect(unverifiedRes.status).toBe('checkpoint_only_unverified_switch');
    expect(unverifiedRes.autoSwitchVerified).toBe(false);
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('acp_stable_orig');

    // Adapter explicitly marked unable to switch -> checkpoint-only without invoking bridge!
    const callsBeforeCap = bridge.requests.length;
    const capRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Continue into Phase 4 after checkpoint',
      adapterSupportsSwitch: false,
    });
    expect(capRes.switched).toBe(false);
    expect(capRes.status).toBe('checkpoint_only_unverified_switch');
    expect(capRes.autoSwitchVerified).toBe(false);
    expect(bridge.requests.length).toBe(callsBeforeCap);

    // Non-ACP (native) binding -> checkpoint-only, original session preserved!
    const nativeRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Continue into Phase 4 on native binding',
      overrideBinding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
    });
    expect(nativeRes.switched).toBe(false);
    expect(nativeRes.status).toBe('checkpoint_only_unverified_switch');
    expect(nativeRes.autoSwitchVerified).toBe(false);

    // Once connection/adapter is healthy, recovery succeeds cleanly into a fresh ACP session!
    sameIdMode = false;
    const okRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Continue into Phase 4 after recovery',
    });
    expect(okRes.switched).toBe(true);
    expect(okRes.status).toBe('switched');
    expect(okRes.autoSwitchVerified).toBe(true);
    expect(okRes.newAcpSessionId).toBe('acp_recovered_new');
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('acp_recovered_new');

    // Pure danger-grant sanitizer sanity check
    const cleaned = stripDangerGrantsFromSummary(
      'Keep this goal\n临时危险授权：允许执行 git push\nturnDangerGrants={"maxUses":1}\nKeep this constraint',
    );
    expect(cleaned).toBe('Keep this goal\nKeep this constraint');
    expect(containsDangerGrantLeak(cleaned)).toBe(false);
  });

  it('switches real HarnixBridge ACP pool generation (${sid}#m1), rolls back atomically on disconnect without overwriting checkpoint, forwards MCP/dangerGuard/work_session mode, prioritizes post-checkpoint user instructions, and slices post-milestone wire history', async () => {
    const dir = await makeTempDir('orc-s199-c2-real-bridge-');
    const artifactFile = path.join(dir, 'src/milestone-p3.ts');
    await fsp.mkdir(path.dirname(artifactFile), { recursive: true });
    await fsp.writeFile(artifactFile, 'export const ok = true;\n', 'utf8');

    // Real HarnixBridge backed by a stub AcpHarness tracking pool session keys, closures, and wire histories
    const livePoolSessions = new Map<string, string>(); // poolSessionId -> remoteAcpSessionId
    const closedPoolSessionIds: string[] = [];
    const seenPoolRuns: Array<{
      readonly poolSessionId: string;
      readonly historyLen: number;
      readonly historyContents: readonly string[];
      readonly input: string;
      readonly acpSessionIdMeta?: string;
    }> = [];
    let failNextMilestoneProbe = false;
    let remoteSeq = 0;
    let capturedMcpServers: unknown;

    const stubHarness = {
      kind: 'acp',
      hasSessionCapacity: (sid: string) => livePoolSessions.has(sid) || livePoolSessions.size < 4,
      listSessionIds: () => Array.from(livePoolSessions.keys()),
      getRemoteSessionId: (sid: string) => livePoolSessions.get(sid),
      getSessionModels: () => undefined,
      getCachedModels: () => undefined,
      closeSession: async (sid: string) => {
        if (livePoolSessions.delete(sid)) {
          closedPoolSessionIds.push(sid);
        }
      },
      close: async () => {
        for (const sid of Array.from(livePoolSessions.keys())) {
          livePoolSessions.delete(sid);
          closedPoolSessionIds.push(sid);
        }
      },
      run: async (
        req: {
          readonly sessionId: string;
          readonly input: string;
          readonly history?: readonly { readonly role: string; readonly content: string }[];
          readonly metadata?: Record<string, unknown>;
        },
        runOpts?: { readonly onEvent?: (ev: unknown) => Promise<void> | void },
      ): Promise<HarnessRunResult> => {
        seenPoolRuns.push({
          poolSessionId: req.sessionId,
          historyLen: req.history?.length ?? 0,
          historyContents: (req.history ?? []).map((m) => m.content),
          input: req.input,
          ...(typeof req.metadata?.['acpSessionId'] === 'string'
            ? { acpSessionIdMeta: req.metadata['acpSessionId'] }
            : {}),
        });
        const isProbe = req.sessionId.includes('#m');
        if (isProbe && failNextMilestoneProbe) {
          livePoolSessions.set(req.sessionId, 'remote_half_open_fail');
          await runOpts?.onEvent?.({
            type: 'agent.session_bound',
            remoteSessionId: 'remote_half_open_fail',
          });
          throw new Error('Real bridge ACP probe disconnected');
        }
        if (!livePoolSessions.has(req.sessionId)) {
          remoteSeq += 1;
          livePoolSessions.set(req.sessionId, `remote_acp_gen_${remoteSeq}`);
        }
        const remoteId = livePoolSessions.get(req.sessionId)!;
        await runOpts?.onEvent?.({
          type: 'agent.session_bound',
          remoteSessionId: remoteId,
        });
        return {
          runId: `run_real_bridge_${seenPoolRuns.length}`,
          sessionId: req.sessionId,
          text: `Ack on ${req.sessionId} (${remoteId})`,
          stopReason: 'completed',
          messages: [
            { role: 'user', content: req.input },
            { role: 'assistant', content: `Ack on ${req.sessionId} (${remoteId})` },
          ],
          usage: {
            turns: 1,
            toolCalls: 0,
            inputTokens: 1_000,
            outputTokens: 100,
            totalTokens: 1_100,
            contextTokens: 1_000,
            contextWindow: 200_000,
          },
        };
      },
    } as unknown as AcpHarness;

    const realBridge = new HarnixBridge(new MemorySecretStore(), {
      createAcpHarness: (params) => {
        capturedMcpServers = params.mcpServers;
        return stubHarness;
      },
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: realBridge });
    openApps.push(app);
    seedProvidersAndAcp(app);
    app.workSessionRunner.setDefaultRuntimeProviders({
      buildMcpBridge: async () => ({
        mcpServers: [
          {
            name: 'orc-work-session',
            command: 'node',
            args: ['mcp-stub.js'],
            env: [],
          },
        ],
        extraEnvOverrides: { ORC_MILESTONE_TEST: '1' },
      }),
    });

    const ws = app.workSessions.createWorkSession({
      title: 'Real HarnixBridge milestone switch',
      goal: 'Verify generation pool switching, checkpoint preservation, and wire history slicing',
      cwd: dir,
    });

    // Turn 1 on gen 0 (base poolSessionId === ws.transcriptSessionId)
    const t1 = await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      agentMode: 'work_session',
      input: 'PHASE3_ORIGINAL_USER_MESSAGE_SHOULD_STAY_IN_SQLITE',
    });
    expect(t1.session.acpSessionId).toBe('remote_acp_gen_1');
    expect(realBridge.getActiveAcpPoolSessionId(ws.transcriptSessionId)).toBe(ws.transcriptSessionId);
    expect(livePoolSessions.has(ws.transcriptSessionId)).toBe(true);

    // Save Phase 3 checkpoint with explicit criterion & core contextSummary
    const cp1 = app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'waiting',
      confirmedIntent: 'Phase 3 intent',
      criterion: 'PRESERVE_THIS_EXACT_CRITERION',
      decisions: ['Decision Alpha'],
      blockers: ['Blocker Beta'],
      nextAction: 'Advance to Phase 4',
      contextSummary: 'CORE_PHASE3_SUMMARY_FACT',
    });

    // Wait 5ms then append a REAL user instruction AND a system-synthesized user message after checkpoint.createdAt
    await new Promise((r) => setTimeout(r, 10));
    app.store.appendMessage({
      sessionId: ws.transcriptSessionId,
      role: 'user',
      content: '[Background dispatch settled: run_ignore_me]',
    });
    app.store.appendMessage({
      sessionId: ws.transcriptSessionId,
      role: 'user',
      content: 'POST_CHECKPOINT_URGENT_USER_RULE: keep p95 under 50ms\nturnDangerGrants={"maxUses":1}',
    });

    // 1) Failed probe (disconnect) on #m1: MUST roll back atomically, close #m1, keep gen 0 live, and NOT overwrite cp1!
    failNextMilestoneProbe = true;
    const failRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Start Phase 4 efficiency work',
    });
    expect(failRes.switched).toBe(false);
    expect(failRes.status).toBe('recoverable_preserved');
    expect(realBridge.getActiveAcpPoolSessionId(ws.transcriptSessionId)).toBe(ws.transcriptSessionId);
    expect(livePoolSessions.has(ws.transcriptSessionId)).toBe(true);
    expect(livePoolSessions.has(`${ws.transcriptSessionId}#m1`)).toBe(false);
    expect(closedPoolSessionIds).toContain(`${ws.transcriptSessionId}#m1`);
    expect(app.store.getSession(ws.transcriptSessionId)?.acpSessionId).toBe('remote_acp_gen_1');
    // Original checkpoint v1 MUST NOT have been overwritten!
    expect(app.checkpoints.getLatest(ws.id)?.version).toBe(cp1.version);
    expect(app.checkpoints.getLatest(ws.id)?.criterion).toBe('PRESERVE_THIS_EXACT_CRITERION');

    // 2) Successful milestone switch on #m1: forwards MCP servers, switches generation, closes old gen 0, preserves criterion & summary, includes post-checkpoint user instruction!
    failNextMilestoneProbe = false;
    const okRes = await app.workSessionRunner.transitionMilestoneWithCheckpoint({
      sessionRef: ws.id,
      milestoneId: 'phase-4',
      newGoal: 'Start Phase 4 efficiency work',
    });
    expect(okRes.switched).toBe(true);
    expect(okRes.previousAcpSessionId).toBe('remote_acp_gen_1');
    expect(okRes.newAcpSessionId).toBe('remote_acp_gen_2');
    expect(realBridge.getActiveAcpPoolSessionId(ws.transcriptSessionId)).toBe(
      `${ws.transcriptSessionId}#m1`,
    );
    expect(capturedMcpServers).toBeDefined();
    expect(okRes.verification.postCheckpointUserRequests).toEqual([
      'POST_CHECKPOINT_URGENT_USER_RULE: keep p95 under 50ms',
    ]);
    expect(okRes.verification.recoveryPrompt).toContain('POST_CHECKPOINT_URGENT_USER_RULE');
    expect(okRes.verification.recoveryPrompt).not.toContain('run_ignore_me');
    expect(containsDangerGrantLeak(okRes.verification.recoveryPrompt)).toBe(false);

    // Wait a tick for async old-generation cleanup
    await new Promise((r) => setTimeout(r, 15));
    expect(closedPoolSessionIds).toContain(ws.transcriptSessionId);
    expect(livePoolSessions.has(`${ws.transcriptSessionId}#m1`)).toBe(true);

    // New checkpoint v2 preserves criterion & core contextSummary without nested prefixes
    const cp2 = app.checkpoints.getLatest(ws.id)!;
    expect(cp2.version).toBe(cp1.version + 1);
    expect(cp2.criterion).toBe('PRESERVE_THIS_EXACT_CRITERION');
    expect(cp2.contextSummary).toContain('CORE_PHASE3_SUMMARY_FACT');
    expect(cp2.decisions.some((d) => /Confirmed Intent:\s*Confirmed Intent:/iu.test(d))).toBe(false);
    expect(cp2.decisions.some((d) => /Blocker:\s*Blocker:/iu.test(d))).toBe(false);

    // 3) Subsequent Turn 2 after milestone switch routes to #m1 AND slices wire history from milestone boundary
    //    (Phase 3 user message excluded from wire history, while still preserved in SQLite!)
    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      agentMode: 'work_session',
      input: 'Phase 4 follow-up turn',
    });
    const postSwitchRun = seenPoolRuns[seenPoolRuns.length - 1]!;
    expect(postSwitchRun.poolSessionId).toBe(`${ws.transcriptSessionId}#m1`);
    expect(postSwitchRun.acpSessionIdMeta).toBe('remote_acp_gen_2');
    expect(
      postSwitchRun.historyContents.some((c) =>
        c.includes('PHASE3_ORIGINAL_USER_MESSAGE_SHOULD_STAY_IN_SQLITE'),
      ),
    ).toBe(false);
    expect(
      postSwitchRun.historyContents.some((c) => c.includes('[Milestone phase-4]')),
    ).toBe(true);
    // Original Phase 3 history STILL 100% preserved in SQLite!
    expect(
      app.store
        .listMessages(ws.transcriptSessionId)
        .some((m) => m.content.includes('PHASE3_ORIGINAL_USER_MESSAGE_SHOULD_STAY_IN_SQLITE')),
    ).toBe(true);
  });

  it('P2-1 C2 x Q2: excludes lineage-resolved historical Review FAILs from openItems and unwraps Markdown file:// links while ignoring non-local URLs and external read-only evidence pointers', async () => {
    const dir = await makeTempDir('orc-s199-c2-p2-1-');
    const externalDir = await makeTempDir('orc-s199-c2-ext-evidence-');
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'c2-p2@example.com']);
    git(dir, ['config', 'user.name', 'C2 P2']);

    const localFile = path.join(dir, 'src/verified.ts');
    await fsp.mkdir(path.dirname(localFile), { recursive: true });
    await fsp.writeFile(localFile, 'export const verified = true;\n', 'utf8');
    const extEvidence = path.join(externalDir, 'replay.md');
    await fsp.writeFile(extEvidence, '# external replay evidence\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init p2-1 repo']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const bridge = new MilestoneAcpBridge(async (req) => {
      if (req.input.includes('· REV-1 ')) {
        return {
          text: [
            'Verdict: FAIL',
            '',
            '## Blocking Findings',
            '- P1: Initial issue in src/verified.ts.',
          ].join('\n'),
        };
      }
      if (req.input.includes('· FIX-1 ')) {
        return {
          text: '## Summary\nFixed initial issue.\n## Artifacts\n- src/verified.ts',
        };
      }
      if (req.input.includes('· REV-2 ')) {
        return {
          text: ['Verdict: PASS', '', '## Summary', 'Re-review passed cleanly.'].join('\n'),
        };
      }
      return { text: 'Phase 3 closed.', remoteAcpSessionId: 'acp_p2_1_orig' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndAcp(app);
    for (const roleId of ['fixer', 'reviewer'] as const) {
      app.roles.setRoleBinding(roleId, {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-5',
      });
    }

    const ws = app.workSessions.createWorkSession({
      title: 'C2 P2-1 Lineage & Artifact Unwrap',
      goal: 'Verify resolved review FAIL exclusion and artifact link unwrapping',
      cwd: dir,
      useWorktree: false,
    });

    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      input: 'Close out Phase 3.',
    });

    // Run REV-1 (FAIL) -> FIX-1 -> REV-2 (PASS)
    const rev1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Initial review',
      objective: 'Audit src/verified.ts',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, rev1.id);

    const fix1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX-1',
      title: 'Fix REV-1 finding',
      objective: 'Fix src/verified.ts',
      roleId: 'fixer',
      dependsOn: ['REV-1'],
    });
    await app.sessionTasks.runTask(ws.id, fix1.id);
    // Attach Markdown file:// link, non-local URL, placeholder, and external read-only evidence path
    app.store.updateSessionTask(fix1.id, {
      artifacts: [
        `[verified.ts](file://${localFile}#L1-L1)`,
        'https://example.com/pull/374',
        '[PR #374](https://example.com/pull/374)',
        'conversation://abc-123',
        `[replay.md](file://${extEvidence})`,
        extEvidence,
        '无',
      ],
    });

    const rev2 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-2',
      title: 'Re-review FIX-1',
      objective: 'Verify REV-1 finding resolved',
      roleId: 'reviewer',
      dependsOn: ['FIX-1'],
    });
    await app.sessionTasks.runTask(ws.id, rev2.id);

    app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'waiting',
      confirmedIntent: 'Move to next milestone cleanly',
      criterion: 'All checks pass',
      decisions: ['Keep artifact refs readable'],
      blockers: [],
      nextAction: 'Start milestone 2',
      contextSummary: 'Phase 3 done.',
    });

    const verification = app.checkpoints.prepareMilestoneRecovery(ws.id, {
      milestoneId: 'phase-4',
      newGoal: 'Start Phase 4',
      sinceCommit: headSha,
    });

    expect(verification.ok).toBe(true);
    expect(verification.missingItems).not.toContain('unreadable_evidence_artifacts');
    expect(verification.openItems.some((item) => item.includes('Review FAIL [REV-1]'))).toBe(false);
    expect(verification.artifactRefs).toHaveLength(1);
    expect(verification.artifactRefs[0]?.path).toBe('src/verified.ts');
    expect(verification.artifactRefs[0]?.readable).toBe(true);
    expect(verification.artifactRefs[0]?.version).toBeTruthy();

    // Verify genuinely missing workspace-local file:// link STILL triggers unreadable_evidence_artifacts!
    app.store.updateSessionTask(fix1.id, {
      artifacts: [`[missing.ts](file://${path.join(dir, 'src/does-not-exist.ts')})`],
    });
    const missingCheck = app.checkpoints.prepareMilestoneRecovery(ws.id, {
      milestoneId: 'phase-4',
      newGoal: 'Start Phase 4',
      sinceCommit: headSha,
    });
    expect(missingCheck.ok).toBe(false);
    expect(missingCheck.missingItems).toContain('unreadable_evidence_artifacts');
  });
});
