import { isValidGithubRepoSlug } from '../adapters/github/github-issue-client.js';
import type { WriteIntentStatus } from './capability-writes.js';
import type { KnowledgeSourceConfig } from './knowledge.js';
import { formatKnowledgeKeySource, resolveEffectiveKnowledgeSpace } from './knowledge.js';

export const POST_COMPLETION_ACTIONS = [
  'unified',
  'wrap',
  'memory',
  'better',
  'skill',
  'orc',
] as const;
export type PostCompletionActionKind = (typeof POST_COMPLETION_ACTIONS)[number];

export const DEFAULT_POST_COMPLETION_ISSUE_REPO = 'sunzhenkai/orc';

export interface PostCompletionHookConfig {
  /** Optional local skill name installed on the user's machine (never hardcoded in orc). */
  readonly skillName?: string;
  /** Optional extra user instructions stored only in local ~/.orc/orc.db. */
  readonly extraInstructions?: string;
}

export interface PostCompletionConfig {
  /** When true (default), completed (`done`) WorkSession handoffs show the optional unified wrap shortcut. */
  readonly showDoneQuickActions: boolean;
  /**
   * Target GitHub repository (`owner/repo`) for orc improvement issues.
   * Defaults to `'sunzhenkai/orc'`; set to `null` to disable remote GitHub submission and persist locally only.
   */
  readonly issueRepo?: string | null;
  /** Optional per-action local overrides/extensions kept strictly in user-local settings. */
  readonly hooks: Readonly<Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>>>;
}

export interface PostCompletionConfigPatch {
  readonly showDoneQuickActions?: boolean;
  readonly issueRepo?: string | null;
  readonly hook?: {
    readonly action: PostCompletionActionKind;
    readonly skillName?: string | null;
    readonly extraInstructions?: string | null;
  };
}

export const DEFAULT_POST_COMPLETION_CONFIG: PostCompletionConfig = {
  showDoneQuickActions: true,
  issueRepo: DEFAULT_POST_COMPLETION_ISSUE_REPO,
  hooks: {},
};

export interface PostCompletionActionSpec {
  readonly kind: PostCompletionActionKind;
  readonly command: string;
  readonly aliases: readonly string[];
  readonly keyHint: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
}

export const POST_COMPLETION_ACTION_SPECS: Readonly<
  Record<PostCompletionActionKind, PostCompletionActionSpec>
> = {
  unified: {
    kind: 'unified',
    command: 'wrap',
    aliases: ['all-in-one', 'u'],
    keyHint: 'w',
    labelZh: '统一收尾',
    labelEn: 'Unified Wrap-up',
    descriptionZh: '一键三合一收尾：知识总结 + Skill 优化 + orc 优化（GitHub 提 Issue）',
    descriptionEn:
      'All-in-one 2-round closeout: Knowledge Distillation + Skill Optimization + orc Improvement (GitHub Issue)',
  },
  wrap: {
    kind: 'wrap',
    command: 'wrap check',
    aliases: ['check', 'ship-check', 'signoff'],
    keyHint: 'c',
    labelZh: '收尾核验',
    labelEn: 'Wrap Check',
    descriptionZh: '两轮收工核验：完成度、验收时效、Git/worktree 交付、现场清理与放手结论',
    descriptionEn:
      'Two-round closeout audit: completeness, verification freshness, Git/worktree delivery, cleanup & sign-off',
  },
  memory: {
    kind: 'memory',
    command: 'wrap memory',
    aliases: ['mem', 'kb', 'distill', 'save', 'k'],
    keyHint: 's',
    labelZh: '沉淀知识',
    labelEn: 'Distill Memory',
    descriptionZh: '两轮知识沉淀：提炼踩坑、套路、决策与纠偏，查重后写入本地 wrapup 及已接知识库',
    descriptionEn:
      'Two-round knowledge distillation: extract pitfalls, patterns, decisions & corrections into wrapup & configured KB',
  },
  better: {
    kind: 'better',
    command: 'wrap better',
    aliases: ['retro', 'improve'],
    keyHint: 'b',
    labelZh: '复盘提效',
    labelEn: 'Retro & Improve',
    descriptionZh: '两轮复盘提效：四维摩擦根因诊断 + L1–L6 杠杆 ROI 改进方案与下次验效标准',
    descriptionEn:
      'Two-round compound retro: 4-dimension friction diagnosis + L1–L6 leverage ladder & verification criteria',
  },
  skill: {
    kind: 'skill',
    command: 'wrap skill',
    aliases: ['skills', 'rules', 'agents'],
    keyHint: 'l',
    labelZh: 'Skill 优化',
    labelEn: 'Skill Optimization',
    descriptionZh: '聚焦本轮用到的 Skill / AGENTS.md / 规则摩擦与盲点，输出可执行小改与 follow-up',
    descriptionEn:
      'Review Skill / AGENTS.md / rule friction hit in this session and propose targeted fixes or follow-ups',
  },
  orc: {
    kind: 'orc',
    command: 'wrap orc',
    aliases: ['issue', 'issues', 'github', 'gh'],
    keyHint: 'o',
    labelZh: 'orc 优化',
    labelEn: 'orc Improvement',
    descriptionZh: '汇总本会话 orc 报错、决策回退与路由/门禁摩擦，脱敏查重后提 GitHub Issue（离线降级本地）',
    descriptionEn:
      'Collect orc runtime errors, decision fallbacks & routing/gate friction, redact, dedupe & file GitHub Issue (with local fallback)',
  },
};

export function isPostCompletionActionKind(value: unknown): value is PostCompletionActionKind {
  return (
    typeof value === 'string' &&
    (POST_COMPLETION_ACTIONS as readonly string[]).includes(value)
  );
}

export function parsePostCompletionAction(raw: string): PostCompletionActionKind | undefined {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return undefined;
  if (isPostCompletionActionKind(cleaned)) return cleaned;
  for (const spec of Object.values(POST_COMPLETION_ACTION_SPECS)) {
    if (spec.keyHint === cleaned || spec.aliases.includes(cleaned)) {
      return spec.kind;
    }
  }
  return undefined;
}

export function parsePostCompletionActionStrict(raw: string): PostCompletionActionKind {
  const parsed = parsePostCompletionAction(raw);
  if (!parsed) {
    throw new Error(
      `Invalid post-completion action '${raw}'. Expected one of: unified (w), wrap/check (c), memory (s), better/retro (b), skill (l), orc (o).`,
    );
  }
  return parsed;
}

