import path from 'node:path';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { listPromptOverrideMapEntries } from '../domain/prompt-overrides.js';
import { normalizeReviewPreferences } from '../domain/review.js';
import { normalizeRoleProfilesConfig } from '../domain/roles.js';
import {
  formatBinding,
  formatDomainPolicySummary,
  mergeDomainPolicy,
  normalizeDecisionConfig,
  normalizeKnowledgeRetrievalConfig,
  normalizePostCompletionConfig,
  resolveEffectiveDomainPolicy,
  validateDomainPolicy,
  type CreateDomainInput,
  type DeleteDomainOptions,
  type DeleteDomainResult,
  type Domain,
  type DomainPolicy,
  type DomainPolicyPatch,
  type EffectiveDomainPolicy,
  type GlobalDomainPolicyDefaults,
  type RenameDomainOptions,
  type RenameDomainResult,
  type UpdateDomainInput,
} from '../domain/types.js';

export function parseDomainRenameSlashArgs(args: readonly string[]): {
  readonly oldSlug?: string;
  readonly newSlug?: string;
  readonly name?: string;
} {
  let oldSlug: string | undefined;
  let newSlug: string | undefined;
  let name: string | undefined;

  const stripQuotes = (value: string): string => {
    const trimmed = value.trim();
    if (
      trimmed.length >= 2 &&
      ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]?.trim();
    if (!token) continue;
    if (token === '--name' || token === '-n') {
      if (oldSlug && newSlug) {
        const rest = args.slice(i + 1).join(' ').trim();
        if (!rest) {
          throw new Error(`Missing display name after '${token}'.`);
        }
        name = stripQuotes(rest);
        break;
      }
      const next = args[i + 1]?.trim();
      if (!next) {
        throw new Error(`Missing display name after '${token}'.`);
      }
      name = stripQuotes(next);
      i += 1;
      continue;
    }
    if (token.startsWith('--name=')) {
      const val = stripQuotes(token.slice('--name='.length));
      if (!val) {
        throw new Error("Missing display name after '--name='.");
      }
      name = val;
      continue;
    }
    if (token.startsWith('-n=')) {
      const val = stripQuotes(token.slice('-n='.length));
      if (!val) {
        throw new Error("Missing display name after '-n='.");
      }
      name = val;
      continue;
    }
    if (token.startsWith('-')) {
      throw new Error(`Unknown option '${token}'. Expected '--name <name>' or '-n <name>'.`);
    }
    if (!oldSlug) {
      oldSlug = token;
    } else if (!newSlug) {
      newSlug = token;
    }
  }

  return {
    ...(oldSlug ? { oldSlug } : {}),
    ...(newSlug ? { newSlug } : {}),
    ...(name ? { name } : {}),
  };
}

export function parseDomainDeleteSlashArgs(args: readonly string[]): {
  readonly slug?: string;
  readonly reassignTo?: string;
  readonly force: boolean;
} {
  let slug: string | undefined;
  let reassignTo: string | undefined;
  let force = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]?.trim();
    if (!token) continue;
    if (token === '--force' || token === '-f') {
      force = true;
      continue;
    }
    if (token === '--reassign-to') {
      const next = args[i + 1]?.trim();
      if (!next) {
        throw new Error("Missing target slug after '--reassign-to'.");
      }
      reassignTo = next;
      i += 1;
      continue;
    }
    if (token.startsWith('--reassign-to=')) {
      const val = token.slice('--reassign-to='.length).trim();
      if (!val) {
        throw new Error("Missing target slug after '--reassign-to='.");
      }
      reassignTo = val;
      continue;
    }
    if (token.startsWith('-')) {
      throw new Error(`Unknown option '${token}'. Expected '--reassign-to <slug>' or '--force'.`);
    }
    if (!slug) {
      slug = token;
    }
  }

  return {
    ...(slug ? { slug } : {}),
    ...(reassignTo ? { reassignTo } : {}),
    force,
  };
}

