import crypto from 'node:crypto';
import fs from 'node:fs';
import type { McpClientManager } from '../adapters/mcp/mcp-client-manager.js';
import type {
  CapabilityLedgerStore,
  ListTrackerLinksFilter,
  ListWriteIntentsFilter,
} from '../adapters/storage/capability-ledger-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  LocalSqliteLedgerAdapter,
  LOCAL_SQLITE_LEDGER_PROVIDER_ID,
} from '../adapters/capabilities/local-sqlite-ledger-adapter.js';
import {
  McpLedgerAdapter,
  MCP_PROFILE_LEDGER_PROVIDER_ID,
} from '../adapters/capabilities/mcp-ledger-adapter.js';
import {
  McpTrackerAdapter,
  MCP_PROFILE_TRACKER_PROVIDER_ID,
} from '../adapters/capabilities/mcp-tracker-adapter.js';
import {
  buildKnowledgeBindingKey,
  buildLedgerBindingKey,
  buildTrackerBindingKey,
  CAPABILITY_BINDINGS_SETTING_KEY,
  CapabilityBindingResolver,
  computeKnowledgeBindingVersion,
  computeLedgerBindingVersion,
  computeTrackerBindingVersion,
  normalizeCapabilityBindingsConfig,
  normalizeCapabilityDomainSlug,
  serializeCapabilityBindingsConfig,
  validateSetKnowledgeBindingInput,
  validateSetLedgerBindingInput,
  validateSetTrackerBindingInput,
  type CapabilityBindingsConfig,
  type DomainCapabilityBindings,
  type KnowledgeBindingConfig,
  type LedgerBindingConfig,
  type ResolveKnowledgeBindingInput,
  type ResolveKnowledgeBindingResult,
  type ResolveLedgerBindingInput,
  type ResolveLedgerBindingResult,
  type ResolveTrackerBindingInput,
  type ResolveTrackerBindingResult,
  type SetKnowledgeBindingInput,
  type SetLedgerBindingInput,
  type SetTrackerBindingInput,
  type TrackerBindingConfig,
  type WorkspaceCapabilityRequest,
} from '../domain/capability-bindings.js';
import {
  computeCanonicalSha256,
  computeLedgerPayloadDigest,
  createCapabilityOperationId,
  createCapabilityRequestId,
  KNOWLEDGE_V1_CONTRACT,
  type CapabilityActorRole,
  type CapabilityCallContext,
  type CapabilityReadFailureReason,
  type WriteRejectionReason,
  type WriteResult,
} from '../domain/capability-contracts.js';
import {
  LEDGER_DEFAULT_HISTORY_LIMIT,
  validateLedgerCall,
  type LedgerAdapter,
  type LedgerAdapterDescriptor,
  type LedgerAppendCall,
  type LedgerGetCall,
  type LedgerGetResult,
  type LedgerHistoryCall,
  type LedgerHistoryResult,
  type LedgerOperation,
  type LedgerOperationLookupResult,
} from '../domain/capability-ledger.js';
import {
  buildRedactedWritePreview,
  validateWriteAuthorization,
  type CapabilityWriteIntent,
  type WriteAuthorizationInput,
} from '../domain/capability-writes.js';
import {
  computeTrackerPayloadDigest,
  decodeScopedTrackerRef,
  encodeScopedTrackerRef,
  validateTrackerAdapterDescriptor,
  validateTrackerCall,
  type TrackerAdapter,
  type TrackerAdapterDescriptor,
  type TrackerCreateCall,
  type TrackerGetResult,
  type TrackerIssueView,
  type TrackerLinkRecord,
  type TrackerOperation,
} from '../domain/capability-tracker.js';
import type {
  ExternalMcpConfig,
  ExternalMcpToolAnnotations,
} from '../domain/external-mcp.js';
import {
  preflightKnowledgeWrite,
  type KnowledgeWriteInput,
} from '../domain/knowledge.js';
import type { SkillPoliciesConfig, SkillPolicyAgentMode } from '../domain/skill-policy.js';
import type { PluginToolTier } from '../domain/types.js';
import type { KnowledgeService } from './knowledge-service.js';
import type { LifecycleHookService } from './lifecycle-hook-service.js';

const DEFAULT_CAPABILITY_DEADLINE_MS = 15_000;
const DEFAULT_CLAIM_LEASE_MS = 30_000;

export interface CapabilityServiceOptions {
  readonly orcHome?: string;
  readonly ledgerDbPath?: string;
  readonly adapters?: readonly LedgerAdapter[];
  readonly trackerAdapters?: readonly TrackerAdapter[];
  readonly defaultDeadlineMs?: number;
  readonly defaultClaimLeaseMs?: number;
  readonly workerId?: string;
  readonly mcpClients?: McpClientManager;
  readonly getExternalMcpConfig?: () => ExternalMcpConfig;
  readonly knowledge?: KnowledgeService;
  readonly lifecycleHooks?: LifecycleHookService;
}

export interface DomainCapabilityBindingSummary {
  readonly domain: string;
  readonly bindings: DomainCapabilityBindings;
  readonly ledgerBindingKey?: string;
  readonly ledgerBindingVersion?: string;
  readonly knowledgeBindingKey?: string;
  readonly knowledgeBindingVersion?: string;
  readonly trackerBindingKey?: string;
  readonly trackerBindingVersion?: string;
}

export interface LedgerBindingSummary {
  readonly domain: string;
  readonly binding: LedgerBindingConfig;
  readonly bindingKey: string;
  readonly bindingVersion: string;
}

export interface KnowledgeBindingSummary {
  readonly domain: string;
  readonly binding: KnowledgeBindingConfig;
  readonly bindingKey: string;
  readonly bindingVersion: string;
}

export interface TrackerBindingSummary {
  readonly domain: string;
  readonly binding: TrackerBindingConfig;
  readonly bindingKey: string;
  readonly bindingVersion: string;
}