const COMBO_POST_COMPLETION_ALIASES: Readonly<Record<string, readonly PostCompletionActionKind[]>> = {
  mb: ['memory', 'better'],
  bm: ['memory', 'better'],
  sb: ['memory', 'better'],
  bs: ['memory', 'better'],
  'memory-better': ['memory', 'better'],
  memory_better: ['memory', 'better'],
  all: ['wrap', 'memory', 'better'],
  wmb: ['wrap', 'memory', 'better'],
  wsb: ['wrap', 'memory', 'better'],
  wm: ['wrap', 'memory'],
  ws: ['wrap', 'memory'],
  wb: ['wrap', 'better'],
  so: ['skill', 'orc'],
  'skill-orc': ['skill', 'orc'],
  skill_orc: ['skill', 'orc'],
};

export function normalizePostCompletionActions(
  input: PostCompletionActionKind | readonly PostCompletionActionKind[],
): readonly PostCompletionActionKind[] {
  const rawList = Array.isArray(input) ? input : [input];
  const seen = new Set<PostCompletionActionKind>();
  for (const item of rawList) {
    if (isPostCompletionActionKind(item)) {
      seen.add(item);
    }
  }
  const ordered = POST_COMPLETION_ACTIONS.filter((kind) => seen.has(kind));
  if (ordered.length === 0) {
    throw new Error('At least one valid post-completion action is required.');
  }
  return ordered;
}

export function parsePostCompletionActions(
  raw: string,
): readonly PostCompletionActionKind[] | undefined {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return undefined;

  const combo = COMBO_POST_COMPLETION_ALIASES[cleaned];
  if (combo) return combo;

  const single = parsePostCompletionAction(cleaned);
  if (single) return [single];

  if (!/[,+、，&]/u.test(cleaned)) {
    return undefined;
  }

  const rawSegments = cleaned.split(/\s*[,+、，&]\s*/u);
  if (rawSegments.length < 2 || rawSegments.some((s) => s.trim().length === 0)) {
    return undefined;
  }

  const collected: PostCompletionActionKind[] = [];
  for (const seg of rawSegments) {
    const trimmedSeg = seg.trim();
    const segCombo = COMBO_POST_COMPLETION_ALIASES[trimmedSeg];
    if (segCombo) {
      collected.push(...segCombo);
      continue;
    }
    // Preserve backward compatibility for combo expressions like `w,s,b` where `w` meant closeout check
    if (trimmedSeg === 'w') {
      collected.push('wrap');
      continue;
    }
    const parsed = parsePostCompletionAction(trimmedSeg);
    if (!parsed) return undefined;
    collected.push(parsed);
  }
  return normalizePostCompletionActions(collected);
}

export function formatPostCompletionActionsCommand(
  actions: PostCompletionActionKind | readonly PostCompletionActionKind[],
): string {
  const normalized = normalizePostCompletionActions(actions);
  if (normalized.length === 1) {
    return POST_COMPLETION_ACTION_SPECS[normalized[0]!].command;
  }
  return `wrap ${normalized.map((a) => (a === 'wrap' ? 'check' : a)).join('+')}`;
}

export function formatPostCompletionActionsId(
  actions: PostCompletionActionKind | readonly PostCompletionActionKind[],
): string {
  return normalizePostCompletionActions(actions).join('+');
}

export function formatPostCompletionActionsLabelZh(
  actions: PostCompletionActionKind | readonly PostCompletionActionKind[],
): string {
  return normalizePostCompletionActions(actions)
    .map((a) => POST_COMPLETION_ACTION_SPECS[a].labelZh)
    .join(' + ');
}

export function formatPostCompletionActionsLabelEn(
  actions: PostCompletionActionKind | readonly PostCompletionActionKind[],
): string {
  return normalizePostCompletionActions(actions)
    .map((a) => POST_COMPLETION_ACTION_SPECS[a].labelEn)
    .join(' + ');
}

const AUTO_WRAP_NEGATION_RE =
  /(?:(?:暂不|先不|先别|不|不用|不需要|无需|无须|不必|不要|别|跳过|略过|取消)\s*(?:自动|顺带|顺便|同时|一起|立即|马上|启动|开启|执行|运行|跑|做|触发)?\s*(?:统一)?(?:收尾|\$?wrap)|(?:no|without|skip|don'?t)\s+(?:auto[- ]?)?(?:unified\s+)?wrap|已(?:完成|做完|执行)(?:统一)?收尾)/iu;

const AUTO_WRAP_REQUEST_RE =
  /(?:(?:交付|提交|推送|合入|合并|完成|结束|收工|之后|完成后|同时|顺带|顺便|并|且|自动|立即|直接)\s*(?:并|且|后)?\s*(?:自动|顺带|顺便|同时|一起|立即|马上)?\s*(?:启动|开启|执行|运行|跑|触发|进行|做)?\s*(?:统一|自动)?收尾|(?:自动|顺带|顺便)(?:统一)?收尾|\b(?:auto[- ]?wrap|(?:deliver|push|commit|merge)\s+and\s+(?:auto[- ]?)?(?:unified\s+)?wrap|with\s+(?:auto[- ]?)?(?:unified\s+)?wrap)\b)/iu;

/**
 * Returns true when a user's delivery confirmation reply (or selected quick-action label/prompt)
 * explicitly asks to also trigger unified post-completion wrap-up after delivery completes.
 */
export function isAutoWrapRequestedFromReply(text?: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (AUTO_WRAP_NEGATION_RE.test(trimmed)) return false;
  return AUTO_WRAP_REQUEST_RE.test(trimmed);
}

function normalizeHook(raw: unknown): PostCompletionHookConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const skillName =
    typeof rec['skillName'] === 'string' && rec['skillName'].trim()
      ? rec['skillName'].trim().replace(/^\/+/u, '')
      : undefined;
  const extraInstructions =
    typeof rec['extraInstructions'] === 'string' && rec['extraInstructions'].trim()
      ? rec['extraInstructions'].trim()
      : undefined;
  if (!skillName && !extraInstructions) return undefined;
  return {
    ...(skillName ? { skillName } : {}),
    ...(extraInstructions ? { extraInstructions } : {}),
  };
}

function normalizeIssueRepo(raw: unknown): string | null {
  if (raw === null) return null;
  if (raw === undefined) return DEFAULT_POST_COMPLETION_ISSUE_REPO;
  if (typeof raw !== 'string') return DEFAULT_POST_COMPLETION_ISSUE_REPO;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:none|off|disable|disabled|-)$/iu.test(trimmed)) {
    return null;
  }
  return isValidGithubRepoSlug(trimmed) ? trimmed : DEFAULT_POST_COMPLETION_ISSUE_REPO;
}

