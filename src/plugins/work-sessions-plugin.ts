import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  expandHomeAndResolve,
  extractTouchedPathsFromRunEvents,
  extractTouchedPathsFromTools,
  inspectGitDeliveryState,
  repoDirtyPathsIntersectTouched,
  type GitRepoDeliveryStatus,
} from '../adapters/git/git-delivery-inspector.js';
import {
  reconcileAbsentActiveWorktree,
} from '../app/worktree-service.js';
import { inspectGitWorktreeStatus } from '../adapters/git/git-worktree.js';
import { parseAndValidatePlan } from '../domain/plan-parser.js';
import { isVerificationOrReviewTask } from '../domain/review-governance.js';
import {
  buildDangerousActionGuardLines,
  buildDeliveryWrapupProtocolLines,
  buildDomainPolicyPromptLines,
  buildNonInteractiveCliDisciplineLines,
  buildWorkflowStepsPromptLines,
  buildWorkSessionPresetSystemDirective,
  buildWorktreePolicyLines,
  EMPTY_TOKEN_USAGE_STATS,
  extractSuggestedSessionTitle,
  formatKnowledgeRetrievalContextBlock,
  formatWorkSessionPolicyCompact,
  isSpecialistRoleId,
  isTaskComplexity,
  isWorkflowStepStatus,
  isWorkSessionPreset,
  listIncompleteRequiredWorkflowSteps,
  normalizeRoleId,
  parseSessionStyleStrict,
  parseTaskComplexityStrict,
  parseWorkSessionPhaseGateStrict,
  parseWorkSessionStatusStrict,
  parseWorkSessionVerificationModeStrict,
  resolveEffectiveComplexity,
  resolveEffectivePhaseGate,
  type SessionArchiveFilter,
  type SessionStyle,
  type TaskComplexity,
  type WorkflowStepStatus,
  type WorkSession,
  type WorkSessionPolicyPatch,
  type WorkSessionPreset,
} from '../domain/types.js';
import { VerificationGateError } from '../app/work-session-service.js';
import type { OrcApp } from '../app/orc-app.js';
import { ReviewDisambiguationError, ReviewEmptyScopeError } from '../app/review-service.js';
import { buildSageContextBrief, buildSageContextParts } from '../app/sage-context.js';
import {
  WORK_SESSION_DEFERRED_TOOLS,
  slimToolSchema,
  type SlimToolSchemaOverride,
} from './registry.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

const READONLY_RESEARCH_EXCLUDED_SESSION_TOOLS = new Set<string>([
  'session_prepare_worktree',
  'session_cleanup_worktree',
  'session_waive_finding',
  'orch_delegate_role',
]);

const WORK_SESSION_SLIM_SCHEMAS: Readonly<Record<string, SlimToolSchemaOverride>> = {
  session_list: {
    description: 'List WorkSessions in current domain.',
    paramDescriptions: { archived: null, query: 'Filter (S-n/title)', compact: null },
  },
  session_get: {
    description: 'Get WorkSession details, plan, and checkpoint.',
    paramDescriptions: { sessionRef: null, compact: null },
  },
  session_create: {
    description: 'Create a WorkSession in current domain.',
    paramDescriptions: {
      title: null,
      goal: null,
      cwd: null,
      style: null,
      preset: null,
      complexity: null,
      phaseGate: null,
      verificationMode: null,
      compact: null,
    },
  },
  session_transition: {
    description: 'Transition WorkSession status.',
    paramDescriptions: { sessionRef: null, toStatus: null, reason: null, compact: null },
  },
  session_update_policy: {
    description: 'Update WorkSession policy fields.',
    paramDescriptions: {
      sessionRef: null,
      style: null,
      preset: null,
      complexity: null,
      phaseGate: null,
      verificationMode: null,
      noWorktree: null,
      compact: null,
    },
  },
  session_advance_step: {
    description: 'Advance preset workflow step status with summary/evidence.',
    paramDescriptions: {
      sessionRef: null,
      stepId: 'Step id (default: active)',
      status: null,
      summary: null,
      evidence: null,
      compact: null,
    },
  },
  session_complete: {
    description: 'Complete WorkSession after verification.',
    paramDescriptions: {
      sessionRef: null,
      verificationSummary: 'Verification evidence',
      reason: null,
      force: null,
      allowIncompleteClosure: 'Incomplete close (DangerGuard)',
      compact: null,
    },
  },
  session_waive_finding: {
    description: 'Waive review finding(s) (DangerGuard).',
    paramDescriptions: {
      sessionRef: null,
      findingIds: null,
      reason: null,
      compact: null,
    },
  },
  session_pause: {
    description: 'Pause a WorkSession.',
    paramDescriptions: { sessionRef: 'Session code/id', reason: null, compact: 'Compact JSON' },
  },
  session_resume: {
    description: 'Resume a paused/waiting WorkSession.',
    paramDescriptions: { sessionRef: 'Session code/id', reason: null, compact: 'Compact JSON' },
  },
  session_cancel: {
    description: 'Cancel a WorkSession.',
    paramDescriptions: { sessionRef: 'Session code/id', reason: null, compact: 'Compact JSON' },
  },
  session_get_result: {
    description: 'Read latest WorkSession handoff/delivery result.',
    paramDescriptions: { sessionRef: null, compact: null },
  },
  session_save_checkpoint: {
    description: 'Save durable WorkSession checkpoint for resume/compaction.',
    paramDescriptions: {
      sessionRef: null,
      summary: null,
      nextAction: null,
      decisions: null,
      blockers: null,
      openQuestions: null,
      compact: null,
    },
  },
  session_save_plan: {
    description: 'Save a ready-to-approve 4-section plan (wait if blocking - [1] choices remain).',
    paramDescriptions: {
      sessionRef: null,
      markdown: '4-section plan markdown',
      approve: null,
      compact: null,
    },
  },
  session_approve_plan: {
    description: 'Approve saved draft plan to unlock workspace edits.',
    paramDescriptions: { sessionRef: null, version: null, compact: null },
  },
  session_split_tasks: {
    description: 'Split WorkSession plan/goal into keyed tasks.',
    paramDescriptions: { sessionRef: null, tasks: null, replaceExisting: null },
  },
  session_record_wrapup: {
    description: 'Record structured wrap-up (delivery summary, learnings, corrections, follow-ups).',
    paramDescriptions: {
      sessionRef: null,
      deliverySummary: null,
      knowledgeAdded: null,
      knowledgeCorrected: null,
      lessonsLearned: null,
      followUps: null,
      externalSyncNotes: null,
      compact: null,
    },
  },
  session_list_wrapups: {
    description: 'List recent WorkSession wrap-up notes in current domain.',
    paramDescriptions: { limit: null },
  },
  session_prepare_worktree: {
    description: 'Create/attach isolated git worktree for WorkSession.',
    paramDescriptions: { sessionRef: 'Session code/id', baseRef: null, branch: null },
  },
  session_cleanup_worktree: {
    description: 'Remove clean WorkSession git worktree.',
    paramDescriptions: { sessionRef: 'Session code/id', deleteBranch: null, force: null },
  },
  orch_list_roles: {
    description: 'List configured specialist roles and models.',
  },
  orch_consult_role: {
    description: 'Read-only consultation with a specialist role (explorer/oracle/reviewer).',
    paramDescriptions: {
      roleId: null,
      prompt: null,
      background: null,
      maxWaitMs: null,
    },
  },
  orch_run_council: {
    description: 'Run multi-seat read-only specialist council review.',
    paramDescriptions: {
      prompt: null,
      preset: null,
      background: null,
      maxWaitMs: null,
    },
  },
  orch_list_delegations: {
    description: 'List specialist delegation/council runs and statuses.',
    paramDescriptions: { workSessionId: null, limit: null },
  },
  orch_get_review_prefs: {
    description: 'Read user code-review preferences.',
  },
  orch_run_review: {
    description: 'Run structured code review on git diff/commit/range.',
    paramDescriptions: {
      scope: null,
      baseRef: null,
      commitRef: null,
      paths: null,
      engine: null,
      cwd: null,
      save: null,
      focus: null,
    },
  },
  orch_discover_agents: {
    description: 'Discover locally installed ACP agents.',
  },
  orch_delegate_role: {
    description: 'Delegate a scoped task directly to a specialist role.',
    paramDescriptions: {
      roleId: null,
      prompt: null,
      background: null,
      maxWaitMs: null,
    },
  },
};

const execFileAsync = promisify(execFile);

export const DEFAULT_ORCH_SYNC_MAX_WAIT_MS = 120_000;
const MIN_ORCH_SYNC_MAX_WAIT_MS = 50;
const MAX_ORCH_SYNC_MAX_WAIT_MS = 150_000;

function resolveOrchSyncMaxWaitMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_ORCH_SYNC_MAX_WAIT_MS;
  }
  return Math.min(
    MAX_ORCH_SYNC_MAX_WAIT_MS,
    Math.max(MIN_ORCH_SYNC_MAX_WAIT_MS, Math.trunc(raw)),
  );
}

async function raceWithSoftTimeout<T>(
  promise: Promise<T>,
  maxWaitMs: number,
  onLateSettle?: () => void,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const raced = await Promise.race([
    promise.then(
      (value) => ({ kind: 'done' as const, value }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    ),
    new Promise<{ readonly kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), maxWaitMs);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (raced.kind === 'timeout') {
    void promise
      .then(() => {
        try {
          onLateSettle?.();
        } catch {
          // Ignore late notification errors after detach
        }
      })
      .catch(() => {});
    return { timedOut: true };
  }
  if (raced.kind === 'error') {
    throw raced.error;
  }
  return { timedOut: false, value: raced.value };
}

async function resolveGitCommonDir(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--git-common-dir'], {
      cwd: dir,
      timeout: 3000,
    });
    const raw = stdout.trim();
    if (!raw) return undefined;
    const resolved = path.resolve(dir, raw);
    try {
      return fsSync.realpathSync(resolved);
    } catch {
      return resolved;
    }
  } catch {
    return undefined;
  }
}

async function isWithinAuthorizedReviewRepo(
  app: OrcApp,
  baseCwd: string,
  targetCwd: string,
): Promise<{ readonly allowed: boolean; readonly allowedRoot: string }> {
  const baseInspect = await app.review.inspect({ cwd: baseCwd }).catch(() => undefined);
  const allowedRoot = baseInspect?.gitRoot ?? path.resolve(baseCwd);
  const rel = path.relative(allowedRoot, targetCwd);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return { allowed: true, allowedRoot };
  }
  if (baseInspect?.gitRoot) {
    const [baseCommon, targetCommon] = await Promise.all([
      resolveGitCommonDir(baseInspect.gitRoot),
      resolveGitCommonDir(targetCwd),
    ]);
    if (baseCommon && targetCommon && baseCommon === targetCommon) {
      return { allowed: true, allowedRoot };
    }
  }
  return { allowed: false, allowedRoot };
}

function resolveWorkSessionRef(
  app: OrcApp,
  ctx: AgentPluginContext,
  args?: Record<string, unknown>,
): WorkSession {
  const explicit =
    typeof args?.['sessionRef'] === 'string' && args['sessionRef'].trim()
      ? args['sessionRef'].trim()
      : undefined;
  if (explicit) {
    return app.workSessions.resolveWorkSessionOrThrow(explicit, {
      domainSlug: ctx.domainSlug,
      archived: 'all',
    });
  }
  const activeId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
  if (!activeId) {
    throw new Error('No active WorkSession in context. Specify "sessionRef" (e.g. "S-35").');
  }
  return app.workSessions.getWorkSession(activeId);
}

interface SplitSystemPromptParts {
  readonly staticPrompt: string;
  readonly dynamicPrompt?: string;
}

function summarizeWorkSessionTaskCounts(app: OrcApp, workSessionId: string): {
  readonly total: number;
  readonly pending: number;
  readonly running: number;
  readonly done: number;
  readonly failed: number;
} {
  try {
    const tasks = app.store.listSessionTasks('work_session', workSessionId);
    let pending = 0;
    let running = 0;
    let done = 0;
    let failed = 0;
    for (const t of tasks) {
      if (t.status === 'done' || t.status === 'skipped') {
        done += 1;
      } else if (t.status === 'in_progress' || t.status === 'waiting_approval') {
        running += 1;
      } else if (t.status === 'failed' || t.status === 'blocked') {
        failed += 1;
      } else if (t.status === 'pending') {
        pending += 1;
      }
    }
    return { total: tasks.length, pending, running, done, failed };
  } catch {
    return { total: 0, pending: 0, running: 0, done: 0, failed: 0 };
  }
}

function buildMainCommandDeckPromptLegacy(app: OrcApp, ctx: AgentPluginContext): string {
  const prefs = app.getUiPreferences();
  const activeSessions = app.workSessions
    .listWorkSessions(ctx.domainSlug, false, { archived: 'exclude' })
    .slice(0, 8);
  const pendingHandoffs = app.handoffs.listUnsummarizedPending(ctx.domainSlug, 6);

  const lines: string[] = [
    '## Main Command Deck — Layer 1 Sage over WorkSessions (Read-Only)',
    'You are the single-active **Main** strategic sage (智者) in `orc`, overseeing all Layer 2 **WorkSessions** in this domain.',
    '',
    '### Core Responsibilities & Anti-Blocking Discipline',
    '1. **Think strategically, stay fast & strictly read-only**: Main NEVER edits repository files, runs tests/builds, or performs long deep dives.',
    '2. **Fast direct answers**: Answer direct questions, advise on tradeoffs, compare across WorkSessions, check git/session status, or run ≤ 3 quick readonly inspections directly and concisely.',
    '3. **Complexity-aware cooperative dispatch (`session_dispatch`)**: Whenever a request requires writing/editing code, debugging, running tests/builds, or deep research, assess its **complexity** and **immediately call `session_dispatch`** with a clear `title`, `goal`, `preset`, and `complexity`:',
    '   - **`simple`** (`ship` for clear small scoped edits; `research` for focused read-only analysis): `ship` lightweight code changes use 1–2 role-assigned tasks; pure Q&A or lightweight `$research` is answered and delivered directly in the WorkSession main process without dispatching Workers.',
    '   - **`medium`** (`fix` for bugs/errors; `shape` for ambiguous features/UX/workflow changes needing alignment): WorkSession follows preset workflow steps (`reproduce→diagnose→fix→verify` or `align→plan_tasks→execute→verify`), delegates tasks to specialist roles, and adapts tasks after each wave.',
    '   - **`complex`** (`epic` for multi-module refactors/architectural changes): WorkSession follows strict preset steps (`explore→plan[approval]→execute_tasks→review_verify→wrapup`) and acts as Task Sage supervising dynamic role DAG workers wave-by-wave.',
    '   Reply with a crisp 1–2 line confirmation naming the spawned WorkSession code (`S-n`).',
    '4. **Cross-session coordination**: Use `session_list`, `session_get_result`, `session_list_inbox`, and `session_dispatch(sessionRef="S-n", ...)` to monitor, synthesize, or follow up across concurrent WorkSessions.',
    '5. **Safety net**: Any workspace write attempt or excessive readonly loop in Main is automatically intercepted and offloaded into an isolated background WorkSession so Main stays responsive.',
    `6. **Default WorkSession Style**: \`${prefs.defaultSessionStyle}\` (auto-worktree: \`${app.worktrees.isAutoWorktreeEnabled() ? 'on' : 'off'}\` on-demand for coding presets & write offloads).`,
  ];

  if (activeSessions.length > 0) {
    lines.push(
      '',
      '### Active WorkSessions in Domain',
      ...activeSessions.map((s) => {
        const complexity = resolveEffectiveComplexity(s.policy);
        const stepNote =
          s.workflowSteps && s.workflowSteps.length > 1
            ? (() => {
                const cur = s.workflowSteps.find(
                  (st) => st.status === 'in_progress' || st.status === 'waiting',
                );
                const doneCnt = s.workflowSteps.filter(
                  (st) => st.status === 'done' || st.status === 'skipped',
                ).length;
                return ` · step:${cur ? cur.id : 'done'}(${doneCnt}/${s.workflowSteps.length})`;
              })()
            : '';
        return `- **${s.code}** [${s.status}] ${s.title} (${formatWorkSessionPolicyCompact(s.policy)} · ${complexity}${stepNote})`;
      }),
    );
  }

  const ambient = app.handoffs.buildAmbientPendingContext(pendingHandoffs);
  if (ambient) {
    lines.push('', ambient);
  }

  // Inject compact domain sage snapshot (anchors, council/kb readiness, open follow-ups) so Main has strategic memory
  const sageBrief = buildSageContextBrief(app, ctx);
  if (sageBrief) {
    lines.push('', sageBrief);
  }

  return lines.join('\n');
}

