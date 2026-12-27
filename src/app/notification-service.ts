import type { SessionHandoffView } from '../domain/types.js';
import type { DomainService } from './domain-service.js';
import type { SessionHandoffService } from './session-handoff-service.js';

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
      } else {
        this.emit({ kind: 'updated', domainId: ev.domainId });
      }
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
}
