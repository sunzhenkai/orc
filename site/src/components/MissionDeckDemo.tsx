import { useState } from 'react';

type DeckMode = 'orchestrator' | 'board' | 'council';
type SidebarTaskId = 'W-14' | 'W-11' | 'P-09';

interface SidebarTask {
  readonly code: SidebarTaskId;
  readonly title: string;
  readonly statusLabel: string;
  readonly pillClass: 'pill-ok' | 'pill-amber' | 'pill-info';
  readonly policy: string;
  readonly prompt: string;
  readonly strip: string;
  readonly steps: readonly { readonly text: string; readonly badge: string; readonly tone: 'pill-ok' | 'pill-amber' | 'pill-info' }[];
  readonly approval: { readonly title: string; readonly detail: string };
}

const SIDEBAR_TASKS: readonly SidebarTask[] = [
  {
    code: 'W-14',
    title: '为登录接口补令牌桶限流',
    statusLabel: 'running',
    pillClass: 'pill-ok',
    policy: '$epic · formal / dag / strict',
    prompt: '$epic 为 /api/login 补 Redis 令牌桶限流与压测回归',
    strip: 'W-14 · running · DAG 2/3 子任务并行中',
    steps: [
      { text: 'S1 · role:explorer — 测绘认证中间件与限流配置入口', badge: 'done', tone: 'pill-ok' },
      { text: 'S2 · acp:codex@o3 — 实现滑窗令牌桶与降级开关', badge: 'running', tone: 'pill-amber' },
      { text: 'S3 · role:fixer — 编写并发限流单测与回归校验', badge: 'queued', tone: 'pill-info' },
    ],
    approval: {
      title: 'FIFO 权限审批队列 [W-14 · ask]',
      detail: 'S2 请求执行 `pnpm test tests/rate-limit.test.ts` — 按 [y] 单次放行 / [a] 本任务自动 / [n] 拒绝',
    },
  },
  {
    code: 'W-11',
    title: '重构任务收件箱筛选交互',
    statusLabel: 'exploring',
    pillClass: 'pill-info',
    policy: '$shape · gate:intent_confirm',
    prompt: '$shape 优化右侧任务边栏与收件箱快捷键联动体验',
    strip: 'W-11 · exploring · 写门禁已锁定（待拍板方案）',
    steps: [
      { text: '只读核查 src/cli/tui/components/task-sidebar.ts 现状', badge: 'done', tone: 'pill-ok' },
      { text: '已生成 3 套交互方案，等待你确认编号后自动解锁写门禁', badge: 'waiting', tone: 'pill-info' },
    ],
    approval: {
      title: '阶段写门禁生效（intent_confirm）',
      detail: '工作区写操作与变更命令已由机制层锁定；回复方案编号或执行 $do 立即解锁并推进。',
    },
  },
  {
    code: 'P-09',
    title: '排查 WAL 锁竞争偶发超时',
    statusLabel: 'verifying',
    pillClass: 'pill-amber',
    policy: '$fix · light / direct / strict',
    prompt: '$fix 修复多后台任务同时写检查点时的 SQLite BUSY 报错',
    strip: 'P-09 · verifying · 已通过 42/42 并发回归用例',
    steps: [
      { text: '复现并发写入争用，定位缺失 busy_timeout 边界', badge: 'done', tone: 'pill-ok' },
      { text: '启用统一事务序列化与退避重试，全量单测绿灯', badge: 'verified', tone: 'pill-ok' },
    ],
    approval: {
      title: '验收交接摘要已就绪（Handoff）',
      detail: '按 Ctrl+N 打开收件箱查看变更摘要，一键确认关闭或退回继续修订。',
    },
  },
];

