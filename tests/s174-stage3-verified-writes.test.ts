import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  computeLedgerPayloadDigest,
  LEDGER_V1_CONTRACT,
  type CapabilityCallContext,
  type WriteResult,
} from '../src/domain/capability-contracts.js';
import {
  LEDGER_MAX_HISTORY_LIMIT,
  LEDGER_V1_OPERATIONS,
  type LedgerAdapter,
  type LedgerAdapterDescriptor,
  type LedgerAppendCall,
  type LedgerEventRecord,
  type LedgerGetCall,
  type LedgerGetResult,
  type LedgerHistoryCall,
  type LedgerHistoryResult,
  type LedgerJobStatusResult,
  type LedgerOperationLookupResult,
} from '../src/domain/capability-ledger.js';
import type {
  KnowledgeAdapter,
  KnowledgeJobState,
  KnowledgeJobStatusResult,
} from '../src/domain/knowledge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openServers: http.Server[] = [];

async function makeTempDir(prefix = 'orc-s174-stage3-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackApp(app: OrcApp): OrcApp {
  openApps.push(app);
  return app;
}

interface FaultyLedgerBehavior {
  mode:
    | 'apply'
    | 'apply_then_throw_lost_ack'
    | 'throw_before_apply'
    | 'return_pending_job'
    | 'return_conflict'
    | 'return_unknown';
  jobRef?: string;
  jobStates?: Array<{ state: 'pending' | 'running' | 'completed' | 'failed'; receipt?: string; detail?: string }>;
  delayMs?: number;
}

/**
 * Controllable in-memory ledger adapter for Stage 3 fault-injection testing:
 * crashes, lost acknowledgements, async jobs, conflicts, and non-idempotent backends.
 */
class FaultyTestLedgerAdapter implements LedgerAdapter {
  readonly descriptor: LedgerAdapterDescriptor;
  readonly events: LedgerEventRecord[] = [];
  readonly byOperationId = new Map<string, LedgerEventRecord>();
  appendCalls = 0;
  lookupCalls = 0;
  jobStatusCalls = 0;
  getCalls = 0;
  behavior: FaultyLedgerBehavior = { mode: 'apply' };
  private seq = 0;

  constructor(options: {
    readonly providerId: string;
    readonly supportsOperationLookup: boolean;
    readonly supportsIdempotency: boolean;
    readonly supportsJobStatus?: boolean;
  }) {
    this.descriptor = {
      providerId: options.providerId,
      contract: LEDGER_V1_CONTRACT,
      supportedOperations: LEDGER_V1_OPERATIONS,
      supportsIdempotency: options.supportsIdempotency,
      supportsOperationLookup: options.supportsOperationLookup,
      supportsCorrections: true,
      ...(options.supportsJobStatus ? { supportsJobStatus: true } : {}),
      maxHistoryLimit: LEDGER_MAX_HISTORY_LIMIT,
    };
  }

  async get(call: LedgerGetCall, ctx: CapabilityCallContext): Promise<LedgerGetResult> {
    this.getCalls += 1;
    const observedAt = new Date().toISOString();
    const matching = this.events.filter((e) => e.entity === call.entity);
    if (matching.length === 0) {
      return { ok: false, reason: 'missing', entity: call.entity, observedAt };
    }
    const latest = matching[matching.length - 1]!;
    return {
      ok: true,
      observedAt,
      entity: {
        entity: call.entity,
        scope: { domain: ctx.domain, bindingKey: ctx.bindingKey, provider: ctx.provider },
        revision: String(latest.seq),
        eventCount: matching.length,
        latestReceipt: latest.receipt,
        latestEventId: latest.eventId,
        latestOccurredAt: latest.occurredAt,
        latestRecordedAt: latest.recordedAt,
        latestSummary: latest.summary,
        latestEvidenceRef: latest.evidenceRef,
        observedAt,
      },
    };
  }

  async history(call: LedgerHistoryCall, ctx: CapabilityCallContext): Promise<LedgerHistoryResult> {
    const observedAt = new Date().toISOString();
    const matching = this.events.filter((e) => e.entity === call.entity).slice(0, call.limit);
    return {
      ok: true,
      entity: call.entity,
      scope: { domain: ctx.domain, bindingKey: ctx.bindingKey, provider: ctx.provider },
      events: matching,
      hasMore: false,
      observedAt,
    };
  }

