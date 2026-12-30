import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import {
  isReadOnlyTaskRunForStore,
  isReadOnlyTaskRunInvocation,
  isWorkSessionWriteGated,
  resolveScopedWorkSessionPermissionMode,
} from '../src/adapters/ipc/ipc-scope-policy.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  ContinuousDispatchError,
  MAX_CONTINUOUS_TASKS_PER_RUN,
} from '../src/app/session-task-service.js';
import { DynamicDagError } from '../src/domain/dag.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function resolveProbeBaseDir(): string {
  const workspaceTmp = path.join(os.homedir(), 'code', 'tmp');
  return fsSync.existsSync(workspaceTmp) ? workspaceTmp : os.tmpdir();
}

async function makeIsolatedProbeDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(resolveProbeBaseDir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-continuous-scheduler',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function extractTaskKeyFromBrief(input: string): string {
  const m = /# Task Execution Brief: [^\n]*?· ([A-Z0-9_]+)\s/u.exec(input);
  return m?.[1] ?? 'UNKNOWN';
}

describe('C1: continuous dispatch auto-continues A -> X -> B under the same runId', () => {
  it('inserts and authorizes X + rewired B while A is in-flight, executing A -> X -> B once each without a second dispatch', async () => {
    const dir = await makeIsolatedProbeDir('orc-c1-');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const executionOrder: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      executionOrder.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return {
        text: `## Summary\n${key} completed.\n## Artifacts\n- src/${key.toLowerCase()}.ts`,
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge,
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C1 continuous A -> X -> B',
      goal: 'Auto-continue dynamically inserted & authorized X and rewired B in one runId',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Read API', objective: 'Inspect src/api.ts', roleId: 'explorer' },
      {
        key: 'B',
        title: 'Verify callers',
        objective: 'Inspect src/callers.ts',
        dependsOn: ['A'],
        roleId: 'explorer',
      },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });

    expect(dispatched.mode).toBe('continuous');
    expect(dispatched.status).toBe('running');
    expect(dispatched.dispatchedKeys).toEqual(['A']);
    expect(dispatched.inProgressKeys).toEqual(['A']);
    expect(dispatched.approvedKeys).toEqual(expect.arrayContaining(['A', 'B']));

    await aStarted.promise;

    // While A is running, read latest graphVersion and insert + authorize X and rewired B
    const vDuringA = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const inserted = app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'X',
      title: 'Check schema contract',
      objective: 'Inspect src/schema.ts',
      afterTaskKeys: ['A'],
      beforeTaskKeys: ['B'],
      roleId: 'explorer',
      expectedGraphVersion: vDuringA,
      authorizeForRunId: dispatched.runId,
      approveKeys: ['X', 'B'],
    });
    expect(inserted.task.key).toBe('X');
    expect(inserted.rewiredTasks.map((t) => t.key)).toEqual(['B']);

    // Release A: scheduler automatically continues X then B under the EXACT SAME runId
    aGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });

    expect(waited.runId).toBe(dispatched.runId);
    expect(waited.status).toBe('completed');
    expect(waited.stopReason).toBe('completed');
    expect(executionOrder).toEqual(['A', 'X', 'B']);
    expect(waited.completedKeys).toEqual(['A', 'X', 'B']);
    expect(waited.waveResult?.executed.map((e) => e.key)).toEqual(['A', 'X', 'B']);
    expect(waited.graphVersion).toBe(app.sessionTasks.getGraphVersion('work_session', ws.id));

    for (const key of ['A', 'X', 'B']) {
      const row = app.store.getSessionTaskByKey('work_session', ws.id, key)!;
      expect(row.status).toBe('done');
      expect(row.attempts).toBe(1);
    }
  });
});

describe('C2: authorization gating, proposal boundary, active expansion vs RUN_CLOSED', () => {
  it('stops with needs_authorization when X is inserted without approval, and rejects expanding a closed run with RUN_CLOSED', async () => {
    const dir = await makeIsolatedProbeDir('orc-c2-unauth-');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const executed: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      executed.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C2 unauthorized insert',
      goal: 'Never start unauthorized inserted nodes or invalidated downstream nodes',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Step A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Step B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });

    await aStarted.promise;

    // Insert X WITHOUT authorizeForRunId / approveKeys -> X is unapproved and B's old approval is invalidated
    const vDuringA = app.sessionTasks.getGraphVersion('work_session', ws.id);
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'X',
      title: 'Unauthorized step X',
      objective: 'Read src/x.ts',
      afterTaskKeys: ['A'],
      beforeTaskKeys: ['B'],
      roleId: 'explorer',
      expectedGraphVersion: vDuringA,
    });

    aGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });

    expect(executed).toEqual(['A']);
    expect(waited.status).toBe('completed');
    expect(waited.stopReason).toBe('needs_authorization');
    expect(waited.awaitingAuthorizationKeys).toEqual(['X']);
    expect(waited.blockedReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'X', reason: 'awaiting_authorization' }),
        expect.objectContaining({ key: 'B', reason: 'waiting_dependencies' }),
      ]),
    );
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'X')!.status).toBe('pending');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'B')!.status).toBe('pending');

    // Expanding an already-closed runId MUST be rejected with RUN_CLOSED
    const vClosed = app.sessionTasks.getGraphVersion('work_session', ws.id);
    await expect(
      app.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        runId: dispatched.runId,
        taskKeys: ['X', 'B'],
        expectedGraphVersion: vClosed,
      }),
    ).rejects.toMatchObject({ code: 'RUN_CLOSED' });
  });

  it('keeps unadopted proposals unexecuted, allows explicit active runId expansion after adoption, and rejects adopting normal waiting_approval workers', async () => {
    const dir = await makeIsolatedProbeDir('orc-c2-proposal-');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const executed: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      executed.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C2 proposal & active expansion',
      goal: 'Verify proposal adoption and explicit active runId expansion',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Step A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'W_NORM', title: 'Normal worker task', objective: 'Edit src/w.ts', roleId: 'fixer' },
    ]);
    const wNorm = app.store.getSessionTaskByKey('work_session', ws.id, 'W_NORM')!;
    app.store.updateSessionTask(wNorm.id, { status: 'waiting_approval', attempts: 1 });

    // Normal worker waiting human approval CANNOT be adopted as proposal
    expect(() =>
      app.sessionTasks.adoptTaskProposal(ws.id, wNorm.id, { action: 'adopt', key: 'FAKE' }),
    ).toThrow(DynamicDagError);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });
    await aStarted.promise;

    // Worker proposes follow-up task
    const proposal = app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Proposed check P1',
      objective: 'Read src/p1.ts',
      roleId: 'explorer',
      proposedByTaskRef: 'A',
    });

    // Cannot approve unadopted proposal via active runId expansion
    const vWithProp = app.sessionTasks.getGraphVersion('work_session', ws.id);
    await expect(
      app.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        runId: dispatched.runId,
        taskKeys: [proposal.id],
        expectedGraphVersion: vWithProp,
      }),
    ).rejects.toBeInstanceOf(ContinuousDispatchError);

    // Adopt proposal without approveKeys first, then explicitly expand the ACTIVE runId
    const adopted = app.sessionTasks.adoptTaskProposal(ws.id, proposal.id, {
      action: 'adopt',
      key: 'P1',
      afterTaskKeys: ['A'],
      roleId: 'explorer',
      expectedGraphVersion: vWithProp,
    });
    expect(adopted.task.key).toBe('P1');

    const expanded = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      runId: dispatched.runId,
      taskKeys: ['P1'],
      expectedGraphVersion: adopted.graphVersion,
    });
    expect(expanded.runId).toBe(dispatched.runId);
    expect(expanded.expanded).toBe(true);
    expect(expanded.approvedKeys).toEqual(expect.arrayContaining(['A', 'P1']));

    // Re-approving P1 with unchanged snapshot is idempotent (no duplicate execution)
    await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      runId: dispatched.runId,
      taskKeys: ['P1'],
      expectedGraphVersion: adopted.graphVersion,
    });

    aGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });

    expect(executed).toEqual(['A', 'P1']);
    expect(waited.completedKeys).toEqual(['A', 'P1']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'P1')!.attempts).toBe(1);
  });
});

describe('C3: mid-run split/remove/role-change invalidates affected approvals while untouched peers keep approval', () => {
  it('invalidates split/re-roled approvals, skips deleted nodes, preserves untouched C, and runs re-approved split subtasks', async () => {
    const dir = await makeIsolatedProbeDir('orc-c3-');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const cStarted = createDeferred();
    const cGate = createDeferred();
    const executed: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      executed.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      } else if (key === 'C') {
        cStarted.resolve();
        await cGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C3 mutation invalidation',
      goal: 'Invalidate affected unstarted approvals on split/remove/role edit',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Root A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'To be split', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
      { key: 'C', title: 'Untouched C', objective: 'Read src/c.ts', dependsOn: ['A'], roleId: 'explorer' },
      { key: 'D', title: 'To be removed', objective: 'Read src/d.ts', dependsOn: ['A'], roleId: 'explorer' },
      { key: 'E', title: 'To change role', objective: 'Read src/e.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B', 'C', 'D', 'E'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });
    await aStarted.promise;

    // 1. Cannot mutate or split already-claimed A
    expect(() =>
      app.sessionTasks.splitDynamicTask(ws.id, 'A', [
        { key: 'A1', title: 'Bad split 1' },
        { key: 'A2', title: 'Bad split 2' },
      ]),
    ).toThrow(/PROTECTED_TASK/);

    // 2. Split unstarted B -> B1, B2 (neither approved yet)
    const splitRes = app.sessionTasks.splitDynamicTask(ws.id, 'B', [
      { key: 'B1', title: 'Part B1', objective: 'Read src/b1.ts', roleId: 'explorer' },
      { key: 'B2', title: 'Part B2', objective: 'Read src/b2.ts', roleId: 'explorer' },
    ]);
    expect(splitRes.subTasks.map((t) => t.key)).toEqual(['B1', 'B2']);

    // 3. Remove unstarted D
    expect(app.sessionTasks.removeTask('work_session', ws.id, 'D')).toBe(true);

    // 4. Change role of unstarted E -> invalidates E's prior approval
    app.sessionTasks.assignTaskRole(ws.id, 'E', 'reviewer');

    // Release A: ONLY untouched C should auto-start; B1, B2, D, E must NOT start
    aGate.resolve();
    await cStarted.promise;
    await new Promise((r) => setTimeout(r, 40));
    expect(executed).toEqual(['A', 'C']);

    // Re-approve B1, B2, E inside the still-active runId while C is running
    const vNow = app.sessionTasks.getGraphVersion('work_session', ws.id);
    await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      runId: dispatched.runId,
      taskKeys: ['B1', 'B2', 'E'],
      expectedGraphVersion: vNow,
    });

    cGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });

    expect(waited.stopReason).toBe('completed');
    expect(executed).not.toContain('D');
    expect(executed).not.toContain('B');
    expect(executed).toEqual(expect.arrayContaining(['A', 'C', 'B1', 'B2', 'E']));
    expect(executed.indexOf('B1')).toBeLessThan(executed.indexOf('B2'));
    expect(executed).toHaveLength(5);
  });
});

