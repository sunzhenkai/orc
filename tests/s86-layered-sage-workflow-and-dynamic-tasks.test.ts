import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { LATEST_MIGRATION_VERSION } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { parseWorkSessionPolicyArguments } from '../src/cli/tui/commands.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import {
  buildWorkflowStepRail,
  resolveEffectiveComplexity,
} from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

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
    apiKey: 'sk-test-s86',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
  });
  app.agents.useProvider('openai');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S86: Layered Sage Hierarchy, Preset Workflow Steps, and Dynamic Task Supervision', () => {
  it('applies SQLite v16 migration cleanly and initializes preset workflow steps by complexity', async () => {
    const dir = await makeTempDir('orc-s86-v16-');
    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(16);

      const simpleShip = app.workSessions.createWorkSession({
        title: '调整按钮文案',
        goal: '把保存按钮改为提交',
        preset: 'ship',
        cwd: dir,
      });
      expect(resolveEffectiveComplexity(simpleShip.policy)).toBe('simple');
      expect(simpleShip.workflowSteps?.map((s) => s.id)).toEqual(['execute_and_verify']);

      const mediumFix = app.workSessions.createWorkSession({
        title: '修复空指针',
        goal: '排查并修复登录接口空指针',
        preset: 'fix',
        cwd: dir,
      });
      expect(resolveEffectiveComplexity(mediumFix.policy)).toBe('medium');
      expect(mediumFix.workflowSteps?.map((s) => s.id)).toEqual([
        'reproduce',
        'diagnose',
        'fix',
        'verify',
      ]);
      expect(mediumFix.workflowSteps?.[0]?.status).toBe('in_progress');
      expect(mediumFix.workflowSteps?.[1]?.status).toBe('pending');

      const complexEpic = app.workSessions.createWorkSession({
        title: '重构任务编排引擎',
        goal: '引入分层智者与动态任务编排',
        preset: 'epic',
        cwd: dir,
      });
      expect(resolveEffectiveComplexity(complexEpic.policy)).toBe('complex');
      expect(complexEpic.workflowSteps?.map((s) => s.id)).toEqual([
        'explore',
        'plan',
        'execute_tasks',
        'review_verify',
        'wrapup',
      ]);

      // Dynamic complexity escalation on a simple session activates structured steps
      const escalated = app.workSessions.updateWorkSessionPolicy(simpleShip.id, {
        complexity: 'medium',
      });
      expect(resolveEffectiveComplexity(escalated.policy)).toBe('medium');
      expect(escalated.workflowSteps?.map((s) => s.id)).toEqual(['analyze', 'execute', 'verify']);
      expect(escalated.workflowSteps?.[0]?.status).toBe('in_progress');
    } finally {
      await app.close();
    }
  });

  it('injects orthogonal Sage guidance alongside presets and enforces step/task completion gates on medium/complex sessions', async () => {
    const dir = await makeTempDir('orc-s86-steps-');
    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);

      // 1. Main prompt acts as Layer 1 Sage over WorkSessions
      const mainSession = app.chat.getOrCreateMainSession('personal', dir);
      const mainBundle = app.plugins.resolve({
        mode: 'main',
        domainId: mainSession.domainId,
        domainSlug: 'personal',
        sessionId: mainSession.id,
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(mainBundle.systemPrompt).toContain('Layer 1 Sage over WorkSessions');
      expect(mainBundle.systemPrompt).toContain('Sage Context Snapshot');

      // 2. WorkSession with preset='fix' + style='sage' receives BOTH preset directive AND Sage guidelines
      const wsFix = app.workSessions.createWorkSession({
        title: '修复鉴权回归',
        goal: '修复 OAuth 刷新 token 失败',
        preset: 'fix',
        style: 'sage',
        cwd: dir,
      });
      const wsBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: wsFix.domainId,
        domainSlug: 'personal',
        sessionId: wsFix.transcriptSessionId,
        workSessionId: wsFix.id,
        sessionCode: wsFix.code,
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(wsBundle.systemPrompt).toContain('Work Session Preset: $fix');
      expect(wsBundle.systemPrompt).toContain('Preset Workflow Steps');
      expect(wsBundle.systemPrompt).toContain('Sage Style Guidelines');
      expect(wsBundle.systemPrompt).toContain('Sage Context Snapshot');

      const byName = new Map(wsBundle.tools.map((t) => [t.name, t]));
      const execCtx = {
        runId: 'run_s86_1',
        sessionId: wsFix.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // 3. Premature session_complete on medium ($fix) must be gated until required steps advance
      const blockedRes = JSON.parse(
        (
          await byName.get('session_complete')!.execute(
            { sessionRef: wsFix.code, verificationSummary: 'looks fine' },
            execCtx,
          )
        ).content,
      ) as { ok: boolean; gated: boolean; reason: string; incompleteSteps: Array<{ id: string }> };
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.gated).toBe(true);
      expect(blockedRes.reason).toBe('workflow_steps_incomplete');
      expect(blockedRes.incompleteSteps.map((s) => s.id)).toEqual([
        'reproduce',
        'diagnose',
        'fix',
        'verify',
      ]);

      // 4. Advance reproduce -> diagnose -> fix via session_advance_step
      const adv1 = JSON.parse(
        (
          await byName.get('session_advance_step')!.execute(
            { sessionRef: wsFix.code, stepId: 'reproduce', summary: 'Reproduced 401 on refresh' },
            execCtx,
          )
        ).content,
      ) as { updatedStep: { id: string; status: string }; nextStep: { id: string; status: string } };
      expect(adv1.updatedStep.status).toBe('done');
      expect(adv1.nextStep.id).toBe('diagnose');
      expect(adv1.nextStep.status).toBe('in_progress');

      await byName.get('session_advance_step')!.execute(
        { sessionRef: wsFix.code, stepId: 'diagnose', summary: 'Found expired clock skew check' },
        execCtx,
      );
      await byName.get('session_advance_step')!.execute(
        { sessionRef: wsFix.code, stepId: 'fix', summary: 'Fixed clock skew tolerance' },
        execCtx,
      );

      // 5. Now only final verify step remains -> session_complete with verificationSummary auto-completes verify & closes
      const doneRes = JSON.parse(
        (
          await byName.get('session_complete')!.execute(
            { sessionRef: wsFix.code, verificationSummary: 'pnpm test oauth.test.ts passed (12/12)' },
            execCtx,
          )
        ).content,
      ) as { ok: boolean; status: string };
      expect(doneRes.ok).toBe(true);
      expect(doneRes.status).toBe('done');
      const finalWs = app.workSessions.getWorkSession(wsFix.id);
      expect(finalWs.workflowSteps?.every((s) => s.status === 'done')).toBe(true);

      // 6. Simple ($ship) session can complete directly without calling session_advance_step
      const wsShip = app.workSessions.createWorkSession({
        title: '改文案',
        goal: '改按钮文案',
        preset: 'ship',
        cwd: dir,
      });
      const shipBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: wsShip.domainId,
        domainSlug: 'personal',
        sessionId: wsShip.transcriptSessionId,
        workSessionId: wsShip.id,
        sessionCode: wsShip.code,
        cwd: dir,
        permissionMode: 'auto',
      });
      const shipComplete = shipBundle.tools.find((t) => t.name === 'session_complete')!;
      const shipDone = JSON.parse(
        (
          await shipComplete.execute(
            { sessionRef: wsShip.code, verificationSummary: 'typecheck ok' },
            execCtx,
          )
        ).content,
      ) as { ok: boolean; status: string };
      expect(shipDone.ok).toBe(true);
      expect(shipDone.status).toBe('done');

      // 7. $epic auto-syncs explore->plan(waiting) on session_save_plan and plan(done)->execute_tasks(in_progress) on approvePlan
      const wsEpic = app.workSessions.createWorkSession({
        title: '跨模块改造',
        goal: '重构核心状态机',
        preset: 'epic',
        cwd: dir,
      });
      const epicBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: wsEpic.domainId,
        domainSlug: 'personal',
        sessionId: wsEpic.transcriptSessionId,
        workSessionId: wsEpic.id,
        sessionCode: wsEpic.code,
        cwd: dir,
        permissionMode: 'auto',
      });
      const savePlan = epicBundle.tools.find((t) => t.name === 'session_save_plan')!;
      const saveRes = await savePlan.execute(
        {
          sessionRef: wsEpic.code,
          markdown: [
            '## 问题分析',
            '当前缺少分层智者与预设步骤编排，需要补齐完整闭环。',
            '## 实施步骤',
            '1. 扩展领域模型与步骤引擎；2. 补齐动态任务与波次监督。',
            '## 风险与应对',
            '通过 SQLite 自动备份和全量回归测试控制升级风险。',
            '## 验收标准',
            'pnpm typecheck、pnpm test 与 pnpm build 全部通过。',
          ].join('\n'),
        },
        execCtx,
      );
      expect(saveRes.isError).toBe(false);
      const afterPlan = app.workSessions.getWorkSession(wsEpic.id);
      expect(afterPlan.workflowSteps?.find((s) => s.id === 'explore')?.status).toBe('done');
      expect(afterPlan.workflowSteps?.find((s) => s.id === 'plan')?.status).toBe('waiting');

      app.workSessions.approvePlan(wsEpic.id);
      const afterApprove = app.workSessions.getWorkSession(wsEpic.id);
      expect(afterApprove.workflowSteps?.find((s) => s.id === 'plan')?.status).toBe('done');
      expect(afterApprove.workflowSteps?.find((s) => s.id === 'execute_tasks')?.status).toBe(
        'in_progress',
      );
    } finally {
      await app.close();
    }
  });

  it('supports dynamic DAG mutations (insert/split/skip/cycle-reject) and wave-by-wave Sage supervision with worker proposals & task_message', async () => {
    const dir = await makeTempDir('orc-s86-dynamic-');
    const executedKeys: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      // Detect worker execution via Task Execution Brief
      const briefMatch = /Task Execution Brief:\s+\S+\s+·\s+(\S+)/u.exec(req.input);
      if (briefMatch?.[1]) {
        const key = briefMatch[1];
        executedKeys.push(key);
        if (key === 'T1') {
          // Worker T1 uses task_propose to report an extra prerequisite discovered mid-flight
          const proposeTool = (req.extraTools ?? []).find((t) => t.name === 'task_propose');
          expect(proposeTool).toBeDefined();
          const res = await proposeTool!.execute(
            {
              title: '补齐迁移脚本兼容检查',
              objective: '检查旧表空列兼容逻辑',
              rationale: '在 T1 排查中发现旧库缺少默认值',
              roleId: 'fixer',
            },
            { runId: 'r_prop', sessionId: req.sessionId, signal: req.signal },
          );
          expect(res.isError).toBe(false);
        }
        return {
          text: `## Summary\nCompleted ${key} cleanly.\n\n## Artifacts\n- src/${key.toLowerCase()}.ts`,
        };
      }
      // Follow-up task_message chat with a worker
      if (req.input.includes('补充边界单测')) {
        return { text: '已按指导补充边界单测。' };
      }
      return { text: 'OK' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: '动态任务波次监督测试',
        goal: '验证波次执行、Worker 提案采纳与动态 DAG 变更',
        preset: 'epic',
        cwd: dir,
      });

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: ws.domainId,
        domainSlug: 'personal',
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: dir,
        permissionMode: 'auto',
      });
      const byName = new Map(bundle.tools.map((t) => [t.name, t]));
      const execCtx = {
        runId: 'run_s86_wave',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // Seed T1 -> T2 -> T3
      await byName.get('task_set_tree')!.execute(
        {
          sessionRef: ws.code,
          tasks: [
            { key: 'T1', title: '梳理 schema', objective: '分析表结构' },
            { key: 'T2', title: '实现迁移', objective: '编写迁移代码', dependsOn: ['T1'] },
            { key: 'T3', title: '补齐验收', objective: '运行集成测试', dependsOn: ['T2'] },
          ],
        },
        execCtx,
      );

      // 1. task_upsert must reject cycle immediately
      const cycleRes = await byName.get('task_upsert')!.execute(
        { sessionRef: ws.code, key: 'T1', dependsOn: ['T3'] },
        execCtx,
      );
      expect(cycleRes.isError).toBe(true);
      expect(cycleRes.content).toContain('Cycle detected');

      // 2. Wave 1: run ONLY T1 via task_run(mode='next_wave'); WorkSession stays 'active'
      const wave1 = JSON.parse(
        (
          await byName.get('task_run')!.execute(
            { sessionRef: ws.code, mode: 'next_wave', concurrency: 2 },
            execCtx,
          )
        ).content,
      ) as {
        mode: string;
        executed: Array<{ key: string; status: string; summary: string; artifacts: string[] }>;
        pendingProposals: Array<{ id: string; title: string; proposedByTaskId: string }>;
        nextRunnableKeys: string[];
        allDone: boolean;
      };
      expect(wave1.mode).toBe('next_wave');
      expect(wave1.executed.map((e) => e.key)).toEqual(['T1']);
      expect(wave1.executed[0]?.summary).toContain('Completed T1');
      expect(wave1.executed[0]?.artifacts).toEqual(['src/t1.ts']);
      expect(wave1.pendingProposals).toHaveLength(1);
      expect(wave1.pendingProposals[0]?.title).toBe('补齐迁移脚本兼容检查');
      expect(wave1.pendingProposals[0]?.proposedByTaskId).toBe('T1');
      expect(wave1.nextRunnableKeys).toEqual(['T2']);
      expect(wave1.allDone).toBe(false);
      expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

      // 3. Sage adopts T1's proposal and splices it between T1 and T2 (key T1B)
      const adopted = JSON.parse(
        (
          await byName.get('task_adopt_proposal')!.execute(
            {
              sessionRef: ws.code,
              proposalRef: wave1.pendingProposals[0]!.id,
              action: 'adopt',
              key: 'T1B',
              afterTaskKeys: ['T1'],
              beforeTaskKeys: ['T2'],
            },
            execCtx,
          )
        ).content,
      ) as { task: { key: string; status: string; dependsOn: string[] }; rewiredTasks: Array<{ key: string; dependsOn: string[] }> };
      expect(adopted.task.key).toBe('T1B');
      expect(adopted.task.status).toBe('pending');
      expect(adopted.task.dependsOn).toEqual(['T1']);
      expect(adopted.rewiredTasks).toEqual([expect.objectContaining({ key: 'T2', dependsOn: ['T1B'] })]);

      // 4. Sage dynamically splits unfinished T2 into T2A -> T2B while keeping completed T1 untouched!
      const splitRes = JSON.parse(
        (
          await byName.get('task_split')!.execute(
            {
              sessionRef: ws.code,
              taskRef: 'T2',
              subTasks: [
                { key: 'T2A', title: '迁移 SQL', objective: '编写 ALTER TABLE' },
                { key: 'T2B', title: 'CRUD 适配', objective: '更新读写映射' },
              ],
            },
            execCtx,
          )
        ).content,
      ) as {
        originalTask: { key: string; status: string };
        subTasks: Array<{ key: string; dependsOn: string[]; origin: string }>;
        rewiredTasks: Array<{ key: string; dependsOn: string[] }>;
      };
      expect(splitRes.originalTask.status).toBe('skipped');
      expect(splitRes.subTasks.map((s) => ({ key: s.key, deps: s.dependsOn, origin: s.origin }))).toEqual([
        { key: 'T2A', deps: ['T1B'], origin: 'dynamic' },
        { key: 'T2B', deps: ['T2A'], origin: 'dynamic' },
      ]);
      expect(splitRes.rewiredTasks).toEqual([expect.objectContaining({ key: 'T3', dependsOn: ['T2B'] })]);
      // Completed T1 is preserved!
      expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')?.status).toBe('done');

      // 5. Sage inserts a remediation task T2C between T2B and T3 via task_insert
      const inserted = JSON.parse(
        (
          await byName.get('task_insert')!.execute(
            {
              sessionRef: ws.code,
              key: 'T2C',
              title: '检查索引',
              afterTaskKeys: ['T2B'],
              beforeTaskKeys: ['T3'],
            },
            execCtx,
          )
        ).content,
      ) as { task: { key: string; dependsOn: string[] }; rewiredTasks: Array<{ key: string; dependsOn: string[] }> };
      expect(inserted.task.dependsOn).toEqual(['T2B']);
      expect(inserted.rewiredTasks).toEqual([expect.objectContaining({ key: 'T3', dependsOn: ['T2C'] })]);

      // 6. Sage skips T2C dynamically -> T3 unblocks after T2B
      const skipped = JSON.parse(
        (
          await byName.get('task_skip')!.execute(
            { sessionRef: ws.code, taskRef: 'T2C', reason: 'Index already covered by v16' },
            execCtx,
          )
        ).content,
      ) as { task: { key: string; status: string } };
      expect(skipped.task.status).toBe('skipped');

      // 7. Wave 2 runs T1B (newly adopted), Wave 3 runs T2A, Wave 4 runs T2B, Wave 5 runs T3
      const wave2 = JSON.parse(
        (await byName.get('task_run')!.execute({ sessionRef: ws.code, mode: 'next_wave' }, execCtx))
          .content,
      ) as { executed: Array<{ key: string }>; nextRunnableKeys: string[] };
      expect(wave2.executed.map((e) => e.key)).toEqual(['T1B']);
      expect(wave2.nextRunnableKeys).toEqual(['T2A']);

      const wave3 = JSON.parse(
        (await byName.get('task_run')!.execute({ sessionRef: ws.code, mode: 'next_wave' }, execCtx))
          .content,
      ) as { executed: Array<{ key: string }>; nextRunnableKeys: string[] };
      expect(wave3.executed.map((e) => e.key)).toEqual(['T2A']);
      expect(wave3.nextRunnableKeys).toEqual(['T2B']);

      const wave4 = JSON.parse(
        (await byName.get('task_run')!.execute({ sessionRef: ws.code, mode: 'next_wave' }, execCtx))
          .content,
      ) as { executed: Array<{ key: string }>; nextRunnableKeys: string[] };
      expect(wave4.executed.map((e) => e.key)).toEqual(['T2B']);
      expect(wave4.nextRunnableKeys).toEqual(['T3']);

      // 8. Sage sends targeted follow-up guidance to worker T2B via task_message
      const msgRes = JSON.parse(
        (
          await byName.get('task_message')!.execute(
            { sessionRef: ws.code, taskRef: 'T2B', message: '请补充边界单测' },
            execCtx,
          )
        ).content,
      ) as { taskKey: string; reply: string };
      expect(msgRes.taskKey).toBe('T2B');
      expect(msgRes.reply).toContain('补充边界单测');

      const wave5 = JSON.parse(
        (await byName.get('task_run')!.execute({ sessionRef: ws.code, mode: 'next_wave' }, execCtx))
          .content,
      ) as { executed: Array<{ key: string }>; allDone: boolean };
      expect(wave5.executed.map((e) => e.key)).toEqual(['T3']);
      expect(wave5.allDone).toBe(true);
      expect(executedKeys).toEqual(['T1', 'T1B', 'T2A', 'T2B', 'T3']);
    } finally {
      await app.close();
    }
  });

  it('wires default runtime MCP bridge providers into session_dispatch and task_worker runs, and renders workflow rail + dynamic badges in MissionStrip', async () => {
    const dir = await makeTempDir('orc-s86-mcp-ui-');
    const seenMcpScopes: Array<{ readonly mode: string; readonly env?: Readonly<Record<string, string>> }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const mode = req.input.includes('# Task Execution Brief:') ? 'task_worker' : 'work_session';
      seenMcpScopes.push({ mode, ...(req.extraEnvOverrides ? { env: req.extraEnvOverrides } : {}) });
      return { text: '## Summary\nDone.\n\n## Artifacts\n- none' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);

      // Register process-level fallback MCP bridge providers (as TUI/REPL do on OrcIpcServer start)
      app.workSessionRunner.setDefaultRuntimeProviders({
        buildMcpBridge: (ws) => ({
          mcpServers: [{ name: 'orc', command: 'node', args: ['bin', 'mcp-bridge'] }],
          extraEnvOverrides: {
            ORC_IPC_WORK_SESSION_ID: ws.id,
            ORC_IPC_SESSION_CODE: ws.code,
          },
        }),
      });
      app.sessionTasks.setDefaultTaskMcpBridgeProvider((ws, task) => ({
        mcpServers: [{ name: 'orc', command: 'node', args: ['bin', 'mcp-bridge'] }],
        extraEnvOverrides: {
          ORC_IPC_WORK_SESSION_ID: ws.id,
          ORC_IPC_SESSION_CODE: ws.code,
          ORC_IPC_TASK_KEY: task.key ?? task.id,
        },
      }));

      // 1. Main calls session_dispatch (without explicit buildMcpBridge) -> WorkSession inherits default MCP bridge!
      const mainSession = app.chat.getOrCreateMainSession('personal', dir);
      const mainBundle = app.plugins.resolve({
        mode: 'main',
        domainId: mainSession.domainId,
        domainSlug: 'personal',
        sessionId: mainSession.id,
        cwd: dir,
        permissionMode: 'auto',
      });
      const dispatchTool = mainBundle.tools.find((t) => t.name === 'session_dispatch')!;
      const dispatched = JSON.parse(
        (
          await dispatchTool.execute(
            {
              title: '修复并测试',
              prompt: '定位并修复接口报错',
              preset: 'fix',
              complexity: 'medium',
            },
            { runId: 'r_disp', sessionId: mainSession.id, signal: new AbortController().signal },
          )
        ).content,
      ) as { id: string; code: string };
      await app.workSessionRunner.waitForSessions([dispatched.id]);

      const ws = app.workSessions.getWorkSession(dispatched.id);
      const wsScope = seenMcpScopes.find((s) => s.mode === 'work_session');
      expect(wsScope?.env?.['ORC_IPC_WORK_SESSION_ID']).toBe(ws.id);
      expect(wsScope?.env?.['ORC_IPC_SESSION_CODE']).toBe(ws.code);

      // 2. Run a task worker -> inherits scoped task_worker MCP bridge!
      app.sessionTasks.insertDynamicTask(ws.id, { key: 'T1', title: '动态定位任务', objective: '定位原因' });
      const prop = app.sessionTasks.proposeDynamicTask(ws.id, {
        title: '补充边界保护',
        proposedByTaskRef: 'T1',
      });
      await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
      const workerScope = seenMcpScopes.find((s) => s.mode === 'task_worker');
      expect(workerScope?.env?.['ORC_IPC_WORK_SESSION_ID']).toBe(ws.id);
      expect(workerScope?.env?.['ORC_IPC_TASK_KEY']).toBe('T1');

      // 3. MissionStrip renders workflow step rail & dynamic/proposal badges
      const rail = buildWorkflowStepRail(ws);
      expect(rail?.map((n) => n.label)).toEqual(['reproduce', 'diagnose', 'fix', 'verify']);

      const tree = app.sessionTasks.getTree('work_session', ws.id);
      const strip = new MissionStripComponent({
        session: ws,
        tasks: tree.flat,
        taskTree: tree,
        runningSinceByTaskKey: new Map(),
        activeToolByTaskKey: new Map(),
        expandDetails: true,
      });
      const rendered = strip.render(120).join('\n');
      expect(rendered).toContain('reproduce');
      expect(rendered).toContain('diagnose');
      expect(rendered).toContain('+dyn');
      expect(rendered).toContain('?prop');
      expect(prop.status).toBe('waiting_approval');

      // 4. Policy parser supports complexity=
      const parsedPolicy = parseWorkSessionPolicyArguments('sage preset=fix complexity=complex');
      expect(parsedPolicy.patch).toEqual({
        style: 'sage',
        preset: 'fix',
        complexity: 'complex',
      });
    } finally {
      await app.close();
    }
  });
});
