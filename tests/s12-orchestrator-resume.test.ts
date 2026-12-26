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

describe('Slice 3: Orchestrator mode, full lifecycle & cross-restart breakpoint resume', () => {
  it('exposes orchestrator tools in orchestrator/sage modes (isolated from chat and subtask) with pure orchestration copy', async () => {
    const app = createOrcApp({ dbPath: ':memory:', bridge: new FakeBridge() });
    try {
      const domain = app.domains.resolve('personal');
      const chatBundle = app.plugins.resolve({
        mode: 'chat',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_c',
        cwd: '/tmp',
        permissionMode: 'ask',
      });
      const orchBundle = app.plugins.resolve({
        mode: 'orchestrator',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_o',
        cwd: '/tmp',
        permissionMode: 'ask',
      });
      const subBundle = app.plugins.resolve({
        mode: 'subtask',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'ses_s',
        cwd: '/tmp',
        permissionMode: 'ask',
      });

      expect(chatBundle.tools.some((t) => t.name === 'orch_create_task')).toBe(false);
      expect(chatBundle.tools.some((t) => t.name === 'orc_exec_command')).toBe(true);
      expect(chatBundle.tools.some((t) => t.name === 'todo_set_tree')).toBe(true);

      expect(orchBundle.tools.some((t) => t.name === 'orch_create_task')).toBe(true);
      expect(orchBundle.tools.some((t) => t.name === 'orch_assign_worker')).toBe(true);
      expect(orchBundle.tools.some((t) => t.name === 'orch_resume_task')).toBe(true);
      expect(orchBundle.tools.some((t) => t.name === 'orc_exec_command')).toBe(true);
      expect(orchBundle.tools.some((t) => t.name === 'todo_set_tree')).toBe(true);
      expect(orchBundle.systemPrompt).toContain('编排模式');
      expect(orchBundle.systemPrompt).not.toContain('智者');
      expect(orchBundle.systemPrompt?.toLowerCase()).not.toContain('sharp sage');

      expect(subBundle.tools.some((t) => t.name === 'orch_create_task')).toBe(false);
      expect(subBundle.tools.some((t) => t.name === 'orc_exec_command')).toBe(false);
      expect(subBundle.tools.some((t) => t.name === 'todo_set_tree')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('drives complete task lifecycle and resumes cleanly across process restarts without re-running completed subtasks', async () => {
    const dir = await makeTempDir('orc-resume-');
    const dbPath = path.join(dir, 'orc.db');
    const executedSubtaskPrompts: string[] = [];

    // ---- Process #1: Create task, plan, approve, split, assign distinct workers, run S1, crash mid-S2 ----
    let createdTaskCode = '';
    let subtaskSawPermissionPrompt = false;
    const bridge1 = new FakeBridge(async (req) => {
      if (req.input.includes('# Subtask Execution Brief:')) {
        subtaskSawPermissionPrompt = Boolean(req.onAskPermission);
        executedSubtaskPrompts.push(req.input);
        return {
          text: '## Summary\nBuilt checkpoint store cleanly.\n\nARTIFACTS: src/checkpoint.ts',
        };
      }

      // Simulate Orchestrator agent using its plugin tools in turn 1
      const tools = req.extraTools ?? [];
      const byName = new Map(tools.map((t) => [t.name, t]));
      const ac = new AbortController();
      const ctx = { runId: 'r_orch_1', sessionId: req.sessionId, signal: ac.signal };

      const created = JSON.parse(
        (
          await byName.get('orch_create_task')!.execute(
            {
              title: 'Add Breakpoint Resume',
              problem: 'Persist checkpoints so tasks survive restarts.',
              confirmedIntent: 'Support full breakpoint resume across process exits',
              criterion: 'S1 does not re-run after restart and S2 completes with handoff',
            },
            ctx,
          )
        ).content,
      ) as { task: { code: string; id: string } };
      createdTaskCode = created.task.code;

      await byName.get('todo_set_tree')!.execute(
        {
          taskRef: createdTaskCode,
          nodes: [
            {
              id: '1',
              title: 'Phase 1: Persistence',
              status: 'completed',
              ownerSubtaskKey: 'S1',
              children: [{ id: '1.1', title: 'Add checkpoint table', status: 'completed' }],
            },
            {
              id: '2',
              title: 'Phase 2: Resume engine',
              status: 'in_progress',
              ownerSubtaskKey: 'S2',
            },
          ],
        },
        ctx,
      );

      const savedPlan = await byName.get('orch_save_plan')!.execute(
        { taskRef: createdTaskCode, markdown: SAMPLE_PLAN },
        ctx,
      );
      expect(savedPlan.isError).toBe(false);

      const approved = await byName.get('orch_approve_plan')!.execute(
        { taskRef: createdTaskCode },
        ctx,
      );
      expect(approved.isError).toBe(false);

      const avail = JSON.parse((await byName.get('orch_list_available_agents')!.execute({}, ctx)).content) as {
        providers: Array<{ id: string }>;
      };
      expect(avail.providers.map((p) => p.id)).toContain('openai');

      const splitRes = await byName.get('orch_set_subtasks')!.execute(
        {
          taskRef: createdTaskCode,
          subtasks: [
            {
              key: 'S1',
              title: 'Build checkpoint store',
              objective: 'Implement SQLite checkpoint table',
              acceptance: 'Checkpoints persist cleanly',
              dependsOn: [],
              agentSpec: 'native:openai@gpt-4o',
            },
            {
              key: 'S2',
              title: 'Wire resume logic',
              objective: 'Load checkpoint and continue remaining work',
              acceptance: 'Resume skips S1 and completes S2',
              dependsOn: ['S1'],
            },
          ],
        },
        ctx,
      );
      expect(splitRes.isError).toBe(false);

      // Reassign S2 to pi:openai@gpt-4o-mini explicitly
      const assigned = await byName.get('orch_assign_worker')!.execute(
        { taskRef: createdTaskCode, subtaskKey: 'S2', agentSpec: 'pi:openai@gpt-4o-mini' },
        ctx,
      );
      expect(assigned.isError).toBe(false);

      // Execute ONLY S1 in Process #1
      const runS1 = await byName.get('orch_run_subtask')!.execute(
        { taskRef: createdTaskCode, subtaskKey: 'S1' },
        ctx,
      );
      expect(runS1.isError).toBe(false);

      // Save an explicit checkpoint before simulated crash
      await byName.get('orch_save_checkpoint')!.execute(
        {
          taskRef: createdTaskCode,
          stage: 'executing',
          confirmedIntent: 'Support full breakpoint resume across process exits',
          criterion: 'S1 does not re-run after restart and S2 completes with handoff',
          decisions: ['Use SQLite task_checkpoints'],
          nextAction: 'Run S2 after verifying S1 handoff',
          contextSummary: 'S1 finished; S2 is ready to run.',
        },
        ctx,
      );

      return { text: `已为 ${createdTaskCode} 完成 S1，准备推进 S2。` };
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
      const domain = app1.domains.resolve('personal');
      const orchSession = app1.chat.getOrCreateOrchestratorSession(domain, dir);

      await app1.chat.sendMessage({
        sessionId: orchSession.id,
        agentMode: 'orchestrator',
        input: '帮我给 orc 加上断点续作能力',
        onAskPermission: async () => 'allow_once',
      });
      expect(subtaskSawPermissionPrompt).toBe(true);

      // Simulate an abrupt process crash while S2 was marked 'running'
      const task = app1.planner.getTask(createdTaskCode);
      const s2 = app1.store.getSubtaskByKey(task.id, 'S2')!;
      app1.store.updateSubtask(s2.id, { status: 'running' });
      app1.store.updateTask(task.id, { status: 'running' });
      app1.chat.bindSessionTask(orchSession.id, task.id);
    } finally {
      await app1.close();
    }

    expect(executedSubtaskPrompts).toHaveLength(1);
    expect(executedSubtaskPrompts[0]).toContain('/ S1');

    // ---- Process #2: Reopen DB from disk, verify auto-injected resume context & execute remaining DAG ----
    let seenSystemPromptInProcess2 = '';
    const bridge2 = new FakeBridge(async (req) => {
      if (req.input.includes('# Subtask Execution Brief:')) {
        executedSubtaskPrompts.push(req.input);
        return {
          text: '## Summary\nWired resume handler using S1 checkpoint store.\n\nARTIFACTS: src/resume.ts',
        };
      }

      seenSystemPromptInProcess2 = req.systemPrompt ?? '';
      const tools = req.extraTools ?? [];
      const byName = new Map(tools.map((t) => [t.name, t]));
      const ac = new AbortController();
      const ctx = { runId: 'r_orch_2', sessionId: req.sessionId, signal: ac.signal };

      // Recover crashed S2 and inspect resume snapshot
      const resumeRes = JSON.parse(
        (await byName.get('orch_resume_task')!.execute({ taskRef: createdTaskCode }, ctx)).content,
      ) as {
        recoveredSubtaskKeys: string[];
        completedSubtasks: string[];
        remainingSubtasks: Array<{ key: string }>;
      };
      expect(resumeRes.recoveredSubtaskKeys).toEqual(['S2']);
      expect(resumeRes.completedSubtasks).toEqual(['S1']);
      expect(resumeRes.remainingSubtasks.map((s) => s.key)).toEqual(['S2']);

      // Run remaining DAG -> must skip S1 and run ONLY S2!
      const runRes = JSON.parse(
        (await byName.get('orch_run_task')!.execute({ taskRef: createdTaskCode }, ctx)).content,
      ) as { ok: boolean; status: string };
      expect(runRes.ok).toBe(true);
      expect(runRes.status).toBe('completed');

      return { text: `已从断点续作并完成 ${createdTaskCode}。` };
    });

    const app2 = createOrcApp({ dbPath, orcHome: dir, bridge: bridge2 });
    try {
      const domain = app2.domains.resolve('personal');
      const orchSession = app2.chat.getOrCreateOrchestratorSession(domain, dir);
      expect(orchSession.taskId).toBeDefined();

      await app2.chat.sendMessage({
        sessionId: orchSession.id,
        agentMode: 'orchestrator',
        input: '继续之前的任务',
      });

      // Verify resume prompt was auto-injected into Orchestrator's system prompt
      expect(seenSystemPromptInProcess2).toContain('Breakpoint Resume Snapshot');
      expect(seenSystemPromptInProcess2).toContain('Run S2 after verifying S1 handoff');
      expect(seenSystemPromptInProcess2).toContain('Phase 2: Resume engine [S2]');

      // Verify S1 was NOT re-executed, ONLY S2 ran in Process #2, and S2 got S1's handoff!
      expect(executedSubtaskPrompts).toHaveLength(2);
      expect(executedSubtaskPrompts[1]).toContain('/ S2');
      expect(executedSubtaskPrompts[1]).toContain('Built checkpoint store cleanly.');
      expect(executedSubtaskPrompts[1]).toContain('src/checkpoint.ts');

      const finalTask = app2.planner.getTask(createdTaskCode);
      expect(finalTask.status).toBe('completed');
      const finalChk = app2.checkpoints.getLatest(createdTaskCode);
      expect(finalChk?.stage).toBe('completed');
    } finally {
      await app2.close();
    }
  });
});
