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

/**
 * Builds a self-contained, vendor-neutral, open-source 2-round post-completion prompt
 * inspired by session-wrap, memory-wrap, and way2better.
 * Supports either a single action or multiple combined actions executed in one unified 2-round flow.
 */
export function buildPostCompletionPrompt(input: BuildPostCompletionPromptInput): string {
  const normalized = normalizePostCompletionActions(
    input.actions && input.actions.length > 0
      ? input.actions
      : input.action
        ? [input.action]
        : [],
  );

  if (normalized.length === 1) {
    const only = normalized[0]!;
    const spec = POST_COMPLETION_ACTION_SPECS[only];
    const resolvedHook = input.hook ?? input.hooks?.[only];
    const headerLines = [
      `[orc Post-Completion Workflow: $${spec.command} · ${input.sessionCode}]`,
      `Target WorkSession: \`${input.sessionCode}\` (${input.sessionTitle}, status=\`${input.sessionStatus}\`, domain=\`${input.domainSlug}\`, cwd=\`${input.cwd}\`)`,
      ...(input.worktreeSummary ? [`Worktree: ${input.worktreeSummary}`] : []),
      ...(input.existingWrapupSummary
        ? [`Existing local wrap-up: ${input.existingWrapupSummary}`]
        : []),
      ...(input.userNote?.trim() ? [`User focus note: ${input.userNote.trim()}`] : []),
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

  const hasWrap = normalized.includes('wrap');
  const hasMemory = normalized.includes('memory');
  const hasBetter = normalized.includes('better');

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
  if (hasBetter) {
    round2Notes.push(
      '  - Apply approved structural improvements, run verification checks, and report the next-time verification signal for each applied change.',
    );
  }
  if (hasMemory || hasBetter) {
    round2Notes.push(
      '  - Persist approved knowledge/wrap-up entries via `session_record_wrapup` and `kb_write` and report traceable receipts (`docId` / `path` / `jobId` / `url`).',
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
    '  - **Needs Explicit / Per-Item Confirmation**: code/test/script/skill/instruction edits, git/remote/external actions, or writes to `visibility=public` sources.',
    '- End Round 1 in `waiting` with concrete numbered options (`- [1] (推荐) ...`, `- [2] ...`) so the user can approve all tracks together or pick a subset via `$do` or `Ctrl+N` Inbox.',
    '- If nothing actionable remains across all tracks, report concisely and call `session_complete`.',
    ...round2Notes,
  ].join('\n');
}
