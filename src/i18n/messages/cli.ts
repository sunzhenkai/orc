export const CLI_EN = {
  // Root & top-level CLI commands
  'cli.program.desc':
    'Open-source, CLI-first, chat-native multi-domain task orchestration workbench powered by harnix',
  'cli.opt.domain': 'Target domain slug',
  'cli.opt.session': 'Resume a chat session',
  'cli.opt.agent': 'Override agent binding (<native|pi|acp>:<id>[@model])',
  'cli.opt.model': 'Override model id',
  'cli.opt.permission': 'Permission mode override: readonly | ask | auto',
  'cli.opt.outputMode': 'Reply output mode: standard | minimal',
  'cli.opt.cwd': 'Working directory override',
  'cli.opt.thinking': 'Expand thinking/tool details by default',
  'cli.opt.plain': 'Use plain readline REPL instead of interactive TUI',
  'cli.opt.json': 'Output JSON',
  'cli.opt.yes': 'Skip interactive confirmation prompts (required for config writes in non-TTY or --json mode)',

  'cli.cmd.chat': 'Start interactive chat or send a one-shot message',
  'cli.cmd.main': 'Inspect or configure single-active Main session',
  'cli.cmd.session': 'Manage background work sessions, 4-section plans, and wrap-ups',
  'cli.cmd.domain': 'Manage multi-domain workspaces and per-domain policies',
  'cli.cmd.provider': 'Manage LLM providers for native/pi harnesses',
  'cli.cmd.agent': 'Manage harnix engines (native/pi/acp) and local ACP agents',
  'cli.cmd.usage': 'Inspect provider & ACP agent quota/usage and local token stats',
  'cli.cmd.preset': 'Manage saved agent + model + reasoning effort presets (Shift+Tab quick switch)',
  'cli.cmd.task': 'Manage session tasks (hierarchical checklist & DAG workers)',
  'cli.cmd.role':
    'Manage the 8 specialist roles (orchestrator/explorer/oracle/reviewer/council/designer/fixer/helper) & harness+model bindings',
  'cli.cmd.decision': 'Configure Decision LLM / inherited agent, scenarios, audit stats & dry-run tests',
  'cli.cmd.review': 'Run read-only code review (builtin way2cr engine or ACP native review)',
  'cli.cmd.serve': 'Start the built-in HTTP+SQLite sync server (orc server)',
  'cli.cmd.sync':
    'Synchronize domains, provider refs, settings, and work-session tasks across devices',
  'cli.cmd.update': 'Update orc to the latest version (or a specific branch, tag, or commit)',
  'cli.cmd.ctl': 'Invoke a command on the currently running parent orc process via local IPC',
  'cli.sync.bootstrapDesc':
    'Register this device, store device token in SecretStore, and run initial pull',
  'cli.sync.statusDesc':
    'Show sync configuration, pending local changes, conflicts, and server health',
  'cli.sync.configDesc':
    'Update local sync settings (task sync toggle, background auto-sync, domain filters, conflict strategy)',
  'cli.sync.pullDesc': 'Pull incremental changes from the configured sync server',
  'cli.sync.pushDesc':
    'Push local changes (domains, provider refs, settings, and work sessions) to the sync server',
  'cli.sync.nowDesc': 'Run a full pull-then-push synchronization cycle',
  'cli.sync.conflictsDesc': 'List recorded manual sync conflicts',
  'cli.sync.resolveDesc': 'Resolve a manual sync conflict by choosing local or remote state',

  // Common table headers
  'cli.col.active': 'Active',
  'cli.col.slug': 'Slug',
  'cli.col.name': 'Name',
  'cli.col.defaultAgent': 'Default Agent',
  'cli.col.allowedProviders': 'Allowed Providers',
  'cli.col.defaultCwd': 'Default CWD',
  'cli.col.role': 'Role',
  'cli.col.policy': 'Policy',
  'cli.col.bindingSeats': 'Binding / Seats',
  'cli.col.summary': 'Summary',
  'cli.col.key': 'Key',
  'cli.col.status': 'Status',
  'cli.col.depends': 'Depends',
  'cli.col.agentModel': 'Agent + Model',
  'cli.col.tokens': 'Tokens',
  'cli.col.title': 'Title',

  // Stream renderer
  'cli.stream.thinking': '[thinking] ',
  'cli.stream.toolStart': '  -> tool {name}{title}\n',
  'cli.stream.toolDone': '  <- tool {name} {status}\n',
  'cli.stream.ok': 'ok',
  'cli.stream.error': 'error',
  'cli.stream.permission': '  [permission] {requestId}: {outcome}{reason}\n',
  'cli.stream.runFailed': 'Error: {message}',

  // Plain REPL
  'repl.unconfigured': '(unconfigured — run $agents or orc provider add)',
  'repl.bannerHint':
    'Chat naturally, or use $help for task, plan, subtask & agent commands. $exit to quit.',
  'repl.approvalBanner': '[Approval Required]',
  'repl.approvalQuestion':
    '  Allow? [y] once / [a] allow kind in session / [n] deny (default n): ',
  'repl.dangerBanner': '[⚠ HIGH-RISK ACTION]',
  'repl.dangerDetail': '  Risk: {category} · {reason} · match: `{matched}`',
  'repl.dangerQuestion':
    '  Allow this high-risk action ONCE? [y] once / [n] deny (default n): ',
  'repl.dangerAllowOnceNotice':
    '  (High-risk action is approved once only — session allow-kind is disabled.)',
  'repl.noSubtasks': '(No subtasks yet — run $split)',
  'repl.help.secDomain': 'Domain & General Chat:',
  'repl.help.secTask': 'Task & Structured Planning:',
  'repl.help.secSubtask': 'Heterogeneous Subtasks & Takeover:',
  'repl.help.secAgent': 'Harness, Roles & Agents:',
  'repl.outputUsage': 'Usage: $output [standard | minimal]',
  'repl.outputUpdated': 'Output mode -> {desc}',
  'cli.archive.confirmPrompt': 'Archive session {code} ({title})? [y/N]: ',
  'cli.archive.runningWarning':
    '⚠ WARNING: Session {code} ({title}) is currently RUNNING{detail}! Archiving will interrupt & pause active work.',
  'cli.archive.confirmRunningPrompt': 'Interrupt and archive running session {code}? [y/N]: ',
  'cli.archive.cancelled': 'Archive cancelled.',
  'cli.archive.runningRequiresYes':
    "Session '{code}' is currently running{detail}. Pass '--yes' to confirm interrupting and archiving it.",
  'cli.domain.usage':
    'Usage: $domain [list | show [slug] | use <slug> | new <slug> [name] | config <slug> [options|key=value] | delete <slug> [--reassign-to <slug>] [--force]]',
  'cli.domain.deleted': "Deleted domain '{slug}'",
  'cli.domain.deletedReassigned':
    "Deleted domain '{slug}' (reassigned {workSessions} work session(s), {sessions} session(s) -> '{target}')",
  'cli.configConfirm.header': '[Config Change] {action}',
  'cli.configConfirm.dangerHeader': '[⚠ Destructive Config Change] {action}',
  'cli.configConfirm.targetLabel': 'Target',
  'cli.configConfirm.prompt': 'Apply this configuration change? [y/N]: ',
  'cli.configConfirm.dangerPrompt': 'Apply this destructive configuration change? [y/N]: ',
  'cli.configConfirm.cancelled': 'Configuration change cancelled.',
  'cli.configConfirm.requiresYes':
    "Configuration change requires confirmation in non-interactive or JSON mode. Re-run with '-y' or '--yes' to apply:",
} as const;

