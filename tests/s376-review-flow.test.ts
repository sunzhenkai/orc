import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { DynamicDagError, getRunnableSessionTasks } from '../src/domain/dag.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import type { AgentPluginContext } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

function initGitRepo(cwd: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd, stdio: 'pipe' });
}

function createPluginToolRunner(app: OrcApp, wsId: string) {
  const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
  const ws = app.workSessions.getWorkSession(wsId);
  const ctx: AgentPluginContext = {
    mode: 'work_session',
    sessionId: ws.sessionId,
    domainId: ws.domainId,
    cwd: ws.cwd,
    workSessionId: ws.id,
    permissionMode: 'auto',
    getActiveWorkSessionId: () => ws.id,
  };
  const tools = new Map(plugin.createTools(ctx).map((t) => [t.name, t]));
  return async (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Plugin tool '${name}' not found`);
    return await tool.execute(args, { signal: new AbortController().signal });
  };
}

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s376-review-flow',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('explorer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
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

afterEach(async () => {
  while (openApps.length > 0) {
    try {
      await openApps.pop()!.close();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-376 P0 D1: design review gating & implementation guardrail propagation', () => {
  it('D1 positive control: read-only baseline exploration runs in parallel with DESIGN-REVIEW, while an implementation task explicitly depending on DESIGN-REVIEW waits and receives its handoff', async () => {
    const dir = await makeTempDir('orc-s376-d1-ctrl-');
    const capturedPrompts = new Map<string, string>();
    const bridge = new FakeBridge(async (req) => {
      const keyMatch = /·\s+([A-Z0-9-]+)\s+—/u.exec(req.input);
      if (keyMatch?.[1]) {
        capturedPrompts.set(keyMatch[1], req.input);
      }
      if (req.input.includes('· DESIGN-REVIEW —')) {
        return {
          text: [
            'Verdict: PASS',
            '',
            '## Findings',
            '- [P2] Q2-EXPLICIT must guard `onlyFinalVerifyRemaining` so non-empty verificationSummary cannot bypass an unexecuted verify step.',
            '',
            '## Summary',
            'Design review PASS with mandatory P2 guardrail for Q2-EXPLICIT: cover onlyFinalVerifyRemaining.',
            '',
            '## Artifacts',
            '- 无',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return {
        text: '## Summary\nCompleted cleanly.\n\n## Artifacts\n- 无',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D1 Positive Control',
      goal: 'Allow read-only exploration in parallel while explicit downstream waits for architecture audit',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    const b0 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B0',
      title: 'Baseline snapshot',
      objective: 'Collect baseline status',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(b0.id, { status: 'done', summary: 'Baseline captured' });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DESIGN-REVIEW',
      title: 'Review implementation design',
      objective: 'Audit design and emit implementation guardrails',
      dependsOn: ['B0'],
      roleId: 'reviewer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'READ-BASELINE',
      title: 'Read-only baseline exploration',
      objective: 'Inspect existing test helpers read-only',
      dependsOn: ['B0'],
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q2-EXPLICIT',
      title: 'Implement Q2 gate with explicit dependency',
      objective: 'Implement verification gate hardening',
      dependsOn: ['B0', 'DESIGN-REVIEW'],
      roleId: 'fixer',
    });

    const initialRunnable = getRunnableSessionTasks(
      app.store.listSessionTasks('work_session', ws.id),
    ).map((t) => t.key);
    expect(initialRunnable).toContain('DESIGN-REVIEW');
    expect(initialRunnable).toContain('READ-BASELINE');
    expect(initialRunnable).not.toContain('Q2-EXPLICIT');

    const wave1 = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    const wave1Keys = wave1.executed.map((e) => e.key);
    expect(wave1Keys).toContain('DESIGN-REVIEW');
    expect(wave1Keys).toContain('READ-BASELINE');
    expect(wave1Keys).not.toContain('Q2-EXPLICIT');

    const wave2 = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    expect(wave2.executed.map((e) => e.key)).toEqual(['Q2-EXPLICIT']);
    expect(capturedPrompts.get('Q2-EXPLICIT')).toContain('DESIGN-REVIEW');
    expect(capturedPrompts.get('Q2-EXPLICIT')).toContain('onlyFinalVerifyRemaining');
  });

  it('D1 defect repro 1 (S-199 00:32:15 replay): when DESIGN-REVIEW and protected implementation Q1 are both wired only to B0, Wave 1 must NOT dispatch Q1 before DESIGN-REVIEW finishes', async () => {
    const dir = await makeTempDir('orc-s376-d1-parallel-q1-');
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· DESIGN-REVIEW —')) {
        return {
          text: [
            '## Summary',
            'Design review PASS with Q1/Q2 guardrails.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'PASS',
              findings: [
                { id: 'D-1', severity: 'P2', summary: 'Target Q1: enforce structured outcome evidence.', targetKeys: ['Q1'] },
                { id: 'D-2', severity: 'P2', summary: 'Target Q2: cover onlyFinalVerifyRemaining bypass.', targetKeys: ['Q2'] },
              ],
              verifiesFindingIds: [],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return {
        text: '## Summary\nImplementation complete.\n\n## Artifacts\n- 无',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D1 Replay: DESIGN-REVIEW & Q1 Both Ready',
      goal: 'Protected implementation Q1 must not launch concurrently with DESIGN-REVIEW',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    const b0 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B0',
      title: 'Collect baseline',
      objective: 'Capture git baseline and test inventory',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(b0.id, { status: 'done', summary: 'Baseline ready' });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DESIGN-REVIEW',
      title: 'Design review for Q1/Q2/Q3',
      objective: 'Review design for Q1 outcome, Q2 verification gate, and Q3 git push scope',
      dependsOn: ['B0'],
      roleId: 'reviewer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1',
      title: 'Implement Q1 worker outcome evaluator',
      objective: 'Implement Q1 outcome classification in src/domain/task-outcome-evaluator.ts',
      dependsOn: ['B0'],
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q2',
      title: 'Implement Q2 verification gate',
      objective: 'Implement verification gate in src/domain/verification-gate.ts',
      dependsOn: ['Q1'],
      roleId: 'fixer',
    });

    // Dispatch Wave 1 when B0 is done and DESIGN-REVIEW has NOT completed yet
    const wave1 = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    const wave1Keys = wave1.executed.map((e) => e.key);

    // Target D1 invariant: DESIGN-REVIEW runs first; protected implementation Q1 MUST NOT start in Wave 1!
    // (On 2ae1ad3 baseline, getRunnableSessionTasks only checks explicit dependsOn=['B0'], so Q1 launches in parallel with DESIGN-REVIEW!)
    expect(wave1Keys).toContain('DESIGN-REVIEW');
    expect(wave1Keys).not.toContain('Q1');
  });

  it('D1 defect repro 2 (S-199 00:42:42 replay): when DESIGN-REVIEW returns PASS with Q2 guardrail (onlyFinalVerifyRemaining) and Q2 depends only on Q1, Q2 worker brief must receive the design guardrail', async () => {
    const dir = await makeTempDir('orc-s376-d1-q2-guardrail-');
    const capturedPrompts = new Map<string, string>();
    const bridge = new FakeBridge(async (req) => {
      const keyMatch = /·\s+([A-Z0-9-]+)\s+—/u.exec(req.input);
      if (keyMatch?.[1]) {
        capturedPrompts.set(keyMatch[1], req.input);
      }
      if (req.input.includes('· DESIGN-REVIEW —')) {
        return {
          text: [
            '## Summary',
            'Design review PASS with mandatory guardrails for Q2 (`onlyFinalVerifyRemaining`) and Q3.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'PASS',
              findings: [
                { id: 'D-1', severity: 'P2', summary: 'Target Q2: onlyFinalVerifyRemaining must not allow skipping an unexecuted required verify step via a non-empty verificationSummary.', targetKeys: ['Q2'] },
                { id: 'D-2', severity: 'P2', summary: 'Target Q3: quickAction push approval must pin candidate SHA at display time.', targetKeys: ['Q3'] },
              ],
              verifiesFindingIds: [],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return {
        text: '## Summary\nTask completed.\n\n## Artifacts\n- 无',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D1 Replay: Q2 Guardrail Propagation',
      goal: 'Deliver phase 5 verification gate and outcome improvements',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    const b0 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'B0',
      title: 'Collect baseline',
      objective: 'Capture baseline',
      roleId: 'explorer',
    });
    app.store.updateSessionTask(b0.id, { status: 'done', summary: 'Baseline ready' });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DESIGN-REVIEW',
      title: 'Design review for Q1/Q2/Q3',
      objective: 'Review design and output guardrails for Q2 and Q3',
      dependsOn: ['B0'],
      roleId: 'reviewer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1',
      title: 'Implement Q1',
      objective: 'Implement Q1 outcome evaluator',
      dependsOn: ['B0'],
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q2',
      title: 'Implement Q2 verification gate',
      objective: 'Implement unified verification gate',
      dependsOn: ['Q1'],
      roleId: 'fixer',
    });

    // Execute DESIGN-REVIEW -> Q1 -> Q2
    await app.sessionTasks.runTask(ws.id, 'DESIGN-REVIEW');
    await app.sessionTasks.runTask(ws.id, 'Q1');
    await app.sessionTasks.runTask(ws.id, 'Q2');

    const q2Prompt = capturedPrompts.get('Q2') ?? '';
    expect(q2Prompt.length).toBeGreaterThan(0);

    // Target D1 invariant: Q2 worker brief MUST carry the DESIGN-REVIEW guardrail targeting Q2!
    // (On 2ae1ad3 baseline, buildWorkerBrief only injects direct dependsOn=['Q1'] handoffs, so Q2 never sees DESIGN-REVIEW's `onlyFinalVerifyRemaining` guardrail!)
    expect(q2Prompt).toContain('DESIGN-REVIEW');
    expect(q2Prompt).toContain('onlyFinalVerifyRemaining');
  });

  it('D1 brief budget & validation: mandatory design review constraints appear before collapsible history and survive long-context folding; invalid designReviewKey (missing/cycle/cross-session/retroactive) is rejected', async () => {
    const dir = await makeTempDir('orc-s376-d1-budget-val-');
    const capturedPrompts = new Map<string, string>();
    const bridge = new FakeBridge(async (req) => {
      const keyMatch = /·\s+([A-Z0-9-]+)\s+—/u.exec(req.input);
      if (keyMatch?.[1]) capturedPrompts.set(keyMatch[1], req.input);
      if (req.input.includes('· DESIGN-REVIEW —')) {
        return {
          text: [
            '## Summary',
            'Design review PASS.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'PASS',
              findings: [
                { id: 'D-1', severity: 'P2', summary: 'Target Q2: must preserve onlyFinalVerifyRemaining check and case D1-FOLD-1.', targetKeys: ['Q2'] },
              ],
              verifiesFindingIds: [],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return { text: '## Summary\nDone.\n\n## Artifacts\n- 无', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D1 Validation & Folding',
      goal: 'Very long goal context '.repeat(400),
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });
    // Create a huge plan (>15 KiB) to trigger brief context-budget folding
    app.store.createSessionPlan({
      workSessionId: ws.id,
      markdown: [
        '## 问题分析',
        'Detailed analysis '.repeat(300),
        '## 实施步骤',
        'Step detail '.repeat(300),
        '## 风险与应对',
        'Risk detail '.repeat(300),
        '## 验收标准',
        'Acceptance detail '.repeat(300),
      ].join('\n'),
      sections: {
        problemAnalysis: 'Detailed analysis '.repeat(300),
        implementationSteps: 'Step detail '.repeat(300),
        risksAndMitigations: 'Risk detail '.repeat(300),
        acceptanceCriteria: 'Acceptance detail '.repeat(300),
      },
    });

    // Missing designReviewKey target must fail
    expect(() =>
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'BAD-MISSING',
        title: 'Missing design review',
        roleId: 'fixer',
        acceptanceSpec: { version: 1, kind: 'implementation', designReviewKey: 'NO-SUCH-DR' },
      }),
    ).toThrow(/design_review_target_not_found/iu);

    // Cross-session (main scope) designReviewKey must fail
    expect(() =>
      app.sessionTasks.upsertTask('main', 'main-session-1', {
        key: 'BAD-MAIN',
        title: 'Cross session design review',
        acceptanceSpec: { version: 1, kind: 'implementation', designReviewKey: 'DESIGN-REVIEW' },
      }),
    ).toThrow(/design_review_cross_session/iu);

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DESIGN-REVIEW',
      title: 'Design review',
      objective: 'Audit architecture',
      roleId: 'reviewer',
      acceptanceSpec: { version: 1, kind: 'design_review' },
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1',
      title: 'Implement Q1',
      objective: 'Implement Q1',
      roleId: 'fixer',
      acceptanceSpec: { version: 1, kind: 'implementation', designReviewKey: 'DESIGN-REVIEW' },
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q2',
      title: 'Implement Q2',
      objective: 'Implement Q2',
      dependsOn: ['Q1'],
      roleId: 'fixer',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        designReviewKey: 'DESIGN-REVIEW',
        caseIds: ['D1-FOLD-1'],
      },
    });

    // Cycle via designReviewKey (DESIGN-REVIEW depending on Q1 while Q1 has designReviewKey=DESIGN-REVIEW) must fail
    expect(() =>
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'DESIGN-REVIEW',
        dependsOn: ['Q1'],
      }),
    ).toThrow(/design_review_cycle/iu);

    // Direct runTask on Q1 before DESIGN-REVIEW completes must be blocked at claim time
    await expect(app.sessionTasks.runTask(ws.id, 'Q1')).rejects.toThrow(/design_review_pending/iu);

    // Run DESIGN-REVIEW -> Q1 -> Q2
    await app.sessionTasks.runTask(ws.id, 'DESIGN-REVIEW');
    await app.sessionTasks.runTask(ws.id, 'Q1');
    await app.sessionTasks.runTask(ws.id, 'Q2');

    // Retroactive attachment of unfinished designReviewKey to an already-done task must fail
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DESIGN-REVIEW-2',
      title: 'Second design review',
      roleId: 'reviewer',
      acceptanceSpec: { version: 1, kind: 'design_review' },
    });
    expect(() =>
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'Q1',
        acceptanceSpec: {
          version: 1,
          kind: 'implementation',
          designReviewKey: 'DESIGN-REVIEW-2',
        },
      }),
    ).toThrow(/PROTECTED_TASK|design_review_retroactive_attach|cannot_downgrade_acceptance_spec/iu);

    const q2Prompt = capturedPrompts.get('Q2') ?? '';
    const mandatoryIdx = q2Prompt.indexOf('## Mandatory Design & Review Constraints');
    const planIdx = q2Prompt.indexOf('## Session Plan');
    expect(mandatoryIdx).toBeGreaterThan(-1);
    expect(planIdx).toBeGreaterThan(mandatoryIdx);
    expect(q2Prompt).toContain('onlyFinalVerifyRemaining');
    expect(q2Prompt).toContain('D1-FOLD-1');
  });
});

describe('S-376 P3 D2: review finding lifecycle, partial vs full re-review, stale pass, and 2-round stall', () => {
  it('D2 full lifecycle: FAIL with 2 P1 findings blocks ordinary successor & completion while allowing targeted remediation+re-review; partial/unrelated/stale PASS do NOT clear; full same-version re-review clears', async () => {
    const dir = await makeTempDir('orc-s376-d2-lifecycle-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'const x = 1;\nmodule.exports = { x };\n', 'utf8');
    execFileSync('git', ['add', 'mod.js'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'add mod'], { cwd: dir, stdio: 'pipe' });

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· REV-1 —')) {
        return {
          text: [
            '## Summary',
            'Found 2 P1 issues.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'FAIL',
              findings: [
                { id: 'F-1', severity: 'P1', summary: 'Missing null guard in auth token parser.' },
                { id: 'F-2', severity: 'P1', summary: 'Unbounded retry loop in webhook dispatcher.' },
              ],
              verifiesFindingIds: [],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (req.input.includes('· REV-UNRELATED —')) {
        return {
          text: '## Summary\nUnrelated docs review passed.\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      if (req.input.includes('· REV-STALE —')) {
        // Mutate workspace right during review so post-review live snapshot drifts
        await fsp.writeFile(path.join(dir, 'mod.js'), 'const x = 999;\nmodule.exports = { x };\n', 'utf8');
        return {
          text: '## Summary\nVerified F-1 on old version.\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      if (req.input.includes('· REV-2 —') || req.input.includes('· REV-3 —')) {
        return {
          text: '## Summary\nVerified targeted finding on current version.\n```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      return {
        text: '## Summary\nImplemented targeted fix.\n\n## Artifacts\n- mod.js',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D2 Finding Lifecycle',
      goal: 'Verify finding-level remediation and re-review clearing',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Initial code review',
      objective: 'Review module changes',
      roleId: 'reviewer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SHIP-1',
      title: 'Finalize release notes',
      objective: 'Write release summary after review',
      dependsOn: ['REV-1'],
      roleId: 'fixer',
    });

    // 1) REV-1 finishes done with verdict=FAIL and 2 persisted P1 findings
    const rev1Res = await app.sessionTasks.runTask(ws.id, 'REV-1');
    expect(rev1Res.task.status).toBe('done');
    const findingsAfterRev1 = app.store.listReviewFindings(ws.id);
    expect(findingsAfterRev1.length).toBe(2);
    expect(findingsAfterRev1.every((f) => f.status === 'open')).toBe(true);
    const f1 = findingsAfterRev1[0]!;
    const f2 = findingsAfterRev1[1]!;

    // 2) Ordinary successor SHIP-1 is blocked both in wave scheduling and direct runTask
    const blockedWave = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    expect(blockedWave.executed).toHaveLength(0);
    await expect(app.sessionTasks.runTask(ws.id, 'SHIP-1')).rejects.toThrow(
      /unresolved_review_findings/iu,
    );
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(false);

    // 3) Unrelated PASS reviewer clears ZERO findings
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-UNRELATED',
      title: 'Unrelated docs review',
      objective: 'Review README',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-UNRELATED');
    expect(app.store.listReviewFindings(ws.id).every((f) => f.status === 'open')).toBe(true);

    // 4) Remediation REM-1 targeting ONLY f1 is allowed to run, and advances f1 -> fixed_pending_review
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REM-1',
      title: 'Fix F-1 null guard',
      objective: 'Add null guard in parser',
      afterTaskKeys: ['REV-1'],
      roleId: 'fixer',
      taskKind: 'remediation',
      acceptanceSpec: {
        version: 1,
        kind: 'remediation',
        remediationForFindingIds: [f1.findingId],
        checks: [{ id: 'syn', templateId: 'node_check_syntax', args: ['mod.js'] }],
      },
    });
    const rem1Wave = await app.sessionTasks.runTaskWave(ws.id, {
      mode: 'next_wave',
      permissionMode: 'auto',
    });
    expect(rem1Wave.executed.map((e) => e.key)).toEqual(['REM-1']);
    expect(rem1Wave.executed[0]?.status, rem1Wave.executed[0]?.error).toBe('done');
    const afterRem1 = app.store.listReviewFindings(ws.id);
    expect(afterRem1.find((f) => f.findingId === f1.findingId)?.status).toBe('fixed_pending_review');
    expect(afterRem1.find((f) => f.findingId === f2.findingId)?.status).toBe('open');

    // 4b) P2-5: REV-STALE mutates workspace during review -> PASS on stale snapshot MUST NOT verify f1!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REV-STALE',
      title: 'Stale re-review of F-1',
      objective: 'Re-review F-1 while workspace drifts mid-review',
      afterTaskKeys: ['REM-1'],
      roleId: 'reviewer',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [f1.findingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REV-STALE');
    const afterStale = app.store.listReviewFindings(ws.id);
    expect(afterStale.find((f) => f.findingId === f1.findingId)?.status).toBe('fixed_pending_review');

    // 5) Re-review REV-2 verifies ONLY f1 -> f1 becomes verified, f2 stays open -> SHIP-1 & completion STILL blocked!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REV-2',
      title: 'Re-review F-1 only',
      objective: 'Verify null guard fix',
      afterTaskKeys: ['REM-1'],
      roleId: 'reviewer',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [f1.findingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REV-2');
    const afterRev2 = app.store.listReviewFindings(ws.id);
    expect(afterRev2.find((f) => f.findingId === f1.findingId)?.status).toBe('verified');
    expect(afterRev2.find((f) => f.findingId === f2.findingId)?.status).toBe('open');
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(false);
    await expect(app.sessionTasks.runTask(ws.id, 'SHIP-1')).rejects.toThrow(
      /unresolved_review_findings/iu,
    );

    // 6) Fix F-2 and verify F-2 on current version -> BOTH verified -> SHIP-1 & session_complete unblocked!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REM-2',
      title: 'Fix F-2 retry loop',
      objective: 'Bound retry loop',
      afterTaskKeys: ['REV-1'],
      roleId: 'fixer',
      taskKind: 'remediation',
      acceptanceSpec: {
        version: 1,
        kind: 'remediation',
        remediationForFindingIds: [f2.findingId],
        checks: [{ id: 'syn2', templateId: 'node_check_syntax', args: ['mod.js'] }],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REM-2', { permissionMode: 'auto' });
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REV-3',
      title: 'Re-review F-2',
      objective: 'Verify bounded retry loop',
      afterTaskKeys: ['REM-2'],
      roleId: 'reviewer',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [f2.findingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'REV-3');
    expect(app.store.listReviewFindings(ws.id).every((f) => f.status === 'verified')).toBe(true);

    // Now SHIP-1 can execute and session_complete is allowed!
    const shipRes = await app.sessionTasks.runTask(ws.id, 'SHIP-1');
    expect(shipRes.task.status).toBe('done');
    const finalGate = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(finalGate.allowed).toBe(true);

    // P2-5: Mutating workspace AFTER REV-2/REV-3 passed invalidates verified finding snapshot -> gate blocks again!
    await fsp.writeFile(path.join(dir, 'mod.js'), 'const x = 2026;\nmodule.exports = { x };\n', 'utf8');
    const postDriftGate = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(postDriftGate.allowed).toBe(false);
    expect(postDriftGate.reason).toContain('stale_verified');
  });

  it('D2 two-round same-cause stall: stops automatic remediation DAG expansion and preserves existing retry budgets', async () => {
    const dir = await makeTempDir('orc-s376-d2-stall-');
    const bridge = new FakeBridge(async () => ({
      text: [
        '## Summary',
        'Same race condition persists.',
        '```orc-review-result',
        '{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P1","summary":"Race condition in cache invalidation path."}],"verifiesFindingIds":[]}',
        '```',
      ].join('\n'),
      stopReason: 'completed',
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D2 Stall Detection',
      goal: 'Stop expanding after 2 same-cause review rounds',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-R1',
      title: 'Review round 1',
      roleId: 'reviewer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-R2',
      title: 'Review round 2',
      dependsOn: ['REV-R1'],
      roleId: 'reviewer',
    });
    const impl = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-1',
      title: 'Cache impl',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(impl.id, { attempts: 2 });

    await app.sessionTasks.runTask(ws.id, 'REV-R1');
    await app.sessionTasks.runTask(ws.id, 'REV-R2');

    // Inserting a 3rd auto-remediation task for the same unresolved cause must be rejected with finding_remediation_stalled
    expect(() =>
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'REM-STALLED',
        title: 'Auto-remediate race condition again',
        afterTaskKeys: ['REV-R2'],
        roleId: 'fixer',
        taskKind: 'remediation',
        acceptanceSpec: { version: 1, kind: 'remediation' },
      }),
    ).toThrow(/finding_remediation_stalled/iu);

    // Retry budget on IMPL-1 is strictly preserved (never reset to 0)
    expect(app.store.getSessionTaskById(impl.id)?.attempts).toBe(2);
  });
});