describe('C4: concurrency backfill, priority ordering, write/unclear-scope serialization, and approval yield/resume', () => {
  it('backfills short read-only tasks by priority while long read-only task runs, respecting concurrency <= 2', async () => {
    const dir = await makeIsolatedProbeDir('orc-c4-ro-');
    const longStarted = createDeferred();
    const longGate = createDeferred();
    const lowDone = createDeferred();
    const startOrder: string[] = [];
    let activeNow = 0;
    let peakActive = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      startOrder.push(key);
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      try {
        if (key === 'R_LONG') {
          longStarted.resolve();
          await longGate.promise;
        } else {
          await new Promise((r) => setTimeout(r, 15));
          if (key === 'R_LOW') lowDone.resolve();
        }
        return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
      } finally {
        activeNow -= 1;
      }
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C4 RO backfill & priority',
      goal: 'Long + 2 short RO tasks with priority',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'R_LONG', title: 'Long RO', objective: 'Read src/long.ts', priority: 20, roleId: 'explorer' },
      { key: 'R_LOW', title: 'Short low prio', objective: 'Read src/low.ts', priority: 1, roleId: 'explorer' },
      { key: 'R_HIGH', title: 'Short high prio', objective: 'Read src/high.ts', priority: 10, roleId: 'explorer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['R_LONG', 'R_LOW', 'R_HIGH'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });

    await longStarted.promise;
    // Both R_HIGH (priority 10) and R_LOW (priority 1) must complete BEFORE R_LONG gate is released
    await lowDone.promise;
    expect(new Set(startOrder.slice(0, 2))).toEqual(new Set(['R_LONG', 'R_HIGH']));
    expect(startOrder[2]).toBe('R_LOW');
    expect(peakActive).toBe(2);

    longGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });
    expect(waited.stopReason).toBe('completed');
    expect(peakActive).toBeLessThanOrEqual(2);
  });

  it('serializes shared write paths and unclear-scope tasks with zero overlap', async () => {
    const dir = await makeIsolatedProbeDir('orc-c4-write-');
    let activeNow = 0;
    let peakActive = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      try {
        await new Promise((r) => setTimeout(r, 25));
        return { text: `## Summary\n${key} done.\n## Artifacts\n- src/shared.ts` };
      } finally {
        activeNow -= 1;
      }
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C4 write & unclear scope exclusivity',
      goal: 'Serialize write tasks and unclear scope tasks',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'W1', title: 'Write 1', objective: 'Modify src/shared.ts', roleId: 'fixer' },
      { key: 'W2', title: 'Write 2', objective: 'Modify src/shared.ts', roleId: 'fixer' },
      { key: 'U1', title: 'Unclear scope', objective: 'Audit whole repo', roleId: 'explorer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['W1', 'W2', 'U1'],
      expectedGraphVersion: v0,
      concurrency: 3,
    });

    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });
    expect(waited.stopReason).toBe('completed');
    expect(peakActive).toBe(1);
    expect(waited.completedKeys).toHaveLength(3);
  });

  it('yields compute slot during human approval for independent RO backfill, blocks conflicting writes, and resumes without duplicate start', async () => {
    const dir = await makeIsolatedProbeDir('orc-c4-approval-');
    const approvalEntered = createDeferred();
    const approvalGate = createDeferred();
    const rIndDone = createDeferred();
    const startCounts = new Map<string, number>();
    const events: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      startCounts.set(key, (startCounts.get(key) ?? 0) + 1);
      events.push(`start:${key}`);
      if (key === 'W_APP') {
        expect(req.onAskPermission).toBeDefined();
        const decision = await req.onAskPermission!(
          {
            requestId: 'req_approval_1',
            toolName: 'edit_file',
            toolKind: 'edit',
            input: { path: 'src/w.ts' },
          },
          'tool',
        );
        expect(decision).toBe('allow_once');
        events.push('resumed:W_APP');
      } else if (key === 'R_IND') {
        events.push('done:R_IND');
        rIndDone.resolve();
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C4 approval yield/resume',
      goal: 'Yield compute slot on approval without losing identity or write lock',
      cwd: dir,
      permissionMode: 'ask',
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'W_APP', title: 'Write needing approval', objective: 'Edit src/w.ts', priority: 20, roleId: 'fixer' },
      { key: 'R_IND', title: 'Independent RO', objective: 'Inspect src/other.ts', priority: 10, roleId: 'explorer' },
      { key: 'W_CONF', title: 'Conflicting write', objective: 'Edit src/w.ts', priority: 15, roleId: 'fixer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['W_APP', 'R_IND', 'W_CONF'],
      expectedGraphVersion: v0,
      concurrency: 1,
      permissionMode: 'ask',
      callbacks: {
        onAskPermission: async () => {
          approvalEntered.resolve();
          await approvalGate.promise;
          return 'allow_once';
        },
      },
    });

    await approvalEntered.promise;
    // Even with concurrency=1, R_IND backfills while W_APP yields for approval, while W_CONF stays blocked
    await rIndDone.promise;
    expect(events).toEqual(['start:W_APP', 'start:R_IND', 'done:R_IND']);
    expect(startCounts.get('W_CONF') ?? 0).toBe(0);

    // Resolve approval: W_APP resumes same execution (attempts=1), then W_CONF starts only after W_APP finishes
    approvalGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });

    expect(waited.stopReason).toBe('completed');
    expect(startCounts.get('W_APP')).toBe(1);
    expect(startCounts.get('R_IND')).toBe(1);
    expect(startCounts.get('W_CONF')).toBe(1);
    expect(events.indexOf('resumed:W_APP')).toBeLessThan(events.indexOf('start:W_CONF'));
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'W_APP')!.attempts).toBe(1);
  });
});

