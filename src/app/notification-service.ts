import type { HandoffInterruptLevel, SessionHandoffView } from '../domain/types.js';
import type { DomainService } from './domain-service.js';
import {
  classifyHandoffInterruptLevel,
  type SessionHandoffService,
} from './session-handoff-service.js';

export type NotificationEvent = {
  readonly kind: 'updated';
  readonly domainId?: string;
  readonly handoff?: SessionHandoffView;
};

/**
 * Clean, mode-agnostic global notification facade directly backed by persistent
 * `SessionHandoff` records from `SessionHandoffService`.
 */
export class NotificationService {
  private readonly listeners = new Set<(event: NotificationEvent) => void>();
  private readonly unsubscribeHandoffs: () => void;

  constructor(
    private readonly domains: DomainService,
    private readonly handoffs: SessionHandoffService,
  ) {
    this.unsubscribeHandoffs = this.handoffs.subscribe((ev) => {
      if (ev.kind === 'created') {
        this.emit({ kind: 'updated', domainId: ev.handoff.domainId, handoff: ev.handoff });
      } else if (ev.kind === 'updated') {
        this.emit({ kind: 'updated', domainId: ev.domainId });
      }
      // Deliberately ignore `enriched` events so async summary enrichment never fires duplicate finish notifications.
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

  listAllPending(options?: {
    readonly domainSlug?: string;
    readonly limit?: number;
  }): SessionHandoffView[] {
    const domain = this.domains.resolve(options?.domainSlug);
    return this.handoffs.listPending(domain.slug, options?.limit ?? 40);
  }

  getPendingCount(domainSlug?: string): number {
    return this.listAllPending({ ...(domainSlug ? { domainSlug } : {}) }).length;
  }

  hasPendingAlert(domainSlug?: string): boolean {
    return this.listAllPending({ ...(domainSlug ? { domainSlug } : {}) }).some(
      (h) => h.outcome === 'failed' || h.outcome === 'blocked',
    );
  }

  listByInterruptLevel(
    level: HandoffInterruptLevel,
    options?: {
      readonly domainSlug?: string;
      readonly limit?: number;
    },
  ): SessionHandoffView[] {
    if (level === 'L0') return [];
    const fetchLimit =
      options?.limit !== undefined ? Math.max(options.limit * 2, 200) : 200;
    const matched = this.listAllPending({
      ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
      limit: fetchLimit,
    }).filter((h) => classifyHandoffInterruptLevel(h) === level);
    return options?.limit !== undefined ? matched.slice(0, options.limit) : matched;
  }

  getInterruptCount(domainSlug?: string): number {
    return this.listByInterruptLevel('L2', {
      ...(domainSlug ? { domainSlug } : {}),
    }).length;
  }
}
