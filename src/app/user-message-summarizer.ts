import crypto from 'node:crypto';
import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { isSingleBindingRoleId, type RoleId } from '../domain/roles.js';
import type { AgentBinding, ReasoningEffort, UiPreferences } from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { DomainService } from './domain-service.js';
import type { PromptService } from './prompt-service.js';
import type { RoleService } from './role-service.js';
import { isAutoSummaryDisplayInput } from './session-handoff-service.js';

export const ORC_USER_MESSAGE_SUMMARIZER_MARKER = '[orc:user-message-summarizer]';

const SUMMARY_CACHE_SETTING_KEY = 'main_user_message_summaries';
const UI_PREFERENCES_KEY = 'ui_preferences';
const MAX_CACHED_SUMMARIES = 200;
const DEFAULT_SUMMARY_TIMEOUT_MS = 15_000;
const MAX_SUMMARY_CHARS = 180;
const MAX_INPUT_CHARS_FOR_LLM = 6000;
const HEAD_CLIP_CHARS = 2400;
const TAIL_CLIP_CHARS = 3200;

export interface UserMessageSummarizerOptions {
  readonly timeoutMs?: number;
  readonly roles?: RoleService;
  readonly prompts?: PromptService;
}

export interface SummarizeUserMessageInput {
  readonly text: string;
  readonly domainId: string;
  readonly cwd: string;
  readonly sessionBinding?: AgentBinding;
  readonly workSessionCode?: string;
  readonly signal?: AbortSignal;
}

export interface UserMessageSummaryResult {
  readonly summary: string;
  readonly source: 'llm' | 'cache' | 'heuristic';
}

/**
 * Decides whether a user message displayed in the Main session feed is long/multi-line enough
 * to collapse and summarize with an agent instead of printing verbatim.
 */
export function shouldSummarizeMainUserMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || isAutoSummaryDisplayInput(trimmed)) return false;
  const lines = trimmed.split(/\r?\n/u);
  if (lines.length >= 4) return true;
  if (lines.length >= 3 && trimmed.length > 100) return true;
  return trimmed.length > 160;
}

/**
 * Deterministic single-line preview used while the agent summary is running or as a fallback
 * when no agent/provider is available or summarization fails.
 */
