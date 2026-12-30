import { redactCapabilityText } from './capability-contracts.js';

export const WRITE_INTENT_STATUSES = [
  'prepared',
  'approved',
  'dispatched',
  'pending',
  'applied',
  'conflict',
  'unresolved',
  'rejected',
  'cancelled',
] as const;

export type WriteIntentStatus = (typeof WRITE_INTENT_STATUSES)[number];

export const WRITE_INTENT_TARGET_KINDS = [
  'ledger.append',
  'knowledge.write',
  'tracker.create',
  'tracker.update',
] as const;
export type WriteIntentTargetKind = (typeof WRITE_INTENT_TARGET_KINDS)[number];

export const WRITE_APPROVER_KINDS = ['operator', 'user_confirmation'] as const;
export type WriteApproverKind = (typeof WRITE_APPROVER_KINDS)[number];

const ALLOWED_APPROVER_KIND_SET: ReadonlySet<string> = new Set<string>(WRITE_APPROVER_KINDS);

export interface WriteAuthorizationInput {
  /** Must be 'operator' or 'user_confirmation'; skills, hooks, and workers cannot approve writes. */
  readonly approverKind: string;
  readonly approvedBy: string;
  readonly authorizationRef?: string;
}

export type WriteAuthorizationValidationResult =
  | {
      readonly ok: true;
      readonly approverKind: WriteApproverKind;
      readonly approvedBy: string;
      readonly authorizationRef: string;
    }
  | {
      readonly ok: false;
      readonly detail: string;
    };

/**
 * Enforces ADR 0024: "A Skill or lifecycle hook cannot approve a write."
 * Only explicit human operator / user confirmation approvals are accepted.
 */
export function validateWriteAuthorization(
  input: WriteAuthorizationInput,
): WriteAuthorizationValidationResult {
  const kind = typeof input.approverKind === 'string' ? input.approverKind.trim().toLowerCase() : '';
  if (!ALLOWED_APPROVER_KIND_SET.has(kind)) {
    return {
      ok: false,
      detail: `Approver kind '${input.approverKind}' cannot approve a capability write (Skills, lifecycle hooks, and workers cannot authorize writes; explicit operator or user_confirmation approval is required).`,
    };
  }
  const approvedBy = typeof input.approvedBy === 'string' ? input.approvedBy.trim() : '';
  if (!approvedBy) {
    return {
      ok: false,
      detail: 'Write approval requires a non-empty approvedBy identifier.',
    };
  }
  const authorizationRef =
    typeof input.authorizationRef === 'string' && input.authorizationRef.trim()
      ? input.authorizationRef.trim()
      : '';
  return {
    ok: true,
    approverKind: kind as WriteApproverKind,
    approvedBy,
    authorizationRef,
  };
}

export interface CapabilityWriteIntent {
  readonly intentId: string;
  readonly domain: string;
  readonly bindingKey: string;
  readonly bindingVersion: string;
  readonly contract: string;
  readonly providerId: string;
  readonly targetKind: WriteIntentTargetKind;
  readonly operationId: string;
  readonly payloadDigest: string;
  readonly protectedPayloadRef: string;
  readonly redactedPreview: string;
  readonly destination: string;
  readonly requiredPermission: string;
  readonly requiredForCloseout: boolean;
  readonly workSessionId?: string;
  readonly sessionId?: string;
  readonly authorizationRef?: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly authRevokedAt?: string;
  readonly status: WriteIntentStatus;
  readonly receipt?: string;
  readonly revision?: string;
  readonly jobRef?: string;
  readonly correlationId?: string;
  readonly conflictCurrentRevision?: string;
  readonly lastError?: string;
  readonly claimOwner?: string;
  readonly claimLeaseExpiresAt?: string;
  readonly attemptCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function isTerminalWriteIntentStatus(status: WriteIntentStatus): boolean {
  return status === 'applied' || status === 'rejected' || status === 'cancelled';
}

export function isClaimableWriteIntentStatus(status: WriteIntentStatus): boolean {
  return status === 'approved' || status === 'dispatched' || status === 'pending';
}

export function buildRedactedWritePreview(summary: string, maxChars = 240): string {
  const redacted = redactCapabilityText(summary.replace(/\s+/gu, ' ').trim());
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}