export function normalizePostCompletionConfig(raw: unknown): PostCompletionConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_POST_COMPLETION_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  const showDoneQuickActions =
    typeof rec['showDoneQuickActions'] === 'boolean'
      ? rec['showDoneQuickActions']
      : DEFAULT_POST_COMPLETION_CONFIG.showDoneQuickActions;

  const issueRepo = normalizeIssueRepo(rec['issueRepo']);

  const hooksRaw =
    rec['hooks'] && typeof rec['hooks'] === 'object' && !Array.isArray(rec['hooks'])
      ? (rec['hooks'] as Record<string, unknown>)
      : {};
  const hooks: Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>> = {};
  for (const kind of POST_COMPLETION_ACTIONS) {
    const normalized = normalizeHook(hooksRaw[kind]);
    if (normalized) hooks[kind] = normalized;
  }

  return {
    showDoneQuickActions,
    issueRepo,
    hooks,
  };
}

export interface PostCompletionDiagnosticSummary {
  readonly runtimeErrorCount: number;
  readonly recentRuntimeErrors?: readonly string[];
  readonly decisionFallbackCount: number;
  readonly recentDecisionFallbacks?: readonly string[];
  readonly failedTaskCount: number;
  readonly failedTaskHighlights?: readonly string[];
}

export interface BuildPostCompletionPromptInput {
  readonly action?: PostCompletionActionKind;
  readonly actions?: readonly PostCompletionActionKind[];
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly sessionStatus: string;
  readonly domainSlug: string;
  readonly cwd: string;
  readonly worktreeSummary?: string;
  readonly existingWrapupSummary?: string;
  readonly knowledgeSources: readonly KnowledgeSourceConfig[];
  readonly issueRepo?: string | null;
  readonly diagnosticsSummary?: PostCompletionDiagnosticSummary;
  readonly hook?: PostCompletionHookConfig;
  readonly hooks?: Readonly<Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>>>;
  readonly userNote?: string;
}

function formatConfiguredSourcesSummary(
  sources: readonly KnowledgeSourceConfig[],
  domainSlug: string,
): string[] {
  if (sources.length === 0) {
    return [
      '- Configured external knowledge sources in this domain: (none — persist locally via `session_record_wrapup`; user can configure a KB later via `$kb add ...`).',
    ];
  }
  return [
    `- Configured knowledge sources in domain \`${domainSlug}\` (use \`kb_list_sources\` / \`kb_search\` / \`kb_read\` / \`kb_write\`):`,
    ...sources.map((s) => {
      const space = resolveEffectiveKnowledgeSpace(s, domainSlug);
      const flags = [
        s.kind,
        `visibility=${s.visibility}`,
        ...(s.readonly ? ['readonly'] : ['writable']),
        ...(space ? [`space=${space}`] : []),
        `auth=${formatKnowledgeKeySource(s)}`,
      ].join(', ');
      return `  - \`${s.id}\` (${s.name}): ${flags}`;
    }),
  ];
}

function formatIssueRepoSummaryLines(issueRepo?: string | null): string[] {
  const effectiveRepo =
    issueRepo === undefined ? DEFAULT_POST_COMPLETION_ISSUE_REPO : issueRepo;
  if (!effectiveRepo) {
    return [
      '- orc GitHub Issue Target: **disabled (`null`)** — remote GitHub submission is off; record confirmed orc issues locally via `orc_record_issue`.',
    ];
  }
  return [
    `- orc GitHub Issue Target: \`${effectiveRepo}\` (Round 1 read-only dedupe via \`orc_github_issue(action='search')\`; Round 2 submit after confirmation via \`orc_github_issue(action='create')\`, auto-fallback to \`orc_record_issue\` if \`gh\` is unavailable).`,
  ];
}

function formatDiagnosticsSummaryLines(summary?: PostCompletionDiagnosticSummary): string[] {
  if (!summary) return [];
  const lines: string[] = [
    `- Session Diagnostics Snapshot: runtime_errors=${summary.runtimeErrorCount}, decision_fallbacks=${summary.decisionFallbackCount}, failed_tasks=${summary.failedTaskCount}`,
  ];
  if (summary.recentRuntimeErrors && summary.recentRuntimeErrors.length > 0) {
    lines.push(
      `  - Recent runtime errors: ${summary.recentRuntimeErrors.slice(0, 3).join(' | ')}`,
    );
  }
  if (summary.recentDecisionFallbacks && summary.recentDecisionFallbacks.length > 0) {
    lines.push(
      `  - Recent decision fallbacks: ${summary.recentDecisionFallbacks.slice(0, 3).join(' | ')}`,
    );
  }
  if (summary.failedTaskHighlights && summary.failedTaskHighlights.length > 0) {
    lines.push(
      `  - Failed/blocked tasks: ${summary.failedTaskHighlights.slice(0, 3).join(' | ')}`,
    );
  }
  return lines;
}

function formatHookExtensionLines(
  hook?: PostCompletionHookConfig,
  scopeLabel?: string,
): string[] {
  if (!hook) return [];
  const prefix = scopeLabel ? ` (${scopeLabel})` : '';
  const lines: string[] = [];
  if (hook.skillName) {
    lines.push(
      `- **Local Skill Hook${prefix} (user-configured)**: If local skill \`/${hook.skillName}\` is installed in this environment, read and follow its workflow while still respecting the 2-round read-only confirmation gate and \`orc\` KB/wrapup tools; if unavailable, follow the built-in open-source workflow below.`,
    );
  }
  if (hook.extraInstructions) {
    lines.push(
      `- **User Local Extension Instructions${prefix}**: ${hook.extraInstructions}`,
    );
  }
  return lines;
}

