import { extractSuggestedTaskTitle } from './task-intake.js';
import { t } from '../i18n/index.js';
import {
  inferTierFromPolicy,
  isTaskPreset,
  resolveEffectivePhaseGate,
  resolveTaskPolicy,
  type TaskExecutionPolicy,
  type TaskPhaseGate,
  type TaskPreset,
  type TaskTier,
} from './task-state-machine.js';
import type { Task } from './types.js';

export interface TaskLaunchPresetSpec {
  readonly id: TaskPreset;
  readonly command: TaskPreset;
  readonly titleZh: string;
  readonly argumentHint: string;
  readonly description: string;
  readonly usage: string;
  readonly tier: TaskTier;
  readonly policy: TaskExecutionPolicy;
  readonly routeReason: string;
  readonly initialNextAction: string;
}

export const TASK_LAUNCH_PRESETS: readonly TaskLaunchPresetSpec[] = [
  {
    id: 'ship',
    command: 'ship',
    titleZh: '快交付',
    argumentHint: '<目标> [:: <补充说明>]',
    description: '快交付（明确轻量任务）：跳过繁琐仪式，直接实施、最小验证并收口',
    usage: 'Usage: $ship <目标> [:: <补充说明>]',
    tier: 'simple',
    policy: resolveTaskPolicy('simple', {
      preset: 'ship',
    }),
    routeReason: '快交付预设（$ship）：明确轻量任务，直接实施并做最小验证。',
    initialNextAction: 'Inspect minimal code, implement directly, run targeted check, and complete.',
  },
  {
    id: 'shape',
    command: 'shape',
    titleZh: '先对齐',
    argumentHint: '<想法或目标> [:: <背景>]',
    description: '先对齐（方案不明确）：首轮只读摸底、理解意图并给选项，拍板后再动手',
    usage: 'Usage: $shape <想法或目标> [:: <背景>]',
    tier: 'medium',
    policy: resolveTaskPolicy('medium', {
      requireExplore: true,
      preset: 'shape',
    }),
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
    tier: 'medium',
    policy: resolveTaskPolicy('medium', {
      requireExplore: true,
      preset: 'fix',
    }),
    routeReason: '查因修复预设（$fix）：先复现定位根因，再最小修复并完成严格回归验证。',
    initialNextAction:
      'Reproduce and gather firsthand root-cause evidence before editing, then apply minimal fix and run regression checks.',
  },
  {
    id: 'epic',
    command: 'epic',
    titleZh: '重编排',
    argumentHint: '<复杂目标> [:: <约束与范围>]',
    description: '重编排（复杂/跨模块任务）：先探查出 4 段方案审批，批准后拆 DAG 多专家并行',
    usage: 'Usage: $epic <复杂目标> [:: <约束与范围>]',
    tier: 'complex',
    policy: resolveTaskPolicy('complex', {
      requireExplore: true,
      preset: 'epic',
      phaseGate: 'plan_approval',
    }),
    routeReason:
      '重编排预设（$epic）：审批前工作区只读探查 → 4 段正式方案审批 → DAG 多专家并行 + 严格验收。',
    initialNextAction:
      'Explore architecture read-only, save validated 4-section plan (orch_save_plan), and wait for approval before modifying workspace.',
  },
  {
    id: 'research',
    command: 'research',
    titleZh: '只读调研',
    argumentHint: '<调研课题或问题> [:: <范围>]',
    description: '只读调研（源码摸底/技术评估）：全程禁写工作区，后台产出结构化结论简报',
    usage: 'Usage: $research <调研课题或问题> [:: <范围>]',
    tier: 'simple',
    policy: resolveTaskPolicy('simple', {
      requireExplore: true,
      preset: 'research',
      phaseGate: 'readonly_only',
    }),
    routeReason: '只读调研预设（$research）：全程工作区只读，收集一手证据并产出结构化结论。',
    initialNextAction:
      'Gather firsthand read-only evidence and deliver a structured findings report without modifying workspace.',
  },
];

export const TASK_LAUNCH_PRESET_MAP: Readonly<Record<TaskPreset, TaskLaunchPresetSpec>> = {
  ship: TASK_LAUNCH_PRESETS[0]!,
  shape: TASK_LAUNCH_PRESETS[1]!,
  fix: TASK_LAUNCH_PRESETS[2]!,
  epic: TASK_LAUNCH_PRESETS[3]!,
  research: TASK_LAUNCH_PRESETS[4]!,
};