export type CliMessageKey = keyof typeof CLI_EN;

export const CLI_ZH: Record<CliMessageKey, string> = {
  // Root & top-level CLI commands
  'cli.program.desc': '基于 harnix 的开源、CLI 优先、对话原生的多域任务编排工作台（司枢 orc）',
  'cli.opt.domain': '目标工作域标识（slug）',
  'cli.opt.session': '恢复指定对话会话',
  'cli.opt.agent': '覆盖代理绑定（<native|pi|acp>:<id>[@model]）',
  'cli.opt.model': '覆盖模型 ID',
  'cli.opt.permission': '覆盖权限模式：readonly | ask | auto',
  'cli.opt.outputMode': '回复输出模式：standard | minimal',
  'cli.opt.cwd': '覆盖工作目录',
  'cli.opt.thinking': '默认展开思考过程与工具详情',
  'cli.opt.plain': '使用纯文本 readline REPL 替代交互式 TUI',
  'cli.opt.json': '输出结构化 JSON',
  'cli.opt.yes': '跳过交互式确认提示（非 TTY 或 --json 模式下修改配置时必需）',

  'cli.cmd.chat': '启动交互式对话或发送单次消息',
  'cli.cmd.main': '查看或配置单活主会话（Main）',
  'cli.cmd.session': '管理后台工作会话、4 段方案与收尾',
  'cli.cmd.domain': '管理多域工作区与按域策略配置',
  'cli.cmd.provider': '管理 native/pi 引擎的模型供应商',
  'cli.cmd.agent': '管理 harnix 引擎（native/pi/acp）与本地 ACP 代理',
  'cli.cmd.usage': '查看模型供应商与 ACP 代理的额度/余额及本地 Token 用量统计',
  'cli.cmd.preset': '管理已保存的 Agent + Model + Effort 预设（Shift+Tab 快切）',
  'cli.cmd.task': '管理会话内任务（分层清单与 DAG 执行者）',
  'cli.cmd.role': '管理 8 位专家角色（orchestrator/explorer/oracle/reviewer/council/designer/fixer/helper）与绑定',
  'cli.cmd.decision': '配置 Decision 决策引擎（专用 Decision LLM / 继承默认代理、场景开关、审计与测试）',
  'cli.cmd.review': '运行只读代码审查（内置 way2cr 或 ACP 原生审查）',
  'cli.cmd.serve': '启动内置 HTTP+SQLite 同步服务端（orc server）',
  'cli.cmd.sync': '跨设备同步工作域、供应商引用、白名单配置与任务快照',
  'cli.cmd.update': '更新 orc 到最新版本（或指定分支、标签、提交）',
  'cli.cmd.ctl': '通过本地 IPC 向当前运行的父 orc 进程发送内置命令',
  'cli.sync.bootstrapDesc': '注册本机设备、仅向 SecretStore 写入设备令牌并执行首次拉取',
  'cli.sync.statusDesc': '查看同步配置、待推送本地变更、冲突数量与服务端健康状态',
  'cli.sync.configDesc': '更新本地同步配置（任务同步开关、后台自动同步、域过滤与冲突策略）',
  'cli.sync.pullDesc': '从已配置的同步服务端增量拉取变更',
  'cli.sync.pushDesc': '将本地变更（工作域、供应商引用、白名单配置与任务快照）推送至同步服务端',
  'cli.sync.nowDesc': '执行一次完整的先拉取后推送双向同步',
  'cli.sync.conflictsDesc': '列出已记录的手动同步冲突',
  'cli.sync.resolveDesc': '按 local 或 remote 方案解决指定的手动同步冲突',

  // Common table headers
  'cli.col.active': '当前',
  'cli.col.slug': '标识',
  'cli.col.name': '名称',
  'cli.col.defaultAgent': '默认代理',
  'cli.col.allowedProviders': '允许供应商',
  'cli.col.defaultCwd': '默认目录',
  'cli.col.role': '角色',
  'cli.col.policy': '策略',
  'cli.col.bindingSeats': '绑定 / 席位',
  'cli.col.summary': '简介',
  'cli.col.key': '编号',
  'cli.col.status': '状态',
  'cli.col.depends': '依赖',
  'cli.col.agentModel': '代理 + 模型',
  'cli.col.tokens': 'Token',
  'cli.col.title': '标题',

  // Stream renderer
  'cli.stream.thinking': '[思考] ',
  'cli.stream.toolStart': '  -> 工具 {name}{title}\n',
  'cli.stream.toolDone': '  <- 工具 {name} {status}\n',
  'cli.stream.ok': '成功',
  'cli.stream.error': '错误',
  'cli.stream.permission': '  [权限] {requestId}: {outcome}{reason}\n',
  'cli.stream.runFailed': '错误：{message}',

  // Plain REPL
  'repl.unconfigured': '（未配置 — 请运行 $agents 或 orc provider add）',
  'repl.bannerHint': '直接自然对话，或输入 $help 查看任务、方案、子任务与代理命令，$exit 退出。',
  'repl.approvalBanner': '[需要权限审批]',
  'repl.approvalQuestion': '  是否允许？[y] 本次允许 / [a] 本会话同类允许 / [n] 拒绝（默认 n）：',
  'repl.dangerBanner': '[⚠ 高危操作确认]',
  'repl.dangerDetail': '  风险：{category} · {reason} · 匹配：`{matched}`',
  'repl.dangerQuestion': '  仅本次放行该高危操作？[y] 本次允许 / [n] 拒绝（默认 n）：',
  'repl.dangerAllowOnceNotice': '  （高危操作仅放行本次，不写入本会话同类白名单。）',
  'repl.noSubtasks': '（尚无子任务 — 运行 $split 拆分）',
  'repl.help.secDomain': '工作域与常规对话：',
  'repl.help.secTask': '任务与结构化规划：',
  'repl.help.secSubtask': '异构子任务与人工接管：',
  'repl.help.secAgent': '引擎、专家角色与代理：',
  'repl.outputUsage': '用法：$output [standard | minimal]',
  'repl.outputUpdated': '输出模式 -> {desc}',
  'cli.archive.confirmPrompt': '确认归档工作会话 {code}（{title}）？[y/N]: ',
  'cli.archive.runningWarning':
    '⚠ 警示：工作会话 {code}（{title}）正在运行中{detail}！归档将立即中断并暂停当前执行。',
  'cli.archive.confirmRunningPrompt': '确认中断并归档运行中的会话 {code}？[y/N]: ',
  'cli.archive.cancelled': '已取消归档。',
  'cli.archive.runningRequiresYes':
    "工作会话 '{code}' 正在运行中{detail}；非交互或 JSON 模式下请传 '--yes' 确认中断并归档。",
  'cli.domain.usage':
    '用法：$domain [list | show [slug] | use <slug> | new <slug> [name] | config <slug> [options|key=value] | delete <slug> [--reassign-to <slug>] [--force]]',
  'cli.domain.deleted': "已删除工作域 '{slug}'",
  'cli.domain.deletedReassigned':
    "已删除工作域 '{slug}'（已迁移 {workSessions} 个工作会话、{sessions} 个会话 -> '{target}'）",
  'cli.configConfirm.header': '[配置变更] {action}',
  'cli.configConfirm.dangerHeader': '[⚠ 高危配置变更] {action}',
  'cli.configConfirm.targetLabel': '目标',
  'cli.configConfirm.prompt': '确认执行此配置修改？[y/N]: ',
  'cli.configConfirm.dangerPrompt': '确认执行此高危配置修改？[y/N]: ',
  'cli.configConfirm.cancelled': '已取消配置修改。',
  'cli.configConfirm.requiresYes':
    "非交互或 JSON 模式下修改配置需要显式确认，请附加 '-y' 或 '--yes' 重试：",
};
