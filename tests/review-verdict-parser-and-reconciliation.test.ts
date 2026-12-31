import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  evaluateWorkerOutcome,
  extractReviewVerdictAndFindings,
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
  it('parses standalone **PASS / LGTM** re-review reports without scraping recapped [P1-x]/[P2-x] items as new open findings', () => {
    const s213ReReviewReply = [
      '**PASS / LGTM** — commit `8330b4a` 已完整修复 `REVIEW-INBOX-CONFIRM` 的全部 5 项发现（含阻塞项 `tsk_016be22970:1:F-1-1`），未引入新缺陷：',
      '',
      '1. **[P1-1 / `tsk_016be22970:1:F-1-1`]** tests/s29-auto-summary-and-inbox-polish.test.ts 与 tests/s67-post-completion-and-commands.test.ts 已全部适配双阶段 `Enter` 确认。',
      '2. **[P1-2]** `isSubmitEnterKey(data)` 显式排除 `data === "\\n"` 与 `data.charCodeAt(0) === 10 && data.length > 1`，与换行分支对齐。',
      '3. **[P2-3]** `isConfirmableAction()` 对 `$session archive` 返回 `false`，跳过二次确认。',
      '4. **[P2-4]** `updateData()` 同 ID 分支在 `pruneSelections()` 裁剪时清理 `pendingSubmitAction`。',
      '',
      '## Summary',
      '- 复核 commit `8330b4a`，逐项确认 P1-1、P1-2、P2-3、P2-4 均已闭环，结论 **PASS**。',
    ].join('\n');

    const parsed = extractReviewVerdictAndFindings(s213ReReviewReply);
    expect(parsed.reviewVerdict).toBe('PASS');
    expect(parsed.verdictConflict).toBeUndefined();
    expect(parsed.blockingFindings).toEqual([]);
    expect(parsed.structuredFindings).toEqual([]);

    const decision = evaluateWorkerOutcome({
      taskKey: 'RE-REVIEW-S213',
      roleId: 'reviewer',
      replyText: s213ReReviewReply,
      stopReason: 'completed',
    });
    expect(decision.outcome).toBe('done');
    expect(decision.reviewVerdict).toBe('PASS');
    expect(decision.blockingFindings).toBeUndefined();
  });

  it('recognizes top-level standalone & dash-delimited EN/ZH verdicts while ignoring prose and bullet false positives', () => {
    // Positive standalone & dash-delimited cases
    expect(extractReviewVerdictAndFindings('## PASS\nAll checks green.').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('✅ PASS — zero blocking defects.').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('**LGTM** (all 12 tests verified)').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('APPROVED: ready to merge.').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('Verdict — PASS').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('审查通过（零阻塞项）').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('复核通过 — 原阻塞项全部闭环').reviewVerdict).toBe('PASS');

    expect(extractReviewVerdictAndFindings('**FAIL** — 2 P1 regressions found.').reviewVerdict).toBe('FAIL');
    expect(extractReviewVerdictAndFindings('❌ REQUEST CHANGES: missing null check').reviewVerdict).toBe('FAIL');
    expect(extractReviewVerdictAndFindings('NO-GO (security regression)').reviewVerdict).toBe('FAIL');
    expect(extractReviewVerdictAndFindings('评审结论 - 不通过').reviewVerdict).toBe('FAIL');
    expect(extractReviewVerdictAndFindings('审查不通过：仍有 1 项 P1 未解决').reviewVerdict).toBe('FAIL');

    const warnParsed = extractReviewVerdictAndFindings('**PASS WITH WARNINGS** — only minor P2 nits.');
    expect(warnParsed.reviewVerdict).toBe('WARN');
    expect(warnParsed.verdictConflict).toBeUndefined();
    expect(extractReviewVerdictAndFindings('有条件通过（仅剩 P2 优化建议）').reviewVerdict).toBe('WARN');

    // Negative prose / bullet guards (must NOT trigger spurious verdicts or conflicts)
    expect(extractReviewVerdictAndFindings('Pass the options object into init().').reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings('Fail fast when config is missing.').reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings('PASS values directly to the handler without copying.').reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings('FAIL fast on invalid input before mutating state.').reviewVerdict).toBeUndefined();
    expect(extractReviewVerdictAndFindings('Go to the next step after cleanup.').reviewVerdict).toBeUndefined();

    const passWithFailBullet = [
      'Verdict: PASS',
      '- FAIL fast check is covered in unit tests.',
    ].join('\n');
    const parsedPassWithBullet = extractReviewVerdictAndFindings(passWithFailBullet);
    expect(parsedPassWithBullet.reviewVerdict).toBe('PASS');
    expect(parsedPassWithBullet.verdictConflict).toBeUndefined();

    // Real top-level conflict still fails closed
    const realConflict = extractReviewVerdictAndFindings('Verdict: PASS\n**FAIL** — blocking bug remains.');
    expect(realConflict.reviewVerdict).toBe('FAIL');
    expect(realConflict.verdictConflict).toBe(true);
  });

  it('ignores ## Summary / ## Resolved sections and multi-ID enumeration bullets while keeping fail-closed check for explicit ## Blocking Findings', () => {
    // S-212 real failure: FAIL report with 2 real P1s + 1 P2 and a ## Summary bullet starting with `P1-2、P1-3...`
    const s212FailReply = [
      'Verdict: FAIL',
      '',
      '## Review Findings',
      '- **[P1]** Target: FIX-P1-PERMS — `TURN_PUSH_ZH_NEGATION_RE` 漏检语气词与宾语。',
      '  - 证据：用户回复「先别推了」仍误授权。',
      '- **[P1]** Target: FIX-P1-PERMS — 否定正则跨度过宽误杀正常确认授权流。',
      '- **[P2]** Target: FIX-P1-PERMS — 英文 `open issue` 缺非提单宾语排除。',
      '',
      '## Resolved Findings',
      '- **[P1]** `danger-fastpath.ts` 移除 `node -e` 管道快速放行已闭环。',
      '',
      '## Summary',
      '- P1-2、P1-3、P1-4、P1-5 验证通过；P1-1 检出 2 项 `P1` 与 1 项 `P2`，判定 `FAIL`。',
      '',
      '## Artifacts',
      '- 无',
    ].join('\n');

    const parsedS212 = extractReviewVerdictAndFindings(s212FailReply);
    expect(parsedS212.reviewVerdict).toBe('FAIL');
    expect(parsedS212.blockingFindings).toHaveLength(2);
    expect(parsedS212.structuredFindings).toHaveLength(3);
    expect(parsedS212.blockingFindings.every((f) => !f.includes('P1-2、P1-3'))).toBe(true);

    // Top-level bare enumeration bullet without heading must also not become a synthetic P1 finding
    const bareEnumSummary = [
      'Reviewed remediation diff:',
      '- P1-2、P1-3、P1-4 验证通过。',
    ].join('\n');
    expect(extractReviewVerdictAndFindings(bareEnumSummary).blockingFindings).toEqual([]);

    // Contradictory report (Verdict: PASS + explicit ## Blocking Findings with P1) MUST still fail closed!
    const contradictoryPass = [
      'Verdict: PASS',
      '',
      '## Blocking Findings',
      '- [P1] Unchecked null pointer in src/auth.ts:42 causes crash on empty token.',
    ].join('\n');
    const parsedContradictory = extractReviewVerdictAndFindings(contradictoryPass);
    expect(parsedContradictory.blockingFindings).toHaveLength(1);
    expect(parsedContradictory.blockingFindings[0]).toContain('Unchecked null pointer');
  });

  it('S-213 end-to-end: retry fix + text-referenced **PASS / LGTM** re-review without REVIEW dep verifies finding and unblocks session completion', async () => {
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
            'Verdict: FAIL',
            '',
            '## Blocking Findings',
            '- [P1] Missing Enter newline guard in mod.js',
            '- [P2] Minor naming cleanup in mod.js',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· RE-REVIEW-1 ')) {
        return {
          text: [
            `**PASS / LGTM** — commit verified; all findings from \`REVIEW-1\` (including blocking finding \`${firstFindingId}\`) are resolved:`,
            '',
            `1. **[P1-1 / \`${firstFindingId}\`]** Enter newline guard is implemented and covered by tests.`,
            '2. **[P2-2]** Minor naming cleanup is complete.',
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
      title: 'S-213 style retry + text-referenced re-review',
      goal: 'Verify text-referenced PASS / LGTM re-review clears prior P1 after retry fix',
      cwd: dir,
      preset: 'quick',
      permissionMode: 'auto',
    });

    // 1) Initial implementation + independent review (no dependsOn edge between them, matching S-213)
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

    // Session completion is blocked by open P1
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(false);

    // 2) Retry IMPL-1 (in-place fix after REVIEW-1) — no explicit remediation task depending on REVIEW-1
    await app.sessionTasks.retryTask(ws.id, 'IMPL-1', {
      reason: 'Fix P1 newline guard from REVIEW-1',
      runNow: true,
      permissionMode: 'auto',
    });

    // 3) Re-review depends only on IMPL-1 (NOT REVIEW-1) and omits verifiesFindingIds, citing REVIEW-1 & findingId in prose
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'RE-REVIEW-1',
      title: 'Re-review S-213 remediation',
      objective: `Verify remediation of findings from REVIEW-1 (${firstFindingId})`,
      afterTaskKeys: ['IMPL-1'],
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-1', { permissionMode: 'auto' });

    const findingsAfterPass = app.store.listReviewFindings(ws.id);
    // Must NOT create any spurious open findings from RE-REVIEW-1's recapped P1/P2 list
    expect(findingsAfterPass.filter((f) => f.sourceTaskId !== p1!.sourceTaskId)).toEqual([]);
    // Original P1 MUST now be verified
    expect(findingsAfterPass.find((f) => f.findingId === firstFindingId)?.status).toBe('verified');

    const finalGate = app.workSessions.evaluateVerificationGate(ws.id, {
      targetKind: 'session_complete',
    });
    expect(finalGate.allowed, finalGate.reason).toBe(true);
  });

  it('fail-closed guards: text-referenced re-review does NOT clear findings without intervening fix, partial finding mention does NOT clear unmentioned P1, and contradictory PASS with ## Blocking Findings does NOT clear prior P1', async () => {
    const dir = await makeTempDir('orc-reconcile-guards-');
    initGitRepo(dir);
    await fsp.writeFile(path.join(dir, 'mod.js'), 'export const v = 1;\n', 'utf8');

    let targetFinding1 = '';
    const bridge = new FakeBridge(async (input) => {
      if (input.input.includes('· REV-FAIL ')) {
        return {
          text: [
            'Verdict: FAIL',
            '',
            '## Blocking Findings',
            '- [P1] First blocking bug in mod.js',
            '- [P1] Second blocking bug in mod.js',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· RE-REVIEW-NO-FIX ')) {
        return {
          text: '**PASS / LGTM** — REV-FAIL looks fine without any fix.',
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
            `Verdict: PASS`,
            `Verified REV-FAIL (${targetFinding1}).`,
            '',
            '## Blocking Findings',
            '- [P1] Brand new regression introduced in mod.js',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      if (input.input.includes('· RE-REVIEW-PARTIAL ')) {
        return {
          text: `**PASS / LGTM** — verified REV-FAIL finding \`${targetFinding1}\` only.`,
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
      goal: 'Ensure strict verification guards hold for text-referenced re-reviews',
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

    // 1) No intervening mutating fix -> text-referenced PASS MUST NOT clear f1 or f2!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'RE-REVIEW-NO-FIX',
      title: 'Premature re-review without fix',
      objective: 'Re-review REV-FAIL',
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-NO-FIX', { permissionMode: 'auto' });
    expect(app.store.listReviewFindings(ws.id).every((f) => f.status === 'open')).toBe(true);

    // 2) Run an intervening fix, then run a contradictory PASS with ## Blocking Findings -> MUST NOT clear f1/f2!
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
      objective: `Verify REV-FAIL (${targetFinding1})`,
      afterTaskKeys: ['FIX-1'],
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-CONTRADICT', { permissionMode: 'auto' });
    const afterContradict = app.store.listReviewFindings(ws.id);
    expect(afterContradict.find((f) => f.findingId === f1!.findingId)?.status).toBe('open');
    expect(afterContradict.find((f) => f.findingId === f2!.findingId)?.status).toBe('open');

    // 3) Clean partial re-review naming only f1 -> clears f1 ONLY; f2 stays open and gate stays blocked!
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'RE-REVIEW-PARTIAL',
      title: 'Partial re-review for f1 only',
      objective: `Verify REV-FAIL finding ${targetFinding1}`,
      afterTaskKeys: ['FIX-1'],
      roleId: 'reviewer',
    });
    await app.sessionTasks.runTask(ws.id, 'RE-REVIEW-PARTIAL', { permissionMode: 'auto' });
    const afterPartial = app.store.listReviewFindings(ws.id);
    expect(afterPartial.find((f) => f.findingId === f1!.findingId)?.status).toBe('verified');
    expect(afterPartial.find((f) => f.findingId === f2!.findingId)?.status).toBe('open');
    expect(
      app.workSessions.evaluateVerificationGate(ws.id, { targetKind: 'session_complete' }).allowed,
    ).toBe(false);
  });
});
