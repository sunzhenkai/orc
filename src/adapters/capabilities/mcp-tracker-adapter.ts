import {
  MCP_PROFILE_TRACKER_PROVIDER_ID,
  resolveMcpProfileToolTarget,
  type CapabilityBindingsConfig,
} from '../../domain/capability-bindings.js';
import {
  TRACKER_V1_CONTRACT,
  type CapabilityCallContext,
  type CapabilityReadFailureReason,
  type WriteResult,
} from '../../domain/capability-contracts.js';
import {
  computeTrackerPayloadDigest,
  encodeScopedTrackerRef,
  filterInboundTrackerFields,
  filterTrackerPrivateText,
  TRACKER_MAX_NOTE_LENGTH,
  TRACKER_MAX_TITLE_LENGTH,
  type TrackerAdapter,
  type TrackerAdapterDescriptor,
  type TrackerCreateCall,
  type TrackerGetCall,
  type TrackerGetResult,
  type TrackerIssueView,
  type TrackerOperation,
  type TrackerOperationLookupResult,
  type TrackerUpdateCall,
} from '../../domain/capability-tracker.js';
import {
  formatExternalMcpApprovalKind,
  mapExternalMcpToolPolicy,
  type ExternalMcpConfig,
  type ExternalMcpToolAnnotations,
} from '../../domain/external-mcp.js';
import type { PluginToolTier } from '../../domain/types.js';
import type { McpClientManager } from '../mcp/mcp-client-manager.js';

export { MCP_PROFILE_TRACKER_PROVIDER_ID };

const FAILURE_REASONS = new Set<CapabilityReadFailureReason>([
  'missing',
  'denied',
  'unsupported',
  'unavailable',
  'invalid',
]);

export interface McpTrackerAdapterOptions {
  readonly mcpClients: McpClientManager;
  readonly getExternalMcpConfig: () => ExternalMcpConfig;
  readonly getBindingsConfig: () => CapabilityBindingsConfig;
  /** Enables advertising `tracker.update` (still gated per binding by `supportsConditionalUpdate: true`). */
  readonly supportsConditionalUpdate?: boolean;
}

