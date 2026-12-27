import { t } from '../i18n/index.js';
import {
  DEFAULT_SESSION_STYLE,
  isWorkSessionPreset,
  resolveEffectivePhaseGate,
  resolveWorkSessionPolicy,
  type SessionStyle,
  type WorkSessionPhaseGate,
  type WorkSessionPolicy,
  type WorkSessionPolicyPatch,
  type WorkSessionPreset,
  type WorkSessionStatus,
} from './work-session-state-machine.js';
import { extractSuggestedSessionTitle } from './work-session-search.js';

export interface WorkSessionLaunchPresetSpec {
  readonly id: WorkSessionPreset;
  readonly command: WorkSessionPreset;
  readonly titleZh: string;
  readonly argumentHint: string;
  readonly description: string;
  readonly usage: string;
  readonly policy: Omit<WorkSessionPolicy, 'style'>;
  readonly routeReason: string;
  readonly initialNextAction: string;
}

export const WORK_SESSION_LAUNCH_PRESETS: readonly WorkSessionLaunchPresetSpec[] = [
  {
    id: 'ship',
    command: 'ship',
    titleZh: '快交付',
    argumentHint: '<目标> [:: <补充说明>]',
    description: '快交付（明确轻量工作会话）：跳过繁琐仪式，直接实施、最小验证并收口',
    usage: 'Usage: $ship <目标> [:: <补充说明>]',
    policy: {
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'quick',
    },
    routeReason: '快交付预设（$ship）：明确轻量改动，直接实施并做最小验证。',
    initialNextAction: 'Inspect minimal code, implement directly, run targeted check, and complete.',
  },
  {
    id: 'shape',
    command: 'shape',
    titleZh: '先对齐',
    argumentHint: '<想法或目标> [:: <背景>]',
    description: '先对齐（方案不明确）：首轮只读摸底、理解意图并给选项，拍板后再动手',
    usage: 'Usage: $shape <想法或目标> [:: <背景>]',
    policy: {
      preset: 'shape',
      phaseGate: 'none',
      verificationMode: 'strict',
    },
    routeReason: '先对齐预设（$shape）：首轮探索并澄清意图与选项，用户拍板后再进入实施。',
    initialNextAction:
      'Read-only reconnaissance & intent alignment: present understanding, key unknowns, and 2-3 options; wait for user confirmation before editing.',
  },
  {
    id: 'fix',
    command: 'fix',
    titleZh: '查因修复',
    argumentHint: '<报错或异常现象> [:: <复现信息>]',
    description: '查因修复（Bug/故障）：先复现拿一手根因证据，再最小修复并强制回归验证',
    usage: 'Usage: $fix <报错或异常现象> [:: <复现信息>]',
    policy: {
      preset: 'fix',
      phaseGate: 'none',
      verificationMode: 'strict',
    },
    routeReason: '查因修复预设（$fix）：先复现定位根因，再最小修复并完成严格回归验证。',
    initialNextAction:
      'Reproduce and gather firsthand root-cause evidence before editing, then apply minimal fix and run regression checks.',
  },
  {
    id: 'epic',
    command: 'epic',
    titleZh: '重编排',
    argumentHint: '<复杂目标> [:: <约束与范围>]',
    description: '重编排（复杂/跨模块工作会话）：先探查出 4 段方案审批，批准后拆会话内 Task 并行执行',
    usage: 'Usage: $epic <复杂目标> [:: <约束与范围>]',
    policy: {
      preset: 'epic',
      phaseGate: 'plan_approval',
      verificationMode: 'strict',
    },
    routeReason:
      '重编排预设（$epic）：审批前工作区只读探查 → 4 段正式方案审批 → 会话内 Task 并行执行 + 严格验收。',
    initialNextAction:
      'Explore architecture read-only, save validated 4-section plan (session_save_plan), and wait for approval before modifying workspace.',
  },
  {
    id: 'research',
    command: 'research',
    titleZh: '只读调研',
    argumentHint: '<调研课题或问题> [:: <范围>]',
    description: '只读调研（源码摸底/技术评估）：全程禁写工作区、不建 worktree，产出结构化结论简报',
    usage: 'Usage: $research <调研课题或问题> [:: <范围>]',
    policy: {
      preset: 'research',
      phaseGate: 'readonly_only',
      verificationMode: 'quick',
      noWorktree: true,
    },
    routeReason: '只读调研预设（$research）：全程工作区只读，收集一手证据并产出结构化结论。',
    initialNextAction:
      'Gather firsthand read-only evidence and deliver a structured findings report without modifying workspace.',
  },
];