function buildMainCommandDeckPromptParts(
  app: OrcApp,
  ctx: AgentPluginContext,
): SplitSystemPromptParts {
  const prefs = app.getUiPreferences();
  const sageParts = buildSageContextParts(app, ctx);

  const staticLines: string[] = [
    '## Main Command Deck — Layer 1 Sage over WorkSessions (Read-Only)',
    'You are the single-active **Main** strategic sage (智者) in `orc`, overseeing all Layer 2 **WorkSessions** in this domain.',
    '',
    '### Core Responsibilities & Anti-Blocking Discipline',
    '1. **Think strategically, stay fast & strictly read-only**: Main NEVER edits repository files, runs tests/builds, or performs long deep dives.',
    '2. **Fast direct answers**: Answer direct questions, advise on tradeoffs, compare across WorkSessions, check git/session status, or run ≤ 3 quick readonly inspections directly and concisely.',
    '3. **Complexity-aware cooperative dispatch (`session_dispatch`)**: Whenever a request requires writing/editing code, debugging, running tests/builds, or deep research, assess its **complexity** and **immediately call `session_dispatch`** with a clear `title`, `goal`, `preset`, and `complexity`:',
    '   - **`simple`** (`ship` for clear small scoped edits; `research` for focused read-only analysis): `ship` lightweight code changes use 1–2 role-assigned tasks; pure Q&A or lightweight `$research` is answered and delivered directly in the WorkSession main process without dispatching Workers.',
    '   - **`medium`** (`fix` for bugs/errors; `shape` for ambiguous features/UX/workflow changes needing alignment): WorkSession follows preset workflow steps (`reproduce→diagnose→fix→verify` or `align→plan_tasks→execute→verify`), delegates tasks to specialist roles, and adapts tasks after each wave.',
    '   - **`complex`** (`epic` for multi-module refactors/architectural changes): WorkSession follows strict preset steps (`explore→plan[approval]→execute_tasks→review_verify→wrapup`) and acts as Task Sage supervising dynamic role DAG workers wave-by-wave.',
    '   Reply with a crisp 1–2 line confirmation naming the spawned WorkSession code (`S-n`).',
    '4. **Cross-session coordination**: Use `session_list`, `session_get_result`, `session_list_inbox`, and `session_dispatch(sessionRef="S-n", ...)` to monitor, synthesize, or follow up across concurrent WorkSessions.',
    '5. **Safety net**: Any workspace write attempt or excessive readonly loop in Main is automatically intercepted and offloaded into an isolated background WorkSession so Main stays responsive.',
    `6. **Default WorkSession Style**: \`${prefs.defaultSessionStyle}\` (auto-worktree: \`${app.worktrees.isAutoWorktreeEnabled() ? 'on' : 'off'}\` on-demand for coding presets & write offloads).`,
  ];

  if (sageParts.staticLines.length > 0) {
    staticLines.push('', '### Sage Context Snapshot (Auto-Aggregated)', ...sageParts.staticLines);
  }

  const activeSessions = app.workSessions
    .listWorkSessions(ctx.domainSlug, false, { archived: 'exclude' })
    .slice(0, 8);
  const pendingHandoffs = app.handoffs.listUnsummarizedPending(ctx.domainSlug, 6);
  const ambient = app.handoffs.buildAmbientPendingContext(pendingHandoffs);

  const dynamicLines: string[] = [];
  if (activeSessions.length > 0) {
    dynamicLines.push(
      '### Active WorkSessions in Domain',
      ...activeSessions.map((s) => {
        const complexity = resolveEffectiveComplexity(s.policy);
        const stepNote =
          s.workflowSteps && s.workflowSteps.length > 1
            ? (() => {
                const cur = s.workflowSteps.find(
                  (st) => st.status === 'in_progress' || st.status === 'waiting',
                );
                const doneCnt = s.workflowSteps.filter(
                  (st) => st.status === 'done' || st.status === 'skipped',
                ).length;
                return ` · step:${cur ? cur.id : 'done'}(${doneCnt}/${s.workflowSteps.length})`;
              })()
            : '';
        return `- **${s.code}** [${s.status}] ${s.title} (${formatWorkSessionPolicyCompact(s.policy)} · ${complexity}${stepNote})`;
      }),
    );
  }
  if (ambient) {
    if (dynamicLines.length > 0) dynamicLines.push('');
    dynamicLines.push(ambient);
  }
  if (sageParts.dynamicLines.length > 0) {
    if (dynamicLines.length > 0) dynamicLines.push('');
    dynamicLines.push(...sageParts.dynamicLines);
  }

  const dynamicPrompt =
    dynamicLines.length > 0
      ? ['## Dynamic Session State', ...dynamicLines].join('\n')
      : undefined;

  return {
    staticPrompt: staticLines.join('\n'),
    ...(dynamicPrompt ? { dynamicPrompt } : {}),
  };
}

function buildWorkSessionPromptLegacy(app: OrcApp, ctx: AgentPluginContext): string {
  const activeId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
  const ws = activeId ? app.store.getWorkSessionById(activeId) : undefined;
  const sessionDomainSlug = (
    (ws ? app.store.getDomainById(ws.domainId)?.slug : undefined) ?? ctx.domainSlug
  )
    ?.trim()
    .toLowerCase();
  const trustedKnowledgeSnap = (() => {
    const snap = ws?.knowledgeRetrieval;
    if (!snap) return undefined;
    const snapDomainSlug = snap.domainSlug?.trim().toLowerCase();
    return !snapDomainSlug || snapDomainSlug === sessionDomainSlug ? snap : undefined;
  })();
  const plan = ws ? app.store.getSessionPlan(ws.id, ws.activePlanVersion ?? undefined) : undefined;
  const hasApprovedPlan = plan?.status === 'approved';
  const slimPrompt = app.isPromptSlimEnabled();
  const domain =
    (ws ? app.store.getDomainById(ws.domainId) : undefined) ??
    app.domains.get(ctx.domainSlug) ??
    app.domains.getActive();
  const effectiveDomainPolicy = app.domains.resolveEffectivePolicy(domain);
  const deliveryMode = effectiveDomainPolicy.delivery.mode;
  const deliveryProtocolOptions = {
    mergeStrategy: effectiveDomainPolicy.delivery.mergeStrategy,
    protectDefaultBranch: effectiveDomainPolicy.delivery.protectDefaultBranch,
    releaseStages: effectiveDomainPolicy.delivery.releaseStages,
    approvalRequiredStages: effectiveDomainPolicy.delivery.approvalRequiredStages,
    reviewRequiredBeforeDelivery: effectiveDomainPolicy.review.requiredBeforeDelivery,
    requireTrackerUpdate: effectiveDomainPolicy.postCompletion.requireTrackerUpdate,
    slim: slimPrompt,
  };
  const domainPolicyLines = buildDomainPolicyPromptLines(domain, effectiveDomainPolicy);

  if (ws?.policy.preset === 'quick') {
    const priorRuns = app.store.listRuns({ workSessionId: ws.id, limit: 2 });
    const priorMessages = app.store.listMessages(ws.transcriptSessionId);
    const hasAssistantReply = priorMessages.some(
      (m) => m.role === 'assistant' && m.content.trim().length > 0,
    );
    const isFirstTurn = !hasAssistantReply && priorRuns.length <= 1;
    const lines: string[] = slimPrompt
      ? [
          `## WorkSession ${ws.code} — ${ws.title} (quick · @helper · ${ws.status})`,
          '- Direct single-layer execution: handle directly and call `session_complete` (no Layer 3 `task_set_tree`/`task_run`); escalate to `$ship`/`$fix`/`$shape` if cross-module or complex.',
          ...buildWorktreePolicyLines({
            session: ws,
            autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(domain),
          }),
          ...buildNonInteractiveCliDisciplineLines({ slim: true }),
          ...buildDangerousActionGuardLines({ slim: true }),
          ...(ws.policy.phaseGate !== 'readonly_only'
            ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
            : []),
        ]
      : [
          `## WorkSession ${ws.code} — ${ws.title} (quick · @helper · ${ws.status})`,
          '- **Direct Single-Layer Execution**: Handle this short, low-overhead task directly (read/edit/run commands as needed) and deliver via `session_complete` — do NOT decompose into Layer 3 Tasks (`task_set_tree` / `task_run`).',
          '- **Scope Escalation**: If the task turns out to require cross-module changes, deep root-cause debugging, or architectural tradeoffs, stop early and explicitly recommend upgrading to `$ship`, `$fix`, or `$shape`.',
          ...buildWorktreePolicyLines({
            session: ws,
            autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(domain),
          }),
          ...buildNonInteractiveCliDisciplineLines({ slim: false }),
          ...buildDangerousActionGuardLines({ slim: false }),
          ...(ws.policy.phaseGate !== 'readonly_only'
            ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
            : []),
        ];
    if (domainPolicyLines.length > 0) {
      lines.push('', ...domainPolicyLines);
    }
    const presetDirective = buildWorkSessionPresetSystemDirective(ws, {
      hasApprovedPlan,
      isFirstTurn,
      slim: slimPrompt,
    });
    if (presetDirective) {
      lines.push('', presetDirective);
    }
    if (
      trustedKnowledgeSnap &&
      (trustedKnowledgeSnap.wrapupHits.length > 0 || trustedKnowledgeSnap.kbHits.length > 0)
    ) {
      const quickBudget = Math.min(
        app.knowledgeRetrieval.getConfig(domain?.slug ?? ctx.domainSlug).maxContextChars,
        900,
      );
      const retrievalBlock = formatKnowledgeRetrievalContextBlock(
        trustedKnowledgeSnap,
        quickBudget,
      );
      if (retrievalBlock) {
        lines.push('', retrievalBlock);
      }
    }
    return lines.join('\n');
  }

  const effectiveGate = ws ? resolveEffectivePhaseGate(ws, { hasApprovedPlan }) : 'none';
  const effectiveComplexity = ws ? resolveEffectiveComplexity(ws.policy) : 'simple';
  const waitYieldEnabled = app.sessionTasks.getEfficiencyFlags().waitYield;
  const slimWaitClause = waitYieldEnabled
    ? '`task_wait({ runId, maxWaitMs: 120000 })` (end turn immediately once `{ "yieldAccepted": true }` is returned; never poll in a loop)'
    : '`task_wait({ runId, maxWaitMs: 120000 })`';
  const fullWaitClause = waitYieldEnabled
    ? 'short batches complete in one wait; long single-batch runs may pass `yieldToRunner: true` or auto-yield on first no-change timeout — end the turn immediately ONLY when `{ "yieldAccepted": true }` is returned so the runner resumes automatically on settlement instead of polling in a loop'
    : 're-calling `task_wait` if still running, instead of blocking on synchronous `task_run` which risks 180s MCP timeouts';

  const lines: string[] = slimPrompt
    ? [
        ws
          ? `## WorkSession ${ws.code} — ${ws.title} (${ws.policy.style} · ${effectiveComplexity} · ${ws.status})`
          : '## WorkSession Execution Mode',
        'You are the **Layer 2 WorkSession Orchestrator / Sage** overseeing Layer 3 **Role Task Workers**.',
        `- **Orchestration-Only Discipline**: Layer 2 mechanically blocks direct file writes (\`edit\`/\`write\`/\`delete\`); shell obeys \`dangerGuard\` & \`permissionMode\`. Delegate edits, build/test, mutations, and deep research via \`task_set_tree\` + async \`task_dispatch\` + ${slimWaitClause} using \`roleId\`: \`explorer\`/\`oracle\`/\`reviewer\` are strictly read-only roles (whitelist shell only, no \`python3\`/\`sqlite3\`/scripts) vs read-write (\`fixer\` coding/debug/delivery, \`designer\` UI/UX, \`helper\` mechanical CLI/Git/API/test/scan/MR & scripts).`,
        ...(effectiveComplexity === 'simple'
          ? [
              '- **Direct Delivery for Simple Q&A**: Complete pure questions/lightweight read-only lookups directly in Layer 2 and deliver via `session_complete`—do NOT create Tasks or dispatch workers.',
            ]
          : []),
        '- **Strict Role Model & 2-Retry Auto-Pause**: Run every role strictly with its user-configured model; NEVER probe/override models, mutate global role/provider/model settings, or switch role to bypass failures. Max **2 retries** (3 attempts); on auto-pause, stop immediately, report task/role/model/error, and wait for `$resume`.',
        '- **Light Reconnaissance Budget**: Avoid full-file reads in Layer 2 (use listings/grep/symbol anchors or `@explorer`); reuse warm context via `reuseWorkerFromTaskKey`. Route confirmed mechanical delivery to `@helper` (complex fixes to `@fixer`), save breakpoints (`session_save_checkpoint`), and close via `session_complete` (or `waiting` when confirmation is needed).',
        '- **High-Frequency Session Tool Signatures**: `session_advance_step({ stepId?, status?, summary? })` · `session_complete({ verificationSummary, force? })` · `session_transition({ toStatus, reason? })` · `session_record_wrapup({ deliverySummary, lessonsLearned?, followUps? })`.',
        ...buildWorktreePolicyLines({
          ...(ws ? { session: ws } : {}),
          autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(domain),
        }),
        ...buildNonInteractiveCliDisciplineLines({ slim: true }),
        ...buildDangerousActionGuardLines({ slim: true }),
        ...(!ws || (ws.policy.preset !== 'research' && ws.policy.phaseGate !== 'readonly_only')
          ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
          : []),
        ...(domainPolicyLines.length > 0 ? ['', ...domainPolicyLines] : []),
      ]
    : [
        ws
          ? `## WorkSession ${ws.code} — ${ws.title} (${ws.policy.style} · ${effectiveComplexity} · ${ws.status})`
          : '## WorkSession Execution Mode',
        'You are the **Layer 2 WorkSession Orchestrator / Sage (任务会话编排者)** overseeing Layer 3 **Role Task Workers** inside an isolated `orc` WorkSession.',
        '- **Orchestration-Only Discipline (file writes mechanically enforced)**: Layer 2 mechanically blocks direct workspace file-write tools (`edit`/`write`/`delete`), while shell commands are governed by `dangerGuard` and `permissionMode` (lightweight read-only or diagnostic scripts may run directly, whereas code edits, build/test runs, mutating commands, and multi-step implementation should still be delegated to Layer 3 Role Workers). Decompose delegated work into keyed tasks with an explicit specialist `roleId` (`explorer` strictly read-only codebase scout, `oracle` strictly read-only architecture/root-cause, `reviewer` strictly read-only independent review/verification, `designer` read-write non-trivial UI/UX implementation, `fixer` read-write non-trivial coding/debugging/delivery execution, `helper` read-write low-thinking high-throughput mechanical CLI/Git/API/test/build/incremental secret-scan/MR creation & update chores and script/command execution) and dispatch them via `task_set_tree` + async `task_dispatch({ mode: "next_wave" })` + `task_wait({ maxWaitMs: 120000 })` (preferred over synchronous `task_run({ mode: "next_wave" })` to avoid 180s MCP timeouts). Note: `explorer`/`oracle`/`reviewer` are strictly read-only roles constrained by the read-only shell whitelist and cannot run `python3`/`sqlite3`/skill scripts or other non-whitelisted commands — assign such script/command tasks to `helper` or `fixer`.',
        ...(effectiveComplexity === 'simple'
          ? [
              '- **Direct Delivery for Simple Q&A / Lightweight Read-Only Inspection**: For pure questions, concept explanations, config queries, or lightweight read-only/diagnostic inspection, complete directly in the WorkSession main process with read-only tools or lightweight diagnostic scripts and deliver via `session_complete` — do NOT create Tasks or dispatch `task_dispatch` / `task_run`.',
            ]
          : []),
        '- **Strict Role Model & 2-Retry Auto-Pause Discipline**: Execute every role strictly with its user-configured model. NEVER probe or override tasks with unconfigured providers/models, NEVER mutate global orc role/provider/model settings from a WorkSession, and NEVER switch to an unrelated role merely to bypass a failing model. Each failed task has at most **2 retries** (3 total attempts); if still failing, `orc` automatically pauses the WorkSession — stop immediately, report the exact failure reason (task, role, configured model, error) to the user, and wait for `$resume` after they resolve it.',
        `- **Wave-by-Wave Async Dispatch & Dynamic Adaptation**: Prefer async \`task_dispatch({ mode: "next_wave" })\` + \`task_wait({ maxWaitMs: 120000 })\` (${fullWaitClause}). After every wave returns its summaries, output excerpts, artifacts, errors, and worker proposals, evaluate the result and dynamically adapt the remaining task list (\`task_insert\`, \`task_split\`, \`task_upsert\`, \`task_skip\`, \`task_replan\`, \`task_retry\`, \`task_adopt_proposal\`, \`task_message\`) before dispatching the next wave.`,
        '- **Light Reconnaissance Budget (No Double-Reading)**: In Layer 2, restrict direct reads to directory listings, grep/symbol anchors, or minimal targeted slices needed to split tasks — NEVER read full large source files in Layer 2 only to hand those same files to Layer 3 Workers to re-read. Prefer dispatching `@explorer` to produce compact `file:line` anchors, and set `reuseWorkerFromTaskKey` for follow-up tasks in the same worktree to reuse warm worker context.',
        '- For **medium / complex** sessions, also advance preset workflow steps (`session_advance_step`). For delivery wrap-up actions after user confirmation, route by complexity rather than executing mutating commands directly: prioritize `@helper` for mechanical delivery chores (commit, incremental secret scan, push, MR/PR creation/update, external tracker status/comment updates) and reserve `@fixer` for non-trivial conflict resolution, build/test fixes, or complex delivery scripting.',
        '- Save durable breakpoints via `session_save_checkpoint`, record structured delivery/learnings via `session_record_wrapup`, and complete via `session_complete` (or `session_transition` → `waiting` when user confirmation is required).',
        '- **High-Frequency Session Tool Signatures**: `session_advance_step({ stepId?, status?: "done"|"skipped"|"in_progress"|"waiting", summary?, evidence? })` · `session_complete({ verificationSummary, reason?, force? })` (strict policy requires `verificationSummary`) · `session_transition({ toStatus, reason? })` (`toStatus` required: `active|waiting|paused|blocked|done|failed|cancelled`) · `session_record_wrapup({ deliverySummary, knowledgeAdded?, knowledgeCorrected?, lessonsLearned?, followUps? })`.',
        ...buildWorktreePolicyLines({
          ...(ws ? { session: ws } : {}),
          autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(domain),
        }),
        ...buildNonInteractiveCliDisciplineLines({ slim: false }),
        ...buildDangerousActionGuardLines({ slim: false }),
        ...(!ws || (ws.policy.preset !== 'research' && ws.policy.phaseGate !== 'readonly_only')
          ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
          : []),
        ...(domainPolicyLines.length > 0 ? ['', ...domainPolicyLines] : []),
      ];

  if (ws) {
    const priorRuns = app.store.listRuns({ workSessionId: ws.id, limit: 2 });
    const priorMessages = app.store.listMessages(ws.transcriptSessionId);
    const hasAssistantReply = priorMessages.some(
      (m) => m.role === 'assistant' && m.content.trim().length > 0,
    );
    const isFirstTurn = !hasAssistantReply && priorRuns.length <= 1;
    const presetDirective = buildWorkSessionPresetSystemDirective(ws, {
      hasApprovedPlan,
      isFirstTurn,
      slim: slimPrompt,
    });
    if (presetDirective) {
      lines.push('', presetDirective);
    }

    const stepLines = buildWorkflowStepsPromptLines(ws, { slim: slimPrompt });
    if (stepLines.length > 0) {
      lines.push('', ...stepLines);
    }

    // Orthogonal to preset: whenever style === 'sage', always inject Sage supervision guidelines + context snapshot
    if (ws.policy.style === 'sage') {
      lines.push(
        '',
        '### Sage Style Guidelines',
        ...(slimPrompt
          ? [
              '- Ground in firsthand evidence, offer concrete options (`[1] (Recommended)`) on tradeoffs, review waves & proposals (`task_adopt_proposal`), verify via checks/`orch_run_review`, and persist wrap-up (`session_record_wrapup`).',
            ]
          : [
              '- Read firsthand evidence first; propose clear options (`[1] (Recommended) ...`) when tradeoffs matter.',
              `- Act as the wise supervisor over Layer 3 task waves when delegation is needed: evaluate every worker wave critically, adopt or reject worker proposals (\`task_adopt_proposal\`), dynamically adjust tasks when facts change, verify with real checks, consider \`orch_run_review\`, and persist wrap-up via \`session_record_wrapup\`${effectiveComplexity === 'simple' ? ' (simple Q&A and lightweight read-only lookups are delivered directly without workers)' : ''}.`,
            ]),
      );
      lines.push('', buildSageContextBrief(app, ctx));
    } else if (
      trustedKnowledgeSnap &&
      (trustedKnowledgeSnap.wrapupHits.length > 0 || trustedKnowledgeSnap.kbHits.length > 0)
    ) {
      const maxContextChars = app.knowledgeRetrieval.getConfig(
        domain?.slug ?? ctx.domainSlug,
      ).maxContextChars;
      const retrievalBlock = formatKnowledgeRetrievalContextBlock(
        trustedKnowledgeSnap,
        maxContextChars,
      );
      if (retrievalBlock) {
        lines.push('', retrievalBlock);
      }
    }

    if (effectiveGate === 'plan_approval') {
      lines.push(
        '',
        '### Phase Gate ACTIVE: `plan_approval` (Workspace Read-Only)',
        ...(plan?.status === 'draft'
          ? [
              `- Draft Plan v${plan.version} is already saved and awaiting approval; workspace edits remain locked until it is approved.`,
              '- If the user’s reply confirms a concrete option or explicitly approves execution, call `session_approve_plan` (updating the plan via `session_save_plan` first if revised) to unlock workspace edits and proceed.',
            ]
          : [
              '- Workspace edits are locked until a ready-to-approve 4-section plan is saved via `session_save_plan` and approved by the user.',
              '- If blocking scope/design choices (`- [1]` / `- [2]`) still require user selection first, wait for user confirmation before calling `session_save_plan`.',
            ]),
      );
    } else if (effectiveGate === 'readonly_only') {
      lines.push(
        '',
        '### Phase Gate ACTIVE: `readonly_only`',
        '- This is a research/read-only WorkSession. Do not edit repository files.',
      );
    }
  }

  return lines.join('\n');
}