export interface InspectedMcpTrackerToolPolicy {
  readonly serverId: string;
  readonly toolName: string;
  readonly tier: PluginToolTier;
  readonly destructive: boolean;
  readonly approvalKind: string;
  readonly annotations?: ExternalMcpToolAnnotations;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isReadFailureReason(value: unknown): value is CapabilityReadFailureReason {
  return typeof value === 'string' && FAILURE_REASONS.has(value as CapabilityReadFailureReason);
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
 * External `tracker/v1` adapter backed by `McpClientManager` and trusted MCP profile
 * configuration (ADR 0024 Stage 4).
 *
 * Enforces strict private field filtering on both outbound arguments and inbound views,
 * per-call deadlines, stale-revision conflict mapping, and conditional-update gating.
 */
export class McpTrackerAdapter implements TrackerAdapter {
  readonly descriptor: TrackerAdapterDescriptor;

  constructor(private readonly options: McpTrackerAdapterOptions) {
    const supportsConditionalUpdate = options.supportsConditionalUpdate === true;
    this.descriptor = {
      providerId: MCP_PROFILE_TRACKER_PROVIDER_ID,
      contract: TRACKER_V1_CONTRACT,
      supportedOperations: supportsConditionalUpdate
        ? ['tracker.get', 'tracker.create', 'tracker.update']
        : ['tracker.get', 'tracker.create'],
      supportsConditionalUpdate,
      supportsIdempotency: false,
      supportsOperationLookup: false,
      supportsDuplicateSearch: false,
    };
  }

  inspectToolTransportPolicy(
    domain: string,
    op: TrackerOperation,
  ): InspectedMcpTrackerToolPolicy | undefined {
    const normalizedDomain = domain.trim().toLowerCase();
    const binding = this.options.getBindingsConfig().domains[normalizedDomain]?.tracker;
    if (!binding || binding.enabled === false || !binding.profileId) {
      return undefined;
    }
    const mappedToolName = binding.tools?.[op]?.trim();
    if (!mappedToolName) return undefined;
    const resolved = resolveMcpProfileToolTarget({
      externalMcpConfig: this.options.getExternalMcpConfig(),
      profileId: binding.profileId,
      domain: normalizedDomain,
      toolName: mappedToolName,
    });
    if (!resolved.ok) return undefined;

    const snapshot = this.options.mcpClients.getSnapshot(resolved.server.id);
    const descriptor = snapshot?.find((t) => t.name === resolved.toolName);
    const isWriteOp = op === 'tracker.create' || op === 'tracker.update';

    if (!descriptor) {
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
    // Semantic writes are always at least side_effect (ADR 0024).
    const tier: PluginToolTier = isWriteOp ? 'side_effect' : policy.tier;
    return {
      serverId: resolved.server.id,
      toolName: resolved.toolName,
      tier,
      destructive: policy.destructive,
      approvalKind: formatExternalMcpApprovalKind(resolved.server.id, tier),
      ...(descriptor.annotations ? { annotations: descriptor.annotations } : {}),
    };
  }

  private resolveTargetForContext(
    ctx: CapabilityCallContext,
    op: TrackerOperation,
  ):
    | { readonly ok: true; readonly serverId: string; readonly toolName: string; readonly allowedProjects: readonly string[] }
    | { readonly ok: false; readonly reason: CapabilityReadFailureReason; readonly detail: string } {
    const binding = this.options.getBindingsConfig().domains[ctx.domain]?.tracker;
    if (!binding || binding.enabled === false || !binding.profileId) {
      return {
        ok: false,
        reason: 'denied',
        detail: `No active MCP tracker binding found for domain '${ctx.domain}'.`,
      };
    }
    if (op === 'tracker.update' && binding.supportsConditionalUpdate !== true) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: `MCP tracker binding for domain '${ctx.domain}' does not enable conditional updates.`,
      };
    }
    const mappedTool = binding.tools?.[op]?.trim();
    if (!mappedTool) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: `Operation '${op}' is not mapped in domain '${ctx.domain}' tracker binding.`,
      };
    }
    const target = resolveMcpProfileToolTarget({
      externalMcpConfig: this.options.getExternalMcpConfig(),
      profileId: binding.profileId,
      domain: ctx.domain,
      toolName: mappedTool,
    });
    if (!target.ok) {
      return { ok: false, reason: target.reason, detail: target.detail };
    }
    return {
      ok: true,
      serverId: target.server.id,
      toolName: target.toolName,
      allowedProjects: binding.projects,
    };
  }

  private async invokeWithDeadline(
    serverId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    deadlineAt: string,
  ): Promise<
    | {
        readonly ok: true;
        readonly result: {
          readonly isError: boolean;
          readonly content: string;
          readonly structuredContent?: unknown;
        };
      }
    | { readonly ok: false; readonly detail: string }
  > {
    const timeoutMs = computeRemainingTimeoutMs(deadlineAt);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new Error(`MCP tracker call '${serverId}:${toolName}' timed out after ${timeoutMs}ms.`),
        );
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
      return { ok: false, detail: filterTrackerPrivateText(detail, 300) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async get(call: TrackerGetCall, ctx: CapabilityCallContext): Promise<TrackerGetResult> {
    const observedAt = new Date().toISOString();
    const target = this.resolveTargetForContext(ctx, 'tracker.get');
    if (!target.ok) {
      return {
        ok: false,
        reason: target.reason,
        ref: call.ref,
        observedAt,
        detail: target.detail,
      };
    }

    const invoked = await this.invokeWithDeadline(
      target.serverId,
      target.toolName,
      { ref: call.ref },
      ctx.deadlineAt,
    );
    const finishedAt = new Date().toISOString();
    if (!invoked.ok) {
      return {
        ok: false,
        reason: 'unavailable',
        ref: call.ref,
        observedAt: finishedAt,
        detail: invoked.detail,
      };
    }

    const payload = parseToolPayload(invoked.result);
    if (invoked.result.isError) {
      const reason = isReadFailureReason(payload?.['reason']) ? payload['reason'] : 'unavailable';
      const detail =
        typeof payload?.['detail'] === 'string'
          ? filterTrackerPrivateText(payload['detail'], 300)
          : filterTrackerPrivateText(invoked.result.content || 'MCP tracker.get failed.', 300);
      return { ok: false, reason, ref: call.ref, observedAt: finishedAt, detail };
    }
    if (!payload) {
      return {
        ok: false,
        reason: 'invalid',
        ref: call.ref,
        observedAt: finishedAt,
        detail: 'MCP tracker.get response was not a valid JSON object.',
      };
    }
    if (payload['ok'] === false || payload['found'] === false || payload['missing'] === true) {
      const reason = isReadFailureReason(payload['reason'])
        ? payload['reason']
        : payload['found'] === false || payload['missing'] === true
          ? 'missing'
          : 'unavailable';
      return {
        ok: false,
        reason,
        ref: call.ref,
        observedAt: finishedAt,
        ...(typeof payload['detail'] === 'string'
          ? { detail: filterTrackerPrivateText(payload['detail'], 300) }
          : {}),
      };
    }

    const rawIssue = isPlainRecord(payload['issue']) ? payload['issue'] : payload;
    const filtered = filterInboundTrackerFields(rawIssue);
    if (!filtered.ref || filtered.ref !== call.ref) {
      return {
        ok: false,
        reason: 'invalid',
        ref: call.ref,
        observedAt: finishedAt,
        detail: `Discarded out-of-scope tracker.get response (expected ref '${call.ref}', received '${filtered.ref ?? ''}').`,
      };
    }
    const project = filtered.project ?? target.allowedProjects[0];
    if (!project || !target.allowedProjects.includes(project)) {
      return {
        ok: false,
        reason: 'denied',
        ref: call.ref,
        observedAt: finishedAt,
        detail: `Discarded tracker issue outside allowed projects [${target.allowedProjects.join(', ')}] (received '${project ?? ''}').`,
      };
    }
    if (!filtered.title || !filtered.status || !filtered.revision) {
      return {
        ok: false,
        reason: 'invalid',
        ref: call.ref,
        observedAt: finishedAt,
        detail: 'MCP tracker.get response missing required fields (title, status, revision).',
      };
    }

    const scopedRef = encodeScopedTrackerRef({
      domain: ctx.domain,
      bindingKey: ctx.bindingKey,
      project,
      externalRef: filtered.ref,
    });
    const issue: TrackerIssueView = {
      ref: filtered.ref,
      scopedRef,
      scope: {
        domain: ctx.domain,
        bindingKey: ctx.bindingKey,
        provider: ctx.provider,
        project,
      },
      project,
      title: filtered.title,
      status: filtered.status,
      revision: filtered.revision,
      updatedAt: filtered.updatedAt ?? finishedAt,
      ...(filtered.evidenceRef ? { evidenceRef: filtered.evidenceRef } : {}),
      ...(filtered.url ? { url: filtered.url } : {}),
      observedAt: finishedAt,
    };
    return { ok: true, issue, observedAt: finishedAt };
  }

  async create(
    call: TrackerCreateCall & { readonly project: string },
    ctx: CapabilityCallContext,
  ): Promise<WriteResult> {
    const target = this.resolveTargetForContext(ctx, 'tracker.create');
    if (!target.ok) {
      return {
        state: 'rejected',
        reason: target.reason === 'denied' ? 'denied' : 'unsupported',
        detail: target.detail,
      };
    }
    if (!target.allowedProjects.includes(call.project)) {
      return {
        state: 'rejected',
        reason: 'denied',
        detail: `Project '${call.project}' is not allowed in binding '${ctx.bindingKey}'.`,
      };
    }

    // Only approved, filtered fields cross the external boundary.
    const outboundArgs: Record<string, unknown> = {
      project: call.project,
      title: filterTrackerPrivateText(call.title, TRACKER_MAX_TITLE_LENGTH),
      evidenceRef: call.evidenceRef,
      ...(ctx.operationId ? { operationId: ctx.operationId } : {}),
    };
    const invoked = await this.invokeWithDeadline(
      target.serverId,
      target.toolName,
      outboundArgs,
      ctx.deadlineAt,
    );
    if (!invoked.ok) {
      return {
        state: 'unknown',
        correlationId: ctx.requestId,
        detail: invoked.detail,
      };
    }

    const payload = parseToolPayload(invoked.result);
    if (invoked.result.isError || !payload) {
      return {
        state: 'rejected',
        reason: 'invalid',
        detail: filterTrackerPrivateText(
          (typeof payload?.['detail'] === 'string' ? payload['detail'] : invoked.result.content) ||
            'MCP tracker.create failed.',
          300,
        ),
      };
    }
    if (payload['state'] === 'conflict') {
      return {
        state: 'conflict',
        ...(typeof payload['currentRevision'] === 'string'
          ? { currentRevision: payload['currentRevision'] }
          : {}),
        ...(typeof payload['detail'] === 'string'
          ? { detail: filterTrackerPrivateText(payload['detail'], 300) }
          : {}),
      };
    }
    const ref =
      typeof payload['ref'] === 'string'
        ? payload['ref'].trim()
        : typeof payload['receipt'] === 'string'
          ? payload['receipt'].trim()
          : '';
    if (!ref) {
      return {
        state: 'unknown',
        correlationId: ctx.requestId,
        detail: 'MCP tracker.create response did not include an issue ref/receipt.',
      };
    }
    const revision =
      typeof payload['revision'] === 'string' && payload['revision'].trim()
        ? payload['revision'].trim()
        : undefined;
    return {
      state: 'applied',
      receipt: ref,
      ...(revision ? { revision } : {}),
    };
  }

  async update(call: TrackerUpdateCall, ctx: CapabilityCallContext): Promise<WriteResult> {
    if (!this.descriptor.supportsConditionalUpdate) {
      return {
        state: 'rejected',
        reason: 'unsupported',
        detail: 'MCP tracker adapter does not support conditional updates.',
      };
    }
    const target = this.resolveTargetForContext(ctx, 'tracker.update');
    if (!target.ok) {
      return {
        state: 'rejected',
        reason: target.reason === 'denied' ? 'denied' : 'unsupported',
        detail: target.detail,
      };
    }

    const outboundArgs: Record<string, unknown> = {
      ref: call.ref,
      expectedRevision: call.expectedRevision,
      note: filterTrackerPrivateText(call.note, TRACKER_MAX_NOTE_LENGTH),
      ...(ctx.operationId ? { operationId: ctx.operationId } : {}),
    };
    const invoked = await this.invokeWithDeadline(
      target.serverId,
      target.toolName,
      outboundArgs,
      ctx.deadlineAt,
    );
    if (!invoked.ok) {
      return {
        state: 'unknown',
        correlationId: ctx.requestId,
        detail: invoked.detail,
      };
    }

    const payload = parseToolPayload(invoked.result);
    if (!payload) {
      return {
        state: 'rejected',
        reason: 'invalid',
        detail: 'MCP tracker.update response was not a valid JSON object.',
      };
    }
    if (payload['state'] === 'conflict' || payload['staleRevision'] === true) {
      return {
        state: 'conflict',
        ...(typeof payload['currentRevision'] === 'string'
          ? { currentRevision: payload['currentRevision'] }
          : {}),
        detail:
          typeof payload['detail'] === 'string'
            ? filterTrackerPrivateText(payload['detail'], 300)
            : `Stale expectedRevision '${call.expectedRevision}' rejected by tracker.`,
      };
    }
    if (invoked.result.isError) {
      return {
        state: 'rejected',
        reason: 'invalid',
        detail: filterTrackerPrivateText(
          (typeof payload['detail'] === 'string' ? payload['detail'] : invoked.result.content) ||
            'MCP tracker.update failed.',
          300,
        ),
      };
    }
    const revision =
      typeof payload['revision'] === 'string' && payload['revision'].trim()
        ? payload['revision'].trim()
        : undefined;
    const receipt =
      typeof payload['receipt'] === 'string' && payload['receipt'].trim()
        ? payload['receipt'].trim()
        : call.ref;
    return {
      state: 'applied',
      receipt,
      ...(revision ? { revision } : {}),
    };
  }
}

