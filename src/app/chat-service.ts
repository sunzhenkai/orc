import path from 'node:path';
import {
  inferToolKind,
  type HarnessEvent,
  type HarnessMessage,
  type HarnessToolCall,
  type HarnessToolMessage,
  type HarnessUsage,
  type PermissionRequest,
} from 'harnix';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
  MainReadonlyGuard,
} from '../adapters/harnix/bridge.js';
import { isReadOnlyTaskRunForStore } from '../adapters/ipc/ipc-scope-policy.js';
import type { McpClientManager } from '../adapters/mcp/mcp-client-manager.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type { PromptService } from './prompt-service.js';
import { clipHeadTail } from '../domain/delivery-preflight.js';
import {
  resolveContextBudgetEnabled,
  resolveHistoryCompactEnabled,
  resolveShortTaskFastPathEnabled,
  resolveStablePromptPrefixEnabled,
} from '../domain/efficiency-flags.js';
import { compactHistoryMessages } from '../domain/history-compactor.js';
import {
  applyAcpTurnOutputModeDirective,
  buildOutputModeSystemPrompt,
  normalizeOutputMode,
  type OutputMode,
} from '../domain/output-mode.js';
import {
  BUILT_IN_ROLE_SPECS,
  isReadOnlyRole,
  isSingleBindingRoleId,
  type RoleId,
} from '../domain/roles.js';
import {
  classifyReadOnlyShellCommand,
  extractShellCommandFromRequest,
} from '../domain/readonly-shell.js';
import {
  aggregateTokenUsage,
  buildAcpShapeGuardrailUnlockedDirective,
  buildAcpTurnPhaseGateDirective,
  buildRedactedPermissionRequestedPayload,
  DEFAULT_UI_PREFERENCES,
  isWorkSessionWorkspaceWriteGated,
  mergeLiveHarnessUsage,
  normalizePermissionMode,
  redactPermissionSummary,
  resolveEffectivePhaseGate,
  type AgentBinding,
  type Domain,
  type PermissionMode,
  type ReasoningEffort,
  type RunRecord,
  type Session,
  type SessionApprovalStore,
  type SessionUsageSummary,
  type StoredMessage,
  type TurnDangerGrantStore,
  type UiPreferences,
  type WorkSession,
  type WorkSessionPhaseGate,
} from '../domain/types.js';
import {
  resolveToolMetaFromMap,
  resolveToolTierFromMap,
  type AgentPluginRegistry,
} from '../plugins/registry.js';
import type { AgentMode, OrcProcessControlPort } from '../plugins/types.js';
import { parseExternalMcpToolName } from '../domain/external-mcp.js';
import { extractInternalOrcMcpToolName } from '../domain/internal-mcp.js';
import { extractCollapsedToolErrorLine } from '../domain/tool-error-summary.js';
import type { ActiveTurnHookRegistry, ActiveTurnHooks } from './active-turn-hooks.js';
import type { AgentService } from './agent-service.js';
import type { CapabilityService } from './capability-service.js';
import type { DecisionService } from './decision-service.js';
import type { DomainService } from './domain-service.js';
import { getOrcRuntimeVersion } from './orc-version.js';
import {
  buildMcpErrorDedupeKey,
  buildToolErrorDedupeKey,
  classifyPermissionDenialCode,
  isExemptPermissionDenialReason,
  redactSensitiveText,
  type IssueLogService,
} from './issue-log-service.js';
import type { LifecycleHookService } from './lifecycle-hook-service.js';
import { sanitizeRunEventPayload } from './run-event-sanitizer.js';
import type { RoleService } from './role-service.js';
import type { WorkspaceService } from './workspace-service.js';

export const EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX =
  'Empty reply after permission denial:';

export const MAX_WORKSPACE_CONTEXT_CHARS_BUDGETED = 6000;
export const MAX_WORKER_WORKSPACE_CONTEXT_CHARS_BUDGETED = 4000;
export const DEFAULT_CHAT_PREFLIGHT_TIMEOUT_MS = 1200;

