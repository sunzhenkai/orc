export interface CoreFeature {
  readonly code: string;
  readonly tag: string;
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
}

export interface TaskStateNode {
  readonly id: string;
  readonly label: string;
  readonly zh: string;
  readonly branch: 'main' | 'side';
}

export interface TaskPresetInfo {
  readonly id: 'ship' | 'shape' | 'fix' | 'epic' | 'research';
  readonly cmd: string;
  readonly title: string;
  readonly tier: 'simple' | 'medium' | 'complex';
  readonly planMode: 'none' | 'light' | 'formal';
  readonly executionMode: 'direct' | 'dag';
  readonly verificationMode: 'quick' | 'strict';
  readonly phaseGate: 'none' | 'intent_confirm' | 'plan_approval' | 'readonly_only';
  readonly phaseGateZh: string;
  readonly summary: string;
  readonly example: string;
  readonly activeStates: readonly string[];
  readonly gatedStates?: readonly string[];
}

export interface SpecialistRole {
  readonly id: string;
  readonly handle: string;
  readonly nameZh: string;
  readonly access: '工作区读写' | '只读分析';
  readonly summary: string;
  readonly sampleBinding: string;
}

export interface QuickstartSnippet {
  readonly id: string;
  readonly label: string;
  readonly code: string;
  readonly note: string;
}

export interface ReferenceItem {
  readonly key: string;
  readonly desc: string;
}

export interface ReferenceTab {
  readonly id: 'shortcuts' | 'commands' | 'cli';
  readonly label: string;
  readonly subtitle: string;
  readonly items: readonly ReferenceItem[];
}

export const SITE_META = {
  brandZh: '司枢',
  brandEn: 'orc',
  version: 'v0.1.0',
  domain: 'https://orc.wii.pub',
  repoUrl: 'https://github.com/sunzhenkai/orc',
  harnixUrl: 'https://github.com/sunzhenkai/harnix',
  studioUrl: 'https://solo.wii.pub/products/orc',
  installCmd: 'curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash',
} as const;

export const CORE_FEATURES: readonly CoreFeature[] = [
  {
    code: '01',
    tag: 'MULTI-DOMAIN',
    title: '多域隔离工作区',
    summary: '按 personal、work 或自定义领域彻底隔离任务、会话历史、工作目录、系统提示词与模型白名单。',
    detail: '同一终端内随时 $domain use 切换上下文，工作与个人资产边界清晰不串线。',
  },
  {
    code: '02',
    tag: 'DUAL-TRACK',
    title: '对话与任务双轨流转',
    summary: '在任意领域里先自然聊清思路，时机成熟时一条 $promote 无损升格为结构化任务。',
    detail: '简单问答保持直出轻量，复杂工程自动纳入状态机、断点检查点与可追溯验收记录。',
  },
  {
    code: '03',
    tag: 'NON-BLOCKING',
    title: '非阻塞并发后台任务',
    summary: 'Orchestrator 模式下多条任务在独立会话中并发推进，不卡主输入框、不抢当前焦点。',
    detail: '随时 Ctrl+R 切入任意后台任务观察进度，单任务暂停不影响同级任务，写操作审批经 FIFO 队列串行放行。',
  },
  {
    code: '04',
    tag: 'HETEROGENEOUS DAG',
    title: '异构多 Agent 子任务编排',
    summary: '审批后的方案拆分为带依赖关系的 DAG 子任务，为每个节点分别绑定最合适的 Agent 与模型。',
    detail: '混编 native / pi 内置引擎与本地 ACP 编码 Agent（opencode、claude-code、codex、kimi、gemini-cli 等）。',
  },
  {
    code: '05',
    tag: 'HUMAN-IN-LOOP',
    title: '人机协同审批与随时接管',
    summary: '工作区修改与命令执行默认走 [y/a/n] 内联审批，阶段写门禁从机制层阻断越权改动。',
    detail: '支持跨 Agent 摘要交接、换更强模型一键 $retry，或直接 $attach <subtask> 与子任务会话对话。',
  },
  {
    code: '06',
    tag: 'HARNIX ENGINE',
    title: '基于 harnix，不重造运行时',
    summary: '底层模型调用与 ACP 进程池由 harnix 统一托管，数据落盘于本地 WAL SQLite（~/.orc/orc.db）。',
    detail: '零原生 C++ 编译依赖；非 TTY 自动优雅退化为 --plain REPL，全量 CLI 支持 --json 脚本化管道。',
  },
];