export function getTaskLaunchPreset(preset: TaskPreset): TaskLaunchPresetSpec {
  return TASK_LAUNCH_PRESET_MAP[preset];
}

export function getLocalizedTaskPresetDescription(preset: TaskPreset): string {
  return t(`task.preset.desc.${preset}`);
}

export function getLocalizedTaskPresetRouteReason(preset: TaskPreset): string {
  return t(`task.preset.route.${preset}`);
}

export function isTaskLaunchPresetCommand(name: string): name is TaskPreset {
  return isTaskPreset(name.trim().toLowerCase());
}

export interface ResolvedPresetLaunchConfig {
  readonly spec: TaskLaunchPresetSpec;
  readonly tier: TaskTier;
  readonly policy: TaskExecutionPolicy;
  readonly routeReason: string;
}

export function resolvePresetLaunchConfig(
  preset: TaskPreset,
  overrides?: {
    readonly tier?: TaskTier;
    readonly policy?: Partial<TaskExecutionPolicy>;
    readonly routeReason?: string;
  },
): ResolvedPresetLaunchConfig {
  const spec = getTaskLaunchPreset(preset);
  const mergedPolicy: TaskExecutionPolicy = resolveTaskPolicy(overrides?.tier ?? spec.tier, {
    ...spec.policy,
    ...(overrides?.policy ?? {}),
    preset,
  });
  const tier = overrides?.tier ?? (overrides?.policy ? inferTierFromPolicy(mergedPolicy) : spec.tier);
  return {
    spec,
    tier,
    policy: mergedPolicy,
    routeReason: overrides?.routeReason?.trim() || getLocalizedTaskPresetRouteReason(preset),
  };
}

export interface ParsedPresetLaunchArgs {
  readonly title: string;
  readonly problem: string;
  readonly prompt: string;
  readonly useWorktree?: boolean;
}

/**
 * Parses `$<preset> [--no-worktree | --worktree] <goal> [:: <details>]` cleanly while
 * preserving full prompt context.
 */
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
    const title = head ? extractSuggestedTaskTitle(head) : extractSuggestedTaskTitle(tail);
    const problem = head && tail ? `${head}\n\n${tail}` : head || tail;
    return {
      title,
      problem,
      prompt: problem,
      ...(useWorktree !== undefined ? { useWorktree } : {}),
    };
  }
  return {
    title: extractSuggestedTaskTitle(trimmed),
    problem: trimmed,
    prompt: trimmed,
    ...(useWorktree !== undefined ? { useWorktree } : {}),
  };
}

export function formatTaskPresetBadge(
  policy?: Partial<TaskExecutionPolicy>,
  status?: Task['status'],
): string | undefined {
  const preset = policy?.preset;
  const gate = policy?.phaseGate;
  if (!preset) {
    if (policy?.workflow === 'sage') {
      if (
        gate === 'plan_approval' &&
        status !== 'approved' &&
        status !== 'running' &&
        status !== 'verifying' &&
        status !== 'completed'
      ) {
        return t('task.preset.badge.sageReview');
      }
      if (status === 'exploring') {
        return t('task.preset.badge.sageAlign');
      }
      return 'sage';
    }
    return undefined;
  }
  if (preset === 'shape' && status === 'exploring') {
    return t('task.preset.badge.shapeAlign');
  }
  if (
    preset === 'epic' &&
    gate === 'plan_approval' &&
    status !== 'approved' &&
    status !== 'running' &&
    status !== 'verifying' &&
    status !== 'completed'
  ) {
    return t('task.preset.badge.epicReview');
  }
  if (preset === 'research' && gate === 'readonly_only') {
    return t('task.preset.badge.researchRo');
  }
  return preset;
}

/**
 * Compact, self-contained delivery wrap-up protocol shared by Orchestrator sessions
 * and mutating task launch presets (`$ship`, `$fix`, `$shape`, `$epic`; omitted for
 * read-only `$research` and plain chat). Converges routine multi-round wrap-up drips
 * (`commit/merge` -> `scan/push` -> concurrent-commit cleanup) into a single read-only
 * audit and one explicit end-to-end confirmation.
 */
