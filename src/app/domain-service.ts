import path from 'node:path';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type { CreateDomainInput, Domain, UpdateDomainInput } from '../domain/types.js';

export class DomainService {
  constructor(private readonly store: SqliteStore) {}

  list(): Domain[] {
    return this.store.listDomains();
  }

  getActive(): Domain {
    return this.store.getActiveDomain();
  }

  resolve(slugOrUndefined?: string): Domain {
    if (!slugOrUndefined) return this.getActive();
    const found = this.store.getDomainBySlug(slugOrUndefined.trim().toLowerCase());
    if (!found) {
      throw new Error(`Domain '${slugOrUndefined}' not found. Run 'orc domain list' to inspect available domains.`);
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

  resolveCwd(domain: Domain, explicitCwd?: string): string {
    if (explicitCwd?.trim()) return path.resolve(explicitCwd.trim());
    if (domain.defaultCwd?.trim()) return path.resolve(domain.defaultCwd);
    return process.cwd();
  }
}
