import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessEvent } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type { TaskOutputResult } from '../src/app/session-task-service.js';
import type {
  CompactTaskWaitResult,
  TaskDispatchResult,
  TaskWaitResult,
} from '../src/app/task-dispatch-manager.js';
import {
  normalizeTaskPermissionDenialReason,
  normalizeTaskPermissionDenials,
} from '../src/domain/permission-policy.js';
import { sanitizeWorkSessionForSync } from '../src/domain/sync.js';
import type { SessionTask, WorkSession } from '../src/domain/types.js';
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

class DenialEventBridge extends FakeBridge {
  constructor(
    private readonly scripted: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{
      readonly text: string;
      readonly stopReason?: 'completed' | 'cancelled' | 'error';
      readonly events?: readonly HarnessEvent[];
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.scripted(request, idx);
    if (request.onEvent) {
      for (const ev of out.events ?? []) {
        await request.onEvent(ev);
      }
      await request.onEvent({
        type: 'text.delta',
        runId: `run_s231_${idx}`,
        sequence: (out.events?.length ?? 0) + 1,
        timestamp: new Date().toISOString(),
        text: out.text,
      });
    }
    return {
      result: {
        runId: `run_s231_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: out.stopReason ?? 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: {
          turns: 1,
          toolCalls: out.events?.length ?? 0,
          inputTokens: 16,
          outputTokens: 16,
          totalTokens: 32,
        },
      },
      warnings: [],
    };
  }
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s231',
    defaultModel: 'model-v1',
    models: ['model-v1'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('explorer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
}

function getSessionTaskTools(app: OrcApp, ws: WorkSession): Map<string, RegisteredPluginTool> {
  const domain = app.domains.getActive();
  const ctx: AgentPluginContext = {
    mode: 'work_session',
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
  };
  return new Map(
    createSessionTasksPlugin(app.sessionTasks, app.workSessions)
      .createTools(ctx)
      .map((tool) => [tool.name, tool]),
  );
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-231 Issue #8: structured permissionDenials on Layer 3 tasks', () => {
  it('normalizes denial reasons, redacts sensitive commands, and deduplicates records', () => {
    expect(normalizeTaskPermissionDenialReason('user_denied')).toBe('user_denied');
    expect(normalizeTaskPermissionDenialReason('user_denied_by_operator')).toBe('user_denied');
    expect(normalizeTaskPermissionDenialReason('approval_wait_timeout')).toBe('user_denied');
    expect(normalizeTaskPermissionDenialReason('Denied by user')).toBe('user_denied');
    expect(normalizeTaskPermissionDenialReason('non_interactive_ask_denied')).toBe(
      'non_interactive',
    );
    expect(normalizeTaskPermissionDenialReason('readonly_shell_denied')).toBe('policy_denied');
    expect(normalizeTaskPermissionDenialReason('dangerous_command_blocked')).toBe('policy_denied');
    expect(normalizeTaskPermissionDenialReason(undefined)).toBe('policy_denied');

    expect(normalizeTaskPermissionDenials(undefined)).toBeUndefined();
    expect(normalizeTaskPermissionDenials([])).toBeUndefined();

    const normalized = normalizeTaskPermissionDenials([
      {
        requestId: 'req-1',
        toolName: 'run_command',
        commandSummary: 'curl -H "Authorization: Bearer supersecret99999" https://api.example.com',
        reason: 'user_denied_by_operator',
      },
      // Duplicate by requestId
      {
        requestId: 'req-1',
        toolName: 'run_command',
        commandSummary: 'curl https://api.example.com',
        reason: 'user_denied_by_operator',
      },
      {
        requestId: 'req-2',
        toolName: 'run_command',
        title: 'git log --oneline',
        reason: 'readonly_shell_denied',
      },
      {
        requestId: 'req-3',
        toolName: 'bash',
        commandSummary: 'env --token=abcd1234xyz npm run deploy',
        reason: 'non_interactive_ask_denied',
      },
    ]);

    expect(normalized).toHaveLength(3);
    expect(normalized![0]).toEqual({
      tool: 'run_command',
      command: expect.stringContaining('Bearer [REDACTED]'),
      reason: 'user_denied',
      rawReason: 'user_denied_by_operator',
      requestId: 'req-1',
    });
    expect(normalized![0]!.command).not.toContain('supersecret99999');

    expect(normalized![1]).toEqual({
      tool: 'run_command',
      command: 'git log --oneline',
      reason: 'policy_denied',
      rawReason: 'readonly_shell_denied',
      requestId: 'req-2',
    });

    expect(normalized![2]).toEqual({
      tool: 'bash',
      command: expect.stringContaining('[REDACTED]'),
      reason: 'non_interactive',
      rawReason: 'non_interactive_ask_denied',
      requestId: 'req-3',
    });
    expect(normalized![2]!.command).not.toContain('abcd1234xyz');
  });

  it('persists and clears permissionDenials via SQLite migration v26', async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(26);
    const home = await makeTempDir('orc-s231-store-');
    const store = new SqliteStore(path.join(home, 'orc.db'));
    try {
      const domain =
        store.listDomains()[0] ?? store.createDomain({ slug: 'default', name: 'Default' });
      const ws = store.createWorkSession({
        domainId: domain.id,
        title: 'Denial persistence test',
        goal: 'Verify permissionDenials column round-trip',
        cwd: home,
      });
      const created = store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'T1',
        title: 'Test task',
        attempts: 1,
      });
      expect(created.permissionDenials).toBeUndefined();
      expect('permissionDenials' in created).toBe(false);

      const sampleDenials = [
        {
          tool: 'run_command',
          command: 'curl -H "Authorization: Bearer [REDACTED]" https://example.com',
          reason: 'user_denied' as const,
          rawReason: 'approval_wait_timeout',
          requestId: 'req-timeout-1',
        },
      ];
      const committed = store.commitTaskAttemptTerminalInTx({
        workSessionId: ws.id,
        taskId: created.id,
        expectedAttempt: 1,
        nextStatus: 'failed',
        error: 'denied',
        permissionDenials: sampleDenials,
      });
      expect(committed.permissionDenials).toEqual(sampleDenials);

      const reloaded = store.getSessionTaskById(created.id)!;
      expect(reloaded.permissionDenials).toEqual(sampleDenials);

      const cleared = store.commitTaskAttemptTerminalInTx({
        workSessionId: ws.id,
        taskId: created.id,
        expectedAttempt: 1,
        nextStatus: 'done',
        error: null,
        permissionDenials: [],
      });
      expect(cleared.permissionDenials).toBeUndefined();
      expect('permissionDenials' in cleared).toBe(false);
    } finally {
      store.close();
    }
  });

  it('persists permissionDenials on failed task and exposes them in task_wait / task_list / task_get_output, then clears on clean retry', async () => {
    const home = await makeTempDir('orc-s231-fail-');
    const cwd = await makeTempDir('orc-s231-fail-cwd-');
    let attempt = 0;

    const bridge = new DenialEventBridge(async () => {
      attempt += 1;
      if (attempt === 1) {
        const now = new Date().toISOString();
        return {
          text: 'Attempted command but user denied approval.',
          events: [
            {
              type: 'permission.requested',
              runId: 'run_s231_0',
              sequence: 1,
              timestamp: now,
              request: {
                requestId: 'perm-fail-1',
                toolName: 'run_command',
                toolKind: 'execute',
                title: 'Run curl',
                input: {
                  CommandLine:
                    'curl -H "Authorization: Bearer secret-token-value-123" https://api.example.com/data',
                },
                options: [],
              },
            },
            {
              type: 'permission.resolved',
              runId: 'run_s231_0',
              sequence: 2,
              timestamp: now,
              requestId: 'perm-fail-1',
              decision: {
                outcome: 'deny',
                reason: 'user_denied_by_operator',
              },
            },
          ],
        };
      }
      return {
        text: '## Summary\nCompleted cleanly on retry without denials.\n\n## Artifacts\n- none',
      };
    });

    const app = createOrcApp({ homeDir: home, bridge });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Issue 8 failed & retry test',
      goal: 'Verify permissionDenials persisted on failed task and cleared on retry',
      cwd,
      useWorktree: false,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'F1', title: 'Fetch data', roleId: 'fixer', objective: 'Run command' },
    ]);

    const tools = getSessionTaskTools(app, ws);
    const dispatchRes = await tools.get('task_dispatch')!.execute({
      mode: 'single',
      taskRef: 'F1',
    });
    expect(dispatchRes.isError, dispatchRes.content).toBe(false);
    const dispatched = JSON.parse(dispatchRes.content) as TaskDispatchResult;

    // 1) Full task_wait
    const waitFullRes = await tools.get('task_wait')!.execute({
      runId: dispatched.runId,
      detail: 'full',
      maxWaitMs: 10_000,
    });
    expect(waitFullRes.isError).toBe(false);
    const waitFull = JSON.parse(waitFullRes.content) as TaskWaitResult;
    expect(waitFull.failedKeys).toEqual(['F1']);
    const execItem = waitFull.waveResult?.executed.find((item) => item.key === 'F1');
    expect(execItem?.permissionDenials).toHaveLength(1);
    expect(execItem?.permissionDenials?.[0]).toEqual({
      tool: 'run_command',
      command: expect.stringContaining('Bearer [REDACTED]'),
      reason: 'user_denied',
      rawReason: 'user_denied_by_operator',
      requestId: 'perm-fail-1',
    });
    expect(execItem?.permissionDenials?.[0]?.command).not.toContain('secret-token-value-123');

    // 2) Compact task_wait
    const waitCompactRes = await tools.get('task_wait')!.execute({
      runId: dispatched.runId,
      detail: 'compact',
      maxWaitMs: 10_000,
    });
    expect(waitCompactRes.isError).toBe(false);
    const waitCompact = JSON.parse(waitCompactRes.content) as CompactTaskWaitResult;
    expect(waitCompact.hasPermissionDenial).toBe(true);
    expect(waitCompact.completed[0]?.permissionDenials).toEqual(execItem?.permissionDenials);

    // 3) task_list (detail, summary, full)
    const listDetailRes = await tools.get('task_list')!.execute({ taskRef: 'F1' });
    const listDetail = JSON.parse(listDetailRes.content) as { task: SessionTask };
    expect(listDetail.task.permissionDenials).toEqual(execItem?.permissionDenials);

    const listSummaryRes = await tools.get('task_list')!.execute({ view: 'summary' });
    const listSummary = JSON.parse(listSummaryRes.content) as {
      tasks: Array<Record<string, unknown>>;
    };
    expect(listSummary.tasks[0]?.['permissionDenials']).toEqual(execItem?.permissionDenials);

    const listFullRes = await tools.get('task_list')!.execute({ view: 'full' });
    const listFull = JSON.parse(listFullRes.content) as { tasks: SessionTask[] };
    expect(listFull.tasks[0]?.permissionDenials).toEqual(execItem?.permissionDenials);

    // 4) task_get_output
    const outRes = await tools.get('task_get_output')!.execute({ taskRef: 'F1' });
    const taskOut = JSON.parse(outRes.content) as TaskOutputResult;
    expect(taskOut.permissionDenials).toEqual(execItem?.permissionDenials);

    // 5) Retry succeeds without denials -> clears permissionDenials and omits field everywhere
    // First confirm plugin task_retry still blocks automatic replay of side-effecting denials.
    const blockedRetry = await tools.get('task_retry')!.execute(
      { taskRef: 'F1' },
      { signal: new AbortController().signal },
    );
    expect(blockedRetry.isError).toBe(true);

    // Explicit user opt-in retry completes cleanly without denials.
    const retried = await app.sessionTasks.retryTask(ws.id, 'F1', {
      permissionMode: 'auto',
      allowSideEffectReplay: true,
    });
    expect(retried.task.status).toBe('done');
    expect(retried.task.permissionDenials).toBeUndefined();
    expect('permissionDenials' in retried.task).toBe(false);

    const listDetailAfter = JSON.parse(
      (await tools.get('task_list')!.execute({ taskRef: 'F1' })).content,
    ) as { task: Record<string, unknown> };
    expect(listDetailAfter.task['status']).toBe('done');
    expect('permissionDenials' in listDetailAfter.task).toBe(false);

    const listSummaryAfter = JSON.parse(
      (await tools.get('task_list')!.execute({ view: 'summary' })).content,
    ) as { tasks: Array<Record<string, unknown>> };
    expect('permissionDenials' in listSummaryAfter.tasks[0]!).toBe(false);

    const listFullAfter = JSON.parse(
      (await tools.get('task_list')!.execute({ view: 'full' })).content,
    ) as { tasks: Array<Record<string, unknown>> };
    expect('permissionDenials' in listFullAfter.tasks[0]!).toBe(false);

    const outAfter = JSON.parse(
      (await tools.get('task_get_output')!.execute({ taskRef: 'F1' })).content,
    ) as Record<string, unknown>;
    expect('permissionDenials' in outAfter).toBe(false);
  });

  it('retains permissionDenials on read-only exempt done tasks without marking permission_denied failure', async () => {
    const home = await makeTempDir('orc-s231-ro-');
    const cwd = await makeTempDir('orc-s231-ro-cwd-');
    const bridge = new DenialEventBridge(async () => {
      const now = new Date().toISOString();
      return {
        text: '## Summary\nCompleted read-only inspection using alternative file reads.\n\n## Findings\n- Verified config structure.\n\n## Artifacts\n- none',
        events: [
          {
            type: 'permission.requested',
            runId: 'run_s231_ro',
            sequence: 1,
            timestamp: now,
            request: {
              requestId: 'perm-ro-1',
              toolName: 'run_command',
              toolKind: 'execute',
              title: 'List directory with custom wrapper',
              input: { CommandLine: 'custom-readonly-scan --target src' },
              options: [],
            },
          },
          {
            type: 'permission.resolved',
            runId: 'run_s231_ro',
            sequence: 2,
            timestamp: now,
            requestId: 'perm-ro-1',
            decision: {
              outcome: 'deny',
              reason: 'readonly_shell_denied',
            },
          },
        ],
      };
    });

    const app = createOrcApp({ homeDir: home, bridge });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Issue 8 read-only exempt done test',
      goal: 'Verify permissionDenials retained on read-only exempt done task',
      cwd,
      useWorktree: false,
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'E1', title: 'Inspect repo', roleId: 'explorer', objective: 'Read-only analysis' },
    ]);

    const tools = getSessionTaskTools(app, ws);
    const dispatchRes = await tools.get('task_dispatch')!.execute({
      mode: 'single',
      taskRef: 'E1',
    });
    expect(dispatchRes.isError, dispatchRes.content).toBe(false);
    const dispatched = JSON.parse(dispatchRes.content) as TaskDispatchResult;

    const waitFull = JSON.parse(
      (
        await tools.get('task_wait')!.execute({
          runId: dispatched.runId,
          detail: 'full',
          maxWaitMs: 10_000,
        })
      ).content,
    ) as TaskWaitResult;
    expect(waitFull.completedKeys).toEqual(['E1']);
    expect(waitFull.failedKeys).toEqual([]);
    const execItem = waitFull.waveResult?.executed.find((item) => item.key === 'E1');
    expect(execItem?.status).toBe('done');
    expect(execItem?.permissionDenials).toEqual([
      {
        tool: 'run_command',
        command: 'custom-readonly-scan --target src',
        reason: 'policy_denied',
        rawReason: 'readonly_shell_denied',
        requestId: 'perm-ro-1',
      },
    ]);

    const waitCompact = JSON.parse(
      (
        await tools.get('task_wait')!.execute({
          runId: dispatched.runId,
          detail: 'compact',
          maxWaitMs: 10_000,
        })
      ).content,
    ) as CompactTaskWaitResult;
    expect(waitCompact.hasPermissionDenial).toBeUndefined();
    expect(waitCompact.nextAction).not.toBe('report_permission_denial_no_replay');
    expect(waitCompact.completed[0]?.permissionDenials).toEqual(execItem?.permissionDenials);

    const listDetail = JSON.parse(
      (await tools.get('task_list')!.execute({ taskRef: 'E1' })).content,
    ) as { task: SessionTask };
    expect(listDetail.task.status).toBe('done');
    expect(listDetail.task.permissionDenials).toEqual(execItem?.permissionDenials);

    const listSummary = JSON.parse(
      (await tools.get('task_list')!.execute({ view: 'summary' })).content,
    ) as { tasks: Array<Record<string, unknown>> };
    expect(listSummary.tasks[0]?.['permissionDenials']).toEqual(execItem?.permissionDenials);

    const out = JSON.parse(
      (await tools.get('task_get_output')!.execute({ taskRef: 'E1' })).content,
    ) as TaskOutputResult;
    expect(out.status).toBe('done');
    expect(out.permissionDenials).toEqual(execItem?.permissionDenials);
  });

  it('F-4: classifies interactive ask-mode denial as user_denied and blocks read-only task (with and without permission.resolved)', async () => {
    // Subcase A: onAskPermission returns 'deny' followed by permission.resolved('user_denied_by_operator').
    const homeA = await makeTempDir('orc-s231-f4a-');
    const cwdA = await makeTempDir('orc-s231-f4a-cwd-');
    const bridgeA = new DenialEventBridge(async (req) => {
      const now = new Date().toISOString();
      const permReq = {
        requestId: 'perm-f4-a',
        toolName: 'run_command',
        toolKind: 'execute' as const,
        title: 'Run shell inspection',
        input: { CommandLine: 'git status' },
        options: [],
      };
      if (req.onEvent) {
        await req.onEvent({
          type: 'permission.requested',
          runId: 'run_s231_f4a',
          sequence: 1,
          timestamp: now,
          request: permReq,
        });
      }
      const answer = req.onAskPermission
        ? await req.onAskPermission(permReq, 'execute')
        : 'deny';
      expect(answer).toBe('deny');
      if (req.onEvent) {
        await req.onEvent({
          type: 'permission.resolved',
          runId: 'run_s231_f4a',
          sequence: 2,
          timestamp: now,
          requestId: 'perm-f4-a',
          decision: {
            outcome: 'deny',
            reason: 'user_denied_by_operator',
          },
        });
      }
      return {
        text: '## Summary\nTried to inspect git status.\n\n## Findings\n- Blocked by user.\n\n## Artifacts\n- none',
      };
    });

    const appA = createOrcApp({ homeDir: homeA, bridge: bridgeA });
    openApps.push(appA);
    seedProvidersAndRoles(appA);

    const wsA = appA.workSessions.createWorkSession({
      title: 'F-4 ask mode user denial with resolved event',
      goal: 'Verify permission.resolved updates ask denial and blocks read-only task',
      cwd: cwdA,
      useWorktree: false,
      permissionMode: 'ask',
    });
    appA.sessionTasks.setTree('work_session', wsA.id, [
      { key: 'E1', title: 'Inspect repo', roleId: 'explorer', objective: 'Read-only analysis' },
    ]);

    await expect(
      appA.sessionTasks.runTask(wsA.id, 'E1', {
        permissionMode: 'ask',
        callbacks: { onAskPermission: async () => 'deny' },
      }),
    ).rejects.toThrow(/permission_denied/);

    const taskE1 = appA.store
      .listSessionTasks('work_session', wsA.id)
      .find((t) => t.key === 'E1')!;
    expect(taskE1.status).toBe('failed');
    expect(taskE1.permissionDenials).toEqual([
      {
        tool: 'run_command',
        command: 'git status',
        reason: 'user_denied',
        rawReason: 'user_denied_by_operator',
        requestId: 'perm-f4-a',
      },
    ]);

    // Subcase B: onAskPermission returns 'deny' without emitting permission.resolved (direct mock).
    const homeB = await makeTempDir('orc-s231-f4b-');
    const cwdB = await makeTempDir('orc-s231-f4b-cwd-');
    const bridgeB = new DenialEventBridge(async (req) => {
      const permReq = {
        requestId: 'perm-f4-b',
        toolName: 'run_command',
        toolKind: 'execute' as const,
        title: 'Run shell check',
        input: { CommandLine: 'ls -la' },
        options: [],
      };
      const answer = req.onAskPermission
        ? await req.onAskPermission(permReq, 'execute')
        : 'deny';
      expect(answer).toBe('deny');
      return {
        text: '## Summary\nFinished fallback read.\n\n## Findings\n- Done.\n\n## Artifacts\n- none',
      };
    });

    const appB = createOrcApp({ homeDir: homeB, bridge: bridgeB });
    openApps.push(appB);
    seedProvidersAndRoles(appB);

    const wsB = appB.workSessions.createWorkSession({
      title: 'F-4 ask mode user denial without resolved event',
      goal: 'Verify ask prompt denial uses user_denied instead of prompt hint',
      cwd: cwdB,
      useWorktree: false,
      permissionMode: 'ask',
    });
    appB.sessionTasks.setTree('work_session', wsB.id, [
      { key: 'E1', title: 'Inspect repo', roleId: 'explorer', objective: 'Read-only analysis' },
    ]);

    await expect(
      appB.sessionTasks.runTask(wsB.id, 'E1', {
        permissionMode: 'ask',
        callbacks: { onAskPermission: async () => 'deny' },
      }),
    ).rejects.toThrow(/permission_denied/);

    const taskB = appB.store
      .listSessionTasks('work_session', wsB.id)
      .find((t) => t.key === 'E1')!;
    expect(taskB.status).toBe('failed');
    expect(taskB.permissionDenials).toEqual([
      {
        tool: 'run_command',
        command: 'ls -la',
        reason: 'user_denied',
        rawReason: 'user_denied',
        requestId: 'perm-f4-b',
      },
    ]);
  });

  it('F-5: exports permissionDenials in sanitizeWorkSessionForSync and clears them on reset/complete/recovery paths', async () => {
    const home = await makeTempDir('orc-s231-f5-');
    const cwd = await makeTempDir('orc-s231-f5-cwd-');
    const app = createOrcApp({ homeDir: home, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'F-5 sync & reset clearing test',
      goal: 'Verify permissionDenials sync export and reset/complete clearing',
      cwd,
      useWorktree: false,
    });
    const sampleDenial = {
      tool: 'run_command',
      command: 'curl https://example.com',
      reason: 'user_denied' as const,
      rawReason: 'user_denied',
      requestId: 'perm-f5-1',
    };

    app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'T_DENIED', title: 'With denial', roleId: 'fixer', objective: 'Check sync' },
      { key: 'T_CLEAN', title: 'Clean task', roleId: 'fixer', objective: 'Check omission' },
      { key: 'T_RESET', title: 'Reset via resume', roleId: 'fixer', objective: 'Check resume reset' },
      { key: 'T_UPSERT', title: 'Reset via upsert', roleId: 'fixer', objective: 'Check upsert reset' },
      { key: 'T_TREE', title: 'Reset via setTree', roleId: 'fixer', objective: 'Check setTree reset' },
      { key: 'T_DONE', title: 'Complete task', roleId: 'fixer', objective: 'Check completeTask' },
    ]);

    const getTaskByKey = (wsId: string, key: string): SessionTask =>
      app.store.listSessionTasks('work_session', wsId).find((t) => t.key === key)!;

    const tDenied = getTaskByKey(ws.id, 'T_DENIED');
    const tReset = getTaskByKey(ws.id, 'T_RESET');
    const tUpsert = getTaskByKey(ws.id, 'T_UPSERT');
    const tTree = getTaskByKey(ws.id, 'T_TREE');
    const tDone = getTaskByKey(ws.id, 'T_DONE');

    app.store.updateSessionTask(tDenied.id, {
      status: 'failed',
      error: 'denied',
      permissionDenials: [sampleDenial],
    });
    app.store.updateSessionTask(tReset.id, {
      status: 'failed',
      error: 'denied',
      permissionDenials: [sampleDenial],
    });
    app.store.updateSessionTask(tUpsert.id, {
      status: 'failed',
      error: 'denied',
      permissionDenials: [sampleDenial],
    });
    app.store.updateSessionTask(tTree.id, {
      status: 'failed',
      error: 'denied',
      permissionDenials: [sampleDenial],
    });
    app.store.updateSessionTask(tDone.id, {
      status: 'failed',
      error: 'denied',
      permissionDenials: [sampleDenial],
    });

    // 1) sanitizeWorkSessionForSync preserves non-empty permissionDenials and omits empty ones
    const snap = app.store.exportWorkSessionSyncSnapshot(ws.id, {
      originDeviceId: 'dev_f5',
      originDeviceName: 'f5-host',
    })!;
    const sanitized = sanitizeWorkSessionForSync(snap);
    const syncDenied = sanitized.payload.tasks.find((t) => t.key === 'T_DENIED')!;
    const syncClean = sanitized.payload.tasks.find((t) => t.key === 'T_CLEAN')!;
    expect(syncDenied.permissionDenials).toEqual([sampleDenial]);
    expect('permissionDenials' in syncClean).toBe(false);

    // 2) resetTasksForUserResume clears stale permissionDenials
    app.sessionTasks.resetTasksForUserResume(ws.id, { allowSideEffectReplay: true });
    const afterResume = getTaskByKey(ws.id, 'T_RESET');
    expect(afterResume.status).toBe('pending');
    expect(afterResume.permissionDenials).toBeUndefined();
    expect('permissionDenials' in afterResume).toBe(false);

    // 3) upsertTask resetting to pending clears stale permissionDenials
    const afterUpsert = app.sessionTasks.upsertTask('work_session', ws.id, {
      id: tUpsert.id,
      status: 'pending',
    });
    expect(afterUpsert.status).toBe('pending');
    expect(afterUpsert.permissionDenials).toBeUndefined();
    expect('permissionDenials' in afterUpsert).toBe(false);

    // 4) setTree resetting non-protected task to pending clears stale permissionDenials
    app.store.updateSessionTask(tTree.id, {
      status: 'pending',
      error: 'stale',
      permissionDenials: [sampleDenial],
    });
    app.sessionTasks.setTree('work_session', ws.id, [
      { id: tDenied.id, key: 'T_DENIED', title: 'With denial', roleId: 'fixer', status: 'failed' },
      { id: getTaskByKey(ws.id, 'T_CLEAN').id, key: 'T_CLEAN', title: 'Clean task', roleId: 'fixer', status: 'pending' },
      { id: tReset.id, key: 'T_RESET', title: 'Reset via resume', roleId: 'fixer', status: 'pending' },
      { id: tUpsert.id, key: 'T_UPSERT', title: 'Reset via upsert', roleId: 'fixer', status: 'pending' },
      { id: tTree.id, key: 'T_TREE', title: 'Reset via setTree', roleId: 'fixer', status: 'pending' },
      { id: tDone.id, key: 'T_DONE', title: 'Complete task', roleId: 'fixer', status: 'failed' },
    ]);
    const afterTree = getTaskByKey(ws.id, 'T_TREE');
    expect(afterTree.status).toBe('pending');
    expect(afterTree.error).toBeUndefined();
    expect(afterTree.permissionDenials).toBeUndefined();
    expect('permissionDenials' in afterTree).toBe(false);

    // 5) completeTask clears stale permissionDenials on a pending task
    app.store.updateSessionTask(tDone.id, {
      status: 'pending',
      error: 'stale',
      permissionDenials: [sampleDenial],
    });
    const afterComplete = app.sessionTasks.completeTask(ws.id, 'T_DONE', 'Manually completed');
    expect(afterComplete.status).toBe('done');
    expect(afterComplete.permissionDenials).toBeUndefined();
    expect('permissionDenials' in afterComplete).toBe(false);

    // 6) recoverStaleRuns clears stale permissionDenials on actively executing tasks
    const wsRecover = app.workSessions.createWorkSession({
      title: 'F-5 startup recovery test',
      goal: 'Verify recoverStaleRuns clears permissionDenials',
      cwd,
      useWorktree: false,
    });
    app.sessionTasks.setTree('work_session', wsRecover.id, [
      { key: 'T_REC', title: 'Interrupted task', roleId: 'fixer', objective: 'Crash recovery' },
    ]);
    const tRec = getTaskByKey(wsRecover.id, 'T_REC');
    app.store.updateSessionTask(tRec.id, {
      status: 'in_progress',
      error: 'stale',
      permissionDenials: [sampleDenial],
    });
    // Mark lease as owned by a dead foreign process so recoverStaleRuns reclaims it.
    app.store.acquireWorkSessionLease(wsRecover.id, 999_999_999, 'foreign-dead-token');
    app.recoverStaleRuns();
    const afterRecover = getTaskByKey(wsRecover.id, 'T_REC');
    expect(afterRecover.status).toBe('pending');
    expect(afterRecover.error).toBeUndefined();
    expect(afterRecover.permissionDenials).toBeUndefined();
    expect('permissionDenials' in afterRecover).toBe(false);
  });
});
