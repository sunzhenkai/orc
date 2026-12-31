import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getActiveLocale, type Locale } from '../domain/i18n.js';
import { tFor } from '../i18n/index.js';
import {
  inspectInstallation,
  normalizeRepoUrl,
  resolveOrcAppDir,
  type OrcInstallMode,
  type UpdateServiceDeps,
} from './update-service.js';

const execFileAsync = promisify(execFile);

const GIT_LOG_TIMEOUT_MS = 5_000;
const GIT_LOG_LIMIT = 15;
const MAX_EXEC_BUFFER = 2 * 1024 * 1024;

export type OrcReleaseNotesSource = 'changelog' | 'git-log' | 'none';

export interface OrcAboutInfo {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly repositoryUrl?: string;
  readonly license?: string;
  readonly appDir: string;
  readonly installMode: OrcInstallMode;
  readonly commit?: string;
  readonly shortCommit?: string;
  readonly branch?: string;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly releaseNotesSource: OrcReleaseNotesSource;
  readonly releaseNotes: string;
}

export interface AboutServiceDeps extends UpdateServiceDeps {
  readonly changelogPath?: string;
  readonly nodeVersion?: string;
  readonly platform?: string;
}

export interface GetOrcAboutInfoOptions {
  readonly appDir?: string;
  readonly deps?: AboutServiceDeps;
}

interface PackageMetadata {
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly repositoryUrl?: string;
  readonly license?: string;
}

async function readPackageMetadata(appDir: string): Promise<PackageMetadata> {
  try {
    const raw = await fs.readFile(path.join(appDir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      name?: unknown;
      version?: unknown;
      description?: unknown;
      repository?: unknown;
      license?: unknown;
    };

    const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
    const version =
      typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined;
    const description =
      typeof parsed.description === 'string' && parsed.description.trim()
        ? parsed.description.trim()
        : undefined;
    const license =
      typeof parsed.license === 'string' && parsed.license.trim() ? parsed.license.trim() : undefined;

    let rawRepo: string | undefined;
    if (typeof parsed.repository === 'string' && parsed.repository.trim()) {
      rawRepo = parsed.repository.trim();
    } else if (parsed.repository && typeof parsed.repository === 'object') {
      const url = (parsed.repository as { url?: unknown }).url;
      if (typeof url === 'string' && url.trim()) {
        rawRepo = url.trim();
      }
    }
    const repositoryUrl = rawRepo ? normalizeRepoUrl(rawRepo.replace(/^git\+/u, '')) : undefined;

    return {
      ...(name ? { name } : {}),
      ...(version ? { version } : {}),
      ...(description ? { description } : {}),
      ...(repositoryUrl ? { repositoryUrl } : {}),
      ...(license ? { license } : {}),
    };
  } catch {
    return {};
  }
}

async function readReleaseNotes(
  appDir: string,
  installMode: OrcInstallMode,
  deps?: AboutServiceDeps,
): Promise<{ readonly source: OrcReleaseNotesSource; readonly content: string }> {
  const changelogPath = deps?.changelogPath ?? path.join(appDir, 'CHANGELOG.md');
  try {
    const raw = await fs.readFile(changelogPath, 'utf8');
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return { source: 'changelog', content: trimmed };
    }
  } catch {
    // Fall back to git log when CHANGELOG.md is missing or unreadable.
  }

  if (installMode === 'git-checkout' || installMode === 'managed-git') {
    if (deps?.runCommand) {
      const res = await deps.runCommand('git', ['log', '--oneline', '-n', String(GIT_LOG_LIMIT)], {
        cwd: appDir,
        ...(deps.env ? { env: deps.env } : {}),
        timeoutMs: GIT_LOG_TIMEOUT_MS,
      });
      if (res.ok && res.stdout.trim().length > 0) {
        return { source: 'git-log', content: res.stdout.trim() };
      }
    } else {
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['log', '--oneline', '-n', String(GIT_LOG_LIMIT)],
          {
            cwd: appDir,
            env: deps?.env ?? process.env,
            timeout: GIT_LOG_TIMEOUT_MS,
            maxBuffer: MAX_EXEC_BUFFER,
          },
        );
        const trimmed = stdout.trim();
        if (trimmed.length > 0) {
          return { source: 'git-log', content: trimmed };
        }
      } catch {
        // Fall through to 'none'.
      }
    }
  }

  return { source: 'none', content: '' };
}