export interface TrackerGetServiceInput {
  readonly domain?: string;
  readonly ref?: string;
  readonly scopedRef?: string;
  readonly sessionId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export interface TrackerCreateServiceInput {
  readonly domain: string;
  readonly project?: string;
  readonly title: string;
  readonly evidenceRef: string;
  readonly operationId?: string;
  readonly authorization: WriteAuthorizationInput;
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly attemptId?: string;
  readonly machineId?: string;
  readonly sessionId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export type TrackerCreateServiceResult =
  | {
      readonly ok: true;
      readonly ref: string;
      readonly scopedRef: string;
      readonly project: string;
      readonly revision?: string;
      readonly intentId: string;
      readonly deduplicated: boolean;
      readonly link?: TrackerLinkRecord;
    }
  | {
      readonly ok: false;
      readonly reason: WriteRejectionReason | 'conflict' | 'unknown' | 'pending';
      readonly detail: string;
      readonly currentRevision?: string;
      readonly intentId?: string;
    };

export interface TrackerUpdateServiceInput {
  readonly domain?: string;
  readonly ref?: string;
  readonly scopedRef?: string;
  readonly expectedRevision: string;
  readonly note: string;
  readonly operationId?: string;
  readonly authorization: WriteAuthorizationInput;
  readonly workSessionId?: string;
  readonly sessionId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export type TrackerUpdateServiceResult =
  | {
      readonly ok: true;
      readonly ref: string;
      readonly revision?: string;
    }
  | {
      readonly ok: false;
      readonly reason: WriteRejectionReason | 'conflict' | 'unknown' | 'pending';
      readonly detail: string;
      readonly currentRevision?: string;
    };

export interface ResumeFromScopedTrackerRefInput {
  readonly scopedRef: string;
  readonly workSessionId: string;
  readonly sessionCode?: string;
  readonly attemptId?: string;
  readonly machineId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export type ResumeFromScopedTrackerRefResult =
  | {
      readonly ok: true;
      readonly issue: TrackerIssueView;
      readonly link: TrackerLinkRecord;
      readonly localSessionAutoCompleted: false;
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly detail: string;
    };

export interface SyncExternalTrackerStatusResult {
  readonly ok: boolean;
  readonly issue?: TrackerIssueView;
  readonly links: readonly TrackerLinkRecord[];
  /** Enforces ADR 0024: resolving an external issue never auto-completes a local WorkSession. */
  readonly localSessionAutoCompleted: false;
  readonly detail?: string;
}

export interface LedgerToolTransportPolicy {
  readonly tier: PluginToolTier;
  readonly destructive: boolean;
  readonly serverId?: string;
  readonly approvalKind?: string;
  readonly annotations?: ExternalMcpToolAnnotations;
}

export interface LedgerGetServiceInput {
  readonly domain: string;
  readonly entity: string;
  readonly sessionId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export interface LedgerHistoryServiceInput {
  readonly domain: string;
  readonly entity: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly sessionId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export interface LedgerAppendServiceInput {
  readonly domain: string;
  readonly entity: string;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly evidenceRef: string;
  readonly corrects?: string;
  readonly operationId?: string;
  readonly sessionId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export interface LedgerLookupByOperationIdInput {
  readonly domain: string;
  readonly operationId: string;
  readonly sessionId?: string;
  readonly role?: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
  readonly deadlineMs?: number;
}

export type LedgerLookupServiceResult =
  | LedgerOperationLookupResult
  | {
      readonly found: false;
      readonly reason: CapabilityReadFailureReason;
      readonly detail?: string;
      readonly observedAt: string;
    };

function mapReadFailureToWriteRejection(
  reason: CapabilityReadFailureReason,
): WriteRejectionReason {
  switch (reason) {
    case 'denied':
      return 'denied';
    case 'invalid':
      return 'invalid';
    case 'missing':
    case 'unsupported':
    case 'unavailable':
      return 'unsupported';
  }
}

export type PrepareWriteIntentInput =
  | {
      readonly kind: 'ledger.append';
      readonly domain: string;
      readonly entity: string;
      readonly eventId: string;
      readonly occurredAt: string;
      readonly summary: string;
      readonly evidenceRef: string;
      readonly corrects?: string;
      readonly operationId?: string;
      readonly role?: CapabilityActorRole;
      readonly workSessionId?: string;
      readonly sessionId?: string;
      readonly requiredForCloseout?: boolean;
      readonly workspaceRequest?: WorkspaceCapabilityRequest;
    }
  | {
      readonly kind: 'knowledge.write';
      readonly domain: string;
      readonly sourceId?: string;
      readonly cwd: string;
      readonly input: KnowledgeWriteInput;
      readonly operationId?: string;
      readonly role?: CapabilityActorRole;
      readonly workSessionId?: string;
      readonly sessionId?: string;
      readonly requiredForCloseout?: boolean;
      readonly workspaceRequest?: WorkspaceCapabilityRequest;
    };

export type PrepareWriteIntentResult =
  | {
      readonly ok: true;
      readonly intent: CapabilityWriteIntent;
      readonly reused: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: WriteRejectionReason | 'conflict';
      readonly detail: string;
      readonly existingIntent?: CapabilityWriteIntent;
    };

export type ApproveWriteIntentResult =
  | { readonly ok: true; readonly intent: CapabilityWriteIntent }
  | { readonly ok: false; readonly reason: WriteRejectionReason | 'conflict'; readonly detail: string };

export interface DeliverWriteIntentOptions {
  readonly workerId?: string;
  readonly leaseMs?: number;
  readonly nowMs?: number;
  readonly deadlineMs?: number;
  /** Test-only fault injection hook: throws after claim and BEFORE persisting 'dispatched'. */
  readonly simulateCrashBeforeDispatch?: boolean;
  /** Test-only fault injection hook: throws AFTER remote dispatch and BEFORE persisting outcome. */
  readonly simulateCrashAfterDispatch?: boolean;
}

export type DeliverWriteIntentResult =
  | {
      readonly ok: true;
      readonly intent: CapabilityWriteIntent;
      readonly skipped?: boolean;
    }
  | {
      readonly ok: false;
      readonly skipped?: boolean;
      readonly reason: string;
      readonly detail: string;
      readonly intent?: CapabilityWriteIntent;
    };

export interface ReconcilePendingIntentsOptions {
  readonly domain?: string;
  readonly workSessionId?: string;
  readonly intentId?: string;
  readonly workerId?: string;
  readonly leaseMs?: number;
  readonly nowMs?: number;
  readonly deadlineMs?: number;
}

export interface ReconcileIntentItemResult {
  readonly intentId: string;
  readonly previousStatus: string;
  readonly finalStatus: string;
  readonly action:
    | 'reconciled_applied'
    | 'retried_applied'
    | 'still_pending'
    | 'marked_unresolved'
    | 'marked_conflict'
    | 'marked_rejected'
    | 'marked_cancelled'
    | 'skipped_claimed'
    | 'dispatched_pending'
    | 'dispatched_failed';
  readonly intent: CapabilityWriteIntent;
  readonly detail?: string;
}

export interface ReconcilePendingIntentsResult {
  readonly checked: number;
  readonly results: readonly ReconcileIntentItemResult[];
}

export interface ReReadConflictResult {
  readonly intent: CapabilityWriteIntent;
  readonly currentEntity?: LedgerGetResult;
}

interface StoredKnowledgeWritePayload {
  readonly sourceId: string;
  readonly cwd: string;
  readonly space?: string;
  readonly input: KnowledgeWriteInput;
}

export class CapabilityService {
  private readonly adapters = new Map<string, LedgerAdapter>();
  private readonly trackerAdapters = new Map<string, TrackerAdapter>();
  private readonly localLedgerAdapter: LocalSqliteLedgerAdapter;
  private readonly mcpLedgerAdapter: McpLedgerAdapter | undefined;
  private readonly mcpTrackerAdapter: McpTrackerAdapter | undefined;
  private readonly getExternalMcpConfig: (() => ExternalMcpConfig) | undefined;
  private readonly defaultDeadlineMs: number;
  private readonly defaultClaimLeaseMs: number;
  private readonly workerId: string;
  private knowledgeService: KnowledgeService | undefined;
  private lifecycleHooks: LifecycleHookService | undefined;

  constructor(
    private readonly store: SqliteStore,
    options: CapabilityServiceOptions = {},
  ) {
    this.defaultDeadlineMs = options.defaultDeadlineMs ?? DEFAULT_CAPABILITY_DEADLINE_MS;
    this.defaultClaimLeaseMs = options.defaultClaimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    this.workerId =
      options.workerId?.trim() || `wrk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.getExternalMcpConfig = options.getExternalMcpConfig;
    this.knowledgeService = options.knowledge;
    this.lifecycleHooks = options.lifecycleHooks;
    this.localLedgerAdapter = new LocalSqliteLedgerAdapter({
      ...(options.ledgerDbPath ? { dbPath: options.ledgerDbPath } : {}),
      ...(options.orcHome ? { orcHome: options.orcHome } : {}),
    });
    this.registerLedgerAdapter(this.localLedgerAdapter);
    if (options.mcpClients && options.getExternalMcpConfig) {
      this.mcpLedgerAdapter = new McpLedgerAdapter({
        mcpClients: options.mcpClients,
        getExternalMcpConfig: options.getExternalMcpConfig,
        getBindingsConfig: () => this.getBindingsConfig(),
      });
      this.registerLedgerAdapter(this.mcpLedgerAdapter);
      this.mcpTrackerAdapter = new McpTrackerAdapter({
        mcpClients: options.mcpClients,
        getExternalMcpConfig: options.getExternalMcpConfig,
        getBindingsConfig: () => this.getBindingsConfig(),
        supportsConditionalUpdate: true,
      });
      this.registerTrackerAdapter(this.mcpTrackerAdapter);
    }
    for (const adapter of options.adapters ?? []) {
      this.registerLedgerAdapter(adapter);
    }
    for (const tracker of options.trackerAdapters ?? []) {
      this.registerTrackerAdapter(tracker);
    }
  }

  registerTrackerAdapter(adapter: TrackerAdapter): void {
    const check = validateTrackerAdapterDescriptor(adapter.descriptor);
    if (!check.ok) {
      throw new Error(check.detail);
    }
    this.trackerAdapters.set(adapter.descriptor.providerId, adapter);
  }

  unregisterTrackerAdapter(providerId: string): boolean {
    return this.trackerAdapters.delete(providerId);
  }

  getTrackerAdapter(providerId: string): TrackerAdapter | undefined {
    return this.trackerAdapters.get(providerId);
  }

  listTrackerAdapters(): readonly TrackerAdapterDescriptor[] {
    return [...this.trackerAdapters.values()].map((a) => a.descriptor);
  }

  setKnowledgeService(knowledge?: KnowledgeService): void {
    this.knowledgeService = knowledge;
  }

  setLifecycleHooks(hooks?: LifecycleHookService): void {
    this.lifecycleHooks = hooks;
  }

  getLedgerStore(): CapabilityLedgerStore {
    return this.localLedgerAdapter.getStore();
  }

  registerLedgerAdapter(adapter: LedgerAdapter): void {
    this.adapters.set(adapter.descriptor.providerId, adapter);
  }

  unregisterLedgerAdapter(providerId: string): boolean {
    return this.adapters.delete(providerId);
  }

  getLedgerAdapter(providerId: string): LedgerAdapter | undefined {
    return this.adapters.get(providerId);
  }

  listLedgerAdapters(): readonly LedgerAdapterDescriptor[] {
    return [...this.adapters.values()].map((a) => a.descriptor);
  }

  getLocalLedgerAdapter(): LocalSqliteLedgerAdapter {
    return this.localLedgerAdapter;
  }

  // ---- Binding CRUD (lossless in SqliteStore settings) ----

  getBindingsConfig(): CapabilityBindingsConfig {
    const raw = this.store.getSetting<unknown>(CAPABILITY_BINDINGS_SETTING_KEY);
    return normalizeCapabilityBindingsConfig(raw);
  }

  private saveBindingsConfig(config: CapabilityBindingsConfig): void {
    this.store.setSetting(
      CAPABILITY_BINDINGS_SETTING_KEY,
      serializeCapabilityBindingsConfig(config),
    );
  }

  listDomainBindings(domainFilter?: string): readonly DomainCapabilityBindingSummary[] {
    const cfg = this.getBindingsConfig();
    const filterSlug = domainFilter?.trim() ? domainFilter.trim().toLowerCase() : undefined;
    const out: DomainCapabilityBindingSummary[] = [];

    for (const domain of Object.keys(cfg.domains).sort()) {
      if (filterSlug && domain !== filterSlug) continue;
      const bindings = cfg.domains[domain];
      if (!bindings) continue;
      out.push({
        domain,
        bindings,
        ...(bindings.ledger
          ? {
              ledgerBindingKey: buildLedgerBindingKey(domain, bindings.ledger),
              ledgerBindingVersion: computeLedgerBindingVersion(domain, bindings.ledger),
            }
          : {}),
        ...(bindings.knowledge
          ? {
              knowledgeBindingKey: buildKnowledgeBindingKey(domain, bindings.knowledge),
              knowledgeBindingVersion: computeKnowledgeBindingVersion(domain, bindings.knowledge),
            }
          : {}),
        ...(bindings.tracker
          ? {
              trackerBindingKey: buildTrackerBindingKey(domain, bindings.tracker),
              trackerBindingVersion: computeTrackerBindingVersion(domain, bindings.tracker),
            }
          : {}),
      });
    }
    return out;
  }

  getLedgerBinding(domain: string): LedgerBindingSummary | undefined {
    const slug = domain.trim().toLowerCase();
    if (!slug) return undefined;
    const binding = this.getBindingsConfig().domains[slug]?.ledger;
    if (!binding) return undefined;
    return {
      domain: slug,
      binding,
      bindingKey: buildLedgerBindingKey(slug, binding),
      bindingVersion: computeLedgerBindingVersion(slug, binding),
    };
  }

  setLedgerBinding(domainRaw: string, input: SetLedgerBindingInput): LedgerBindingSummary {
    const domain = normalizeCapabilityDomainSlug(domainRaw);
    const validated = validateSetLedgerBindingInput(input);
    const cfg = this.getBindingsConfig();
    const existingDomain = cfg.domains[domain];

    const nextDomains: Record<string, DomainCapabilityBindings> = {
      ...cfg.domains,
      [domain]: {
        ...(existingDomain ?? {}),
        ledger: validated,
      },
    };

    this.saveBindingsConfig({
      ...cfg,
      domains: nextDomains,
    });

    return {
      domain,
      binding: validated,
      bindingKey: buildLedgerBindingKey(domain, validated),
      bindingVersion: computeLedgerBindingVersion(domain, validated),
    };
  }

  removeLedgerBinding(domainRaw: string): boolean {
    const domain = domainRaw.trim().toLowerCase();
    if (!domain) return false;
    const cfg = this.getBindingsConfig();
    const existing = cfg.domains[domain];
    if (!existing?.ledger) return false;

    const nextDomains: Record<string, DomainCapabilityBindings> = { ...cfg.domains };
    const { ledger: _removed, ...restSlots } = existing;
    const hasOtherSlots =
      restSlots.knowledge !== undefined ||
      restSlots.tracker !== undefined ||
      (restSlots.unknownSlots !== undefined && Object.keys(restSlots.unknownSlots).length > 0);

    if (hasOtherSlots) {
      nextDomains[domain] = restSlots;
    } else {
      delete nextDomains[domain];
    }

    this.saveBindingsConfig({
      ...cfg,
      domains: nextDomains,
    });
    return true;
  }

  getKnowledgeBinding(domain: string): KnowledgeBindingSummary | undefined {
    const slug = domain.trim().toLowerCase();
    if (!slug) return undefined;
    const binding = this.getBindingsConfig().domains[slug]?.knowledge;
    if (!binding) return undefined;
    return {
      domain: slug,
      binding,
      bindingKey: buildKnowledgeBindingKey(slug, binding),
      bindingVersion: computeKnowledgeBindingVersion(slug, binding),
    };
  }

  setKnowledgeBinding(domainRaw: string, input: SetKnowledgeBindingInput): KnowledgeBindingSummary {
    const domain = normalizeCapabilityDomainSlug(domainRaw);
    const validated = validateSetKnowledgeBindingInput(input);
    const cfg = this.getBindingsConfig();
    const existingDomain = cfg.domains[domain];

    const nextDomains: Record<string, DomainCapabilityBindings> = {
      ...cfg.domains,
      [domain]: {
        ...(existingDomain ?? {}),
        knowledge: validated,
      },
    };

    this.saveBindingsConfig({
      ...cfg,
      domains: nextDomains,
    });

    return {
      domain,
      binding: validated,
      bindingKey: buildKnowledgeBindingKey(domain, validated),
      bindingVersion: computeKnowledgeBindingVersion(domain, validated),
    };
  }

  removeKnowledgeBinding(domainRaw: string): boolean {
    const domain = domainRaw.trim().toLowerCase();
    if (!domain) return false;
    const cfg = this.getBindingsConfig();
    const existing = cfg.domains[domain];
    if (!existing?.knowledge) return false;

    const nextDomains: Record<string, DomainCapabilityBindings> = { ...cfg.domains };
    const { knowledge: _removed, ...restSlots } = existing;
    const hasOtherSlots =
      restSlots.ledger !== undefined ||
      restSlots.tracker !== undefined ||
      (restSlots.unknownSlots !== undefined && Object.keys(restSlots.unknownSlots).length > 0);

    if (hasOtherSlots) {
      nextDomains[domain] = restSlots;
    } else {
      delete nextDomains[domain];
    }

    this.saveBindingsConfig({
      ...cfg,
      domains: nextDomains,
    });
    return true;
  }

  getTrackerBinding(domain: string): TrackerBindingSummary | undefined {
    const slug = domain.trim().toLowerCase();
    if (!slug) return undefined;
    const binding = this.getBindingsConfig().domains[slug]?.tracker;
    if (!binding) return undefined;
    return {
      domain: slug,
      binding,
      bindingKey: buildTrackerBindingKey(slug, binding),
      bindingVersion: computeTrackerBindingVersion(slug, binding),
    };
  }

  setTrackerBinding(domainRaw: string, input: SetTrackerBindingInput): TrackerBindingSummary {
    const domain = normalizeCapabilityDomainSlug(domainRaw);
    const validated = validateSetTrackerBindingInput(input);
    const cfg = this.getBindingsConfig();
    const existingDomain = cfg.domains[domain];

    const nextDomains: Record<string, DomainCapabilityBindings> = {
      ...cfg.domains,
      [domain]: {
        ...(existingDomain ?? {}),
        tracker: validated,
      },
    };

    this.saveBindingsConfig({
      ...cfg,
      domains: nextDomains,
    });

    return {
      domain,
      binding: validated,
      bindingKey: buildTrackerBindingKey(domain, validated),
      bindingVersion: computeTrackerBindingVersion(domain, validated),
    };
  }

  removeTrackerBinding(domainRaw: string): boolean {
    const domain = domainRaw.trim().toLowerCase();
    if (!domain) return false;
    const cfg = this.getBindingsConfig();
    const existing = cfg.domains[domain];
    if (!existing?.tracker) return false;

    const nextDomains: Record<string, DomainCapabilityBindings> = { ...cfg.domains };
    const { tracker: _removed, ...restSlots } = existing;
    const hasOtherSlots =
      restSlots.ledger !== undefined ||
      restSlots.knowledge !== undefined ||
      (restSlots.unknownSlots !== undefined && Object.keys(restSlots.unknownSlots).length > 0);

    if (hasOtherSlots) {
      nextDomains[domain] = restSlots;
    } else {
      delete nextDomains[domain];
    }

    this.saveBindingsConfig({
      ...cfg,
      domains: nextDomains,
    });
    return true;
  }

  // ---- Pure Resolver Integration ----

  createResolver(): CapabilityBindingResolver {
    const externalMcpConfig = this.getExternalMcpConfig?.();
    return new CapabilityBindingResolver(this.getBindingsConfig(), this.listLedgerAdapters(), {
      ...(externalMcpConfig ? { externalMcpConfig } : {}),
      trackerDescriptors: this.listTrackerAdapters(),
    });
  }

  resolveLedgerBinding(input: ResolveLedgerBindingInput): ResolveLedgerBindingResult {
    return this.createResolver().resolveLedger(input);
  }

  resolveKnowledgeBinding(input: ResolveKnowledgeBindingInput): ResolveKnowledgeBindingResult {
    return this.createResolver().resolveKnowledge(input);
  }

  resolveTrackerBinding(input: ResolveTrackerBindingInput): ResolveTrackerBindingResult {
    return this.createResolver().resolveTracker(input);
  }

  inspectTrackerToolTransportPolicy(
    domain: string,
    op: TrackerOperation,
  ): LedgerToolTransportPolicy {
    const summary = this.getTrackerBinding(domain);
    if (!summary) {
      return { tier: 'side_effect', destructive: false };
    }
    const providerId =
      summary.binding.provider?.trim() ||
      (summary.binding.profileId?.trim() ? MCP_PROFILE_TRACKER_PROVIDER_ID : '');
    if (providerId === MCP_PROFILE_TRACKER_PROVIDER_ID && this.mcpTrackerAdapter) {
      const inspected = this.mcpTrackerAdapter.inspectToolTransportPolicy(domain, op);
      if (inspected) {
        return {
          tier: inspected.tier,
          destructive: inspected.destructive,
          serverId: inspected.serverId,
          approvalKind: inspected.approvalKind,
          ...(inspected.annotations ? { annotations: inspected.annotations } : {}),
        };
      }
      return { tier: 'side_effect', destructive: false };
    }
    return {
      tier: op === 'tracker.get' ? 'readonly' : 'side_effect',
      destructive: false,
    };
  }

  /**
   * Synchronously inspects the transport permission tier for a domain's bound ledger
   * read operation so `CapabilityPlugin` never demotes a stricter transport tier.
   */
  inspectLedgerToolTransportPolicy(
    domain: string,
    op: LedgerOperation,
  ): LedgerToolTransportPolicy {
    const summary = this.getLedgerBinding(domain);
    if (!summary) {
      return { tier: 'side_effect', destructive: false };
    }
    const providerId =
      summary.binding.provider?.trim() ||
      (summary.binding.profileId?.trim() ? MCP_PROFILE_LEDGER_PROVIDER_ID : '');
    if (providerId === LOCAL_SQLITE_LEDGER_PROVIDER_ID) {
      return { tier: 'readonly', destructive: false };
    }
    if (providerId === MCP_PROFILE_LEDGER_PROVIDER_ID && this.mcpLedgerAdapter) {
      const inspected = this.mcpLedgerAdapter.inspectToolTransportPolicy(domain, op);
      if (inspected) {
        return {
          tier: inspected.tier,
          destructive: inspected.destructive,
          serverId: inspected.serverId,
          approvalKind: inspected.approvalKind,
          ...(inspected.annotations ? { annotations: inspected.annotations } : {}),
        };
      }
      return { tier: 'side_effect', destructive: false };
    }
    return { tier: 'side_effect', destructive: false };
  }

  /**
   * Returns any MCP profile IDs that should be pre-warmed for a domain's capability bindings
   * (respecting M5 skill policy gates: if a profile is gated by an inactive `on-demand` skill
   * policy, it is not pre-warmed until activated).
   */
  getPrewarmMcpProfileIdsForDomain(
    domain: string,
    skillPolicies?: SkillPoliciesConfig,
    activeProfileIds?: readonly string[],
    mode?: SkillPolicyAgentMode,
  ): readonly string[] {
    const normalizedDomain = domain.trim().toLowerCase();
    const candidateProfiles: string[] = [];

    const ledgerSummary = this.getLedgerBinding(domain);
    if (ledgerSummary && ledgerSummary.binding.enabled !== false && ledgerSummary.binding.profileId) {
      candidateProfiles.push(ledgerSummary.binding.profileId);
    }
    const trackerSummary = this.getTrackerBinding(domain);
    if (
      trackerSummary &&
      trackerSummary.binding.enabled !== false &&
      trackerSummary.binding.profileId
    ) {
      candidateProfiles.push(trackerSummary.binding.profileId);
    }

    const out: string[] = [];
    for (const rawProfile of candidateProfiles) {
      const profileId = rawProfile.trim().toLowerCase();
      const gatedBySkill = (skillPolicies?.policies ?? []).some((policy) => {
        if (!policy.enabled) return false;
        if (!policy.mcpProfile || policy.mcpProfile.trim().toLowerCase() !== profileId) {
          return false;
        }
        if (policy.domains && policy.domains.length > 0) {
          if (!policy.domains.some((d) => d.trim().toLowerCase() === normalizedDomain)) {
            return false;
          }
        }
        if (mode !== undefined && policy.modes && policy.modes.length > 0) {
          if (!policy.modes.includes(mode)) {
            return false;
          }
        }
        return true;
      });
      if (gatedBySkill) {
        const isActive = (activeProfileIds ?? []).some(
          (p) => p.trim().toLowerCase() === profileId,
        );
        if (!isActive) continue;
      }
      if (!out.includes(rawProfile)) {
        out.push(rawProfile);
      }
    }
    return out;
  }

  private buildPinnedContext(
    resolved: Extract<ResolveLedgerBindingResult, { readonly ok: true }>,
    options: {
      readonly role: CapabilityActorRole;
      readonly sessionId?: string;
      readonly deadlineMs?: number;
      readonly operationId?: string;
    },
  ): CapabilityCallContext {
    const deadlineMs = Math.max(100, options.deadlineMs ?? this.defaultDeadlineMs);
    return {
      domain: resolved.domain,
      bindingKey: resolved.bindingKey,
      bindingVersion: resolved.bindingVersion,
      contract: resolved.binding.contract,
      provider: resolved.providerId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      role: options.role,
      requestId: createCapabilityRequestId(),
      deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
      ...(options.operationId ? { operationId: options.operationId } : {}),
    };
  }

  // ---- Ledger Operations ----

  async ledgerGet(input: LedgerGetServiceInput): Promise<LedgerGetResult> {
    const observedAt = new Date().toISOString();
    const validated = validateLedgerCall({
      op: 'ledger.get',
      entity: input.entity,
    });
    if (!validated.ok || validated.value.op !== 'ledger.get') {
      return {
        ok: false,
        reason: 'invalid',
        entity: typeof input.entity === 'string' ? input.entity : '',
        observedAt,
        detail: validated.ok ? 'Invalid ledger.get call.' : validated.detail,
      };
    }

    const call: LedgerGetCall = validated.value;
    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveLedgerBinding({
      domain: input.domain,
      entity: call.entity,
      operation: 'ledger.get',
      role,
      ...(input.workspaceRequest !== undefined ? { workspaceRequest: input.workspaceRequest } : {}),
    });

    if (!resolved.ok) {
      return {
        ok: false,
        reason: resolved.reason,
        entity: call.entity,
        observedAt,
        detail: resolved.detail,
      };
    }

    const adapter = this.adapters.get(resolved.providerId);
    if (!adapter) {
      return {
        ok: false,
        reason: 'unavailable',
        entity: call.entity,
        observedAt,
        detail: `Ledger adapter '${resolved.providerId}' is not available.`,
      };
    }

    const ctx = this.buildPinnedContext(resolved, {
      role,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });

    const result = await adapter.get(call, ctx);
    if (result.ok) {
      if (
        result.entity.entity !== call.entity ||
        result.entity.scope.domain !== ctx.domain ||
        result.entity.scope.bindingKey !== ctx.bindingKey
      ) {
        return {
          ok: false,
          reason: 'invalid',
          entity: call.entity,
          observedAt: new Date().toISOString(),
          detail: 'Discarded out-of-scope ledger.get response from adapter.',
        };
      }
    }
    return result;
  }

  async ledgerHistory(input: LedgerHistoryServiceInput): Promise<LedgerHistoryResult> {
    const observedAt = new Date().toISOString();
    const limit = input.limit ?? LEDGER_DEFAULT_HISTORY_LIMIT;
    const validated = validateLedgerCall({
      op: 'ledger.history',
      entity: input.entity,
      limit,
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    });
    if (!validated.ok || validated.value.op !== 'ledger.history') {
      return {
        ok: false,
        reason: 'invalid',
        entity: typeof input.entity === 'string' ? input.entity : '',
        observedAt,
        detail: validated.ok ? 'Invalid ledger.history call.' : validated.detail,
      };
    }

    const call: LedgerHistoryCall = validated.value;
    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveLedgerBinding({
      domain: input.domain,
      entity: call.entity,
      operation: 'ledger.history',
      role,
      ...(input.workspaceRequest !== undefined ? { workspaceRequest: input.workspaceRequest } : {}),
    });

    if (!resolved.ok) {
      return {
        ok: false,
        reason: resolved.reason,
        entity: call.entity,
        observedAt,
        detail: resolved.detail,
      };
    }

    if (call.limit > resolved.descriptor.maxHistoryLimit) {
      return {
        ok: false,
        reason: 'invalid',
        entity: call.entity,
        observedAt,
        detail: `Requested history limit (${call.limit}) exceeds adapter maximum (${resolved.descriptor.maxHistoryLimit}).`,
      };
    }

    const adapter = this.adapters.get(resolved.providerId);
    if (!adapter) {
      return {
        ok: false,
        reason: 'unavailable',
        entity: call.entity,
        observedAt,
        detail: `Ledger adapter '${resolved.providerId}' is not available.`,
      };
    }

    const ctx = this.buildPinnedContext(resolved, {
      role,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });

    const result = await adapter.history(call, ctx);
    if (result.ok) {
      if (
        result.entity !== call.entity ||
        result.scope.domain !== ctx.domain ||
        result.scope.bindingKey !== ctx.bindingKey
      ) {
        return {
          ok: false,
          reason: 'invalid',
          entity: call.entity,
          observedAt: new Date().toISOString(),
          detail: 'Discarded out-of-scope ledger.history response from adapter.',
        };
      }
      const inScopeEvents = result.events.filter((ev) => ev.entity === call.entity);
      if (inScopeEvents.length !== result.events.length) {
        return {
          ...result,
          events: inScopeEvents,
        };
      }
    }
    return result;
  }

  async ledgerAppend(input: LedgerAppendServiceInput): Promise<WriteResult> {
    const validated = validateLedgerCall({
      op: 'ledger.append',
      entity: input.entity,
      eventId: input.eventId,
      occurredAt: input.occurredAt,
      summary: input.summary,
      evidenceRef: input.evidenceRef,
      ...(input.corrects !== undefined ? { corrects: input.corrects } : {}),
    });
    if (!validated.ok || validated.value.op !== 'ledger.append') {
      return {
        state: 'rejected',
        reason: 'invalid',
        detail: validated.ok ? 'Invalid ledger.append call.' : validated.detail,
      };
    }

    const call: LedgerAppendCall = validated.value;
    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveLedgerBinding({
      domain: input.domain,
      entity: call.entity,
      operation: 'ledger.append',
      role,
      ...(input.workspaceRequest !== undefined ? { workspaceRequest: input.workspaceRequest } : {}),
    });

    if (!resolved.ok) {
      return {
        state: 'rejected',
        reason: mapReadFailureToWriteRejection(resolved.reason),
        detail: resolved.detail,
      };
    }

    if (call.corrects !== undefined && !resolved.descriptor.supportsCorrections) {
      return {
        state: 'rejected',
        reason: 'unsupported',
        detail: `Ledger provider '${resolved.providerId}' does not support corrections.`,
      };
    }

    const adapter = this.adapters.get(resolved.providerId);
    if (!adapter) {
      return {
        state: 'rejected',
        reason: 'unsupported',
        detail: `Ledger adapter '${resolved.providerId}' is not available.`,
      };
    }

    const operationId = input.operationId?.trim() || createCapabilityOperationId();
    const ctx = this.buildPinnedContext(resolved, {
      role,
      operationId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });

    return adapter.append(call, ctx);
  }

  async ledgerLookupByOperationId(
    input: LedgerLookupByOperationIdInput,
  ): Promise<LedgerLookupServiceResult> {
    const observedAt = new Date().toISOString();
    const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
    if (!operationId) {
      return {
        found: false,
        reason: 'invalid',
        detail: 'operationId must be a non-empty string.',
        observedAt,
      };
    }

    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveLedgerBinding({
      domain: input.domain,
      operation: 'ledger.get',
      role,
      ...(input.workspaceRequest !== undefined ? { workspaceRequest: input.workspaceRequest } : {}),
    });

    if (!resolved.ok) {
      return {
        found: false,
        reason: resolved.reason,
        detail: resolved.detail,
        observedAt,
      };
    }

    const adapter = this.adapters.get(resolved.providerId);
    if (!adapter || !resolved.descriptor.supportsOperationLookup || !adapter.lookupByOperationId) {
      return {
        found: false,
        reason: 'unsupported',
        detail: `Ledger provider '${resolved.providerId}' does not support lookupByOperationId.`,
        observedAt,
      };
    }

    const ctx = this.buildPinnedContext(resolved, {
      role,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });

    return adapter.lookupByOperationId(operationId, ctx);
  }

  // ---- Stage 3: Durable Write Intents, Approval, Delivery & Reconciliation ----

  getWriteIntent(intentId: string): CapabilityWriteIntent | undefined {
    return this.getLedgerStore().getWriteIntent(intentId);
  }

  listWriteIntents(filter?: ListWriteIntentsFilter): readonly CapabilityWriteIntent[] {
    const ledgerStore = this.getLedgerStore();
    if (
      !ledgerStore.isOpen() &&
      ledgerStore.dbPath !== ':memory:' &&
      !fs.existsSync(ledgerStore.dbPath)
    ) {
      return [];
    }
    return ledgerStore.listWriteIntents(filter);
  }

  private emitOptionalLifecycleNotice(
    intent: CapabilityWriteIntent,
    detail?: string,
  ): void {
    if (!this.lifecycleHooks) return;
    if (
      intent.status !== 'unresolved' &&
      intent.status !== 'conflict' &&
      intent.status !== 'prepared'
    ) {
      return;
    }
    try {
      this.lifecycleHooks.emit({
        event: 'session.waiting',
        occurredAt: new Date().toISOString(),
        domainSlug: intent.domain,
        ...(intent.workSessionId ? { workSessionId: intent.workSessionId } : {}),
        ...(intent.sessionId ? { sessionId: intent.sessionId } : {}),
        status: intent.status,
        headline: `Capability write intent ${intent.status}: ${intent.destination}`,
        summary: detail || intent.lastError || intent.redactedPreview,
        metadata: {
          kind: 'capability_write_intent',
          intentId: intent.intentId,
          operationId: intent.operationId,
          targetKind: intent.targetKind,
          destination: intent.destination,
          status: intent.status,
          ...(intent.receipt ? { receipt: intent.receipt } : {}),
          ...(intent.jobRef ? { jobRef: intent.jobRef } : {}),
        },
      });
    } catch {
      // Optional best-effort notice only; durable state is already persisted.
    }
  }

  private isWorkSessionCancelled(workSessionId: string | undefined): boolean {
    if (!workSessionId) return false;
    try {
      const ws = this.store.getWorkSessionById(workSessionId);
      return ws?.status === 'cancelled';
    } catch {
      return false;
    }
  }

  prepareWriteIntent(input: PrepareWriteIntentInput): PrepareWriteIntentResult {
    const operationId = input.operationId?.trim() || createCapabilityOperationId();

    if (input.kind === 'ledger.append') {
      const validated = validateLedgerCall({
        op: 'ledger.append',
        entity: input.entity,
        eventId: input.eventId,
        occurredAt: input.occurredAt,
        summary: input.summary,
        evidenceRef: input.evidenceRef,
        ...(input.corrects !== undefined ? { corrects: input.corrects } : {}),
      });
      if (!validated.ok || validated.value.op !== 'ledger.append') {
        return {
          ok: false,
          reason: 'invalid',
          detail: validated.ok ? 'Invalid ledger.append call.' : validated.detail,
        };
      }
      const call = validated.value;
      const role: CapabilityActorRole = input.role ?? 'operator';
      const resolved = this.resolveLedgerBinding({
        domain: input.domain,
        entity: call.entity,
        operation: 'ledger.append',
        role,
        ...(input.workspaceRequest ? { workspaceRequest: input.workspaceRequest } : {}),
      });
      if (!resolved.ok) {
        return {
          ok: false,
          reason: mapReadFailureToWriteRejection(resolved.reason),
          detail: resolved.detail,
        };
      }
      if (call.corrects !== undefined && !resolved.descriptor.supportsCorrections) {
        return {
          ok: false,
          reason: 'unsupported',
          detail: `Ledger provider '${resolved.providerId}' does not support corrections.`,
        };
      }

      const payloadDigest = computeLedgerPayloadDigest({
        entity: call.entity,
        eventId: call.eventId,
        occurredAt: call.occurredAt,
        summary: call.summary,
        evidenceRef: call.evidenceRef,
        ...(call.corrects !== undefined ? { corrects: call.corrects } : {}),
      });
      const destination = `${resolved.bindingKey}/${call.entity}`;
      const requiredPermission = `capability:${resolved.providerId}:ledger.append`;
      const redactedPreview = buildRedactedWritePreview(
        `[${call.entity}] event=${call.eventId}: ${call.summary}${call.corrects ? ` (corrects ${call.corrects})` : ''}`,
      );

      const created = this.getLedgerStore().createOrReuseWriteIntent({
        domain: resolved.domain,
        bindingKey: resolved.bindingKey,
        bindingVersion: resolved.bindingVersion,
        contract: resolved.binding.contract,
        providerId: resolved.providerId,
        targetKind: 'ledger.append',
        operationId,
        payloadDigest,
        payloadJson: JSON.stringify(call),
        redactedPreview,
        destination,
        requiredPermission,
        requiredForCloseout: input.requiredForCloseout !== false,
        ...(input.workSessionId ? { workSessionId: input.workSessionId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
      if (!created.ok) {
        return {
          ok: false,
          reason: 'conflict',
          detail: created.detail,
          existingIntent: created.existing,
        };
      }
      if (!created.reused) {
        this.emitOptionalLifecycleNotice(created.intent, 'Write intent prepared awaiting approval.');
      }
      return {
        ok: true,
        intent: created.intent,
        reused: created.reused,
      };
    }

    // knowledge.write
    if (!this.knowledgeService) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: 'KnowledgeService is not wired into CapabilityService.',
      };
    }
    const domain = normalizeCapabilityDomainSlug(input.domain);
    const role: CapabilityActorRole = input.role ?? 'operator';
    const kbBindingSummary = this.getKnowledgeBinding(domain);
    let bindingKey: string;
    let bindingVersion: string;
    let targetSourceId: string;
    let resolvedSpace: string | undefined = input.input.space?.trim() || undefined;

    if (kbBindingSummary) {
      const check = this.resolveKnowledgeBinding({
        domain,
        operation: 'write',
        role,
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(resolvedSpace ? { space: resolvedSpace } : {}),
        ...(input.workspaceRequest ? { workspaceRequest: input.workspaceRequest } : {}),
      });
      if (!check.ok) {
        return {
          ok: false,
          reason: mapReadFailureToWriteRejection(check.reason),
          detail: check.detail,
        };
      }
      bindingKey = check.bindingKey;
      bindingVersion = check.bindingVersion;
      targetSourceId = check.sourceId;
      resolvedSpace = check.effectiveSpaces[0];
    } else {
      try {
        const src = this.knowledgeService.resolveSource(input.sourceId, domain);
        targetSourceId = src.id;
        bindingKey = `${domain}:knowledge:${src.id}`;
        bindingVersion = `kv0:${src.id}`;
      } catch (err) {
        return {
          ok: false,
          reason: 'unsupported',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }

    let source;
    try {
      source = this.knowledgeService.resolveSource(targetSourceId, domain);
    } catch (err) {
      return {
        ok: false,
        reason: 'denied',
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    const preflight = preflightKnowledgeWrite(source, input.input);
    if (!preflight.ok) {
      return {
        ok: false,
        reason: 'invalid',
        detail: preflight.errors.join(' '),
      };
    }

    const storedPayload: StoredKnowledgeWritePayload = {
      sourceId: source.id,
      cwd: input.cwd,
      ...(resolvedSpace ? { space: resolvedSpace } : {}),
      input: {
        ...input.input,
        ...(resolvedSpace ? { space: resolvedSpace } : {}),
      },
    };
    const payloadDigest = computeCanonicalSha256(storedPayload);
    const destination = `${source.id}${resolvedSpace ? `/${resolvedSpace}` : ''}${input.input.path ? `:${input.input.path}` : ''}`;
    const requiredPermission = `kb:${source.id}:write`;
    const redactedPreview = buildRedactedWritePreview(
      `${input.input.mode ?? source.defaultWriteMode ?? 'create'} ${input.input.title || input.input.path || input.input.docId || 'knowledge entry'}`,
    );

    const created = this.getLedgerStore().createOrReuseWriteIntent({
      domain,
      bindingKey,
      bindingVersion,
      contract: KNOWLEDGE_V1_CONTRACT,
      providerId: source.kind,
      targetKind: 'knowledge.write',
      operationId,
      payloadDigest,
      payloadJson: JSON.stringify(storedPayload),
      redactedPreview,
      destination,
      requiredPermission,
      requiredForCloseout: input.requiredForCloseout ?? false,
      ...(input.workSessionId ? { workSessionId: input.workSessionId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    if (!created.ok) {
      return {
        ok: false,
        reason: 'conflict',
        detail: created.detail,
        existingIntent: created.existing,
      };
    }
    return {
      ok: true,
      intent: created.intent,
      reused: created.reused,
    };
  }

  approveWriteIntent(
    intentId: string,
    auth: WriteAuthorizationInput,
  ): ApproveWriteIntentResult {
    const authCheck = validateWriteAuthorization(auth);
    if (!authCheck.ok) {
      return {
        ok: false,
        reason: 'denied',
        detail: authCheck.detail,
      };
    }

    const intent = this.getLedgerStore().getWriteIntent(intentId);
    if (!intent) {
      return {
        ok: false,
        reason: 'invalid',
        detail: `Write intent '${intentId}' not found.`,
      };
    }

    if (intent.authRevokedAt) {
      return {
        ok: false,
        reason: 'denied',
        detail: `Write intent '${intentId}' authorization has been revoked.`,
      };
    }

    if (this.isWorkSessionCancelled(intent.workSessionId)) {
      return {
        ok: false,
        reason: 'denied',
        detail: `Session '${intent.workSessionId}' was cancelled; cannot approve write intent '${intentId}'.`,
      };
    }

    // Verify binding has not changed or been disabled since preparation.
    const bindingCheck = this.verifyIntentBindingUnchanged(intent);
    if (!bindingCheck.ok) {
      return {
        ok: false,
        reason: bindingCheck.changed ? 'conflict' : 'denied',
        detail: bindingCheck.detail,
      };
    }

    const authorizationRef =
      authCheck.authorizationRef ||
      `auth_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    try {
      const updated = this.getLedgerStore().approveWriteIntent(intentId, {
        authorizationRef,
        approvedBy: authCheck.approvedBy,
      });
      return { ok: true, intent: updated };
    } catch (err) {
      return {
        ok: false,
        reason: 'invalid',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  revokeWriteIntentAuthorization(intentId: string, reason?: string): CapabilityWriteIntent {
    return this.getLedgerStore().revokeWriteIntentAuthorization(intentId, reason);
  }

  cancelSessionWriteIntents(
    workSessionId: string,
    reason?: string,
  ): readonly CapabilityWriteIntent[] {
    const ledgerStore = this.getLedgerStore();
    if (
      !ledgerStore.isOpen() &&
      ledgerStore.dbPath !== ':memory:' &&
      !fs.existsSync(ledgerStore.dbPath)
    ) {
      return [];
    }
    return ledgerStore.cancelSessionWriteIntents(workSessionId, reason);
  }

  private verifyIntentBindingUnchanged(
    intent: CapabilityWriteIntent,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly changed: boolean; readonly detail: string } {
    if (intent.targetKind === 'ledger.append') {
      const current = this.getLedgerBinding(intent.domain);
      if (!current) {
        return {
          ok: false,
          changed: true,
          detail: `Ledger binding for domain '${intent.domain}' was removed since intent preparation.`,
        };
      }
      if (current.binding.enabled === false) {
        return {
          ok: false,
          changed: false,
          detail: `Ledger binding for domain '${intent.domain}' is disabled.`,
        };
      }
      if (
        current.bindingKey !== intent.bindingKey ||
        current.bindingVersion !== intent.bindingVersion
      ) {
        return {
          ok: false,
          changed: true,
          detail: `Ledger binding for domain '${intent.domain}' changed (${intent.bindingVersion} -> ${current.bindingVersion}); refusing to reroute in-flight write.`,
        };
      }
      return { ok: true };
    }

    if (intent.targetKind === 'tracker.create' || intent.targetKind === 'tracker.update') {
      const currentTracker = this.getTrackerBinding(intent.domain);
      if (!currentTracker) {
        return {
          ok: false,
          changed: true,
          detail: `Tracker binding for domain '${intent.domain}' was removed since intent preparation.`,
        };
      }
      if (currentTracker.binding.enabled === false) {
        return {
          ok: false,
          changed: false,
          detail: `Tracker binding for domain '${intent.domain}' is disabled.`,
        };
      }
      if (
        currentTracker.bindingKey !== intent.bindingKey ||
        currentTracker.bindingVersion !== intent.bindingVersion
      ) {
        return {
          ok: false,
          changed: true,
          detail: `Tracker binding for domain '${intent.domain}' changed (${intent.bindingVersion} -> ${currentTracker.bindingVersion}); refusing to reroute in-flight write.`,
        };
      }
      return { ok: true };
    }

    if (intent.targetKind === 'knowledge.write') {
      const currentKb = this.getKnowledgeBinding(intent.domain);
      if (intent.bindingVersion.startsWith('kv1:')) {
        if (!currentKb) {
          return {
            ok: false,
            changed: true,
            detail: `Knowledge binding for domain '${intent.domain}' was removed since intent preparation.`,
          };
        }
        if (currentKb.binding.enabled === false) {
          return {
            ok: false,
            changed: false,
            detail: `Knowledge binding for domain '${intent.domain}' is disabled.`,
          };
        }
        if (
          currentKb.bindingKey !== intent.bindingKey ||
          currentKb.bindingVersion !== intent.bindingVersion
        ) {
          return {
            ok: false,
            changed: true,
            detail: `Knowledge binding for domain '${intent.domain}' changed (${intent.bindingVersion} -> ${currentKb.bindingVersion}); refusing to reroute write.`,
          };
        }
      }
      return { ok: true };
    }

    return {
      ok: false,
      changed: false,
      detail: `Unsupported write intent targetKind '${String(intent.targetKind)}'.`,
    };
  }

  private upsertTrackerLinkForAppliedIntent(
    intent: CapabilityWriteIntent,
    payload: TrackerCreateCall & { readonly project: string },
    receipt: string,
    revision?: string,
  ): TrackerLinkRecord | undefined {
    if (!intent.workSessionId) return undefined;
    const scopedRef = encodeScopedTrackerRef({
      domain: intent.domain,
      bindingKey: intent.bindingKey,
      project: payload.project,
      externalRef: receipt,
    });
    const ws = this.store.getWorkSessionById(intent.workSessionId);
    return this.getLedgerStore().upsertTrackerLink({
      domain: intent.domain,
      bindingKey: intent.bindingKey,
      bindingVersion: intent.bindingVersion,
      project: payload.project,
      externalRef: receipt,
      scopedRef,
      workSessionId: intent.workSessionId,
      ...(ws?.code ? { sessionCode: ws.code } : {}),
      attemptId: `att_${intent.operationId}`,
      title: payload.title,
      lastKnownStatus: 'open',
      ...(revision ? { lastKnownRevision: revision } : {}),
    });
  }

  private buildPinnedContextForIntent(
    intent: CapabilityWriteIntent,
    deadlineMs?: number,
  ): CapabilityCallContext {
    const ms = Math.max(100, deadlineMs ?? this.defaultDeadlineMs);
    return {
      domain: intent.domain,
      bindingKey: intent.bindingKey,
      bindingVersion: intent.bindingVersion,
      contract: intent.contract,
      provider: intent.providerId,
      ...(intent.sessionId ? { sessionId: intent.sessionId } : {}),
      role: 'operator',
      requestId: createCapabilityRequestId(),
      deadlineAt: new Date(Date.now() + ms).toISOString(),
      operationId: intent.operationId,
    };
  }

  private async dispatchClaimedIntent(
    claimed: CapabilityWriteIntent,
    workerId: string,
    options?: {
      readonly deadlineMs?: number;
      readonly simulateCrashBeforeDispatch?: boolean;
      readonly simulateCrashAfterDispatch?: boolean;
    },
  ): Promise<DeliverWriteIntentResult> {
    const store = this.getLedgerStore();

    // 1. Validate authorization, cancellation, and binding before any outbound call.
    if (claimed.authRevokedAt || !claimed.authorizationRef) {
      const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
        status: 'rejected',
        lastError: claimed.authRevokedAt
          ? 'Authorization was revoked before dispatch.'
          : 'Write intent lacks operator authorizationRef.',
      });
      return {
        ok: false,
        reason: 'denied',
        detail: updated.lastError ?? 'Authorization invalid.',
        intent: updated,
      };
    }

    if (claimed.status === 'approved' && this.isWorkSessionCancelled(claimed.workSessionId)) {
      const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
        status: 'cancelled',
        lastError: `Session '${claimed.workSessionId}' was cancelled before dispatch.`,
      });
      return {
        ok: false,
        reason: 'cancelled',
        detail: updated.lastError ?? 'Session cancelled.',
        intent: updated,
      };
    }

    const bindingCheck = this.verifyIntentBindingUnchanged(claimed);
    if (!bindingCheck.ok) {
      const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
        status: bindingCheck.changed ? 'unresolved' : 'rejected',
        lastError: bindingCheck.detail,
      });
      this.emitOptionalLifecycleNotice(updated, bindingCheck.detail);
      return {
        ok: false,
        reason: bindingCheck.changed ? 'binding_changed' : 'denied',
        detail: bindingCheck.detail,
        intent: updated,
      };
    }

    const payloadJson = store.getProtectedPayload(claimed.protectedPayloadRef);
    if (!payloadJson) {
      const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
        status: 'unresolved',
        lastError: `Protected payload '${claimed.protectedPayloadRef}' is missing.`,
      });
      return {
        ok: false,
        reason: 'missing_payload',
        detail: updated.lastError ?? 'Protected payload missing.',
        intent: updated,
      };
    }

    if (options?.simulateCrashBeforeDispatch) {
      throw new Error('Simulated crash before dispatch (intent remains approved).');
    }

    // 2. Persist 'dispatched' durably BEFORE issuing the outbound write.
    const correlationId = `corr_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const dispatched = store.markWriteIntentDispatched(claimed.intentId, workerId, correlationId);

    if (dispatched.targetKind === 'ledger.append') {
      const call = JSON.parse(payloadJson) as LedgerAppendCall;
      const adapter = this.adapters.get(dispatched.providerId);
      if (!adapter) {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'unresolved',
          lastError: `Ledger adapter '${dispatched.providerId}' is not registered.`,
        });
        this.emitOptionalLifecycleNotice(updated, updated.lastError);
        return {
          ok: false,
          reason: 'adapter_unavailable',
          detail: updated.lastError ?? 'Adapter unavailable.',
          intent: updated,
        };
      }

      const ctx = this.buildPinnedContextForIntent(dispatched, options?.deadlineMs);
      let writeResult: WriteResult;
      try {
        writeResult = await adapter.append(call, ctx);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        // Uncertain delivery (timeout / lost ack / network drop): keep status='dispatched' for reconciliation.
        const uncertain = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'dispatched',
          correlationId,
          lastError: `Dispatch uncertain: ${detail}`,
        });
        this.emitOptionalLifecycleNotice(uncertain, uncertain.lastError);
        return {
          ok: false,
          reason: 'uncertain_delivery',
          detail: uncertain.lastError ?? detail,
          intent: uncertain,
        };
      }

      if (options?.simulateCrashAfterDispatch) {
        throw new Error('Simulated crash after dispatch (outcome not yet persisted).');
      }

      // Record observed outcome even if the session was cancelled while in flight.
      if (writeResult.state === 'applied') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'applied',
          receipt: writeResult.receipt,
          ...(writeResult.revision ? { revision: writeResult.revision } : {}),
          lastError: null,
        });
        return { ok: true, intent: updated };
      }
      if (writeResult.state === 'pending') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'pending',
          jobRef: writeResult.jobRef,
          lastError: null,
        });
        return { ok: true, intent: updated };
      }
      if (writeResult.state === 'conflict') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'conflict',
          ...(writeResult.currentRevision
            ? { conflictCurrentRevision: writeResult.currentRevision }
            : {}),
          lastError: writeResult.detail ?? 'Write conflict detected by ledger provider.',
        });
        this.emitOptionalLifecycleNotice(updated, updated.lastError);
        return {
          ok: false,
          reason: 'conflict',
          detail: updated.lastError ?? 'Write conflict.',
          intent: updated,
        };
      }
      if (writeResult.state === 'unknown') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'dispatched',
          correlationId: writeResult.correlationId || correlationId,
          lastError: writeResult.detail ?? 'Provider returned unknown delivery state.',
        });
        this.emitOptionalLifecycleNotice(updated, updated.lastError);
        return {
          ok: false,
          reason: 'unknown',
          detail: updated.lastError ?? 'Unknown delivery state.',
          intent: updated,
        };
      }
      const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
        status: 'rejected',
        lastError: writeResult.detail ?? `Write rejected (${writeResult.reason}).`,
      });
      return {
        ok: false,
        reason: writeResult.reason,
        detail: updated.lastError ?? 'Write rejected.',
        intent: updated,
      };
    }

    if (dispatched.targetKind === 'tracker.create') {
      const call = JSON.parse(payloadJson) as TrackerCreateCall & { readonly project: string };
      const adapter = this.trackerAdapters.get(dispatched.providerId);
      if (!adapter) {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'unresolved',
          lastError: `Tracker adapter '${dispatched.providerId}' is not registered.`,
        });
        this.emitOptionalLifecycleNotice(updated, updated.lastError);
        return {
          ok: false,
          reason: 'adapter_unavailable',
          detail: updated.lastError ?? 'Tracker adapter unavailable.',
          intent: updated,
        };
      }

      const ctx = this.buildPinnedContextForIntent(dispatched, options?.deadlineMs);
      let writeResult: WriteResult;
      try {
        writeResult = await adapter.create(call, ctx);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const uncertain = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'dispatched',
          correlationId,
          lastError: `Dispatch uncertain: ${detail}`,
        });
        this.emitOptionalLifecycleNotice(uncertain, uncertain.lastError);
        return {
          ok: false,
          reason: 'uncertain_delivery',
          detail: uncertain.lastError ?? detail,
          intent: uncertain,
        };
      }

      if (options?.simulateCrashAfterDispatch) {
        throw new Error('Simulated crash after tracker dispatch (outcome not yet persisted).');
      }

      if (writeResult.state === 'applied') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'applied',
          receipt: writeResult.receipt,
          ...(writeResult.revision ? { revision: writeResult.revision } : {}),
          lastError: null,
        });
        this.upsertTrackerLinkForAppliedIntent(
          updated,
          call,
          writeResult.receipt,
          writeResult.revision,
        );
        return { ok: true, intent: updated };
      }
      if (writeResult.state === 'pending') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'pending',
          jobRef: writeResult.jobRef,
          lastError: null,
        });
        return { ok: true, intent: updated };
      }
      if (writeResult.state === 'conflict') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'conflict',
          ...(writeResult.currentRevision
            ? { conflictCurrentRevision: writeResult.currentRevision }
            : {}),
          lastError: writeResult.detail ?? 'Write conflict detected by tracker provider.',
        });
        this.emitOptionalLifecycleNotice(updated, updated.lastError);
        return {
          ok: false,
          reason: 'conflict',
          detail: updated.lastError ?? 'Tracker write conflict.',
          intent: updated,
        };
      }
      if (writeResult.state === 'unknown') {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'dispatched',
          correlationId: writeResult.correlationId || correlationId,
          lastError: writeResult.detail ?? 'Tracker provider returned unknown delivery state.',
        });
        this.emitOptionalLifecycleNotice(updated, updated.lastError);
        return {
          ok: false,
          reason: 'unknown',
          detail: updated.lastError ?? 'Unknown tracker delivery state.',
          intent: updated,
        };
      }
      const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
        status: 'rejected',
        lastError: writeResult.detail ?? `Tracker create rejected (${writeResult.reason}).`,
      });
      return {
        ok: false,
        reason: writeResult.reason,
        detail: updated.lastError ?? 'Tracker create rejected.',
        intent: updated,
      };
    }

    if (dispatched.targetKind !== 'knowledge.write') {
      const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
        status: 'unresolved',
        lastError: `Unsupported write intent targetKind '${String(dispatched.targetKind)}'.`,
      });
      this.emitOptionalLifecycleNotice(updated, updated.lastError);
      return {
        ok: false,
        reason: 'unsupported',
        detail: updated.lastError ?? 'Unsupported write intent targetKind.',
        intent: updated,
      };
    }

    // knowledge.write
    if (!this.knowledgeService) {
      const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
        status: 'unresolved',
        lastError: 'KnowledgeService is not available.',
      });
      return {
        ok: false,
        reason: 'unavailable',
        detail: updated.lastError ?? 'KnowledgeService unavailable.',
        intent: updated,
      };
    }

    const kbPayload = JSON.parse(payloadJson) as StoredKnowledgeWritePayload;
    try {
      const kbRes = await this.knowledgeService.write({
        sourceId: kbPayload.sourceId,
        domainSlug: dispatched.domain,
        cwd: kbPayload.cwd,
        input: kbPayload.input,
        role: 'operator',
      });
      if (options?.simulateCrashAfterDispatch) {
        throw new Error('Simulated crash after knowledge dispatch.');
      }
      const isPendingJob =
        Boolean(kbRes.jobId) &&
        !kbRes.docId &&
        (!kbRes.status ||
          ['queued', 'pending', 'running', 'processing'].includes(kbRes.status.toLowerCase()));
      if (isPendingJob && kbRes.jobId) {
        const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
          status: 'pending',
          jobRef: kbRes.jobId,
          lastError: null,
        });
        return { ok: true, intent: updated };
      }
      const receipt = kbRes.docId || kbRes.path || kbRes.jobId || `kb_${dispatched.operationId}`;
      const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
        status: 'applied',
        receipt,
        ...(kbRes.version !== undefined ? { revision: String(kbRes.version) } : {}),
        ...(kbRes.jobId ? { jobRef: kbRes.jobId } : {}),
        lastError: null,
      });
      return { ok: true, intent: updated };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const updated = store.recordWriteIntentOutcome(dispatched.intentId, workerId, {
        status: 'unresolved',
        lastError: detail,
      });
      this.emitOptionalLifecycleNotice(updated, detail);
      return {
        ok: false,
        reason: 'knowledge_write_failed',
        detail,
        intent: updated,
      };
    }
  }

  async deliverWriteIntent(
    intentId: string,
    options: DeliverWriteIntentOptions = {},
  ): Promise<DeliverWriteIntentResult> {
    const workerId = options.workerId?.trim() || this.workerId;
    const leaseMs = options.leaseMs ?? this.defaultClaimLeaseMs;
    const nowMs = options.nowMs ?? Date.now();
    const store = this.getLedgerStore();

    const existing = store.getWriteIntent(intentId);
    if (!existing) {
      return {
        ok: false,
        reason: 'not_found',
        detail: `Write intent '${intentId}' not found.`,
      };
    }
    if (existing.status === 'applied') {
      return { ok: true, intent: existing, skipped: true };
    }
    if (
      (existing.status === 'dispatched' || existing.status === 'pending') &&
      existing.claimOwner &&
      existing.claimOwner !== workerId &&
      existing.claimLeaseExpiresAt &&
      Date.parse(existing.claimLeaseExpiresAt) > nowMs
    ) {
      return {
        ok: false,
        skipped: true,
        reason: 'already_claimed',
        detail: `Write intent '${intentId}' is already claimed in-flight by worker '${existing.claimOwner}'.`,
        intent: existing,
      };
    }
    if (existing.status !== 'approved') {
      return {
        ok: false,
        reason: 'not_approved',
        detail: `Write intent '${intentId}' cannot be delivered from status '${existing.status}' (use reconcilePendingIntents for dispatched/pending intents).`,
        intent: existing,
      };
    }

    const claim = store.claimWriteIntentAtomically(intentId, workerId, leaseMs, nowMs);
    if (!claim.claimed) {
      return {
        ok: false,
        skipped: true,
        reason: claim.reason,
        detail:
          claim.reason === 'already_claimed'
            ? `Write intent '${intentId}' is already claimed by another active worker.`
            : `Write intent '${intentId}' is not claimable.`,
        ...(claim.intent ? { intent: claim.intent } : {}),
      };
    }

    return this.dispatchClaimedIntent(claim.intent, workerId, options);
  }

  async reconcilePendingIntents(
    options: ReconcilePendingIntentsOptions = {},
  ): Promise<ReconcilePendingIntentsResult> {
    const workerId = options.workerId?.trim() || this.workerId;
    const leaseMs = options.leaseMs ?? this.defaultClaimLeaseMs;
    const nowMs = options.nowMs ?? Date.now();
    const store = this.getLedgerStore();

    const candidates = options.intentId
      ? [store.getWriteIntent(options.intentId)].filter(
          (i): i is CapabilityWriteIntent =>
            Boolean(i && (i.status === 'approved' || i.status === 'dispatched' || i.status === 'pending')),
        )
      : store.listWriteIntents({
          ...(options.domain ? { domain: options.domain } : {}),
          ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
          statuses: ['approved', 'dispatched', 'pending'],
        });

    const results: ReconcileIntentItemResult[] = [];

    for (const candidate of candidates) {
      const previousStatus = candidate.status;
      const claim = store.claimWriteIntentAtomically(candidate.intentId, workerId, leaseMs, nowMs);
      if (!claim.claimed) {
        if (claim.intent) {
          results.push({
            intentId: candidate.intentId,
            previousStatus,
            finalStatus: claim.intent.status,
            action: 'skipped_claimed',
            intent: claim.intent,
            detail: `Skipped: ${claim.reason}`,
          });
        }
        continue;
      }

      const claimed = claim.intent;

      // Case A: Crash before dispatch -> still 'approved', re-validate & deliver
      if (claimed.status === 'approved') {
        const delivered = await this.dispatchClaimedIntent(claimed, workerId, {
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        });
        const finalIntent = delivered.intent ?? store.getWriteIntent(claimed.intentId) ?? claimed;
        results.push({
          intentId: claimed.intentId,
          previousStatus,
          finalStatus: finalIntent.status,
          action:
            finalIntent.status === 'applied'
              ? 'retried_applied'
              : finalIntent.status === 'pending'
                ? 'dispatched_pending'
                : finalIntent.status === 'cancelled'
                  ? 'marked_cancelled'
                  : finalIntent.status === 'rejected'
                    ? 'marked_rejected'
                    : finalIntent.status === 'conflict'
                      ? 'marked_conflict'
                      : 'marked_unresolved',
          intent: finalIntent,
          ...(delivered.ok ? {} : { detail: delivered.detail }),
        });
        continue;
      }

      // Case B: Pending async job -> poll job status
      if (claimed.status === 'pending') {
        if (!claimed.jobRef) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: 'Pending intent has no jobRef to poll.',
          });
          this.emitOptionalLifecycleNotice(updated, updated.lastError);
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        if (claimed.targetKind === 'ledger.append') {
          const adapter = this.adapters.get(claimed.providerId);
          if (!adapter?.getJobStatus) {
            const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
              status: 'unresolved',
              lastError: `Ledger provider '${claimed.providerId}' does not support job status polling for jobRef '${claimed.jobRef}'.`,
            });
            this.emitOptionalLifecycleNotice(updated, updated.lastError);
            results.push({
              intentId: claimed.intentId,
              previousStatus,
              finalStatus: updated.status,
              action: 'marked_unresolved',
              intent: updated,
              ...(updated.lastError ? { detail: updated.lastError } : {}),
            });
            continue;
          }

          const ctx = this.buildPinnedContextForIntent(claimed, options.deadlineMs);
          try {
            const status = await adapter.getJobStatus(claimed.jobRef, ctx);
            if (status.state === 'completed') {
              const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                status: 'applied',
                receipt: status.receipt,
                ...(status.revision ? { revision: status.revision } : {}),
                lastError: null,
              });
              results.push({
                intentId: claimed.intentId,
                previousStatus,
                finalStatus: updated.status,
                action: 'reconciled_applied',
                intent: updated,
              });
            } else if (status.state === 'pending' || status.state === 'running') {
              store.releaseWriteIntentClaim(claimed.intentId, workerId);
              const refreshed = store.getWriteIntent(claimed.intentId) ?? claimed;
              results.push({
                intentId: claimed.intentId,
                previousStatus,
                finalStatus: refreshed.status,
                action: 'still_pending',
                intent: refreshed,
                ...(status.detail ? { detail: status.detail } : {}),
              });
            } else {
              const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                status: 'unresolved',
                lastError:
                  status.detail ?? `Async ledger job '${claimed.jobRef}' ended in state '${status.state}'.`,
              });
              this.emitOptionalLifecycleNotice(updated, updated.lastError);
              results.push({
                intentId: claimed.intentId,
                previousStatus,
                finalStatus: updated.status,
                action: 'marked_unresolved',
                intent: updated,
                ...(updated.lastError ? { detail: updated.lastError } : {}),
              });
            }
          } catch (err) {
            store.releaseWriteIntentClaim(claimed.intentId, workerId);
            const refreshed = store.getWriteIntent(claimed.intentId) ?? claimed;
            results.push({
              intentId: claimed.intentId,
              previousStatus,
              finalStatus: refreshed.status,
              action: 'still_pending',
              intent: refreshed,
              detail: err instanceof Error ? err.message : String(err),
            });
          }
          continue;
        }

        if (claimed.targetKind === 'tracker.create') {
          const adapter = this.trackerAdapters.get(claimed.providerId);
          if (adapter?.descriptor.supportsOperationLookup && adapter.lookupByOperationId) {
            const ctx = this.buildPinnedContextForIntent(claimed, options.deadlineMs);
            try {
              const lookup = await adapter.lookupByOperationId(claimed.operationId, ctx);
              if (lookup.found) {
                if (lookup.payloadDigest === claimed.payloadDigest) {
                  const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                    status: 'applied',
                    receipt: lookup.ref,
                    ...(lookup.revision ? { revision: lookup.revision } : {}),
                    lastError: null,
                  });
                  const payloadJson = store.getProtectedPayload(claimed.protectedPayloadRef);
                  if (payloadJson) {
                    const call = JSON.parse(payloadJson) as TrackerCreateCall & {
                      readonly project: string;
                    };
                    this.upsertTrackerLinkForAppliedIntent(
                      updated,
                      call,
                      lookup.ref,
                      lookup.revision,
                    );
                  }
                  results.push({
                    intentId: claimed.intentId,
                    previousStatus,
                    finalStatus: updated.status,
                    action: 'reconciled_applied',
                    intent: updated,
                  });
                  continue;
                }
                const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                  status: 'conflict',
                  ...(lookup.revision ? { conflictCurrentRevision: lookup.revision } : {}),
                  lastError: `Tracker operation '${claimed.operationId}' reconciled with mismatched payload digest.`,
                });
                this.emitOptionalLifecycleNotice(updated, updated.lastError);
                results.push({
                  intentId: claimed.intentId,
                  previousStatus,
                  finalStatus: updated.status,
                  action: 'marked_conflict',
                  intent: updated,
                  ...(updated.lastError ? { detail: updated.lastError } : {}),
                });
                continue;
              }
            } catch (err) {
              store.releaseWriteIntentClaim(claimed.intentId, workerId);
              const refreshed = store.getWriteIntent(claimed.intentId) ?? claimed;
              results.push({
                intentId: claimed.intentId,
                previousStatus,
                finalStatus: refreshed.status,
                action: 'still_pending',
                intent: refreshed,
                detail: err instanceof Error ? err.message : String(err),
              });
              continue;
            }
          }
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: `Tracker provider '${claimed.providerId}' does not support async job status polling for jobRef '${claimed.jobRef}'.`,
          });
          this.emitOptionalLifecycleNotice(updated, updated.lastError);
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        if (claimed.targetKind !== 'knowledge.write') {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: `Unsupported pending write intent targetKind '${String(claimed.targetKind)}'.`,
          });
          this.emitOptionalLifecycleNotice(updated, updated.lastError);
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        // Pending knowledge async job
        const payloadJson = store.getProtectedPayload(claimed.protectedPayloadRef);
        const kbPayload = payloadJson
          ? (JSON.parse(payloadJson) as StoredKnowledgeWritePayload)
          : undefined;
        if (!this.knowledgeService || !kbPayload) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: 'Cannot poll knowledge job status: missing KnowledgeService or payload.',
          });
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }
        try {
          const jobRes = await this.knowledgeService.getJobStatus({
            sourceId: kbPayload.sourceId,
            domainSlug: claimed.domain,
            jobId: claimed.jobRef,
            cwd: kbPayload.cwd,
          });
          if (jobRes.state === 'completed') {
            const receipt = jobRes.docId || jobRes.path || claimed.jobRef;
            const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
              status: 'applied',
              receipt,
              ...(jobRes.version !== undefined ? { revision: String(jobRes.version) } : {}),
              lastError: null,
            });
            results.push({
              intentId: claimed.intentId,
              previousStatus,
              finalStatus: updated.status,
              action: 'reconciled_applied',
              intent: updated,
            });
          } else if (jobRes.state === 'pending' || jobRes.state === 'running') {
            store.releaseWriteIntentClaim(claimed.intentId, workerId);
            const refreshed = store.getWriteIntent(claimed.intentId) ?? claimed;
            results.push({
              intentId: claimed.intentId,
              previousStatus,
              finalStatus: refreshed.status,
              action: 'still_pending',
              intent: refreshed,
              ...(jobRes.detail ? { detail: jobRes.detail } : {}),
            });
          } else {
            const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
              status: 'unresolved',
              lastError:
                jobRes.detail ?? `Knowledge ingest job '${claimed.jobRef}' ended in '${jobRes.state}'.`,
            });
            this.emitOptionalLifecycleNotice(updated, updated.lastError);
            results.push({
              intentId: claimed.intentId,
              previousStatus,
              finalStatus: updated.status,
              action: 'marked_unresolved',
              intent: updated,
              ...(updated.lastError ? { detail: updated.lastError } : {}),
            });
          }
        } catch (err) {
          store.releaseWriteIntentClaim(claimed.intentId, workerId);
          const refreshed = store.getWriteIntent(claimed.intentId) ?? claimed;
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: refreshed.status,
            action: 'still_pending',
            intent: refreshed,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }

      // Case C: 'dispatched' (crash after dispatch / lost acknowledgement / timeout)
      const bindingCheck = this.verifyIntentBindingUnchanged(claimed);
      if (!bindingCheck.ok) {
        const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
          status: 'unresolved',
          lastError: bindingCheck.detail,
        });
        this.emitOptionalLifecycleNotice(updated, bindingCheck.detail);
        results.push({
          intentId: claimed.intentId,
          previousStatus,
          finalStatus: updated.status,
          action: 'marked_unresolved',
          intent: updated,
          detail: bindingCheck.detail,
        });
        continue;
      }

      if (claimed.targetKind === 'ledger.append') {
        const adapter = this.adapters.get(claimed.providerId);
        if (!adapter) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: `Ledger adapter '${claimed.providerId}' unavailable during reconciliation.`,
          });
          this.emitOptionalLifecycleNotice(updated, updated.lastError);
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        const ctx = this.buildPinnedContextForIntent(claimed, options.deadlineMs);
        let provedNotApplied = false;

        if (adapter.descriptor.supportsOperationLookup && adapter.lookupByOperationId) {
          try {
            const lookup = await adapter.lookupByOperationId(claimed.operationId, ctx);
            if (lookup.found) {
              if (lookup.payloadDigest === claimed.payloadDigest) {
                // Reconciled! Record observed receipt even if session was later cancelled or auth revoked.
                const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                  status: 'applied',
                  receipt: lookup.receipt,
                  revision: lookup.revision,
                  lastError: null,
                });
                results.push({
                  intentId: claimed.intentId,
                  previousStatus,
                  finalStatus: updated.status,
                  action: 'reconciled_applied',
                  intent: updated,
                });
                continue;
              }
              const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                status: 'conflict',
                conflictCurrentRevision: lookup.revision,
                lastError: `Operation '${claimed.operationId}' reconciled with mismatched payload digest.`,
              });
              this.emitOptionalLifecycleNotice(updated, updated.lastError);
              results.push({
                intentId: claimed.intentId,
                previousStatus,
                finalStatus: updated.status,
                action: 'marked_conflict',
                intent: updated,
                ...(updated.lastError ? { detail: updated.lastError } : {}),
              });
              continue;
            }
            provedNotApplied = true;
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
              status: 'unresolved',
              lastError: `Reconciliation lookup failed: ${detail}`,
            });
            this.emitOptionalLifecycleNotice(updated, updated.lastError);
            results.push({
              intentId: claimed.intentId,
              previousStatus,
              finalStatus: updated.status,
              action: 'marked_unresolved',
              intent: updated,
              detail: updated.lastError ?? detail,
            });
            continue;
          }
        }

        // Retry ONLY when provider guarantees deduplication OR proved non-application,
        // AND authorization + target + session remain valid.
        const canRetry = provedNotApplied || adapter.descriptor.supportsIdempotency;
        if (!canRetry) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: `Uncertain delivery for '${claimed.operationId}': provider '${claimed.providerId}' neither supports operation lookup nor guarantees idempotent retry.`,
          });
          this.emitOptionalLifecycleNotice(updated, updated.lastError);
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        if (claimed.authRevokedAt) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'rejected',
            lastError: 'Authorization revoked; refusing to retry non-applied write.',
          });
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_rejected',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        if (this.isWorkSessionCancelled(claimed.workSessionId)) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'cancelled',
            lastError: `Session '${claimed.workSessionId}' was cancelled and write was not applied; skipping retry.`,
          });
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_cancelled',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        const retryOutcome = await this.dispatchClaimedIntent(claimed, workerId, {
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        });
        const finalIntent = retryOutcome.intent ?? store.getWriteIntent(claimed.intentId) ?? claimed;
        results.push({
          intentId: claimed.intentId,
          previousStatus,
          finalStatus: finalIntent.status,
          action:
            finalIntent.status === 'applied'
              ? 'retried_applied'
              : finalIntent.status === 'pending'
                ? 'dispatched_pending'
                : finalIntent.status === 'conflict'
                  ? 'marked_conflict'
                  : finalIntent.status === 'rejected'
                    ? 'marked_rejected'
                    : 'marked_unresolved',
          intent: finalIntent,
          ...(retryOutcome.ok ? {} : { detail: retryOutcome.detail }),
        });
        continue;
      }

      if (claimed.targetKind === 'tracker.create') {
        const adapter = this.trackerAdapters.get(claimed.providerId);
        if (!adapter) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: `Tracker adapter '${claimed.providerId}' unavailable during reconciliation.`,
          });
          this.emitOptionalLifecycleNotice(updated, updated.lastError);
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        const ctx = this.buildPinnedContextForIntent(claimed, options.deadlineMs);
        let provedNotApplied = false;

        if (adapter.descriptor.supportsOperationLookup && adapter.lookupByOperationId) {
          try {
            const lookup = await adapter.lookupByOperationId(claimed.operationId, ctx);
            if (lookup.found) {
              if (lookup.payloadDigest === claimed.payloadDigest) {
                const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                  status: 'applied',
                  receipt: lookup.ref,
                  ...(lookup.revision ? { revision: lookup.revision } : {}),
                  lastError: null,
                });
                const payloadJson = store.getProtectedPayload(claimed.protectedPayloadRef);
                if (payloadJson) {
                  const call = JSON.parse(payloadJson) as TrackerCreateCall & {
                    readonly project: string;
                  };
                  this.upsertTrackerLinkForAppliedIntent(
                    updated,
                    call,
                    lookup.ref,
                    lookup.revision,
                  );
                }
                results.push({
                  intentId: claimed.intentId,
                  previousStatus,
                  finalStatus: updated.status,
                  action: 'reconciled_applied',
                  intent: updated,
                });
                continue;
              }
              const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
                status: 'conflict',
                ...(lookup.revision ? { conflictCurrentRevision: lookup.revision } : {}),
                lastError: `Tracker operation '${claimed.operationId}' reconciled with mismatched payload digest.`,
              });
              this.emitOptionalLifecycleNotice(updated, updated.lastError);
              results.push({
                intentId: claimed.intentId,
                previousStatus,
                finalStatus: updated.status,
                action: 'marked_conflict',
                intent: updated,
                ...(updated.lastError ? { detail: updated.lastError } : {}),
              });
              continue;
            }
            provedNotApplied = true;
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
              status: 'unresolved',
              lastError: `Tracker reconciliation lookup failed: ${detail}`,
            });
            this.emitOptionalLifecycleNotice(updated, updated.lastError);
            results.push({
              intentId: claimed.intentId,
              previousStatus,
              finalStatus: updated.status,
              action: 'marked_unresolved',
              intent: updated,
              detail: updated.lastError ?? detail,
            });
            continue;
          }
        }

        // Guard against non-idempotent duplicate issue creation on uncertain delivery
        const canRetry = provedNotApplied || adapter.descriptor.supportsIdempotency;
        if (!canRetry) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'unresolved',
            lastError: `Uncertain tracker.create delivery for '${claimed.operationId}': provider '${claimed.providerId}' neither supports operation lookup nor guarantees idempotent retry.`,
          });
          this.emitOptionalLifecycleNotice(updated, updated.lastError);
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_unresolved',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        if (claimed.authRevokedAt) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'rejected',
            lastError: 'Authorization revoked; refusing to retry non-applied tracker create.',
          });
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_rejected',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        if (this.isWorkSessionCancelled(claimed.workSessionId)) {
          const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
            status: 'cancelled',
            lastError: `Session '${claimed.workSessionId}' was cancelled and tracker create was not applied; skipping retry.`,
          });
          results.push({
            intentId: claimed.intentId,
            previousStatus,
            finalStatus: updated.status,
            action: 'marked_cancelled',
            intent: updated,
            ...(updated.lastError ? { detail: updated.lastError } : {}),
          });
          continue;
        }

        const retryOutcome = await this.dispatchClaimedIntent(claimed, workerId, {
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        });
        const finalIntent = retryOutcome.intent ?? store.getWriteIntent(claimed.intentId) ?? claimed;
        results.push({
          intentId: claimed.intentId,
          previousStatus,
          finalStatus: finalIntent.status,
          action:
            finalIntent.status === 'applied'
              ? 'retried_applied'
              : finalIntent.status === 'pending'
                ? 'dispatched_pending'
                : finalIntent.status === 'conflict'
                  ? 'marked_conflict'
                  : finalIntent.status === 'rejected'
                    ? 'marked_rejected'
                    : 'marked_unresolved',
          intent: finalIntent,
          ...(retryOutcome.ok ? {} : { detail: retryOutcome.detail }),
        });
        continue;
      }

      if (claimed.targetKind === 'knowledge.write') {
        // Uncertain knowledge write without jobRef -> surface unresolved (never blindly duplicate page).
        const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
          status: 'unresolved',
          lastError: `Knowledge write intent '${claimed.operationId}' has uncertain delivery without a pollable jobRef.`,
        });
        this.emitOptionalLifecycleNotice(updated, updated.lastError);
        results.push({
          intentId: claimed.intentId,
          previousStatus,
          finalStatus: updated.status,
          action: 'marked_unresolved',
          intent: updated,
          ...(updated.lastError ? { detail: updated.lastError } : {}),
        });
        continue;
      }

      const updated = store.recordWriteIntentOutcome(claimed.intentId, workerId, {
        status: 'unresolved',
        lastError: `Unsupported dispatched write intent targetKind '${String(claimed.targetKind)}'.`,
      });
      this.emitOptionalLifecycleNotice(updated, updated.lastError);
      results.push({
        intentId: claimed.intentId,
        previousStatus,
        finalStatus: updated.status,
        action: 'marked_unresolved',
        intent: updated,
        ...(updated.lastError ? { detail: updated.lastError } : {}),
      });
    }

    return {
      checked: candidates.length,
      results,
    };
  }

  /**
   * Re-reads the current entity view for a conflicted ledger write intent without repeating
   * any business action, so the operator can inspect the latest state and approve a new delta.
   */
  async reReadConflictIntent(intentId: string): Promise<ReReadConflictResult> {
    const intent = this.getLedgerStore().getWriteIntent(intentId);
    if (!intent) {
      throw new Error(`Write intent '${intentId}' not found.`);
    }
    if (intent.targetKind !== 'ledger.append') {
      return { intent };
    }
    const payloadJson = this.getLedgerStore().getProtectedPayload(intent.protectedPayloadRef);
    if (!payloadJson) {
      return { intent };
    }
    const call = JSON.parse(payloadJson) as LedgerAppendCall;
    const currentEntity = await this.ledgerGet({
      domain: intent.domain,
      entity: call.entity,
      role: 'operator',
    });
    return { intent, currentEntity };
  }

  // ---- Stage 4: External TaskTracker v1 Operations, Links & Cross-Machine Resume ----

  private buildPinnedTrackerContext(
    resolved: Extract<ResolveTrackerBindingResult, { readonly ok: true }>,
    options: {
      readonly role: CapabilityActorRole;
      readonly sessionId?: string;
      readonly deadlineMs?: number;
      readonly operationId?: string;
    },
  ): CapabilityCallContext {
    const deadlineMs = Math.max(100, options.deadlineMs ?? this.defaultDeadlineMs);
    return {
      domain: resolved.domain,
      bindingKey: resolved.bindingKey,
      bindingVersion: resolved.bindingVersion,
      contract: resolved.binding.contract,
      provider: resolved.providerId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      role: options.role,
      requestId: createCapabilityRequestId(),
      deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
      ...(options.operationId ? { operationId: options.operationId } : {}),
    };
  }

  async trackerGet(input: TrackerGetServiceInput): Promise<TrackerGetResult> {
    const observedAt = new Date().toISOString();
    let domain = input.domain?.trim().toLowerCase() || '';
    let externalRef = input.ref?.trim() || '';
    let expectedBindingKey: string | undefined;
    let expectedProject: string | undefined;

    if (input.scopedRef?.trim()) {
      const decoded = decodeScopedTrackerRef(input.scopedRef);
      if (!decoded.ok) {
        return {
          ok: false,
          reason: 'invalid',
          ref: input.scopedRef,
          observedAt,
          detail: decoded.detail,
        };
      }
      if (domain && domain !== decoded.value.domain) {
        return {
          ok: false,
          reason: 'denied',
          ref: decoded.value.externalRef,
          observedAt,
          detail: `Scoped tracker ref belongs to domain '${decoded.value.domain}', not '${domain}'.`,
        };
      }
      domain = decoded.value.domain;
      externalRef = decoded.value.externalRef;
      expectedBindingKey = decoded.value.bindingKey;
      expectedProject = decoded.value.project;
    }

    const validated = validateTrackerCall({ op: 'tracker.get', ref: externalRef });
    if (!validated.ok || validated.value.op !== 'tracker.get') {
      return {
        ok: false,
        reason: 'invalid',
        ref: externalRef,
        observedAt,
        detail: validated.ok ? 'Invalid tracker.get call.' : validated.detail,
      };
    }

    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveTrackerBinding({
      domain,
      ...(expectedProject ? { project: expectedProject } : {}),
      operation: 'tracker.get',
      role,
      ...(input.workspaceRequest ? { workspaceRequest: input.workspaceRequest } : {}),
    });
    if (!resolved.ok) {
      return {
        ok: false,
        reason: resolved.reason,
        ref: validated.value.ref,
        observedAt,
        detail: resolved.detail,
      };
    }
    if (expectedBindingKey && resolved.bindingKey !== expectedBindingKey) {
      return {
        ok: false,
        reason: 'denied',
        ref: validated.value.ref,
        observedAt,
        detail: `Scoped tracker ref binding '${expectedBindingKey}' does not match current binding '${resolved.bindingKey}'.`,
      };
    }

    const adapter = this.trackerAdapters.get(resolved.providerId);
    if (!adapter) {
      return {
        ok: false,
        reason: 'unavailable',
        ref: validated.value.ref,
        observedAt,
        detail: `Tracker adapter '${resolved.providerId}' is not available.`,
      };
    }

    const ctx = this.buildPinnedTrackerContext(resolved, {
      role,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });
    const res = await adapter.get(validated.value, ctx);
    if (res.ok) {
      if (
        res.issue.ref !== validated.value.ref ||
        res.issue.scope.domain !== ctx.domain ||
        res.issue.scope.bindingKey !== ctx.bindingKey ||
        !resolved.binding.projects.includes(res.issue.project)
      ) {
        return {
          ok: false,
          reason: 'denied',
          ref: validated.value.ref,
          observedAt: new Date().toISOString(),
          detail: 'Discarded out-of-scope tracker.get response from adapter.',
        };
      }
      if (expectedProject && res.issue.project !== expectedProject) {
        return {
          ok: false,
          reason: 'denied',
          ref: validated.value.ref,
          observedAt: new Date().toISOString(),
          detail: `Tracker issue project '${res.issue.project}' does not match scoped reference project '${expectedProject}'.`,
        };
      }
    }
    return res;
  }

  async trackerFindDuplicates(input: {
    readonly domain: string;
    readonly project?: string;
    readonly title: string;
    readonly role?: CapabilityActorRole;
    readonly deadlineMs?: number;
  }): Promise<
    | { readonly ok: true; readonly project: string; readonly matches: readonly TrackerIssueView[] }
    | { readonly ok: false; readonly reason: CapabilityReadFailureReason; readonly detail: string }
  > {
    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveTrackerBinding({
      domain: input.domain,
      ...(input.project ? { project: input.project } : {}),
      operation: 'tracker.create',
      role,
    });
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason, detail: resolved.detail };
    }
    const project = resolved.resolvedProject;
    if (!project) {
      return { ok: false, reason: 'invalid', detail: 'Target tracker project is ambiguous.' };
    }
    const adapter = this.trackerAdapters.get(resolved.providerId);
    if (!adapter) {
      return { ok: false, reason: 'unavailable', detail: `Tracker adapter '${resolved.providerId}' unavailable.` };
    }
    if (!adapter.findDuplicates) {
      return { ok: true, project, matches: [] };
    }
    const ctx = this.buildPinnedTrackerContext(resolved, {
      role,
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });
    try {
      const matches = await adapter.findDuplicates({ project, title: input.title }, ctx);
      return {
        ok: true,
        project,
        matches: matches.filter((m) => m.project === project),
      };
    } catch (err) {
      return {
        ok: false,
        reason: 'unavailable',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async trackerCreate(input: TrackerCreateServiceInput): Promise<TrackerCreateServiceResult> {
    // 1. Separate human approval gate (Skills, hooks, and workers cannot approve).
    const authCheck = validateWriteAuthorization(input.authorization);
    if (!authCheck.ok) {
      return { ok: false, reason: 'denied', detail: authCheck.detail };
    }

    // 2. Validate & filter private/secret fields before touching resolver/adapter.
    const validated = validateTrackerCall({
      op: 'tracker.create',
      ...(input.project ? { project: input.project } : {}),
      title: input.title,
      evidenceRef: input.evidenceRef,
    });
    if (!validated.ok || validated.value.op !== 'tracker.create') {
      return {
        ok: false,
        reason: 'invalid',
        detail: validated.ok ? 'Invalid tracker.create call.' : validated.detail,
      };
    }

    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveTrackerBinding({
      domain: input.domain,
      ...(validated.value.project ? { project: validated.value.project } : {}),
      operation: 'tracker.create',
      role,
      ...(input.workspaceRequest ? { workspaceRequest: input.workspaceRequest } : {}),
    });
    if (!resolved.ok) {
      return {
        ok: false,
        reason: mapReadFailureToWriteRejection(resolved.reason),
        detail: resolved.detail,
      };
    }
    const project = resolved.resolvedProject;
    if (!project) {
      return {
        ok: false,
        reason: 'invalid',
        detail: `Tracker project must be resolved unambiguously before creating a follow-up in domain '${resolved.domain}'.`,
      };
    }

    const adapter = this.trackerAdapters.get(resolved.providerId);
    if (!adapter) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: `Tracker adapter '${resolved.providerId}' is not available.`,
      };
    }

    // 3. Persist durable write intent for duplicate prevention scoped to (domain, bindingKey, operationId).
    const operationId = input.operationId?.trim() || createCapabilityOperationId();
    const createPayload = {
      op: 'tracker.create' as const,
      project,
      title: validated.value.title,
      evidenceRef: validated.value.evidenceRef,
    };
    const payloadDigest = computeTrackerPayloadDigest(createPayload);
    const ledgerStore = this.getLedgerStore();
    const createdIntent = ledgerStore.createOrReuseWriteIntent({
      domain: resolved.domain,
      bindingKey: resolved.bindingKey,
      bindingVersion: resolved.bindingVersion,
      contract: resolved.binding.contract,
      providerId: resolved.providerId,
      targetKind: 'tracker.create',
      operationId,
      payloadDigest,
      payloadJson: JSON.stringify(createPayload),
      redactedPreview: buildRedactedWritePreview(`[${project}] ${validated.value.title}`),
      destination: `${resolved.bindingKey}/${project}`,
      requiredPermission: `capability:${resolved.providerId}:tracker.create`,
      requiredForCloseout: false,
      ...(input.workSessionId ? { workSessionId: input.workSessionId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    if (!createdIntent.ok) {
      return {
        ok: false,
        reason: 'conflict',
        detail: createdIntent.detail,
        intentId: createdIntent.existing.intentId,
      };
    }

    const intent = createdIntent.intent;
    // Duplicate prevention: if this operationId was already applied, return existing ref with 0 outbound calls!
    if (intent.status === 'applied' && intent.receipt) {
      const scopedRef = encodeScopedTrackerRef({
        domain: resolved.domain,
        bindingKey: resolved.bindingKey,
        project,
        externalRef: intent.receipt,
      });
      const link = input.workSessionId
        ? ledgerStore.upsertTrackerLink({
            domain: resolved.domain,
            bindingKey: resolved.bindingKey,
            bindingVersion: resolved.bindingVersion,
            project,
            externalRef: intent.receipt,
            scopedRef,
            workSessionId: input.workSessionId,
            ...(input.sessionCode ? { sessionCode: input.sessionCode } : {}),
            attemptId: input.attemptId?.trim() || `att_${operationId}`,
            ...(input.machineId ? { machineId: input.machineId } : {}),
            title: validated.value.title,
            lastKnownStatus: 'open',
            ...(intent.revision ? { lastKnownRevision: intent.revision } : {}),
          })
        : undefined;
      return {
        ok: true,
        ref: intent.receipt,
        scopedRef,
        project,
        ...(intent.revision ? { revision: intent.revision } : {}),
        intentId: intent.intentId,
        deduplicated: true,
        ...(link ? { link } : {}),
      };
    }

    if (intent.status === 'pending') {
      return {
        ok: false,
        reason: 'pending',
        detail: `Tracker create intent '${intent.intentId}' is already pending (job '${intent.jobRef ?? 'unknown'}'); reconcile pending intents instead of re-creating.`,
        intentId: intent.intentId,
      };
    }
    if (intent.status === 'conflict') {
      return {
        ok: false,
        reason: 'conflict',
        detail: intent.lastError ?? `Tracker create intent '${intent.intentId}' is in conflict.`,
        ...(intent.conflictCurrentRevision
          ? { currentRevision: intent.conflictCurrentRevision }
          : {}),
        intentId: intent.intentId,
      };
    }
    if (intent.status === 'unresolved') {
      return {
        ok: false,
        reason: 'unknown',
        detail:
          intent.lastError ??
          `Tracker create intent '${intent.intentId}' is unresolved; inspect or reconcile before retrying.`,
        intentId: intent.intentId,
      };
    }
    if (intent.status === 'rejected' || intent.status === 'cancelled') {
      return {
        ok: false,
        reason: 'denied',
        detail:
          intent.lastError ??
          `Tracker create intent '${intent.intentId}' is already in terminal status '${intent.status}'.`,
        intentId: intent.intentId,
      };
    }
    if (intent.authRevokedAt) {
      return {
        ok: false,
        reason: 'denied',
        detail: `Tracker create intent '${intent.intentId}' authorization has been revoked.`,
        intentId: intent.intentId,
      };
    }

    const ctx = this.buildPinnedTrackerContext(resolved, {
      role,
      operationId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });

    // Guard retries of already-dispatched intents against non-idempotent duplicate issue creation.
    if (intent.status === 'dispatched') {
      let provedNotApplied = false;
      if (adapter.descriptor.supportsOperationLookup && adapter.lookupByOperationId) {
        try {
          const lookup = await adapter.lookupByOperationId(operationId, ctx);
          if (lookup.found) {
            const claimForReconcile = ledgerStore.claimWriteIntentAtomically(
              intent.intentId,
              this.workerId,
              this.defaultClaimLeaseMs,
            );
            if (lookup.payloadDigest === payloadDigest) {
              if (claimForReconcile.claimed) {
                ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
                  status: 'applied',
                  receipt: lookup.ref,
                  ...(lookup.revision ? { revision: lookup.revision } : {}),
                  lastError: null,
                });
              }
              const scopedRef = encodeScopedTrackerRef({
                domain: resolved.domain,
                bindingKey: resolved.bindingKey,
                project,
                externalRef: lookup.ref,
              });
              const link = input.workSessionId
                ? ledgerStore.upsertTrackerLink({
                    domain: resolved.domain,
                    bindingKey: resolved.bindingKey,
                    bindingVersion: resolved.bindingVersion,
                    project,
                    externalRef: lookup.ref,
                    scopedRef,
                    workSessionId: input.workSessionId,
                    ...(input.sessionCode ? { sessionCode: input.sessionCode } : {}),
                    attemptId: input.attemptId?.trim() || `att_${operationId}`,
                    ...(input.machineId ? { machineId: input.machineId } : {}),
                    title: validated.value.title,
                    lastKnownStatus: 'open',
                    ...(lookup.revision ? { lastKnownRevision: lookup.revision } : {}),
                  })
                : undefined;
              return {
                ok: true,
                ref: lookup.ref,
                scopedRef,
                project,
                ...(lookup.revision ? { revision: lookup.revision } : {}),
                intentId: intent.intentId,
                deduplicated: true,
                ...(link ? { link } : {}),
              };
            }
            if (claimForReconcile.claimed) {
              ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
                status: 'conflict',
                ...(lookup.revision ? { conflictCurrentRevision: lookup.revision } : {}),
                lastError: `Tracker operation '${operationId}' reconciled with mismatched payload digest.`,
              });
            }
            return {
              ok: false,
              reason: 'conflict',
              detail: `Tracker operation '${operationId}' already exists with a different payload.`,
              ...(lookup.revision ? { currentRevision: lookup.revision } : {}),
              intentId: intent.intentId,
            };
          }
          provedNotApplied = true;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            reason: 'unknown',
            detail: `Unable to verify dispatched tracker.create '${operationId}': ${detail}`,
            intentId: intent.intentId,
          };
        }
      }

      if (!provedNotApplied && !adapter.descriptor.supportsIdempotency) {
        return {
          ok: false,
          reason: 'unknown',
          detail: `Tracker create intent '${intent.intentId}' was already dispatched with uncertain outcome; refusing non-idempotent duplicate create for provider '${resolved.providerId}'.`,
          intentId: intent.intentId,
        };
      }
    }

    const authRef =
      authCheck.authorizationRef ||
      `auth_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    if (intent.status === 'prepared') {
      ledgerStore.approveWriteIntent(intent.intentId, {
        authorizationRef: authRef,
        approvedBy: authCheck.approvedBy,
      });
    }

    const claim = ledgerStore.claimWriteIntentAtomically(
      intent.intentId,
      this.workerId,
      this.defaultClaimLeaseMs,
    );
    if (!claim.claimed) {
      return {
        ok: false,
        reason: 'conflict',
        detail: `Tracker create intent '${intent.intentId}' is already in progress.`,
        intentId: intent.intentId,
      };
    }

    const corrId = `corr_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    ledgerStore.markWriteIntentDispatched(intent.intentId, this.workerId, corrId);

    let writeResult: WriteResult;
    try {
      writeResult = await adapter.create(createPayload, ctx);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
        status: 'dispatched',
        correlationId: corrId,
        lastError: `Dispatch uncertain: ${detail}`,
      });
      return {
        ok: false,
        reason: 'unknown',
        detail: `Tracker create dispatch uncertain: ${detail}`,
        intentId: intent.intentId,
      };
    }
    if (writeResult.state === 'applied') {
      const updatedIntent = ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
        status: 'applied',
        receipt: writeResult.receipt,
        ...(writeResult.revision ? { revision: writeResult.revision } : {}),
        lastError: null,
      });
      const scopedRef = encodeScopedTrackerRef({
        domain: resolved.domain,
        bindingKey: resolved.bindingKey,
        project,
        externalRef: writeResult.receipt,
      });
      const link = input.workSessionId
        ? ledgerStore.upsertTrackerLink({
            domain: resolved.domain,
            bindingKey: resolved.bindingKey,
            bindingVersion: resolved.bindingVersion,
            project,
            externalRef: writeResult.receipt,
            scopedRef,
            workSessionId: input.workSessionId,
            ...(input.sessionCode ? { sessionCode: input.sessionCode } : {}),
            attemptId: input.attemptId?.trim() || `att_${operationId}`,
            ...(input.machineId ? { machineId: input.machineId } : {}),
            title: validated.value.title,
            lastKnownStatus: 'open',
            ...(writeResult.revision ? { lastKnownRevision: writeResult.revision } : {}),
          })
        : undefined;
      return {
        ok: true,
        ref: writeResult.receipt,
        scopedRef,
        project,
        ...(writeResult.revision ? { revision: writeResult.revision } : {}),
        intentId: updatedIntent.intentId,
        deduplicated: false,
        ...(link ? { link } : {}),
      };
    }

    if (writeResult.state === 'conflict') {
      ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
        status: 'conflict',
        ...(writeResult.currentRevision
          ? { conflictCurrentRevision: writeResult.currentRevision }
          : {}),
        lastError: writeResult.detail ?? 'Tracker create conflict.',
      });
      return {
        ok: false,
        reason: 'conflict',
        detail: writeResult.detail ?? 'Tracker create conflict.',
        ...(writeResult.currentRevision ? { currentRevision: writeResult.currentRevision } : {}),
        intentId: intent.intentId,
      };
    }
    if (writeResult.state === 'pending') {
      ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
        status: 'pending',
        jobRef: writeResult.jobRef,
      });
      return {
        ok: false,
        reason: 'pending',
        detail: `Tracker create is pending job '${writeResult.jobRef}'.`,
        intentId: intent.intentId,
      };
    }
    if (writeResult.state === 'unknown') {
      ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
        status: 'dispatched',
        correlationId: writeResult.correlationId,
        lastError: writeResult.detail ?? 'Unknown tracker create outcome.',
      });
      return {
        ok: false,
        reason: 'unknown',
        detail: writeResult.detail ?? 'Unknown tracker create outcome.',
        intentId: intent.intentId,
      };
    }
    ledgerStore.recordWriteIntentOutcome(intent.intentId, this.workerId, {
      status: 'rejected',
      lastError: writeResult.detail ?? `Rejected (${writeResult.reason}).`,
    });
    return {
      ok: false,
      reason: writeResult.reason,
      detail: writeResult.detail ?? 'Tracker create rejected.',
      intentId: intent.intentId,
    };
  }

  async trackerUpdate(input: TrackerUpdateServiceInput): Promise<TrackerUpdateServiceResult> {
    const authCheck = validateWriteAuthorization(input.authorization);
    if (!authCheck.ok) {
      return { ok: false, reason: 'denied', detail: authCheck.detail };
    }

    let domain = input.domain?.trim().toLowerCase() || '';
    let externalRef = input.ref?.trim() || '';
    let expectedBindingKey: string | undefined;
    let expectedProject: string | undefined;

    if (input.scopedRef?.trim()) {
      const decoded = decodeScopedTrackerRef(input.scopedRef);
      if (!decoded.ok) {
        return { ok: false, reason: 'invalid', detail: decoded.detail };
      }
      if (domain && domain !== decoded.value.domain) {
        return {
          ok: false,
          reason: 'denied',
          detail: `Scoped tracker ref belongs to domain '${decoded.value.domain}', not '${domain}'.`,
        };
      }
      domain = decoded.value.domain;
      externalRef = decoded.value.externalRef;
      expectedBindingKey = decoded.value.bindingKey;
      expectedProject = decoded.value.project;
    }

    const validated = validateTrackerCall({
      op: 'tracker.update',
      ref: externalRef,
      expectedRevision: input.expectedRevision,
      note: input.note,
    });
    if (!validated.ok || validated.value.op !== 'tracker.update') {
      return {
        ok: false,
        reason: 'invalid',
        detail: validated.ok ? 'Invalid tracker.update call.' : validated.detail,
      };
    }

    const role: CapabilityActorRole = input.role ?? 'operator';
    const resolved = this.resolveTrackerBinding({
      domain,
      ...(expectedProject ? { project: expectedProject } : {}),
      operation: 'tracker.update',
      role,
      ...(input.workspaceRequest ? { workspaceRequest: input.workspaceRequest } : {}),
    });
    if (!resolved.ok) {
      return {
        ok: false,
        reason: mapReadFailureToWriteRejection(resolved.reason),
        detail: resolved.detail,
      };
    }
    if (expectedBindingKey && resolved.bindingKey !== expectedBindingKey) {
      return {
        ok: false,
        reason: 'denied',
        detail: `Scoped tracker ref binding '${expectedBindingKey}' does not match current binding '${resolved.bindingKey}'.`,
      };
    }

    const adapter = this.trackerAdapters.get(resolved.providerId);
    if (!adapter || !adapter.descriptor.supportsConditionalUpdate || !adapter.update) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: `Tracker provider '${resolved.providerId}' does not support conditional updates.`,
      };
    }

    const operationId = input.operationId?.trim() || createCapabilityOperationId();
    const ctx = this.buildPinnedTrackerContext(resolved, {
      role,
      operationId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });

    const writeResult = await adapter.update(validated.value, ctx);
    if (writeResult.state === 'applied') {
      if (writeResult.revision && this.getLedgerStore().isOpen()) {
        this.getLedgerStore().syncTrackerLinksStatus({
          domain: resolved.domain,
          bindingKey: resolved.bindingKey,
          externalRef: validated.value.ref,
          status: 'updated',
          revision: writeResult.revision,
        });
      }
      return {
        ok: true,
        ref: writeResult.receipt,
        ...(writeResult.revision ? { revision: writeResult.revision } : {}),
      };
    }
    if (writeResult.state === 'conflict') {
      return {
        ok: false,
        reason: 'conflict',
        detail: writeResult.detail ?? 'Stale expectedRevision rejected.',
        ...(writeResult.currentRevision ? { currentRevision: writeResult.currentRevision } : {}),
      };
    }
    if (writeResult.state === 'pending') {
      return { ok: false, reason: 'pending', detail: `Pending job '${writeResult.jobRef}'.` };
    }
    if (writeResult.state === 'unknown') {
      return { ok: false, reason: 'unknown', detail: writeResult.detail ?? 'Unknown update outcome.' };
    }
    return {
      ok: false,
      reason: writeResult.reason,
      detail: writeResult.detail ?? 'Tracker update rejected.',
    };
  }

  listTrackerLinks(filter?: ListTrackerLinksFilter): readonly TrackerLinkRecord[] {
    const ledgerStore = this.getLedgerStore();
    if (
      !ledgerStore.isOpen() &&
      ledgerStore.dbPath !== ':memory:' &&
      !fs.existsSync(ledgerStore.dbPath)
    ) {
      return [];
    }
    return ledgerStore.listTrackerLinks(filter);
  }

  /**
   * Resumes work from another machine using only an opaque portable scoped reference
   * (`trk1_...`): validates scope against the local machine's trusted tracker binding,
   * fetches the bounded filtered issue view, and creates a new local many-to-one link
   * for this machine's WorkSession & attempt without altering local session completion state.
   */
  async resumeFromScopedTrackerRef(
    input: ResumeFromScopedTrackerRefInput,
  ): Promise<ResumeFromScopedTrackerRefResult> {
    const decoded = decodeScopedTrackerRef(input.scopedRef);
    if (!decoded.ok) {
      return { ok: false, reason: 'invalid', detail: decoded.detail };
    }
    const fetched = await this.trackerGet({
      scopedRef: input.scopedRef,
      role: input.role ?? 'operator',
      ...(input.workspaceRequest ? { workspaceRequest: input.workspaceRequest } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });
    if (!fetched.ok) {
      return {
        ok: false,
        reason: fetched.reason,
        detail: fetched.detail ?? `Failed to fetch external ref '${decoded.value.externalRef}'.`,
      };
    }

    const bindingSummary = this.getTrackerBinding(decoded.value.domain);
    const bindingVersion = bindingSummary?.bindingVersion ?? 'tv1:unknown';
    const link = this.getLedgerStore().upsertTrackerLink({
      domain: decoded.value.domain,
      bindingKey: decoded.value.bindingKey,
      bindingVersion,
      project: fetched.issue.project,
      externalRef: fetched.issue.ref,
      scopedRef: fetched.issue.scopedRef,
      workSessionId: input.workSessionId,
      ...(input.sessionCode ? { sessionCode: input.sessionCode } : {}),
      attemptId: input.attemptId?.trim() || `att_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      ...(input.machineId ? { machineId: input.machineId } : {}),
      title: fetched.issue.title,
      lastKnownStatus: fetched.issue.status,
      lastKnownRevision: fetched.issue.revision,
      lastSyncedAt: fetched.observedAt,
    });

    return {
      ok: true,
      issue: fetched.issue,
      link,
      localSessionAutoCompleted: false,
    };
  }

