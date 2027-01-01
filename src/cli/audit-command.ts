import type { OrcApp } from '../app/orc-app.js';
import {
  CONFIG_AUDIT_ACTIONS,
  CONFIG_AUDIT_ENTITY_TYPES,
  CONFIG_AUDIT_SOURCES,
  computeConfigAuditDiff,
  maskSensitiveConfigValue,
  parseConfigAuditJson,
  type ConfigAuditAction,
  type ConfigAuditDiff,
  type ConfigAuditEntityType,
  type ConfigAuditEntry,
  type ConfigAuditFilter,
  type ConfigAuditPruneResult,
  type ConfigAuditRollbackResult,
  type ConfigAuditSource,
} from '../domain/config-audit.js';
import { fmt, renderTable } from './render.js';

const ENTITY_TYPE_SET: ReadonlySet<string> = new Set(CONFIG_AUDIT_ENTITY_TYPES);
const ACTION_SET: ReadonlySet<string> = new Set(CONFIG_AUDIT_ACTIONS);
const SOURCE_SET: ReadonlySet<string> = new Set(CONFIG_AUDIT_SOURCES);

export function parseConfigAuditEntityType(raw: string): ConfigAuditEntityType {
  const normalized = raw.trim().toLowerCase();
  if (!ENTITY_TYPE_SET.has(normalized)) {
    throw new Error(
      `Invalid entity type '${raw}'. Expected one of: ${CONFIG_AUDIT_ENTITY_TYPES.join(', ')}`,
    );
  }
  return normalized as ConfigAuditEntityType;
}

export function parseConfigAuditAction(raw: string): ConfigAuditAction {
  const normalized = raw.trim().toLowerCase();
  if (!ACTION_SET.has(normalized)) {
    throw new Error(
      `Invalid action '${raw}'. Expected one of: ${CONFIG_AUDIT_ACTIONS.join(', ')}`,
    );
  }
  return normalized as ConfigAuditAction;
}

export function parseConfigAuditSource(raw: string): ConfigAuditSource {
  const normalized = raw.trim().toLowerCase();
  if (!SOURCE_SET.has(normalized)) {
    throw new Error(
      `Invalid source '${raw}'. Expected one of: ${CONFIG_AUDIT_SOURCES.join(', ')}`,
    );
  }
  return normalized as ConfigAuditSource;
}

export function formatConfigAuditList(entries: readonly ConfigAuditEntry[]): string {
  if (entries.length === 0) {
    return fmt.dim('(No config audit entries found)');
  }
  return renderTable(
    ['SEQ', 'ID', 'TIME', 'ACTION', 'ENTITY', 'SOURCE', 'BATCH', 'SUMMARY'],
    entries.map((e) => [
      String(e.seq),
      e.id,
      e.createdAt.replace('T', ' ').slice(0, 19),
      e.action,
      `${e.entityType}:${e.entityKey}`,
      e.source,
      e.batchId ?? '-',
      e.summary ?? '-',
    ]),
  );
}

export function buildConfigAuditShowPayload(
  entry: ConfigAuditEntry,
  options: { readonly raw?: boolean } = {},
): Record<string, unknown> {
  const beforeRaw = parseConfigAuditJson(entry.beforeJson);
  const afterRaw = parseConfigAuditJson(entry.afterJson);
  const before = options.raw ? beforeRaw : maskSensitiveConfigValue(beforeRaw);
  const after = options.raw ? afterRaw : maskSensitiveConfigValue(afterRaw);
  return {
    id: entry.id,
    seq: entry.seq,
    createdAt: entry.createdAt,
    entityType: entry.entityType,
    entityKey: entry.entityKey,
    action: entry.action,
    source: entry.source,
    ...(entry.actor !== undefined ? { actor: entry.actor } : {}),
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    ...(entry.batchId !== undefined ? { batchId: entry.batchId } : {}),
    ...(entry.rollbackOfId !== undefined ? { rollbackOfId: entry.rollbackOfId } : {}),
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    raw: Boolean(options.raw),
    before,
    after,
  };
}

export function formatConfigAuditEntry(
  entry: ConfigAuditEntry,
  options: { readonly raw?: boolean } = {},
): string {
  const payload = buildConfigAuditShowPayload(entry, options);
  const lines = [
    `${fmt.bold('Audit Entry')} ${fmt.cyan(entry.id)} (seq #${entry.seq})`,
    `  time:     ${entry.createdAt}`,
    `  entity:   ${entry.entityType}:${entry.entityKey}`,
    `  action:   ${entry.action}`,
    `  source:   ${entry.source}${entry.actor ? ` (${entry.actor})` : ''}`,
    ...(entry.batchId ? [`  batch:    ${entry.batchId}`] : []),
    ...(entry.rollbackOfId ? [`  rollback: ${entry.rollbackOfId}`] : []),
    ...(entry.reason ? [`  reason:   ${entry.reason}`] : []),
    ...(entry.summary ? [`  summary:  ${entry.summary}`] : []),
    `  before:   ${JSON.stringify(payload['before'], null, 2)}`,
    `  after:    ${JSON.stringify(payload['after'], null, 2)}`,
  ];
  return lines.join('\n');
}