export const WORK_SESSION_LAUNCH_PRESET_MAP: Readonly<
  Record<WorkSessionPreset, WorkSessionLaunchPresetSpec>
> = {
  ship: WORK_SESSION_LAUNCH_PRESETS[0]!,
  shape: WORK_SESSION_LAUNCH_PRESETS[1]!,
  fix: WORK_SESSION_LAUNCH_PRESETS[2]!,
  epic: WORK_SESSION_LAUNCH_PRESETS[3]!,
  research: WORK_SESSION_LAUNCH_PRESETS[4]!,
};

export function getWorkSessionLaunchPreset(preset: WorkSessionPreset): WorkSessionLaunchPresetSpec {
  return WORK_SESSION_LAUNCH_PRESET_MAP[preset];
}

export function getLocalizedWorkSessionPresetDescription(preset: WorkSessionPreset): string {
  return t(`task.preset.desc.${preset}`);
}

export function getLocalizedWorkSessionPresetRouteReason(preset: WorkSessionPreset): string {
  return t(`task.preset.route.${preset}`);
}

export function isWorkSessionLaunchPresetCommand(name: string): name is WorkSessionPreset {
  return isWorkSessionPreset(name.trim().toLowerCase());
}

export interface ResolvedPresetLaunchConfig {
  readonly spec: WorkSessionLaunchPresetSpec;
  readonly policy: WorkSessionPolicy;
  readonly routeReason: string;
}

export function resolvePresetLaunchConfig(
  preset: WorkSessionPreset,
  overrides?: {
    readonly style?: SessionStyle;
    readonly policy?: WorkSessionPolicyPatch;
    readonly routeReason?: string;
  },
): ResolvedPresetLaunchConfig {
  const spec = getWorkSessionLaunchPreset(preset);
  const policy = resolveWorkSessionPolicy(
    {
      ...spec.policy,
      style: overrides?.style ?? DEFAULT_SESSION_STYLE,
    },
    {
      ...(overrides?.policy ?? {}),
      preset,
    },
  );
  return {
    spec,
    policy,
    routeReason: overrides?.routeReason?.trim() || getLocalizedWorkSessionPresetRouteReason(preset),
  };
}

export interface ParsedPresetLaunchArgs {
  readonly title: string;
  readonly goal: string;
  readonly prompt: string;
  readonly useWorktree?: boolean;
}

export function hasExplicitPresetLaunchTitle(rawArg: string): boolean {
  let trimmed = rawArg.trim();
  if (!trimmed) return false;
  while (trimmed.startsWith('--')) {
    const m = /^(--no-worktree|--worktree)(?:\s+|$)/u.exec(trimmed);
    if (!m?.[1]) break;
    trimmed = trimmed.slice(m[0].length).trim();
  }
  const sepIdx = trimmed.indexOf('::');
  if (sepIdx < 0) return false;
  return trimmed.slice(0, sepIdx).trim().length > 0;
}

export function parsePresetLaunchArgs(rawArg: string): ParsedPresetLaunchArgs | null {
  let trimmed = rawArg.trim();
  if (!trimmed) return null;

  let useWorktree: boolean | undefined;
  while (trimmed.startsWith('--')) {
    const m = /^(--no-worktree|--worktree)(?:\s+|$)/u.exec(trimmed);
    if (!m?.[1]) break;
    useWorktree = m[1] === '--worktree';
    trimmed = trimmed.slice(m[0].length).trim();
  }
  if (!trimmed) return null;

  const sepIdx = trimmed.indexOf('::');
  if (sepIdx >= 0) {
    const head = trimmed.slice(0, sepIdx).trim();
    const tail = trimmed.slice(sepIdx + 2).trim();
    if (!head && !tail) return null;
    const title = head ? extractSuggestedSessionTitle(head) : extractSuggestedSessionTitle(tail);
    const goal = head && tail ? `${head}\n\n${tail}` : head || tail;
    return {
      title,
      goal,
      prompt: goal,
      ...(useWorktree !== undefined ? { useWorktree } : {}),
    };
  }
  return {
    title: extractSuggestedSessionTitle(trimmed),
    goal: trimmed,
    prompt: trimmed,
    ...(useWorktree !== undefined ? { useWorktree } : {}),
  };
}

