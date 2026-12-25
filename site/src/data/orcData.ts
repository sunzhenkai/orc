export interface CoreFeature {
  readonly code: string;
  readonly tag: string;
  readonly title: string;
  readonly summary: string;
}

export interface TaskStateNode {
  readonly id: string;
  readonly label: string;
  readonly display: string;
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
  readonly gateLabel: string;
  readonly summary: string;
  readonly example: string;
  readonly activeStates: readonly string[];
  readonly gatedStates?: readonly string[];
}

export interface SpecialistRole {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly access: string;
  readonly summary: string;
  readonly sampleBinding: string;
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
  installCmd:
    'curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash',
} as const;

export type Translate = (zh: string, en: string) => string;

export function siteData(t: Translate) {
  const CORE_FEATURES: readonly CoreFeature[] = [
    {
      code: '01',
      tag: 'MULTI-DOMAIN',
      title: t('多域隔离工作区', 'Separate workspaces'),
      summary: t('按项目分开目录、会话与任务。', 'Separate directories, sessions and tasks by project.'),
    },
    {
      code: '02',
      tag: 'DUAL-TRACK',
      title: t('对话与任务双轨流转', 'Chat to task'),
      summary: t('把讨论转为任务，沿用已有上下文。', 'Turn a chat into a task with its context intact.'),
    },
    {
      code: '03',
      tag: 'NON-BLOCKING',
      title: t('非阻塞并发后台任务', 'Background tasks'),
      summary: t(
        '让多个任务同时运行，随时查看各自进度。',
        'Run tasks in parallel and inspect each one.',
      ),
    },
    {
      code: '04',
      tag: 'HETEROGENEOUS DAG',
      title: t('异构多 Agent 子任务编排', 'Mixed agents'),
      summary: t('为每个子任务选择合适的 Agent 和模型。', 'Choose an agent and model per subtask.'),
    },
    {
      code: '05',
      tag: 'HUMAN-IN-LOOP',
      title: t('人机协同审批与随时接管', 'Approval and takeover'),
      summary: t('审阅执行请求，或直接接管子任务。', 'Review requests or take over a subtask.'),
    },
    {
      code: '06',
      tag: 'HARNIX ENGINE',
      title: t('基于 harnix，不重造运行时', 'Built on harnix'),
      summary: t('复用已有的本地 Agent 和模型服务。', 'Use local agents and model providers.'),
    },
  ];

  const TASK_STATE_MAIN: readonly TaskStateNode[] = [
    { id: 'draft', label: 'draft', display: t('草稿', 'Draft'), branch: 'main' },
    { id: 'exploring', label: 'exploring', display: t('探查对齐', 'Explore'), branch: 'main' },
    { id: 'planning', label: 'planning', display: t('起草方案', 'Plan'), branch: 'main' },
    { id: 'plan_ready', label: 'plan_ready', display: t('待审方案', 'Review'), branch: 'main' },
    { id: 'approved', label: 'approved', display: t('已批准', 'Approved'), branch: 'main' },
    { id: 'running', label: 'running', display: t('执行中', 'Running'), branch: 'main' },
    { id: 'verifying', label: 'verifying', display: t('验收中', 'Verify'), branch: 'main' },
    { id: 'completed', label: 'completed', display: t('已完成', 'Completed'), branch: 'main' },
  ];

  const TASK_STATE_SIDE: readonly TaskStateNode[] = [
    { id: 'paused', label: 'paused', display: t('已暂停', 'Paused'), branch: 'side' },
    { id: 'blocked', label: 'blocked', display: t('阻塞', 'Blocked'), branch: 'side' },
    { id: 'failed', label: 'failed', display: t('失败', 'Failed'), branch: 'side' },
    { id: 'cancelled', label: 'cancelled', display: t('已取消', 'Cancelled'), branch: 'side' },
  ];

  const POLICY_AXES = [
    {
      name: 'planMode',
      display: t('规划深度', 'Planning'),
      values: ['none', 'light', 'formal'],
      desc: t(
        '按任务确定性选择直出执行、轻量步骤树，或 4 段式结构化方案审批。',
        'Start directly, outline steps or review a four-part plan.',
      ),
    },
    {
      name: 'executionMode',
      display: t('执行拓扑', 'Execution'),
      values: ['direct', 'dag'],
      desc: t(
        '单线直接实施与委派，或拆分为多子任务有向无环图（DAG）并行调度。',
        'Run directly or schedule subtasks by dependency.',
      ),
    },
    {
      name: 'verificationMode',
      display: t('验收强度', 'Verification'),
      values: ['quick', 'strict'],
      desc: t(
        '轻量定向复核或要求 concrete 验证摘要与完整回归通过才可关闭。',
        'Choose a focused check or full regression testing.',
      ),
    },
  ] as const;

  const TASK_PRESETS: readonly TaskPresetInfo[] = [
    {
      id: 'ship',
      cmd: '$ship',
      title: t('快交付', 'Ship'),
      tier: 'simple',
      planMode: 'none',
      executionMode: 'direct',
      verificationMode: 'quick',
      phaseGate: 'none',
      gateLabel: t('无写门禁 · 直接实施', 'Direct execution'),
      summary: t(
        '需求清晰、边界明确的轻量任务：跳过多余仪式，直接读最小代码、实施改动、做定向检查并快速收口。',
        'Implement a small, well-defined change.',
      ),
      example: t('$ship 为 CLI 增加 --version 参数并补单测', '$ship Add a --version flag and a test'),
      activeStates: ['draft', 'running', 'verifying', 'completed'],
    },
    {
      id: 'shape',
      cmd: '$shape',
      title: t('先对齐', 'Shape'),
      tier: 'medium',
      planMode: 'light',
      executionMode: 'direct',
      verificationMode: 'strict',
      phaseGate: 'intent_confirm',
      gateLabel: t('写门禁锁定 · 待意图拍板', 'Confirm intent first'),
      summary: t(
        '方案与边界尚未敲定：首轮仅允许只读摸底，先呈现一手现状与 2–3 个清晰选项，等你拍板后再解锁实施。',
        'Agree on intent before making changes.',
      ),
      example: t('$shape 为 orc 创建官网并在见独新增产品页', '$shape Design a homepage for orc'),
      activeStates: ['draft', 'exploring', 'running', 'verifying', 'completed'],
      gatedStates: ['exploring'],
    },
    {
      id: 'fix',
      cmd: '$fix',
      title: t('查因修复', 'Fix'),
      tier: 'medium',
      planMode: 'light',
      executionMode: 'direct',
      verificationMode: 'strict',
      phaseGate: 'none',
      gateLabel: t('先复现证据 · 严格回归', 'Reproduce first and verify strictly'),
      summary: t(
        'Bug、报错或行为异常：强制先复现拿一手根因证据，再做最小根因修复，并通过严格回归测试闭环。',
        'Reproduce the issue and check for regressions.',
      ),
      example: t(
        '$fix 修复后台任务并发审批时权限弹窗丢失',
        '$fix Restore missing approval prompts for concurrent tasks',
      ),
      activeStates: ['draft', 'exploring', 'running', 'verifying', 'completed'],
    },
    {
      id: 'epic',
      cmd: '$epic',
      title: t('重编排', 'Epic'),
      tier: 'complex',
      planMode: 'formal',
      executionMode: 'dag',
      verificationMode: 'strict',
      phaseGate: 'plan_approval',
      gateLabel: t('写门禁锁定 · 待 4 段方案批准', 'Approve the four-part plan first'),
      summary: t(
        '跨模块重构或大型特性：先只读探查产出 4 段正式方案（Ctrl+P 审阅），批准后拆 DAG 派发多专家并行执行。',
        'Review a plan and parallelize dependent work.',
      ),
      example: t(
        '$epic 落地多租户权限体系并迁移既有数据表',
        '$epic Implement tenant permissions and migrate existing tables',
      ),
      activeStates: [
        'draft',
        'exploring',
        'planning',
        'plan_ready',
        'approved',
        'running',
        'verifying',
        'completed',
      ],
      gatedStates: ['exploring', 'planning', 'plan_ready'],
    },
    {
      id: 'research',
      cmd: '$research',
      title: t('只读调研', 'Research'),
      tier: 'simple',
      planMode: 'none',
      executionMode: 'direct',
      verificationMode: 'quick',
      phaseGate: 'readonly_only',
      gateLabel: t('全程只读锁定 · 零写副作用', 'Read only'),
      summary: t(
        '源码摸底、架构比选或技术调研：全程机械禁写工作区，在后台收集一手证据并输出结构化结论简报。',
        'Compare options without writing files.',
      ),
      example: t(
        '$research 对比 WAL SQLite 与嵌入式 KV 在本地状态存储的取舍',
        '$research Compare SQLite WAL with an embedded KV store',
      ),
      activeStates: ['draft', 'exploring', 'verifying', 'completed'],
      gatedStates: ['exploring'],
    },
  ];

  const SPECIALIST_ROLES: readonly SpecialistRole[] = [
    {
      id: 'orchestrator',
      handle: '@orchestrator',
      name: t('编排者', 'Orchestrator'),
      access: t('工作区读写', 'Read and write'),
      summary: t('分配子任务，跟踪执行并验收结果。', 'Plan, delegate and verify work.'),
      sampleBinding: 'native:anthropic@claude-opus-4',
    },
    {
      id: 'explorer',
      handle: '@explorer',
      name: t('侦察员', 'Explorer'),
      access: t('只读分析', 'Read only'),
      summary: t('检索代码，追踪调用路径。', 'Search code and trace calls.'),
      sampleBinding: 'native:openai@gpt-4o-mini',
    },
    {
      id: 'oracle',
      handle: '@oracle',
      name: t('战略顾问', 'Oracle'),
      access: t('只读分析', 'Read only'),
      summary: t('审查代码和架构决策，指出风险。', 'Assess architecture and code risks.'),
      sampleBinding: 'acp:codex@o3',
    },
    {
      id: 'council',
      handle: '@council',
      name: t('多模型合议庭', 'Council'),
      access: t('只读分析', 'Read only'),
      summary: t(
        '多个席位独立分析，由主席汇总分歧和结论。',
        'Gather independent opinions and synthesize a verdict.',
      ),
      sampleBinding: 'master + multi-seat (alpha / beta / ...)',
    },
    {
      id: 'designer',
      handle: '@designer',
      name: t('界面匠人', 'Designer'),
      access: t('工作区读写', 'Read and write'),
      summary: t('设计页面布局，打磨交互细节。', 'Design layouts and refine interactions.'),
      sampleBinding: 'acp:opencode@claude-sonnet-4',
    },
    {
      id: 'fixer',
      handle: '@fixer',
      name: t('精准修复手', 'Fixer'),
      access: t('工作区读写', 'Read and write'),
      summary: t('修复范围明确的问题并补齐测试。', 'Fix a specific issue and add tests.'),
      sampleBinding: 'native:openai@gpt-4o',
    },
  ];

  const REFERENCE_TABS: readonly ReferenceTab[] = [
    {
      id: 'shortcuts',
      label: t('键盘快捷键', 'Shortcuts'),
      subtitle: t(
        'Mission Deck TUI 高频按键（@mariozechner/pi-tui 差分渲染，保留原生滚屏历史）',
        'Mission Deck',
      ),
      items: [
        {
          key: 'Ctrl+K',
          desc: t(
            '切换工作模式：Chat（对话）/ Orchestrator（编排）/ Board（看板）',
            'Switch between Chat, Orchestrator and Board',
          ),
        },
        {
          key: 'Ctrl+T / Ctrl+R',
          desc: t(
            '显隐或聚焦右侧任务边栏（↑↓/数字键切任务、p 暂停、a 归档、v 看方案）',
            'Toggle or focus the task sidebar',
          ),
        },
        {
          key: 'Ctrl+B',
          desc: t(
            '打开交互式 Mission Board（1.Tasks / 2.Todos / 3.Workers / 4.Archive）',
            'Open Mission Board',
          ),
        },
        {
          key: 'Ctrl+G / Ctrl+L',
          desc: t('切换活动 Agent（含预设与 ACP 一键同步）或模型与推理强度', 'Choose an agent or model'),
        },
        {
          key: 'Ctrl+P',
          desc: t('打开 4 段式结构化方案审阅面板（[A] 批准 / [R] 修订）', 'Review a four-part plan'),
        },
        {
          key: 'Ctrl+O',
          desc: t(
            '展开或折叠思考块、工具卡片、命令输出与多级 Todo 步骤树',
            'Expand or collapse reasoning, tools and output',
          ),
        },
        {
          key: 'Shift+Tab',
          desc: t(
            '按序轮换已保存的「Agent + Model + Effort」快捷预设组合',
            'Cycle through saved agent presets',
          ),
        },
        {
          key: '$ / @ !',
          desc: t(
            '$ 命令补全 · / 通用 Skill 补全 · @角色/@文件路径 · !/!! 本地 Shell 执行',
            'Complete commands, skills and mentions or run shell commands',
          ),
        },
      ],
    },
    {
      id: 'commands',
      label: t('内置 $ 命令', 'Commands'),
      subtitle: t('模式感知命令系统，支持在主控台与任务收件箱中直接调度', 'Interactive commands'),
      items: [
        {
          key: '$ship · $shape · $fix · $epic · $research',
          desc: t(
            '五大意图/复杂度预设，任意模式下均以非阻塞后台任务派发',
            'Start a background task with a preset',
          ),
        },
        {
          key: '$domain [list|use|new]',
          desc: t('管理并切换隔离的业务领域空间（如 personal / work）', 'Manage isolated workspaces'),
        },
        {
          key: '$promote',
          desc: t(
            '将当前自由对话无损升格为受状态机管控的结构化任务',
            'Turn the current chat into a task',
          ),
        },
        {
          key: '$task [list|bg|run|pause|resume|archive]',
          desc: t(
            '全生命周期管理任务：后台启动、断点恢复、归档与筛选',
            'Start, pause, resume or archive tasks',
          ),
        },
        {
          key: '$role / $council',
          desc: t(
            '进入交互式 Role Studio 绑定角色模型，或直接发起多模型合议',
            'Configure roles or ask the council',
          ),
        },
        {
          key: '$review [uncommitted|branch|commit]',
          desc: t(
            '运行只读代码审查（内置 7 维度 P0–P3 引擎或 ACP 原生 review）',
            'Run a read-only code review',
          ),
        },
        {
          key: '$preset / $provider',
          desc: t('管理模型预设轮换队列、models.dev 目录与 senv 同步源', 'Manage presets and providers'),
        },
        {
          key: '$think · $permission · $output',
          desc: t(
            '实时切换推理深度、工具权限（readonly/ask/auto）与精简输出模式',
            'Adjust reasoning, permissions and output',
          ),
        },
      ],
    },
    {
      id: 'cli',
      label: t('脚本化 CLI', 'CLI'),
      subtitle: t('全量支持 --json 输出，便于自动化流水线与外部 Agent 编排', 'Shell commands'),
      items: [
        {
          key: 'orc domain create oss --cwd ~/projects',
          desc: t('创建绑定专属目录与默认 Agent 的隔离领域', 'Create a domain for a directory'),
        },
        {
          key: 'orc agent discover --sync',
          desc: t('自动发现并接入本机已安装的 ACP 编码 Agent', 'Discover and sync local ACP agents'),
        },
        { key: 'orc task new "..." --tier complex', desc: t('创建复杂任务', 'Create a complex task') },
        {
          key: 'orc subtask assign W-1 S2 role:fixer',
          desc: t(
            '将 DAG 子任务精准分配给专家角色或特定 harness:id@model',
            'Assign a subtask to a role',
          ),
        },
        {
          key: 'orc task resume W-1',
          desc: t('从持久化断点快照恢复上下文并自动续跑', 'Resume a saved task'),
        },
        {
          key: 'orc review uncommitted --engine builtin',
          desc: t('对未提交改动执行只读 7 维度分级审查并可保存报告', 'Review uncommitted changes'),
        },
        {
          key: 'orc council "<question>" --json',
          desc: t('以脚本模式并发征询多模型席位并输出 JSON 共识结论', 'Ask the council and return JSON'),
        },
        {
          key: 'orc --plain',
          desc: t('非 TTY 或极简场景下启用轻量 Readline REPL 模式', 'Start the plain text interface'),
        },
      ],
    },
  ];

  const SECURITY_PILLARS = [
    {
      label: t('本地状态落盘', 'Local state'),
      value: '~/.orc/orc.db',
      desc: t('任务状态保存在本机 SQLite 数据库。', 'Task state lives in a local SQLite database.'),
    },
    {
      label: t('最小凭据暴露', 'Credentials'),
      value: t('0600 隔离 · 零明文入参', '0600 file permissions'),
      desc: t(
        '可用环境变量提供密钥，避免写进命令。',
        'Use environment variables to keep keys out of commands.',
      ),
    },
    {
      label: t('工作区沙箱审批', 'Tool approvals'),
      value: t('cwd 边界 + ask 审批', 'Working directory + ask'),
      desc: t(
        '内置工具检查工作目录，ask 模式下需批准写入。',
        'Built-in tools check paths and ask before writing in ask mode.',
      ),
    },
  ] as const;

  return {
    CORE_FEATURES,
    TASK_STATE_MAIN,
    TASK_STATE_SIDE,
    TASK_PRESETS,
    POLICY_AXES,
    SPECIALIST_ROLES,
    REFERENCE_TABS,
    SECURITY_PILLARS,
  };
}

export type SectionProps = { t: Translate; data: ReturnType<typeof siteData> };
