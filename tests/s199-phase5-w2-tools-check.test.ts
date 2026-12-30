import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { WORKER_BRIEF_CONTEXT_BUDGET_CHARS } from '../src/app/session-task-service.js';
import {
  parseStandardCheckFromTask,
  StandardCheckExecutor,
  type StandardCheckProcessInput,
} from '../src/app/standard-check-executor.js';
import type { WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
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

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s199-w2',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  for (const roleId of ['fixer', 'helper', 'reviewer', 'explorer'] as const) {
    app.roles.setRoleBinding(roleId, {
      harnessKind: 'native',
      providerId: 'primary',
      model: 'model-v1',
    });
  }
}

function buildPluginCtx(app: OrcApp, ws: WorkSession): AgentPluginContext {
  const domain = app.domains.getActive();
  return {
    mode: 'work_session',
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
    getActiveWorkSessionId: () => ws.id,
  };
}

function getSessionTaskTools(app: OrcApp, ws: WorkSession): Map<string, RegisteredPluginTool> {
  const ctx = buildPluginCtx(app, ws);
  return new Map(
    createSessionTasksPlugin(app.sessionTasks, app.workSessions, app.roles)
      .createTools(ctx)
      .map((t) => [t.name, t]),
  );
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

describe('S-199 Phase 5 W2 (G5): Controlled standard checks, dedupe, Git/file/config invalidation & zero model fallback', () => {
  it('executes standard templates without spawning LLM worker, dedupes concurrent identical runs, invalidates on source/config/Git HEAD change, and forces full verify on final step', async () => {
    const dir = await makeTempDir('orc-s199-w2-stdcheck-');
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'w2@example.com']);
    git(dir, ['config', 'user.name', 'W2 Tester']);

    await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'w2-sample', version: '1.0.0' }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(dir, 'src/math.ts'),
      'export function add(a: number, b: number): number { return a + b; }\n',
      'utf8',
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'initial']);

    let runnerCalls = 0;
    let releaseConcurrent!: () => void;
    const concurrentGate = new Promise<void>((res) => {
      releaseConcurrent = res;
    });
    let holdFirstRun = true;

    const executor = new StandardCheckExecutor({
      standardCheckEnabled: true,
      incrementalVerifyEnabled: true,
      processRunner: async (_input: StandardCheckProcessInput) => {
        runnerCalls += 1;
        if (holdFirstRun) {
          holdFirstRun = false;
          await concurrentGate;
        }
        return { exitCode: 0, stdout: 'tsc ok\n', stderr: '', timedOut: false, durationMs: 12 };
      },
    });

    const ctx = {
      workSessionId: 'ws-g5-1',
      domainId: 'dom-g5',
      workspaceRoot: dir,
      permissionMode: 'auto' as const,
      effectiveRoleId: 'helper' as const,
      toolVersionOverride: 'node:v22|typescript@5.8.0',
    };

    // 1) Concurrent identical checks merge into ONE execution
    const p1 = executor.execute({ templateId: 'tsc_noemit' }, ctx);
    const p2 = executor.execute({ templateId: 'tsc_noemit' }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    releaseConcurrent();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('passed');
    expect(r2.status).toBe('passed');
    expect(runnerCalls).toBe(1);
    expect(r1.dedupedInFlight || r2.dedupedInFlight).toBe(true);
    const fpInitial = r1.fingerprint!.fingerprint;
    const gitHashInitial = r1.fingerprint!.gitStateHash;

    // 2) Identical repeat hits session cache (0 new runs)
    const rCache = await executor.execute({ templateId: 'tsc_noemit' }, ctx);
    expect(rCache.status).toBe('passed');
    expect(rCache.cacheHit).toBe(true);
    expect(runnerCalls).toBe(1);

    // 3) Source file change invalidates cache
    await fsp.writeFile(
      path.join(dir, 'src/math.ts'),
      'export function add(a: number, b: number): number { return a + b + 0; }\n',
      'utf8',
    );
    const rAfterSrc = await executor.execute({ templateId: 'tsc_noemit' }, ctx);
    expect(rAfterSrc.status).toBe('passed');
    expect(rAfterSrc.cacheHit).toBe(false);
    expect(rAfterSrc.fingerprint!.fingerprint).not.toBe(fpInitial);
    expect(runnerCalls).toBe(2);

    // 4) Config file change invalidates cache
    await fsp.writeFile(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'ES2022' } }),
      'utf8',
    );
    const rAfterCfg = await executor.execute({ templateId: 'tsc_noemit' }, ctx);
    expect(rAfterCfg.cacheHit).toBe(false);
    expect(runnerCalls).toBe(3);

    // 5) Git HEAD change WITHOUT changing working-tree file bytes invalidates cache via gitStateHash!
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'commit changes']);
    const rAfterCommit1 = await executor.execute({ templateId: 'tsc_noemit' }, ctx);
    expect(rAfterCommit1.cacheHit).toBe(false);
    expect(rAfterCommit1.fingerprint!.gitStateHash).not.toBe(gitHashInitial);
    expect(runnerCalls).toBe(4);

    // Empty commit changes ONLY Git HEAD (identical working tree bytes!) -> MUST invalidate cache!
    git(dir, ['commit', '--allow-empty', '-m', 'advance HEAD only']);
    const rAfterEmptyCommit = await executor.execute({ templateId: 'tsc_noemit' }, ctx);
    expect(rAfterEmptyCommit.cacheHit).toBe(false);
    expect(rAfterEmptyCommit.fingerprint!.gitStateHash).not.toBe(
      rAfterCommit1.fingerprint!.gitStateHash,
    );
    expect(runnerCalls).toBe(5);

    // 6) Final verification ALWAYS forces full run (never hits session cache)
    const rFinal = await executor.execute(
      { templateId: 'tsc_noemit', isFinalVerification: true },
      ctx,
    );
    expect(rFinal.status).toBe('passed');
    expect(rFinal.forcedFullVerify).toBe(true);
    expect(rFinal.cacheHit).toBe(false);
    expect(runnerCalls).toBe(6);

    // 7) End-to-end SessionTaskService: hitting explicit standard_check spawns ZERO LLM workers!
    const bridge = new FakeBridge(async () => ({ text: 'SHOULD_NOT_BE_CALLED' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Standard check no-LLM test',
      goal: 'Run node_check_syntax without spawning LLM worker',
      cwd: dir,
      permissionMode: 'auto',
    });
    await fsp.writeFile(path.join(dir, 'check.mjs'), 'export const x = 1;\n', 'utf8');
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SYN-1',
      title: 'Syntax check',
      objective: 'standard_check: node_check_syntax --check check.mjs',
      roleId: 'helper',
    });
    const runRes = await app.sessionTasks.runTask(ws.id, 'SYN-1');
    expect(runRes.task.status).toBe('done');
    expect(runRes.agentRef).toBe('standard-check');
    expect(bridge.calls.length).toBe(0); // Zero LLM worker spawned!
  });

  it('rejects whitelist violations, push/deploy/mixed writes, and failed checks with zero side effects and zero fallback to model worker', async () => {
    const dir = await makeTempDir('orc-s199-w2-reject-');
    const bridge = new FakeBridge(async () => ({ text: 'MODEL_FALLBACK_MUST_NOT_RUN' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Standard check rejection & no-fallback',
      goal: 'Ensure denied/failed checks never fall back to model worker',
      cwd: dir,
      permissionMode: 'auto',
    });

    // 1) JSON fence with push/deploy/shell metacharacters -> rejected directly
    expect(
      parseStandardCheckFromTask({
        objective: '```standard-check\n{"templateId":"git_readonly_inspect","args":["push","origin","main"]}\n```',
      }).kind,
    ).toBe('rejected');
    expect(
      parseStandardCheckFromTask({
        objective: '```standard-check\n{"templateId":"tsc_noemit","args":["--noEmit;rm -rf /"]}\n```',
      }).kind,
    ).toBe('rejected');

    // 2) Push / deploy / mixed write commands are NOT auto-executed
    expect(parseStandardCheckFromTask({ objective: 'git push origin main' }).kind).toBe('unknown');
    expect(parseStandardCheckFromTask({ objective: 'tsc --noEmit && git push origin main' }).kind).toBe(
      'unknown',
    );
    expect(parseStandardCheckFromTask({ objective: 'Deploy service to production' }).kind).toBe(
      'unknown',
    );

    // 3) Rejected standard_check directive in SessionTaskService stops immediately with 0 LLM calls
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'BAD-CHECK',
      title: 'Forbidden standard_check',
      objective: 'standard_check: git_readonly_inspect push origin main',
      roleId: 'helper',
    });
    await expect(app.sessionTasks.runTask(ws.id, 'BAD-CHECK')).rejects.toThrow(
      /forbidden|Write\/commit\/push\/deploy/i,
    );
    expect(bridge.calls.length).toBe(0);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'BAD-CHECK')?.status).toBe('failed');

    // 4) Failed standard check (syntax error, non-zero exit code) stops immediately with 0 LLM fallback
    await fsp.writeFile(path.join(dir, 'broken.mjs'), 'export const = ;\n', 'utf8');
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FAIL-SYN',
      title: 'Broken syntax check',
      objective: 'standard_check: node_check_syntax --check broken.mjs',
      roleId: 'helper',
    });
    await expect(app.sessionTasks.runTask(ws.id, 'FAIL-SYN')).rejects.toThrow();
    expect(bridge.calls.length).toBe(0);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'FAIL-SYN')?.status).toBe('failed');

    // 5) Whitelist flag violation (`vitest run --update` write flag) denied with 0 runner & 0 LLM calls
    let runnerCalls = 0;
    const executor = new StandardCheckExecutor({
      standardCheckEnabled: true,
      processRunner: async () => {
        runnerCalls += 1;
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
      },
    });
    const deniedWriteFlag = await executor.execute(
      { templateId: 'vitest_run', args: ['run', '--update'] },
      {
        workSessionId: ws.id,
        domainId: ws.domainId,
        workspaceRoot: dir,
        permissionMode: 'auto',
        effectiveRoleId: 'helper',
      },
    );
    expect(deniedWriteFlag.status).toBe('denied');
    expect(runnerCalls).toBe(0);
  });
});