export function buildDangerousActionGuardLines(): readonly string[] {
  return [
    '- **Dangerous & Irreversible Action Guard (mandatory confirmation baseline)**:',
    '  - Never execute risky or irreversible operations without explicit user confirmation in the current task: remote publishing/pushing (`git push`, `grepom push`, `npm/pnpm/yarn/cargo publish`, `twine upload`, `docker push`, `gh release`, `gh pr merge`, `glab mr merge`), destructive Git history/working-tree commands (`git reset --hard`, `git clean -f`, `git branch -D`, `git checkout -- <path>`, `git restore` without `--staged`, `git stash drop|clear`, `git tag -d`), recursive/disk deletions (`rm -rf`/`-r`, `find -delete`, `shred`, `mkfs`, `dd of=`), destructive database operations (`DROP`, `TRUNCATE`, unfiltered `DELETE FROM`, `ALTER TABLE ... DROP`, `FLUSHALL`/`FLUSHDB`), infrastructure/deploy mutations (`kubectl delete|apply|drain|rollout`, `helm install|upgrade|uninstall|rollback`, `docker rm|rmi|prune|compose down`, `terraform|pulumi apply|destroy`, `systemctl stop|disable`), or privilege/guard escalation (`sudo`, `curl|wget ... | sh`, switching `permissionMode` to `auto`, or turning off `dangerGuard`).',
    '  - Stop BEFORE executing any such command: in interactive sessions wait for explicit confirmation; in background tasks end the turn cleanly and present concrete numbered options (`- [1] ...` / `- [2] ...`) for the user to approve.',
    '  - `orc` also enforces a runtime permission guard on these actions (requiring per-call interactive approval and failing closed when no interactive channel exists). If a command is denied by the guard, do **NOT** attempt workarounds, shell wrappers, or guard downgrades — report the denial and hand control back to the user.',
  ];
}

export function buildNonInteractiveCliDisciplineLines(): readonly string[] {
  return [
    '- **Non-interactive CLI discipline (background & subtask turns)**: Background tasks and subtasks have NO human attached to a terminal even if an ACP runner allocates a PTY. Pass non-interactive flags (`--no-pager`, `--batch`, `--non-interactive`) or redirect `< /dev/null` ONLY for **read-only or idempotent** commands that could hang on a pager or stdin prompt. **NEVER** pass `--yes`, `-y`, `--force`, `-f`, or `-auto-approve` to bypass confirmation prompts on destructive, remote-publishing, database, or infrastructure-mutating commands — pause and hand those actions back to the user instead.',
  ];
}

export function buildDeliveryWrapupProtocolLines(): readonly string[] {
  return [
    '- **Delivery Wrap-up Protocol (single-round confirmation, no serial drip)**:',
    '  - Distinguish local build/test pass from actual delivery. If workspace code changes remain uncommitted, unmerged, unpushed, or awaiting local rebuild/reload/deploy, do **NOT** call `orch_complete_task` — finish the turn in `verifying` (`orch_complete_task` enforces a Git delivery gate and demotes premature completions back to `verifying` unless `force: true` is passed after explicit confirmation).',
    '  - **Audit once read-only before asking**: Inspect every touched repo/worktree in one read-only pass — dirty/untracked files (explicitly flag junk/symlinks to exclude), target default branch state, remote sync status, available read-only secret-scan pre-check (e.g. `grepom scan` when pushing is planned), local rebuild/install/reload activation steps, worktree/temp-branch cleanup, and release/deploy/migration signals.',
    '  - **Bundle the full routine chain into ONE explicit choice**: Never split `commit + merge + build/cleanup` and `scan + push` across separate turns. Put the complete end-to-end delivery chain inside `- [1] (推荐)` and enumerate every gated step explicitly so one selection grants clear authorization without hidden scope creep (e.g. commit excluding junk → merge into default branch → rebuild/reload & remove clean worktree/temp branch → secret-scan & push to `origin/<default>`), paired with narrower fallbacks (`- [2]` local commit/merge/build without push, `- [3]` commit to task branch only). Keep optional high-risk external actions (tag/release, deploy, prod DB migration) as separate numbered options for multi-select (e.g. `$do 1,3`).',
    '  - **Execute end-to-end and close once confirmed**: Run all approved steps (with secret scan before push), verify clean state, then call `orch_complete_task` with concrete `verificationSummary`.',
    '  - **Concurrent-task isolation**: If an unrelated commit from another parallel task appears on the default branch, push ONLY this task’s authorized commit(s) via exact refspec (e.g. `git push origin <sha>:refs/heads/<default>`), note the foreign commit in one informational line, and do **NOT** propose pushing another task’s commit as a follow-up option. Once this task’s own delivery is closed, call `orch_complete_task` (pass `force: true` with an explicit reason if only an unrelated foreign commit remains unpushed).',
  ];
}

