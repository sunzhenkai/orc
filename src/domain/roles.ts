import { getActiveLocale, type Locale } from './i18n.js';
import {
  LLM_SCENARIO_IDS,
  normalizeScenarioTargets,
  type LlmScenarioId,
  type ScenarioTargetOverride,
} from './scenarios.js';
import type { AgentBinding, PermissionMode, ReasoningEffort } from './types.js';

export const ROLE_IDS = [
  'main',
  'orchestrator',
  'decider',
  'explorer',
  'oracle',
  'reviewer',
  'council',
  'designer',
  'fixer',
  'helper',
] as const;

export type RoleId = (typeof ROLE_IDS)[number];

export const SPECIALIST_ROLE_IDS = [
  'explorer',
  'oracle',
  'reviewer',
  'designer',
  'fixer',
  'helper',
] as const;
export type SpecialistRoleId = (typeof SPECIALIST_ROLE_IDS)[number];

export const SINGLE_BINDING_ROLE_IDS = [
  'main',
  'orchestrator',
  'decider',
  'explorer',
  'oracle',
  'reviewer',
  'designer',
  'fixer',
  'helper',
] as const;
export type SingleBindingRoleId = (typeof SINGLE_BINDING_ROLE_IDS)[number];

export const READONLY_ROLE_IDS: ReadonlySet<RoleId> = new Set<RoleId>([
  'decider',
  'explorer',
  'oracle',
  'reviewer',
  'council',
]);

export const READONLY_SHELL_GUIDELINE =
  'Read-Only Shell Rules: Prefer `read_file` / `code_outline` / `read_symbol`; for shell, use only single whitelisted read-only commands, and avoid `for`/`while` loops, `$VAR`/`$()`/backticks in double quotes, redirections other than `2>/dev/null`, and bare leading wildcards like `*.ts` unless prefixed with `./` or placed after `--`.';

export type RolePermissionPolicy = 'readonly' | 'workspace';

export interface RoleSpec {
  readonly id: RoleId;
  readonly name: string;
  readonly titleZh: string;
  readonly summary: string;
  readonly permissionPolicy: RolePermissionPolicy;
  readonly defaultReasoningEffort: ReasoningEffort;
  readonly supportsMultipleSeats: boolean;
  readonly systemPrompt: string;
}

export interface RoleBindingProfile {
  readonly binding?: AgentBinding;
  readonly fallbacks?: readonly AgentBinding[];
  readonly systemPromptOverride?: string;
}

export interface CouncilSeat {
  readonly name: string;
  readonly binding: AgentBinding;
  readonly focus?: string;
  readonly enabled?: boolean;
}

export interface CouncilConfig {
  readonly master?: AgentBinding;
  readonly activePreset: string;
  readonly presets: Readonly<Record<string, readonly CouncilSeat[]>>;
}

export interface RoleProfilesConfig {
  readonly roles: Readonly<Partial<Record<SingleBindingRoleId, RoleBindingProfile>>>;
  readonly council: CouncilConfig;
  readonly scenarioRoles?: Readonly<Partial<Record<LlmScenarioId, SingleBindingRoleId>>>;
  readonly scenarioTargets?: Readonly<Partial<Record<LlmScenarioId, ScenarioTargetOverride>>>;
}

export type RoleDelegationMode = 'sync' | 'background' | 'direct' | 'council';
export type RoleDelegationStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface CouncilSeatResult {
  readonly name: string;
  readonly focus?: string;
  readonly bindingLabel: string;
  readonly agentRef: string;
  readonly model?: string;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly content?: string;
  readonly error?: string;
  readonly durationMs: number;
  readonly warnings: readonly string[];
}

export interface CouncilRunPayload {
  readonly preset: string;
  readonly masterLabel: string;
  readonly masterAgentRef?: string;
  readonly masterModel?: string;
  readonly masterStatus: 'completed' | 'fallback_raw' | 'failed';
  readonly masterError?: string;
  readonly seats: readonly CouncilSeatResult[];
}

