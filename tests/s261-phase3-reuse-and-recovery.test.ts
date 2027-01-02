import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import type { HarnessUsage } from 'harnix';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  isBenignReadOnlyShellDenial,
  isOnlyBenignReadOnlyShellDenials,
} from '../src/domain/work-session-state-machine.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('S-261 Phase 3 (F-2 & F-4): Dispatch-time Tier-3 warm reuse & hardened reviewer premature_progress recovery', () => {
  it('F-2: reuses same-role worker at dispatch time via Tier-3 C1 selector without polluting task.reuseWorkerFromTaskKey, preferring live dependsOn ancestor', async () => {
    const dir = await makeTempDir('orc-s261-p3-f2-tier3-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nCompleted task.\n\n## Artifacts\n- none',
      usage: { contextTokens: 12_000, contextWindow: 200_000 },
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 Tier-3 dispatch-time warm reuse',
        goal: 'Verify default same-role warm reuse runs via Tier-3 C1 selector',
        cwd: dir,
      });

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'F1',
        title: 'Initial fixer task',
        objective: 'Implement auth module in src/auth.ts',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'F2',
        title: 'Second fixer task',
        objective: 'Implement billing module in src/billing.ts',
        roleId: 'fixer',
      });

      // Run F1 and F2 on separate sessions so we can verify ancestor vs MRU selection
      const r1 = await app.sessionTasks.runTask(ws.id, 'F1', { stickyWorker: false });
      expect(r1.task.status).toBe('done');
      expect(r1.task.workerSessionId).toBeTruthy();

      await new Promise((resolve) => setTimeout(resolve, 15));

      const r2 = await app.sessionTasks.runTask(ws.id, 'F2', { stickyWorker: false });
      expect(r2.task.status).toBe('done');
      expect(r2.task.workerSessionId).toBeTruthy();
      expect(r2.task.workerSessionId).not.toBe(r1.task.workerSessionId);

      // insertDynamicTask must NOT pollute task.reuseWorkerFromTaskKey
      const insertedLatest = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'F3',
        title: 'Follow-up fixer task',
        objective: 'Polish implementation',
        roleId: 'fixer',
      });
      expect(insertedLatest.task.reuseWorkerFromTaskKey).toBeUndefined();

      // At dispatch time (default non-worktree session), Tier-3 C1 reuses most recent same-role worker (F2)
      const r3 = await app.sessionTasks.runTask(ws.id, 'F3');
      expect(r3.task.status).toBe('done');
      expect(r3.task.reuseWorkerFromTaskKey).toBeUndefined();
      expect(r3.task.workerSessionId).toBe(r2.task.workerSessionId);
      expect(r3.contextReuseDecision?.mode).toBe('continue');
      expect(r3.contextReuseDecision?.basis).not.toBe('explicit_reuse');

      // With afterTaskKeys=['F1'], Tier-3 C1 ranks live dependsOn ancestor F1 above MRU F2/F3
      const insertedAncestor = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'F4',
        title: 'Ancestor-based fixer task',
        objective: 'Extend auth module in src/auth.ts',
        roleId: 'fixer',
        afterTaskKeys: ['F1'],
      });
      expect(insertedAncestor.task.reuseWorkerFromTaskKey).toBeUndefined();

      const r4 = await app.sessionTasks.runTask(ws.id, 'F4');
      expect(r4.task.status).toBe('done');
      expect(r4.task.workerSessionId).toBe(r1.task.workerSessionId);
      expect(r4.contextReuseDecision?.mode).toBe('continue');
      expect(r4.contextReuseDecision?.basis).not.toBe('explicit_reuse');
    } finally {
      await app.close();
    }
  });

  it('F-2: respects explicit opt-out ("" and null), stickyWorker: false, explicit Tier-2 override, and task_insert plugin opt-out', async () => {
    const dir = await makeTempDir('orc-s261-p3-f2-optout-');
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nCompleted.\n\n## Artifacts\n- none',
      usage: { contextTokens: 10_000, contextWindow: 200_000 },
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 Tier-3 opt-out and override',
        goal: 'Verify opt-out, stickyWorker: false, and explicit Tier-2 reuse',
        cwd: dir,
      });

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'F1',
        title: 'Base fixer task',
        objective: 'Implement base feature',
        roleId: 'fixer',
      });
      const r1 = await app.sessionTasks.runTask(ws.id, 'F1');
      expect(r1.task.status).toBe('done');
      expect(r1.task.workerSessionId).toBeTruthy();

      // Explicit opt-out with "" sets reuseWorkerOptOut and allocates a fresh worker session
      const optOutEmpty = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'F_OPT_EMPTY',
        title: 'Fixer task opting out with empty string',
        objective: 'Clean start',
        roleId: 'fixer',
        reuseWorkerFromTaskKey: '',
      });
      expect(optOutEmpty.task.reuseWorkerFromTaskKey).toBeUndefined();
      expect(optOutEmpty.task.reuseWorkerOptOut).toBe(true);
      const rOptEmpty = await app.sessionTasks.runTask(ws.id, 'F_OPT_EMPTY');
      expect(rOptEmpty.task.workerSessionId).not.toBe(r1.task.workerSessionId);

      // Explicit opt-out with null sets reuseWorkerOptOut and allocates a fresh worker session
      const optOutNull = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'F_OPT_NULL',
        title: 'Fixer task opting out with null',
        objective: 'Clean start',
        roleId: 'fixer',
        reuseWorkerFromTaskKey: null,
      });
      expect(optOutNull.task.reuseWorkerFromTaskKey).toBeUndefined();
      expect(optOutNull.task.reuseWorkerOptOut).toBe(true);
      const rOptNull = await app.sessionTasks.runTask(ws.id, 'F_OPT_NULL');
      expect(rOptNull.task.workerSessionId).not.toBe(r1.task.workerSessionId);

      // stickyWorker: false skips Tier-3 warm reuse even without reuseWorkerOptOut
      const noSticky = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'F_NO_STICKY',
        title: 'No sticky task',
        objective: 'Run fresh',
        roleId: 'fixer',
      });
      const rNoSticky = await app.sessionTasks.runTask(ws.id, noSticky.task.id, {
        stickyWorker: false,
      });
      expect(rNoSticky.task.workerSessionId).not.toBe(r1.task.workerSessionId);

      // Explicit Tier-2 override sets task.reuseWorkerFromTaskKey and selects F1 with basis='explicit_reuse'
      const explicitOverride = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'F_EXPLICIT',
        title: 'Explicit reuse task',
        objective: 'Reuse F1 explicitly',
        roleId: 'fixer',
        reuseWorkerFromTaskKey: 'F1',
      });
      expect(explicitOverride.task.reuseWorkerFromTaskKey).toBe('F1');
      expect(explicitOverride.task.reuseWorkerOptOut).toBeUndefined();
      const rExplicit = await app.sessionTasks.runTask(ws.id, 'F_EXPLICIT', {
        stickyWorker: false,
      });
      expect(rExplicit.task.workerSessionId).toBe(r1.task.workerSessionId);
      expect(rExplicit.contextReuseDecision?.basis).toBe('explicit_reuse');

      // Plugin tool `task_insert` preserves "" opt-out (reuseWorkerOptOut=true) and does not pollute reuseWorkerFromTaskKey
      const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
      const tools = plugin.createTools({
        mode: 'work_session',
        workSessionId: ws.id,
        permissionMode: 'full',
      });
      const taskInsertTool = tools.find((t) => t.name === 'task_insert');
      expect(taskInsertTool).toBeDefined();

      const pluginOptOutRes = await taskInsertTool!.execute(
        {
          sessionRef: ws.id,
          key: 'F_PLUGIN_OPTOUT',
          title: 'Plugin opt-out task',
          objective: 'Clean start via plugin',
          roleId: 'fixer',
          reuseWorkerFromTaskKey: '',
        },
        {},
      );
      expect(pluginOptOutRes.isError).toBe(false);
      const storedOptOut = app.store
        .listSessionTasks('work_session', ws.id)
        .find((t) => t.key === 'F_PLUGIN_OPTOUT');
      expect(storedOptOut?.reuseWorkerFromTaskKey).toBeUndefined();
      expect(storedOptOut?.reuseWorkerOptOut).toBe(true);

      const pluginAutoRes = await taskInsertTool!.execute(
        {
          sessionRef: ws.id,
          key: 'F_PLUGIN_AUTO',
          title: 'Plugin default task',
          objective: 'Default Tier-3 reuse via plugin',
          roleId: 'fixer',
        },
        {},
      );
      expect(pluginAutoRes.isError).toBe(false);
      const storedAuto = app.store
        .listSessionTasks('work_session', ws.id)
        .find((t) => t.key === 'F_PLUGIN_AUTO');
      expect(storedAuto?.reuseWorkerFromTaskKey).toBeUndefined();
      expect(storedAuto?.reuseWorkerOptOut).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('F-2: Tier-3 preserves C1 200k token rotation and enforces acceptanceSpec.cwd isolation', async () => {
    const dir = await makeTempDir('orc-s261-p3-f2-guards-');
    const subA = path.join(dir, 'pkg-a');
    const subB = path.join(dir, 'pkg-b');
    await fs.mkdir(subA, { recursive: true });
    await fs.mkdir(subB, { recursive: true });

    let nextContextTokens = 210_000;
    class UsageFakeBridge extends FakeBridge {
      override async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        const res = await super.execute(req);
        const usage: HarnessUsage = {
          turns: 1,
          toolCalls: 1,
          inputTokens: nextContextTokens,
          outputTokens: 500,
          totalTokens: nextContextTokens + 500,
          contextTokens: nextContextTokens,
          contextWindow: 400_000,
        };
        return { ...res, result: { ...res.result, usage } };
      }
    }
    const bridge = new UsageFakeBridge(async () => ({
      text: '## Summary\nCompleted.\n\n## Artifacts\n- none',
    }));

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: {
        contextAutoReuseThreshold: true,
        contextAutoReuseThresholdTokens: 200_000,
      },
    });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 Tier-3 200k rotation & cwd isolation',
        goal: 'Verify C1 200k threshold rotation and acceptanceSpec.cwd isolation',
        cwd: dir,
      });

      // 1) Over-200k worker must rotate to a fresh session under Tier-3
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'HEAVY_1',
        title: 'Heavy context fixer task',
        objective: 'Large refactor',
        roleId: 'fixer',
      });
      const rHeavy = await app.sessionTasks.runTask(ws.id, 'HEAVY_1');
      expect(rHeavy.task.status).toBe('done');

      nextContextTokens = 15_000;
      const insertedAfterHeavy = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'AFTER_HEAVY',
        title: 'Post-heavy fixer task',
        objective: 'Small follow-up',
        roleId: 'fixer',
      });
      expect(insertedAfterHeavy.task.reuseWorkerFromTaskKey).toBeUndefined();
      const rAfterHeavy = await app.sessionTasks.runTask(ws.id, 'AFTER_HEAVY');
      expect(rAfterHeavy.task.status).toBe('done');
      expect(rAfterHeavy.task.workerSessionId).not.toBe(rHeavy.task.workerSessionId);
      expect(rAfterHeavy.contextReuseDecision?.mode).not.toBe('continue');

      // 2) Tasks targeting different acceptanceSpec.cwd directories must NOT share a worker session
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'CWD_A',
        title: 'Fix pkg-a',
        objective: 'Edit pkg-a',
        roleId: 'fixer',
        acceptanceSpec: { version: 1, kind: 'implementation', cwd: subA },
      });
      const rCwdA = await app.sessionTasks.runTask(ws.id, 'CWD_A');
      expect(rCwdA.task.status).toBe('done');

      const insertedCwdB = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'CWD_B',
        title: 'Fix pkg-b',
        objective: 'Edit pkg-b',
        roleId: 'fixer',
        acceptanceSpec: { version: 1, kind: 'implementation', cwd: subB },
      });
      const rCwdB = await app.sessionTasks.runTask(ws.id, insertedCwdB.task.id);
      expect(rCwdB.task.status).toBe('done');
      expect(rCwdB.task.workerSessionId).not.toBe(rCwdA.task.workerSessionId);
      expect(rCwdB.task.workerSessionId).not.toBe(rAfterHeavy.task.workerSessionId);

      // A second task targeting the SAME acceptanceSpec.cwd (subA) CAN reuse CWD_A's worker session
      const insertedCwdA2 = app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'CWD_A2',
        title: 'Follow up pkg-a',
        objective: 'Test pkg-a',
        roleId: 'fixer',
        acceptanceSpec: { version: 1, kind: 'implementation', cwd: subA },
      });
      const rCwdA2 = await app.sessionTasks.runTask(ws.id, insertedCwdA2.task.id);
      expect(rCwdA2.task.status).toBe('done');
      expect(rCwdA2.task.workerSessionId).toBe(rCwdA.task.workerSessionId);
    } finally {
      await app.close();
    }
  });

  it('F-2: retryTask preserves existing workerSessionId without polluting reuseWorkerFromTaskKey, and uses Tier-3 when retrying without own session', async () => {
    const dir = await makeTempDir('orc-s261-p3-f2-retry-');
    let failOnce = false;
    const bridge = new FakeBridge(async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient worker error');
      }
      return {
        text: '## Summary\nCompleted.\n\n## Artifacts\n- none',
        usage: { contextTokens: 10_000, contextWindow: 200_000 },
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 retryTask Tier-3 & own-session preservation',
        goal: 'Verify retryTask behavior',
        cwd: dir,
      });

      // Completed fixer task F1
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'F1',
        title: 'Done fixer task',
        objective: 'Implement base feature',
        roleId: 'fixer',
      });
      const r1 = await app.sessionTasks.runTask(ws.id, 'F1');
      expect(r1.task.status).toBe('done');

      // Task F_OWN runs on its own session, fails, then retries -> retains own session and leaves reuseWorkerFromTaskKey unset
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'F_OWN',
        title: 'Task with own session',
        objective: 'Independent task',
        roleId: 'fixer',
      });
      failOnce = true;
      await expect(
        app.sessionTasks.runTask(ws.id, 'F_OWN', { stickyWorker: false }),
      ).rejects.toThrow('transient worker error');
      const failedOwn = app.store
        .listSessionTasks('work_session', ws.id)
        .find((t) => t.key === 'F_OWN')!;
      expect(failedOwn.workerSessionId).toBeTruthy();
      expect(failedOwn.workerSessionId).not.toBe(r1.task.workerSessionId);

      const retriedOwn = await app.sessionTasks.retryTask(ws.id, 'F_OWN');
      expect(retriedOwn.task.status).toBe('done');
      expect(retriedOwn.task.workerSessionId).toBe(failedOwn.workerSessionId);
      expect(retriedOwn.task.reuseWorkerFromTaskKey).toBeUndefined();

      // Failed fixer task F2 with NO workerSessionId -> retries via Tier-3 warm reuse without polluting reuseWorkerFromTaskKey
      const f2 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'F2',
        title: 'Failed fixer task without session',
        objective: 'Follow up fix',
        roleId: 'fixer',
      });
      app.store.updateSessionTask(f2.id, {
        status: 'failed',
        error: 'transient failure',
      });

      const retried = await app.sessionTasks.retryTask(ws.id, 'F2');
      expect(retried.task.status).toBe('done');
      expect(retried.task.reuseWorkerFromTaskKey).toBeUndefined();
      expect([r1.task.workerSessionId, failedOwn.workerSessionId]).toContain(
        retried.task.workerSessionId,
      );

      // Explicit opt-out on retry skips Tier-3 warm reuse
      app.store.updateSessionTask(f2.id, {
        status: 'failed',
        workerSessionId: null,
        error: 'retry with clean session',
      });
      const retriedOptOut = await app.sessionTasks.retryTask(ws.id, 'F2', {
        reuseWorkerFromTaskKey: '',
      });
      expect(retriedOptOut.task.status).toBe('done');
      expect(retriedOptOut.task.reuseWorkerFromTaskKey).toBeUndefined();
      expect(retriedOptOut.task.reuseWorkerOptOut).toBe(true);
      expect(retriedOptOut.task.workerSessionId).not.toBe(r1.task.workerSessionId);
      expect(retriedOptOut.task.workerSessionId).not.toBe(failedOwn.workerSessionId);
    } finally {
      await app.close();
    }
  });

  it('F-4: isOnlyBenignReadOnlyShellDenials inspects both denial.toolTitle and denial.title', () => {
    // Mutating command stored under `title` (observedDeniedPermissions shape) MUST be rejected
    expect(
      isBenignReadOnlyShellDenial({
        toolName: 'run_command',
        title: 'rm -rf tmp',
        reason: 'readonly_shell_denied',
      }),
    ).toBe(false);
    expect(
      isOnlyBenignReadOnlyShellDenials([
        {
          toolName: 'run_command',
          title: 'git push origin main',
          reason: 'readonly_shell_denied',
        },
      ]),
    ).toBe(false);

    // Mutating command stored under `toolTitle` MUST also be rejected
    expect(
      isBenignReadOnlyShellDenial({
        toolName: 'run_command',
        toolTitle: 'rm -rf tmp',
        reason: 'readonly_shell_denied',
      }),
    ).toBe(false);

    // Safe read-only command stored under `title` IS benign
    expect(
      isOnlyBenignReadOnlyShellDenials([
        {
          toolName: 'run_command',
          title: 'rg -n "--yes" src/',
          reason: 'readonly_shell_denied',
        },
      ]),
    ).toBe(true);
  });

  it('F-4: reviewer hitting premature_progress triggers 1 continuation with orc-review-result template and succeeds only when valid structured JSON is parsed', async () => {
    const dir = await makeTempDir('orc-s261-p3-f4-rev-ok-');
    const seenInputs: string[] = [];
    let turn = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      turn += 1;
      seenInputs.push(req.input);
      if (turn === 1) {
        return {
          text: 'I am going to inspect the remaining files next and will report back soon.',
        };
      }
      return {
        text: [
          '## Summary',
          'Reviewed all changes cleanly; no blocking defects found.',
          '',
          '## Artifacts',
          '- none',
          '',
          '```orc-review-result',
          '{"verdict":"PASS","summary":"All checks verified.","findings":[],"verifiesFindingIds":[]}',
          '```',
        ].join('\n'),
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 reviewer premature_progress recovery success',
        goal: 'Verify 1-turn reviewer premature_progress continuation',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV1',
        title: 'Independent code review',
        objective: 'Review changes and emit verdict',
        roleId: 'reviewer',
      });

      const res = await app.sessionTasks.runTask(ws.id, 'REV1');
      expect(res.task.status).toBe('done');
      expect(turn).toBe(2);
      expect(seenInputs).toHaveLength(2);
      expect(seenInputs[1]).toContain('orc-review-result');
      expect(seenInputs[1]).toContain('"verdict"');
      expect(seenInputs[1]).toContain('"findings"');
      expect(seenInputs[1]).toContain('Do NOT repeat exploration');
      expect(res.outcomeDecision?.reviewVerdict).toBe('PASS');
      expect(
        res.warnings.some((w) => w.includes('[recovery:reviewer_premature_progress]')),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('F-4: reviewer continuation returning verdict-less prose (even with ## Summary or malformed block) stays blocked instead of done', async () => {
    const dir = await makeTempDir('orc-s261-p3-f4-rev-noverdict-');
    let turn = 0;

    const bridge = new FakeBridge(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: 'I am going to inspect the remaining files next and will report back soon.',
        };
      }
      // Turn 2 has ## Summary and a malformed orc-review-result fence, so no structured verdict/findings are parsed
      return {
        text: [
          '## Summary',
          'Everything looks fine overall.',
          '',
          '## Artifacts',
          '- none',
          '',
          '```orc-review-result',
          '{invalid json',
          '```',
        ].join('\n'),
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 reviewer verdict-less continuation stays blocked',
        goal: 'Verify continuation without valid orc-review-result stays blocked',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV_NOVERDICT',
        title: 'Independent code review',
        objective: 'Review changes and emit verdict',
        roleId: 'reviewer',
      });

      const res = await app.sessionTasks.runTask(ws.id, 'REV_NOVERDICT');
      expect(turn).toBe(2);
      expect(res.task.status).toBe('blocked');
      expect(res.outcomeDecision?.errorCategory).toBe('premature_progress');
      expect(res.outcomeDecision?.reviewVerdict).toBeUndefined();
      expect(
        res.warnings.some((w) => w.includes('[recovery:reviewer_premature_progress]')),
      ).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('F-4: blocks reviewer premature_progress continuation when any write tool was executed (!hasAnyWriteTool)', async () => {
    const dir = await makeTempDir('orc-s261-p3-f4-rev-write-');
    let turn = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      turn += 1;
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'r_rev_write_1',
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_write_1',
        toolName: 'write_file',
        input: { path: 'foo.ts' },
      });
      await req.onEvent?.({
        type: 'tool.completed',
        runId: 'r_rev_write_1',
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_write_1',
        toolName: 'write_file',
        isError: false,
        content: 'wrote foo.ts',
      });
      return {
        text: 'I am going to inspect the remaining files next and will report back soon.',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 reviewer write tool blocks continuation',
        goal: 'Verify !hasAnyWriteTool blocks reviewer auto-continuation',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV_WRITE',
        title: 'Independent code review',
        objective: 'Review changes',
        roleId: 'reviewer',
      });

      const res = await app.sessionTasks.runTask(ws.id, 'REV_WRITE');
      // Must NOT run continuation turn when a write tool was executed
      expect(turn).toBe(1);
      expect(res.task.status).toBe('blocked');
      expect(res.outcomeDecision?.errorCategory).toBe('premature_progress');
    } finally {
      await app.close();
    }
  });

  it('F-4: reviewer premature_progress caps strictly at 1 continuation per attempt when continuation still fails', async () => {
    const dir = await makeTempDir('orc-s261-p3-f4-rev-cap-');
    let turn = 0;

    const bridge = new FakeBridge(async () => {
      turn += 1;
      return {
        text: `Turn ${turn}: I am going to check the remaining files next and will report back soon.`,
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 reviewer premature_progress cap',
        goal: 'Verify strict 1-continuation cap without infinite loop',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV2',
        title: 'Independent code review',
        objective: 'Review changes and emit verdict',
        roleId: 'reviewer',
      });

      const res = await app.sessionTasks.runTask(ws.id, 'REV2');
      expect(turn).toBe(2);
      expect(res.task.status).toBe('blocked');
      expect(res.outcomeDecision?.errorCategory).toBe('premature_progress');
      expect(res.warnings.some((w) => w.includes('premature_progress'))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('session-tasks-plugin documents new standard check templates and task_insert reuseWorkerFromTaskKey default/opt-out', async () => {
    const dir = await makeTempDir('orc-s261-p3-plugin-');
    const bridge = new FakeBridge(async () => ({ text: 'ok' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 plugin prompt check',
        goal: 'Verify prompt and schema updates',
        cwd: dir,
      });

      const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
      const prompt = plugin.buildSystemPrompt?.({
        workSessionId: ws.id,
        permissionMode: 'full',
      });
      expect(prompt).toBeTruthy();
      expect(prompt).toContain('tsc_noemit');
      expect(prompt).toContain('vitest_run');
      expect(prompt).toContain('git_readonly_inspect');
      expect(prompt).toContain('node_check_syntax');
      expect(prompt).toContain('secret_scan');
      expect(prompt).toContain('git_delivery_audit');
      expect(prompt).toContain('build_check');

      const tools = plugin.createTools({
        mode: 'work_session',
        workSessionId: ws.id,
        permissionMode: 'full',
      });
      const taskInsertTool = tools.find((t) => t.name === 'task_insert');
      const props = (
        taskInsertTool?.parameters as {
          readonly properties?: Record<string, { readonly description?: string }>;
        }
      )?.properties;
      const reuseDesc = props?.['reuseWorkerFromTaskKey']?.description ?? '';
      expect(reuseDesc).toContain('same-role');
      expect(reuseDesc).toContain('""');
    } finally {
      await app.close();
    }
  });
});