export default function MissionDeckDemo() {
  const [mode, setMode] = useState<DeckMode>('orchestrator');
  const [selectedTask, setSelectedTask] = useState<SidebarTaskId>('W-14');

  const activeTask =
    SIDEBAR_TASKS.find((item) => item.code === selectedTask) ?? SIDEBAR_TASKS[0];

  return (
    <div className="deck-shell" aria-label="Mission Deck 终端交互演示">
      <div className="deck-chrome">
        <div className="deck-dots" aria-hidden="true">
          <span className="deck-dot" />
          <span className="deck-dot dot-amber" />
          <span className="deck-dot dot-ok" />
          <span className="deck-title-meta" style={{ marginLeft: 6 }}>
            orc · domain:work
          </span>
        </div>

        <div className="deck-tabs" role="tablist" aria-label="Mission Deck 视图模式">
          {(
            [
              ['orchestrator', 'Orchestrator'],
              ['board', 'Board'],
              ['council', '@council'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={mode === key}
              className={mode === key ? 'deck-tab is-active' : 'deck-tab'}
              onClick={() => setMode(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="deck-body">
        <div className="deck-main">
          {mode === 'orchestrator' && (
            <>
              <div className="deck-strip">
                <span>{activeTask.strip}</span>
                <span>{activeTask.policy}</span>
              </div>

              <div className="deck-prompt-line">
                <span className="deck-prompt-mark" aria-hidden="true">
                  ❯
                </span>
                <span>{activeTask.prompt}</span>
              </div>

              <div className="deck-log-block">
                {activeTask.steps.map((step) => (
                  <div key={step.text} className="deck-log-row">
                    <span className="deck-log-text">{step.text}</span>
                    <span className={`deck-pill ${step.tone}`}>{step.badge}</span>
                  </div>
                ))}
              </div>

              <div className="deck-approval">
                <div className="deck-approval-head">
                  <span>{activeTask.approval.title}</span>
                  <span>Checkpoint v3</span>
                </div>
                <div>{activeTask.approval.detail}</div>
              </div>
            </>
          )}

          {mode === 'board' && (
            <>
              <div className="deck-strip">
                <span>Mission Board · 1.Tasks / 2.Todos / 3.Workers / 4.Archive</span>
                <span>3 Active · 12 Archived</span>
              </div>

              <div className="deck-log-block">
                <div className="deck-log-row">
                  <span className="deck-log-text">
                    <strong>Worker · role:explorer</strong> → native:openai@gpt-4o-mini
                  </span>
                  <span className="deck-pill pill-ok">idle</span>
                </div>
                <div className="deck-log-row">
                  <span className="deck-log-text">
                    <strong>Worker · W-14/S2</strong> → acp:codex@o3 (running 48s)
                  </span>
                  <span className="deck-pill pill-amber">busy</span>
                </div>
                <div className="deck-log-row">
                  <span className="deck-log-text">
                    <strong>Worker · role:designer</strong> → acp:opencode@claude-sonnet-4
                  </span>
                  <span className="deck-pill pill-info">ready</span>
                </div>
                <div className="deck-log-row">
                  <span className="deck-log-text">
                    <strong>Archive Gate</strong> → 删除仅在 4.Archive 放行，防误删历史
                  </span>
                  <span className="deck-pill pill-ok">protected</span>
                </div>
              </div>

              <div className="deck-approval">
                <div className="deck-approval-head">
                  <span>Todo 多级步骤树 · 实时同步</span>
                  <span>Ctrl+O 展开</span>
                </div>
                <div>
                  ✓ 架构探查与方案批准 → ▶ S2 核心限流实现 (68%) → ○ S3 并发压测回归
                </div>
              </div>
            </>
          )}

          {mode === 'council' && (
            <>
              <div className="deck-strip">
                <span>@council 多模型并行合议 · 2 席位 + 1 主席综合</span>
                <span>readonly</span>
              </div>

              <div className="deck-prompt-line">
                <span className="deck-prompt-mark" aria-hidden="true">
                  ❯
                </span>
                <span>@council 本地编排状态该用 WAL SQLite 还是外置 Postgres？</span>
              </div>

              <div className="deck-log-block">
                <div className="deck-log-row">
                  <span className="deck-log-text">
                    <strong>席位 alpha (工程务实)</strong>：单机 CLI 首选 node:sqlite WAL，零运维开箱即用。
                  </span>
                  <span className="deck-pill pill-ok">1.8s</span>
                </div>
                <div className="deck-log-row">
                  <span className="deck-log-text">
                    <strong>席位 beta (架构演进)</strong>：存储接口抽象为 Port，保留未来多机同步扩展 seam。
                  </span>
                  <span className="deck-pill pill-ok">2.1s</span>
                </div>
              </div>

              <div className="deck-approval">
                <div className="deck-approval-head">
                  <span>主席裁决（Master · claude-opus-4）</span>
                  <span>共识达成</span>
                </div>
                <div>
                  默认落盘 ~/.orc/orc.db（SQLite WAL + 显式迁移），通过 StoragePort 隔离领域层。
                </div>
              </div>
            </>
          )}
        </div>

        <aside className="deck-sidebar" aria-label="右侧后台任务边栏">
          <div className="deck-sidebar-title">
            <span>Tasks Sidebar</span>
            <span>Ctrl+R</span>
          </div>
          {SIDEBAR_TASKS.map((task) => {
            const isSelected = task.code === selectedTask && mode === 'orchestrator';
            return (
              <button
                key={task.code}
                type="button"
                className={isSelected ? 'deck-task-btn is-selected' : 'deck-task-btn'}
                onClick={() => {
                  setSelectedTask(task.code);
                  setMode('orchestrator');
                }}
              >
                <span className="deck-task-top">
                  <span className="deck-task-code">{task.code}</span>
                  <span className={`deck-pill ${task.pillClass}`}>{task.statusLabel}</span>
                </span>
                <span className="deck-task-name">{task.title}</span>
                <span className="deck-task-meta">{task.policy}</span>
              </button>
            );
          })}
        </aside>
      </div>

      <div className="deck-footer">
        <span>
          <kbd>Ctrl+K</kbd> 模式 · <kbd>Ctrl+B</kbd> 看板 · <kbd>Ctrl+G</kbd> Agent ·{' '}
          <kbd>Ctrl+P</kbd> 方案
        </span>
        <span>harnix · pi-tui</span>
      </div>
    </div>
  );
}