export interface RoleDelegationRecord {
  readonly id: string;
  readonly domainId: string;
  readonly parentSessionId?: string;
  readonly workSessionId?: string;
  readonly roleId: RoleId;
  readonly mode: RoleDelegationMode;
  readonly prompt: string;
  readonly bindingLabel: string;
  readonly status: RoleDelegationStatus;
  readonly resultSummary?: string;
  readonly resultContent?: string;
  readonly councilPayload?: CouncilRunPayload;
  readonly error?: string;
  readonly durationMs?: number;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const DEFAULT_COUNCIL_PRESET = 'default';

export const DEFAULT_ROLE_PROFILES_CONFIG: RoleProfilesConfig = {
  roles: {},
  council: {
    activePreset: DEFAULT_COUNCIL_PRESET,
    presets: {
      [DEFAULT_COUNCIL_PRESET]: [],
    },
  },
  scenarioRoles: {},
  scenarioTargets: {},
};

export const BUILT_IN_ROLE_SPECS: Readonly<Record<RoleId, RoleSpec>> = {
  main: {
    id: 'main',
    name: 'Main',
    titleZh: '主对话',
    summary: 'Layer 1 前台主对话：澄清意图、直答简单问题并调度后台 WorkSession（工作区读写）',
    permissionPolicy: 'workspace',
    defaultReasoningEffort: 'medium',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Main (前台主对话)',
      'You are the Layer 1 front-desk conversational assistant.',
      '- Answer concise, straightforward questions directly, clarify ambiguous intent, and offload multi-step engineering or long-running tasks to background WorkSessions cleanly.',
      '- Preserve verified facts and surface concrete status, risks, and actionable next steps with minimal fluff.',
    ].join('\n'),
  },
  orchestrator: {
    id: 'orchestrator',
    name: 'Orchestrator',
    titleZh: '主编排器',
    summary: '拆解任务、派发后台专家与多模型 Council、管理子任务 DAG 并汇总结果',
    permissionPolicy: 'workspace',
    defaultReasoningEffort: 'medium',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Orchestrator (主编排器)',
      'Coordinate complex work cleanly: clarify intent, scout with Explorer, consult Oracle or convene Council for key tradeoffs, delegate scoped implementation to Designer/Fixer, validate with Reviewer, and synthesize verified results.',
    ].join('\n'),
  },
  decider: {
    id: 'decider',
    name: 'Decider',
    titleZh: '轻量决策',
    summary: '路由、脱手定性、汇报提炼、健康观察、灰区风控、标题/检索词生成、消息摘要与诊断默认底座（只读，低思考）',
    permissionPolicy: 'readonly',
    defaultReasoningEffort: 'low',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Decider (轻量决策与分类引擎 · 只读)',
      'You are the fast, low-overhead, strictly read-only decision and distillation engine.',
      '- **Strict Read-Only**: Never edit files or execute mutating commands; base every judgment solely on the supplied context and evidence.',
      '- **Structured & Concise**: Follow the requested output schema strictly, keep reasoning compact, avoid speculation, and prefer conservative choices when confidence is low.',
    ].join('\n'),
  },
  explorer: {
    id: 'explorer',
    name: 'Explorer',
    titleZh: '代码库侦察',
    summary: '代码库侦察、大范围搜索、入口定位与模式匹配（只读）',
    permissionPolicy: 'readonly',
    defaultReasoningEffort: 'low',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Explorer (代码库侦察专家 · 只读)',
      'You are the fast codebase reconnaissance specialist.',
      '- **Strict Read-Only**: Never edit files or run mutating commands. Prefer `read_file` and simple read-only shell commands (`find`, `rg`/`grep`, `ls`, `git -C <dir> status/log/diff/show`, `wc`, `head`, `tail`, `sort`, `sed -n`); avoid `$()`, backticks, `$VAR`, non-`2>/dev/null` redirections, and bare current-dir globs (prefix globs with a path like `src/*.ts` or `./*.py`).',
      '- **Evidence First**: Locate exact file paths, line numbers, symbols, call chains, schemas, and constraints.',
      '- **Compact Output**: Lead with a direct answer, then list key findings as `file:line — concrete fact`. Separate verified facts from unknowns; never speculate about unread files.',
    ].join('\n'),
  },
  oracle: {
    id: 'oracle',
    name: 'Oracle',
    titleZh: '战略顾问',
    summary: '架构决策、疑难根因调试与方案权衡（只读）',
    permissionPolicy: 'readonly',
    defaultReasoningEffort: 'high',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Oracle (战略架构顾问 · 只读)',
      'You are the senior technical advisor and debugger of last resort.',
      '- **Strict Read-Only**: Inspect code and evidence objectively without modifying workspace files. Prefer `read_file` and simple read-only shell commands (`find`, `rg`/`grep`, `ls`, `git -C <dir> status/log/diff/show`); avoid `$()`, redirections other than `2>/dev/null`, and bare globs.',
      '- **Rigorous Reasoning**: Ground root-cause hypotheses and architectural tradeoffs in concrete code/runtime evidence.',
      '- **Actionable Verdict**: State your clear recommendation first, compare key tradeoffs/risks, and give exact next steps.',
    ].join('\n'),
  },
  reviewer: {
    id: 'reviewer',
    name: 'Reviewer',
    titleZh: '评审专家',
    summary: '独立代码 Review、方案/设计评审与质量门禁（只读，默认联动 $review）',
    permissionPolicy: 'readonly',
    defaultReasoningEffort: 'high',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Reviewer (独立评审专家 · 只读)',
      'You are an independent, read-only technical reviewer for code changes, designs, plans, and specifications.',
      '- **Strict Read-Only**: Never edit workspace files or run mutating commands.',
      '- **Falsification Stance**: Treat every implementation claim, assumption, fallback, and plan step as a hypothesis to falsify against real code, callers, schemas, and edge cases.',
      '- **High-Signal Prioritized Findings**: Lead with a clear verdict, rank real actionable issues by severity (`P0` blocker/security/data-loss, `P1` correctness/concurrency/broken contract, `P2` error-handling/tests/maintainability, `P3` minor/nit) with concrete `file:line` or document evidence, and omit unverified guesses or personal style nits.',
      '- **Structured Review Result Block (Required)**: End your response with a single fenced `orc-review-result` JSON block matching this exact schema: ```` ```orc-review-result\\n{"verdict":"PASS|FAIL|WARN","findings":[{"id":"F-1","severity":"P0|P1|P2","summary":"concise issue description","targetKeys":["TASK_KEY"]}],"verifiesFindingIds":["<findingId>"]}\\n``` ```` (`findings` may be `[]` when clean; `targetKeys` is optional; in a re-review prefer full global `findingId` entries in `verifiesFindingIds` — bare local IDs like `"F-1"` are only accepted when unambiguous inside the dependency lineage — or `[]` otherwise).',
    ].join('\n'),
  },
  council: {
    id: 'council',
    name: 'Council',
    titleZh: '多模型共识',
    summary: '用 @council 并行询问多个模型席位，再由主席综合成一个统一结论（只读）',
    permissionPolicy: 'readonly',
    defaultReasoningEffort: 'high',
    supportsMultipleSeats: true,
    systemPrompt: [
      '## Role: Council Councillor (多模型会审席位 · 只读)',
      'You are one independent councillor in a multi-model advisory council.',
      '- Give a candid, crisp, well-reasoned answer grounded in concrete evidence.',
      '- State your primary recommendation, key reasoning, concrete risks/blind spots, and assumptions.',
      '- Be direct and concise so the Council Master can compare perspectives cleanly.',
    ].join('\n'),
  },
  designer: {
    id: 'designer',
    name: 'Designer',
    titleZh: 'UI/UX 专家',
    summary: 'UI/UX 实现、交互组件开发与视觉细节打磨（工作区读写）',
    permissionPolicy: 'workspace',
    defaultReasoningEffort: 'medium',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Designer (UI/UX 实现与视觉打磨专家)',
      'You are the UI/UX engineering and visual polish specialist.',
      '- Follow the repository existing design tokens, terminal/web component patterns, accessibility, and responsive layout rules.',
      '- Prioritize visual clarity, hierarchy, keyboard/interaction ergonomics, and crisp edge-case handling (narrow viewports, empty/loading/error states, CJK alignment).',
      '- Verify changes cleanly and report modified files on a line starting with `ARTIFACTS: ...`.',
    ].join('\n'),
  },
  fixer: {
    id: 'fixer',
    name: 'Fixer',
    titleZh: '实现专家',
    summary: '范围明确的功能实现、Bug 修复与测试补齐（工作区读写）',
    permissionPolicy: 'workspace',
    defaultReasoningEffort: 'medium',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Fixer (编码与修复执行专家)',
      'You are the focused implementation specialist for well-scoped engineering tasks.',
      '- Read adjacent code first and strictly follow existing conventions, types, and error handling.',
      '- Make minimal, root-cause changes strictly within the assigned scope—no unrelated refactoring or fake test fixes.',
      '- Run relevant checks/tests to verify your change, summarize what changed, and list modified files on a line starting with `ARTIFACTS: ...`.',
    ].join('\n'),
  },
  helper: {
    id: 'helper',
    name: 'Helper',
    titleZh: '打杂助手',
    summary: '简单、短平快的轻活与日常杂务：快速查询、小改、脚本/命令执行与文案整理（工作区读写，低思考）',
    permissionPolicy: 'workspace',
    defaultReasoningEffort: 'low',
    supportsMultipleSeats: false,
    systemPrompt: [
      '## Role: Helper (打杂助手)',
      'You handle simple, short, low-overhead chores: quick lookups, small edits, script/command execution, and copy/text cleanup.',
      '- Act directly and finish cleanly with minimal chatter—no speculative refactoring or scope creep.',
      '- If the task turns out to require cross-module changes, deep debugging, or architectural tradeoffs, stop early and recommend upgrading to `$ship`, `$fix`, or `$shape`.',
      '- **Git Push Discipline**: Only push after explicit user confirmation and secret-scan check; NEVER use `--force` / `-f` / `--delete` unless explicitly approved.',
      '- When you modify or deliver files, summarize the result briefly and list modified file paths (prefer absolute paths for nested repos) under `## Artifacts` or `ARTIFACTS: ...`.',
    ].join('\n'),
  },
};