// ---- FakeTrackerAdapter (in-memory conformance & Stage 4 test double) ----

export interface FakeTrackerStoredIssue {
  readonly ref: string;
  readonly project: string;
  title: string;
  status: string;
  revisionNum: number;
  updatedAt: string;
  evidenceRef?: string;
  url?: string;
  notes: string[];
  /** Simulated private upstream fields that MUST be stripped by private field filtering. */
  privateFields?: Record<string, unknown>;
}

export interface FakeTrackerAdapterOptions {
  readonly providerId?: string;
  readonly supportsConditionalUpdate?: boolean;
  readonly supportsIdempotency?: boolean;
  readonly supportsOperationLookup?: boolean;
  readonly supportsDuplicateSearch?: boolean;
}

/**
 * Deterministic in-memory `tracker/v1` adapter supporting shared conformance testing,
 * cross-machine resume simulation (shared backend across independent `OrcApp` instances),
 * stale revision conflict rejection, duplicate detection, and private field stripping.
 */
export class FakeTrackerAdapter implements TrackerAdapter {
  readonly descriptor: TrackerAdapterDescriptor;
  readonly issues = new Map<string, FakeTrackerStoredIssue>();
  private readonly byOperationId = new Map<
    string,
    { readonly ref: string; readonly revision: string; readonly payloadDigest: string }
  >();
  private nextId = 1;
  getCalls = 0;
  createCalls = 0;
  updateCalls = 0;