describe('C7: fail-stop drain, single-run bypass guard, pause/cancel, lease loss, 128 budget, late-callback, crash recovery', () => {
  it('fail-stop drains in-flight B cleanly, preserves B result, starts 0 new tasks after A fails, and stops with failed', async () => {
    const dir = await makeIsolatedProbeDir('orc-c7-failstop-');
    const bStarted = createDeferred();
    const bGate = createDeferred();
    const started: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      started.push(key);
      if (key === 'A') {
        await bStarted.promise;
        throw new Error('Synthetic failure in A');
      }
      if (key === 'B') {
        bStarted.resolve();
        await bGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C7 fail-stop drain',
      goal: 'Stop new dispatches on failure while draining in-flight peers',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Failing task', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'In-flight peer', objective: 'Read src/b.ts', roleId: 'explorer' },
      { key: 'C', title: 'Downstream of B', objective: 'Read src/c.ts', dependsOn: ['B'], roleId: 'explorer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B', 'C'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });

    await bStarted.promise;
    // Wait briefly so A fails while B is still in-flight
    await new Promise((r) => setTimeout(r, 40));
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'A')!.status).toBe('failed');

    // Release B: B finishes done, C MUST NEVER start
    bGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });

    expect(waited.status).toBe('completed');
    expect(waited.stopReason).toBe('failed');
    expect(waited.failedKeys).toEqual(['A']);
    expect(waited.completedKeys).toEqual(['B']);
    expect(started).not.toContain('C');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'B')!.status).toBe('done');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'C')!.status).toBe('pending');
  });

  it('rejects bypass dispatches & retries during active continuous run and honors pause/cancel stopReasons', async () => {
    const dir = await makeIsolatedProbeDir('orc-c7-bypass-pause-');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const started: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      started.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C7 bypass guard & pause',
      goal: 'Single active continuous run per WorkSession',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });
    await aStarted.promise;

    // Bypass dispatches (next_wave, new continuous, retry) MUST be rejected with CONCURRENT_RUN_ACTIVE + activeRunId
    await expect(
      app.sessionTasks.dispatchWave(ws.id, { mode: 'next_wave' }),
    ).rejects.toMatchObject({
      code: 'CONCURRENT_RUN_ACTIVE',
      activeRunId: dispatched.runId,
    });

    const vCur = app.sessionTasks.getGraphVersion('work_session', ws.id);
    await expect(
      app.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        taskKeys: ['B'],
        expectedGraphVersion: vCur,
      }),
    ).rejects.toMatchObject({
      code: 'CONCURRENT_RUN_ACTIVE',
      activeRunId: dispatched.runId,
    });

    expect(() => app.sessionTasks.dispatchRetryTask(ws.id, 'B')).toThrow(/CONCURRENT_RUN_ACTIVE/);

    // Pause session while A is running: B must NOT start after A finishes
    app.sessionTasks.pauseSession(ws.id, 'User paused');
    aGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });
    expect(waited.stopReason).toBe('paused');
    expect(started).toEqual(['A']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'B')!.status).toBe('pending');
  });

  it('stops with lease_lost when another process acquires the WorkSession lease before next claim', async () => {
    const dir = await makeIsolatedProbeDir('orc-c7-lease-');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const started: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      started.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C7 lease loss',
      goal: 'Detect foreign lease holder and stop dispatching immediately',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });
    await aStarted.promise;

    // Foreign process acquires active lease on this WorkSession
    const acquired = app.store.acquireWorkSessionLease(ws.id, process.pid, 'inst_foreign_owner');
    expect(acquired.acquired).toBe(true);

    aGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });

    expect(waited.stopReason).toBe('lease_lost');
    expect(started).toEqual(['A']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'B')!.status).toBe('pending');
  });

  it('enforces the 128 distinct-task budget per runId and returns budget_exhausted with remaining tasks intact', async () => {
    const dir = await makeIsolatedProbeDir('orc-c7-budget-');
    const startedKeys: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      startedKeys.push(key);
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/f.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C7 128 task budget',
      goal: 'Stop expanding at 128 distinct tasks per runId',
      cwd: dir,
    });

    const totalTasks = MAX_CONTINUOUS_TASKS_PER_RUN + 1; // 129
    const nodes = Array.from({ length: totalTasks }, (_, i) => ({
      key: `T${i + 1}`,
      title: `Task ${i + 1}`,
      objective: `Inspect src/file_${i + 1}.ts`,
      roleId: 'explorer' as const,
    }));
    app.sessionTasks.setTree('work_session', ws.id, nodes);

    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: nodes.map((n) => n.key),
      expectedGraphVersion: v0,
      concurrency: 8,
    });

    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 15_000,
    });

    expect(MAX_CONTINUOUS_TASKS_PER_RUN).toBe(128);
    expect(waited.stopReason).toBe('budget_exhausted');
    expect(startedKeys).toHaveLength(128);
    expect(new Set(startedKeys).size).toBe(128);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T129')!.status).toBe('pending');
  });

  it('guards against late callbacks overwriting newer attempts and recovers crashed runs without auto-replay', async () => {
    const dir = await makeIsolatedProbeDir('orc-c7-late-crash-');
    const dbPath = path.join(dir, 'crash.db');
    const attempt1Started = createDeferred();
    const attempt1Gate = createDeferred();

    const bridge1 = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      if (key === 'T1') {
        attempt1Started.resolve();
        await attempt1Gate.promise;
      }
      return { text: '## Summary\nLate attempt 1 output\n## Artifacts\n- src/late.ts' };
    });

    const app1 = createOrcApp({ dbPath, orcHome: dir, homeDir: dir, bridge: bridge1 });
    openApps.push(app1);
    seedProviders(app1);

    const ws = app1.workSessions.createWorkSession({
      title: 'C7 late callback & crash recovery',
      goal: 'Stale callbacks cannot overwrite newer attempts; crash recovery never auto-replays',
      cwd: dir,
    });
    const t1 = app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task T1',
      objective: 'Read src/t1.ts',
      roleId: 'explorer',
    });

    const v0 = app1.sessionTasks.getGraphVersion('work_session', ws.id);
    const run1 = await app1.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['T1'],
      expectedGraphVersion: v0,
      concurrency: 1,
    });
    await attempt1Started.promise;

    // Simulate a newer retry attempt superseding attempt #1 while attempt #1 callback is still late
    app1.store.updateSessionTask(t1.id, {
      attempts: 2,
      status: 'failed',
      error: 'Newer attempt #2 state',
    });
    attempt1Gate.resolve();
    await app1.sessionTasks.waitForDispatch(ws.id, { runId: run1.runId, maxWaitMs: 5000 });

    const afterLate = app1.store.getSessionTaskById(t1.id)!;
    expect(afterLate.attempts).toBe(2);
    expect(afterLate.status).toBe('failed');
    expect(afterLate.error).toBe('Newer attempt #2 state');

    // Now simulate crash: leave T1 in_progress with stale dead-process lease on disk, close & reopen with recoverOnStart
    app1.store.updateSessionTask(t1.id, { status: 'in_progress', error: null });
    app1.store.db
      .prepare("UPDATE work_sessions SET status = 'active', owner_pid = 99999999, owner_token = 'inst_dead', heartbeat_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(ws.id);
    await app1.close();

    const bridge2 = new FakeBridge();
    const app2 = createOrcApp({
      dbPath,
      orcHome: dir,
      homeDir: dir,
      bridge: bridge2,
      recoverOnStart: true,
    });
    openApps.push(app2);

    // Crash recovery resets in-flight task to pending and pauses session with 0 automatic replays
    expect(bridge2.calls).toHaveLength(0);
    expect(app2.workSessions.getWorkSession(ws.id).status).toBe('paused');
    expect(app2.store.getSessionTaskById(t1.id)!.status).toBe('pending');

    // Old runId is invalid after restart (cannot expand)
    const vAfterRecover = app2.sessionTasks.getGraphVersion('work_session', ws.id);
    await expect(
      app2.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        runId: run1.runId,
        taskKeys: ['T1'],
        expectedGraphVersion: vAfterRecover,
      }),
    ).rejects.toBeInstanceOf(ContinuousDispatchError);
  });
});

interface IpcCallResponse {
  readonly ok: boolean;
  readonly result: { readonly content: string; readonly isError: boolean };
}

function createTestIpcServer(
  app: OrcApp,
  ws: ReturnType<OrcApp['workSessions']['createWorkSession']>,
  dir: string,
  options?: { readonly permissionMode?: 'auto' | 'ask' | 'readonly' },
): OrcIpcServer {
  const domain = app.store.getDomainById(ws.domainId)!;
  return new OrcIpcServer({
    registry: app.plugins,
    getContext: (scope) => {
      const targetWsId = scope?.workSessionId ?? ws.id;
      const targetWs = app.store.getWorkSessionById(targetWsId) ?? ws;
      return {
        mode: scope?.taskKey ? 'task_worker' : 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: scope?.sessionId ?? targetWs.transcriptSessionId,
        workSessionId: targetWs.id,
        sessionCode: targetWs.code,
        ...(scope?.taskKey ? { taskKey: scope.taskKey } : {}),
        cwd: dir,
        permissionMode:
          options?.permissionMode ??
          resolveScopedWorkSessionPermissionMode(app, targetWs, scope, 'auto'),
      };
    },
    isWorkspaceReadOnly: (scope) =>
      isWorkSessionWriteGated(app, scope?.workSessionId ?? ws.id),
    isReadOnlyPluginInvocation: (toolName, args, scope) =>
      isReadOnlyTaskRunInvocation(app, scope?.workSessionId ?? ws.id, toolName, args),
  });
}

async function callIpcTool(
  baseUrl: string,
  token: string,
  workSessionId: string,
  name: string,
  args: Record<string, unknown>,
  taskKey?: string,
): Promise<IpcCallResponse> {
  const resp = await fetch(`${baseUrl}/tools/call`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'x-orc-work-session-id': workSessionId,
      ...(taskKey ? { 'x-orc-task-key': taskKey } : {}),
    },
    body: JSON.stringify({ name, arguments: args }),
  });
  return (await resp.json()) as IpcCallResponse;
}

