import type { Domain } from '../domain/types.js';
import type { DomainService } from './domain-service.js';

export type MutationScope =
  | { readonly kind: 'domain'; readonly domain: Domain }
  | { readonly kind: 'global' };

export interface MutationScopeOptions {
  readonly domain?: string | Domain;
  readonly global?: boolean;
  readonly defaultScope?: 'domain' | 'global';
}

/**
 * Resolves the target mutation scope (`domain:<slug>` or `global`) for config writes.
 *
 * Precedence:
 * 1. Rejects combining `global: true` with an explicit `domain`.
 * 2. `global: true` -> `{ kind: 'global' }`.
 * 3. Explicit `domain` (slug or `Domain` object) -> `{ kind: 'domain', domain }`.
 * 4. Otherwise uses `defaultScope ?? 'domain'` (`'domain'` resolves the active domain).
 */
export function resolveMutationScope(
  domains: DomainService,
  opts?: MutationScopeOptions,
): MutationScope {
  const hasExplicitDomain =
    opts?.domain !== undefined &&
    (typeof opts.domain !== 'string' || opts.domain.trim().length > 0);

  if (opts?.global === true && hasExplicitDomain) {
    throw new Error('Cannot combine --global with --domain.');
  }

  if (opts?.global === true) {
    return { kind: 'global' };
  }

  if (hasExplicitDomain && opts?.domain !== undefined) {
    if (typeof opts.domain === 'object' && opts.domain !== null) {
      const fresh = domains.getById(opts.domain.id) ?? domains.resolve(opts.domain.slug);
      return { kind: 'domain', domain: fresh };
    }
    const resolved = domains.resolve(opts.domain);
    return { kind: 'domain', domain: resolved };
  }

  if ((opts?.defaultScope ?? 'domain') === 'domain') {
    return { kind: 'domain', domain: domains.resolve() };
  }

  return { kind: 'global' };
}

export function formatMutationScope(scope: MutationScope): string {
  return scope.kind === 'domain' ? `domain:${scope.domain.slug}` : 'global';
}

export function formatMutationScopeTag(scope: MutationScope): string {
  return `[scope: ${formatMutationScope(scope)}]`;
}
