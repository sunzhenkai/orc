import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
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
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const SAMPLE_PLAN = [
  '## 问题分析',
  '旧任务系统缺少断点持久化，进程退出后必须重头来。',
  '',
  '## 实施步骤',
  '1. 实现检查点持久化存储',
  '2. 接入重启恢复与跳过已完成子任务',
  '',
  '## 风险与应对',
  '异常退出残留 running 状态时在恢复阶段重置为 ready。',
  '',
  '## 验收标准',
  '重启后 S1 不重跑，S2 收到 S1 产物交接并完成。',
].join('\n');

describe('Slice 3: 3-layer plugin modes, full WorkSession lifecycle & cross-restart breakpoint resume', () => {
  it('exposes mode-appropriate tools across main, work_session, and task_worker with isolated orchestrator prompt copy', async () => {
    const app = createOrcApp({ dbPath: ':memory:', bridge: new FakeBridge() });
    try {
      const domain = app.domains.resolve('default');
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Orchestrator Policy Check',
        goal: 'Coordinate tasks without Sage persona copy',
        style: 'orchestrator',
      });

      const mainBundle = app.plugins.resolve({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_m',
        cwd: '/tmp',
        permissionMode: 'ask',
      });
      const workBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: '/tmp',
        permissionMode: 'ask',
      });
      const workerBundle = app.plugins.resolve({
        mode: 'task_worker',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_w',
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: '/tmp',
        permissionMode: 'ask',
      });

      // Main is read-only command deck: has session_dispatch/session_create/orc_exec_command/task_set_tree,
      // but never write/worker execution tools
      expect(mainBundle.tools.some((t) => t.name === 'session_dispatch')).toBe(true);
      expect(mainBundle.tools.some((t) => t.name === 'session_create')).toBe(true);
      expect(mainBundle.tools.some((t) => t.name === 'orc_exec_command')).toBe(true);
      expect(mainBundle.tools.some((t) => t.name === 'task_set_tree')).toBe(true);
      expect(mainBundle.tools.some((t) => t.name === 'task_run')).toBe(false);
      expect(mainBundle.tools.some((t) => t.name === 'orch_delegate_role')).toBe(false);
      expect(mainBundle.tools.some((t) => t.name === 'session_prepare_worktree')).toBe(false);
      expect(mainBundle.systemPrompt).toContain('Main Command Deck');

      // WorkSession has full orchestration, worker execution, worktree & resume tools
      expect(workBundle.tools.some((t) => t.name === 'session_create')).toBe(true);
      expect(workBundle.tools.some((t) => t.name === 'task_assign_worker')).toBe(true);
      expect(workBundle.tools.some((t) => t.name === 'task_run')).toBe(true);
      expect(workBundle.tools.some((t) => t.name === 'session_resume')).toBe(true);
      expect(workBundle.tools.some((t) => t.name === 'orch_delegate_role')).toBe(true);
      expect(workBundle.tools.some((t) => t.name === 'orc_exec_command')).toBe(true);
      expect(workBundle.tools.some((t) => t.name === 'task_set_tree')).toBe(true);
      expect(workBundle.systemPrompt).toContain(`WorkSession ${ws.code}`);
      expect(workBundle.systemPrompt).toContain('orchestrator');
      expect(workBundle.systemPrompt).not.toContain('Sage Style Guidelines');

      // TaskWorker is isolated: read-only task inspection + proposal submission only, no DAG mutation or session/process control
      expect(workerBundle.tools.some((t) => t.name === 'session_create')).toBe(false);
      expect(workerBundle.tools.some((t) => t.name === 'orc_exec_command')).toBe(false);
      expect(workerBundle.tools.some((t) => t.name === 'task_run')).toBe(false);
      expect(workerBundle.tools.some((t) => t.name === 'orch_delegate_role')).toBe(false);
      expect(workerBundle.tools.some((t) => t.name === 'task_set_tree')).toBe(false);
      expect(workerBundle.tools.some((t) => t.name === 'task_remove')).toBe(false);
      expect(workerBundle.tools.some((t) => t.name === 'task_complete')).toBe(false);
      expect(workerBundle.tools.some((t) => t.name === 'task_list')).toBe(true);
      expect(workerBundle.tools.some((t) => t.name === 'task_propose')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('drives complete work session lifecycle and resumes cleanly across process restarts without re-running completed tasks', async () => {
    const dir = await makeTempDir('orc-resume-');
    const dbPath = path.join(dir, 'orc.db');
    const executedTaskPrompts: string[] = [];

    // ---- Process #1: Create work session from Main, plan, approve, split, assign distinct workers, run T1, crash mid-T2 ----
    let createdSessionCode = '';
    let createdSessionId = '';
    let taskWorkerSawPermissionPrompt = false;

    const bridge1 = new FakeBridge(async (req) => {
      if (req.input.includes('# Task Execution Brief:')) {
        taskWorkerSawPermissionPrompt = Boolean(req.onAskPermission);
        executedTaskPrompts.push(req.input);
        return {
          text: '## Summary\nBuilt checkpoint store cleanly.\n\n## Artifacts\n- src/checkpoint.ts',
        };
      }

      const tools = req.extraTools ?? [];
      const byName = new Map(tools.map((t) => [t.name, t]));
      const ac = new AbortController();
      const ctx = { runId: 'r_ws_1', sessionId: req.sessionId, signal: ac.signal };

      // Turn 1 (Main): create the orchestrator-style WorkSession
      if (!createdSessionCode) {
        const created = JSON.parse(
          (
            await byName.get('session_create')!.execute(
              {
                title: 'Add Breakpoint Resume',
                goal: 'Persist checkpoints so work sessions survive restarts.',
                style: 'orchestrator',
                useWorktree: false,
              },
              ctx,
            )
          ).content,
        ) as { id: string; code: string };
        createdSessionId = created.id;
        createdSessionCode = created.code;
        return { text: `已创建工作会话 ${createdSessionCode}。` };
      }

      // Turn 2 (WorkSession): plan -> approve -> split -> assign workers -> run T1 -> save checkpoint
      const savedPlan = await byName.get('session_save_plan')!.execute(
        { sessionRef: createdSessionCode, markdown: SAMPLE_PLAN },
        ctx,
      );
      expect(savedPlan.isError).toBe(false);

      const approved = await byName.get('session_approve_plan')!.execute(
        { sessionRef: createdSessionCode },
        ctx,
      );
      expect(approved.isError).toBe(false);

      const avail = JSON.parse(
        (await byName.get('orch_discover_agents')!.execute({}, ctx)).content,
      ) as { providers: Array<{ id: string }> };
      expect(avail.providers.map((p) => p.id)).toContain('openai');

      const splitRes = await byName.get('session_split_tasks')!.execute(
        {
          sessionRef: createdSessionCode,
          tasks: [
            {
              key: 'T1',
              title: 'Build checkpoint store',
              objective: 'Implement SQLite checkpoint table',
              acceptance: 'Checkpoints persist cleanly',
              dependsOn: [],
            },
            {
              key: 'T2',
              title: 'Wire resume logic',
              objective: 'Load checkpoint and continue remaining work',
              acceptance: 'Resume skips T1 and completes T2',
              dependsOn: ['T1'],
            },
          ],
        },
        ctx,
      );
      expect(splitRes.isError).toBe(false);

      // Assign distinct specialist roles to T1 & T2 (configured on app1.roles); raw provider specs are rejected
      const blockedOverride = await byName.get('task_assign_worker')!.execute(
        { sessionRef: createdSessionCode, taskRef: 'T1', spec: 'native:openai@gpt-4o' },
        ctx,
      );
      expect(blockedOverride.isError).toBe(true);

      const assignedT1 = await byName.get('task_assign_worker')!.execute(
        { sessionRef: createdSessionCode, taskRef: 'T1', spec: '@fixer' },
        ctx,
      );
      expect(assignedT1.isError).toBe(false);

      const assignedT2 = await byName.get('task_assign_worker')!.execute(
        { sessionRef: createdSessionCode, taskRef: 'T2', spec: '@designer' },
        ctx,
      );
      expect(assignedT2.isError).toBe(false);

      // Add a nested checklist child task under T2
      const childTask = await byName.get('task_upsert')!.execute(
        {
          sessionRef: createdSessionCode,
          parentId: 'T2',
          title: 'Phase 2: Resume engine verification',
          status: 'pending',
        },
        ctx,
      );
      expect(childTask.isError).toBe(false);

      // Execute ONLY T1 in Process #1
      const runT1 = await byName.get('task_run')!.execute(
        { sessionRef: createdSessionCode, taskRef: 'T1' },
        ctx,
      );
      expect(runT1.isError).toBe(false);

      // Save an explicit checkpoint before simulated crash
      const savedChk = await byName.get('session_save_checkpoint')!.execute(
        {
          sessionRef: createdSessionCode,
          stage: 'active',
          confirmedIntent: 'Support full breakpoint resume across process exits',
          criterion: 'T1 does not re-run after restart and T2 completes with handoff',
          decisions: ['Use SQLite session_checkpoints'],
          nextAction: 'Run T2 after verifying T1 handoff',
          contextSummary: 'T1 finished; T2 is ready to run.',
        },
        ctx,
      );
      expect(savedChk.isError).toBe(false);

      return { text: `已为 ${createdSessionCode} 完成 T1，准备推进 T2。` };
    });

    const app1 = createOrcApp({ dbPath, orcHome: dir, bridge: bridge1 });
    try {
      app1.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        models: ['gpt-4o', 'gpt-4o-mini'],
        apiKey: 'unit-key',
      });
      app1.agents.setDefaultHarnessKind('native');
      app1.roles.setRoleBinding('fixer', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
      });
      app1.roles.setRoleBinding('designer', {
        harnessKind: 'pi',
        providerId: 'openai',
        model: 'gpt-4o-mini',
      });
      const domain = app1.domains.resolve('default');
      const mainSession = app1.chat.getOrCreateMainSession(domain, dir);

      // Turn 1 on Main creates the WorkSession
      await app1.chat.sendMessage({
        sessionId: mainSession.id,
        agentMode: 'main',
        input: '帮我给 orc 加上断点续作能力',
      });
      expect(createdSessionCode).toBe('S-1');

      // Turn 2 inside WorkSession executes lifecycle up through T1
      const ws = app1.workSessions.getWorkSession(createdSessionCode);
      await app1.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        agentMode: 'work_session',
        input: '规划、拆分并先执行 T1',
        onAskPermission: async () => 'allow_once',
      });
      expect(taskWorkerSawPermissionPrompt).toBe(true);

      // Simulate an abrupt process crash while T2 was marked 'in_progress' under a dead-PID lease
      const t2 = app1.store.getSessionTaskByKey('work_session', ws.id, 'T2')!;
      app1.store.updateSessionTask(t2.id, { status: 'in_progress' });
      app1.store.updateWorkSession(ws.id, { status: 'active' });
      app1.store.acquireWorkSessionLease(ws.id, 99_999_999, 'crashed_inst_1');
    } finally {
      await app1.close();
    }

    expect(executedTaskPrompts).toHaveLength(1);
    expect(executedTaskPrompts[0]).toContain('· T1 —');

    // ---- Process #2: Reopen DB from disk, recover crashed task/session, verify resume snapshot & execute remaining DAG ----
    let seenResumePromptInProcess2 = '';
    const bridge2 = new FakeBridge(async (req) => {
      if (req.input.includes('# Task Execution Brief:')) {
        executedTaskPrompts.push(req.input);
        return {
          text: '## Summary\nWired resume handler using T1 checkpoint store.\n\n## Artifacts\n- src/resume.ts',
        };
      }

      seenResumePromptInProcess2 = `${req.systemPrompt ?? ''}\n${req.input}`;
      const tools = req.extraTools ?? [];
      const byName = new Map(tools.map((t) => [t.name, t]));
      const ac = new AbortController();
      const ctx = { runId: 'r_ws_2', sessionId: req.sessionId, signal: ac.signal };

      // Run remaining DAG -> must skip T1 and run ONLY T2!
      const runRes = JSON.parse(
        (
          await byName.get('task_run')!.execute(
            { sessionRef: createdSessionCode, mode: 'all' },
            ctx,
          )
        ).content,
      ) as { sessionStatus: string; failedKeys: string[] };
      expect(runRes.failedKeys).toEqual([]);
      expect(runRes.sessionStatus).toBe('waiting');

      // Mark the nested non-executable checklist child task under T2 done to satisfy Q2 verification gate
      const listed = JSON.parse(
        (
          await byName.get('task_list')!.execute(
            { sessionRef: createdSessionCode, view: 'full' },
            ctx,
          )
        ).content,
      ) as { tasks: Array<{ id: string; title: string; status: string }> };
      const pendingChecklist = listed.tasks.find(
        (t) => t.title === 'Phase 2: Resume engine verification' && t.status === 'pending',
      );
      expect(pendingChecklist).toBeDefined();
      const childDoneRes = await byName.get('task_upsert')!.execute(
        {
          sessionRef: createdSessionCode,
          id: pendingChecklist!.id,
          title: pendingChecklist!.title,
          status: 'done',
        },
        ctx,
      );
      expect(childDoneRes.isError).toBe(false);

      // Complete the WorkSession cleanly
      const doneRes = await byName.get('session_complete')!.execute(
        {
          sessionRef: createdSessionCode,
          verificationSummary: 'T1 skipped and T2 completed with handoff.',
        },
        ctx,
      );
      expect(doneRes.isError).toBe(false);

      return { text: `已从断点续作并完成 ${createdSessionCode}。` };
    });

    const app2 = createOrcApp({ dbPath, orcHome: dir, bridge: bridge2 });
    try {
      // Recover stale in-flight WorkSession and crashed in_progress T2 on restart
      const recovery = app2.recoverStaleRuns();
      expect(recovery.recoveredWorkSessionIds).toContain(createdSessionId);
      expect(recovery.recoveredTaskCount).toBe(1);
      expect(app2.store.getSessionTaskByKey('work_session', createdSessionId, 'T2')?.status).toBe(
        'pending',
      );
      expect(app2.workSessions.getWorkSession(createdSessionCode).status).toBe('paused');

      // Dispatch breakpoint resume via WorkSessionRunner
      const { snapshot, handle } = app2.workSessionRunner.dispatchResume({
        sessionRef: createdSessionCode,
        userNote: '继续之前的任务',
        emitHandoff: false,
      });
      expect(snapshot.completedTasks.map((t) => t.key)).toEqual(['T1']);
      expect(snapshot.remainingTasks.some((t) => t.key === 'T2')).toBe(true);

      const finished = await handle.promise;
      expect(finished.outcome).toBe('completed');

      // Verify breakpoint resume snapshot was injected into Process #2's WorkSession turn
      expect(seenResumePromptInProcess2).toContain('Breakpoint Resume Snapshot');
      expect(seenResumePromptInProcess2).toContain(
        'Support full breakpoint resume across process exits',
      );
      expect(seenResumePromptInProcess2).toContain('Built checkpoint store cleanly.');
      expect(seenResumePromptInProcess2).toContain('src/checkpoint.ts');
      expect(seenResumePromptInProcess2).toContain('Phase 2: Resume engine verification');

      // Verify T1 was NOT re-executed, ONLY T2 ran in Process #2, and T2 got T1's handoff!
      expect(executedTaskPrompts).toHaveLength(2);
      expect(executedTaskPrompts[1]).toContain('· T2 —');
      expect(executedTaskPrompts[1]).toContain('Built checkpoint store cleanly.');
      expect(executedTaskPrompts[1]).toContain('src/checkpoint.ts');

      const finalSession = app2.workSessions.getWorkSession(createdSessionCode);
      expect(finalSession.status).toBe('done');
      const finalChk = app2.checkpoints.getLatest(createdSessionCode);
      expect(finalChk).toBeDefined();
    } finally {
      await app2.close();
    }
  });
});