export function formatWorkSessionPresetBadge(
  policy?: Partial<WorkSessionPolicy>,
  status?: WorkSessionStatus,
  ctx?: {
    readonly hasApprovedPlan?: boolean;
    readonly hasPendingDraftPlan?: boolean;
    readonly isShapeAlignmentPending?: boolean;
  },
): string | undefined {
  const preset = policy?.preset;
  const gate = policy?.phaseGate;
  const closed = status === 'done' || status === 'cancelled';
  if (!preset) {
    if ((gate === 'plan_approval' || ctx?.hasPendingDraftPlan) && !ctx?.hasApprovedPlan && !closed) {
      return ctx?.hasPendingDraftPlan && gate !== 'plan_approval'
        ? t('task.preset.badge.planReview')
        : t('task.preset.badge.epicReview');
    }
    if (gate === 'readonly_only') {
      return t('task.preset.badge.researchRo');
    }
    return policy?.style === 'orchestrator' ? 'orch' : undefined;
  }
  if (preset === 'epic' && gate === 'plan_approval' && !ctx?.hasApprovedPlan && !closed) {
    return t('task.preset.badge.epicReview');
  }
  if (ctx?.hasPendingDraftPlan && !ctx?.hasApprovedPlan && !closed) {
    return t('task.preset.badge.planReview');
  }
  if (preset === 'shape' && ctx?.isShapeAlignmentPending && !closed) {
    return t('task.preset.badge.shapeAlign');
  }
  if (preset === 'research' && gate === 'readonly_only') {
    return t('task.preset.badge.researchRo');
  }
  return preset;
}

export function buildDangerousActionGuardLines(): readonly string[] {
  return [
    '- **Dangerous & Irreversible Action Guard (mandatory confirmation baseline)**:',
    '  - Never execute risky or irreversible operations without explicit user confirmation in the current session: remote publishing/pushing (`git push`, `grepom push`, `npm/pnpm/yarn/cargo publish`, `twine upload`, `docker push`, `gh release`, `gh pr merge`, `glab mr merge`), destructive Git history/working-tree commands (`git reset --hard`, `git clean -f`, `git branch -D`, `git checkout -- <path>`, `git restore` without `--staged`, `git stash drop|clear`, `git tag -d`), recursive/disk deletions (`rm -rf`/`-r`, `find -delete`, `shred`, `mkfs`, `dd of=`), destructive database operations (`DROP`, `TRUNCATE`, unfiltered `DELETE FROM`, `ALTER TABLE ... DROP`, `FLUSHALL`/`FLUSHDB`), infrastructure/deploy mutations (`kubectl delete|apply|drain|rollout`, `helm install|upgrade|uninstall|rollback`, `docker rm|rmi|prune|compose down`, `terraform|pulumi apply|destroy`, `systemctl stop|disable`), or privilege/guard escalation (`sudo`, `curl|wget ... | sh`, switching `permissionMode` to `auto`, or turning off `dangerGuard`).',
    '  - Stop BEFORE executing any such command: wait for explicit user confirmation by ending the turn cleanly and presenting concrete numbered options (`- [1] ...` / `- [2] ...`) for the user to approve via `$do` or `Ctrl+N` Inbox.',
    '  - `orc` also enforces a runtime permission guard on these actions (requiring per-call interactive approval and failing closed when no interactive channel exists). If a command is denied by the guard, do **NOT** attempt workarounds, shell wrappers, or guard downgrades — report the denial and hand control back to the user.',
  ];
}

export function buildNonInteractiveCliDisciplineLines(): readonly string[] {
  return [
    '- **Non-interactive CLI discipline (background sessions & task workers)**: Background work sessions and task workers have NO human attached to a terminal even if an ACP runner allocates a PTY. Pass non-interactive flags (`--no-pager`, `--batch`, `--non-interactive`) or redirect `< /dev/null` ONLY for **read-only or idempotent** commands that could hang on a pager or stdin prompt. **NEVER** pass `--yes`, `-y`, `--force`, `-f`, or `-auto-approve` to bypass confirmation prompts on destructive, remote-publishing, database, or infrastructure-mutating commands — pause and hand those actions back to the user instead.',
  ];
}

