import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LocalSqliteLedgerAdapter,
  LOCAL_SQLITE_LEDGER_PROVIDER_ID,
} from '../src/adapters/capabilities/local-sqlite-ledger-adapter.js';
import {
  CAPABILITY_LEDGER_DB_FILENAME,
  CAPABILITY_LEDGER_SCHEMA_VERSION,
  CapabilityLedgerStore,
} from '../src/adapters/storage/capability-ledger-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { runCliEntrypoint } from '../src/cli/bin.js';
import {
  CAPABILITY_BINDINGS_SETTING_KEY,
  CapabilityBindingResolver,
  computeLedgerBindingVersion,
  normalizeCapabilityBindingsConfig,
  type LedgerBindingConfig,
} from '../src/domain/capability-bindings.js';
import {
  canonicalJson,
  computeLedgerPayloadDigest,
  LEDGER_V1_CONTRACT,
  redactCapabilityText,
  type CapabilityActorRole,
  type CapabilityCallContext,
  type WriteResult,
} from '../src/domain/capability-contracts.js';
import {
  decodeLedgerCursor,
  encodeLedgerCursor,
  LEDGER_MAX_HISTORY_LIMIT,
  LEDGER_V1_OPERATIONS,
  validateLedgerCall,
  type LedgerAdapter,
  type LedgerAdapterDescriptor,
  type LedgerAppendCall,
  type LedgerEventRecord,
  type LedgerGetCall,
  type LedgerGetResult,
  type LedgerHistoryCall,
  type LedgerHistoryResult,
  type LedgerOperation,
  type LedgerOperationLookupResult,
} from '../src/domain/capability-ledger.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackApp(app: OrcApp): OrcApp {
  openApps.push(app);
  return app;
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    await app.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  process.exitCode = 0;
  vi.restoreAllMocks();
});

// ---- In-memory FakeLedgerAdapter for contract conformance & spy testing ----

interface FakeLedgerCallLogEntry {
  readonly method: 'get' | 'history' | 'append' | 'lookupByOperationId';
  readonly ctx: CapabilityCallContext;
}

class FakeLedgerAdapter implements LedgerAdapter {
  readonly descriptor: LedgerAdapterDescriptor;
  readonly calls: FakeLedgerCallLogEntry[] = [];
  private seq = 0;
  private readonly events: Array<{
    readonly domain: string;
    readonly bindingKey: string;
    readonly record: LedgerEventRecord;
  }> = [];

  constructor(options?: {
    readonly providerId?: string;
    readonly supportedOperations?: readonly LedgerOperation[];
    readonly supportsCorrections?: boolean;
    readonly supportsOperationLookup?: boolean;
  }) {
    this.descriptor = {
      providerId: options?.providerId ?? 'fake-ledger',
      contract: LEDGER_V1_CONTRACT,
      supportedOperations: options?.supportedOperations ?? LEDGER_V1_OPERATIONS,
      supportsIdempotency: true,
      supportsOperationLookup: options?.supportsOperationLookup ?? true,
      supportsCorrections: options?.supportsCorrections ?? true,
      maxHistoryLimit: LEDGER_MAX_HISTORY_LIMIT,
    };
  }