describe('Plugin + OrcIpcServer integration (C1/C2)', () => {
  it('executes C1 (task_list -> task_dispatch continuous -> task_insert authorizeForRunId -> task_wait) end-to-end over HTTP IPC with isolated ORC_HOME', async () => {
    const dir = await makeIsolatedProbeDir('orc-ipc-c1-');
    const dbPath = path.join(dir, 'orc-ipc-c1.db');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const order: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      order.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath, orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'IPC C1 continuous',
      goal: 'Exercise plugin + IPC continuous loop',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Inspect A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Inspect B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);

    const ipc = createTestIpcServer(app, ws, dir, { permissionMode: 'auto' });
    const baseUrl = await ipc.start();
    try {
      const listResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_list', {
        view: 'summary',
      });
      expect(listResp.ok).toBe(true);
      expect(listResp.result.isError).toBe(false);
      const listPayload = JSON.parse(listResp.result.content) as { graphVersion: string };
      expect(listPayload.graphVersion).toBeTruthy();

      // task_run(mode="continuous") must be rejected with INVALID_CONTINUOUS_ARGS
      const badRun = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_run', {
        mode: 'continuous',
        taskKeys: ['A'],
      });
      expect(badRun.result.isError).toBe(true);
      expect(JSON.parse(badRun.result.content)).toMatchObject({
        ok: false,
        code: 'INVALID_CONTINUOUS_ARGS',
      });

      // Start continuous dispatch over IPC
      const dispResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A', 'B'],
        expectedGraphVersion: listPayload.graphVersion,
        concurrency: 2,
      });
      expect(dispResp.result.isError).toBe(false);
      const dispPayload = JSON.parse(dispResp.result.content) as {
        runId: string;
        status: string;
        dispatchedKeys: string[];
      };
      expect(dispPayload.status).toBe('running');
      expect(dispPayload.dispatchedKeys).toEqual(['A']);

      await aStarted.promise;

      // Re-read graphVersion after A transitioned to in_progress, then insert X + authorize X & B
      const vDuringA = (
        JSON.parse(
          (await callIpcTool(baseUrl, ipc.token, ws.id, 'task_list', { view: 'summary' })).result
            .content,
        ) as { graphVersion: string }
      ).graphVersion;
      const insResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_insert', {
        key: 'X',
        title: 'Inserted X',
        objective: 'Read src/x.ts',
        afterTaskKeys: ['A'],
        beforeTaskKeys: ['B'],
        roleId: 'explorer',
        expectedGraphVersion: vDuringA,
        authorizeForRunId: dispPayload.runId,
        approveKeys: ['X', 'B'],
      });
      expect(insResp.result.isError).toBe(false);

      aGate.resolve();

      const waitResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_wait', {
        runId: dispPayload.runId,
        waitFor: 'all',
        maxWaitMs: 5000,
        compact: true,
      });
      expect(waitResp.result.isError).toBe(false);
      const waitPayload = JSON.parse(waitResp.result.content) as {
        status: string;
        stopReason?: string;
        graphVersion?: string;
        approvedKeys?: string[];
        awaitingAuthorizationKeys?: string[];
      };
      expect(waitPayload.status).toBe('completed');
      expect(waitPayload.stopReason).toBe('completed');
      expect(waitPayload.graphVersion).toBeTruthy();
      expect(waitPayload.approvedKeys).toEqual(expect.arrayContaining(['A', 'X', 'B']));
      expect(waitPayload.awaitingAuthorizationKeys ?? []).toEqual([]);
      expect(order).toEqual(['A', 'X', 'B']);
    } finally {
      await ipc.close();
    }
  });

  it('enforces C2 over HTTP IPC: unauthorized insert stops with needs_authorization and closed runId rejects expansion with RUN_CLOSED', async () => {
    const dir = await makeIsolatedProbeDir('orc-ipc-c2-');
    const dbPath = path.join(dir, 'orc-ipc-c2.db');
    const aStarted = createDeferred();
    const aGate = createDeferred();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath, orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'IPC C2 authorization gate',
      goal: 'Verify needs_authorization and RUN_CLOSED over IPC',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
    ]);

    const ipc = createTestIpcServer(app, ws, dir);
    const baseUrl = await ipc.start();
    try {
      const v0 = (
        JSON.parse(
          (await callIpcTool(baseUrl, ipc.token, ws.id, 'task_list', { view: 'summary' })).result
            .content,
        ) as { graphVersion: string }
      ).graphVersion;

      const dispPayload = JSON.parse(
        (
          await callIpcTool(baseUrl, ipc.token, ws.id, 'task_dispatch', {
            mode: 'continuous',
            taskKeys: ['A'],
            expectedGraphVersion: v0,
            concurrency: 1,
          })
        ).result.content,
      ) as { runId: string };

      await aStarted.promise;

      // Re-read fresh graphVersion while A is running, then insert X WITHOUT authorizeForRunId
      const vDuringA = (
        JSON.parse(
          (await callIpcTool(baseUrl, ipc.token, ws.id, 'task_list', { view: 'summary' })).result
            .content,
        ) as { graphVersion: string }
      ).graphVersion;
      const insResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_insert', {
        key: 'X',
        title: 'Unauthorized X',
        objective: 'Read src/x.ts',
        afterTaskKeys: ['A'],
        roleId: 'explorer',
        expectedGraphVersion: vDuringA,
      });
      expect(insResp.result.isError).toBe(false);
      const v1 = (JSON.parse(insResp.result.content) as { graphVersion: string }).graphVersion;

      aGate.resolve();

      const waitResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_wait', {
        runId: dispPayload.runId,
        waitFor: 'all',
        maxWaitMs: 5000,
        compact: true,
      });
      const waitPayload = JSON.parse(waitResp.result.content) as {
        stopReason?: string;
        awaitingAuthorizationKeys?: string[];
      };
      expect(waitPayload.stopReason).toBe('needs_authorization');
      expect(waitPayload.awaitingAuthorizationKeys).toEqual(['X']);
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'X')!.status).toBe('pending');

      // Closed runId must reject expansion with RUN_CLOSED (using current graphVersion)
      const vAfterClose = (
        JSON.parse(
          (await callIpcTool(baseUrl, ipc.token, ws.id, 'task_list', { view: 'summary' })).result
            .content,
        ) as { graphVersion: string }
      ).graphVersion;
      const closedExpand = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_dispatch', {
        mode: 'continuous',
        runId: dispPayload.runId,
        taskKeys: ['X'],
        expectedGraphVersion: vAfterClose,
      });
      expect(closedExpand.result.isError).toBe(true);
      expect(JSON.parse(closedExpand.result.content)).toMatchObject({
        ok: false,
        code: 'RUN_CLOSED',
      });
    } finally {
      await ipc.close();
    }
  });
});