export const TASK_STATE_MAIN: readonly TaskStateNode[] = [
  { id: 'draft', label: 'draft', zh: '草稿', branch: 'main' },
  { id: 'exploring', label: 'exploring', zh: '探查对齐', branch: 'main' },
  { id: 'planning', label: 'planning', zh: '起草方案', branch: 'main' },
  { id: 'plan_ready', label: 'plan_ready', zh: '待审方案', branch: 'main' },
  { id: 'approved', label: 'approved', zh: '已批准', branch: 'main' },
  { id: 'running', label: 'running', zh: '执行中', branch: 'main' },
  { id: 'verifying', label: 'verifying', zh: '验收中', branch: 'main' },
  { id: 'completed', label: 'completed', zh: '已完成', branch: 'main' },
];

export const TASK_STATE_SIDE: readonly TaskStateNode[] = [
  { id: 'paused', label: 'paused', zh: '已暂停', branch: 'side' },
  { id: 'blocked', label: 'blocked', zh: '阻塞', branch: 'side' },
  { id: 'failed', label: 'failed', zh: '失败', branch: 'side' },
  { id: 'cancelled', label: 'cancelled', zh: '已取消', branch: 'side' },
];

export const POLICY_AXES = [
  {
    name: 'planMode',
    zh: '规划深度',
    values: ['none', 'light', 'formal'],
    desc: '按任务确定性选择直出执行、轻量步骤树，或 4 段式结构化方案审批。',
  },
  {
    name: 'executionMode',
    zh: '执行拓扑',
    values: ['direct', 'dag'],
    desc: '单线直接实施与委派，或拆分为多子任务有向无环图（DAG）并行调度。',
  },
  {
    name: 'verificationMode',
    zh: '验收强度',
    values: ['quick', 'strict'],
    desc: '轻量定向复核或要求 concrete 验证摘要与完整回归通过才可关闭。',
  },
] as const;

export const TASK_PRESETS: readonly TaskPresetInfo[] = [
  {
    id: 'ship',
    cmd: '$ship',
    title: '快交付',
    tier: 'simple',
    planMode: 'none',
    executionMode: 'direct',
    verificationMode: 'quick',
    phaseGate: 'none',
    phaseGateZh: '无写门禁 · 直接实施',
    summary: '需求清晰、边界明确的轻量任务：跳过多余仪式，直接读最小代码、实施改动、做定向检查并快速收口。',
    example: '$ship 为 CLI 增加 --version 参数并补单测',
    activeStates: ['draft', 'running', 'verifying', 'completed'],
  },
  {
    id: 'shape',
    cmd: '$shape',
    title: '先对齐',
    tier: 'medium',
    planMode: 'light',
    executionMode: 'direct',
    verificationMode: 'strict',
    phaseGate: 'intent_confirm',
    phaseGateZh: '写门禁锁定 · 待意图拍板',
    summary: '方案与边界尚未敲定：首轮仅允许只读摸底，先呈现一手现状与 2–3 个清晰选项，等你拍板后再解锁实施。',
    example: '$shape 为 orc 创建官网并在见独新增产品页',
    activeStates: ['draft', 'exploring', 'running', 'verifying', 'completed'],
    gatedStates: ['exploring'],
  },
  {
    id: 'fix',
    cmd: '$fix',
    title: '查因修复',
    tier: 'medium',
    planMode: 'light',
    executionMode: 'direct',
    verificationMode: 'strict',
    phaseGate: 'none',
    phaseGateZh: '先复现证据 · 严格回归',
    summary: 'Bug、报错或行为异常：强制先复现拿一手根因证据，再做最小根因修复，并通过严格回归测试闭环。',
    example: '$fix 修复后台任务并发审批时权限弹窗丢失',
    activeStates: ['draft', 'exploring', 'running', 'verifying', 'completed'],
  },
  {
    id: 'epic',
    cmd: '$epic',
    title: '重编排',
    tier: 'complex',
    planMode: 'formal',
    executionMode: 'dag',
    verificationMode: 'strict',
    phaseGate: 'plan_approval',
    phaseGateZh: '写门禁锁定 · 待 4 段方案批准',
    summary: '跨模块重构或大型特性：先只读探查产出 4 段正式方案（Ctrl+P 审阅），批准后拆 DAG 派发多专家并行执行。',
    example: '$epic 落地多租户权限体系并迁移既有数据表',
    activeStates: ['draft', 'exploring', 'planning', 'plan_ready', 'approved', 'running', 'verifying', 'completed'],
    gatedStates: ['exploring', 'planning', 'plan_ready'],
  },
  {
    id: 'research',
    cmd: '$research',
    title: '只读调研',
    tier: 'simple',
    planMode: 'none',
    executionMode: 'direct',
    verificationMode: 'quick',
    phaseGate: 'readonly_only',
    phaseGateZh: '全程只读锁定 · 零写副作用',
    summary: '源码摸底、架构比选或技术调研：全程机械禁写工作区，在后台收集一手证据并输出结构化结论简报。',
    example: '$research 对比 WAL SQLite 与嵌入式 KV 在本地状态存储的取舍',
    activeStates: ['draft', 'exploring', 'verifying', 'completed'],
    gatedStates: ['exploring'],
  },
];

