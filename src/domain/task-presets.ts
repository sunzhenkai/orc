import { extractSuggestedTaskTitle } from './task-intake.js';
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
      phaseGate: 'intent_confirm',
    }),
    routeReason: '先对齐预设（$shape）：首轮只读摸底与意图澄清（写门禁锁定），待用户拍板后再实施。',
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
    routeReason: overrides?.routeReason?.trim() || spec.routeReason,
  };
}

export interface ParsedPresetLaunchArgs {
  readonly title: string;
  readonly problem: string;
  readonly prompt: string;
}

/**
 * Parses `$<preset> <goal> [:: <details>]` cleanly while preserving full prompt context.
 */
export function parsePresetLaunchArgs(rawArg: string): ParsedPresetLaunchArgs | null {
  const trimmed = rawArg.trim();
  if (!trimmed) return null;
  const sepIdx = trimmed.indexOf('::');
  if (sepIdx >= 0) {
    const head = trimmed.slice(0, sepIdx).trim();
    const tail = trimmed.slice(sepIdx + 2).trim();
    if (!head && !tail) return null;
    const title = head ? extractSuggestedTaskTitle(head) : extractSuggestedTaskTitle(tail);
    const problem = head && tail ? `${head}\n\n${tail}` : head || tail;
    return { title, problem, prompt: problem };
  }
  return {
    title: extractSuggestedTaskTitle(trimmed),
    problem: trimmed,
    prompt: trimmed,
  };
}

export function formatTaskPresetBadge(
  policy?: Partial<TaskExecutionPolicy>,
  status?: Task['status'],
): string | undefined {
  const preset = policy?.preset;
  if (!preset) return undefined;
  const gate = policy?.phaseGate;
  if (preset === 'shape' && gate === 'intent_confirm') {
    return 'shape·待对齐';
  }
  if (
    preset === 'epic' &&
    gate === 'plan_approval' &&
    status !== 'approved' &&
    status !== 'running' &&
    status !== 'verifying' &&
    status !== 'completed'
  ) {
    return 'epic·待审';
  }
  if (preset === 'research' && gate === 'readonly_only') {
    return 'research·只读';
  }
  return preset;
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
        '- Inspect only the minimal relevant files, implement the focused change directly, run the smallest meaningful verification check, and close via `orch_complete_task` with a concise summary (or escalate via `orch_update_task_policy` only if real cross-module risk surfaces).',
      ].join('\n');

    case 'shape':
      if (effectiveGate === 'intent_confirm') {
        return [
          `## Task Launch Preset: $shape (先对齐 · ${task.code} · 写门禁已开启)`,
          '- This task was launched because **intent or solution is not yet clear**.',
          '- **Workspace writes/edits and mutating or complex shell commands are mechanically locked** (`phaseGate=intent_confirm`) until the user confirms direction. Prefer dedicated read/search tools (`read_file`, `list_dir`, `orch_consult_role`) or simple read-only commands (`ls`, `find`, `rg`, `git status/log/diff`) without `$(...)`, redirections, or scripts; do NOT modify files yet.',
          '- Step 1 (current phase): Inspect existing code/context read-only (never ask what you can verify yourself), then deliver a concise alignment brief in the user language containing:',
          '  1. **目标与边界理解**：1–3 句复述你的理解与已核实的一手现状；',
          '  2. **关键未知 / 取舍**：仅列出真正需要用户拍板的 1–3 个核心点；',
          '  3. **可选方案**：给出 2–3 个清晰选项，使用 `- [1] (推荐) ...` / `- [2] ...` 格式（便于用户直接用 `$do` 或收件箱一键拍板）。',
          '- End this alignment turn cleanly in `exploring` awaiting user confirmation.',
          '- **When the user confirms a direction in a follow-up**: immediately call `orch_update_task_policy` with `phaseGate: "none"` and pick the right complexity (`tier` / `planMode` / `executionMode` — downgrade to `simple` if trivial, keep `medium` for direct multi-step, or upgrade to `complex` for formal plan + DAG), then transition (`orch_transition_task`) and execute. If the user is only adding context and still deciding, keep `phaseGate: "intent_confirm"` and refine options without writing.',
        ].join('\n');
      }
      return [
        `## Task Launch Preset: $shape (${task.code} · 意图已对齐解锁)`,
        '- Intent confirmation gate has been unlocked (`phaseGate=none`). Proceed with execution and verification according to the current task policy.',
      ].join('\n');

    case 'fix':
      return [
        `## Task Launch Preset: $fix (查因修复 · ${task.code})`,
        '- This task was launched for **bug diagnosis and root-cause fixing**.',
        '- Phase 1 (`exploring`): Reproduce the failure or collect firsthand causal evidence from logs/tests/code BEFORE editing any files. Do not guess or patch symptoms blindly.',
        '- Phase 2 (`running`): Once root cause is proven, transition to `running`, apply the minimal root-cause fix, and check sibling call sites for the same defect class. Never weaken, skip, or delete failing assertions.',
        '- Phase 3 (`verifying → completed`): Re-run the original reproduction and affected regression checks, then call `orch_complete_task` with concrete `verificationSummary` evidence (commands + results).',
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
        '- Plan approval gate is cleared. Split into validated DAG subtasks (`orch_set_subtasks`), assign specialist roles/workers (`orch_assign_worker`), execute (`orch_run_task`), verify end-to-end, and close via `orch_complete_task` with concrete `verificationSummary`.',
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
    return [
      `[Task Phase Gate Unlocked: ${previousGate} -> none]`,
      '阶段写门禁已解除：现在允许按任务策略执行工作区修改、切换至 running 或推进后续实施。',
    ].join('\n');
  }
  if (currentGate === 'intent_confirm') {
    return [
      '[Task Phase Gate Active: intent_confirm (工作区只读)]',
      '当前处于意图与方案对齐阶段，工作区写操作及复杂/变更类 shell 命令被系统锁定（仅放行只读文件工具与简单只读查询命令，避免 `$()`/重定向）；如需开始实施，须待用户确认后调用 `orch_update_task_policy(phaseGate="none")` 解锁。',
    ].join('\n');
  }
  if (currentGate === 'plan_approval') {
    return [
      '[Task Phase Gate Active: plan_approval (审批前工作区只读)]',
      '当前处于正式方案审批前阶段，工作区写操作及复杂/变更类 shell 命令被系统锁定（仅放行只读文件工具与简单只读查询命令，避免 `$()`/重定向）；请先完成 4 段方案（`orch_save_plan`）并等待用户批准。',
    ].join('\n');
  }
  if (currentGate === 'readonly_only') {
    return [
      '[Task Phase Gate Active: readonly_only (全程工作区只读)]',
      '当前为纯只读调研任务，工作区写操作及复杂/变更类 shell 命令被系统锁定（仅放行只读文件工具与简单只读查询命令，避免 `$()`/重定向），仅做一手查证与结论回报。',
    ].join('\n');
  }
  return undefined;
}
