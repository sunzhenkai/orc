import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  formatHandoffOutcomeLabel,
  isHandoffDraftPlanPending,
  isHandoffShapeAwaitingConfirm,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import {
  buildDynamicStageRail,
  formatWorkSessionPresetBadge,
  isWorkSessionWorkspaceWriteGated,
  resolveWorkSessionConfirmationStage,
  type SessionHandoffView,
} from '../src/domain/types.js';
import { t } from '../src/i18n/index.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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
  columns = 132;
  rows = 36;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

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

function seedNativeProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

const VALID_4_SECTION_PLAN = [
  '## 问题分析',
  '明确当前确认流程缺口。',
  '',
  '## 实施步骤',
  '1. 补齐首轮护栏',
  '2. 打通一键审批与自动续跑',
  '',
  '## 风险与应对',
  '- 误锁风险：仅在首轮无回复时锁定。',
  '',
  '## 验收标准',
  '- `pnpm typecheck && pnpm test` 全部通过。',
].join('\n');

describe('S72: Lightweight Intent & Plan Confirmation Closed Loop', () => {
  it('routes ambiguous / new-feature / workflow requests toward $shape in main_route & main_offload while keeping clear small edits as $ship', async () => {
    const dir = await makeTempDir('orc-s72-routing-');
    let llmRoutePrompts: string[] = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:main_route]')) {
        llmRoutePrompts.push(req.systemPrompt);
        return {
          text: JSON.stringify({
            action: 'dispatch_new',
            preset: 'shape',
            requireWorktree: true,
            suggestedTitle: '补齐意图与方案确认流程',
            confidence: 'high',
            rationale: '流程与交互需求有多种实现方案，先对齐再动手',
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    openApps.push(app);
    seedNativeProvider(app);

    // 1. Ambiguous workflow/feature prompts MUST escalate to LLM (not trapped in fast_path direct)
    const workflowRoute = await app.decisions.decideMainRoute(
      {
        userInput: 'orc : 在使用过程中发现缺少意图、方案确认流程？',
        activeSessions: [],
        pendingHandoffs: [],
        cwd: dir,
      },
      { domainSlug: 'personal', cwd: dir, skipAudit: true },
    );
    expect(workflowRoute.source).toBe('decision_llm');
    expect(workflowRoute.result.action).toBe('dispatch_new');
    expect(workflowRoute.result.preset).toBe('shape');
    expect(llmRoutePrompts[0]).toContain('仅当存在明显方案取舍');
    expect(llmRoutePrompts[0]).toContain('普通明确小改或明确清单不要选 shape');

    // 2. main_offload fast-path classifies new-feature / workflow write attempts as $shape,
    // while keeping tiny clear edits as $ship and bug fixes as $fix
    const shapeOffload1 = await app.decisions.decideMainOffload(
      {
        originalInput: '新增用户权限管理与审批功能',
        reason: 'workspace_write_attempt',
        toolNotes: [],
      },
      { domainSlug: 'personal', cwd: dir, skipAudit: true },
    );
    expect(shapeOffload1.source).toBe('fast_path');
    expect(shapeOffload1.result.preset).toBe('shape');
    expect(shapeOffload1.result.requireWorktree).toBe(true);

    const shapeOffload2 = await app.decisions.decideMainOffload(
      {
        originalInput: '补齐意图、方案确认流程',
        reason: 'workspace_write_attempt',
        toolNotes: [],
      },
      { domainSlug: 'personal', cwd: dir, skipAudit: true },
    );
    expect(shapeOffload2.result.preset).toBe('shape');

    const smallShipOffload = await app.decisions.decideMainOffload(
      {
        originalInput: '新增导出 CSV 按钮',
        reason: 'workspace_write_attempt',
        toolNotes: [],
      },
      { domainSlug: 'personal', cwd: dir, skipAudit: true },
    );
    expect(smallShipOffload.result.preset).toBe('ship');

    const bugOffload = await app.decisions.decideMainOffload(
      {
        originalInput: '修复 auth 校验报错',
        reason: 'workspace_write_attempt',
        toolNotes: [],
      },
      { domainSlug: 'personal', cwd: dir, skipAudit: true },
    );
    expect(bugOffload.result.preset).toBe('fix');
  });

  it('mechanically guards $shape Turn 1 as read-only with structured alignment prompt, auto-unlocks on Turn 2 (including ACP directive), and distinguishes intent_align vs plan_approval stages', async () => {
    const dir = await makeTempDir('orc-s72-shape-guard-');
    const turnSnapshots: Array<{
      readonly input: string;
      readonly systemPrompt?: string;
      readonly gated: boolean;
      readonly writeOutcome: string;
    }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const gated = Boolean(req.isWorkspaceReadOnly?.());
      const handler = buildPermissionHandler({
        mode: 'auto',
        ...(req.isWorkspaceReadOnly ? { isWorkspaceReadOnly: req.isWorkspaceReadOnly } : {}),
      });
      const writeDecision = await handler(
        { requestId: `w_${turnSnapshots.length}`, toolName: 'edit_file', toolKind: 'edit' },
        new AbortController().signal,
      );
      turnSnapshots.push({
        input: req.input,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        gated,
        writeOutcome: writeDecision.outcome,
      });

      if (turnSnapshots.length === 1) {
        return {
          text: [
            '**意图理解**：为工作台补齐轻量确认闭环。',
            '**方案要点**：改路由、加首轮护栏、加审批动作。',
            '- [1] (推荐) 轻量闭环方案',
            '- [2] 严格两阶段锁',
          ].join('\n'),
        };
      }
      return { text: '已按方案 1 完成实施并通过验证。' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    openApps.push(app);
    seedNativeProvider(app);
    app.updateUiPreferences({ permissionMode: 'auto' });

    // Turn 1: $shape is mechanically write-locked and receives structured alignment directive
    const t1 = await app.workSessionRunner.dispatchTurn({
      preset: 'shape',
      title: '补齐确认流程',
      goal: '补齐确认流程',
      input: '补齐确认流程',
      cwd: dir,
    }).promise;

    expect(t1.session.status).toBe('waiting');
    expect(turnSnapshots[0]!.gated).toBe(true);
    expect(turnSnapshots[0]!.writeOutcome).toBe('deny');
    expect(turnSnapshots[0]!.systemPrompt).toContain('首轮只读护栏');
    expect(turnSnapshots[0]!.systemPrompt).toContain('意图理解');
    expect(turnSnapshots[0]!.systemPrompt).toContain('方案要点');
    expect(turnSnapshots[0]!.systemPrompt).toContain('确认选项');

    // Handoff right after Turn 1 MUST classify as intent_align ("意图待对齐" / "Align Intent")
    const h1 = app.handoffs.getLatestForSession(t1.session.id)!;
    expect(h1.userTurnCount).toBe(1);
    expect(h1.assistantTurnCount).toBe(1);
    expect(isHandoffShapeAwaitingConfirm(h1)).toBe(true);
    expect(isHandoffDraftPlanPending(h1)).toBe(false);
    expect(formatHandoffOutcomeLabel(h1)).toBe(t('task.outcome.intentConfirm'));

    // Domain confirmation stage helper distinguishes intent_align vs plan_approval
    expect(
      resolveWorkSessionConfirmationStage(t1.session, { isShapeAwaitingConfirm: true }),
    ).toBe('intent_align');
    expect(
      buildDynamicStageRail(t1.session, {
        isShapeFirstTurn: false,
        isShapeAwaitingConfirm: true,
      }),
    ).toMatchObject([
      { id: 'align', state: 'current' },
      { id: 'active', state: 'upcoming' },
      { id: 'waiting', state: 'upcoming' },
      { id: 'done', state: 'upcoming' },
    ]);
    expect(
      formatWorkSessionPresetBadge(t1.session.policy, t1.session.status, {
        isShapeAlignmentPending: true,
      }),
    ).toBe(t('task.preset.badge.shapeAlign'));

    // Turn 2: user confirms option 1 -> write guardrail unlocks automatically without $policy gate=none
    const t2 = await app.workSessionRunner.dispatchTurn({
      sessionRef: t1.session.id,
      input: '选 1：轻量闭环方案',
      cwd: dir,
    }).promise;

    expect(turnSnapshots[1]!.gated).toBe(false);
    expect(turnSnapshots[1]!.writeOutcome).toBe('allow');
    expect(turnSnapshots[1]!.systemPrompt).toContain('意图已对齐');
    expect(t2.session.status).toBe('waiting');

    // Handoff after Turn 2 is normal awaiting (no longer intent_align)
    const h2 = app.handoffs.getLatestForSession(t1.session.id)!;
    expect(h2.userTurnCount).toBe(2);
    expect(isHandoffShapeAwaitingConfirm(h2)).toBe(false);
    expect(formatHandoffOutcomeLabel(h2)).toBe(t('task.outcome.awaiting'));

    // Pure domain gate check with isShapeFirstTurn=true vs false
    expect(isWorkSessionWorkspaceWriteGated(t1.session, { isShapeFirstTurn: true })).toBe(true);
    expect(isWorkSessionWorkspaceWriteGated(t1.session, { isShapeFirstTurn: false })).toBe(false);
  });

  it('emits ACP guardrail-unlocked turn directive when continuing a $shape ACP session from Turn 1 to Turn 2', async () => {
    const dir = await makeTempDir('orc-s72-shape-acp-');
    const seenInputs: string[] = [];
    const seenGated: boolean[] = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      seenInputs.push(req.input);
      seenGated.push(Boolean(req.isWorkspaceReadOnly?.()));
      return { text: seenInputs.length === 1 ? '请确认 [1] 或 [2]' : '已实施完成' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    openApps.push(app);
    app.agents.updateHarnixSettings({
      ...app.agents.getHarnixSettings(),
      acp: {
        ...app.agents.getHarnixSettings().acp,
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
    const acpBinding = {
      harnessKind: 'acp' as const,
      acpAgentId: 'opencode',
      permissionMode: 'auto' as const,
    };
    const ws = app.workSessions.createWorkSession({
      title: 'ACP shape guardrail',
      goal: 'ACP shape guardrail',
      preset: 'shape',
      cwd: dir,
      binding: acpBinding,
    });

    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      input: '梳理一下确认方案',
      agentMode: 'work_session',
      workSessionId: ws.id,
      sessionCode: ws.code,
      overrideBinding: acpBinding,
    });
    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      input: '选 1 开始实现',
      agentMode: 'work_session',
      workSessionId: ws.id,
      sessionCode: ws.code,
      overrideBinding: acpBinding,
    });

    expect(seenGated).toEqual([true, false]);
    expect(seenInputs[0]).toBe('梳理一下确认方案');
    expect(seenInputs[1]).toContain('[Session Shape Guardrail Unlocked: first_turn_readonly -> unlocked]');
    expect(seenInputs[1]).toContain('选 1 开始实现');
  });

  it('distinguishes 待确认意图 vs 待审方案 in Inbox & MissionStrip and supports direct plan approval + auto-continue via Inbox, $do, $approve, and REPL', async () => {
    const dir = await makeTempDir('orc-s72-approve-loop-');
    const executedInputs: Array<{ readonly sessionId: string; readonly input: string; readonly gated: boolean }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      executedInputs.push({
        sessionId: req.sessionId,
        input: req.input,
        gated: Boolean(req.isWorkspaceReadOnly?.()),
      });
      if (req.input.includes('产出正式方案')) {
        const savePlan = req.extraTools?.find((tool) => tool.name === 'session_save_plan');
        expect(savePlan).toBeDefined();
        await savePlan!.execute({ markdown: VALID_4_SECTION_PLAN });
        return { text: '已保存 4 段正式方案 v1，请审批。' };
      }
      if (req.input.includes('先对齐需求')) {
        return {
          text: '**意图理解**：需求待澄清。\n- [1] (推荐) 方案 A\n- [2] 方案 B',
        };
      }
      return { text: '已按批准方案完成实施并验证通过。' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    openApps.push(app);
    seedNativeProvider(app);
    app.updateUiPreferences({ permissionMode: 'auto' });

    // 1. Spawn a $shape session (Turn 1 -> 待确认意图) and an $epic session (Turn 1 saves draft plan -> 待审方案)
    const shapeFinish = await app.workSessionRunner.dispatchTurn({
      preset: 'shape',
      title: '轻量确认功能',
      goal: '先对齐需求',
      input: '先对齐需求',
      cwd: dir,
    }).promise;
    const epicFinish = await app.workSessionRunner.dispatchTurn({
      preset: 'epic',
      title: '重编排架构升级',
      goal: '产出正式方案',
      input: '产出正式方案',
      cwd: dir,
    }).promise;

    const shapeHandoff = app.handoffs.getLatestForSession(shapeFinish.session.id)!;
    const epicHandoff = app.handoffs.getLatestForSession(epicFinish.session.id)!;

    expect(formatHandoffOutcomeLabel(shapeHandoff)).toBe(t('task.outcome.intentConfirm'));
    expect(formatHandoffOutcomeLabel(epicHandoff)).toBe(t('task.outcome.planReady'));
    expect(epicHandoff.activePlanStatus).toBe('draft');

    // Epic handoff with draft plan offers direct approve_plan quick action as recommended
    const epicActions = resolveEffectiveQuickActions(epicHandoff);
    expect(epicActions[0]).toMatchObject({
      id: 'approve',
      kind: 'approve_plan',
      recommended: true,
    });
    expect(epicActions.some((a) => a.kind === 'complete')).toBe(false);

    // Inbox overlay visually distinguishes ◇ [意图待对齐] vs ◆ [方案待审] and triggers approve_plan on 'p'
    const capturedInboxActions: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        busy: false,
        handoffs: [epicHandoff, shapeHandoff],
      },
      (action) => capturedInboxActions.push(action),
      () => {},
    );
    const inboxRendered = stripAnsi(overlay.render(132).join('\n'));
    expect(inboxRendered).toContain(`◆`);
    expect(inboxRendered).toContain(`◇`);
    expect(inboxRendered).toContain(t('task.outcome.planReady'));
    expect(inboxRendered).toContain(t('task.outcome.intentConfirm'));
    expect(inboxRendered).toContain('p:批准方案并执行');

    // Switch focus to actions bar via Tab; recommended `p` is pre-selected -> clear with Esc then press `p` to select without submitting until Enter
    overlay.handleInput('\t');
    expect(overlay.getSelectedSystemActionId()).toBe('approve');
    overlay.handleInput('\x1b');
    overlay.handleInput('p');
    expect(overlay.getSelectedSystemActionId()).toBe('approve');
    expect(overlay.getSelectedQuickActions()[overlay.getSelectedActionIndex()]?.kind).toBe(
      'approve_plan',
    );
    expect(capturedInboxActions).toHaveLength(0);
    overlay.handleInput('\r');
    expect(capturedInboxActions).toContainEqual({
      type: 'approve_plan',
      handoffId: epicHandoff.id,
      sessionCode: epicHandoff.sessionCode,
    });

    // 2. End-to-end TUI `$do <epicCode> approve 优先补单测` approves plan, unlocks gate, clears Inbox, AND auto-runs implementation!
    const terminal = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal });
    const handleSlash = (cmd: string) =>
      (ctrl as unknown as { handleSlashCommand(s: string): Promise<void> }).handleSlashCommand(cmd);

    // Inspect MissionStrip for epic (draft plan) vs shape (intent align) before approval
    await handleSlash(`$session use ${epicFinish.session.code}`);
    const epicStrip = stripAnsi(ctrl.missionStrip.render(132).join('\n'));
    expect(epicStrip).toContain(t('task.preset.badge.epicReview'));
    expect(epicStrip).toContain(t('tui.mission.reviewPlanHint'));

    await handleSlash(`$session use ${shapeFinish.session.code}`);
    const shapeStrip = stripAnsi(ctrl.missionStrip.render(132).join('\n'));
    expect(shapeStrip).toContain(t('task.preset.badge.shapeAlign'));
    expect(shapeStrip).toContain(t('tui.mission.gateIntentConfirm'));

    // Execute `$do <epicCode> approve 优先补单测` from Main
    await handleSlash(`$do ${epicFinish.session.code} approve 优先补单测`);
    await waitFor(
      () =>
        executedInputs.some(
          (e) =>
            e.sessionId === epicFinish.session.transcriptSessionId &&
            e.input.includes('优先补单测'),
        ) && app.workSessionRunner.getRunningCount() === 0,
    );

    expect(app.workSessions.getActivePlan(epicFinish.session.id)?.status).toBe('approved');
    const postApproveExec = executedInputs.find(
      (e) =>
        e.sessionId === epicFinish.session.transcriptSessionId &&
        e.input.includes('优先补单测'),
    );
    expect(postApproveExec).toBeDefined();
    expect(postApproveExec!.gated).toBe(false);

    // 3. In-session `$approve --no-run` approves WITHOUT dispatching background turn
    const epic2 = await app.workSessionRunner.dispatchTurn({
      preset: 'epic',
      title: '验证 no-run 审批',
      goal: '产出正式方案',
      input: '产出正式方案',
      cwd: dir,
    }).promise;
    const callsBeforeNoRun = executedInputs.length;
    await handleSlash(`$session use ${epic2.session.code}`);
    await handleSlash('$approve --no-run');
    await new Promise((r) => setTimeout(r, 40));
    expect(app.workSessions.getActivePlan(epic2.session.id)?.status).toBe('approved');
    expect(executedInputs.length).toBe(callsBeforeNoRun);

    // 4. Plain REPL `$do <code?> approve` approves and runs continuation turn cleanly
    const epic3 = await app.workSessionRunner.dispatchTurn({
      preset: 'epic',
      title: 'REPL 一键批准',
      goal: '产出正式方案',
      input: '产出正式方案',
      cwd: dir,
    }).promise;
    const replIn = new PassThrough();
    const replOutStream = new PassThrough();
    let replOut = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      replOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      const replPromise = startChatRepl(app, {
        domainSlug: 'personal',
        cwd: dir,
        input: replIn,
        output: replOutStream,
      });
      await new Promise((r) => setTimeout(r, 25));
      replIn.write(`$do ${epic3.session.code} approve\n`);
      await waitFor(
        () =>
          app.workSessions.getActivePlan(epic3.session.id)?.status === 'approved' &&
          executedInputs.some(
            (e) =>
              e.sessionId === epic3.session.transcriptSessionId &&
              e.input.includes('用户已批准方案'),
          ) &&
          app.workSessionRunner.getRunningCount() === 0,
      );
      replIn.write('$exit\n');
      await replPromise;
    } finally {
      process.stdout.write = origWrite;
    }
    expect(replOut).toContain(`Approved Plan v1 for ${epic3.session.code}`);

    // Sanity check: resolveEffectiveQuickActions removes approve_plan once plan status flips to approved
    const syntheticApprovedHandoff: SessionHandoffView = {
      ...epicHandoff,
      activePlanStatus: 'approved',
    };
    expect(
      resolveEffectiveQuickActions(syntheticApprovedHandoff).some(
        (a) => a.kind === 'approve_plan',
      ),
    ).toBe(false);
  });
});