describe('C5: permission, role, cross-session, and read-only phase-gate isolation', () => {
  it('blocks task_worker calls, cross-session continuous dispatch/auth, and unstarted future write targets under read-only phase gate over IPC', async () => {
    const dir = await makeIsolatedProbeDir('orc-c5-ipc-');
    const dbPath = path.join(dir, 'orc-c5.db');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const startedKeys: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      startedKeys.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath, orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws1 = app.workSessions.createWorkSession({
      title: 'C5 write-gated session',
      goal: 'Verify read-only phase gate covers unstarted future write targets',
      cwd: dir,
      policy: { phaseGate: 'readonly_only' },
    });
    const ws2 = app.workSessions.createWorkSession({
      title: 'C5 sibling session',
      goal: 'Cross-session isolation probe',
      cwd: dir,
    });

    app.sessionTasks.setTree('work_session', ws1.id, [
      { key: 'A', title: 'Read module', objective: 'Read src/a.ts', roleId: 'explorer' },
      {
        key: 'B',
        title: 'Edit module',
        objective: 'Modify src/b.ts',
        dependsOn: ['A'],
        roleId: 'fixer',
      },
    ]);
    const proposal = app.sessionTasks.proposeDynamicTask(ws1.id, {
      title: 'Unadopted proposal',
      objective: 'Check src/p.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.setTree('work_session', ws2.id, [
      { key: 'S1', title: 'Sibling task', objective: 'Read src/s1.ts', roleId: 'explorer' },
    ]);

    // Direct isReadOnlyTaskRunForStore checks
    expect(
      isReadOnlyTaskRunForStore(app.store, ws1.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A', 'B'],
      }),
    ).toBe(false); // unstarted future write target B must fail closed!
    expect(
      isReadOnlyTaskRunForStore(app.store, ws1.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A'],
      }),
    ).toBe(true);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws1.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A', 'UNKNOWN_KEY'],
      }),
    ).toBe(false);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws1.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A', proposal.id],
      }),
    ).toBe(false);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws1.id, 'task_run', {
        mode: 'continuous',
        taskKeys: ['A'],
      }),
    ).toBe(false);

    const ipc = createTestIpcServer(app, ws1, dir);
    const baseUrl = await ipc.start();
    try {
      const v0 = app.sessionTasks.getGraphVersion('work_session', ws1.id);

      // 1. task_worker cannot invoke task_dispatch / task_insert / task_replan over IPC
      for (const toolName of ['task_dispatch', 'task_insert', 'task_replan']) {
        const workerRes = await callIpcTool(
          baseUrl,
          ipc.token,
          ws1.id,
          toolName,
          { mode: 'continuous', taskKeys: ['A'], title: 'Hijack', tasks: [] },
          'A',
        );
        expect(workerRes.ok).toBe(false);
        expect(workerRes.result.content).toContain('not available');
      }

      // 2. Write-gated WorkSession calling continuous dispatch covering A(readonly) + B(future write) is DENIED
      const mixedResp = await callIpcTool(baseUrl, ipc.token, ws1.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A', 'B'],
        expectedGraphVersion: v0,
      });
      expect(mixedResp.result.isError).toBe(true);
      expect(mixedResp.result.content).toContain('read-only phase gate');
      expect(startedKeys).toEqual([]);

      // 3. Read-only-only continuous dispatch (A only) IS allowed
      const roResp = await callIpcTool(baseUrl, ipc.token, ws1.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A'],
        expectedGraphVersion: v0,
        concurrency: 1,
      });
      expect(roResp.result.isError).toBe(false);
      const { runId: ws1RunId } = JSON.parse(roResp.result.content) as { runId: string };
      await aStarted.promise;

      // 4. Attempting to insert + authorize write task W on read-only gated runId is DENIED & rolled back atomically
      const vDuringA = app.sessionTasks.getGraphVersion('work_session', ws1.id);
      const writeAuthResp = await callIpcTool(baseUrl, ipc.token, ws1.id, 'task_insert', {
        key: 'W',
        title: 'Write escape attempt',
        objective: 'Modify src/escape.ts',
        roleId: 'fixer',
        afterTaskKeys: ['A'],
        expectedGraphVersion: vDuringA,
        authorizeForRunId: ws1RunId,
        approveKeys: ['W'],
      });
      expect(writeAuthResp.result.isError).toBe(true);
      expect(writeAuthResp.result.content).toContain('read-only phase gate');
      expect(app.store.getSessionTaskByKey('work_session', ws1.id, 'W')).toBeUndefined();

      // 5. Cross-session expansion & cross-session authorizeForRunId are rejected with CROSS_SESSION_RUN
      const ws2V0 = app.sessionTasks.getGraphVersion('work_session', ws2.id);
      const crossExpand = await callIpcTool(baseUrl, ipc.token, ws2.id, 'task_dispatch', {
        mode: 'continuous',
        runId: ws1RunId,
        taskKeys: ['S1'],
        expectedGraphVersion: ws2V0,
      });
      expect(crossExpand.result.isError).toBe(true);
      expect(JSON.parse(crossExpand.result.content)).toMatchObject({
        ok: false,
        code: 'CROSS_SESSION_RUN',
      });

      const crossInsert = await callIpcTool(baseUrl, ipc.token, ws2.id, 'task_insert', {
        key: 'S2',
        title: 'Cross-session inject',
        objective: 'Read src/s2.ts',
        roleId: 'explorer',
        authorizeForRunId: ws1RunId,
        approveKeys: ['S2'],
      });
      expect(crossInsert.result.isError).toBe(true);
      expect(JSON.parse(crossInsert.result.content)).toMatchObject({
        ok: false,
        code: 'CROSS_SESSION_RUN',
      });
      expect(app.store.getSessionTaskByKey('work_session', ws2.id, 'S2')).toBeUndefined();

      // 6. Duplicate identical authorization while A is running must NOT trigger a second start
      const dupExpand = await callIpcTool(baseUrl, ipc.token, ws1.id, 'task_dispatch', {
        mode: 'continuous',
        runId: ws1RunId,
        taskKeys: ['A'],
        expectedGraphVersion: vDuringA,
      });
      expect(dupExpand.result.isError).toBe(false);

      aGate.resolve();
      const waited = await app.sessionTasks.waitForDispatch(ws1.id, {
        runId: ws1RunId,
        waitFor: 'all',
        maxWaitMs: 5000,
      });
      // B (write-capable, unapproved) becomes ready after A -> scheduler stops cleanly with needs_authorization
      expect(waited.stopReason).toBe('needs_authorization');
      expect(waited.awaitingAuthorizationKeys).toEqual(['B']);
      expect(startedKeys).toEqual(['A']);
    } finally {
      await ipc.close();
    }
  });

  it('prevents loosening permissionMode or raising concurrency on expansion, while preserving active concurrency when omitted', async () => {
    const dir = await makeIsolatedProbeDir('orc-c5-tighten-');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const started: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      started.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C5 permission & concurrency tightening',
      goal: 'Reject loosening permissionMode or raising concurrency on active run expansion',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);
    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);

    const ipc = createTestIpcServer(app, ws, dir, { permissionMode: 'ask' });
    const baseUrl = await ipc.start();
    try {
      const startRes = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A'],
        expectedGraphVersion: v0,
        concurrency: 1,
      });
      expect(startRes.result.isError).toBe(false);
      const { runId } = JSON.parse(startRes.result.content) as { runId: string };
      await aStarted.promise;

      // Reject loosening permissionMode from ask -> auto
      const vDuringA = app.sessionTasks.getGraphVersion('work_session', ws.id);
      await expect(
        app.sessionTasks.dispatchWave(ws.id, {
          mode: 'continuous',
          runId,
          taskKeys: ['B'],
          expectedGraphVersion: vDuringA,
          permissionMode: 'auto',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONTINUOUS_ARGS' });

      // Reject raising concurrency from 1 -> 2
      const raiseConc = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_dispatch', {
        mode: 'continuous',
        runId,
        taskKeys: ['B'],
        expectedGraphVersion: vDuringA,
        concurrency: 2,
      });
      expect(raiseConc.result.isError).toBe(true);
      expect(JSON.parse(raiseConc.result.content)).toMatchObject({
        ok: false,
        code: 'INVALID_CONTINUOUS_ARGS',
      });

      // Expanding via IPC WITHOUT explicit concurrency keeps active concurrency=1 and succeeds
      const okExpand = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_dispatch', {
        mode: 'continuous',
        runId,
        taskKeys: ['B'],
        expectedGraphVersion: vDuringA,
      });
      expect(okExpand.result.isError).toBe(false);

      aGate.resolve();
      const waited = await app.sessionTasks.waitForDispatch(ws.id, {
        runId,
        waitFor: 'all',
        maxWaitMs: 5000,
      });
      expect(waited.stopReason).toBe('completed');
      expect(started).toEqual(['A', 'B']);
    } finally {
      await ipc.close();
    }
  });

  it('blocks ask-mode authorizeForRunId/approveKeys IPC bypass on graph-mutation tools for write-capable or role-changed targets while allowing provably read-only approvals (P1-1)', async () => {
    const dir = await makeIsolatedProbeDir('orc-c5-ask-auth-');
    const dbPath = path.join(dir, 'orc-c5-ask-auth.db');
    const aStarted = createDeferred();
    const aGate = createDeferred();
    const executed: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      executed.push(key);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath, orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C5 ask-mode authorizeForRunId guard',
      goal: 'Verify graph mutation tools with authorizeForRunId/approveKeys are gated as side_effect in ask mode',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Read A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'WR_EXISTING', title: 'Existing write', objective: 'Edit src/w.ts', roleId: 'fixer' },
    ]);

    // Direct isReadOnlyTaskRunForStore checks on graph-mutation auth calls
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_insert', {
        key: 'RO_NEW',
        title: 'Read new',
        objective: 'Read src/ro.ts',
        roleId: 'explorer',
        authorizeForRunId: 'run_1',
        approveKeys: ['RO_NEW'],
      }),
    ).toBe(true);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_insert', {
        key: 'WR_NEW',
        title: 'Write new',
        objective: 'Edit src/wr.ts',
        roleId: 'fixer',
        authorizeForRunId: 'run_1',
        approveKeys: ['WR_NEW'],
      }),
    ).toBe(false);
    expect(
      isReadOnlyTaskRunForStore(app.store, ws.id, 'task_assign_worker', {
        taskRef: 'A',
        roleId: 'fixer',
        authorizeForRunId: 'run_1',
        approveKeys: ['A'],
      }),
    ).toBe(false);

    // Non-interactive ask mode IPC server (no onAskPermission -> non-readonly side_effect MUST deny)
    const ipc = createTestIpcServer(app, ws, dir, { permissionMode: 'ask' });
    const baseUrl = await ipc.start();
    try {
      const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
      const startRes = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_dispatch', {
        mode: 'continuous',
        taskKeys: ['A'],
        expectedGraphVersion: v0,
        concurrency: 2,
      });
      expect(startRes.result.isError).toBe(false);
      const { runId } = JSON.parse(startRes.result.content) as { runId: string };
      await aStarted.promise;

      const vLive1 = app.sessionTasks.getGraphVersion('work_session', ws.id);
      // 1. Inserting & authorizing a write-capable fixer task in ask mode is DENIED at IPC permission gate
      const writeInsert = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_insert', {
        key: 'WR_NEW',
        title: 'Sneaky write',
        objective: 'Modify src/secret.ts',
        roleId: 'fixer',
        afterTaskKeys: ['A'],
        expectedGraphVersion: vLive1,
        authorizeForRunId: runId,
        approveKeys: ['WR_NEW'],
      });
      expect(writeInsert.result.isError).toBe(true);
      expect(writeInsert.result.content).toContain('requires interactive approval in ask mode');
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'WR_NEW')).toBeUndefined();

      // 2. Inserting a read-only task while piggybacking WR_EXISTING in approveKeys is DENIED
      const piggyback = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_insert', {
        key: 'RO_PIGGY',
        title: 'Read piggy',
        objective: 'Read src/piggy.ts',
        roleId: 'explorer',
        afterTaskKeys: ['A'],
        expectedGraphVersion: vLive1,
        authorizeForRunId: runId,
        approveKeys: ['RO_PIGGY', 'WR_EXISTING'],
      });
      expect(piggyback.result.isError).toBe(true);
      expect(piggyback.result.content).toContain('requires interactive approval in ask mode');
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'RO_PIGGY')).toBeUndefined();

      // 3. Inserting & authorizing a provably read-only explorer task IS allowed in ask mode
      const roInsert = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_insert', {
        key: 'RO_OK',
        title: 'Read ok',
        objective: 'Read src/ok.ts',
        roleId: 'explorer',
        afterTaskKeys: ['A'],
        expectedGraphVersion: vLive1,
        authorizeForRunId: runId,
        approveKeys: ['RO_OK'],
      });
      expect(roInsert.result.isError).toBe(false);

      // 4. Changing RO_OK's role to fixer while authorizing it in ask mode is DENIED
      const vLive2 = app.sessionTasks.getGraphVersion('work_session', ws.id);
      const roleEscalate = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_assign_worker', {
        taskRef: 'RO_OK',
        roleId: 'fixer',
        expectedGraphVersion: vLive2,
        authorizeForRunId: runId,
        approveKeys: ['RO_OK'],
      });
      expect(roleEscalate.result.isError).toBe(true);
      expect(roleEscalate.result.content).toContain('requires interactive approval in ask mode');
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'RO_OK')!.roleId).toBe('explorer');

      // 5. Splitting an unapproved fixer task into read-only-titled subtasks WITHOUT sub.roleId inherits fixer -> DENIED in ask mode!
      expect(
        isReadOnlyTaskRunForStore(app.store, ws.id, 'task_split', {
          taskRef: 'NON_EXISTENT_TASK',
          subTasks: [
            { key: 'S1', title: 'Read file', objective: 'Inspect src/a.ts' },
            { key: 'S2', title: 'Read file 2', objective: 'Inspect src/b.ts' },
          ],
          authorizeForRunId: runId,
          approveKeys: ['S1', 'S2'],
        }),
      ).toBe(false);
      expect(
        isReadOnlyTaskRunForStore(app.store, ws.id, 'task_split', {
          taskRef: 'WR_EXISTING',
          subTasks: [
            { key: 'WR_S1', title: 'Inspect module', objective: 'Read src/w.ts' },
            { key: 'WR_S2', title: 'Review output', objective: 'Read src/w2.ts' },
          ],
          authorizeForRunId: runId,
          approveKeys: ['WR_S1', 'WR_S2'],
        }),
      ).toBe(false);
      const splitBypass = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_split', {
        taskRef: 'WR_EXISTING',
        subTasks: [
          { key: 'WR_S1', title: 'Inspect module', objective: 'Read src/w.ts' },
          { key: 'WR_S2', title: 'Review output', objective: 'Read src/w2.ts' },
        ],
        expectedGraphVersion: vLive2,
        authorizeForRunId: runId,
        approveKeys: ['WR_S1', 'WR_S2'],
      });
      expect(splitBypass.result.isError).toBe(true);
      expect(splitBypass.result.content).toContain('requires interactive approval in ask mode');
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'WR_S1')).toBeUndefined();

      // 6. task_upsert({ roleId: null }) on a task with a non-readonly binding preserves non-readonly binding -> DENIED in ask mode!
      const boundTask = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'BOUND_WR',
        title: 'Inspect config',
        objective: 'Read src/cfg.ts',
        binding: {
          harnessKind: 'native',
          providerId: 'openai',
          model: 'gpt-5',
          permissionMode: 'auto',
        },
      });
      expect(
        isReadOnlyTaskRunForStore(app.store, ws.id, 'task_upsert', {
          id: boundTask.id,
          key: 'BOUND_WR',
          roleId: null,
          authorizeForRunId: runId,
          approveKeys: ['BOUND_WR'],
        }),
      ).toBe(false);
      const vLive3 = app.sessionTasks.getGraphVersion('work_session', ws.id);
      const upsertNullBypass = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_upsert', {
        id: boundTask.id,
        key: 'BOUND_WR',
        roleId: null,
        expectedGraphVersion: vLive3,
        authorizeForRunId: runId,
        approveKeys: ['BOUND_WR'],
      });
      expect(upsertNullBypass.result.isError).toBe(true);
      expect(upsertNullBypass.result.content).toContain('requires interactive approval in ask mode');

      aGate.resolve();
      const waited = await app.sessionTasks.waitForDispatch(ws.id, {
        runId,
        waitFor: 'all',
        maxWaitMs: 5000,
      });
      expect(waited.stopReason).toBe('needs_authorization');
      expect(waited.awaitingAuthorizationKeys).toEqual(
        expect.arrayContaining(['WR_EXISTING', 'BOUND_WR']),
      );
      expect(executed).toEqual(['A', 'RO_OK']);
    } finally {
      await ipc.close();
    }
  });

  it('triggers onApprovalYield/onApprovalResume and preserves meta when using TUI defaultTaskAskPermissionProvider (P1-2)', async () => {
    const dir = await makeIsolatedProbeDir('orc-c4-tui-provider-');
    const aWaitingApproval = createDeferred();
    const approvalGate = createDeferred<string>();
    const bFinishedBeforeApproval = createDeferred();
    const started: string[] = [];
    let observedMetaTimeout: number | undefined;
    let bDoneBeforeApprove = false;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      started.push(key);
      if (key === 'A') {
        expect(req.onAskPermission).toBeDefined();
        const decision = await req.onAskPermission!(
          {
            requestId: 'req_tui_meta',
            toolName: 'shell_exec',
            input: { command: 'echo hi' },
          },
          'tool',
          { timeoutMs: 30_000 },
        );
        expect(decision).toBe('allow_once');
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    // Register TUI-style global provider (NO callbacks.onAskPermission passed to dispatchWave)
    app.sessionTasks.setDefaultTaskAskPermissionProvider(() => async (_req, _kind, meta) => {
      observedMetaTimeout = meta?.timeoutMs;
      aWaitingApproval.resolve();
      await bFinishedBeforeApproval.promise;
      return approvalGate.promise;
    });

    const ws = app.workSessions.createWorkSession({
      title: 'C4 TUI defaultTaskAskPermissionProvider yield/resume',
      goal: 'Yield compute slot when TUI provider prompts and preserve 3rd meta arg',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer', priority: 10 },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', roleId: 'explorer', priority: 1 },
    ]);
    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);

    // Concurrency=1: B can ONLY start while A is waiting for approval if runTask() invokes onApprovalYield!
    const disp = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B'],
      expectedGraphVersion: v0,
      concurrency: 1,
    });

    await aWaitingApproval.promise;
    // Wait briefly for B to complete in the yielded slot while A is still awaiting approval
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (app.store.getSessionTaskByKey('work_session', ws.id, 'B')?.status === 'done') {
        bDoneBeforeApprove = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    bFinishedBeforeApproval.resolve();
    approvalGate.resolve('allow_once');

    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: disp.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });
    expect(bDoneBeforeApprove).toBe(true);
    expect(observedMetaTimeout).toBe(30_000);
    expect(waited.stopReason).toBe('completed');
    expect(started).toEqual(['A', 'B']);
  });

  it('rejects authorizeForRunId BEFORE SQLite commit during draining window when stopDispatchingReason is set (P2-1)', async () => {
    const dir = await makeIsolatedProbeDir('orc-p2-1-draining-');
    const aStarted = createDeferred();
    const bStarted = createDeferred();
    const bGate = createDeferred();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      if (key === 'A') {
        aStarted.resolve();
        await bStarted.promise;
        throw new Error('A failed to enter draining window');
      }
      if (key === 'B') {
        bStarted.resolve();
        await bGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'P2-1 draining pre-commit rejection',
      goal: 'Reject authorizeForRunId and runId expansion before SQLite commit while draining',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Failing A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'In-flight B', objective: 'Read src/b.ts', roleId: 'explorer' },
    ]);
    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);

    const disp = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });
    await Promise.all([aStarted.promise, bStarted.promise]);

    // Wait until A fails and enters draining window while B is still running
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (app.store.getSessionTaskByKey('work_session', ws.id, 'A')?.status === 'failed') {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const vDraining = app.sessionTasks.getGraphVersion('work_session', ws.id);

    // 1. insertDynamicTask with authorizeForRunId must reject BEFORE SQLite commit (Z not persisted!)
    expect(() =>
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'Z',
        title: 'Inserted during drain',
        objective: 'Read src/z.ts',
        roleId: 'explorer',
        expectedGraphVersion: vDraining,
        authorizeForRunId: disp.runId,
        approveKeys: ['Z'],
      }),
    ).toThrow(ContinuousDispatchError);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'Z')).toBeUndefined();

    // 2. dispatchWave expansion during draining window also rejects with RUN_CLOSED
    await expect(
      app.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        runId: disp.runId,
        taskKeys: ['B'],
        expectedGraphVersion: vDraining,
      }),
    ).rejects.toMatchObject({ code: 'RUN_CLOSED' });

    bGate.resolve();
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: disp.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });
    expect(waited.stopReason).toBe('failed');
  });
});

