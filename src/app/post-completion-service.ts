import fs from 'node:fs';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  buildPostCompletionPrompt,
  DEFAULT_POST_COMPLETION_CONFIG,
  formatPostCompletionActionsCommand,
  formatPostCompletionActionsId,
  formatPostCompletionActionsLabelZh,
  normalizePostCompletionActions,
  normalizePostCompletionConfig,
  type PostCompletionActionKind,
  type PostCompletionConfig,
  type PostCompletionConfigPatch,
  type PostCompletionHookConfig,
} from '../domain/post-completion.js';
import type {
  AgentBinding,
  OutputMode,
  PermissionMode,
  ReasoningEffort,
  WorkSession,
} from '../domain/types.js';
import type { OrcProcessControlPort } from '../plugins/types.js';
import type { DomainService } from './domain-service.js';
import type { KnowledgeService } from './knowledge-service.js';
import type { SessionHandoffService } from './session-handoff-service.js';
import type {
  SessionMcpBridgePayload,
  WorkSessionHandle,
  WorkSessionRunner,
} from './work-session-runner.js';
import type { WorkSessionService } from './work-session-service.js';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';

const POST_COMPLETION_CONFIG_KEY = 'post_completion_config';

export interface DispatchPostCompletionOptions {
  readonly sessionRef: string;
  readonly action?: PostCompletionActionKind;
  readonly actions?: readonly PostCompletionActionKind[];
  readonly domainSlug?: string;
  readonly userNote?: string;
  readonly originSessionId?: string;
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly processControl?: OrcProcessControlPort;
  readonly buildMcpBridge?: (session: WorkSession) => SessionMcpBridgePayload | undefined;
  readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  readonly emitHandoff?: boolean;
}

