import type { Translate } from './orcData';

export type AgentPromptScenarioId = 'quickstart' | 'full-setup' | 'reconfigure';

export interface AgentPromptItem {
  readonly id: AgentPromptScenarioId;
  readonly label: string;
  readonly title: string;
  readonly badge: string;
  readonly duration: string;
  readonly summary: string;
  readonly prompt: string;
}

const QUICKSTART_ZH = `请帮我在这台机器上完成司枢（orc）的快速安装与最小可用配置。请严格遵守以下安全与执行规范：
- 仅使用 orc 官方 CLI 命令配置，禁止直接手改 ~/.orc/orc.db。
- 所有 API Key 等敏感凭据一律引导使用 --api-key-env <ENV_VAR> 环境变量或 senv 注入，禁止让我把明文密钥贴进对话。
- 执行安装、删除或重置类操作前，请先列出将执行的命令并等我确认。

请按以下 4 步依次推进：

1. 检查环境与安装 orc
   - 先只读检查：node -v（需 ≥ 22.13.0）、pnpm -v（需 ≥ 10）与 command -v orc。
   - 若尚未安装 orc，先征得我确认后再执行：
     curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash
     并检查 ~/.local/bin 是否在 PATH 中。
   - 若已安装，执行 orc update --check 查看是否有可用更新。

2. 发现并接入至少一个可用 Agent 或模型供应商
   - 优先自动发现本机已安装的 ACP 编码 Agent：
     orc agent discover --sync
     orc agent probe acp
   - 若检测到可用 ACP Agent，向我确认目标 <id> 后执行：
     orc agent use acp --acp-agent <id>
   - 若本机暂无可用 ACP Agent 或我更希望接入 API，请引导我用以下任一方式添加供应商（全程通过环境变量传递密钥）：
     • 模型目录：orc provider catalog refresh && orc provider add-catalog <catalogId>
     • 自定义 API：orc provider add <id> --kind <openai-compatible|anthropic> --base-url <url> --model <model> --api-key-env <ENV_VAR>
     然后切换默认 Agent：
     orc agent use native --provider <id> --model <model>

3. 设定主会话轻量推理并做健康检查
   - 执行 orc main think low，避免主会话过度消耗推理时间。
   - 执行 orc doctor，确认工作区、凭据与运行时均通过校验；如有告警请直接给出修复建议。

4. 输出生效摘要与 4 条立即可试指令
   - 简明汇总当前生效的默认 Agent、模型与工作目录。
   - 给我 4 条马上能试的上手用法：
     1) 启动交互工作台：orc
     2) Main 普通输入直接零延迟派发后台 WorkSession
     3) 主会话直聊（不转后台）：$orc <你的问题>
     4) 专项预设与多模型合议：$research / $ship / orc council "<问题>"`;

const QUICKSTART_EN = `Please help me install and configure orc on this machine with a minimal working setup. Follow these safety and execution rules strictly:
- Only use official orc CLI commands; never edit ~/.orc/orc.db manually.
- Always configure sensitive credentials via --api-key-env <ENV_VAR> or senv; never ask me to paste plaintext API keys into chat.
- Ask for my confirmation before running any install, delete, or reset command.

Please proceed through these 4 steps:

1. Check prerequisites and install orc
   - Run read-only checks first: node -v (>= 22.13.0), pnpm -v (>= 10), and command -v orc.
   - If orc is not installed, ask for my confirmation and then run:
     curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash
     Make sure ~/.local/bin is in PATH.
   - If orc is already installed, run orc update --check to see if a newer version is available.

2. Discover and connect an Agent or model provider
   - Prefer discovering local ACP coding agents first:
     orc agent discover --sync
     orc agent probe acp
   - If a usable ACP agent is found, confirm the target <id> with me and run:
     orc agent use acp --acp-agent <id>
   - If no ACP agent is available or I prefer an API provider, guide me through either option using env vars for keys:
     • Catalog: orc provider catalog refresh && orc provider add-catalog <catalogId>
     • Custom API: orc provider add <id> --kind <openai-compatible|anthropic> --base-url <url> --model <model> --api-key-env <ENV_VAR>
     Then activate it:
     orc agent use native --provider <id> --model <model>

3. Set low-latency Main thinking and run diagnostics
   - Run orc main think low so Main stays fast and responsive.
   - Run orc doctor to verify workspace, credentials, and runtime; explain any warnings with concrete fixes.

4. Summarize active config and give 4 starter commands
   - Summarize the active default agent, model, and workspace status.
   - Share 4 immediately usable starter examples:
     1) Launch the TUI: orc
     2) Plain input in Main dispatches directly to a background WorkSession
     3) Direct chat in Main without offloading: $orc <question>
     4) Launch presets & multi-model council: $research / $ship / orc council "<question>"`;

