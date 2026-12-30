import {
  computeLedgerPayloadDigest,
  LEDGER_V1_CONTRACT,
  type CapabilityCallContext,
  type WriteResult,
} from '../../domain/capability-contracts.js';
import {
  decodeLedgerCursor,
  LEDGER_MAX_HISTORY_LIMIT,
  LEDGER_V1_OPERATIONS,
  validateLedgerCall,
  type LedgerAdapter,
  type LedgerAdapterDescriptor,
  type LedgerAppendCall,
  type LedgerGetCall,
  type LedgerGetResult,
  type LedgerHistoryCall,
  type LedgerHistoryResult,
  type LedgerOperationLookupResult,
} from '../../domain/capability-ledger.js';
import {
  CapabilityLedgerStore,
  type CapabilityLedgerStoreOptions,
  type LedgerRetentionMetadata,
} from '../storage/capability-ledger-store.js';

export const LOCAL_SQLITE_LEDGER_PROVIDER_ID = 'local-sqlite' as const;

export const LOCAL_SQLITE_LEDGER_DESCRIPTOR: LedgerAdapterDescriptor = {
  providerId: LOCAL_SQLITE_LEDGER_PROVIDER_ID,
  contract: LEDGER_V1_CONTRACT,
  supportedOperations: LEDGER_V1_OPERATIONS,
  supportsIdempotency: true,
  supportsOperationLookup: true,
  supportsCorrections: true,
  maxHistoryLimit: LEDGER_MAX_HISTORY_LIMIT,
};

export interface LocalSqliteLedgerAdapterOptions extends CapabilityLedgerStoreOptions {
  readonly store?: CapabilityLedgerStore;
}

/**
 * Built-in local `ledger/v1` adapter backed by an isolated, lazily-opened SQLite database
 * (`<orcHome>/capability-ledger.db`). Performs zero network I/O and opens the database
 * only on the first ledger operation.
 */
export class LocalSqliteLedgerAdapter implements LedgerAdapter {
  readonly descriptor: LedgerAdapterDescriptor = LOCAL_SQLITE_LEDGER_DESCRIPTOR;
  private readonly store: CapabilityLedgerStore;
  private readonly ownsStore: boolean;

  constructor(options: LocalSqliteLedgerAdapterOptions = {}) {
    if (options.store) {
      this.store = options.store;
      this.ownsStore = false;
    } else {
      this.store = new CapabilityLedgerStore(options);
      this.ownsStore = true;
    }
  }

  get dbPath(): string {
    return this.store.dbPath;
  }

  isStoreOpen(): boolean {
    return this.store.isOpen();
  }

  getRetentionMetadata(): LedgerRetentionMetadata {
    return this.store.getRetentionMetadata();
  }

  getStore(): CapabilityLedgerStore {
    return this.store;
  }

  async get(call: LedgerGetCall, ctx: CapabilityCallContext): Promise<LedgerGetResult> {
    const validated = validateLedgerCall(call);
    if (!validated.ok || validated.value.op !== 'ledger.get') {
      return {
        ok: false,
        reason: 'invalid',
        entity: typeof call.entity === 'string' ? call.entity : '',
        observedAt: new Date().toISOString(),
        detail: validated.ok ? 'Expected ledger.get call.' : validated.detail,
      };
    }

    return this.store.getEntity({
      domain: ctx.domain,
      bindingKey: ctx.bindingKey,
      provider: this.descriptor.providerId,
      entity: validated.value.entity,
    });
  }

  async history(
    call: LedgerHistoryCall,
    ctx: CapabilityCallContext,
  ): Promise<LedgerHistoryResult> {
    const validated = validateLedgerCall(call);
    if (!validated.ok || validated.value.op !== 'ledger.history') {
      return {
        ok: false,
        reason: 'invalid',
        entity: typeof call.entity === 'string' ? call.entity : '',
        observedAt: new Date().toISOString(),
        detail: validated.ok ? 'Expected ledger.history call.' : validated.detail,
      };
    }

    let afterSeq = 0;
    if (validated.value.cursor !== undefined) {
      const decoded = decodeLedgerCursor(validated.value.cursor, {
        domain: ctx.domain,
        bindingKey: ctx.bindingKey,
        entity: validated.value.entity,
      });
      if (!decoded.ok) {
        return {
          ok: false,
          reason: 'invalid',
          entity: validated.value.entity,
          observedAt: new Date().toISOString(),
          detail: decoded.detail,
        };
      }
      afterSeq = decoded.value;
    }

    return this.store.getHistory({
      domain: ctx.domain,
      bindingKey: ctx.bindingKey,
      provider: this.descriptor.providerId,
      entity: validated.value.entity,
      afterSeq,
      limit: validated.value.limit,
    });
  }

  async append(call: LedgerAppendCall, ctx: CapabilityCallContext): Promise<WriteResult> {
    const validated = validateLedgerCall(call);
    if (!validated.ok || validated.value.op !== 'ledger.append') {
      return {
        state: 'rejected',
        reason: 'invalid',
        detail: validated.ok ? 'Expected ledger.append call.' : validated.detail,
      };
    }

    const normalized = validated.value;
    const payloadDigest = computeLedgerPayloadDigest({
      entity: normalized.entity,
      eventId: normalized.eventId,
      occurredAt: normalized.occurredAt,
      summary: normalized.summary,
      evidenceRef: normalized.evidenceRef,
      ...(normalized.corrects !== undefined ? { corrects: normalized.corrects } : {}),
    });

    return this.store.appendEvent({
      domain: ctx.domain,
      bindingKey: ctx.bindingKey,
      bindingVersion: ctx.bindingVersion,
      entity: normalized.entity,
      eventId: normalized.eventId,
      ...(ctx.operationId ? { operationId: ctx.operationId } : {}),
      occurredAt: normalized.occurredAt,
      summary: normalized.summary,
      evidenceRef: normalized.evidenceRef,
      ...(normalized.corrects !== undefined ? { corrects: normalized.corrects } : {}),
      payloadDigest,
      requestId: ctx.requestId,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      actorRole: ctx.role,
    });
  }

  async lookupByOperationId(
    operationId: string,
    ctx: CapabilityCallContext,
  ): Promise<LedgerOperationLookupResult> {
    const cleaned = typeof operationId === 'string' ? operationId.trim() : '';
    if (!cleaned) {
      return {
        found: false,
        observedAt: new Date().toISOString(),
      };
    }
    return this.store.lookupByOperationId({
      domain: ctx.domain,
      bindingKey: ctx.bindingKey,
      operationId: cleaned,
    });
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }
}