export function formatDomainDetailLines(
  domain: Domain,
  effective: EffectiveDomainPolicy,
  linkedCounts?: { readonly workSessions: number; readonly sessions: number },
): readonly string[] {
  const lines: string[] = [
    `Domain: ${domain.name} (${domain.slug})${domain.isActive ? ' [ACTIVE]' : ''}`,
    `ID: ${domain.id}`,
    `Description: ${domain.description || '-'}`,
    `Default CWD (local): ${domain.defaultCwd ?? '-'}`,
    `Default Agent: ${formatBinding(domain.defaultBinding)}`,
    `Allowed Providers: ${domain.allowedProviders ? domain.allowedProviders.join(', ') : '* (all)'}`,
    `Env Passthrough: ${domain.envPassthrough && domain.envPassthrough.length > 0 ? domain.envPassthrough.join(', ') : '(none)'}`,
    `System Prompt: ${domain.systemPrompt?.trim() ? `${domain.systemPrompt.trim().slice(0, 120)}${domain.systemPrompt.trim().length > 120 ? '…' : ''}` : '(none)'}`,
  ];
  if (linkedCounts) {
    lines.push(
      `Linked Data: ${linkedCounts.workSessions} work session(s), ${linkedCounts.sessions} session(s)`,
    );
  }
  const promptEntries = listPromptOverrideMapEntries(domain.policy?.prompts);
  lines.push(
    `Policy Overrides: ${formatDomainPolicySummary(domain.policy)}`,
    ...(promptEntries.length > 0
      ? [
          `Prompt Overrides: ${promptEntries.length} (${promptEntries.map((entry) => `${entry.target}[${entry.override.mode ?? 'append'}]`).join(', ')})`,
        ]
      : []),
    'Effective Policy:',
    `  delivery: mode=${effective.delivery.mode} · merge=${effective.delivery.mergeStrategy} · protectDefaultBranch=${effective.delivery.protectDefaultBranch ? 'on' : 'off'}`,
    ...(effective.delivery.releaseStages.length > 0
      ? [`  releaseStages: ${effective.delivery.releaseStages.join(' -> ')}`]
      : []),
    ...(effective.delivery.approvalRequiredStages.length > 0
      ? [`  approvalRequiredStages: ${effective.delivery.approvalRequiredStages.join(', ')}`]
      : []),
    `  safety: permissionMode=${effective.safety.permissionMode} · dangerGuard=${effective.safety.dangerGuardMode} · useWorktree=${effective.safety.useWorktree ? 'on' : 'off'}`,
    ...(domain.policy?.safety?.safeReadonlyScripts !== undefined ||
    (effective.safety.safeReadonlyScripts && effective.safety.safeReadonlyScripts.length > 0)
      ? [
          `  safeReadonlyScripts: ${effective.safety.safeReadonlyScripts && effective.safety.safeReadonlyScripts.length > 0 ? effective.safety.safeReadonlyScripts.join(', ') : '(none)'}`,
        ]
      : []),
    `  review: requiredBeforeDelivery=${effective.review.requiredBeforeDelivery ? 'yes' : 'no'} · engine=${effective.review.engine ?? 'builtin (default)'} · saveByDefault=${effective.review.saveByDefault ? 'on' : 'off'}`,
    `  postCompletion: enabled=${effective.postCompletion.enabled ? 'on' : 'off'} · requireTrackerUpdate=${effective.postCompletion.requireTrackerUpdate ? 'yes' : 'no'}`,
    ...(domain.policy?.session
      ? [
          `  session: ${[
            effective.session.mainBinding
              ? `mainBinding=${formatBinding(effective.session.mainBinding)}`
              : undefined,
            `mainEffort=${effective.session.mainReasoningEffort}`,
            `effort=${effective.session.reasoningEffort}`,
            `style=${effective.session.defaultSessionStyle}`,
            `output=${effective.session.outputMode}`,
            `lang=${effective.session.language}`,
            `wsCtx=${effective.session.injectWorkspaceContext ? 'on' : 'off'}`,
            `offload=${effective.session.mainOffloadMaxReadonlySteps}steps/${effective.session.mainOffloadMaxElapsedMs}ms`,
          ]
            .filter(Boolean)
            .join(' · ')}`,
        ]
      : []),
    ...(domain.policy?.roles && Object.keys(domain.policy.roles).length > 0
      ? [
          `  roles: ${Object.entries(domain.policy.roles)
            .map(([roleId, ov]) => {
              const parts: string[] = [];
              if (ov?.binding) parts.push(formatBinding(ov.binding));
              if (ov?.fallbacks !== undefined) parts.push(`fallbacks=${ov.fallbacks.length}`);
              if (ov?.systemPromptOverride) parts.push('prompt');
              return `${roleId}=${parts.join(',') || '(custom)'}`;
            })
            .join(' · ')}`,
        ]
      : []),
    ...(domain.policy?.decision
      ? [
          `  decision: enabled=${effective.decision.enabled ? 'on' : 'off'} · mode=${effective.decision.mode}${effective.decision.binding ? ` · binding=${formatBinding(effective.decision.binding)}` : ''} · effort=${effective.decision.reasoningEffort} · timeout=${effective.decision.timeoutMs}ms · minConfidence=${effective.decision.minConfidence} · audit=${effective.decision.auditEnabled ? 'on' : 'off'}`,
        ]
      : []),
    ...(domain.policy?.knowledgeRetrieval
      ? [
          `  knowledgeRetrieval: enabled=${effective.knowledgeRetrieval.enabled ? 'on' : 'off'} · timeout=${effective.knowledgeRetrieval.timeoutMs}ms · wrapupHits=${effective.knowledgeRetrieval.maxWrapupHits} · kbHits=${effective.knowledgeRetrieval.maxKbHits} · maxContext=${effective.knowledgeRetrieval.maxContextChars} · maxWorkerBrief=${effective.knowledgeRetrieval.maxWorkerBriefChars} · decisionQuery=${effective.knowledgeRetrieval.useDecisionQuery ? 'on' : 'off'} · quickExternalKb=${effective.knowledgeRetrieval.includeQuickExternalKb ? 'on' : 'off'}`,
        ]
      : []),
    ...(effective.guidelines ? [`  guidelines: ${effective.guidelines}`] : []),
  );
  return lines;
}

