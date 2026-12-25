import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController, classifyBusySubmission } from '../src/cli/tui/app.js';
import {
  OrcAutocompleteProvider,
  parseTaskPolicyArguments,
} from '../src/cli/tui/commands.js';
import {
  buildDynamicStageRail,
  evaluateTaskTransition,
  formatTaskPolicyCompact,
  formatTaskPresetBadge,
  isTaskWorkspaceWriteGated,
  normalizeStoredTaskPolicy,
  parsePresetLaunchArgs,
  parseTaskPhaseGateStrict,
  resolvePresetLaunchConfig,
  TASK_LAUNCH_PRESETS,
} from '../src/domain/types.js';
import { createOrchestratorPlugin } from '../src/plugins/orchestrator-plugin.js';
import type { PluginToolTier } from '../src/plugins/types.js';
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 132, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  sendInput(data: string): void {
    this.onInput?.(data);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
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

describe('Slice 37: Task Launch Presets ($ship / $shape / $fix / $epic / $research) & Dynamic Workspace Phase Gates', () => {
  it('resolves all 5 presets, enforces state-machine phase gates, and renders policy-aware stage rails & badges', () => {
    expect(TASK_LAUNCH_PRESETS.map((p) => p.command)).toEqual([
      'ship',
      'shape',
      'fix',
      'epic',
      'research',
    ]);

    const ship = resolvePresetLaunchConfig('ship');
    expect(ship.tier).toBe('simple');
    expect(ship.policy).toEqual({
      planMode: 'none',
      executionMode: 'direct',
      verificationMode: 'quick',
      preset: 'ship',
    });
    expect(formatTaskPolicyCompact(ship.policy)).toBe('none/direct/quick');
    expect(formatTaskPresetBadge(ship.policy, 'running')).toBe('ship');

    const shape = resolvePresetLaunchConfig('shape');
    expect(shape.tier).toBe('medium');
    expect(shape.policy.phaseGate).toBeUndefined();
    expect(shape.policy.requireExplore).toBe(true);
    expect(formatTaskPolicyCompact(shape.policy)).toBe('light/direct/strict+explore');
    expect(formatTaskPresetBadge(shape.policy, 'exploring')).toBe(t('task.preset.badge.shapeAlign'));
    expect(formatTaskPresetBadge(shape.policy, 'running')).toBe('shape');

    // $shape no longer enforces a mechanical intent_confirm lock — direct exploring -> running works once aligned
    const shapeRunEval = evaluateTaskTransition(
      { status: 'exploring', tier: shape.tier, policy: shape.policy },
      'running',
    );
    expect(shapeRunEval.allowed).toBe(true);
    expect(isTaskWorkspaceWriteGated({ status: 'exploring', policy: shape.policy })).toBe(false);

    // Legacy stored SQLite policy_json containing retired 'intent_confirm' normalizes cleanly to unlocked
    const legacyShapePolicy = normalizeStoredTaskPolicy(
      {
        planMode: 'light',
        executionMode: 'direct',
        verificationMode: 'strict',
        requireExplore: true,
        preset: 'shape',
        phaseGate: 'intent_confirm',
      },
      'medium',
    );
    expect(legacyShapePolicy.phaseGate).toBeUndefined();
    expect(isTaskWorkspaceWriteGated({ status: 'exploring', policy: legacyShapePolicy })).toBe(false);
    expect(formatTaskPresetBadge(legacyShapePolicy, 'exploring')).toBe(t('task.preset.badge.shapeAlign'));
    expect(() => parseTaskPhaseGateStrict('intent_confirm')).toThrow(/none, plan_approval, readonly_only/u);

    const shapeRail = buildDynamicStageRail(
      { status: 'exploring', policy: shape.policy },
      undefined,
      [],
    );
    expect(shapeRail.map((n) => n.label)).toContain('Align');

    const fix = resolvePresetLaunchConfig('fix');
    expect(fix.tier).toBe('medium');
    expect(fix.policy.requireExplore).toBe(true);
    expect(fix.policy.verificationMode).toBe('strict');
    expect(fix.policy.phaseGate).toBeUndefined();

    const epic = resolvePresetLaunchConfig('epic');
    expect(epic.tier).toBe('complex');
    expect(epic.policy.planMode).toBe('formal');
    expect(epic.policy.executionMode).toBe('dag');
    expect(epic.policy.phaseGate).toBe('plan_approval');
    expect(formatTaskPresetBadge(epic.policy, 'exploring')).toBe(t('task.preset.badge.epicReview'));
    expect(formatTaskPresetBadge(epic.policy, 'approved')).toBe('epic');
    expect(
      isTaskWorkspaceWriteGated(
        { status: 'exploring', policy: epic.policy },
        { hasApprovedPlan: false },
      ),
    ).toBe(true);
    expect(
      isTaskWorkspaceWriteGated(
        { status: 'exploring', policy: epic.policy },
        { hasApprovedPlan: true },
      ),
    ).toBe(false);

    const research = resolvePresetLaunchConfig('research');
    expect(research.tier).toBe('simple');
    expect(research.policy.phaseGate).toBe('readonly_only');
    expect(formatTaskPolicyCompact(research.policy)).toBe('none/direct/quick+explore+ro');
    expect(formatTaskPresetBadge(research.policy, 'exploring')).toBe(t('task.preset.badge.researchRo'));

    // readonly_only blocks running, permits exploring -> verifying & exploring -> completed
    expect(
      evaluateTaskTransition(
        { status: 'exploring', tier: research.tier, policy: research.policy },
        'running',
      ).allowed,
    ).toBe(false);
    expect(
      evaluateTaskTransition(
        { status: 'exploring', tier: research.tier, policy: research.policy },
        'verifying',
      ).allowed,
    ).toBe(true);
    expect(
      evaluateTaskTransition(
        { status: 'exploring', tier: research.tier, policy: research.policy },
        'completed',
      ).allowed,
    ).toBe(true);

    const researchRail = buildDynamicStageRail(
      { status: 'exploring', policy: research.policy },
      undefined,
      [],
    );
    expect(researchRail.map((n) => n.label)).toEqual(['Draft', 'Explore', 'Done']);

    // Argument parsing helper
    expect(parsePresetLaunchArgs('')).toBeNull();
    expect(parsePresetLaunchArgs('修复登录超时 :: 仅限 OAuth 回调')).toEqual({
      title: '修复登录超时',
      problem: '修复登录超时\n\n仅限 OAuth 回调',
      prompt: '修复登录超时\n\n仅限 OAuth 回调',
    });
  });

  it('mechanically locks workspace writes & side-effect plugins under phaseGate while allowing orchestrator_plan tools, and unlocks dynamically mid-turn', async () => {
    const tiers: Record<string, PluginToolTier> = {
      orch_list_tasks: 'readonly',
      todo_upsert: 'tracking',
      orch_save_plan: 'orchestrator_plan',
      orch_update_task_policy: 'orchestrator_plan',
      orch_complete_task: 'orchestrator_plan',
      orch_delegate_role: 'side_effect',
      orc_exec_command: 'side_effect',
    };
    const toolTierResolver = (name: string) => tiers[name.toLowerCase()];

    const sig = new AbortController().signal;

    for (const mode of ['auto', 'ask'] as const) {
      let gated = true;
      let askCalled = false;
      const handler = buildPermissionHandler({
        mode,
        isWorkspaceReadOnly: () => gated,
        toolTierResolver,
        onAsk: async () => {
          askCalled = true;
          return 'allow_once';
        },
      });

      // Read-only workspace tool -> allowed without prompting
      expect(
        (await handler({ requestId: 'r1', toolName: 'read_file', toolKind: 'read' }, sig)).outcome,
      ).toBe('allow');

      // Workspace write & shell execution -> hard-denied (never prompts or auto-allows)
      const writeDenied = await handler(
        {
          requestId: 'r2',
          toolName: 'write_file',
          toolKind: 'edit',
        },
        sig,
      );
      expect(writeDenied.outcome).toBe('deny');
      expect(writeDenied.reason).toBe('workspace_readonly_phase_gate');

      const execDenied = await handler(
        {
          requestId: 'r3',
          toolName: 'run_command',
          toolKind: 'execute',
        },
        sig,
      );
      expect(execDenied.outcome).toBe('deny');
      expect(execDenied.reason).toBe('workspace_readonly_phase_gate');

      // orchestrator_plan, tracking, readonly & read-only orc_exec_command -> ALLOWED
      expect(
        (await handler({ requestId: 'r4', toolName: 'orch_save_plan' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (await handler({ requestId: 'r5', toolName: 'orch_update_task_policy' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (await handler({ requestId: 'r6', toolName: 'orch_complete_task' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (await handler({ requestId: 'r7', toolName: 'todo_upsert' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (
          await handler(
            {
              requestId: 'r8',
              toolName: 'orc_exec_command',
              input: { command: '$task list' },
            },
            sig,
          )
        ).outcome,
      ).toBe('allow');

      // side_effect plugins -> DENIED while gated
      const delegateDenied = await handler(
        {
          requestId: 'r9',
          toolName: 'orch_delegate_role',
        },
        sig,
      );
      expect(delegateDenied.outcome).toBe('deny');
      expect(delegateDenied.reason).toBe('plugin_denied_in_phase_gate');
      expect(askCalled).toBe(false);

      // Simulate mid-turn unlock via orch_update_task_policy({ phaseGate: 'none' })
      gated = false;
      const writeUnlocked = await handler(
        {
          requestId: 'r10',
          toolName: 'write_file',
          toolKind: 'edit',
        },
        sig,
      );
      expect(writeUnlocked.outcome).toBe('allow');
      expect(askCalled).toBe(mode === 'ask');
    }
  });

  it('drives full preset background lifecycles ($ship, $shape align->unlock, $fix explore-first, $epic approval gate, $research readonly) and emits ACP gate-unlock directives', async () => {
    const dir = await makeTempDir('orc-s37-lifecycle-');
    const captured: Array<{
      readonly req: ExecuteAgentRequest;
      readonly gatedBefore: boolean;
    }> = [];
    const bridge = new FakeBridge(async (req) => {
      const gatedBefore = Boolean(req.isWorkspaceReadOnly?.());
      captured.push({ req, gatedBefore });

      if (req.input.includes('实现灰度开关')) {
        return {
          text: [
            '已只读核实配置入口。请拍板方案：',
            '- [1] (推荐) 配置文件 + 内存热重载',
            '- [2] 走数据库动态开关表',
          ].join('\n'),
        };
      }
      if (req.input.includes('选 1：配置文件')) {
        const updateTool = req.extraTools?.find((t) => t.name === 'orch_update_task_policy');
        const transitionTool = req.extraTools?.find((t) => t.name === 'orch_transition_task');
        expect(req.isWorkspaceReadOnly?.()).toBe(false);
        await updateTool!.execute({ tier: 'simple', reason: 'User confirmed option 1' });
        await transitionTool!.execute({ toStatus: 'running', reason: 'Start implementing option 1' });
        return { text: '已按方案 1 完成实施并通过测试。' };
      }
      return { text: `Done: ${req.input.slice(0, 40)}` };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      // 1. $ship starts immediately in running, then verifying after turn
      const shipHandle = app.backgroundTasks.dispatchTaskTurn({
        preset: 'ship',
        title: '修 README 拼写',
        problem: '修 README 拼写',
        input: '修 README 拼写',
        cwd: dir,
      });
      expect(shipHandle.task.status).toBe('running');
      expect(shipHandle.task.policy.preset).toBe('ship');
      const shipDone = await shipHandle.promise;
      expect(shipDone.status).toBe('verifying');
      expect(captured[0]!.gatedBefore).toBe(false);
      expect(captured[0]!.req.systemPrompt).toContain('Task Launch Preset: $ship');

      // 2. $shape starts in exploring without mechanical write gate, produces awaiting_action handoff with [1]/[2] choices,
      // and flows directly into running on Turn 2 when user confirms option 1 without $policy gate=none ceremony
      const shapeHandle = app.backgroundTasks.dispatchTaskTurn({
        preset: 'shape',
        title: '实现灰度开关',
        problem: '实现灰度开关',
        input: '实现灰度开关',
        cwd: dir,
      });
      expect(shapeHandle.task.status).toBe('exploring');
      expect(shapeHandle.task.policy.phaseGate).toBeUndefined();
      const shapeAfterT1 = await shapeHandle.promise;
      expect(shapeAfterT1.status).toBe('exploring');
      expect(captured[1]!.gatedBefore).toBe(false);
      expect(captured[1]!.req.systemPrompt).toContain('Task Launch Preset: $shape');

      const shapeHandoff = app.handoffs.getLatestForTask(shapeAfterT1.id);
      expect(shapeHandoff?.outcome).toBe('awaiting_action');
      expect(shapeHandoff?.quickActions?.some((a) => a.id === '1' && a.recommended)).toBe(true);
      expect(shapeHandoff?.quickActions?.some((a) => a.id === '2')).toBe(true);
      expect(shapeHandoff?.quickActions?.find((a) => a.id === 'done')?.recommended).toBeFalsy();

      // Turn 2: user confirms option 1 -> agent unlocks phaseGate -> running -> verifying
      const shapeFollow = app.backgroundTasks.dispatchTaskTurn({
        taskRef: shapeAfterT1.id,
        input: '选 1：配置文件 + 内存热重载',
        cwd: dir,
      });
      const shapeAfterT2 = await shapeFollow.promise;
      expect(shapeAfterT2.policy.phaseGate).toBeUndefined();
      expect(shapeAfterT2.tier).toBe('simple');
      expect(shapeAfterT2.status).toBe('verifying');

      // 3. $fix enters exploring first (does NOT skip directly to running)
      const fixHandle = app.backgroundTasks.dispatchTaskTurn({
        preset: 'fix',
        title: '修复退出码异常',
        problem: '修复退出码异常',
        input: '修复退出码异常',
        cwd: dir,
      });
      expect(fixHandle.task.status).toBe('exploring');
      expect(fixHandle.task.policy.requireExplore).toBe(true);
      expect(fixHandle.task.policy.verificationMode).toBe('strict');
      await fixHandle.promise;

      // 4. $epic enters exploring with write gate locked until 4-section plan approved
      const epicHandle = app.backgroundTasks.dispatchTaskTurn({
        preset: 'epic',
        title: '重构存储层支持多后端',
        problem: '重构存储层支持多后端',
        input: '重构存储层支持多后端',
        cwd: dir,
      });
      expect(epicHandle.task.status).toBe('exploring');
      expect(epicHandle.task.policy.phaseGate).toBe('plan_approval');
      await epicHandle.promise;
      expect(captured[captured.length - 1]!.gatedBefore).toBe(true);

      // Downgrading planMode clears stale plan_approval gate cleanly
      const downgradedEpic = app.planner.updateTaskPolicy(epicHandle.task.id, { planMode: 'light' });
      expect(downgradedEpic.policy.phaseGate).toBeUndefined();

      // 5. $research enters exploring with readonly_only gate, reconciles Turn 1 -> verifying, and completes directly
      const researchHandle = app.backgroundTasks.dispatchTaskTurn({
        preset: 'research',
        title: '调研 SQLite FTS5 索引性能',
        problem: '调研 SQLite FTS5 索引性能',
        input: '调研 SQLite FTS5 索引性能',
        cwd: dir,
      });
      expect(researchHandle.task.status).toBe('exploring');
      expect(researchHandle.task.policy.phaseGate).toBe('readonly_only');
      const researchAfterT1 = await researchHandle.promise;
      expect(researchAfterT1.status).toBe('verifying');
      expect(captured[captured.length - 1]!.gatedBefore).toBe(true);
      const completedResearch = app.planner.completeTask(researchAfterT1.id, {
        verificationSummary: '调研报告已确认',
      });
      expect(completedResearch.status).toBe('completed');

      // Legacy SQLite row containing retired phaseGate='intent_confirm' reads cleanly as unlocked
      const legacyRowTask = app.planner.createTask({
        title: '存量 intent_confirm 兼容测试',
        problem: '验证旧 DB 记录读取自动归一化',
        preset: 'shape',
        cwd: dir,
      });
      const rawDb = (
        app.store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): void } } }
      ).db;
      rawDb
        .prepare('UPDATE tasks SET status = ?, policy_json = ? WHERE id = ?')
        .run(
          'exploring',
          JSON.stringify({
            planMode: 'light',
            executionMode: 'direct',
            verificationMode: 'strict',
            requireExplore: true,
            preset: 'shape',
            phaseGate: 'intent_confirm',
          }),
          legacyRowTask.id,
        );
      const reloadedLegacy = app.planner.getTask(legacyRowTask.id);
      expect(reloadedLegacy.policy.phaseGate).toBeUndefined();
      expect(reloadedLegacy.policy.preset).toBe('shape');
      expect(isTaskWorkspaceWriteGated(reloadedLegacy)).toBe(false);
      expect(app.planner.getAllowedNextStatuses(reloadedLegacy.id)).toContain('running');

      // 6. Continuing ACP session receives phase-gate unlock turn directive
      const acpTask = app.planner.createTask({
        title: 'ACP 门禁切换测试',
        problem: 'ACP 门禁切换测试',
        preset: 'shape',
        cwd: dir,
      });
      const acpBinding = { harnessKind: 'acp' as const, acpAgentId: 'opencode', permissionMode: 'auto' as const };
      const turn1Inputs: string[] = [];
      const acpBridge = new FakeBridge(async (req) => {
        turn1Inputs.push(req.input);
        return { text: 'ok' };
      });
      const acpApp = createOrcApp({ orcHome: await makeTempDir('orc-s37-acp-'), bridge: acpBridge });
      try {
        acpApp.agents.updateHarnixSettings({
          ...acpApp.agents.getHarnixSettings(),
          acp: {
            ...acpApp.agents.getHarnixSettings().acp,
            agents: {
              opencode: {
                id: 'opencode',
                name: 'OpenCode',
                command: 'opencode',
                args: ['acp'],
                enabled: true,
                envPassthrough: [],
                permission: { readonlyOnly: false, autoApproveRead: true, allowTools: [], denyTools: [] },
              },
            },
          },
        });
        const t = acpApp.planner.createTask({
          title: 'ACP research task',
          problem: 'ACP research task',
          preset: 'research',
          cwd: dir,
          binding: acpBinding,
        });
        await acpApp.chat.sendMessage({
          sessionId: t.orchestratorSessionId,
          input: '先看下代码',
          agentMode: 'orchestrator',
          activeTaskId: t.id,
          activeTaskCode: t.code,
          overrideBinding: acpBinding,
        });
        acpApp.planner.updateTaskPolicy(t.id, { phaseGate: 'none' });
        await acpApp.chat.sendMessage({
          sessionId: t.orchestratorSessionId,
          input: '按方案 1 执行',
          agentMode: 'orchestrator',
          activeTaskId: t.id,
          activeTaskCode: t.code,
          overrideBinding: acpBinding,
        });
        expect(turn1Inputs[0]).toBe('先看下代码');
        expect(turn1Inputs[1]).toContain('[Task Phase Gate Unlocked: readonly_only -> none]');
        expect(turn1Inputs[1]).toContain('按方案 1 执行');
        // Persisted user message stays clean without non-persisted directive
        const msgs = acpApp.chat.listMessages(t.orchestratorSessionId);
        expect(msgs.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
          '先看下代码',
          '按方案 1 执行',
        ]);
      } finally {
        await acpApp.close();
      }
      expect(acpTask.policy.preset).toBe('shape');
    } finally {
      await app.close();
    }
  });

  it('wires TUI autocomplete, busy dispatch, slash execution, badges, REPL, CLI, and Orchestrator plugin tools', async () => {
    const dir = await makeTempDir('orc-s37-surfaces-');
    const signal = new AbortController().signal;

    // 1. Autocomplete exposes all 5 preset commands in both Orchestrator & Chat modes,
    // and $policy completes gate= & preset= tokens
    for (const mode of ['orchestrator', 'chat'] as const) {
      const ac = new OrcAutocompleteProvider({
        cwd: dir,
        activeMode: mode,
        activeTask: { code: 'P-1', title: 'Demo', status: 'exploring' },
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['personal'],
        taskCodes: ['P-1'],
        subtaskKeys: [],
        providerIds: ['openai'],
      });
      const sug = await ac.getSuggestions(['$'], 0, 1, { signal });
      const names = (sug?.items ?? []).map((i) => i.value);
      for (const cmd of ['ship', 'shape', 'fix', 'epic', 'research']) {
        expect(names).toContain(cmd);
      }

      const policyGateSug = await ac.getSuggestions(['$policy gate='], 0, 13, { signal });
      const gateLabels = (policyGateSug?.items ?? []).map((i) => i.label);
      expect(gateLabels).toContain('gate=none');
      expect(gateLabels).toContain('gate=plan_approval');
      expect(gateLabels).toContain('gate=readonly_only');
      expect(gateLabels).not.toContain('gate=intent_confirm');
    }

    expect(parseTaskPolicyArguments('preset=shape gate=none explore=false confirmed')).toEqual({
      patch: { preset: 'shape', phaseGate: 'none', requireExplore: false },
      reason: 'confirmed',
    });

    // 2. Busy submission classifies all 5 preset commands as immediate (non-blocking)
    for (const cmd of ['ship', 'shape', 'fix', 'epic', 'research']) {
      expect(classifyBusySubmission(`$${cmd} test task`)).toEqual({
        kind: 'immediate',
        affectsNextTurn: false,
      });
    }

    // 3. TUI controller executes $ship / $shape / bare warning / $task bg --preset / renders badges
    const bridge = new FakeBridge(async (req) => ({ text: `ok: ${req.input.slice(0, 30)}` }));
    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);
      const terminal = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal });
      const handleSlash = (cmd: string) =>
        (ctrl as unknown as { handleSlashCommand(s: string): Promise<void> }).handleSlashCommand(cmd);

      // Bare $shape shows usage warning and does NOT create an empty task
      await handleSlash('$shape');
      expect(app.planner.listTasks('personal')).toHaveLength(0);
      const warnNotice = ctrl.feed.getItems().at(-1);
      expect(warnNotice?.kind === 'notice' && warnNotice.title).toContain('Usage: $shape');

      // $ship creates a simple fast-delivery background task without hijacking focus
      await handleSlash('$ship 修复按钮文案 :: 改为“保存”');
      await waitFor(() => app.backgroundTasks.getRunningCount() === 0);
      const tasksAfterShip = app.planner.listTasks('personal');
      expect(tasksAfterShip).toHaveLength(1);
      expect(tasksAfterShip[0]!.policy.preset).toBe('ship');
      expect(tasksAfterShip[0]!.tier).toBe('simple');
      expect(tasksAfterShip[0]!.title).toBe('修复按钮文案');

      // $shape from Chat mode still dispatches non-blocking background task in exploring without write gate
      await handleSlash('$switch chat');
      await handleSlash('$shape 重做首页布局');
      await waitFor(() => app.backgroundTasks.getRunningCount() === 0);
      const shapeTask = app.planner.listTasks('personal').find((t) => t.policy.preset === 'shape');
      expect(shapeTask).toBeDefined();
      expect(shapeTask!.status).toBe('exploring');
      expect(shapeTask!.policy.phaseGate).toBeUndefined();

      // Focus shapeTask and verify MissionStrip & TaskSidebar render compact preset badge without $policy gate=none ceremony
      await handleSlash(`$task use ${shapeTask!.code}`);
      const stripText = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
      expect(stripText).toContain(`[${t('task.preset.badge.shapeAlign')}]`);
      expect(stripText).toContain(t('tui.mission.gateIntentConfirm').split('·')[0]!.trim());
      expect(stripText).not.toContain('$policy gate=none');
      const sidebarText = stripAnsi(ctrl.taskSidebar.render(34).join('\n'));
      expect(sidebarText).toContain(t('task.preset.badge.shapeAlign'));

      // $task bg --preset fix and $task new --preset epic
      await handleSlash('$task bg --preset fix 排查内存泄漏');
      await waitFor(() => app.backgroundTasks.getRunningCount() === 0);
      expect(
        app.planner.listTasks('personal').some((t) => t.policy.preset === 'fix' && t.tier === 'medium'),
      ).toBe(true);

      await handleSlash('$task new --preset epic 多租户权限架构');
      const epicTask = app.planner.listTasks('personal').find((t) => t.policy.preset === 'epic');
      expect(epicTask?.policy.phaseGate).toBe('plan_approval');
      expect(epicTask?.tier).toBe('complex');

      // 4. Plugin tools support preset & phaseGate
      const plugin = createOrchestratorPlugin(app);
      const domain = app.domains.resolve('personal');
      const tools = plugin.createTools({
        mode: 'orchestrator',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'sess_test',
        cwd: dir,
        permissionMode: 'auto',
      });
      const createTool = tools.find((t) => t.name === 'orch_create_task')!;
      const createRes = JSON.parse(
        (await createTool.execute({ title: '插件建单', problem: '验证 preset', preset: 'shape' })).content,
      ) as { ok: boolean; task: { code: string; policy: { preset: string; phaseGate?: string } } };
      expect(createRes.ok).toBe(true);
      expect(createRes.task.policy.preset).toBe('shape');
      expect(createRes.task.policy.phaseGate).toBeUndefined();

      const dispatchTool = tools.find((t) => t.name === 'orch_dispatch_task')!;
      const dispatchRes = JSON.parse(
        (await dispatchTool.execute({ prompt: '调研插件性能', preset: 'research' })).content,
      ) as { ok: boolean; taskCode: string; policy: { preset: string; phaseGate: string } };
      expect(dispatchRes.ok).toBe(true);
      expect(dispatchRes.policy.preset).toBe('research');
      expect(dispatchRes.policy.phaseGate).toBe('readonly_only');
      await waitFor(() => app.backgroundTasks.getRunningCount() === 0);

      // 5. Plain REPL handles $ship and bare $fix cleanly
      const replInput = new PassThrough();
      const replOutput = new PassThrough();
      let replOut = '';
      const origReplWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      const sendReplLine = async (line: string, delayMs = 25) => {
        replInput.write(`${line}\n`);
        await new Promise((r) => setTimeout(r, delayMs));
      };
      try {
        const replPromise = startChatRepl(app, {
          domainSlug: 'personal',
          cwd: dir,
          input: replInput,
          output: replOutput,
        });
        await new Promise((r) => setTimeout(r, 25));
        await sendReplLine('$fix');
        replInput.write('$ship REPL快速改动\n');
        await waitFor(() =>
          app.planner.listTasks('personal').some(
            (t) => t.title === 'REPL快速改动' && t.status === 'verifying',
          ),
        );
        await new Promise((r) => setTimeout(r, 30));
        await sendReplLine('$exit');
        await replPromise;
      } finally {
        process.stdout.write = origReplWrite;
      }
      expect(replOut).toContain('Usage: $fix');
      expect(replOut).toContain('Launched $ship task');
      expect(
        app.planner.listTasks('personal').some((t) => t.title === 'REPL快速改动' && t.policy.preset === 'ship'),
      ).toBe(true);
    } finally {
      await app.close();
    }

    // 6. CLI `orc task new --preset` and `orc task policy --phase-gate`
    const cliDir = await makeTempDir('orc-s37-cli-');
    let cliOut = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      cliOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => createOrcApp({ orcHome: cliDir, bridge }));
      await cli.parseAsync(['node', 'orc', 'task', 'new', 'CLI调研任务', '--preset', 'research', '--json']);
      const created = JSON.parse(cliOut) as { code: string; policy: { preset: string; phaseGate?: string } };
      expect(created.policy.preset).toBe('research');
      expect(created.policy.phaseGate).toBe('readonly_only');

      cliOut = '';
      const cli2 = buildCli(() => createOrcApp({ orcHome: cliDir, bridge }));
      await cli2.parseAsync([
        'node',
        'orc',
        'task',
        'policy',
        created.code,
        '--phase-gate',
        'none',
        '--json',
      ]);
      const updated = JSON.parse(cliOut) as {
        task: { policy: { preset: string; phaseGate?: string } };
        allowedNextStatuses: string[];
      };
      expect(updated.task.policy.phaseGate).toBeUndefined();
      expect(updated.allowedNextStatuses).toContain('running');
    } finally {
      process.stdout.write = origWrite;
    }
  });
});
