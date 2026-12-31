import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SyncStoreConfig, SyncStoreOptions } from './types.js';

const SENSITIVE_QUERY_PARAM_PATTERN = /(?:password|passwd|pwd|secret|token|api[_-]?key)/iu;

export function resolveSyncServerDbPath(
  options: Pick<SyncStoreOptions, 'dbPath' | 'dataDir'> = {},
): string {
  if (options.dbPath) {
    return options.dbPath === ':memory:' ? ':memory:' : path.resolve(options.dbPath);
  }
  const baseDir = options.dataDir
    ? path.resolve(options.dataDir)
    : path.join(os.homedir(), '.orc-server');
  return path.join(baseDir, 'orc-sync.db');
}

function stripQueryAndHash(raw: string): string {
  const queryIdx = raw.indexOf('?');
  const hashIdx = raw.indexOf('#');
  let end = raw.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return raw.slice(0, end);
}

function parseSqliteUrlToPath(rawUrl: string): string {
  if (rawUrl === ':memory:') {
    return ':memory:';
  }

  const lower = rawUrl.toLowerCase();

  if (lower.startsWith('file:')) {
    const rest = stripQueryAndHash(rawUrl.slice('file:'.length));
    if (rest === ':memory:') {
      return ':memory:';
    }
    if (lower.startsWith('file://')) {
      return path.resolve(fileURLToPath(rawUrl));
    }
    if (!rest) {
      throw new Error(`Invalid SQLite file URL '${redactDbUrl(rawUrl)}'. Path is empty.`);
    }
    return path.resolve(decodeURIComponent(rest));
  }

  if (lower.startsWith('sqlite://')) {
    const rest = stripQueryAndHash(rawUrl.slice('sqlite://'.length));
    if (rest === ':memory:') {
      return ':memory:';
    }
    if (!rest) {
      throw new Error(`Invalid SQLite URL '${redactDbUrl(rawUrl)}'. Path is empty.`);
    }
    return path.resolve(decodeURIComponent(rest));
  }

  if (lower.startsWith('sqlite:')) {
    const rest = stripQueryAndHash(rawUrl.slice('sqlite:'.length));
    if (rest === ':memory:') {
      return ':memory:';
    }
    if (!rest) {
      throw new Error(`Invalid SQLite URL '${redactDbUrl(rawUrl)}'. Path is empty.`);
    }
    return path.resolve(decodeURIComponent(rest));
  }

  throw new Error(`Unsupported SQLite URL '${redactDbUrl(rawUrl)}'.`);
}

function redactFallbackUrl(raw: string): string {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) return raw;
  const afterScheme = schemeEnd + 3;
  const queryIdx = raw.indexOf('?', afterScheme);
  const hashIdx = raw.indexOf('#', afterScheme);
  let tailStart = raw.length;
  if (queryIdx !== -1 && queryIdx < tailStart) tailStart = queryIdx;
  if (hashIdx !== -1 && hashIdx < tailStart) tailStart = hashIdx;
  const authorityAndPath = raw.slice(afterScheme, tailStart);
  const atIdx = authorityAndPath.lastIndexOf('@');
  const tail = raw
    .slice(tailStart)
    .replace(
      /([?&](?:password|passwd|pwd|secret|token|api[_-]?key)=)[^&#]*/giu,
      '$1***',
    );
  if (atIdx === -1) {
    return `${raw.slice(0, tailStart)}${tail}`;
  }
  return `${raw.slice(0, afterScheme)}***@${authorityAndPath.slice(atIdx + 1)}${tail}`;
}

/**
 * Redacts embedded credentials and sensitive query parameters from database URLs
 * so secrets are never exposed in logs or CLI `--json` output.
 */
export function redactDbUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === ':memory:') {
    return trimmed;
  }

  const preserveUnchangedIfClean =
    trimmed.toLowerCase().startsWith('sqlite:') || trimmed.toLowerCase().startsWith('file:');

  try {
    const parsed = new URL(trimmed);
    let mutated = false;
    if (parsed.username) {
      parsed.username = '***';
      mutated = true;
    }
    if (parsed.password) {
      parsed.password = '***';
      mutated = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_PATTERN.test(key)) {
        parsed.searchParams.set(key, '***');
        mutated = true;
      }
    }
    return preserveUnchangedIfClean && !mutated ? trimmed : parsed.toString();
  } catch {
    return redactFallbackUrl(trimmed);
  }
}

/**
 * Resolves sync server storage configuration from `dbUrl` (if provided) or
 * falls back to `dbPath` / `dataDir` SQLite storage.
 */
export function parseSyncStoreConfig(options: SyncStoreOptions = {}): SyncStoreConfig {
  const rawDbUrl = options.dbUrl?.trim();
  if (rawDbUrl) {
    const lower = rawDbUrl.toLowerCase();

    if (
      rawDbUrl === ':memory:' ||
      lower.startsWith('sqlite://') ||
      lower.startsWith('sqlite:') ||
      lower.startsWith('file:')
    ) {
      const dbPath = parseSqliteUrlToPath(rawDbUrl);
      return {
        driver: 'sqlite',
        dbPath,
        targetDisplay: dbPath,
      };
    }

    if (lower.startsWith('postgres://') || lower.startsWith('postgresql://')) {
      let parsed: URL;
      try {
        parsed = new URL(rawDbUrl);
      } catch {
        throw new Error(
          `Invalid PostgreSQL URL '${redactDbUrl(rawDbUrl)}'. Expected postgres://user:pass@host:5432/dbname.`,
        );
      }
      if (!parsed.hostname) {
        throw new Error(
          `Invalid PostgreSQL URL '${redactDbUrl(rawDbUrl)}'. Hostname is required.`,
        );
      }
      return {
        driver: 'postgres',
        url: rawDbUrl,
        targetDisplay: redactDbUrl(rawDbUrl),
      };
    }

    if (lower.startsWith('mysql://')) {
      let parsed: URL;
      try {
        parsed = new URL(rawDbUrl);
      } catch {
        throw new Error(
          `Invalid MySQL URL '${redactDbUrl(rawDbUrl)}'. Expected mysql://user:pass@host:3306/dbname.`,
        );
      }
      if (!parsed.hostname) {
        throw new Error(
          `Invalid MySQL URL '${redactDbUrl(rawDbUrl)}'. Hostname is required.`,
        );
      }
      return {
        driver: 'mysql',
        url: rawDbUrl,
        targetDisplay: redactDbUrl(rawDbUrl),
      };
    }

    throw new Error(
      `Unsupported database URL scheme in '${redactDbUrl(rawDbUrl)}'. Supported: sqlite://, file:, :memory:, postgres://, postgresql://, mysql://.`,
    );
  }

  const dbPath = resolveSyncServerDbPath({
    ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
  });
  return {
    driver: 'sqlite',
    dbPath,
    targetDisplay: dbPath,
  };
}