function buildUnifiedWrapPrompt(
  input: BuildPostCompletionPromptInput,
  baseHeaderLines: readonly string[],
): string {
  const hookLines: string[] = [];
  const hookOrder: ReadonlyArray<readonly [PostCompletionActionKind, string]> = [
    ['unified', 'Unified'],
    ['memory', 'Knowledge / memory'],
    ['skill', 'Skill'],
    ['orc', 'orc'],
  ];
  for (const [kind, label] of hookOrder) {
    const h = input.hooks?.[kind] ?? (input.action === kind ? input.hook : undefined);
    if (h) {
      hookLines.push(...formatHookExtensionLines(h, label));
    }
  }

  return [
    ...baseHeaderLines,
    ...hookLines,
    ...formatConfiguredSourcesSummary(input.knowledgeSources, input.domainSlug),
    ...formatIssueRepoSummaryLines(input.issueRepo),
    ...formatDiagnosticsSummaryLines(input.diagnosticsSummary),
    '',
    '## Objective: Unified Post-Completion Wrap-up (Round 1 — Strictly Read-Only Full Scan)',
    'Scan the full session context and the diagnostics snapshot above **once** (DO NOT edit files, git, KBs, skills, or create GitHub issues in Round 1). Omit empty modules/dimensions and low-signal noise, then output **one single grouped confirmation card** covering up to 3 modules:',
    '',
    '### Module 1: Knowledge Distillation (`Knowledge`)',
    '- Extract high-signal, self-contained items (concrete paths, identifiers, verified root causes): pitfalls (symptom → evidence → shortest fix), reusable practices/SOPs, architecture decisions, and stale-doc corrections.',
    '- **Mandatory Dedupe (Read-Only)**: Call `session_list_wrapups` and — if any KB source is configured above — call `kb_search` BEFORE proposing entries so existing docs are updated via `patch`/`append` rather than duplicated.',
    '- Round 2 write target: `session_record_wrapup` and configured KB via `kb_write` (respect `visibility=public` redaction & domain isolation).',
    '',
    '### Module 2: Skill & Rule Optimization (`Skill`)',
    '- Inspect friction, blind spots, or stale guidance encountered in any Skill, `AGENTS.md`, or workflow rules used during this session.',
    '- Focus on **high-ROI small edits** with exact target file path + concrete diff/rule change; for complex refactors, record an actionable follow-up via `session_record_wrapup` instead of bloating Round 2.',
    '',
    '### Module 3: orc Improvement (`orc Issue → GitHub`)',
    '- Summarize concrete `orc` friction observed in this session (runtime errors, `decision` fallbacks, permission/delivery gate or routing friction — facts only, skip one-off user typos).',
    '- **Strict Redaction & Mandatory Dedupe**: Strip all secrets, tokens, keys, credentials, local home paths, and private internal hosts/IPs. If a target GitHub repo is enabled above, call `orc_github_issue(action=\'search\', query=...)` first to check existing open issues and avoid duplicates.',
    '- Draft concise issue proposal(s): **Title**, **Labels**, **Duplicate check result**, and **Redacted Body** (repro/context/expected/actual).',
    '- Round 2 write target: call `orc_github_issue(action=\'create\', ...)` ONLY after user confirmation (or fall back to `orc_record_issue` when GitHub CLI/remote repo is unavailable).',
    '',
    '### Round 1 Output Format & Single-Round Confirmation Gate',
    '- Present one compact grouped confirmation list with item IDs (`K1`, `S1`, `O1`, ...); **omit any module that has no high-signal candidates**.',
    '- If all 3 modules are empty, state that concisely and call `session_complete`.',
    '- Otherwise end Round 1 in `waiting` with these exact top-level options so the user can approve in one click:',
    '- [1] (推荐) 执行全部确认项',
    '- [2] 仅沉淀知识',
    '- [3] 按编号勾选（例如回复 K1,O1）',
    '',
    '### Round 2 (After User Confirmation)',
    '- Execute ONLY the user-approved items (never create GitHub issues or edit Skill/rule files without explicit confirmation).',
    '- Report traceable receipts (`wrapup`, `docId`/`path`, modified skill file, GitHub issue `#number`/`url` or local `issueId`), then call `session_complete`.',
  ].join('\n');
}

/**
 * Builds a self-contained, vendor-neutral, open-source 2-round post-completion prompt.
 * Defaults to the unified 3-in-1 workflow (Knowledge + Skill + orc GitHub Issue) while
 * retaining full compatibility with single and combined legacy/specialized tracks.
 */
