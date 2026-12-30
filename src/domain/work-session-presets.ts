import { t } from '../i18n/index.js';
import type { DomainDeliveryMode, DomainMergeStrategy } from './domain-policy.js';
import { resolvePromptSlimEnabled } from './efficiency-flags.js';
import type { SpecialistRoleId } from './roles.js';
import type { DeliveryMode } from './types.js';
import {
  DEFAULT_SESSION_STYLE,
  isWorkSessionPreset,
  resolveEffectiveComplexity,
  resolveEffectivePhaseGate,
  resolveWorkSessionPolicy,
  type SessionStyle,
  type TaskComplexity,
  type WorkflowStep,
  type WorkflowStepGate,
  type WorkSessionPhaseGate,
  type WorkSessionPolicy,
  type WorkSessionPolicyPatch,
  type WorkSessionPreset,
  type WorkSessionStatus,
} from './work-session-state-machine.js';
import { extractSuggestedSessionTitle } from './work-session-search.js';

export interface WorkflowStepTemplate {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly gate: WorkflowStepGate;
  readonly required: boolean;
  readonly allowDirectExecution: boolean;
  readonly recommendedRoles?: readonly SpecialistRoleId[];
}

export const WORKFLOW_STEP_PRESET_TEMPLATES: Readonly<
  Record<WorkSessionPreset, readonly WorkflowStepTemplate[]>
> = {
  ship: [
    {
      id: 'execute_and_verify',
      title: '直接实施与最小验证',
      kind: 'execute',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['fixer'],
    },
  ],
  fix: [
    {
      id: 'reproduce',
      title: '复现取证',
      kind: 'reproduce',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['explorer'],
    },
    {
      id: 'diagnose',
      title: '根因定位',
      kind: 'diagnose',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['explorer', 'oracle'],
    },
    {
      id: 'fix',
      title: '最小修复',
      kind: 'implement',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['fixer'],
    },
    {
      id: 'verify',
      title: '回归验收',
      kind: 'verify',
      gate: 'verify_evidence',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['reviewer'],
    },
  ],
  shape: [
    {
      id: 'align',
      title: '意图与方案对齐',
      kind: 'align',
      gate: 'user_confirm',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['explorer', 'oracle'],
    },
    {
      id: 'plan_tasks',
      title: '细化步骤与任务',
      kind: 'plan',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
    },
    {
      id: 'execute',
      title: '实施推进',
      kind: 'implement',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['fixer', 'designer'],
    },
    {
      id: 'verify',
      title: '严格验收',
      kind: 'verify',
      gate: 'verify_evidence',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['reviewer'],
    },
  ],
  epic: [
    {
      id: 'explore',
      title: '只读架构探查',
      kind: 'explore',
      gate: 'readonly',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['explorer', 'oracle'],
    },
    {
      id: 'plan',
      title: '4 段方案审批',
      kind: 'plan',
      gate: 'plan_approval',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['oracle', 'reviewer'],
    },
    {
      id: 'execute_tasks',
      title: '拆解 Task 与波次监督执行',
      kind: 'execute_tasks',
      gate: 'none',
      required: true,
      allowDirectExecution: false,
      recommendedRoles: ['fixer', 'designer'],
    },
    {
      id: 'review_verify',
      title: '独立评审与严格验收',
      kind: 'verify',
      gate: 'verify_evidence',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['reviewer'],
    },
    {
      id: 'wrapup',
      title: '收尾沉淀',
      kind: 'wrapup',
      gate: 'none',
      required: false,
      allowDirectExecution: true,
    },
  ],
  research: [
    {
      id: 'explore',
      title: '一手只读取证',
      kind: 'explore',
      gate: 'readonly',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['explorer'],
    },
    {
      id: 'synthesize',
      title: '结构化结论简报',
      kind: 'synthesize',
      gate: 'readonly',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['oracle'],
    },
  ],
  quick: [
    {
      id: 'execute_quick',
      title: '轻活快办',
      kind: 'execute',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['helper'],
    },
  ],
};

export const GENERIC_COMPLEXITY_STEP_TEMPLATES: Readonly<
  Record<Exclude<TaskComplexity, 'simple'>, readonly WorkflowStepTemplate[]>
> = {
  medium: [
    {
      id: 'analyze',
      title: '摸底与拆分要点',
      kind: 'explore',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['explorer', 'oracle'],
    },
    {
      id: 'execute',
      title: '实施与按需委派 Task',
      kind: 'implement',
      gate: 'none',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['fixer', 'designer'],
    },
    {
      id: 'verify',
      title: '验证与收尾',
      kind: 'verify',
      gate: 'verify_evidence',
      required: true,
      allowDirectExecution: true,
      recommendedRoles: ['reviewer'],
    },
  ],
  complex: WORKFLOW_STEP_PRESET_TEMPLATES.epic,
};

export function getWorkflowStepTemplates(
  policy: WorkSessionPolicy,
): readonly WorkflowStepTemplate[] | undefined {
  const effectiveComplexity = resolveEffectiveComplexity(policy);
  if (policy.preset) {
    if (policy.preset === 'ship' && effectiveComplexity !== 'simple') {
      return GENERIC_COMPLEXITY_STEP_TEMPLATES[effectiveComplexity];
    }
    return WORKFLOW_STEP_PRESET_TEMPLATES[policy.preset];
  }
  if (effectiveComplexity === 'medium' || effectiveComplexity === 'complex') {
    return GENERIC_COMPLEXITY_STEP_TEMPLATES[effectiveComplexity];
  }
  return undefined;
}