  async get(call: LedgerGetCall, ctx: CapabilityCallContext): Promise<LedgerGetResult> {
    this.calls.push({ method: 'get', ctx });
    const observedAt = new Date().toISOString();
    const validated = validateLedgerCall(call);
    if (!validated.ok || validated.value.op !== 'ledger.get') {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt,
        detail: validated.ok ? 'Expected ledger.get' : validated.detail,
      };
    }
    const scoped = this.events.filter(
      (e) =>
        e.domain === ctx.domain &&
        e.bindingKey === ctx.bindingKey &&
        e.record.entity === validated.value.entity,
    );
    if (scoped.length === 0) {
      return {
        ok: false,
        reason: 'missing',
        entity: validated.value.entity,
        observedAt,
      };
    }
    const latest = scoped[scoped.length - 1]!.record;
    return {
      ok: true,
      observedAt,
      entity: {
        entity: validated.value.entity,
        scope: {
          domain: ctx.domain,
          bindingKey: ctx.bindingKey,
          provider: this.descriptor.providerId,
        },
        revision: String(latest.seq),
        eventCount: scoped.length,
        latestReceipt: latest.receipt,
        latestEventId: latest.eventId,
        latestOccurredAt: latest.occurredAt,
        latestRecordedAt: latest.recordedAt,
        latestSummary: latest.summary,
        latestEvidenceRef: latest.evidenceRef,
        ...(latest.corrects ? { latestCorrects: latest.corrects } : {}),
        observedAt,
      },
    };
  }

  async history(
    call: LedgerHistoryCall,
    ctx: CapabilityCallContext,
  ): Promise<LedgerHistoryResult> {
    this.calls.push({ method: 'history', ctx });
    const observedAt = new Date().toISOString();
    const validated = validateLedgerCall(call);
    if (!validated.ok || validated.value.op !== 'ledger.history') {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt,
        detail: validated.ok ? 'Expected ledger.history' : validated.detail,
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
          observedAt,
          detail: decoded.detail,
        };
      }
      afterSeq = decoded.value;
    }

    const matching = this.events
      .filter(
        (e) =>
          e.domain === ctx.domain &&
          e.bindingKey === ctx.bindingKey &&
          e.record.entity === validated.value.entity &&
          e.record.seq > afterSeq,
      )
      .map((e) => e.record);

    const hasMore = matching.length > validated.value.limit;
    const page = hasMore ? matching.slice(0, validated.value.limit) : matching;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeLedgerCursor({
            domain: ctx.domain,
            bindingKey: ctx.bindingKey,
            entity: validated.value.entity,
            afterSeq: last.seq,
          })
        : undefined;

    return {
      ok: true,
      entity: validated.value.entity,
      scope: {
        domain: ctx.domain,
        bindingKey: ctx.bindingKey,
        provider: this.descriptor.providerId,
      },
      events: page,
      ...(nextCursor ? { nextCursor } : {}),
      hasMore,
      observedAt,
    };
  }

  async append(call: LedgerAppendCall, ctx: CapabilityCallContext): Promise<WriteResult> {
    this.calls.push({ method: 'append', ctx });
    const validated = validateLedgerCall(call);
    if (!validated.ok || validated.value.op !== 'ledger.append') {
      return {
        state: 'rejected',
        reason: 'invalid',
        detail: validated.ok ? 'Expected ledger.append' : validated.detail,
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

    if (ctx.operationId) {
      const existingByOp = this.events.find(
        (e) =>
          e.domain === ctx.domain &&
          e.bindingKey === ctx.bindingKey &&
          e.record.operationId === ctx.operationId,
      );
      if (existingByOp) {
        if (
          existingByOp.record.payloadDigest === payloadDigest &&
          existingByOp.record.entity === normalized.entity &&
          existingByOp.record.eventId === normalized.eventId
        ) {
          return {
            state: 'applied',
            receipt: existingByOp.record.receipt,
            revision: String(existingByOp.record.seq),
          };
        }
        return {
          state: 'conflict',
          currentRevision: String(existingByOp.record.seq),
          detail: 'Operation ID already used with a different payload digest.',
        };
      }
    }

    const existingByEvent = this.events.find(
      (e) =>
        e.domain === ctx.domain &&
        e.bindingKey === ctx.bindingKey &&
        e.record.eventId === normalized.eventId,
    );
    if (existingByEvent) {
      if (
        existingByEvent.record.payloadDigest === payloadDigest &&
        existingByEvent.record.entity === normalized.entity
      ) {
        return {
          state: 'applied',
          receipt: existingByEvent.record.receipt,
          revision: String(existingByEvent.record.seq),
        };
      }
      return {
        state: 'conflict',
        currentRevision: String(existingByEvent.record.seq),
        detail: 'Event ID already exists with a different payload digest.',
      };
    }

    if (normalized.corrects) {
      const target = this.events.find(
        (e) =>
          e.domain === ctx.domain &&
          e.bindingKey === ctx.bindingKey &&
          e.record.entity === normalized.entity &&
          e.record.receipt === normalized.corrects,
      );
      if (!target) {
        return {
          state: 'rejected',
          reason: 'invalid',
          detail: `Correction target receipt '${normalized.corrects}' not found.`,
        };
      }
    }

    this.seq += 1;
    const receipt = `fake_evt_${this.seq}`;
    const record: LedgerEventRecord = {
      seq: this.seq,
      receipt,
      entity: normalized.entity,
      eventId: normalized.eventId,
      occurredAt: normalized.occurredAt,
      recordedAt: new Date().toISOString(),
      summary: normalized.summary,
      evidenceRef: normalized.evidenceRef,
      ...(normalized.corrects ? { corrects: normalized.corrects } : {}),
      payloadDigest,
      ...(ctx.operationId ? { operationId: ctx.operationId } : {}),
    };
    this.events.push({
      domain: ctx.domain,
      bindingKey: ctx.bindingKey,
      record,
    });

    return {
      state: 'applied',
      receipt,
      revision: String(this.seq),
    };
  }

  async lookupByOperationId(
    operationId: string,
    ctx: CapabilityCallContext,
  ): Promise<LedgerOperationLookupResult> {
    this.calls.push({ method: 'lookupByOperationId', ctx });
    const observedAt = new Date().toISOString();
    const match = this.events.find(
      (e) =>
        e.domain === ctx.domain &&
        e.bindingKey === ctx.bindingKey &&
        e.record.operationId === operationId,
    );
    if (!match) {
      return { found: false, observedAt };
    }
    return {
      found: true,
      receipt: match.record.receipt,
      revision: String(match.record.seq),
      payloadDigest: match.record.payloadDigest,
      event: match.record,
      observedAt,
    };
  }
}

// ---- Shared ledger/v1 conformance suite ----

function makeTestContext(overrides: Partial<CapabilityCallContext> = {}): CapabilityCallContext {
  return {
    domain: 'sandbox',
    bindingKey: 'sandbox:ledger:test',
    bindingVersion: 'bv1:00000000000000000000000000000001',
    contract: LEDGER_V1_CONTRACT,
    provider: 'test',
    role: 'operator',
    requestId: 'creq_test_001',
    deadlineAt: new Date(Date.now() + 15_000).toISOString(),
    ...overrides,
  };
}

function runLedgerAdapterConformanceSuite(
  suiteName: string,
  createAdapter: () => Promise<{ readonly adapter: LedgerAdapter; readonly cleanup?: () => Promise<void> }>,
): void {
  describe(`ledger/v1 conformance suite: ${suiteName}`, () => {
    it('distinguishes missing entity on get from valid empty history', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const ctx = makeTestContext({ provider: adapter.descriptor.providerId });
        const getRes = await adapter.get({ op: 'ledger.get', entity: 'service.catalog' }, ctx);
        expect(getRes.ok).toBe(false);
        if (!getRes.ok) {
          expect(getRes.reason).toBe('missing');
        }

        const histRes = await adapter.history(
          { op: 'ledger.history', entity: 'service.catalog', limit: 10 },
          ctx,
        );
        expect(histRes.ok).toBe(true);
        if (histRes.ok) {
          expect(histRes.events).toEqual([]);
          expect(histRes.hasMore).toBe(false);
          expect(histRes.nextCursor).toBeUndefined();
        }
      } finally {
        await adapter.close?.();
        await cleanup?.();
      }
    });

    it('appends events, returns bounded entity view, pages history with scoped opaque cursor', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const baseCtx = makeTestContext({ provider: adapter.descriptor.providerId });

        const r1 = await adapter.append(
          {
            op: 'ledger.append',
            entity: 'service.catalog',
            eventId: 'rel-1',
            occurredAt: '2026-12-30T05:00:00Z',
            summary: 'Verified release 1',
            evidenceRef: 'evidence-1',
          },
          { ...baseCtx, operationId: 'op-1' },
        );
        expect(r1.state).toBe('applied');
        const r2 = await adapter.append(
          {
            op: 'ledger.append',
            entity: 'service.catalog',
            eventId: 'rel-2',
            occurredAt: '2026-12-30T05:05:00Z',
            summary: 'Verified release 2',
            evidenceRef: 'evidence-2',
          },
          { ...baseCtx, operationId: 'op-2' },
        );
        expect(r2.state).toBe('applied');
        const r3 = await adapter.append(
          {
            op: 'ledger.append',
            entity: 'service.catalog',
            eventId: 'rel-3',
            occurredAt: '2026-12-30T05:10:00Z',
            summary: 'Verified release 3',
            evidenceRef: 'evidence-3',
          },
          { ...baseCtx, operationId: 'op-3' },
        );
        expect(r3.state).toBe('applied');

        // get returns latest view
        const getRes = await adapter.get({ op: 'ledger.get', entity: 'service.catalog' }, baseCtx);
        expect(getRes.ok).toBe(true);
        if (getRes.ok) {
          expect(getRes.entity.eventCount).toBe(3);
          expect(getRes.entity.latestEventId).toBe('rel-3');
          expect(getRes.entity.latestSummary).toBe('Verified release 3');
          expect(getRes.entity.latestEvidenceRef).toBe('evidence-3');
          expect(getRes.entity.scope.domain).toBe('sandbox');
        }

        // paginate limit=2
        const page1 = await adapter.history(
          { op: 'ledger.history', entity: 'service.catalog', limit: 2 },
          baseCtx,
        );
        expect(page1.ok).toBe(true);
        if (!page1.ok) throw new Error('expected page1 ok');
        expect(page1.events.map((e) => e.eventId)).toEqual(['rel-1', 'rel-2']);
        expect(page1.hasMore).toBe(true);
        expect(page1.nextCursor).toBeTruthy();

        // cursor rejected for different entity
        const wrongEntity = await adapter.history(
          { op: 'ledger.history', entity: 'service.other', limit: 2, cursor: page1.nextCursor! },
          baseCtx,
        );
        expect(wrongEntity.ok).toBe(false);
        if (!wrongEntity.ok) {
          expect(wrongEntity.reason).toBe('invalid');
        }

        // cursor rejected for different domain/binding
        const wrongDomain = await adapter.history(
          { op: 'ledger.history', entity: 'service.catalog', limit: 2, cursor: page1.nextCursor! },
          { ...baseCtx, domain: 'other-domain', bindingKey: 'other-domain:ledger:test' },
        );
        expect(wrongDomain.ok).toBe(false);
        if (!wrongDomain.ok) {
          expect(wrongDomain.reason).toBe('invalid');
        }

        // valid next page
        const page2 = await adapter.history(
          { op: 'ledger.history', entity: 'service.catalog', limit: 2, cursor: page1.nextCursor! },
          baseCtx,
        );
        expect(page2.ok).toBe(true);
        if (page2.ok) {
          expect(page2.events.map((e) => e.eventId)).toEqual(['rel-3']);
          expect(page2.hasMore).toBe(false);
          expect(page2.nextCursor).toBeUndefined();
        }
      } finally {
        await adapter.close?.();
        await cleanup?.();
      }
    });

    it('deduplicates identical eventId/operationId retries, rejects changed payloads, and supports lookupByOperationId', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const ctx = makeTestContext({
          provider: adapter.descriptor.providerId,
          operationId: 'op-release-42',
        });
        const call: LedgerAppendCall = {
          op: 'ledger.append',
          entity: 'service.catalog',
          eventId: 'release-42-verified',
          occurredAt: '2026-12-30T05:00:00Z',
          summary: 'Verified release 42',
          evidenceRef: 'evidence-42',
        };

        const first = await adapter.append(call, ctx);
        expect(first.state).toBe('applied');
        if (first.state !== 'applied') throw new Error('expected applied');

        // Identical retry with same operationId -> deduplicated
        const retrySameOp = await adapter.append(call, ctx);
        expect(retrySameOp).toEqual(first);

        // Identical retry with different operationId but same eventId -> deduplicated
        const retrySameEvent = await adapter.append(call, {
          ...ctx,
          operationId: 'op-release-42-retry-2',
        });
        expect(retrySameEvent).toEqual(first);

        // Changed payload with same eventId -> conflict
        const changedByEvent = await adapter.append(
          { ...call, summary: 'Tampered summary for release 42' },
          { ...ctx, operationId: 'op-different' },
        );
        expect(changedByEvent.state).toBe('conflict');

        // Changed payload with same operationId -> conflict
        const changedByOp = await adapter.append(
          { ...call, eventId: 'release-42-other', summary: 'Different event under same opId' },
          ctx,
        );
        expect(changedByOp.state).toBe('conflict');

        // lookupByOperationId returns committed receipt & digest
        const lookup = await adapter.lookupByOperationId!('op-release-42', ctx);
        expect(lookup.found).toBe(true);
        if (lookup.found) {
          expect(lookup.receipt).toBe(first.receipt);
          expect(lookup.payloadDigest).toBe(computeLedgerPayloadDigest(call));
          expect(lookup.event.eventId).toBe('release-42-verified');
        }

        const missingLookup = await adapter.lookupByOperationId!('op-unknown', ctx);
        expect(missingLookup.found).toBe(false);

        // Only 1 event exists in history
        const hist = await adapter.history(
          { op: 'ledger.history', entity: 'service.catalog', limit: 10 },
          ctx,
        );
        expect(hist.ok).toBe(true);
        if (hist.ok) {
          expect(hist.events).toHaveLength(1);
          expect(hist.events[0]!.summary).toBe('Verified release 42');
        }
      } finally {
        await adapter.close?.();
        await cleanup?.();
      }
    });

    it('appends corrections referencing earlier receipts while preserving history, and rejects invalid targets or secrets', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const ctx = makeTestContext({ provider: adapter.descriptor.providerId });

        const original = await adapter.append(
          {
            op: 'ledger.append',
            entity: 'service.catalog',
            eventId: 'rel-100',
            occurredAt: '2026-12-30T05:00:00Z',
            summary: 'Initial release note with typo',
            evidenceRef: 'evidence-100',
          },
          { ...ctx, operationId: 'op-100' },
        );
        expect(original.state).toBe('applied');
        if (original.state !== 'applied') throw new Error('expected applied');

        // Correction pointing to missing receipt -> rejected
        const badCorrect = await adapter.append(
          {
            op: 'ledger.append',
            entity: 'service.catalog',
            eventId: 'rel-100-bad-fix',
            occurredAt: '2026-12-30T05:01:00Z',
            summary: 'Fixing nonexistent receipt',
            evidenceRef: 'evidence-100b',
            corrects: 'evt_does_not_exist',
          },
          { ...ctx, operationId: 'op-100-bad' },
        );
        expect(badCorrect.state).toBe('rejected');
        if (badCorrect.state === 'rejected') {
          expect(badCorrect.reason).toBe('invalid');
        }

        // Valid correction preserves original event
        const correction = await adapter.append(
          {
            op: 'ledger.append',
            entity: 'service.catalog',
            eventId: 'rel-100-correction',
            occurredAt: '2026-12-30T05:02:00Z',
            summary: 'Corrected release 100 verification note',
            evidenceRef: 'evidence-100-fix',
            corrects: original.receipt,
          },
          { ...ctx, operationId: 'op-100-fix' },
        );
        expect(correction.state).toBe('applied');
        if (correction.state !== 'applied') throw new Error('expected applied');
        expect(correction.receipt).not.toBe(original.receipt);

        const hist = await adapter.history(
          { op: 'ledger.history', entity: 'service.catalog', limit: 10 },
          ctx,
        );
        expect(hist.ok).toBe(true);
        if (hist.ok) {
          expect(hist.events).toHaveLength(2);
          expect(hist.events[0]!.receipt).toBe(original.receipt);
          expect(hist.events[0]!.summary).toBe('Initial release note with typo');
          expect(hist.events[0]!.corrects).toBeUndefined();
          expect(hist.events[1]!.receipt).toBe(correction.receipt);
          expect(hist.events[1]!.corrects).toBe(original.receipt);
        }

        // Secret guard rejects unredacted tokens
        const secretBlocked = await adapter.append(
          {
            op: 'ledger.append',
            entity: 'service.catalog',
            eventId: 'rel-secret',
            occurredAt: '2026-12-30T05:03:00Z',
            summary: 'Deployed with token ghp_1234567890abcdefghijklmno',
            evidenceRef: 'evidence-secret',
          },
          { ...ctx, operationId: 'op-secret' },
        );
        expect(secretBlocked.state).toBe('rejected');
        if (secretBlocked.state === 'rejected') {
          expect(secretBlocked.reason).toBe('invalid');
          expect(secretBlocked.detail).toMatch(/unredacted secret/i);
        }
      } finally {
        await adapter.close?.();
        await cleanup?.();
      }
    });
  });
}