export function buildPostCompletionPrompt(input: BuildPostCompletionPromptInput): string {
  const normalized = normalizePostCompletionActions(
    input.actions && input.actions.length > 0
      ? input.actions
      : input.action
        ? [input.action]
        : ['unified'],
  );

  if (normalized.length === 1) {
    const only = normalized[0]!;
    const spec = POST_COMPLETION_ACTION_SPECS[only];
    const resolvedHook = input.hook ?? input.hooks?.[only];
    const baseHeaderLines = [
      `[orc Post-Completion Workflow: $${spec.command} · ${input.sessionCode}]`,
      `Target WorkSession: \`${input.sessionCode}\` (${input.sessionTitle}, status=\`${input.sessionStatus}\`, domain=\`${input.domainSlug}\`, cwd=\`${input.cwd}\`)`,
      ...(input.worktreeSummary ? [`Worktree: ${input.worktreeSummary}`] : []),
      ...(input.existingWrapupSummary
        ? [`Existing local wrap-up: ${input.existingWrapupSummary}`]
        : []),
      ...(input.userNote?.trim() ? [`User focus note: ${input.userNote.trim()}`] : []),
    ];

    if (only === 'unified') {
      return buildUnifiedWrapPrompt(input, baseHeaderLines);
    }

    const headerLines = [
      ...baseHeaderLines,
      ...formatHookExtensionLines(resolvedHook),
    ];

    if (only === 'wrap') {
      return [
        ...headerLines,
        '',
        '## Objective: Delivery & Closeout Audit (Round 1 — Strictly Read-Only)',
        'Perform a thorough closeout audit of this session so nothing is left half-finished before truly signing off.',
        '',
        '### Step 1: Read-Only Audit (DO NOT modify files, git, services, or external systems yet)',
        '1. **Goal & Verification Freshness**: Re-check the original goal and every explicit requirement against actual artifacts and test outputs. Verify that tests/checks were re-run AFTER the latest file edit or merge.',
        '2. **Code & Git Delivery Loop**: Inspect every touched repository and worktree (`git status`, branch vs default branch, ahead/behind, stash, clean temporary branches/worktrees, release/deploy signals).',
        '3. **Activation & Sync Check**: Check whether local builds, installs, reloads, docs, or tracking records still need to be applied/updated.',
        '4. **Workspace Hygiene**: Identify temporary files/logs, debug flags/mocks, leftover background processes, or stale containers.',
        '5. **Open Follow-ups**: Separate in-scope gaps (must fix now) from out-of-scope follow-ups (record cleanly via `session_record_wrapup`).',
        '',
        '### Step 2: Present Concise Sign-Off Checklist & Wait for Confirmation',
        '- Group findings into: **Needs Decision** (git/remote/external/irreversible actions) and **Ready to Clean Up** (safe local reversible actions). Omit clean/empty sections.',
        '- End Round 1 in `waiting` with concrete numbered options (`- [1] (推荐) ...`, `- [2] ...`) so the user can approve via `$do` or `Ctrl+N` Inbox.',
        '- If everything is already clean, verified, delivered, and no action remains, state the final verdict directly (**彻底收工** / **Clean Sign-Off**) and call `session_complete`.',
        '- After executing confirmed items in Round 2, report per-item final status and explicit closing verdict (**彻底收工** / **本地收尾、剩外部等待** / **已暂停挂起** / **已确认中止**).',
      ].join('\n');
    }

    if (only === 'memory') {
      return [
        ...headerLines,
        ...formatConfiguredSourcesSummary(input.knowledgeSources, input.domainSlug),
        '',
        '## Objective: Knowledge & Asset Distillation (Round 1 — Strictly Read-Only)',
        'Extract high-signal, reusable knowledge from the full session context so future sessions resolve similar work faster without repeating mistakes.',
        '',
        '### Step 1: Full-Session Scan & Mandatory Deduplication (DO NOT write yet)',
        'Scan the entire conversation (early errors, disproved hypotheses, workarounds, design tradeoffs, verified facts, effective multi-step workflows, stale-doc corrections, tool/instruction friction, and necessary cross-task follow-ups):',
        '1. **Pitfalls**: symptom/error → root cause evidence → shortest 1–3 step fix & prevention rule (skip unverified guesses).',
        '2. **Practices, Decisions & Corrections**: reusable patterns/SOPs, architecture tradeoffs, or corrections where existing docs/KB pages are outdated.',
        '3. **Workflow / Tooling Friction**: concrete bugs, stale docs, or missing guardrails hit during this session.',
        '4. **Necessary Cross-Task Follow-ups**: only actionable, high-value follow-ups.',
        '- **Mandatory Dedupe**: Call `session_list_wrapups` and — if any knowledge source is configured above — call `kb_search` (semantic/hybrid/keyword) BEFORE proposing items so existing pages are updated/corrected via `patch`/`append` rather than duplicated.',
        '- **Zero-Secret & Visibility Discipline**: Never include raw API keys, tokens, passwords, private keys, or credential-bearing URLs. Respect domain isolation (`domains`/`domainSpaces`). Never propose unredacted private data for a `visibility=public` source.',
        '',
        '### Step 2: Present Risk-Grouped Distillation Plan & Wait for Confirmation',
        '- Omit empty dimensions and low-value noise. Make every candidate self-contained (concrete paths, identifiers, and absolute dates).',
        '- Split into two clear groups:',
        '  - **Routine Distillation (batch-confirmable)**: local `session_record_wrapup` + private/shared KB `create`/`patch`/`ingest`.',
        '  - **Rule Changes & Public/External Writes (per-item confirmation)**: editing repo/global instructions, skills, or writing to `visibility=public` sources.',
        '- End Round 1 in `waiting` with numbered options (`- [1] (推荐) ...`, `- [2] ...`). If nothing worth persisting exists, state that concisely and call `session_complete`.',
        '- In Round 2 (after user confirmation): execute ONLY approved writes via `session_record_wrapup` and `kb_write`, report traceable receipts (`docId` / `path` / `jobId` / `url`), then call `session_complete`.',
      ].join('\n');
    }

    if (only === 'skill') {
      return [
        ...headerLines,
        '',
        '## Objective: Skill & Rule Optimization (Round 1 — Strictly Read-Only)',
        'Review Skills, `AGENTS.md`, and workflow rules exercised during this session and identify focused, high-ROI improvements.',
        '',
        '### Step 1: Read-Only Friction & Blind-Spot Audit (DO NOT edit yet)',
        '1. Identify concrete places where a Skill, `AGENTS.md`, or prompt/rule caused detours, missed guardrails, stale instructions, or unnecessary back-and-forth.',
        '2. Separate **focused small fixes** (exact file path + minimal edit + verification signal) from **complex refactors** (record as follow-ups via `session_record_wrapup`).',
        '3. Skip one-off flukes or speculative edits without firsthand session evidence.',
        '',
        '### Step 2: Present Proposal & Wait for Confirmation',
        '- List each proposed edit with: **Target file → Friction observed → Exact small change → Scope/risk**.',
        '- End Round 1 in `waiting` with numbered options (`- [1] (推荐) ...`, `- [2] ...`). If nothing actionable exists, state that concisely and call `session_complete`.',
        '- In Round 2 (after confirmation): apply ONLY approved edits, verify cleanly, record follow-ups via `session_record_wrapup`, then call `session_complete`.',
      ].join('\n');
    }

    if (only === 'orc') {
      return [
        ...headerLines,
        ...formatIssueRepoSummaryLines(input.issueRepo),
        ...formatDiagnosticsSummaryLines(input.diagnosticsSummary),
        '',
        '## Objective: orc Improvement & GitHub Issue Triage (Round 1 — Strictly Read-Only)',
        'Collect concrete `orc` bugs, decision fallbacks, or routing/gate friction from this session and prepare redacted, deduplicated issue drafts.',
        '',
        '### Step 1: Collect Evidence, Redact & Deduplicate (DO NOT create issues yet)',
        '1. Review the diagnostics snapshot and session transcript for concrete `orc` failures, fallbacks, UX/gate/routing friction, or missing capabilities.',
        '2. **Zero-Secret & Privacy Discipline**: Strip all API keys, tokens, passwords, private keys, credential URLs, local user home paths, and private internal hosts/IPs.',
        '3. **Mandatory Dedupe**: If a target GitHub repository is enabled above, call `orc_github_issue(action=\'search\', query=...)` to check existing open issues before drafting a new one.',
        '',
        '### Step 2: Present Draft Issue(s) & Wait for Confirmation',
        '- For each candidate issue, show: **Title**, **Labels**, **Existing-issue dedupe result**, and **Redacted Body**.',
        '- End Round 1 in `waiting` with numbered options (`- [1] (推荐) 提交 GitHub Issue（离线自动降级本地）`, `- [2] 仅记录本地 issue`). If no actionable `orc` issue exists, state that concisely and call `session_complete`.',
        '- In Round 2 (after confirmation): submit approved issues via `orc_github_issue(action=\'create\', ...)` (or `orc_record_issue` if disabled/unavailable), report traceable `#number`/`url` or local `issueId`, then call `session_complete`.',
      ].join('\n');
    }

    return [
      ...headerLines,
      ...formatConfiguredSourcesSummary(input.knowledgeSources, input.domainSlug),
      '',
      '## Objective: Compound Friction Retro & Process Improvement (Round 1 — Strictly Read-Only)',
      'Turn concrete friction observed in this session into durable, verifiable improvements for future work.',
      '',
      '### Step 1: Firsthand Evidence & 4-Dimension Friction Diagnosis (DO NOT edit yet)',
      'Gather real facts from this session (turns, retries, errors, tool failures, detours, rework — separate facts, hypotheses, and unknowns) and diagnose structural root causes across 4 dimensions (omit empty dimensions):',
      '1. **Faster**: navigation detours, slow feedback loops, repeated manual steps, blockers.',
      '2. **Fewer Pitfalls**: hidden assumptions, missing runtime checks/error diagnostics, fragile contracts.',
      '3. **Less Rework**: ambiguous boundaries, late alignment, missed requirements.',
      '4. **Lower Burden**: low-value ceremony, bloated instructions, premature abstraction.',
      '',
      '### Step 2: Select Leverage Level (L1–L6) & Prune by ROI',
      'Match each root cause to the lowest-maintenance, highest-reliability layer (prefer L1/L2 mechanical fixes over adding prompt prose):',
      '- **L1 Eliminate & Simplify**: remove redundant steps or combine probes.',
      '- **L2 Mechanical Guardrails & Automation**: tests, lint rules, scripts, clearer error messages.',
      '- **L3 Reusable Workflow / Pattern**: dedicated template, skill, or pattern doc (only with clear reuse).',
      '- **L4 Repo Instructions (`AGENTS.md`)**: only when most tasks hit it and L2 cannot enforce it.',
      '- **L5 On-Demand Knowledge Base**: infrequent high-cost pitfalls/quirks (via configured KB or `session_record_wrapup`).',
      '- **L6 Restraint Gate (Do Not Codify)**: one-off fluke or negative ROI — note why and stop.',
      '',
      '### Step 3: Present Actionable Proposal & Wait for Confirmation',
      '- For each proposed improvement state: **What to change (exact file/command/mechanism) → Layer (L1–L5) → Friction removed → Scope/risk → Next-time verification signal**.',
      '- End Round 1 in `waiting` with numbered options (`- [1] (推荐) ...`, `- [2] ...`) so the user can pick which items to apply (or choose plan-only).',
      '- In Round 2 (after confirmation): apply ONLY approved items, run verification checks, persist summary/follow-ups via `session_record_wrapup` (and `kb_write` for confirmed L5 entries), report the next-time verification signal for each applied change, then call `session_complete`.',
    ].join('\n');
  }

  // Combined multi-action 2-round workflow
  const combinedCommand = formatPostCompletionActionsCommand(normalized);
  const combinedLabelEn = formatPostCompletionActionsLabelEn(normalized);
  const hookLines: string[] = [];
  for (const act of normalized) {
    const actHook = input.hooks?.[act] ?? (input.action === act ? input.hook : undefined);
    if (actHook) {
      hookLines.push(
        ...formatHookExtensionLines(actHook, `$${POST_COMPLETION_ACTION_SPECS[act].command}`),
      );
    }
  }

  const headerLines = [
    `[orc Post-Completion Workflow: $${combinedCommand} · ${input.sessionCode}]`,
    `Target WorkSession: \`${input.sessionCode}\` (${input.sessionTitle}, status=\`${input.sessionStatus}\`, domain=\`${input.domainSlug}\`, cwd=\`${input.cwd}\`)`,
    `Combined Tracks: ${normalized.map((a) => `\`$${POST_COMPLETION_ACTION_SPECS[a].command}\` (${POST_COMPLETION_ACTION_SPECS[a].labelZh})`).join(' + ')}`,
    ...(input.worktreeSummary ? [`Worktree: ${input.worktreeSummary}`] : []),
    ...(input.existingWrapupSummary
      ? [`Existing local wrap-up: ${input.existingWrapupSummary}`]
      : []),
    ...(input.userNote?.trim() ? [`User focus note: ${input.userNote.trim()}`] : []),
    ...hookLines,
  ];

  const hasUnified = normalized.includes('unified');
  const hasWrap = normalized.includes('wrap');
  const hasMemory = hasUnified || normalized.includes('memory');
  const hasBetter = normalized.includes('better');
  const hasSkill = hasUnified || normalized.includes('skill');
  const hasOrc = hasUnified || normalized.includes('orc');

  const trackSections: string[] = [];
  let trackNo = 1;

  if (hasWrap) {
    trackSections.push(
      `### Track ${trackNo++}: Delivery & Closeout Audit (\`$wrap check\`)`,
      '1. **Goal & Verification Freshness**: Re-check the original goal and explicit requirements against actual artifacts and test outputs run AFTER the latest edit/merge.',
      '2. **Code & Git Delivery Loop**: Inspect every touched repository and worktree (`git status`, branch vs default branch, ahead/behind, stash, temporary branches/worktrees, release/deploy signals).',
      '3. **Activation, Hygiene & Open Follow-ups**: Check local build/install/reload sync, temp files/leftover processes, and separate in-scope gaps from out-of-scope follow-ups.',
      '',
    );
  }

  if (hasMemory) {
    trackSections.push(
      `### Track ${trackNo++}: Knowledge & Asset Distillation (\`$wrap memory\`)`,
      'Extract high-signal, self-contained knowledge (concrete paths, identifiers, absolute dates) from the full session context:',
      '1. **Pitfalls**: symptom/error → root cause evidence → shortest 1–3 step fix & prevention rule (skip unverified guesses).',
      '2. **Practices, Decisions & Corrections**: reusable patterns/SOPs, architecture tradeoffs, or updates where existing docs/KB pages are stale.',
      '3. **Necessary Cross-Task Follow-ups**: only actionable, high-value follow-ups.',
      '',
    );
  }

  if (hasSkill) {
    trackSections.push(
      `### Track ${trackNo++}: Skill & Rule Optimization (\`$wrap skill\`)`,
      '1. Review friction or blind spots in Skills / `AGENTS.md` / workflow rules used in this session.',
      '2. Propose focused small edits with exact file path and change; log larger refactors as follow-ups via `session_record_wrapup`.',
      '',
    );
  }

  if (hasOrc) {
    trackSections.push(
      `### Track ${trackNo++}: orc Improvement & GitHub Issue (\`$wrap orc\`)`,
      '1. Summarize concrete `orc` errors, decision fallbacks, or routing/gate friction from the session and diagnostics snapshot.',
      '2. Strictly redact secrets/internal hosts, call `orc_github_issue(action=\'search\')` to deduplicate open issues, and draft issue(s) for confirmation (Round 2 uses `orc_github_issue(action=\'create\')`, falling back to `orc_record_issue`).',
      '',
    );
  }

  if (hasBetter) {
    trackSections.push(
      `### Track ${trackNo++}: Compound Friction Retro & Process Improvement (\`$wrap better\`)`,
      '1. **Firsthand 4-Dimension Friction Diagnosis** (separate facts, hypotheses, and unknowns; omit empty dimensions): **Faster** (detours/slow loops/manual repetition), **Fewer Pitfalls** (hidden assumptions/weak diagnostics), **Less Rework** (late alignment/ambiguous boundaries), **Lower Burden** (ceremony/bloat).',
      '2. **Leverage Level (L1–L6) & ROI Pruning** (prefer L1/L2 mechanical fixes over adding prompt prose): **L1 Eliminate & Simplify** · **L2 Mechanical Guardrails & Automation** (tests/lint/scripts/errors) · **L3 Reusable Workflow/Pattern** · **L4 Repo Instructions (`AGENTS.md`)** · **L5 On-Demand Knowledge Base** · **L6 Restraint Gate (Do Not Codify)**.',
      '3. For each proposed improvement state: **What to change (exact file/command/mechanism) → Layer (L1–L5) → Friction removed → Scope/risk → Next-time verification signal**.',
      '',
    );
  }

  const dedupeNote =
    hasMemory && hasBetter
      ? [
          '- **Cross-Track Deduplication (`memory` + `better`)**: Do NOT propose the same finding twice. Route durable pitfalls, practices, decisions, and L5 on-demand knowledge entries into the **Knowledge Distillation** track (`session_record_wrapup` / `kb_write`), and keep the **Retro & Improve** track focused on structural L1–L4 changes (code, tests, scripts, workflows, repo instructions).',
        ]
      : [];

  const round2Notes: string[] = [
    '- In Round 2 (after user confirmation): execute ONLY approved items across the included tracks.',
  ];
  if (hasBetter || hasSkill) {
    round2Notes.push(
      '  - Apply approved structural/skill improvements, run verification checks, and report traceable edits/verification signals.',
    );
  }
  if (hasMemory || hasBetter) {
    round2Notes.push(
      '  - Persist approved knowledge/wrap-up entries via `session_record_wrapup` and `kb_write` and report traceable receipts (`docId` / `path` / `jobId` / `url`).',
    );
  }
  if (hasOrc) {
    round2Notes.push(
      '  - Submit approved `orc` issues via `orc_github_issue(action=\'create\')` (or `orc_record_issue` fallback) and report `#number`/`url` or local `issueId`.',
    );
  }
  if (hasWrap) {
    round2Notes.push(
      '  - Report per-item closeout status and explicit closing verdict (**彻底收工** / **本地收尾、剩外部等待** / **已暂停挂起** / **已确认中止**).',
    );
  }
  round2Notes.push('  - Finish cleanly by calling `session_complete`.');

  return [
    ...headerLines,
    ...(hasMemory || hasBetter
      ? formatConfiguredSourcesSummary(input.knowledgeSources, input.domainSlug)
      : []),
    ...(hasOrc ? formatIssueRepoSummaryLines(input.issueRepo) : []),
    ...(hasOrc ? formatDiagnosticsSummaryLines(input.diagnosticsSummary) : []),
    '',
    `## Objective: Combined Post-Completion Workflow (${combinedLabelEn}) (Round 1 — Strictly Read-Only)`,
    'Run all requested post-completion tracks in a **single shared read-only pass** so context is scanned once, findings are deduplicated across tracks, and the user can approve everything in one confirmation round.',
    '',
    '### Shared Ground Rules (DO NOT modify files, git, services, or external systems in Round 1)',
    '- **Single-Pass Scan & Mandatory Dedupe**: Scan the full session context once. Call `session_list_wrapups` and — if any knowledge source is configured above — call `kb_search` (semantic/hybrid/keyword) BEFORE proposing items so existing pages are updated/corrected via `patch`/`append` rather than duplicated.',
    ...dedupeNote,
    '- **Zero-Secret & Visibility Discipline**: Never include raw API keys, tokens, passwords, private keys, or credential-bearing URLs. Respect domain isolation (`domains`/`domainSpaces`). Never propose unredacted private data for a `visibility=public` source.',
    '',
    ...trackSections,
    '### Final Step of Round 1: Present Unified Risk-Grouped Plan & Wait for Confirmation',
    '- Omit empty tracks/dimensions and low-value noise. Group proposals clearly by track and risk:',
    '  - **Routine / Batch-Confirmable**: local `session_record_wrapup`, private/shared KB `create`/`patch`/`ingest`, safe local reversible cleanup.',
    '  - **Needs Explicit / Per-Item Confirmation**: code/test/script/skill/instruction edits, GitHub issue submission, git/remote/external actions, or writes to `visibility=public` sources.',
    '- End Round 1 in `waiting` with concrete numbered options (`- [1] (推荐) ...`, `- [2] ...`) so the user can approve all tracks together or pick a subset via `$do` or `Ctrl+N` Inbox.',
    '- If nothing actionable remains across all tracks, report concisely and call `session_complete`.',
    ...round2Notes,
  ].join('\n');
}

