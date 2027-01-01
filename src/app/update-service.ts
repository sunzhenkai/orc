import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_ORC_REPO = 'sunzhenkai/orc';
export const DEFAULT_ORC_REPO_URL = `https://github.com/${DEFAULT_ORC_REPO}.git`;
export const DEFAULT_ORC_REF = 'main';
export const MANAGED_INSTALL_MARKER = '.orc-managed-install';

const GIT_FAST_TIMEOUT_MS = 15_000;
const GIT_NETWORK_TIMEOUT_MS = 120_000;
const PNPM_INSTALL_TIMEOUT_MS = 300_000;
const PNPM_BUILD_TIMEOUT_MS = 180_000;
const INSTALL_SCRIPT_TIMEOUT_MS = 300_000;
const MAX_EXEC_BUFFER = 10 * 1024 * 1024;

export type OrcInstallMode =
  | 'managed-git'
  | 'managed-local'
  | 'managed-tarball'
  | 'git-checkout'
  | 'unknown';

export interface ManagedInstallMarker {
  readonly source: string;
  readonly ref: string;
  readonly installedAt?: string;
}

export interface OrcInstallationInfo {
  readonly appDir: string;
  readonly mode: OrcInstallMode;
  readonly currentVersion?: string;
  readonly currentCommit?: string;
  readonly currentShortCommit?: string;
  readonly currentBranch?: string;
  readonly marker?: ManagedInstallMarker;
  readonly repoUrl?: string;
  readonly targetRef?: string;
  readonly localSourceDir?: string;
  readonly installScriptPath?: string;
}

export interface UpdateCommandOutput {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
) => Promise<UpdateCommandOutput>;

export interface UpdateServiceDeps {
  readonly runCommand?: CommandRunner;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly buildRunner?: (
    appDir: string,
    onProgress?: (message: string) => void,
  ) => Promise<void>;
}

export interface RunOrcUpdateOptions {
  readonly check?: boolean;
  readonly ref?: string;
  readonly repo?: string;
  readonly force?: boolean;
  readonly appDir?: string;
  readonly onProgress?: (message: string) => void;
  readonly deps?: UpdateServiceDeps;
}

export type UpdateStatus =
  | 'up-to-date'
  | 'update-available'
  | 'updated'
  | 'check-only'
  | 'error';

export interface UpdateResult {
  readonly ok: boolean;
  readonly status: UpdateStatus;
  readonly mode: OrcInstallMode;
  readonly appDir: string;
  readonly repoUrl?: string;
  readonly ref?: string;
  readonly previousVersion?: string;
  readonly currentVersion?: string;
  readonly previousCommit?: string;
  readonly currentCommit?: string;
  readonly remoteCommit?: string;
  readonly message: string;
  readonly restartHint?: boolean;
}

export function normalizeRepoUrl(repo: string): string {
  const trimmed = repo.trim();
  if (!trimmed) return DEFAULT_ORC_REPO_URL;
  if (/^(?:https?:\/\/|ssh:\/\/|git@|file:\/\/)/u.test(trimmed)) {
    return trimmed;
  }
  return `https://github.com/${trimmed.replace(/\.git$/u, '')}.git`;
}

export function normalizeTargetRef(ref: string | undefined): string | undefined {
  if (ref === undefined) return undefined;
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'latest') return DEFAULT_ORC_REF;
  return trimmed;
}

export function parseManagedMarker(raw: string): ManagedInstallMarker | undefined {
  const values = new Map<string, string>();
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) values.set(key, val);
  }
  const source = values.get('source');
  const ref = values.get('ref');
  if (!source && !ref) return undefined;
  const installedAt = values.get('installed_at');
  return {
    source: source ?? DEFAULT_ORC_REPO_URL,
    ref: ref ?? DEFAULT_ORC_REF,
    ...(installedAt ? { installedAt } : {}),
  };
}

export function formatManagedMarker(marker: ManagedInstallMarker): string {
  const installedAt = marker.installedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
  return `source=${marker.source}\nref=${marker.ref}\ninstalled_at=${installedAt}\n`;
}