describe('S-376 P3 D3/D4: plugin & service non-downgrade, split inheritance, atomic replan, claim-time gate, and read-only Q&A', () => {
  it('D3/D4: enforces acceptanceSpec across session-tasks plugin tools, blocks downgrade/skip/manual-complete, inherits attempts on split, and rolls back replan atomically', async () => {
    const dir = await makeTempDir('orc-s376-d3-d4-');
    await fsp.writeFile(path.join(dir, 'ok.js'), 'export const ok = true;\n', 'utf8');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nDone.\n\n## Artifacts\n- ok.js',
      stopReason: 'completed',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D3/D4 Plugin & Entry Consistency',
      goal: 'Verify uniform constraint enforcement across all task tools',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });
    const runTool = createPluginToolRunner(app, ws.id);

    // 1) task_set_tree persists acceptanceSpec & validates designReviewKey
    const setTreeRes = await runTool('task_set_tree', {
      tasks: [
        {
          key: 'DESIGN-REVIEW',
          title: 'Design review',
          roleId: 'reviewer',
          acceptanceSpec: { version: 1, kind: 'design_review' },
        },
        {
          key: 'IMPL-1',
          title: 'Governed implementation',
          roleId: 'fixer',
          dependsOn: ['DESIGN-REVIEW'],
          acceptanceSpec: {
            version: 1,
            kind: 'implementation',
            designReviewKey: 'DESIGN-REVIEW',
            checks: [{ id: 'syn', templateId: 'node_check_syntax', args: ['ok.js'] }],
            enforced: true,
          },
        },
      ],
    });
    expect(setTreeRes.isError).toBe(false);
    const implTask = app.sessionTasks.listTasks(ws.id).find((t) => t.key === 'IMPL-1')!;
    expect(implTask.acceptanceSpec?.enforced).toBe(true);
    expect(implTask.acceptanceSpec?.designReviewKey).toBe('DESIGN-REVIEW');

    // 2) task_complete CANNOT bypass governed task
    const completeBypass = await runTool('task_complete', {
      taskRef: 'IMPL-1',
      summary: 'Manually marking done without running checks',
    });
    expect(completeBypass.isError).toBe(true);
    expect(completeBypass.content).toMatch(/cannot_bypass_acceptance_checks/iu);

    // 3) task_skip CANNOT skip governed task or design review
    const skipBypass = await runTool('task_skip', { taskRef: 'IMPL-1', reason: 'skip it' });
    expect(skipBypass.isError).toBe(true);
    expect(skipBypass.content).toMatch(/cannot_skip_governed_task/iu);
    const skipDr = await runTool('task_skip', { taskRef: 'DESIGN-REVIEW', reason: 'skip dr' });
    expect(skipDr.isError).toBe(true);
    expect(skipDr.content).toMatch(/cannot_skip_governed_task/iu);

    // 4) task_upsert CANNOT clear acceptanceSpec, drop checks, or downgrade fixer -> explorer
    const clearSpecRes = await runTool('task_upsert', {
      key: 'IMPL-1',
      acceptanceSpec: null,
    });
    expect(clearSpecRes.isError).toBe(true);
    expect(clearSpecRes.content).toMatch(/cannot_downgrade_acceptance_spec/iu);

    const downgradeRoleRes = await runTool('task_upsert', {
      key: 'IMPL-1',
      roleId: 'explorer',
    });
    expect(downgradeRoleRes.isError).toBe(true);
    expect(downgradeRoleRes.content).toMatch(/cannot_downgrade_task_role/iu);

    // 5) task_split inherits attempts and propagates acceptanceSpec (designReviewKey + enforced + checks)
    app.store.updateSessionTask(implTask.id, { attempts: 1 });
    const splitRes = await runTool('task_split', {
      taskRef: 'IMPL-1',
      subTasks: [
        { key: 'IMPL-1A', title: 'Part A', roleId: 'fixer' },
        { key: 'IMPL-1B', title: 'Part B', roleId: 'fixer' },
      ],
    });
    expect(splitRes.isError).toBe(false);
    const partA = app.sessionTasks.listTasks(ws.id).find((t) => t.key === 'IMPL-1A')!;
    const partB = app.sessionTasks.listTasks(ws.id).find((t) => t.key === 'IMPL-1B')!;
    expect(partA.attempts).toBe(1);
    expect(partB.attempts).toBe(1);
    expect(partA.acceptanceSpec?.designReviewKey).toBe('DESIGN-REVIEW');
    expect(partA.acceptanceSpec?.enforced).toBe(true);
    expect(partA.acceptanceSpec?.checks?.map((c) => c.id)).toEqual(['syn']);

    // 6) task_replan fails atomically when an invalid designReviewKey is supplied (existing tasks preserved intact)
    const beforeReplanKeys = app.sessionTasks
      .listTasks(ws.id)
      .map((t) => t.key)
      .sort();
    const badReplan = await runTool('task_replan', {
      tasks: [
        {
          key: 'NEW-1',
          title: 'Broken ref',
          roleId: 'fixer',
          acceptanceSpec: { version: 1, kind: 'implementation', designReviewKey: 'MISSING-DR' },
        },
      ],
    });
    expect(badReplan.isError).toBe(true);
    expect(
      app.sessionTasks
        .listTasks(ws.id)
        .map((t) => t.key)
        .sort(),
    ).toEqual(beforeReplanKeys);

    // 7) Read-only zero-task Q&A session remains completely unblocked
    const qaWs = app.workSessions.createWorkSession({
      title: 'Simple Q&A',
      goal: 'Explain how verification gate works',
      cwd: dir,
      preset: 'quick',
      useWorktree: false,
    });
    const qaGate = app.workSessions.evaluateVerificationGate(qaWs.id, {
      targetKind: 'session_complete',
    });
    expect(qaGate.allowed).toBe(true);
    expect(qaGate.isReadOnlyZeroTaskPass).toBe(true);
  });

  it('D3 continuous claim-time gate: newly persisted P1 review finding blocks continuous claim of ordinary successor', async () => {
    const dir = await makeTempDir('orc-s376-d3-claim-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nDone.\n\n## Artifacts\n- 无',
      stopReason: 'completed',
    }));
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_CONTINUOUS_DAG: '1' },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Continuous Claim Gate',
      goal: 'Ensure continuous dispatch enforces persisted review findings',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    const rev = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Review',
      roleId: 'reviewer',
    });
    app.store.updateSessionTask(rev.id, { status: 'done', summary: 'FAIL' });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SHIP-1',
      title: 'Ship',
      dependsOn: ['REV-1'],
      roleId: 'fixer',
    });
    // Persist an open P1 finding from REV-1
    app.store.upsertReviewFinding({
      workSessionId: ws.id,
      findingId: `${rev.id}:1:F-1`,
      sourceTaskId: rev.id,
      sourceAttempt: 1,
      localId: 'F-1',
      severity: 'P1',
      status: 'open',
      summary: 'Open P1 defect blocks SHIP-1',
    });

    const gv = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatchRes = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['SHIP-1'],
      expectedGraphVersion: gv,
    });
    const waitRes = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatchRes.runId,
      maxWaitMs: 3000,
    });
    // SHIP-1 must NOT have been claimed or executed!
    expect(waitRes.completedKeys).toEqual([]);
    expect(app.sessionTasks.listTasks(ws.id).find((t) => t.key === 'SHIP-1')?.status).toBe(
      'pending',
    );
  });
});

