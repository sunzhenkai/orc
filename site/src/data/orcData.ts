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
  readonly id: 'ship' | 'shape' | 'fix' | 'epic' | 'research' | 'quick';
  readonly cmd: string;
  readonly title: string;
  readonly style: 'sage' | 'orchestrator';
  readonly phaseGate: 'none' | 'plan_approval' | 'readonly_only';
  readonly verificationMode: 'quick' | 'strict';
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
  version: 'v0.2.0',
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
      tag: 'THREE-LAYER MODEL',
      title: t('Main → Session → Task 三层解耦', 'Main → Session → Task'),
      summary: t(
        'Main 普通输入零延迟直派后台 WorkSession，$orc 保留主会话直聊；WorkSession 强制纯编排监督（简单 QA 直出），Layer 3 清单按需升级 DAG。',
        'Plain Main input dispatches directly to a background WorkSession with zero delay; $orc stays in Main. WorkSessions enforce orchestration supervision (direct answers for simple QA) and upgrade checklists to DAGs on demand.',
      ),
    },
    {
      code: '02',
      tag: '7-STATE WORKSESSION',
      title: t('7 态工作会话、Worktree 与紧凑边栏', '7-state sessions, worktrees & sidebar'),
      summary: t(
        '7 态状态机加正交软归档、自动隔离 Git Worktree；右侧 Sessions 边栏默认紧凑 ±2 任务窗口（Space 三态折叠），支持行内搜索过滤与活跃角色徽章。',
        '7-state lifecycle with orthogonal soft archive and auto Git worktrees. The Sessions sidebar defaults to a compact ±2 task window (3-state Space folding), inline search filtering, and active role badges.',
      ),
    },
    {
      code: '03',
      tag: 'EIGHT ROLES & COUNCIL',
      title: t('八角色强绑定与多模型合议', 'Eight specialist roles & Council'),
      summary: t(
        '8 角色模型强绑定（含低思考 @helper 联动 $quick），仅行首 @role / @council 触发；失败最多自动重试 2 次后暂停并支持 $resume 续跑；内置多席位 @council 与 7 维度 $review。',
        'Strict per-role model binding across 8 specialists (including low-effort @helper for $quick), triggered only at line start. Failed runs retry up to 2 times before auto-pausing for $resume, alongside multi-seat @council and 7-dimension $review.',
      ),
    },
    {
      code: '04',
      tag: 'PERMISSION & AUDIT',
      title: t('统一权限策略、灰区守卫与收件箱', 'Unified permission policy & audit'),
      summary: t(
        '统一权限策略引擎加共享审批缓存，6 类高危命令逐次确认，IPC 灰区守卫与脱敏审计落盘；后台简报通过 Ctrl+N / $do 快捷处置。',
        'Unified permission policy engine with shared approval cache, per-call confirmation for 6 high-risk classes, IPC grey-zone guards with redacted audit logs, and Ctrl+N / $do handoff inbox.',
      ),
    },
    {
      code: '05',
      tag: 'KB & POST-COMPLETION',
      title: t('可插拔知识库与可选收尾流', 'Pluggable KB & post-completion flow'),
      summary: t(
        '内置 $kb 可插拔知识库（LLMWiki / 本地 Markdown），支持按域路由与写前脱敏闸门；提供 $wrap 可选收尾流（check / memory / better）。',
        'Pluggable $kb knowledge sources (LLMWiki / local Markdown) with per-domain routing and pre-write redaction gates, plus optional $wrap post-completion flows (check / memory / better).',
      ),
    },
    {
      code: '06',
      tag: 'HARNIX & SELF-EVOLVE',
      title: t('harnix 运行时、自更新与诊断进化', 'harnix runtime, self-update & evolve'),
      summary: t(
        '基于 harnix 复用本机 ACP 与 models.dev 目录，支持 7 级推理强度与零 SQLite 帧缓存渲染，内置 orc update 自更新与 $doctor 诊断进化。',
        'Built on harnix to reuse local ACP agents and models.dev catalogs, with 7-level reasoning effort, zero-SQLite frame-cached rendering, orc update self-updates, and $doctor diagnostics.',
      ),
    },
  ];

  const TASK_STATE_MAIN: readonly TaskStateNode[] = [
    { id: 'active', label: 'active', display: t('执行中', 'Active'), branch: 'main' },
    { id: 'waiting', label: 'waiting', display: t('待确认 / 验收', 'Waiting'), branch: 'main' },
    { id: 'done', label: 'done', display: t('已完成', 'Done'), branch: 'main' },
  ];

  const TASK_STATE_SIDE: readonly TaskStateNode[] = [
    { id: 'paused', label: 'paused', display: t('已暂停', 'Paused'), branch: 'side' },
    { id: 'blocked', label: 'blocked', display: t('受阻', 'Blocked'), branch: 'side' },
    { id: 'failed', label: 'failed', display: t('失败', 'Failed'), branch: 'side' },
    { id: 'cancelled', label: 'cancelled', display: t('已取消', 'Cancelled'), branch: 'side' },
  ];

  const POLICY_AXES = [
    {
      name: 'style',
      display: t('执行风格', 'Style'),
      values: ['sage', 'orchestrator'],
      desc: t(
        'Sage 自适应端到端交付，或 Orchestrator 透明分步规划与多专家 DAG 调度。',
        'Adaptive end-to-end Sage delivery or transparent step-by-step Orchestrator DAG.',
      ),
    },
    {
      name: 'phaseGate',
      display: t('写门禁阶段', 'Phase gate'),
      values: ['none', 'plan_approval', 'readonly_only'],
      desc: t(
        '按任务确定性选择直接实施、先批 4 段正式方案，或全程只读零副作用。',
        'Direct writes, four-part plan approval, or strict read-only.',
      ),
    },
    {
      name: 'verificationMode',
      display: t('验收强度', 'Verification'),
      values: ['quick', 'strict'],
      desc: t(
        '轻量定向复核，或要求实跑回归与完整验证摘要（含 Git 交付门禁）后方可完结。',
        'Focused check or strict verification summary with Git delivery gate before closing.',
      ),
    },
  ] as const;

  const TASK_PRESETS: readonly TaskPresetInfo[] = [
    {
      id: 'ship',
      cmd: '$ship',
      title: t('快交付', 'Ship'),
      style: 'sage',
      phaseGate: 'none',
      verificationMode: 'quick',
      gateLabel: t('自动 Worktree · 直接实施', 'Auto worktree · direct execution'),
      summary: t(
        '需求清晰、边界明确的交付会话：自动分配隔离分支 worktree，跳过多余仪式，直接实施、定向验证并收口。',
        'Implement a clear change inside an isolated worktree with quick verification.',
      ),
      example: t('$ship 为 CLI 增加 --version 参数并补单测', '$ship Add a --version flag and a test'),
      activeStates: ['active', 'waiting', 'done'],
    },
    {
      id: 'shape',
      cmd: '$shape',
      title: t('先对齐', 'Shape'),
      style: 'sage',
      phaseGate: 'none',
      verificationMode: 'strict',
      gateLabel: t('首轮只读对齐意图（user_confirm 门禁）· 严格验收', 'First-turn read-only alignment (user_confirm gate) · strict'),
      summary: t(
        '方案与边界尚未敲定：首轮强制只读摸底、澄清意图并触发 user_confirm 门禁呈现 2–3 个清晰选项，等你确认后再进入实施与严格验收。',
        'First turn stays strictly read-only to inspect context, clarify intent, and pause at a user_confirm gate with 2–3 options before implementing with strict verification.',
      ),
      example: t('$shape 设计多租户配额告警方案', '$shape Design multi-tenant quota alerts'),
      activeStates: ['active', 'waiting', 'done'],
      gatedStates: ['waiting'],
    },
    {
      id: 'fix',
      cmd: '$fix',
      title: t('查因修复', 'Fix'),
      style: 'sage',
      phaseGate: 'none',
      verificationMode: 'strict',
      gateLabel: t('隔离 Worktree · 根因证据与严格回归', 'Isolated worktree · strict regression'),
      summary: t(
        'Bug、报错或性能退化：强制先复现拿一手根因证据，在隔离 worktree 内做最小修复并通过严格回归测试闭环。',
        'Reproduce the issue first, apply a minimal fix in a worktree, and verify strictly.',
      ),
      example: t(
        '$fix 修复并发审批弹窗竞态丢失',
        '$fix Resolve concurrent approval overlay race',
      ),
      activeStates: ['active', 'waiting', 'done'],
    },
    {
      id: 'epic',
      cmd: '$epic',
      title: t('重编排', 'Epic'),
      style: 'orchestrator',
      phaseGate: 'plan_approval',
      verificationMode: 'strict',
      gateLabel: t('写门禁锁定 · 待 4 段方案批准', 'Approve 4-section plan first'),
      summary: t(
        '跨模块重构或大型特性：先只读探查产出 4 段正式方案（Ctrl+P 审阅），批准后拆 DAG 派发多专家并行执行。',
        'Draft and approve a four-part plan, then run dependent DAG tasks across specialist agents.',
      ),
      example: t(
        '$epic 落地三层会话架构并无损迁移 SQLite v12',
        '$epic Refactor to three-layer sessions and migrate SQLite v12',
      ),
      activeStates: ['active', 'waiting', 'done'],
      gatedStates: ['active', 'waiting'],
    },
    {
      id: 'research',
      cmd: '$research',
      title: t('只读调研', 'Research'),
      style: 'sage',
      phaseGate: 'readonly_only',
      verificationMode: 'quick',
      gateLabel: t('全程只读 · 跳过 Worktree', 'Read-only · no worktree overhead'),
      summary: t(
        '源码摸底、架构比选或技术调研：全程机械禁写工作区且不创建多余 worktree，在后台产出结构化结论简报。',
        'Investigate code and compare options read-only without mutating files or creating a worktree.',
      ),
      example: t(
        '$research 对比 WAL SQLite 与嵌入式 KV 在本地状态存储的取舍',
        '$research Compare SQLite WAL with an embedded KV store',
      ),
      activeStates: ['active', 'waiting', 'done'],
      gatedStates: ['active'],
    },
    {
      id: 'quick',
      cmd: '$quick',
      title: t('快办', 'Quick'),
      style: 'sage',
      phaseGate: 'none',
      verificationMode: 'quick',
      gateLabel: t('@helper 低思考直执行 · 默认不建 Worktree', '@helper low-effort direct run · no worktree by default'),
      summary: t(
        '简单短平快的轻活与日常杂务：由 @helper 角色低思考单层直执行，不拆 Layer 3 Task，默认跳过 worktree（支持 --worktree）。',
        'Simple, low-overhead chores executed directly in a single layer by @helper without Layer 3 tasks or worktree overhead (supports --worktree).',
      ),
      example: t(
        '$quick 批量重命名 docs 下临时文件名并核对链接',
        '$quick Rename temp docs files and verify links',
      ),
      activeStates: ['active', 'waiting', 'done'],
    },
  ];

  const SPECIALIST_ROLES: readonly SpecialistRole[] = [
    {
      id: 'orchestrator',
      handle: '@orchestrator',
      name: t('编排者', 'Orchestrator'),
      access: t('工作区读写', 'Read and write'),
      summary: t('拆解任务、协调专家并验收结果。', 'Plan, delegate and verify work.'),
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
      summary: t('评估架构决策与演进取舍，指出深层风险。', 'Assess architecture trade-offs and deep risks.'),
      sampleBinding: 'acp:codex@o3',
    },
    {
      id: 'reviewer',
      handle: '@reviewer',
      name: t('评审专家', 'Reviewer'),
      access: t('只读分析', 'Read only'),
      summary: t(
        '独立代码 Review、方案评审与质量门禁，默认联动 $review。',
        'Independent code review, design audit, and quality gate; paired with $review by default.',
      ),
      sampleBinding: 'acp:codex@gpt-5',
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
    {
      id: 'helper',
      handle: '@helper',
      name: t('打杂助手', 'Helper'),
      access: t('工作区读写', 'Read and write'),
      summary: t(
        '简单短平快的轻活与日常杂务：快速查询、小改、命令执行与文案整理，默认联动 $quick（低思考）。',
        'Simple, low-overhead chores: quick lookups, small edits, command runs, and copy cleanup; paired with $quick (low effort).',
      ),
      sampleBinding: 'native:openai@gpt-4o-mini',
    },
    {
      id: 'council',
      handle: '@council',
      name: t('多模型合议庭', 'Council'),
      access: t('只读分析', 'Read only'),
      summary: t(
        '多个席位独立分析，由主席汇总分歧和结论，适合关键方案拍板与交叉验证。',
        'Multiple independent seats analyze in parallel while a master synthesizes trade-offs and verdicts.',
      ),
      sampleBinding: 'master + multi-seat (alpha / beta / ...)',
    },
  ];

  const REFERENCE_TABS: readonly ReferenceTab[] = [
    {
      id: 'shortcuts',
      label: t('键盘快捷键', 'Shortcuts'),
      subtitle: t(
        'Mission Deck TUI 高频按键（零 SQLite 帧缓存渲染，保留原生滚屏历史）',
        'Mission Deck shortcuts (zero-SQLite frame-cached rendering)',
      ),
      items: [
        {
          key: 'Ctrl+J',
          desc: t(
            '将当前正在运行的主会话轮次立刻转入后台 WorkSession，释放主会话继续对话',
            'Offload the active Main turn into a background WorkSession immediately',
          ),
        },
        {
          key: 'Ctrl+K',
          desc: t(
            '切换新建 WorkSession 的默认执行风格：Sage（自适应） / Orchestrator（显式编排）',
            'Switch default WorkSession style (Sage vs Orchestrator)',
          ),
        },
        {
          key: 'Ctrl+T / Ctrl+R · Space/z',
          desc: t(
            '显隐或聚焦右侧 Sessions 边栏；支持行内搜索过滤、活跃角色徽章，Space/z 在 ±2 紧凑窗口 / 全展开 / 全折叠三态间切换',
            'Toggle/focus Sessions sidebar with inline search, active role badges, and Space/z 3-state folding (±2 compact / expanded / collapsed)',
          ),
        },
        {
          key: t('↑（排队消息）', '↑ (queued)'),
          desc: t(
            '在输入框按 ↑ 召回最近一条尚未发送的排队消息到编辑区修改或重发',
            'Press ↑ in the composer to recall the latest queued message back for editing',
          ),
        },
        {
          key: 'Ctrl+C / Esc',
          desc: t(
            '职责分离：Esc 取消弹窗、中断当前生成或退出子模式；Ctrl+C 清空输入或双击安全退出',
            'Separated controls: Esc dismisses overlays or cancels active generation; Ctrl+C clears input or exits cleanly on double press',
          ),
        },
        {
          key: 'Ctrl+N / Ctrl+X',
          desc: t(
            'Ctrl+N 打开简报收件箱（Tab 轮换快捷处置，处理完自动退出）；Ctrl+X 从任意工作会话一键返回主会话',
            'Open Session Inbox (Ctrl+N, Tab cycles quick dispositions) or return to Main (Ctrl+X)',
          ),
        },
        {
          key: 'Ctrl+B · Ctrl+G / Ctrl+L',
          desc: t(
            'Ctrl+B 打开 3 标签 Mission Board；Ctrl+G 切换 Agent 与预设；Ctrl+L 切换模型与 7 级推理强度',
            'Mission Board (Ctrl+B), Agent/preset picker (Ctrl+G), or model & 7-level effort picker (Ctrl+L)',
          ),
        },
        {
          key: 'Ctrl+P / Ctrl+O · Shift+Tab',
          desc: t(
            'Ctrl+P 审阅 4 段方案；Ctrl+O 折叠/展开长输入摘要与工具卡片；Shift+Tab 轮换预设',
            'Review 4-part plans (Ctrl+P), toggle compact cards (Ctrl+O), or cycle presets (Shift+Tab)',
          ),
        },
      ],
    },
    {
      id: 'commands',
      label: t('内置 $ 命令', 'Commands'),
      subtitle: t('三层架构统一命令，在主会话与简报收件箱中直接调度', 'Interactive commands'),
      items: [
        {
          key: '$orc [<prompt>|init|config]',
          desc: t(
            '主会话直聊（不转后台；普通输入则零延迟直派后台 WorkSession），或初始化工作区与查看配置',
            'Chat directly in Main (plain input dispatches straight to a background WorkSession), init workspace, or inspect config',
          ),
        },
        {
          key: '$setting [main|role|preset|provider|decision|kb|permission|output|lang|context]',
          desc: t(
            '统一设置中心（Settings Hub）与配置子命令（同步支持 role / preset；其余收口项原顶级命令仍作为兼容别名可用）',
            'Unified Settings Hub & config subcommands (also supports role / preset; other converged legacy top-level forms remain as compatibility aliases)',
          ),
        },
        {
          key: '$preset · $role',
          desc: t(
            '顶级直达 Shift+Tab 常用模型预设管理（$preset / $presets）与 8 专家角色 / Council 绑定（$role / $roles）；也可在 $setting 中操作',
            'Top-level Shift+Tab preset management ($preset / $presets) and 8 specialist roles & Council bindings ($role / $roles); also available via $setting',
          ),
        },
        {
          key: '$think <off|minimal|low|medium|high|xhigh|max>',
          desc: t(
            '实时切换 7 级推理强度（off / minimal / low / medium / high / xhigh / max）',
            'Switch live across all 7 reasoning effort levels (off to max)',
          ),
        },
        {
          key: '$ship · $shape · $fix · $epic · $research · $quick',
          desc: t(
            '六大启动预设：按需分配 Git worktree、user_confirm / 方案门禁、全程只读或 @helper 单层快办，非阻塞后台运行',
            'Six launch presets for background WorkSessions with right-sized gates, worktrees, or @helper single-layer quick chores',
          ),
        },
        {
          key: '$session [list|use|new|run|pause|resume|archive]',
          desc: t(
            '全生命周期管理 7 态工作会话：切换视图、失败暂停后 $resume 续跑、软归档与收尾记录',
            'Manage 7-state WorkSessions, $resume paused runs, wrap-ups, and soft archive',
          ),
        },
        {
          key: '$task [list|add --run/--bg|start|assign|attach]',
          desc: t(
            '管理 Layer 3 层级清单与手动子任务（支持 add --run/--bg、start 启动、分配异构角色与 $attach 接管）',
            'Manage Layer 3 checklists and manual subtasks (add --run/--bg, start, assign roles, $attach)',
          ),
        },
        {
          key: '$wrap · $doctor',
          desc: t(
            '$wrap 触发可选收尾流（check / memory / better）；$doctor 跑体检与诊断进化',
            'Run $wrap post-completion flows (check / memory / better) or invoke $doctor diagnostics',
          ),
        },
        {
          key: '$inbox · $do · $digest · $worktree',
          desc: t(
            '处置后台简报或并入主会话上下文；管理工作会话的隔离 Git worktree',
            'Handle Session Inbox handoffs, digest into Main, or manage isolated Git worktrees',
          ),
        },
        {
          key: '$council · $review',
          desc: t(
            '并发征询多模型 @council 形成共识结论；运行 7 维度 $review 只读代码审查',
            'Query multi-model @council in parallel for a consensus verdict, or run 7-dimension read-only $review',
          ),
        },
      ],
    },
    {
      id: 'cli',
      label: t('脚本化 CLI', 'CLI'),
      subtitle: t('全量支持 --json 输出，便于自动化流水线与外部 Agent 代配', 'Shell commands'),
      items: [
        {
          key: 'orc update [--check]',
          desc: t('检查或一键自更新 orc 到最新版本（支持指定 --ref）', 'Check or self-update orc to the latest version'),
        },
        {
          key: 'orc agent discover --sync',
          desc: t('自动发现并同步本机已安装的 ACP 编码 Agent', 'Discover and sync local ACP agents'),
        },
        {
          key: 'orc preset add <id> <spec> --effort <level> / use <id>',
          desc: t('创建并切换 Shift+Tab 常用模型与 7 级推理强度预设', 'Create and activate Shift+Tab model & effort presets'),
        },
        {
          key: 'orc role set <role> <spec> --effort <level>',
          desc: t('为 8 大专家角色强绑定独立模型与推理强度（支持 role council）', 'Bind a model and effort level to any of the 8 roles'),
        },
        {
          key: 'orc session new "..." --preset epic / resume S-1',
          desc: t('按预设创建 WorkSession 或从持久化断点恢复续跑', 'Create a WorkSession by preset or resume from checkpoint'),
        },
        {
          key: 'orc task assign S-1 T2 role:fixer',
          desc: t('将可执行 DAG 子任务精准分配给专家角色或具体模型', 'Assign an executable DAG task to a role or binding'),
        },
        {
          key: 'orc kb add <id> --kind ... / probe / search "<q>"',
          desc: t('接入 LLMWiki 或本地 Markdown 知识库、连通探测与跨源检索', 'Add, probe, and search LLMWiki or local Markdown KBs'),
        },
        {
          key: 'orc review uncommitted --engine builtin',
          desc: t('对未提交改动执行只读 7 维度分级审查并可保存报告', 'Run 7-dimension read-only review on uncommitted diffs'),
        },
        {
          key: 'orc doctor [--evolve --offline] · orc council "<q>" --json',
          desc: t('运行工作区与凭据体检/离线进化诊断，或脚本化并发合议', 'Run workspace diagnostics/evolve or scripted JSON council'),
        },
      ],
    },
  ];

  const SECURITY_PILLARS = [
    {
      label: t('本地状态落盘', 'Local state'),
      value: '~/.orc/orc.db',
      desc: t(
        '三层状态、简报与审计记录落盘本机 SQLite（升级迁移自动备份，禁止手改）。',
        'Three-layer state, handoffs, and audit records stay in local SQLite with automatic backup on migration.',
      ),
    },
    {
      label: t('最小凭据暴露', 'Credentials'),
      value: t('0600 隔离 · --api-key-env / senv', '0600 isolation · env / senv'),
      desc: t(
        '统一通过环境变量或 senv 注入密钥，不把明文凭据写入命令行参数或对话历史。',
        'Inject secrets via --api-key-env or senv without exposing plaintext keys in CLI args or chat logs.',
      ),
    },
    {
      label: t('统一权限策略与脱敏审计', 'Unified policy & redacted audit'),
      value: t('共享审批缓存 + 6 类高危逐次确认', 'Shared cache + 6 danger guards'),
      desc: t(
        '统一权限策略引擎加共享审批缓存；6 类高危命令强制逐次确认，IPC 灰区守卫与写前脱敏审计全程落盘。',
        'Unified permission policy engine with shared approval cache, per-call confirmation for 6 high-risk categories, IPC grey-zone guards, and redacted audit trails.',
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
