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

function parseSnapshotState(raw: string | null): EntitySnapshotState {
  if (raw === null) {
    return { exists: false, value: null };
  }
  return { exists: true, value: JSON.parse(raw) as unknown };
}

function statesEqual(a: EntitySnapshotState, b: EntitySnapshotState): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  return areCanonicalJsonEqual(a.value, b.value);
}

export class ConfigAuditService {
  constructor(private readonly store: SqliteStore) {}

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

    if (dryRun) {
      const simulated = new Map<string, EntitySnapshotState>();
      const items: ConfigAuditRollbackItem[] = [];

      for (const entry of entries) {
        const cacheKey = `${entry.entityType}:${entry.entityKey}`;
        const current =
          simulated.get(cacheKey) ??
          this.store.getConfigEntitySnapshot(entry.entityType, entry.entityKey);
        const expectedAfter = parseSnapshotState(entry.afterJson);
        const targetBefore = parseSnapshotState(entry.beforeJson);

        const drifted = !statesEqual(current, expectedAfter);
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

    return this.store.runInWriteTransaction(() => {
      const items: ConfigAuditRollbackItem[] = [];
      const auditEntries: ConfigAuditEntry[] = [];

      for (const entry of entries) {
        const current = this.store.getConfigEntitySnapshot(entry.entityType, entry.entityKey);
        const expectedAfter = parseSnapshotState(entry.afterJson);
        const targetBefore = parseSnapshotState(entry.beforeJson);

        const drifted = !statesEqual(current, expectedAfter);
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

        const auditEntry = this.store.insertConfigAuditLog({
          entityType: entry.entityType,
          entityKey: entry.entityKey,
          action: 'rollback',
          beforeJson: current.exists ? canonicalAuditJsonStringify(current.value) : null,
          afterJson: targetBefore.exists ? canonicalAuditJsonStringify(targetBefore.value) : null,
          source: 'rollback',
          ...(actor !== undefined ? { actor } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(rollbackBatchId !== undefined ? { batchId: rollbackBatchId } : {}),
          rollbackOfId: entry.id,
          summary: buildConfigAuditSummary({
            entityType: entry.entityType,
            entityKey: entry.entityKey,
            action: 'rollback',
            before: current.exists ? current.value : null,
            after: targetBefore.exists ? targetBefore.value : null,
            rollbackOfId: entry.id,
          }),
        });

        auditEntries.push(auditEntry);
        items.push({
          targetAuditId: entry.id,
          entityType: entry.entityType,
          entityKey: entry.entityKey,
          originalAction: entry.action,
          operation,
          drifted,
          rollbackAuditId: auditEntry.id,
        });
      }

      return {
        dryRun: false,
        forced: force,
        ...(rollbackBatchId !== undefined ? { batchId: rollbackBatchId } : {}),
        items,
        auditEntries,
      };
    });
  }
}