function buildWorkSessionPromptParts(
  app: OrcApp,
  ctx: AgentPluginContext,
): SplitSystemPromptParts {
  const activeId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
  const ws = activeId ? app.store.getWorkSessionById(activeId) : undefined;
  const sessionDomainSlug = (
    (ws ? app.store.getDomainById(ws.domainId)?.slug : undefined) ?? ctx.domainSlug
  )
    ?.trim()
    .toLowerCase();
  const trustedKnowledgeSnap = (() => {
    const snap = ws?.knowledgeRetrieval;
    if (!snap) return undefined;
    const snapDomainSlug = snap.domainSlug?.trim().toLowerCase();
    return !snapDomainSlug || snapDomainSlug === sessionDomainSlug ? snap : undefined;
  })();
  const plan = ws ? app.store.getSessionPlan(ws.id, ws.activePlanVersion ?? undefined) : undefined;
  const hasApprovedPlan = plan?.status === 'approved';
  const slimPrompt = app.isPromptSlimEnabled();
  const contextBudget = app.isContextBudgetEnabled();
  const domain =
    (ws ? app.store.getDomainById(ws.domainId) : undefined) ??
    app.domains.get(ctx.domainSlug) ??
    app.domains.getActive();
  const effectiveDomainPolicy = app.domains.resolveEffectivePolicy(domain);
  const deliveryMode = effectiveDomainPolicy.delivery.mode;
  const deliveryProtocolOptions = {
    mergeStrategy: effectiveDomainPolicy.delivery.mergeStrategy,
    protectDefaultBranch: effectiveDomainPolicy.delivery.protectDefaultBranch,
    releaseStages: effectiveDomainPolicy.delivery.releaseStages,
    approvalRequiredStages: effectiveDomainPolicy.delivery.approvalRequiredStages,
    reviewRequiredBeforeDelivery: effectiveDomainPolicy.review.requiredBeforeDelivery,
    requireTrackerUpdate: effectiveDomainPolicy.postCompletion.requireTrackerUpdate,
    slim: slimPrompt,
  };
  const domainPolicyLines = buildDomainPolicyPromptLines(domain, effectiveDomainPolicy);

  if (ws?.policy.preset === 'quick') {
    const priorRuns = app.store.listRuns({ workSessionId: ws.id, limit: 2 });
    const priorMessages = app.store.listMessages(ws.transcriptSessionId);
    const hasAssistantReply = priorMessages.some(
      (m) => m.role === 'assistant' && m.content.trim().length > 0,
    );
    const isFirstTurn = !hasAssistantReply && priorRuns.length <= 1;
    const staticLines: string[] = slimPrompt
      ? [
          '## WorkSession (quick · @helper)',
          '- Direct single-layer execution: handle directly and call `session_complete` (no Layer 3 `task_set_tree`/`task_run`); escalate to `$ship`/`$fix`/`$shape` if cross-module or complex.',
          '- **Git Worktree Discipline**: Check live worktree status in `## Dynamic Session State`; isolate risky Git edits via `session_prepare_worktree`, never edit main checkout directly when an isolated worktree is active, and clean up via `session_cleanup_worktree` during wrap-up.',
          ...buildNonInteractiveCliDisciplineLines({ slim: true }),
          ...buildDangerousActionGuardLines({ slim: true }),
          ...(ws.policy.phaseGate !== 'readonly_only'
            ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
            : []),
        ]
      : [
          '## WorkSession (quick · @helper)',
          '- **Direct Single-Layer Execution**: Handle this short, low-overhead task directly (read/edit/run commands as needed) and deliver via `session_complete` — do NOT decompose into Layer 3 Tasks (`task_set_tree` / `task_run`).',
          '- **Scope Escalation**: If the task turns out to require cross-module changes, deep root-cause debugging, or architectural tradeoffs, stop early and explicitly recommend upgrading to `$ship`, `$fix`, or `$shape`.',
          '- **Git Worktree Discipline**: Check live worktree status in `## Dynamic Session State`; isolate risky Git edits via `session_prepare_worktree`, never edit main checkout directly when an isolated worktree is active, and clean up via `session_cleanup_worktree` during wrap-up.',
          ...buildNonInteractiveCliDisciplineLines({ slim: false }),
          ...buildDangerousActionGuardLines({ slim: false }),
          ...(ws.policy.phaseGate !== 'readonly_only'
            ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
            : []),
        ];
    if (domainPolicyLines.length > 0) {
      staticLines.push('', ...domainPolicyLines);
    }

    const counts = summarizeWorkSessionTaskCounts(app, ws.id);
    const dynamicLines: string[] = [
      '## Dynamic Session State',
      `- **WorkSession ${ws.code}** · **Session Title**: ${ws.title}`,
      `- **Session Status**: \`${ws.status}\` · **Tasks**: total=${counts.total} (pending=${counts.pending}, running=${counts.running}, done=${counts.done}, failed=${counts.failed})`,
      ...buildWorktreePolicyLines({
        session: ws,
        autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(domain),
      }),
    ];
    const presetDirective = buildWorkSessionPresetSystemDirective(ws, {
      hasApprovedPlan,
      isFirstTurn,
      slim: slimPrompt,
    });
    if (presetDirective) {
      dynamicLines.push('', presetDirective);
    }
    if (
      trustedKnowledgeSnap &&
      (trustedKnowledgeSnap.wrapupHits.length > 0 || trustedKnowledgeSnap.kbHits.length > 0)
    ) {
      const quickBudget = Math.min(
        app.knowledgeRetrieval.getConfig(domain?.slug ?? ctx.domainSlug).maxContextChars,
        900,
      );
      const retrievalBlock = formatKnowledgeRetrievalContextBlock(
        trustedKnowledgeSnap,
        quickBudget,
      );
      if (retrievalBlock) {
        dynamicLines.push('', retrievalBlock);
      }
    }
    return {
      staticPrompt: staticLines.join('\n'),
      dynamicPrompt: dynamicLines.join('\n'),
    };
  }

  const effectiveGate = ws ? resolveEffectivePhaseGate(ws, { hasApprovedPlan }) : 'none';
  const effectiveComplexity = ws ? resolveEffectiveComplexity(ws.policy) : 'simple';
  const waitYieldEnabled = app.sessionTasks.getEfficiencyFlags().waitYield;
  const slimWaitClause = waitYieldEnabled
    ? '`task_wait({ runId, maxWaitMs: 120000 })` (end turn immediately once `{ "yieldAccepted": true }` is returned; never poll in a loop)'
    : '`task_wait({ runId, maxWaitMs: 120000 })`';
  const fullWaitClause = waitYieldEnabled
    ? 'short batches complete in one wait; long single-batch runs may pass `yieldToRunner: true` or auto-yield on first no-change timeout — end the turn immediately ONLY when `{ "yieldAccepted": true }` is returned so the runner resumes automatically on settlement instead of polling in a loop'
    : 're-calling `task_wait` if still running, instead of blocking on synchronous `task_run` which risks 180s MCP timeouts';

  const staticLines: string[] = slimPrompt
    ? [
        ws
          ? `## WorkSession (${ws.policy.style} · ${effectiveComplexity})`
          : '## WorkSession Execution Mode',
        'You are the **Layer 2 WorkSession Orchestrator / Sage** overseeing Layer 3 **Role Task Workers**.',
        `- **Orchestration-Only Discipline**: Layer 2 mechanically blocks direct file writes (\`edit\`/\`write\`/\`delete\`); shell obeys \`dangerGuard\` & \`permissionMode\`. Delegate edits, build/test, mutations, and deep research via \`task_set_tree\` + async \`task_dispatch\` + ${slimWaitClause} using \`roleId\`: \`explorer\`/\`oracle\`/\`reviewer\` are strictly read-only roles (whitelist shell only, no \`python3\`/\`sqlite3\`/scripts) vs read-write (\`fixer\` coding/debug/delivery, \`designer\` UI/UX, \`helper\` mechanical CLI/Git/API/test/scan/MR & scripts).`,
        ...(effectiveComplexity === 'simple'
          ? [
              '- **Direct Delivery for Simple Q&A**: Complete pure questions/lightweight read-only lookups directly in Layer 2 and deliver via `session_complete`—do NOT create Tasks or dispatch workers.',
            ]
          : []),
        '- **Strict Role Model & 2-Retry Auto-Pause**: Run every role strictly with its user-configured model; NEVER probe/override models, mutate global role/provider/model settings, or switch role to bypass failures. Max **2 retries** (3 attempts); on auto-pause, stop immediately, report task/role/model/error, and wait for `$resume`.',
        '- **Light Reconnaissance Budget**: Avoid full-file reads in Layer 2 (use listings/grep/symbol anchors or `@explorer`); reuse warm context via `reuseWorkerFromTaskKey`. Route confirmed mechanical delivery to `@helper` (complex fixes to `@fixer`), save breakpoints (`session_save_checkpoint`), and close via `session_complete` (or `waiting` when confirmation is needed).',
        '- **High-Frequency Session Tool Signatures**: `session_advance_step({ stepId?, status?, summary? })` · `session_complete({ verificationSummary, force? })` · `session_transition({ toStatus, reason? })` · `session_record_wrapup({ deliverySummary, lessonsLearned?, followUps? })`.',
        '- **Git Worktree Discipline**: Check live worktree status in `## Dynamic Session State`; isolate non-trivial Git edits via `session_prepare_worktree` before writing files, never edit main checkout directly when an isolated worktree is active, and clean up via `session_cleanup_worktree` during wrap-up.',
        ...buildNonInteractiveCliDisciplineLines({ slim: true }),
        ...buildDangerousActionGuardLines({ slim: true }),
        ...(!ws || (ws.policy.preset !== 'research' && ws.policy.phaseGate !== 'readonly_only')
          ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
          : []),
        ...(domainPolicyLines.length > 0 ? ['', ...domainPolicyLines] : []),
      ]
    : [
        ws
          ? `## WorkSession (${ws.policy.style} · ${effectiveComplexity})`
          : '## WorkSession Execution Mode',
        'You are the **Layer 2 WorkSession Orchestrator / Sage (任务会话编排者)** overseeing Layer 3 **Role Task Workers** inside an isolated `orc` WorkSession.',
        '- **Orchestration-Only Discipline (file writes mechanically enforced)**: Layer 2 mechanically blocks direct workspace file-write tools (`edit`/`write`/`delete`), while shell commands are governed by `dangerGuard` and `permissionMode` (lightweight read-only or diagnostic scripts may run directly, whereas code edits, build/test runs, mutating commands, and multi-step implementation should still be delegated to Layer 3 Role Workers). Decompose delegated work into keyed tasks with an explicit specialist `roleId` (`explorer` strictly read-only codebase scout, `oracle` strictly read-only architecture/root-cause, `reviewer` strictly read-only independent review/verification, `designer` read-write non-trivial UI/UX implementation, `fixer` read-write non-trivial coding/debugging/delivery execution, `helper` read-write low-thinking high-throughput mechanical CLI/Git/API/test/build/incremental secret-scan/MR creation & update chores and script/command execution) and dispatch them via `task_set_tree` + async `task_dispatch({ mode: "next_wave" })` + `task_wait({ maxWaitMs: 120000 })` (preferred over synchronous `task_run({ mode: "next_wave" })` to avoid 180s MCP timeouts). Note: `explorer`/`oracle`/`reviewer` are strictly read-only roles constrained by the read-only shell whitelist and cannot run `python3`/`sqlite3`/skill scripts or other non-whitelisted commands — assign such script/command tasks to `helper` or `fixer`.',
        ...(effectiveComplexity === 'simple'
          ? [
              '- **Direct Delivery for Simple Q&A / Lightweight Read-Only Inspection**: For pure questions, concept explanations, config queries, or lightweight read-only/diagnostic inspection, complete directly in the WorkSession main process with read-only tools or lightweight diagnostic scripts and deliver via `session_complete` — do NOT create Tasks or dispatch `task_dispatch` / `task_run`.',
            ]
          : []),
        '- **Strict Role Model & 2-Retry Auto-Pause Discipline**: Execute every role strictly with its user-configured model. NEVER probe or override tasks with unconfigured providers/models, NEVER mutate global orc role/provider/model settings from a WorkSession, and NEVER switch to an unrelated role merely to bypass a failing model. Each failed task has at most **2 retries** (3 total attempts); if still failing, `orc` automatically pauses the WorkSession — stop immediately, report the exact failure reason (task, role, configured model, error) to the user, and wait for `$resume` after they resolve it.',
        `- **Wave-by-Wave Async Dispatch & Dynamic Adaptation**: Prefer async \`task_dispatch({ mode: "next_wave" })\` + \`task_wait({ maxWaitMs: 120000 })\` (${fullWaitClause}). After every wave returns its summaries, output excerpts, artifacts, errors, and worker proposals, evaluate the result and dynamically adapt the remaining task list (\`task_insert\`, \`task_split\`, \`task_upsert\`, \`task_skip\`, \`task_replan\`, \`task_retry\`, \`task_adopt_proposal\`, \`task_message\`) before dispatching the next wave.`,
        '- **Light Reconnaissance Budget (No Double-Reading)**: In Layer 2, restrict direct reads to directory listings, grep/symbol anchors, or minimal targeted slices needed to split tasks — NEVER read full large source files in Layer 2 only to hand those same files to Layer 3 Workers to re-read. Prefer dispatching `@explorer` to produce compact `file:line` anchors, and set `reuseWorkerFromTaskKey` for follow-up tasks in the same worktree to reuse warm worker context.',
        '- For **medium / complex** sessions, also advance preset workflow steps (`session_advance_step`). For delivery wrap-up actions after user confirmation, route by complexity rather than executing mutating commands directly: prioritize `@helper` for mechanical delivery chores (commit, incremental secret scan, push, MR/PR creation/update, external tracker status/comment updates) and reserve `@fixer` for non-trivial conflict resolution, build/test fixes, or complex delivery scripting.',
        '- Save durable breakpoints via `session_save_checkpoint`, record structured delivery/learnings via `session_record_wrapup`, and complete via `session_complete` (or `session_transition` → `waiting` when user confirmation is required).',
        '- **High-Frequency Session Tool Signatures**: `session_advance_step({ stepId?, status?: "done"|"skipped"|"in_progress"|"waiting", summary?, evidence? })` · `session_complete({ verificationSummary, reason?, force? })` (strict policy requires `verificationSummary`) · `session_transition({ toStatus, reason? })` (`toStatus` required: `active|waiting|paused|blocked|done|failed|cancelled`) · `session_record_wrapup({ deliverySummary, knowledgeAdded?, knowledgeCorrected?, lessonsLearned?, followUps? })`.',
        '- **Git Worktree Discipline**: Check live worktree status in `## Dynamic Session State`; isolate non-trivial Git edits via `session_prepare_worktree` before writing files, never edit main checkout directly when an isolated worktree is active, and clean up via `session_cleanup_worktree` during wrap-up.',
        ...buildNonInteractiveCliDisciplineLines({ slim: false }),
        ...buildDangerousActionGuardLines({ slim: false }),
        ...(!ws || (ws.policy.preset !== 'research' && ws.policy.phaseGate !== 'readonly_only')
          ? buildDeliveryWrapupProtocolLines(deliveryMode, deliveryProtocolOptions)
          : []),
        ...(domainPolicyLines.length > 0 ? ['', ...domainPolicyLines] : []),
      ];

  const dynamicLines: string[] = [];

  if (ws) {
    // Static complexity header (invariant for the session)
    const staticComplexityHeader = buildWorkflowStepsPromptLines(ws, {
      slim: slimPrompt,
      includeComplexityHeader: true,
      includeSteps: false,
    });
    if (staticComplexityHeader.length > 0) {
      staticLines.push('', ...staticComplexityHeader);
    }

    // Static Sage guidelines + static anchors/council/policy/review snapshot
    let sageDynamicLines: readonly string[] = [];
    if (ws.policy.style === 'sage') {
      staticLines.push(
        '',
        '### Sage Style Guidelines',
        ...(slimPrompt
          ? [
              '- Ground in firsthand evidence, offer concrete options (`[1] (Recommended)`) on tradeoffs, review waves & proposals (`task_adopt_proposal`), verify via checks/`orch_run_review`, and persist wrap-up (`session_record_wrapup`).',
            ]
          : [
              '- Read firsthand evidence first; propose clear options (`[1] (Recommended) ...`) when tradeoffs matter.',
              `- Act as the wise supervisor over Layer 3 task waves when delegation is needed: evaluate every worker wave critically, adopt or reject worker proposals (\`task_adopt_proposal\`), dynamically adjust tasks when facts change, verify with real checks, consider \`orch_run_review\`, and persist wrap-up via \`session_record_wrapup\`${effectiveComplexity === 'simple' ? ' (simple Q&A and lightweight read-only lookups are delivered directly without workers)' : ''}.`,
            ]),
      );
      const sageParts = buildSageContextParts(app, ctx, { contextBudget });
      staticLines.push('', '### Sage Context Snapshot (Auto-Aggregated)', ...sageParts.staticLines);
      sageDynamicLines = sageParts.dynamicLines;
    }

    // Dynamic per-turn state (placed strictly in trailing `## Dynamic Session State` block)
    const counts = summarizeWorkSessionTaskCounts(app, ws.id);
    dynamicLines.push(
      '## Dynamic Session State',
      `- **WorkSession ${ws.code}** · **Session Title**: ${ws.title}`,
      `- **Session Status**: \`${ws.status}\` · **Tasks**: total=${counts.total} (pending=${counts.pending}, running=${counts.running}, done=${counts.done}, failed=${counts.failed})${plan ? ` · **Plan**: v${plan.version} (${plan.status})` : ''}`,
      ...buildWorktreePolicyLines({
        session: ws,
        autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(domain),
      }),
    );

    const priorRuns = app.store.listRuns({ workSessionId: ws.id, limit: 2 });
    const priorMessages = app.store.listMessages(ws.transcriptSessionId);
    const hasAssistantReply = priorMessages.some(
      (m) => m.role === 'assistant' && m.content.trim().length > 0,
    );
    const isFirstTurn = !hasAssistantReply && priorRuns.length <= 1;
    const presetDirective = buildWorkSessionPresetSystemDirective(ws, {
      hasApprovedPlan,
      isFirstTurn,
      slim: slimPrompt,
    });
    if (presetDirective) {
      dynamicLines.push('', presetDirective);
    }

    const volatileStepLines = buildWorkflowStepsPromptLines(ws, {
      slim: slimPrompt,
      includeComplexityHeader: false,
      includeSteps: true,
    });
    if (volatileStepLines.length > 0) {
      dynamicLines.push('', ...volatileStepLines);
    }

    if (effectiveGate === 'plan_approval') {
      dynamicLines.push(
        '',
        '### Phase Gate ACTIVE: `plan_approval` (Workspace Read-Only)',
        ...(plan?.status === 'draft'
          ? [
              `- Draft Plan v${plan.version} is already saved and awaiting approval; workspace edits remain locked until it is approved.`,
              '- If the user’s reply confirms a concrete option or explicitly approves execution, call `session_approve_plan` (updating the plan via `session_save_plan` first if revised) to unlock workspace edits and proceed.',
            ]
          : [
              '- Workspace edits are locked until a ready-to-approve 4-section plan is saved via `session_save_plan` and approved by the user.',
              '- If blocking scope/design choices (`- [1]` / `- [2]`) still require user selection first, wait for user confirmation before calling `session_save_plan`.',
            ]),
      );
    } else if (effectiveGate === 'readonly_only') {
      dynamicLines.push(
        '',
        '### Phase Gate ACTIVE: `readonly_only`',
        '- This is a research/read-only WorkSession. Do not edit repository files.',
      );
    }

    if (sageDynamicLines.length > 0) {
      dynamicLines.push('', ...sageDynamicLines);
    } else if (
      ws.policy.style !== 'sage' &&
      trustedKnowledgeSnap &&
      (trustedKnowledgeSnap.wrapupHits.length > 0 || trustedKnowledgeSnap.kbHits.length > 0)
    ) {
      const configuredMax = app.knowledgeRetrieval.getConfig(
        domain?.slug ?? ctx.domainSlug,
      ).maxContextChars;
      const maxContextChars = contextBudget ? Math.min(configuredMax, 900) : configuredMax;
      const retrievalBlock = formatKnowledgeRetrievalContextBlock(
        trustedKnowledgeSnap,
        maxContextChars,
      );
      if (retrievalBlock) {
        dynamicLines.push('', retrievalBlock);
      }
    }
  }

  return {
    staticPrompt: staticLines.join('\n'),
    ...(dynamicLines.length > 0 ? { dynamicPrompt: dynamicLines.join('\n') } : {}),
  };
}