  /**
   * Synchronizes the external tracker issue's latest status and revision into `tracker_links`
   * ONLY. Enforces ADR 0024: resolving an external issue NEVER auto-completes local WorkSessions.
   */
  async syncExternalTrackerStatus(input: {
    readonly scopedRef: string;
    readonly role?: CapabilityActorRole;
    readonly deadlineMs?: number;
  }): Promise<SyncExternalTrackerStatusResult> {
    const decoded = decodeScopedTrackerRef(input.scopedRef);
    if (!decoded.ok) {
      return {
        ok: false,
        links: [],
        localSessionAutoCompleted: false,
        detail: decoded.detail,
      };
    }
    const fetched = await this.trackerGet({
      scopedRef: input.scopedRef,
      role: input.role ?? 'operator',
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });
    if (!fetched.ok) {
      return {
        ok: false,
        links: this.listTrackerLinks({ scopedRef: input.scopedRef }),
        localSessionAutoCompleted: false,
        detail: fetched.detail ?? `Sync failed (${fetched.reason}).`,
      };
    }

    const links = this.getLedgerStore().syncTrackerLinksStatus({
      domain: decoded.value.domain,
      bindingKey: decoded.value.bindingKey,
      externalRef: fetched.issue.ref,
      status: fetched.issue.status,
      revision: fetched.issue.revision,
      title: fetched.issue.title,
      syncedAt: fetched.observedAt,
    });
    return {
      ok: true,
      issue: fetched.issue,
      links,
      localSessionAutoCompleted: false,
    };
  }

  async close(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.close?.();
    }
    for (const tracker of this.trackerAdapters.values()) {
      await tracker.close?.();
    }
  }
}

export {
  LOCAL_SQLITE_LEDGER_PROVIDER_ID,
  MCP_PROFILE_LEDGER_PROVIDER_ID,
  MCP_PROFILE_TRACKER_PROVIDER_ID,
};
