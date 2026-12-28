import { visibleWidth } from '@mariozechner/pi-tui';
import { describe, expect, it } from 'vitest';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import {
  TaskSidebarComponent,
  type SessionSidebarLiveMeta,
} from '../src/cli/tui/components/task-sidebar.js';
import type { BoardSessionRow } from '../src/cli/tui/components/board-overlay.js';
import { formatHumanToolAction } from '../src/cli/tui/theme.js';
import type { SessionTaskTreeNode, WorkSession } from '../src/domain/types.js';

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

function makeSession(overrides: Partial<WorkSession> = {}): WorkSession {
  const now = new Date().toISOString();
  return {
    id: 'wses_s107_demo',
    domainId: 'dom_personal',
    code: 'S-102',
    title: '优化 demo-todo 前后端性能',
    goal: '在不改动功能的情况下优化性能',
    status: 'active',
    policy: {
      style: 'sage',
      preset: 'epic',
      phaseGate: 'none',
      verificationMode: 'strict',
    },
    autoCreated: false,
    routeReason: '智能规划($epic): 识别为跨模块/系统级改造',
    cwd: '/tmp/demo',
    transcriptSessionId: 'ses_s107_demo',
    activePlanVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTaskNode(overrides: Partial<SessionTaskTreeNode> = {}): SessionTaskTreeNode {
  const now = new Date().toISOString();
  return {
    id: 'tsk_be',
    scopeType: 'work_session',
    scopeId: 'wses_s107_demo',
    key: 'BE-PERF',
    position: 0,
    title: '后端 ORM 批量查询优化',
    objective: '消除 N+1',
    acceptance: '单测通过',
    dependsOn: [],
    roleId: 'fixer',
    status: 'in_progress',
    artifacts: [],
    attempts: 1,
    createdAt: now,
    updatedAt: now,
    depth: 0,
    children: [],
    ...overrides,
  };
}

describe('S-107 Wave 2: TUI multi-role & smart-planning visibility', () => {
  it('formats semantic Chinese actions for multi-role and task orchestration tools in formatHumanToolAction', () => {
    expect(formatHumanToolAction('mcp__orc__orch_consult_role')).toBe('正在咨询专家角色');
    expect(formatHumanToolAction('orch_delegate_role')).toBe('正在委派专家角色');
    expect(formatHumanToolAction('orch_run_council')).toBe('正在召开多模型会审');
    expect(formatHumanToolAction('orch_run_review')).toBe('正在执行独立评审');
    expect(formatHumanToolAction('task_run')).toBe('正在运行子任务波次');
    expect(formatHumanToolAction('task_set_tree')).toBe('正在规划子任务');
    expect(formatHumanToolAction('session_advance_step')).toBe('正在推进阶段步骤');
  });

  it('renders semantic role/task/step tool cards and collaboration summary banner in MessageFeedComponent', () => {
    const feed = new MessageFeedComponent();
    const item = feed.startAssistantMessage('acp:antigravity@gemini-4-neon');
    item.tools.push(
      {
        id: 't1',
        name: 'mcp__orc__orch_consult_role',
        input: { roleId: 'oracle', prompt: '评审 demo-todo 前后端性能优化方案与并发风险' },
        status: 'running',
        startedAt: Date.now() - 3200,
      },
      {
        id: 't2',
        name: 'task_run',
        input: { mode: 'next_wave', concurrency: 2 },
        status: 'ok',
        startedAt: Date.now() - 8000,
        durationMs: 4200,
      },
      {
        id: 't3',
        name: 'session_advance_step',
        input: { stepId: 'explore', status: 'done' },
        status: 'ok',
        startedAt: Date.now() - 1000,
        durationMs: 12,
      },
      {
        id: 't4',
        name: 'orch_run_council',
        input: { preset: 'arch', prompt: '对比两种状态总线设计取舍' },
        status: 'ok',
        startedAt: Date.now() - 5000,
        durationMs: 2500,
      },
    );
    item.text = '已完成探查与评审。';
    item.status = 'done';

    const rendered = stripAnsi(feed.render(100).join('\n'));
    expect(rendered).toContain('@oracle');
    expect(rendered).toContain('评审 demo-todo 前后端性能优化方案');
    expect(rendered).toContain('task_run mode=next_wave');
    expect(rendered).toContain('step explore → done');
    expect(rendered).toContain('@council:arch');

    // Reload history with collaborationSummary -> preserves role & planning trail across session switches
    feed.loadHistory(
      [
        {
          id: 'm1',
          sessionId: 'ses_1',
          role: 'user',
          content: '优化 demo-todo 性能',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'm2',
          sessionId: 'ses_1',
          role: 'assistant',
          content: '已完成优化',
          createdAt: new Date().toISOString(),
        },
      ],
      'sage',
      'S-102',
      {
        collaborationSummary: '规划: $epic · 角色: @oracle×2 @reviewer×1 · Tasks: 3/3',
      },
    );
    const histRendered = stripAnsi(feed.render(100).join('\n'));
    expect(histRendered).toContain('规划: $epic · 角色: @oracle×2 @reviewer×1 · Tasks: 3/3');
  });

  it('renders @role badges on sidebar task rows and active role label on running sessions without width overflow', () => {
    const ws = makeSession();
    const taskNode = makeTaskNode({ roleId: 'designer', title: '前端组件懒加载' });
    const row: BoardSessionRow = {
      session: ws,
      completedTasks: 1,
      totalTasks: 3,
      taskTree: [taskNode],
      isActive: true,
    };
    const liveMap = new Map<string, SessionSidebarLiveMeta>([
      [
        ws.id,
        {
          startedAt: Date.now() - 12_000,
          activeRoleLabel: '@oracle',
          waitingApproval: false,
          queuedCount: 0,
        },
      ],
    ]);

    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        sessions: [row],
        activeWorkSessionId: ws.id,
        currentPermissionMode: 'auto',
        busy: false,
        liveByWorkSessionId: liveMap,
      },
      () => {},
      () => {},
    );

    // Wide sidebar: displays both active @oracle on session row and @designer on task row
    const wideLines = sidebar.render(52, 20);
    const widePlain = stripAnsi(wideLines.join('\n'));
    expect(widePlain).toContain('@oracle');
    expect(widePlain).toContain('@designer');
    for (const line of wideLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(52);
    }

    // Narrow sidebar (width=24 & 32): never overflows visible columns
    for (const width of [24, 32]) {
      const narrowLines = sidebar.render(width, 20);
      for (const line of narrowLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  it('renders active delegations, role counts, and smart planning routeReason in MissionStripComponent cleanly across widths', () => {
    const ws = makeSession();
    const strip = new MissionStripComponent({
      session: ws,
      tasks: [],
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
      activeDelegations: [
        {
          roleId: 'oracle',
          bindingLabel: 'acp:codex@gpt-6.3-astra · think:medium [readonly]',
          startedAt: Date.now() - 14_000,
        },
      ],
      roleSummary: [
        { roleId: 'oracle', count: 2 },
        { roleId: 'reviewer', count: 1 },
      ],
      liveMeta: {
        startedAt: Date.now() - 30_000,
        activeToolName: 'orch_consult_role',
        activeRoleLabel: '@oracle',
        waitingApproval: false,
        queuedCount: 0,
      },
    });

    const lines100 = strip.render(100);
    const text100 = stripAnsi(lines100.join('\n'));
    expect(text100).toContain('roles @oracle×2 @reviewer×1');
    expect(text100).toContain('@oracle (codex@gpt-6.3-astra)');

    for (const width of [60, 80, 100]) {
      const lines = strip.render(width);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    // Idle state surfaces smart-planning routeReason in hint line
    strip.update({
      session: makeSession({
        policy: { style: 'sage', preset: 'fix', phaseGate: 'none', verificationMode: 'strict' },
        routeReason: '智能规划($fix): 识别为缺陷排查/修复',
      }),
      tasks: [],
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
      roleSummary: [{ roleId: 'explorer', count: 1 }],
    });
    const idleText = stripAnsi(strip.render(100).join('\n'));
    expect(idleText).toContain('智能规划($fix): 识别为缺陷排查/修复');
    expect(idleText).toContain('roles @explorer×1');

    // Scoped task.id lookup prevents colliding keys (e.g. T1 in two sessions) from leaking tools
    const t1SessionA = makeTaskNode({ id: 'tsk_session_a_t1', key: 'T1', title: 'Session A T1' });
    strip.update({
      session: ws,
      tasks: [t1SessionA],
      taskTree: {
        scopeType: 'work_session',
        scopeId: ws.id,
        roots: [t1SessionA],
        flat: [t1SessionA],
        summary: {
          total: 1,
          pending: 0,
          inProgress: 1,
          waitingApproval: 0,
          done: 0,
          blocked: 0,
          failed: 0,
          cancelled: 0,
          skipped: 0,
        },
      },
      runningSinceByTaskKey: new Map([
        ['tsk_session_a_t1', Date.now() - 4000],
        ['tsk_session_b_t1', Date.now() - 9000],
      ]),
      activeToolByTaskKey: new Map([
        ['tsk_session_a_t1', 'read_file'],
        ['tsk_session_b_t1', 'run_command'],
      ]),
    });
    const scopedText = stripAnsi(strip.render(100).join('\n'));
    expect(scopedText).toContain('read_file');
    expect(scopedText).not.toContain('run_command');
  });
});