  constructor(options: FakeTrackerAdapterOptions = {}) {
    const supportsConditionalUpdate = options.supportsConditionalUpdate ?? false;
    this.descriptor = {
      providerId: options.providerId ?? 'fake-tracker',
      contract: TRACKER_V1_CONTRACT,
      supportedOperations: supportsConditionalUpdate
        ? ['tracker.get', 'tracker.create', 'tracker.update']
        : ['tracker.get', 'tracker.create'],
      supportsConditionalUpdate,
      supportsIdempotency: options.supportsIdempotency ?? true,
      supportsOperationLookup: options.supportsOperationLookup ?? true,
      supportsDuplicateSearch: options.supportsDuplicateSearch ?? true,
    };
  }

  seedIssue(input: {
    readonly ref?: string;
    readonly project: string;
    readonly title: string;
    readonly status?: string;
    readonly revisionNum?: number;
    readonly evidenceRef?: string;
    readonly url?: string;
    readonly privateFields?: Record<string, unknown>;
  }): FakeTrackerStoredIssue {
    const ref = input.ref ?? `${input.project.toUpperCase()}-${this.nextId++}`;
    const stored: FakeTrackerStoredIssue = {
      ref,
      project: input.project.trim().toLowerCase(),
      title: input.title,
      status: input.status ?? 'open',
      revisionNum: input.revisionNum ?? 1,
      updatedAt: new Date().toISOString(),
      ...(input.evidenceRef ? { evidenceRef: input.evidenceRef } : {}),
      ...(input.url ? { url: input.url } : {}),
      notes: [],
      ...(input.privateFields ? { privateFields: { ...input.privateFields } } : {}),
    };
    this.issues.set(ref, stored);
    return stored;
  }

