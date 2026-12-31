import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  evaluateWorkerOutcome,
  extractReviewVerdictAndFindings,
  isReviewerRoleOrStep,
} from '../src/domain/task-outcome-evaluator.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(cwd: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd, stdio: 'pipe' });
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-review-reconcile',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  for (const role of ['fixer', 'reviewer', 'helper', 'explorer'] as const) {
    app.roles.setRoleBinding(role, {
      harnessKind: 'native',
      providerId: 'primary',
      model: role === 'reviewer' ? 'model-v2' : 'model-v1',
    });
  }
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

describe('Review verdict parser & finding reconciliation regressions (S-213 / S-212)', () => {
  it('parses structured orc-review-result blocks cleanly and ignores legacy Markdown prose verdicts', () => {
    const legacyProse = [
      '**PASS / LGTM** — commit `8330b4a` 已完整修复全部发现：',
      '1. **[P1-1]** tests/s29-auto-summary-and-inbox-polish.test.ts',
    ].join('\n');
    expect(extractReviewVerdictAndFindings(legacyProse).reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings(legacyProse).blockingFindings).toEqual([]);
    expect(extractReviewVerdictAndFindings('Verdict: PASS\n**FAIL** — bug').reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings('评审结论：不通过').reviewVerdict).toBeUndefined();

    const structuredPass = [
      '## Summary',
      'All findings verified; noting historical P1-1 recap in prose.',
      '```orc-review-result',
      JSON.stringify({
        verdict: 'PASS',
        findings: [],
        verifiesFindingIds: ['tsk_016be22970:1:F-1-1'],
      }),
      '```',
    ].join('\n');
    const parsed = extractReviewVerdictAndFindings(structuredPass);
    expect(parsed.reviewVerdict).toBe('PASS');
    expect(parsed.blockingFindings).toEqual([]);
    expect(parsed.structuredFindings).toEqual([]);
    expect(parsed.verifiesFindingIds).toEqual(['tsk_016be22970:1:F-1-1']);

    const decision = evaluateWorkerOutcome({
      taskKey: 'RE-REVIEW-S213',
      roleId: 'reviewer',
      replyText: structuredPass,
      stopReason: 'completed',
    });
    expect(decision.outcome).toBe('done');
    expect(decision.reviewVerdict).toBe('PASS');
    expect(decision.blockingFindings).toBeUndefined();

    const structuredFail = [
      '```orc-review-result',
      JSON.stringify({
        verdict: 'FAIL',
        findings: [
          { id: 'F-1', severity: 'P1', summary: 'Missing guard', targetKeys: ['FIX-P1-PERMS'] },
          { id: 'F-2', severity: 'P1', summary: 'Overbroad negation', targetKeys: ['FIX-P1-PERMS'] },
          { id: 'F-3', severity: 'P2', summary: 'Minor doc note', targetKeys: ['FIX-P1-PERMS'] },
        ],
      }),
      '```',
    ].join('\n');
    const parsedFail = extractReviewVerdictAndFindings(structuredFail);
    expect(parsedFail.reviewVerdict).toBe('FAIL');
    expect(parsedFail.blockingFindings).toHaveLength(2);
    expect(parsedFail.structuredFindings).toHaveLength(3);
  });

  it('S-213 end-to-end: retry fix + lineage-linked structured PASS re-review verifies finding and unblocks session completion', async () => {
    const dir = await makeTempDir('orc-s213-e2e-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'export const v = 1;\n', 'utf8');

    let implCalls = 0;
    let firstFindingId = '';
    const bridge = new FakeBridge(async (input) => {
      if (input.input.includes('· IMPL-1 ')) {
        implCalls += 1;
        await fsp.writeFile(path.join(dir, 'mod.js'), `export const v = ${implCalls + 1};\n`, 'utf8');
        return {
          text: `Updated mod.js to v=${implCalls + 1}.\n\n## Summary\nImplemented fix attempt ${implCalls}.\n## Artifacts\n- mod.js`,
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· REVIEW-1 ')) {
        return {
          text: [
            '## Summary',
            'Found 1 P1 and 1 P2.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'FAIL',
              findings: [
                { id: 'F-1', severity: 'P1', summary: 'Missing Enter newline guard in mod.js' },
                { id: 'F-2', severity: 'P2', summary: 'Minor naming cleanup in mod.js' },
              ],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· RE-REVIEW-1 ')) {
        return {
          text: [
            '## Summary',
            'All findings verified cleanly.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'PASS',
              findings: [],
              verifiesFindingIds: [firstFindingId],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return { text: 'Done.', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'S-213 style retry + structured re-review',
      goal: 'Verify structured PASS re-review with explicit verifiesFindingIds clears prior P1 after retry fix',
      cwd: dir,
      preset: 'quick',
      permissionMode: 'auto',
    });

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'IMPL-1',
      title: 'Implement inbox confirmation',
      objective: 'Implement feature in mod.js',
      roleId: 'fixer',
    });
    await app.sessionTasks.runTask(ws.id, 'IMPL-1', { permissionMode: 'auto' });

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REVIEW-1',
      title: 'Review inbox confirmation',
      objective: 'Review mod.js changes',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REVIEW-1', { permissionMode: 'auto' });

    const findingsAfterFail = app.store.listReviewFindings(ws.id);
    const p1 = findingsAfterFail.find((f) => f.severity === 'P1');
    expect(p1?.status).toBe('open');
    firstFindingId = p1!.findingId;

    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(false);

    await app.sessionTasks.retryTask(ws.id, 'IMPL-1', {
      reason: 'Fix P1 newline guard from REVIEW-1',
      runNow: true,
      permissionMode: 'auto',
    });

    // Re-review explicitly declares verifiesFindingIds (no prose scraping)
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'RE-REVIEW-1',
      title: 'Re-review S-213 remediation',
      objective: 'Verify remediation of REVIEW-1 P1 finding',
      afterTaskKeys: ['IMPL-1'],
      roleId: 'reviewer',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [firstFindingId],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-1', { permissionMode: 'auto' });

    const findingsAfterPass = app.store.listReviewFindings(ws.id);
    expect(findingsAfterPass.filter((f) => f.sourceTaskId !== p1!.sourceTaskId)).toEqual([]);
    expect(findingsAfterPass.find((f) => f.findingId === firstFindingId)?.status).toBe('verified');

    const finalGate = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(finalGate.allowed, finalGate.reason).toBe(true);
  });

  it('fail-closed guards: re-review without intervening fix does NOT clear findings, partial verifiesFindingIds does NOT clear unmentioned P1, and contradictory structured PASS with P1 finding does NOT clear prior P1', async () => {
    const dir = await makeTempDir('orc-reconcile-guards-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'export const v = 1;\n', 'utf8');

    let targetFinding1 = '';
    const bridge = new FakeBridge(async (input) => {
      if (input.input.includes('· REV-FAIL ')) {
        return {
          text: [
            '## Summary',
            'Found 2 P1 bugs.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'FAIL',
              findings: [
                { id: 'F-1', severity: 'P1', summary: 'First blocking bug in mod.js' },
                { id: 'F-2', severity: 'P1', summary: 'Second blocking bug in mod.js' },
              ],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· RE-REVIEW-NO-FIX ')) {
        return {
          text: '```orc-review-result\n{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}\n```',
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· FIX-1 ')) {
        await fsp.writeFile(path.join(dir, 'mod.js'), 'export const v = 2;\n', 'utf8');
        return { text: 'Fixed first bug.\n\n## Summary\nFixed bug 1.\n## Artifacts\n- mod.js', stopReason: 'completed' };
      }
      if (input.input.includes('· RE-REVIEW-CONTRADICT ')) {
        return {
          text: [
            '```orc-review-result',
            JSON.stringify({
              verdict: 'PASS',
              findings: [
                { id: 'F-NEW', severity: 'P1', summary: 'Brand new regression introduced in mod.js' },
              ],
              verifiesFindingIds: [targetFinding1],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· RE-REVIEW-PARTIAL ')) {
        return {
          text: `\`\`\`orc-review-result\n${JSON.stringify({ verdict: 'PASS', findings: [], verifiesFindingIds: [targetFinding1] })}\n\`\`\``,
          stopReason: 'completed',
        };
      }
      return { text: 'Done.', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Reconciliation fail-closed guards',
      goal: 'Ensure strict verification guards hold for structured re-reviews',
      cwd: dir,
      preset: 'quick',
      permissionMode: 'auto',
    });

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'REV-FAIL',
      title: 'Initial failing review',
      objective: 'Review mod.js',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-FAIL', { permissionMode: 'auto' });

    const initialFindings = app.store.listReviewFindings(ws.id);
    expect(initialFindings).toHaveLength(2);
    const [f1, f2] = initialFindings;
    targetFinding1 = f1!.findingId;

    // 1) No intervening mutating fix -> PASS MUST NOT clear f1 or f2!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'RE-REVIEW-NO-FIX',
      title: 'Premature re-review without fix',
      objective: 'Re-review REV-FAIL',
      roleId: 'reviewer',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [targetFinding1],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-NO-FIX', { permissionMode: 'auto' });
    expect(app.store.listReviewFindings(ws.id).every((f) => f.status === 'open')).toBe(true);

    // 2) Run an intervening fix, then run a contradictory structured PASS with a P1 finding -> MUST NOT clear f1/f2!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'FIX-1',
      title: 'Fix first bug',
      objective: 'Update mod.js',
      roleId: 'fixer',
    });
    await app.sessionTasks.runTask(ws.id, 'FIX-1', { permissionMode: 'auto' });

    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'RE-REVIEW-CONTRADICT',
      title: 'Contradictory re-review',
      objective: 'Verify REV-FAIL',
      afterTaskKeys: ['FIX-1'],
      roleId: 'reviewer',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [targetFinding1],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-CONTRADICT', { permissionMode: 'auto' });
    const afterContradict = app.store.listReviewFindings(ws.id);
    expect(afterContradict.find((f) => f.findingId === f1!.findingId)?.status).toBe('open');
    expect(afterContradict.find((f) => f.findingId === f2!.findingId)?.status).toBe('open');

    // 3) Clean partial re-review naming only f1 in verifiesFindingIds -> clears f1 ONLY; f2 stays open and gate stays blocked!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'RE-REVIEW-PARTIAL',
      title: 'Partial re-review for f1 only',
      objective: 'Verify f1 only',
      afterTaskKeys: ['FIX-1'],
      roleId: 'reviewer',
      acceptanceSpec: {
        version: 1,
        kind: 'review',
        verifiesFindingIds: [targetFinding1],
      },
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-PARTIAL', { permissionMode: 'auto' });
    const afterPartial = app.store.listReviewFindings(ws.id);
    expect(afterPartial.find((f) => f.findingId === f1!.findingId)?.status).toBe('verified');
    expect(afterPartial.find((f) => f.findingId === f2!.findingId)?.status).toBe('open');
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(false);
  });

  it('F-1: clears P1 findings via non-lineage dynamic re-review using full global findingIds in orc-review-result.verifiesFindingIds', async () => {
    const dir = await makeTempDir('orc-f1-verifies-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'app.js'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', 'app.js'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

    let targetFindingIdA = '';
    let targetFindingIdB = '';
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· REV-INIT ')) {
        return {
          text: [
            '## Summary',
            'Found 2 P1 findings.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'FAIL',
              findings: [
                { id: 'F-A', severity: 'P1', summary: 'First P1 issue' },
                { id: 'F-B', severity: 'P1', summary: 'Second P1 issue' },
              ],
              verifiesFindingIds: [],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (req.input.includes('· FIX-BOTH ')) {
        await fsp.writeFile(path.join(dir, 'app.js'), 'export const v = 2;\n', 'utf8');
        return { text: '## Summary\nFixed both.\n\n## Artifacts\n- app.js', stopReason: 'completed' };
      }
      if (req.input.includes('· REV-DYN-PASS ')) {
        return {
          text: [
            '## Summary',
            'Both findings resolved.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'PASS',
              findings: [],
              verifiesFindingIds: [targetFindingIdA, targetFindingIdB],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return { text: '## Summary\nDone.', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'F-1 dynamic verifiesFindingIds',
      goal: 'Verify orc-review-result verifiesFindingIds closes non-lineage P1 findings',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-INIT',
      title: 'Initial review',
      objective: 'Review app.js',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-INIT');
    const findings = app.store.listReviewFindings(ws.id);
    expect(findings).toHaveLength(2);
    targetFindingIdA = findings.find((f) => f.localId === 'F-A')!.findingId;
    targetFindingIdB = findings.find((f) => f.localId === 'F-B')!.findingId;

    // Independent fix task (no dependency edge to REV-INIT)
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX-BOTH',
      title: 'Fix both issues',
      objective: 'Update app.js',
      roleId: 'fixer',
    });
    await app.sessionTasks.runTask(ws.id, 'FIX-BOTH', { permissionMode: 'auto' });

    // Non-lineage dynamic re-review (no dependsOn, no acceptanceSpec.verifiesFindingIds)
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-DYN-PASS',
      title: 'Independent dynamic re-review',
      objective: 'Confirm fixes in app.js',
      roleId: 'reviewer',
    });
    const revRes = await app.sessionTasks.runTask(ws.id, 'REV-DYN-PASS');
    expect(revRes.outcomeDecision?.verifiesFindingIds).toEqual([targetFindingIdA, targetFindingIdB]);

    const after = app.store.listReviewFindings(ws.id);
    expect(after.every((f) => f.status === 'verified')).toBe(true);
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(true);
  });

  it('F-11: does not clear other reviews sharing localId F-1 when worker verifiesFindingIds uses bare localId', async () => {
    const dir = await makeTempDir('orc-f11-localid-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', 'mod.js'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· REV-ONE ')) {
        return {
          text: [
            '## Summary',
            'Found F-1 in module A.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'FAIL',
              findings: [{ id: 'F-1', severity: 'P1', summary: 'Issue in review 1' }],
              verifiesFindingIds: [],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (req.input.includes('· REV-TWO ')) {
        return {
          text: [
            '## Summary',
            'Found F-1 in module B.',
            '```orc-review-result',
            JSON.stringify({
              verdict: 'FAIL',
              findings: [{ id: 'F-1', severity: 'P1', summary: 'Issue in review 2' }],
              verifiesFindingIds: [],
            }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (req.input.includes('· FIX-1 ')) {
        await fsp.writeFile(path.join(dir, 'mod.js'), 'export const x = 2;\n', 'utf8');
        return { text: '## Summary\nFixed.\n\n## Artifacts\n- mod.js', stopReason: 'completed' };
      }
      return {
        text: [
          '## Summary',
          'Verified F-1.',
          '```orc-review-result',
          JSON.stringify({ verdict: 'PASS', findings: [], verifiesFindingIds: ['F-1'] }),
          '```',
        ].join('\n'),
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'F-11 localId scoping',
      goal: 'Prevent bare localId F-1 from clearing unrelated or ambiguous findings',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-ONE',
      title: 'First review',
      objective: 'Review A',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-ONE');

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-TWO',
      title: 'Second review',
      objective: 'Review B',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-TWO');

    const initialFindings = app.store.listReviewFindings(ws.id);
    const f1FromOne = initialFindings.find((f) => f.summary === 'Issue in review 1')!;
    const f1FromTwo = initialFindings.find((f) => f.summary === 'Issue in review 2')!;

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX-1',
      title: 'Fix module',
      objective: 'Update mod.js',
      roleId: 'fixer',
    });
    await app.sessionTasks.runTask(ws.id, 'FIX-1', { permissionMode: 'auto' });

    // 1) Non-lineage re-review with bare ["F-1"] clears NEITHER finding
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-UNRELATED',
      title: 'Unrelated re-review',
      objective: 'Check F-1',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-UNRELATED');
    const afterUnrelated = app.store.listReviewFindings(ws.id);
    expect(afterUnrelated.find((f) => f.findingId === f1FromOne.findingId)?.status).toBe('open');
    expect(afterUnrelated.find((f) => f.findingId === f1FromTwo.findingId)?.status).toBe('open');

    // 2) Ambiguous lineage re-review depending on BOTH REV-ONE and REV-TWO clears NEITHER finding
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-AMBIGUOUS',
      title: 'Ambiguous lineage re-review',
      objective: 'Check F-1',
      dependsOn: ['REV-ONE', 'REV-TWO'],
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-AMBIGUOUS');
    const afterAmbiguous = app.store.listReviewFindings(ws.id);
    expect(afterAmbiguous.find((f) => f.findingId === f1FromOne.findingId)?.status).toBe('open');
    expect(afterAmbiguous.find((f) => f.findingId === f1FromTwo.findingId)?.status).toBe('open');

    // 3) Unambiguous lineage re-review depending ONLY on REV-ONE clears ONLY REV-ONE's F-1
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-SCOPED-ONE',
      title: 'Scoped re-review for REV-ONE',
      objective: 'Verify REV-ONE F-1',
      dependsOn: ['REV-ONE'],
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'REV-SCOPED-ONE');
    const afterScoped = app.store.listReviewFindings(ws.id);
    expect(afterScoped.find((f) => f.findingId === f1FromOne.findingId)?.status).toBe('verified');
    expect(afterScoped.find((f) => f.findingId === f1FromTwo.findingId)?.status).toBe('open');
  });

  it('F-3/F-12: unifies stepId=review detection, excludes write roles, and emits explicit advisory warning when orc-review-result is missing', () => {
    expect(isReviewerRoleOrStep({ roleId: 'fixer', stepId: 'review' })).toBe(false);
    expect(isReviewerRoleOrStep({ roleId: 'designer', stepId: 'review' })).toBe(false);
    expect(isReviewerRoleOrStep({ roleId: 'helper', stepId: 'review' })).toBe(false);
    expect(isReviewerRoleOrStep({ roleId: 'explorer', stepId: 'review' })).toBe(true);
    expect(isReviewerRoleOrStep({ roleId: 'reviewer', stepId: 'verify' })).toBe(true);
    const missingBlock = evaluateWorkerOutcome({
      taskKey: 'REV-NO-BLOCK',
      stepId: 'review',
      roleId: 'explorer',
      replyText: '## Summary\nLooks good overall, no structured block emitted.',
      stopReason: 'completed',
    });
    expect(missingBlock.outcome).toBe('done');
    expect(missingBlock.advisoryWarnings?.some((w) => w.includes('[advisory:missing_structured_review_result]'))).toBe(true);

    const stepReviewParsed = evaluateWorkerOutcome({
      taskKey: 'REV-STEP-ONLY',
      stepId: 'review',
      roleId: 'explorer',
      replyText: [
        '## Summary',
        'Verified.',
        '```orc-review-result',
        JSON.stringify({
          verdict: 'PASS',
          findings: [],
          verifiesFindingIds: ['tsk_1:1:F-1'],
        }),
        '```',
      ].join('\n'),
      stopReason: 'completed',
    });
    expect(stepReviewParsed.outcome).toBe('done');
    expect(stepReviewParsed.reviewVerdict).toBe('PASS');
    expect(stepReviewParsed.verifiesFindingIds).toEqual(['tsk_1:1:F-1']);
    expect(stepReviewParsed.advisoryWarnings).toBeUndefined();
  });
});