// ---- ADR 0024 Stage 3: Scoped Closeout Previews & Separate Verification / Record / Knowledge Status ----

export type CloseoutDedupeStatus =
  | 'checked'
  | 'duplicate_found'
  | 'search_failed'
  | 'not_applicable';

export interface CloseoutScopedWritePreview {
  readonly intentId?: string;
  readonly kind: 'required_record' | 'optional_knowledge';
  readonly destination: string;
  readonly redactedDelta: string;
  readonly requiredPermission: string;
  readonly dedupeStatus: CloseoutDedupeStatus;
  readonly dedupeDetail?: string;
  readonly status: WriteIntentStatus | 'not_prepared';
  readonly receipt?: string;
  readonly jobRef?: string;
  readonly error?: string;
}

export interface CloseoutVerificationSummary {
  readonly passed: boolean;
  readonly summary?: string;
  readonly checkedAt?: string;
}

export interface CloseoutRequiredRecordSummary {
  readonly requiredCount: number;
  readonly deliveredCount: number;
  readonly pendingCount: number;
  readonly unresolvedCount: number;
  readonly allReceiptsVerified: boolean;
  readonly items: readonly CloseoutScopedWritePreview[];
}

export interface CloseoutOptionalKnowledgeSummary {
  readonly totalCount: number;
  readonly publishedCount: number;
  readonly failedCount: number;
  readonly pendingCount: number;
  readonly items: readonly CloseoutScopedWritePreview[];
}