export function shortSha(sha: string | undefined): string | undefined {
  if (!sha) return undefined;
  const trimmed = sha.trim();
  return trimmed.length >= 7 ? trimmed.slice(0, 7) : trimmed || undefined;
}

export function parseLsRemoteCommit(stdout: string, ref: string): string | undefined {
  const trimmedRef = ref.trim();
  if (!trimmedRef) return undefined;
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

  let exactHead: string | undefined;
  let exactTag: string | undefined;
  let peeledTag: string | undefined;
  let exactRef: string | undefined;
  let firstMatch: string | undefined;

  for (const line of lines) {
    const parts = line.split(/\s+/u);
    const sha = parts[0];
    const refName = parts[1];
    if (!sha || !/^[0-9a-f]{40}$/iu.test(sha) || !refName) continue;
    const lowerSha = sha.toLowerCase();
    if (!firstMatch) firstMatch = lowerSha;

    if (refName === trimmedRef) {
      exactRef = lowerSha;
    } else if (refName === `refs/heads/${trimmedRef}`) {
      exactHead = lowerSha;
    } else if (refName === `refs/tags/${trimmedRef}^{}`) {
      peeledTag = lowerSha;
    } else if (refName === `refs/tags/${trimmedRef}`) {
      exactTag = lowerSha;
    }
  }

  return exactRef ?? exactHead ?? peeledTag ?? exactTag ?? firstMatch;
}

