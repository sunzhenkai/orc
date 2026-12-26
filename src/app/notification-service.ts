import crypto from 'node:crypto';
import type { SessionKind, TaskHandoffView, TaskQuickAction } from '../domain/types.js';
import type { DomainService } from './domain-service.js';
import {
  extractReplyQuickActionsFromText,
  type TaskHandoffService,
} from './task-handoff-service.js';

export type SessionNotificationOutcome = 'ready' | 'failed';

export interface SessionNotificationItem {
  readonly id: string;
  readonly domainId: string;
  readonly sessionId: string;
  readonly sessionKind: SessionKind;
  readonly sessionTitle: string;
  readonly outcome: SessionNotificationOutcome;
  readonly headline: string;
  readonly previewMarkdown: string;
  readonly durationMs: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type GlobalInboxItem =
  | {
      readonly kind: 'task_handoff';
      readonly id: string;
      readonly domainId: string;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly hasAlert: boolean;
      readonly handoff: TaskHandoffView;
    }
  | {
      readonly kind: 'session_notice';
      readonly id: string;
      readonly domainId: string;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly hasAlert: boolean;
      readonly notice: SessionNotificationItem;
    };

export interface RecordSessionNoticeInput {
  readonly domainId: string;
  readonly sessionId: string;
  readonly sessionKind: SessionKind;
  readonly sessionTitle: string;
  readonly outcome: SessionNotificationOutcome;
  readonly replyText?: string;
  readonly error?: string;
  readonly durationMs?: number;
}

export type NotificationEvent =
  | { readonly kind: 'session_notice_created'; readonly notice: SessionNotificationItem }
  | { readonly kind: 'updated'; readonly domainId?: string };

function clipInline(text: string, maxLen: number): string {
  const clean = text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatSessionKindTag(kind: SessionKind): string {
  switch (kind) {
    case 'sage':
      return 'Sage';
    case 'orchestrator':
      return 'Orch';
    case 'chat':
      return 'Chat';
    case 'task_orchestrator':
      return 'Task';
    case 'subtask':
      return 'Subtask';
  }
}

export const SESSION_NOTICE_TASK_ID_PREFIX = 'session:';

export function isSessionNoticeHandoff(
  handoff: Pick<TaskHandoffView, 'taskId'>,
): boolean {
  return handoff.taskId.startsWith(SESSION_NOTICE_TASK_ID_PREFIX);
}

export function extractSessionIdFromHandoff(
  handoff: Pick<TaskHandoffView, 'taskId'>,
): string | undefined {
  if (!handoff.taskId.startsWith(SESSION_NOTICE_TASK_ID_PREFIX)) return undefined;
  return handoff.taskId.slice(SESSION_NOTICE_TASK_ID_PREFIX.length) || undefined;
}

export function formatSessionNoticeCode(notice: Pick<SessionNotificationItem, 'sessionKind' | 'sessionId'>): string {
  const shortId = notice.sessionId.replace(/^ses_/u, '').slice(-4) || notice.sessionId.slice(-4);
  return `${formatSessionKindTag(notice.sessionKind)}#${shortId}`;
}

/**
 * Adapts an in-memory `SessionNotificationItem` into a `TaskHandoffView`-compatible
 * item so the global Inbox (`Ctrl+N`), Composer Action Strip, and `$do` handle both
 * background Task handoffs and non-focused Session completions uniformly across modes.
 */
export function sessionNoticeToHandoffView(notice: SessionNotificationItem): TaskHandoffView {
  const contextualReplies = extractReplyQuickActionsFromText(notice.previewMarkdown).slice(0, 4);
  const quickActions: TaskQuickAction[] = [
    ...contextualReplies,
    {
      id: 'open',
      kind: 'inspect',
      label: '切回会话',
      description: `切换到 ${formatSessionKindTag(notice.sessionKind)} 会话「${notice.sessionTitle}」`,
      ...(contextualReplies.length === 0 ? { recommended: true } : {}),
    },
    {
      id: 'ack',
      kind: 'dismiss',
      label: '标已读',
      description: '清除该会话未读通知',
    },
  ];
  return {
    id: notice.id,
    domainId: notice.domainId,
    taskId: `${SESSION_NOTICE_TASK_ID_PREFIX}${notice.sessionId}`,
    originSessionId: notice.sessionId,
    taskCode: formatSessionNoticeCode(notice),
    taskTitle: notice.sessionTitle,
    taskStatus: notice.outcome === 'failed' ? 'failed' : 'verifying',
    currentTaskStatus: notice.outcome === 'failed' ? 'failed' : 'verifying',
    taskTier: 'simple',
    outcome: notice.outcome === 'failed' ? 'failed' : 'awaiting_action',
    headline: notice.headline,
    summaryMarkdown: notice.previewMarkdown,
    artifacts: [],
    followUpHint:
      notice.outcome === 'failed'
        ? '该会话本轮执行失败：可直接在此回复重试，或按 v 切回会话查看。'
        : '该会话本轮已完成：可直接在此回复继续，或按 v 切回会话查看。',
    quickActions,
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: notice.durationMs,
    createdAt: notice.createdAt,
    updatedAt: notice.updatedAt,
  };
}

/**
 * Mode-agnostic, session-agnostic global notification center unifying:
 * 1. Persistent `TaskHandoffView` records from `TaskHandoffService` (background Tasks)
 * 2. Live in-memory `SessionNotificationItem` notices from non-focused running Sessions
 *    (Sage / Orchestrator / Chat) completing or failing a turn.
 *
 * Consumers (Composer Action Strip, StatusLine, Task Inbox `Ctrl+N`, `$do`) render and
 * dispose notifications identically regardless of which mode or session is currently focused.
 */
export class NotificationService {
  private readonly sessionNoticesBySessionId = new Map<string, SessionNotificationItem>();
  private readonly listeners = new Set<(event: NotificationEvent) => void>();
  private readonly unsubscribeHandoffs: () => void;

  constructor(
    private readonly domains: DomainService,
    private readonly handoffs: TaskHandoffService,
  ) {
    this.unsubscribeHandoffs = this.handoffs.subscribe((ev) => {
      const domainId = ev.kind === 'created' ? ev.handoff.domainId : ev.domainId;
      this.emit({ kind: 'updated', domainId });
    });
  }

  close(): void {
    this.unsubscribeHandoffs();
    this.listeners.clear();
  }

  subscribe(listener: (event: NotificationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: NotificationEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt notifications
      }
    }
  }

  recordSessionNotice(input: RecordSessionNoticeInput): SessionNotificationItem {
    const now = new Date().toISOString();
    const rawBody =
      input.outcome === 'failed'
        ? input.error?.trim() || '会话执行失败'
        : input.replyText?.trim() || '会话本轮回复已完成';
    const headline =
      input.outcome === 'failed'
        ? clipInline(`执行失败：${rawBody}`, 100)
        : clipInline(rawBody, 100);
    const previewMarkdown =
      rawBody.length > 2400 ? `${rawBody.slice(0, 2399).trimEnd()}…` : rawBody;

    const existing = this.sessionNoticesBySessionId.get(input.sessionId);
    const item: SessionNotificationItem = {
      id: existing?.id ?? `sntc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      domainId: input.domainId,
      sessionId: input.sessionId,
      sessionKind: input.sessionKind,
      sessionTitle: input.sessionTitle,
      outcome: input.outcome,
      headline,
      previewMarkdown,
      durationMs: input.durationMs ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.sessionNoticesBySessionId.set(input.sessionId, item);
    this.emit({ kind: 'session_notice_created', notice: item });
    return item;
  }

  dismissForSession(sessionId: string): boolean {
    const existing = this.sessionNoticesBySessionId.get(sessionId);
    if (!existing) return false;
    this.sessionNoticesBySessionId.delete(sessionId);
    this.emit({ kind: 'updated', domainId: existing.domainId });
    return true;
  }

  dismissSessionNotice(noticeIdOrSessionId: string): boolean {
    if (this.sessionNoticesBySessionId.has(noticeIdOrSessionId)) {
      return this.dismissForSession(noticeIdOrSessionId);
    }
    for (const [sid, item] of this.sessionNoticesBySessionId.entries()) {
      if (item.id === noticeIdOrSessionId) {
        this.sessionNoticesBySessionId.delete(sid);
        this.emit({ kind: 'updated', domainId: item.domainId });
        return true;
      }
    }
    return false;
  }

  getSessionNotice(sessionId: string): SessionNotificationItem | undefined {
    return this.sessionNoticesBySessionId.get(sessionId);
  }

  listSessionNotices(domainSlug?: string): SessionNotificationItem[] {
    const domain = domainSlug ? this.domains.resolve(domainSlug) : undefined;
    const out: SessionNotificationItem[] = [];
    for (const item of this.sessionNoticesBySessionId.values()) {
      if (domain && item.domainId !== domain.id) continue;
      out.push(item);
    }
    out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return out;
  }

  /**
   * Lists ALL pending notifications (Task handoffs + unread non-focused Session notices)
   * across all modes and sessions within the domain (or globally if `allDomains` is true).
   */
  listAllPending(options?: {
    readonly domainSlug?: string;
    readonly limit?: number;
  }): GlobalInboxItem[] {
    const domain = this.domains.resolve(options?.domainSlug);
    const limit = options?.limit ?? 40;
    const handoffs = this.handoffs.listPending(domain.slug, limit);
    const sessionNotices = this.listSessionNotices(domain.slug);

    const items: GlobalInboxItem[] = [
      ...handoffs.map(
        (handoff): GlobalInboxItem => ({
          kind: 'task_handoff',
          id: handoff.id,
          domainId: handoff.domainId,
          createdAt: handoff.createdAt,
          updatedAt: handoff.updatedAt,
          hasAlert: handoff.outcome === 'failed' || handoff.outcome === 'blocked',
          handoff,
        }),
      ),
      ...sessionNotices.map(
        (notice): GlobalInboxItem => ({
          kind: 'session_notice',
          id: notice.id,
          domainId: notice.domainId,
          createdAt: notice.createdAt,
          updatedAt: notice.updatedAt,
          hasAlert: notice.outcome === 'failed',
          notice,
        }),
      ),
    ];

    items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return items.slice(0, limit);
  }

  listAllPendingAsHandoffViews(options?: {
    readonly domainSlug?: string;
    readonly limit?: number;
  }): TaskHandoffView[] {
    return this.listAllPending(options).map((item) =>
      item.kind === 'task_handoff' ? item.handoff : sessionNoticeToHandoffView(item.notice),
    );
  }

  getPendingCount(domainSlug?: string): number {
    return this.listAllPending({ ...(domainSlug ? { domainSlug } : {}) }).length;
  }

  hasPendingAlert(domainSlug?: string): boolean {
    return this.listAllPending({ ...(domainSlug ? { domainSlug } : {}) }).some((i) => i.hasAlert);
  }
}