  setIssueStatusExternally(ref: string, status: string): FakeTrackerStoredIssue {
    const existing = this.issues.get(ref);
    if (!existing) throw new Error(`FakeTrackerAdapter issue '${ref}' not found.`);
    existing.status = status;
    existing.revisionNum += 1;
    existing.updatedAt = new Date().toISOString();
    return existing;
  }

  private toIssueView(
    stored: FakeTrackerStoredIssue,
    ctx: CapabilityCallContext,
    observedAt: string,
  ): TrackerIssueView {
    // Run through the exact inbound private-field filter to prove private fields never leak.
    const rawUpstream: Record<string, unknown> = {
      ...(stored.privateFields ?? {}),
      ref: stored.ref,
      project: stored.project,
      title: stored.title,
      status: stored.status,
      revision: `rev:${stored.revisionNum}`,
      updatedAt: stored.updatedAt,
      ...(stored.evidenceRef ? { evidenceRef: stored.evidenceRef } : {}),
      ...(stored.url ? { url: stored.url } : {}),
    };
    const filtered = filterInboundTrackerFields(rawUpstream);
    const scopedRef = encodeScopedTrackerRef({
      domain: ctx.domain,
      bindingKey: ctx.bindingKey,
      project: stored.project,
      externalRef: stored.ref,
    });
    return {
      ref: filtered.ref ?? stored.ref,
      scopedRef,
      scope: {
        domain: ctx.domain,
        bindingKey: ctx.bindingKey,
        provider: ctx.provider,
        project: stored.project,
      },
      project: filtered.project ?? stored.project,
      title: filtered.title ?? stored.title,
      status: filtered.status ?? stored.status,
      revision: filtered.revision ?? `rev:${stored.revisionNum}`,
      updatedAt: filtered.updatedAt ?? stored.updatedAt,
      ...(filtered.evidenceRef ? { evidenceRef: filtered.evidenceRef } : {}),
      ...(filtered.url ? { url: filtered.url } : {}),
      observedAt,
    };
  }

  async get(call: TrackerGetCall, ctx: CapabilityCallContext): Promise<TrackerGetResult> {
    this.getCalls += 1;
    const observedAt = new Date().toISOString();
    const stored = this.issues.get(call.ref);
    if (!stored) {
      return {
        ok: false,
        reason: 'missing',
        ref: call.ref,
        observedAt,
        detail: `External issue '${call.ref}' not found.`,
      };
    }
    return {
      ok: true,
      issue: this.toIssueView(stored, ctx, observedAt),
      observedAt,
    };
  }

