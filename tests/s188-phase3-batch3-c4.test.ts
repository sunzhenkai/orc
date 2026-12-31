import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli, preloadCliModules } from '../src/cli/bin.js';
import { LEDGER_V1_CONTRACT } from '../src/domain/capability-contracts.js';
import { LEDGER_DEFAULT_HISTORY_LIMIT } from '../src/domain/capability-ledger.js';
import { resolveCliLazyLoadEnabled } from '../src/domain/efficiency-flags.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_BIN_PATH = path.join(REPO_ROOT, 'dist', 'cli', 'bin.js');
const DIST_BRIDGE_BIN_PATH = path.join(REPO_ROOT, 'dist', 'cli', 'mcp-bridge-bin.js');

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s188-c4-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function ensureBuiltDistBin(): void {
  if (!fs.existsSync(DIST_BIN_PATH) || !fs.existsSync(DIST_BRIDGE_BIN_PATH)) {
    const tscBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
    execFileSync(tscBin, ['-p', 'tsconfig.json'], { cwd: REPO_ROOT, stdio: 'pipe' });
    fs.chmodSync(DIST_BIN_PATH, 0o755);
    fs.chmodSync(DIST_BRIDGE_BIN_PATH, 0o755);
  }
}

function collectStaticJsImports(entryFile: string): {
  readonly files: string[];
  readonly specifiers: string[];
} {
  const visited = new Set<string>();
  const specifiers: string[] = [];
  const queue = [path.resolve(entryFile)];
  const staticImportRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gu;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const content = fs.readFileSync(current, 'utf8');
    for (const match of content.matchAll(staticImportRe)) {
      const spec = match[1];
      if (!spec) continue;
      specifiers.push(spec);
      if (spec.startsWith('.')) {
        const resolved = path.resolve(path.dirname(current), spec);
        if (fs.existsSync(resolved)) {
          queue.push(resolved);
        }
      }
    }
  }

  return { files: [...visited], specifiers };
}

function runBuiltCli(
  args: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>> = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['ORC_LANG'];
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync(process.execPath, [DIST_BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
  });
}