export const SPECIALIST_ROLES: readonly SpecialistRole[] = [
  {
    id: 'orchestrator',
    handle: '@orchestrator',
    nameZh: '编排者',
    access: '工作区读写',
    summary: '拆解任务策略、动态调整 tier/policy、派发后台专家与多模型合议、驱动断点续跑与验收闭环。',
    sampleBinding: 'native:anthropic@claude-opus-4',
  },
  {
    id: 'explorer',
    handle: '@explorer',
    nameZh: '侦察员',
    access: '只读分析',
    summary: '代码库大范围检索、调用链追踪、模式匹配与一手入口定位，零写入副作用。',
    sampleBinding: 'native:openai@gpt-4o-mini',
  },
  {
    id: 'oracle',
    handle: '@oracle',
    nameZh: '战略顾问',
    access: '只读分析',
    summary: '架构决策权衡、疑难故障根因推导、方案风险审视与 7 维度 P0–P3 只读代码审查。',
    sampleBinding: 'acp:codex@o3',
  },
  {
    id: 'council',
    handle: '@council',
    nameZh: '多模型合议庭',
    access: '只读分析',
    summary: '并行向多个异构模型席位（各带独立视角焦点）发问，再由主席席位综合成一份共识裁决。',
    sampleBinding: 'master + multi-seat (alpha / beta / ...)',
  },
  {
    id: 'designer',
    handle: '@designer',
    nameZh: '界面匠人',
    access: '工作区读写',
    summary: '前端页面架构、交互组件开发、视觉令牌体系与细节打磨。',
    sampleBinding: 'acp:opencode@claude-sonnet-4',
  },
  {
    id: 'fixer',
    handle: '@fixer',
    nameZh: '精准修复手',
    access: '工作区读写',
    summary: '范围清晰的功能交付、最小根因 Bug 修复与自动化测试补齐。',
    sampleBinding: 'native:openai@gpt-4o',
  },
];

export const INSTALL_SNIPPETS: readonly QuickstartSnippet[] = [
  {
    id: 'one-line',
    label: '一键安装',
    code: `curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash`,
    note: '自动安装到 ~/.local/bin/orc（支持 Linux / macOS，重复运行即平滑升级；需 Node.js >= 22.5.0）。',
  },
  {
    id: 'bootstrap',
    label: '发现 Agent 与启动',
    code: `# 1. 自动扫描并同步本机已安装的 ACP 编码 Agent
orc agent discover --sync

# 2. 或从 models.dev 目录一键添加第三方模型 Provider
orc provider catalog refresh
orc provider add-catalog deepseek

# 3. 启动交互式 Mission Deck 终端控制台
orc`,
    note: '亦支持通过 orc provider sync-senv 从加密金库零明文同步 Provider，或手动添加 OpenAI / Anthropic 兼容源。',
  },
  {
    id: 'workflow',
    label: '配置角色与合议',
    code: `# 为六大专家角色绑定最擅长的 harness + model
orc role set orchestrator native:anthropic@claude-opus-4
orc role set explorer native:openai@gpt-4o-mini
orc role set oracle acp:codex@o3

# 配置 @council 多模型席位并直接发起合议
orc role council add-seat alpha native:openai@gpt-4o --focus "工程务实"
orc role council add-seat beta acp:opencode@claude-sonnet-4 --focus "长期演进"
orc council "本地状态存储应选 SQLite WAL 还是独立服务？"`,
    note: '所有子命令均可追加 --json 输出结构化结果，直接接入 CI 或本地自动化脚本。',
  },
];

