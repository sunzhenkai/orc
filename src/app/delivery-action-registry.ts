import crypto from 'node:crypto';
import type { GitPushScopeBinding } from '../domain/git-delivery-scope.js';

export const DEFAULT_DELIVERY_ACTION_TTL_MS = 30 * 60 * 1000; // 30 minutes

export interface DeliveryVerificationSnapshot {
  readonly verifiedGitHeadSha?: string;
  readonly verifiedScopeFingerprint?: string;
  readonly verifiedAt?: string;
  readonly verificationSummary?: string;
}

export interface FrozenDeliveryActionRecord {
  readonly actionId: string;
  readonly processInstanceToken: string;
  readonly workSessionId: string;
  readonly handoffId?: string;
  readonly repoRoot: string;
  readonly scope: GitPushScopeBinding;
  readonly verificationRecord: DeliveryVerificationSnapshot;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly consumed: boolean;
  readonly executionId?: string;
  readonly revoked: boolean;
}

export type ConsumeDeliveryActionFailureCode =
  | 'unknown_or_restarted'
  | 'process_restarted'
  | 'session_mismatch'
  | 'already_consumed'
  | 'revoked'
  | 'expired';

export type ConsumeDeliveryActionResult =
  | {
      readonly ok: true;
      readonly record: FrozenDeliveryActionRecord;
      readonly executionId: string;
    }
  | {
      readonly ok: false;
      readonly code: ConsumeDeliveryActionFailureCode;
      readonly reason: string;
    };

export interface DeliveryExecutionAuditRecord {
  readonly executionId: string;
  readonly actionId: string;
  readonly workSessionId: string;
  readonly repoRoot: string;
  readonly candidateSha: string;
  readonly targetFullRef: string;
  readonly createdAt: number;
  readonly status: 'authorized' | 'completed_verified' | 'readback_failed' | 'aborted';
  readonly detail?: string;
}

interface MutableFrozenDeliveryAction {
  readonly actionId: string;
  readonly processInstanceToken: string;
  readonly workSessionId: string;
  handoffId?: string;
  readonly repoRoot: string;
  readonly scope: GitPushScopeBinding;
  readonly verificationRecord: DeliveryVerificationSnapshot;
  readonly createdAt: number;
  readonly expiresAt: number;
  consumed: boolean;
  executionId?: string;
  revoked: boolean;
}

/**
 * In-memory, process-bound registry of frozen Git delivery approval snapshots.
 *
 * Security invariants:
 * - Strictly in-memory: never reconstructed from model text, prompt strings, or display numbers.
 * - Bound to `processInstanceToken`: any process restart immediately invalidates old `actionId`s.
 * - Bound to `workSessionId`, `handoffId`, `repoRoot`, exact `GitPushScopeBinding`, and verification record.
 * - Single-use atomic consumption (`consumed` flips once, minting a unique `executionId`).
 */
export class DeliveryActionRegistry {
  private readonly recordsById = new Map<string, MutableFrozenDeliveryAction>();
  private readonly auditsByExecutionId = new Map<string, DeliveryExecutionAuditRecord>();

  constructor(private readonly processInstanceToken: string) {}

  getProcessInstanceToken(): string {
    return this.processInstanceToken;
  }

  registerAction(input: {
    readonly workSessionId: string;
    readonly handoffId?: string;
    readonly repoRoot: string;
    readonly scope: GitPushScopeBinding;
    readonly verificationRecord?: DeliveryVerificationSnapshot;
    readonly ttlMs?: number;
    readonly now?: number;
  }): FrozenDeliveryActionRecord {
    const now = input.now ?? Date.now();
    const ttlMs = Math.max(1_000, Math.floor(input.ttlMs ?? DEFAULT_DELIVERY_ACTION_TTL_MS));
    const actionId = `delact_${crypto.randomBytes(12).toString('hex')}`;
    const frozenScope: GitPushScopeBinding = {
      ...input.scope,
      pendingCommitShas: [...input.scope.pendingCommitShas],
      deliveryActionId: actionId,
    };
    const record: MutableFrozenDeliveryAction = {
      actionId,
      processInstanceToken: this.processInstanceToken,
      workSessionId: input.workSessionId,
      ...(input.handoffId ? { handoffId: input.handoffId } : {}),
      repoRoot: input.repoRoot,
      scope: frozenScope,
      verificationRecord: { ...(input.verificationRecord ?? {}) },
      createdAt: now,
      expiresAt: now + ttlMs,
      consumed: false,
      revoked: false,
    };
    this.recordsById.set(actionId, record);
    return { ...record };
  }

