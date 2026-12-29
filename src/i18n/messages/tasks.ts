export const TASKS_EN = {
  // Task preset badges & descriptions
  'task.preset.badge.shapeAlign': 'shape·align',
  'task.preset.badge.sageAlign': 'sage·align',
  'task.preset.badge.sageReview': 'sage·review',
  'task.preset.badge.planReview': 'plan·review',
  'task.preset.badge.epicReview': 'epic·review',
  'task.preset.badge.researchRo': 'research·ro',
  'task.preset.desc.ship':
    'Fast-ship (clear lightweight task): skip ceremony, implement directly, minimal verify & close',
  'task.preset.desc.shape':
    'Align first (unclear scope): read-only reconnaissance & options first, edit only after confirmation',
  'task.preset.desc.fix':
    'Root-cause fix (bug/failure): reproduce & gather firsthand evidence first, then minimal fix + strict regression',
  'task.preset.desc.epic':
    'Heavy orchestration (complex/cross-module): read-only explore → 4-section plan approval → DAG workers',
  'task.preset.desc.research':
    'Read-only research (codebase/tech eval): workspace stays read-only, deliver structured findings report',
  'task.preset.desc.quick':
    'Quick chore (simple low-overhead task): direct single-layer execution by @helper with low reasoning, no worktree by default (supports --worktree)',
  'task.preset.route.ship':
    'Fast-ship preset ($ship): clear lightweight task, implement directly with minimal verification.',
  'task.preset.route.shape':
    'Align-first preset ($shape): read-only discovery & intent alignment (write gate locked) until confirmed.',
  'task.preset.route.fix':
    'Root-cause fix preset ($fix): reproduce & prove root cause first, then minimal fix + strict regression.',
  'task.preset.route.epic':
    'Heavy orchestration preset ($epic): read-only explore → 4-section plan approval → DAG workers + strict verify.',
  'task.preset.route.research':
    'Read-only research preset ($research): workspace stays read-only, gather firsthand evidence & findings report.',
  'task.preset.route.quick':
    'Quick chore preset ($quick): direct single-layer execution by @helper with low reasoning for short lightweight tasks.',

  // Handoff outcome labels
  'task.outcome.completed': 'Completed',
  'task.outcome.failed': 'Failed',
  'task.outcome.blocked': 'Blocked',
  'task.outcome.planReady': 'Plan Ready',
  'task.outcome.intentConfirm': 'Align Intent',
  'task.outcome.planApproval': 'Plan Needed',
  'task.outcome.exploringConfirm': 'Exploring',
  'task.outcome.paused': 'Paused',
  'task.outcome.cancelled': 'Cancelled',
  'task.outcome.awaiting': 'Awaiting',

  // Output mode descriptions
  'task.output.standard': 'standard (full normal output)',
  'task.output.minimal': 'minimal (key facts, conclusions/decisions, questions & choices only)',
} as const;

export type TasksMessageKey = keyof typeof TASKS_EN;

export const TASKS_ZH: Record<TasksMessageKey, string> = {
  // Task preset badges & descriptions
  'task.preset.badge.shapeAlign': 'shape·待对齐',
  'task.preset.badge.sageAlign': '智者·待对齐',
  'task.preset.badge.sageReview': '智者·待审',
  'task.preset.badge.planReview': '待审方案',
  'task.preset.badge.epicReview': 'epic·待审',
  'task.preset.badge.researchRo': 'research·只读',
  'task.preset.desc.ship': '快交付（明确轻量任务）：跳过繁琐仪式，直接实施、最小验证并收口',
  'task.preset.desc.shape': '先对齐（方案不明确）：首轮只读摸底、理解意图并给选项，拍板后再动手',
  'task.preset.desc.fix': '查因修复（Bug/故障）：先复现拿一手根因证据，再最小修复并强制回归验证',
  'task.preset.desc.epic': '重编排（复杂/跨模块任务）：先探查出 4 段方案审批，批准后拆 DAG 多专家并行',
  'task.preset.desc.research': '只读调研（源码摸底/技术评估）：全程禁写工作区，后台产出结构化结论简报',
  'task.preset.desc.quick': '快办（简单短平快轻活）：由 @helper 角色低思考单层直执行，默认不建 worktree（支持 --worktree）',
  'task.preset.route.ship': '快交付预设（$ship）：明确轻量任务，直接实施并做最小验证。',
  'task.preset.route.shape':
    '先对齐预设（$shape）：首轮只读摸底与意图澄清（写门禁锁定），待用户拍板后再实施。',
  'task.preset.route.fix': '查因修复预设（$fix）：先复现定位根因，再最小修复并完成严格回归验证。',
  'task.preset.route.epic':
    '重编排预设（$epic）：审批前工作区只读探查 → 4 段正式方案审批 → DAG 多专家并行 + 严格验收。',
  'task.preset.route.research': '只读调研预设（$research）：全程工作区只读，收集一手证据并产出结构化结论。',
  'task.preset.route.quick': '快办预设（$quick）：由 @helper 角色低思考单层直执行短平快轻活。',

  // Handoff outcome labels
  'task.outcome.completed': '已完成',
  'task.outcome.failed': '执行失败',
  'task.outcome.blocked': '已阻塞',
  'task.outcome.planReady': '方案待审',
  'task.outcome.intentConfirm': '意图待对齐',
  'task.outcome.planApproval': '探查中·待出方案',
  'task.outcome.exploringConfirm': '探查中·待确认',
  'task.outcome.paused': '本轮暂停·待续',
  'task.outcome.cancelled': '已取消',
  'task.outcome.awaiting': '本轮结束·待处置',

  // Output mode descriptions
  'task.output.standard': 'standard (标准模式)',
  'task.output.minimal': 'minimal (极简模式：仅输出关键事实、结论与决策、问题与选项)',
};