export class PostCompletionService {
  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly workSessions: WorkSessionService,
    private readonly workSessionRunner: WorkSessionRunner,
    private readonly handoffs: SessionHandoffService,
    private readonly knowledge: KnowledgeService,
  ) {}

  getConfig(): PostCompletionConfig {
    const raw = this.store.getSetting<unknown>(POST_COMPLETION_CONFIG_KEY);
    return normalizePostCompletionConfig(raw ?? DEFAULT_POST_COMPLETION_CONFIG);
  }

  updateConfig(patch: PostCompletionConfigPatch): PostCompletionConfig {
    const current = this.getConfig();
    const nextHooks: Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>> = {
      ...current.hooks,
    };

    if (patch.hook) {
      const existing = nextHooks[patch.hook.action];
      const nextSkill =
        patch.hook.skillName === null
          ? undefined
          : patch.hook.skillName !== undefined
            ? patch.hook.skillName.trim().replace(/^\/+/u, '') || undefined
            : existing?.skillName;
      const nextExtra =
        patch.hook.extraInstructions === null
          ? undefined
          : patch.hook.extraInstructions !== undefined
            ? patch.hook.extraInstructions.trim() || undefined
            : existing?.extraInstructions;

      if (!nextSkill && !nextExtra) {
        delete nextHooks[patch.hook.action];
      } else {
        nextHooks[patch.hook.action] = {
          ...(nextSkill ? { skillName: nextSkill } : {}),
          ...(nextExtra ? { extraInstructions: nextExtra } : {}),
        };
      }
    }

    const next: PostCompletionConfig = normalizePostCompletionConfig({
      showDoneQuickActions:
        typeof patch.showDoneQuickActions === 'boolean'
          ? patch.showDoneQuickActions
          : current.showDoneQuickActions,
      hooks: nextHooks,
    });
    this.store.setSetting(POST_COMPLETION_CONFIG_KEY, next);
    return next;
  }

  resolveEffectiveCwd(ws: WorkSession): string {
    if (ws.cwd && fs.existsSync(ws.cwd)) {
      return ws.cwd;
    }
    const domain = this.store.getDomainById(ws.domainId);
    if (domain?.defaultCwd && fs.existsSync(domain.defaultCwd)) {
      return domain.defaultCwd;
    }
    return process.cwd();
  }

  buildPromptForSession(
    ws: WorkSession,
    actionOrActions: PostCompletionActionKind | readonly PostCompletionActionKind[],
    options?: { readonly userNote?: string },
  ): {
    readonly prompt: string;
    readonly displayInput: string;
    readonly effectiveCwd: string;
    readonly actions: readonly PostCompletionActionKind[];
    readonly command: string;
    readonly actionId: string;
    readonly labelZh: string;
  } {
    const actions = normalizePostCompletionActions(actionOrActions);
    const domain = this.store.getDomainById(ws.domainId) ?? this.domains.getActive();
    const effectiveCwd = this.resolveEffectiveCwd(ws);
    const config = this.getConfig();
    const knowledgeSources = this.knowledge.listSources({ domainSlug: domain.slug });
    const existingWrapup = this.store.getSessionWrapup(ws.id);

    const worktreeSummary = ws.worktree
      ? `${ws.worktree.branch} (${ws.worktree.status}, path=${ws.worktree.worktreePath})`
      : undefined;
    const existingWrapupSummary = existingWrapup
      ? `+${existingWrapup.knowledgeAdded.length} knowledge, ~${existingWrapup.knowledgeCorrected.length} corrections, ${existingWrapup.lessonsLearned.length} lessons, ${existingWrapup.followUps.filter((f) => f.status === 'open').length} open follow-up(s)`
      : undefined;

    const selectedHooks: Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>> = {};
    for (const act of actions) {
      if (config.hooks[act]) {
        selectedHooks[act] = config.hooks[act];
      }
    }

    const prompt = buildPostCompletionPrompt({
      action: actions[0]!,
      actions,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      sessionStatus: ws.status,
      domainSlug: domain.slug,
      cwd: effectiveCwd,
      ...(worktreeSummary ? { worktreeSummary } : {}),
      ...(existingWrapupSummary ? { existingWrapupSummary } : {}),
      knowledgeSources,
      ...(actions.length === 1 && selectedHooks[actions[0]!]
        ? { hook: selectedHooks[actions[0]!] }
        : {}),
      ...(Object.keys(selectedHooks).length > 0 ? { hooks: selectedHooks } : {}),
      ...(options?.userNote?.trim() ? { userNote: options.userNote.trim() } : {}),
    });

    const command = formatPostCompletionActionsCommand(actions);
    const labelZh = formatPostCompletionActionsLabelZh(actions);
    const actionId = formatPostCompletionActionsId(actions);
    const displayInput = options?.userNote?.trim()
      ? `$${command} ${ws.code}: ${options.userNote.trim()}`
      : `$${command} ${ws.code} (${labelZh})`;

    return { prompt, displayInput, effectiveCwd, actions, command, actionId, labelZh };
  }

  dispatch(options: DispatchPostCompletionOptions): {
    readonly handle: WorkSessionHandle;
    readonly action: PostCompletionActionKind;
    readonly actions: readonly PostCompletionActionKind[];
    readonly session: WorkSession;
    readonly displayInput: string;
  } {
    const actions = normalizePostCompletionActions(
      options.actions && options.actions.length > 0
        ? options.actions
        : options.action
          ? [options.action]
          : [],
    );
    const ws = this.workSessions.resolveWorkSessionOrThrow(options.sessionRef, {
      ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
      archived: 'all',
    });

    const built = this.buildPromptForSession(ws, actions, {
      ...(options.userNote ? { userNote: options.userNote } : {}),
    });

    // If the worktree directory was already cleaned up and ws.cwd no longer exists on disk,
    // update ws.cwd to the resolved base repo cwd before starting the follow-up turn.
    if (built.effectiveCwd !== ws.cwd) {
      this.store.updateWorkSession(ws.id, { cwd: built.effectiveCwd });
    }

    const note = options.userNote?.trim();
    this.handoffs.dismissForSession(ws.id, {
      kind: 'post_completion',
      label: built.labelZh,
      ...(note ? { detail: note } : {}),
    });

    const handle = this.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: built.effectiveCwd,
      input: built.prompt,
      displayInput: built.displayInput,
      autoCreated: false,
      ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options.processControl ? { processControl: options.processControl } : {}),
      ...(options.buildMcpBridge ? { buildMcpBridge: options.buildMcpBridge } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      ...(options.emitHandoff !== undefined ? { emitHandoff: options.emitHandoff } : {}),
    });

    return {
      handle,
      action: actions[0]!,
      actions,
      session: handle.session,
      displayInput: built.displayInput,
    };
  }

  getSanitizedConfigSnapshot(): Record<string, unknown> {
    const cfg = this.getConfig();
    return {
      showDoneQuickActions: cfg.showDoneQuickActions,
      hooks: cfg.hooks,
    };
  }
}
