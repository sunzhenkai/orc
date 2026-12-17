import type { HarnessEvent, HarnessMessage, HarnessUsage } from 'harnix';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type {
  AgentBinding,
  Domain,
  PermissionMode,
  ReasoningEffort,
  Session,
  StoredMessage,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { DomainService } from './domain-service.js';

export interface SendMessageOptions {
  readonly sessionId: string;
  readonly input: string;
  readonly overrideBinding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly systemPromptOverride?: string;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface SessionUsageSummary {
  readonly messageCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  readonly toolCalls: number;
}

export interface SendMessageResult {
  readonly session: Session;
  readonly reply: StoredMessage;
  readonly runId: string;
  readonly agentRef: string;
  readonly model?: string;
  readonly usage: HarnessUsage;
  readonly warnings: readonly string[];
}

export function storedMessagesToHistory(messages: readonly StoredMessage[]): HarnessMessage[] {
  const history: HarnessMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      history.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      history.push({
        role: 'assistant',
        content: m.content,
        ...(m.thinking ? { thinking: m.thinking } : {}),
      });
    } else if (m.role === 'system') {
      history.push({ role: 'system', content: m.content });
    }
  }
  return history;
}

export class ChatService {
  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
  ) {}

  createChatSession(options?: {
    readonly domainSlug?: string;
    readonly title?: string;
    readonly binding?: AgentBinding;
    readonly cwd?: string;
  }): Session {
    const domain = this.domains.resolve(options?.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options?.cwd);
    return this.store.createSession({
      domainId: domain.id,
      kind: 'chat',
      title: options?.title?.trim() || 'New Chat',
      ...(options?.binding ? { binding: options.binding } : {}),
      cwd,
    });
  }

  getOrCreateLatestChatSession(domain: Domain, cwd?: string): Session {
    const existing = this.store.listSessions(domain.id, 'chat')[0];
    if (existing) return existing;
    return this.createChatSession({
      domainSlug: domain.slug,
      ...(cwd ? { cwd } : {}),
    });
  }

  listChatSessions(domainSlug?: string): Session[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listSessions(domain.id, 'chat');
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
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let turns = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (!msg.usage) continue;
      inputTokens += msg.usage.inputTokens ?? 0;
      outputTokens += msg.usage.outputTokens ?? 0;
      totalTokens +=
        msg.usage.totalTokens ?? (msg.usage.inputTokens ?? 0) + (msg.usage.outputTokens ?? 0);
      turns += msg.usage.turns ?? 0;
      toolCalls += msg.usage.toolCalls ?? 0;
    }
    return {
      messageCount: messages.length,
      inputTokens,
      outputTokens,
      totalTokens,
      turns,
      toolCalls,
    };
  }

  async sendMessage(options: SendMessageOptions): Promise<SendMessageResult> {
    const session = this.getSession(options.sessionId);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const resolved = this.agents.resolveBinding({
      domain,
      ...(session.binding ? { sessionBinding: session.binding } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.permissionMode ? { permissionModeOverride: options.permissionMode } : {}),
    });

    const priorMessages = this.store.listMessages(session.id);
    const history = storedMessagesToHistory(priorMessages);

    // Auto-title fresh chat sessions from the first user prompt
    if (session.kind === 'chat' && priorMessages.length === 0 && session.title === 'New Chat') {
      const compact = options.input.replace(/\s+/gu, ' ').trim().slice(0, 60);
      if (compact) {
        this.store.updateSession(session.id, { title: compact });
      }
    }

    this.store.appendMessage({
      sessionId: session.id,
      role: 'user',
      content: options.input,
    });

    const run = this.store.createRun({
      sessionId: session.id,
      ...(session.taskId ? { taskId: session.taskId } : {}),
      ...(session.subtaskId ? { subtaskId: session.subtaskId } : {}),
      harnessKind: resolved.binding.harnessKind,
      agentRef: resolved.agentRef,
      ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
    });

    const systemPromptParts = [
      domain.systemPrompt,
      options.systemPromptOverride,
    ].filter((s): s is string => Boolean(s && s.trim()));
    const systemPrompt =
      systemPromptParts.length > 0 ? systemPromptParts.join('\n\n') : undefined;

    try {
      const response = await this.bridge.execute({
        sessionId: session.id,
        ...(session.acpSessionId ? { acpSessionId: session.acpSessionId } : {}),
        cwd: session.cwd,
        input: options.input,
        ...(systemPrompt ? { systemPrompt } : {}),
        history,
        binding: resolved.binding,
        settings: resolved.settings,
        ...(resolved.provider ? { provider: resolved.provider } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        onEvent: async (event) => {
          if (
            event.type === 'tool.started' ||
            event.type === 'tool.completed' ||
            event.type === 'permission.resolved' ||
            event.type === 'run.failed'
          ) {
            this.store.appendRunEvent(run.id, event.type, event as unknown as Record<string, unknown>);
          }
          if (options.onEvent) {
            await options.onEvent(event);
          }
        },
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      });

      if (response.remoteAcpSessionId && response.remoteAcpSessionId !== session.acpSessionId) {
        this.store.updateSession(session.id, { acpSessionId: response.remoteAcpSessionId });
      }

      const reply = this.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: response.result.text,
        ...(response.result.thinking ? { thinking: response.result.thinking } : {}),
        usage: response.result.usage,
      });

      const finalStatus =
        response.result.stopReason === 'cancelled'
          ? 'cancelled'
          : response.result.stopReason === 'error'
            ? 'failed'
            : 'completed';
      this.store.finishRun(run.id, {
        status: finalStatus,
        usage: response.result.usage,
      });

      return {
        session: this.getSession(session.id),
        reply,
        runId: run.id,
        agentRef: resolved.agentRef,
        ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
        usage: response.result.usage,
        warnings: response.warnings,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.finishRun(run.id, { status: 'failed', error: message });
      this.store.appendRunEvent(run.id, 'run.error', { message });
      throw err;
    }
  }

  /**
   * Builds a compact transcript summary from a chat session for /promote into a structured task.
   */
  buildPromotionProblemSummary(sessionId: string): string {
    const messages = this.store.listMessages(sessionId);
    if (messages.length === 0) return '';
    return messages
      .slice(-10)
      .map((m) => `[${m.role}] ${m.content.trim()}`)
      .join('\n\n');
  }
}