  async create(
    call: TrackerCreateCall & { readonly project: string },
    ctx: CapabilityCallContext,
  ): Promise<WriteResult> {
    this.createCalls += 1;
    const cleanTitle = filterTrackerPrivateText(call.title, TRACKER_MAX_TITLE_LENGTH);
    const digest = computeTrackerPayloadDigest({
      op: 'tracker.create',
      project: call.project,
      title: cleanTitle,
      evidenceRef: call.evidenceRef,
    });

    if (ctx.operationId) {
      const opKey = `${ctx.domain}:${ctx.bindingKey}:${ctx.operationId}`;
      const existing = this.byOperationId.get(opKey);
      if (existing) {
        if (existing.payloadDigest === digest) {
          return { state: 'applied', receipt: existing.ref, revision: existing.revision };
        }
        return {
          state: 'conflict',
          currentRevision: existing.revision,
          detail: `Operation ID '${ctx.operationId}' already created issue '${existing.ref}' with a different payload.`,
        };
      }
    }

    const created = this.seedIssue({
      project: call.project,
      title: cleanTitle,
      evidenceRef: call.evidenceRef,
    });
    const revision = `rev:${created.revisionNum}`;
    if (ctx.operationId) {
      const opKey = `${ctx.domain}:${ctx.bindingKey}:${ctx.operationId}`;
      this.byOperationId.set(opKey, {
        ref: created.ref,
        revision,
        payloadDigest: digest,
      });
    }
    return {
      state: 'applied',
      receipt: created.ref,
      revision,
    };
  }

  async update(call: TrackerUpdateCall, ctx: CapabilityCallContext): Promise<WriteResult> {
    if (!this.descriptor.supportsConditionalUpdate) {
      return {
        state: 'rejected',
        reason: 'unsupported',
        detail: `Tracker '${this.descriptor.providerId}' does not support conditional updates.`,
      };
    }
    this.updateCalls += 1;
    const existing = this.issues.get(call.ref);
    if (!existing) {
      return {
        state: 'rejected',
        reason: 'invalid',
        detail: `External issue '${call.ref}' does not exist.`,
      };
    }
    const currentRevision = `rev:${existing.revisionNum}`;
    if (call.expectedRevision !== currentRevision) {
      return {
        state: 'conflict',
        currentRevision,
        detail: `Stale expectedRevision '${call.expectedRevision}' (current revision is '${currentRevision}').`,
      };
    }
    const cleanNote = filterTrackerPrivateText(call.note, TRACKER_MAX_NOTE_LENGTH);
    existing.notes.push(cleanNote);
    existing.revisionNum += 1;
    existing.updatedAt = new Date().toISOString();
    const nextRevision = `rev:${existing.revisionNum}`;
    if (ctx.operationId) {
      const opKey = `${ctx.domain}:${ctx.bindingKey}:${ctx.operationId}`;
      this.byOperationId.set(opKey, {
        ref: existing.ref,
        revision: nextRevision,
        payloadDigest: computeTrackerPayloadDigest({
          op: 'tracker.update',
          ref: call.ref,
          expectedRevision: call.expectedRevision,
          note: cleanNote,
        }),
      });
    }
    return {
      state: 'applied',
      receipt: existing.ref,
      revision: nextRevision,
    };
  }

  async lookupByOperationId(
    operationId: string,
    ctx: CapabilityCallContext,
  ): Promise<TrackerOperationLookupResult> {
    const observedAt = new Date().toISOString();
    const opKey = `${ctx.domain}:${ctx.bindingKey}:${operationId}`;
    const entry = this.byOperationId.get(opKey);
    if (!entry) return { found: false, observedAt };
    const stored = this.issues.get(entry.ref);
    return {
      found: true,
      ref: entry.ref,
      revision: entry.revision,
      payloadDigest: entry.payloadDigest,
      ...(stored ? { issue: this.toIssueView(stored, ctx, observedAt) } : {}),
      observedAt,
    };
  }

  async findDuplicates(
    query: { readonly project: string; readonly title: string },
    ctx: CapabilityCallContext,
  ): Promise<readonly TrackerIssueView[]> {
    const observedAt = new Date().toISOString();
    const normProj = query.project.trim().toLowerCase();
    const normTitle = query.title.trim().toLowerCase();
    const matches: TrackerIssueView[] = [];
    for (const issue of this.issues.values()) {
      if (issue.project !== normProj) continue;
      if (
        issue.title.toLowerCase() === normTitle ||
        issue.title.toLowerCase().includes(normTitle) ||
        normTitle.includes(issue.title.toLowerCase())
      ) {
        matches.push(this.toIssueView(issue, ctx, observedAt));
      }
    }
    return matches;
  }
}
