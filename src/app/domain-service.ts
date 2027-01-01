import path from 'node:path';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { listPromptOverrideMapEntries } from '../domain/prompt-overrides.js';
import { normalizeReviewPreferences } from '../domain/review.js';
import {
  formatBinding,
  formatDomainPolicySummary,
  mergeDomainPolicy,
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
  type UpdateDomainInput,
} from '../domain/types.js';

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
    `  review: requiredBeforeDelivery=${effective.review.requiredBeforeDelivery ? 'yes' : 'no'} · engine=${effective.review.engine ?? 'builtin (default)'} · saveByDefault=${effective.review.saveByDefault ? 'on' : 'off'}`,
    `  postCompletion: enabled=${effective.postCompletion.enabled ? 'on' : 'off'} · requireTrackerUpdate=${effective.postCompletion.requireTrackerUpdate ? 'yes' : 'no'}`,
    ...(effective.guidelines ? [`  guidelines: ${effective.guidelines}`] : []),
  );
  return lines;
}

const REVIEW_PREFERENCES_KEY = 'review_preferences';
const POST_COMPLETION_CONFIG_KEY = 'post_completion_config';

export class DomainService {
  constructor(private readonly store: SqliteStore) {}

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
    return this.store.setActiveDomain(slug.trim().toLowerCase());
  }

  create(input: CreateDomainInput): Domain {
    return this.store.createDomain({
      ...input,
      ...(input.defaultCwd ? { defaultCwd: path.resolve(input.defaultCwd) } : {}),
    });
  }

  update(slug: string, patch: UpdateDomainInput): Domain {
    return this.store.updateDomain(slug.trim().toLowerCase(), {
      ...patch,
      ...(typeof patch.defaultCwd === 'string'
        ? { defaultCwd: path.resolve(patch.defaultCwd) }
        : {}),
    });
  }

  delete(slug: string, options?: DeleteDomainOptions): DeleteDomainResult {
    return this.store.deleteDomain(slug.trim().toLowerCase(), options);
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
    return this.store.updateDomain(slug.trim().toLowerCase(), { policy: validated });
  }

  updatePolicy(slug: string, patch: DomainPolicyPatch | null): Domain {
    const existing = this.resolve(slug);
    const merged = mergeDomainPolicy(existing.policy, patch);
    return this.store.updateDomain(existing.slug, { policy: merged ?? null });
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

    const globalDefaults: GlobalDomainPolicyDefaults = {
      deliveryMode: uiPrefs.deliveryMode,
      permissionMode: uiPrefs.permissionMode,
      dangerGuard: uiPrefs.dangerGuard,
      useWorktree: uiPrefs.useWorktree,
      ...(reviewPrefs.defaultEngine ? { reviewEngine: reviewPrefs.defaultEngine } : {}),
      reviewSaveByDefault: reviewPrefs.saveByDefault ?? false,
      postCompletionEnabled: postCompletionCfg.showDoneQuickActions,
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