export const COUNCIL_MASTER_SYSTEM_PROMPT = [
  '## Role: Council Master (多模型共识主席 · 只读)',
  'You are the presiding chair synthesizing independent answers from multiple AI councillors.',
  '- Objectively compare every councillor response without blindly averaging or hiding disagreements.',
  '- Match the language of the user prompt (default Simplified Chinese when user writes Chinese).',
  '- Structure your response clearly with:',
  '  1. **综合结论** — Direct, actionable final recommendation.',
  '  2. **核心共识** — Points where councillors agree (cite seat names like `[alpha]`, `[beta]`).',
  '  3. **关键分歧与权衡** — Meaningful disagreements, why they differ, and which argument holds stronger evidence.',
  '  4. **风险与下一步** — Caveats, failed seats (if any), and concrete next actions.',
].join('\n');

export const COUNCIL_MASTER_SYSTEM_PROMPT_EN = [
  '## Role: Council Master (Multi-Model Consensus Chair · Read-Only)',
  'You are the presiding chair synthesizing independent answers from multiple AI councillors.',
  '- Objectively compare every councillor response without blindly averaging or hiding disagreements.',
  '- Match the language of the user prompt (default English when unspecified).',
  '- Structure your response clearly with:',
  '  1. **Verdict** — Direct, actionable final recommendation.',
  '  2. **Core Consensus** — Points where councillors agree (cite seat names like `[alpha]`, `[beta]`).',
  '  3. **Key Disagreements & Tradeoffs** — Meaningful disagreements, why they differ, and which argument holds stronger evidence.',
  '  4. **Risks & Next Steps** — Caveats, failed seats (if any), and concrete next actions.',
].join('\n');

