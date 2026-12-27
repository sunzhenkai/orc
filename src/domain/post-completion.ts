import type { KnowledgeSourceConfig } from './knowledge.js';
import { formatKnowledgeKeySource, resolveEffectiveKnowledgeSpace } from './knowledge.js';

export const POST_COMPLETION_ACTIONS = ['wrap', 'memory', 'better'] as const;
export type PostCompletionActionKind = (typeof POST_COMPLETION_ACTIONS)[number];

export interface PostCompletionHookConfig {
  /** Optional local skill name installed on the user's machine (never hardcoded in orc). */
  readonly skillName?: string;
  /** Optional extra user instructions stored only in local ~/.orc/orc.db. */
  readonly extraInstructions?: string;
}

export interface PostCompletionConfig {
  /** When true (default), completed (`done`) WorkSession handoffs show optional wrap/memory/better quick shortcuts. */
  readonly showDoneQuickActions: boolean;
  /** Optional per-action local overrides/extensions kept strictly in user-local settings. */
  readonly hooks: Readonly<Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>>>;
}

export interface PostCompletionConfigPatch {
  readonly showDoneQuickActions?: boolean;
  readonly hook?: {
    readonly action: PostCompletionActionKind;
    readonly skillName?: string | null;
    readonly extraInstructions?: string | null;
  };
}

export const DEFAULT_POST_COMPLETION_CONFIG: PostCompletionConfig = {
  showDoneQuickActions: true,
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
  wrap: {
    kind: 'wrap',
    command: 'wrap',
    aliases: ['check', 'ship-check', 'signoff'],
    keyHint: 'w',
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
    aliases: ['retro', 'improve', 'way2better'],
    keyHint: 'b',
    labelZh: '复盘提效',
    labelEn: 'Retro & Improve',
    descriptionZh: '两轮复盘提效：四维摩擦根因诊断 + L1–L6 杠杆 ROI 改进方案与下次验效标准',
    descriptionEn:
      'Two-round compound retro: 4-dimension friction diagnosis + L1–L6 leverage ladder & verification criteria',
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
      `Invalid post-completion action '${raw}'. Expected one of: wrap (w), memory (s), better/retro (b).`,
    );
  }
  return parsed;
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

export function normalizePostCompletionConfig(raw: unknown): PostCompletionConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_POST_COMPLETION_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  const showDoneQuickActions =
    typeof rec['showDoneQuickActions'] === 'boolean'
      ? rec['showDoneQuickActions']
      : DEFAULT_POST_COMPLETION_CONFIG.showDoneQuickActions;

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
    hooks,
  };
}

export interface BuildPostCompletionPromptInput {
  readonly action: PostCompletionActionKind;
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly sessionStatus: string;
  readonly domainSlug: string;
  readonly cwd: string;
  readonly worktreeSummary?: string;
  readonly existingWrapupSummary?: string;
  readonly knowledgeSources: readonly KnowledgeSourceConfig[];
  readonly hook?: PostCompletionHookConfig;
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

function formatHookExtensionLines(hook?: PostCompletionHookConfig): string[] {
  if (!hook) return [];
  const lines: string[] = [];
  if (hook.skillName) {
    lines.push(
      `- **Local Skill Hook (user-configured)**: If local skill \`/${hook.skillName}\` is installed in this environment, read and follow its workflow while still respecting the 2-round read-only confirmation gate and \`orc\` KB/wrapup tools; if unavailable, follow the built-in open-source workflow below.`,
    );
  }
  if (hook.extraInstructions) {
    lines.push(
      `- **User Local Extension Instructions**: ${hook.extraInstructions}`,
    );
  }
  return lines;
}

/**
 * Builds a self-contained, vendor-neutral, open-source 2-round post-completion prompt
 * inspired by session-wrap, memory-wrap, and way2better.
 */
export function buildPostCompletionPrompt(input: BuildPostCompletionPromptInput): string {
  const spec = POST_COMPLETION_ACTION_SPECS[input.action];
  const headerLines = [
    `[orc Post-Completion Workflow: $${spec.command} · ${input.sessionCode}]`,
    `Target WorkSession: \`${input.sessionCode}\` (${input.sessionTitle}, status=\`${input.sessionStatus}\`, domain=\`${input.domainSlug}\`, cwd=\`${input.cwd}\`)`,
    ...(input.worktreeSummary ? [`Worktree: ${input.worktreeSummary}`] : []),
    ...(input.existingWrapupSummary
      ? [`Existing local wrap-up: ${input.existingWrapupSummary}`]
      : []),
    ...(input.userNote?.trim() ? [`User focus note: ${input.userNote.trim()}`] : []),
    ...formatHookExtensionLines(input.hook),
  ];

  if (input.action === 'wrap') {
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

  if (input.action === 'memory') {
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