export async function getOrcAboutInfo(
  options: GetOrcAboutInfoOptions = {},
): Promise<OrcAboutInfo> {
  const env = options.deps?.env ?? process.env;
  const appDir = await resolveOrcAppDir(options.appDir, env);
  const [pkg, install] = await Promise.all([
    readPackageMetadata(appDir),
    inspectInstallation({
      appDir,
      ...(options.deps ? { deps: options.deps } : {}),
    }),
  ]);
  const notes = await readReleaseNotes(appDir, install.mode, options.deps);

  const commit = install.currentCommit;
  const shortCommit = install.currentShortCommit;
  const branch = install.currentBranch;
  const repositoryUrl = pkg.repositoryUrl ?? install.repoUrl;

  return {
    name: pkg.name ?? 'orc',
    version: pkg.version ?? install.currentVersion ?? 'unknown',
    ...(pkg.description ? { description: pkg.description } : {}),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(pkg.license ? { license: pkg.license } : {}),
    appDir: install.appDir,
    installMode: install.mode,
    ...(commit ? { commit } : {}),
    ...(shortCommit ? { shortCommit } : {}),
    ...(branch ? { branch } : {}),
    nodeVersion: options.deps?.nodeVersion ?? process.version,
    platform: options.deps?.platform ?? `${process.platform} ${process.arch}`,
    releaseNotesSource: notes.source,
    releaseNotes: notes.content,
  };
}

export async function formatOrcAboutText(
  locale?: Locale,
  options: GetOrcAboutInfoOptions = {},
): Promise<string> {
  const activeLocale = locale ?? getActiveLocale();
  const info = await getOrcAboutInfo(options);

  const versionDisplay = info.version === 'unknown' ? info.version : `v${info.version}`;
  const headerLines: string[] = [`${info.name} ${versionDisplay}`];
  if (info.description) {
    headerLines.push(info.description);
  }

  const runtimeLines: string[] = [tFor(activeLocale, 'tui.settings.about.sectionVersion')];
  runtimeLines.push(`  version=${info.version}`);
  if (info.shortCommit || info.commit) {
    runtimeLines.push(`  commit=${info.shortCommit ?? info.commit}`);
  }
  if (info.branch) {
    runtimeLines.push(`  branch=${info.branch}`);
  }
  runtimeLines.push(`  installMode=${info.installMode}`);
  runtimeLines.push(`  appDir=${info.appDir}`);
  runtimeLines.push(`  node=${info.nodeVersion}  platform=${info.platform}`);
  if (info.repositoryUrl) {
    runtimeLines.push(`  repository=${info.repositoryUrl}`);
  }

  const releaseHeaderKey =
    info.releaseNotesSource === 'git-log'
      ? 'tui.settings.about.sectionNotesGitLog'
      : 'tui.settings.about.sectionNotes';
  const notesLines: string[] = [tFor(activeLocale, releaseHeaderKey)];
  if (info.releaseNotes.length > 0) {
    for (const line of info.releaseNotes.split(/\r?\n/u)) {
      notesLines.push(line.length > 0 ? `  ${line}` : '');
    }
  } else {
    notesLines.push(`  ${tFor(activeLocale, 'tui.settings.about.noReleaseNotes')}`);
  }

  return `${headerLines.join('\n')}\n\n${runtimeLines.join('\n')}\n\n${notesLines.join('\n')}`;
}