const FULL_SETUP_ZH = `请帮我为司枢（orc）完成一套完整的多模型协作配置（含预设切换、8 大专家角色、@council 合议庭、工作区策略与可选知识库）。请严格遵守以下规范：
- 所有配置通过 orc CLI 完成，严禁手改 ~/.orc/orc.db。
- 所有密钥均使用 --api-key-env <ENV_VAR> 或 senv（如 orc provider sync-senv），严禁要求粘贴明文 API Key。
- 涉及安装、覆盖、删除或重置的操作前先征得我确认。

请按以下 7 步执行：

1. 核验版本并采集只读现状快照
   - 执行 orc --version 并只读拉取当前配置快照：
     orc agent list --json
     orc provider list --json
     orc preset list --json
     orc role list --json
     orc domain list --json
     orc main show --json
     orc kb list --json
     orc review prefs show --json

2. 同步本机 ACP 与第三方模型供应商
   - 同步本机 ACP 并探测可用模型：
     orc agent discover --sync
     orc agent models <acpAgentId>
   - 如需接入第三方 API，请结合我的需求引导使用：
     • orc provider catalog refresh && orc provider add-catalog <catalogId>
     • orc provider add <id> --kind <openai-compatible|anthropic> --base-url <url> --model <model> --api-key-env <ENV_VAR>
     • 可选：orc provider sync-senv

3. 创建 2–4 个 Shift+Tab 常用预设
   - 结合可用模型设计轻量 / 均衡 / 深度推理等 2–4 个预设并让我确认，随后创建：
     orc preset add <id> <spec> --effort <off|minimal|low|medium|high|xhigh|max> --label "<展示名>"
   - 激活默认预设：orc preset use <id>

4. 绑定 8 大专家角色与 @council 多模型合议庭
   - 结合各模型特长为 7 个单体角色给出推荐方案，确认后逐一绑定：
     orc role set orchestrator <spec> --effort <level>
     orc role set explorer <spec> --effort <level>
     orc role set oracle <spec> --effort <level>
     orc role set reviewer <spec> --effort <level>
     orc role set designer <spec> --effort <level>
     orc role set fixer <spec> --effort <level>
     orc role set helper <spec> --effort <level>
   - 配置第 8 角色 @council 合议庭主席与多席位：
     orc role council master <spec>
     orc role council add-seat <name> <spec> --focus "<评审视角>"

5. 按需配置多域、主会话与工程策略
   - 如需多项目隔离，创建域：orc domain create <slug> --name "<名称>" --cwd <dir>
   - 配置主会话与默认策略：
     orc main think <level>
     orc main style <sage|orchestrator>
     orc main agent <spec>
     orc worktree mode <on|off>
     orc review prefs set --engine <builtin|acp> --save <on|off>
     orc decision show

6. 可选接入知识库（$kb）并说明收尾流（$wrap）
   - 若我需要接入团队或本地知识库，引导执行：
     • LLMWiki：orc kb add <id> --kind llmwiki --url <https://wiki.example.com> --api-key-env <ENV_VAR>
     • 本地 Markdown：orc kb add <id> --kind local-markdown --dir <path>
     并执行 orc kb probe 验证连通性。
   - 执行 orc wrap config 查看并说明可选收尾流（$wrap：check / memory / better）。

7. 终验与汇总
   - 依次执行：orc doctor、orc agent probe、orc role list、orc preset list。
   - 输出清晰的配置总览表（预设、8 角色、合议庭席位、策略开关与健康状态）。`;

