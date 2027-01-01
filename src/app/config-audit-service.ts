import crypto from 'node:crypto';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  areCanonicalJsonEqual,
  buildConfigAuditSummary,
  canonicalAuditJsonStringify,
  computeConfigAuditDiff,
  ConfigAuditConflictError,
  getConfigAuditContext,
  type ConfigAuditDiff,
  type ConfigAuditEntityType,
  type ConfigAuditEntry,
  type ConfigAuditFilter,
  type ConfigAuditPruneOptions,
  type ConfigAuditPruneResult,
  type ConfigAuditRollbackItem,
  type ConfigAuditRollbackOptions,
  type ConfigAuditRollbackResult,
} from '../domain/config-audit.js';

interface EntitySnapshotState {
  readonly exists: boolean;
  readonly value: unknown;
}

interface DetectedDomainRenameGroup {
  readonly oldSlug: string;
  readonly newSlug: string;
  readonly createDomainEntry: ConfigAuditEntry;
  readonly deleteDomainEntry: ConfigAuditEntry;
  readonly createOverrideEntry?: ConfigAuditEntry;
  readonly deleteOverrideEntry?: ConfigAuditEntry;
  readonly memberIds: ReadonlySet<string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSnapshotState(raw: string | null): EntitySnapshotState {
  if (raw === null) {
    return { exists: false, value: null };
  }
  return { exists: true, value: JSON.parse(raw) as unknown };
}

function stripSyncConfigCursor(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const { lastSeq: _s, lastSyncAt: _t, ...rest } = value;
  return rest;
}

function statesEqualForEntity(
  entityType: ConfigAuditEntityType,
  entityKey: string,
  a: EntitySnapshotState,
  b: EntitySnapshotState,
): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  if (entityType === 'setting' && entityKey === 'sync_config') {
    return areCanonicalJsonEqual(stripSyncConfigCursor(a.value), stripSyncConfigCursor(b.value));
  }
  return areCanonicalJsonEqual(a.value, b.value);
}

function preserveSyncConfigCursor(
  entityType: ConfigAuditEntityType,
  entityKey: string,
  current: EntitySnapshotState,
  target: EntitySnapshotState,
): EntitySnapshotState {
  if (
    entityType !== 'setting' ||
    entityKey !== 'sync_config' ||
    !current.exists ||
    !target.exists ||
    !isPlainObject(current.value) ||
    !isPlainObject(target.value)
  ) {
    return target;
  }
  const merged: Record<string, unknown> = { ...target.value };
  if ('lastSeq' in current.value) {
    merged['lastSeq'] = current.value['lastSeq'];
  }
  if ('lastSyncAt' in current.value) {
    merged['lastSyncAt'] = current.value['lastSyncAt'];
  }
  return { exists: true, value: merged };
}

function detectDomainRenameGroups(
  entries: readonly ConfigAuditEntry[],
): ReadonlyMap<string, DetectedDomainRenameGroup> {
  const byTriggerId = new Map<string, DetectedDomainRenameGroup>();
  const usedIds = new Set<string>();

  for (const createDom of entries) {
    if (
      usedIds.has(createDom.id) ||
      createDom.entityType !== 'domain' ||
      createDom.action !== 'create' ||
      createDom.beforeJson !== null ||
      createDom.afterJson === null
    ) {
      continue;
    }
    const createdSnap = parseSnapshotState(createDom.afterJson).value;
    if (!isPlainObject(createdSnap) || typeof createdSnap['id'] !== 'string') {
      continue;
    }
    const domainId = createdSnap['id'];
    const deleteDom = entries.find((candidate) => {
      if (
        usedIds.has(candidate.id) ||
        candidate.id === createDom.id ||
        candidate.entityType !== 'domain' ||
        candidate.action !== 'delete' ||
        candidate.entityKey === createDom.entityKey ||
        candidate.beforeJson === null ||
        candidate.afterJson !== null
      ) {
        return false;
      }
      const deletedSnap = parseSnapshotState(candidate.beforeJson).value;
      return isPlainObject(deletedSnap) && deletedSnap['id'] === domainId;
    });
    if (!deleteDom) continue;

    const oldSlug = deleteDom.entityKey;
    const newSlug = createDom.entityKey;
    const createOv = entries.find(
      (e) =>
        !usedIds.has(e.id) &&
        e.entityType === 'local_domain_override' &&
        e.entityKey === newSlug &&
        e.action === 'create' &&
        e.beforeJson === null &&
        e.afterJson !== null,
    );
    const deleteOv = entries.find(
      (e) =>
        !usedIds.has(e.id) &&
        e.entityType === 'local_domain_override' &&
        e.entityKey === oldSlug &&
        e.action === 'delete' &&
        e.beforeJson !== null &&
        e.afterJson === null,
    );

    const memberIds = new Set<string>([
      createDom.id,
      deleteDom.id,
      ...(createOv ? [createOv.id] : []),
      ...(deleteOv ? [deleteOv.id] : []),
    ]);
    for (const id of memberIds) {
      usedIds.add(id);
    }

    const firstMember = entries.find((e) => memberIds.has(e.id))!;
    byTriggerId.set(firstMember.id, {
      oldSlug,
      newSlug,
      createDomainEntry: createDom,
      deleteDomainEntry: deleteDom,
      ...(createOv ? { createOverrideEntry: createOv } : {}),
      ...(deleteOv ? { deleteOverrideEntry: deleteOv } : {}),
      memberIds,
    });
  }

  return byTriggerId;
}

