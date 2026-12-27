import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessEvent, HarnessRunResult } from 'harnix';
import {
  buildPermissionHandler,
  type AgentExecutionPort,
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openServers: OrcIpcServer[] = [];

function makeTempDir(prefix = 'orc-s56-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@orc.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'orc-test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'original content\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

class FakeBridge implements AgentExecutionPort {
  readonly calls: ExecuteAgentRequest[] = [];
  constructor(
    private readonly handler: (req: ExecuteAgentRequest) => Promise<ExecuteAgentResponse>,
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    this.calls.push(request);
    return this.handler(request);
  }

  async probeHarness() {
    return { kind: 'native' as const, ok: true, message: 'ok' };
  }

  async discoverLocalAgents() {
    return [];
  }

  async listAcpAgentModels() {
    return undefined;
  }

  async closeSession() {}
  async closeAll() {}
}

function makeOkResponse(text: string): ExecuteAgentResponse {
  const result: HarnessRunResult = {
    text,
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, turns: 1 },
  };
  return { result, warnings: [] };
}

function createTestApp(bridge: AgentExecutionPort, cwd: string): OrcApp {
  const orcHome = makeTempDir('orc-s56-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge,
    handoffDistillTimeoutMs: 50,
    env: {},
  });
  app.agents.addProvider({
    id: 'fake-openai',
    kind: 'openai-compatible',
    name: 'Fake OpenAI',
    baseUrl: 'https://fake.local/v1',
    defaultModel: 'gpt-test',
    models: ['gpt-test'],
    enabled: true,
    apiKey: 'sk-test-fake',
  });
  app.agents.useProvider('fake-openai');
  app.agents.setDefaultHarnessKind('native');
  app.domains.update('personal', { defaultCwd: cwd });
  openApps.push(app);
  return app;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S56 Slice 2 — Main Anti-Blocking Guard, WorkSessionRunner, SessionTasks & ACP IPC', () => {
  it('intercepts workspace writes in Main (even in auto mode), leaves main checkout untouched, and offloads into a worktree-backed WorkSession', async () => {
    const repoDir = makeTempDir('orc-s56-git-');
    initGitRepo(repoDir);

    let offloadedWorkSessionCwd = '';
    const bridge = new FakeBridge(async (req) => {
      if (req.mainReadonlyGuard) {
        // Simulate Main agent attempting to edit README.md under permissionMode: 'auto'
        const permHandler = buildPermissionHandler({
          mode: 'auto',
          mainReadonlyGuard: req.mainReadonlyGuard,
          ...(req.toolTierResolver ? { toolTierResolver: req.toolTierResolver } : {}),
        });
        const decision = await permHandler(
          { toolName: 'edit_file', toolKind: 'edit', input: { path: 'README.md' } },
          req.signal ?? new AbortController().signal,
        );
        expect(decision.outcome).toBe('deny');
        expect(decision.reason).toBe('main_session_offload_triggered');
        // Never writes to disk because denied pre-execution; signal should already be aborted
        expect(req.signal?.aborted).toBe(true);
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      // This is the offloaded background WorkSession running with full reasoningEffort!
      offloadedWorkSessionCwd = req.cwd;
      expect(req.reasoningEffort).toBe('high');
      return makeOkResponse('Fixed README inside isolated worktree.');
    });

    const app = createTestApp(bridge, repoDir);
    app.updateUiPreferences({
      permissionMode: 'auto',
      reasoningEffort: 'high',
      mainReasoningEffort: 'low',
      useWorktree: true,
    });

    const handle = app.mainRunner.dispatchTurn({
      domainSlug: 'personal',
      cwd: repoDir,
      input: 'Update README.md with architecture notes',
      permissionMode: 'auto',
    });

    const mainResult = await handle.promise;
    expect(mainResult.outcome).toBe('offloaded');
    expect(mainResult.offloadReason).toBe('workspace_write_attempt');
    expect(mainResult.offloadedWorkSession).toBeDefined();
    expect(mainResult.offloadedWorkSession?.code).toBe('S-1');

    // Wait for background WorkSession to complete
    await app.workSessionRunner.waitForSessions([mainResult.offloadedWorkSession!.id]);

    // Main checkout MUST be completely untouched
    expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).toBe('original content\n');
    // Offloaded WorkSession MUST have provisioned a linked Git worktree
    const freshWs = app.workSessions.getWorkSession(mainResult.offloadedWorkSession!.id);
    expect(freshWs.worktree?.status).toBe('active');
    expect(freshWs.worktree?.branch).toMatch(/^session\/s-1-/);
    expect(path.resolve(offloadedWorkSessionCwd)).toBe(path.resolve(freshWs.worktree!.worktreeCwd));
    // Persistent handoff created & surfaced via NotificationService
    expect(app.notifications.getPendingCount('personal')).toBe(1);
    expect(app.notifications.listAllPending({ domainSlug: 'personal' })[0]?.sessionCode).toBe('S-1');
  });

  it('triggers readonly step budget fuse (> 5 readonly steps) without creating an unnecessary worktree', async () => {
    const repoDir = makeTempDir('orc-s56-steps-');
    initGitRepo(repoDir);

    const bridge = new FakeBridge(async (req) => {
      if (req.mainReadonlyGuard) {
        expect(req.reasoningEffort).toBe('low');
        for (let i = 1; i <= 6; i += 1) {
          const ev: HarnessEvent = {
            type: 'tool.started',
            runId: 'r1',
            sessionId: req.sessionId,
            timestamp: new Date().toISOString(),
            toolCallId: `tc_${i}`,
            toolName: 'read_file',
            title: `file_${i}.ts`,
          };
          await req.onEvent?.(ev);
          if (req.signal?.aborted) {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          }
        }
        return makeOkResponse('should have offloaded');
      }
      return makeOkResponse('Deep readonly audit finished in background.');
    });

    const app = createTestApp(bridge, repoDir);
    app.updateUiPreferences({ mainOffloadMaxReadonlySteps: 5, useWorktree: true });

    const res = await app.mainRunner.dispatchTurn({
      domainSlug: 'personal',
      cwd: repoDir,
      input: 'Audit every file in the codebase',
    }).promise;

    expect(res.outcome).toBe('offloaded');
    expect(res.offloadReason).toBe('readonly_step_budget');
    await app.workSessionRunner.waitForSessions([res.offloadedWorkSession!.id]);

    const ws = app.workSessions.getWorkSession(res.offloadedWorkSession!.id);
    expect(ws.worktree).toBeUndefined();
  });

  it('never kills an active streaming text answer when elapsed crosses time budget, yet DOES offload stalled readonly tool loop', async () => {
    const repoDir = makeTempDir('orc-s56-time-');

    // Part A: Agent streams >= 80 chars of real text after 1 readonly call -> MUST NOT offload even past time budget
    const streamingBridge = new FakeBridge(async (req) => {
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'r1',
        sessionId: req.sessionId,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_1',
        toolName: 'read_file',
      });
      await req.onEvent?.({
        type: 'text.delta',
        runId: 'r1',
        sessionId: req.sessionId,
        timestamp: new Date().toISOString(),
        text: 'This is a real substantive answer already streaming to the user with well over eighty characters of content.',
      });
      await new Promise((r) => setTimeout(r, 90));
      expect(req.signal?.aborted).toBe(false);
      return makeOkResponse('Full answer streamed cleanly.');
    });

    const appA = createTestApp(streamingBridge, repoDir);
    const resA = await appA.mainRunner.dispatchTurn({
      domainSlug: 'personal',
      cwd: repoDir,
      input: 'Explain the routing layer',
      offloadElapsedMsOverride: 40,
    }).promise;
    expect(resA.outcome).toBe('completed');
    expect(resA.offloadedWorkSession).toBeUndefined();
    expect(appA.workSessions.listWorkSessions('personal')).toHaveLength(0);

    // Part B: Agent starts a readonly tool and stays silent (< 80 text chars) past budget -> MUST offload
    const stalledBridge = new FakeBridge(async (req) => {
      if (req.mainReadonlyGuard) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r2',
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_slow',
          toolName: 'grep_search',
        });
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        });
      }
      return makeOkResponse('Completed in background after time offload.');
    });

    const appB = createTestApp(stalledBridge, repoDir);
    const resB = await appB.mainRunner.dispatchTurn({
      domainSlug: 'personal',
      cwd: repoDir,
      input: 'Slow search across monorepo',
      offloadElapsedMsOverride: 40,
    }).promise;
    expect(resB.outcome).toBe('offloaded');
    expect(resB.offloadReason).toBe('readonly_time_budget');
    expect(resB.offloadedWorkSession?.code).toBe('S-1');
    await appB.workSessionRunner.waitForSessions([resB.offloadedWorkSession!.id]);
  });

  it('enforces atomic idempotent offload latch under concurrent write + manual Ctrl+J race (spawns strictly 1 WorkSession)', async () => {
    const repoDir = makeTempDir('orc-s56-race-');
    let mainApp!: OrcApp;
    let domainId = '';

    const bridge = new FakeBridge(async (req) => {
      if (req.mainReadonlyGuard) {
        // Fire write attempt AND manual offload simultaneously in the same tick
        req.mainReadonlyGuard.onWriteAttempt(
          { toolName: 'write_file', toolKind: 'edit', input: { path: 'a.ts' } },
          'write:write_file',
        );
        const [m1, m2] = await Promise.all([
          mainApp.mainRunner.offloadActiveMainTurn(domainId, 'manual_offload'),
          mainApp.mainRunner.offloadActiveMainTurn(domainId, 'manual_offload'),
        ]);
        expect(m1?.id).toBe(m2?.id);
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      return makeOkResponse('Single work session finished.');
    });

    mainApp = createTestApp(bridge, repoDir);
    domainId = mainApp.domains.getActive().id;

    const res = await mainApp.mainRunner.dispatchTurn({
      domainSlug: 'personal',
      cwd: repoDir,
      input: 'Refactor auth handler',
    }).promise;

    expect(res.outcome).toBe('offloaded');
    await mainApp.workSessionRunner.waitForSessions();
    expect(mainApp.workSessions.listWorkSessions('personal')).toHaveLength(1);
  });

  it('wires ActiveTurnHookRegistry through real loopback OrcIpcServer and isolates sessionAllowedTiers', async () => {
    const repoDir = makeTempDir('orc-s56-ipc-');
    const bridge = new FakeBridge(async () => makeOkResponse('Background session ok'));
    const app = createTestApp(bridge, repoDir);
    const domain = app.domains.getActive();
    const mainSession = app.chat.getOrCreateMainSession(domain, repoDir);

    const dispatchedIds: string[] = [];
    const unregister = app.turnHooks.register(mainSession.id, {
      onWorkSessionDispatched: (wsId) => dispatchedIds.push(wsId),
    });

    const askPrompts: string[] = [];
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: (scope) => {
        const ws = scope?.workSessionId
          ? app.store.getWorkSessionById(scope.workSessionId)
          : undefined;
        const hooks = app.turnHooks.get(scope?.sessionId);
        return {
          mode: ws ? 'work_session' : 'main',
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: scope?.sessionId ?? mainSession.id,
          ...(ws ? { workSessionId: ws.id, sessionCode: ws.code } : {}),
          cwd: ws?.cwd ?? repoDir,
          permissionMode: 'ask',
          ...(hooks ?? {}),
        };
      },
      onAskPermission: () => async (req) => {
        askPrompts.push(req.toolName);
        return 'allow_kind';
      },
    });
    openServers.push(ipc);
    const url = await ipc.start();

    try {
      // 1. ACP MCP call to session_dispatch over loopback IPC MUST invoke registered live turn hook
      const dispatchRes = await fetch(`${url}/tools/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
          'X-Orc-Session-Id': mainSession.id,
        },
        body: JSON.stringify({
          name: 'session_dispatch',
          arguments: { title: 'IPC dispatched work', prompt: 'Inspect logs' },
        }),
      });
      const dispatchBody = (await dispatchRes.json()) as {
        ok: boolean;
        result: { content: string; isError?: boolean };
      };
      expect(dispatchBody.ok).toBe(true);
      expect(dispatchBody.result.isError).toBeFalsy();
      expect(dispatchedIds).toHaveLength(1);
      const wsId = dispatchedIds[0]!;
      await app.workSessionRunner.waitForSessions([wsId]);

      // 2. Call task_upsert scoped to the new WorkSession over loopback IPC
      const taskRes = await fetch(`${url}/tools/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
          'X-Orc-Session-Id': mainSession.id,
          'X-Orc-Work-Session-Id': wsId,
        },
        body: JSON.stringify({
          name: 'task_upsert',
          arguments: { key: 'T1', title: 'Check metrics', status: 'in_progress' },
        }),
      });
      const taskBody = (await taskRes.json()) as { ok: boolean; result: { isError?: boolean } };
      expect(taskBody.ok).toBe(true);
      expect(taskBody.result.isError).toBeFalsy();
      expect(app.sessionTasks.listTasks(wsId).map((t) => t.key)).toEqual(['T1']);

      // 3. Verify side_effect tier approval isolation between WorkSession A and WorkSession B
      const wsB = app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Session B',
        goal: 'Goal B',
        cwd: repoDir,
      });

      // Approve orc_init_workspace (dryRun=false is side_effect) on wsA -> prompts once
      await fetch(`${url}/tools/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
          'X-Orc-Session-Id': 'ses_a',
          'X-Orc-Work-Session-Id': wsId,
        },
        body: JSON.stringify({
          name: 'orc_init_workspace',
          arguments: { cwd: repoDir, addToGitignore: false, dryRun: false },
        }),
      });
      expect(askPrompts).toHaveLength(1);

      // Calling again on wsA uses cached tier -> NO second prompt
      await fetch(`${url}/tools/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
          'X-Orc-Session-Id': 'ses_a',
          'X-Orc-Work-Session-Id': wsId,
        },
        body: JSON.stringify({
          name: 'orc_init_workspace',
          arguments: { cwd: repoDir, addToGitignore: false, dryRun: false },
        }),
      });
      expect(askPrompts).toHaveLength(1);

      // Calling on wsB MUST prompt (isolated from wsA)
      await fetch(`${url}/tools/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
          'X-Orc-Session-Id': 'ses_b',
          'X-Orc-Work-Session-Id': wsB.id,
        },
        body: JSON.stringify({
          name: 'orc_init_workspace',
          arguments: { cwd: repoDir, addToGitignore: false, dryRun: false },
        }),
      });
      expect(askPrompts).toHaveLength(2);

      // Clearing by wsId invalidates wsA cache so next call prompts again
      ipc.clearSessionAllowedTiers(wsId);
      await fetch(`${url}/tools/call`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipc.token}`,
          'Content-Type': 'application/json',
          'X-Orc-Session-Id': 'ses_a',
          'X-Orc-Work-Session-Id': wsId,
        },
        body: JSON.stringify({
          name: 'orc_init_workspace',
          arguments: { cwd: repoDir, addToGitignore: false, dryRun: false },
        }),
      });
      expect(askPrompts).toHaveLength(3);
    } finally {
      unregister();
    }
  });

  it('upgrades lightweight SessionTasks progressively into DAG-executed worker agents', async () => {
    const repoDir = makeTempDir('orc-s56-dag-');
    const order: string[] = [];
    const bridge = new FakeBridge(async (req) => {
      const m = /· (T\d+)/u.exec(req.input);
      const key = m?.[1] ?? 'unknown';
      order.push(key);
      return makeOkResponse(`## Summary\nCompleted ${key}\n## Artifacts\n- src/${key}.ts`);
    });

    const app = createTestApp(bridge, repoDir);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'DAG test session',
      goal: 'Run tasks in dependency order',
      cwd: repoDir,
    });

    // 1. Start as lightweight checklist tree
    const tree = app.sessionTasks.setTree('work_session', ws.id, [
      { key: 'T1', title: 'Design schema', objective: 'Draft schema' },
      { key: 'T2', title: 'Implement API', objective: 'Build API', dependsOn: ['T1'] },
    ]);
    expect(tree.summary.total).toBe(2);
    expect(tree.flat.every((t) => !t.workerSessionId)).toBe(true);

    // 2. Run on-demand DAG workers
    const res = await app.sessionTasks.runSessionTasks(ws.id, { concurrency: 2 });
    expect(res.failedKeys).toEqual([]);
    expect(res.session.status).toBe('done');
    expect(order).toEqual(['T1', 'T2']);
    expect(res.tasks.every((t) => t.status === 'done' && Boolean(t.workerSessionId))).toBe(true);
    expect(app.sessionTasks.listWorkers({ sessionRef: ws.id })).toHaveLength(2);
  });
});