describe('S-376 P3 R1 gaps: S3 clean no-interference, S5 partial-rerun off, S6 incomplete closure, S7 exact floating_ref_push_forbidden count', () => {
  it('R1 S3 (no interference): clean non-zero-task session without completed verify task cannot pass session_complete with verificationSummary alone', async () => {
    const dir = await makeTempDir('orc-s376-r1-s3-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nImplemented cleanly.\n\n## Artifacts\n- 无',
      stopReason: 'completed',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'R1 S3 Clean Verify Missing',
      goal: 'Ship feature with required verify step',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    const impl = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-1',
      title: 'Implement feature',
      stepId: 'implement',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(impl.id, { status: 'done', summary: 'Feature done' });

    // No failed tasks or errors — ONLY missing verification task/step
    expect(() =>
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'Looks good to me',
        actor: 'agent',
      }),
    ).toThrow(/missing_verification_evidence|no completed verification/iu);
  });

  it('R1 S5 (ORC_EXP_PARTIAL_RERUN=0): side-effect anti-replay remains enforced on task_insert and resetTasksForUserResume', async () => {
    const dir = await makeTempDir('orc-s376-r1-s5-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nOK\n\n## Artifacts\n- 无',
      stopReason: 'completed',
    }));
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_PARTIAL_RERUN: '0' },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'R1 S5 Side-Effect Protection',
      goal: 'Ensure side-effect replay protection holds even when partial rerun is off',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    const pushTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'PUSH-1',
      title: 'Push commit to remote',
      objective: 'Run git push to origin',
      roleId: 'fixer',
    });
    app.store.updateSessionTask(pushTask.id, {
      status: 'blocked',
      attempts: 1,
      error: '[remote_mismatch] git push remote state uncertain after timeout',
    });

    expect(() =>
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'PUSH-2',
        title: 'Replace push',
        replacesFailedTaskKeys: ['PUSH-1'],
        roleId: 'fixer',
      }),
    ).toThrow(/external side effects/iu);

    const resetCount = app.sessionTasks.resetTasksForUserResume(ws.id);
    expect(resetCount).toBe(0);
    expect(app.store.getSessionTaskById(pushTask.id)?.status).toBe('blocked');
  });

  it('R1 S6: explicit allowIncompleteClosure preserves unexecuted steps and marks handoff as incomplete closure', async () => {
    const dir = await makeTempDir('orc-s376-r1-s6-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nOK\n\n## Artifacts\n- 无',
      stopReason: 'completed',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'R1 S6 Incomplete Closure',
      goal: 'Close unfinished session explicitly as user',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Unfinished task',
      roleId: 'fixer',
    });

    const closed = app.workSessions.completeWorkSession(ws.id, {
      actor: 'user',
      allowIncompleteClosure: true,
      reason: 'User stops early',
    });
    expect(closed.status).toBe('done');
    const verifyStep = closed.workflowSteps?.find((s) => s.id === 'verify');
    expect(verifyStep?.status).not.toBe('done');
    expect(closed.verificationSummary).toContain('[unverified_incomplete_closure]');
  });

  it('R1 S7: floating_ref_push_forbidden permission denial is counted exactly once without duplication', async () => {
    const dir = await makeTempDir('orc-s376-r1-s7-');
    const bridge = new FakeBridge(async (req) => {
      await req.onEvent?.({
        type: 'permission.requested',
        timestamp: new Date().toISOString(),
        request: {
          requestId: 'req-float-exact-1',
          toolName: 'run_shell',
          toolKind: 'execute',
          title: 'run_shell',
          input: { command: 'git push origin main' },
          options: [],
        },
      } as never);
      await req.onEvent?.({
        type: 'permission.resolved',
        timestamp: new Date().toISOString(),
        requestId: 'req-float-exact-1',
        decision: {
          outcome: 'deny',
          reason: 'floating_ref_push_forbidden: Must specify exact <40-hex-sha>:refs/heads/<branch>',
        },
      } as never);
      // Duplicate resolved event for the exact same requestId must be deduplicated
      await req.onEvent?.({
        type: 'permission.resolved',
        timestamp: new Date().toISOString(),
        requestId: 'req-float-exact-1',
        decision: {
          outcome: 'deny',
          reason: 'floating_ref_push_forbidden: Must specify exact <40-hex-sha>:refs/heads/<branch>',
        },
      } as never);
      return {
        text: '## Summary\nAttempted push.\n\n## Artifacts\n- 无',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'R1 S7 Exact Denial Count',
      goal: 'Verify exact floating_ref_push_forbidden count = 1',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'PUSH-FLOAT',
      title: 'Push with floating ref',
      objective: 'Push to origin',
      roleId: 'fixer',
    });

    let caughtMsg = '';
    try {
      await app.sessionTasks.runTask(ws.id, 'PUSH-FLOAT');
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toContain('floating_ref_push_forbidden');
    expect(caughtMsg.split('floating_ref_push_forbidden').length - 1).toBe(1);

    const persisted = app.sessionTasks.listTasks(ws.id).find((t) => t.key === 'PUSH-FLOAT')!;
    expect(persisted.status).toBe('failed');
    const errText = persisted.error ?? '';
    expect(errText.split('floating_ref_push_forbidden').length - 1).toBe(1);
  });

  it('P1-3 (D1/D2/D3/R1-S3): blocks zero-execution completeTask on verify/reviewer/governed tasks and rejects zero-attempt verify task in verification gate', async () => {
    const dir = await makeTempDir('orc-s376-p1-3-complete-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nDone.\n\n## Artifacts\n- 无',
      stopReason: 'completed',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'P1-3 CompleteTask & Gate Guard',
      goal: 'Block zero-execution manual completeTask and zero-attempt verify gate bypass',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DESIGN-REVIEW',
      title: 'Design review',
      objective: 'Review design',
      roleId: 'reviewer',
      acceptanceSpec: { version: 1, kind: 'design_review' },
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-PLAIN',
      title: 'Plain implementation blocked by design review',
      objective: 'Implement feature',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-ZERO',
      title: 'Code review',
      objective: 'Review code',
      roleId: 'reviewer',
    });
    const verifyTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'VER-ZERO',
      title: 'Verify step task',
      objective: 'Run verification',
      roleId: 'fixer',
      stepId: 'verify',
    });

    // 1) Zero-execution reviewer task and verify-step task CANNOT be manually completed
    expect(() => app.sessionTasks.completeTask(ws.id, 'REV-ZERO', 'fake pass')).toThrow(
      /cannot_bypass_acceptance_checks/iu,
    );
    expect(() => app.sessionTasks.completeTask(ws.id, 'VER-ZERO', 'fake verify')).toThrow(
      /cannot_bypass_acceptance_checks/iu,
    );

    // 2) Implementation task blocked by pending DESIGN-REVIEW CANNOT be manually completed
    expect(() => app.sessionTasks.completeTask(ws.id, 'IMPL-PLAIN', 'bypass d1')).toThrow(
      /design_review_pending/iu,
    );

    // 3) Even if DB status were forced to 'done' with attempts=0 and no acceptance results, gate rejects missing verification evidence!
    const ws2 = app.workSessions.createWorkSession({
      title: 'P1-3 Zero Attempt Gate',
      goal: 'Reject zero-attempt done verify task',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });
    const v2 = app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'VER-FAKE',
      title: 'Verification',
      objective: 'Verify build',
      roleId: 'fixer',
      stepId: 'verify',
    });
    expect(verifyTask.id).toBeTruthy();
    app.store.updateSessionTask(v2.id, { status: 'done', attempts: 0, summary: 'forged done' });
    const gateEval = app.workSessions.evaluateVerificationGate(ws2.id, {
      targetKind: 'session_complete',
    });
    expect(gateEval.allowed).toBe(false);
    expect(gateEval.blockers.some((b) => b.kind === 'missing_verification_evidence')).toBe(true);
  });

  it('P1-4 (D1/D3): blocks task_remove, task_upsert downgrade (design_review / text check / role), and key-swapping task_replan on governed tasks', async () => {
    const dir = await makeTempDir('orc-s376-p1-4-governance-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nDone.\n\n## Artifacts\n- 无',
      stopReason: 'completed',
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'P1-4 Governance Anti-Bypass',
      goal: 'Prevent removing or stripping governance via remove/upsert/replan',
      cwd: dir,
      preset: 'ship',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DESIGN-REVIEW',
      title: 'Design review',
      objective: 'Review architecture',
      roleId: 'reviewer',
      acceptanceSpec: { version: 1, kind: 'design_review' },
    });
    const implText = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-TEXT',
      title: 'Implement with text check',
      objective: 'Implement feature',
      acceptance: 'pnpm typecheck && pnpm test must pass',
      roleId: 'fixer',
    });
    const implEnf = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-ENF',
      title: 'Enforced implementation',
      objective: 'Implement guarded feature',
      dependsOn: ['DESIGN-REVIEW'],
      roleId: 'fixer',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        designReviewKey: 'DESIGN-REVIEW',
        enforced: true,
        checks: [{ id: 'syn', templateId: 'node_check_syntax', args: ['a.js'] }],
      },
    });
    app.store.updateSessionTask(implEnf.id, { attempts: 1 });

    // 1) removeTask rejects governed tasks (design_review, enforced)
    expect(() => app.sessionTasks.removeTask('work_session', ws.id, 'DESIGN-REVIEW')).toThrow(
      /cannot_bypass_acceptance_checks/iu,
    );
    expect(() => app.sessionTasks.removeTask('work_session', ws.id, 'IMPL-ENF')).toThrow(
      /cannot_bypass_acceptance_checks/iu,
    );

    // 2) upsertTask rejects stripping design_review classification or downgrading fixer -> explorer
    expect(() =>
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'DESIGN-REVIEW',
        title: 'Normal notes',
        acceptanceSpec: null,
      }),
    ).toThrow(/cannot_downgrade_acceptance_spec/iu);
    expect(() =>
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'IMPL-ENF',
        roleId: 'explorer',
      }),
    ).toThrow(/cannot_downgrade_task_role/iu);
    expect(implText.id).toBeTruthy();

    // 3) replanRemainingTasks rejects key-swapping IMPL-ENF -> IMPL-NEW without its governance constraints
    expect(() =>
      app.sessionTasks.replanRemainingTasks(ws.id, [
        {
          key: 'DESIGN-REVIEW',
          title: 'Design review',
          objective: 'Review architecture',
          roleId: 'reviewer',
          acceptanceSpec: { version: 1, kind: 'design_review' },
        },
        {
          key: 'IMPL-TEXT',
          title: 'Implement with text check',
          objective: 'Implement feature',
          acceptance: 'pnpm typecheck && pnpm test must pass',
          roleId: 'fixer',
        },
        {
          key: 'IMPL-NEW',
          title: 'Unprotected replacement',
          objective: 'Skip checks',
          roleId: 'fixer',
        },
      ]),
    ).toThrow(/cannot_downgrade_acceptance_spec/iu);

    // 4) replanRemainingTasks succeeds when replacement preserves constraints AND carries over attempts=1
    const replanned = app.sessionTasks.replanRemainingTasks(ws.id, [
      {
        key: 'DESIGN-REVIEW',
        title: 'Design review',
        objective: 'Review architecture',
        roleId: 'reviewer',
        acceptanceSpec: { version: 1, kind: 'design_review' },
      },
      {
        key: 'IMPL-TEXT',
        title: 'Implement with text check',
        objective: 'Implement feature',
        acceptance: 'pnpm typecheck && pnpm test must pass',
        roleId: 'fixer',
      },
      {
        key: 'IMPL-NEW',
        title: 'Protected replacement',
        objective: 'Keep checks',
        dependsOn: ['DESIGN-REVIEW'],
        roleId: 'fixer',
        acceptanceSpec: {
          version: 1,
          kind: 'implementation',
          designReviewKey: 'DESIGN-REVIEW',
          enforced: true,
          checks: [{ id: 'syn', templateId: 'node_check_syntax', args: ['a.js'] }],
        },
      },
    ]);
    const implNew = replanned.createdTasks.find((t) => t.key === 'IMPL-NEW')!;
    expect(implNew).toBeDefined();
    expect(implNew.attempts).toBe(1);
  });
});