export interface ConfigAuditServiceOptions {
  readonly onMutated?: (items: readonly ConfigAuditRollbackItem[]) => void;
}

export class ConfigAuditService {
  private readonly onMutated?: (items: readonly ConfigAuditRollbackItem[]) => void;

  constructor(
    private readonly store: SqliteStore,
    options: ConfigAuditServiceOptions = {},
  ) {
    if (options.onMutated) {
      this.onMutated = options.onMutated;
    }
  }

  list(filter: ConfigAuditFilter = {}): ConfigAuditEntry[] {
    return this.store.listConfigAuditLogs(filter);
  }

  get(id: string): ConfigAuditEntry | undefined {
    return this.store.getConfigAuditLog(id);
  }

  diff(id: string): ConfigAuditDiff | undefined {
    const entry = this.store.getConfigAuditLog(id);
    if (!entry) return undefined;
    return computeConfigAuditDiff(entry);
  }

  rollback(
    auditId: string,
    options: ConfigAuditRollbackOptions = {},
  ): ConfigAuditRollbackResult {
    const entry = this.store.getConfigAuditLog(auditId);
    if (!entry) {
      throw new Error(`Config audit entry '${auditId}' not found`);
    }
    return this.executeRollbackEntries([entry], options);
  }

  rollbackBatch(
    batchId: string,
    options: ConfigAuditRollbackOptions = {},
  ): ConfigAuditRollbackResult {
    const entries = this.store.listConfigAuditLogsByBatch(batchId);
    if (entries.length === 0) {
      throw new Error(`Config audit batch '${batchId}' not found`);
    }
    const rollbackBatchId = `rb_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    return this.executeRollbackEntries(entries, options, rollbackBatchId);
  }

  prune(options: ConfigAuditPruneOptions = {}): ConfigAuditPruneResult {
    return this.store.pruneConfigAuditLogs(options);
  }

  private executeRollbackEntries(
    entries: readonly ConfigAuditEntry[],
    options: ConfigAuditRollbackOptions,
    rollbackBatchId?: string,
  ): ConfigAuditRollbackResult {
    const dryRun = Boolean(options.dryRun);
    const force = Boolean(options.force);
    const ctx = getConfigAuditContext();
    const actor = options.actor ?? ctx?.actor;
    const reason = options.reason ?? ctx?.reason;
    const renameGroups = detectDomainRenameGroups(entries);
    const handledIds = new Set<string>();

    if (dryRun) {
      const simulated = new Map<string, EntitySnapshotState>();
      const items: ConfigAuditRollbackItem[] = [];

      const readSimulated = (
        entityType: ConfigAuditEntityType,
        entityKey: string,
      ): EntitySnapshotState => {
        const cacheKey = `${entityType}:${entityKey}`;
        return (
          simulated.get(cacheKey) ?? this.store.getConfigEntitySnapshot(entityType, entityKey)
        );
      };

      for (const entry of entries) {
        if (handledIds.has(entry.id)) continue;

        const renameGroup = renameGroups.get(entry.id);
        if (renameGroup) {
          for (const id of renameGroup.memberIds) handledIds.add(id);
          const groupEntries: ConfigAuditEntry[] = [
            renameGroup.createDomainEntry,
            renameGroup.deleteDomainEntry,
            ...(renameGroup.createOverrideEntry ? [renameGroup.createOverrideEntry] : []),
            ...(renameGroup.deleteOverrideEntry ? [renameGroup.deleteOverrideEntry] : []),
          ];
          for (const ge of groupEntries) {
            const current = readSimulated(ge.entityType, ge.entityKey);
            const expectedAfter = parseSnapshotState(ge.afterJson);
            const targetBefore = parseSnapshotState(ge.beforeJson);
            const drifted = !statesEqualForEntity(
              ge.entityType,
              ge.entityKey,
              current,
              expectedAfter,
            );
            if (drifted && !force) {
              throw new ConfigAuditConflictError({
                auditId: ge.id,
                entityType: ge.entityType,
                entityKey: ge.entityKey,
              });
            }
            const operation: ConfigAuditRollbackItem['operation'] = !targetBefore.exists
              ? 'delete'
              : !current.exists
                ? 'recreate'
                : 'restore';
            simulated.set(`${ge.entityType}:${ge.entityKey}`, targetBefore);
            items.push({
              targetAuditId: ge.id,
              entityType: ge.entityType,
              entityKey: ge.entityKey,
              originalAction: ge.action,
              operation,
              drifted,
            });
          }
          continue;
        }

        const cacheKey = `${entry.entityType}:${entry.entityKey}`;
        const current = readSimulated(entry.entityType, entry.entityKey);
        const expectedAfter = parseSnapshotState(entry.afterJson);
        const targetBefore = preserveSyncConfigCursor(
          entry.entityType,
          entry.entityKey,
          current,
          parseSnapshotState(entry.beforeJson),
        );

        const drifted = !statesEqualForEntity(
          entry.entityType,
          entry.entityKey,
          current,
          expectedAfter,
        );
        if (drifted && !force) {
          throw new ConfigAuditConflictError({
            auditId: entry.id,
            entityType: entry.entityType,
            entityKey: entry.entityKey,
          });
        }

        const operation: ConfigAuditRollbackItem['operation'] = !targetBefore.exists
          ? 'delete'
          : !current.exists
            ? 'recreate'
            : 'restore';

        simulated.set(cacheKey, targetBefore);
        items.push({
          targetAuditId: entry.id,
          entityType: entry.entityType,
          entityKey: entry.entityKey,
          originalAction: entry.action,
          operation,
          drifted,
        });
      }

      return {
        dryRun: true,
        forced: force,
        ...(rollbackBatchId !== undefined ? { batchId: rollbackBatchId } : {}),
        items,
        auditEntries: [],
      };
    }

    const result = this.store.runInWriteTransaction(() => {
      const items: ConfigAuditRollbackItem[] = [];
      const auditEntries: ConfigAuditEntry[] = [];

      const recordRollbackAudit = (
        targetEntry: ConfigAuditEntry,
        beforeState: EntitySnapshotState,
        afterState: EntitySnapshotState,
        operation: ConfigAuditRollbackItem['operation'],
        drifted: boolean,
      ): void => {
        const auditEntry = this.store.insertConfigAuditLog({
          entityType: targetEntry.entityType,
          entityKey: targetEntry.entityKey,
          action: 'rollback',
          beforeJson: beforeState.exists ? canonicalAuditJsonStringify(beforeState.value) : null,
          afterJson: afterState.exists ? canonicalAuditJsonStringify(afterState.value) : null,
          source: 'rollback',
          ...(actor !== undefined ? { actor } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(rollbackBatchId !== undefined ? { batchId: rollbackBatchId } : {}),
          rollbackOfId: targetEntry.id,
          summary: buildConfigAuditSummary({
            entityType: targetEntry.entityType,
            entityKey: targetEntry.entityKey,
            action: 'rollback',
            before: beforeState.exists ? beforeState.value : null,
            after: afterState.exists ? afterState.value : null,
            rollbackOfId: targetEntry.id,
          }),
        });
        auditEntries.push(auditEntry);
        items.push({
          targetAuditId: targetEntry.id,
          entityType: targetEntry.entityType,
          entityKey: targetEntry.entityKey,
          originalAction: targetEntry.action,
          operation,
          drifted,
          rollbackAuditId: auditEntry.id,
        });
      };

      for (const entry of entries) {
        if (handledIds.has(entry.id)) continue;

        const renameGroup = renameGroups.get(entry.id);
        if (renameGroup) {
          for (const id of renameGroup.memberIds) handledIds.add(id);

          const curNewDom = this.store.getConfigEntitySnapshot('domain', renameGroup.newSlug);
          const curOldDom = this.store.getConfigEntitySnapshot('domain', renameGroup.oldSlug);
          const expNewDom = parseSnapshotState(renameGroup.createDomainEntry.afterJson);
          const expOldDom = parseSnapshotState(renameGroup.deleteDomainEntry.afterJson);
          const targetOldDom = parseSnapshotState(renameGroup.deleteDomainEntry.beforeJson);

          const driftedNewDom = !statesEqualForEntity('domain', renameGroup.newSlug, curNewDom, expNewDom);
          if (driftedNewDom && !force) {
            throw new ConfigAuditConflictError({
              auditId: renameGroup.createDomainEntry.id,
              entityType: 'domain',
              entityKey: renameGroup.newSlug,
            });
          }
          const driftedOldDom = !statesEqualForEntity('domain', renameGroup.oldSlug, curOldDom, expOldDom);
          if (driftedOldDom && !force) {
            throw new ConfigAuditConflictError({
              auditId: renameGroup.deleteDomainEntry.id,
              entityType: 'domain',
              entityKey: renameGroup.oldSlug,
            });
          }

          let curNewOv: EntitySnapshotState | undefined;
          let curOldOv: EntitySnapshotState | undefined;
          let driftedNewOv = false;
          let driftedOldOv = false;
          let targetOldOv: Record<string, unknown> | null = null;

          if (renameGroup.createOverrideEntry) {
            curNewOv = this.store.getConfigEntitySnapshot('local_domain_override', renameGroup.newSlug);
            const expNewOv = parseSnapshotState(renameGroup.createOverrideEntry.afterJson);
            driftedNewOv = !statesEqualForEntity(
              'local_domain_override',
              renameGroup.newSlug,
              curNewOv,
              expNewOv,
            );
            if (driftedNewOv && !force) {
              throw new ConfigAuditConflictError({
                auditId: renameGroup.createOverrideEntry.id,
                entityType: 'local_domain_override',
                entityKey: renameGroup.newSlug,
              });
            }
          }
          if (renameGroup.deleteOverrideEntry) {
            curOldOv = this.store.getConfigEntitySnapshot('local_domain_override', renameGroup.oldSlug);
            const expOldOv = parseSnapshotState(renameGroup.deleteOverrideEntry.afterJson);
            driftedOldOv = !statesEqualForEntity(
              'local_domain_override',
              renameGroup.oldSlug,
              curOldOv,
              expOldOv,
            );
            if (driftedOldOv && !force) {
              throw new ConfigAuditConflictError({
                auditId: renameGroup.deleteOverrideEntry.id,
                entityType: 'local_domain_override',
                entityKey: renameGroup.oldSlug,
              });
            }
            const parsedOv = parseSnapshotState(renameGroup.deleteOverrideEntry.beforeJson);
            targetOldOv = parsedOv.exists && isPlainObject(parsedOv.value) ? parsedOv.value : null;
          }

          this.store.rollbackDomainRenameInPlace({
            oldSlug: renameGroup.oldSlug,
            newSlug: renameGroup.newSlug,
            targetDomain: targetOldDom.value as Record<string, unknown>,
            targetOverride: targetOldOv,
          });

          const afterNewDom = this.store.getConfigEntitySnapshot('domain', renameGroup.newSlug);
          const afterOldDom = this.store.getConfigEntitySnapshot('domain', renameGroup.oldSlug);
          recordRollbackAudit(
            renameGroup.createDomainEntry,
            curNewDom,
            afterNewDom,
            'delete',
            driftedNewDom,
          );
          recordRollbackAudit(
            renameGroup.deleteDomainEntry,
            curOldDom,
            afterOldDom,
            'recreate',
            driftedOldDom,
          );

          if (renameGroup.createOverrideEntry && curNewOv) {
            const afterNewOv = this.store.getConfigEntitySnapshot(
              'local_domain_override',
              renameGroup.newSlug,
            );
            recordRollbackAudit(
              renameGroup.createOverrideEntry,
              curNewOv,
              afterNewOv,
              'delete',
              driftedNewOv,
            );
          }
          if (renameGroup.deleteOverrideEntry && curOldOv) {
            const afterOldOv = this.store.getConfigEntitySnapshot(
              'local_domain_override',
              renameGroup.oldSlug,
            );
            recordRollbackAudit(
              renameGroup.deleteOverrideEntry,
              curOldOv,
              afterOldOv,
              'recreate',
              driftedOldOv,
            );
          }
          continue;
        }

        const current = this.store.getConfigEntitySnapshot(entry.entityType, entry.entityKey);
        const expectedAfter = parseSnapshotState(entry.afterJson);
        const targetBefore = preserveSyncConfigCursor(
          entry.entityType,
          entry.entityKey,
          current,
          parseSnapshotState(entry.beforeJson),
        );

        const drifted = !statesEqualForEntity(
          entry.entityType,
          entry.entityKey,
          current,
          expectedAfter,
        );
        if (drifted && !force) {
          throw new ConfigAuditConflictError({
            auditId: entry.id,
            entityType: entry.entityType,
            entityKey: entry.entityKey,
          });
        }

        const operation: ConfigAuditRollbackItem['operation'] = !targetBefore.exists
          ? 'delete'
          : !current.exists
            ? 'recreate'
            : 'restore';

        this.store.applyConfigEntityRollbackState(entry.entityType, entry.entityKey, targetBefore);
        const actualAfter = this.store.getConfigEntitySnapshot(entry.entityType, entry.entityKey);
        recordRollbackAudit(entry, current, actualAfter, operation, drifted);
      }

      return {
        dryRun: false,
        forced: force,
        ...(rollbackBatchId !== undefined ? { batchId: rollbackBatchId } : {}),
        items,
        auditEntries,
      };
    });
    if (result.items.length > 0) {
      try {
        this.onMutated?.(result.items);
      } catch {
        // Non-fatal post-rollback cache invalidation
      }
    }
    return result;
  }
}