export function formatConfigAuditDiff(diff: ConfigAuditDiff): string {
  const header = `${fmt.bold('Audit Diff')} ${fmt.cyan(diff.entry.id)} (${diff.entry.action} ${diff.entry.entityType}:${diff.entry.entityKey})`;
  if (diff.changes.length === 0) {
    return `${header}\n${fmt.dim('  (no field-level differences)')}`;
  }
  const lines = [header];
  for (const ch of diff.changes) {
    if (ch.kind === 'added') {
      lines.push(`  ${fmt.green('+')} ${ch.path}: ${JSON.stringify(ch.after)}`);
    } else if (ch.kind === 'removed') {
      lines.push(`  ${fmt.red('-')} ${ch.path}: ${JSON.stringify(ch.before)}`);
    } else {
      lines.push(
        `  ${fmt.yellow('~')} ${ch.path}: ${JSON.stringify(ch.before)} -> ${JSON.stringify(ch.after)}`,
      );
    }
  }
  return lines.join('\n');
}

export function formatConfigAuditRollbackResult(result: ConfigAuditRollbackResult): string {
  const prefix = result.dryRun ? '[dry-run] ' : '';
  const header = result.dryRun
    ? fmt.yellow(`${prefix}Planned rollback of ${result.items.length} change(s)`)
    : fmt.green(`Rolled back ${result.items.length} change(s)`);
  const lines = [header];
  if (result.batchId) {
    lines.push(`  rollback batch: ${result.batchId}`);
  }
  for (const item of result.items) {
    const driftTag = item.drifted ? ' [drifted]' : '';
    const auditRef = item.rollbackAuditId ? ` -> ${item.rollbackAuditId}` : '';
    lines.push(
      `  - ${item.operation} ${item.entityType}:${item.entityKey} (undo ${item.originalAction} ${item.targetAuditId})${driftTag}${auditRef}`,
    );
  }
  return lines.join('\n');
}

export function formatConfigAuditPruneResult(result: ConfigAuditPruneResult): string {
  return `${fmt.green(`Pruned ${result.deleted} config audit log(s)`)} (${result.remaining} remaining)`;
}

export const AUDIT_DOLLAR_USAGE =
  'Usage: $audit [list [--entity <type>] [--key <key>] [--source <src>] [--batch <id>] [--limit <n>] | show <id> [--raw] | diff <id> | rollback <id> [--batch] [--dry-run] [--force] [--reason <text>] | prune [--keep-days <n>] [--keep-count <n>]]';

function tokenizeDollarArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export interface AuditDollarCommandResult {
  readonly ok: boolean;
  readonly title: string;
  readonly body?: string;
  readonly mutated?: boolean;
}

export function executeAuditDollarCommand(app: OrcApp, rest: string): AuditDollarCommandResult {
  try {
    return executeAuditDollarCommandInner(app, rest);
  } catch (err) {
    return {
      ok: false,
      title: err instanceof Error ? err.message : String(err),
    };
  }
}