export function buildInitialWorkflowSteps(
  policy: WorkSessionPolicy,
  nowIsoStr = new Date().toISOString(),
): WorkflowStep[] | undefined {
  const templates = getWorkflowStepTemplates(policy);
  if (!templates || templates.length === 0) return undefined;
  return templates.map((tpl, idx) => ({
    id: tpl.id,
    title: tpl.title,
    kind: tpl.kind,
    gate: tpl.gate,
    required: tpl.required,
    allowDirectExecution: tpl.allowDirectExecution,
    ...(tpl.recommendedRoles && tpl.recommendedRoles.length > 0
      ? { recommendedRoles: [...tpl.recommendedRoles] }
      : {}),
    status: idx === 0 ? 'in_progress' : 'pending',
    ...(idx === 0 ? { startedAt: nowIsoStr } : {}),
  }));
}

export function mergeWorkflowStepsForPolicyChange(
  existing: readonly WorkflowStep[] | undefined,
  nextPolicy: WorkSessionPolicy,
  nowIsoStr = new Date().toISOString(),
): WorkflowStep[] | undefined {
  const templates = getWorkflowStepTemplates(nextPolicy);
  if (!templates || templates.length === 0) {
    return existing ? [...existing] : undefined;
  }
  const byId = new Map((existing ?? []).map((s) => [s.id, s]));
  let hasActive = false;
  const merged: WorkflowStep[] = templates.map((tpl) => {
    const prev = byId.get(tpl.id);
    if (prev) {
      if (prev.status === 'in_progress' || prev.status === 'waiting') {
        hasActive = true;
      }
      return {
        ...prev,
        title: tpl.title,
        kind: tpl.kind,
        gate: tpl.gate,
        required: tpl.required,
        allowDirectExecution: tpl.allowDirectExecution,
        ...(tpl.recommendedRoles && tpl.recommendedRoles.length > 0
          ? { recommendedRoles: [...tpl.recommendedRoles] }
          : {}),
      };
    }
    return {
      id: tpl.id,
      title: tpl.title,
      kind: tpl.kind,
      gate: tpl.gate,
      required: tpl.required,
      allowDirectExecution: tpl.allowDirectExecution,
      ...(tpl.recommendedRoles && tpl.recommendedRoles.length > 0
        ? { recommendedRoles: [...tpl.recommendedRoles] }
        : {}),
      status: 'pending',
    };
  });

  if (!hasActive) {
    const firstPendingIdx = merged.findIndex((s) => s.status === 'pending');
    if (firstPendingIdx >= 0) {
      merged[firstPendingIdx] = {
        ...merged[firstPendingIdx]!,
        status: 'in_progress',
        startedAt: merged[firstPendingIdx]!.startedAt ?? nowIsoStr,
      };
    }
  }
  return merged;
}

export function getActiveWorkflowStep(
  steps?: readonly WorkflowStep[],
): WorkflowStep | undefined {
  if (!steps || steps.length === 0) return undefined;
  return (
    steps.find((s) => s.status === 'in_progress' || s.status === 'waiting') ??
    steps.find((s) => s.status === 'pending')
  );
}