export function buildDeliveryWrapupProtocolLines(): readonly string[] {
  return [
    '- **Delivery Wrap-up Protocol (single-round confirmation, no serial drip)**:',
    '  - Distinguish local build/test pass from actual delivery. If workspace code changes remain uncommitted, unmerged, unpushed, or awaiting local rebuild/reload/deploy, do **NOT** call `session_complete` — finish the turn in `waiting` (`session_complete` enforces a Git delivery gate and keeps premature completions in `waiting` unless `force: true` is passed after explicit confirmation).',
    '  - **Audit once read-only before asking**: Inspect every touched repo/worktree in one read-only pass — dirty/untracked files (explicitly flag junk/symlinks to exclude), target default branch state, remote sync status, available read-only secret-scan pre-check (e.g. `grepom scan` when pushing is planned), local rebuild/install/reload activation steps, worktree/temp-branch cleanup, and release/deploy/migration signals.',
    '  - **Bundle the full routine chain into ONE explicit choice**: Never split `commit + merge + build/cleanup` and `scan + push` across separate turns. Put the complete end-to-end delivery chain inside `- [1] (推荐)` and enumerate every gated step explicitly so one selection grants clear authorization without hidden scope creep (e.g. commit excluding junk → merge into default branch → rebuild/reload & remove clean worktree/temp branch → secret-scan & push to `origin/<default>`), paired with narrower fallbacks (`- [2]` local commit/merge/build without push, `- [3]` commit to session branch only). Keep optional high-risk external actions (tag/release, deploy, prod DB migration) as separate numbered options for multi-select (e.g. `$do 1,3`).',
    '  - **Execute end-to-end and close once confirmed**: Run all approved steps (with secret scan before push), verify clean state, then call `session_complete` with concrete `verificationSummary`. When the completed work introduces or changes user-facing features, commands, shortcuts, or configuration, include a concise `**Usage**：` section (concrete commands, shortcuts, config keys, or activation steps) in the final reply; omit it when not applicable.',
    '  - **Concurrent-session isolation**: If an unrelated commit from another parallel session appears on the default branch, push ONLY this session’s authorized commit(s) via exact refspec (e.g. `git push origin <sha>:refs/heads/<default>`), note the foreign commit in one informational line, and do **NOT** propose pushing another session’s commit as a follow-up option. Once this session’s own delivery is closed, call `session_complete` (pass `force: true` with an explicit reason if only an unrelated foreign commit remains unpushed).',
  ];
}