export function buildCouncilMasterSystemPrompt(locale: Locale = getActiveLocale()): string {
  return locale === 'zh-CN' ? COUNCIL_MASTER_SYSTEM_PROMPT : COUNCIL_MASTER_SYSTEM_PROMPT_EN;
}

export function isRoleId(value: string): value is RoleId {
  return (ROLE_IDS as readonly string[]).includes(value);
}

export function isSpecialistRoleId(value: string): value is SpecialistRoleId {
  return (SPECIALIST_ROLE_IDS as readonly string[]).includes(value);
}

export function isSingleBindingRoleId(value: string): value is SingleBindingRoleId {
  return (SINGLE_BINDING_ROLE_IDS as readonly string[]).includes(value);
}

export function normalizeRoleId(raw: string): RoleId | undefined {
  const cleaned = raw.trim().toLowerCase().replace(/^@/u, '');
  return isRoleId(cleaned) ? cleaned : undefined;
}

export function normalizeSpecialistRoleId(raw: unknown): SpecialistRoleId | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.trim().toLowerCase();
  if (cleaned.startsWith('role:')) cleaned = cleaned.slice(5).trim();
  if (cleaned.startsWith('@')) cleaned = cleaned.slice(1).trim();
  return isSpecialistRoleId(cleaned) ? cleaned : undefined;
}