export interface CloseoutStatusReport {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly domainSlug: string;
  readonly verification: CloseoutVerificationSummary;
  readonly requiredRecords: CloseoutRequiredRecordSummary;
  readonly optionalKnowledge: CloseoutOptionalKnowledgeSummary;
  readonly closeoutState: 'ready' | 'pending';
  readonly pendingReasons: readonly string[];
}

/**
 * Evaluates ADR 0024 Stage 3 closeout readiness keeping verification, required record
 * delivery, and optional knowledge publication strictly separate:
 * - A required record without a verified receipt keeps closeout `pending`.
 * - A failed deduplication search leaves review `pending`.
 * - Optional knowledge publishing failures remain visible and do NOT undo verification
 *   or block closeout readiness when verification and all required records succeeded.
 */
export function evaluateCloseoutStatusReport(input: {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly domainSlug: string;
  readonly verification: CloseoutVerificationSummary;
  readonly requiredRecords: readonly CloseoutScopedWritePreview[];
  readonly optionalKnowledge: readonly CloseoutScopedWritePreview[];
  readonly dedupeSearchFailed?: boolean;
  readonly dedupeSearchError?: string;
}): CloseoutStatusReport {
  const pendingReasons: string[] = [];

  if (!input.verification.passed) {
    pendingReasons.push(
      input.verification.summary?.trim() || 'Verification has not passed yet.',
    );
  }

  let deliveredCount = 0;
  let pendingCount = 0;
  let unresolvedCount = 0;
  for (const item of input.requiredRecords) {
    const hasVerifiedReceipt = item.status === 'applied' && Boolean(item.receipt?.trim());
    if (hasVerifiedReceipt) {
      deliveredCount += 1;
    } else if (
      item.status === 'unresolved' ||
      item.status === 'conflict' ||
      item.status === 'rejected' ||
      item.status === 'cancelled'
    ) {
      unresolvedCount += 1;
    } else {
      pendingCount += 1;
    }
    if (item.dedupeStatus === 'search_failed') {
      pendingReasons.push(
        `Deduplication search failed for '${item.destination}': ${item.dedupeDetail ?? 'review remains pending'}`,
      );
    }
  }

  const allReceiptsVerified =
    input.requiredRecords.length === deliveredCount &&
    pendingCount === 0 &&
    unresolvedCount === 0;

  if (!allReceiptsVerified) {
    pendingReasons.push(
      `Required record delivery incomplete: ${deliveredCount}/${input.requiredRecords.length} receipt(s) verified (pending=${pendingCount}, unresolved=${unresolvedCount}).`,
    );
  }

  let publishedCount = 0;
  let failedCount = 0;
  let optionalPendingCount = 0;
  for (const item of input.optionalKnowledge) {
    if (item.status === 'applied') {
      publishedCount += 1;
    } else if (
      item.status === 'rejected' ||
      item.status === 'unresolved' ||
      item.status === 'conflict' ||
      item.status === 'cancelled'
    ) {
      failedCount += 1;
    } else {
      optionalPendingCount += 1;
    }
    if (item.dedupeStatus === 'search_failed') {
      pendingReasons.push(
        `Knowledge deduplication search failed for '${item.destination}': ${item.dedupeDetail ?? 'review remains pending'}`,
      );
    }
  }

  if (input.dedupeSearchFailed) {
    pendingReasons.push(
      input.dedupeSearchError?.trim() || 'Destination deduplication search failed; review remains pending.',
    );
  }

  return {
    workSessionId: input.workSessionId,
    sessionCode: input.sessionCode,
    domainSlug: input.domainSlug,
    verification: input.verification,
    requiredRecords: {
      requiredCount: input.requiredRecords.length,
      deliveredCount,
      pendingCount,
      unresolvedCount,
      allReceiptsVerified,
      items: input.requiredRecords,
    },
    optionalKnowledge: {
      totalCount: input.optionalKnowledge.length,
      publishedCount,
      failedCount,
      pendingCount: optionalPendingCount,
      items: input.optionalKnowledge,
    },
    closeoutState: pendingReasons.length === 0 ? 'ready' : 'pending',
    pendingReasons,
  };
}

