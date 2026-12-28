import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_INSTALL_MARKER,
  formatManagedMarker,
  formatUpdateResult,
  inspectInstallation,
  normalizeRepoUrl,
  normalizeTargetRef,
  parseLsRemoteCommit,
  parseManagedMarker,
  runOrcUpdate,
} from '../src/app/update-service.js';
import { buildCli } from '../src/cli/bin.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'orc-test',
      GIT_AUTHOR_EMAIL: 'orc-test@example.com',
      GIT_COMMITTER_NAME: 'orc-test',
      GIT_COMMITTER_EMAIL: 'orc-test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return stdout.trim();
}

async function createUpstreamRepo(root: string): Promise<{
  readonly bareDir: string;
  readonly seedDir: string;
  readonly initialCommit: string;
}> {
  const bareDir = path.join(root, 'origin.git');
  const seedDir = path.join(root, 'seed');
  await fs.mkdir(bareDir, { recursive: true });
  await fs.mkdir(seedDir, { recursive: true });

  await git(bareDir, ['init', '--bare', '-b', 'main']);
  await git(seedDir, ['init', '-b', 'main']);
  await git(seedDir, ['remote', 'add', 'origin', bareDir]);

  await fs.writeFile(
    path.join(seedDir, 'package.json'),
    JSON.stringify({ name: 'orc', version: '0.1.0' }, null, 2) + '\n',
    'utf8',
  );
  await fs.mkdir(path.join(seedDir, 'dist', 'cli'), { recursive: true });
  await fs.writeFile(path.join(seedDir, 'README.md'), 'v1\n', 'utf8');

  await git(seedDir, ['add', '.']);
  await git(seedDir, ['commit', '-m', 'chore: initial']);
  await git(seedDir, ['push', '-u', 'origin', 'main']);
  const initialCommit = await git(seedDir, ['rev-parse', 'HEAD']);
  return { bareDir, seedDir, initialCommit };
}

async function pushUpstreamCommit(
  seedDir: string,
  version: string,
  note: string,
  tag?: string,
): Promise<string> {
  await fs.writeFile(
    path.join(seedDir, 'package.json'),
    JSON.stringify({ name: 'orc', version }, null, 2) + '\n',
    'utf8',
  );
  await fs.writeFile(path.join(seedDir, 'README.md'), `${note}\n`, 'utf8');
  await git(seedDir, ['add', '.']);
  await git(seedDir, ['commit', '-m', `feat: ${note}`]);
  await git(seedDir, ['push', 'origin', 'main']);
  if (tag) {
    await git(seedDir, ['tag', '-a', tag, '-m', `release ${tag}`]);
    await git(seedDir, ['push', 'origin', tag]);
  }
  return git(seedDir, ['rev-parse', 'HEAD']);
}

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('s83 orc update helpers', () => {
  it('normalizes repo URLs and target refs consistently with scripts/install.sh', () => {
    expect(normalizeRepoUrl('sunzhenkai/orc')).toBe('https://github.com/sunzhenkai/orc.git');
    expect(normalizeRepoUrl('sunzhenkai/orc.git')).toBe('https://github.com/sunzhenkai/orc.git');
    expect(normalizeRepoUrl('https://example.com/org/orc.git')).toBe(
      'https://example.com/org/orc.git',
    );
    expect(normalizeRepoUrl('git@github.com:sunzhenkai/orc.git')).toBe(
      'git@github.com:sunzhenkai/orc.git',
    );
    expect(normalizeRepoUrl('file:///tmp/orc.git')).toBe('file:///tmp/orc.git');

    expect(normalizeTargetRef('latest')).toBe('main');
    expect(normalizeTargetRef('  v0.2.0  ')).toBe('v0.2.0');
    expect(normalizeTargetRef('')).toBeUndefined();
    expect(normalizeTargetRef(undefined)).toBeUndefined();
  });

  it('round-trips .orc-managed-install marker files', () => {
    const raw = formatManagedMarker({
      source: 'https://github.com/sunzhenkai/orc.git',
      ref: 'main',
      installedAt: '2026-12-28T00:00:00Z',
    });
    expect(parseManagedMarker(raw)).toEqual({
      source: 'https://github.com/sunzhenkai/orc.git',
      ref: 'main',
      installedAt: '2026-12-28T00:00:00Z',
    });
  });

  it('prefers peeled annotated tag commit SHA from git ls-remote output', () => {
    const tagObjSha = '1111111111111111111111111111111111111111';
    const commitSha = '2222222222222222222222222222222222222222';
    const out = [
      `${tagObjSha}\trefs/tags/v0.2.0`,
      `${commitSha}\trefs/tags/v0.2.0^{}`,
    ].join('\n');
    expect(parseLsRemoteCommit(out, 'v0.2.0')).toBe(commitSha);
  });
});