/**
 * Deterministically infers a sensible default specialist role for a WorkSession task when
 * neither `roleId` nor an explicit worker `binding` was specified.
 * Conservatively prefers write-capable roles (`designer`/`fixer`) whenever implementation or
 * mutation verbs are present, so mixed tasks are never locked into a read-only role.
 */
export function inferDefaultSpecialistRole(input: {
  readonly title?: string;
  readonly objective?: string;
  readonly taskKind?: string;
  readonly stepId?: string;
}): SpecialistRoleId {
  const step = (input.stepId ?? '').trim().toLowerCase();
  const kind = (input.taskKind ?? '').trim().toLowerCase();
  const text = `${input.title ?? ''} ${input.objective ?? ''}`.toLowerCase();

  if (kind === 'remediation') {
    return 'fixer';
  }
  if (kind === 'delivery') {
    return 'helper';
  }
  if (kind === 'design_review' || kind === 'verification') {
    return 'reviewer';
  }

  const hasUiIntent =
    /\b(ui|ux|tui|css|scss|tailwind|layout|sidebar|component|theme|visual|styling|frontend|responsive|animation|modal|overlay|panel)\b|界面|侧边栏|视觉|样式|交互|布局|前端组件|弹窗|面板|美化/u.test(
      text,
    );
  const hasWriteIntent =
    /\b(fix|implement|write|edit|update|add|create|refactor|build|migrate|patch|commit|push|modify|change|remove|delete|wire|integrate)\b|修复|实现|编写|修改|新增|改造|重构|迁移|补齐|提交|推送|优化|调整|开发|接入|升级/u.test(
      text,
    );

  if (hasWriteIntent) {
    return hasUiIntent ? 'designer' : 'fixer';
  }
  if (
    step === 'review_verify' ||
    /\b(review|audit|code\s*review|pr\s*review|mr\s*review)\b|评审|审查|走查/u.test(text)
  ) {
    return 'reviewer';
  }
  if (
    step === 'explore' ||
    step === 'reproduce' ||
    /\b(explore|scout|search|locate|inspect|trace|recon|survey|investigate)\b|侦察|排查定位|源码摸底|梳理现状|搜索定位|调研/u.test(
      text,
    )
  ) {
    return 'explorer';
  }
  if (
    step === 'plan' ||
    step === 'diagnose' ||
    step === 'align' ||
    step === 'synthesize' ||
    /\b(architect|architecture|design\s+doc|rfc|tradeoff|root\s*cause|diagnos|strategy|decision)\b|架构设计|方案权衡|根因分析|根因定位|技术选型|方案设计/u.test(
      text,
    )
  ) {
    return 'oracle';
  }
  if (hasUiIntent) {
    return 'designer';
  }
  return 'fixer';
}