export function listIncompleteRequiredWorkflowSteps(
  steps?: readonly WorkflowStep[],
): WorkflowStep[] {
  if (!steps || steps.length === 0) return [];
  return steps.filter((s) => s.required && s.status !== 'done' && s.status !== 'skipped');
}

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
  {
    id: 'quick',
    command: 'quick',
    titleZh: '快办',
    argumentHint: '<轻活目标> [:: <补充说明>]',
    description: '快办（简单短平快轻活）：由 @helper 角色低思考单层直执行，默认不建 worktree（支持 --worktree）',
    usage: 'Usage: $quick <轻活目标> [:: <补充说明>]',
    policy: {
      preset: 'quick',
      phaseGate: 'none',
      verificationMode: 'quick',
      noWorktree: true,
    },
    routeReason: '快办预设（$quick）：由 @helper 角色低思考单层直执行短平快轻活。',
    initialNextAction: 'Handle the quick task directly with minimal overhead and complete cleanly.',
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
  quick: WORK_SESSION_LAUNCH_PRESETS[5]!,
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

export function buildDangerousActionGuardLines(options?: {
  readonly slim?: boolean;
}): readonly string[] {
  const slim = options?.slim ?? resolvePromptSlimEnabled();
  if (slim) {
    return [
      '- **Dangerous & Irreversible Action Guard**: Never execute without explicit user confirmation in this session: remote publish/push (`git push`, `grepom push`, `publish`, `gh/glab merge`), destructive git (`reset --hard`, `clean -f`, `branch -D`, `checkout --`, `restore` without `--staged`, `stash drop|clear`, `tag -d`), recursive/disk delete (`rm -rf`, `find -delete`, `shred`, `mkfs`, `dd`), destructive DB (`DROP`/`TRUNCATE`/unfiltered `DELETE`/`FLUSH*`), infra/deploy mutations (`kubectl`/`helm`/`docker rm|down|prune`/`terraform`/`systemctl`), or privilege/guard bypass (`sudo`, `curl|sh`, `permissionMode=auto`, `dangerGuard=false`). Stop first with numbered options (`- [1]`/`- [2]`); if denied by runtime guard, never work around—report and hand back.',
    ];
  }
  return [
    '- **Dangerous & Irreversible Action Guard (mandatory confirmation baseline)**:',
    '  - Never execute risky or irreversible operations without explicit user confirmation in the current session: remote publishing/pushing (`git push`, `grepom push`, `npm/pnpm/yarn/cargo publish`, `twine upload`, `docker push`, `gh release`, `gh pr merge`, `glab mr merge`), destructive Git history/working-tree commands (`git reset --hard`, `git clean -f`, `git branch -D`, `git checkout -- <path>`, `git restore` without `--staged`, `git stash drop|clear`, `git tag -d`), recursive/disk deletions (`rm -rf`/`-r`, `find -delete`, `shred`, `mkfs`, `dd of=`), destructive database operations (`DROP`, `TRUNCATE`, unfiltered `DELETE FROM`, `ALTER TABLE ... DROP`, `FLUSHALL`/`FLUSHDB`), infrastructure/deploy mutations (`kubectl delete|apply|drain|rollout`, `helm install|upgrade|uninstall|rollback`, `docker rm|rmi|prune|compose down`, `terraform|pulumi apply|destroy`, `systemctl stop|disable`), or privilege/guard escalation (`sudo`, `curl|wget ... | sh`, switching `permissionMode` to `auto`, or turning off `dangerGuard`).',
    '  - Stop BEFORE executing any such command: wait for explicit user confirmation by ending the turn cleanly and presenting concrete numbered options (`- [1] ...` / `- [2] ...`) for the user to approve via `$do` or `Ctrl+N` Inbox.',
    '  - `orc` also enforces a runtime permission guard on these actions (requiring per-call interactive approval and failing closed when no interactive channel exists). If a command is denied by the guard, do **NOT** attempt workarounds, shell wrappers, or guard downgrades — report the denial and hand control back to the user.',
  ];
}

export function buildNonInteractiveCliDisciplineLines(options?: {
  readonly slim?: boolean;
}): readonly string[] {
  const slim = options?.slim ?? resolvePromptSlimEnabled();
  if (slim) {
    return [
      '- **Non-interactive CLI discipline**: Background sessions/workers have no human TTY. Use `--no-pager`/`--batch`/`< /dev/null` ONLY on read-only/idempotent commands; **NEVER** pass `--yes`/`-y`/`--force`/`-f`/`-auto-approve` to bypass prompts on destructive, remote-publish, DB, or infra commands—pause for user confirmation.',
    ];
  }
  return [
    '- **Non-interactive CLI discipline (background sessions & task workers)**: Background work sessions and task workers have NO human attached to a terminal even if an ACP runner allocates a PTY. Pass non-interactive flags (`--no-pager`, `--batch`, `--non-interactive`) or redirect `< /dev/null` ONLY for **read-only or idempotent** commands that could hang on a pager or stdin prompt. **NEVER** pass `--yes`, `-y`, `--force`, `-f`, or `-auto-approve` to bypass confirmation prompts on destructive, remote-publishing, database, or infrastructure-mutating commands — pause and hand those actions back to the user instead.',
  ];
}

export interface DeliveryWrapupProtocolOptions {
  readonly mergeStrategy?: DomainMergeStrategy;
  readonly protectDefaultBranch?: boolean;
  readonly releaseStages?: readonly string[];
  readonly approvalRequiredStages?: readonly string[];
  readonly reviewRequiredBeforeDelivery?: boolean;
  readonly requireTrackerUpdate?: boolean;
  readonly slim?: boolean;
}

export function buildDeliveryWrapupProtocolLines(
  deliveryMode: DeliveryMode | DomainDeliveryMode = 'auto_local_confirm_remote',
  options?: DeliveryWrapupProtocolOptions,
): readonly string[] {
  const slim = options?.slim ?? resolvePromptSlimEnabled();
  const protectDefaultBranch =
    options?.protectDefaultBranch ?? (deliveryMode === 'mr_required');
  const mergeStrategy: DomainMergeStrategy =
    options?.mergeStrategy ?? (deliveryMode === 'mr_required' ? 'mr_only' : 'direct_merge');
  const extraStageLines: string[] = [];
  if (options?.reviewRequiredBeforeDelivery) {
    extraStageLines.push(
      slim
        ? '  - **Pre-Delivery Review Gate**: Read-only review required before push/MR or `session_complete`.'
        : '  - **Pre-Delivery Review Gate**: This domain requires a read-only code review before delivery (`review.requiredBeforeDelivery=true`). Run or confirm review findings before pushing/opening MR or calling `session_complete`.',
    );
  }
  if (options?.releaseStages && options.releaseStages.length > 0) {
    extraStageLines.push(
      slim
        ? `  - **Domain Release Stages**: ${options.releaseStages.map((s) => `\`${s}\``).join(' → ')}.`
        : `  - **Domain Release Stages**: Follow the configured release pipeline in order: ${options.releaseStages.map((s) => `\`${s}\``).join(' → ')}.`,
    );
  }
  if (options?.approvalRequiredStages && options.approvalRequiredStages.length > 0) {
    extraStageLines.push(
      slim
        ? `  - **Approval-Required Release Stages**: Confirm before: ${options.approvalRequiredStages.map((s) => `\`${s}\``).join(', ')}.`
        : `  - **Approval-Required Release Stages**: Stop and obtain explicit user confirmation before executing any of: ${options.approvalRequiredStages.map((s) => `\`${s}\``).join(', ')}.`,
    );
  }
  if (options?.requireTrackerUpdate) {
    extraStageLines.push(
      slim
        ? '  - **External Tracker Update Required**: Verify/propose tracker update before `session_complete`.'
        : '  - **External Tracker Update Required**: Before closing (`session_complete`), verify or propose the required external tracker status/comment update (`postCompletion.requireTrackerUpdate=true`).',
    );
  }

  if (slim) {
    if (deliveryMode === 'mr_required') {
      return [
        `- **Delivery Wrap-up Protocol (\`deliveryMode=mr_required\` · \`mergeStrategy=${mergeStrategy}\` · protected=${protectDefaultBranch ? 'on' : 'off'})**:`,
        '  - **NEVER merge directly into or push directly to the default branch (`main`/`master`)**: commit scoped changes on an isolated branch, audit once read-only (status, secret-scan, target MR), and hold in `waiting` to confirm push + MR/PR in ONE round (`- [1] (推荐)` full MR chain, `- [2]` unified wrap-up, `- [3]` local branch only). Close via `session_complete` once confirmed (pass `force: true` with reason if closing before MR merge).',
        ...extraStageLines,
      ];
    }
    if (deliveryMode === 'auto_all') {
      return [
        `- **Delivery Wrap-up Protocol (\`deliveryMode=auto_all\`${protectDefaultBranch ? ' · Protected Default Branch' : ''})**:`,
        protectDefaultBranch
          ? '  - **Protected Default Branch**: Commit on feature branch and confirm MR/PR merge; never push/merge directly to default branch. Still confirm high-risk external actions (deploy/migration/release).'
          : '  - After clean verification, complete local commit/merge and secret-scanned routine push, then call `session_complete` with `verificationSummary`; still confirm high-risk external actions (deploy/migration/release).',
        ...extraStageLines,
      ];
    }
    if (deliveryMode === 'confirm_all') {
      return [
        '- **Delivery Wrap-up Protocol (`deliveryMode=confirm_all` · single-round confirmation)**:',
        '  - While uncommitted, unmerged, unpushed changes remain, do **NOT** call `session_complete`—end in `waiting`. **Audit once read-only before asking** (dirty/junk files, branch/remote state, secret-scan, rebuild/cleanup, release signals).',
        '  - **Bundle the full routine chain into ONE explicit choice**: `- [1] (推荐)` complete end-to-end delivery (commit → merge → rebuild/cleanup → secret-scan & push), `- [2] 交付并自动启动统一收尾（知识总结 + Skill 优化 + orc 优化）`, plus narrower fallbacks (`- [3]` local only); keep high-risk actions separate. **Multi-repo two-phase parallel delivery**: Phase 1 parallel `@helper` scan+commit+push, Phase 2 batch MR/tracker. **Concurrent-session isolation**: prefer the dedicated `git_push` tool (or standalone literal `git [-C <repo>] push <remote> <40-char-sha>:refs/heads/<branch>`, no `&&`/env vars/force). Include `**Usage**：` if user-facing, then call `session_complete`.',
        ...extraStageLines,
      ];
    }
    return [
      `- **Delivery Wrap-up Protocol (\`deliveryMode=auto_local_confirm_remote\`${protectDefaultBranch ? ' · Protected Default Branch' : ''})**:`,
      protectDefaultBranch
        ? '  - **Protected Default Branch**: Commit clean scoped changes on session branch (never auto-merge/push default branch); while uncommitted, unmerged, unpushed changes remain, do **NOT** call `session_complete`—hold in `waiting` for ONE remote/MR confirmation round.'
        : '  - While uncommitted, unmerged, unpushed changes remain, `session_complete` gates delivery. After clean verification with no conflicts/destructive ops, **automatically complete local Git delivery** (commit scoped changes + clean merge to default branch + cleanup). If purely local (`hasRemote=false`), call `session_complete` directly; if unpushed/remote/external actions remain, do **NOT** call `session_complete`—end in `waiting`.',
      '  - **Audit once read-only before asking** and **Bundle the full routine chain into ONE explicit choice**: `- [1] (推荐)` secret-scan & push + remaining cleanup, `- [2] 交付并自动启动统一收尾（知识总结 + Skill 优化 + orc 优化）`, `- [3]` 暂不推送; keep high-risk actions separate. **Multi-repo two-phase parallel delivery**: Phase 1 parallel `@helper` scan+commit+push, Phase 2 batch MR/tracker. **Concurrent-session isolation**: prefer the dedicated `git_push` tool (or standalone literal `git [-C <repo>] push <remote> <40-char-sha>:refs/heads/<branch>`, no `&&`/env vars/force). Include `**Usage**：` if user-facing, then call `session_complete`.',
      ...extraStageLines,
    ];
  }

  if (deliveryMode === 'mr_required') {
    return [
      `- **Delivery Wrap-up Protocol (\`deliveryMode=mr_required\` · \`mergeStrategy=${mergeStrategy}\` · protected default branch=${protectDefaultBranch ? 'on' : 'off'})**:`,
      '  - **NEVER merge directly into or push directly to the default branch (`main`/`master`)**: Keep all work committed on an isolated feature/worktree branch and deliver via Merge Request / Pull Request only.',
      '  - Distinguish local build/test pass from actual delivery. After verification passes, commit scoped changes on the session branch (excluding temp/junk files), audit read-only once (branch status, secret-scan pre-check, target MR branch, release stages), and hold in `waiting` to confirm pushing the branch + creating/updating the MR/PR (and any configured release stages) in ONE confirmation round.',
      '  - **Bundle the MR delivery chain into ONE explicit choice**: Put `- [1] (推荐)` with the concrete branch delivery steps (secret-scan → push feature branch → open/update MR/PR targeting default branch), paired with `- [2]` combined unified wrap-up and narrower fallbacks (e.g. `- [3]` commit locally on branch only without pushing/MR). Keep approval-gated release stages separate for explicit confirmation.',
      '  - **Execute approved MR steps and close cleanly**: Once confirmed steps succeed (MR opened/updated and verified), record `verificationSummary` and call `session_complete` (pass `force: true` with an explicit reason only if the user approved closing while the branch remains unmerged into the default branch awaiting MR review).',
      ...extraStageLines,
    ];
  }

  if (deliveryMode === 'auto_all') {
    return [
      `- **Delivery Wrap-up Protocol (\`deliveryMode=auto_all\` · streamlined routine delivery${protectDefaultBranch ? ' · default branch protected' : ''})**:`,
      protectDefaultBranch
        ? '  - **Protected Default Branch**: Even under `auto_all`, do NOT directly merge into or push to the protected default branch; commit on the feature branch and confirm MR/PR merge when needed.'
        : '  - After verification passes cleanly with no conflicts or destructive Git operations, complete local commit/merge and routine remote push after passing secret-scan pre-check, then call `session_complete` with concrete `verificationSummary`.',
      '  - Still stop and require explicit user confirmation before any irreversible/high-risk external action (production deploy, DB migration, release/tag publish, or any approval-required release stage).',
      ...extraStageLines,
    ];
  }

  if (deliveryMode === 'confirm_all') {
    return [
      '- **Delivery Wrap-up Protocol (`deliveryMode=confirm_all` · single-round confirmation, no serial drip)**:',
      '  - Distinguish local build/test pass from actual delivery. If workspace code changes remain uncommitted, unmerged, unpushed, or awaiting local rebuild/reload/deploy, do **NOT** call `session_complete` — finish the turn in `waiting` (`session_complete` enforces a Git delivery gate and keeps premature completions in `waiting` unless `force: true` is passed after explicit confirmation).',
      '  - **Audit once read-only before asking**: Inspect every touched repo/worktree in one read-only pass — dirty/untracked files (explicitly flag junk/symlinks to exclude), target default branch state, remote sync status, available read-only secret-scan pre-check (e.g. `grepom scan` when pushing is planned), local rebuild/install/reload activation steps, worktree/temp-branch cleanup, and release/deploy/migration signals.',
      '  - **Bundle the full routine chain into ONE explicit choice**: Never split `commit + merge + build/cleanup` and `scan + push` across separate turns. Put the complete end-to-end delivery chain inside `- [1] (推荐)` and enumerate every gated step explicitly so one selection grants clear authorization without hidden scope creep (e.g. commit excluding junk → merge into default branch → rebuild/reload & remove clean worktree/temp branch → secret-scan & push to `origin/<default>`), paired with an optional combined choice such as `- [2] 交付并自动启动统一收尾（知识总结 + Skill 优化 + orc 优化）` and narrower fallbacks (`- [3]` local commit/merge/build without push, `- [4]` commit to session branch only). Keep optional high-risk external actions (tag/release, deploy, prod DB migration) as separate numbered options for multi-select (e.g. `$do 1,5`).',
      '  - **Execute end-to-end and close once confirmed**: Run all approved steps (with secret scan before push), verify clean state, then call `session_complete` with concrete `verificationSummary`. When the completed work introduces or changes user-facing features, commands, shortcuts, or configuration, include a concise `**Usage**：` section (concrete commands, shortcuts, config keys, or activation steps) in the final reply; omit it when not applicable.',
      '  - **Multi-repo two-phase parallel delivery**: When confirmed delivery spans multiple repositories (or repo worktrees) in an orchestrated WorkSession, split execution into two waves via async `task_dispatch` + `task_wait(maxWaitMs=120000)`: **Phase 1** dispatches one `@helper` task per repository in parallel to run incremental secret scan + `commit` + `push` (escalating to `@fixer` only for non-trivial merge conflicts or build/test failures); **Phase 2** waits for all Phase 1 tasks to complete, then dispatches a single `@helper` task to batch-create/update MR/PRs and update external issue trackers/comments.',
      '  - **Concurrent-session isolation & managed push**: After user confirmation, prefer calling the dedicated `git_push` tool (which runs pre-checks, pushes only this session’s authorized 40-char SHA without shell assembly, and verifies remote readback). When falling back to shell, run each `git push` as a standalone literal command (`git [-C <abs-repo-path>] push <remote> <40-char-sha>:refs/heads/<default>`) in its own tool call—NEVER combine with `&&`/`;`/`|`/env-var prefixes/`$VAR` or force flags; run secret scan and post-push checks in separate calls. If an unrelated commit from another parallel session appears on the default branch, note the foreign commit in one informational line and do **NOT** propose pushing another session’s commit as a follow-up option. Once this session’s own delivery is closed, call `session_complete` (pass `force: true` with an explicit reason if only an unrelated foreign commit remains unpushed).',
      ...extraStageLines,
    ];
  }

  return [
    `- **Delivery Wrap-up Protocol (\`deliveryMode=auto_local_confirm_remote\` · ${protectDefaultBranch ? 'protected default branch · commit on branch & confirm remote/MR once' : 'auto local commit/merge, confirm remote publish once'})**:`,
    protectDefaultBranch
      ? '  - **Protected Default Branch**: Do NOT automatically merge into or push to the default branch. You may commit clean scoped changes on the isolated session branch, then hold in `waiting` to confirm branch push / MR creation in ONE confirmation round.'
      : '  - Distinguish local build/test pass from actual delivery (`session_complete` enforces a Git delivery gate while uncommitted, unmerged, unpushed changes remain). After verification passes, if workspace changes are clean, conflict-free, and involve **no** destructive Git commands or remote/external mutations, **automatically complete local Git delivery** without pausing to ask first: commit scoped changes inside the worktree/branch (excluding temp/junk files) and merge cleanly into the local default branch (removing clean worktree/temp branch when appropriate).',
    '  - **Close directly if purely local, hold once before remote publish**: If all touched repos have **no remote** (`hasRemote=false`) and no external actions remain after local commit/merge, call `session_complete` directly with concrete `verificationSummary`. If any repo has **unpushed commits** (`unpushed_commits`) or requires remote push / PR / MR / tag / release / deploy / external mutations, do **NOT** push yet and do **NOT** call `session_complete` — finish the turn in `waiting` and bundle the remaining remote delivery into ONE confirmation round.',
    '  - **Audit once read-only before asking**: Inspect every touched repo/worktree in one read-only pass — unpushed commits, available read-only secret-scan pre-check (e.g. `grepom scan` before push), local rebuild/install/reload activation steps, clean worktree/temp-branch cleanup, and release/deploy/migration signals.',
    '  - **Bundle the full routine chain into ONE explicit choice (+ optional unified wrap-up combo)**: Put the complete remaining delivery chain inside `- [1] (推荐)` and enumerate every gated step explicitly (e.g. secret-scan & push to `origin/<default>` + any remaining local rebuild/cleanup), paired with an optional combined choice such as `- [2] 交付并自动启动统一收尾（知识总结 + Skill 优化 + orc 优化）` and narrower fallbacks (e.g. `- [3]` 暂不推送，仅保留本地提交). Keep optional high-risk external actions (tag/release, deploy, prod DB migration) as separate numbered options for multi-select (e.g. `$do 1,4`).',
    '  - **Execute end-to-end and close once confirmed**: Run all approved steps (with secret scan before push), verify clean state, then call `session_complete` with concrete `verificationSummary`. When the completed work introduces or changes user-facing features, commands, shortcuts, or configuration, include a concise `**Usage**：` section (concrete commands, shortcuts, config keys, or activation steps) in the final reply; omit it when not applicable.',
    '  - **Multi-repo two-phase parallel delivery**: When confirmed delivery spans multiple repositories (or repo worktrees) in an orchestrated WorkSession, split execution into two waves via async `task_dispatch` + `task_wait(maxWaitMs=120000)`: **Phase 1** dispatches one `@helper` task per repository in parallel to run incremental secret scan + `commit` + `push` (escalating to `@fixer` only for non-trivial merge conflicts or build/test failures); **Phase 2** waits for all Phase 1 tasks to complete, then dispatches a single `@helper` task to batch-create/update MR/PRs and update external issue trackers/comments.',
    '  - **Concurrent-session isolation & managed push**: After user confirmation, prefer calling the dedicated `git_push` tool (which runs pre-checks, pushes only this session’s authorized 40-char SHA without shell assembly, and verifies remote readback). When falling back to shell, run each `git push` as a standalone literal command (`git [-C <abs-repo-path>] push <remote> <40-char-sha>:refs/heads/<default>`) in its own tool call—NEVER combine with `&&`/`;`/`|`/env-var prefixes/`$VAR` or force flags; run secret scan and post-push checks in separate calls. If an unrelated commit from another parallel session appears on the default branch, note the foreign commit in one informational line and do **NOT** propose pushing another session’s commit as a follow-up option. Once this session’s own delivery is closed, call `session_complete` (pass `force: true` with an explicit reason if only an unrelated foreign commit remains unpushed).',
    ...extraStageLines,
  ];
}