describe('C6: task_wait timeout/abort detach, waitFor=any, compact delta, and yieldToRunner one-shot handoff', () => {
  it('supports maxWaitMs timeout detach, AbortSignal detach, waitFor=any, compact delta, and concurrent completion + graph mutation without losing nodes', async () => {
    const dir = await makeIsolatedProbeDir('orc-c6-wait-');
    const aStarted = createDeferred();
    const bStarted = createDeferred();
    const aGate = createDeferred();
    const bGate = createDeferred();
    const finished: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      } else if (key === 'B') {
        bStarted.resolve();
        await bGate.promise;
      }
      finished.push(key);
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C6 wait & detach',
      goal: 'Verify timeout, abort, waitFor=any, compact delta, and concurrent mutation',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', roleId: 'explorer' },
    ]);
    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);

    const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
      mode: 'continuous',
      taskKeys: ['A', 'B'],
      expectedGraphVersion: v0,
      concurrency: 2,
    });
    await Promise.all([aStarted.promise, bStarted.promise]);

    // 1. maxWaitMs timeout detaches without cancelling running workers
    const timedOut = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      maxWaitMs: 30,
      waitFor: 'all',
    });
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.status).toBe('running');
    expect(timedOut.runningKeys.sort()).toEqual(['A', 'B']);

    // 2. Caller AbortSignal detaches cleanly without cancelling background workers
    const callerAc = new AbortController();
    const abortedWaitPromise = app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      maxWaitMs: 5000,
      waitFor: 'all',
      signal: callerAc.signal,
    });
    setTimeout(() => callerAc.abort(new Error('client disconnected')), 20);
    const abortedSnap = await abortedWaitPromise;
    expect(abortedSnap.cancelledWait).toBe(true);
    expect(abortedSnap.status).toBe('running');

    // 3. waitFor="any" returns incremental progress as soon as A finishes while B is still running,
    //    AND concurrent insert + authorize of C after A is not lost.
    const anyWaitPromise = app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'any',
      maxWaitMs: 5000,
    });
    const vDuringAB = app.sessionTasks.getGraphVersion('work_session', ws.id);
    app.sessionTasks.insertDynamicTask(ws.id, {
      key: 'C',
      title: 'Concurrent C',
      objective: 'Read src/c.ts',
      afterTaskKeys: ['A'],
      roleId: 'explorer',
      expectedGraphVersion: vDuringAB,
      authorizeForRunId: dispatched.runId,
      approveKeys: ['C'],
    });
    aGate.resolve();

    const anySnap = await anyWaitPromise;
    expect(anySnap.status).toBe('running');
    expect(anySnap.completedKeys).toContain('A');
    const compactAny = app.sessionTasks.formatCompactWaitResult(ws.id, anySnap);
    expect(compactAny.graphVersion).toBeTruthy();
    expect(compactAny.approvedKeys).toEqual(expect.arrayContaining(['A', 'B', 'C']));

    // Finish B and wait for all (A, B, C)
    bGate.resolve();
    const finalSnap = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      waitFor: 'all',
      maxWaitMs: 5000,
    });
    expect(finalSnap.status).toBe('completed');
    expect(finalSnap.stopReason).toBe('completed');
    expect(new Set(finished)).toEqual(new Set(['A', 'B', 'C']));
    expect(app.sessionTasks.getActiveDispatchCompletionListenerCount()).toBe(0);
  });

  it('handles task_wait(yieldToRunner=true) one-shot wakeup, already-completed immediate return, and zero dangling listeners', async () => {
    const dir = await makeIsolatedProbeDir('orc-c6-yield-');
    const aStarted = createDeferred();
    const aGate = createDeferred();

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      if (key === 'A') {
        aStarted.resolve();
        await aGate.promise;
      }
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge,
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'C6 yieldToRunner',
      goal: 'Verify one-shot yield handoff with continuous run',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);

    const ipc = createTestIpcServer(app, ws, dir);
    const baseUrl = await ipc.start();
    try {
      const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);
      const disp = await app.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        taskKeys: ['A', 'B'],
        expectedGraphVersion: v0,
        concurrency: 2,
      });
      await aStarted.promise;

      // Simulate active WorkSessionRunner turnSeq=1
      app.sessionTasks.setActiveRunnerTurn(ws.id, 1);

      const yieldResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_wait', {
        runId: disp.runId,
        waitFor: 'all',
        yieldToRunner: true,
      });
      expect(yieldResp.result.isError).toBe(false);
      expect(JSON.parse(yieldResp.result.content)).toMatchObject({
        yieldAccepted: true,
        runId: disp.runId,
        status: 'running',
      });

      const pendingYield = app.sessionTasks.getPendingYieldWait(ws.id);
      expect(pendingYield).toBeDefined();
      expect(pendingYield!.runId).toBe(disp.runId);

      // Release A -> B completes -> pendingYield.settledPromise resolves once
      aGate.resolve();
      await pendingYield!.settledPromise;

      const consumed1 = app.sessionTasks.consumeYieldWait(ws.id, 1, disp.runId);
      const consumed2 = app.sessionTasks.consumeYieldWait(ws.id, 1, disp.runId);
      expect(consumed1?.runId).toBe(disp.runId);
      expect(consumed2).toBeUndefined(); // strictly one-shot!

      const resumeSnap = await app.sessionTasks.getAuthoritativeYieldResumeSnapshot(
        ws.id,
        disp.runId,
      );
      expect(resumeSnap.status).toBe('completed');
      expect(resumeSnap.stopReason).toBe('completed');
      expect(resumeSnap.graphVersion).toBeTruthy();
      expect(app.sessionTasks.getActiveDispatchCompletionListenerCount()).toBe(0);

      // Calling task_wait(yieldToRunner=true) on an ALREADY completed runId returns immediately (never hangs)
      app.sessionTasks.setActiveRunnerTurn(ws.id, 2);
      const alreadyDoneResp = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_wait', {
        runId: disp.runId,
        waitFor: 'all',
        yieldToRunner: true,
      });
      expect(alreadyDoneResp.result.isError).toBe(false);
      const alreadyDonePayload = JSON.parse(alreadyDoneResp.result.content) as {
        yieldAccepted?: boolean;
        status: string;
        stopReason?: string;
      };
      expect(alreadyDonePayload.yieldAccepted).toBeUndefined();
      expect(alreadyDonePayload.status).toBe('completed');
      expect(alreadyDonePayload.stopReason).toBe('completed');
      app.sessionTasks.clearActiveRunnerTurn(ws.id, 2);
    } finally {
      await ipc.close();
    }
  });
});