export function buildTaskPresetSystemDirective(
  task: Pick<Task, 'code' | 'status' | 'policy'>,
  ctx?: { readonly hasApprovedPlan?: boolean },
): string | undefined {
  const preset = task.policy.preset;
  if (!preset) return undefined;
  const effectiveGate = resolveEffectivePhaseGate(task, ctx);

  switch (preset) {
    case 'ship':
      return [
        `## Task Launch Preset: $ship (快交付 · ${task.code})`,
        '- This task was explicitly launched as a **clear, scoped fast-ship task**.',
        '- Skip unnecessary discovery ceremonies, formal 4-section plans, and DAG splitting.',
        '- Do NOT ask redundant clarifying questions unless hit by a real blocker or destructive risk.',
        '- Inspect only the minimal relevant files, implement the focused change directly, and run the smallest meaningful verification check (or escalate via `orch_update_task_policy` only if real cross-module risk surfaces).',
        '- **Delivery completion boundary**: passing local build/tests is NOT final completion if code changes remain uncommitted, unmerged, unpushed, or pending deployment/install awaiting user authorization. Only call `orch_complete_task` when the requested delivery is fully closed (or pure non-mutating work). Otherwise follow the **Delivery Wrap-up Protocol**: audit all touched repos/worktrees once read-only, leave the task in `verifying` (do NOT call `orch_complete_task`), and present the complete end-to-end delivery bundle in `- [1] (推荐)` (commit → merge → rebuild/clean worktree → secret-scan & push) with narrower fallbacks in `- [2]` / `- [3]` so wrap-up finishes in one confirmation.',
      ].join('\n');

    case 'shape':
      if (task.status === 'exploring' || task.status === 'draft') {
        return [
          `## Task Launch Preset: $shape (先对齐 · ${task.code})`,
          '- This task was launched because **intent or solution is not yet clear**.',
          '- Step 1 (current alignment turn): Inspect existing code/context read-only (never ask what you can verify yourself) and do **NOT** edit repository files yet. Deliver a concise alignment brief in the user language containing:',
          '  1. **目标与边界理解**：1–3 句复述你的理解与已核实的一手现状；',
          '  2. **关键未知 / 取舍**：仅列出真正需要用户拍板的 1–3 个核心点；',
          '  3. **可选方案**：给出 2–3 个清晰选项，使用 `- [1] (推荐) ...` / `- [2] ...` 格式（便于用户直接用 `$do` 或收件箱一键拍板）；默认基于独立 worktree 隔离实施，**不要**把“直接在当前 main/master 工作区叠加修改”作为推荐选项。',
          '- End this alignment turn cleanly in `exploring` awaiting user confirmation.',
          '- **When the user confirms a direction in a follow-up**: adjust complexity via `orch_update_task_policy` if needed (downgrade to `simple` if trivial, keep `medium` for direct multi-step, or upgrade to `complex` for formal plan + DAG), transition (`orch_transition_task` → `running`), and execute directly. If the user is only adding context and still deciding, stay in `exploring` and refine options without writing.',
        ].join('\n');
      }
      return [
        `## Task Launch Preset: $shape (${task.code} · 意图已对齐)`,
        '- Intent is aligned. Proceed with execution and verification according to the current task policy, then close via the single-round **Delivery Wrap-up Protocol** (never split routine commit/merge/cleanup and push across turns).',
      ].join('\n');

    case 'fix':
      return [
        `## Task Launch Preset: $fix (查因修复 · ${task.code})`,
        '- This task was launched for **bug diagnosis and root-cause fixing**.',
        '- Phase 1 (`exploring`): Reproduce the failure or collect firsthand causal evidence from logs/tests/code BEFORE editing any files. Do not guess or patch symptoms blindly.',
        '- Phase 2 (`running`): Once root cause is proven, transition to `running`, apply the minimal root-cause fix, and check sibling call sites for the same defect class. Never weaken, skip, or delete failing assertions.',
        '- Phase 3 (`verifying → completed`): Re-run the original reproduction and affected regression checks. If code changes still require commit, merge, rebuild, worktree cleanup, or push, follow the single-round **Delivery Wrap-up Protocol** in `verifying` (audit once read-only and bundle the full chain into `- [1] (推荐)` with narrower fallbacks); call `orch_complete_task` with concrete `verificationSummary` evidence once delivery is closed.',
      ].join('\n');

    case 'epic':
      if (effectiveGate === 'plan_approval') {
        return [
          `## Task Launch Preset: $epic (重编排 · ${task.code} · 审批前禁写工作区)`,
          '- This task was explicitly launched as a **complex / multi-module orchestration task**.',
          '- **Workspace writes/edits and mutating or complex shell commands are mechanically locked** (`phaseGate=plan_approval`) until a 4-section plan is approved. Prefer dedicated read/search tools (`read_file`, `list_dir`, `orch_consult_role`) or simple read-only commands (`ls`, `find`, `rg`, `git status/log/diff`) without `$(...)`, redirections, or scripts; a denied shell call on some ACP agents aborts the turn immediately.',
          '- Explore the codebase/architecture read-only (you may consult `@explorer` / `@oracle` / `@council`), then call `orch_save_plan` with all 4 sections (`## 问题分析`, `## 实施步骤`, `## 风险与应对`, `## 验收标准`) and highlight key tradeoffs for user approval (`Ctrl+P` / `$approve`). Do NOT write code before approval.',
        ].join('\n');
      }
      return [
        `## Task Launch Preset: $epic (${task.code} · 方案已批准)`,
        '- Plan approval gate is cleared. Split into validated DAG subtasks (`orch_set_subtasks`), assign specialist roles/workers (`orch_assign_worker`), execute (`orch_run_task`), verify end-to-end, and close via the single-round **Delivery Wrap-up Protocol** before calling `orch_complete_task` with concrete `verificationSummary`.',
      ].join('\n');

    case 'research':
      if (effectiveGate === 'readonly_only') {
        return [
          `## Task Launch Preset: $research (只读调研 · ${task.code} · 全程工作区只读)`,
          '- This task was launched as a **pure read-only research / reconnaissance task**.',
          '- **Workspace writes/edits and mutating or complex shell commands are mechanically locked** (`phaseGate=readonly_only`). Never modify repository files or run mutating/complex shell commands (avoid `$(...)`, redirections, or scripts); prefer dedicated read/search tools (`read_file`, `list_dir`, `orch_consult_role`) or simple read-only commands.',
          '- Gather firsthand evidence from code/docs (you may call `orch_consult_role` with `explorer`/`oracle` or `orch_convene_council`), then deliver a crisp findings report with exact file/symbol citations, tradeoffs, and clear recommendations (use `- [1] ...` / `- [2] ...` if proposing concrete next actions).',
          '- Save a checkpoint and call `orch_complete_task` once the research question is answered.',
        ].join('\n');
      }
      return [
        `## Task Launch Preset: $research (${task.code} · 已解锁执行)`,
        '- Read-only lock was explicitly lifted (`phaseGate=none`). Proceed according to the updated task policy.',
      ].join('\n');
  }
}

/**
 * Lightweight non-persisted per-turn directive for continuing ACP sessions whenever
 * a task's effective phase gate changes between turns (since `@harnix/acp` omits
 * `systemPrompt` once session history has been replayed).
 */
export function buildAcpTurnPhaseGateDirective(
  currentGate: TaskPhaseGate,
  previousGate: TaskPhaseGate | undefined,
): string | undefined {
  if (currentGate === previousGate) return undefined;
  if (currentGate === 'none' && previousGate && previousGate !== 'none') {
    return [`[Task Phase Gate Unlocked: ${previousGate} -> none]`, t('prompt.gate.unlocked')].join('\n');
  }
  if (currentGate === 'plan_approval') {
    return ['[Task Phase Gate Active: plan_approval]', t('prompt.gate.planApproval')].join('\n');
  }
  if (currentGate === 'readonly_only') {
    return ['[Task Phase Gate Active: readonly_only]', t('prompt.gate.readonlyOnly')].join('\n');
  }
  return undefined;
}
