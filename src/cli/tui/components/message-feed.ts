import { AsyncLocalStorage } from 'node:async_hooks';
import { extractCollapsedToolErrorLine } from '../../../domain/tool-error-summary.js';
import {
  Markdown,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@mariozechner/pi-tui';
import type { HarnessPlanEntry } from 'harnix';
import type {
  WorkSessionLiveStream,
  WorkSessionLiveView,
  WorkSessionStreamNote,
} from '../../../app/work-session-runner.js';
import { isAutoSummaryDisplayInput } from '../../../app/session-handoff-service.js';
import {
  buildFallbackUserMessageSummary,
  shouldSummarizeMainUserMessage,
} from '../../../app/user-message-summarizer.js';
import {
  formatTokenUsageCompact,
  normalizeUsageRecord,
  type StoredMessage,
  type StoredUsage,
} from '../../../domain/types.js';
import {
  buildMarkdownTheme,
  fitWidth,
  formatDurationMs,
  formatHumanToolAction,
  formatTokenCount,
  getTrackStyle,
  humanizeLivenessNote,
  palette,
  renderPanel,
  sanitizeInlineText,
  type TrackMode,
} from '../theme.js';
import { SKILL_INVOKE_PREFIX } from '../../../adapters/workspace/workspace-inspector.js';
import { normalizeMarkdownForTerminal } from '../markdown-utils.js';
import { t } from '../../../i18n/index.js';
import { highlightSkillTokensInPlainText } from './composer-dock.js';

export interface ToolCallItem {
  readonly id: string;
  readonly name: string;
  title?: string;
  input?: unknown;
  status: 'running' | 'ok' | 'error';
  output?: string;
  deniedReason?: string;
  startedAt: number;
  durationMs?: number;
}

export interface AssistantFeedItem {
  readonly kind: 'assistant';
  readonly id: string;
  agentLabel: string;
  thinking: string;
  text: string;
  tools: ToolCallItem[];
  transitionNotes?: readonly WorkSessionStreamNote[] | undefined;
  planEntries: readonly HarnessPlanEntry[];
  warnings: string[];
  livenessNote?: string | undefined;
  suspectedStuck?: boolean | undefined;
  tokens?: number;
  usage?: StoredUsage;
  durationMs?: number;
  status: 'streaming' | 'done' | 'cancelled' | 'error';
  errorMessage?: string;
  /** Optional live stream reference updated in-place by WorkSessionRunner / MainSessionRunner. */
  readonly liveSource?: WorkSessionLiveStream;
}

export type FeedAssistantItem = AssistantFeedItem;

export interface FeedTaskRef {
  readonly code: string;
  readonly title?: string;
}

export interface UserFeedItem {
  readonly kind: 'user';
  readonly id: string;
  readonly text: string;
  /** Concise agent-generated summary shown in Main session instead of full raw text. */
  summary?: string;
  /** True while an async agent summary is still being generated for this Main user message. */
  summarizing?: boolean;
  /** When true, collapse verbose user text in this feed even before feed-wide toggle. */
  readonly compactInFeed?: boolean;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly tasks?: readonly FeedTaskRef[];
  /** True when this bubble logs a cross-task dispatch (e.g. `$ship`/`$task bg` for another task) rather than a turn of the active session. */
  readonly foreignTaskDispatch?: boolean;
  readonly mode: TrackMode;
  readonly createdAt?: string;
}

export interface ShellFeedItem {
  readonly kind: 'shell';
  readonly id: string;
  readonly command: string;
  readonly injected: boolean;
  output: string;
  exitCode?: number;
  durationMs?: number;
  running: boolean;
  truncated?: boolean;
}

export interface NoticeFeedItem {
  readonly kind: 'notice';
  readonly id: string;
  readonly tone: 'info' | 'ok' | 'warn' | 'err' | 'divider';
  readonly title: string;
  readonly body?: string;
  /** Semantic key to coalesce repeated trailing notices (e.g. 'nav:enter-task', 'pref:permission'). */
  readonly dedupKey?: string;
  /** Transient navigation/hint notices pruned when snapshotting a session on switch. */
  readonly transient?: boolean;
}

export interface AddNoticeOptions {
  readonly dedupKey?: string;
  readonly transient?: boolean;
}

export interface LiveStreamAttachmentView {
  readonly userInput: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly taskRefs?: readonly FeedTaskRef[];
  readonly startedAt?: number;
  readonly stream: WorkSessionLiveStream;
}

export type FeedItem = UserFeedItem | AssistantFeedItem | ShellFeedItem | NoticeFeedItem;

const mdTheme = buildMarkdownTheme();

function normalizeFeedTaskRefs(tasks?: readonly FeedTaskRef[]): FeedTaskRef[] {
  if (!tasks || tasks.length === 0) return [];
  const seen = new Set<string>();
  const out: FeedTaskRef[] = [];
  for (const raw of tasks) {
    const code = sanitizeInlineText(raw.code).trim();
    if (!code) continue;
    const key = code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const title = raw.title ? sanitizeInlineText(raw.title).trim() : '';
    out.push(title ? { code, title } : { code });
  }
  return out;
}

function formatUserTaskTag(tasks: readonly FeedTaskRef[] | undefined, width: number): string {
  if (!tasks || tasks.length === 0) return '';
  const maxShown = 3;
  const shown = tasks.slice(0, maxShown);
  const overflow = tasks.length - shown.length;
  const perTitleMaxCols =
    shown.length === 1
      ? Math.max(12, Math.min(48, Math.floor(width * 0.45)))
      : shown.length === 2
        ? Math.max(10, Math.min(24, Math.floor(width * 0.24)))
        : Math.max(8, Math.min(16, Math.floor(width * 0.16)));

  const parts = shown.map((t) => {
    const code = sanitizeInlineText(t.code).trim();
    const rawTitle = t.title ? sanitizeInlineText(t.title).trim() : '';
    const title =
      rawTitle && visibleWidth(rawTitle) > perTitleMaxCols
        ? truncateToWidth(rawTitle, perTitleMaxCols, '…', false)
        : rawTitle;
    if (!title) return palette.bold(palette.task(code));
    return `${palette.bold(palette.task(code))}${palette.subtle(' · ')}${palette.muted(title)}`;
  });
  const overflowSuffix = overflow > 0 ? palette.subtle(` +${overflow}`) : '';
  return ` ${palette.subtle('[')}${parts.join(palette.subtle(', '))}${overflowSuffix}${palette.subtle(']')}`;
}

function formatUserMessageTimestamp(isoDate: string | undefined, now: Date = new Date()): string {
  if (!isoDate) return '';
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return '';
  const year = parsed.getFullYear();
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');
  const hour = String(parsed.getHours()).padStart(2, '0');
  const minute = String(parsed.getMinutes()).padStart(2, '0');
  const second = String(parsed.getSeconds()).padStart(2, '0');
  const sameYear = year === now.getFullYear();
  const sameDay =
    sameYear && parsed.getMonth() === now.getMonth() && parsed.getDate() === now.getDate();
  if (sameDay) return `${hour}:${minute}:${second}`;
  if (sameYear) return `${month}-${day} ${hour}:${minute}`;
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

function isForeignTaskUserItem(item: UserFeedItem): boolean {
  if (item.foreignTaskDispatch) return true;
  if (!item.tasks || item.tasks.length === 0) return false;
  const lower = item.text.toLowerCase();
  return item.tasks.some((ref) => !lower.includes(ref.code.toLowerCase()));
}

function isTransientNavNotice(item: FeedItem): boolean {
  return item.kind === 'notice' && Boolean(item.transient && item.dedupKey?.startsWith('nav:'));
}

function doesPersistedAssistantMatchLiveStream(
  persistedText: string,
  stream: WorkSessionLiveStream,
): boolean {
  if (stream.status === 'streaming') return false;
  const trimmedPersisted = persistedText.trim();
  const trimmedLive = stream.text.trim();
  if (trimmedLive.length > 0 && trimmedPersisted === trimmedLive) {
    return true;
  }
  return (
    (stream.status === 'cancelled' || stream.status === 'error') &&
    trimmedPersisted.startsWith('[中断前进度')
  );
}

function formatCompactJson(value: unknown, maxLen = 120): string {
  if (value === undefined || value === null) return '';
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    const single = raw.replace(/\s+/gu, ' ').trim();
    return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
  } catch {
    return String(value).slice(0, maxLen);
  }
}

function clipPreviewText(raw: unknown, maxLen = 56): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const single = sanitizeInlineText(raw).replace(/\s+/gu, ' ').trim();
  if (!single) return undefined;
  return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

function formatSemanticToolCard(
  tool: ToolCallItem,
): { readonly label: string; readonly preview?: string } | undefined {
  const baseName = tool.name
    .trim()
    .toLowerCase()
    .replace(/^mcp__[^_]+__/u, '')
    .replace(/^[a-z0-9_-]+[:./]/u, '');
  const rec =
    tool.input && typeof tool.input === 'object' && !Array.isArray(tool.input)
      ? (tool.input as Record<string, unknown>)
      : undefined;

  if (baseName === 'orch_consult_role' || baseName === 'orch_delegate_role') {
    const roleId = typeof rec?.['roleId'] === 'string' ? rec['roleId'].trim() : '';
    const bg = rec?.['background'] === true ? ' [bg]' : '';
    const promptPreview = clipPreviewText(rec?.['prompt'], 56);
    if (roleId) {
      return {
        label: `@${roleId}${bg}`,
        ...(promptPreview ? { preview: promptPreview } : {}),
      };
    }
    return {
      label: baseName === 'orch_consult_role' ? '@role · consult' : '@role · delegate',
      ...(promptPreview ? { preview: promptPreview } : {}),
    };
  }

  if (baseName === 'orch_run_council') {
    const preset = typeof rec?.['preset'] === 'string' ? rec['preset'].trim() : '';
    const promptPreview = clipPreviewText(rec?.['prompt'], 56);
    return {
      label: preset ? `@council:${preset}` : '@council',
      ...(promptPreview ? { preview: promptPreview } : {}),
    };
  }

  if (baseName === 'orch_run_review') {
    const agentSpec = typeof rec?.['agentSpec'] === 'string' ? rec['agentSpec'].trim() : '';
    const mode = typeof rec?.['mode'] === 'string' ? rec['mode'].trim() : '';
    return {
      label: agentSpec ? `review (${agentSpec})` : '@reviewer · review',
      ...(mode ? { preview: `mode=${mode}` } : {}),
    };
  }

  if (baseName === 'task_run') {
    const taskRef = typeof rec?.['taskRef'] === 'string' ? rec['taskRef'].trim() : '';
    const taskKeys = Array.isArray(rec?.['taskKeys'])
      ? rec['taskKeys'].filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : [];
    const mode = typeof rec?.['mode'] === 'string' ? rec['mode'].trim() : '';
    const preview = taskRef
      ? taskRef
      : taskKeys.length > 0
        ? `[${taskKeys.join(', ')}]`
        : mode
          ? `mode=${mode}`
          : undefined;
    return {
      label: 'task_run',
      ...(preview ? { preview } : {}),
    };
  }

  if (baseName === 'task_set_tree') {
    const tasks = Array.isArray(rec?.['tasks']) ? rec['tasks'] : undefined;
    return {
      label: 'task_set_tree',
      ...(tasks ? { preview: `${tasks.length} tasks` } : {}),
    };
  }

  if (baseName === 'task_replan') {
    const tasks = Array.isArray(rec?.['tasks']) ? rec['tasks'] : undefined;
    return {
      label: 'task_replan',
      ...(tasks ? { preview: `${tasks.length} remaining tasks` } : {}),
    };
  }

  if (baseName === 'task_assign_worker') {
    const taskRef = typeof rec?.['taskRef'] === 'string' ? rec['taskRef'].trim() : '';
    const spec = typeof rec?.['spec'] === 'string' ? rec['spec'].trim() : '';
    if (taskRef || spec) {
      return {
        label: 'task_assign',
        preview: [taskRef, spec].filter(Boolean).join(' → '),
      };
    }
  }

  if (baseName === 'session_advance_step') {
    const stepId = typeof rec?.['stepId'] === 'string' ? rec['stepId'].trim() : '';
    const status = typeof rec?.['status'] === 'string' ? rec['status'].trim() : 'done';
    if (stepId) {
      return {
        label: 'step',
        preview: `${stepId} → ${status}`,
      };
    }
  }

  return undefined;
}

interface CachedFeedItemRender {
  readonly width: number;
  readonly expandDetails: boolean;
  readonly hideToolLogs: boolean;
  readonly compactLongUserMessages: boolean;
  readonly text: string;
  readonly status?: string;
  readonly thinking?: string;
  readonly toolsLength?: number;
  readonly toolsRunningCount?: number;
  readonly toolsErrorCount?: number;
  readonly activeToolName?: string;
  readonly activeToolTitle?: string;
  readonly transitionNotesLength?: number;
  readonly planLength?: number;
  readonly warningsLength?: number;
  readonly errorMessage?: string;
  readonly tokens?: number;
  readonly usageTotalTokens?: number;
  readonly durationMs?: number;
  readonly summary?: string;
  readonly summarizing?: boolean;
  readonly userMetaSignature?: string;
  readonly livenessNote?: string;
  readonly suspectedStuck?: boolean;
  readonly body?: string;
  readonly output?: string;
  readonly running?: boolean;
  readonly exitCode?: number;
  readonly lines: string[];
}

function computeUserMetaSignature(item: UserFeedItem): string {
  const tasks = item.tasks?.map((t) => `${t.code}\0${t.title ?? ''}`).join('\x1f') ?? '';
  const files = item.attachedFiles?.join('\x1f') ?? '';
  const skills = item.activatedSkills?.join('\x1f') ?? '';
  const createdAt = item.createdAt ?? '';
  return `${tasks}\x1e${files}\x1e${skills}\x1e${createdAt}`;
}

function summarizeAssistantToolsForCache(tools: readonly ToolCallItem[]): {
  readonly length: number;
  readonly runningCount: number;
  readonly errorCount: number;
  readonly activeToolName?: string;
  readonly activeToolTitle?: string;
} {
  let runningCount = 0;
  let errorCount = 0;
  let activeTool: ToolCallItem | undefined;
  for (const tool of tools) {
    if (tool.status === 'running') {
      runningCount += 1;
      activeTool = tool;
    } else if (tool.status === 'error') {
      errorCount += 1;
    }
  }
  return {
    length: tools.length,
    runningCount,
    errorCount,
    ...(activeTool ? { activeToolName: activeTool.name } : {}),
    ...(activeTool?.title !== undefined ? { activeToolTitle: activeTool.title } : {}),
  };
}

export class MessageFeedComponent implements Component {
  private items: FeedItem[] = [];
  private expandDetails = false;
  private hideToolLogs = false;
  private compactLongUserMessages = false;
  private mdCache = new Map<string, { text: string; component: Markdown }>();
  private itemRenderCache = new Map<string, CachedFeedItemRender>();
  private readonly noticeCapture = new AsyncLocalStorage<NoticeFeedItem[]>();
  private seq = 0;

  isCapturingNotices(): boolean {
    return this.noticeCapture.getStore() !== undefined;
  }

  async captureNotices<T>(
    fn: () => Promise<T>,
  ): Promise<{ readonly result: T; readonly notices: readonly NoticeFeedItem[] }> {
    const captured: NoticeFeedItem[] = [];
    const result = await this.noticeCapture.run(captured, fn);
    return { result, notices: captured };
  }

  setExpandDetails(expand: boolean): void {
    if (this.expandDetails !== expand) {
      this.expandDetails = expand;
      this.itemRenderCache.clear();
    }
  }

  getExpandDetails(): boolean {
    return this.expandDetails;
  }

  setHideToolLogs(hide: boolean): void {
    if (this.hideToolLogs !== hide) {
      this.hideToolLogs = hide;
      this.itemRenderCache.clear();
    }
  }

  getHideToolLogs(): boolean {
    return this.hideToolLogs;
  }

  setCompactLongUserMessages(compact: boolean): void {
    if (this.compactLongUserMessages !== compact) {
      this.compactLongUserMessages = compact;
      this.itemRenderCache.clear();
    }
  }

  getCompactLongUserMessages(): boolean {
    return this.compactLongUserMessages;
  }

  clear(): void {
    this.items = [];
    this.mdCache.clear();
    this.itemRenderCache.clear();
  }

  snapshot(options?: { readonly pruneTransient?: boolean }): FeedItem[] {
    if (!options?.pruneTransient) {
      return [...this.items];
    }
    return this.items.filter((item) => !(item.kind === 'notice' && item.transient));
  }

  restore(items: readonly FeedItem[]): void {
    this.items = [...items];
    this.mdCache.clear();
    this.itemRenderCache.clear();
  }

  hasActiveStreamingItem(): boolean {
    return this.items.some(
      (item) =>
        (item.kind === 'assistant' && (item.liveSource ?? item).status === 'streaming') ||
        (item.kind === 'shell' && item.running),
    );
  }

  invalidateStreamingOnly(): void {
    for (const item of this.items) {
      if (
        (item.kind === 'assistant' && (item.liveSource ?? item).status === 'streaming') ||
        (item.kind === 'shell' && item.running)
      ) {
        this.itemRenderCache.delete(item.id);
      }
    }
  }

  getItems(): readonly FeedItem[] {
    return this.items;
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  addUserMessage(
    text: string,
    mode: TrackMode,
    attachedFiles?: readonly string[],
    activatedSkills?: readonly string[],
    tasks?: readonly FeedTaskRef[],
    options?: {
      readonly foreignTaskDispatch?: boolean;
      readonly compactInFeed?: boolean;
      readonly summary?: string;
      readonly summarizing?: boolean;
      readonly createdAt?: string;
    },
  ): UserFeedItem {
    const normalizedTasks = normalizeFeedTaskRefs(tasks);
    const item: UserFeedItem = {
      kind: 'user',
      id: this.nextId('usr'),
      text,
      mode,
      createdAt: options?.createdAt ?? new Date().toISOString(),
      ...(options?.summary ? { summary: options.summary } : {}),
      ...(options?.summarizing ? { summarizing: true } : {}),
      ...(options?.compactInFeed ? { compactInFeed: true } : {}),
      ...(attachedFiles && attachedFiles.length > 0 ? { attachedFiles } : {}),
      ...(activatedSkills && activatedSkills.length > 0 ? { activatedSkills } : {}),
      ...(normalizedTasks.length > 0 ? { tasks: normalizedTasks } : {}),
      ...(options?.foreignTaskDispatch ? { foreignTaskDispatch: true } : {}),
    };
    this.items.push(item);
    return item;
  }

  updateUserMessageMetadata(
    itemId: string,
    update: {
      readonly attachedFiles?: readonly string[];
      readonly activatedSkills?: readonly string[];
      readonly tasks?: readonly FeedTaskRef[];
      readonly foreignTaskDispatch?: boolean;
      readonly compactInFeed?: boolean;
      readonly summary?: string;
      readonly summarizing?: boolean;
    },
  ): UserFeedItem | undefined {
    const idx = this.items.findIndex(
      (i): i is UserFeedItem => i.kind === 'user' && i.id === itemId,
    );
    if (idx < 0) return undefined;
    const prev = this.items[idx] as UserFeedItem;
    const nextTasks =
      update.tasks !== undefined ? normalizeFeedTaskRefs(update.tasks) : prev.tasks;
    const nextAttachedFiles =
      update.attachedFiles !== undefined ? [...update.attachedFiles] : prev.attachedFiles;
    const nextActivatedSkills =
      update.activatedSkills !== undefined ? [...update.activatedSkills] : prev.activatedSkills;
    const nextSummary = update.summary !== undefined ? update.summary : prev.summary;
    const nextSummarizing =
      update.summarizing !== undefined ? update.summarizing : prev.summarizing;
    const nextCompactInFeed =
      update.compactInFeed !== undefined ? update.compactInFeed : prev.compactInFeed;
    const nextForeignTaskDispatch =
      update.foreignTaskDispatch !== undefined
        ? update.foreignTaskDispatch
        : prev.foreignTaskDispatch;

    const next: UserFeedItem = {
      kind: 'user',
      id: prev.id,
      text: prev.text,
      mode: prev.mode,
      ...(prev.createdAt !== undefined ? { createdAt: prev.createdAt } : {}),
      ...(nextSummary ? { summary: nextSummary } : {}),
      ...(nextSummarizing !== undefined ? { summarizing: nextSummarizing } : {}),
      ...(nextCompactInFeed ? { compactInFeed: true } : {}),
      ...(nextAttachedFiles && nextAttachedFiles.length > 0
        ? { attachedFiles: nextAttachedFiles }
        : {}),
      ...(nextActivatedSkills && nextActivatedSkills.length > 0
        ? { activatedSkills: nextActivatedSkills }
        : {}),
      ...(nextTasks && nextTasks.length > 0 ? { tasks: nextTasks } : {}),
      ...(nextForeignTaskDispatch ? { foreignTaskDispatch: true } : {}),
    };
    this.items[idx] = next;
    this.itemRenderCache.delete(itemId);
    return next;
  }

  updateUserMessageSummary(
    itemId: string,
    update: { readonly summary?: string; readonly summarizing?: boolean },
  ): boolean {
    const target = this.items.find(
      (i): i is UserFeedItem => i.kind === 'user' && i.id === itemId,
    );
    if (!target) return false;
    if (update.summary !== undefined) {
      target.summary = update.summary;
    }
    if (update.summarizing !== undefined) {
      target.summarizing = update.summarizing;
    }
    return true;
  }

  hydrateUserSummaries(lookup: (text: string) => string | undefined): void {
    for (const item of this.items) {
      if (item.kind !== 'user' || item.summary || !shouldSummarizeMainUserMessage(item.text)) {
        continue;
      }
      const cached = lookup(item.text);
      if (cached) {
        item.summary = cached;
        item.summarizing = false;
      }
    }
  }

  pruneNoticesByDedupKey(dedupKey: string): boolean {
    const before = this.items.length;
    const kept: FeedItem[] = [];
    for (const item of this.items) {
      if (item.kind === 'notice' && item.dedupKey === dedupKey) {
        this.itemRenderCache.delete(item.id);
        continue;
      }
      kept.push(item);
    }
    this.items = kept;
    return kept.length !== before;
  }

  startAssistantMessage(agentLabel: string): AssistantFeedItem {
    const item: AssistantFeedItem = {
      kind: 'assistant',
      id: this.nextId('ast'),
      agentLabel,
      thinking: '',
      text: '',
      tools: [],
      planEntries: [],
      warnings: [],
      status: 'streaming',
    };
    this.items.push(item);
    return item;
  }

  removeItem(id: string): boolean {
    const idx = this.items.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    this.mdCache.delete(id);
    return true;
  }

  /**
   * Attaches a live background task view to the feed without duplicating the
   * user message (or an already-persisted finished user+assistant pair during
   * post-turn handoff finalization) if ChatService has already stored it.
   */
  attachBackgroundLiveView(
    liveView: WorkSessionLiveView | LiveStreamAttachmentView,
    mode: TrackMode,
    options?: {
      readonly forceUserMessage?: boolean;
      readonly compactUserMessage?: boolean;
      readonly onUserMessageAdded?: (item: UserFeedItem) => void;
    },
  ): AssistantFeedItem {
    const existing = this.items.find(
      (i): i is AssistantFeedItem => i.kind === 'assistant' && i.liveSource === liveView.stream,
    );
    if (existing) return existing;

    const buildLiveAssistantItem = (id: string): AssistantFeedItem => ({
      kind: 'assistant',
      id,
      agentLabel: liveView.stream.agentLabel,
      thinking: liveView.stream.thinking,
      text: liveView.stream.text,
      tools: liveView.stream.tools,
      transitionNotes: liveView.stream.transitionNotes,
      planEntries: liveView.stream.planEntries,
      warnings: liveView.stream.warnings,
      livenessNote: liveView.stream.livenessNote,
      suspectedStuck: liveView.stream.suspectedStuck,
      ...(liveView.stream.tokens !== undefined ? { tokens: liveView.stream.tokens } : {}),
      ...(liveView.stream.usage !== undefined ? { usage: liveView.stream.usage } : {}),
      ...(liveView.stream.durationMs !== undefined ? { durationMs: liveView.stream.durationMs } : {}),
      ...(liveView.stream.errorMessage ? { errorMessage: liveView.stream.errorMessage } : {}),
      status: liveView.stream.status,
      liveSource: liveView.stream,
    });

    let alreadyHasUser = false;
    if (!options?.forceUserMessage) {
      const liveUserText = liveView.userInput.trim();
      let lastIdx = -1;
      for (let i = this.items.length - 1; i >= 0; i -= 1) {
        const item = this.items[i]!;
        if (item.kind === 'notice') {
          if (isTransientNavNotice(item)) {
            continue;
          }
          break;
        }
        lastIdx = i;
        break;
      }

      const lastItem = lastIdx >= 0 ? this.items[lastIdx] : undefined;
      if (
        lastItem?.kind === 'user' &&
        !isForeignTaskUserItem(lastItem) &&
        lastItem.text.trim() === liveUserText
      ) {
        alreadyHasUser = true;
      } else if (
        lastItem?.kind === 'assistant' &&
        !lastItem.liveSource &&
        doesPersistedAssistantMatchLiveStream(lastItem.text, liveView.stream)
      ) {
        let prevIdx = -1;
        for (let j = lastIdx - 1; j >= 0; j -= 1) {
          const prev = this.items[j]!;
          if (prev.kind === 'notice') {
            if (isTransientNavNotice(prev)) {
              continue;
            }
            break;
          }
          prevIdx = j;
          break;
        }
        const prevItem = prevIdx >= 0 ? this.items[prevIdx] : undefined;
        const userMatches =
          !liveUserText ||
          (prevItem?.kind === 'user' &&
            !isForeignTaskUserItem(prevItem) &&
            prevItem.text.trim() === liveUserText);
        if (userMatches) {
          const upgraded = buildLiveAssistantItem(lastItem.id);
          this.items[lastIdx] = upgraded;
          return upgraded;
        }
      }
    }
    if (!alreadyHasUser && liveView.userInput.trim()) {
      const taskRefs = 'taskRefs' in liveView ? liveView.taskRefs : undefined;
      const liveCreatedAt =
        typeof liveView.startedAt === 'number' && Number.isFinite(liveView.startedAt)
          ? new Date(liveView.startedAt).toISOString()
          : undefined;
      const userOptions =
        options?.compactUserMessage || liveCreatedAt
          ? {
              ...(options?.compactUserMessage ? { compactInFeed: true } : {}),
              ...(liveCreatedAt ? { createdAt: liveCreatedAt } : {}),
            }
          : undefined;
      const addedUser = this.addUserMessage(
        liveView.userInput,
        mode,
        liveView.attachedFiles,
        liveView.activatedSkills,
        taskRefs,
        userOptions,
      );
      options?.onUserMessageAdded?.(addedUser);
    }

    const item = buildLiveAssistantItem(this.nextId('bgast'));
    this.items.push(item);
    return item;
  }

  hasAttachedLiveStream(stream: WorkSessionLiveStream): boolean {
    return this.items.some((i) => i.kind === 'assistant' && i.liveSource === stream);
  }

  /**
   * Removes live background assistant items (items carrying `liveSource`) except an optional
   * `keepStream` reference. Returns true if any item was removed.
   */
  detachBackgroundLiveView(keepStream?: WorkSessionLiveStream): boolean {
    let removed = false;
    const next: FeedItem[] = [];
    for (const item of this.items) {
      if (
        item.kind === 'assistant' &&
        item.liveSource &&
        (!keepStream || item.liveSource !== keepStream)
      ) {
        this.mdCache.delete(item.id);
        this.itemRenderCache.delete(item.id);
        removed = true;
        continue;
      }
      next.push(item);
    }
    if (removed) {
      this.items = next;
    }
    return removed;
  }

  startShellEntry(command: string, injected: boolean): ShellFeedItem {
    const item: ShellFeedItem = {
      kind: 'shell',
      id: this.nextId('sh'),
      command,
      injected,
      output: '',
      running: true,
    };
    this.items.push(item);
    return item;
  }

  private buildNoticeItem(
    id: string,
    tone: NoticeFeedItem['tone'],
    title: string,
    body?: string,
    options?: AddNoticeOptions,
  ): NoticeFeedItem {
    return {
      kind: 'notice',
      id,
      tone,
      title,
      ...(body ? { body } : {}),
      ...(options?.dedupKey ? { dedupKey: options.dedupKey } : {}),
      ...(options?.transient ? { transient: true } : {}),
    };
  }

  private upsertNoticeInBlock(
    blockEndExclusive: number,
    tone: NoticeFeedItem['tone'],
    title: string,
    body?: string,
    options?: AddNoticeOptions,
  ): NoticeFeedItem {
    const normalizedBody = body || undefined;
    const captured = this.noticeCapture.getStore();
    if (captured) {
      if (tone !== 'divider' && options?.dedupKey) {
        for (let i = captured.length - 1; i >= 0; i -= 1) {
          const existing = captured[i]!;
          if (existing.dedupKey === options.dedupKey) {
            const updated = this.buildNoticeItem(existing.id, tone, title, normalizedBody, options);
            captured.splice(i, 1);
            captured.push(updated);
            return updated;
          }
        }
      }
      const item = this.buildNoticeItem(this.nextId('ntc'), tone, title, normalizedBody, options);
      captured.push(item);
      return item;
    }
    if (tone !== 'divider') {
      let blockStart = blockEndExclusive;
      while (blockStart > 0 && this.items[blockStart - 1]!.kind === 'notice') {
        blockStart -= 1;
      }

      if (options?.dedupKey) {
        for (let i = blockEndExclusive - 1; i >= blockStart; i -= 1) {
          const existing = this.items[i]!;
          if (existing.kind === 'notice' && existing.dedupKey === options.dedupKey) {
            const updated = this.buildNoticeItem(existing.id, tone, title, normalizedBody, options);
            if (i === blockEndExclusive - 1) {
              this.items[i] = updated;
            } else {
              this.items.splice(i, 1);
              this.items.splice(blockEndExclusive - 1, 0, updated);
            }
            return updated;
          }
        }
      }

      const prev = blockEndExclusive > 0 ? this.items[blockEndExclusive - 1] : undefined;
      const hasDistinctDedupKeys = Boolean(
        options?.dedupKey && prev?.kind === 'notice' && prev.dedupKey && options.dedupKey !== prev.dedupKey,
      );
      if (
        !hasDistinctDedupKeys &&
        prev?.kind === 'notice' &&
        prev.tone === tone &&
        prev.title === title &&
        prev.body === normalizedBody
      ) {
        const mergedOptions: AddNoticeOptions = {
          ...(options?.dedupKey ?? prev.dedupKey
            ? { dedupKey: options?.dedupKey ?? prev.dedupKey }
            : {}),
          ...(options?.transient || prev.transient ? { transient: true } : {}),
        };
        const updated = this.buildNoticeItem(prev.id, tone, title, normalizedBody, mergedOptions);
        this.items[blockEndExclusive - 1] = updated;
        return updated;
      }
    }

    const item = this.buildNoticeItem(this.nextId('ntc'), tone, title, normalizedBody, options);
    if (blockEndExclusive === this.items.length) {
      this.items.push(item);
    } else {
      this.items.splice(blockEndExclusive, 0, item);
    }
    return item;
  }

  addNotice(
    tone: NoticeFeedItem['tone'],
    title: string,
    body?: string,
    options?: AddNoticeOptions,
  ): NoticeFeedItem {
    return this.upsertNoticeInBlock(this.items.length, tone, title, body, options);
  }

  /**
   * Inserts or coalesces a notice directly above an already-attached live background stream
   * so re-entering a running task never pushes duplicate "Entered task" banners below the stream.
   */
  addNoticeBeforeLiveStream(
    stream: WorkSessionLiveStream,
    tone: NoticeFeedItem['tone'],
    title: string,
    body?: string,
    options?: AddNoticeOptions,
  ): NoticeFeedItem {
    const liveIdx = this.items.findIndex(
      (i) => i.kind === 'assistant' && i.liveSource === stream,
    );
    if (liveIdx < 0) {
      return this.addNotice(tone, title, body, options);
    }
    return this.upsertNoticeInBlock(liveIdx, tone, title, body, options);
  }

  annotateOkNoticesFrom(startIndex: number, suffix: string): void {
    const safeStart = Math.max(0, startIndex);
    for (let i = safeStart; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      if (item.kind === 'notice' && item.tone === 'ok' && !item.title.endsWith(suffix)) {
        this.items[i] = { ...item, title: `${item.title}${suffix}` };
      }
    }
  }

  updateWorkSessionTitle(sessionCode: string, previousTitle: string, nextTitle: string): boolean {
    const codeKey = sessionCode.trim().toLowerCase();
    const cleanPrev = sanitizeInlineText(previousTitle).trim();
    const cleanNext = sanitizeInlineText(nextTitle).trim();
    if (!codeKey || !cleanNext || cleanPrev === cleanNext) return false;
    let changed = false;
    for (let i = 0; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      if (item.kind === 'user' && item.tasks && item.tasks.length > 0) {
        let tasksChanged = false;
        const nextTasks = item.tasks.map((ref) => {
          if (ref.code.trim().toLowerCase() === codeKey && ref.title !== cleanNext) {
            tasksChanged = true;
            return { ...ref, title: cleanNext };
          }
          return ref;
        });
        if (tasksChanged) {
          this.items[i] = { ...item, tasks: nextTasks };
          changed = true;
        }
      } else if (
        item.kind === 'notice' &&
        cleanPrev &&
        item.title.includes(sessionCode) &&
        item.title.includes(cleanPrev)
      ) {
        this.items[i] = { ...item, title: item.title.replace(cleanPrev, cleanNext) };
        changed = true;
      }
    }
    return changed;
  }

  private appendStoredMessage(
    msg: StoredMessage,
    mode: TrackMode,
    resolveUserTasks?: (msg: StoredMessage) => readonly FeedTaskRef[] | undefined,
  ): void {
    if (msg.role === 'user') {
      const tasks = resolveUserTasks?.(msg);
      this.addUserMessage(msg.content, mode, undefined, undefined, tasks, {
        createdAt: msg.createdAt,
      });
    } else if (msg.role === 'assistant') {
      const normalizedTok = msg.usage ? normalizeUsageRecord(msg.usage).totalTokens : 0;
      const totalTok =
        normalizedTok > 0
          ? normalizedTok
          : (msg.usage?.totalTokens ??
              ((msg.usage?.inputTokens ?? 0) + (msg.usage?.outputTokens ?? 0) || undefined));
      const item: AssistantFeedItem = {
        kind: 'assistant',
        id: this.nextId('hist'),
        agentLabel: 'assistant',
        thinking: msg.thinking ?? '',
        text: msg.content,
        tools: [],
        planEntries: [],
        warnings: [],
        ...(totalTok ? { tokens: totalTok } : {}),
        ...(msg.usage ? { usage: msg.usage } : {}),
        status: 'done',
      };
      this.items.push(item);
    }
  }

  /**
   * Appends newly persisted messages onto a restored feed snapshot without
   * duplicating a turn already rendered via an attached live background stream.
   */
  appendHistoryMessages(
    messages: readonly StoredMessage[],
    mode: TrackMode,
    options?: {
      readonly resolveUserTasks?: (msg: StoredMessage) => readonly FeedTaskRef[] | undefined;
    },
  ): void {
    if (messages.length === 0) return;

    let startIdx = 0;
    const nonNotice = this.items.filter((item) => item.kind !== 'notice');
    const lastItem = nonNotice[nonNotice.length - 1];
    const prevItem = nonNotice[nonNotice.length - 2];

    if (lastItem?.kind === 'assistant' && lastItem.liveSource) {
      if (
        messages[startIdx]?.role === 'user' &&
        prevItem?.kind === 'user' &&
        !isForeignTaskUserItem(prevItem) &&
        prevItem.text.trim() === messages[startIdx]!.content.trim()
      ) {
        startIdx += 1;
      }
      const nextMsg = messages[startIdx];
      if (
        nextMsg?.role === 'assistant' &&
        doesPersistedAssistantMatchLiveStream(nextMsg.content, lastItem.liveSource)
      ) {
        startIdx += 1;
      }
    } else if (
      messages[startIdx]?.role === 'user' &&
      lastItem?.kind === 'user' &&
      !isForeignTaskUserItem(lastItem) &&
      lastItem.text.trim() === messages[startIdx]!.content.trim()
    ) {
      let trailingAllowsDedup = true;
      for (let i = this.items.length - 1; i >= 0; i -= 1) {
        const cur = this.items[i]!;
        if (cur === lastItem) break;
        if (!isTransientNavNotice(cur)) {
          trailingAllowsDedup = false;
          break;
        }
      }
      if (trailingAllowsDedup) {
        startIdx += 1;
      }
    }

    for (const msg of messages.slice(startIdx)) {
      this.appendStoredMessage(msg, mode, options?.resolveUserTasks);
    }
  }

  loadHistory(
    messages: readonly StoredMessage[],
    mode: TrackMode,
    label?: string,
    options?: {
      readonly resolveUserTasks?: (msg: StoredMessage) => readonly FeedTaskRef[] | undefined;
      readonly collaborationSummary?: string;
    },
  ): void {
    this.clear();
    if (messages.length === 0) return;

    const recent = messages.slice(-16);
    if (messages.length > recent.length) {
      this.addNotice(
        'divider',
        t('tui.feed.historyLatest', {
          shown: recent.length,
          total: messages.length,
          label: label ? ` (${label})` : '',
        }),
      );
    } else {
      this.addNotice(
        'divider',
        t('tui.feed.historyAll', {
          count: recent.length,
          label: label ? ` · ${label}` : '',
        }),
      );
    }

    if (options?.collaborationSummary?.trim()) {
      this.addNotice('info', options.collaborationSummary.trim(), undefined, {
        dedupKey: 'hist:collab',
      });
    }

    for (const msg of recent) {
      this.appendStoredMessage(msg, mode, options?.resolveUserTasks);
    }
  }

  private getMarkdownComponent(id: string, text: string): Markdown {
    const normalized = normalizeMarkdownForTerminal(text);
    const cached = this.mdCache.get(id);
    if (cached) {
      if (cached.text !== normalized) {
        cached.component.setText(normalized);
        cached.text = normalized;
      }
      return cached.component;
    }
    const component = new Markdown(normalized, 0, 0, mdTheme, { color: palette.ink });
    this.mdCache.set(id, { text: normalized, component });
    return component;
  }

  invalidate(): void {
    this.itemRenderCache.clear();
    for (const entry of this.mdCache.values()) {
      entry.component.invalidate();
    }
  }

  private renderItemCached(item: FeedItem, safeWidth: number): string[] {
    const isMutableLive =
      (item.kind === 'assistant' && (item.liveSource ?? item).status === 'streaming') ||
      (item.kind === 'shell' && item.running);
    if (!isMutableLive) {
      const cached = this.itemRenderCache.get(item.id);
      if (
        cached &&
        cached.width === safeWidth &&
        cached.expandDetails === this.expandDetails &&
        cached.hideToolLogs === this.hideToolLogs &&
        cached.compactLongUserMessages === this.compactLongUserMessages &&
        this.doesCacheMatchItem(cached, item)
      ) {
        return cached.lines;
      }
    }

    let lines: string[];
    if (item.kind === 'notice') {
      lines = this.renderNotice(item, safeWidth);
    } else if (item.kind === 'user') {
      lines = this.renderUser(item, safeWidth);
    } else if (item.kind === 'shell') {
      lines = this.renderShell(item, safeWidth);
    } else {
      lines = this.renderAssistant(item, safeWidth);
    }

    if (!isMutableLive) {
      this.itemRenderCache.set(item.id, this.buildCacheEntry(item, safeWidth, lines));
    }
    return lines;
  }

  private doesCacheMatchItem(cached: CachedFeedItemRender, item: FeedItem): boolean {
    if (item.kind === 'notice') {
      return cached.text === item.title && cached.body === item.body;
    }
    if (item.kind === 'user') {
      return (
        cached.text === item.text &&
        cached.summary === item.summary &&
        cached.summarizing === item.summarizing &&
        cached.userMetaSignature === computeUserMetaSignature(item)
      );
    }
    if (item.kind === 'shell') {
      return (
        cached.text === item.command &&
        cached.output === item.output &&
        cached.running === item.running &&
        cached.exitCode === item.exitCode &&
        cached.durationMs === item.durationMs
      );
    }
    const src = item.liveSource ?? item;
    const toolSummary = summarizeAssistantToolsForCache(src.tools);
    const usageTotalTokens = src.usage ? normalizeUsageRecord(src.usage).totalTokens : undefined;
    return (
      cached.text === src.text &&
      cached.status === src.status &&
      cached.thinking === src.thinking &&
      cached.toolsLength === toolSummary.length &&
      cached.toolsRunningCount === toolSummary.runningCount &&
      cached.toolsErrorCount === toolSummary.errorCount &&
      cached.activeToolName === toolSummary.activeToolName &&
      cached.activeToolTitle === toolSummary.activeToolTitle &&
      cached.transitionNotesLength === (src.transitionNotes?.length ?? 0) &&
      cached.planLength === src.planEntries.length &&
      cached.warningsLength === src.warnings.length &&
      cached.errorMessage === src.errorMessage &&
      cached.tokens === src.tokens &&
      cached.usageTotalTokens === usageTotalTokens &&
      cached.durationMs === src.durationMs &&
      cached.livenessNote === src.livenessNote &&
      cached.suspectedStuck === src.suspectedStuck
    );
  }

  private buildCacheEntry(
    item: FeedItem,
    width: number,
    lines: string[],
  ): CachedFeedItemRender {
    const base = {
      width,
      expandDetails: this.expandDetails,
      hideToolLogs: this.hideToolLogs,
      compactLongUserMessages: this.compactLongUserMessages,
      lines,
    };
    if (item.kind === 'notice') {
      return {
        ...base,
        text: item.title,
        ...(item.body !== undefined ? { body: item.body } : {}),
      };
    }
    if (item.kind === 'user') {
      return {
        ...base,
        text: item.text,
        ...(item.summary !== undefined ? { summary: item.summary } : {}),
        ...(item.summarizing !== undefined ? { summarizing: item.summarizing } : {}),
        userMetaSignature: computeUserMetaSignature(item),
      };
    }
    if (item.kind === 'shell') {
      return {
        ...base,
        text: item.command,
        output: item.output,
        running: item.running,
        ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
      };
    }
    const src = item.liveSource ?? item;
    const toolSummary = summarizeAssistantToolsForCache(src.tools);
    const usageTotalTokens = src.usage ? normalizeUsageRecord(src.usage).totalTokens : undefined;
    return {
      ...base,
      text: src.text,
      status: src.status,
      thinking: src.thinking,
      toolsLength: toolSummary.length,
      toolsRunningCount: toolSummary.runningCount,
      toolsErrorCount: toolSummary.errorCount,
      ...(toolSummary.activeToolName !== undefined
        ? { activeToolName: toolSummary.activeToolName }
        : {}),
      ...(toolSummary.activeToolTitle !== undefined
        ? { activeToolTitle: toolSummary.activeToolTitle }
        : {}),
      transitionNotesLength: src.transitionNotes?.length ?? 0,
      planLength: src.planEntries.length,
      warningsLength: src.warnings.length,
      ...(src.errorMessage !== undefined ? { errorMessage: src.errorMessage } : {}),
      ...(src.tokens !== undefined ? { tokens: src.tokens } : {}),
      ...(usageTotalTokens !== undefined ? { usageTotalTokens } : {}),
      ...(src.durationMs !== undefined ? { durationMs: src.durationMs } : {}),
      ...(src.livenessNote !== undefined ? { livenessNote: src.livenessNote } : {}),
      ...(src.suspectedStuck !== undefined ? { suspectedStuck: src.suspectedStuck } : {}),
    };
  }

  render(width: number): string[] {
    const safeWidth = Math.max(10, width);
    const out: string[] = [];

    for (const item of this.items) {
      out.push(...this.renderItemCached(item, safeWidth));
      out.push('');
    }

    return out;
  }

  private renderNotice(item: NoticeFeedItem, width: number): string[] {
    if (item.tone === 'divider') {
      const label = ` ${item.title} `;
      const labelCols = visibleWidth(label);
      const rem = Math.max(4, width - labelCols);
      const leftDash = Math.floor(rem / 2);
      const rightDash = Math.max(2, rem - leftDash);
      return [
        fitWidth(
          `${palette.border('─'.repeat(leftDash))}${palette.subtle(label)}${palette.border('─'.repeat(rightDash))}`,
          width,
        ),
      ];
    }

    const icon =
      item.tone === 'ok'
        ? palette.ok('✓')
        : item.tone === 'warn'
          ? palette.warn('▲')
          : item.tone === 'err'
            ? palette.err('✖')
            : palette.info('◆');
    const titleColor =
      item.tone === 'ok'
        ? palette.ok
        : item.tone === 'warn'
          ? palette.warn
          : item.tone === 'err'
            ? palette.err
            : palette.ink;

    const lines: string[] = [fitWidth(`  ${icon} ${titleColor(item.title)}`, width)];
    if (item.body) {
      for (const raw of item.body.split('\n')) {
        for (const wrapped of wrapTextWithAnsi(palette.muted(raw), Math.max(20, width - 6))) {
          lines.push(fitWidth(`    ${wrapped}`, width));
        }
      }
    }
    return lines;
  }

  private renderUser(item: UserFeedItem, width: number): string[] {
    const track = getTrackStyle(item.mode);
    const bar = track.border('┃');
    const taskTag = formatUserTaskTag(item.tasks, width);
    const skillTag =
      item.activatedSkills && item.activatedSkills.length > 0
        ? ` ${palette.subtle('[')}${item.activatedSkills.map((s) => palette.skillToken(`${SKILL_INVOKE_PREFIX}${s}`)).join(palette.subtle(', '))}${palette.subtle(']')}`
        : '';
    const attachTag =
      item.attachedFiles && item.attachedFiles.length > 0
        ? ` ${palette.subtle(`[${item.attachedFiles.map((f) => `@${f}`).join(', ')}]`)}`
        : '';
    const timestamp = formatUserMessageTimestamp(item.createdAt);
    const timeTag = timestamp ? palette.subtle(` · ${timestamp}`) : '';

    const lines: string[] = [
      fitWidth(
        `${bar} ${track.accent(palette.bold(t('tui.feed.you')))}${taskTag}${skillTag}${attachTag}${timeTag}`,
        width,
      ),
    ];
    if (item.tasks && item.tasks.length > 0 && isAutoSummaryDisplayInput(item.text)) {
      return lines;
    }
    const knownSkillSet = new Set(item.activatedSkills ?? []);
    const bodyWidth = Math.max(20, width - 4);
    const shouldCompact =
      !this.expandDetails &&
      (this.compactLongUserMessages || Boolean(item.compactInFeed)) &&
      shouldSummarizeMainUserMessage(item.text);

    if (shouldCompact) {
      const trimmedText = item.text.trim();
      const lineCount = trimmedText.split(/\r?\n/u).length;
      const summaryBody = item.summary?.trim() || buildFallbackUserMessageSummary(trimmedText);
      for (const rawLine of summaryBody.split('\n')) {
        const styledLine =
          knownSkillSet.size > 0
            ? highlightSkillTokensInPlainText(rawLine, knownSkillSet, palette.ink, {
                allowCommandAtLineStart: false,
              })
            : palette.ink(rawLine);
        const wrapped = wrapTextWithAnsi(styledLine, bodyWidth);
        if (wrapped.length === 0) {
          lines.push(`${bar} `);
        } else {
          for (const w of wrapped) {
            lines.push(fitWidth(`${bar} ${w}`, width));
          }
        }
      }
      const metaText = item.summarizing
        ? t('tui.feed.userSummarizingMeta', { lines: lineCount })
        : item.summary?.trim()
          ? t('tui.feed.userSummaryMeta', { lines: lineCount })
          : t('tui.feed.userCollapsedMeta', { lines: lineCount });
      lines.push(fitWidth(`${bar} ${palette.subtle(metaText)}`, width));
      return lines;
    }

    for (const rawLine of item.text.split('\n')) {
      const styledLine =
        knownSkillSet.size > 0
          ? highlightSkillTokensInPlainText(rawLine, knownSkillSet, palette.ink, {
              allowCommandAtLineStart: false,
            })
          : palette.ink(rawLine);
      const wrapped = wrapTextWithAnsi(styledLine, bodyWidth);
      if (wrapped.length === 0) {
        lines.push(`${bar} `);
      } else {
        for (const w of wrapped) {
          lines.push(fitWidth(`${bar} ${w}`, width));
        }
      }
    }
    return lines;
  }

  private renderShell(item: ShellFeedItem, width: number): string[] {
    const statusBadge = item.running
      ? palette.warn(t('tui.feed.shellRunning'))
      : item.exitCode === 0
        ? palette.ok(t('tui.feed.shellExit', { code: 0 }))
        : palette.err(t('tui.feed.shellExit', { code: item.exitCode ?? 1 }));
    const durPart = item.durationMs !== undefined ? palette.subtle(` · ${formatDurationMs(item.durationMs)}`) : '';
    const injectPart = item.injected ? ` ${palette.info(t('tui.feed.shellInjected'))}` : '';

    const rawOutputLines = item.output ? item.output.split('\n') : [];
    const maxPreview = this.expandDetails ? 80 : 8;
    const shownLines = rawOutputLines.slice(0, maxPreview);
    const panelLines: string[] = [];

    if (shownLines.length === 0) {
      panelLines.push(item.running ? palette.subtle(t('tui.feed.shellExecuting')) : palette.subtle(t('tui.feed.shellNoOutput')));
    } else {
      for (const l of shownLines) {
        panelLines.push(palette.muted(l));
      }
      if (rawOutputLines.length > shownLines.length) {
        panelLines.push(
          palette.subtle(
            t('tui.feed.shellMoreLines', { count: rawOutputLines.length - shownLines.length }),
          ),
        );
      }
    }

    return renderPanel({
      width,
      lines: panelLines,
      leftTitle: `${palette.bold(palette.task('$'))} ${palette.ink(sanitizeInlineText(item.command))}`,
      rightTitle: `${statusBadge}${durPart}${injectPart}`,
      borderFn: item.exitCode && item.exitCode !== 0 ? palette.err : palette.border,
      paddingX: 1,
    });
  }

  private renderAssistant(rawItem: AssistantFeedItem, width: number): string[] {
    const src = rawItem.liveSource;
    const item = src
      ? {
          id: rawItem.id,
          agentLabel: src.agentLabel,
          thinking: src.thinking,
          text: src.text,
          tools: src.tools,
          transitionNotes: src.transitionNotes,
          planEntries: src.planEntries,
          warnings: src.warnings,
          livenessNote: src.livenessNote,
          suspectedStuck: src.suspectedStuck,
          tokens: src.tokens,
          usage: src.usage,
          durationMs: src.durationMs,
          status: src.status,
          errorMessage: src.errorMessage,
        }
      : rawItem;
    const lines: string[] = [];
    // Keep the top header line immutable across streaming updates/completion so long replies
    // (> 1 viewport tall) never mutate lines above pi-tui's previousViewportTop and trigger \x1b[3J.
    lines.push(
      fitWidth(
        `  ${palette.bold(palette.chat('◆ orc'))} ${palette.subtle('·')} ${palette.muted(item.agentLabel)}`,
        width,
      ),
    );

    const bodyWidth = Math.max(20, width - 4);

    // 1. Collapsible Thinking block
    if (item.thinking.trim().length > 0) {
      const charCount = item.thinking.trim().length;
      if (!this.expandDetails) {
        const preview = item.thinking.replace(/\s+/gu, ' ').trim().slice(0, 64);
        lines.push(
          fitWidth(
            `    ${palette.thought(t('tui.feed.thinkingCollapsed'))} ${palette.subtle(t('tui.feed.thinkingChars', { count: charCount }))} ${palette.faint(preview)}`,
            width,
          ),
        );
      } else {
        // Keep expanded Thinking header static (no live charCount) so long thinking streams do not
        // mutate their top line once it scrolls above the visible viewport.
        lines.push(fitWidth(`    ${palette.thought(t('tui.feed.thinkingExpanded'))}`, width));
        for (const raw of item.thinking.trim().split('\n')) {
          for (const w of wrapTextWithAnsi(palette.italic(palette.subtle(raw)), Math.max(16, bodyWidth - 4))) {
            lines.push(fitWidth(`      ${palette.thought('│')} ${w}`, width));
          }
        }
      }
    }

    // 2. Collapsible Tool execution cards & in-place stream transition notes
    const transitionNotes = item.transitionNotes ?? [];
    const renderTransitionNotes = (predicate: (note: WorkSessionStreamNote) => boolean): void => {
      const noteWidth = Math.max(20, width - 6);
      for (const note of transitionNotes) {
        if (!predicate(note)) continue;
        const cleanedMessage = sanitizeInlineText(note.message).replace(/^(?:↻\s*)+/u, '');
        const formatted = `${palette.info('↻')} ${palette.muted(cleanedMessage)}`;
        const wrapped = wrapTextWithAnsi(formatted, noteWidth);
        for (const nl of wrapped.slice(0, 2)) {
          lines.push(fitWidth(`    ${nl}`, width));
        }
      }
    };

    const renderToolCard = (tool: ToolCallItem): void => {
      const icon =
        tool.status === 'running'
          ? palette.warn('▶')
          : tool.status === 'ok'
            ? palette.ok('✓')
            : palette.err('✗');
      const arrow = this.expandDetails ? palette.subtle('▾') : palette.subtle('▸');
      const semantic = formatSemanticToolCard(tool);
      const safeToolName = semantic ? sanitizeInlineText(semantic.label) : sanitizeInlineText(tool.name);
      const argPreview = semantic
        ? semantic.preview ?? ''
        : tool.title
          ? sanitizeInlineText(tool.title)
          : formatCompactJson(tool.input, 56);
      const dur =
        tool.durationMs !== undefined
          ? palette.subtle(` · ${formatDurationMs(tool.durationMs)}`)
          : tool.status === 'running'
            ? palette.subtle(t('tui.feed.toolRunning'))
            : '';

      lines.push(
        fitWidth(
          `    ${arrow} ${icon} ${palette.bold(palette.info(safeToolName))}${argPreview ? ` ${palette.muted(argPreview)}` : ''}${dur}`,
          width,
        ),
      );

      if (!this.expandDetails && tool.status === 'error') {
        const firstErrLine = tool.deniedReason
          ? sanitizeInlineText(t('tui.feed.toolDenied', { reason: tool.deniedReason })).slice(0, 120)
          : extractCollapsedToolErrorLine(tool.output, 120);
        if (firstErrLine) {
          lines.push(
            fitWidth(`        ${palette.err('↳')} ${palette.err(firstErrLine)}`, width),
          );
        }
      }

      if (this.expandDetails) {
        if (tool.deniedReason) {
          lines.push(
            fitWidth(`        ${palette.err(t('tui.feed.toolPermission'))} ${palette.err(sanitizeInlineText(tool.deniedReason))}`, width),
          );
        }
        if (tool.input !== undefined) {
          lines.push(
            fitWidth(`        ${palette.subtle(t('tui.feed.toolIn'))} ${palette.faint(formatCompactJson(tool.input, 100))}`, width),
          );
        }
        if (tool.output) {
          const outLines = tool.output.split('\n').slice(0, 8);
          for (const ol of outLines) {
            lines.push(fitWidth(`        ${palette.border('│')} ${palette.muted(ol)}`, width));
          }
          const totalOutLines = tool.output.split('\n').length;
          if (totalOutLines > 8) {
            lines.push(fitWidth(`        ${palette.subtle(t('tui.feed.toolMoreLines', { count: totalOutLines - 8 }))}`, width));
          }
        }
      }
    };

    if (this.hideToolLogs && !this.expandDetails) {
      renderTransitionNotes(() => true);
      for (const tool of item.tools) {
        if (!tool.id.startsWith('seat:')) continue;
        renderToolCard(tool);
      }
      const hiddenTools = item.tools.filter((t) => !t.id.startsWith('seat:'));
      if (hiddenTools.length > 0) {
        const runningTools = hiddenTools.filter((t) => t.status === 'running');
        const runningCount = runningTools.length;
        const errCount = hiddenTools.filter((t) => t.status === 'error').length;
        const doneCount = hiddenTools.length - runningCount;
        const icon =
          runningCount > 0 ? palette.warn('▸') : errCount > 0 ? palette.err('▲') : palette.ok('✓');
        const activeTool = runningTools[runningTools.length - 1];
        const activeAction = activeTool
          ? formatHumanToolAction(activeTool.name, activeTool.title)
          : undefined;
        const summaryText =
          runningCount > 0
            ? `处理中 · 已完成 ${doneCount}/${hiddenTools.length} 步${activeAction ? `（${activeAction}）` : ''}`
            : errCount > 0
              ? `已执行 ${hiddenTools.length} 步（${errCount} 项异常）`
              : `已完成 ${hiddenTools.length} 步操作`;
        lines.push(
          fitWidth(
            `    ${icon} ${palette.muted(summaryText)} ${palette.subtle('· Ctrl+O 展开明细')}`,
            width,
          ),
        );
      }
    } else {
      renderTransitionNotes((n) => n.afterToolCount <= 0);
      if (item.tools.length > 0) {
        for (let toolIdx = 0; toolIdx < item.tools.length; toolIdx += 1) {
          renderToolCard(item.tools[toolIdx]!);
          renderTransitionNotes((n) => n.afterToolCount === toolIdx + 1);
        }
      }
      renderTransitionNotes((n) => n.afterToolCount > item.tools.length);
    }

    // 3. ACP internal plan entries (from plan.updated)
    if (item.planEntries.length > 0) {
      lines.push(fitWidth(`    ${palette.task(t('tui.feed.agentPlan'))}`, width));
      for (const entry of item.planEntries.slice(0, 8)) {
        const st = entry.status.toLowerCase();
        const mark =
          st === 'completed' || st === 'done'
            ? palette.ok('✓')
            : st === 'in_progress' || st === 'running'
              ? palette.warn('▶')
              : palette.subtle('○');
        lines.push(fitWidth(`      ${mark} ${palette.muted(sanitizeInlineText(entry.content))}`, width));
      }
    }

    // 4. Markdown body
    if (item.text.trim().length > 0) {
      const md = this.getMarkdownComponent(item.id, item.text);
      const rendered = md.render(bodyWidth);
      for (const line of rendered) {
        lines.push(fitWidth(`    ${line}`, width));
      }
    } else if (item.status === 'streaming') {
      lines.push(fitWidth(`    ${palette.subtle('…')}`, width));
    }

    // 5. Live liveness status (shown only while streaming and silent)
    const msgWidth = Math.max(20, width - 6);
    if (item.status === 'streaming' && (item.livenessNote || item.suspectedStuck)) {
      const rawNote = item.livenessNote ?? t('tui.feed.stuckDefaultNote');
      const noteText =
        this.hideToolLogs && !this.expandDetails
          ? humanizeLivenessNote(rawNote)
          : sanitizeInlineText(rawNote);
      const formatted = item.suspectedStuck
        ? palette.bold(palette.stuck(t('tui.feed.stuckActionHint', { note: noteText })))
        : palette.muted(t('tui.feed.livenessWaitHint', { note: noteText }));
      const wrapped = wrapTextWithAnsi(formatted, msgWidth);
      for (const wl of wrapped.slice(0, 3)) {
        lines.push(fitWidth(`    ${wl}`, width));
      }
    }

    // 6. Warnings & errors (wrap cleanly so full diagnostic reason is never clipped)
    for (const w of item.warnings) {
      const wrapped = wrapTextWithAnsi(palette.warn(`▲ ${w}`), msgWidth);
      for (const wl of wrapped.slice(0, 4)) {
        lines.push(fitWidth(`    ${wl}`, width));
      }
    }
    if (item.errorMessage) {
      const wrapped = wrapTextWithAnsi(palette.err(`✖ ${item.errorMessage}`), msgWidth);
      for (const el of wrapped.slice(0, 6)) {
        lines.push(fitWidth(`    ${el}`, width));
      }
    }

    // 7. Bottom status & telemetry footer (stays inside viewport at tail of long streaming replies)
    const footerParts: string[] = [];
    if (item.status === 'streaming') footerParts.push(palette.warn(t('tui.feed.streaming')));
    if (item.status === 'cancelled') footerParts.push(palette.warn(t('tui.feed.cancelled')));
    if (item.status === 'error') footerParts.push(palette.err(t('tui.feed.failed')));
    const normalizedUsage = item.usage ? normalizeUsageRecord(item.usage) : undefined;
    if (normalizedUsage && normalizedUsage.totalTokens > 0) {
      const detailedFooter = formatTokenUsageCompact(normalizedUsage, {
        style: 'labels',
        includeTotal: true,
      });
      const fallbackFooter = `${formatTokenCount(normalizedUsage.totalTokens)} tok`;
      const chosenTokFooter =
        detailedFooter && visibleWidth(detailedFooter) + 20 <= width
          ? detailedFooter
          : fallbackFooter;
      footerParts.push(palette.subtle(chosenTokFooter));
    } else if (item.tokens && item.tokens > 0) {
      footerParts.push(palette.subtle(`${formatTokenCount(item.tokens)} tok`));
    }
    if (item.durationMs !== undefined) footerParts.push(palette.subtle(formatDurationMs(item.durationMs)));
    if (footerParts.length > 0) {
      lines.push(
        fitWidth(`    ${palette.subtle('·')} ${footerParts.join(palette.subtle(' · '))}`, width),
      );
    }

    return lines;
  }
}