describe('s83 orc update managed-git flow', () => {
  it('checks, updates in place, skips redundant rebuilds, and supports --force and --ref tags', async () => {
    const root = await makeTempDir('orc-update-managed-');
    const { bareDir, seedDir, initialCommit } = await createUpstreamRepo(root);
    const appDir = path.join(root, 'app');
    const repoUrl = `file://${bareDir}`;

    await git(root, ['clone', '--depth', '1', '--branch', 'main', repoUrl, appDir]);
    await fs.writeFile(
      path.join(appDir, MANAGED_INSTALL_MARKER),
      formatManagedMarker({ source: repoUrl, ref: 'main', installedAt: '2026-12-27T00:00:00Z' }),
      'utf8',
    );

    const buildCalls: string[] = [];
    const buildRunner = async (dir: string) => {
      buildCalls.push(dir);
      await fs.mkdir(path.join(dir, 'dist', 'cli'), { recursive: true });
      await fs.writeFile(path.join(dir, 'dist', 'cli', 'bin.js'), '#!/usr/bin/env node\n', 'utf8');
    };

    const inspected = await inspectInstallation({ appDir });
    expect(inspected.mode).toBe('managed-git');
    expect(inspected.currentCommit).toBe(initialCommit);

    // 1. Up to date check & update skip rebuild
    const checkUpToDate = await runOrcUpdate({ appDir, check: true, deps: { buildRunner } });
    expect(checkUpToDate.ok).toBe(true);
    expect(checkUpToDate.status).toBe('up-to-date');
    expect(buildCalls).toHaveLength(0);

    const noopUpdate = await runOrcUpdate({ appDir, deps: { buildRunner } });
    expect(noopUpdate.ok).toBe(true);
    expect(noopUpdate.status).toBe('up-to-date');
    expect(buildCalls).toHaveLength(0);

    // 2. Push new commit + annotated tag to origin
    const secondCommit = await pushUpstreamCommit(seedDir, '0.2.0', 'v2', 'v0.2.0');

    const checkAvailable = await runOrcUpdate({ appDir, check: true, deps: { buildRunner } });
    expect(checkAvailable.ok).toBe(true);
    expect(checkAvailable.status).toBe('update-available');
    expect(checkAvailable.remoteCommit).toBe(secondCommit);
    expect(await git(appDir, ['rev-parse', 'HEAD'])).toBe(initialCommit);

    // 3. Apply update
    const updated = await runOrcUpdate({ appDir, deps: { buildRunner } });
    expect(updated.ok).toBe(true);
    expect(updated.status).toBe('updated');
    expect(updated.previousVersion).toBe('0.1.0');
    expect(updated.currentVersion).toBe('0.2.0');
    expect(updated.previousCommit).toBe(initialCommit);
    expect(updated.currentCommit).toBe(secondCommit);
    expect(updated.restartHint).toBe(true);
    expect(buildCalls).toHaveLength(1);
    expect(await git(appDir, ['rev-parse', 'HEAD'])).toBe(secondCommit);

    // 4. --force rebuilds even when already at latest commit
    const forced = await runOrcUpdate({ appDir, force: true, deps: { buildRunner } });
    expect(forced.ok).toBe(true);
    expect(forced.status).toBe('updated');
    expect(forced.message).toContain('Rebuilt orc');
    expect(buildCalls).toHaveLength(2);

    // 5. Push a third commit on main, then pin to annotated tag v0.2.0 via --ref
    await pushUpstreamCommit(seedDir, '0.3.0', 'v3');
    const pinned = await runOrcUpdate({ appDir, ref: 'v0.2.0', deps: { buildRunner } });
    expect(pinned.ok).toBe(true);
    expect(pinned.status).toBe('up-to-date');
    expect(pinned.remoteCommit).toBe(secondCommit);

    // Switch back to main to pick up 0.3.0 and update marker ref
    const backToMain = await runOrcUpdate({ appDir, ref: 'latest', deps: { buildRunner } });
    expect(backToMain.ok).toBe(true);
    expect(backToMain.status).toBe('updated');
    expect(backToMain.currentVersion).toBe('0.3.0');
    const marker = parseManagedMarker(
      await fs.readFile(path.join(appDir, MANAGED_INSTALL_MARKER), 'utf8'),
    );
    expect(marker?.ref).toBe('main');
  });
});