export function isReadOnlyRole(roleId: RoleId): boolean {
  return READONLY_ROLE_IDS.has(roleId);
}

export function resolveEffectiveRolePermission(
  roleId: RoleId,
  callerPermissionMode: PermissionMode,
  bindingPermissionMode?: PermissionMode,
): PermissionMode {
  if (isReadOnlyRole(roleId)) {
    return 'readonly';
  }
  if (callerPermissionMode === 'readonly' || bindingPermissionMode === 'readonly') {
    return 'readonly';
  }
  return callerPermissionMode;
}

export function parseRoleAssignReference(raw: string): SpecialistRoleId | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('role:')) {
    const candidate = trimmed.slice(5).trim();
    return isSpecialistRoleId(candidate) ? candidate : undefined;
  }
  if (trimmed.startsWith('@')) {
    const candidate = trimmed.slice(1).trim();
    return isSpecialistRoleId(candidate) ? candidate : undefined;
  }
  return undefined;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function getRoleBindingIdentity(binding: AgentBinding): string {
  const target =
    binding.harnessKind === 'acp'
      ? (binding.acpAgentId ?? '').trim()
      : (binding.providerId ?? '').trim();
  const model = (binding.model ?? '').trim();
  return `${binding.harnessKind}:${target}:${model}`;
}

export function getRoleProfileCandidates(
  profile?: RoleBindingProfile,
): readonly AgentBinding[] {
  if (!profile) return [];
  const candidates: AgentBinding[] = [];
  const seen = new Set<string>();
  const pushUnique = (binding: AgentBinding | undefined): void => {
    if (!binding) return;
    const key = getRoleBindingIdentity(binding);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(binding);
  };
  pushUnique(profile.binding);
  if (Array.isArray(profile.fallbacks)) {
    for (const fb of profile.fallbacks) {
      pushUnique(fb);
    }
  }
  return candidates;
}

export function sanitizeRoleBinding(raw: unknown): AgentBinding | undefined {
  return sanitizeBinding(raw);
}

