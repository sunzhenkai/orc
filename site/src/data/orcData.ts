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
        '单一只读主会话做前台指挥（长输入自动摘要、静默隐藏原始工具日志），并发工作会话独立实施，清单按需升级 DAG。',
        'Single read-only Main deck (compact long prompts, clean feed), concurrent WorkSessions, and checklist-to-DAG Tasks.',
      ),
    },
    {
      code: '02',
      tag: 'DECISION ENGINE',
      title: t('统一 Decision 引擎与主会话防阻塞', 'Unified Decision engine & Main guard'),
      summary: t(
        '专职或继承决策模型驱动前台路由、写前/超时自动脱手、简报提炼与灰区复核，支持 ACP 保活、审计统计与模拟评测。',
        'Dedicated or inherited Decision LLM for routing, pre-write/budget offload, handoff distillation, and grey-zone checks with audit stats.',
      ),
    },
    {
      code: '03',
      tag: '7-STATE WORKSESSION',
      title: t('7 态工作会话、Worktree 与任务树边栏', '7-state sessions, worktrees & sidebar tree'),
      summary: t(
        '7 态状态机加正交软归档，编码预设自动隔离分支；右侧 Sessions 边栏缩进展示子任务状态，支持折叠与直选详情。',
        '7-state lifecycle with soft archive, auto Git worktrees, and an indented Sessions sidebar with foldable, inspectable tasks.',
      ),
    },
    {
      code: '04',
      tag: 'HETEROGENEOUS DAG',
      title: t('异构多 Agent 与合议庭编排', 'Mixed agents & Council'),
      summary: t(
        '为每个子任务和专家角色绑定不同 Agent 与模型，支持多席位并行 @council 共识与 7 维度只读代码审查。',
        'Bind distinct harnesses and models per Task or specialist role, plus parallel @council verdicts and 7-dimension code review.',
      ),
    },
    {
      code: '05',
      tag: 'SAFETY & HANDOFF',
      title: t('高危拦截与结构化简报收件箱', 'DangerGuard & Session Inbox'),
      summary: t(
        '6 类高危命令加灰区审计逐次确认；后台会话产出结构化简报，通过 Ctrl+N / Tab 快捷处置或 $do 随时收口。',
        'Per-call DangerGuard confirmation and persistent handoffs with Tab quick-dispositions via Ctrl+N and $do.',
      ),
    },
    {
      code: '06',
      tag: 'HARNIX ENGINE',
      title: t('基于 harnix，不重造运行时', 'Built on harnix'),
      summary: t(
        '复用本机 ACP 编码 Agent 与模型目录，单点进程池与信号量限流，零 SQLite 帧缓存渲染。',
        'Reuse local ACP coding agents and provider catalogs with pooled processes and zero-SQLite cached rendering.',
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
      gateLabel: t('首轮对齐意图 · 严格验收', 'Align intent first · strict verification'),
      summary: t(
        '方案与边界尚未敲定：首轮只读摸底、澄清理解并呈现 2–3 个清晰选项，等你拍板后再进入实施与严格回归。',
        'Inspect read-only and align on 2–3 options on the first turn before implementing with strict verification.',
      ),
      example: t('$shape 设计多租户配额告警方案', '$shape Design multi-tenant quota alerts'),
      activeStates: ['active', 'waiting', 'done'],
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
        'Mission Deck TUI 高频按键（零 SQLite 帧缓存渲染，保留原生滚屏历史）',
        'Mission Deck shortcuts',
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
          key: 'Ctrl+T / Ctrl+R',
          desc: t(
            '显隐或聚焦右侧 Sessions 边栏（置顶 MAIN + 缩进展示子任务状态：↑↓ 选会话或任务、↵ 打开/看详情、Space/z 折叠，已完成默认折叠）',
            'Toggle or focus Sessions sidebar (pinned MAIN + indented session tasks: ↑↓ select session/task, Enter open/inspect, Space/z fold)',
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
          key: 'Ctrl+B',
          desc: t(
            '打开交互式 3 标签 Mission Board（1.Sessions / 2.Tasks / 3.Archive）',
            'Open the 3-tab Mission Board (Sessions / Tasks / Archive)',
          ),
        },
        {
          key: 'Ctrl+G / Ctrl+L',
          desc: t('切换活动 Agent（含预设与 ACP 一键同步）或模型与推理强度', 'Choose an agent or model'),
        },
        {
          key: 'Ctrl+P / Ctrl+O',
          desc: t(
            'Ctrl+P 审阅 4 段方案（[A] 批准 / [R] 修订）；Ctrl+O 展开或折叠长输入摘要、思考/工具卡片与任务树',
            'Review plans (Ctrl+P) or toggle compact prompt summaries, thinking/tool cards & task trees (Ctrl+O)',
          ),
        },
        {
          key: 'Shift+Tab · $ / @ !',
          desc: t(
            'Shift+Tab 轮换预设 · $ 命令补全 · / Skill 补全 · @角色/@文件 · !/!! 本地 Shell',
            'Cycle presets, complete commands/skills/mentions, or run local shell',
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
          key: '$main [show|think|style|agent]',
          desc: t(
            '查看或调整主会话推理强度（默认 low）、默认工作会话风格与专属主会话 Agent',
            'Configure single-active Main effort, default session style, and Main agent',
          ),
        },
        {
          key: '$orc [<prompt>|init|config]',
          desc: t(
            '直接在主会话对话（禁用自动转后台，Ctrl+J 可手动转后台），或初始化工作区与查看配置',
            'Chat directly in Main (no auto-offload; Ctrl+J offloads), init workspace, or view config',
          ),
        },
        {
          key: '$ship · $shape · $fix · $epic · $research',
          desc: t(
            '五大启动预设：按需分配 Git worktree 与只读/方案门禁，全部非阻塞后台运行',
            'Launch preset background WorkSessions with right-sized gates and worktrees',
          ),
        },
        {
          key: '$session [list|use|new|run|pause|resume|archive]',
          desc: t(
            '全生命周期管理工作会话：切换视图、断点续跑、归档与查看结构化收尾记录',
            'Manage WorkSessions across all 7 states, checkpoints, wrap-ups, and archive',
          ),
        },
        {
          key: '$task [list|add|done|assign|run|retry|attach]',
          desc: t(
            '管理 Layer 3 层级清单与可执行 DAG 任务，支持单步分配异构模型与 $attach 接管',
            'Manage checklist and executable DAG tasks inside a WorkSession',
          ),
        },
        {
          key: '$worktree [status|list|create|clean|on|off]',
          desc: t(
            '查看、按需创建、安全清理工作会话的隔离 Git worktree 或开关自动隔离',
            'Inspect, provision, safely clean, or toggle Git worktree isolation',
          ),
        },
        {
          key: '$inbox · $do · $digest',
          desc: t(
            '查看后台简报、主会话一键快捷处置或按需将简报消化并入主会话上下文',
            'Review handoffs, execute quick dispositions, or digest summaries into Main',
          ),
        },
        {
          key: '$decision [show|on|off|agent|scenario|stats|test]',
          desc: t(
            '配置统一 Decision 引擎（专职/继承/自动选模）、5 大决策场景开关、审计统计与模拟干跑',
            'Configure Decision engine (dedicated/inherit/auto), 5 scenario toggles, audit stats, and dry-run tests',
          ),
        },
        {
          key: '$role · $council · $review · $permission',
          desc: t(
            '配置 6 专家角色与多模型合议庭、运行 7 维度只读代码审查、切换权限与高危守护',
            'Configure roles/council, run read-only code review, and manage DangerGuard',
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
          key: 'orc main show / orc main think low',
          desc: t('查看或调整主会话的推理强度、默认风格与专属绑定', 'Inspect or configure Main settings'),
        },
        {
          key: 'orc agent discover --sync',
          desc: t('自动发现并接入本机已安装的 ACP 编码 Agent', 'Discover and sync local ACP agents'),
        },
        {
          key: 'orc session new "..." --preset epic',
          desc: t('按预设创建 WorkSession（支持 --style 与 --worktree）', 'Create a WorkSession with preset/style'),
        },
        {
          key: 'orc task assign S-1 T2 role:fixer',
          desc: t(
            '将可执行 DAG 任务精准分配给专家角色或特定 harness:id@model',
            'Assign an executable Task to a specialist role or binding',
          ),
        },
        {
          key: 'orc session resume S-1',
          desc: t('从持久化断点快照恢复上下文并自动续跑', 'Resume a saved WorkSession from checkpoint'),
        },
        {
          key: 'orc worktree status S-1 / clean S-1',
          desc: t('检查并安全清理隔离 Git worktree（受 DangerGuard 保护）', 'Inspect or safely clean a session worktree'),
        },
        {
          key: 'orc review uncommitted --engine builtin',
          desc: t('对未提交改动执行只读 7 维度分级审查并可保存报告', 'Review uncommitted changes'),
        },
        {
          key: 'orc decision show / test main_route "..."',
          desc: t(
            '查看 Decision 引擎生效模型与审计统计，或干跑路由/脱手/高危灰区决策',
            'Inspect effective Decision model & audit stats, or dry-run routing/offload/danger decisions',
          ),
        },
        {
          key: 'orc council "<question>" --json',
          desc: t('以脚本模式并发征询多模型席位并输出 JSON 共识结论', 'Ask the council and return JSON'),
        },
      ],
    },
  ];

  const SECURITY_PILLARS = [
    {
      label: t('本地状态落盘', 'Local state'),
      value: '~/.orc/orc.db',
      desc: t(
        '三层状态与简报落盘本机 SQLite（v11→v12 自动备份无损升级）。',
        'Three-layer state lives in local SQLite with automatic backup on migration.',
      ),
    },
    {
      label: t('最小凭据暴露', 'Credentials'),
      value: t('0600 隔离 · 零明文入参', '0600 file permissions'),
      desc: t(
        '可用环境变量或 senv 注入密钥，避免明文写入命令参数。',
        'Inject secrets via env vars or senv without passing plaintext keys on CLI.',
      ),
    },
    {
      label: t('主会话只读 + 高危守护', 'Readonly Main + DangerGuard'),
      value: t('写前拦截 + 6 类高危逐次确认', 'Pre-write offload + 6 danger guards'),
      desc: t(
        '主会话零污染自动转入隔离 worktree，高危 Git/删库/发布命令强制逐次审批。',
        'Main offloads writes to isolated worktrees; destructive ops require per-call approval.',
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