export const REFERENCE_TABS: readonly ReferenceTab[] = [
  {
    id: 'shortcuts',
    label: '键盘快捷键',
    subtitle: 'Mission Deck TUI 高频按键（@mariozechner/pi-tui 差分渲染，保留原生滚屏历史）',
    items: [
      { key: 'Ctrl+K', desc: '切换工作模式：Chat（对话）/ Orchestrator（编排）/ Board（看板）' },
      { key: 'Ctrl+T / Ctrl+R', desc: '显隐或聚焦右侧任务边栏（↑↓/数字键切任务、p 暂停、a 归档、v 看方案）' },
      { key: 'Ctrl+B', desc: '打开交互式 Mission Board（1.Tasks / 2.Todos / 3.Workers / 4.Archive）' },
      { key: 'Ctrl+G / Ctrl+L', desc: '切换活动 Agent（含预设与 ACP 一键同步）或模型与推理强度' },
      { key: 'Ctrl+P', desc: '打开 4 段式结构化方案审阅面板（[A] 批准 / [R] 修订）' },
      { key: 'Ctrl+O', desc: '展开或折叠思考块、工具卡片、命令输出与多级 Todo 步骤树' },
      { key: 'Shift+Tab', desc: '按序轮换已保存的「Agent + Model + Effort」快捷预设组合' },
      { key: '$ / @ !', desc: '$ 命令补全 · / 通用 Skill 补全 · @角色/@文件路径 · !/!! 本地 Shell 执行' },
    ],
  },
  {
    id: 'commands',
    label: '内置 $ 命令',
    subtitle: '模式感知命令系统，支持在主控台与任务收件箱中直接调度',
    items: [
      { key: '$ship · $shape · $fix · $epic · $research', desc: '五大意图/复杂度预设，任意模式下均以非阻塞后台任务派发' },
      { key: '$domain [list|use|new]', desc: '管理并切换隔离的业务领域空间（如 personal / work）' },
      { key: '$promote', desc: '将当前自由对话无损升格为受状态机管控的结构化任务' },
      { key: '$task [list|bg|run|pause|resume|archive]', desc: '全生命周期管理任务：后台启动、断点恢复、归档与筛选' },
      { key: '$role / $council', desc: '进入交互式 Role Studio 绑定角色模型，或直接发起多模型合议' },
      { key: '$review [uncommitted|branch|commit]', desc: '运行只读代码审查（内置 7 维度 P0–P3 引擎或 ACP 原生 review）' },
      { key: '$preset / $provider', desc: '管理模型预设轮换队列、models.dev 目录与 senv 同步源' },
      { key: '$think · $permission · $output', desc: '实时切换推理深度、工具权限（readonly/ask/auto）与精简输出模式' },
    ],
  },
  {
    id: 'cli',
    label: '脚本化 CLI',
    subtitle: '全量支持 --json 输出，便于自动化流水线与外部 Agent 编排',
    items: [
      { key: 'orc domain create oss --cwd ~/projects', desc: '创建绑定专属目录与默认 Agent 的隔离领域' },
      { key: 'orc agent discover --sync', desc: '自动发现并接入本机已安装的 ACP 编码 Agent' },
      { key: 'orc task new "..." --tier complex', desc: '创建任务并执行 plan / approve / split / run 完整工作流' },
      { key: 'orc subtask assign W-1 S2 role:fixer', desc: '将 DAG 子任务精准分配给专家角色或特定 harness:id@model' },
      { key: 'orc task resume W-1', desc: '从持久化断点快照恢复上下文并自动续跑' },
      { key: 'orc review uncommitted --engine builtin', desc: '对未提交改动执行只读 7 维度分级审查并可保存报告' },
      { key: 'orc council "<question>" --json', desc: '以脚本模式并发征询多模型席位并输出 JSON 共识结论' },
      { key: 'orc --plain', desc: '非 TTY 或极简场景下启用轻量 Readline REPL 模式' },
    ],
  },
];

export const SECURITY_PILLARS = [
  {
    label: '本地状态落盘',
    value: '~/.orc/orc.db',
    desc: '基于 Node.js 原生 node:sqlite（WAL 模式与版本迁移），零 C++ 编译依赖、数据完全留在本地。',
  },
  {
    label: '最小凭据暴露',
    value: '0600 隔离 · 零明文入参',
    desc: '优先走环境变量或 senv 同步，本地可选 0600 权限 secrets.json；ACP 严禁将密钥拼进命令行参数。',
  },
  {
    label: '工作区沙箱审批',
    value: 'cwd 边界 + ask 审批',
    desc: '内置工具强制校验工作目录边界，写文件与执行命令默认交互审批，阶段门禁可机械锁定只读态。',
  },
] as const;