function budgetContextFilesSection(contextPart: string, maxChars: number): string {
  if (contextPart.length <= maxChars) return contextPart;
  const blockMatches = [...contextPart.matchAll(/(?:^|\n\n)(# Context File \[[^\]]+\]:[^\n]*)/gu)];
  if (blockMatches.length <= 1) {
    return clipHeadTail(contextPart, maxChars);
  }

  const firstMatch = blockMatches[0]!;
  const firstIdx = firstMatch.index! + (firstMatch[0].startsWith('\n\n') ? 2 : 0);
  const preamble = contextPart.slice(0, firstIdx).trimEnd();
  const blocks: { readonly isProject: boolean; readonly text: string }[] = [];
  for (let i = 0; i < blockMatches.length; i += 1) {
    const cur = blockMatches[i]!;
    const start = cur.index! + (cur[0].startsWith('\n\n') ? 2 : 0);
    const next = blockMatches[i + 1];
    const end = next ? next.index! : contextPart.length;
    const text = contextPart.slice(start, end).trim();
    blocks.push({ isProject: cur[1]!.includes('[project]'), text });
  }

  const sepOverhead = (preamble ? preamble.length + 2 : 0) + (blocks.length - 1) * 2;
  const available = Math.max(200, maxChars - sepOverhead);
  const weights = blocks.map((b) => (b.isProject ? 2 : 1));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  // Two-pass water-filling: small blocks take only what they need; excess flows to larger blocks.
  const allocations = blocks.map((b, i) =>
    Math.min(b.text.length, Math.max(120, Math.floor((available * weights[i]!) / totalWeight))),
  );
  let remaining = available - allocations.reduce((a, b) => a + b, 0);
  if (remaining > 0) {
    const needy = blocks
      .map((b, i) => ({ i, deficit: b.text.length - allocations[i]!, weight: weights[i]! }))
      .filter((x) => x.deficit > 0);
    const needyWeight = needy.reduce((a, b) => a + b.weight, 0);
    if (needyWeight > 0) {
      for (const item of needy) {
        const extra = Math.min(item.deficit, Math.floor((remaining * item.weight) / needyWeight));
        allocations[item.i] = allocations[item.i]! + extra;
      }
    }
  }

  const trimmedBlocks = blocks.map((b, i) =>
    b.text.length <= allocations[i]! ? b.text : clipHeadTail(b.text, allocations[i]!),
  );
  const joined = preamble
    ? `${preamble}\n\n${trimmedBlocks.join('\n\n')}`
    : trimmedBlocks.join('\n\n');
  return joined.length <= maxChars ? joined : clipHeadTail(joined, maxChars);
}

/**
 * Applies deterministic char budget to auto-injected workspace context (`AGENTS.md` /
 * `CLAUDE.md` + available skills) when `ORC_EXP_CONTEXT_BUDGET` is enabled.
 * Preserves head + tail of oversized context files and reserves room for skills sections.
 */
export function applyWorkspaceContextBudget(
  prompt: string | undefined,
  agentMode: AgentMode,
): string | undefined {
  if (!prompt) return prompt;
  const maxChars =
    agentMode === 'task_worker'
      ? MAX_WORKER_WORKSPACE_CONTEXT_CHARS_BUDGETED
      : MAX_WORKSPACE_CONTEXT_CHARS_BUDGETED;
  if (prompt.length <= maxChars) return prompt;

  const skillsMarkerIdx = prompt.search(
    /\n\n(?:Available Agent Skills|Universal Agent Skills|#{1,3}\s+(?:Available Skills|Eagerly Loaded Skills)|Available Skills|<available_skills>)/u,
  );
  if (skillsMarkerIdx > 0) {
    const contextPart = prompt.slice(0, skillsMarkerIdx);
    const skillsPart = prompt.slice(skillsMarkerIdx + 2);
    const maxSkillsBudget = Math.min(skillsPart.length, Math.floor(maxChars * 0.3));
    const cappedSkills =
      skillsPart.length <= maxSkillsBudget
        ? skillsPart
        : clipHeadTail(skillsPart, maxSkillsBudget);
    const contextBudget = Math.max(400, maxChars - cappedSkills.length - 2);
    const cappedContext = budgetContextFilesSection(contextPart, contextBudget);
    const combined = `${cappedContext}\n\n${cappedSkills}`;
    return combined.length <= maxChars ? combined : clipHeadTail(combined, maxChars);
  }

  return budgetContextFilesSection(prompt, maxChars);
}

function normalizeWorktreeContextFileHeaders(
  prompt: string | undefined,
  worktree:
    | {
        readonly status: string;
        readonly worktreeCwd: string;
        readonly worktreePath: string;
        readonly sourceCwd?: string;
        readonly repoRoot: string;
      }
    | undefined,
  sessionCwd: string,
): string | undefined {
  if (!prompt || !worktree || worktree.status !== 'active') return prompt;
  const canonicalRoot = path.resolve(worktree.sourceCwd ?? worktree.repoRoot ?? sessionCwd);
  const wtCwd = path.resolve(worktree.worktreeCwd);
  const wtPath = path.resolve(worktree.worktreePath);
  const prefixes = [...new Set([wtCwd, wtPath])].filter((p) => p && p !== canonicalRoot);
  if (prefixes.length === 0) return prompt;

  return prompt.replace(/^(# Context File \[project\]: )(.+)$/gmu, (full, head: string, p: string) => {
    for (const prefix of prefixes) {
      if (p === prefix) return `${head}${canonicalRoot}`;
      if (p.startsWith(`${prefix}/`) || p.startsWith(`${prefix}${path.sep}`)) {
        return `${head}${canonicalRoot}${p.slice(prefix.length)}`;
      }
    }
    return full;
  });
}

const UI_PREFERENCES_KEY = 'ui_preferences';

export interface SendMessageOptions {
  readonly sessionId: string;
  readonly input: string;
  readonly displayInput?: string;
  readonly overrideBinding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly dangerGuard?: boolean;
  readonly reasoningEffort?: ReasoningEffort;
  /** Marks reasoningEffort as an explicit per-session/per-turn user override (e.g. focused `$think`). */
  readonly explicitReasoningEffort?: boolean;
  readonly outputMode?: OutputMode;
  readonly disableOutputMode?: boolean;
  readonly injectWorkspaceContext?: boolean;
  readonly systemPromptOverride?: string;
  readonly agentMode?: AgentMode;
  readonly workSessionId?: string;
  readonly sessionTaskId?: string;
  readonly sessionCode?: string;
  readonly taskKey?: string;
  readonly leaseToken?: string;
  readonly activeMcpProfiles?: readonly string[];
  readonly includeDeferredTools?: boolean;
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly turnHooks?: ActiveTurnHooks;
  readonly processControl?: OrcProcessControlPort;
  readonly mcpServers?: readonly unknown[];
  readonly extraEnvOverrides?: Readonly<Record<string, string>>;
  readonly disablePlugins?: boolean;
  readonly skipUserMessagePersist?: boolean;
  readonly skipEmptyAssistantMessagePersist?: boolean;
  readonly suppressAbortPartialPersist?: boolean;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
  /** Phase 5 C2: start a fresh remote ACP session for a verified milestone switch while preserving original SQLite history and rolling back `acpSessionId` on failure. */
  readonly startFreshAcpSession?: boolean;
  /** Phase 5 C2: omit prior turns from wire history when starting a fresh milestone session (SQLite messages remain intact). */
  readonly omitPriorHistoryForMilestoneSwitch?: boolean;
}

export interface DeniedPermissionRecord {
  readonly requestId: string;
  readonly toolName?: string;
  readonly toolTitle?: string;
  readonly commandSummary?: string;
  readonly reason?: string;
  readonly denyDetail?: string;
}

const READONLY_GATE_DENIAL_REASONS = new Set([
  'readonly_shell_denied',
  'work_session_orchestration_only',
  'workspace_readonly_phase_gate',
  'main_session_offload_triggered',
]);

export function isReadOnlyGateDenialReason(reason?: string): boolean {
  const trimmed = reason?.trim();
  return !trimmed || READONLY_GATE_DENIAL_REASONS.has(trimmed);
}

export function computeRedactedReadOnlyDenyDetail(
  request: Pick<PermissionRequest, 'input'>,
): string | undefined {
  const extractedCommand = extractShellCommandFromRequest(request);
  if (!extractedCommand) return undefined;
  const check = classifyReadOnlyShellCommand(extractedCommand);
  if (check.allowed || !check.detail) return undefined;
  const redacted = redactPermissionSummary(check.detail);
  return redacted || undefined;
}

export type { SessionUsageSummary };

export interface SendMessageResult {
  readonly session: Session;
  readonly reply: StoredMessage;
  readonly userMessageId?: string;
  readonly runId: string;
  readonly agentRef: string;
  readonly model?: string;
  readonly usage: HarnessUsage;
  readonly warnings: readonly string[];
  readonly activatedSkills: readonly string[];
  readonly deniedPermissions?: readonly DeniedPermissionRecord[];
  readonly toolCallCount?: number;
  readonly stopReason?: string;
  readonly previousAcpSessionId?: string;
  readonly newAcpSessionId?: string;
}

export interface StoredMessagesToHistoryOptions {
  /**
   * When true, maps paired `assistant.toolCalls` + immediately following matching `role: 'tool'`
   * rows into wire-valid OpenAI/DeepSeek/Anthropic tool-call sequences (never emitting orphan
   * `role: 'tool'` messages or unmatched `assistant.toolCalls`).
   * When false (baseline / `ORC_EXP_HISTORY_COMPACT=0`), preserves exact pre-D6 behavior
   * (`user`, `assistant`, `system` only).
   */
  readonly includeToolMessages?: boolean;
}

function normalizeStoredAssistantToolCalls(
  rawToolCalls: readonly unknown[] | undefined,
): HarnessToolCall[] {
  if (!rawToolCalls || rawToolCalls.length === 0) return [];
  const calls: HarnessToolCall[] = [];
  const seenIds = new Set<string>();
  for (const item of rawToolCalls) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      typeof rec['id'] === 'string'
        ? rec['id'].trim()
        : typeof rec['toolCallId'] === 'string'
          ? rec['toolCallId'].trim()
          : '';
    const rawName =
      typeof rec['name'] === 'string'
        ? rec['name'].trim()
        : typeof rec['toolName'] === 'string'
          ? rec['toolName'].trim()
          : '';
    if (!rawId || !rawName || seenIds.has(rawId)) continue;
    const rawArgs = rec['arguments'] ?? rec['input'];
    const args =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    seenIds.add(rawId);
    calls.push({ id: rawId, name: rawName, arguments: args });
  }
  return calls;
}

function extractStoredToolResultMeta(m: StoredMessage): {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError?: boolean;
} | null {
  const meta =
    m.toolCalls && m.toolCalls.length > 0 && m.toolCalls[0] && typeof m.toolCalls[0] === 'object'
      ? (m.toolCalls[0] as Record<string, unknown>)
      : undefined;
  const toolCallId =
    typeof meta?.['toolCallId'] === 'string' && meta['toolCallId'].trim()
      ? meta['toolCallId'].trim()
      : typeof meta?.['id'] === 'string' && meta['id'].trim()
        ? meta['id'].trim()
        : '';
  if (!toolCallId) return null;
  const toolName =
    typeof meta?.['toolName'] === 'string' && meta['toolName'].trim()
      ? meta['toolName'].trim()
      : typeof meta?.['name'] === 'string' && meta['name'].trim()
        ? meta['name'].trim()
        : 'tool';
  const isError = typeof meta?.['isError'] === 'boolean' ? meta['isError'] : undefined;
  return {
    toolCallId,
    toolName,
    ...(isError !== undefined ? { isError } : {}),
  };
}

export function storedMessagesToHistory(
  messages: readonly StoredMessage[],
  options?: StoredMessagesToHistoryOptions,
): HarnessMessage[] {
  const includeToolMessages = options?.includeToolMessages === true;
  const history: HarnessMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role === 'user') {
      history.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      if (!includeToolMessages) {
        history.push({
          role: 'assistant',
          content: m.content,
          ...(m.thinking ? { thinking: m.thinking } : {}),
        });
        continue;
      }

      const parsedCalls = normalizeStoredAssistantToolCalls(m.toolCalls);
      if (parsedCalls.length === 0) {
        history.push({
          role: 'assistant',
          content: m.content,
          ...(m.thinking ? { thinking: m.thinking } : {}),
        });
        continue;
      }

      const callById = new Map(parsedCalls.map((c) => [c.id, c]));
      const matchedToolMessages: HarnessToolMessage[] = [];
      const matchedIds = new Set<string>();
      let j = i + 1;
      while (j < messages.length && messages[j]!.role === 'tool') {
        const tm = messages[j]!;
        const meta = extractStoredToolResultMeta(tm);
        if (meta && callById.has(meta.toolCallId) && !matchedIds.has(meta.toolCallId)) {
          matchedIds.add(meta.toolCallId);
          matchedToolMessages.push({
            role: 'tool',
            toolCallId: meta.toolCallId,
            toolName: meta.toolName || callById.get(meta.toolCallId)!.name,
            content: tm.content,
            ...(meta.isError !== undefined ? { isError: meta.isError } : {}),
          });
        }
        j += 1;
      }

      // Only emit toolCalls that have a matching immediately-following tool result,
      // guaranteeing strict OpenAI/DeepSeek/Anthropic wire validity (zero orphan tools,
      // zero dangling unmatched assistant.toolCalls).
      const matchedCalls = parsedCalls.filter((c) => matchedIds.has(c.id));
      history.push({
        role: 'assistant',
        content: m.content,
        ...(m.thinking ? { thinking: m.thinking } : {}),
        ...(matchedCalls.length > 0 ? { toolCalls: matchedCalls } : {}),
      });
      for (const toolMsg of matchedToolMessages) {
        history.push(toolMsg);
      }
      i = j - 1;
    } else if (m.role === 'system') {
      history.push({ role: 'system', content: m.content });
    }
    // Standalone / orphan `role: 'tool'` messages without a preceding matching assistant.toolCalls
    // are intentionally omitted so providers never reject the request with HTTP 400.
  }
  return history;
}

export class ChatService {
  private readonly lastAppliedOutputModeBySession = new Map<string, OutputMode>();
  private readonly lastAppliedPhaseGateBySession = new Map<string, WorkSessionPhaseGate>();
  private readonly lastAppliedShapeFirstTurnBySession = new Map<string, boolean>();
  private readonly milestoneHistoryBoundaryBySession = new Map<string, string>();
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;
  private readonly preflightTimeoutMs: number;
  private readonly prompts: PromptService | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    private readonly workspace?: WorkspaceService,
    private readonly plugins?: AgentPluginRegistry,
    private readonly roles?: RoleService,
    private readonly turnHookRegistry?: ActiveTurnHookRegistry,
    private readonly decisions?: DecisionService,
    private readonly issueLog?: IssueLogService,
    private readonly approvalStore?: SessionApprovalStore,
    private turnDangerGrants?: TurnDangerGrantStore,
    options?: {
      readonly env?: Readonly<Record<string, string | undefined>>;
      readonly preflightTimeoutMs?: number;
      readonly prompts?: PromptService;
    },
  ) {
    this.envOverride = options?.env;
    this.preflightTimeoutMs =
      options?.preflightTimeoutMs !== undefined
        ? Math.max(10, Math.trunc(options.preflightTimeoutMs))
        : DEFAULT_CHAT_PREFLIGHT_TIMEOUT_MS;
    this.prompts = options?.prompts;
  }

  isStablePromptPrefixEnabled(): boolean {
    return resolveStablePromptPrefixEnabled(
      this.envOverride ? { env: this.envOverride } : undefined,
    );
  }

  isContextBudgetEnabled(): boolean {
    return resolveContextBudgetEnabled(
      this.envOverride ? { env: this.envOverride } : undefined,
    );
  }

  isHistoryCompactEnabled(): boolean {
    return resolveHistoryCompactEnabled(
      this.envOverride ? { env: this.envOverride } : undefined,
    );
  }

  isShortTaskFastPathEnabled(): boolean {
    return resolveShortTaskFastPathEnabled(
      this.envOverride ? { env: this.envOverride } : undefined,
    );
  }

  private mcpClients: McpClientManager | undefined;
  private lifecycleHooks: LifecycleHookService | undefined;
  private capabilities: CapabilityService | undefined;

  setTurnDangerGrants(grants?: TurnDangerGrantStore): void {
    this.turnDangerGrants = grants;
  }

  setMcpClients(manager?: McpClientManager): void {
    this.mcpClients = manager;
  }

  setLifecycleHooks(hooks?: LifecycleHookService): void {
    this.lifecycleHooks = hooks;
  }

  setCapabilities(capabilities?: CapabilityService): void {
    this.capabilities = capabilities;
  }

  createMainSession(options?: {
    readonly domainSlug?: string;
    readonly title?: string;
    readonly binding?: AgentBinding;
    readonly cwd?: string;
  }): Session {
    const domain = this.domains.resolve(options?.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options?.cwd);
    return this.store.createSession({
      domainId: domain.id,
      kind: 'main',
      title: options?.title?.trim() || 'Main',
      ...(options?.binding ? { binding: options.binding } : {}),
      cwd,
    });
  }

  /**
   * Returns the single-active Main session for a domain (matching cwd when present),
   * or creates a fresh Main session if none exists.
   */
  getOrCreateMainSession(domainOrSlug: Domain | string, cwd?: string): Session {
    const domain =
      typeof domainOrSlug === 'string' ? this.domains.resolve(domainOrSlug) : domainOrSlug;
    const targetCwd = this.domains.resolveCwd(domain, cwd);
    const mainSessions = this.store.listSessions(domain.id, 'main');
    const exact = mainSessions.find((session) => path.resolve(session.cwd) === targetCwd);
    if (exact) {
      const runtimeVersion = getOrcRuntimeVersion();
      if (
        (runtimeVersion.version !== undefined || runtimeVersion.commit !== undefined) &&
        (runtimeVersion.version !== exact.lastOrcVersion ||
          runtimeVersion.commit !== exact.lastOrcCommit)
      ) {
        return this.store.updateSession(exact.id, {
          lastOrcVersion: runtimeVersion.version ?? null,
          lastOrcCommit: runtimeVersion.commit ?? null,
        });
      }
      return exact;
    }
    return this.createMainSession({
      domainSlug: domain.slug,
      cwd: targetCwd,
    });
  }

  listMainSessions(domainSlug?: string): Session[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listSessions(domain.id, 'main');
  }

  getSession(sessionId: string): Session {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session '${sessionId}' not found`);
    return session;
  }

  listMessages(sessionId: string): StoredMessage[] {
    return this.store.listMessages(sessionId);
  }

  getSessionUsageSummary(sessionId: string): SessionUsageSummary {
    const messages = this.store.listMessages(sessionId);
    const agg = aggregateTokenUsage(messages.map((m) => m.usage));

    let contextTokens = 0;
    let hasContextTokens = false;
    let contextWindow: number | undefined;

    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const usage = messages[i]?.usage;
      if (!usage || usage.externalContext === true) continue;

      if (!hasContextTokens) {
        if (
          typeof usage.contextTokens === 'number' &&
          Number.isFinite(usage.contextTokens) &&
          usage.contextTokens > 0
        ) {
          contextTokens = usage.contextTokens;
          hasContextTokens = true;
        } else if (usage.contextTokens === undefined) {
          const singleTurnFallback =
            typeof usage.totalTokens === 'number' &&
            Number.isFinite(usage.totalTokens) &&
            usage.totalTokens > 0
              ? usage.totalTokens
              : (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
          if (Number.isFinite(singleTurnFallback) && singleTurnFallback > 0) {
            contextTokens = singleTurnFallback;
            hasContextTokens = true;
          }
        }
      }

      if (
        contextWindow === undefined &&
        typeof usage.contextWindow === 'number' &&
        Number.isFinite(usage.contextWindow) &&
        usage.contextWindow > 0
      ) {
        contextWindow = usage.contextWindow;
      }

      if (hasContextTokens && contextWindow !== undefined) break;
    }

    if (contextTokens <= 0 || contextWindow === undefined) {
      const runs = this.store.listRunsBySession(sessionId, 20);
      if (runs.length > 0) {
        const session = this.store.getSession(sessionId);
        const delegations = this.store.listRoleDelegations({
          parentSessionId: sessionId,
          limit: 50,
        });
        const wsDelegations = session?.workSessionId
          ? this.store.listRoleDelegations({
              workSessionId: session.workSessionId,
              limit: 50,
            })
          : [];
        const allDelegations = [...delegations, ...wsDelegations];

        const isExternalRun = (run: RunRecord): boolean => {
          if (run.usage?.externalContext === true) return true;
          if (run.agentRef.startsWith('council:')) return true;
          const runStartMs = Date.parse(run.startedAt);
          if (!Number.isFinite(runStartMs)) return false;
          const runFinishMs = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
          for (const dlg of allDelegations) {
            if (dlg.parentSessionId && dlg.parentSessionId !== sessionId) continue;
            const dlgStartMs = Date.parse(dlg.startedAt);
            if (!Number.isFinite(dlgStartMs) || Math.abs(runStartMs - dlgStartMs) > 2_000) {
              continue;
            }
            if (dlg.bindingLabel && !dlg.bindingLabel.startsWith(run.agentRef)) {
              continue;
            }
            if (!Number.isFinite(runFinishMs) || !dlg.finishedAt) return true;
            const dlgFinishMs = Date.parse(dlg.finishedAt);
            if (!Number.isFinite(dlgFinishMs) || Math.abs(runFinishMs - dlgFinishMs) <= 2_000) {
              return true;
            }
          }
          return false;
        };

        for (const run of runs) {
          if (!run.usage || isExternalRun(run)) continue;
          if (
            contextTokens <= 0 &&
            typeof run.usage.contextTokens === 'number' &&
            Number.isFinite(run.usage.contextTokens) &&
            run.usage.contextTokens > 0
          ) {
            contextTokens = run.usage.contextTokens;
          }
          if (
            contextWindow === undefined &&
            typeof run.usage.contextWindow === 'number' &&
            Number.isFinite(run.usage.contextWindow) &&
            run.usage.contextWindow > 0
          ) {
            contextWindow = run.usage.contextWindow;
          }
          if (contextTokens > 0 && contextWindow !== undefined) break;
        }
      }
    }

    return {
      messageCount: messages.length,
      inputTokens: agg.inputTokens,
      uncachedInputTokens: agg.uncachedInputTokens,
      outputTokens: agg.outputTokens,
      totalTokens: agg.totalTokens,
      cacheReadTokens: agg.cacheReadTokens,
      cacheWriteTokens: agg.cacheWriteTokens,
      thoughtTokens: agg.thoughtTokens,
      ...(agg.cacheHitRate !== undefined ? { cacheHitRate: agg.cacheHitRate } : {}),
      turns: agg.turns,
      toolCalls: agg.toolCalls,
      runCount: agg.runCount,
      contextTokens,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  }

  setMilestoneHistoryBoundary(sessionId: string, userMessageId: string): void {
    this.milestoneHistoryBoundaryBySession.set(sessionId, userMessageId);
  }

  private slicePriorMessagesFromMilestone(
    sessionId: string,
    priorMessages: readonly StoredMessage[],
  ): readonly StoredMessage[] {
    if (priorMessages.length === 0) return priorMessages;
    const explicitBoundaryId = this.milestoneHistoryBoundaryBySession.get(sessionId);
    if (explicitBoundaryId) {
      const idx = priorMessages.findIndex((m) => m.id === explicitBoundaryId);
      if (idx >= 0) {
        return priorMessages.slice(idx);
      }
    }
    // Restart-safe fallback: find latest committed milestone recovery user message
    // (must be followed by a non-error assistant reply, never a failed/interrupted partial note).
    for (let i = priorMessages.length - 1; i >= 0; i -= 1) {
      const msg = priorMessages[i]!;
      if (msg.role !== 'user') continue;
      const trimmed = msg.content.trim();
      if (
        !trimmed.startsWith('[Milestone ') &&
        !trimmed.startsWith('# Milestone Recovery Packet:')
      ) {
        continue;
      }
      const next = priorMessages[i + 1];
      if (
        next &&
        next.role === 'assistant' &&
        next.content.trim().length > 0 &&
        !next.content.trim().startsWith('[中断前进度')
      ) {
        return priorMessages.slice(i);
      }
    }
    return priorMessages;
  }

  private resolveLayer2RoleBinding(
    workSession: WorkSession | undefined,
    defaultRoleId: 'orchestrator' | 'helper',
    domain: Domain,
  ): AgentBinding | undefined {
    if (!this.roles) return undefined;
    const scenarioId = defaultRoleId === 'helper' ? 'work_session_quick' : 'work_session';
    let effectiveRoleId: Exclude<ReturnType<RoleService['getScenarioRole']>, 'council'> =
      defaultRoleId;
    try {
      const scenarioView = this.roles.getScenarioView(scenarioId, domain);
      const isDirectScenarioTarget =
        (scenarioView.targetKind === 'preset' && !scenarioView.presetMissing) ||
        scenarioView.targetKind === 'binding';
      if (isDirectScenarioTarget) {
        const scenarioExec = this.roles.resolveScenarioExecution(scenarioId, {
          domain,
          callerPermissionMode: isReadOnlyRole(scenarioView.effectiveRole) ? 'readonly' : 'ask',
        });
        const {
          permissionMode: _ignoredPerm,
          reasoningEffort: resolvedEffort,
          ...rest
        } = scenarioExec.binding;
        const explicitEffort =
          scenarioView.targetKind === 'preset' || scenarioView.directBinding?.reasoningEffort
            ? resolvedEffort
            : undefined;
        const preserveReadonly =
          isReadOnlyRole(scenarioExec.roleId) ||
          (scenarioView.targetKind === 'binding' &&
            scenarioView.directBinding?.permissionMode === 'readonly');
        return {
          ...rest,
          ...(explicitEffort ? { reasoningEffort: explicitEffort } : {}),
          ...(preserveReadonly ? { permissionMode: 'readonly' as const } : {}),
        };
      }
      if (scenarioView.effectiveRole !== 'council') {
        effectiveRoleId = scenarioView.effectiveRole;
      }
    } catch {
      effectiveRoleId = defaultRoleId;
    }
    const failoverState = workSession?.roleFailoverState?.[effectiveRoleId];
    if (failoverState) {
      const candidates = this.roles.getRoleCandidateBindings(effectiveRoleId, domain);
      const stickyId = this.roles.getCanonicalRoleBindingIdentity(
        failoverState.activeBinding,
        domain,
      );
      if (
        candidates.some(
          (c) => this.roles!.getCanonicalRoleBindingIdentity(c, domain) === stickyId,
        )
      ) {
        return failoverState.activeBinding;
      }
    }
    return this.roles.getRoleBinding(effectiveRoleId, domain);
  }

  private resolveMainChatRoleBinding(domain: Domain): AgentBinding | undefined {
    if (!this.roles) return undefined;
    try {
      const scenarioView = this.roles.getScenarioView('main_chat', domain);
      const scenarioExec = this.roles.resolveScenarioExecution('main_chat', {
        domain,
        callerPermissionMode: isReadOnlyRole(scenarioView.effectiveRole) ? 'readonly' : 'ask',
      });
      if (scenarioExec.inherited) return undefined;
      const {
        permissionMode: _ignoredPerm,
        reasoningEffort: resolvedEffort,
        ...rest
      } = scenarioExec.binding;
      const isDirectBinding = scenarioView.targetKind === 'binding';
      const isActivePreset =
        scenarioView.targetKind === 'preset' && !scenarioView.presetMissing;
      const explicitEffort = isActivePreset
        ? resolvedEffort
        : isDirectBinding
          ? scenarioView.directBinding?.reasoningEffort
          : scenarioExec.roleId !== 'council'
            ? this.roles.getRoleBinding(scenarioExec.roleId, domain)?.reasoningEffort
            : undefined;
      const preserveReadonly =
        isReadOnlyRole(scenarioExec.roleId) ||
        (isDirectBinding && scenarioView.directBinding?.permissionMode === 'readonly');
      return {
        ...rest,
        ...(explicitEffort ? { reasoningEffort: explicitEffort } : {}),
        ...(preserveReadonly ? { permissionMode: 'readonly' as const } : {}),
      };
    } catch {
      return undefined;
    }
  }

  canAttemptSafeAcpSwitch(
    sessionId: string,
    overrideBinding?: AgentBinding,
  ): { readonly eligible: boolean; readonly isAcp: boolean; readonly reason?: string } {
    const session = this.store.getSession(sessionId);
    if (!session) {
      return { eligible: false, isAcp: false, reason: `Session '${sessionId}' not found.` };
    }
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) {
      return { eligible: false, isAcp: false, reason: `Domain '${session.domainId}' not found.` };
    }
    const workSession = session.workSessionId
      ? this.store.getWorkSessionById(session.workSessionId)
      : undefined;
    const isQuickWorkSession = workSession?.policy.preset === 'quick';
    let defaultRoleBinding: AgentBinding | undefined;
    if (!overrideBinding && !session.binding) {
      if (session.kind === 'work') {
        defaultRoleBinding = this.resolveLayer2RoleBinding(
          workSession,
          isQuickWorkSession ? 'helper' : 'orchestrator',
          domain,
        );
      } else if (session.kind === 'main') {
        defaultRoleBinding = this.resolveMainChatRoleBinding(domain);
      }
    }
    const resolved = this.agents.resolveBinding({
      domain,
      ...(session.binding
        ? { sessionBinding: session.binding }
        : defaultRoleBinding
          ? { sessionBinding: defaultRoleBinding }
          : {}),
      ...(overrideBinding ? { overrideBinding } : {}),
    });
    if (resolved.binding.harnessKind !== 'acp') {
      return {
        eligible: false,
        isAcp: false,
        reason: `Active binding uses harnessKind='${resolved.binding.harnessKind}' (non-ACP); keeping checkpoint & explicit recovery path only.`,
      };
    }
    return { eligible: true, isAcp: true };
  }

  private resolveDefaultContextInjection(domain?: Domain): boolean {
    if (domain?.policy?.session?.injectWorkspaceContext !== undefined) {
      return domain.policy.session.injectWorkspaceContext;
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return raw?.injectWorkspaceContext ?? DEFAULT_UI_PREFERENCES.injectWorkspaceContext;
  }

  private resolveDefaultOutputMode(domain?: Domain): OutputMode {
    if (domain?.policy?.session?.outputMode !== undefined) {
      return normalizeOutputMode(domain.policy.session.outputMode);
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizeOutputMode(raw?.outputMode);
  }

  private resolveFallbackPermissionMode(workSessionId?: string, domain?: Domain): PermissionMode {
    if (workSessionId) {
      const ws = this.store.getWorkSessionById(workSessionId);
      if (ws?.permissionMode) return ws.permissionMode;
    }
    if (domain?.policy?.safety?.permissionMode) {
      return domain.policy.safety.permissionMode;
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizePermissionMode(raw?.permissionMode) ?? DEFAULT_UI_PREFERENCES.permissionMode;
  }

  private resolveDangerGuard(domain?: Domain): boolean {
    if (domain?.policy?.safety?.dangerGuard !== undefined) {
      return domain.policy.safety.dangerGuard !== 'off';
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return typeof raw?.dangerGuard === 'boolean'
      ? raw.dangerGuard
      : DEFAULT_UI_PREFERENCES.dangerGuard;
  }

  async sendMessage(options: SendMessageOptions): Promise<SendMessageResult> {
    const session = this.getSession(options.sessionId);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const resolvedWorkSessionId = options.workSessionId ?? session.workSessionId;
    const workSession = resolvedWorkSessionId
      ? this.store.getWorkSessionById(resolvedWorkSessionId)
      : undefined;

    const effectiveAgentMode: AgentMode =
      options.agentMode ??
      (session.kind === 'task_worker'
        ? 'task_worker'
        : session.kind === 'work'
          ? 'work_session'
          : 'main');

    const isQuickWorkSession =
      effectiveAgentMode === 'work_session' && workSession?.policy.preset === 'quick';

    let defaultRoleBinding: AgentBinding | undefined;
    if (!options.overrideBinding && !session.binding) {
      if (effectiveAgentMode === 'work_session') {
        defaultRoleBinding = this.resolveLayer2RoleBinding(
          workSession,
          isQuickWorkSession ? 'helper' : 'orchestrator',
          domain,
        );
      } else if (effectiveAgentMode === 'main') {
        defaultRoleBinding = this.resolveMainChatRoleBinding(domain);
      }
    }

    let scenarioForcesReadonly = false;
    if (this.roles && !options.overrideBinding) {
      try {
        const scenarioId =
          effectiveAgentMode === 'main'
            ? 'main_chat'
            : effectiveAgentMode === 'work_session'
              ? isQuickWorkSession
                ? 'work_session_quick'
                : 'work_session'
              : undefined;
        if (scenarioId) {
          const scenarioView = this.roles.getScenarioView(scenarioId, domain);
          scenarioForcesReadonly =
            isReadOnlyRole(scenarioView.effectiveRole) ||
            (scenarioView.targetKind === 'binding' &&
              scenarioView.directBinding?.permissionMode === 'readonly');
        }
      } catch {
        // Ignore scenario lookup errors.
      }
    }
    const forceReadonly =
      scenarioForcesReadonly ||
      defaultRoleBinding?.permissionMode === 'readonly' ||
      options.overrideBinding?.permissionMode === 'readonly';
    const inheritedPermissionMode: PermissionMode = forceReadonly
      ? 'readonly'
      : (options.permissionMode ??
          options.overrideBinding?.permissionMode ??
          session.binding?.permissionMode ??
          this.resolveFallbackPermissionMode(resolvedWorkSessionId, domain));

    const resolved = this.agents.resolveBinding({
      domain,
      ...(session.binding
        ? { sessionBinding: session.binding }
        : defaultRoleBinding
          ? { sessionBinding: defaultRoleBinding }
          : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      permissionModeOverride: inheritedPermissionMode,
    });

    const priorMessages = this.store.listMessages(session.id);
    const historyCompactEnabled = this.isHistoryCompactEnabled();
    const wirePriorMessages = options.omitPriorHistoryForMilestoneSwitch
      ? []
      : this.slicePriorMessagesFromMilestone(session.id, priorMessages);
    const rawHistory = options.omitPriorHistoryForMilestoneSwitch
      ? []
      : storedMessagesToHistory(wirePriorMessages, {
          includeToolMessages: historyCompactEnabled,
        });
    const history = compactHistoryMessages(rawHistory, {
      enabled: historyCompactEnabled,
    });
    const persistedUserText = options.displayInput ?? options.input;
    const injectWorkspaceContext =
      options.injectWorkspaceContext ?? this.resolveDefaultContextInjection(domain);

    const effectiveCwd =
      workSession?.worktree?.status === 'active' ? workSession.cwd : session.cwd;
    const cwdDiffersFromSession = path.resolve(effectiveCwd) !== path.resolve(session.cwd);

    let workspaceSystemPrompt: string | undefined;
    let readonlyAllowedRoots: readonly string[] = [];
    let modelInput = options.input;
    let activatedSkills: readonly string[] = [];
    let skillActiveMcpProfiles: readonly string[] = [];
    const preWarnings: string[] = [];

    const shortTaskFastPath = this.isShortTaskFastPathEnabled();
    const runBoundedPrewarm = async (profileIds: readonly string[]): Promise<void> => {
      if (options.disablePlugins || !this.mcpClients) return;
      if (!shortTaskFastPath) {
        await this.mcpClients.prewarmForSession({
          domainSlug: domain.slug,
          ...(profileIds.length > 0 ? { activeProfileIds: profileIds } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return;
      }
      const prewarmController = new AbortController();
      const onParentAbort = () => prewarmController.abort(options.signal?.reason);
      if (options.signal?.aborted) {
        prewarmController.abort(options.signal.reason);
        return;
      }
      options.signal?.addEventListener('abort', onParentAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const prewarmPromise = this.mcpClients
          .prewarmForSession({
            domainSlug: domain.slug,
            ...(profileIds.length > 0 ? { activeProfileIds: profileIds } : {}),
            signal: prewarmController.signal,
          })
          .catch(() => {});
        await Promise.race([
          prewarmPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              prewarmController.abort(new Error('D7 short-task prewarm timeout'));
              resolve();
            }, this.preflightTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
      }
    };

    const baseActiveMcpProfiles = [
      ...new Set([
        ...(options.turnHooks?.activeMcpProfiles ?? []),
        ...(options.activeMcpProfiles ?? []),
      ]),
    ];
    const baseCapabilityPrewarmProfiles =
      shortTaskFastPath && this.capabilities
        ? this.capabilities.getPrewarmMcpProfileIdsForDomain(
            domain.slug,
            this.workspace?.getSkillPoliciesConfig(),
            baseActiveMcpProfiles,
            effectiveAgentMode,
          )
        : [];
    const basePrewarmProfileIds = [
      ...new Set([...baseActiveMcpProfiles, ...baseCapabilityPrewarmProfiles]),
    ];

    // Under D7 (ORC_EXP_SHORT_TASK_FASTPATH), parallelize independent baseline MCP prewarm
    // with workspace context discovery under a tight timeout budget so slow optional preflight
    // lookups never stall Turn 1.
    const parallelBasePrewarmPromise =
      shortTaskFastPath && !options.disablePlugins && this.mcpClients
        ? runBoundedPrewarm(basePrewarmProfileIds)
        : undefined;

    if (this.workspace) {
      const runtimeCtx = await this.workspace.buildRuntimeContext(effectiveCwd, {
        harnessKind: resolved.binding.harnessKind,
        ...(resolved.binding.acpAgentId ? { acpAgentId: resolved.binding.acpAgentId } : {}),
        domainSlug: domain.slug,
        agentMode: effectiveAgentMode,
        injectWorkspaceContext,
      });
      workspaceSystemPrompt = runtimeCtx.systemPrompt;
      readonlyAllowedRoots = runtimeCtx.readonlyAllowedRoots;
      preWarnings.push(...runtimeCtx.warnings);

      const skillRes = await this.workspace.resolveSkillReferences(
        effectiveCwd,
        options.input,
        runtimeCtx.skills,
      );
      modelInput = skillRes.augmentedInput;
      activatedSkills = skillRes.references.map((r) => r.skill.name);
      preWarnings.push(...skillRes.warnings);

      skillActiveMcpProfiles = this.workspace.resolveActivatedSkillMcpProfiles(activatedSkills, {
        domainSlug: domain.slug,
        agentMode: effectiveAgentMode,
        eagerSkillNames: runtimeCtx.eagerSkills.map((s) => s.name),
      });
    }

    if (parallelBasePrewarmPromise) {
      await parallelBasePrewarmPromise;
    }

    let persistedUserMessageId: string | undefined;
    if (!options.skipUserMessagePersist) {
      const appended = this.store.appendMessage({
        sessionId: session.id,
        role: 'user',
        content: persistedUserText,
      });
      persistedUserMessageId = appended.id;
    }

    const effectivePermissionMode: PermissionMode =
      resolved.binding.permissionMode ?? options.permissionMode ?? 'ask';

    const resolvedSessionTaskId = options.sessionTaskId ?? session.sessionTaskId;
    const run = this.store.createRun({
      sessionId: session.id,
      ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
      ...(resolvedSessionTaskId ? { sessionTaskId: resolvedSessionTaskId } : {}),
      harnessKind: resolved.binding.harnessKind,
      agentRef: resolved.agentRef,
      ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
    });

    const effectiveOutputMode: OutputMode = options.disableOutputMode
      ? 'standard'
      : (options.outputMode ?? this.resolveDefaultOutputMode(domain));
    const resolvedSessionCode = options.sessionCode ?? workSession?.code;

    const effectiveActiveMcpProfiles = [
      ...new Set([
        ...(options.turnHooks?.activeMcpProfiles ?? []),
        ...(options.activeMcpProfiles ?? []),
        ...skillActiveMcpProfiles,
      ]),
    ];

    const effectiveIncludeDeferredTools =
      options.includeDeferredTools ?? options.turnHooks?.includeDeferredTools;

    const combinedTurnHooks: ActiveTurnHooks = {
      ...(options.turnHooks ?? {}),
      activeMcpProfiles: effectiveActiveMcpProfiles,
      ...(effectiveIncludeDeferredTools ? { includeDeferredTools: true } : {}),
      ...(options.mainReadonlyGuard ? { mainReadonlyGuard: options.mainReadonlyGuard } : {}),
      ...(resolvedWorkSessionId
        ? {
            getActiveWorkSessionId:
              options.turnHooks?.getActiveWorkSessionId ?? (() => resolvedWorkSessionId),
          }
        : {}),
      ...(resolvedSessionCode
        ? {
            getActiveSessionCode:
              options.turnHooks?.getActiveSessionCode ?? (() => resolvedSessionCode),
          }
        : {}),
    };

    const unregisterTurnHooks = this.turnHookRegistry?.register(session.id, combinedTurnHooks);

    const capabilityPrewarmProfiles = this.capabilities
      ? this.capabilities.getPrewarmMcpProfileIdsForDomain(
          domain.slug,
          this.workspace?.getSkillPoliciesConfig(),
          effectiveActiveMcpProfiles,
          effectiveAgentMode,
        )
      : [];
    const prewarmProfileIds = [
      ...new Set([...effectiveActiveMcpProfiles, ...capabilityPrewarmProfiles]),
    ];

    if (!options.disablePlugins && this.mcpClients) {
      if (shortTaskFastPath) {
        const baseSet = new Set(basePrewarmProfileIds);
        const extraProfiles = prewarmProfileIds.filter((id) => !baseSet.has(id));
        if (extraProfiles.length > 0) {
          await runBoundedPrewarm(extraProfiles);
        }
      } else {
        await runBoundedPrewarm(prewarmProfileIds);
      }
    }

    const wrappedOnAskPermission: InteractivePermissionPrompt | undefined = options.onAskPermission
      ? (permReq, inferredKind, meta) => {
          this.lifecycleHooks?.notifyPermissionWaiting({
            requestId: permReq.requestId,
            toolName: permReq.toolName,
            inferredKind,
            ...(permReq.title ? { title: permReq.title } : {}),
            domainSlug: domain.slug,
            sessionId: session.id,
            ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
            ...(resolvedSessionCode ? { sessionCode: resolvedSessionCode } : {}),
          });
          return options.onAskPermission!(permReq, inferredKind, meta);
        }
      : undefined;

    const pluginBundle =
      !options.disablePlugins && this.plugins
        ? this.plugins.resolve({
            mode: effectiveAgentMode,
            domainId: domain.id,
            domainSlug: domain.slug,
            sessionId: session.id,
            ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
            ...(resolvedSessionCode ? { sessionCode: resolvedSessionCode } : {}),
            ...(options.taskKey ? { taskKey: options.taskKey } : {}),
            ...(options.leaseToken ? { leaseToken: options.leaseToken } : {}),
            cwd: effectiveCwd,
            permissionMode: effectivePermissionMode,
            outputMode: effectiveOutputMode,
            ...(effectiveActiveMcpProfiles.length > 0
              ? { activeMcpProfiles: effectiveActiveMcpProfiles }
              : {}),
            ...(effectiveIncludeDeferredTools ? { includeDeferredTools: true } : {}),
            ...(options.mainReadonlyGuard ? { mainReadonlyGuard: options.mainReadonlyGuard } : {}),
            ...(options.processControl ? { processControl: options.processControl } : {}),
            ...(wrappedOnAskPermission ? { onAskPermission: wrappedOnAskPermission } : {}),
            ...(combinedTurnHooks.getActiveWorkSessionId
              ? { getActiveWorkSessionId: combinedTurnHooks.getActiveWorkSessionId }
              : {}),
            ...(combinedTurnHooks.getActiveSessionCode
              ? { getActiveSessionCode: combinedTurnHooks.getActiveSessionCode }
              : {}),
            ...(combinedTurnHooks.onWorkSessionCreated
              ? { onWorkSessionCreated: combinedTurnHooks.onWorkSessionCreated }
              : {}),
            ...(combinedTurnHooks.onWorkSessionDispatched
              ? { onWorkSessionDispatched: combinedTurnHooks.onWorkSessionDispatched }
              : {}),
            ...(combinedTurnHooks.onWorkSessionFocused
              ? { onWorkSessionFocused: combinedTurnHooks.onWorkSessionFocused }
              : {}),
            ...(combinedTurnHooks.onTasksChanged
              ? { onTasksChanged: combinedTurnHooks.onTasksChanged }
              : {}),
            ...(combinedTurnHooks.onStateChanged
              ? { onStateChanged: combinedTurnHooks.onStateChanged }
              : {}),
          })
        : undefined;

    const outputModeSystemPrompt = buildOutputModeSystemPrompt(effectiveOutputMode);
    const pluginsReachable =
      resolved.binding.harnessKind !== 'acp' ||
      Boolean(options.mcpServers && options.mcpServers.length > 0);
    const activeScenarioId: 'main_chat' | 'work_session' | 'work_session_quick' | undefined =
      effectiveAgentMode === 'main'
        ? 'main_chat'
        : effectiveAgentMode === 'work_session'
          ? isQuickWorkSession
            ? 'work_session_quick'
            : 'work_session'
          : undefined;
    const activeRoleId: RoleId | undefined = (() => {
      if (!activeScenarioId) return undefined;
      const defaultRole: RoleId =
        activeScenarioId === 'main_chat'
          ? 'main'
          : activeScenarioId === 'work_session_quick'
            ? 'helper'
            : 'orchestrator';
      if (!this.roles) return defaultRole;
      try {
        const scenarioView = this.roles.getScenarioView(activeScenarioId, domain);
        return scenarioView.effectiveRole !== 'council' ? scenarioView.effectiveRole : defaultRole;
      } catch {
        return defaultRole;
      }
    })();
    const activeRolePromptBlock = (() => {
      if (!activeRoleId) return undefined;
      if (isQuickWorkSession && this.roles) {
        return this.roles.buildRoleSystemPrompt(activeRoleId, { domain });
      }
      const legacyRoleOverride =
        this.roles && isSingleBindingRoleId(activeRoleId)
          ? this.roles.getRoleProfile(activeRoleId, domain)?.systemPromptOverride?.trim()
          : undefined;
      if (this.prompts) {
        const roleOverride = this.prompts.resolvePrompt({
          target: `role:${activeRoleId}`,
          domain,
          basePrompt: '',
          heading: '## Custom Role Guidance',
          ...(legacyRoleOverride ? { legacyRoleOverride } : {}),
        });
        return roleOverride.applied && roleOverride.prompt.trim()
          ? roleOverride.prompt
          : undefined;
      }
      return legacyRoleOverride ? `## Custom Role Guidance\n${legacyRoleOverride}` : undefined;
    })();
    const domainSystemPromptBlock = domain.systemPrompt?.trim() || undefined;
    const readonlySafetyGuardrail =
      effectivePermissionMode === 'readonly'
        ? [
            '## Mandatory Safety Guardrail',
            '- **Strict Read-Only**: Never edit workspace files or execute mutating commands.',
          ].join('\n')
        : undefined;
    const normalizedWorkspaceSystemPrompt = this.isStablePromptPrefixEnabled()
      ? normalizeWorktreeContextFileHeaders(
          workspaceSystemPrompt,
          workSession?.worktree,
          session.cwd,
        )
      : workspaceSystemPrompt;
    const budgetedWorkspaceSystemPrompt = this.isContextBudgetEnabled()
      ? applyWorkspaceContextBudget(normalizedWorkspaceSystemPrompt, effectiveAgentMode)
      : normalizedWorkspaceSystemPrompt;

    let systemPromptParts: string[];
    let staticSystemPrompt: string | undefined;
    let dynamicSystemPrompt: string | undefined;
    if (this.isStablePromptPrefixEnabled()) {
      const staticPluginPrompt = pluginsReachable
        ? (pluginBundle?.staticSystemPrompt ?? pluginBundle?.systemPrompt)
        : undefined;
      const dynamicPluginPrompt = pluginsReachable ? pluginBundle?.dynamicSystemPrompt : undefined;
      const isWorkerRoleOverride = effectiveAgentMode === 'task_worker';
      const keepOverrideStatic = isWorkerRoleOverride || Boolean(options.disablePlugins);
      const transientOverride = !keepOverrideStatic
        ? options.systemPromptOverride?.trim()
        : undefined;

      const trailingDynamicBlock = (() => {
        if (dynamicPluginPrompt && transientOverride) {
          return `${dynamicPluginPrompt}\n\n${transientOverride}`;
        }
        if (dynamicPluginPrompt) return dynamicPluginPrompt;
        if (transientOverride) {
          return `## Dynamic Session State\n${transientOverride}`;
        }
        return undefined;
      })();

      const staticBasePrompt = [budgetedWorkspaceSystemPrompt, activeRolePromptBlock]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n\n');
      const staticTailPrompt = [
        staticPluginPrompt,
        keepOverrideStatic ? options.systemPromptOverride : undefined,
        readonlySafetyGuardrail,
        outputModeSystemPrompt,
      ]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n\n');

      const composedScenarioStatic =
        this.prompts && activeScenarioId
          ? this.prompts.resolvePrompt({
              target: `scenario:${activeScenarioId}`,
              domain,
              basePrompt: staticBasePrompt,
              ...(staticTailPrompt ? { safetyTail: staticTailPrompt } : {}),
            }).prompt
          : [staticBasePrompt, staticTailPrompt]
              .filter((s): s is string => Boolean(s && s.trim()))
              .join('\n\n');

      const composedStatic = [domainSystemPromptBlock, composedScenarioStatic]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n\n');

      staticSystemPrompt = composedStatic.trim() ? composedStatic : undefined;
      dynamicSystemPrompt = trailingDynamicBlock;
      systemPromptParts = [staticSystemPrompt, trailingDynamicBlock].filter(
        (s): s is string => Boolean(s && s.trim()),
      );
    } else {
      const basePrompt = [budgetedWorkspaceSystemPrompt, activeRolePromptBlock]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n\n');
      const tailPrompt = [
        pluginsReachable ? pluginBundle?.systemPrompt : undefined,
        options.systemPromptOverride,
        readonlySafetyGuardrail,
        outputModeSystemPrompt,
      ]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n\n');
      const composedScenario =
        this.prompts && activeScenarioId
          ? this.prompts.resolvePrompt({
              target: `scenario:${activeScenarioId}`,
              domain,
              basePrompt,
              ...(tailPrompt ? { safetyTail: tailPrompt } : {}),
            }).prompt
          : [basePrompt, tailPrompt]
              .filter((s): s is string => Boolean(s && s.trim()))
              .join('\n\n');
      const composed = [domainSystemPromptBlock, composedScenario]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n\n');
      systemPromptParts = composed.trim() ? [composed] : [];
    }
    const systemPrompt =
      systemPromptParts.length > 0 ? systemPromptParts.join('\n\n') : undefined;

    const isContinuingAcpSession =
      !options.startFreshAcpSession &&
      resolved.binding.harnessKind === 'acp' &&
      (priorMessages.length > 0 || Boolean(session.acpSessionId));
    const previousAcpOutputMode = this.lastAppliedOutputModeBySession.get(session.id);

    const isShapeFirstTurnActive = (wsId: string): boolean => {
      const liveWs = this.store.getWorkSessionById(wsId);
      if (!liveWs || liveWs.policy.preset !== 'shape') return false;
      if (liveWs.status === 'done' || liveWs.status === 'cancelled') return false;
      return !this.store
        .listMessages(liveWs.transcriptSessionId)
        .some((m) => m.role === 'assistant' && m.content.trim().length > 0);
    };

    const resolveLivePhaseGate = (): WorkSessionPhaseGate => {
      if (!resolvedWorkSessionId) return 'none';
      const liveWs = this.store.getWorkSessionById(resolvedWorkSessionId);
      if (!liveWs) return 'none';
      const plan = this.store.getSessionPlan(liveWs.id, liveWs.activePlanVersion ?? undefined);
      return resolveEffectivePhaseGate(liveWs, { hasApprovedPlan: plan?.status === 'approved' });
    };

    const isWorkspaceReadOnly =
      effectiveAgentMode === 'work_session' && resolvedWorkSessionId
        ? () => {
            const liveWs = this.store.getWorkSessionById(resolvedWorkSessionId);
            if (!liveWs) return false;
            const plan = this.store.getSessionPlan(
              liveWs.id,
              liveWs.activePlanVersion ?? undefined,
            );
            return isWorkSessionWorkspaceWriteGated(liveWs, {
              hasApprovedPlan: plan?.status === 'approved',
              isShapeFirstTurn: isShapeFirstTurnActive(liveWs.id),
            });
          }
        : undefined;

    if (
      effectiveAgentMode === 'work_session' &&
      !isQuickWorkSession &&
      !pluginsReachable &&
      !isWorkspaceReadOnly?.()
    ) {
      preWarnings.push(
        'WorkSession internal orc MCP tools are not mounted; skipping work_session_orchestration_only write gate to avoid deadlock (workspace read-only, permission mode, and dangerGuard remain enforced).',
      );
    }

    const isOrchestrationOnly =
      effectiveAgentMode === 'work_session' && pluginsReachable && !isQuickWorkSession
        ? () => true
        : undefined;

    const effectiveDangerGuard = options.dangerGuard ?? this.resolveDangerGuard(domain);
    const currentPhaseGate = resolveLivePhaseGate();
    const previousAcpPhaseGate = this.lastAppliedPhaseGateBySession.get(session.id);
    const currentShapeFirstTurn =
      effectiveAgentMode === 'work_session' && resolvedWorkSessionId
        ? isShapeFirstTurnActive(resolvedWorkSessionId)
        : false;
    const previousAcpShapeFirstTurn = this.lastAppliedShapeFirstTurnBySession.get(session.id);
    const acpPhaseGateDirective =
      isContinuingAcpSession && effectiveAgentMode === 'work_session'
        ? buildAcpTurnPhaseGateDirective(currentPhaseGate, previousAcpPhaseGate) ??
          (previousAcpShapeFirstTurn && !currentShapeFirstTurn
            ? buildAcpShapeGuardrailUnlockedDirective()
            : undefined)
        : undefined;

    let effectiveModelInput = isContinuingAcpSession
      ? applyAcpTurnOutputModeDirective(modelInput, effectiveOutputMode, previousAcpOutputMode)
      : modelInput;
    if (acpPhaseGateDirective) {
      effectiveModelInput = `${acpPhaseGateDirective}\n\n${effectiveModelInput}`;
    }

    const priorAcpSessionId = session.acpSessionId;
    const effectiveAcpSessionId =
      options.startFreshAcpSession || cwdDiffersFromSession ? undefined : session.acpSessionId;
    let liveAcpSessionId: string | undefined = effectiveAcpSessionId;
    let pendingFreshAcpSessionId: string | undefined;
    let streamedText = '';
    let streamedThinking = '';
    let latestStreamUsage: HarnessUsage | undefined;
    let toolStartedCount = 0;
    let toolCompletedCount = 0;
    const activeTools = new Map<string, string>();
    const toolMetaById = new Map<string, DeniedPermissionRecord>();
    const deniedPermissions: DeniedPermissionRecord[] = [];
    const deniedToolCallIds = new Set<string>();
    const recentToolLabels: string[] = [];
    let loggedRunFailure = false;

    const isShellLikeTool = (toolName: string, isPluginTool: boolean): boolean => {
      if (isPluginTool) return false;
      const lower = toolName.trim().toLowerCase();
      if (
        lower === 'run_command' ||
        lower === 'bash' ||
        lower === 'sh' ||
        lower === 'shell' ||
        lower === 'exec' ||
        lower === 'execute' ||
        lower === 'terminal'
      ) {
        return true;
      }
      return inferToolKind(toolName) === 'execute';
    };

    const formatToolLabel = (name: string, title?: string): string => {
      const cleanTitle = title?.replace(/\s+/gu, ' ').trim();
      if (!cleanTitle) return name;
      return `${name}(${cleanTitle.length > 64 ? `${cleanTitle.slice(0, 63)}…` : cleanTitle})`;
    };

    const overrideEffort = options.overrideBinding?.reasoningEffort;
    const explicitOptionEffort = options.explicitReasoningEffort
      ? options.reasoningEffort
      : undefined;
    const sessionBindingEffort = session.binding?.reasoningEffort;
    const roleBindingEffort =
      effectiveAgentMode === 'work_session'
        ? this.resolveLayer2RoleBinding(
            workSession,
            isQuickWorkSession ? 'helper' : 'orchestrator',
            domain,
          )?.reasoningEffort
        : undefined;
    const mainScenarioExplicitEffort = (() => {
      if (effectiveAgentMode !== 'main' || options.overrideBinding || !this.roles) {
        return undefined;
      }
      try {
        const scenarioView = this.roles.getScenarioView('main_chat', domain);
        if (scenarioView.targetKind === 'preset' && !scenarioView.presetMissing) {
          return defaultRoleBinding?.reasoningEffort;
        }
        if (scenarioView.targetKind === 'binding') {
          return scenarioView.directBinding?.reasoningEffort;
        }
      } catch {
        // Ignore lookup error and fall back to caller reasoningEffort.
      }
      return undefined;
    })();
    // Note: resolved.binding.reasoningEffort may come from fallbackPreset/domain default,
    // so only use it after explicit override, session/role bindings, and caller options.reasoningEffort.
    const fallbackBindingEffort = resolved.binding.reasoningEffort;

    const effectiveReasoningEffort =
      effectiveAgentMode === 'main'
        ? overrideEffort ??
          explicitOptionEffort ??
          sessionBindingEffort ??
          mainScenarioExplicitEffort ??
          options.reasoningEffort ??
          fallbackBindingEffort
        : isQuickWorkSession
          ? overrideEffort ??
            explicitOptionEffort ??
            sessionBindingEffort ??
            roleBindingEffort ??
            options.reasoningEffort ??
            BUILT_IN_ROLE_SPECS.helper.defaultReasoningEffort
          : overrideEffort ??
            explicitOptionEffort ??
            sessionBindingEffort ??
            roleBindingEffort ??
            options.reasoningEffort ??
            fallbackBindingEffort;

    const effectiveTurnDangerGrants = options.turnDangerGrants ?? this.turnDangerGrants;

    try {
      const response = await this.bridge.execute({
        ...(options.taskKey ? { concurrencyLane: 'worker' as const } : {}),
        sessionId: session.id,
        ...(effectiveAcpSessionId ? { acpSessionId: effectiveAcpSessionId } : {}),
        ...(options.startFreshAcpSession ? { startFreshAcpSession: true } : {}),
        agentMode: effectiveAgentMode,
        cwd: effectiveCwd,
        input: effectiveModelInput,
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(dynamicSystemPrompt
          ? { staticSystemPrompt: staticSystemPrompt ?? '', dynamicSystemPrompt }
          : {}),
        history,
        binding: resolved.binding,
        settings: resolved.settings,
        ...(resolved.provider ? { provider: resolved.provider } : {}),
        ...(pluginBundle && pluginBundle.tools.length > 0
          ? {
              extraTools: pluginBundle.wireTools,
              toolTierResolver: (toolName: string) =>
                resolveToolTierFromMap(toolName, pluginBundle.toolTierByName),
              toolMetaResolver: (toolName: string) => {
                const tool = resolveToolMetaFromMap(toolName, pluginBundle.toolMetaByName);
                if (!tool) return undefined;
                return {
                  tier: tool.tier,
                  ...(tool.externalServerId ? { externalServerId: tool.externalServerId } : {}),
                  ...(tool.approvalKind ? { approvalKind: tool.approvalKind } : {}),
                  ...(tool.destructive || tool.annotations?.destructiveHint === true
                    ? { destructive: true }
                    : {}),
                };
              },
              ...(effectiveAgentMode === 'work_session' && resolvedWorkSessionId
                ? {
                    isReadOnlyPluginInvocation: (
                      toolName: string,
                      inputArgs?: Record<string, unknown>,
                    ) =>
                      isReadOnlyTaskRunForStore(
                        this.store,
                        resolvedWorkSessionId,
                        toolName,
                        inputArgs,
                      ),
                  }
                : {}),
            }
          : {}),
        ...(options.mainReadonlyGuard ? { mainReadonlyGuard: options.mainReadonlyGuard } : {}),
        ...(isWorkspaceReadOnly ? { isWorkspaceReadOnly } : {}),
        ...(isOrchestrationOnly ? { isOrchestrationOnly } : {}),
        dangerGuard: effectiveDangerGuard,
        ...(effectiveDangerGuard && this.decisions
          ? {
              assessGreyZoneDanger: async (permReq, permSignal) => {
                const outcome = await this.decisions!.decideDangerGuard(
                  { request: permReq },
                  {
                    domainId: domain.id,
                    ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
                    sessionId: session.id,
                    cwd: effectiveCwd,
                    ...(session.binding ? { sessionBinding: session.binding } : {}),
                    signal: permSignal,
                  },
                );
                if (outcome.result.dangerous && outcome.result.category) {
                  return {
                    category: outcome.result.category,
                    reasonKey: 'danger.reason.decisionGreyZone',
                    matched: outcome.result.reason,
                  };
                }
                return undefined;
              },
            }
          : {}),
        ...(this.approvalStore ? { approvalStore: this.approvalStore } : {}),
        approvalScope: {
          sessionId: session.id,
          ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
        },
        ...(effectiveTurnDangerGrants ? { turnDangerGrants: effectiveTurnDangerGrants } : {}),
        ...(options.mcpServers && options.mcpServers.length > 0
          ? { mcpServers: options.mcpServers }
          : {}),
        ...(options.extraEnvOverrides ? { extraEnvOverrides: options.extraEnvOverrides } : {}),
        ...(readonlyAllowedRoots.length > 0 ? { readonlyAllowedRoots } : {}),
        safeReadonlyScripts: () => {
          const latestDomain = this.store.getDomainById(domain.id) ?? domain;
          return (
            latestDomain.policy?.safety?.safeReadonlyScripts ??
            this.store.getUiPreferences().safeReadonlyScripts ??
            []
          );
        },
        ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(this.issueLog
          ? {
              issueLog: this.issueLog,
              logContext: {
                domainSlug: domain.slug,
                sessionId: session.id,
                ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
                ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
                ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                agentRef: resolved.agentRef,
                ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
              },
            }
          : {}),
        onEvent: async (event) => {
          if (event.type === 'agent.session_bound' && event.remoteSessionId) {
            if (options.startFreshAcpSession) {
              // Defer persisting fresh ACP session ID until the milestone turn succeeds cleanly,
              // so disconnect/error preserves the prior ACP session atomically.
              pendingFreshAcpSessionId = event.remoteSessionId;
              liveAcpSessionId = event.remoteSessionId;
            } else if (
              event.remoteSessionId !== liveAcpSessionId &&
              this.store.getSession(session.id)
            ) {
              liveAcpSessionId = event.remoteSessionId;
              this.store.updateSession(session.id, { acpSessionId: event.remoteSessionId });
            }
          } else if (event.type === 'text.delta') {
            streamedText += event.text;
          } else if (event.type === 'thought.delta') {
            streamedThinking += event.text;
          } else if (event.type === 'tool.started') {
            toolStartedCount += 1;
            const label = formatToolLabel(event.toolName, event.title);
            activeTools.set(event.toolCallId, label);
            const rawCmd =
              event.input !== undefined
                ? extractShellCommandFromRequest({ input: event.input })
                : undefined;
            const commandSummary = rawCmd ? redactPermissionSummary(rawCmd) : undefined;
            const existingMeta = toolMetaById.get(event.toolCallId);
            toolMetaById.set(event.toolCallId, {
              ...(existingMeta ?? { requestId: event.toolCallId }),
              toolName: event.toolName,
              ...(event.title ? { toolTitle: redactPermissionSummary(event.title) } : {}),
              ...(commandSummary ? { commandSummary } : {}),
            });
            recentToolLabels.push(label);
            if (recentToolLabels.length > 6) recentToolLabels.shift();
          } else if (event.type === 'tool.completed') {
            toolCompletedCount += 1;
            activeTools.delete(event.toolCallId);
            if (event.isError && !deniedToolCallIds.has(event.toolCallId)) {
              const meta = toolMetaById.get(event.toolCallId);
              const toolName =
                meta?.toolName ??
                ('toolName' in event && typeof event.toolName === 'string'
                  ? event.toolName
                  : 'unknown');
              const rawContent = typeof event.content === 'string' ? event.content : '';
              const redactedContent = redactSensitiveText(rawContent);
              const summaryLine =
                extractCollapsedToolErrorLine(redactedContent, 240) ||
                redactedContent.trim().slice(0, 240);
              const isOffload = /main_session_offload_triggered/iu.test(rawContent);
              const isAbortedTool =
                Boolean(options.signal?.aborted) &&
                /\b(?:abort(?:ed)?|cancel(?:led|ed)?)\b/iu.test(summaryLine);
              if (!isOffload && !isAbortedTool) {
                const pluginMeta = pluginBundle
                  ? resolveToolMetaFromMap(toolName, pluginBundle.toolMetaByName)
                  : undefined;
                const innerToolName = extractInternalOrcMcpToolName(toolName) ?? toolName.trim();
                const parsedExternalMcp = parseExternalMcpToolName(innerToolName);
                const extServerId = pluginMeta?.externalServerId ?? parsedExternalMcp?.serverId;
                const extToolName =
                  pluginMeta?.externalToolName ?? parsedExternalMcp?.toolName ?? innerToolName;
                const isReadOnlyShellMsg = /Blocked non-readonly command in readonly mode/iu.test(
                  rawContent,
                );
                const commandSummary = meta?.commandSummary;
                if (isReadOnlyShellMsg) {
                  const detailMatch =
                    /Blocked non-readonly command in readonly mode:\s*(.+)$/iu.exec(
                      redactedContent.trim(),
                    );
                  const extractedDetail = detailMatch?.[1]?.trim();
                  deniedPermissions.push({
                    requestId: event.toolCallId,
                    toolName,
                    ...(meta?.toolTitle ? { toolTitle: meta.toolTitle } : {}),
                    ...(commandSummary ? { commandSummary } : {}),
                    ...(extractedDetail
                      ? { denyDetail: redactPermissionSummary(extractedDetail) }
                      : {}),
                    reason: 'readonly_shell_denied',
                  });
                  this.issueLog?.recordRuntimeError({
                    level: 'warn',
                    source: 'permission',
                    code: 'READONLY_SHELL_BLOCKED',
                    message: summaryLine || `Read-only shell blocked tool '${toolName}'`,
                    domainSlug: domain.slug,
                    sessionId: session.id,
                    ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
                    ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
                    ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                    agentRef: resolved.agentRef,
                    ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
                    dedupeKey: buildToolErrorDedupeKey(
                      session.id,
                      toolName,
                      commandSummary || summaryLine,
                    ),
                    metadata: {
                      runId: run.id,
                      toolCallId: event.toolCallId,
                      toolName,
                      ...(commandSummary ? { command: commandSummary } : {}),
                      ...(summaryLine ? { errorSummary: summaryLine } : {}),
                    },
                  });
                } else if (isShellLikeTool(toolName, Boolean(pluginMeta || extServerId))) {
                  const timedOut = /\btimed?\s*out\b/iu.test(rawContent);
                  const code = timedOut ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED';
                  this.issueLog?.recordRuntimeError({
                    level: 'error',
                    source: 'command',
                    code,
                    message: commandSummary
                      ? `${summaryLine || 'Command failed'} (${commandSummary})`
                      : summaryLine || `Command tool '${toolName}' failed`,
                    domainSlug: domain.slug,
                    sessionId: session.id,
                    ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
                    ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
                    ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                    agentRef: resolved.agentRef,
                    ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
                    dedupeKey: buildToolErrorDedupeKey(
                      session.id,
                      toolName,
                      commandSummary || summaryLine,
                    ),
                    metadata: {
                      runId: run.id,
                      toolCallId: event.toolCallId,
                      toolName,
                      ...(commandSummary ? { command: commandSummary } : {}),
                      ...(summaryLine ? { errorSummary: summaryLine } : {}),
                    },
                  });
                } else if (extServerId) {
                  this.issueLog?.recordRuntimeError({
                    level: 'error',
                    source: 'mcp',
                    code: 'MCP_CALL_FAILED',
                    message: `External MCP tool '${toolName}' failed: ${summaryLine || 'tool error'}`,
                    domainSlug: domain.slug,
                    sessionId: session.id,
                    ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
                    ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
                    ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                    agentRef: resolved.agentRef,
                    ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
                    dedupeKey: buildMcpErrorDedupeKey(
                      extServerId,
                      extToolName,
                      summaryLine || extToolName,
                    ),
                    metadata: {
                      runId: run.id,
                      toolCallId: event.toolCallId,
                      serverId: extServerId,
                      toolName,
                      ...(summaryLine ? { errorSummary: summaryLine } : {}),
                    },
                  });
                } else {
                  this.issueLog?.recordRuntimeError({
                    level: 'error',
                    source: 'tool',
                    code: 'TOOL_FAILED',
                    message: `Tool '${toolName}' failed: ${summaryLine || 'tool returned error'}`,
                    domainSlug: domain.slug,
                    sessionId: session.id,
                    ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
                    ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
                    ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                    agentRef: resolved.agentRef,
                    ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
                    dedupeKey: buildToolErrorDedupeKey(
                      session.id,
                      toolName,
                      summaryLine || toolName,
                    ),
                    metadata: {
                      runId: run.id,
                      toolCallId: event.toolCallId,
                      toolName,
                      ...(meta?.toolTitle ? { toolTitle: meta.toolTitle } : {}),
                      ...(summaryLine ? { errorSummary: summaryLine } : {}),
                    },
                  });
                }
              }
            }
          } else if (event.type === 'usage.updated') {
            latestStreamUsage = mergeLiveHarnessUsage(latestStreamUsage, event.usage);
          } else if (event.type === 'permission.requested') {
            const { request } = event;
            const redactedPayload = buildRedactedPermissionRequestedPayload(request, {
              ...(event.runId ? { runId: event.runId } : {}),
              ...(event.timestamp ? { timestamp: event.timestamp } : {}),
            });
            const denyDetail = computeRedactedReadOnlyDenyDetail(request);
            toolMetaById.set(request.requestId, {
              requestId: request.requestId,
              toolName: request.toolName,
              ...(redactedPayload.title ? { toolTitle: redactedPayload.title } : {}),
              ...(redactedPayload.commandSummary
                ? { commandSummary: redactedPayload.commandSummary }
                : {}),
              ...(denyDetail ? { denyDetail } : {}),
            });
            if (this.store.getSession(session.id)) {
              this.store.appendRunEvent(
                run.id,
                'permission.requested',
                redactedPayload as unknown as Record<string, unknown>,
              );
            }
          } else if (event.type === 'permission.resolved' && event.decision.outcome === 'deny') {
            const meta = toolMetaById.get(event.requestId);
            const reason = event.decision.reason;
            const { denyDetail, ...baseMeta } = meta ?? { requestId: event.requestId };
            const effectiveDenyDetail = isReadOnlyGateDenialReason(reason) ? denyDetail : undefined;
            deniedPermissions.push({
              ...baseMeta,
              ...(effectiveDenyDetail ? { denyDetail: effectiveDenyDetail } : {}),
              ...(reason ? { reason } : {}),
            });
            deniedToolCallIds.add(event.requestId);
            if (!isExemptPermissionDenialReason(reason)) {
              const code = classifyPermissionDenialCode(reason);
              const target =
                baseMeta.commandSummary || baseMeta.toolTitle || baseMeta.toolName || 'tool';
              this.issueLog?.recordRuntimeError({
                level: 'warn',
                source: 'permission',
                code,
                message: `Permission denied for '${target}' (${reason ?? 'denied'})${effectiveDenyDetail ? `: ${effectiveDenyDetail}` : ''}`,
                domainSlug: domain.slug,
                sessionId: session.id,
                ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
                ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
                ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                agentRef: resolved.agentRef,
                ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
                dedupeKey: `perm:${session.id}:${event.requestId}:${code}`,
                metadata: {
                  runId: run.id,
                  requestId: event.requestId,
                  ...(baseMeta.toolName ? { toolName: baseMeta.toolName } : {}),
                  ...(baseMeta.toolTitle ? { toolTitle: baseMeta.toolTitle } : {}),
                  ...(baseMeta.commandSummary ? { command: baseMeta.commandSummary } : {}),
                  ...(reason ? { reason } : {}),
                  ...(effectiveDenyDetail ? { denyDetail: effectiveDenyDetail } : {}),
                  permissionMode: effectivePermissionMode,
                  agentMode: effectiveAgentMode,
                },
              });
            }
          } else if (event.type === 'run.failed' && !options.signal?.aborted) {
            const evPayload = event as unknown as { readonly error?: unknown; readonly message?: unknown };
            const rawErr =
              (typeof evPayload.error === 'string' && evPayload.error.trim()) ||
              (evPayload.error instanceof Error && evPayload.error.message.trim()) ||
              (typeof evPayload.message === 'string' && evPayload.message.trim()) ||
              'Agent run failed';
            loggedRunFailure = true;
            this.issueLog?.recordRuntimeError({
              level: 'error',
              source: 'chat',
              code: 'RUN_FAILED',
              message: rawErr,
              domainSlug: domain.slug,
              sessionId: session.id,
              ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
              ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
              ...(options.taskKey ? { taskKey: options.taskKey } : {}),
              agentRef: resolved.agentRef,
              ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
              dedupeKey: `run_fail:${run.id}`,
              metadata: {
                runId: run.id,
                toolCallCount: toolStartedCount,
                toolCompletedCount,
              },
            });
          }

          if (
            event.type === 'tool.started' ||
            event.type === 'tool.completed' ||
            event.type === 'permission.resolved' ||
            event.type === 'run.failed'
          ) {
            if (this.store.getSession(session.id)) {
              this.store.appendRunEvent(
                run.id,
                event.type,
                sanitizeRunEventPayload(event.type, event as unknown as Record<string, unknown>),
              );
            }
          }
          if (options.onEvent) {
            await options.onEvent(event);
          }
        },
        ...(wrappedOnAskPermission ? { onAskPermission: wrappedOnAskPermission } : {}),
      });

      if (!this.store.getSession(session.id)) {
        throw new Error(`Session '${session.id}' was deleted while running.`);
      }

      if (resolved.binding.harnessKind === 'acp') {
        this.lastAppliedOutputModeBySession.set(session.id, effectiveOutputMode);
        this.lastAppliedPhaseGateBySession.set(session.id, resolveLivePhaseGate());
        if (effectiveAgentMode === 'work_session') {
          this.lastAppliedShapeFirstTurnBySession.set(session.id, currentShapeFirstTurn);
        }
        if (resolved.binding.acpAgentId && response.acpModels) {
          this.agents.recordLiveAcpModels(resolved.binding.acpAgentId, response.acpModels);
        }
      }

      const resolvedFreshAcpId = response.remoteAcpSessionId ?? pendingFreshAcpSessionId;
      if (options.startFreshAcpSession) {
        if (response.result.stopReason !== 'error' && resolvedFreshAcpId) {
          liveAcpSessionId = resolvedFreshAcpId;
          this.store.updateSession(session.id, { acpSessionId: resolvedFreshAcpId });
          this.lastAppliedOutputModeBySession.delete(session.id);
          this.lastAppliedPhaseGateBySession.delete(session.id);
          this.lastAppliedShapeFirstTurnBySession.delete(session.id);
        }
      } else if (response.remoteAcpSessionId && response.remoteAcpSessionId !== liveAcpSessionId) {
        liveAcpSessionId = response.remoteAcpSessionId;
        this.store.updateSession(session.id, { acpSessionId: response.remoteAcpSessionId });
      }

      const trimmedReplyText = response.result.text.trim();
      const suppressEmptyReplyPersist =
        Boolean(options.skipEmptyAssistantMessagePersist) &&
        trimmedReplyText.length === 0 &&
        deniedPermissions.length > 0;

      const finalUsage =
        mergeLiveHarnessUsage(latestStreamUsage, response.result.usage) ?? response.result.usage;

      const reply: StoredMessage = suppressEmptyReplyPersist
        ? {
            id: `ephemeral_${run.id}`,
            sessionId: session.id,
            role: 'assistant',
            content: '',
            ...(response.result.thinking ? { thinking: response.result.thinking } : {}),
            usage: finalUsage,
            createdAt: new Date().toISOString(),
          }
        : this.store.appendMessage({
            sessionId: session.id,
            role: 'assistant',
            content: response.result.text,
            ...(response.result.thinking ? { thinking: response.result.thinking } : {}),
            usage: finalUsage,
          });

      const finalStatus =
        response.result.stopReason === 'cancelled'
          ? 'cancelled'
          : response.result.stopReason === 'error'
            ? 'failed'
            : 'completed';
      this.store.finishRun(run.id, {
        status: finalStatus,
        usage: finalUsage,
      });

      if (finalStatus === 'failed' && !loggedRunFailure && !options.signal?.aborted) {
        this.issueLog?.recordRuntimeError({
          level: 'error',
          source: 'chat',
          code: 'RUN_FAILED',
          message: `Agent run finished with stopReason='error'`,
          domainSlug: domain.slug,
          sessionId: session.id,
          ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
          ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
          ...(options.taskKey ? { taskKey: options.taskKey } : {}),
          agentRef: resolved.agentRef,
          ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
          dedupeKey: `run_fail:${run.id}`,
          metadata: {
            runId: run.id,
            stopReason: response.result.stopReason,
            toolCallCount: toolStartedCount,
            toolCompletedCount,
          },
        });
      }

      const postWarnings = [...preWarnings, ...response.warnings];
      if (trimmedReplyText.length === 0 && deniedPermissions.length > 0) {
        const deniedDesc = deniedPermissions
          .map((d) => `${d.toolName ?? 'tool'}${d.reason ? ` (${d.reason})` : ''}`)
          .slice(0, 3)
          .join(', ');
        postWarnings.push(`${EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX} ${deniedDesc}`);
      }

      const effectiveModel = resolved.binding.model ?? response.acpModels?.currentModelId;

      return {
        session: this.getSession(session.id),
        reply,
        ...(persistedUserMessageId ? { userMessageId: persistedUserMessageId } : {}),
        runId: run.id,
        agentRef: resolved.agentRef,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        usage: finalUsage,
        warnings: postWarnings,
        activatedSkills,
        ...(deniedPermissions.length > 0 ? { deniedPermissions } : {}),
        toolCallCount: toolStartedCount,
        stopReason: response.result.stopReason,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        ...(options.startFreshAcpSession &&
        response.result.stopReason !== 'error' &&
        resolvedFreshAcpId
          ? { newAcpSessionId: resolvedFreshAcpId }
          : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isAborted = Boolean(options.signal?.aborted);
      if (this.store.getSession(session.id)) {
        const errAcpSessionId =
          !options.startFreshAcpSession &&
          err &&
          typeof err === 'object' &&
          'details' in err &&
          err.details &&
          typeof err.details === 'object' &&
          typeof (err.details as Record<string, unknown>)['acpSessionId'] === 'string'
            ? String((err.details as Record<string, unknown>)['acpSessionId']).trim()
            : undefined;
        if (errAcpSessionId && errAcpSessionId !== liveAcpSessionId) {
          liveAcpSessionId = errAcpSessionId;
          this.store.updateSession(session.id, { acpSessionId: errAcpSessionId });
        }

        if (!(isAborted && options.suppressAbortPartialPersist)) {
          const progressBits: string[] = [];
          if (toolStartedCount > 0) {
            const runningTail = [...activeTools.values()].slice(-2);
            const recentTail = recentToolLabels.slice(-3);
            progressBits.push(
              `已执行 ${toolStartedCount} 次工具（完成 ${toolCompletedCount} 次${runningTail.length > 0 ? `，中断时运行中：${runningTail.join(' / ')}` : recentTail.length > 0 ? `，最近：${recentTail.join(' → ')}` : ''}）`,
            );
          }
          const trimmedPartial = streamedText.trim();
          const progressSummary = progressBits.length > 0 ? progressBits.join('；') : undefined;

          if (toolStartedCount > 0 || trimmedPartial.length > 0) {
            const header = isAborted
              ? '[中断前进度 · 本轮已取消]'
              : `[中断前进度 · 本轮异常中止：${message}]`;
            const noteParts = [
              header,
              ...(progressSummary ? [progressSummary] : []),
              ...(trimmedPartial
                ? [trimmedPartial.length > 1500 ? `${trimmedPartial.slice(0, 1500)}…` : trimmedPartial]
                : []),
            ];
            this.store.appendMessage({
              sessionId: session.id,
              role: 'assistant',
              content: noteParts.join('\n\n'),
              ...(streamedThinking.trim()
                ? { thinking: streamedThinking.trim().slice(-2000) }
                : {}),
              ...(latestStreamUsage ? { usage: latestStreamUsage } : {}),
            });
          }
        }

        this.store.finishRun(run.id, {
          status: isAborted ? 'cancelled' : 'failed',
          ...(latestStreamUsage ? { usage: latestStreamUsage } : {}),
          error: message,
        });
        this.store.appendRunEvent(
          run.id,
          'run.error',
          sanitizeRunEventPayload('run.error', { message }),
        );
      }
      if (!isAborted) {
        if (loggedRunFailure) {
          this.issueLog?.markErrorRecorded(err);
        } else {
          this.issueLog?.recordRuntimeError({
            source: 'chat',
            error: err,
            message,
            domainSlug: domain.slug,
            sessionId: session.id,
            ...(resolvedWorkSessionId ? { workSessionId: resolvedWorkSessionId } : {}),
            ...(resolvedSessionCode ? { workSessionCode: resolvedSessionCode } : {}),
            ...(options.taskKey ? { taskKey: options.taskKey } : {}),
            agentRef: resolved.agentRef,
            ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
            metadata: {
              runId: run.id,
              toolCallCount: toolStartedCount,
              toolCompletedCount,
            },
          });
        }
      }
      throw err;
    } finally {
      unregisterTurnHooks?.();
    }
  }

  /**
   * Builds a compact transcript summary from a Main session for promoting into a WorkSession.
   */
  buildPromotionGoalSummary(sessionId: string): string {
    const messages = this.store.listMessages(sessionId);
    if (messages.length === 0) return '';
    return messages
      .slice(-10)
      .map((m) => `[${m.role}] ${m.content.trim()}`)
      .join('\n\n');
  }
}