describe('S-199 Phase 5 W2 (G5): Compact write-backs, full evidence drilldown & test-writing worker brief', () => {
  it('supports compact write-backs on task_insert/task_replan/task_adopt_proposal, summary task_list, and full task_get_output evidence', async () => {
    const dir = await makeTempDir('orc-s199-w2-compact-tools-');
    const fullWorkerOutput = `## Summary\nImplemented feature X.\n\n## Detailed Evidence\n${'diagnostic_line_12345 '.repeat(40)}\n## Artifacts\n- src/feature.ts`;
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: fullWorkerOutput })),
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Compact tools & full evidence',
      goal: 'Verify compact write-backs and complete task_get_output',
      cwd: dir,
      permissionMode: 'auto',
    });
    const tools = getSessionTaskTools(app, ws);
    const execMeta = {
      runId: 'w2-tools',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // task_insert with compact: true
    const insRaw = await tools.get('task_insert')!.execute(
      {
        key: 'T1',
        title: 'Base task',
        objective: 'Implement feature X',
        roleId: 'fixer',
        compact: true,
      },
      execMeta,
    );
    expect(insRaw.isError).toBe(false);
    const insObj = JSON.parse(insRaw.content) as { ok: boolean; key?: string; changed?: string[] };
    expect(insObj.ok).toBe(true);
    expect(insObj.key).toBe('T1');

    // Run T1 so worker session has full output
    await app.sessionTasks.runTask(ws.id, 'T1');

    // Propose & adopt with compact: true
    const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Follow-up check',
      objective: 'Verify edge case',
      proposedByTaskRef: 'T1',
    });
    const adoptRaw = await tools.get('task_adopt_proposal')!.execute(
      {
        proposalRef: prop.id,
        decision: 'adopt',
        key: 'T2',
        roleId: 'helper',
        compact: true,
      },
      execMeta,
    );
    expect(adoptRaw.isError).toBe(false);
    const adoptObj = JSON.parse(adoptRaw.content) as { ok: boolean; decision?: string };
    expect(adoptObj.ok).toBe(true);

    // task_replan with compact: true
    const replanRaw = await tools.get('task_replan')!.execute(
      {
        tasks: [
          {
            key: 'T3',
            title: 'Replanned follow-up',
            objective: 'Run final check',
            roleId: 'helper',
            dependsOn: ['T1'],
          },
        ],
        compact: true,
      },
      execMeta,
    );
    expect(replanRaw.isError).toBe(false);
    expect(JSON.parse(replanRaw.content).ok).toBe(true);

    // task_list({ view: 'summary' }) vs task_get_output full evidence
    const summaryList = await tools.get('task_list')!.execute({ view: 'summary' }, execMeta);
    expect(summaryList.isError).toBe(false);
    expect(summaryList.content).toContain('"T1"');

    const fullOut = await tools.get('task_get_output')!.execute(
      { taskRef: 'T1', maxChars: 4000 },
      execMeta,
    );
    expect(fullOut.isError).toBe(false);
    expect(fullOut.content).toContain('diagnostic_line_12345');

    // Prompts include compact write-back & standard_check guidance in both slim and full modes
    const stPrompt = createSessionTasksPlugin(
      app.sessionTasks,
      app.workSessions,
      app.roles,
    ).buildSystemPrompt?.(buildPluginCtx(app, ws));
    expect(stPrompt).toContain('task_insert');
    expect(stPrompt).toContain('task_get_output');
    expect(stPrompt).toContain('standard_check');
  });

  it('injects adjacent test paths, real exported signatures (reflecting live API changes), and upstream refs into fixer test-writing briefs while keeping reviewer untrimmed', async () => {
    const dir = await makeTempDir('orc-s199-w2-testbrief-');
    await fsp.mkdir(path.join(dir, 'src/domain'), { recursive: true });
    await fsp.mkdir(path.join(dir, 'tests'), { recursive: true });

    const calcSrcPath = path.join(dir, 'src/domain/calculator.ts');
    await fsp.writeFile(
      calcSrcPath,
      [
        'export function calculateInvoiceTotal(items: readonly number[], taxRate: number): number {',
        '  return items.reduce((a, b) => a + b, 0) * (1 + taxRate);',
        '}',
        '',
        'export function formatReceiptSummary(total: number): string {',
        '  return `Total: ${total.toFixed(2)}`;',
        '}',
      ].join('\n'),
      'utf8',
    );
    await fsp.writeFile(
      path.join(dir, 'tests/calculator.test.ts'),
      'import { describe, expect, it } from "vitest";\ndescribe("calc", () => { it("ok", () => expect(1).toBe(1)); });\n',
      'utf8',
    );

    const capturedBriefs = new Map<string, string>();
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('TEST-1')) {
        capturedBriefs.set('TEST-1', req.input);
      } else if (req.input.includes('TEST-2')) {
        capturedBriefs.set('TEST-2', req.input);
      } else if (req.input.includes('REV-1')) {
        capturedBriefs.set('REV-1', req.input);
      }
      return { text: '## Summary\nDone.\n## Artifacts\n- src/domain/calculator.ts' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextScopedReadHint: true,
      },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Test-writing brief & reviewer isolation',
      goal: 'Verify grounded test brief injection and untrimmed reviewer brief',
      cwd: dir,
      permissionMode: 'auto',
    });

    // Seed upstream completed implementation task with rich summary
    const impl = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-1',
      title: 'Implement invoice calculator',
      objective: 'Implement src/domain/calculator.ts',
      roleId: 'fixer',
    });
    const longDetailedSummary = `Implemented calculateInvoiceTotal & formatReceiptSummary. ${'upstream_detail_evidence_marker '.repeat(80)}END_MARKER_UNTRIMMED`;
    app.store.updateSessionTask(impl.id, {
      status: 'done',
      summary: longDetailedSummary,
      artifacts: ['src/domain/calculator.ts'],
    });

    // 1) Fixer test-writing task receives adjacent test path, real exported signatures, and upstream refs
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'TEST-1',
      title: 'Write unit tests for calculator',
      objective: 'Write unit tests covering src/domain/calculator.ts edge cases',
      roleId: 'fixer',
      dependsOn: ['IMPL-1'],
    });
    await app.sessionTasks.runTask(ws.id, 'TEST-1');

    const testBrief1 = capturedBriefs.get('TEST-1') ?? '';
    expect(testBrief1).toContain('## Test-Writing Reference (Adjacent Tests & Real Signatures)');
    expect(testBrief1).toContain('tests/calculator.test.ts');
    expect(testBrief1).toContain('calculateInvoiceTotal(items: readonly number[], taxRate: number): number');
    expect(testBrief1).toContain('formatReceiptSummary(total: number): string');
    expect(testBrief1).toContain('task_get_output({ taskRef: "IMPL-1" })');

    // 2) G5 "测试 API 变更": modify exported signature on disk -> next brief immediately picks up new signature!
    await fsp.writeFile(
      calcSrcPath,
      [
        'export function calculateInvoiceTotal(items: readonly number[], opts: { readonly taxRate: number; readonly discount?: number }): number {',
        '  const subtotal = items.reduce((a, b) => a + b, 0) - (opts.discount ?? 0);',
        '  return subtotal * (1 + opts.taxRate);',
        '}',
      ].join('\n'),
      'utf8',
    );
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'TEST-2',
      title: 'Update unit tests after calculator API change',
      objective: 'Update unit tests in tests/calculator.test.ts for updated src/domain/calculator.ts API',
      roleId: 'fixer',
      dependsOn: ['IMPL-1'],
    });
    await app.sessionTasks.runTask(ws.id, 'TEST-2');

    const testBrief2 = capturedBriefs.get('TEST-2') ?? '';
    expect(testBrief2).toContain('opts: { readonly taxRate: number; readonly discount?: number }');

    // 3) Independent reviewer MUST NOT be trimmed and MUST NOT get scoped read restriction or test-writing block
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-1',
      title: 'Independent review of calculator & tests',
      objective: 'Review src/domain/calculator.ts and tests/calculator.test.ts thoroughly',
      roleId: 'reviewer',
      dependsOn: ['IMPL-1'],
    });
    await app.sessionTasks.runTask(ws.id, 'REV-1');

    const revBrief = capturedBriefs.get('REV-1') ?? '';
    expect(revBrief).not.toContain('## Test-Writing Reference');
    expect(revBrief).not.toContain('## Scoped Reading Guidance');
    expect(revBrief).not.toContain('trimmed to budget');
    expect(revBrief).toContain('END_MARKER_UNTRIMMED');
  });

  it('never folds or clips independent @reviewer briefs exceeding 3600 chars (with SessionPlan + multiple upstream artifacts) under both contextAutoReuseThreshold ON and OFF', async () => {
    const dir = await makeTempDir('orc-s199-w2-reviewer-untrimmed-');
    await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'src/alpha.ts'), 'export const alpha = 1;\n', 'utf8');
    await fsp.writeFile(path.join(dir, 'src/beta.ts'), 'export const beta = 2;\n', 'utf8');
    await fsp.writeFile(path.join(dir, 'src/gamma.ts'), 'export const gamma = 3;\n', 'utf8');

    for (const autoReuse of [true, false]) {
      let capturedReviewerBrief = '';
      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('REV-OVER-BUDGET')) {
          capturedReviewerBrief = req.input;
        }
        return { text: '## Review Verdict\nVerdict: PASS\n## Summary\nVerified.' };
      });

      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge,
        efficiencyFlags: {
          contextAutoReuseThreshold: autoReuse,
          contextBudget: true,
          contextScopedReadHint: true,
        },
      });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: `Reviewer over-budget protection autoReuse=${String(autoReuse)}`,
        goal: `Verify independent reviewer brief > 3600 chars is never folded or clipped. ${'goal_detail_token '.repeat(35)}`,
        cwd: dir,
        permissionMode: 'auto',
      });

      // Seed a large SessionPlan (> 1200 chars) so total brief comfortably exceeds WORKER_BRIEF_CONTEXT_BUDGET_CHARS (3600)
      app.store.createSessionPlan({
        workSessionId: ws.id,
        markdown: `# Execution Plan\nPLAN_HEAD_MARKER\n${'- Detailed step specification and invariants for verification.\n'.repeat(28)}PLAN_TAIL_MARKER`,
        sections: {
          problemAnalysis: 'Audit alpha, beta, and gamma modules.',
          implementationSteps: 'Review all 3 upstream artifacts.',
          risksAndMitigation: 'Never fold reviewer evidence.',
          acceptanceCriteria: 'All findings reported.',
        },
      });

      // Seed 3 upstream completed tasks with rich summaries & artifacts (> 2400 chars combined)
      const upstreams = [
        { key: 'UP-A', file: 'src/alpha.ts', marker: 'UPSTREAM_ALPHA_MIDDLE_EVIDENCE_111' },
        { key: 'UP-B', file: 'src/beta.ts', marker: 'UPSTREAM_BETA_MIDDLE_EVIDENCE_222' },
        { key: 'UP-C', file: 'src/gamma.ts', marker: 'UPSTREAM_GAMMA_TAIL_EVIDENCE_333' },
      ] as const;

      for (const up of upstreams) {
        const t = app.sessionTasks.upsertTask('work_session', ws.id, {
          key: up.key,
          title: `Implement ${up.file}`,
          objective: `Implement ${up.file}`,
          roleId: 'fixer',
        });
        app.store.updateSessionTask(t.id, {
          status: 'done',
          summary: `${up.key} completed with full diagnostics. ${'upstream_payload_segment '.repeat(34)} ${up.marker}`,
          artifacts: [up.file],
        });
      }

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV-OVER-BUDGET',
        title: 'Independent audit of UP-A, UP-B, UP-C',
        objective: 'Perform full independent review across alpha, beta, gamma and plan invariants.',
        roleId: 'reviewer',
        dependsOn: ['UP-A', 'UP-B', 'UP-C'],
      });

      await app.sessionTasks.runTask(ws.id, 'REV-OVER-BUDGET');

      expect(capturedReviewerBrief.length).toBeGreaterThan(WORKER_BRIEF_CONTEXT_BUDGET_CHARS);
      expect(capturedReviewerBrief).not.toContain('folded to fit brief budget');
      expect(capturedReviewerBrief).not.toContain('trimmed to budget');
      expect(capturedReviewerBrief).not.toContain('Plan excerpt trimmed');
      expect(capturedReviewerBrief).toContain('PLAN_HEAD_MARKER');
      expect(capturedReviewerBrief).toContain('PLAN_TAIL_MARKER');
      expect(capturedReviewerBrief).toContain('UPSTREAM_ALPHA_MIDDLE_EVIDENCE_111');
      expect(capturedReviewerBrief).toContain('UPSTREAM_BETA_MIDDLE_EVIDENCE_222');
      expect(capturedReviewerBrief).toContain('UPSTREAM_GAMMA_TAIL_EVIDENCE_333');
      expect(capturedReviewerBrief).toContain('src/alpha.ts');
      expect(capturedReviewerBrief).toContain('src/beta.ts');
      expect(capturedReviewerBrief).toContain('src/gamma.ts');
    }
  });

  it('invalidates or disables incremental cache when explicit inputFiles omit dirty workspace edits (both bounded and >400-file git workspaces)', async () => {
    // 1) Bounded workspace: explicit inputFiles merges workspace source hashes so editing uncovered sibling invalidates cache
    {
      const dir = await makeTempDir('orc-s199-w2-p3-small-');
      await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
      await fsp.writeFile(path.join(dir, 'src/math.ts'), 'export const a = 1;\n', 'utf8');
      await fsp.writeFile(path.join(dir, 'src/helper.ts'), 'export const h = 1;\n', 'utf8');

      let runnerCalls = 0;
      const executor = new StandardCheckExecutor({
        standardCheckEnabled: true,
        incrementalVerifyEnabled: true,
        processRunner: async () => {
          runnerCalls += 1;
          return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 5 };
        },
      });
      const ctx = {
        workSessionId: 'ws-p3-small',
        domainId: 'dom-p3',
        workspaceRoot: dir,
        permissionMode: 'auto' as const,
        effectiveRoleId: 'helper' as const,
        toolVersionOverride: 'node:v22|typescript@5.8.0',
      };
      const spec = { templateId: 'tsc_noemit' as const, inputFiles: ['src/math.ts'] };

      const r1 = await executor.execute(spec, ctx);
      expect(r1.fingerprint?.proofComplete).toBe(true);
      expect(r1.cacheHit).toBe(false);
      expect(runnerCalls).toBe(1);

      const r2 = await executor.execute(spec, ctx);
      expect(r2.cacheHit).toBe(true);
      expect(runnerCalls).toBe(1);

      // Mutate uncovered sibling src/helper.ts -> MUST invalidate cache!
      await fsp.writeFile(path.join(dir, 'src/helper.ts'), 'export const h = 2;\n', 'utf8');
      const r3 = await executor.execute(spec, ctx);
      expect(r3.cacheHit).toBe(false);
      expect(r3.fingerprint?.fingerprint).not.toBe(r1.fingerprint?.fingerprint);
      expect(runnerCalls).toBe(2);
    }

    // 2) Large git workspace (> 400 files exceeding bounded scan): uncovered dirty file forces proofComplete = false
    {
      const dir = await makeTempDir('orc-s199-w2-p3-large-');
      git(dir, ['init', '-b', 'main']);
      git(dir, ['config', 'user.email', 'p3@example.com']);
      git(dir, ['config', 'user.name', 'P3 Tester']);
      await fsp.mkdir(path.join(dir, 'src/many'), { recursive: true });
      await fsp.writeFile(path.join(dir, 'src/math.ts'), 'export const a = 1;\n', 'utf8');
      await fsp.writeFile(path.join(dir, 'src/helper.ts'), 'export const h = 1;\n', 'utf8');
      await Promise.all(
        Array.from({ length: 405 }, (_, i) =>
          fsp.writeFile(path.join(dir, `src/many/f_${i}.ts`), `export const v${i} = ${i};\n`, 'utf8'),
        ),
      );
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'seed 407 files']);

      let runnerCalls = 0;
      const executor = new StandardCheckExecutor({
        standardCheckEnabled: true,
        incrementalVerifyEnabled: true,
        processRunner: async () => {
          runnerCalls += 1;
          return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 5 };
        },
      });
      const ctx = {
        workSessionId: 'ws-p3-large',
        domainId: 'dom-p3',
        workspaceRoot: dir,
        permissionMode: 'auto' as const,
        effectiveRoleId: 'helper' as const,
        toolVersionOverride: 'node:v22|typescript@5.8.0',
      };
      const spec = { templateId: 'tsc_noemit' as const, inputFiles: ['src/math.ts'] };

      // Clean git tree -> explicit inputFiles covers all dirty changes (none) -> proofComplete true & cacheable
      const rClean1 = await executor.execute(spec, ctx);
      expect(rClean1.fingerprint?.proofComplete).toBe(true);
      expect(rClean1.cacheHit).toBe(false);
      const rClean2 = await executor.execute(spec, ctx);
      expect(rClean2.cacheHit).toBe(true);
      expect(runnerCalls).toBe(1);

      // Dirty uncovered file src/helper.ts -> proofComplete MUST become false and NEVER hit cache!
      await fsp.writeFile(path.join(dir, 'src/helper.ts'), 'export const h = 999;\n', 'utf8');
      const rDirty1 = await executor.execute(spec, ctx);
      expect(rDirty1.fingerprint?.proofComplete).toBe(false);
      expect(rDirty1.fingerprint?.missingProofReason).toContain('src/helper.ts');
      expect(rDirty1.cacheHit).toBe(false);
      const rDirty2 = await executor.execute(spec, ctx);
      expect(rDirty2.fingerprint?.proofComplete).toBe(false);
      expect(rDirty2.cacheHit).toBe(false);
      expect(runnerCalls).toBe(3);
    }
  });
});