const FULL_SETUP_EN = `Please help me set up a full multi-agent orc workspace (presets, all 8 specialist roles, @council, workspace policies, and optional knowledge base). Follow these rules strictly:
- Use official orc CLI commands only; never edit ~/.orc/orc.db directly.
- Use --api-key-env <ENV_VAR> or senv (e.g. orc provider sync-senv) for all secrets; never ask for plaintext API keys in chat.
- Ask for my confirmation before installing, overwriting, deleting, or resetting anything.

Please follow these 7 steps:

1. Check version and capture a read-only snapshot
   - Run orc --version and collect current state:
     orc agent list --json
     orc provider list --json
     orc preset list --json
     orc role list --json
     orc domain list --json
     orc main show --json
     orc kb list --json
     orc review prefs show --json

2. Sync local ACP agents and third-party providers
   - Discover local ACP agents and inspect models:
     orc agent discover --sync
     orc agent models <acpAgentId>
   - Add API providers as needed:
     • orc provider catalog refresh && orc provider add-catalog <catalogId>
     • orc provider add <id> --kind <openai-compatible|anthropic> --base-url <url> --model <model> --api-key-env <ENV_VAR>
     • Optional: orc provider sync-senv

3. Create 2–4 Shift+Tab presets
   - Propose 2–4 presets (e.g. fast, balanced, deep) based on available models, confirm with me, and create them:
     orc preset add <id> <spec> --effort <off|minimal|low|medium|high|xhigh|max> --label "<label>"
   - Activate the default preset: orc preset use <id>

4. Bind all 8 specialist roles and @council
   - Recommend bindings per role, confirm with me, and apply:
     orc role set orchestrator <spec> --effort <level>
     orc role set explorer <spec> --effort <level>
     orc role set oracle <spec> --effort <level>
     orc role set reviewer <spec> --effort <level>
     orc role set designer <spec> --effort <level>
     orc role set fixer <spec> --effort <level>
     orc role set helper <spec> --effort <level>
   - Configure @council master and seats:
     orc role council master <spec>
     orc role council add-seat <name> <spec> --focus "<perspective>"

5. Configure domains, Main, and workflow policies
   - Create extra domains if needed: orc domain create <slug> --name "<Name>" --cwd <dir>
   - Tune Main & workspace behavior:
     orc main think <level>
     orc main style <sage|orchestrator>
     orc main agent <spec>
     orc worktree mode <on|off>
     orc review prefs set --engine <builtin|acp> --save <on|off>
     orc decision show

6. Optionally connect a Knowledge Base ($kb) and check wrap flow ($wrap)
   - If I want a knowledge base, guide me with:
     • LLMWiki: orc kb add <id> --kind llmwiki --url <https://wiki.example.com> --api-key-env <ENV_VAR>
     • Local Markdown: orc kb add <id> --kind local-markdown --dir <path>
     Then verify with orc kb probe.
   - Run orc wrap config and briefly explain the optional post-completion flow ($wrap: check / memory / better).

7. Final verification and summary
   - Run: orc doctor, orc agent probe, orc role list, and orc preset list.
   - Present a concise summary table of active presets, all 8 roles, council seats, policies, and health status.`;

const RECONFIGURE_ZH = `请帮我体检、调整或排障当前机器上的司枢（orc）配置。请严格遵守以下规范：
- 仅通过 orc CLI 读取和修改配置，严禁直接手改 ~/.orc/orc.db。
- 涉及密钥的调整一律使用 --api-key-env <ENV_VAR> 或 senv，禁止让我贴明文密钥。
- 在执行任何修改（尤其是删除、重置或升级）前，必须先列出完整变更清单并等我明确确认。

请按以下 4 步执行：

1. 只读体检与全量配置快照
   - 先只读采集版本、健康诊断与全量配置：
     orc update --check
     orc doctor --json
     orc agent list --json
     orc provider list --json
     orc preset list --json
     orc role list --json
     orc domain list --json
     orc main show --json
     orc worktree mode --json
     orc kb list --json
     orc decision show --json
     orc review prefs show --json
   - 向我汇总当前生效配置、异常项与所有告警。

2. 明确本次调整或排障目标
   - 询问我想解决哪类需求（可多选），并结合快照给出具体建议：
     • 更换默认模型 / 供应商 / 本机 ACP 接入
     • 增删或重排 Shift+Tab 预设
     • 重绑或重置 8 专家角色与合议庭（如 orc role reset <role|all>）
     • 调整超时与策略：orc agent timeout <acpAgentId> / orc worktree mode / orc review prefs set / orc kb
     • 升级版本（orc update）或排查近期问题（orc issue list / orc doctor evolve --offline）

3. 先审后改（高危变更显式标注）
   - 在动手前列出将要执行的精确 orc 命令清单，并把所有删除/重置类操作单独高亮标出。
   - 经我确认后逐项执行，记录每条命令的执行结果。

4. 复验与前后对比
   - 变更完成后重跑 orc doctor 与 orc agent probe。
   - 输出「变更前 vs 变更后」对比摘要，并列出仍需关注的剩余告警（如有）。`;