const REVIEW_PREFERENCES_KEY = 'review_preferences';
const POST_COMPLETION_CONFIG_KEY = 'post_completion_config';
const DECISION_CONFIG_KEY = 'decision_config';
const KNOWLEDGE_RETRIEVAL_CONFIG_KEY = 'knowledge_retrieval_config';
const ROLE_PROFILES_KEY = 'role_profiles';

export class DomainService {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly store: SqliteStore) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyChanged(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  list(): Domain[] {
    return this.store.listDomains();
  }

  get(slug: string): Domain | undefined {
    const normalized = slug.trim().toLowerCase();
    if (!normalized) return undefined;
    return this.store.getDomainBySlug(normalized);
  }

  getById(id: string): Domain | undefined {
    return this.store.getDomainById(id);
  }

  getActive(): Domain {
    return this.store.getActiveDomain();
  }

  resolve(slugOrUndefined?: string): Domain {
    if (!slugOrUndefined) return this.getActive();
    const found = this.store.getDomainBySlug(slugOrUndefined.trim().toLowerCase());
    if (!found) {
      throw new Error(
        `Domain '${slugOrUndefined}' not found. Run 'orc domain list' to inspect available domains.`,
      );
    }
    return found;
  }

  use(slug: string): Domain {
    const updated = this.store.setActiveDomain(slug.trim().toLowerCase());
    this.notifyChanged();
    return updated;
  }

  create(input: CreateDomainInput): Domain {
    return this.store.createDomain({
      ...input,
      ...(input.defaultCwd ? { defaultCwd: path.resolve(input.defaultCwd) } : {}),
    });
  }

  update(slug: string, patch: UpdateDomainInput): Domain {
    const updated = this.store.updateDomain(slug.trim().toLowerCase(), {
      ...patch,
      ...(typeof patch.defaultCwd === 'string'
        ? { defaultCwd: path.resolve(patch.defaultCwd) }
        : {}),
    });
    if (patch.policy !== undefined) {
      this.notifyChanged();
    }
    return updated;
  }

  rename(oldSlug: string, newSlug: string, options?: RenameDomainOptions): RenameDomainResult {
    const result = this.store.renameDomain(oldSlug, newSlug, options);
    this.notifyChanged();
    return result;
  }

  delete(slug: string, options?: DeleteDomainOptions): DeleteDomainResult {
    const result = this.store.deleteDomain(slug.trim().toLowerCase(), options);
    this.notifyChanged();
    return result;
  }

  getLinkedCounts(slug: string): { readonly workSessions: number; readonly sessions: number } {
    const domain = this.resolve(slug);
    return this.store.getDomainLinkedCounts(domain.id);
  }

  getPolicy(slugOrUndefined?: string): DomainPolicy | undefined {
    return this.resolve(slugOrUndefined).policy;
  }

  setPolicy(slug: string, policy: DomainPolicy | null): Domain {
    const validated = policy === null ? null : (validateDomainPolicy(policy) ?? null);
    const updated = this.store.updateDomain(slug.trim().toLowerCase(), { policy: validated });
    this.notifyChanged();
    return updated;
  }

  updatePolicy(slug: string, patch: DomainPolicyPatch | null): Domain {
    const existing = this.resolve(slug);
    const merged = mergeDomainPolicy(existing.policy, patch);
    const updated = this.store.updateDomain(existing.slug, { policy: merged ?? null });
    this.notifyChanged();
    return updated;
  }

  resolveEffectivePolicy(
    domainOrSlug?: Domain | string,
    globalDefaultsOverride?: GlobalDomainPolicyDefaults,
  ): EffectiveDomainPolicy {
    const domain =
      typeof domainOrSlug === 'object' && domainOrSlug !== null
        ? domainOrSlug
        : this.resolve(domainOrSlug);
    const uiPrefs = this.store.getUiPreferences();
    const reviewPrefs = normalizeReviewPreferences(
      this.store.getSetting<unknown>(REVIEW_PREFERENCES_KEY),
    );
    const postCompletionCfg = normalizePostCompletionConfig(
      this.store.getSetting<unknown>(POST_COMPLETION_CONFIG_KEY),
    );
    const decisionCfg = normalizeDecisionConfig(
      this.store.getSetting<unknown>(DECISION_CONFIG_KEY),
    );
    const krCfg = normalizeKnowledgeRetrievalConfig(
      this.store.getSetting<unknown>(KNOWLEDGE_RETRIEVAL_CONFIG_KEY),
    );
    const roleProfiles = normalizeRoleProfilesConfig(
      this.store.getSetting<unknown>(ROLE_PROFILES_KEY),
    );

    const globalDefaults: GlobalDomainPolicyDefaults = {
      deliveryMode: uiPrefs.deliveryMode,
      permissionMode: uiPrefs.permissionMode,
      dangerGuard: uiPrefs.dangerGuard,
      useWorktree: uiPrefs.useWorktree,
      ...(uiPrefs.safeReadonlyScripts !== undefined
        ? { safeReadonlyScripts: uiPrefs.safeReadonlyScripts }
        : {}),
      ...(reviewPrefs.defaultEngine ? { reviewEngine: reviewPrefs.defaultEngine } : {}),
      reviewSaveByDefault: reviewPrefs.saveByDefault ?? false,
      postCompletionEnabled: postCompletionCfg.showDoneQuickActions,
      session: {
        ...(uiPrefs.mainBinding ? { mainBinding: uiPrefs.mainBinding } : {}),
        mainReasoningEffort: uiPrefs.mainReasoningEffort,
        reasoningEffort: uiPrefs.reasoningEffort,
        defaultSessionStyle: uiPrefs.defaultSessionStyle,
        outputMode: uiPrefs.outputMode,
        language: uiPrefs.language,
        injectWorkspaceContext: uiPrefs.injectWorkspaceContext,
        mainOffloadMaxReadonlySteps: uiPrefs.mainOffloadMaxReadonlySteps,
        mainOffloadMaxElapsedMs: uiPrefs.mainOffloadMaxElapsedMs,
      },
      roles: roleProfiles.roles,
      ...(roleProfiles.scenarioTargets ? { scenarioTargets: roleProfiles.scenarioTargets } : {}),
      ...(roleProfiles.scenarioRoles ? { scenarioRoles: roleProfiles.scenarioRoles } : {}),
      council: roleProfiles.council,
      decision: decisionCfg,
      knowledgeRetrieval: krCfg,
      ...globalDefaultsOverride,
    };

    return resolveEffectiveDomainPolicy(globalDefaults, domain.policy);
  }

  resolveCwd(domain: Domain, explicitCwd?: string): string {
    if (explicitCwd?.trim()) return path.resolve(explicitCwd.trim());
    if (domain.defaultCwd?.trim()) return path.resolve(domain.defaultCwd);
    return process.cwd();
  }
}