async function defaultRunCommand(
  cmd: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<UpdateCommandOutput> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      timeout: options.timeoutMs ?? GIT_FAST_TIMEOUT_MS,
      maxBuffer: MAX_EXEC_BUFFER,
    });
    return {
      ok: true,
      stdout: stdout.trimEnd(),
      stderr: stderr.trimEnd(),
      exitCode: 0,
    };
  } catch (err) {
    const rec = err as {
      stdout?: unknown;
      stderr?: unknown;
      code?: unknown;
      message?: unknown;
    };
    const stdout = typeof rec.stdout === 'string' ? rec.stdout.trimEnd() : '';
    const stderr =
      typeof rec.stderr === 'string' && rec.stderr.trim()
        ? rec.stderr.trim()
        : typeof rec.message === 'string'
          ? rec.message
          : String(err);
    const exitCode = typeof rec.code === 'number' ? rec.code : 1;
    return { ok: false, stdout, stderr, exitCode };
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isFile(targetPath: string): Promise<boolean> {
  try {
    return (await fs.stat(targetPath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await fs.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

export function readPackageVersionSync(dir: string): string | undefined {
  try {
    const raw = fsSync.readFileSync(path.join(dir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveOrcAppDirSync(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  fromModuleUrl: string = import.meta.url,
): string {
  if (overrideDir?.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const envDir = env['ORC_APP_DIR']?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }

  let current = path.dirname(fileURLToPath(fromModuleUrl));
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(current, 'package.json');
    try {
      if (fsSync.statSync(pkgPath).isFile()) {
        const parsed = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')) as { name?: unknown };
        if (parsed.name === 'orc') {
          return current;
        }
      }
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(fromModuleUrl)), '../..');
}

export async function readPackageVersion(dir: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveOrcAppDir(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  fromModuleUrl: string = import.meta.url,
): Promise<string> {
  if (overrideDir?.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const envDir = env['ORC_APP_DIR']?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }

  let current = path.dirname(fileURLToPath(fromModuleUrl));
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(current, 'package.json');
    if (await isFile(pkgPath)) {
      try {
        const parsed = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as { name?: unknown };
        if (parsed.name === 'orc') {
          return current;
        }
      } catch {
        // continue walking up
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(fromModuleUrl)), '../..');
}

function buildEnhancedEnv(
  baseEnv: NodeJS.ProcessEnv,
  homeDir: string,
  extraDir?: string,
): NodeJS.ProcessEnv {
  const pathParts = (baseEnv['PATH'] ?? '').split(path.delimiter).filter(Boolean);
  const extras = [
    ...(extraDir ? [extraDir] : []),
    path.join(homeDir, '.local', 'share', 'mise', 'shims'),
    path.join(homeDir, '.asdf', 'shims'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.fnm', 'current', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of extras) {
    if (!pathParts.includes(dir)) {
      pathParts.push(dir);
    }
  }
  return {
    ...baseEnv,
    PATH: pathParts.join(path.delimiter),
    CI: 'true',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
}

async function resolvePnpmInvocation(
  cwd: string,
  runCommand: CommandRunner,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly cmd: string; readonly prefixArgs: readonly string[]; readonly label: string }> {
  const candidates: ReadonlyArray<{
    readonly cmd: string;
    readonly checkArgs: readonly string[];
    readonly prefixArgs: readonly string[];
    readonly label: string;
  }> = [
    { cmd: 'pnpm', checkArgs: ['--version'], prefixArgs: [], label: 'pnpm' },
    { cmd: 'corepack', checkArgs: ['--version'], prefixArgs: ['pnpm'], label: 'corepack pnpm' },
    { cmd: 'npx', checkArgs: ['--version'], prefixArgs: ['--yes', 'pnpm@10'], label: 'npx pnpm@10' },
  ];

  for (const cand of candidates) {
    const check = await runCommand(cand.cmd, cand.checkArgs, {
      cwd,
      env,
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    });
    if (check.ok) {
      return { cmd: cand.cmd, prefixArgs: cand.prefixArgs, label: cand.label };
    }
  }

  throw new Error(
    'pnpm is required to build orc (neither pnpm, corepack, nor npx was found in PATH). Install pnpm >= 10 and retry.',
  );
}

async function defaultInstallAndBuild(
  appDir: string,
  runCommand: CommandRunner,
  env: NodeJS.ProcessEnv,
  onProgress?: (message: string) => void,
): Promise<void> {
  const runner = await resolvePnpmInvocation(appDir, runCommand, env);

  onProgress?.(`Installing dependencies via ${runner.label}...`);
  let installRes = await runCommand(
    runner.cmd,
    [...runner.prefixArgs, 'install', '--frozen-lockfile'],
    { cwd: appDir, env, timeoutMs: PNPM_INSTALL_TIMEOUT_MS },
  );
  if (!installRes.ok) {
    onProgress?.('Retrying dependency install without --frozen-lockfile...');
    installRes = await runCommand(runner.cmd, [...runner.prefixArgs, 'install'], {
      cwd: appDir,
      env,
      timeoutMs: PNPM_INSTALL_TIMEOUT_MS,
    });
    if (!installRes.ok) {
      throw new Error(`Dependency installation failed:\n${installRes.stderr || installRes.stdout}`);
    }
  }

  onProgress?.('Building orc...');
  const buildRes = await runCommand(runner.cmd, [...runner.prefixArgs, 'build'], {
    cwd: appDir,
    env,
    timeoutMs: PNPM_BUILD_TIMEOUT_MS,
  });
  if (!buildRes.ok) {
    throw new Error(`Build failed:\n${buildRes.stderr || buildRes.stdout}`);
  }

  const binPath = path.join(appDir, 'dist', 'cli', 'bin.js');
  if (!(await isFile(binPath))) {
    throw new Error('Build succeeded but dist/cli/bin.js was not generated.');
  }
}

export async function inspectInstallation(
  options: {
    readonly appDir?: string;
    readonly ref?: string;
    readonly repo?: string;
    readonly deps?: UpdateServiceDeps;
  } = {},
): Promise<OrcInstallationInfo> {
  const env = options.deps?.env ?? process.env;
  const homeDir = options.deps?.homeDir ?? os.homedir();
  const runCommand = options.deps?.runCommand ?? defaultRunCommand;
  const execEnv = buildEnhancedEnv(env, homeDir);
  const appDir = await resolveOrcAppDir(options.appDir, env);

  const currentVersion = await readPackageVersion(appDir);
  const markerPath = path.join(appDir, MANAGED_INSTALL_MARKER);
  const hasMarker = await isFile(markerPath);
  const marker = hasMarker
    ? parseManagedMarker(await fs.readFile(markerPath, 'utf8'))
    : undefined;

  // `.git` can be a directory (normal clone) or a file (git worktree)
  const hasGit = await pathExists(path.join(appDir, '.git'));
  const scriptCandidate = path.join(appDir, 'scripts', 'install.sh');
  const installScriptPath = (await isFile(scriptCandidate)) ? scriptCandidate : undefined;

  let currentCommit: string | undefined;
  let currentBranch: string | undefined;
  let originUrl: string | undefined;

  if (hasGit) {
    const headRes = await runCommand('git', ['rev-parse', 'HEAD'], {
      cwd: appDir,
      env: execEnv,
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    });
    if (headRes.ok && headRes.stdout) {
      currentCommit = headRes.stdout.trim();
    }

    const branchRes = await runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: appDir,
      env: execEnv,
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    });
    if (branchRes.ok && branchRes.stdout && branchRes.stdout.trim() !== 'HEAD') {
      currentBranch = branchRes.stdout.trim();
    }

    const remoteRes = await runCommand('git', ['remote', 'get-url', 'origin'], {
      cwd: appDir,
      env: execEnv,
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    });
    if (remoteRes.ok && remoteRes.stdout) {
      originUrl = remoteRes.stdout.trim();
    }
  }

  let mode: OrcInstallMode;
  let localSourceDir: string | undefined;
  if (marker) {
    if (marker.source.startsWith('local:')) {
      mode = 'managed-local';
      localSourceDir = marker.source.slice('local:'.length);
    } else if (hasGit) {
      mode = 'managed-git';
    } else {
      mode = 'managed-tarball';
    }
  } else if (hasGit) {
    mode = 'git-checkout';
  } else {
    mode = 'unknown';
  }

  const explicitRepo = options.repo?.trim() ? normalizeRepoUrl(options.repo) : undefined;
  const explicitRef = normalizeTargetRef(options.ref);

  let repoUrl: string | undefined;
  if (explicitRepo) {
    repoUrl = explicitRepo;
  } else if (mode === 'managed-git' || mode === 'managed-tarball') {
    repoUrl = marker?.source ? normalizeRepoUrl(marker.source) : originUrl ?? DEFAULT_ORC_REPO_URL;
  } else if (mode === 'git-checkout') {
    repoUrl = originUrl;
  }

  let targetRef: string | undefined;
  if (explicitRef) {
    targetRef = explicitRef;
  } else if (mode === 'managed-git' || mode === 'managed-tarball' || mode === 'managed-local') {
    targetRef = normalizeTargetRef(marker?.ref) ?? DEFAULT_ORC_REF;
  } else if (mode === 'git-checkout') {
    targetRef = currentBranch;
  }

  const currentShortCommit = shortSha(currentCommit);

  return {
    appDir,
    mode,
    ...(currentVersion ? { currentVersion } : {}),
    ...(currentCommit ? { currentCommit } : {}),
    ...(currentShortCommit ? { currentShortCommit } : {}),
    ...(currentBranch ? { currentBranch } : {}),
    ...(marker ? { marker } : {}),
    ...(repoUrl ? { repoUrl } : {}),
    ...(targetRef ? { targetRef } : {}),
    ...(localSourceDir ? { localSourceDir } : {}),
    ...(installScriptPath ? { installScriptPath } : {}),
  };
}

async function resolveRemoteCommit(
  cwd: string,
  repoUrl: string,
  ref: string,
  runCommand: CommandRunner,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly ok: true; readonly commit?: string } | { readonly ok: false; readonly error: string }> {
  if (/^[0-9a-f]{40}$/iu.test(ref)) {
    return { ok: true, commit: ref.toLowerCase() };
  }
  const lsRes = await runCommand(
    'git',
    ['ls-remote', repoUrl, `refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`, ref],
    { cwd, env, timeoutMs: GIT_NETWORK_TIMEOUT_MS },
  );
  if (!lsRes.ok) {
    return { ok: false, error: lsRes.stderr || 'Failed to query remote repository.' };
  }
  const commit = parseLsRemoteCommit(lsRes.stdout, ref);
  return { ok: true, ...(commit ? { commit } : {}) };
}

function inferInstallDir(appDir: string, env: NodeJS.ProcessEnv, homeDir: string): string {
  const explicit = env['INSTALL_DIR']?.trim();
  if (explicit) return explicit;
  const normalized = appDir.replace(/\/+$/u, '');
  if (normalized.endsWith('/lib/orc')) {
    return `${normalized.slice(0, -'/lib/orc'.length)}/bin`;
  }
  return path.join(homeDir, '.local', 'bin');
}

async function runInstallScriptDelegated(options: {
  readonly scriptSourcePath: string;
  readonly appDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly runCommand: CommandRunner;
  readonly repo?: string;
  readonly ref?: string;
  readonly sourceDir?: string;
  readonly onProgress?: (message: string) => void;
}): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-update-script-'));
  const tmpScript = path.join(tmpDir, 'install.sh');
  try {
    await fs.copyFile(options.scriptSourcePath, tmpScript);
    await fs.chmod(tmpScript, 0o755);

    const scriptEnv: NodeJS.ProcessEnv = {
      ...options.env,
      APP_DIR: options.appDir,
      INSTALL_DIR: inferInstallDir(options.appDir, options.env, options.homeDir),
      ...(options.repo ? { REPO: options.repo } : {}),
      ...(options.ref ? { REF: options.ref } : {}),
      ...(options.sourceDir ? { SOURCE_DIR: options.sourceDir } : {}),
    };

    options.onProgress?.('Running orc installer script...');
    const res = await options.runCommand('bash', [tmpScript], {
      cwd: os.tmpdir(),
      env: scriptEnv,
      timeoutMs: INSTALL_SCRIPT_TIMEOUT_MS,
    });
    if (!res.ok) {
      throw new Error(`Installer script failed:\n${res.stderr || res.stdout}`);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatVersionRef(version: string | undefined, commit: string | undefined): string {
  const sha = shortSha(commit);
  if (version && sha) return `${version} (${sha})`;
  if (version) return version;
  if (sha) return sha;
  return 'unknown';
}

export async function runOrcUpdate(options: RunOrcUpdateOptions = {}): Promise<UpdateResult> {
  const env = options.deps?.env ?? process.env;
  const homeDir = options.deps?.homeDir ?? os.homedir();
  const runCommand = options.deps?.runCommand ?? defaultRunCommand;
  const execEnv = buildEnhancedEnv(env, homeDir);
  const buildFn =
    options.deps?.buildRunner ??
    ((dir: string, progress?: (message: string) => void) =>
      defaultInstallAndBuild(dir, runCommand, execEnv, progress));

  const info = await inspectInstallation({
    ...(options.appDir ? { appDir: options.appDir } : {}),
    ...(options.ref ? { ref: options.ref } : {}),
    ...(options.repo ? { repo: options.repo } : {}),
    ...(options.deps ? { deps: options.deps } : {}),
  });

  const baseResult = {
    mode: info.mode,
    appDir: info.appDir,
    ...(info.repoUrl ? { repoUrl: info.repoUrl } : {}),
    ...(info.targetRef ? { ref: info.targetRef } : {}),
    ...(info.currentVersion ? { previousVersion: info.currentVersion } : {}),
    ...(info.currentVersion ? { currentVersion: info.currentVersion } : {}),
    ...(info.currentCommit ? { previousCommit: info.currentCommit } : {}),
    ...(info.currentCommit ? { currentCommit: info.currentCommit } : {}),
  };

  if (info.mode === 'unknown') {
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message:
        `Cannot self-update orc in '${info.appDir}': neither a managed install (.orc-managed-install) nor a git checkout was detected.\n` +
        `Reinstall or update using:\n` +
        `  curl -fsSL https://raw.githubusercontent.com/${DEFAULT_ORC_REPO}/main/scripts/install.sh | bash`,
    };
  }

  // ---- Mode: managed-local ----
  if (info.mode === 'managed-local' && !options.repo && !options.ref) {
    const sourceDir = info.localSourceDir!;
    if (!(await isDirectory(sourceDir))) {
      return {
        ...baseResult,
        ok: false,
        status: 'error',
        message:
          `Local install source '${sourceDir}' no longer exists. ` +
          `Pass '--repo ${DEFAULT_ORC_REPO}' to update from GitHub instead.`,
      };
    }

    const sourceVersion = await readPackageVersion(sourceDir);
    if (options.check) {
      return {
        ...baseResult,
        ok: true,
        status: 'check-only',
        message:
          `Installed from local source '${sourceDir}' (installed: ${info.currentVersion ?? 'unknown'}, source: ${sourceVersion ?? 'unknown'}). ` +
          `Run 'orc update' to rebuild from local source.`,
      };
    }

    const scriptPath = (await isFile(path.join(sourceDir, 'scripts', 'install.sh')))
      ? path.join(sourceDir, 'scripts', 'install.sh')
      : info.installScriptPath;
    if (!scriptPath) {
      return {
        ...baseResult,
        ok: false,
        status: 'error',
        message: `Cannot find scripts/install.sh in '${sourceDir}' or '${info.appDir}'.`,
      };
    }

    await runInstallScriptDelegated({
      scriptSourcePath: scriptPath,
      appDir: info.appDir,
      env: execEnv,
      homeDir,
      runCommand,
      sourceDir,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });

    const updatedVersion = await readPackageVersion(info.appDir);
    return {
      ...baseResult,
      ok: true,
      status: 'updated',
      ...(updatedVersion ? { currentVersion: updatedVersion } : {}),
      message: `Updated orc from local source '${sourceDir}' (${info.currentVersion ?? 'unknown'} -> ${updatedVersion ?? 'unknown'}).`,
      restartHint: true,
    };
  }

  // ---- Mode: managed-tarball (or managed-local explicitly switching to remote) ----
  if (info.mode === 'managed-tarball' || info.mode === 'managed-local') {
    const repoUrl = info.repoUrl ?? DEFAULT_ORC_REPO_URL;
    const targetRef = info.targetRef ?? DEFAULT_ORC_REF;

    if (options.check) {
      const remoteCheck = await resolveRemoteCommit(info.appDir, repoUrl, targetRef, runCommand, execEnv);
      if (remoteCheck.ok && remoteCheck.commit) {
        return {
          ...baseResult,
          repoUrl,
          ref: targetRef,
          remoteCommit: remoteCheck.commit,
          ok: true,
          status: 'check-only',
          message:
            `Installed as tarball (${info.currentVersion ?? 'unknown'}; installed_at=${info.marker?.installedAt ?? 'unknown'}). ` +
            `Remote '${targetRef}' is at ${shortSha(remoteCheck.commit)}. Run 'orc update' to reinstall.`,
        };
      }
      return {
        ...baseResult,
        repoUrl,
        ref: targetRef,
        ok: true,
        status: 'check-only',
        message:
          `Installed as tarball (${info.currentVersion ?? 'unknown'}). ` +
          `Run 'orc update' to fetch and rebuild '${targetRef}'.`,
      };
    }

    if (!info.installScriptPath) {
      return {
        ...baseResult,
        ok: false,
        status: 'error',
        message:
          `Cannot find scripts/install.sh in '${info.appDir}'. Re-run:\n` +
          `  curl -fsSL https://raw.githubusercontent.com/${DEFAULT_ORC_REPO}/main/scripts/install.sh | bash`,
      };
    }

    await runInstallScriptDelegated({
      scriptSourcePath: info.installScriptPath,
      appDir: info.appDir,
      env: execEnv,
      homeDir,
      runCommand,
      repo: repoUrl,
      ref: targetRef,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });

    const after = await inspectInstallation({
      appDir: info.appDir,
      ...(options.deps ? { deps: options.deps } : {}),
    });
    return {
      ...baseResult,
      repoUrl,
      ref: targetRef,
      ok: true,
      status: 'updated',
      ...(after.currentVersion ? { currentVersion: after.currentVersion } : {}),
      ...(after.currentCommit ? { currentCommit: after.currentCommit } : {}),
      message: `Updated orc (${formatVersionRef(info.currentVersion, info.currentCommit)} -> ${formatVersionRef(after.currentVersion, after.currentCommit)}).`,
      restartHint: true,
    };
  }

  // ---- Git-backed modes: managed-git & git-checkout ----
  const repoUrl = info.repoUrl;
  const targetRef = info.targetRef;

  if (!repoUrl) {
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message: `No 'origin' git remote configured in '${info.appDir}'. Pass '--repo <owner/name|url>' to specify a source.`,
    };
  }

  if (!targetRef) {
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message:
        `Git checkout in '${info.appDir}' is on a detached HEAD. ` +
        `Checkout a branch first or pass '--ref <branch|tag|sha>'.`,
    };
  }

  if (info.mode === 'git-checkout' && !options.check) {
    const statusRes = await runCommand('git', ['status', '--porcelain'], {
      cwd: info.appDir,
      env: execEnv,
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    });
    if (!statusRes.ok) {
      return {
        ...baseResult,
        ok: false,
        status: 'error',
        message: `Failed to inspect git status in '${info.appDir}': ${statusRes.stderr}`,
      };
    }
    if (statusRes.stdout.trim().length > 0) {
      return {
        ...baseResult,
        ok: false,
        status: 'error',
        message:
          `Working tree in '${info.appDir}' has uncommitted changes. ` +
          `Commit or stash your changes before running 'orc update'.`,
      };
    }
  }

  options.onProgress?.(`Checking ${repoUrl} (${targetRef})...`);
  const remoteLookup = await resolveRemoteCommit(info.appDir, repoUrl, targetRef, runCommand, execEnv);
  if (!remoteLookup.ok) {
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message: `Failed to reach remote '${repoUrl}': ${remoteLookup.error}`,
    };
  }

  const remoteCommit = remoteLookup.commit;
  const alreadyAtRemote =
    Boolean(remoteCommit && info.currentCommit && remoteCommit.toLowerCase() === info.currentCommit.toLowerCase());

  if (options.check) {
    if (!remoteCommit) {
      return {
        ...baseResult,
        ok: false,
        status: 'error',
        message: `Ref '${targetRef}' was not found on '${repoUrl}'.`,
      };
    }
    if (alreadyAtRemote) {
      return {
        ...baseResult,
        remoteCommit,
        ok: true,
        status: 'up-to-date',
        message: `orc is already up to date at ${formatVersionRef(info.currentVersion, info.currentCommit)} (${targetRef}).`,
      };
    }
    if (info.mode === 'git-checkout' && info.currentCommit) {
      const aheadCheck = await runCommand(
        'git',
        ['merge-base', '--is-ancestor', remoteCommit, 'HEAD'],
        { cwd: info.appDir, env: execEnv, timeoutMs: GIT_FAST_TIMEOUT_MS },
      );
      if (aheadCheck.ok) {
        return {
          ...baseResult,
          remoteCommit,
          ok: true,
          status: 'up-to-date',
          message: `Local checkout ${formatVersionRef(info.currentVersion, info.currentCommit)} is already ahead of '${targetRef}' (${shortSha(remoteCommit)}).`,
        };
      }
    }
    return {
      ...baseResult,
      remoteCommit,
      ok: true,
      status: 'update-available',
      message:
        `Update available on '${targetRef}': ${formatVersionRef(info.currentVersion, info.currentCommit)} -> ${shortSha(remoteCommit)}. ` +
        `Run 'orc update' to install.`,
    };
  }

  if (alreadyAtRemote && !options.force) {
    return {
      ...baseResult,
      ...(remoteCommit ? { remoteCommit } : {}),
      ok: true,
      status: 'up-to-date',
      message: `orc is already up to date at ${formatVersionRef(info.currentVersion, info.currentCommit)} (${targetRef}).`,
    };
  }

  // Fetch target ref
  options.onProgress?.(`Fetching ${targetRef} from ${repoUrl}...`);
  const fetchArgs =
    info.mode === 'managed-git'
      ? ['fetch', '--depth', '1', repoUrl, targetRef]
      : ['fetch', repoUrl, targetRef];
  const fetchRes = await runCommand('git', fetchArgs, {
    cwd: info.appDir,
    env: execEnv,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
  if (!fetchRes.ok) {
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message: `Failed to fetch '${targetRef}' from '${repoUrl}': ${fetchRes.stderr}`,
    };
  }

  const fetchedShaRes = await runCommand('git', ['rev-parse', 'FETCH_HEAD'], {
    cwd: info.appDir,
    env: execEnv,
    timeoutMs: GIT_FAST_TIMEOUT_MS,
  });
  if (!fetchedShaRes.ok || !fetchedShaRes.stdout.trim()) {
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message: `Failed to resolve fetched commit: ${fetchedShaRes.stderr}`,
    };
  }
  const fetchedCommit = fetchedShaRes.stdout.trim().toLowerCase();

  if (
    info.currentCommit &&
    fetchedCommit === info.currentCommit.toLowerCase() &&
    !options.force
  ) {
    return {
      ...baseResult,
      remoteCommit: fetchedCommit,
      ok: true,
      status: 'up-to-date',
      message: `orc is already up to date at ${formatVersionRef(info.currentVersion, info.currentCommit)} (${targetRef}).`,
    };
  }

  if (info.mode === 'managed-git') {
    const checkoutRes = await runCommand('git', ['checkout', '-q', '--force', 'FETCH_HEAD'], {
      cwd: info.appDir,
      env: execEnv,
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    });
    if (!checkoutRes.ok) {
      return {
        ...baseResult,
        ok: false,
        status: 'error',
        message: `Failed to checkout fetched commit: ${checkoutRes.stderr}`,
      };
    }

    // Keep origin aligned if user switched --repo
    if (options.repo?.trim()) {
      await runCommand('git', ['remote', 'set-url', 'origin', repoUrl], {
        cwd: info.appDir,
        env: execEnv,
        timeoutMs: GIT_FAST_TIMEOUT_MS,
      });
    }

    await runCommand(
      'git',
      ['clean', '-fd', '-e', 'node_modules', '-e', MANAGED_INSTALL_MARKER],
      { cwd: info.appDir, env: execEnv, timeoutMs: GIT_FAST_TIMEOUT_MS },
    );
  } else {
    // git-checkout: only safe fast-forward merge, never reset local commits
    if (info.currentCommit && fetchedCommit !== info.currentCommit.toLowerCase()) {
      const ancestorRes = await runCommand(
        'git',
        ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'],
        { cwd: info.appDir, env: execEnv, timeoutMs: GIT_FAST_TIMEOUT_MS },
      );
      if (!ancestorRes.ok) {
        return {
          ...baseResult,
          remoteCommit: fetchedCommit,
          ok: false,
          status: 'error',
          message:
            `Local checkout '${info.currentBranch ?? 'HEAD'}' (${shortSha(info.currentCommit)}) has diverged from '${targetRef}' (${shortSha(fetchedCommit)}). ` +
            `Pull or rebase manually in '${info.appDir}'.`,
        };
      }

      const mergeRes = await runCommand('git', ['merge', '--ff-only', 'FETCH_HEAD'], {
        cwd: info.appDir,
        env: execEnv,
        timeoutMs: GIT_FAST_TIMEOUT_MS,
      });
      if (!mergeRes.ok) {
        return {
          ...baseResult,
          remoteCommit: fetchedCommit,
          ok: false,
          status: 'error',
          message: `Fast-forward update failed in '${info.appDir}': ${mergeRes.stderr}`,
        };
      }
    }
  }

  try {
    await buildFn(info.appDir, options.onProgress);
  } catch (err) {
    return {
      ...baseResult,
      remoteCommit: fetchedCommit,
      currentCommit: fetchedCommit,
      ok: false,
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (info.mode === 'managed-git') {
    await fs.writeFile(
      path.join(info.appDir, MANAGED_INSTALL_MARKER),
      formatManagedMarker({
        source: repoUrl,
        ref: targetRef,
      }),
      'utf8',
    );
  }

  const newVersion = (await readPackageVersion(info.appDir)) ?? info.currentVersion;
  const changed = !info.currentCommit || info.currentCommit.toLowerCase() !== fetchedCommit;
  const verb = changed ? 'Updated' : 'Rebuilt';

  return {
    ...baseResult,
    remoteCommit: fetchedCommit,
    ...(newVersion ? { currentVersion: newVersion } : {}),
    currentCommit: fetchedCommit,
    ok: true,
    status: 'updated',
    message: `${verb} orc: ${formatVersionRef(info.currentVersion, info.currentCommit)} -> ${formatVersionRef(newVersion, fetchedCommit)} (${targetRef}).`,
    restartHint: true,
  };
}

export function formatUpdateResult(result: UpdateResult): string {
  const lines = [result.message];
  if (result.restartHint) {
    lines.push('Restart any running orc sessions to pick up the updated build.');
  }
  return lines.join('\n');
}