export function formatCloseoutStatusMarkdown(report: CloseoutStatusReport): string {
  const lines: string[] = [
    `### Closeout Status (${report.sessionCode} · domain=${report.domainSlug} · state=${report.closeoutState})`,
    `- **Verification**: ${report.verification.passed ? 'passed' : 'pending'}${report.verification.summary ? ` — ${report.verification.summary}` : ''}`,
    `- **Required Record Delivery**: ${report.requiredRecords.deliveredCount}/${report.requiredRecords.requiredCount} verified (pending=${report.requiredRecords.pendingCount}, unresolved=${report.requiredRecords.unresolvedCount})`,
  ];
  for (const item of report.requiredRecords.items) {
    lines.push(
      `  - [${item.status}] destination=\`${item.destination}\` permission=\`${item.requiredPermission}\` delta="${item.redactedDelta}"${item.receipt ? ` receipt=\`${item.receipt}\`` : ''}${item.error ? ` error="${item.error}"` : ''}`,
    );
  }
  lines.push(
    `- **Optional Knowledge Publication**: ${report.optionalKnowledge.publishedCount}/${report.optionalKnowledge.totalCount} published (failed=${report.optionalKnowledge.failedCount}, pending=${report.optionalKnowledge.pendingCount})`,
  );
  for (const item of report.optionalKnowledge.items) {
    lines.push(
      `  - [${item.status}] destination=\`${item.destination}\` permission=\`${item.requiredPermission}\` delta="${item.redactedDelta}"${item.receipt ? ` receipt=\`${item.receipt}\`` : ''}${item.error ? ` error="${item.error}"` : ''}`,
    );
  }
  if (report.pendingReasons.length > 0) {
    lines.push('- **Pending Reasons**:');
    for (const reason of report.pendingReasons) {
      lines.push(`  - ${reason}`);
    }
  }
  return lines.join('\n');
}
