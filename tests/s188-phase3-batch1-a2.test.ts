import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { resolveCompactToolsEnabled } from '../src/domain/efficiency-flags.js';
import type { WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-a2',
    defaultModel: 'gpt-5',
    models: ['gpt-5'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

function makeWorkSessionCtx(app: OrcApp, ws: WorkSession): AgentPluginContext {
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
  };
}

function getAllTools(app: OrcApp, ws: WorkSession): Map<string, RegisteredPluginTool> {
  const ctx = makeWorkSessionCtx(app, ws);
  const taskPlugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
  const wsPlugin = createWorkSessionsPlugin(app);
  return new Map(
    [...taskPlugin.createTools(ctx), ...wsPlugin.createTools(ctx)].map((t) => [t.name, t]),
  );
}

afterEach(async () => {
  delete process.env['ORC_EXP_COMPACT_TOOLS'];
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 1 A2: Compact task_list (summary/full/taskRef/cursor), compact write tools, and rollback switch', () => {
  it('achieves >=85% byte reduction on a realistic multi-task tree (counting pagination + detail lookup) and computes stats/formatted lazily', async () => {
    const dir = await makeTempDir('orc-a2-byte-reduction-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Large Multi-Task Session',
      goal: 'Verify >=85% byte reduction on summary + pagination + detail lookup',
      preset: 'epic',
      cwd: dir,
      useWorktree: false,
    });

    const longObjective =
      'Inspect all affected service handlers, trace call chains across plugins, adapters, and domain state machines, verify edge cases, and keep backward compatibility across existing regression tests. '.repeat(
        6,
      );
    const longAcceptance =
      'All targeted unit tests, integration tests, and TypeScript strict checks pass with zero regressions and documented rollback switch behavior. '.repeat(
        5,
      );
    const longSummary =
      'Completed implementation and verification across all scoped files with full evidence logs and regression checks. '.repeat(
        4,
      );
    const longStackError = `AssertionError: expected worker output to match contract at src/app/session-task-service.ts:4128\n${'  at TaskDispatchManager.execute (src/app/task-dispatch-manager.ts:295:14)\n'.repeat(
      8,
    )}END_OF_STACK_MARKER`;

    // Build a realistic 15-task hierarchical tree (roots + children, done/failed/blocked/pending + proposal)
    const root1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Explore architecture & baseline',
      objective: longObjective,
      acceptance: longAcceptance,
      roleId: 'explorer',
      note: 'Detailed exploration notes '.repeat(8),
    });
    app.store.updateSessionTask(root1.id, {
      status: 'done',
      attempts: 1,
      summary: longSummary,
      artifacts: [
        'src/app/session-task-service.ts',
        'src/app/task-dispatch-manager.ts',
        'src/plugins/session-tasks-plugin.ts',
        'src/plugins/work-sessions-plugin.ts',
      ],
    });

    for (let i = 2; i <= 14; i += 1) {
      const key = `T${i}`;
      const parentId = i >= 6 && i <= 10 ? root1.id : undefined;
      const dependsOn = i === 5 ? ['T4'] : i > 2 ? [`T${i - 1}`] : ['T1'];
      const task = app.sessionTasks.upsertTask('work_session', ws.id, {
        key,
        ...(parentId ? { parentId } : {}),
        title: `Implement slice item ${i}`,
        objective: longObjective,
        acceptance: longAcceptance,
        dependsOn,
        roleId: i % 3 === 0 ? 'reviewer' : 'fixer',
        note: `Implementation context and constraints for task ${i}. `.repeat(6),
      });
      if (i === 2 || i === 3) {
        app.store.updateSessionTask(task.id, {
          status: 'done',
          attempts: 1,
          summary: longSummary,
          artifacts: [`src/mod-${i}.ts`, `tests/mod-${i}.test.ts`],
        });
      } else if (i === 4) {
        app.store.updateSessionTask(task.id, {
          status: 'failed',
          attempts: 2,
          error: longStackError,
        });
      }
    }

    const proposal = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Add follow-up compatibility check',
      objective: longObjective,
      acceptance: longAcceptance,
      rationale: 'Discovered edge case during T3 verification '.repeat(5),
      roleId: 'reviewer',
      proposedByTaskRef: 'T3',
    });

    const tools = getAllTools(app, ws);
    const taskListTool = tools.get('task_list')!;
    const execCtx = {
      runId: 'r_a2',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // Baseline: legacy full view (default)
    const fullRaw = await taskListTool.execute({}, execCtx);
    expect(fullRaw.isError).toBe(false);
    const fullBytes = Buffer.byteLength(fullRaw.content, 'utf8');
    const fullParsed = JSON.parse(fullRaw.content) as {
      formatted: string[];
      tasks: Array<Record<string, unknown>>;
    };
    expect(fullParsed.formatted.length).toBeGreaterThan(0);
    expect(fullParsed.tasks).toHaveLength(15);

    // Spy on getWorkSessionTokenUsage to verify summary + detail do NOT compute full session stats
    const tokenUsageSpy = vi.spyOn(app.workSessions, 'getWorkSessionTokenUsage');

    // Candidate: paginated summary view (2 pages of limit=8) + on-demand detail lookup for failed task T4
    const page1Raw = await taskListTool.execute({ view: 'summary', limit: 8 }, execCtx);
    expect(page1Raw.isError).toBe(false);
    const page1 = JSON.parse(page1Raw.content) as {
      view: string;
      scopeId: string;
      summary: { total: number; done: number; failed: number };
      listVersion: string;
      pendingProposalsCount: number;
      hasMore: boolean;
      nextCursor?: string;
      formatted?: unknown;
      tasks: Array<{
        id: string;
        key?: string;
        title: string;
        status: string;
        parentId?: string;
        roleId?: string;
        dependsOn?: string[];
        attempts: number;
        taskKind?: string;
        blockedByFailure?: boolean;
        error?: string;
        hasFullError?: boolean;
        detailHint?: string;
        objective?: unknown;
        artifacts?: unknown;
      }>;
    };

    expect(page1.view).toBe('summary');
    expect(page1.scopeId).toBe(ws.id);
    expect(page1.summary.total).toBe(15);
    expect(page1.pendingProposalsCount).toBe(1);
    expect(page1.listVersion).toMatch(/^[a-f0-9]{12}$/);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.formatted).toBeUndefined();
    expect(page1.tasks).toHaveLength(8);
    expect(page1.tasks.every((t) => t.objective === undefined && t.artifacts === undefined)).toBe(
      true,
    );

    const page2Raw = await taskListTool.execute(
      { view: 'summary', limit: 8, cursor: page1.nextCursor },
      execCtx,
    );
    expect(page2Raw.isError).toBe(false);
    const page2 = JSON.parse(page2Raw.content) as typeof page1;
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeUndefined();
    expect(page2.tasks).toHaveLength(7);

    const allSummaryItems = [...page1.tasks, ...page2.tasks];
    expect(allSummaryItems).toHaveLength(15);

    // Verify hierarchy (parentId), failed error truncation + hint, blocker flag, and proposal taskKind
    const t4Summary = allSummaryItems.find((t) => t.key === 'T4')!;
    expect(t4Summary.status).toBe('failed');
    expect(t4Summary.attempts).toBe(2);
    expect(t4Summary.hasFullError).toBe(true);
    expect(t4Summary.detailHint).toContain('task_list({ taskRef: "T4" })');
    expect(t4Summary.error!.length).toBeLessThanOrEqual(160);
    expect(t4Summary.error).not.toContain('END_OF_STACK_MARKER');

    const t5Summary = allSummaryItems.find((t) => t.key === 'T5')!;
    expect(t5Summary.blockedByFailure).toBe(true);
    expect(t5Summary.dependsOn).toEqual(['T4']);

    const t6Summary = allSummaryItems.find((t) => t.key === 'T6')!;
    expect(t6Summary.parentId).toBe(root1.id);

    const proposalSummary = allSummaryItems.find((t) => t.id === proposal.id)!;
    expect(proposalSummary.taskKind).toBe('proposal');
    expect(proposalSummary.status).toBe('waiting_approval');

    // Drill down on T4 to recover full error & details
    const detailT4Raw = await taskListTool.execute({ taskRef: 'T4' }, execCtx);
    expect(detailT4Raw.isError).toBe(false);
    const detailT4 = JSON.parse(detailT4Raw.content) as {
      view: string;
      listVersion: string;
      pendingProposalsCount: number;
      task: {
        key: string;
        error: string;
        objective: string;
        acceptance: string;
        attempts: number;
      };
    };
    expect(detailT4.view).toBe('detail');
    expect(detailT4.listVersion).toBe(page1.listVersion);
    expect(detailT4.task.key).toBe('T4');
    expect(detailT4.task.error).toBe(longStackError);
    expect(detailT4.task.error).toContain('END_OF_STACK_MARKER');
    expect(detailT4.task.objective).toBe(longObjective.trim());

    // Stats were NEVER computed during summary or detail queries
    expect(tokenUsageSpy).not.toHaveBeenCalled();

    // Measure byte reduction: pure summary AND total (all pages + detail drilldown) both >= 85%
    const summaryPagesBytes =
      Buffer.byteLength(page1Raw.content, 'utf8') + Buffer.byteLength(page2Raw.content, 'utf8');
    const totalWithDetailBytes =
      summaryPagesBytes + Buffer.byteLength(detailT4Raw.content, 'utf8');

    const pureReduction = 1 - summaryPagesBytes / fullBytes;
    const totalReduction = 1 - totalWithDetailBytes / fullBytes;

    expect(pureReduction).toBeGreaterThanOrEqual(0.9);
    expect(totalReduction).toBeGreaterThanOrEqual(0.85);
  });

  it('binds pagination cursor to listVersion, flags staleCursor with refreshHint on mutation, and recovers full proposal/blocker details via taskRef', async () => {
    const dir = await makeTempDir('orc-a2-stale-cursor-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Stale Cursor Test',
      goal: 'Verify listVersion-bound pagination cursor',
      cwd: dir,
      useWorktree: false,
    });

    for (let i = 1; i <= 6; i += 1) {
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: `T${i}`,
        title: `Task ${i}`,
        objective: `Objective ${i}`,
        ...(i === 2 ? { dependsOn: ['T1'] } : {}),
        roleId: 'fixer',
      });
    }
    const t1 = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    app.store.updateSessionTask(t1.id, { status: 'failed', attempts: 1, error: 'T1 error' });

    const proposal = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Extra verification task',
      objective: 'Verify extra invariant',
      rationale: 'Found gap',
      roleId: 'reviewer',
    });

    const tools = getAllTools(app, ws);
    const taskListTool = tools.get('task_list')!;
    const execCtx = {
      runId: 'r_cursor',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    const p1 = JSON.parse(
      (await taskListTool.execute({ view: 'summary', limit: 3 }, execCtx)).content,
    ) as { listVersion: string; nextCursor: string; hasMore: boolean };
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    // Mutate task list -> listVersion changes
    app.sessionTasks.completeTask(ws.id, 'T3', 'Done');

    const stale = JSON.parse(
      (await taskListTool.execute({ view: 'summary', limit: 3, cursor: p1.nextCursor }, execCtx))
        .content,
    ) as {
      staleCursor: boolean;
      listVersion: string;
      expectedListVersion: string;
      refreshHint: string;
      tasks: unknown[];
    };
    expect(stale.staleCursor).toBe(true);
    expect(stale.expectedListVersion).toBe(p1.listVersion);
    expect(stale.listVersion).not.toBe(p1.listVersion);
    expect(stale.refreshHint).toContain('without cursor');
    expect(stale.tasks).toEqual([]);

    // Malformed cursor also returns staleCursor + refreshHint
    const badCursor = JSON.parse(
      (await taskListTool.execute({ view: 'summary', cursor: 'not-valid-cursor!!' }, execCtx))
        .content,
    ) as { staleCursor: boolean; refreshHint: string };
    expect(badCursor.staleCursor).toBe(true);
    expect(badCursor.refreshHint).toContain('Invalid pagination cursor');

    // Recover blocker & proposal details via taskRef
    const blockedDetail = JSON.parse(
      (await taskListTool.execute({ taskRef: 'T2' }, execCtx)).content,
    ) as { task: { key: string; blockedByFailure: boolean; dependsOn: string[] } };
    expect(blockedDetail.task.key).toBe('T2');
    expect(blockedDetail.task.blockedByFailure).toBe(true);
    expect(blockedDetail.task.dependsOn).toEqual(['T1']);

    const proposalDetail = JSON.parse(
      (await taskListTool.execute({ taskRef: proposal.id }, execCtx)).content,
    ) as { task: { id: string; isPendingProposal: boolean; status: string } };
    expect(proposalDetail.task.id).toBe(proposal.id);
    expect(proposalDetail.task.isPendingProposal).toBe(true);
    expect(proposalDetail.task.status).toBe('waiting_approval');

    const missingDetail = await taskListTool.execute({ taskRef: 'NON_EXISTENT' }, execCtx);
    expect(missingDetail.isError).toBe(true);
  });

  it('supports compact=true on task and session write/status tools while preserving denials, errors, retries, pending approvals, and delivery gates', async () => {
    const dir = await makeTempDir('orc-a2-compact-writes-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge(), env: {} });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Compact Write Tools',
      goal: 'Verify compact write responses and safety invariants',
      preset: 'epic',
      cwd: dir,
      useWorktree: false,
    });

    const tools = getAllTools(app, ws);
    const execCtx = {
      runId: 'r_writes',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // 1. task_set_tree(compact: true) returns compact summary without formatted tree
    const setTreeCompactRaw = await tools.get('task_set_tree')!.execute(
      {
        compact: true,
        tasks: [
          { key: 'T1', title: 'Step 1', objective: 'Long objective '.repeat(10), roleId: 'fixer' },
          { key: 'T2', title: 'Step 2', objective: 'Long objective '.repeat(10), dependsOn: ['T1'], roleId: 'reviewer' },
        ],
      },
      execCtx,
    );
    expect(setTreeCompactRaw.isError).toBe(false);
    const setTreeCompact = JSON.parse(setTreeCompactRaw.content) as {
      ok: boolean;
      taskCount: number;
      formatted?: unknown;
      validation: { valid: boolean };
      nextStep: string;
    };
    expect(setTreeCompact.ok).toBe(true);
    expect(setTreeCompact.taskCount).toBe(2);
    expect(setTreeCompact.formatted).toBeUndefined();
    expect(setTreeCompact.validation.valid).toBe(true);
    expect(setTreeCompact.nextStep).toContain('task_dispatch');

    // 2. task_upsert(compact: true) returns changed fields & remainingRetries; cycle error is preserved!
    const upsertCompact = JSON.parse(
      (
        await tools.get('task_upsert')!.execute(
          { key: 'T1', note: 'Updated guidance', compact: true },
          execCtx,
        )
      ).content,
    ) as {
      ok: boolean;
      key: string;
      changed: string[];
      remainingRetries: number;
      validation: { valid: boolean };
    };
    expect(upsertCompact.ok).toBe(true);
    expect(upsertCompact.changed).toContain('note');
    expect(upsertCompact.remainingRetries).toBe(3);

    const cycleErr = await tools.get('task_upsert')!.execute(
      { key: 'T1', dependsOn: ['T2'], compact: true },
      execCtx,
    );
    expect(cycleErr.isError).toBe(true);
    expect(cycleErr.content).toContain('Cycle detected');

    // 3. task_assign_worker(compact: true) preserves raw provider/model denial
    const deniedAssign = await tools.get('task_assign_worker')!.execute(
      { taskRef: 'T1', spec: 'native:openai@gpt-5', compact: true },
      execCtx,
    );
    expect(deniedAssign.isError).toBe(true);
    expect(deniedAssign.content).toContain('prohibited');

    const okAssign = JSON.parse(
      (
        await tools.get('task_assign_worker')!.execute(
          { taskRef: 'T1', spec: '@helper', compact: true },
          execCtx,
        )
      ).content,
    ) as { ok: boolean; roleId: string; changed: string[] };
    expect(okAssign.ok).toBe(true);
    expect(okAssign.roleId).toBe('helper');

    // 4. task_insert / task_split / task_skip / task_complete / task_replan compact responses
    const inserted = JSON.parse(
      (
        await tools.get('task_insert')!.execute(
          { key: 'T1B', title: 'Spliced check', afterTaskKeys: ['T1'], beforeTaskKeys: ['T2'], compact: true },
          execCtx,
        )
      ).content,
    ) as { ok: boolean; key: string; rewiredKeys: string[] };
    expect(inserted.ok).toBe(true);
    expect(inserted.key).toBe('T1B');

    const split = JSON.parse(
      (
        await tools.get('task_split')!.execute(
          {
            taskRef: 'T1B',
            subTasks: [
              { key: 'T1B1', title: 'Sub 1' },
              { key: 'T1B2', title: 'Sub 2' },
            ],
            compact: true,
          },
          execCtx,
        )
      ).content,
    ) as { ok: boolean; subTaskKeys: string[]; originalStatus: string };
    expect(split.ok).toBe(true);
    expect(split.subTaskKeys).toEqual(['T1B1', 'T1B2']);
    expect(split.originalStatus).toBe('skipped');

    const skipped = JSON.parse(
      (await tools.get('task_skip')!.execute({ taskRef: 'T1B2', compact: true }, execCtx)).content,
    ) as { ok: boolean; status: string };
    expect(skipped.ok).toBe(true);
    expect(skipped.status).toBe('skipped');

    const completed = JSON.parse(
      (await tools.get('task_complete')!.execute({ taskRef: 'T1', summary: 'Done', compact: true }, execCtx)).content,
    ) as { ok: boolean; status: string; changed: string[] };
    expect(completed.ok).toBe(true);
    expect(completed.status).toBe('done');
    expect(completed.changed).toEqual(['status', 'summary']);

    // 5. Proposal adopt preserves pendingProposalsCount
    const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Check edge case',
      objective: 'Verify',
      roleId: 'reviewer',
    });
    const adopted = JSON.parse(
      (
        await tools.get('task_adopt_proposal')!.execute(
          { proposalRef: prop.id, action: 'adopt', key: 'TP1', compact: true },
          execCtx,
        )
      ).content,
    ) as { ok: boolean; action: string; pendingProposalsCount: number };
    expect(adopted.ok).toBe(true);
    expect(adopted.action).toBe('adopt');
    expect(adopted.pendingProposalsCount).toBe(0);

    // 6. work-sessions-plugin: session_save_plan / session_approve_plan / session_advance_step / session_get / session_complete
    const badPlan = await tools.get('session_save_plan')!.execute(
      { markdown: '## Only one section\nIncomplete', compact: true },
      execCtx,
    );
    expect(badPlan.isError).toBe(true);
    expect(badPlan.content).toContain('Plan validation failed');

    const validPlanMd = [
      '## 问题分析',
      '分析背景与范围。'.repeat(10),
      '## 实施步骤',
      '1. 实现；2. 验证。'.repeat(10),
      '## 风险与应对',
      '保留回滚开关与回归测试。'.repeat(10),
      '## 验收标准',
      '单测与 typecheck 全部通过。'.repeat(10),
    ].join('\n');
    const savedPlanRaw = await tools.get('session_save_plan')!.execute(
      { markdown: validPlanMd, compact: true },
      execCtx,
    );
    expect(savedPlanRaw.isError).toBe(false);
    const savedPlan = JSON.parse(savedPlanRaw.content) as {
      ok: boolean;
      planVersion: number;
      pendingApproval: boolean;
      markdown?: string;
    };
    expect(savedPlan.ok).toBe(true);
    expect(savedPlan.planVersion).toBe(1);
    expect(savedPlan.pendingApproval).toBe(true);
    expect(savedPlan.markdown).toBeUndefined();

    const sessionGetCompact = JSON.parse(
      (await tools.get('session_get')!.execute({ compact: true }, execCtx)).content,
    ) as { code: string; activePlan: { pendingApproval: boolean }; phaseGate: string };
    expect(sessionGetCompact.code).toBe(ws.code);
    expect(sessionGetCompact.activePlan.pendingApproval).toBe(true);
    expect(sessionGetCompact.phaseGate).toBe('plan_approval');

    const approvedPlan = JSON.parse(
      (await tools.get('session_approve_plan')!.execute({ compact: true }, execCtx)).content,
    ) as { ok: boolean; pendingApproval: boolean; planStatus: string };
    expect(approvedPlan.ok).toBe(true);
    expect(approvedPlan.pendingApproval).toBe(false);
    expect(approvedPlan.planStatus).toBe('approved');

    // session_complete(compact: true) MUST preserve delivery/workflow gates in full!
    const gatedCompleteRaw = await tools.get('session_complete')!.execute(
      { verificationSummary: 'attempt early close', compact: true },
      execCtx,
    );
    expect(gatedCompleteRaw.isError).toBe(false);
    const gatedComplete = JSON.parse(gatedCompleteRaw.content) as {
      ok: boolean;
      gated: boolean;
      reason: string;
      incompleteSteps?: Array<{ id: string }>;
      guidance: string;
    };
    expect(gatedComplete.ok).toBe(false);
    expect(gatedComplete.gated).toBe(true);
    expect(gatedComplete.reason).toBe('workflow_steps_incomplete');
    expect(gatedComplete.incompleteSteps?.length).toBeGreaterThan(0);
    expect(gatedComplete.guidance).toBeTruthy();

    // Advance step with compact: true omits full workflowSteps array
    const advCompact = JSON.parse(
      (
        await tools.get('session_advance_step')!.execute(
          { stepId: 'execute_tasks', summary: 'Executed', compact: true },
          execCtx,
        )
      ).content,
    ) as {
      ok: boolean;
      updatedStep: { id: string; status: string };
      nextStep: { id: string } | null;
      workflowSteps?: unknown;
    };
    expect(advCompact.ok).toBe(true);
    expect(advCompact.updatedStep.id).toBe('execute_tasks');
    expect(advCompact.workflowSteps).toBeUndefined();
  });

  it('preserves legacy default behavior and supports rollback switch ORC_EXP_COMPACT_TOOLS=0 (including prompt guidance)', async () => {
    expect(resolveCompactToolsEnabled({ env: {} })).toBe(true);
    expect(resolveCompactToolsEnabled({ env: { ORC_EXP_COMPACT_TOOLS: '1' } })).toBe(true);
    expect(resolveCompactToolsEnabled({ env: { ORC_EXP_COMPACT_TOOLS: '0' } })).toBe(false);
    expect(resolveCompactToolsEnabled({ env: { ORC_EXP_COMPACT_TOOLS: 'false' } })).toBe(false);

    const dir = await makeTempDir('orc-a2-rollback-');
    const appEnabled = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(),
      env: {},
    });
    openApps.push(appEnabled);
    seedProvider(appEnabled);
    const wsOn = appEnabled.workSessions.createWorkSession({
      title: 'Prompt Check On',
      goal: 'Check prompt hints',
      cwd: dir,
      useWorktree: false,
    });

    const pluginOn = createSessionTasksPlugin(appEnabled.sessionTasks, appEnabled.workSessions);
    const wsPromptOn = pluginOn.buildSystemPrompt(makeWorkSessionCtx(appEnabled, wsOn));
    expect(wsPromptOn).toContain('task_list({ view: "summary" })');
    const workerPromptOn = pluginOn.buildSystemPrompt({
      ...makeWorkSessionCtx(appEnabled, wsOn),
      mode: 'task_worker',
    });
    expect(workerPromptOn).toContain('task_list({ view: "summary" })');

    // Rollback app with ORC_EXP_COMPACT_TOOLS=0
    const appDisabled = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(),
      env: { ORC_EXP_COMPACT_TOOLS: '0' },
    });
    openApps.push(appDisabled);
    seedProvider(appDisabled);
    expect(appDisabled.sessionTasks.isCompactToolsEnabled()).toBe(false);

    const wsOff = appDisabled.workSessions.createWorkSession({
      title: 'Rollback Test',
      goal: 'Verify rollback restores legacy shapes',
      cwd: dir,
      useWorktree: false,
    });
    for (let i = 1; i <= 4; i += 1) {
      appDisabled.sessionTasks.upsertTask('work_session', wsOff.id, {
        key: `T${i}`,
        title: `Task ${i}`,
        objective: `Objective ${i}`,
        roleId: 'fixer',
      });
    }

    const pluginOff = createSessionTasksPlugin(appDisabled.sessionTasks, appDisabled.workSessions);
    const wsPromptOff = pluginOff.buildSystemPrompt(makeWorkSessionCtx(appDisabled, wsOff));
    expect(wsPromptOff).not.toContain('task_list({ view: "summary" })');

    const toolsOff = getAllTools(appDisabled, wsOff);
    const execCtx = {
      runId: 'r_rb',
      sessionId: wsOff.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // task_list({ view: 'summary', limit: 2 }) falls back to exact legacy full payload
    const listFallbackRaw = await toolsOff.get('task_list')!.execute(
      { view: 'summary', limit: 2 },
      execCtx,
    );
    expect(listFallbackRaw.isError).toBe(false);
    const listFallback = JSON.parse(listFallbackRaw.content) as {
      view?: string;
      formatted: string[];
      tasks: unknown[];
    };
    expect(listFallback.view).toBeUndefined();
    expect(Array.isArray(listFallback.formatted)).toBe(true);
    expect(listFallback.tasks).toHaveLength(4);

    // task_upsert({ compact: true }) falls back to full SessionTask legacy shape
    const upsertFallback = JSON.parse(
      (
        await toolsOff.get('task_upsert')!.execute(
          { key: 'T1', note: 'legacy fallback', compact: true },
          execCtx,
        )
      ).content,
    ) as { id: string; objective: string; changed?: unknown };
    expect(upsertFallback.objective).toBe('Objective 1');
    expect(upsertFallback.changed).toBeUndefined();

    // Dynamic process.env toggle when app has no pinned env
    const appDynamic = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(appDynamic);
    expect(appDynamic.sessionTasks.isCompactToolsEnabled()).toBe(true);
    process.env['ORC_EXP_COMPACT_TOOLS'] = '0';
    expect(appDynamic.sessionTasks.isCompactToolsEnabled()).toBe(false);
    process.env['ORC_EXP_COMPACT_TOOLS'] = '1';
    expect(appDynamic.sessionTasks.isCompactToolsEnabled()).toBe(true);
  });
});