export function buildWorkSessionPresetSystemDirective(
  session: {
    readonly code: string;
    readonly status: WorkSessionStatus;
    readonly policy: WorkSessionPolicy;
  },
  ctx?: { readonly hasApprovedPlan?: boolean; readonly isFirstTurn?: boolean; readonly slim?: boolean },
): string | undefined {
  const preset = session.policy.preset;
  if (!preset) return undefined;
  const effectiveGate = resolveEffectivePhaseGate(session, ctx);
  const slim = ctx?.slim ?? resolvePromptSlimEnabled();

  if (slim) {
    switch (preset) {
      case 'ship':
        return [
          `## Work Session Preset: $ship (快交付 · ${session.code})`,
          '- Clear scoped delivery: skip 4-section plan; decompose writes/execution into 1–2 role tasks (`@fixer`/`@designer`) via `task_set_tree` + async dispatch, or answer any pure question or lightweight read-only lookup directly.',
          '- Follow **Delivery Wrap-up Protocol** while uncommitted/unmerged/unpushed changes remain (route mechanical delivery to `@helper`); otherwise call `session_complete`.',
        ].join('\n');
      case 'shape':
        if (ctx?.isFirstTurn) {
          return [
            `## Work Session Preset: $shape (先对齐 · ${session.code} · 首轮只读护栏)`,
            '- Turn 1 writes/mutating commands locked (unlocks on Turn 2 confirmation). Inspect read-only and end in `waiting` with: 1. 意图理解 2. 方案要点 3. 2–3 编号确认选项 (`- [1] (推荐)` / `- [2]`).',
          ].join('\n');
        }
        return [
          `## Work Session Preset: $shape (${session.code} · 意图已对齐)`,
          '- Guardrail unlocked: delegate confirmed work via role tasks, adapt per wave, and close via **Delivery Wrap-up Protocol**.',
        ].join('\n');
      case 'fix':
        return [
          `## Work Session Preset: $fix (查因修复 · ${session.code})`,
          '- Reproduce & root-cause (`@explorer`/`@oracle`) → minimal fix + regression test (`@fixer`) → verify (`@reviewer`), then close via **Delivery Wrap-up Protocol** + `session_complete`.',
        ].join('\n');
      case 'epic':
        if (effectiveGate === 'plan_approval') {
          return [
            `## Work Session Preset: $epic (重编排 · ${session.code} · 审批前禁写工作区)`,
            '- `phaseGate=plan_approval`: writes/mutating commands locked until 4-section plan (`## 问题分析`/`## 实施步骤`/`## 风险与应对`/`## 验收标准`) is saved via `session_save_plan` and approved.',
          ].join('\n');
        }
        return [
          `## Work Session Preset: $epic (${session.code} · 方案已批准)`,
          '- Plan approved: supervise DAG waves, advance workflow steps (`session_advance_step`), verify end-to-end, and close via **Delivery Wrap-up Protocol**.',
        ].join('\n');
      case 'research':
        if (effectiveGate === 'readonly_only') {
          return [
            `## Work Session Preset: $research (只读调研 · ${session.code} · 全程工作区只读)`,
            '- `phaseGate=readonly_only`: no workspace edits. Answer lightweight/focused read-only questions directly or delegate deep research to `@explorer`/`@oracle`, cite exact files/symbols, and call `session_complete`.',
          ].join('\n');
        }
        return [
          `## Work Session Preset: $research (${session.code} · 已解锁执行)`,
          '- Read-only lock lifted (`phaseGate=none`); proceed per updated policy.',
        ].join('\n');
      case 'quick':
        return [
          `## Work Session Preset: $quick (快办 · ${session.code})`,
          '- Single-layer direct execution (`@helper`): handle directly without Layer 3 Tasks (`task_set_tree`/`task_run`), escalate to `$ship`/`$fix`/`$shape` if complex, obey **Delivery Wrap-up Protocol** & **Dangerous & Irreversible Action Guard**, then call `session_complete`.',
        ].join('\n');
    }
  }

  switch (preset) {
    case 'ship':
      return [
        `## Work Session Preset: $ship (快交付 · ${session.code})`,
        '- Explicitly launched as a **clear, scoped fast-ship work session**.',
        '- For clearly scoped code changes or execution tasks, skip heavy 4-section plan ceremonies and keep lightweight **orchestration-only** delegation: decompose into 1–2 concise role-assigned tasks (e.g. `T1` assigned to `@fixer` or `@designer` for implementation + targeted verification) via `task_set_tree`, execute with `task_run({ mode: "next_wave" })`, and dynamically adjust if failures or new findings arise.',
        '- If the request is actually a pure question or lightweight read-only lookup that needs no code changes, answer directly in the WorkSession main process (using read-only tools only) and call `session_complete` to deliver — no tasks or `task_run` required.',
        '- Follow the **Delivery Wrap-up Protocol** if workspace changes remain uncommitted/unmerged/unpushed (route confirmed mechanical delivery chores such as commit/scan/push/MR/tracker updates to `@helper`, or non-trivial delivery fixes to `@fixer`); otherwise call `session_complete` once verified.',
      ].join('\n');

    case 'shape':
      if (ctx?.isFirstTurn) {
        return [
          `## Work Session Preset: $shape (先对齐 · ${session.code} · 首轮只读护栏)`,
          '- Launched because **intent, scope, or implementation approach needs alignment first**.',
          '- **First-turn workspace writes/edits and mutating shell commands are mechanically locked** (read-only reconnaissance only; unlocks automatically as soon as the user confirms on Turn 2 — no `$policy gate=none` or heavy `$epic` 4-section plan required).',
          '- Step 1 (alignment turn): Inspect existing code/context read-only (you may consult `@explorer` / `@oracle`) and deliver a concise **structured alignment brief** covering:',
          '  1. **意图理解**：1–2 句复述目标、范围与边界；',
          '  2. **方案要点**：关键改动点、涉及文件/模块及主要取舍或待确认项（保持轻量，无需套用 `$epic` 四段重模板）；',
          '  3. **确认选项**：2–3 个具体编号选项（`- [1] (推荐) ...` / `- [2] ...`），默认独立 worktree 实施。',
          '- End this alignment turn cleanly (`waiting`) so the user can confirm via `$do` or `Ctrl+N` Inbox.',
        ].join('\n');
      }
      return [
        `## Work Session Preset: $shape (${session.code} · 意图已对齐)`,
        '- First-turn alignment guardrail is unlocked. Orchestrate execution by decomposing confirmed work into role-assigned tasks (`task_set_tree` / `task_insert` + `task_run(mode="next_wave")`), dynamically adapting tasks based on wave outcomes, and closing via the single-round **Delivery Wrap-up Protocol**.',
      ].join('\n');

    case 'fix':
      return [
        `## Work Session Preset: $fix (查因修复 · ${session.code})`,
        '- Launched for **bug diagnosis and root-cause fixing**.',
        '- Orchestrate via role-assigned tasks: e.g. `T1(@explorer)` / `T2(@oracle)` for reproduction & root-cause evidence → `T3(@fixer)` for minimal root-cause fix + regression tests → `T4(@reviewer)` for verification; inspect each wave result and dynamically insert/replan tasks if diagnosis shifts.',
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
        '- Plan approval gate is cleared. Act as the **Task Sage / Supervisor**: decompose work into DAG tasks (`task_set_tree` / `task_insert` / `task_split`), execute wave-by-wave via `task_run(mode="next_wave")`, review worker results & proposals (`task_adopt_proposal` / `task_message`), advance preset workflow steps (`session_advance_step`), verify end-to-end, and close via the single-round **Delivery Wrap-up Protocol**.',
      ].join('\n');

    case 'research':
      if (effectiveGate === 'readonly_only') {
        return [
          `## Work Session Preset: $research (只读调研 · ${session.code} · 全程工作区只读)`,
          '- **Workspace writes/edits and mutating shell commands are mechanically locked** (`phaseGate=readonly_only`).',
          '- For lightweight/focused read-only questions and targeted checks, complete directly in the WorkSession main process with read-only tools and call `session_complete` — no need to create Tasks or dispatch Workers. Only delegate to `@explorer` / `@oracle` as needed for deep cross-module or whole-repo research.',
          '- Gather firsthand read-only evidence with exact file/symbol citations, tradeoffs, and concrete recommendations (`- [1] ...` / `- [2] ...`), then call `session_complete`.',
        ].join('\n');
      }
      return [
        `## Work Session Preset: $research (${session.code} · 已解锁执行)`,
        '- Read-only lock was explicitly lifted (`phaseGate=none`). Proceed according to the updated session policy.',
      ].join('\n');

    case 'quick':
      return [
        `## Work Session Preset: $quick (快办 · ${session.code})`,
        '- Explicitly launched as a **simple, single-layer direct-execution quick chore** (`@helper` role posture, low overhead).',
        '- Read, edit, or execute commands directly in this WorkSession and call `session_complete` once finished — do **NOT** decompose into Layer 3 Tasks (`task_set_tree` / `task_run`).',
        '- If the task uncovers cross-module complexity, deep debugging, or architectural tradeoffs, stop early and recommend upgrading to `$ship`, `$fix`, or `$shape`.',
        '- Follow the **Delivery Wrap-up Protocol** if repository changes remain uncommitted/unmerged/unpushed, and strictly obey the **Dangerous & Irreversible Action Guard**.',
      ].join('\n');
  }
}