  private commitLocal(call: LedgerAppendCall, operationId?: string): LedgerEventRecord {
    const digest = computeLedgerPayloadDigest({
      entity: call.entity,
      eventId: call.eventId,
      occurredAt: call.occurredAt,
      summary: call.summary,
      evidenceRef: call.evidenceRef,
      ...(call.corrects ? { corrects: call.corrects } : {}),
    });
    if (operationId && this.byOperationId.has(operationId)) {
      return this.byOperationId.get(operationId)!;
    }
    this.seq += 1;
    const record: LedgerEventRecord = {
      seq: this.seq,
      receipt: `rcpt_${this.seq}`,
      entity: call.entity,
      eventId: call.eventId,
      occurredAt: call.occurredAt,
      recordedAt: new Date().toISOString(),
      summary: call.summary,
      evidenceRef: call.evidenceRef,
      ...(call.corrects ? { corrects: call.corrects } : {}),
      payloadDigest: digest,
      ...(operationId ? { operationId } : {}),
    };
    this.events.push(record);
    if (operationId) {
      this.byOperationId.set(operationId, record);
    }
    return record;
  }

  async append(call: LedgerAppendCall, ctx: CapabilityCallContext): Promise<WriteResult> {
    this.appendCalls += 1;
    if (this.behavior.delayMs && this.behavior.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.behavior.delayMs));
    }

    switch (this.behavior.mode) {
      case 'throw_before_apply':
        throw new Error('ECONNRESET before remote write took effect');
      case 'apply_then_throw_lost_ack': {
        this.commitLocal(call, ctx.operationId);
        throw new Error('ETIMEDOUT acknowledgement lost after remote commit');
      }
      case 'return_pending_job':
        return {
          state: 'pending',
          jobRef: this.behavior.jobRef ?? 'job-default',
        };
      case 'return_conflict':
        return {
          state: 'conflict',
          currentRevision: String(this.seq || 9),
          detail: 'Optimistic revision conflict on remote ledger',
        };
      case 'return_unknown':
        return {
          state: 'unknown',
          correlationId: 'corr-remote-unknown',
          detail: 'Gateway closed connection with unknown commit outcome',
        };
      case 'apply':
      default: {
        const rec = this.commitLocal(call, ctx.operationId);
        return {
          state: 'applied',
          receipt: rec.receipt,
          revision: String(rec.seq),
        };
      }
    }
  }

  async lookupByOperationId(
    operationId: string,
    _ctx: CapabilityCallContext,
  ): Promise<LedgerOperationLookupResult> {
    this.lookupCalls += 1;
    const observedAt = new Date().toISOString();
    const found = this.byOperationId.get(operationId);
    if (!found) {
      return { found: false, observedAt };
    }
    return {
      found: true,
      receipt: found.receipt,
      revision: String(found.seq),
      payloadDigest: found.payloadDigest,
      event: found,
      observedAt,
    };
  }

  async getJobStatus(
    _jobRef: string,
    _ctx: CapabilityCallContext,
  ): Promise<LedgerJobStatusResult> {
    this.jobStatusCalls += 1;
    const observedAt = new Date().toISOString();
    const next = this.behavior.jobStates?.shift();
    if (!next) {
      return { state: 'unknown', detail: 'No job status available', observedAt };
    }
    if (next.state === 'completed') {
      return {
        state: 'completed',
        receipt: next.receipt ?? 'rcpt_job_done',
        revision: '42',
        observedAt,
      };
    }
    if (next.state === 'pending' || next.state === 'running') {
      return {
        state: next.state,
        ...(next.detail ? { detail: next.detail } : {}),
        observedAt,
      };
    }
    return {
      state: 'failed',
      detail: next.detail ?? 'Remote async job failed',
      observedAt,
    };
  }
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-174 ADR 0024 Stage 3: Verified writes, durable intents, reconciliation & closeout', () => {
  it('enforces (domain, binding, operationId) uniqueness, rejects changed digest reuse, and blocks Skill/hook/worker approval', async () => {
    const dir = await makeTempDir('orc-stage3-uniq-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'local-sqlite',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    // 1. Prepare durable intent
    const prep1 = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'rel-100',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Verified release 100',
      evidenceRef: 'ev-100',
      operationId: 'op-rel-100',
    });
    expect(prep1.ok).toBe(true);
    if (!prep1.ok) throw new Error('expected ok');
    expect(prep1.reused).toBe(false);
    expect(prep1.intent.status).toBe('prepared');
    expect(prep1.intent.protectedPayloadRef).toMatch(/^pload_/u);

    // 2. Identical operationId + identical payload reuses intent idempotently
    const prepReuse = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'rel-100',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'Verified release 100',
      evidenceRef: 'ev-100',
      operationId: 'op-rel-100',
    });
    expect(prepReuse.ok).toBe(true);
    if (prepReuse.ok) {
      expect(prepReuse.reused).toBe(true);
      expect(prepReuse.intent.intentId).toBe(prep1.intent.intentId);
    }

    // 3. Reusing same operationId with a different payload digest is strictly rejected
    const prepConflict = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'rel-100',
      occurredAt: '2026-12-30T05:00:00Z',
      summary: 'TAMPERED summary with same operationId',
      evidenceRef: 'ev-100',
      operationId: 'op-rel-100',
    });
    expect(prepConflict.ok).toBe(false);
    if (!prepConflict.ok) {
      expect(prepConflict.reason).toBe('conflict');
    }

    // 4. Skill, lifecycle hook, and worker CANNOT approve a write
    for (const forbiddenKind of ['skill', 'hook', 'lifecycle_hook', 'worker', 'agent_auto']) {
      const badApproval = app.capabilities.approveWriteIntent(prep1.intent.intentId, {
        approverKind: forbiddenKind,
        approvedBy: 'release-check-skill',
      });
      expect(badApproval.ok).toBe(false);
      if (!badApproval.ok) {
        expect(badApproval.reason).toBe('denied');
      }
    }

    // 5. Explicit human operator approval succeeds and delivers verified receipt
    const okApproval = app.capabilities.approveWriteIntent(prep1.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'operator:alice',
      authorizationRef: 'auth-release-100',
    });
    expect(okApproval.ok).toBe(true);
    const delivered = await app.capabilities.deliverWriteIntent(prep1.intent.intentId);
    expect(delivered.ok).toBe(true);
    if (delivered.ok) {
      expect(delivered.intent.status).toBe('applied');
      expect(delivered.intent.receipt).toMatch(/^evt_/u);
    }
  });

  it('recovers cleanly from crashes before and after dispatch and lost acknowledgements with zero duplicate appends', async () => {
    const dir = await makeTempDir('orc-stage3-crashes-');
    const sharedAdapter = new FaultyTestLedgerAdapter({
      providerId: 'faulty-ledger',
      supportsOperationLookup: true,
      supportsIdempotency: true,
    });

    // --- Scenario A: Crash BEFORE dispatch ---
    const app1 = trackApp(createOrcApp({ orcHome: dir }));
    app1.capabilities.registerLedgerAdapter(sharedAdapter);
    app1.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });
    app1.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'faulty-ledger',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    const prepA = app1.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'crash-before-1',
      occurredAt: '2026-12-30T05:10:00Z',
      summary: 'Before dispatch crash test',
      evidenceRef: 'ev-before-1',
      operationId: 'op-crash-before-1',
    });
    if (!prepA.ok) throw new Error('expected prepA ok');
    app1.capabilities.approveWriteIntent(prepA.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });

    const t0 = Date.now();
    await expect(
      app1.capabilities.deliverWriteIntent(prepA.intent.intentId, {
        workerId: 'worker-crashed-1',
        leaseMs: 100,
        nowMs: t0,
        simulateCrashBeforeDispatch: true,
      }),
    ).rejects.toThrow(/Simulated crash before dispatch/i);
    expect(sharedAdapter.appendCalls).toBe(0);
    await app1.close();

    // Restart process -> reconcile after lease expiry -> delivers exactly once
    const app2 = trackApp(createOrcApp({ orcHome: dir }));
    app2.capabilities.registerLedgerAdapter(sharedAdapter);
    const recA = await app2.capabilities.reconcilePendingIntents({
      workerId: 'worker-recovered-2',
      nowMs: t0 + 500,
    });
    expect(recA.checked).toBe(1);
    expect(recA.results[0]?.finalStatus).toBe('applied');
    expect(recA.results[0]?.intent.receipt).toBe('rcpt_1');
    expect(sharedAdapter.appendCalls).toBe(1);

    // --- Scenario B: Crash AFTER dispatch (remote committed, outcome lost) ---
    const prepB = app2.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'crash-after-2',
      occurredAt: '2026-12-30T05:20:00Z',
      summary: 'After dispatch crash test',
      evidenceRef: 'ev-after-2',
      operationId: 'op-crash-after-2',
    });
    if (!prepB.ok) throw new Error('expected prepB ok');
    app2.capabilities.approveWriteIntent(prepB.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });

    const t1 = t0 + 1_000;
    await expect(
      app2.capabilities.deliverWriteIntent(prepB.intent.intentId, {
        workerId: 'worker-crashed-2',
        leaseMs: 100,
        nowMs: t1,
        simulateCrashAfterDispatch: true,
      }),
    ).rejects.toThrow(/Simulated crash after dispatch/i);
    expect(sharedAdapter.appendCalls).toBe(2);
    expect(app2.capabilities.getWriteIntent(prepB.intent.intentId)?.status).toBe('dispatched');
    await app2.close();

    // Restart process -> reconcile finds committed operationId via lookup -> ZERO duplicate append!
    const app3 = trackApp(createOrcApp({ orcHome: dir }));
    app3.capabilities.registerLedgerAdapter(sharedAdapter);
    const recB = await app3.capabilities.reconcilePendingIntents({
      workerId: 'worker-recovered-3',
      nowMs: t1 + 500,
    });
    expect(recB.results[0]?.action).toBe('reconciled_applied');
    expect(recB.results[0]?.finalStatus).toBe('applied');
    expect(recB.results[0]?.intent.receipt).toBe('rcpt_2');
    expect(sharedAdapter.lookupCalls).toBe(1);
    expect(sharedAdapter.appendCalls).toBe(2); // Still 2 — no duplicate append!

    // --- Scenario C: Lost acknowledgement (network timeout after commit vs before commit) ---
    sharedAdapter.behavior = { mode: 'apply_then_throw_lost_ack' };
    const prepC = app3.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'lost-ack-3',
      occurredAt: '2026-12-30T05:30:00Z',
      summary: 'Lost ack after commit',
      evidenceRef: 'ev-lost-ack-3',
      operationId: 'op-lost-ack-3',
    });
    if (!prepC.ok) throw new Error('expected prepC ok');
    app3.capabilities.approveWriteIntent(prepC.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    const lostRes = await app3.capabilities.deliverWriteIntent(prepC.intent.intentId);
    expect(lostRes.ok).toBe(false);
    expect(lostRes.intent?.status).toBe('dispatched'); // Never false success!
    expect(sharedAdapter.appendCalls).toBe(3);

    const recC = await app3.capabilities.reconcilePendingIntents();
    expect(recC.results[0]?.action).toBe('reconciled_applied');
    expect(recC.results[0]?.intent.receipt).toBe('rcpt_3');
    expect(sharedAdapter.appendCalls).toBe(3); // Zero duplicate append!

    // --- Scenario D: Lost ack BEFORE commit (provider proves non-application -> safe retry) ---
    sharedAdapter.behavior = { mode: 'throw_before_apply' };
    const prepD = app3.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'proved-not-applied-4',
      occurredAt: '2026-12-30T05:40:00Z',
      summary: 'Proved not applied retry',
      evidenceRef: 'ev-4',
      operationId: 'op-proved-not-applied-4',
    });
    if (!prepD.ok) throw new Error('expected prepD ok');
    app3.capabilities.approveWriteIntent(prepD.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    const failBeforeApply = await app3.capabilities.deliverWriteIntent(prepD.intent.intentId);
    expect(failBeforeApply.ok).toBe(false);
    expect(failBeforeApply.intent?.status).toBe('dispatched');

    // Now backend recovers -> lookup proves found=false -> safe retry succeeds!
    sharedAdapter.behavior = { mode: 'apply' };
    const recD = await app3.capabilities.reconcilePendingIntents();
    expect(recD.results[0]?.action).toBe('retried_applied');
    expect(recD.results[0]?.finalStatus).toBe('applied');
    expect(recD.results[0]?.intent.receipt).toBe('rcpt_4');

    // --- Scenario E: Unsafe provider (no lookup + no idempotency) -> surfaces unresolved, NEVER retries blindly ---
    const unsafeAdapter = new FaultyTestLedgerAdapter({
      providerId: 'unsafe-ledger',
      supportsOperationLookup: false,
      supportsIdempotency: false,
    });
    unsafeAdapter.behavior = { mode: 'return_unknown' };
    app3.capabilities.registerLedgerAdapter(unsafeAdapter);
    app3.domains.create({ slug: 'unsafe', name: 'Unsafe', defaultCwd: dir });
    app3.capabilities.setLedgerBinding('unsafe', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'unsafe-ledger',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });
    const prepE = app3.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'unsafe',
      entity: 'service.catalog',
      eventId: 'unsafe-1',
      occurredAt: '2026-12-30T05:50:00Z',
      summary: 'Unsafe unknown write',
      evidenceRef: 'ev-unsafe-1',
      operationId: 'op-unsafe-1',
    });
    if (!prepE.ok) throw new Error('expected prepE ok');
    app3.capabilities.approveWriteIntent(prepE.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    await app3.capabilities.deliverWriteIntent(prepE.intent.intentId);
    expect(unsafeAdapter.appendCalls).toBe(1);

    const recE = await app3.capabilities.reconcilePendingIntents({ domain: 'unsafe' });
    expect(recE.results[0]?.action).toBe('marked_unresolved');
    expect(recE.results[0]?.finalStatus).toBe('unresolved');
    expect(unsafeAdapter.appendCalls).toBe(1); // NEVER blindly retried!
  });

  it('prevents duplicate dispatch across concurrent workers via atomic BEGIN IMMEDIATE claiming', async () => {
    const dir = await makeTempDir('orc-stage3-dup-workers-');
    const sharedAdapter = new FaultyTestLedgerAdapter({
      providerId: 'slow-ledger',
      supportsOperationLookup: true,
      supportsIdempotency: true,
    });
    sharedAdapter.behavior = { mode: 'apply', delayMs: 80 };

    const appWorker1 = trackApp(createOrcApp({ orcHome: dir }));
    const appWorker2 = trackApp(createOrcApp({ orcHome: dir }));
    appWorker1.capabilities.registerLedgerAdapter(sharedAdapter);
    appWorker2.capabilities.registerLedgerAdapter(sharedAdapter);

    appWorker1.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });
    appWorker1.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'slow-ledger',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    const prep = appWorker1.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'concurrent-1',
      occurredAt: '2026-12-30T06:00:00Z',
      summary: 'Concurrent worker dedup',
      evidenceRef: 'ev-conc-1',
      operationId: 'op-conc-1',
    });
    if (!prep.ok) throw new Error('expected prep ok');
    appWorker1.capabilities.approveWriteIntent(prep.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });

    const [r1, r2] = await Promise.all([
      appWorker1.capabilities.deliverWriteIntent(prep.intent.intentId, { workerId: 'proc-1' }),
      appWorker2.capabilities.deliverWriteIntent(prep.intent.intentId, { workerId: 'proc-2' }),
    ]);

    const succeeded = [r1, r2].filter((r) => r.ok && !r.skipped);
    const skipped = [r1, r2].filter((r) => r.skipped);
    expect(succeeded).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(sharedAdapter.appendCalls).toBe(1);
  });

  it('handles pending async jobs (completion & failure), knowledge async jobs, cancelled sessions, revoked access, changed bindings & conflicts', async () => {
    const dir = await makeTempDir('orc-stage3-faults-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    const adapter = new FaultyTestLedgerAdapter({
      providerId: 'async-ledger',
      supportsOperationLookup: true,
      supportsIdempotency: true,
      supportsJobStatus: true,
    });
    app.capabilities.registerLedgerAdapter(adapter);
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'async-ledger',
      entities: ['service.catalog', 'service.extra'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    // 1. Pending async job -> running -> completed
    adapter.behavior = {
      mode: 'return_pending_job',
      jobRef: 'job-ok-1',
      jobStates: [
        { state: 'running', detail: 'Indexing event' },
        { state: 'completed', receipt: 'rcpt-async-ok-1' },
      ],
    };
    const p1 = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'async-ok-1',
      occurredAt: '2026-12-30T07:00:00Z',
      summary: 'Async ok job',
      evidenceRef: 'ev-async-1',
      operationId: 'op-async-ok-1',
    });
    if (!p1.ok) throw new Error('expected ok');
    app.capabilities.approveWriteIntent(p1.intent.intentId, {
      approverKind: 'user_confirmation',
      approvedBy: 'user',
    });
    const d1 = await app.capabilities.deliverWriteIntent(p1.intent.intentId);
    expect(d1.ok).toBe(true);
    expect(d1.intent?.status).toBe('pending');
    expect(d1.intent?.jobRef).toBe('job-ok-1');

    const poll1 = await app.capabilities.reconcilePendingIntents({ intentId: p1.intent.intentId });
    expect(poll1.results[0]?.action).toBe('still_pending');
    expect(poll1.results[0]?.finalStatus).toBe('pending');

    const poll2 = await app.capabilities.reconcilePendingIntents({ intentId: p1.intent.intentId });
    expect(poll2.results[0]?.action).toBe('reconciled_applied');
    expect(poll2.results[0]?.finalStatus).toBe('applied');
    expect(poll2.results[0]?.intent.receipt).toBe('rcpt-async-ok-1');

    // 2. Pending async job that FAILS -> marked unresolved (NEVER false success!)
    adapter.behavior = {
      mode: 'return_pending_job',
      jobRef: 'job-fail-2',
      jobStates: [{ state: 'failed', detail: 'Downstream validation failed' }],
    };
    const p2 = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'async-fail-2',
      occurredAt: '2026-12-30T07:05:00Z',
      summary: 'Async fail job',
      evidenceRef: 'ev-async-2',
      operationId: 'op-async-fail-2',
    });
    if (!p2.ok) throw new Error('expected ok');
    app.capabilities.approveWriteIntent(p2.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    await app.capabilities.deliverWriteIntent(p2.intent.intentId);
    const pollFail = await app.capabilities.reconcilePendingIntents({
      intentId: p2.intent.intentId,
    });
    expect(pollFail.results[0]?.finalStatus).toBe('unresolved');
    expect(pollFail.results[0]?.intent.receipt).toBeUndefined();

    // 3. Cancelled session: undispatched intent cancelled (0 outbound), already-dispatched still records observed receipt!
    const wsCancelled = app.workSessions.createWorkSession({
      domainSlug: 'team',
      title: 'Cancelled session write check',
      goal: 'Verify cancellation semantics',
      cwd: dir,
    });
    adapter.behavior = { mode: 'apply_then_throw_lost_ack' };
    const pInFlight = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'inflight-cancel-3',
      occurredAt: '2026-12-30T07:10:00Z',
      summary: 'Committed before cancel',
      evidenceRef: 'ev-c3',
      operationId: 'op-inflight-cancel-3',
      workSessionId: wsCancelled.id,
    });
    const pNotSent = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'unsent-cancel-4',
      occurredAt: '2026-12-30T07:11:00Z',
      summary: 'Not sent before cancel',
      evidenceRef: 'ev-c4',
      operationId: 'op-unsent-cancel-4',
      workSessionId: wsCancelled.id,
    });
    if (!pInFlight.ok || !pNotSent.ok) throw new Error('expected ok');
    app.capabilities.approveWriteIntent(pInFlight.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    app.capabilities.approveWriteIntent(pNotSent.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });

    // Dispatch pInFlight (remote commits, ack lost)
    await app.capabilities.deliverWriteIntent(pInFlight.intent.intentId);
    // Cancel the session before pNotSent is dispatched
    app.workSessions.transitionWorkSession(wsCancelled.id, 'cancelled', {
      reason: 'User cancelled',
      actor: 'user',
    });
    app.capabilities.cancelSessionWriteIntents(wsCancelled.id, 'User cancelled');

    const appendsBefore = adapter.appendCalls;
    const recCancelled = await app.capabilities.reconcilePendingIntents({
      workSessionId: wsCancelled.id,
    });
    expect(adapter.appendCalls).toBe(appendsBefore); // 0 new outbound writes!
    expect(app.capabilities.getWriteIntent(pNotSent.intent.intentId)?.status).toBe('cancelled');
    // Observed outcome of in-flight write IS recorded despite session cancellation!
    const reconciledInFlight = app.capabilities.getWriteIntent(pInFlight.intent.intentId);
    expect(reconciledInFlight?.status).toBe('applied');
    expect(reconciledInFlight?.receipt).toBeTruthy();
    expect(recCancelled.checked).toBe(1);

    // 4. Revoked access blocks dispatch with 0 outbound calls
    const pRevoked = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'revoked-5',
      occurredAt: '2026-12-30T07:15:00Z',
      summary: 'Revoked write',
      evidenceRef: 'ev-rev-5',
      operationId: 'op-revoked-5',
    });
    if (!pRevoked.ok) throw new Error('expected ok');
    app.capabilities.approveWriteIntent(pRevoked.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    app.capabilities.revokeWriteIntentAuthorization(pRevoked.intent.intentId, 'Access revoked');
    const appendsBeforeRevoke = adapter.appendCalls;
    const revDeliv = await app.capabilities.deliverWriteIntent(pRevoked.intent.intentId);
    expect(revDeliv.ok).toBe(false);
    expect(app.capabilities.getWriteIntent(pRevoked.intent.intentId)?.status).toBe('rejected');
    expect(adapter.appendCalls).toBe(appendsBeforeRevoke);

    // 5. Conflict -> marks conflict, re-read entity without repeating business action
    adapter.behavior = { mode: 'return_conflict' };
    const pConflict = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'conflict-6',
      occurredAt: '2026-12-30T07:20:00Z',
      summary: 'Conflicting write',
      evidenceRef: 'ev-conf-6',
      operationId: 'op-conflict-6',
    });
    if (!pConflict.ok) throw new Error('expected ok');
    app.capabilities.approveWriteIntent(pConflict.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    const confRes = await app.capabilities.deliverWriteIntent(pConflict.intent.intentId);
    expect(confRes.ok).toBe(false);
    expect(confRes.intent?.status).toBe('conflict');
    const appendsBeforeReRead = adapter.appendCalls;
    const reRead = await app.capabilities.reReadConflictIntent(pConflict.intent.intentId);
    expect(adapter.appendCalls).toBe(appendsBeforeReRead); // Zero repeated write/business action!
    expect(reRead.currentEntity?.ok).toBe(true);

    // 6. Changed binding after approval -> refuses to reroute in-flight write, 0 outbound calls!
    adapter.behavior = { mode: 'apply' };
    const pChanged = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'binding-changed-7',
      occurredAt: '2026-12-30T07:25:00Z',
      summary: 'Binding changed write',
      evidenceRef: 'ev-bc-7',
      operationId: 'op-binding-changed-7',
    });
    if (!pChanged.ok) throw new Error('expected ok');
    app.capabilities.approveWriteIntent(pChanged.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    // Mutate binding (remove service.extra -> changes canonical bindingVersion!)
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'async-ledger',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });
    const appendsBeforeChange = adapter.appendCalls;
    const changedRes = await app.capabilities.deliverWriteIntent(pChanged.intent.intentId);
    expect(changedRes.ok).toBe(false);
    expect(changedRes.reason).toBe('binding_changed');
    expect(changedRes.intent?.status).toBe('unresolved');
    expect(adapter.appendCalls).toBe(appendsBeforeChange);

    // 7. Knowledge async job status polling integration
    let kbJobState: KnowledgeJobState = 'running';
    const asyncKbAdapter: KnowledgeAdapter = {
      kind: 'async-kb',
      capabilities: {
        searchModes: ['keyword'],
        read: true,
        writeModes: ['ingest'],
        spaces: true,
        optimisticLocking: false,
      },
      async healthCheck(source) {
        return { ok: true, sourceId: source.id, kind: source.kind, detail: 'ok' };
      },
      async search(source) {
        return { sourceId: source.id, hits: [] };
      },
      async read(source, ref) {
        return { sourceId: source.id, docId: ref.docId ?? 'd', title: 't', path: 'p.md', content: '' };
      },
      async write(source) {
        return {
          ok: true,
          sourceId: source.id,
          mode: 'ingest',
          jobId: 'kb-job-99',
          status: 'queued',
        };
      },
      async getJobStatus(source, jobId): Promise<KnowledgeJobStatusResult> {
        return {
          ok: kbJobState !== 'failed',
          sourceId: source.id,
          jobId,
          state: kbJobState,
          ...(kbJobState === 'completed' ? { docId: 'doc-ingested-99', version: 1 } : {}),
        };
      },
    };
    app.knowledge.registerAdapter(asyncKbAdapter);
    app.knowledge.addSource({ id: 'team-kb', kind: 'async-kb' });
    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'team-kb',
      readSpaces: ['guides'],
      writeSpaces: ['guides'],
    });
    const kbPrep = app.capabilities.prepareWriteIntent({
      kind: 'knowledge.write',
      domain: 'team',
      sourceId: 'team-kb',
      cwd: dir,
      input: { mode: 'ingest', space: 'guides', title: 'Lesson 99', content: 'Verified pattern' },
      operationId: 'op-kb-job-99',
      requiredForCloseout: false,
    });
    if (!kbPrep.ok) throw new Error(`expected kbPrep ok: ${kbPrep.detail}`);
    app.capabilities.approveWriteIntent(kbPrep.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    const kbDeliv = await app.capabilities.deliverWriteIntent(kbPrep.intent.intentId);
    expect(kbDeliv.ok).toBe(true);
    expect(kbDeliv.intent?.status).toBe('pending');
    expect(kbDeliv.intent?.jobRef).toBe('kb-job-99');

    kbJobState = 'completed';
    const kbRec = await app.capabilities.reconcilePendingIntents({
      intentId: kbPrep.intent.intentId,
    });
    expect(kbRec.results[0]?.action).toBe('reconciled_applied');
    expect(kbRec.results[0]?.intent.receipt).toBe('doc-ingested-99');
  });

  it('tracks verification, required record delivery, and optional knowledge publication separately in closeout and survives missed M4 hooks', async () => {
    const dir = await makeTempDir('orc-stage3-closeout-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'local-sqlite',
      entities: ['service.catalog'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });

    // Register a failing/unreachable M4 webhook hook AND a working webhook collector to prove
    // optional hooks receive notices while missed/broken hooks never break durable closeout.
    const hookNotices: Array<Record<string, unknown>> = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          hookNotices.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch {
          // ignore
        }
        res.writeHead(200);
        res.end('ok');
      });
    });
    openServers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');

    app.lifecycleHooks.upsertHook({
      id: 'notice-ok',
      transport: 'webhook',
      url: `http://127.0.0.1:${addr.port}/hook`,
      events: ['session.waiting'],
      domains: ['team'],
    });
    app.lifecycleHooks.upsertHook({
      id: 'notice-broken',
      transport: 'webhook',
      url: 'http://127.0.0.1:1/unreachable',
      events: ['session.waiting'],
      domains: ['team'],
      timeoutMs: 200,
    });

    // Register a KB adapter whose write fails AND search can fail to test dedupe/optional failures
    let failSearch = true;
    const flakyKb: KnowledgeAdapter = {
      kind: 'flaky-kb',
      capabilities: {
        searchModes: ['keyword'],
        read: true,
        writeModes: ['create'],
        spaces: true,
        optimisticLocking: false,
      },
      async healthCheck(source) {
        return { ok: true, sourceId: source.id, kind: source.kind, detail: 'ok' };
      },
      async search(source) {
        if (failSearch) throw new Error('KB search temporarily unavailable');
        return { sourceId: source.id, hits: [] };
      },
      async read(source, ref) {
        return { sourceId: source.id, docId: ref.docId ?? 'd', title: 't', path: 'p.md', content: '' };
      },
      async write() {
        throw new Error('Optional KB write timed out');
      },
    };
    app.knowledge.registerAdapter(flakyKb);
    app.knowledge.addSource({ id: 'team-kb', kind: 'flaky-kb' });
    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'team-kb',
      readSpaces: ['guides'],
      writeSpaces: ['guides'],
    });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'team',
      title: 'Release 42 closeout',
      goal: 'Verify and record release 42',
      cwd: dir,
    });

    // 1. Failed deduplication search leaves review pending
    const failedPreview = await app.postCompletion.previewScopedCloseoutKnowledgeWrite({
      domainSlug: 'team',
      cwd: dir,
      sourceId: 'team-kb',
      space: 'guides',
      title: 'Release 42 lesson',
      content: 'Redacted secret sk-1234567890abcdefghijklmnop',
    });
    expect(failedPreview.dedupeStatus).toBe('search_failed');
    expect(failedPreview.redactedDelta).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(failedPreview.destination).toBe('team-kb/guides');
    expect(failedPreview.requiredPermission).toContain('write');

    const reportWithSearchFailure = app.postCompletion.buildCloseoutStatusReport({
      sessionRef: ws.id,
      verificationPassed: true,
      verificationSummary: 'All tests green',
      extraOptionalPreviews: [failedPreview],
    });
    expect(reportWithSearchFailure.closeoutState).toBe('pending');
    expect(reportWithSearchFailure.pendingReasons.some((r) => /deduplication search failed/iu.test(r))).toBe(true);

    // 2. Prepare required ledger record (not yet delivered -> closeout MUST stay pending!)
    const reqPrep = app.capabilities.prepareWriteIntent({
      kind: 'ledger.append',
      domain: 'team',
      entity: 'service.catalog',
      eventId: 'release-42-verified',
      occurredAt: '2026-12-30T08:00:00Z',
      summary: 'Verified release 42',
      evidenceRef: 'ev-42',
      operationId: 'op-closeout-42',
      workSessionId: ws.id,
      requiredForCloseout: true,
    });
    if (!reqPrep.ok) throw new Error('expected ok');

    // Prepare & attempt optional knowledge write (will fail!)
    failSearch = false;
    const optPrep = app.capabilities.prepareWriteIntent({
      kind: 'knowledge.write',
      domain: 'team',
      sourceId: 'team-kb',
      cwd: dir,
      input: { mode: 'create', space: 'guides', title: 'Release 42 note', content: 'Lesson' },
      operationId: 'op-opt-kb-42',
      workSessionId: ws.id,
      requiredForCloseout: false,
    });
    if (!optPrep.ok) throw new Error('expected optPrep ok');
    app.capabilities.approveWriteIntent(optPrep.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    const optDeliv = await app.capabilities.deliverWriteIntent(optPrep.intent.intentId);
    expect(optDeliv.ok).toBe(false);

    // Required record lacks receipt -> closeout stays pending
    const pendingReport = app.postCompletion.buildCloseoutStatusReport({
      sessionRef: ws.id,
      verificationPassed: true,
      verificationSummary: 'All tests green',
    });
    expect(pendingReport.verification.passed).toBe(true);
    expect(pendingReport.requiredRecords.allReceiptsVerified).toBe(false);
    expect(pendingReport.optionalKnowledge.failedCount).toBe(1);
    expect(pendingReport.closeoutState).toBe('pending');

    // 3. Approve & deliver required ledger record -> receipt verified!
    app.capabilities.approveWriteIntent(reqPrep.intent.intentId, {
      approverKind: 'operator',
      approvedBy: 'op',
    });
    const reqDeliv = await app.capabilities.deliverWriteIntent(reqPrep.intent.intentId);
    expect(reqDeliv.ok).toBe(true);

    // Closeout is now READY even though optional knowledge failed (visible, does NOT undo verification!)
    const finalReport = app.postCompletion.buildCloseoutStatusReport({
      sessionRef: ws.id,
      verificationPassed: true,
      verificationSummary: 'All tests green',
    });
    expect(finalReport.verification.passed).toBe(true);
    expect(finalReport.requiredRecords.allReceiptsVerified).toBe(true);
    expect(finalReport.requiredRecords.deliveredCount).toBe(1);
    expect(finalReport.optionalKnowledge.failedCount).toBe(1);
    expect(finalReport.closeoutState).toBe('ready');
    expect(finalReport.markdown).toContain('Verification');
    expect(finalReport.markdown).toContain('Required Record Delivery');
    expect(finalReport.markdown).toContain('Optional Knowledge Publication');

    // Wait for optional M4 hooks to drain — broken hook did not disrupt durable state
    await app.lifecycleHooks.drain();
    expect(hookNotices.some((n) => n['event'] === 'session.waiting')).toBe(true);
  });
});