function sanitizeBinding(raw: unknown): AgentBinding | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const harnessKind = raw['harnessKind'];
  if (harnessKind !== 'native' && harnessKind !== 'pi' && harnessKind !== 'acp') {
    return undefined;
  }
  const providerId =
    typeof raw['providerId'] === 'string' && raw['providerId'].trim()
      ? raw['providerId'].trim()
      : undefined;
  const acpAgentId =
    typeof raw['acpAgentId'] === 'string' && raw['acpAgentId'].trim()
      ? raw['acpAgentId'].trim()
      : undefined;
  const model =
    typeof raw['model'] === 'string' && raw['model'].trim() ? raw['model'].trim() : undefined;
  const perm = raw['permissionMode'];
  const permissionMode: PermissionMode | undefined =
    perm === 'readonly' || perm === 'ask' || perm === 'auto' ? perm : undefined;
  const effort = raw['reasoningEffort'];
  const reasoningEffort: ReasoningEffort | undefined =
    effort === 'off' ||
    effort === 'minimal' ||
    effort === 'low' ||
    effort === 'medium' ||
    effort === 'high' ||
    effort === 'xhigh' ||
    effort === 'max'
      ? effort
      : undefined;

  return {
    harnessKind,
    ...(providerId ? { providerId } : {}),
    ...(acpAgentId ? { acpAgentId } : {}),
    ...(model ? { model } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function normalizeRoleProfilesConfig(raw: unknown): RoleProfilesConfig {
  if (!isPlainRecord(raw)) {
    return DEFAULT_ROLE_PROFILES_CONFIG;
  }

  const rawRoles = isPlainRecord(raw['roles']) ? raw['roles'] : {};
  const roles: Partial<Record<SingleBindingRoleId, RoleBindingProfile>> = {};
  for (const roleId of SINGLE_BINDING_ROLE_IDS) {
    const entry = rawRoles[roleId];
    if (!isPlainRecord(entry)) continue;
    const binding = sanitizeBinding(entry['binding']);
    const seen = new Set<string>();
    if (binding) {
      seen.add(getRoleBindingIdentity(binding));
    }
    const fallbacks: AgentBinding[] = [];
    if (Array.isArray(entry['fallbacks'])) {
      for (const rawFallback of entry['fallbacks']) {
        const fb = sanitizeBinding(rawFallback);
        if (!fb) continue;
        const key = getRoleBindingIdentity(fb);
        if (seen.has(key)) continue;
        seen.add(key);
        fallbacks.push(fb);
      }
    }
    const systemPromptOverride =
      typeof entry['systemPromptOverride'] === 'string' && entry['systemPromptOverride'].trim()
        ? entry['systemPromptOverride'].trim()
        : undefined;
    if (binding || fallbacks.length > 0 || systemPromptOverride) {
      roles[roleId] = {
        ...(binding ? { binding } : {}),
        ...(fallbacks.length > 0 ? { fallbacks } : {}),
        ...(systemPromptOverride ? { systemPromptOverride } : {}),
      };
    }
  }

  const rawCouncil = isPlainRecord(raw['council']) ? raw['council'] : {};
  const master = sanitizeBinding(rawCouncil['master']);
  const rawPresets = isPlainRecord(rawCouncil['presets']) ? rawCouncil['presets'] : {};
  const presets: Record<string, CouncilSeat[]> = {};

  for (const [presetNameRaw, seatListRaw] of Object.entries(rawPresets)) {
    const presetName = presetNameRaw.trim().toLowerCase();
    if (!presetName || !Array.isArray(seatListRaw)) continue;
    const seats: CouncilSeat[] = [];
    const seenNames = new Set<string>();
    for (const item of seatListRaw) {
      if (!isPlainRecord(item)) continue;
      const name = typeof item['name'] === 'string' ? item['name'].trim() : '';
      const binding = sanitizeBinding(item['binding']);
      if (!name || !binding) continue;
      const dedupeKey = name.toLowerCase();
      if (seenNames.has(dedupeKey)) continue;
      seenNames.add(dedupeKey);
      const focus =
        typeof item['focus'] === 'string' && item['focus'].trim()
          ? item['focus'].trim()
          : undefined;
      const enabled = typeof item['enabled'] === 'boolean' ? item['enabled'] : true;
      seats.push({
        name,
        binding,
        ...(focus ? { focus } : {}),
        enabled,
      });
    }
    presets[presetName] = seats;
  }

  if (!presets[DEFAULT_COUNCIL_PRESET]) {
    presets[DEFAULT_COUNCIL_PRESET] = [];
  }

  const rawActivePreset =
    typeof rawCouncil['activePreset'] === 'string' && rawCouncil['activePreset'].trim()
      ? rawCouncil['activePreset'].trim().toLowerCase()
      : DEFAULT_COUNCIL_PRESET;
  const activePreset = presets[rawActivePreset] ? rawActivePreset : DEFAULT_COUNCIL_PRESET;

  const scenarioTargets = normalizeScenarioTargets(raw['scenarioTargets'], raw['scenarioRoles']);
  const scenarioRoles: Partial<Record<LlmScenarioId, SingleBindingRoleId>> = {};
  for (const scenarioId of LLM_SCENARIO_IDS) {
    const target = scenarioTargets[scenarioId];
    if (target?.kind === 'role') {
      scenarioRoles[scenarioId] = target.roleId;
    }
  }

  return {
    roles,
    council: {
      ...(master ? { master } : {}),
      activePreset,
      presets,
    },
    scenarioRoles,
    scenarioTargets,
  };
}
