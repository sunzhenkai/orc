import {
  MCP_PROFILE_LEDGER_PROVIDER_ID,
  resolveMcpProfileToolTarget,
  type CapabilityBindingsConfig,
} from '../../domain/capability-bindings.js';
import {
  computeLedgerPayloadDigest,
  LEDGER_V1_CONTRACT,
  redactCapabilityText,
  type CapabilityCallContext,
  type CapabilityReadFailureReason,
  type WriteResult,
} from '../../domain/capability-contracts.js';
import {
  LEDGER_MAX_EVIDENCE_REF_LENGTH,
  LEDGER_MAX_HISTORY_LIMIT,
  LEDGER_MAX_SUMMARY_LENGTH,
  type LedgerAdapter,
  type LedgerAdapterDescriptor,
  type LedgerAppendCall,
  type LedgerEntityView,
  type LedgerEventRecord,
  type LedgerGetCall,
  type LedgerGetResult,
  type LedgerHistoryCall,
  type LedgerHistoryResult,
  type LedgerOperation,
} from '../../domain/capability-ledger.js';
import {
  formatExternalMcpApprovalKind,
  mapExternalMcpToolPolicy,
  type ExternalMcpConfig,
  type ExternalMcpToolAnnotations,
} from '../../domain/external-mcp.js';
import type { PluginToolTier } from '../../domain/types.js';
import type { McpClientManager } from '../mcp/mcp-client-manager.js';

export { MCP_PROFILE_LEDGER_PROVIDER_ID };

const MCP_LEDGER_CURSOR_PREFIX = 'mlc1_';
const MAX_UPSTREAM_CURSOR_CHARS = 512;
const MAX_IDENTIFIER_CHARS = 128;

const FAILURE_REASONS = new Set<CapabilityReadFailureReason>([
  'missing',
  'denied',
  'unsupported',
  'unavailable',
  'invalid',
]);

export interface McpLedgerAdapterOptions {
  readonly mcpClients: McpClientManager;
  readonly getExternalMcpConfig: () => ExternalMcpConfig;
  readonly getBindingsConfig: () => CapabilityBindingsConfig;
}

export interface InspectedMcpLedgerToolPolicy {
  readonly serverId: string;
  readonly toolName: string;
  readonly tier: PluginToolTier;
  readonly destructive: boolean;
  readonly approvalKind: string;
  readonly annotations?: ExternalMcpToolAnnotations;
}

interface ScopedMcpCursorPayload {
  readonly v: 1;
  readonly d: string;
  readonly b: string;
  readonly e: string;
  readonly u: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isReadFailureReason(value: unknown): value is CapabilityReadFailureReason {
  return typeof value === 'string' && FAILURE_REASONS.has(value as CapabilityReadFailureReason);
}

/**
 * Strips NUL and non-printable ASCII control characters, redacts potential secret tokens,
 * and bounds text length so untrusted upstream strings cannot leak secrets or overflow fields.
 */
function sanitizeUntrustedText(raw: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex
  const stripped = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, ' ').trim();
  const redacted = redactCapabilityText(stripped);
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeIdentifier(raw: unknown, maxChars = MAX_IDENTIFIER_CHARS): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeUntrustedText(raw, maxChars);
  return cleaned || undefined;
}

