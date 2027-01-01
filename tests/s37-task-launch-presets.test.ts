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
  parseWorkSessionPolicyArguments,
} from '../src/cli/tui/commands.js';
import {
  buildDynamicStageRail,
  evaluateWorkSessionTransition,
  formatWorkSessionPolicyCompact,
  formatWorkSessionPresetBadge,
  isWorkSessionWorkspaceWriteGated,
  normalizeStoredWorkSessionPolicy,
  parsePresetLaunchArgs,
  parseWorkSessionPhaseGateStrict,
  resolvePresetLaunchConfig,
  WORK_SESSION_LAUNCH_PRESETS,
} from '../src/domain/types.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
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

describe('Slice 37: WorkSession Launch Presets ($ship / $shape / $fix / $epic / $research) & Dynamic Workspace Phase Gates', () => {
  it('resolves all 5 presets, enforces state-machine phase gates, and renders policy-aware stage rails & badges', () => {
    expect(WORK_SESSION_LAUNCH_PRESETS.map((p) => p.command)).toEqual([
      'ship',
      'shape',
      'fix',
      'epic',
      'research',
      'quick',
    ]);

    const ship = resolvePresetLaunchConfig('ship');
    expect(ship.policy).toEqual({
      style: 'sage',
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'quick',
    });
    expect(formatWorkSessionPolicyCompact(ship.policy)).toBe('sage·$ship');
    expect(formatWorkSessionPresetBadge(ship.policy, 'active')).toBe('ship');

    const shape = resolvePresetLaunchConfig('shape');
    expect(shape.policy.phaseGate).toBe('none');
    expect(shape.policy.verificationMode).toBe('strict');
    expect(formatWorkSessionPolicyCompact(shape.policy)).toBe('sage·$shape·strict');
    expect(formatWorkSessionPresetBadge(shape.policy, 'active')).toBe('shape');

    // $shape does not enforce a mechanical intent_confirm lock — direct active -> waiting works
    const shapeWaitEval = evaluateWorkSessionTransition(
      { status: 'active', policy: shape.policy },
      'waiting',
      { hasApprovedPlan: false },
    );
    expect(shapeWaitEval.allowed).toBe(true);
    expect(isWorkSessionWorkspaceWriteGated({ status: 'active', policy: shape.policy })).toBe(false);

    // Legacy stored SQLite policy_json containing retired 'intent_confirm' normalizes cleanly to unlocked
    const legacyShapePolicy = normalizeStoredWorkSessionPolicy({
      planMode: 'light',
      executionMode: 'direct',
      verificationMode: 'strict',
      requireExplore: true,
      preset: 'shape',
      phaseGate: 'intent_confirm',
    });
    expect(legacyShapePolicy.phaseGate).toBe('none');
    expect(legacyShapePolicy.preset).toBe('shape');
    expect(legacyShapePolicy.verificationMode).toBe('strict');
    expect(isWorkSessionWorkspaceWriteGated({ status: 'active', policy: legacyShapePolicy })).toBe(false);
    expect(formatWorkSessionPresetBadge(legacyShapePolicy, 'active')).toBe('shape');
    expect(() => parseWorkSessionPhaseGateStrict('intent_confirm')).toThrow(
      /none, plan_approval, readonly_only/u,
    );

    const shapeRail = buildDynamicStageRail({ status: 'active', policy: shape.policy });
    expect(shapeRail.map((n) => n.label)).toEqual(['active', 'review', 'done']);

    const fix = resolvePresetLaunchConfig('fix');
    expect(fix.policy.verificationMode).toBe('strict');
    expect(fix.policy.phaseGate).toBe('none');
    expect(formatWorkSessionPolicyCompact(fix.policy)).toBe('sage·$fix·strict');

    const epic = resolvePresetLaunchConfig('epic');
    expect(epic.policy.verificationMode).toBe('strict');
    expect(epic.policy.phaseGate).toBe('plan_approval');
    expect(formatWorkSessionPolicyCompact(epic.policy)).toBe('sage·$epic·strict·plan-gate');
    expect(
      formatWorkSessionPresetBadge(epic.policy, 'active', { hasApprovedPlan: false }),
    ).toBe(t('task.preset.badge.epicReview'));
    expect(
      formatWorkSessionPresetBadge(epic.policy, 'active', { hasApprovedPlan: true }),
    ).toBe('epic');
    expect(
      isWorkSessionWorkspaceWriteGated(
        { status: 'active', policy: epic.policy },
        { hasApprovedPlan: false },
      ),
    ).toBe(true);
    expect(
      isWorkSessionWorkspaceWriteGated(
        { status: 'active', policy: epic.policy },
        { hasApprovedPlan: true },
      ),
    ).toBe(false);
    const epicRail = buildDynamicStageRail(
      { status: 'active', policy: epic.policy },
      { hasApprovedPlan: false },
    );
    expect(epicRail.map((n) => n.label)).toEqual(['plan', 'active', 'review', 'done']);

    const research = resolvePresetLaunchConfig('research');
    expect(research.policy.phaseGate).toBe('readonly_only');
    expect(research.policy.noWorktree).toBe(true);
    expect(formatWorkSessionPolicyCompact(research.policy)).toBe('sage·$research·ro-gate·no-wt');
    expect(formatWorkSessionPresetBadge(research.policy, 'active')).toBe(
      t('task.preset.badge.researchRo'),
    );
    expect(isWorkSessionWorkspaceWriteGated({ status: 'active', policy: research.policy })).toBe(true);

    // readonly_only permits active -> waiting & active -> done cleanly
    expect(
      evaluateWorkSessionTransition(
        { status: 'active', policy: research.policy },
        'waiting',
        { hasApprovedPlan: false },
      ).allowed,
    ).toBe(true);
    expect(
      evaluateWorkSessionTransition(
        { status: 'active', policy: research.policy },
        'done',
        { hasApprovedPlan: false },
      ).allowed,
    ).toBe(true);

    const researchRail = buildDynamicStageRail({ status: 'active', policy: research.policy });
    expect(researchRail.map((n) => n.label)).toEqual(['active', 'review', 'done']);

    // Argument parsing helper
    expect(parsePresetLaunchArgs('')).toBeNull();
    expect(parsePresetLaunchArgs('修复登录超时 :: 仅限 OAuth 回调')).toEqual({
      title: '修复登录超时',
      goal: '修复登录超时\n\n仅限 OAuth 回调',
      prompt: '修复登录超时\n\n仅限 OAuth 回调',
    });
  });

  it('mechanically locks workspace writes & side-effect plugins under phaseGate while allowing orchestrator_plan tools, and unlocks dynamically mid-turn', async () => {
    const tiers: Record<string, PluginToolTier> = {
      session_list: 'readonly',
      task_upsert: 'tracking',
      session_save_plan: 'orchestrator_plan',
      session_update_policy: 'orchestrator_plan',
      session_complete: 'orchestrator_plan',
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
        (await handler({ requestId: 'r4', toolName: 'session_save_plan' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (await handler({ requestId: 'r5', toolName: 'session_update_policy' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (await handler({ requestId: 'r6', toolName: 'session_complete' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (await handler({ requestId: 'r7', toolName: 'task_upsert' }, sig)).outcome,
      ).toBe('allow');
      expect(
        (
          await handler(
            {
              requestId: 'r8',
              toolName: 'orc_exec_command',
              input: { command: '$session list' },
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

      // Simulate mid-turn unlock via session_update_policy({ phaseGate: 'none' })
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

  it('drives full preset background lifecycles ($ship, $shape align->follow-up, $fix strict, $epic approval gate, $research readonly) and emits ACP gate-unlock directives', async () => {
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
            '```orc-quick-actions',
            JSON.stringify([
              { label: '配置文件 + 内存热重载', prompt: '选 1：配置文件 + 内存热重载', recommended: true },
              { label: '走数据库动态开关表', prompt: '选 2：走数据库动态开关表' },
            ]),
            '```',
          ].join('\n'),
        };
      }
      if (req.input.includes('选 1：配置文件')) {
        const updateTool = req.extraTools?.find((t) => t.name === 'session_update_policy');
        const transitionTool = req.extraTools?.find((t) => t.name === 'session_transition');
        expect(req.isWorkspaceReadOnly?.()).toBe(false);
        await updateTool!.execute({ verificationMode: 'quick', reason: 'User confirmed option 1' });
        await transitionTool!.execute({ toStatus: 'active', reason: 'Start implementing option 1' });
        return { text: '已按方案 1 完成实施并通过测试。' };
      }
      return { text: `Done: ${req.input.slice(0, 40)}` };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      // 1. $ship starts immediately in active, then waiting after turn
      const shipHandle = app.workSessionRunner.dispatchTurn({
        preset: 'ship',
        title: '修 README 拼写',
        goal: '修 README 拼写',
        input: '修 README 拼写',
        cwd: dir,
      });
      expect(shipHandle.session.status).toBe('active');
      expect(shipHandle.session.policy.preset).toBe('ship');
      const shipDone = await shipHandle.promise;
      expect(shipDone.session.status).toBe('waiting');
      expect(captured[0]!.gatedBefore).toBe(false);
      expect(captured[0]!.req.systemPrompt).toContain('Work Session Preset: $ship');

      // 2. $shape starts in active WITH first-turn read-only alignment guardrail, produces awaiting_action handoff with [1]/[2] choices,
      // and unlocks automatically on Turn 2 when user confirms option 1 without $policy gate=none ceremony
      const shapeHandle = app.workSessionRunner.dispatchTurn({
        preset: 'shape',
        title: '实现灰度开关',
        goal: '实现灰度开关',
        input: '实现灰度开关',
        cwd: dir,
      });
      expect(shapeHandle.session.status).toBe('active');
      expect(shapeHandle.session.policy.phaseGate).toBe('none');
      const shapeAfterT1 = await shapeHandle.promise;
      expect(shapeAfterT1.session.status).toBe('waiting');
      expect(captured[1]!.gatedBefore).toBe(true);
      expect(captured[1]!.req.systemPrompt).toContain('Work Session Preset: $shape');

      const shapeHandoff = app.handoffs.getLatestForSession(shapeAfterT1.session.id);
      expect(shapeHandoff?.outcome).toBe('awaiting_action');
      expect(shapeHandoff?.quickActions?.some((a) => a.id === '1' && a.recommended)).toBe(true);
      expect(shapeHandoff?.quickActions?.some((a) => a.id === '2')).toBe(true);
      expect(shapeHandoff?.quickActions?.find((a) => a.id === 'done')?.recommended).toBeFalsy();

      // Turn 2: user confirms option 1 -> agent updates policy & completes turn -> waiting
      const shapeFollow = app.workSessionRunner.dispatchTurn({
        sessionRef: shapeAfterT1.session.id,
        input: '选 1：配置文件 + 内存热重载',
        cwd: dir,
      });
      const shapeAfterT2 = await shapeFollow.promise;
      expect(shapeAfterT2.session.policy.phaseGate).toBe('none');
      expect(shapeAfterT2.session.policy.verificationMode).toBe('quick');
      expect(shapeAfterT2.session.status).toBe('waiting');

      // 3. $fix starts active with strict verification mode and no mechanical phase gate
      const fixHandle = app.workSessionRunner.dispatchTurn({
        preset: 'fix',
        title: '修复退出码异常',
        goal: '修复退出码异常',
        input: '修复退出码异常',
        cwd: dir,
      });
      expect(fixHandle.session.status).toBe('active');
      expect(fixHandle.session.policy.preset).toBe('fix');
      expect(fixHandle.session.policy.verificationMode).toBe('strict');
      expect(fixHandle.session.policy.phaseGate).toBe('none');
      await fixHandle.promise;

      // 4. $epic enters active with write gate locked until 4-section plan approved
      const epicHandle = app.workSessionRunner.dispatchTurn({
        preset: 'epic',
        title: '重构存储层支持多后端',
        goal: '重构存储层支持多后端',
        input: '重构存储层支持多后端',
        cwd: dir,
      });
      expect(epicHandle.session.status).toBe('active');
      expect(epicHandle.session.policy.phaseGate).toBe('plan_approval');
      await epicHandle.promise;
      expect(captured[captured.length - 1]!.gatedBefore).toBe(true);

      // Explicitly clearing phaseGate unlocks epic cleanly
      const unlockedEpic = app.workSessions.updateWorkSessionPolicy(epicHandle.session.id, {
        phaseGate: 'none',
      });
      expect(unlockedEpic.policy.phaseGate).toBe('none');

      // 5. $research enters active with readonly_only gate, reconciles Turn 1 -> waiting, and completes directly
      const researchHandle = app.workSessionRunner.dispatchTurn({
        preset: 'research',
        title: '调研 SQLite FTS5 索引性能',
        goal: '调研 SQLite FTS5 索引性能',
        input: '调研 SQLite FTS5 索引性能',
        cwd: dir,
      });
      expect(researchHandle.session.status).toBe('active');
      expect(researchHandle.session.policy.phaseGate).toBe('readonly_only');
      expect(researchHandle.session.policy.noWorktree).toBe(true);
      const researchAfterT1 = await researchHandle.promise;
      expect(researchAfterT1.session.status).toBe('waiting');
      expect(captured[captured.length - 1]!.gatedBefore).toBe(true);
      const completedResearch = app.workSessions.completeWorkSession(researchAfterT1.session.id, {
        verificationSummary: '调研报告已确认',
      });
      expect(completedResearch.status).toBe('done');

      // Legacy SQLite row containing retired phaseGate='intent_confirm' reads cleanly as unlocked
      const legacyRowSession = app.workSessions.createWorkSession({
        title: '存量 intent_confirm 兼容测试',
        goal: '验证旧 DB 记录读取自动归一化',
        preset: 'shape',
        cwd: dir,
      });
      const rawDb = (
        app.store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): void } } }
      ).db;
      rawDb
        .prepare('UPDATE work_sessions SET status = ?, policy_json = ? WHERE id = ?')
        .run(
          'active',
          JSON.stringify({
            planMode: 'light',
            executionMode: 'direct',
            verificationMode: 'strict',
            requireExplore: true,
            preset: 'shape',
            phaseGate: 'intent_confirm',
          }),
          legacyRowSession.id,
        );
      const reloadedLegacy = app.workSessions.getWorkSession(legacyRowSession.id);
      expect(reloadedLegacy.policy.phaseGate).toBe('none');
      expect(reloadedLegacy.policy.preset).toBe('shape');
      expect(isWorkSessionWorkspaceWriteGated(reloadedLegacy)).toBe(false);
      expect(app.workSessions.getAllowedNextStatuses(reloadedLegacy.id)).toContain('waiting');

      // 6. Continuing ACP session receives phase-gate unlock turn directive
      const acpSession = app.workSessions.createWorkSession({
        title: 'ACP 门禁切换测试',
        goal: 'ACP 门禁切换测试',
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
        const ws = acpApp.workSessions.createWorkSession({
          title: 'ACP research session',
          goal: 'ACP research session',
          preset: 'research',
          cwd: dir,
          binding: acpBinding,
        });
        await acpApp.chat.sendMessage({
          sessionId: ws.transcriptSessionId,
          input: '先看下代码',
          agentMode: 'work_session',
          workSessionId: ws.id,
          sessionCode: ws.code,
          overrideBinding: acpBinding,
        });
        acpApp.workSessions.updateWorkSessionPolicy(ws.id, { phaseGate: 'none' });
        await acpApp.chat.sendMessage({
          sessionId: ws.transcriptSessionId,
          input: '按方案 1 执行',
          agentMode: 'work_session',
          workSessionId: ws.id,
          sessionCode: ws.code,
          overrideBinding: acpBinding,
        });
        expect(turn1Inputs[0]).toBe('先看下代码');
        expect(turn1Inputs[1]).toContain('[Session Phase Gate Unlocked: readonly_only -> none]');
        expect(turn1Inputs[1]).toContain('按方案 1 执行');
        // Persisted user message stays clean without non-persisted directive
        const msgs = acpApp.chat.listMessages(ws.transcriptSessionId);
        expect(msgs.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
          '先看下代码',
          '按方案 1 执行',
        ]);
      } finally {
        await acpApp.close();
      }
      expect(acpSession.policy.preset).toBe('shape');
    } finally {
      await app.close();
    }
  });

  it('wires TUI autocomplete, busy dispatch, slash execution, badges, REPL, CLI, and WorkSessions plugin tools', async () => {
    const dir = await makeTempDir('orc-s37-surfaces-');
    const signal = new AbortController().signal;

    // 1. Autocomplete exposes all 5 preset commands in both main & work_session modes,
    // and $policy completes gate= & preset= tokens
    for (const mode of ['main', 'work_session'] as const) {
      const ac = new OrcAutocompleteProvider({
        cwd: dir,
        activeMode: mode,
        activeWorkSession: { code: 'S-1', title: 'Demo', status: 'active' },
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['default'],
        sessionCodes: ['S-1'],
        taskKeys: [],
        providerIds: ['openai'],
      });
      const sug = await ac.getSuggestions(['$'], 0, 1, { signal });
      const names = (sug?.items ?? []).map((i) => i.value);
      for (const cmd of ['ship', 'shape', 'fix', 'epic', 'research', 'quick']) {
        expect(names).toContain(cmd);
      }

      const policyGateSug = await ac.getSuggestions(['$policy gate='], 0, 13, { signal });
      const gateLabels = (policyGateSug?.items ?? []).map((i) => i.label);
      expect(gateLabels).toContain('gate=none');
      expect(gateLabels).toContain('gate=plan_approval');
      expect(gateLabels).toContain('gate=readonly_only');
      expect(gateLabels).not.toContain('gate=intent_confirm');
    }

    expect(parseWorkSessionPolicyArguments('preset=shape gate=none verify=strict worktree=off confirmed')).toEqual({
      patch: { preset: 'shape', phaseGate: 'none', verificationMode: 'strict', noWorktree: true },
      reason: 'confirmed',
    });

    // 2. Busy submission classifies all 5 preset commands as immediate (non-blocking)
    for (const cmd of ['ship', 'shape', 'fix', 'epic', 'research', 'quick']) {
      expect(classifyBusySubmission(`$${cmd} test session`)).toEqual({
        kind: 'immediate',
        affectsNextTurn: false,
      });
    }

    // 3. TUI controller executes $ship / $shape / bare warning / $fix / $session new --preset / renders badges
    const bridge = new FakeBridge(async (req) => ({ text: `ok: ${req.input.slice(0, 30)}` }));
    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);
      const terminal = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal });
      const handleSlash = (cmd: string) =>
        (ctrl as unknown as { handleSlashCommand(s: string): Promise<void> }).handleSlashCommand(cmd);

      // Bare $shape shows usage warning and does NOT create an empty session
      await handleSlash('$shape');
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(0);
      const warnNotice = ctrl.feed.getItems().at(-1);
      expect(warnNotice?.kind === 'notice' && warnNotice.title).toContain('Usage: $shape');

      // $ship creates a fast-delivery background work session without hijacking focus
      await handleSlash('$ship 修复按钮文案 :: 改为“保存”');
      await waitFor(() => app.workSessionRunner.getRunningCount() === 0);
      const sessionsAfterShip = app.workSessions.listWorkSessions('default');
      expect(sessionsAfterShip).toHaveLength(1);
      expect(sessionsAfterShip[0]!.policy.preset).toBe('ship');
      expect(sessionsAfterShip[0]!.policy.verificationMode).toBe('quick');
      expect(sessionsAfterShip[0]!.title).toBe('修复按钮文案');

      // $shape from Main dispatches non-blocking background session without mechanical write gate
      await handleSlash('$main style sage');
      await handleSlash('$shape 重做首页布局');
      await waitFor(() => app.workSessionRunner.getRunningCount() === 0);
      const shapeSession = app.workSessions.listWorkSessions('default').find((s) => s.policy.preset === 'shape');
      expect(shapeSession).toBeDefined();
      expect(shapeSession!.status).toBe('waiting');
      expect(shapeSession!.policy.phaseGate).toBe('none');

      // Focus shapeSession and verify MissionStrip & TaskSidebar render intent-alignment badge without $policy gate=none ceremony
      await handleSlash(`$session use ${shapeSession!.code}`);
      const shapeStripText = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
      expect(shapeStripText).toContain(`[${t('task.preset.badge.shapeAlign')}]`);
      expect(shapeStripText).toContain('align');
      expect(shapeStripText).not.toContain('$policy gate=none');
      const shapeSidebarText = stripAnsi(ctrl.taskSidebar.render(34).join('\n'));
      expect(shapeSidebarText).toContain(t('task.preset.badge.shapeAlign'));

      // $fix and $session new --preset epic
      await handleSlash('$fix 排查内存泄漏');
      await waitFor(() => app.workSessionRunner.getRunningCount() === 0);
      expect(
        app.workSessions
          .listWorkSessions('default')
          .some((s) => s.policy.preset === 'fix' && s.policy.verificationMode === 'strict'),
      ).toBe(true);

      await handleSlash('$session new --preset epic 多租户权限架构');
      const epicSession = app.workSessions.listWorkSessions('default').find((s) => s.policy.preset === 'epic');
      expect(epicSession?.policy.phaseGate).toBe('plan_approval');
      expect(epicSession?.policy.verificationMode).toBe('strict');
      const epicStripText = stripAnsi(ctrl.missionStrip.render(120).join('\n'));
      expect(epicStripText).toContain(`[${t('task.preset.badge.epicReview')}]`);
      expect(epicStripText).toContain(t('tui.mission.gatePlanApproval').split('·')[0]!.trim());
      const epicSidebarText = stripAnsi(ctrl.taskSidebar.render(34).join('\n'));
      expect(epicSidebarText).toContain(t('task.preset.badge.epicReview'));

      // 4. Plugin tools support preset & phaseGate
      const plugin = createWorkSessionsPlugin(app);
      const domain = app.domains.resolve('default');
      const tools = plugin.createTools({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: 'sess_test',
        cwd: dir,
        permissionMode: 'auto',
      });
      const createTool = tools.find((t) => t.name === 'session_create')!;
      const createRes = JSON.parse(
        (await createTool.execute({ title: '插件建单', goal: '验证 preset', preset: 'shape' })).content,
      ) as { code: string; policy: { preset: string; phaseGate: string } };
      expect(createRes.policy.preset).toBe('shape');
      expect(createRes.policy.phaseGate).toBe('none');

      const dispatchTool = tools.find((t) => t.name === 'session_dispatch')!;
      const dispatchRes = JSON.parse(
        (await dispatchTool.execute({ prompt: '调研插件性能', preset: 'research' })).content,
      ) as { dispatched: boolean; code: string; policy: string };
      expect(dispatchRes.dispatched).toBe(true);
      expect(dispatchRes.policy).toContain('$research');
      expect(dispatchRes.policy).toContain('ro-gate');
      expect(app.workSessions.getWorkSession(dispatchRes.code).policy.phaseGate).toBe('readonly_only');
      await waitFor(() => app.workSessionRunner.getRunningCount() === 0);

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
          domainSlug: 'default',
          cwd: dir,
          input: replInput,
          output: replOutput,
        });
        await new Promise((r) => setTimeout(r, 25));
        await sendReplLine('$fix');
        replInput.write('$ship REPL快速改动\n');
        await waitFor(() =>
          app.workSessions.listWorkSessions('default').some(
            (s) => s.title === 'REPL快速改动' && s.status === 'waiting',
          ),
        );
        await new Promise((r) => setTimeout(r, 30));
        await sendReplLine('$exit');
        await replPromise;
      } finally {
        process.stdout.write = origReplWrite;
      }
      expect(replOut).toContain('Usage: $fix');
      expect(replOut).toContain('Launched $ship session');
      expect(
        app.workSessions.listWorkSessions('default').some((s) => s.title === 'REPL快速改动' && s.policy.preset === 'ship'),
      ).toBe(true);
    } finally {
      await app.close();
    }

    // 6. CLI `orc session new --preset` and `orc session policy --phase-gate`
    const cliDir = await makeTempDir('orc-s37-cli-');
    let cliOut = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      cliOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => createOrcApp({ orcHome: cliDir, bridge }));
      await cli.parseAsync(['node', 'orc', 'session', 'new', 'CLI调研任务', '--preset', 'research', '--json']);
      const created = JSON.parse(cliOut) as { code: string; policy: { preset: string; phaseGate: string } };
      expect(created.policy.preset).toBe('research');
      expect(created.policy.phaseGate).toBe('readonly_only');

      cliOut = '';
      const cli2 = buildCli(() => createOrcApp({ orcHome: cliDir, bridge }));
      await cli2.parseAsync([
        'node',
        'orc',
        'session',
        'policy',
        created.code,
        '--phase-gate',
        'none',
        '-y',
        '--json',
      ]);
      const updated = JSON.parse(cliOut) as {
        session: { policy: { preset: string; phaseGate: string } };
        allowedNextStatuses: string[];
      };
      expect(updated.session.policy.phaseGate).toBe('none');
      expect(updated.allowedNextStatuses).toContain('waiting');
      expect(updated.allowedNextStatuses).toContain('done');
    } finally {
      process.stdout.write = origWrite;
    }
  });
});