function executeAuditDollarCommandInner(app: OrcApp, rest: string): AuditDollarCommandResult {
  const tokens = tokenizeDollarArgs(rest.trim());
  const sub = (tokens[0] ?? 'list').toLowerCase();
  const args = tokens.slice(1);

  if (sub === 'help' || sub === '-h' || sub === '--help') {
    return {
      ok: true,
      title: 'Config Audit ($audit)',
      body: AUDIT_DOLLAR_USAGE,
    };
  }

  if (sub === 'list' || sub === 'ls') {
    let entityType: ConfigAuditEntityType | undefined;
    let entityKey: string | undefined;
    let source: ConfigAuditSource | undefined;
    let batchId: string | undefined;
    let limit = 20;

    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      if ((tok === '--entity' || tok === '-e') && args[i + 1]) {
        entityType = parseConfigAuditEntityType(args[++i]!);
      } else if ((tok === '--key' || tok === '-k') && args[i + 1]) {
        entityKey = args[++i]!;
      } else if ((tok === '--source' || tok === '-s') && args[i + 1]) {
        source = parseConfigAuditSource(args[++i]!);
      } else if ((tok === '--batch' || tok === '-b') && args[i + 1]) {
        batchId = args[++i]!;
      } else if ((tok === '--limit' || tok === '-n') && args[i + 1]) {
        const parsed = Number.parseInt(args[++i]!, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error('Invalid --limit value. Expected a positive integer.');
        }
        limit = parsed;
      }
    }

    const filter: ConfigAuditFilter = {
      ...(entityType !== undefined ? { entityType } : {}),
      ...(entityKey !== undefined ? { entityKey } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(batchId !== undefined ? { batchId } : {}),
      limit,
    };
    const entries = app.configAudit.list(filter);
    return {
      ok: true,
      title: `Config Audit (${entries.length} entries)`,
      body: formatConfigAuditList(entries),
    };
  }

  if (sub === 'show') {
    let id: string | undefined;
    let raw = false;
    for (const tok of args) {
      if (tok === '--raw') {
        raw = true;
      } else if (!tok.startsWith('-') && !id) {
        id = tok;
      }
    }
    if (!id) {
      return { ok: false, title: 'Usage: $audit show <id> [--raw]' };
    }
    const entry = app.configAudit.get(id);
    if (!entry) {
      return { ok: false, title: `Config audit entry '${id}' not found` };
    }
    return {
      ok: true,
      title: `Audit Entry ${entry.id}`,
      body: formatConfigAuditEntry(entry, { raw }),
    };
  }

  if (sub === 'diff') {
    const id = args.find((tok) => !tok.startsWith('-'));
    if (!id) {
      return { ok: false, title: 'Usage: $audit diff <id>' };
    }
    const entry = app.configAudit.get(id);
    if (!entry) {
      return { ok: false, title: `Config audit entry '${id}' not found` };
    }
    const diff = computeConfigAuditDiff(entry);
    return {
      ok: true,
      title: `Audit Diff ${entry.id}`,
      body: formatConfigAuditDiff(diff),
    };
  }

  if (sub === 'rollback') {
    let targetId: string | undefined;
    let batch = false;
    let dryRun = false;
    let force = false;
    let reason: string | undefined;

    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      if (tok === '--batch') {
        batch = true;
      } else if (tok === '--dry-run') {
        dryRun = true;
      } else if (tok === '--force') {
        force = true;
      } else if (tok === '--reason' && args[i + 1]) {
        reason = args[++i]!;
      } else if (!tok.startsWith('-') && !targetId) {
        targetId = tok;
      }
    }

    if (!targetId) {
      return {
        ok: false,
        title: 'Usage: $audit rollback <id> [--batch] [--dry-run] [--force] [--reason <text>]',
      };
    }

    const opts = {
      ...(dryRun ? { dryRun: true } : {}),
      ...(force ? { force: true } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
    const res = batch
      ? app.configAudit.rollbackBatch(targetId, opts)
      : app.configAudit.rollback(targetId, opts);
    return {
      ok: true,
      title: res.dryRun
        ? `Rollback Preview (${res.items.length} item(s))`
        : `Rolled Back ${res.items.length} item(s)`,
      body: formatConfigAuditRollbackResult(res),
      mutated: !res.dryRun,
    };
  }

  if (sub === 'prune') {
    let keepDays: number | undefined;
    let keepCount: number | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      if (tok === '--keep-days') {
        const rawVal = args[++i];
        if (rawVal === undefined || !/^\d+$/u.test(rawVal)) {
          throw new Error(`Invalid --keep-days value '${rawVal ?? ''}'. Expected a non-negative integer.`);
        }
        keepDays = Number.parseInt(rawVal, 10);
      } else if (tok === '--keep-count') {
        const rawVal = args[++i];
        if (rawVal === undefined || !/^\d+$/u.test(rawVal)) {
          throw new Error(`Invalid --keep-count value '${rawVal ?? ''}'. Expected a non-negative integer.`);
        }
        keepCount = Number.parseInt(rawVal, 10);
      }
    }
    if (keepDays === undefined && keepCount === undefined) {
      return {
        ok: false,
        title: 'Usage: $audit prune [--keep-days <n>] [--keep-count <n>]',
      };
    }
    const res = app.configAudit.prune({
      ...(keepDays !== undefined ? { keepDays } : {}),
      ...(keepCount !== undefined ? { keepCount } : {}),
    });
    return {
      ok: true,
      title: `Pruned ${res.deleted} audit log(s)`,
      body: formatConfigAuditPruneResult(res),
    };
  }

  return {
    ok: false,
    title: `Unknown $audit subcommand '${sub}'`,
    body: AUDIT_DOLLAR_USAGE,
  };
}
