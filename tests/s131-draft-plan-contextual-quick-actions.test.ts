import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  defaultFollowUpHint,
  formatHandoffOutcomeLabel,
  isPurePlanApprovalEchoReply,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { startChatRepl } from '../src/cli/repl.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { parseAndValidatePlan } from '../src/domain/plan-parser.js';
import type { SessionHandoffView, SessionQuickAction, WorkSession } from '../src/domain/types.js';
import { t } from '../src/i18n/index.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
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

const VALID_4_SECTION_PLAN = [
  '## 问题分析',
  'SmartBid V2.1 差距审计：存在 3 项待拍板口径。',
  '',
  '## 实施步骤',
  '1. 按用户拍板口径更新枚举与字段',
  '2. 补齐单元测试与回归验证',
  '',
  '## 风险与应对',
  '- 协议兼容风险：变更前确认上下游消费方。',
  '',
  '## 验收标准',
  '- 单测全部通过且无回归。',
].join('\n');

function makeDraftHandoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = new Date().toISOString();
  return {
    id: 'hof_s15_repro',
    domainId: 'dom_1',
    workSessionId: 'wses_s15',
    sessionCode: 'S-15',
    sessionTitle: 'SmartBid 探测优化 V2.1 调整并提 MR',
    sessionStyle: 'sage',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    sessionPolicy: {
      style: 'sage',
      complexity: 'complex',
      phaseGate: 'none',
      verificationMode: 'quick',
    },
    activePlanVersion: 1,
    activePlanStatus: 'draft',
    outcome: 'awaiting_action',
    headline: 'SmartBid V2.1 差距审计完成，待拍板 3 项口径后开工',
    summaryMarkdown: [
      '**结论**：已完成差距审计，开工前需拍板 3 项口径。',
      '',
      '**处置方案**：',
      '- **方案一：全按 V2.1 落地** [推荐]：补齐枚举 14 并同步更新两个服务。',
      '- **方案二：仅改 service-a 确定项** [可选]：暂不动上游协议枚举。',
    ].join('\n'),
    artifacts: [],
    quickActions: [],
    summarySource: 'llm',
    deliveryState: 'pending',
    durationMs: 12000,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeFakeSession(overrides: Partial<WorkSession> = {}): WorkSession {
  const now = new Date().toISOString();
  return {
    id: 'wses_hint_1',
    domainId: 'dom_1',
    code: 'S-15',
    title: 'SmartBid V2.1',
    goal: 'SmartBid V2.1',
    cwd: '/tmp',
    status: 'waiting',
    policy: {
      style: 'sage',
      complexity: 'complex',
      phaseGate: 'none',
      verificationMode: 'quick',
    },
    transcriptSessionId: 'ses_1',
    activePlanVersion: 1,
    autoCreated: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('S131: Suppress phantom approve_plan when draft plan has contextual options & clean up stale draft plans', () => {
  it('(a) reproduces S-15: waiting + draft plan + 2 contextual options omits approve_plan & complete, keeps single recommended on $1, and makes Inbox p a no-op', () => {
    const s15Replies: SessionQuickAction[] = [
      {
        id: '1',
        label: '按方案一全量落地 V2.1',
        kind: 'reply',
        prompt: '选择 [1]，全按 V2.1 落地：补齐枚举 14 并同步两个服务',
        recommended: true,
      },
      {
        id: '2',
        label: '按方案二仅改 service-a',
        kind: 'reply',
        prompt: '选择 [2]，仅修改 service-a 的确定项',
      },
    ];

    const built = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      phaseGate: 'none',
      hasPendingDraftPlan: true,
      hasApprovedPlan: false,
      contextualReplies: s15Replies,
    });

    expect(built.map((a) => a.id)).toEqual(['1', '2', 'open', 'ack', 'cancel']);
    expect(built.some((a) => a.kind === 'approve_plan')).toBe(false);
    expect(built.some((a) => a.kind === 'complete')).toBe(false);
    const recommendedActions = built.filter((a) => a.recommended);
    expect(recommendedActions).toHaveLength(1);
    expect(recommendedActions[0]!.id).toBe('1');
    expect(built.find((a) => a.id === 'open')?.description).toBe(
      '切入工作会话查看或修订方案（Ctrl+P / $revise）',
    );

    // Inbox overlay pre-selects recommended [1] as [☑ 1:...] alongside [▸ 2:...] without p:批准方案并执行, and pressing p triggers nothing
    const handoff = makeDraftHandoff({ quickActions: built });
    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'default',
        busy: false,
        handoffs: [handoff],
      },
      (action) => emitted.push(action),
      () => {},
    );
    expect(overlay.getSelectedReplyIds()).toEqual(['1']);
    const rendered = stripAnsi(overlay.render(132).join('\n'));
    expect(rendered).toContain('$1 ★ 按方案一全量落地 V2.1');
    expect(rendered).toContain('[☑ 1:');
    expect(rendered).toContain('[▸ 2:');
    expect(rendered).not.toContain('p:批准方案并执行');

    overlay.handleInput('\t');
    overlay.handleInput('p');
    overlay.handleInput('P');
    expect(emitted).toHaveLength(0);
  });

  it('(b) self-heals already-persisted S-15 and S-107 handoffs containing phantom approve_plan alongside contextual replies (including in REPL $do)', async () => {
    const persistedS15 = makeDraftHandoff({
      quickActions: [
        {
          id: 'approve',
          label: '批准方案并执行',
          kind: 'approve_plan',
          description: '批准当前方案、解锁写权限并自动派发后台继续实施',
          recommended: true,
        },
        {
          id: '1',
          label: '按方案一全量落地 V2.1',
          kind: 'reply',
          prompt: '选择 [1]，全按 V2.1 落地',
          recommended: true,
        },
        {
          id: '2',
          label: '按方案二仅改 service-a',
          kind: 'reply',
          prompt: '选择 [2]，仅修改 service-a 的确定项',
        },
        {
          id: 'open',
          label: '进会话',
          kind: 'inspect',
          description: '切入工作会话查看或修订方案（Ctrl+P / $revise）',
        },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    });

    const healedS15 = resolveEffectiveQuickActions(persistedS15);
    expect(healedS15.map((a) => a.id)).toEqual(['1', '2', 'open', 'ack', 'cancel']);
    expect(healedS15.some((a) => a.kind === 'approve_plan')).toBe(false);
    expect(healedS15.filter((a) => a.recommended).map((a) => a.id)).toEqual(['1']);

    // S-107 persisted case with 3 concrete options where option 1 starts with "$approve ..."
    const persistedS107 = makeDraftHandoff({
      id: 'hof_s107_repro',
      sessionCode: 'S-107',
      sessionPolicy: {
        style: 'sage',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
      quickActions: [
        {
          id: 'approve',
          label: '批准方案并执行',
          kind: 'approve_plan',
          recommended: true,
        },
        {
          id: '1',
          label: '批准执行 3 波次代码改造',
          kind: 'reply',
          prompt: '$approve 按已存方案执行 3 波次代码改造（轻量智能规划 + 实时回调 + TUI 多角色展示）',
          recommended: true,
        },
        {
          id: '2',
          label: '先做配置调优',
          kind: 'reply',
          prompt: '执行方案 [2]：不改代码，先把 decision.mode 切为 auto',
        },
        {
          id: '3',
          label: '调优配置并批准代码改造',
          kind: 'reply',
          prompt: '先完成配置调优，并 $approve 推进 3 波次代码改造',
        },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    });

    const healedS107 = resolveEffectiveQuickActions(persistedS107);
    expect(healedS107.map((a) => a.id)).toEqual(['1', '2', '3', 'open', 'ack', 'cancel']);
    expect(healedS107.some((a) => a.kind === 'approve_plan')).toBe(false);
    expect(healedS107.some((a) => a.kind === 'complete')).toBe(false);

    // REPL `$do` listing reflects self-healed quick actions instead of raw persisted quickActions
    const dir = await makeTempDir('orc-s131-repl-do-');
    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge(async () => ({ text: 'ok' })) });
    openApps.push(app);
    const domain = app.domains.resolve('default');
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'SmartBid V2.1',
      goal: 'SmartBid V2.1',
      cwd: dir,
    });
    const parsedPlan = parseAndValidatePlan(VALID_4_SECTION_PLAN);
    app.store.createSessionPlan({
      workSessionId: ws.id,
      markdown: VALID_4_SECTION_PLAN,
      sections: parsedPlan.sections!,
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', { actor: 'agent' });
    app.store.createSessionHandoff({
      domainId: domain.id,
      workSessionId: ws.id,
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: '待拍板方案一/方案二',
      summaryMarkdown: '**结论**：待拍板',
      artifacts: [],
      quickActions: persistedS15.quickActions,
      summarySource: 'llm',
      deliveryState: 'pending',
      durationMs: 1000,
    });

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
        domainSlug: 'default',
        cwd: dir,
        input: replIn,
        output: replOutStream,
      });
      await new Promise((r) => setTimeout(r, 25));
      replIn.write('$do\n');
      await new Promise((r) => setTimeout(r, 30));
      replIn.write('$exit\n');
      await replPromise;
    } finally {
      process.stdout.write = origWrite;
    }
    const cleanOut = stripAnsi(replOut);
    expect(cleanOut).toContain('actions: 1, 2, open, ack, cancel');
    expect(cleanOut).not.toContain('actions: approve,');
  });

  it('(c) preserves pure Plan Ready (waiting + draft + no contextual replies) with approve_plan FIRST and recommended', () => {
    const actions = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      phaseGate: 'plan_approval',
      hasPendingDraftPlan: true,
      hasApprovedPlan: false,
      contextualReplies: [],
    });

    expect(actions.map((a) => a.id)).toEqual(['approve', 'open', 'ack', 'cancel']);
    expect(actions[0]).toMatchObject({
      id: 'approve',
      label: '批准方案并执行',
      kind: 'approve_plan',
      recommended: true,
    });
    expect(actions.some((a) => a.kind === 'complete')).toBe(false);

    const persistedPurePlanReady = makeDraftHandoff({
      sessionPolicy: {
        style: 'sage',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
      quickActions: actions,
    });
    const resolved = resolveEffectiveQuickActions(persistedPurePlanReady);
    expect(resolved[0]).toMatchObject({
      id: 'approve',
      kind: 'approve_plan',
      recommended: true,
    });

    const emitted: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'default',
        busy: false,
        handoffs: [persistedPurePlanReady],
      },
      (action) => emitted.push(action),
      () => {},
    );
    const rendered = stripAnsi(overlay.render(132).join('\n'));
    expect(rendered).toContain('p:批准方案并执行');
    // Recommended `approve_plan` (`p`) is focused in System Actions; pressing `p` focuses without submitting until Enter
    overlay.handleInput('\t');
    expect(overlay.getFocusedQuickAction()?.kind).toBe('approve_plan');
    overlay.handleInput('p');
    expect(overlay.getFocusedQuickAction()?.kind).toBe('approve_plan');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('approve_plan');
    expect(emitted).toHaveLength(0);
    overlay.handleInput('\r');
    expect(emitted).toContainEqual({
      type: 'approve_plan',
      handoffId: persistedPurePlanReady.id,
      sessionCode: persistedPurePlanReady.sessionCode,
    });
  });

  it('(d) collapses a single pure plan-approval echo into native approve_plan, while preserving a single substantive contextual reply', () => {
    // Pure echo detection accuracy
    expect(
      isPurePlanApprovalEchoReply({
        label: '批准方案并执行',
        prompt: '批准当前方案并执行',
      }),
    ).toBe(true);
    expect(
      isPurePlanApprovalEchoReply({
        label: '$approve',
        prompt: '$approve',
      }),
    ).toBe(true);
    expect(
      isPurePlanApprovalEchoReply({
        label: '同意当前方案并实施',
        prompt: '同意当前方案并实施',
      }),
    ).toBe(true);
    expect(
      isPurePlanApprovalEchoReply({
        label: 'approve plan and execute',
        prompt: 'approve plan and execute',
      }),
    ).toBe(true);

    // Non-echo concrete choices MUST NOT match
    expect(
      isPurePlanApprovalEchoReply({
        label: '按方案一全量落地 V2.1',
        prompt: '选择 [1]，全按 V2.1 落地',
      }),
    ).toBe(false);
    expect(
      isPurePlanApprovalEchoReply({
        label: '批准执行 3 波次代码改造',
        prompt: '$approve 按已存方案执行 3 波次代码改造',
      }),
    ).toBe(false);
    expect(
      isPurePlanApprovalEchoReply({
        label: '批准方案并执行',
        prompt: '批准执行 3 波次代码改造',
      }),
    ).toBe(false);
    expect(
      isPurePlanApprovalEchoReply({
        label: '先补枚举 14 再继续',
        prompt: '先在 demo-protocols 补枚举 14 并更新草案',
      }),
    ).toBe(false);

    const singleEcho: SessionQuickAction[] = [
      {
        id: '1',
        label: '批准方案并执行',
        kind: 'reply',
        prompt: '批准当前方案并执行',
        recommended: true,
      },
    ];
    const collapsedBuilt = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      phaseGate: 'plan_approval',
      hasPendingDraftPlan: true,
      hasApprovedPlan: false,
      contextualReplies: singleEcho,
    });
    expect(collapsedBuilt.map((a) => a.id)).toEqual(['approve', 'open', 'ack', 'cancel']);
    expect(collapsedBuilt[0]).toMatchObject({ kind: 'approve_plan', recommended: true });

    const persistedEchoHandoff = makeDraftHandoff({
      quickActions: [
        ...singleEcho,
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    });
    const collapsedResolved = resolveEffectiveQuickActions(persistedEchoHandoff);
    expect(collapsedResolved.map((a) => a.id)).toEqual(['approve', 'open', 'ack', 'cancel']);
    expect(collapsedResolved[0]).toMatchObject({ kind: 'approve_plan', recommended: true });

    // Single substantive contextual reply keeps $1 and suppresses approve_plan & complete
    const singleSubstantive: SessionQuickAction[] = [
      {
        id: '1',
        label: '先补枚举 14 再继续',
        kind: 'reply',
        prompt: '先在 demo-protocols 补枚举 14 并更新草案',
      },
    ];
    const keptBuilt = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      phaseGate: 'none',
      hasPendingDraftPlan: true,
      hasApprovedPlan: false,
      contextualReplies: singleSubstantive,
    });
    expect(keptBuilt.map((a) => a.id)).toEqual(['1', 'open', 'ack', 'cancel']);
    expect(keptBuilt.some((a) => a.kind === 'approve_plan')).toBe(false);
    expect(keptBuilt.some((a) => a.kind === 'complete')).toBe(false);

    const persistedSubstantive = makeDraftHandoff({
      quickActions: [
        { id: 'approve', label: '批准方案并执行', kind: 'approve_plan', recommended: true },
        ...singleSubstantive,
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    });
    const keptResolved = resolveEffectiveQuickActions(persistedSubstantive);
    expect(keptResolved.map((a) => a.id)).toEqual(['1', 'open', 'ack', 'cancel']);
    expect(keptResolved.some((a) => a.kind === 'approve_plan')).toBe(false);
  });

  it('(e) cleans up stale draft plans on done/cancelled (S-98 reproduction) while keeping approved plans as approved', async () => {
    const dir = await makeTempDir('orc-s131-s98-stale-draft-');
    const app = createOrcApp({
      orcHome: dir,
      bridge: new FakeBridge(async () => ({ text: 'ok' })),
    });
    openApps.push(app);
    const parsedPlan = parseAndValidatePlan(VALID_4_SECTION_PLAN);

    // 1. S-98 case: phaseGate='none' session saves draft Plan v1, then completes -> Plan v1 becomes 'superseded'
    const s98 = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'S-98 stale draft reproduction',
      goal: 'Implement feature and later handle follow-up choices',
      cwd: dir,
      policy: { phaseGate: 'none', verificationMode: 'quick' },
    });
    const draftV1 = app.store.createSessionPlan({
      workSessionId: s98.id,
      markdown: VALID_4_SECTION_PLAN,
      sections: parsedPlan.sections!,
    });
    expect(draftV1.status).toBe('draft');
    expect(app.workSessions.getActivePlan(s98.id)?.status).toBe('draft');

    app.workSessions.completeWorkSession(s98.id, {
      verificationSummary: 'Implemented and verified',
      actor: 'user',
    });
    expect(app.workSessions.getActivePlan(s98.id)?.status).toBe('superseded');

    // Reopen session and enter waiting with 3 follow-up choices -> must NOT show [Plan Ready] or approve_plan
    app.workSessions.transitionWorkSession(s98.id, 'active', { actor: 'user' });
    app.workSessions.transitionWorkSession(s98.id, 'waiting', { actor: 'agent' });
    const followUpHandoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: s98.id,
      turnOutcome: 'completed',
      replyText: [
        '已完成复核，请选择下一步：',
        '```orc-quick-actions',
        JSON.stringify([
          { label: '同步推送远端', prompt: '选 1：同步推送远端', recommended: true },
          { label: '仅本地合入 main', prompt: '选 2：仅本地合入 main' },
          { label: '先运行完整压测再合入', prompt: '选 3：先运行完整压测再合入' },
        ]),
        '```',
      ].join('\n'),
      durationMs: 500,
    });
    expect(followUpHandoff).toBeDefined();
    expect(followUpHandoff!.activePlanStatus).toBe('superseded');
    expect(formatHandoffOutcomeLabel(followUpHandoff!)).not.toBe(t('task.outcome.planReady'));
    const followUpActions = resolveEffectiveQuickActions(followUpHandoff!);
    expect(followUpActions.some((a) => a.kind === 'approve_plan')).toBe(false);
    expect(followUpActions.filter((a) => a.kind === 'reply').map((a) => a.id)).toEqual([
      '1',
      '2',
      '3',
    ]);

    // 2. Cancelling a session also supersedes its unapproved draft plan
    const wsCancelled = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Cancel supersedes draft',
      goal: 'Cancel supersedes draft',
      cwd: dir,
      policy: { phaseGate: 'none', verificationMode: 'quick' },
    });
    app.store.createSessionPlan({
      workSessionId: wsCancelled.id,
      markdown: VALID_4_SECTION_PLAN,
      sections: parsedPlan.sections!,
    });
    expect(app.workSessions.getActivePlan(wsCancelled.id)?.status).toBe('draft');
    app.workSessions.cancelWorkSession(wsCancelled.id, { reason: 'No longer needed' });
    expect(app.workSessions.getActivePlan(wsCancelled.id)?.status).toBe('superseded');

    // 3. Approved plan stays 'approved' when session transitions to done
    const wsApproved = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Approved stays approved',
      goal: 'Approved stays approved',
      cwd: dir,
      policy: { phaseGate: 'plan_approval', verificationMode: 'quick' },
    });
    const planApproved = app.store.createSessionPlan({
      workSessionId: wsApproved.id,
      markdown: VALID_4_SECTION_PLAN,
      sections: parsedPlan.sections!,
    });
    app.workSessions.approvePlan(wsApproved.id, planApproved.version);
    expect(app.workSessions.getActivePlan(wsApproved.id)?.status).toBe('approved');
    app.workSessions.completeWorkSession(wsApproved.id, {
      verificationSummary: 'Verified',
      actor: 'user',
    });
    expect(app.workSessions.getActivePlan(wsApproved.id)?.status).toBe('approved');
  });

  it('(f) produces accurate defaultFollowUpHint for draft plans with options vs phaseGate none/plan_approval, and updates plugin prompt contracts', async () => {
    const wsNone = makeFakeSession({
      policy: {
        style: 'sage',
        complexity: 'complex',
        phaseGate: 'none',
        verificationMode: 'quick',
      },
    });
    const wsLocked = makeFakeSession({
      policy: {
        style: 'sage',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
    });

    // 1. Draft + contextual replies -> option-selection hint (no false '按 p', no false write-lock claim)
    const hintWithOptions = defaultFollowUpHint(wsNone, 'awaiting_action', {
      activePlanStatus: 'draft',
      hasContextualReplies: true,
    });
    expect(hintWithOptions).toBe(
      '方案草案含待拍板选项：可在主会话用 $do 选编号选项（如 $do 1）或按 Ctrl+N 直接回复确认，也可进会话 Ctrl+P 审阅方案。',
    );
    expect(hintWithOptions).not.toContain('按 p');
    expect(hintWithOptions).not.toContain('工作区已锁定');

    // 2. Draft + no replies + phaseGate='none' -> omits false write-lock claim
    const hintNoneNoReplies = defaultFollowUpHint(wsNone, 'awaiting_action', {
      activePlanStatus: 'draft',
      hasContextualReplies: false,
    });
    expect(hintNoneNoReplies).toContain('$do approve');
    expect(hintNoneNoReplies).toContain('按 p');
    expect(hintNoneNoReplies).not.toContain('审批前工作区已锁定');

    // 3. Draft + no replies + phaseGate='plan_approval' -> keeps write-lock note
    const hintLockedNoReplies = defaultFollowUpHint(wsLocked, 'awaiting_action', {
      activePlanStatus: 'draft',
      hasContextualReplies: false,
    });
    expect(hintLockedNoReplies).toContain('（审批前工作区已锁定）');
    expect(hintLockedNoReplies).toContain('$do approve');

    // 4. End-to-end heuristic handoff + work-sessions plugin prompt contracts
    const dir = await makeTempDir('orc-s131-plugin-prompts-');
    const app = createOrcApp({
      orcHome: dir,
      bridge: new FakeBridge(async () => ({ text: 'ok' })),
    });
    openApps.push(app);
    const epicWs = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Epic prompt contract check',
      goal: 'Epic prompt contract check',
      preset: 'epic',
      cwd: dir,
    });
    const plugin = createWorkSessionsPlugin(app);
    const pluginCtx = {
      mode: 'work_session' as const,
      domainSlug: 'default',
      cwd: dir,
      sessionId: epicWs.transcriptSessionId,
      workSessionId: epicWs.id,
      getActiveWorkSessionId: () => epicWs.id,
    };

    const tools = plugin.createTools(pluginCtx);
    const savePlanTool = tools.find((tool) => tool.name === 'session_save_plan')!;
    expect(savePlanTool.description).toContain('ready-to-approve');
    expect(savePlanTool.description).toContain('- [1]');

    // Before draft plan exists: prompt tells agent to wait for blocking choices before calling session_save_plan
    const promptBeforeDraft = plugin.buildSystemPrompt(pluginCtx);
    expect(promptBeforeDraft).toContain('ready-to-approve 4-section plan');
    expect(promptBeforeDraft).toContain('wait for user confirmation before calling `session_save_plan`');

    // After draft plan exists: prompt tells agent Draft Plan v1 is saved and to call session_approve_plan on user confirmation
    const parsedPlan = parseAndValidatePlan(VALID_4_SECTION_PLAN);
    app.store.createSessionPlan({
      workSessionId: epicWs.id,
      markdown: VALID_4_SECTION_PLAN,
      sections: parsedPlan.sections!,
    });
    const promptWithDraft = plugin.buildSystemPrompt(pluginCtx);
    expect(promptWithDraft).toContain('Draft Plan v1 is already saved');
    expect(promptWithDraft).toContain('session_approve_plan');

    // Heuristic handoff on draft + options persists option-selection hint and suppresses approve_plan
    app.workSessions.transitionWorkSession(epicWs.id, 'waiting', { actor: 'agent' });
    const h = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: epicWs.id,
      turnOutcome: 'completed',
      replyText: [
        '请先拍板口径：',
        '```orc-quick-actions',
        JSON.stringify([
          { label: '方案一全量落地', prompt: '选 1：方案一全量落地', recommended: true },
          { label: '方案二仅改确定项', prompt: '选 2：方案二仅改确定项' },
        ]),
        '```',
      ].join('\n'),
      durationMs: 200,
    });
    expect(h).toBeDefined();
    expect(h!.followUpHint).toContain('方案草案含待拍板选项');
    expect(h!.followUpHint).not.toContain('按 p');
    expect(h!.quickActions.some((a) => a.kind === 'approve_plan')).toBe(false);
    expect(h!.quickActions.map((a) => a.id)).toEqual(['1', '2', 'open', 'ack', 'cancel']);
  });
});