afterEach(async () => {
  process.exitCode = undefined;
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S188 Phase 3 Batch 3 C4: CLI lazy-loading startup acceleration', () => {
  it('keeps static import graph of dist/cli/bin.js free of heavy runtime modules while preserving thin mcp-bridge', () => {
    ensureBuiltDistBin();

    const graph = collectStaticJsImports(DIST_BIN_PATH);
    expect(graph.files.length).toBeLessThanOrEqual(14);
    for (const spec of graph.specifiers) {
      expect(spec).not.toMatch(
        /orc-app|tui\/app|\.\/repl\.js|\.\/render\.js|pi-tui|harnix|sqlite-store|node:sqlite|mcp-bridge|orc-ipc-server|domain\/types|update-service|diagnostics-service|review-service/u,
      );
    }

    // Independent thin mcp-bridge entrypoint remains built & executable
    const bridgeStat = fs.statSync(DIST_BRIDGE_BIN_PATH);
    expect((bridgeStat.mode & 0o111) !== 0).toBe(true);
  });

  it('preserves exact help, version, subcommand defaults, and invalid-arg exit codes', () => {
    ensureBuiltDistBin();
    const isolatedHome = makeTempDir('orc-s188-c4-home-');

    const helpRes = runBuiltCli(['--help'], { ORC_HOME: isolatedHome, ORC_LANG: 'en-US' });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('Usage: orc');
    expect(helpRes.stdout).toContain('domain');
    expect(helpRes.stdout).toContain('session');
    expect(helpRes.stdout).toContain('usage');
    expect(helpRes.stdout).toContain('review');

    const versionRes = runBuiltCli(['--version'], { ORC_HOME: isolatedHome });
    expect(versionRes.status).toBe(0);
    expect(versionRes.stdout.trim()).toBe('0.1.0');

    const invalidTopRes = runBuiltCli(['--definitely-not-a-valid-option'], {
      ORC_HOME: isolatedHome,
      ORC_LANG: 'en-US',
    });
    expect(invalidTopRes.status).toBe(1);
    expect(invalidTopRes.stderr.toLowerCase()).toContain('unknown option');

    const invalidSubRes = runBuiltCli(['usage', '--no-such-flag'], {
      ORC_HOME: isolatedHome,
      ORC_LANG: 'en-US',
    });
    expect(invalidSubRes.status).toBe(1);

    // Verify lazy-removed static defaults still match canonical capability contract constants
    const ledgerBindHelp = runBuiltCli(['capability', 'ledger', 'bind', '--help'], {
      ORC_HOME: isolatedHome,
      ORC_LANG: 'en-US',
    });
    expect(ledgerBindHelp.status).toBe(0);
    expect(ledgerBindHelp.stdout).toContain(LEDGER_V1_CONTRACT);

    const ledgerHistoryHelp = runBuiltCli(['capability', 'ledger', 'history', '--help'], {
      ORC_HOME: isolatedHome,
      ORC_LANG: 'en-US',
    });
    expect(ledgerHistoryHelp.status).toBe(0);
    expect(ledgerHistoryHelp.stdout).toContain(String(LEDGER_DEFAULT_HISTORY_LIMIT));
  });

  it('preserves language parity across --lang, ORC_LANG, and persisted SQLite ui_preferences', async () => {
    ensureBuiltDistBin();
    const isolatedHome = makeTempDir('orc-s188-c4-lang-');

    const enRes = runBuiltCli(['--lang', 'en-US', '--help'], { ORC_HOME: isolatedHome });
    expect(enRes.status).toBe(0);
    expect(enRes.stdout).toContain('Open-source, CLI-first, chat-native multi-domain task orchestration workbench');

    const zhRes = runBuiltCli(['--lang', 'zh-CN', '--help'], { ORC_HOME: isolatedHome });
    expect(zhRes.status).toBe(0);
    expect(zhRes.stdout).toContain('基于 harnix 的开源、CLI 优先、对话原生的多域任务编排工作台');

    const envZhRes = runBuiltCli(['--help'], { ORC_HOME: isolatedHome, ORC_LANG: 'zh-CN' });
    expect(envZhRes.status).toBe(0);
    expect(envZhRes.stdout).toContain('基于 harnix 的开源、CLI 优先、对话原生的多域任务编排工作台');

    // Persist zh-CN in SQLite ui_preferences and verify lazy sqlite peek honors it without --lang/ORC_LANG
    const app = createOrcApp({
      orcHome: isolatedHome,
      dbPath: path.join(isolatedHome, 'orc.db'),
      bridge: new FakeBridge(async () => ({ text: 'ok' })),
      env: {},
    });
    openApps.push(app);
    app.updateUiPreferences({ language: 'zh-CN' });
    await app.close();

    const persistedZhRes = runBuiltCli(['--help'], { ORC_HOME: isolatedHome });
    expect(persistedZhRes.status).toBe(0);
    expect(persistedZhRes.stdout).toContain('基于 harnix 的开源、CLI 优先、对话原生的多域任务编排工作台');
  });

  it('dynamically loads subcommand modules on demand when executing real commands via buildCli', async () => {
    const dir = makeTempDir('orc-s188-c4-exec-');
    const app = createOrcApp({
      orcHome: dir,
      dbPath: path.join(dir, 'orc.db'),
      bridge: new FakeBridge(async () => ({ text: 'ok' })),
      env: {},
    });
    openApps.push(app);
    const activeSlug = app.domains.getActive().slug;

    let captured = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => app);
      await cli.parseAsync(['node', 'orc', 'domain', 'list', '--json']);
    } finally {
      process.stdout.write = origWrite;
    }

    const parsed = JSON.parse(captured) as { domains: Array<{ slug: string }> };
    expect(Array.isArray(parsed.domains)).toBe(true);
    expect(parsed.domains.some((d) => d.slug === activeSlug)).toBe(true);
  });

  it('achieves fast cold-start latency (< 80 ms median) for built dist/cli/bin.js --help and --version', () => {
    ensureBuiltDistBin();
    const isolatedHome = makeTempDir('orc-s188-c4-bench-');
    const env: NodeJS.ProcessEnv = { ...process.env, ORC_HOME: isolatedHome, ORC_LANG: 'en-US' };

    const measure = (flag: string, runs: number): { medianMs: number; p95Ms: number } => {
      const samples: number[] = [];
      for (let i = 0; i < runs; i += 1) {
        const t0 = performance.now();
        execFileSync(process.execPath, [DIST_BIN_PATH, flag], { env, stdio: 'ignore' });
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      const mid = Math.floor(samples.length / 2);
      const medianMs =
        samples.length % 2 === 0 ? (samples[mid - 1]! + samples[mid]!) / 2 : samples[mid]!;
      const p95Ms = samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)]!;
      return { medianMs, p95Ms };
    };

    const helpStats = measure('--help', 10);
    const versionStats = measure('--version', 10);

    const maxMedianMs = process.env['CI'] ? 200 : 80;
    expect(helpStats.medianMs).toBeLessThan(maxMedianMs);
    expect(versionStats.medianMs).toBeLessThan(maxMedianMs);
  });

  it('honors ORC_EXP_CLI_LAZY_LOAD=0 eager-preload rollback switch cleanly', async () => {
    expect(resolveCliLazyLoadEnabled({ env: {} })).toBe(true);
    expect(resolveCliLazyLoadEnabled({ env: { ORC_EXP_CLI_LAZY_LOAD: '1' } })).toBe(true);
    expect(resolveCliLazyLoadEnabled({ env: { ORC_EXP_CLI_LAZY_LOAD: '0' } })).toBe(false);
    expect(resolveCliLazyLoadEnabled({ env: { ORC_EXP_CLI_LAZY_LOAD: 'false' } })).toBe(false);
    expect(resolveCliLazyLoadEnabled({ override: false })).toBe(false);

    await expect(preloadCliModules()).resolves.toBeUndefined();

    ensureBuiltDistBin();
    const isolatedHome = makeTempDir('orc-s188-c4-rollback-');

    const helpRes = runBuiltCli(['--help'], {
      ORC_HOME: isolatedHome,
      ORC_LANG: 'en-US',
      ORC_EXP_CLI_LAZY_LOAD: '0',
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('Usage: orc');
    expect(helpRes.stdout).toContain('usage');

    const versionRes = runBuiltCli(['--version'], {
      ORC_HOME: isolatedHome,
      ORC_EXP_CLI_LAZY_LOAD: '0',
    });
    expect(versionRes.status).toBe(0);
    expect(versionRes.stdout.trim()).toBe('0.1.0');
  });
});