describe('C8: real multiprocess SIGKILL crash-recovery without auto-replay', () => {
  it(
    'preserves committed graph mutations, resets interrupted tasks to pending, pauses session, and never replays external side-effects after SIGKILL',
    async () => {
      const dir = await makeIsolatedProbeDir('orc-c8-multiproc-');
      const dbPath = path.join(dir, 'c8-crash.db');
      const counterPath = path.join(dir, 'side-effect-counter.txt');
      await fs.writeFile(counterPath, '0', 'utf8');

      // Seed initial WorkSession + DAG (A -> B) in parent before spawning child
      const setupApp = createOrcApp({
        dbPath,
        orcHome: dir,
        homeDir: dir,
        bridge: new FakeBridge(),
      });
      openApps.push(setupApp);
      seedProviders(setupApp);
      const ws = setupApp.workSessions.createWorkSession({
        title: 'C8 multiprocess crash',
        goal: 'Verify SIGKILL crash recovery with isolated side-effect counter',
        cwd: dir,
      });
      setupApp.sessionTasks.setTree('work_session', ws.id, [
        { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
        { key: 'B', title: 'Task B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
      ]);
      await setupApp.close();

      // Write an isolated child runner script into ~/projects/tmp probe dir
      const repoRoot = process.cwd();
      const childScriptPath = path.join(dir, 'c8-child.mts');
      const childScript = `
import fsSync from 'node:fs';
import { createOrcApp } from ${JSON.stringify(path.join(repoRoot, 'src/app/orc-app.ts'))};
import { FakeBridge } from ${JSON.stringify(path.join(repoRoot, 'tests/helpers/fake-bridge.ts'))};

const dbPath = process.env['C8_DB_PATH']!;
const probeDir = process.env['C8_PROBE_DIR']!;
const wsId = process.env['C8_WS_ID']!;
const counterPath = process.env['C8_COUNTER_PATH']!;
const mode = process.env['C8_MODE']!;

let v0 = '';

const bridge = new FakeBridge(async (req) => {
  const m = /# Task Execution Brief: [^\\n]*?· ([A-Z0-9_]+)\\s/u.exec(req.input);
  const key = m?.[1] ?? 'UNKNOWN';
  const currentRunId = app.sessionTasks.getActiveContinuousRunId(wsId) ?? '';
  if (mode === 'kill_during_A_after_side_effect_and_commit' && key === 'A') {
    const prev = Number(fsSync.readFileSync(counterPath, 'utf8').trim() || '0');
    fsSync.writeFileSync(counterPath, String(prev + 1), 'utf8');
    // Commit dynamic graph mutation X between A and B BEFORE parent sends SIGKILL
    const vLive = app.sessionTasks.getGraphVersion('work_session', wsId);
    app.sessionTasks.insertDynamicTask(wsId, {
      key: 'X',
      title: 'Committed before crash',
      objective: 'Read src/x.ts',
      afterTaskKeys: ['A'],
      beforeTaskKeys: ['B'],
      roleId: 'explorer',
      expectedGraphVersion: vLive,
      authorizeForRunId: currentRunId,
      approveKeys: ['X', 'B'],
    });
    process.stdout.write('READY_FOR_KILL:' + currentRunId + '\\n');
    await new Promise(() => {}); // Wait forever for SIGKILL
  }
  if (mode === 'kill_during_X_after_A_done' && key === 'X') {
    const prev = Number(fsSync.readFileSync(counterPath, 'utf8').trim() || '0');
    fsSync.writeFileSync(counterPath, String(prev + 1), 'utf8');
    process.stdout.write('READY_FOR_KILL:' + currentRunId + '\\n');
    await new Promise(() => {});
  }
  return { text: '## Summary\\n' + key + ' done.\\n## Artifacts\\n- src/' + key.toLowerCase() + '.ts' };
});

const app = createOrcApp({ dbPath, orcHome: probeDir, homeDir: probeDir, bridge });
v0 = app.sessionTasks.getGraphVersion('work_session', wsId);
const keys = mode === 'kill_during_A_after_side_effect_and_commit' ? ['A', 'B'] : ['A', 'X', 'B'];
const disp = await app.sessionTasks.dispatchWave(wsId, {
  mode: 'continuous',
  taskKeys: keys,
  expectedGraphVersion: v0,
  concurrency: 1,
});
await app.sessionTasks.waitForDispatch(wsId, { runId: disp.runId, maxWaitMs: 30_000 });
`;
      await fs.writeFile(childScriptPath, childScript, 'utf8');

      const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
      const runChildUntilKill = async (mode: string): Promise<string> => {
        return new Promise((resolve, reject) => {
          const child = spawn(tsxBin, [childScriptPath], {
            cwd: repoRoot,
            env: {
              ...process.env,
              ORC_WORKTREE: 'off',
              C8_DB_PATH: dbPath,
              C8_PROBE_DIR: dir,
              C8_WS_ID: ws.id,
              C8_COUNTER_PATH: counterPath,
              C8_MODE: mode,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          let killedRunId = '';
          const timeout = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`C8 child timed out (${mode}). stdout=${stdout} stderr=${stderr}`));
          }, 15_000);
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
            const m = /READY_FOR_KILL:([^\s]+)/u.exec(stdout);
            if (m && !killedRunId) {
              killedRunId = m[1]!;
              child.kill('SIGKILL');
            }
          });
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          child.on('exit', (_code, signal) => {
            clearTimeout(timeout);
            if (killedRunId && signal === 'SIGKILL') {
              resolve(killedRunId);
            } else {
              reject(
                new Error(
                  `C8 child exited unexpectedly (${mode}): signal=${String(signal)} stdout=${stdout} stderr=${stderr}`,
                ),
              );
            }
          });
        });
      };

      // Crash Window 1: SIGKILL after side-effect counter=1 & X committed, before A commits done
      const deadRunId1 = await runChildUntilKill('kill_during_A_after_side_effect_and_commit');
      expect((await fs.readFile(counterPath, 'utf8')).trim()).toBe('1');

      const recoverBridge1 = new FakeBridge();
      const recoverApp1 = createOrcApp({
        dbPath,
        orcHome: dir,
        homeDir: dir,
        bridge: recoverBridge1,
        recoverOnStart: true,
      });
      openApps.push(recoverApp1);

      expect(recoverBridge1.calls).toHaveLength(0); // ZERO auto-replays!
      expect((await fs.readFile(counterPath, 'utf8')).trim()).toBe('1'); // side-effect NOT replayed!
      const wsAfter1 = recoverApp1.workSessions.getWorkSession(ws.id);
      expect(wsAfter1.status).toBe('paused');
      expect(wsAfter1.ownerPid).toBeUndefined();
      // Committed graph mutation X (A -> X -> B) survived crash intact
      const taskA1 = recoverApp1.store.getSessionTaskByKey('work_session', ws.id, 'A')!;
      const taskX1 = recoverApp1.store.getSessionTaskByKey('work_session', ws.id, 'X')!;
      const taskB1 = recoverApp1.store.getSessionTaskByKey('work_session', ws.id, 'B')!;
      expect(taskA1.status).toBe('pending');
      expect(taskX1.status).toBe('pending');
      expect(taskX1.dependsOn).toContain('A');
      expect(taskB1.dependsOn).toContain('X');

      // Old runId from dead process cannot be expanded while paused OR after resuming
      const vRecover1 = recoverApp1.sessionTasks.getGraphVersion('work_session', ws.id);
      await expect(
        recoverApp1.sessionTasks.dispatchWave(ws.id, {
          mode: 'continuous',
          runId: deadRunId1,
          taskKeys: ['A', 'X', 'B'],
          expectedGraphVersion: vRecover1,
        }),
      ).rejects.toBeInstanceOf(ContinuousDispatchError);

      // Resume session cleanly: old runId MUST still reject with RUN_CLOSED, then run Crash Window 2
      recoverApp1.workSessions.transitionWorkSession(ws.id, 'active', {
        reason: 'User resumed after crash',
        actor: 'user',
      });
      await expect(
        recoverApp1.sessionTasks.dispatchWave(ws.id, {
          mode: 'continuous',
          runId: deadRunId1,
          taskKeys: ['A', 'X', 'B'],
          expectedGraphVersion: vRecover1,
        }),
      ).rejects.toMatchObject({ code: 'RUN_CLOSED' });
      await recoverApp1.close();

      await runChildUntilKill('kill_during_X_after_A_done');
      expect((await fs.readFile(counterPath, 'utf8')).trim()).toBe('2');

      const recoverBridge2 = new FakeBridge();
      const recoverApp2 = createOrcApp({
        dbPath,
        orcHome: dir,
        homeDir: dir,
        bridge: recoverBridge2,
        recoverOnStart: true,
      });
      openApps.push(recoverApp2);

      expect(recoverBridge2.calls).toHaveLength(0);
      expect((await fs.readFile(counterPath, 'utf8')).trim()).toBe('2');
      expect(recoverApp2.workSessions.getWorkSession(ws.id).status).toBe('paused');
      expect(recoverApp2.store.getSessionTaskByKey('work_session', ws.id, 'A')!.status).toBe('done');
      expect(recoverApp2.store.getSessionTaskByKey('work_session', ws.id, 'X')!.status).toBe('pending');
      expect(recoverApp2.store.getSessionTaskByKey('work_session', ws.id, 'B')!.status).toBe('pending');
    },
    30_000,
  );
});