  bindHandoffId(actionIds: readonly string[], handoffId: string): void {
    for (const actionId of actionIds) {
      const rec = this.recordsById.get(actionId);
      if (rec && !rec.handoffId) {
        rec.handoffId = handoffId;
      }
    }
  }

  invalidateForSession(workSessionId: string, exceptActionIds?: ReadonlySet<string>): void {
    for (const rec of this.recordsById.values()) {
      if (rec.workSessionId !== workSessionId) continue;
      if (exceptActionIds?.has(rec.actionId)) continue;
      rec.revoked = true;
    }
  }

  getAction(actionId: string): FrozenDeliveryActionRecord | undefined {
    const rec = this.recordsById.get(actionId);
    return rec ? { ...rec } : undefined;
  }

  consumeAndValidate(
    actionId: string,
    input: {
      readonly workSessionId: string;
      readonly processInstanceToken?: string;
      readonly now?: number;
    },
  ): ConsumeDeliveryActionResult {
    const trimmedId = (actionId ?? '').trim();
    const rec = trimmedId ? this.recordsById.get(trimmedId) : undefined;
    if (!rec) {
      return {
        ok: false,
        code: 'unknown_or_restarted',
        reason: `Delivery action '${trimmedId || '<empty>'}' is unknown, expired, or from a previous process; re-inspect and display a fresh delivery preview before pushing.`,
      };
    }
    const expectedProc = input.processInstanceToken ?? this.processInstanceToken;
    if (rec.processInstanceToken !== expectedProc) {
      return {
        ok: false,
        code: 'process_restarted',
        reason: `Delivery action '${trimmedId}' belongs to a previous process instance; re-verify and confirm a fresh action.`,
      };
    }
    if (rec.workSessionId !== input.workSessionId) {
      return {
        ok: false,
        code: 'session_mismatch',
        reason: `Delivery action '${trimmedId}' does not belong to work session '${input.workSessionId}'.`,
      };
    }
    if (rec.revoked) {
      return {
        ok: false,
        code: 'revoked',
        reason: `Delivery action '${trimmedId}' has been superseded or revoked; confirm the latest verified delivery preview.`,
      };
    }
    if (rec.consumed) {
      return {
        ok: false,
        code: 'already_consumed',
        reason: `Delivery action '${trimmedId}' was already consumed (execution '${rec.executionId ?? 'unknown'}'); duplicate confirmation is forbidden.`,
      };
    }
    const now = input.now ?? Date.now();
    if (now >= rec.expiresAt) {
      rec.revoked = true;
      return {
        ok: false,
        code: 'expired',
        reason: `Delivery action '${trimmedId}' has expired; re-verify and confirm a fresh delivery preview.`,
      };
    }

    // Atomic single-use consumption + unique executionId minting
    const executionId = `pushexec_${crypto.randomBytes(8).toString('hex')}`;
    rec.consumed = true;
    rec.executionId = executionId;

    this.auditsByExecutionId.set(executionId, {
      executionId,
      actionId: rec.actionId,
      workSessionId: rec.workSessionId,
      repoRoot: rec.repoRoot,
      candidateSha: rec.scope.candidateSha,
      targetFullRef: rec.scope.targetFullRef,
      createdAt: now,
      status: 'authorized',
    });

    return {
      ok: true,
      record: {
        ...rec,
        scope: {
          ...rec.scope,
          executionId,
        },
      },
      executionId,
    };
  }

  recordExecutionOutcome(
    executionId: string,
    status: 'completed_verified' | 'readback_failed' | 'aborted',
    detail?: string,
  ): void {
    const existing = this.auditsByExecutionId.get(executionId);
    if (!existing) return;
    this.auditsByExecutionId.set(executionId, {
      ...existing,
      status,
      ...(detail ? { detail } : {}),
    });
  }

  getExecutionAudit(executionId: string): DeliveryExecutionAuditRecord | undefined {
    return this.auditsByExecutionId.get(executionId);
  }
}