const RECONFIGURE_EN = `Please help me audit, reconfigure, migrate, or troubleshoot my existing orc setup on this machine. Follow these rules strictly:
- Only inspect and modify settings via official orc CLI commands; never edit ~/.orc/orc.db manually.
- Use --api-key-env <ENV_VAR> or senv for credentials; never ask for plaintext API keys.
- Before applying any changes—especially deletes, resets, or upgrades—show me the exact change checklist and wait for my confirmation.

Please follow these 4 steps:

1. Read-only diagnostics and full snapshot
   - Collect version, health report, and current configuration without mutating anything:
     orc update --check
     orc doctor --json
     orc agent list --json
     orc provider list --json
     orc preset list --json
     orc role list --json
     orc domain list --json
     orc main show --json
     orc worktree mode --json
     orc kb list --json
     orc decision show --json
     orc review prefs show --json
   - Summarize active settings, anomalies, and any doctor warnings.

2. Clarify goals
   - Ask which adjustments I want (one or more) and suggest concrete actions based on the snapshot:
     • Switch default model, API provider, or local ACP agent
     • Update or reorder Shift+Tab presets
     • Rebind or reset the 8 specialist roles and council (e.g. orc role reset <role|all>)
     • Tune timeouts or policies: orc agent timeout <acpAgentId> / orc worktree mode / orc review prefs set / orc kb
     • Upgrade orc (orc update) or diagnose recurring issues (orc issue list / orc doctor evolve --offline)

3. Confirm before mutating
   - Present the exact list of orc commands to run, explicitly flagging every delete or reset operation.
   - Execute only after I confirm.

4. Re-verify and report before/after diff
   - Re-run orc doctor and orc agent probe after applying changes.
   - Output a clear before-vs-after summary and note any remaining warnings.`;

export function getAgentPrompts(t: Translate): readonly AgentPromptItem[] {
  return [
    {
      id: 'quickstart',
      label: t('快速上手', 'Quickstart'),
      title: t('最小可用 · 2 分钟跑通 orc', 'Minimal setup · up and running in 2 min'),
      badge: t('新手推荐', 'Recommended'),
      duration: '~2 min',
      summary: t(
        '检查环境并安装 orc，自动发现本机 ACP 或引导接入 API 供应商，完成主会话设置与体检并给出 4 条上手指令。',
        'Check prerequisites, install orc, discover local ACP or add an API provider, run diagnostics, and get 4 starter commands.',
      ),
      prompt: t(QUICKSTART_ZH, QUICKSTART_EN),
    },
    {
      id: 'full-setup',
      label: t('复杂配置', 'Full Setup'),
      title: t('多模型编排 · 预设 + 8 角色 + 合议庭', 'Multi-agent · presets, 8 roles & council'),
      badge: t('多模型编排', 'Multi-agent'),
      duration: '~5 min',
      summary: t(
        '拉取现状快照，配置 2–4 个 Shift+Tab 预设、绑定 8 大专家角色与 @council 席位，并按需接入多域、Worktree、$kb 与 $wrap。',
        'Snapshot state, configure 2–4 Shift+Tab presets, bind all 8 specialist roles and @council seats, and optionally wire domains, worktrees, $kb, and $wrap.',
      ),
      prompt: t(FULL_SETUP_ZH, FULL_SETUP_EN),
    },
    {
      id: 'reconfigure',
      label: t('重新配置', 'Reconfigure'),
      title: t('体检调整 · 换模型、迁移或排障', 'Tune & migrate · switch models or troubleshoot'),
      badge: t('调整 · 迁移 · 排障', 'Tune & Migrate'),
      duration: '~3 min',
      summary: t(
        '只读导出全量配置与体检报告，先审后改（删除/重置显式确认），变更后重跑诊断并输出前后对比。',
        'Export a read-only snapshot and health report, confirm every mutation (especially deletes/resets), then re-verify with a before/after diff.',
      ),
      prompt: t(RECONFIGURE_ZH, RECONFIGURE_EN),
    },
  ];
}