/**
 * Built-in Layer 2 (`WorkSession`) + Specialist Roles / Review MCP Plugin (`work-sessions`):
 * exposes 24 `session_*` tools + 8 `orch_*` tools, cleanly differentiating Main Command Deck
 * from WorkSession execution.
 */
export function createWorkSessionsPlugin(app: OrcApp): AgentPlugin {
  return {
    id: 'work-sessions',
    name: 'WorkSessions & Specialist Orchestration',
    description:
      'Create, dispatch, manage, and inspect WorkSessions, plans, checkpoints, worktrees, wrap-ups, specialist roles, and code review',
    modes: ['main', 'work_session'],

    buildSystemPrompt(ctx) {
      if (!app.isStablePromptPrefixEnabled()) {
        return ctx.mode === 'main'
          ? buildMainCommandDeckPromptLegacy(app, ctx)
          : buildWorkSessionPromptLegacy(app, ctx);
      }
      const parts =
        ctx.mode === 'main'
          ? buildMainCommandDeckPromptParts(app, ctx)
          : buildWorkSessionPromptParts(app, ctx);
      if (ctx.splitDynamicSystemPrompt) {
        return parts.staticPrompt;
      }
      return [parts.staticPrompt, parts.dynamicPrompt].filter(Boolean).join('\n\n');
    },

    buildDynamicSystemPrompt(ctx) {
      if (!app.isStablePromptPrefixEnabled()) {
        return undefined;
      }
      const parts =
        ctx.mode === 'main'
          ? buildMainCommandDeckPromptParts(app, ctx)
          : buildWorkSessionPromptParts(app, ctx);
      return parts.dynamicPrompt;
    },

    createTools(ctx): readonly RegisteredPluginTool[] {
      const notifyState = (): void => {
        ctx.onStateChanged?.();
        ctx.processControl?.onStateChanged?.();
      };
      const notifyDelegation = (): void => {
        notifyState();
        ctx.processControl?.onDelegationStateChanged?.();
      };

      const tools: RegisteredPluginTool[] = [
        // ---- 24 session_* tools ----
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'session_list',
          description: 'List WorkSessions in the current domain (optionally including archived).',
          parameters: {
            type: 'object',
            properties: {
              archived: { type: 'string', enum: ['exclude', 'only', 'all'] },
              query: { type: 'string', description: 'Optional fuzzy filter (S-n, P-n, title)' },
              compact: {
                type: 'boolean',
                description: 'When true, return compact JSON with core session fields only.',
              },
            },
          },
          execute(args) {
            try {
              const archived = (args['archived'] as SessionArchiveFilter | undefined) ?? 'exclude';
              const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
              const items = query
                ? app.workSessions
                    .searchWorkSessions(query, { domainSlug: ctx.domainSlug, archived })
                    .map((m) => m.item)
                : app.workSessions.listWorkSessions(ctx.domainSlug, false, { archived });
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify(
                    items.map((s) => ({
                      id: s.id,
                      code: s.code,
                      title: s.title,
                      status: s.status,
                      policy: formatWorkSessionPolicyCompact(s.policy),
                      running: app.workSessionRunner.isRunning(s.id),
                      ...(s.worktree?.branch ? { worktree: s.worktree.branch } : {}),
                      ...(s.orcVersion !== undefined ? { orcVersion: s.orcVersion } : {}),
                      ...(s.orcCommit !== undefined ? { orcCommit: s.orcCommit } : {}),
                      ...(s.lastOrcVersion !== undefined ? { lastOrcVersion: s.lastOrcVersion } : {}),
                      ...(s.lastOrcCommit !== undefined ? { lastOrcCommit: s.lastOrcCommit } : {}),
                    })),
                  ),
                  isError: false,
                };
              }
              const tokenUsageMap = app.workSessions.getWorkSessionsTokenUsageMap(
                items.map((s) => s.id),
              );
              return {
                content: JSON.stringify(
                  items.map((s) => ({
                    id: s.id,
                    code: s.code,
                    title: s.title,
                    status: s.status,
                    policy: formatWorkSessionPolicyCompact(s.policy),
                    running: app.workSessionRunner.isRunning(s.id),
                    archivedAt: s.archivedAt ?? null,
                    worktree: s.worktree?.branch ?? null,
                    ...(s.orcVersion !== undefined ? { orcVersion: s.orcVersion } : {}),
                    ...(s.orcCommit !== undefined ? { orcCommit: s.orcCommit } : {}),
                    ...(s.lastOrcVersion !== undefined ? { lastOrcVersion: s.lastOrcVersion } : {}),
                    ...(s.lastOrcCommit !== undefined ? { lastOrcCommit: s.lastOrcCommit } : {}),
                    updatedAt: s.updatedAt,
                    tokenUsage: tokenUsageMap.get(s.id) ?? EMPTY_TOKEN_USAGE_STATS,
                  })),
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'session_get',
          description: 'Get full overview of a WorkSession (status, policy, plan, tasks, runs, worktree). Pass compact=true for a compact status summary.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              compact: {
                type: 'boolean',
                description: 'When true, return compact session status, gate, plan status, and task summary counts.',
              },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                const plan = app.store.getSessionPlan(ws.id, ws.activePlanVersion ?? undefined);
                const tree = app.sessionTasks.getTree('work_session', ws.id);
                const pendingProposalsCount = tree.flat.filter(
                  (t) => t.taskKind === 'proposal' && t.status === 'waiting_approval',
                ).length;
                const phaseGate = resolveEffectivePhaseGate(ws, {
                  hasApprovedPlan: plan?.status === 'approved',
                });
                const pauseReason =
                  ws.status === 'paused' ? app.sessionTasks.getLatestPauseReason(ws.id) : undefined;
                return {
                  content: JSON.stringify({
                    id: ws.id,
                    code: ws.code,
                    title: ws.title,
                    status: ws.status,
                    policy: formatWorkSessionPolicyCompact(ws.policy),
                    phaseGate,
                    ...(plan
                      ? {
                          activePlan: {
                            version: plan.version,
                            status: plan.status,
                            pendingApproval: plan.status === 'draft',
                          },
                        }
                      : {}),
                    taskSummary: tree.summary,
                    pendingProposalsCount,
                    ...(ws.worktree?.branch ? { worktreeBranch: ws.worktree.branch } : {}),
                    ...(pauseReason ? { pauseReason } : {}),
                    ...(ws.orcVersion !== undefined ? { orcVersion: ws.orcVersion } : {}),
                    ...(ws.orcCommit !== undefined ? { orcCommit: ws.orcCommit } : {}),
                    ...(ws.lastOrcVersion !== undefined ? { lastOrcVersion: ws.lastOrcVersion } : {}),
                    ...(ws.lastOrcCommit !== undefined ? { lastOrcCommit: ws.lastOrcCommit } : {}),
                  }),
                  isError: false,
                };
              }
              const overview = app.sessionTasks.getOverview(ws.id);
              return { content: JSON.stringify(overview, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_create',
          description: 'Create a new WorkSession without immediately running a turn.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              goal: { type: 'string' },
              preset: { type: 'string', enum: ['ship', 'fix', 'shape', 'epic', 'research', 'quick'] },
              complexity: { type: 'string', enum: ['simple', 'medium', 'complex'] },
              style: { type: 'string', enum: ['sage', 'orchestrator'] },
              useWorktree: { type: 'boolean' },
              compact: { type: 'boolean', description: 'Return compact confirmation payload.' },
            },
            required: ['goal'],
          },
          execute(args) {
            try {
              const goal = String(args['goal'] ?? '').trim();
              if (!goal) return { content: 'Missing required argument: goal', isError: true };
              const presetRaw = typeof args['preset'] === 'string' ? args['preset'] : undefined;
              const preset: WorkSessionPreset | undefined = isWorkSessionPreset(presetRaw)
                ? presetRaw
                : undefined;
              const complexityRaw =
                typeof args['complexity'] === 'string' ? args['complexity'] : undefined;
              const complexity: TaskComplexity | undefined = isTaskComplexity(complexityRaw)
                ? complexityRaw
                : undefined;
              const style: SessionStyle | undefined =
                typeof args['style'] === 'string'
                  ? parseSessionStyleStrict(args['style'])
                  : undefined;
              const explicitTitle =
                typeof args['title'] === 'string' && args['title'].trim()
                  ? args['title'].trim()
                  : undefined;
              const created = app.workSessions.createWorkSession({
                domainSlug: ctx.domainSlug,
                ...(explicitTitle ? { title: explicitTitle } : {}),
                goal,
                cwd: ctx.cwd,
                originSessionId: ctx.sessionId,
                ...(preset ? { preset } : {}),
                ...(complexity ? { complexity } : {}),
                ...(style ? { style } : {}),
                ...(typeof args['useWorktree'] === 'boolean'
                  ? { useWorktree: args['useWorktree'] }
                  : {}),
              });
              ctx.onWorkSessionCreated?.(created);
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: created.id,
                    code: created.code,
                    status: created.status,
                    policy: formatWorkSessionPolicyCompact(created.policy),
                    changed: ['created'],
                    validation: { valid: true },
                    nextStep: `WorkSession ${created.code} created.`,
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(created, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        ...(ctx.mode === 'main'
          ? [
              {
                pluginId: 'work-sessions',
                tier: 'orchestrator_plan' as const,
                name: 'session_dispatch',
                description:
                  'Non-blockingly dispatch work to a new or existing background WorkSession (returns immediately so Main stays free).',
                parameters: {
                  type: 'object',
                  properties: {
                    sessionRef: {
                      type: 'string',
                      description: 'Optional existing WorkSession code/id to send a follow-up to',
                    },
                    title: { type: 'string' },
                    prompt: { type: 'string', description: 'Concrete prompt/goal for the WorkSession' },
                    preset: {
                      type: 'string',
                      enum: ['ship', 'fix', 'shape', 'epic', 'research', 'quick'],
                    },
                    complexity: { type: 'string', enum: ['simple', 'medium', 'complex'] },
                    style: { type: 'string', enum: ['sage', 'orchestrator'] },
                    useWorktree: { type: 'boolean' },
                    requireWorktree: { type: 'boolean' },
                  },
                  required: ['prompt'],
                },
                execute(args: Record<string, unknown>) {
                  try {
                    const prompt = String(args['prompt'] ?? '').trim();
                    if (!prompt) return { content: 'Missing required argument: prompt', isError: true };
                    const sessionRef =
                      typeof args['sessionRef'] === 'string' && args['sessionRef'].trim()
                        ? args['sessionRef'].trim()
                        : undefined;
                    const presetRaw =
                      typeof args['preset'] === 'string' ? args['preset'] : undefined;
                    const preset: WorkSessionPreset | undefined = isWorkSessionPreset(presetRaw)
                      ? presetRaw
                      : undefined;
                    const complexityRaw =
                      typeof args['complexity'] === 'string' ? args['complexity'] : undefined;
                    const complexity: TaskComplexity | undefined = isTaskComplexity(complexityRaw)
                      ? complexityRaw
                      : undefined;
                    const style: SessionStyle | undefined =
                      typeof args['style'] === 'string'
                        ? parseSessionStyleStrict(args['style'])
                        : undefined;
                    const prefs = app.getUiPreferences();
                    const handle = app.workSessionRunner.dispatchTurn({
                      ...(sessionRef
                        ? { sessionRef }
                        : { domainSlug: ctx.domainSlug, cwd: ctx.cwd }),
                      ...(typeof args['title'] === 'string' && args['title'].trim()
                        ? { title: args['title'].trim() }
                        : {}),
                      goal: prompt,
                      input: prompt,
                      originSessionId: ctx.sessionId,
                      ...(preset ? { preset } : {}),
                      ...(complexity ? { complexity } : {}),
                      ...(style ? { style } : {}),
                      ...(typeof args['useWorktree'] === 'boolean'
                        ? { useWorktree: args['useWorktree'] }
                        : {}),
                      ...(typeof args['requireWorktree'] === 'boolean'
                        ? { requireWorktree: args['requireWorktree'] }
                        : {}),
                      reasoningEffort: prefs.reasoningEffort,
                      ...(ctx.processControl ? { processControl: ctx.processControl } : {}),
                    });
                    ctx.onWorkSessionCreated?.(handle.session);
                    ctx.onWorkSessionDispatched?.(handle.session.id);
                    notifyState();
                    return {
                      content: JSON.stringify(
                        {
                          dispatched: true,
                          queued: handle.queued,
                          id: handle.session.id,
                          code: handle.session.code,
                          title: handle.session.title,
                          status: handle.session.status,
                          policy: formatWorkSessionPolicyCompact(handle.session.policy),
                        },
                        null,
                        2,
                      ),
                      isError: false,
                    };
                  } catch (err) {
                    return {
                      content: err instanceof Error ? err.message : String(err),
                      isError: true,
                    };
                  }
                },
              },
            ]
          : []),
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_transition',
          description:
            'Transition a WorkSession status across the 7 states (active|waiting|paused|blocked|done|failed|cancelled).',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              toStatus: {
                type: 'string',
                enum: ['active', 'waiting', 'paused', 'blocked', 'done', 'failed', 'cancelled'],
              },
              reason: { type: 'string' },
              verificationSummary: { type: 'string' },
              compact: { type: 'boolean', description: 'Return compact transition confirmation.' },
            },
            required: ['toStatus'],
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const fromStatus = ws.status;
              const toStatus = parseWorkSessionStatusStrict(String(args['toStatus'] ?? ''));
              const reason = typeof args['reason'] === 'string' ? args['reason'] : undefined;
              if (toStatus === 'cancelled') {
                const cancelled = app.workSessionRunner.cancelSession(ws.id, reason);
                notifyState();
                if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                  return {
                    content: JSON.stringify({
                      ok: true,
                      id: cancelled.id,
                      code: cancelled.code,
                      fromStatus,
                      status: cancelled.status,
                      changed: ['status'],
                      validation: { valid: true },
                    }),
                    isError: false,
                  };
                }
                return { content: JSON.stringify(cancelled, null, 2), isError: false };
              }
              const res = app.workSessions.transitionWorkSession(ws.id, toStatus, {
                ...(reason ? { reason } : {}),
                ...(typeof args['verificationSummary'] === 'string'
                  ? { verificationSummary: args['verificationSummary'] }
                  : {}),
                actor: 'agent',
              });
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: res.session.id,
                    code: res.session.code,
                    fromStatus,
                    status: res.session.status,
                    changed: ['status'],
                    validation: { valid: true },
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(res.session, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_update_policy',
          description:
            'Update WorkSession policy (style, preset, complexity, phaseGate, verificationMode, noWorktree). Changing preset or complexity also syncs preset workflow steps.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              style: { type: 'string', enum: ['sage', 'orchestrator'] },
              preset: { type: ['string', 'null'] },
              complexity: { type: ['string', 'null'], enum: ['simple', 'medium', 'complex', null] },
              phaseGate: { type: 'string', enum: ['none', 'plan_approval', 'readonly_only'] },
              verificationMode: { type: 'string', enum: ['quick', 'strict'] },
              noWorktree: { type: 'boolean' },
              reason: { type: 'string' },
              compact: { type: 'boolean', description: 'Return compact policy update confirmation.' },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const patch: WorkSessionPolicyPatch = {
                ...(typeof args['style'] === 'string'
                  ? { style: parseSessionStyleStrict(args['style']) }
                  : {}),
                ...(args['preset'] === null
                  ? { preset: null }
                  : isWorkSessionPreset(args['preset'])
                    ? { preset: args['preset'] }
                    : {}),
                ...(args['complexity'] === null
                  ? { complexity: null }
                  : typeof args['complexity'] === 'string'
                    ? { complexity: parseTaskComplexityStrict(args['complexity']) }
                    : {}),
                ...(typeof args['phaseGate'] === 'string'
                  ? { phaseGate: parseWorkSessionPhaseGateStrict(args['phaseGate']) }
                  : {}),
                ...(typeof args['verificationMode'] === 'string'
                  ? {
                      verificationMode: parseWorkSessionVerificationModeStrict(
                        args['verificationMode'],
                      ),
                    }
                  : {}),
                ...(typeof args['noWorktree'] === 'boolean'
                  ? { noWorktree: args['noWorktree'] }
                  : {}),
              };
              const updated = app.workSessions.updateWorkSessionPolicy(ws.id, patch, {
                ...(typeof args['reason'] === 'string' ? { reason: args['reason'] } : {}),
                actor: 'agent',
              });
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: updated.id,
                    code: updated.code,
                    policy: formatWorkSessionPolicyCompact(updated.policy),
                    changed: Object.keys(patch),
                    validation: { valid: true },
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(updated, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'tracking',
          name: 'session_advance_step',
          description:
            'Advance, complete, skip, or update a preset workflow step in a medium/complex WorkSession (automatically activates the next pending step).',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              stepId: {
                type: 'string',
                description: 'Step ID to update (defaults to current active step if omitted)',
              },
              status: {
                type: 'string',
                enum: ['in_progress', 'waiting', 'done', 'skipped'],
                description: 'Target status (default: done)',
              },
              summary: { type: 'string', description: 'Concise summary of step result' },
              evidence: {
                type: 'string',
                description: 'Concrete verification/file/command evidence for this step',
              },
              compact: {
                type: 'boolean',
                description: 'Return compact updatedStep, nextStep, and validation result without full workflowSteps.',
              },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const rawStatus =
                typeof args['status'] === 'string' ? args['status'].trim().toLowerCase() : 'done';
              const status: WorkflowStepStatus = isWorkflowStepStatus(rawStatus)
                ? rawStatus
                : 'done';
              const res = app.workSessions.advanceWorkflowStep(ws.id, {
                ...(typeof args['stepId'] === 'string' && args['stepId'].trim()
                  ? { stepId: args['stepId'].trim() }
                  : {}),
                status,
                ...(typeof args['summary'] === 'string' ? { summary: args['summary'] } : {}),
                ...(typeof args['evidence'] === 'string' ? { evidence: args['evidence'] } : {}),
                actor: ctx.mode === 'main' ? 'user' : 'agent',
              });
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    sessionCode: res.session.code,
                    changed: ['workflowSteps'],
                    updatedStep: {
                      id: res.updatedStep.id,
                      status: res.updatedStep.status,
                    },
                    nextStep: res.nextStep
                      ? {
                          id: res.nextStep.id,
                          title: res.nextStep.title,
                          status: res.nextStep.status,
                        }
                      : null,
                    validation: { valid: true },
                  }),
                  isError: false,
                };
              }
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    sessionCode: res.session.code,
                    updatedStep: res.updatedStep,
                    nextStep: res.nextStep ?? null,
                    workflowSteps: res.session.workflowSteps ?? [],
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              if (err instanceof VerificationGateError) {
                const latestWs = app.workSessions.getWorkSessionOptional(
                  ctx.workSessionId ?? String(args['sessionRef'] ?? ''),
                );
                const currentStep = latestWs?.workflowSteps?.find((s) =>
                  typeof args['stepId'] === 'string' && args['stepId'].trim()
                    ? s.id.toLowerCase() === args['stepId'].trim().toLowerCase()
                    : s.status === 'in_progress' || s.status === 'waiting',
                );
                return {
                  content: JSON.stringify(
                    {
                      ok: false,
                      gated: true,
                      reason: 'verification_gate_blocked',
                      blockingKeys: err.blockingKeys,
                      blockers: err.evaluation.blockers,
                      nextAction: err.nextAction,
                      currentStep: currentStep
                        ? { id: currentStep.id, title: currentStep.title, status: currentStep.status }
                        : null,
                      message: err.message,
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'side_effect',
          name: 'session_waive_finding',
          description:
            'Waive specific unresolved review finding(s) with an auditable reason (requires explicit user confirmation via DangerGuard).',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              findingIds: {
                type: 'array',
                items: { type: 'string' },
                description: 'Review findingId(s) or unambiguous localId(s) to waive.',
              },
              reason: {
                type: 'string',
                description: 'Concrete justification for waiving the finding(s) (at least 3 chars).',
              },
              compact: { type: 'boolean' },
            },
            required: ['findingIds', 'reason'],
          },
          async execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const rawIds = args['findingIds'];
              if (!Array.isArray(rawIds)) {
                return {
                  content: 'findingIds must be a non-empty string array.',
                  isError: true,
                };
              }
              const findingIds = rawIds.filter(
                (id): id is string => typeof id === 'string' && id.trim().length > 0,
              );
              const reason = typeof args['reason'] === 'string' ? args['reason'] : '';
              const result = app.workSessions.waiveReviewFindings(ws.id, {
                findingIds,
                reason,
                actor: 'user',
              });
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    sessionCode: result.session.code,
                    waivedIds: result.waived.map((f) => f.findingId),
                    alreadyTerminalIds: result.alreadyTerminal.map((f) => f.findingId),
                    evidenceRef: result.evidenceRef,
                  }),
                  isError: false,
                };
              }
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    sessionCode: result.session.code,
                    waived: result.waived,
                    alreadyTerminal: result.alreadyTerminal,
                    evidenceRef: result.evidenceRef,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_complete',
          description:
            'Mark a WorkSession as done (requires verificationSummary under strict policy; blocked when touched Git repos have uncommitted/unmerged/unpushed changes unless force=true; verification gate is only bypassed via allowIncompleteClosure=true with non-empty reason and user DangerGuard confirmation).',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              verificationSummary: { type: 'string' },
              reason: { type: 'string' },
              force: { type: 'boolean' },
              allowIncompleteClosure: {
                type: 'boolean',
                description:
                  'When true (with a non-empty reason and explicit DangerGuard user approval), closes the WorkSession as [unverified_incomplete_closure] despite verification gate blockers.',
              },
              compact: {
                type: 'boolean',
                description:
                  'When true, return compact completion confirmation while ALWAYS preserving delivery/workflow/task gates and errors in full.',
              },
            },
          },
          async execute(args) {
            try {
              let ws = resolveWorkSessionRef(app, ctx, args);
              const force = args['force'] === true;
              const allowIncompleteClosureArg = args['allowIncompleteClosure'] === true;
              const verificationSummary =
                typeof args['verificationSummary'] === 'string'
                  ? args['verificationSummary']
                  : undefined;
              const reason = typeof args['reason'] === 'string' ? args['reason'] : undefined;

              if (allowIncompleteClosureArg && !(reason && reason.trim().length > 0)) {
                return {
                  content:
                    'allowIncompleteClosure=true requires a non-empty reason explaining why incomplete closure was authorized.',
                  isError: true,
                };
              }

              // Reconcile stale 'active' worktree status when the worktree path is already absent on disk.
              // Uses inspectGitWorktreeStatus so unmerged commits on a surviving branch mark 'missing'
              // instead of silently marking 'cleaned'.
              const wtReconcile = await reconcileAbsentActiveWorktree(app.store, ws);
              ws = wtReconcile.session;

              const deliveryWarnings: string[] = [];
              if (!force && !allowIncompleteClosureArg && ctx.mode !== 'main') {
                // If worktree was marked 'missing' because its directory was removed while unmerged
                // commits remain on the session branch, fail closed with delivery_gate_pending_git_changes.
                if (ws.worktree?.status === 'missing') {
                  const missingLive =
                    wtReconcile.live ?? (await inspectGitWorktreeStatus(ws.worktree).catch(() => undefined));
                  if (
                    missingLive &&
                    missingLive.branchExists &&
                    missingLive.commitsAheadOfBase > 0 &&
                    !missingLive.isMergedIntoDefault
                  ) {
                    const held =
                      ws.status === 'active'
                        ? app.workSessions.transitionWorkSession(ws.id, 'waiting', {
                            ...(verificationSummary ? { verificationSummary } : {}),
                            reason: `Delivery gate: worktree directory is missing on disk while branch '${ws.worktree.branch}' still has ${missingLive.unmergedIntoDefault} unmerged commit(s).`,
                            actor: 'system',
                          }).session
                        : ws;
                    notifyState();
                    return {
                      content: JSON.stringify(
                        {
                          ok: false,
                          gated: true,
                          reason: 'delivery_gate_pending_git_changes',
                          status: held.status,
                          sessionCode: held.code,
                          deliverySummary: `${path.basename(ws.worktree.repoRoot)} (${ws.worktree.branch}): unmerged_branch (${missingLive.unmergedIntoDefault} unmerged commit(s))`,
                          pendingRepos: [
                            {
                              repo: path.basename(ws.worktree.repoRoot),
                              path: ws.worktree.repoRoot,
                              branch: ws.worktree.branch,
                              isWorktree: true,
                              unmergedCount: missingLive.unmergedIntoDefault,
                              pendingItems: ['unmerged_branch'],
                            },
                          ],
                          guidance: `Worktree directory '${ws.worktree.worktreePath}' is missing on disk, but branch '${ws.worktree.branch}' still has ${missingLive.unmergedIntoDefault} unmerged commit(s) not merged into '${ws.worktree.baseBranch}'. Merge or confirm discarding before calling session_complete (or pass force=true if explicitly approved).`,
                          message: `Blocked premature session_complete: worktree '${ws.worktree.branch}' is missing on disk with ${missingLive.unmergedIntoDefault} unmerged commit(s).`,
                        },
                        null,
                        2,
                      ),
                      isError: false,
                    };
                  }
                }
                const liveTools = app.workSessionRunner.getLiveView(ws.id)?.stream.tools ?? [];
                const toolPaths = extractTouchedPathsFromTools(liveTools, ws.cwd);
                const sessionRuns = app.store.listRuns({ workSessionId: ws.id, limit: 200 });
                const sessionTasks = app.store.listSessionTasks('work_session', ws.id);
                const seenRunIds = new Set<string>();
                const eventPaths: string[] = [];
                const collectPathsFromRun = (runId: string): void => {
                  if (seenRunIds.has(runId)) return;
                  seenRunIds.add(runId);
                  eventPaths.push(
                    ...extractTouchedPathsFromRunEvents(app.store.listRunEvents(runId), ws.cwd),
                  );
                };
                for (const run of sessionRuns) {
                  collectPathsFromRun(run.id);
                }
                for (const task of sessionTasks) {
                  for (const run of app.store.listRuns({ sessionTaskId: task.id, limit: 30 })) {
                    collectPathsFromRun(run.id);
                  }
                }
                const taskArtifacts = sessionTasks.flatMap((t) => t.artifacts);
                const remapCleanedWorktreePath = (raw: string): string => {
                  if (
                    ws.worktree?.status !== 'cleaned' ||
                    !ws.worktree.worktreePath ||
                    !ws.worktree.repoRoot
                  ) {
                    return raw;
                  }
                  const resolved = expandHomeAndResolve(raw, ws.cwd);
                  if (!resolved) return raw;
                  const wtRoot = path.resolve(ws.worktree.worktreePath);
                  const repoRoot = path.resolve(ws.worktree.repoRoot);
                  if (resolved === wtRoot) return repoRoot;
                  if (resolved.startsWith(`${wtRoot}${path.sep}`)) {
                    const rel = path.relative(wtRoot, resolved);
                    if (rel && !rel.startsWith('..')) {
                      return path.resolve(repoRoot, rel);
                    }
                  }
                  return raw;
                };
                const mergedPaths = [
                  ...new Set(
                    [...toolPaths, ...eventPaths, ...taskArtifacts].map(remapCleanedWorktreePath),
                  ),
                ];
                const extraRepoRoots =
                  ws.worktree?.status === 'active'
                    ? [ws.worktree.worktreePath]
                    : ws.worktree?.status === 'cleaned' && ws.worktree.repoRoot
                      ? [ws.worktree.repoRoot]
                      : undefined;
                if (mergedPaths.length > 0 || (extraRepoRoots && extraRepoRoots.length > 0)) {
                  const gitDelivery = await inspectGitDeliveryState({
                    cwd: ws.cwd,
                    touchedPaths: mergedPaths,
                    ...(extraRepoRoots ? { extraRepoRoots } : {}),
                  }).catch(() => undefined);
                  const wsDomain =
                    app.store.getDomainById(ws.domainId) ??
                    app.domains.get(ctx.domainSlug) ??
                    app.domains.getActive();
                  const effectivePolicy = app.domains.resolveEffectivePolicy(wsDomain);
                  const deliveryMode = effectivePolicy.delivery.mode;
                  const protectDefaultBranch = effectivePolicy.delivery.protectDefaultBranch;
                  const isUncommittedExempt = (r: GitRepoDeliveryStatus): boolean => {
                    if (!r.pendingItems.includes('uncommitted_changes')) return false;
                    // Never exempt uncommitted changes inside an active isolated worktree.
                    if (r.isWorktree) return false;
                    // Never exempt when the repo has active merge/rebase/cherry-pick conflicts.
                    if (r.hasConflicts) return false;
                    const dirtyIntersects = repoDirtyPathsIntersectTouched(r);
                    if (
                      ws.worktree?.status === 'cleaned' &&
                      path.resolve(r.repoRoot) === path.resolve(ws.worktree.repoRoot) &&
                      r.aheadCount === 0 &&
                      r.unmergedCount === 0 &&
                      (r.touchedInRepo.length === 0 || dirtyIntersects === false)
                    ) {
                      return true;
                    }
                    if (r.touchedInRepo.length > 0 && dirtyIntersects === false) {
                      return true;
                    }
                    return false;
                  };
                  const evaluatedRepos = gitDelivery
                    ? gitDelivery.repos.map((r) => {
                        const baseItems =
                          deliveryMode === 'auto_local_confirm_remote' ||
                          deliveryMode === 'mr_required' ||
                          deliveryMode === 'auto_all'
                            ? r.pendingItems.filter(
                                (item) => item !== 'unpushed_commits' || r.hasRemote,
                              )
                            : r.pendingItems;
                        const exempted = isUncommittedExempt(r);
                        const effectiveItems = exempted
                          ? baseItems.filter((item) => item !== 'uncommitted_changes')
                          : baseItems;
                        if (exempted) {
                          deliveryWarnings.push(
                            `Ignored unrelated uncommitted changes in ${r.repoName} (${r.displayRoot}): dirty=${r.dirtyCount}, untracked=${r.untrackedCount}.`,
                          );
                        }
                        return { repo: r, effectiveItems };
                      })
                    : [];
                  const effectivePendingEntries = evaluatedRepos.filter(
                    (entry) => entry.effectiveItems.length > 0,
                  );
                  const effectivePendingRepos = effectivePendingEntries.map((entry) => entry.repo);
                  if (gitDelivery && effectivePendingEntries.length > 0) {
                    const hasUnpushedWithRemote = effectivePendingEntries.some(
                      ({ repo, effectiveItems }) =>
                        repo.hasRemote && effectiveItems.includes('unpushed_commits'),
                    );
                    const hasLocalOnlyPending =
                      deliveryMode === 'auto_local_confirm_remote' &&
                      !protectDefaultBranch &&
                      !hasUnpushedWithRemote &&
                      effectivePendingEntries.some(
                        ({ effectiveItems }) =>
                          effectiveItems.includes('uncommitted_changes') ||
                          effectiveItems.includes('unmerged_branch'),
                      );
                    const held =
                      ws.status === 'active'
                        ? app.workSessions.transitionWorkSession(ws.id, 'waiting', {
                            ...(verificationSummary ? { verificationSummary } : {}),
                            reason:
                              deliveryMode === 'mr_required'
                                ? 'Delivery gate (mr_required): pending Git changes must be pushed on a feature branch and delivered via MR/PR before closing.'
                                : 'Delivery gate: pending Git changes (uncommitted/unmerged/unpushed) require user decision before closing.',
                            actor: 'system',
                          }).session
                        : ws;
                    const latestCp = app.checkpoints.getLatest(held.id);
                    app.checkpoints.saveCheckpoint(held.id, {
                      stage: held.status,
                      ...(latestCp?.confirmedIntent
                        ? { confirmedIntent: latestCp.confirmedIntent }
                        : {}),
                      ...(latestCp?.criterion ? { criterion: latestCp.criterion } : {}),
                      decisions: latestCp?.decisions ?? [],
                      blockers: [],
                      nextAction:
                        deliveryMode === 'mr_required'
                          ? `Pending MR-required Git delivery (${gitDelivery.summaryLine}). Do NOT merge directly into the default branch; confirm branch push + MR/PR creation${effectivePolicy.delivery.releaseStages.length > 0 ? ` and release stages (${effectivePolicy.delivery.releaseStages.join(' → ')})` : ''}.`
                          : hasLocalOnlyPending
                            ? `Pending local Git delivery (${gitDelivery.summaryLine}). Complete local commit/merge cleanly first, then confirm remote push if a remote exists.`
                            : `Pending Git delivery (${gitDelivery.summaryLine}). Confirm commit/merge/push/deploy with user before completing.`,
                      contextSummary:
                        verificationSummary ||
                        reason ||
                        `Verified locally; awaiting delivery disposition (${gitDelivery.summaryLine}).`,
                    });
                    notifyState();
                    const stagesNote =
                      effectivePolicy.delivery.releaseStages.length > 0
                        ? ` Configured release stages: ${effectivePolicy.delivery.releaseStages.join(' → ')}${effectivePolicy.delivery.approvalRequiredStages.length > 0 ? ` (approval required: ${effectivePolicy.delivery.approvalRequiredStages.join(', ')})` : ''}.`
                        : '';
                    const reviewNote = effectivePolicy.review.requiredBeforeDelivery
                      ? ' Code review is required before delivery in this domain.'
                      : '';
                    const guidance =
                      deliveryMode === 'mr_required'
                        ? `Domain delivery mode is \`mr_required\` (mergeStrategy=\`${effectivePolicy.delivery.mergeStrategy}\`, protectDefaultBranch=\`${protectDefaultBranch ? 'on' : 'off'}\`). Do NOT merge directly into or push directly to the default branch. Keep the session in \`waiting\`, audit branch/secret-scan status once read-only, and present ONE confirmation choice to push the feature branch and create/update an MR/PR.${reviewNote}${stagesNote} Only pass \`force=true\` if the user explicitly approved closing while the branch awaits MR merge.`
                        : deliveryMode === 'auto_local_confirm_remote'
                          ? hasLocalOnlyPending
                            ? `Delivery mode is \`auto_local_confirm_remote\` and only local \`uncommitted_changes\` / \`unmerged_branch\` remain (no unpushed remote commits yet). If changes are clean, conflict-free, and require no destructive Git commands, you may directly complete local \`commit\` and local default-branch \`merge\` (and clean worktree cleanup) without pausing to ask first; then call \`session_complete\` directly if no remote exists, or hold in \`waiting\` and present ONE complete end-to-end delivery option (\`- [1] (推荐)\` secret-scan & push, \`- [2]\` 交付并自动启动统一收尾（知识总结 + Skill 优化 + orc 优化）, \`- [3]\` 暂不推送).${reviewNote}${stagesNote} Only pass \`force=true\` if the user explicitly approved leaving local changes pending, OR if this session’s own commits are already delivered and the only remaining ahead commit belongs to an unrelated concurrent session (state that reason explicitly).`
                            : `Delivery mode is \`auto_local_confirm_remote\`${protectDefaultBranch ? ' with protected default branch' : ''} and remote/branch delivery remains. Keep the session in \`waiting\`, audit remaining wrap-up steps once read-only, and present ONE complete end-to-end delivery option (\`- [1] (推荐)\` covering secret-scan & push plus any remaining local commit/merge/cleanup, paired with \`- [2]\` 交付并自动启动统一收尾（知识总结 + Skill 优化 + orc 优化） and narrower fallbacks).${reviewNote}${stagesNote} Only pass \`force=true\` if the user explicitly asked to close without pushing, OR if this session’s own commits are already delivered and the only remaining ahead commit belongs to an unrelated concurrent session (state that reason explicitly).`
                          : `Local edits are still uncommitted, unmerged, or unpushed (deliveryMode=\`${deliveryMode}\`). Keep the session in waiting, audit all remaining wrap-up steps once read-only, and present ONE complete end-to-end delivery option (- [1] (推荐) covering commit → ${protectDefaultBranch ? 'branch push & MR/PR' : 'merge → rebuild/worktree cleanup → secret-scan & push'}, paired with an optional combined choice such as \`- [2]\` 交付并自动启动统一收尾（知识总结 + Skill 优化 + orc 优化）) plus narrower fallbacks.${reviewNote}${stagesNote} Only pass force=true if the user explicitly asked to close without committing/pushing, OR if this session’s own commits are already delivered and the only remaining ahead commit belongs to an unrelated concurrent session (state that reason explicitly).`;
                    return {
                      content: JSON.stringify(
                        {
                          ok: false,
                          gated: true,
                          reason: 'delivery_gate_pending_git_changes',
                          deliveryMode,
                          domainDeliveryPolicy: effectivePolicy.delivery,
                          status: held.status,
                          sessionCode: held.code,
                          deliverySummary: gitDelivery.summaryLine,
                          pendingRepos: effectivePendingEntries.map(({ repo: r, effectiveItems }) => ({
                            repo: r.repoName,
                            path: r.displayRoot,
                            branch: r.branch,
                            isWorktree: r.isWorktree,
                            hasRemote: r.hasRemote,
                            dirtyCount: r.dirtyCount,
                            untrackedCount: r.untrackedCount,
                            unmergedCount: r.unmergedCount,
                            aheadCount: r.aheadCount,
                            pendingItems: effectiveItems,
                          })),
                          ...(deliveryWarnings.length > 0 ? { deliveryWarnings } : {}),
                          gitDelivery,
                          guidance,
                          message:
                            deliveryMode === 'mr_required'
                              ? 'Blocked premature session_complete: domain policy requires MR/PR delivery (mr_required). Hold in waiting and confirm feature-branch push + MR creation rather than merging locally into the default branch.'
                              : hasLocalOnlyPending
                                ? 'Blocked premature session_complete: touched Git repo(s) still have local uncommitted/unmerged changes. Under auto_local_confirm_remote you may finish local commit/merge first, then re-evaluate remote push or pass force=true if explicitly approved.'
                                : 'Blocked premature session_complete: touched Git repo(s) still have uncommitted/unmerged/unpushed changes. Hold in waiting and ask the user whether to commit/merge/push, or pass force=true if the user explicitly approved leaving them pending.',
                        },
                        null,
                        2,
                      ),
                      isError: false,
                    };
                  }
                }

                const effectiveComplexity = resolveEffectiveComplexity(ws.policy);
                if (effectiveComplexity === 'medium' || effectiveComplexity === 'complex') {
                  const incompleteSteps = listIncompleteRequiredWorkflowSteps(ws.workflowSteps);
                  const sessionTasks = app.store
                    .listSessionTasks('work_session', ws.id)
                    .filter((t) => t.taskKind !== 'proposal');
                  // Phase 5 Q2 (P1-3): NEVER allow a bare non-empty `verificationSummary` string to
                  // bypass an incomplete required `verify` step when the session has Layer 3 tasks.
                  const onlyZeroTaskFinalVerifyRemaining =
                    sessionTasks.length === 0 &&
                    incompleteSteps.length === 1 &&
                    incompleteSteps[0]!.gate === 'verify_evidence' &&
                    Boolean(verificationSummary?.trim());
                  if (incompleteSteps.length > 0 && !onlyZeroTaskFinalVerifyRemaining) {
                    const held =
                      ws.status === 'active'
                        ? app.workSessions.transitionWorkSession(ws.id, 'waiting', {
                            ...(verificationSummary ? { verificationSummary } : {}),
                            reason: `Workflow step gate: incomplete required step(s): ${incompleteSteps.map((s) => s.id).join(', ')}`,
                            actor: 'system',
                          }).session
                        : ws;
                    notifyState();
                    return {
                      content: JSON.stringify(
                        {
                          ok: false,
                          gated: true,
                          reason: 'workflow_steps_incomplete',
                          status: held.status,
                          sessionCode: held.code,
                          complexity: effectiveComplexity,
                          incompleteSteps: incompleteSteps.map((s) => ({
                            id: s.id,
                            title: s.title,
                            status: s.status,
                            gate: s.gate,
                          })),
                          guidance:
                            'Medium/complex WorkSession still has incomplete required preset workflow steps. Complete or explicitly skip them via `session_advance_step` with concrete summary/evidence before calling `session_complete`, or pass force=true if the user explicitly approved early closure.',
                        },
                        null,
                        2,
                      ),
                      isError: false,
                    };
                  }
                }
              }

              // Phase 5 Q2: Unified verification gate runs for ALL complexities and NEVER lets
              // agent force=true silently bypass unfinished/failed/blocked/waiting_approval/stale tasks.
              // Only explicit user-authorized `allowIncompleteClosure=true` (DangerGuard confirmed +
              // non-empty reason) or Layer 1 main-mode `force=true` permits `[unverified_incomplete_closure]`.
              const baseActor = ctx.mode === 'main' ? 'user' : 'agent';
              const allowIncompleteUserClosure =
                (allowIncompleteClosureArg && Boolean(reason?.trim())) ||
                (force && baseActor === 'user');
              const effectiveActor = allowIncompleteUserClosure ? 'user' : baseActor;
              try {
                app.workSessions.markRemainingWorkflowStepsDone(ws.id, verificationSummary, {
                  actor: effectiveActor,
                  allowIncompleteClosure: allowIncompleteUserClosure,
                });
                const completed = app.workSessions.completeWorkSession(ws.id, {
                  ...(verificationSummary ? { verificationSummary } : {}),
                  ...(reason ? { reason } : {}),
                  actor: effectiveActor,
                  allowIncompleteClosure: allowIncompleteUserClosure,
                });
                const isUnverifiedEarlyClose = Boolean(
                  completed.verificationSummary?.includes('[unverified_incomplete_closure]'),
                );
                app.handoffs.dismissForSession(completed.id, {
                  kind: isUnverifiedEarlyClose ? 'dismiss' : 'complete',
                  label: isUnverifiedEarlyClose ? '手动结束（未完成验收）' : '验收完成',
                  ...(completed.verificationSummary ? { detail: completed.verificationSummary } : {}),
                });
                const waivedVerifications = app.store
                  .listSessionTasks('work_session', completed.id)
                  .filter(
                    (t) =>
                      t.status === 'skipped' &&
                      (isVerificationOrReviewTask(t) ||
                        Boolean(t.note?.includes('[waived_verification]'))),
                  )
                  .map((t) => ({
                    key: t.key ?? t.id,
                    title: t.title,
                    ...(t.roleId ? { roleId: t.roleId } : {}),
                    ...(t.stepId ? { stepId: t.stepId } : {}),
                    ...(t.taskKind ? { taskKind: t.taskKind } : {}),
                    reason:
                      (t.note ?? '').replace(/^\[waived_verification\]\s*/iu, '').trim() ||
                      'Skipped',
                    waivedVerification: true as const,
                  }));
                const completionWarnings = [
                  ...deliveryWarnings,
                  ...waivedVerifications.map(
                    (w) =>
                      `[waived_verification] Skipped verification/review task '${w.key}' (${w.title}): ${w.reason}`,
                  ),
                ];
                notifyState();
                if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                  return {
                    content: JSON.stringify({
                      ok: true,
                      id: completed.id,
                      code: completed.code,
                      status: completed.status,
                      changed: ['status'],
                      validation: { valid: true, gated: false },
                      ...(deliveryWarnings.length > 0 ? { deliveryWarnings } : {}),
                      ...(waivedVerifications.length > 0 ? { waivedVerifications } : {}),
                      ...(completionWarnings.length > 0 ? { warnings: completionWarnings } : {}),
                      nextStep: `WorkSession ${completed.code} completed.`,
                    }),
                    isError: false,
                  };
                }
                return {
                  content: JSON.stringify(
                    {
                      ok: true,
                      ...completed,
                      ...(deliveryWarnings.length > 0 ? { deliveryWarnings } : {}),
                      ...(waivedVerifications.length > 0 ? { waivedVerifications } : {}),
                      ...(completionWarnings.length > 0 ? { warnings: completionWarnings } : {}),
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              } catch (gateErr) {
                if (gateErr instanceof VerificationGateError) {
                  const held =
                    ws.status === 'active'
                      ? app.workSessions.transitionWorkSession(ws.id, 'waiting', {
                          ...(verificationSummary ? { verificationSummary } : {}),
                          reason: gateErr.message.slice(0, 300),
                          actor: 'system',
                        }).session
                      : app.workSessions.getWorkSession(ws.id);
                  notifyState();
                  return {
                    content: JSON.stringify(
                      {
                        ok: false,
                        gated: true,
                        reason: 'verification_gate_blocked',
                        status: held.status,
                        sessionCode: held.code,
                        blockingKeys: gateErr.blockingKeys,
                        blockers: gateErr.evaluation.blockers,
                        nextAction: gateErr.nextAction,
                        guidance: gateErr.message,
                      },
                      null,
                      2,
                    ),
                    isError: false,
                  };
                }
                throw gateErr;
              }
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        ...(ctx.mode === 'main'
          ? [
              {
                pluginId: 'work-sessions',
                tier: 'orchestrator_plan' as const,
                name: 'session_rename',
                description: 'Rename a WorkSession title.',
                parameters: {
                  type: 'object',
                  properties: {
                    sessionRef: { type: 'string' },
                    title: { type: 'string' },
                  },
                  required: ['title'],
                },
                execute(args: Record<string, unknown>) {
                  try {
                    const ws = resolveWorkSessionRef(app, ctx, args);
                    const updated = app.workSessions.renameWorkSession(
                      ws.id,
                      String(args['title'] ?? ''),
                    );
                    notifyState();
                    return { content: JSON.stringify(updated, null, 2), isError: false };
                  } catch (err) {
                    return {
                      content: err instanceof Error ? err.message : String(err),
                      isError: true,
                    };
                  }
                },
              },
            ]
          : []),
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_pause',
          description: 'Pause a running or active WorkSession and record a breakpoint checkpoint.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              reason: { type: 'string' },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const reason = typeof args['reason'] === 'string' ? args['reason'] : undefined;
              if (ctx.sessionId === ws.transcriptSessionId) {
                const paused = app.sessionTasks.pauseSession(ws.id, reason ?? 'Paused by agent');
                notifyState();
                return { content: JSON.stringify({ session: paused, hadRunningJob: false }, null, 2), isError: false };
              }
              const res = app.workSessionRunner.pauseOrCancelSession(ws.id, 'pause', reason);
              notifyState();
              return { content: JSON.stringify(res, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_resume',
          description: 'Resume a paused, failed, blocked, or waiting WorkSession from its latest checkpoint.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              userNote: { type: 'string' },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const res = app.workSessionRunner.dispatchResume({
                sessionRef: ws.id,
                ...(typeof args['userNote'] === 'string' ? { userNote: args['userNote'] } : {}),
                originSessionId: ctx.sessionId,
                ...(ctx.processControl ? { processControl: ctx.processControl } : {}),
              });
              ctx.onWorkSessionDispatched?.(ws.id);
              notifyState();
              return {
                content: JSON.stringify(
                  { resumed: true, code: ws.code, queued: res.handle.queued },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_cancel',
          description: 'Cancel a WorkSession and abort any active background execution.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              reason: { type: 'string' },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const cancelled = app.workSessionRunner.cancelSession(
                ws.id,
                typeof args['reason'] === 'string' ? args['reason'] : undefined,
              );
              notifyState();
              return { content: JSON.stringify(cancelled, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        ...(ctx.mode === 'main'
          ? [
              {
                pluginId: 'work-sessions',
                tier: 'orchestrator_plan' as const,
                name: 'session_archive',
                description:
                  'Archive a WorkSession (pausing if running and clearing pending handoffs).',
                parameters: {
                  type: 'object',
                  properties: {
                    sessionRef: { type: 'string' },
                    reason: { type: 'string' },
                  },
                },
                execute(args: Record<string, unknown>) {
                  try {
                    const ws = resolveWorkSessionRef(app, ctx, args);
                    const archived = app.workSessionRunner.archiveSession(ws.id, {
                      ...(typeof args['reason'] === 'string' ? { reason: args['reason'] } : {}),
                    });
                    notifyState();
                    return { content: JSON.stringify(archived, null, 2), isError: false };
                  } catch (err) {
                    return {
                      content: err instanceof Error ? err.message : String(err),
                      isError: true,
                    };
                  }
                },
              },
              {
                pluginId: 'work-sessions',
                tier: 'orchestrator_plan' as const,
                name: 'session_unarchive',
                description: 'Restore an archived WorkSession back to the active sidebar.',
                parameters: {
                  type: 'object',
                  properties: {
                    sessionRef: { type: 'string' },
                    reason: { type: 'string' },
                  },
                  required: ['sessionRef'],
                },
                execute(args: Record<string, unknown>) {
                  try {
                    const ws = resolveWorkSessionRef(app, ctx, args);
                    const restored = app.workSessionRunner.unarchiveSession(
                      ws.id,
                      typeof args['reason'] === 'string' ? args['reason'] : undefined,
                    );
                    notifyState();
                    return { content: JSON.stringify(restored, null, 2), isError: false };
                  } catch (err) {
                    return {
                      content: err instanceof Error ? err.message : String(err),
                      isError: true,
                    };
                  }
                },
              },
            ]
          : []),
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'session_get_result',
          description:
            'Retrieve a bounded structured result packet (handoff, checkpoint, tasks, optional transcript tail) for a WorkSession. For full untruncated output of a specific Layer 3 task, call task_get_output({ sessionRef, taskRef }).',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              includeTranscript: { type: 'boolean' },
              maxMessages: { type: 'number' },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const packet = app.handoffs.buildSessionResultPacket(ws.id, {
                ...(typeof args['includeTranscript'] === 'boolean'
                  ? { includeTranscript: args['includeTranscript'] }
                  : {}),
                ...(typeof args['maxMessages'] === 'number'
                  ? { maxMessages: args['maxMessages'] }
                  : {}),
              });
              return { content: JSON.stringify(packet, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        ...(ctx.mode === 'main'
          ? [
              {
                pluginId: 'work-sessions',
                tier: 'readonly' as const,
                name: 'session_list_inbox',
                description: 'List pending WorkSession handoff reports awaiting disposition.',
                parameters: {
                  type: 'object',
                  properties: { limit: { type: 'number' } },
                },
                execute(args: Record<string, unknown>) {
                  try {
                    const limit = typeof args['limit'] === 'number' ? args['limit'] : 20;
                    const items = app.handoffs.listPending(ctx.domainSlug, limit);
                    return { content: JSON.stringify(items, null, 2), isError: false };
                  } catch (err) {
                    return {
                      content: err instanceof Error ? err.message : String(err),
                      isError: true,
                    };
                  }
                },
              },
              {
                pluginId: 'work-sessions',
                tier: 'tracking' as const,
                name: 'session_ack_handoff',
                description: 'Dismiss / acknowledge pending handoff reports by sessionRef or "all".',
                parameters: {
                  type: 'object',
                  properties: {
                    refs: { type: 'array', items: { type: 'string' } },
                  },
                },
                execute(args: Record<string, unknown>) {
                  try {
                    const refs = Array.isArray(args['refs'])
                      ? args['refs'].filter((r): r is string => typeof r === 'string')
                      : undefined;
                    const targets = app.handoffs.resolveHandoffsForAction(ctx.domainSlug, refs);
                    const dismissed = app.handoffs.markDismissed(
                      targets.map((h) => h.id),
                      ctx.domainSlug,
                    );
                    notifyState();
                    return { content: JSON.stringify({ dismissed }), isError: false };
                  } catch (err) {
                    return {
                      content: err instanceof Error ? err.message : String(err),
                      isError: true,
                    };
                  }
                },
              },
            ]
          : []),
        {
          pluginId: 'work-sessions',
          tier: 'tracking',
          name: 'session_save_checkpoint',
          description: 'Persist a durable breakpoint checkpoint for a WorkSession.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              stage: {
                type: 'string',
                enum: ['active', 'waiting', 'paused', 'blocked', 'done', 'failed', 'cancelled'],
              },
              confirmedIntent: { type: 'string' },
              criterion: { type: 'string' },
              decisions: { type: 'array', items: { type: 'string' } },
              blockers: { type: 'array', items: { type: 'string' } },
              nextAction: { type: 'string' },
              contextSummary: { type: 'string' },
              compact: { type: 'boolean', description: 'Return compact checkpoint confirmation.' },
            },
            required: ['nextAction', 'contextSummary'],
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const stage =
                typeof args['stage'] === 'string'
                  ? parseWorkSessionStatusStrict(args['stage'])
                  : ws.status;
              const cp = app.checkpoints.saveCheckpoint(ws.id, {
                stage,
                ...(typeof args['confirmedIntent'] === 'string'
                  ? { confirmedIntent: args['confirmedIntent'] }
                  : {}),
                ...(typeof args['criterion'] === 'string' ? { criterion: args['criterion'] } : {}),
                ...(Array.isArray(args['decisions'])
                  ? { decisions: args['decisions'].map(String) }
                  : {}),
                ...(Array.isArray(args['blockers'])
                  ? { blockers: args['blockers'].map(String) }
                  : {}),
                nextAction: String(args['nextAction'] ?? ''),
                contextSummary: String(args['contextSummary'] ?? ''),
              });
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: cp.id,
                    sessionCode: ws.code,
                    stage: cp.stage,
                    blockers: cp.blockers,
                    changed: ['checkpoint'],
                    validation: { valid: true },
                    nextStep: cp.nextAction,
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(cp, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_save_plan',
          description:
            'Save a ready-to-approve structured 4-section Markdown implementation plan (## 问题分析 / ## 实施步骤 / ## 风险与应对 / ## 验收标准) and transition session to waiting for approval. If blocking scope/design choices (- [1] / - [2]) are still undecided and require user selection first, wait for user confirmation before calling session_save_plan.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              markdown: { type: 'string' },
              compact: {
                type: 'boolean',
                description:
                  'Return compact plan validation/approval status without echoing full markdown.',
              },
            },
            required: ['markdown'],
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const markdown = String(args['markdown'] ?? '');
              const parsed = parseAndValidatePlan(markdown);
              if (!parsed.valid || !parsed.sections) {
                return {
                  content: `Plan validation failed. Missing sections: ${parsed.missingSections.join(', ')}`,
                  isError: true,
                };
              }
              const plan = app.store.createSessionPlan({
                workSessionId: ws.id,
                markdown,
                sections: parsed.sections,
              });
              app.store.updateWorkSession(ws.id, { activePlanVersion: plan.version });
              app.workSessions.syncWorkflowStepsOnPlanSaved(ws.id, plan.version);
              app.workSessions.transitionWorkSession(ws.id, 'waiting', {
                reason: `Plan v${plan.version} saved and ready for approval`,
                actor: 'agent',
              });
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    sessionCode: ws.code,
                    planVersion: plan.version,
                    planStatus: plan.status,
                    sessionStatus: 'waiting',
                    pendingApproval: true,
                    changed: ['plan', 'status'],
                    validation: { valid: true },
                    nextStep: 'Awaiting user plan approval via session_approve_plan.',
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(plan, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_approve_plan',
          description: 'Approve the active 4-section plan on a WorkSession (unlocks plan_approval gate).',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              version: { type: 'number' },
              compact: { type: 'boolean', description: 'Return compact approval confirmation.' },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const res = app.workSessions.approvePlan(
                ws.id,
                typeof args['version'] === 'number' ? args['version'] : undefined,
              );
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    sessionCode: ws.code,
                    planVersion: res.plan.version,
                    planStatus: res.plan.status,
                    sessionStatus: res.session.status,
                    pendingApproval: false,
                    changed: ['plan_approved'],
                    validation: { valid: true },
                    nextStep: 'Plan approved; workspace write gate unlocked.',
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(res, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'orchestrator_plan',
          name: 'session_split_tasks',
          description:
            'Replace a WorkSession’s executable DAG tasks with a structured list of keyed tasks.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              tasks: {
                type: 'array',
                description:
                  'Array of { key?, title, objective?, acceptance?, dependsOn?, roleId? }',
              },
              compact: { type: 'boolean', description: 'Return compact confirmation with task keys.' },
            },
            required: ['tasks'],
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              if (!Array.isArray(args['tasks'])) {
                return { content: 'Argument "tasks" must be an array.', isError: true };
              }
              const inputs = args['tasks'].map((item) => {
                const rec = item as Record<string, unknown>;
                const roleRaw =
                  typeof rec['roleId'] === 'string' ? rec['roleId'].trim().toLowerCase() : '';
                return {
                  ...(typeof rec['key'] === 'string' ? { key: rec['key'] } : {}),
                  title: String(rec['title'] ?? ''),
                  ...(typeof rec['objective'] === 'string' ? { objective: rec['objective'] } : {}),
                  ...(typeof rec['acceptance'] === 'string'
                    ? { acceptance: rec['acceptance'] }
                    : {}),
                  ...(Array.isArray(rec['dependsOn'])
                    ? { dependsOn: rec['dependsOn'].map(String) }
                    : {}),
                  ...(isSpecialistRoleId(roleRaw) ? { roleId: roleRaw } : {}),
                };
              });
              const tasks = app.sessionTasks.replaceExecutableTasks(ws.id, inputs);
              ctx.onTasksChanged?.('work_session', ws.id);
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    sessionCode: ws.code,
                    taskCount: tasks.length,
                    keys: tasks.map((t) => t.key ?? t.id),
                    changed: ['tasks'],
                    validation: { valid: true },
                    nextStep: 'Dispatch ready tasks with task_dispatch({ mode: "next_wave" }).',
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(tasks, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'tracking',
          name: 'session_record_wrapup',
          description:
            'Persist structured delivery summary, knowledge added/corrected, lessons learned, and open follow-ups for a WorkSession.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              deliverySummary: { type: 'string' },
              knowledgeAdded: { type: 'array', items: { type: 'string' } },
              knowledgeCorrected: { type: 'array', items: { type: 'string' } },
              lessonsLearned: { type: 'array', items: { type: 'string' } },
              followUps: { type: 'array' },
              replaceFollowUps: { type: 'boolean' },
              externalSyncNotes: { type: 'array', items: { type: 'string' } },
              resolveFromSessionRef: { type: 'string' },
              resolveFollowUpIds: { type: 'array', items: { type: 'string' } },
              compact: { type: 'boolean', description: 'Return compact wrapup confirmation.' },
            },
          },
          execute(args) {
            try {
              const ws = resolveWorkSessionRef(app, ctx, args);
              const rec = app.store.upsertSessionWrapup({
                workSessionId: ws.id,
                domainId: ws.domainId,
                ...(typeof args['deliverySummary'] === 'string'
                  ? { deliverySummary: args['deliverySummary'] }
                  : {}),
                ...(Array.isArray(args['knowledgeAdded'])
                  ? { knowledgeAdded: args['knowledgeAdded'].map(String) }
                  : {}),
                ...(Array.isArray(args['knowledgeCorrected'])
                  ? { knowledgeCorrected: args['knowledgeCorrected'].map(String) }
                  : {}),
                ...(Array.isArray(args['lessonsLearned'])
                  ? { lessonsLearned: args['lessonsLearned'].map(String) }
                  : {}),
                ...(Array.isArray(args['followUps'])
                  ? {
                      followUps: args['followUps'] as NonNullable<
                        Parameters<typeof app.store.upsertSessionWrapup>[0]['followUps']
                      >,
                    }
                  : {}),
                ...(typeof args['replaceFollowUps'] === 'boolean'
                  ? { replaceFollowUps: args['replaceFollowUps'] }
                  : {}),
                ...(Array.isArray(args['externalSyncNotes'])
                  ? { externalSyncNotes: args['externalSyncNotes'].map(String) }
                  : {}),
              });
              if (
                typeof args['resolveFromSessionRef'] === 'string' &&
                args['resolveFromSessionRef'].trim() &&
                Array.isArray(args['resolveFollowUpIds']) &&
                args['resolveFollowUpIds'].length > 0
              ) {
                const priorWs = app.workSessions.resolveWorkSessionOrThrow(
                  args['resolveFromSessionRef'].trim(),
                  { domainSlug: ctx.domainSlug, archived: 'all' },
                );
                app.store.resolveSessionWrapupFollowUps(
                  priorWs.id,
                  args['resolveFollowUpIds'].map(String),
                  { status: 'resolved', linkedSessionCode: ws.code },
                );
              }
              notifyState();
              if (args['compact'] === true && app.sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    sessionCode: ws.code,
                    followUpsCount: rec.followUps.length,
                    changed: ['wrapup'],
                    validation: { valid: true },
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(rec, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'session_list_wrapups',
          description: 'List recent WorkSession wrap-up records in the current domain.',
          parameters: {
            type: 'object',
            properties: {
              limit: { type: 'number' },
              onlyOpenFollowUps: { type: 'boolean' },
            },
          },
          execute(args) {
            try {
              const items = app.store.listDomainSessionWrapups(ctx.domainId, {
                limit: typeof args['limit'] === 'number' ? args['limit'] : 10,
                onlyWithOpenFollowUps: args['onlyOpenFollowUps'] === true,
              });
              return { content: JSON.stringify(items, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
      ];

      // Worktree mutations are only available inside WorkSessions (never inside Main)
      if (ctx.mode === 'work_session') {
        tools.push(
          {
            pluginId: 'work-sessions',
            tier: 'side_effect',
            name: 'session_prepare_worktree',
            description:
              'Provision an isolated Git worktree on demand for the current WorkSession before making code edits.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                baseRef: { type: 'string' },
                targetRepoCwd: { type: 'string' },
                branchName: { type: 'string' },
              },
            },
            async execute(args) {
              try {
                const ws = resolveWorkSessionRef(app, ctx, args);
                const res = await app.worktrees.ensureSessionWorktree(ws.id, {
                  useWorktree: true,
                  recreateIfCleaned: true,
                  ...(typeof args['baseRef'] === 'string' ? { baseRef: args['baseRef'] } : {}),
                  ...(typeof args['targetRepoCwd'] === 'string'
                    ? { targetRepoCwd: args['targetRepoCwd'] }
                    : {}),
                  ...(typeof args['branchName'] === 'string'
                    ? { branchName: args['branchName'] }
                    : {}),
                });
                notifyState();
                return { content: JSON.stringify(res, null, 2), isError: res.status === 'failed' };
              } catch (err) {
                return { content: err instanceof Error ? err.message : String(err), isError: true };
              }
            },
          },
          {
            pluginId: 'work-sessions',
            tier: 'side_effect',
            name: 'session_cleanup_worktree',
            description:
              'Safely remove a WorkSession’s linked Git worktree (and optionally its branch) once clean/merged.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                deleteBranch: { type: 'boolean' },
                force: { type: 'boolean' },
              },
            },
            async execute(args) {
              try {
                const ws = resolveWorkSessionRef(app, ctx, args);
                const res = await app.worktrees.cleanupSessionWorktree(ws.id, {
                  deleteBranch: args['deleteBranch'] !== false,
                  force: args['force'] === true,
                });
                notifyState();
                return { content: JSON.stringify(res, null, 2), isError: !res.result.ok };
              } catch (err) {
                return { content: err instanceof Error ? err.message : String(err), isError: true };
              }
            },
          },
        );
      }

      // ---- 8 orch_* tools (specialist roles, council, review, discovery) ----
      tools.push(
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'orch_list_roles',
          description:
            'List configured specialist roles (including primary binding, ordered configuredFallbacks, and candidateBindings) and council seats.',
          parameters: { type: 'object', properties: {} },
          execute() {
            const domain = app.domains.resolve(ctx.domainSlug);
            return {
              content: JSON.stringify(
                {
                  roles: app.roles.listRoles(domain),
                  council: app.roles.getCouncilConfig(),
                },
                null,
                2,
              ),
              isError: false,
            };
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'orch_consult_role',
          description:
            'Synchronously consult a read-only specialist role (explorer, oracle, reviewer, designer) for analysis or review. Protected by a default 120s soft timeout to prevent 180s MCP hard kills.',
          parameters: {
            type: 'object',
            properties: {
              roleId: { type: 'string', enum: ['explorer', 'oracle', 'reviewer', 'designer'] },
              prompt: { type: 'string' },
              maxWaitMs: {
                type: 'number',
                description:
                  'Optional soft timeout in ms (default 120000, max 150000) before detaching safely without hitting 180s MCP timeout',
              },
            },
            required: ['roleId', 'prompt'],
          },
          async execute(args, execCtx) {
            try {
              const roleRaw = String(args['roleId'] ?? '').trim().toLowerCase();
              if (
                roleRaw !== 'explorer' &&
                roleRaw !== 'oracle' &&
                roleRaw !== 'reviewer' &&
                roleRaw !== 'designer'
              ) {
                return {
                  content: `orch_consult_role supports read-only roles: explorer, oracle, reviewer, designer (got '${roleRaw}').`,
                  isError: true,
                };
              }
              const prompt = String(args['prompt'] ?? '').trim();
              if (!prompt) return { content: 'Missing required argument: prompt', isError: true };
              const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
              const maxWaitMs = resolveOrchSyncMaxWaitMs(args['maxWaitMs']);
              const raced = await raceWithSoftTimeout(
                app.delegations.runSpecialist(roleRaw, prompt, {
                  domainSlug: ctx.domainSlug,
                  cwd: ctx.cwd,
                  parentSessionId: ctx.sessionId,
                  ...(activeWsId ? { workSessionId: activeWsId } : {}),
                  permissionMode: 'readonly',
                  ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
                  signal: execCtx.signal,
                  onStateChanged: notifyDelegation,
                }),
                maxWaitMs,
                notifyDelegation,
              );
              if (raced.timedOut) {
                const latestRunning = app.delegations
                  .listDelegations({
                    domainSlug: ctx.domainSlug,
                    ...(activeWsId ? { workSessionId: activeWsId } : {}),
                    limit: 10,
                  })
                  .find((d) => d.status === 'running' && d.roleId === roleRaw);
                return {
                  content: JSON.stringify(
                    {
                      ok: false,
                      status: 'running',
                      timedOut: true,
                      tool: 'orch_consult_role',
                      roleId: roleRaw,
                      ...(latestRunning ? { delegationId: latestRunning.id } : {}),
                      maxWaitMs,
                      message: `orch_consult_role (@${roleRaw}) exceeded maxWaitMs (${maxWaitMs}ms) and detached safely to avoid the 180s MCP timeout.`,
                      guidance: latestRunning
                        ? `The consultation continues in background (delegationId=${latestRunning.id}); call orch_list_delegations to inspect status and retrieve the completed result, or use task_dispatch + task_wait for long-running specialist work.`
                        : 'The consultation continues in background; call orch_list_delegations to inspect status and retrieve the completed result, or use task_dispatch + task_wait for long-running specialist work.',
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
              notifyDelegation();
              return { content: raced.value.content, isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'orch_run_council',
          description:
            'Convene the configured multi-seat specialist Council for read-only architectural or risk review. Protected by a default 120s soft timeout to prevent 180s MCP hard kills.',
          parameters: {
            type: 'object',
            properties: {
              prompt: { type: 'string' },
              preset: { type: 'string' },
              maxWaitMs: {
                type: 'number',
                description:
                  'Optional soft timeout in ms (default 120000, max 150000) before detaching safely without hitting 180s MCP timeout',
              },
            },
            required: ['prompt'],
          },
          async execute(args, execCtx) {
            try {
              const prompt = String(args['prompt'] ?? '').trim();
              if (!prompt) return { content: 'Missing required argument: prompt', isError: true };
              const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
              const maxWaitMs = resolveOrchSyncMaxWaitMs(args['maxWaitMs']);
              const raced = await raceWithSoftTimeout(
                app.delegations.runCouncil(prompt, {
                  domainSlug: ctx.domainSlug,
                  cwd: ctx.cwd,
                  parentSessionId: ctx.sessionId,
                  ...(activeWsId ? { workSessionId: activeWsId } : {}),
                  ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
                  ...(typeof args['preset'] === 'string' ? { preset: args['preset'] } : {}),
                  signal: execCtx.signal,
                  onStateChanged: notifyDelegation,
                  onSeatStart: () => notifyDelegation(),
                  onSeatFinish: () => notifyDelegation(),
                  onMasterStart: () => notifyDelegation(),
                }),
                maxWaitMs,
                notifyDelegation,
              );
              if (raced.timedOut) {
                const latestRunning = app.delegations
                  .listDelegations({
                    domainSlug: ctx.domainSlug,
                    ...(activeWsId ? { workSessionId: activeWsId } : {}),
                    limit: 10,
                  })
                  .find((d) => d.status === 'running' && d.roleId === 'council');
                return {
                  content: JSON.stringify(
                    {
                      ok: false,
                      status: 'running',
                      timedOut: true,
                      tool: 'orch_run_council',
                      ...(latestRunning ? { delegationId: latestRunning.id } : {}),
                      maxWaitMs,
                      message: `orch_run_council exceeded maxWaitMs (${maxWaitMs}ms) and detached safely to avoid the 180s MCP timeout.`,
                      guidance: latestRunning
                        ? `The council run continues in background (delegationId=${latestRunning.id}); call orch_list_delegations to inspect progress and retrieve the completed verdict.`
                        : 'The council run continues in background; call orch_list_delegations to inspect progress and retrieve the completed verdict.',
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
              notifyDelegation();
              return { content: raced.value.content, isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'orch_list_delegations',
          description: 'List recent specialist role delegation records in the current domain or WorkSession.',
          parameters: {
            type: 'object',
            properties: { limit: { type: 'number' } },
          },
          execute(args) {
            const items = app.delegations.listDelegations({
              domainSlug: ctx.domainSlug,
              ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
              limit: typeof args['limit'] === 'number' ? args['limit'] : 20,
            });
            return { content: JSON.stringify(items, null, 2), isError: false };
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'orch_get_review_prefs',
          description: 'Read user Code Review preferences and inspect the current git diff scope.',
          parameters: {
            type: 'object',
            properties: { cwd: { type: 'string' } },
          },
          async execute(args) {
            try {
              const rawCwd =
                typeof args['cwd'] === 'string' && args['cwd'].trim()
                  ? args['cwd'].trim()
                  : undefined;
              const targetCwd = rawCwd ? path.resolve(ctx.cwd, rawCwd) : ctx.cwd;
              if (rawCwd) {
                const boundary = await isWithinAuthorizedReviewRepo(app, ctx.cwd, targetCwd);
                if (!boundary.allowed) {
                  return {
                    content: `Requested review cwd '${targetCwd}' is outside the authorized Git repository (${boundary.allowedRoot}).`,
                    isError: true,
                  };
                }
              }
              const prefs = app.review.getPreferences();
              let gitPayload: Record<string, unknown> | null = null;
              let inspection: Awaited<ReturnType<typeof app.review.inspect>> | undefined;
              let gitNote: string | undefined;
              try {
                inspection = await app.review.inspect({ cwd: targetCwd });
                gitPayload = {
                  repoName: inspection.repoName,
                  gitRoot: inspection.gitRoot,
                  branch: inspection.branch,
                  defaultBranch: inspection.defaultBranch,
                  dirty: inspection.dirty,
                  dirtyCount: inspection.dirtyPaths.length,
                  aheadOfDefault: inspection.aheadOfDefault,
                  recommendation: inspection.recommendation,
                  reason: inspection.reason,
                };
              } catch (inspectErr) {
                gitNote = inspectErr instanceof Error ? inspectErr.message : String(inspectErr);
              }
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    preferences: {
                      defaultEngine: prefs.defaultEngine ?? 'builtin',
                      saveByDefault: prefs.saveByDefault,
                    },
                    git: gitPayload,
                    ...(inspection ? { inspection } : {}),
                    ...(gitNote ? { gitNote } : {}),
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'orch_run_review',
          description:
            'Execute a structured read-only Code Review over the current git changes. Protected by a default 120s soft timeout to prevent 180s MCP hard kills.',
          parameters: {
            type: 'object',
            properties: {
              cwd: { type: 'string' },
              mode: { type: 'string', enum: ['uncommitted', 'default-branch', 'commit', 'range'] },
              commit: { type: 'string' },
              fromRef: { type: 'string' },
              toRef: { type: 'string' },
              contextNote: { type: 'string' },
              focus: { type: 'string' },
              engine: { type: 'string', enum: ['builtin', 'acp'] },
              agentSpec: {
                type: 'string',
                description:
                  'Optional specialist role ref (e.g. "@reviewer", "@oracle"); defaults to configured @reviewer role when omitted. Arbitrary provider/model binding specs are disallowed.',
              },
              save: { type: 'boolean' },
              maxWaitMs: {
                type: 'number',
                description:
                  'Optional soft timeout in ms (default 120000, max 150000) before detaching safely without hitting 180s MCP timeout',
              },
            },
          },
          async execute(args, execCtx) {
            try {
              const rawCwd =
                typeof args['cwd'] === 'string' && args['cwd'].trim()
                  ? args['cwd'].trim()
                  : undefined;
              const targetCwd = rawCwd ? path.resolve(ctx.cwd, rawCwd) : ctx.cwd;
              if (rawCwd) {
                const boundary = await isWithinAuthorizedReviewRepo(app, ctx.cwd, targetCwd);
                if (!boundary.allowed) {
                  return {
                    content: `Requested review cwd '${targetCwd}' is outside the authorized Git repository (${boundary.allowedRoot}).`,
                    isError: true,
                  };
                }
              }
              const contextNote =
                typeof args['contextNote'] === 'string' && args['contextNote'].trim()
                  ? args['contextNote'].trim()
                  : typeof args['focus'] === 'string' && args['focus'].trim()
                    ? args['focus'].trim()
                    : undefined;
              let validatedAgentSpec: string | undefined;
              if (typeof args['agentSpec'] === 'string' && args['agentSpec'].trim()) {
                const rawAgentSpec = args['agentSpec'].trim();
                const normalizedRole =
                  rawAgentSpec.startsWith('@') || rawAgentSpec.toLowerCase().startsWith('role:')
                    ? normalizeRoleId(
                        rawAgentSpec.toLowerCase().startsWith('role:')
                          ? rawAgentSpec.slice(5)
                          : rawAgentSpec,
                      )
                    : undefined;
                if (!normalizedRole) {
                  return {
                    content: `Direct provider/model override ('${rawAgentSpec}') is prohibited in orch_run_review to prevent unauthorized billing. Omit agentSpec to use @reviewer, or pass a configured role reference (e.g. "@reviewer", "@oracle").`,
                    isError: true,
                  };
                }
                validatedAgentSpec = `@${normalizedRole}`;
              }
              const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
              const maxWaitMs = resolveOrchSyncMaxWaitMs(args['maxWaitMs']);
              const willSave =
                typeof args['save'] === 'boolean'
                  ? args['save']
                  : app.review.getPreferences().saveByDefault ?? false;
              const reviewAc = new AbortController();
              const onCallerAbort = (): void => {
                reviewAc.abort(execCtx.signal?.reason ?? new Error('Caller aborted'));
              };
              if (execCtx.signal?.aborted) {
                onCallerAbort();
              } else {
                execCtx.signal?.addEventListener('abort', onCallerAbort, { once: true });
              }
              let raced;
              try {
                raced = await raceWithSoftTimeout(
                  app.review.runReview({
                    domainSlug: ctx.domainSlug,
                    cwd: targetCwd,
                    ...(activeWsId ? { workSessionId: activeWsId } : {}),
                    parentSessionId: ctx.sessionId,
                    ...(args['mode'] === 'uncommitted' ||
                    args['mode'] === 'default-branch' ||
                    args['mode'] === 'commit' ||
                    args['mode'] === 'range'
                      ? { mode: args['mode'] }
                      : {}),
                    ...(typeof args['commit'] === 'string' ? { commit: args['commit'] } : {}),
                    ...(typeof args['fromRef'] === 'string' ? { fromRef: args['fromRef'] } : {}),
                    ...(typeof args['toRef'] === 'string' ? { toRef: args['toRef'] } : {}),
                    ...(contextNote ? { contextNote } : {}),
                    ...(args['engine'] === 'builtin' || args['engine'] === 'acp'
                      ? { engine: args['engine'] }
                      : {}),
                    ...(validatedAgentSpec ? { agentSpec: validatedAgentSpec } : {}),
                    ...(typeof args['save'] === 'boolean' ? { save: args['save'] } : {}),
                    signal: reviewAc.signal,
                    onStateChanged: notifyDelegation,
                  }),
                  maxWaitMs,
                  notifyDelegation,
                );
              } finally {
                execCtx.signal?.removeEventListener('abort', onCallerAbort);
              }
              if (raced.timedOut) {
                if (!willSave) {
                  reviewAc.abort(
                    new Error(`orch_run_review exceeded maxWaitMs (${maxWaitMs}ms)`),
                  );
                  return {
                    content: JSON.stringify(
                      {
                        ok: false,
                        status: 'cancelled_on_timeout',
                        timedOut: true,
                        cancelled: true,
                        savedOnComplete: false,
                        tool: 'orch_run_review',
                        maxWaitMs,
                        message: `orch_run_review exceeded maxWaitMs (${maxWaitMs}ms) and was aborted cleanly to avoid the 180s MCP timeout and prevent silently discarding an unsaved review report.`,
                        guidance:
                          'For large diffs, dispatch a Layer 3 @reviewer task via task_dispatch + task_wait, or re-run orch_run_review with save: true (or a narrower commit/range scope).',
                      },
                      null,
                      2,
                    ),
                    isError: false,
                  };
                }
                return {
                  content: JSON.stringify(
                    {
                      ok: false,
                      status: 'running',
                      timedOut: true,
                      cancelled: false,
                      savedOnComplete: true,
                      tool: 'orch_run_review',
                      maxWaitMs,
                      message: `orch_run_review exceeded maxWaitMs (${maxWaitMs}ms) and detached safely to avoid the 180s MCP timeout; because save is enabled, the completed report will be written to disk instead of discarded.`,
                      guidance:
                        'Wait briefly and check the saved review output under ~/.orc/reviews/, or dispatch a Layer 3 @reviewer task via task_dispatch + task_wait for interactive progress tracking.',
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
              const res = raced.value;
              return {
                content: JSON.stringify(
                  {
                    ok: res.status !== 'error',
                    status: res.status,
                    engine: res.engine,
                    agentRef: res.agentRef,
                    model: res.model,
                    counts: res.summary.counts,
                    filesReviewed: res.summary.filesReviewed,
                    findings: res.findings,
                    warnings: res.warnings,
                    message: res.message,
                    ...(res.savedFiles ? { savedFiles: res.savedFiles } : {}),
                  },
                  null,
                  2,
                ),
                isError: res.status === 'error',
              };
            } catch (err) {
              if (err instanceof ReviewEmptyScopeError) {
                return {
                  content: JSON.stringify(
                    { ok: false, reason: 'nothing_to_review', message: err.message },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
              if (err instanceof ReviewDisambiguationError) {
                return {
                  content: JSON.stringify(
                    {
                      ok: false,
                      reason: 'scope_ambiguous',
                      message: err.message,
                      dirtyCount: err.inspection.dirtyPaths.length,
                      aheadOfDefault: err.inspection.aheadOfDefault,
                      branch: err.inspection.branch,
                      defaultBranch: err.inspection.defaultBranch,
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'work-sessions',
          tier: 'readonly',
          name: 'orch_discover_agents',
          description: 'List configured and locally discoverable ACP agents and LLM providers.',
          parameters: { type: 'object', properties: {} },
          async execute() {
            const settings = app.agents.getHarnixSettings();
            const providers = app.agents.listProviders().map((p) => ({
              id: p.id,
              name: p.name,
              kind: p.kind,
              defaultModel: p.defaultModel,
              enabled: p.enabled,
            }));
            return {
              content: JSON.stringify(
                {
                  defaultKind: settings.defaultKind,
                  acpDefaultAgentId: settings.acp.defaultAgentId,
                  acpAgents: Object.values(settings.acp.agents).map((a) => ({
                    id: a.id,
                    name: a.name,
                    enabled: a.enabled,
                  })),
                  providers,
                },
                null,
                2,
              ),
              isError: false,
            };
          },
        },
      );

      // Write-capable role delegation is gated off Main
      if (ctx.mode === 'work_session') {
        tools.push({
          pluginId: 'work-sessions',
          tier: 'side_effect',
          name: 'orch_delegate_role',
          description:
            'Delegate an implementation or analysis sub-request to a specialist role (e.g. fixer, explorer, oracle, reviewer, designer, helper) inside this WorkSession.',
          parameters: {
            type: 'object',
            properties: {
              roleId: {
                type: 'string',
                enum: ['explorer', 'oracle', 'reviewer', 'designer', 'fixer', 'helper'],
              },
              prompt: { type: 'string' },
              background: { type: 'boolean' },
            },
            required: ['roleId', 'prompt'],
          },
          async execute(args, execCtx) {
            try {
              const roleRaw = String(args['roleId'] ?? '').trim().toLowerCase();
              if (!isSpecialistRoleId(roleRaw)) {
                return { content: `Invalid roleId '${roleRaw}'.`, isError: true };
              }
              const prompt = String(args['prompt'] ?? '').trim();
              if (!prompt) return { content: 'Missing required argument: prompt', isError: true };
              const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
              if (args['background'] === true) {
                const bg = app.delegations.dispatchBackground(roleRaw, prompt, {
                  domainSlug: ctx.domainSlug,
                  cwd: ctx.cwd,
                  parentSessionId: ctx.sessionId,
                  ...(activeWsId ? { workSessionId: activeWsId } : {}),
                  permissionMode: ctx.permissionMode,
                  ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
                  onStateChanged: notifyDelegation,
                });
                notifyDelegation();
                return { content: JSON.stringify(bg, null, 2), isError: false };
              }
              const res = await app.delegations.runSpecialist(roleRaw, prompt, {
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
                parentSessionId: ctx.sessionId,
                ...(activeWsId ? { workSessionId: activeWsId } : {}),
                permissionMode: ctx.permissionMode,
                ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
                signal: execCtx.signal,
                ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
                onStateChanged: notifyDelegation,
              });
              notifyDelegation();
              return { content: res.content, isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        });
      }

      const taggedTools = tools.map((tool) =>
        tool.exposureTier
          ? tool
          : {
              ...tool,
              exposureTier: WORK_SESSION_DEFERRED_TOOLS.has(tool.name.toLowerCase())
                ? ('deferred' as const)
                : ('core' as const),
            },
      );
      if (!app.isToolSchemaSlimEnabled()) {
        return taggedTools;
      }
      const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
      const wsForFilter =
        ctx.mode === 'work_session' && activeWsId
          ? app.store.getWorkSessionById(activeWsId)
          : undefined;
      const isReadOnlyResearch = wsForFilter?.policy.phaseGate === 'readonly_only';
      return taggedTools
        .filter((tool) => !isReadOnlyResearch || !READONLY_RESEARCH_EXCLUDED_SESSION_TOOLS.has(tool.name))
        .map((tool) => slimToolSchema(tool, WORK_SESSION_SLIM_SCHEMAS[tool.name]));
    },
  };
}