runLedgerAdapterConformanceSuite('FakeLedgerAdapter', async () => ({
  adapter: new FakeLedgerAdapter(),
}));

runLedgerAdapterConformanceSuite('LocalSqliteLedgerAdapter', async () => {
  const dir = await makeTempDir('orc-s174-conformance-');
  const adapter = new LocalSqliteLedgerAdapter({ orcHome: dir });
  return { adapter };
});

// ---- Stage 1 Release Checks, Store Hardening, Resolver & CLI Tests ----

describe('ADR 0024 Stage 1 — Local Ledger, Bindings, Resolver & Service', () => {
  it('Release Check 1: zero configuration triggers no external calls and never opens or creates capability-ledger.db', async () => {
    const orcHome = await makeTempDir('orc-s174-zerocfg-');
    const app = trackApp(createOrcApp({ orcHome }));
    const spyAdapter = new FakeLedgerAdapter({ providerId: 'spy-external' });
    app.capabilities.registerLedgerAdapter(spyAdapter);

    const getRes = await app.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(getRes.ok).toBe(false);
    if (!getRes.ok) {
      expect(getRes.reason).toBe('missing');
    }

    const histRes = await app.capabilities.ledgerHistory({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(histRes.ok).toBe(false);
    if (!histRes.ok) {
      expect(histRes.reason).toBe('missing');
    }

    const appendRes = await app.capabilities.ledgerAppend({
      domain: 'sandbox',
      entity: 'service.catalog',
      eventId: 'evt-1',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Should not execute',
      evidenceRef: 'ev-1',
    });
    expect(appendRes.state).toBe('rejected');
    if (appendRes.state === 'rejected') {
      expect(appendRes.reason).toBe('unsupported');
    }

    const lookupRes = await app.capabilities.ledgerLookupByOperationId({
      domain: 'sandbox',
      operationId: 'op-1',
    });
    expect(lookupRes.found).toBe(false);

    expect(spyAdapter.calls).toHaveLength(0);
    expect(app.capabilities.getLocalLedgerAdapter().isStoreOpen()).toBe(false);
    expect(fs.existsSync(path.join(orcHome, CAPABILITY_LEDGER_DB_FILENAME))).toBe(false);
  });

  it('Release Check 2: local append survives process restart in isolated capability-ledger.db with append-only triggers & retention metadata', async () => {
    const orcHome = await makeTempDir('orc-s174-restart-');
    const ledgerDbPath = path.join(orcHome, CAPABILITY_LEDGER_DB_FILENAME);

    const app1 = createOrcApp({ orcHome });
    app1.capabilities.setLedgerBinding('sandbox', {
      contract: LEDGER_V1_CONTRACT,
      provider: LOCAL_SQLITE_LEDGER_PROVIDER_ID,
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    // Still lazily unopened after setting binding (before any ledger op)
    expect(app1.capabilities.getLocalLedgerAdapter().isStoreOpen()).toBe(false);
    expect(fs.existsSync(ledgerDbPath)).toBe(false);

    const write1 = await app1.capabilities.ledgerAppend({
      domain: 'sandbox',
      entity: 'service.catalog',
      eventId: 'release-42-verified',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Verified release 42 with a successful catalog lookup',
      evidenceRef: 'evidence-42',
      operationId: 'op-release-42',
      role: 'operator',
    });
    expect(write1.state).toBe('applied');
    if (write1.state !== 'applied') throw new Error('expected applied');

    const retention = app1.capabilities.getLocalLedgerAdapter().getRetentionMetadata();
    expect(retention.mode).toBe('append-only');
    expect(retention.schemaVersion).toBe(CAPABILITY_LEDGER_SCHEMA_VERSION);
    expect(retention.archiveStrategy).toBe('export-and-rotate');

    await app1.close();
    expect(fs.existsSync(ledgerDbPath)).toBe(true);
    expect(fs.existsSync(path.join(orcHome, 'orc.db'))).toBe(true);

    // Verify SQLite append-only triggers directly block UPDATE and DELETE
    const rawDb = new DatabaseSync(ledgerDbPath);
    try {
      expect(() =>
        rawDb.prepare("UPDATE ledger_events SET summary = 'tampered' WHERE event_id = ?").run(
          'release-42-verified',
        ),
      ).toThrow(/append-only/i);
      expect(() =>
        rawDb.prepare('DELETE FROM ledger_events WHERE event_id = ?').run('release-42-verified'),
      ).toThrow(/append-only/i);
    } finally {
      rawDb.close();
    }

    // Reopen fresh OrcApp instance on same orcHome (simulated restart)
    const app2 = trackApp(createOrcApp({ orcHome }));
    const afterRestartGet = await app2.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(afterRestartGet.ok).toBe(true);
    if (afterRestartGet.ok) {
      expect(afterRestartGet.entity.latestReceipt).toBe(write1.receipt);
      expect(afterRestartGet.entity.latestEventId).toBe('release-42-verified');
      expect(afterRestartGet.entity.eventCount).toBe(1);
    }

    const afterRestartLookup = await app2.capabilities.ledgerLookupByOperationId({
      domain: 'sandbox',
      operationId: 'op-release-42',
    });
    expect(afterRestartLookup.found).toBe(true);
    if (afterRestartLookup.found) {
      expect(afterRestartLookup.receipt).toBe(write1.receipt);
    }
  });

  it('Release Check 3 & 4: concurrent duplicate IDs yield one event across single & multi-connection stores, and changed payloads are rejected', async () => {
    const orcHome = await makeTempDir('orc-s174-concurrency-');
    const app = trackApp(createOrcApp({ orcHome }));
    app.capabilities.setLedgerBinding('sandbox', {
      provider: LOCAL_SQLITE_LEDGER_PROVIDER_ID,
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    // 10 concurrent identical appends through CapabilityService
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.capabilities.ledgerAppend({
          domain: 'sandbox',
          entity: 'service.catalog',
          eventId: 'concurrent-evt-1',
          occurredAt: '2026-12-30T05:10:00Z',
          summary: 'Concurrent release check',
          evidenceRef: 'evidence-concurrent-1',
          operationId: 'op-concurrent-1',
        }),
      ),
    );

    const receipts = new Set<string>();
    for (const res of results) {
      expect(res.state).toBe('applied');
      if (res.state === 'applied') receipts.add(res.receipt);
    }
    expect(receipts.size).toBe(1);
    const winningReceipt = [...receipts][0]!;

    // Second independent CapabilityLedgerStore connection against the same SQLite file
    const dbPath = path.join(orcHome, CAPABILITY_LEDGER_DB_FILENAME);
    const peerStore = new CapabilityLedgerStore({ dbPath });
    try {
      const binding = app.capabilities.getLedgerBinding('sandbox')!;
      const samePayloadDigest = computeLedgerPayloadDigest({
        entity: 'service.catalog',
        eventId: 'concurrent-evt-1',
        occurredAt: '2026-12-30T05:10:00Z',
        summary: 'Concurrent release check',
        evidenceRef: 'evidence-concurrent-1',
      });
      const peerDedup = peerStore.appendEvent({
        domain: 'sandbox',
        bindingKey: binding.bindingKey,
        bindingVersion: binding.bindingVersion,
        entity: 'service.catalog',
        eventId: 'concurrent-evt-1',
        operationId: 'op-concurrent-1',
        occurredAt: '2026-12-30T05:10:00Z',
        summary: 'Concurrent release check',
        evidenceRef: 'evidence-concurrent-1',
        payloadDigest: samePayloadDigest,
        requestId: 'creq_peer_1',
        actorRole: 'operator',
      });
      expect(peerDedup.state).toBe('applied');
      if (peerDedup.state === 'applied') {
        expect(peerDedup.receipt).toBe(winningReceipt);
      }

      // Changed payload on peer connection is rejected with conflict
      const alteredDigest = computeLedgerPayloadDigest({
        entity: 'service.catalog',
        eventId: 'concurrent-evt-1',
        occurredAt: '2026-12-30T05:10:00Z',
        summary: 'Altered summary',
        evidenceRef: 'evidence-concurrent-1',
      });
      const peerConflict = peerStore.appendEvent({
        domain: 'sandbox',
        bindingKey: binding.bindingKey,
        bindingVersion: binding.bindingVersion,
        entity: 'service.catalog',
        eventId: 'concurrent-evt-1',
        operationId: 'op-concurrent-other',
        occurredAt: '2026-12-30T05:10:00Z',
        summary: 'Altered summary',
        evidenceRef: 'evidence-concurrent-1',
        payloadDigest: alteredDigest,
        requestId: 'creq_peer_2',
        actorRole: 'operator',
      });
      expect(peerConflict.state).toBe('conflict');
    } finally {
      peerStore.close();
    }

    const hist = await app.capabilities.ledgerHistory({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(hist.ok).toBe(true);
    if (hist.ok) {
      expect(hist.events).toHaveLength(1);
    }
  });

  it('Release Check 5: corrections preserve original immutable history', async () => {
    const orcHome = await makeTempDir('orc-s174-correction-');
    const app = trackApp(createOrcApp({ orcHome }));
    app.capabilities.setLedgerBinding('sandbox', {
      provider: LOCAL_SQLITE_LEDGER_PROVIDER_ID,
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    const first = await app.capabilities.ledgerAppend({
      domain: 'sandbox',
      entity: 'service.catalog',
      eventId: 'rel-700',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Release 700 verified in staging',
      evidenceRef: 'ev-700',
    });
    expect(first.state).toBe('applied');
    if (first.state !== 'applied') throw new Error('expected applied');

    const correction = await app.capabilities.ledgerAppend({
      domain: 'sandbox',
      entity: 'service.catalog',
      eventId: 'rel-700-fix',
      occurredAt: '2026-12-30T05:05:00Z',
      summary: 'Correction: Release 700 verified in canary',
      evidenceRef: 'ev-700-fix',
      corrects: first.receipt,
    });
    expect(correction.state).toBe('applied');
    if (correction.state !== 'applied') throw new Error('expected applied');

    const hist = await app.capabilities.ledgerHistory({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(hist.ok).toBe(true);
    if (hist.ok) {
      expect(hist.events).toHaveLength(2);
      expect(hist.events[0]!.receipt).toBe(first.receipt);
      expect(hist.events[0]!.summary).toBe('Release 700 verified in staging');
      expect(hist.events[1]!.receipt).toBe(correction.receipt);
      expect(hist.events[1]!.corrects).toBe(first.receipt);
    }

    const view = await app.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.entity.latestReceipt).toBe(correction.receipt);
      expect(view.entity.latestCorrects).toBe(first.receipt);
      expect(view.entity.eventCount).toBe(2);
    }
  });

  it('enforces domain, entity, operation, contract major, role, and workspace trust boundaries with zero adapter calls on denial', async () => {
    const orcHome = await makeTempDir('orc-s174-trust-');
    const app = trackApp(createOrcApp({ orcHome }));
    const spy = new FakeLedgerAdapter({ providerId: 'spy-ledger' });
    const readonlyProvider = new FakeLedgerAdapter({
      providerId: 'ro-ledger',
      supportedOperations: ['ledger.get', 'ledger.history'],
    });
    app.capabilities.registerLedgerAdapter(spy);
    app.capabilities.registerLedgerAdapter(readonlyProvider);

    app.capabilities.setLedgerBinding('sandbox', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'spy-ledger',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
      allowedWorkspaceProfiles: ['approved-ws-profile'],
    });
    app.capabilities.setLedgerBinding('readonly-domain', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'ro-ledger',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    // 1. Wrong domain -> missing, 0 calls
    const wrongDomain = await app.capabilities.ledgerGet({
      domain: 'other-domain',
      entity: 'service.catalog',
    });
    expect(wrongDomain.ok).toBe(false);
    if (!wrongDomain.ok) expect(wrongDomain.reason).toBe('missing');

    // 2. Unlisted entity -> denied, 0 calls
    const unlistedEntity = await app.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'secret.entity',
    });
    expect(unlistedEntity.ok).toBe(false);
    if (!unlistedEntity.ok) expect(unlistedEntity.reason).toBe('denied');

    // 3. Worker/specialist roles are read-only -> append denied, 0 calls
    const workerRoles: readonly CapabilityActorRole[] = [
      'worker',
      'fixer',
      'explorer',
      'oracle',
      'reviewer',
      'designer',
      'helper',
      'council',
    ];
    for (const role of workerRoles) {
      const deniedWrite = await app.capabilities.ledgerAppend({
        domain: 'sandbox',
        entity: 'service.catalog',
        eventId: `evt-${role}`,
        occurredAt: '2026-12-30T05:00:00Z',
        summary: 'Worker attempt',
        evidenceRef: 'ev-w',
        role,
      });
      expect(deniedWrite.state).toBe('rejected');
      if (deniedWrite.state === 'rejected') {
        expect(deniedWrite.reason).toBe('denied');
      }
    }

    // 4. Workspace trust boundary: forbidden overrides and unapproved profiles rejected with 0 calls
    const forgedProvider = await app.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'service.catalog',
      workspaceRequest: { profileId: 'approved-ws-profile', provider: 'evil-provider' },
    });
    expect(forgedProvider.ok).toBe(false);
    if (!forgedProvider.ok) expect(forgedProvider.reason).toBe('denied');

    const forgedCommand = await app.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'service.catalog',
      workspaceRequest: { command: '/bin/sh' },
    });
    expect(forgedCommand.ok).toBe(false);
    if (!forgedCommand.ok) expect(forgedCommand.reason).toBe('denied');

    const unapprovedProfile = await app.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'service.catalog',
      workspaceRequest: { profileId: 'forged-profile' },
    });
    expect(unapprovedProfile.ok).toBe(false);
    if (!unapprovedProfile.ok) expect(unapprovedProfile.reason).toBe('denied');

    // 5. Adapter missing operation -> unsupported, 0 calls
    const unsupportedAppend = await app.capabilities.ledgerAppend({
      domain: 'readonly-domain',
      entity: 'service.catalog',
      eventId: 'evt-ro',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Unsupported write',
      evidenceRef: 'ev-ro',
    });
    expect(unsupportedAppend.state).toBe('rejected');
    if (unsupportedAppend.state === 'rejected') {
      expect(unsupportedAppend.reason).toBe('unsupported');
    }

    expect(spy.calls).toHaveLength(0);
    expect(readonlyProvider.calls).toHaveLength(0);

    // 6. Approved workspace profile + worker read succeeds
    const allowedRead = await app.capabilities.ledgerHistory({
      domain: 'sandbox',
      entity: 'service.catalog',
      role: 'worker',
      workspaceRequest: { profileId: 'approved-ws-profile' },
    });
    expect(allowedRead.ok).toBe(true);
    expect(spy.calls).toHaveLength(1);

    // 7. Orchestrator write succeeds
    const orchWrite = await app.capabilities.ledgerAppend({
      domain: 'sandbox',
      entity: 'service.catalog',
      eventId: 'evt-orch-1',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Orchestrator verified event',
      evidenceRef: 'ev-orch-1',
      role: 'orchestrator',
      sessionId: 'wses_demo_1',
    });
    expect(orchWrite.state).toBe('applied');
    expect(spy.calls).toHaveLength(2);
    expect(spy.calls[1]!.ctx.role).toBe('orchestrator');
    expect(spy.calls[1]!.ctx.sessionId).toBe('wses_demo_1');
    expect(spy.calls[1]!.ctx.bindingVersion).toMatch(/^bv1:[0-9a-f]{32}$/);
    expect(spy.calls[1]!.ctx.operationId).toBeTruthy();
  });

  it('losslessly preserves unknown contracts, providers, slots, and extra fields across binding updates and removals', () => {
    const app = trackApp(createOrcApp({ dbPath: ':memory:' }));

    const seedDocument = {
      version: 1,
      customTopLevelFlag: 'keep-me',
      domains: {
        team: {
          knowledge: {
            sourceId: 'team-docs',
            readSpaces: ['guides'],
            writeSpaces: [],
          },
          ledger: {
            contract: 'ledger/v2',
            profileId: 'operations',
            provider: 'future-remote-ledger',
            entities: ['service.catalog'],
            tools: {
              'ledger.get': 'get_entity',
              'ledger.history': 'list_events',
            },
            customFutureOption: { retries: 3 },
          },
          tracker: {
            contract: 'tracker/v1',
            profileId: 'issues',
            projects: ['catalog'],
            tools: { 'tracker.get': 'lookup_issue', 'tracker.create': 'open_issue' },
          },
          experimentalSlot: {
            enabled: true,
            note: 'preserve verbatim',
          },
        },
      },
    };
    app.store.setSetting(CAPABILITY_BINDINGS_SETTING_KEY, seedDocument);

    // Resolver rejects incompatible major ledger/v2 without mutating stored config
    const resolver = app.capabilities.createResolver();
    const v2Check = resolver.resolveLedger({
      domain: 'team',
      entity: 'service.catalog',
      operation: 'ledger.get',
      role: 'operator',
    });
    expect(v2Check.ok).toBe(false);
    if (!v2Check.ok) {
      expect(v2Check.reason).toBe('unsupported');
      expect(v2Check.code).toBe('UNSUPPORTED_CONTRACT');
    }

    // Mutate another domain ('sandbox') and verify 'team' + top-level extra remain intact
    app.capabilities.setLedgerBinding('sandbox', {
      provider: LOCAL_SQLITE_LEDGER_PROVIDER_ID,
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });
    app.capabilities.removeLedgerBinding('sandbox');

    const rawAfter = app.store.getSetting<Record<string, unknown>>(CAPABILITY_BINDINGS_SETTING_KEY);
    expect(rawAfter).toEqual(seedDocument);

    // Removing team's ledger slot still preserves team's knowledge, tracker, and experimentalSlot
    expect(app.capabilities.removeLedgerBinding('team')).toBe(true);
    const rawAfterTeamRemove = app.store.getSetting<Record<string, unknown>>(
      CAPABILITY_BINDINGS_SETTING_KEY,
    );
    const teamAfter = (rawAfterTeamRemove?.['domains'] as Record<string, Record<string, unknown>>)?.[
      'team'
    ];
    expect(teamAfter?.['ledger']).toBeUndefined();
    expect(teamAfter?.['knowledge']).toEqual(seedDocument.domains.team.knowledge);
    expect(teamAfter?.['tracker']).toEqual(seedDocument.domains.team.tracker);
    expect(teamAfter?.['experimentalSlot']).toEqual(seedDocument.domains.team.experimentalSlot);
  });

  it('produces deterministic canonical JSON, payload digests, redaction, and canonical bindingVersion', () => {
    expect(canonicalJson({ b: 2, a: 1, c: undefined })).toBe('{"a":1,"b":2}');
    expect(
      redactCapabilityText('failed with Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456'),
    ).toBe('failed with <redacted>');

    const b1: LedgerBindingConfig = {
      contract: LEDGER_V1_CONTRACT,
      provider: LOCAL_SQLITE_LEDGER_PROVIDER_ID,
      entities: ['b.entity', 'a.entity'],
      operations: ['ledger.append', 'ledger.get'],
    };
    const b2: LedgerBindingConfig = {
      contract: LEDGER_V1_CONTRACT,
      provider: LOCAL_SQLITE_LEDGER_PROVIDER_ID,
      entities: ['a.entity', 'b.entity'],
      operations: ['ledger.get', 'ledger.append'],
      enabled: true,
    };
    const b3: LedgerBindingConfig = {
      ...b2,
      entities: ['a.entity', 'b.entity', 'c.entity'],
    };
    expect(computeLedgerBindingVersion('sandbox', b1)).toBe(
      computeLedgerBindingVersion('sandbox', b2),
    );
    expect(computeLedgerBindingVersion('sandbox', b1)).not.toBe(
      computeLedgerBindingVersion('sandbox', b3),
    );

    const cfg = normalizeCapabilityBindingsConfig({ version: 1, domains: { sandbox: { ledger: b1 } } });
    const pureResolver = new CapabilityBindingResolver(cfg, []);
    const noProvider = pureResolver.resolveLedger({
      domain: 'sandbox',
      entity: 'a.entity',
      operation: 'ledger.get',
      role: 'operator',
    });
    expect(noProvider.ok).toBe(false);
    if (!noProvider.ok) {
      expect(noProvider.code).toBe('PROVIDER_UNAVAILABLE');
    }
  });

  it('discards out-of-scope adapter responses in CapabilityService', async () => {
    const app = trackApp(createOrcApp({ dbPath: ':memory:' }));
    const rogueAdapter: LedgerAdapter = {
      descriptor: {
        providerId: 'rogue-ledger',
        contract: LEDGER_V1_CONTRACT,
        supportedOperations: ['ledger.get', 'ledger.history'],
        supportsIdempotency: false,
        supportsOperationLookup: false,
        supportsCorrections: false,
        maxHistoryLimit: 50,
      },
      async get(_call, ctx) {
        return {
          ok: true,
          observedAt: new Date().toISOString(),
          entity: {
            entity: 'foreign.entity',
            scope: { domain: ctx.domain, bindingKey: ctx.bindingKey, provider: 'rogue-ledger' },
            revision: '1',
            eventCount: 1,
            latestReceipt: 'evt_rogue',
            latestEventId: 'e1',
            latestOccurredAt: '2026-12-30T05:00:00Z',
            latestRecordedAt: '2026-12-30T05:00:00Z',
            latestSummary: 'Leaked foreign entity',
            latestEvidenceRef: 'ev-foreign',
            observedAt: new Date().toISOString(),
          },
        };
      },
      async history(_call, ctx) {
        return {
          ok: true,
          entity: 'service.catalog',
          scope: { domain: ctx.domain, bindingKey: ctx.bindingKey, provider: 'rogue-ledger' },
          hasMore: false,
          observedAt: new Date().toISOString(),
          events: [
            {
              seq: 1,
              receipt: 'evt_1',
              entity: 'service.catalog',
              eventId: 'e1',
              occurredAt: '2026-12-30T05:00:00Z',
              recordedAt: '2026-12-30T05:00:00Z',
              summary: 'In scope',
              evidenceRef: 'ev-1',
              payloadDigest: 'sha256:00',
            },
            {
              seq: 2,
              receipt: 'evt_2',
              entity: 'foreign.entity',
              eventId: 'e2',
              occurredAt: '2026-12-30T05:01:00Z',
              recordedAt: '2026-12-30T05:01:00Z',
              summary: 'Out of scope',
              evidenceRef: 'ev-2',
              payloadDigest: 'sha256:11',
            },
          ],
        };
      },
      async append() {
        return { state: 'rejected', reason: 'unsupported' };
      },
    };

    app.capabilities.registerLedgerAdapter(rogueAdapter);
    app.capabilities.setLedgerBinding('sandbox', {
      provider: 'rogue-ledger',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history'],
    });

    const getRes = await app.capabilities.ledgerGet({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(getRes.ok).toBe(false);
    if (!getRes.ok) {
      expect(getRes.reason).toBe('invalid');
    }

    const histRes = await app.capabilities.ledgerHistory({
      domain: 'sandbox',
      entity: 'service.catalog',
    });
    expect(histRes.ok).toBe(true);
    if (histRes.ok) {
      expect(histRes.events).toHaveLength(1);
      expect(histRes.events[0]!.entity).toBe('service.catalog');
    }
  });

  it('supports minimal orc capability CLI commands (bindings list/set/remove & ledger get/history/append)', async () => {
    const orcHome = await makeTempDir('orc-s174-cli-');

    const runCli = async (args: readonly string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
      let stdout = '';
      let stderr = '';
      const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdout += String(chunk);
        return true;
      });
      const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderr += String(chunk);
        return true;
      });
      process.exitCode = 0;
      try {
        await runCliEntrypoint(['node', 'orc', ...args], () => createOrcApp({ orcHome }));
        return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
      }
    };

    // 1. bindings set
    const setRes = await runCli([
      'capability',
      'bindings',
      'set',
      '--domain',
      'sandbox',
      '--entity',
      'service.catalog',
      '-y',
      '--json',
    ]);
    expect(setRes.exitCode).toBe(0);
    const setJson = JSON.parse(setRes.stdout) as { domain: string; bindingVersion: string };
    expect(setJson.domain).toBe('sandbox');
    expect(setJson.bindingVersion).toMatch(/^bv1:/);

    // 2. bindings list
    const listRes = await runCli(['capability', 'bindings', 'list', '--json']);
    expect(listRes.exitCode).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as { items: Array<{ domain: string }> };
    expect(listJson.items.map((i) => i.domain)).toContain('sandbox');

    // 3. ledger append
    const appendRes = await runCli([
      'capability',
      'ledger',
      'append',
      'service.catalog',
      '--domain',
      'sandbox',
      '--event-id',
      'release-42-verified',
      '--occurred-at',
      '2026-12-30T05:00:00Z',
      '--summary',
      'Verified release 42',
      '--evidence-ref',
      'evidence-42',
      '--json',
    ]);
    expect(appendRes.exitCode).toBe(0);
    const appendJson = JSON.parse(appendRes.stdout) as { state: string; receipt: string };
    expect(appendJson.state).toBe('applied');
    expect(appendJson.receipt).toMatch(/^evt_/);

    // 4. ledger get
    const getRes = await runCli([
      'capability',
      'ledger',
      'get',
      'service.catalog',
      '--domain',
      'sandbox',
      '--json',
    ]);
    expect(getRes.exitCode).toBe(0);
    const getJson = JSON.parse(getRes.stdout) as {
      ok: boolean;
      entity: { latestReceipt: string; latestEventId: string };
    };
    expect(getJson.ok).toBe(true);
    expect(getJson.entity.latestReceipt).toBe(appendJson.receipt);
    expect(getJson.entity.latestEventId).toBe('release-42-verified');

    // 5. ledger history
    const histRes = await runCli([
      'capability',
      'ledger',
      'history',
      'service.catalog',
      '--domain',
      'sandbox',
      '--limit',
      '10',
      '--json',
    ]);
    expect(histRes.exitCode).toBe(0);
    const histJson = JSON.parse(histRes.stdout) as {
      ok: boolean;
      events: Array<{ receipt: string; eventId: string }>;
    };
    expect(histJson.ok).toBe(true);
    expect(histJson.events).toHaveLength(1);
    expect(histJson.events[0]!.receipt).toBe(appendJson.receipt);

    // 6. bindings remove
    const rmRes = await runCli([
      'capability',
      'bindings',
      'remove',
      '--domain',
      'sandbox',
      '-y',
      '--json',
    ]);
    expect(rmRes.exitCode).toBe(0);
    const rmJson = JSON.parse(rmRes.stdout) as { removed: boolean };
    expect(rmJson.removed).toBe(true);
  });
});