export function buildWorkflowStepsPromptLines(
  session: {
    readonly code: string;
    readonly policy: WorkSessionPolicy;
    readonly workflowSteps?: readonly WorkflowStep[];
  },
  options?: {
    readonly slim?: boolean;
    readonly includeComplexityHeader?: boolean;
    readonly includeSteps?: boolean;
  },
): readonly string[] {
  const slim = options?.slim ?? resolvePromptSlimEnabled();
  const includeComplexityHeader = options?.includeComplexityHeader ?? true;
  const includeSteps = options?.includeSteps ?? true;
  const complexity = resolveEffectiveComplexity(session.policy);
  const steps = session.workflowSteps;
  const lines: string[] = [];

  if (includeComplexityHeader) {
    if (slim) {
      if (complexity === 'simple') {
        lines.push(
          '### Execution Complexity: `simple`',
          '- Pure read-only Q&A: answer directly and call `session_complete`; scoped edits: 1–2 role tasks (`@fixer`/`@designer`). Escalate via `session_update_policy(complexity="medium"|"complex")` if cross-module.',
        );
      } else if (complexity === 'medium') {
        lines.push(
          '### Execution Complexity: `medium`',
          '- Advance preset workflow steps in order via `session_advance_step` with `summary`/`evidence` (`session_complete` gates incomplete required steps).',
        );
      } else {
        lines.push(
          '### Execution Complexity: `complex`',
          '- Advance each preset step via `session_advance_step` (`session_complete` blocks skipped required steps or unfinished tasks) while supervising Layer 3 DAG waves.',
        );
      }
    } else if (complexity === 'simple') {
      lines.push(
        `### Execution Complexity: \`simple\` (Lightweight Orchestration)`,
        '- For pure Q&A, concept consultation, or lightweight read-only lookup: complete directly in the WorkSession main process and deliver via `session_complete` — do NOT create `task_set_tree` tasks or call `task_run` for this.',
        '- For clearly scoped code changes or execution tasks (such as `$ship`, or tasks needing file writes / build / test): keep orchestration lean (1–2 role-assigned tasks, e.g. `@fixer`/`@designer`, via `task_set_tree` + `task_run({ mode: "next_wave" })`) without multi-step ceremony.',
        '- Never edit repository files or run mutating shell commands directly inside the WorkSession — delegate write/execution work to specialist role Task Workers and dynamically adapt remaining tasks if the result reveals new findings or failures.',
        '- If you discover hidden cross-module complexity mid-way, escalate via `session_update_policy(complexity="medium"|"complex")` to activate structured workflow steps.',
      );
    } else if (complexity === 'medium') {
      lines.push(
        `### Execution Complexity: \`medium\` (Preset Workflow Steps + Role-Delegated Task Waves)`,
        '- Follow the **preset workflow steps** below in order and call `session_advance_step` after completing each step with concrete `summary`/`evidence` (`session_complete` will gate incomplete required steps).',
        '- Act strictly as the **Layer 2 Orchestrator / Task Sage**: decompose work into keyed tasks assigned to specialist roles (`@explorer`, `@oracle`, `@designer`, `@fixer`, `@reviewer`, `@helper`), dispatch wave-by-wave via `task_dispatch` + `task_wait(maxWaitMs=120000)` (or `task_run({ mode: "next_wave" })`), and dynamically adjust the remaining task list (`task_insert` / `task_split` / `task_upsert` / `task_skip` / `task_replan` / `task_retry`) based on every wave result.',
      );
    } else {
      lines.push(
        `### Execution Complexity: \`complex\` (Strict Preset Steps + Task Sage Supervision)`,
        '- You are the **Task Sage / Orchestrator (Layer 2)** strictly orchestrating **Layer 3 Role Task Workers** across the preset workflow steps below.',
        '- Advance each preset step explicitly via `session_advance_step` (`session_complete` blocks skipped required steps or unfinished active tasks).',
        '- Decompose work into a keyed, role-assigned Task DAG (`task_set_tree` / `task_insert` / `task_split` / `task_replan`), dispatch wave-by-wave via `task_run({ mode: "next_wave" })`, review every wave’s summaries/excerpts/artifacts and worker proposals (`task_adopt_proposal`), guide workers via `task_message` when needed, and dynamically mutate the remaining DAG as new facts emerge.',
      );
    }
  }

  if (includeSteps && steps && steps.length > 0 && complexity !== 'simple') {
    const active = getActiveWorkflowStep(steps);
    lines.push(
      ...(lines.length > 0 ? [''] : []),
      `#### Preset Workflow Steps (${session.code})`,
      ...steps.map((s, idx) => {
        const icon =
          s.status === 'done'
            ? '✓'
            : s.status === 'skipped'
              ? '⊘'
              : s.status === 'in_progress'
                ? '▶'
                : s.status === 'waiting'
                  ? '◷'
                  : '○';
        const reqTag = s.required ? 'required' : 'optional';
        const gateTag = s.gate !== 'none' ? ` · gate:${s.gate}` : '';
        const roleTag =
          s.recommendedRoles && s.recommendedRoles.length > 0
            ? ` · roles:${s.recommendedRoles.map((r) => `@${r}`).join(',')}`
            : '';
        const sumTag = s.summary ? ` — ${s.summary}` : '';
        return `${idx + 1}. ${icon} \`${s.id}\` ${s.title} [${s.status} · ${reqTag}${gateTag}${roleTag}]${sumTag}`;
      }),
    );
    if (active) {
      lines.push(
        `- **Current Active Step**: \`${active.id}\` (${active.title})${active.allowDirectExecution ? '' : ' — delegate implementation via Session Tasks (`task_set_tree` / `task_run`)'}. Advance with \`session_advance_step({ stepId: "${active.id}", status: "done", summary: "..." })\` once verified.`,
      );
    }
  }

  return lines;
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