export function buildFallbackUserMessageSummary(text: string, maxLen = 96): string {
  const withoutFences = text.replace(/```[\s\S]*?```/gu, ' [代码] ');
  const cleanedLines = withoutFences
    .split(/\r?\n/u)
    .map((line) => line.replace(/[┃│]+/gu, ' ').replace(/^\s*>+ ?/gu, '').trim())
    .filter(Boolean);
  const joined = (cleanedLines.length > 0 ? cleanedLines.join(' ') : text)
    .replace(/\s+/gu, ' ')
    .trim();
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function normalizeSummaryText(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  text = text.replace(/^```(?:json|text|markdown)?\s*/iu, '').replace(/\s*```$/u, '').trim();
  text = text.replace(/^(?:摘要|总结|简短总结|Summary)\s*[:：]\s*/iu, '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('“') && text.endsWith('”'))
  ) {
    text = text.slice(1, -1).trim();
  }
  const lines = text
    .split(/\r?\n/u)
    .map((l) => l.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .slice(0, 2);
  const compact = lines.join('\n').trim();
  if (!compact) return null;
  if (compact.length <= MAX_SUMMARY_CHARS) return compact;
  return `${compact.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

export function parseUserMessageSummaryResponse(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();

  const tryJson = (candidate: string): string | null => {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && typeof parsed['summary'] === 'string') {
        return normalizeSummaryText(parsed['summary']);
      }
      return null;
    } catch {
      return null;
    }
  };

  if (unfenced.startsWith('{')) {
    const direct = tryJson(unfenced);
    if (direct) return direct;
  }
  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryJson(unfenced.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  // Avoid treating malformed JSON fragments as a user-facing summary
  if (unfenced.startsWith('{') && unfenced.includes('"summary"')) {
    return null;
  }

  return normalizeSummaryText(unfenced);
}

function buildClippedLlmInput(text: string, workSessionCode?: string): string {
  const trimmed = text.trim();
  let body = trimmed;
  if (trimmed.length > MAX_INPUT_CHARS_FOR_LLM) {
    const omitted = trimmed.length - HEAD_CLIP_CHARS - TAIL_CLIP_CHARS;
    body = `${trimmed.slice(0, HEAD_CLIP_CHARS)}\n\n…[省略中间 ${omitted} 字]…\n\n${trimmed.slice(-TAIL_CLIP_CHARS)}`;
  }
  const lineCount = trimmed.split(/\r?\n/u).length;
  const header = workSessionCode
    ? `目标会话：${workSessionCode} | 原文长度：${lineCount} 行 · ${trimmed.length} 字`
    : `原文长度：${lineCount} 行 · ${trimmed.length} 字`;
  return `${header}\n\n用户发送的原始消息：\n${body}`;
}

function hashMessageText(text: string): string {
  return crypto.createHash('sha256').update(text.trim()).digest('hex').slice(0, 16);
}

/**
 * Lightweight, non-blocking agent summarizer for long user messages sent in the Main session.
 * Full message text is always preserved in the session transcript and any dispatched WorkSession;
 * Main feed displays the concise summary instead of flooding the viewport.
 */
export class UserMessageSummarizer {
  private readonly timeoutMs: number;
  private roles: RoleService | undefined;
  private readonly prompts: PromptService | undefined;
  private readonly cache = new Map<string, string>();
  private cacheLoaded = false;
  private readonly inFlight = new Map<string, Promise<UserMessageSummaryResult>>();
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    options: UserMessageSummarizerOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS;
    this.roles = options.roles;
    this.prompts = options.prompts;
  }

  setRoleService(roles: RoleService): void {
    this.roles = roles;
  }

  private ensureCacheLoaded(): void {
    if (this.cacheLoaded || this.closed) return;
    this.cacheLoaded = true;
    try {
      const saved = this.store.getSetting<Record<string, unknown>>(SUMMARY_CACHE_SETTING_KEY);
      if (!saved || typeof saved !== 'object') return;
      for (const [k, v] of Object.entries(saved)) {
        if (typeof v === 'string' && v.trim()) {
          this.cache.set(k, v.trim());
        }
      }
    } catch {
      // Ignore storage errors if store is already closed or unavailable
    }
  }

  private saveCacheEntry(key: string, summary: string): void {
    this.ensureCacheLoaded();
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, summary);
    while (this.cache.size > MAX_CACHED_SUMMARIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    if (this.closed) return;
    try {
      this.store.setSetting(SUMMARY_CACHE_SETTING_KEY, Object.fromEntries(this.cache.entries()));
    } catch {
      // Best-effort persistence
    }
  }

  getCachedSummary(text: string): string | undefined {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    this.ensureCacheLoaded();
    return this.cache.get(hashMessageText(trimmed));
  }

  async summarize(input: SummarizeUserMessageInput): Promise<UserMessageSummaryResult> {
    const trimmed = input.text.trim();
    const fallback = buildFallbackUserMessageSummary(trimmed);
    if (!trimmed || this.closed) {
      return { summary: fallback, source: 'heuristic' };
    }

    const key = hashMessageText(trimmed);
    const cached = this.getCachedSummary(trimmed);
    if (cached) {
      return { summary: cached, source: 'cache' };
    }

    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = this.runSummarize(key, trimmed, fallback, input).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async runSummarize(
    key: string,
    trimmed: string,
    fallback: string,
    input: SummarizeUserMessageInput,
  ): Promise<UserMessageSummaryResult> {
    const domain = this.store.getDomainById(input.domainId) ?? this.domains.resolve();

    let resolved: ReturnType<AgentService['resolveBinding']> | undefined;
    let effectiveReasoningEffort: ReasoningEffort = 'low';
    let effectiveRoleId: RoleId = 'decider';
    if (this.roles) {
      try {
        const scenarioExec = this.roles.resolveScenarioExecution('user_message_summary', {
          domain,
          callerPermissionMode: 'readonly',
          callerReasoningEffort: 'low',
          ...(input.sessionBinding ? { sessionBinding: input.sessionBinding } : {}),
        });
        if (scenarioExec.roleId !== 'council') {
          effectiveRoleId = scenarioExec.roleId;
        }
        if (!scenarioExec.inherited) {
          resolved = scenarioExec;
          effectiveReasoningEffort = scenarioExec.effectiveReasoningEffort;
        }
      } catch {
        // Fall through to legacy activeProvider -> main -> sessionBinding -> domain fallback.
      }
    }

    if (!resolved) {
      const activeProvider = this.agents.getActiveProvider();
      try {
        if (activeProvider && activeProvider.enabled) {
          resolved = this.agents.resolveBinding({
            domain,
            overrideBinding: {
              harnessKind: 'native',
              providerId: activeProvider.id,
              model: activeProvider.defaultModel,
              permissionMode: 'readonly',
            },
            permissionModeOverride: 'readonly',
          });
        } else {
          const prefs = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
          const preferredBinding = prefs?.mainBinding ?? input.sessionBinding;
          resolved = this.agents.resolveBinding({
            domain,
            ...(preferredBinding ? { sessionBinding: preferredBinding } : {}),
            permissionModeOverride: 'readonly',
          });
        }
      } catch {
        return { summary: fallback, source: 'heuristic' };
      }
    }

    const ephemeralSessionId = `user_msg_sum_${key}_${Date.now()}`;
    const baseSystemPrompt = [
      ORC_USER_MESSAGE_SUMMARIZER_MARKER,
      '你是 orc 主会话用户消息的精简摘要器。把用户发送的较长消息压缩为 1-2 句人话摘要，便于主会话清爽展示（完整原文已保留在目标工作会话中）。',
      '严格要求：',
      '1. 只输出一个 JSON 对象：{"summary":"1-2句简短人话总结，不超过120字"}。',
      '2. 优先提炼用户的真实诉求、具体修改点、核心问题或执行目标；**忽略粘贴的终端截图/引文框线（如 ┃）、大段日志、重复输出和无关上下文**，尤其注意引文末尾的用户实际指令。',
      '3. 与用户语言保持一致（默认简体中文），保留关键对象名（项目、文件、命令、会话编号、核心要点）。',
      '4. 禁止客套话、禁止“用户想/这条消息要求”等转述前缀、禁止照抄整段引文、禁止编造原文没有的内容。',
    ].join('\n');

    const legacyRoleOverride =
      this.roles && isSingleBindingRoleId(effectiveRoleId)
        ? this.roles.getConfig().roles[effectiveRoleId]?.systemPromptOverride?.trim()
        : undefined;
    const systemPrompt = this.prompts
      ? (() => {
          const afterRole = this.prompts.resolvePrompt({
            target: `role:${effectiveRoleId}`,
            domain,
            basePrompt: baseSystemPrompt,
            heading: '## Custom Role Guidance',
            ...(legacyRoleOverride ? { legacyRoleOverride } : {}),
          });
          const afterScenario = this.prompts.resolvePrompt({
            target: 'scenario:user_message_summary',
            domain,
            basePrompt: afterRole.prompt,
          });
          const usedReplace =
            afterRole.globalOverride?.mode === 'replace' ||
            afterRole.domainOverride?.mode === 'replace' ||
            afterScenario.globalOverride?.mode === 'replace' ||
            afterScenario.domainOverride?.mode === 'replace';
          if (!usedReplace) return afterScenario.prompt;
          const safetyTail = [
            ORC_USER_MESSAGE_SUMMARIZER_MARKER,
            'Strict read-only & JSON contract: 只输出一个 JSON 对象：{"summary":"1-2句简短人话总结，不超过120字"}。',
          ].join('\n');
          return `${afterScenario.prompt}\n\n${safetyTail}`;
        })()
      : legacyRoleOverride
        ? `${baseSystemPrompt}\n\n## Custom Role Guidance\n${legacyRoleOverride}`
        : baseSystemPrompt;

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), Math.max(200, this.timeoutMs));
    timer.unref?.();
    const onParentAbort = () => controller.abort();
    input.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const response = await this.bridge.execute({
        sessionId: ephemeralSessionId,
        cwd: input.cwd,
        input: buildClippedLlmInput(trimmed, input.workSessionCode),
        systemPrompt,
        history: [],
        binding: {
          ...resolved.binding,
          permissionMode: 'readonly',
        },
        settings: resolved.settings,
        ...(resolved.provider ? { provider: resolved.provider } : {}),
        reasoningEffort: effectiveReasoningEffort,
        signal: controller.signal,
      });

      const parsed = parseUserMessageSummaryResponse(response.result.text);
      if (parsed) {
        this.saveCacheEntry(key, parsed);
        return { summary: parsed, source: 'llm' };
      }
      return { summary: fallback, source: 'heuristic' };
    } catch {
      return { summary: fallback, source: 'heuristic' };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onParentAbort);
      this.activeControllers.delete(controller);
      if (resolved.binding.harnessKind === 'acp') {
        await this.bridge.closeSession(ephemeralSessionId).catch(() => {});
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const ac of this.activeControllers) {
      ac.abort();
    }
    this.activeControllers.clear();
  }
}