export function encodeScopedMcpLedgerCursor(input: {
  readonly domain: string;
  readonly bindingKey: string;
  readonly entity: string;
  readonly upstreamCursor: string;
}): string {
  const payload: ScopedMcpCursorPayload = {
    v: 1,
    d: input.domain,
    b: input.bindingKey,
    e: input.entity,
    u: input.upstreamCursor.slice(0, MAX_UPSTREAM_CURSOR_CHARS),
  };
  return `${MCP_LEDGER_CURSOR_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

export function decodeScopedMcpLedgerCursor(
  rawCursor: string,
  expected: {
    readonly domain: string;
    readonly bindingKey: string;
    readonly entity: string;
  },
):
  | { readonly ok: true; readonly upstreamCursor: string }
  | { readonly ok: false; readonly detail: string } {
  const trimmed = rawCursor.trim();
  if (!trimmed.startsWith(MCP_LEDGER_CURSOR_PREFIX)) {
    return { ok: false, detail: 'Cursor format is invalid for MCP ledger binding.' };
  }
  try {
    const json = Buffer.from(trimmed.slice(MCP_LEDGER_CURSOR_PREFIX.length), 'base64url').toString(
      'utf8',
    );
    const parsed = JSON.parse(json) as Partial<ScopedMcpCursorPayload>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.d !== 'string' ||
      typeof parsed.b !== 'string' ||
      typeof parsed.e !== 'string' ||
      typeof parsed.u !== 'string' ||
      !parsed.u
    ) {
      return { ok: false, detail: 'Cursor payload is malformed.' };
    }
    if (
      parsed.d !== expected.domain ||
      parsed.b !== expected.bindingKey ||
      parsed.e !== expected.entity
    ) {
      return {
        ok: false,
        detail: 'Cursor does not match the requested domain, binding, and entity scope.',
      };
    }
    return { ok: true, upstreamCursor: parsed.u };
  } catch {
    return { ok: false, detail: 'Cursor could not be decoded.' };
  }
}

function parseToolPayload(result: {
  readonly content: string;
  readonly structuredContent?: unknown;
}): Record<string, unknown> | undefined {
  if (isPlainRecord(result.structuredContent)) {
    return result.structuredContent;
  }
  const trimmed = result.content.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function computeRemainingTimeoutMs(deadlineAt: string): number {
  const parsed = Date.parse(deadlineAt);
  if (!Number.isFinite(parsed)) return 15_000;
  return Math.max(1, parsed - Date.now());
}

/**
 * Read-only external `ledger/v1` adapter backed by `McpClientManager` and trusted
 * `capability_bindings` + `external_mcp_servers` profile configuration (ADR 0024 Stage 2).
 */
export class McpLedgerAdapter implements LedgerAdapter {
  readonly descriptor: LedgerAdapterDescriptor = {
    providerId: MCP_PROFILE_LEDGER_PROVIDER_ID,
    contract: LEDGER_V1_CONTRACT,
    supportedOperations: ['ledger.get', 'ledger.history'],
    maxHistoryLimit: LEDGER_MAX_HISTORY_LIMIT,
    supportsOperationLookup: false,
    supportsCorrections: false,
    supportsIdempotency: false,
  };

  constructor(private readonly options: McpLedgerAdapterOptions) {}

  /**
   * Synchronously inspects the transport's effective ADR 0022 permission policy for a
   * domain's bound MCP ledger operation.
   *
   * Enforces ADR 0024: "A declared read cannot demote a transport's stricter tier."
   * Missing cached descriptors or missing `readOnlyHint: true` annotations fail closed
   * to `side_effect`.
   */
  inspectToolTransportPolicy(
    domain: string,
    op: LedgerOperation,
  ): InspectedMcpLedgerToolPolicy | undefined {
    const normalizedDomain = domain.trim().toLowerCase();
    const binding = this.options.getBindingsConfig().domains[normalizedDomain]?.ledger;
    if (!binding || binding.enabled === false || !binding.profileId) {
      return undefined;
    }
    const mappedToolName = binding.tools?.[op]?.trim();
    if (!mappedToolName) {
      return undefined;
    }
    const resolved = resolveMcpProfileToolTarget({
      externalMcpConfig: this.options.getExternalMcpConfig(),
      profileId: binding.profileId,
      domain: normalizedDomain,
      toolName: mappedToolName,
    });
    if (!resolved.ok) {
      return undefined;
    }

    const snapshot = this.options.mcpClients.getSnapshot(resolved.server.id);
    const descriptor = snapshot?.find((t) => t.name === resolved.toolName);
    if (!descriptor) {
      // Fail-closed when snapshot/annotations are unavailable: never demote to readonly.
      const destructive = Boolean(resolved.server.forceDestructiveTools?.includes(resolved.toolName));
      return {
        serverId: resolved.server.id,
        toolName: resolved.toolName,
        tier: 'side_effect',
        destructive,
        approvalKind: formatExternalMcpApprovalKind(resolved.server.id, 'side_effect'),
      };
    }

    const policy = mapExternalMcpToolPolicy(descriptor, resolved.server);
    return {
      serverId: resolved.server.id,
      toolName: resolved.toolName,
      tier: policy.tier,
      destructive: policy.destructive,
      approvalKind: policy.approvalKind,
      ...(descriptor.annotations ? { annotations: descriptor.annotations } : {}),
    };
  }

  private resolveTargetForContext(
    ctx: CapabilityCallContext,
    op: LedgerOperation,
  ):
    | { readonly ok: true; readonly serverId: string; readonly toolName: string }
    | { readonly ok: false; readonly reason: CapabilityReadFailureReason; readonly detail: string } {
    const binding = this.options.getBindingsConfig().domains[ctx.domain]?.ledger;
    if (!binding || binding.enabled === false || !binding.profileId) {
      return {
        ok: false,
        reason: 'denied',
        detail: `No active MCP profile ledger binding found for domain '${ctx.domain}'.`,
      };
    }
    const mappedTool = binding.tools?.[op]?.trim();
    if (!mappedTool) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: `Operation '${op}' is not mapped in domain '${ctx.domain}' ledger binding.`,
      };
    }
    const target = resolveMcpProfileToolTarget({
      externalMcpConfig: this.options.getExternalMcpConfig(),
      profileId: binding.profileId,
      domain: ctx.domain,
      toolName: mappedTool,
    });
    if (!target.ok) {
      return {
        ok: false,
        reason: target.reason,
        detail: target.detail,
      };
    }
    return {
      ok: true,
      serverId: target.server.id,
      toolName: target.toolName,
    };
  }

  private async invokeWithDeadline(
    serverId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    deadlineAt: string,
  ): Promise<
    | { readonly ok: true; readonly result: { readonly isError: boolean; readonly content: string; readonly structuredContent?: unknown } }
    | { readonly ok: false; readonly detail: string }
  > {
    const timeoutMs = computeRemainingTimeoutMs(deadlineAt);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`MCP ledger call '${serverId}:${toolName}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      const result = await Promise.race([
        this.options.mcpClients.callTool(serverId, toolName, args, controller.signal),
        timeoutPromise,
      ]);
      return { ok: true, result };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        detail: sanitizeUntrustedText(detail, 300),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async get(call: LedgerGetCall, ctx: CapabilityCallContext): Promise<LedgerGetResult> {
    const observedAt = new Date().toISOString();
    const target = this.resolveTargetForContext(ctx, 'ledger.get');
    if (!target.ok) {
      return {
        ok: false,
        reason: target.reason,
        entity: call.entity,
        observedAt,
        detail: target.detail,
      };
    }

    const invoked = await this.invokeWithDeadline(
      target.serverId,
      target.toolName,
      { entity: call.entity },
      ctx.deadlineAt,
    );
    const finishedAt = new Date().toISOString();
    if (!invoked.ok) {
      return {
        ok: false,
        reason: 'unavailable',
        entity: call.entity,
        observedAt: finishedAt,
        detail: invoked.detail,
      };
    }

    const payload = parseToolPayload(invoked.result);
    if (invoked.result.isError) {
      const reason = isReadFailureReason(payload?.['reason']) ? payload['reason'] : 'unavailable';
      const detail =
        typeof payload?.['detail'] === 'string'
          ? sanitizeUntrustedText(payload['detail'], 300)
          : sanitizeUntrustedText(invoked.result.content || 'MCP ledger tool returned an error.', 300);
      return {
        ok: false,
        reason,
        entity: call.entity,
        observedAt: finishedAt,
        detail,
      };
    }

    if (!payload) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt: finishedAt,
        detail: 'MCP ledger.get response was not a valid JSON object.',
      };
    }

    if (payload['ok'] === false || payload['found'] === false || payload['missing'] === true) {
      const reason = isReadFailureReason(payload['reason'])
        ? payload['reason']
        : payload['found'] === false || payload['missing'] === true
          ? 'missing'
          : 'unavailable';
      const detail =
        typeof payload['detail'] === 'string'
          ? sanitizeUntrustedText(payload['detail'], 300)
          : undefined;
      return {
        ok: false,
        reason,
        entity: call.entity,
        observedAt: finishedAt,
        ...(detail ? { detail } : {}),
      };
    }

    const entityObj = isPlainRecord(payload['entity']) ? payload['entity'] : payload;
    const returnedEntity =
      typeof entityObj['entity'] === 'string' ? entityObj['entity'].trim() : undefined;
    if (!returnedEntity || returnedEntity !== call.entity) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt: finishedAt,
        detail: `Discarded out-of-scope ledger.get response (expected entity '${call.entity}', received '${returnedEntity ?? ''}').`,
      };
    }

    const rawCount = entityObj['eventCount'];
    if (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 0) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt: finishedAt,
        detail: 'MCP ledger.get response missing valid non-negative integer eventCount.',
      };
    }

    const latestReceipt = sanitizeIdentifier(entityObj['latestReceipt']);
    const latestEventId = sanitizeIdentifier(entityObj['latestEventId']) ?? latestReceipt;
    const latestOccurredAt = sanitizeIdentifier(entityObj['latestOccurredAt'], 64);
    const latestRecordedAt =
      sanitizeIdentifier(entityObj['latestRecordedAt'], 64) ?? latestOccurredAt ?? finishedAt;
    const latestSummary =
      typeof entityObj['latestSummary'] === 'string' && entityObj['latestSummary'].trim()
        ? sanitizeUntrustedText(entityObj['latestSummary'], LEDGER_MAX_SUMMARY_LENGTH)
        : undefined;
    const latestEvidenceRef =
      typeof entityObj['latestEvidenceRef'] === 'string' && entityObj['latestEvidenceRef'].trim()
        ? sanitizeUntrustedText(entityObj['latestEvidenceRef'], LEDGER_MAX_EVIDENCE_REF_LENGTH)
        : 'external';
    const latestCorrects = sanitizeIdentifier(entityObj['latestCorrects']);
    const revision = sanitizeIdentifier(entityObj['revision']) ?? `rev:${rawCount}`;

    if (!latestReceipt || !latestEventId || !latestOccurredAt || !latestSummary) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt: finishedAt,
        detail:
          'MCP ledger.get response missing required entity fields (latestReceipt, latestOccurredAt, latestSummary).',
      };
    }

    const view: LedgerEntityView = {
      entity: call.entity,
      scope: {
        domain: ctx.domain,
        bindingKey: ctx.bindingKey,
        provider: ctx.provider,
      },
      revision,
      eventCount: rawCount,
      latestReceipt,
      latestEventId,
      latestOccurredAt,
      latestRecordedAt,
      latestSummary,
      latestEvidenceRef,
      ...(latestCorrects ? { latestCorrects } : {}),
      observedAt: finishedAt,
    };

    return {
      ok: true,
      entity: view,
      observedAt: finishedAt,
    };
  }

  async history(call: LedgerHistoryCall, ctx: CapabilityCallContext): Promise<LedgerHistoryResult> {
    const observedAt = new Date().toISOString();
    let upstreamCursor: string | undefined;
    if (call.cursor !== undefined) {
      const decoded = decodeScopedMcpLedgerCursor(call.cursor, {
        domain: ctx.domain,
        bindingKey: ctx.bindingKey,
        entity: call.entity,
      });
      if (!decoded.ok) {
        return {
          ok: false,
          reason: 'invalid',
          entity: call.entity,
          observedAt,
          detail: decoded.detail,
        };
      }
      upstreamCursor = decoded.upstreamCursor;
    }

    const target = this.resolveTargetForContext(ctx, 'ledger.history');
    if (!target.ok) {
      return {
        ok: false,
        reason: target.reason,
        entity: call.entity,
        observedAt,
        detail: target.detail,
      };
    }

    const invoked = await this.invokeWithDeadline(
      target.serverId,
      target.toolName,
      {
        entity: call.entity,
        limit: call.limit,
        ...(upstreamCursor ? { cursor: upstreamCursor } : {}),
      },
      ctx.deadlineAt,
    );
    const finishedAt = new Date().toISOString();
    if (!invoked.ok) {
      return {
        ok: false,
        reason: 'unavailable',
        entity: call.entity,
        observedAt: finishedAt,
        detail: invoked.detail,
      };
    }

    const payload = parseToolPayload(invoked.result);
    if (invoked.result.isError) {
      const reason = isReadFailureReason(payload?.['reason']) ? payload['reason'] : 'unavailable';
      const detail =
        typeof payload?.['detail'] === 'string'
          ? sanitizeUntrustedText(payload['detail'], 300)
          : sanitizeUntrustedText(
              invoked.result.content || 'MCP ledger.history tool returned an error.',
              300,
            );
      return {
        ok: false,
        reason,
        entity: call.entity,
        observedAt: finishedAt,
        detail,
      };
    }

    if (!payload) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt: finishedAt,
        detail: 'MCP ledger.history response was not a valid JSON object.',
      };
    }

    if (payload['ok'] === false) {
      const reason = isReadFailureReason(payload['reason']) ? payload['reason'] : 'unavailable';
      const detail =
        typeof payload['detail'] === 'string'
          ? sanitizeUntrustedText(payload['detail'], 300)
          : undefined;
      return {
        ok: false,
        reason,
        entity: call.entity,
        observedAt: finishedAt,
        ...(detail ? { detail } : {}),
      };
    }

    if (typeof payload['entity'] === 'string' && payload['entity'].trim() !== call.entity) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt: finishedAt,
        detail: `Discarded out-of-scope ledger.history response (expected entity '${call.entity}', received '${payload['entity'].trim()}').`,
      };
    }

    if (!Array.isArray(payload['events'])) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt: finishedAt,
        detail: 'MCP ledger.history response missing events array.',
      };
    }

    const events: LedgerEventRecord[] = [];
    for (const rawEv of payload['events']) {
      if (events.length >= call.limit) break;
      if (!isPlainRecord(rawEv)) continue;

      const evEntity =
        typeof rawEv['entity'] === 'string' && rawEv['entity'].trim()
          ? rawEv['entity'].trim()
          : call.entity;
      // Discard any event belonging to a different entity.
      if (evEntity !== call.entity) continue;

      const receipt = sanitizeIdentifier(rawEv['receipt']);
      const eventId = sanitizeIdentifier(rawEv['eventId']);
      const occurredAt = sanitizeIdentifier(rawEv['occurredAt'], 64);
      const summary =
        typeof rawEv['summary'] === 'string'
          ? sanitizeUntrustedText(rawEv['summary'], LEDGER_MAX_SUMMARY_LENGTH)
          : '';
      const evidenceRef =
        typeof rawEv['evidenceRef'] === 'string'
          ? sanitizeUntrustedText(rawEv['evidenceRef'], LEDGER_MAX_EVIDENCE_REF_LENGTH)
          : '';
      if (!receipt || !eventId || !occurredAt || !summary || !evidenceRef) continue;

      const corrects = sanitizeIdentifier(rawEv['corrects']);
      const recordedAt = sanitizeIdentifier(rawEv['recordedAt'], 64) ?? occurredAt;
      const rawSeq = rawEv['seq'];
      const seq =
        typeof rawSeq === 'number' && Number.isInteger(rawSeq) && rawSeq > 0
          ? rawSeq
          : events.length + 1;
      const payloadDigest =
        sanitizeIdentifier(rawEv['payloadDigest'], 128) ??
        computeLedgerPayloadDigest({
          entity: call.entity,
          eventId,
          occurredAt,
          summary,
          evidenceRef,
          ...(corrects ? { corrects } : {}),
        });
      const operationId = sanitizeIdentifier(rawEv['operationId']);

      events.push({
        seq,
        receipt,
        entity: call.entity,
        eventId,
        occurredAt,
        recordedAt,
        summary,
        evidenceRef,
        ...(corrects ? { corrects } : {}),
        payloadDigest,
        ...(operationId ? { operationId } : {}),
      });
    }

    const rawNextCursor =
      typeof payload['nextCursor'] === 'string' && payload['nextCursor'].trim()
        ? payload['nextCursor'].trim()
        : undefined;
    const nextCursor = rawNextCursor
      ? encodeScopedMcpLedgerCursor({
          domain: ctx.domain,
          bindingKey: ctx.bindingKey,
          entity: call.entity,
          upstreamCursor: rawNextCursor,
        })
      : undefined;
    const hasMore =
      typeof payload['hasMore'] === 'boolean' ? payload['hasMore'] && Boolean(nextCursor) : Boolean(nextCursor);

    return {
      ok: true,
      entity: call.entity,
      scope: {
        domain: ctx.domain,
        bindingKey: ctx.bindingKey,
        provider: ctx.provider,
      },
      events,
      hasMore,
      ...(nextCursor ? { nextCursor } : {}),
      observedAt: finishedAt,
    };
  }

  async append(_call: LedgerAppendCall, _ctx: CapabilityCallContext): Promise<WriteResult> {
    return {
      state: 'rejected',
      reason: 'unsupported',
      detail: 'Stage 2 MCP ledger adapter is read-only; verified writes are introduced in Stage 3.',
    };
  }
}