describe('s83 orc update git-checkout safety & fast-forward', () => {
  it('refuses dirty working tree, refuses diverged branch, and fast-forwards clean checkout', async () => {
    const root = await makeTempDir('orc-update-checkout-');
    const { bareDir, seedDir, initialCommit } = await createUpstreamRepo(root);
    const appDir = path.join(root, 'dev-checkout');
    await git(root, ['clone', bareDir, appDir]);

    const buildCalls: string[] = [];
    const buildRunner = async (dir: string) => {
      buildCalls.push(dir);
    };

    const secondCommit = await pushUpstreamCommit(seedDir, '0.1.1', 'upstream-update');

    // 1. Dirty working tree must be rejected
    await fs.writeFile(path.join(appDir, 'README.md'), 'local dirty edit\n', 'utf8');
    const dirtyRes = await runOrcUpdate({ appDir, deps: { buildRunner } });
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.status).toBe('error');
    expect(dirtyRes.message).toContain('uncommitted changes');
    expect(buildCalls).toHaveLength(0);

    // Restore clean tree and fast-forward
    await git(appDir, ['checkout', '--', 'README.md']);
    const ffRes = await runOrcUpdate({ appDir, deps: { buildRunner } });
    expect(ffRes.ok).toBe(true);
    expect(ffRes.status).toBe('updated');
    expect(ffRes.previousCommit).toBe(initialCommit);
    expect(ffRes.currentCommit).toBe(secondCommit);
    expect(ffRes.currentVersion).toBe('0.1.1');
    expect(buildCalls).toHaveLength(1);

    // 2. Local commit ahead of origin: --check reports already ahead, and diverged remote is refused
    await fs.writeFile(path.join(appDir, 'local.txt'), 'local work\n', 'utf8');
    await git(appDir, ['add', 'local.txt']);
    await git(appDir, ['commit', '-m', 'feat: local work']);

    const aheadCheck = await runOrcUpdate({ appDir, check: true, deps: { buildRunner } });
    expect(aheadCheck.ok).toBe(true);
    expect(aheadCheck.status).toBe('up-to-date');
    expect(aheadCheck.message).toContain('ahead');

    await pushUpstreamCommit(seedDir, '0.1.2', 'diverging-upstream');
    const divergedRes = await runOrcUpdate({ appDir, deps: { buildRunner } });
    expect(divergedRes.ok).toBe(false);
    expect(divergedRes.status).toBe('error');
    expect(divergedRes.message).toContain('diverged');
    expect(buildCalls).toHaveLength(1);
  });
});

describe('s83 orc update unknown install & CLI wiring', () => {
  it('returns actionable guidance for unmanaged non-git directories', async () => {
    const dir = await makeTempDir('orc-update-unknown-');
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'orc', version: '0.1.0' }),
      'utf8',
    );
    const res = await runOrcUpdate({ appDir: dir });
    expect(res.ok).toBe(false);
    expect(res.mode).toBe('unknown');
    expect(res.message).toContain('install.sh');
    expect(formatUpdateResult(res)).toContain('install.sh');
  });

  it('wires `orc update --check --json` through buildCli without opening SQLite', async () => {
    const root = await makeTempDir('orc-update-cli-');
    const { bareDir } = await createUpstreamRepo(root);
    const appDir = path.join(root, 'cli-app');
    await git(root, ['clone', bareDir, appDir]);

    const prevAppDir = process.env['ORC_APP_DIR'];
    process.env['ORC_APP_DIR'] = appDir;
    const chunks: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const cli = buildCli(() => {
        throw new Error('orc update should not initialize OrcApp / SQLite');
      });
      await cli.parseAsync(['node', 'orc', 'update', '--check', '--json']);
      const parsed = JSON.parse(chunks.join('')) as { ok: boolean; status: string; mode: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.status).toBe('up-to-date');
      expect(parsed.mode).toBe('git-checkout');
    } finally {
      writeSpy.mockRestore();
      if (prevAppDir === undefined) {
        delete process.env['ORC_APP_DIR'];
      } else {
        process.env['ORC_APP_DIR'] = prevAppDir;
      }
    }
  });
});