export function buildWorkSessionPresetSystemDirective(
  session: {
    readonly code: string;
    readonly status: WorkSessionStatus;
    readonly policy: WorkSessionPolicy;
  },
  ctx?: { readonly hasApprovedPlan?: boolean; readonly isFirstTurn?: boolean },
): string | undefined {
  const preset = session.policy.preset;
  if (!preset) return undefined;
  const effectiveGate = resolveEffectivePhaseGate(session, ctx);

  switch (preset) {
    case 'ship':
      return [
        `## Work Session Preset: $ship (快交付 · ${session.code})`,
        '- Explicitly launched as a **clear, scoped fast-ship work session**.',
        '- Skip unnecessary discovery ceremonies, formal 4-section plans, and task-worker splitting.',
        '- Inspect only the minimal relevant files, implement the focused change directly, and run the smallest meaningful verification check.',
        '- Follow the **Delivery Wrap-up Protocol** if workspace changes remain uncommitted/unmerged/unpushed; otherwise call `session_complete` once finished.',
      ].join('\n');

    case 'shape':
      if (ctx?.isFirstTurn) {
        return [
          `## Work Session Preset: $shape (先对齐 · ${session.code} · 首轮只读护栏)`,
          '- Launched because **intent, scope, or implementation approach needs alignment first**.',
          '- **First-turn workspace writes/edits and mutating shell commands are mechanically locked** (read-only reconnaissance only; unlocks automatically as soon as the user confirms on Turn 2 — no `$policy gate=none` or heavy `$epic` 4-section plan required).',
          '- Step 1 (alignment turn): Inspect existing code/context read-only and deliver a concise **structured alignment brief** covering:',
          '  1. **意图理解**：1–2 句复述目标、范围与边界；',
          '  2. **方案要点**：关键改动点、涉及文件/模块及主要取舍或待确认项（保持轻量，无需套用 `$epic` 四段重模板）；',
          '  3. **确认选项**：2–3 个具体编号选项（`- [1] (推荐) ...` / `- [2] ...`），默认独立 worktree 实施。',
          '- End this alignment turn cleanly (`waiting`) so the user can confirm via `$do` or `Ctrl+N` Inbox.',
        ].join('\n');
      }
      return [
        `## Work Session Preset: $shape (${session.code} · 意图已对齐)`,
        '- First-turn alignment guardrail is unlocked. Proceed with implementation and verification according to the confirmed option, then close via the single-round **Delivery Wrap-up Protocol**.',
      ].join('\n');

    case 'fix':
      return [
        `## Work Session Preset: $fix (查因修复 · ${session.code})`,
        '- Launched for **bug diagnosis and root-cause fixing**.',
        '- Reproduce the failure or collect firsthand causal evidence BEFORE editing any files. Apply the minimal root-cause fix, check sibling call sites, and re-run regression checks without weakening assertions.',
        '- Follow the single-round **Delivery Wrap-up Protocol** before calling `session_complete` with concrete `verificationSummary`.',
      ].join('\n');

    case 'epic':
      if (effectiveGate === 'plan_approval') {
        return [
          `## Work Session Preset: $epic (重编排 · ${session.code} · 审批前禁写工作区)`,
          '- **Workspace writes/edits and mutating shell commands are mechanically locked** (`phaseGate=plan_approval`) until a 4-section plan is approved.',
          '- Explore read-only (you may consult `@explorer` / `@oracle` / `@reviewer` / `@council`), call `session_save_plan` with all 4 sections (`## 问题分析`, `## 实施步骤`, `## 风险与应对`, `## 验收标准`), and highlight key tradeoffs for user approval (`Ctrl+P` / `$approve`).',
        ].join('\n');
      }
      return [
        `## Work Session Preset: $epic (${session.code} · 方案已批准)`,
        '- Plan approval gate is cleared. Manage work via session tasks (`task_set_tree` / `task_assign_worker` / `task_run`), verify end-to-end, and close via the single-round **Delivery Wrap-up Protocol**.',
      ].join('\n');

    case 'research':
      if (effectiveGate === 'readonly_only') {
        return [
          `## Work Session Preset: $research (只读调研 · ${session.code} · 全程工作区只读)`,
          '- **Workspace writes/edits and mutating shell commands are mechanically locked** (`phaseGate=readonly_only`).',
          '- Gather firsthand read-only evidence with exact file/symbol citations, tradeoffs, and concrete recommendations (`- [1] ...` / `- [2] ...`), then call `session_complete`.',
        ].join('\n');
      }
      return [
        `## Work Session Preset: $research (${session.code} · 已解锁执行)`,
        '- Read-only lock was explicitly lifted (`phaseGate=none`). Proceed according to the updated session policy.',
      ].join('\n');
  }
}

export function buildAcpShapeGuardrailUnlockedDirective(): string {
  return [
    '[Session Shape Guardrail Unlocked: first_turn_readonly -> unlocked]',
    t('prompt.gate.unlocked'),
  ].join('\n');
}

export function buildAcpTurnPhaseGateDirective(
  currentGate: WorkSessionPhaseGate,
  previousGate: WorkSessionPhaseGate | undefined,
): string | undefined {
  if (currentGate === previousGate) return undefined;
  if (currentGate === 'none' && previousGate && previousGate !== 'none') {
    return [
      `[Session Phase Gate Unlocked: ${previousGate} -> none]`,
      t('prompt.gate.unlocked'),
    ].join('\n');
  }
  if (currentGate === 'plan_approval') {
    return ['[Session Phase Gate Active: plan_approval]', t('prompt.gate.planApproval')].join('\n');
  }
  if (currentGate === 'readonly_only') {
    return ['[Session Phase Gate Active: readonly_only]', t('prompt.gate.readonlyOnly')].join('\n');
  }
  return undefined;
}
