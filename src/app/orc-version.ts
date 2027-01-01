import { execFileSync } from 'node:child_process';
import { readPackageVersionSync, resolveOrcAppDirSync } from './update-service.js';

const GIT_COMMIT_TIMEOUT_MS = 1_500;

export interface OrcRuntimeVersion {
  readonly version?: string;
  readonly commit?: string;
}

export interface SessionOrcVersionFields {
  readonly orcVersion?: string;
  readonly orcCommit?: string;
  readonly lastOrcVersion?: string;
  readonly lastOrcCommit?: string;
}

let cachedRuntimeVersion: OrcRuntimeVersion | undefined;
let testOverrideRuntimeVersion: OrcRuntimeVersion | null | undefined;

function normalizeNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readGitShortCommitSync(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const stdout = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: GIT_COMMIT_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return normalizeNonEmpty(stdout);
  } catch {
    return undefined;
  }
}

export function resolveOrcRuntimeVersion(options?: {
  readonly appDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fromModuleUrl?: string;
  readonly gitCommitResolver?: (cwd: string) => string | undefined;
}): OrcRuntimeVersion {
  const env = options?.env ?? process.env;
  const appDir = resolveOrcAppDirSync(
    options?.appDir,
    env,
    options?.fromModuleUrl ?? import.meta.url,
  );
  const version = normalizeNonEmpty(readPackageVersionSync(appDir));
  const commit = normalizeNonEmpty(
    options?.gitCommitResolver
      ? options.gitCommitResolver(appDir)
      : readGitShortCommitSync(appDir, env),
  );
  return {
    ...(version !== undefined ? { version } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
}

/**
 * Returns the cached process-level orc runtime version (`package.json` version + git short HEAD).
 * Resolved once per process to avoid spawning git subprocesses on every session creation.
 */
export function getOrcRuntimeVersion(): OrcRuntimeVersion {
  if (testOverrideRuntimeVersion !== undefined && testOverrideRuntimeVersion !== null) {
    return testOverrideRuntimeVersion;
  }
  if (!cachedRuntimeVersion) {
    cachedRuntimeVersion = resolveOrcRuntimeVersion();
  }
  return cachedRuntimeVersion;
}

export function setOrcRuntimeVersionOverrideForTests(
  override: OrcRuntimeVersion | null | undefined,
): void {
  if (override === null || override === undefined) {
    testOverrideRuntimeVersion = undefined;
    return;
  }
  const version = normalizeNonEmpty(override.version);
  const commit = normalizeNonEmpty(override.commit);
  testOverrideRuntimeVersion = {
    ...(version !== undefined ? { version } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
}

export function resetOrcRuntimeVersionCacheForTests(): void {
  cachedRuntimeVersion = undefined;
  testOverrideRuntimeVersion = undefined;
}

export function formatOrcVersionLabel(version?: string, commit?: string): string | undefined {
  const cleanVersion = normalizeNonEmpty(version);
  const cleanCommit = normalizeNonEmpty(commit);
  const versionLabel = cleanVersion
    ? cleanVersion.startsWith('v')
      ? cleanVersion
      : `v${cleanVersion}`
    : undefined;
  if (versionLabel && cleanCommit) {
    return `${versionLabel} (${cleanCommit})`;
  }
  return versionLabel ?? cleanCommit;
}

export function formatSessionOrcVersionSummary(
  fields: SessionOrcVersionFields,
): string | undefined {
  const createdLabel = formatOrcVersionLabel(fields.orcVersion, fields.orcCommit);
  const lastLabel = formatOrcVersionLabel(fields.lastOrcVersion, fields.lastOrcCommit);
  if (!createdLabel && !lastLabel) return undefined;
  if (createdLabel && lastLabel && createdLabel !== lastLabel) {
    return `${createdLabel} -> ${lastLabel}`;
  }
  return createdLabel ?? lastLabel;
}