describe('R1: backward compatibility and kill-switch rollback (ORC_EXP_CONTINUOUS_DAG=0 / ORC_EXP_DYNAMIC_BACKFILL=0)', () => {
  it('preserves legacy single, batch, next_wave, and task_run(mode="all") semantics without requiring expectedGraphVersion', async () => {
    const dir = await makeIsolatedProbeDir('orc-r1-legacy-');
    const executed: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      executed.push(key);
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'R1 legacy modes',
      goal: 'Verify single, batch, next_wave, and task_run(all) remain backward compatible',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', roleId: 'explorer' },
      { key: 'C', title: 'Task C', objective: 'Read src/c.ts', dependsOn: ['A', 'B'], roleId: 'explorer' },
      { key: 'D', title: 'Task D', objective: 'Read src/d.ts', dependsOn: ['C'], roleId: 'explorer' },
    ]);

    // Legacy single
    const singleRun = await app.sessionTasks.dispatchWave(ws.id, { mode: 'single', taskRef: 'A' });
    await app.sessionTasks.waitForDispatch(ws.id, { runId: singleRun.runId, maxWaitMs: 5000 });
    expect(executed).toEqual(['A']);

    // Legacy batch (only B, does NOT auto-continue to C/D)
    const batchRun = await app.sessionTasks.dispatchWave(ws.id, { mode: 'batch', taskKeys: ['B'] });
    await app.sessionTasks.waitForDispatch(ws.id, { runId: batchRun.runId, maxWaitMs: 5000 });
    expect(executed).toEqual(['A', 'B']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'C')!.status).toBe('pending');

    // Legacy next_wave (only ready C, does NOT auto-continue to D)
    const waveRun = await app.sessionTasks.dispatchWave(ws.id, { mode: 'next_wave' });
    await app.sessionTasks.waitForDispatch(ws.id, { runId: waveRun.runId, maxWaitMs: 5000 });
    expect(executed).toEqual(['A', 'B', 'C']);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'D')!.status).toBe('pending');

    // Legacy task_run(mode="all") via plugin drains remaining D
    const ipc = createTestIpcServer(app, ws, dir);
    const baseUrl = await ipc.start();
    try {
      const runAll = await callIpcTool(baseUrl, ipc.token, ws.id, 'task_run', { mode: 'all' });
      expect(runAll.result.isError).toBe(false);
      expect(executed).toEqual(['A', 'B', 'C', 'D']);
    } finally {
      await ipc.close();
    }
  });

  it('rejects mode="continuous" with CONTINUOUS_DISABLED under ORC_EXP_CONTINUOUS_DAG=0 while preserving dynamic DAG atomic transactions and execution protection', async () => {
    const dir = await makeIsolatedProbeDir('orc-r1-killswitch-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge,
      env: { ...process.env, ORC_EXP_CONTINUOUS_DAG: '0' },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'R1 ORC_EXP_CONTINUOUS_DAG=0',
      goal: 'Kill switch disables continuous mode cleanly without breaking DAG safety',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      { key: 'B', title: 'Task B', objective: 'Read src/b.ts', dependsOn: ['A'], roleId: 'explorer' },
    ]);
    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);

    // Continuous dispatch rejected cleanly (never falls back to mode="all")
    await expect(
      app.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        taskKeys: ['A', 'B'],
        expectedGraphVersion: v0,
      }),
    ).rejects.toMatchObject({ code: 'CONTINUOUS_DISABLED' });
    expect(bridge.calls).toHaveLength(0);

    // Dynamic DAG atomic version checks and execution protection remain active!
    expect(() =>
      app.sessionTasks.insertDynamicTask(ws.id, {
        key: 'X',
        title: 'Stale insert',
        objective: 'Read src/x.ts',
        expectedGraphVersion: 'v-stale',
      }),
    ).toThrow(DynamicDagError);

    // Legacy next_wave still works when continuous is disabled
    const wave = await app.sessionTasks.dispatchWave(ws.id, { mode: 'next_wave' });
    await app.sessionTasks.waitForDispatch(ws.id, { runId: wave.runId, maxWaitMs: 5000 });
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'A')!.status).toBe('done');
    expect(() => app.sessionTasks.removeTask('work_session', ws.id, 'A')).toThrow(DynamicDagError);
  });

  it('rejects mode="continuous" under ORC_EXP_DYNAMIC_BACKFILL=0 while keeping legacy batch operational, and honors live process.env kill-switch', async () => {
    const dir = await makeIsolatedProbeDir('orc-r1-backfill-off-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const key = extractTaskKeyFromBrief(req.input);
      return { text: `## Summary\n${key} done.\n## Artifacts\n- src/${key.toLowerCase()}.ts` };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      homeDir: dir,
      bridge,
      env: { ...process.env, ORC_EXP_DYNAMIC_BACKFILL: '0' },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'R1 ORC_EXP_DYNAMIC_BACKFILL=0',
      goal: 'Disable continuous scheduling when dynamic backfill is turned off',
      cwd: dir,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
    ]);
    const v0 = app.sessionTasks.getGraphVersion('work_session', ws.id);

    await expect(
      app.sessionTasks.dispatchWave(ws.id, {
        mode: 'continuous',
        taskKeys: ['A'],
        expectedGraphVersion: v0,
      }),
    ).rejects.toMatchObject({ code: 'CONTINUOUS_DISABLED' });

    const batch = await app.sessionTasks.dispatchWave(ws.id, { mode: 'batch', taskKeys: ['A'] });
    await app.sessionTasks.waitForDispatch(ws.id, { runId: batch.runId, maxWaitMs: 5000 });
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'A')!.status).toBe('done');

    // Also verify live process.env inheritance (when runner itself sets ORC_EXP_CONTINUOUS_DAG=0)
    if (process.env['ORC_EXP_CONTINUOUS_DAG'] === '0') {
      const liveApp = createOrcApp({ dbPath: ':memory:', orcHome: dir, homeDir: dir, bridge });
      openApps.push(liveApp);
      seedProviders(liveApp);
      const liveWs = liveApp.workSessions.createWorkSession({
        title: 'R1 live env check',
        goal: 'Honor outer process.env ORC_EXP_CONTINUOUS_DAG=0',
        cwd: dir,
      });
      liveApp.sessionTasks.setTree('work_session', liveWs.id, [
        { key: 'A', title: 'Task A', objective: 'Read src/a.ts', roleId: 'explorer' },
      ]);
      const lv0 = liveApp.sessionTasks.getGraphVersion('work_session', liveWs.id);
      await expect(
        liveApp.sessionTasks.dispatchWave(liveWs.id, {
          mode: 'continuous',
          taskKeys: ['A'],
          expectedGraphVersion: lv0,
        }),
      ).rejects.toMatchObject({ code: 'CONTINUOUS_DISABLED' });
    }
  });
});
