import { execFileSync, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { AgentPluginRegistry } from '../src/plugins/registry.js';
import type { AgentPluginContext } from '../src/plugins/types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_BIN_PATH = path.join(REPO_ROOT, 'dist', 'cli', 'bin.js');
const DIST_BRIDGE_BIN_PATH = path.join(REPO_ROOT, 'dist', 'cli', 'mcp-bridge-bin.js');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestIpcServer(): OrcIpcServer {
  const registry = new AgentPluginRegistry();
  registry.register({
    id: 'test-thin-bridge',
    name: 'Test Thin Bridge',
    description: 'Minimal plugin for thin mcp-bridge tests',
    modes: ['main'],
    createTools: () => [
      {
        pluginId: 'test-thin-bridge',
        name: 'ping_thin_bridge',
        description: 'Returns pong from live IPC server',
        tier: 'readonly',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: 'pong-thin-bridge', isError: false }),
      },
    ],
  });
  return new OrcIpcServer({
    registry,
    getContext: (): AgentPluginContext => ({
      mode: 'main',
      domainId: 'dom_test',
      domainSlug: 'test',
      sessionId: 'ses_test',
      cwd: REPO_ROOT,
      permissionMode: 'auto',
    }),
  });
}

function ensureBuiltDistBridge(): void {
  if (!fsSync.existsSync(DIST_BRIDGE_BIN_PATH)) {
    const tscBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
    execFileSync(tscBin, ['-p', 'tsconfig.json'], { cwd: REPO_ROOT, stdio: 'pipe' });
    fsSync.chmodSync(DIST_BIN_PATH, 0o755);
    fsSync.chmodSync(DIST_BRIDGE_BIN_PATH, 0o755);
  }
}

function collectJsRuntimeImports(entryFile: string): {
  readonly files: string[];
  readonly specifiers: string[];
} {
  const visited = new Set<string>();
  const specifiers: string[] = [];
  const queue = [path.resolve(entryFile)];

  const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gu;
  const dynamicImportPattern = /import\(\s*['"]([^'"]+)['"]\s*\)/gu;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const content = fsSync.readFileSync(current, 'utf8');
    for (const pattern of [importPattern, dynamicImportPattern]) {
      for (const match of content.matchAll(pattern)) {
        const spec = match[1];
        if (!spec) continue;
        specifiers.push(spec);
        if (spec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(current), spec);
          if (fsSync.existsSync(resolved)) {
            queue.push(resolved);
          }
        }
      }
    }
  }

  return { files: [...visited], specifiers };
}

function runBridgeProcess(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  lines: readonly string[],
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });
    for (const line of lines) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('S-172 Package B: thin standalone mcp-bridge-bin entrypoint', () => {
  it('buildMcpServerConfig prefers sibling mcp-bridge-bin.js next to bin.js and falls back when absent or non-bin.js', async () => {
    const ipc = createTestIpcServer();
    await ipc.start();
    try {
      const dirWithSibling = await makeTempDir('orc-mcp-bin-present-');
      const binWithSibling = path.join(dirWithSibling, 'bin.js');
      const siblingBridge = path.join(dirWithSibling, 'mcp-bridge-bin.js');
      await fs.writeFile(binWithSibling, '#!/usr/bin/env node\n', 'utf8');
      await fs.writeFile(siblingBridge, '#!/usr/bin/env node\n', 'utf8');

      const withSiblingCfg = ipc.buildMcpServerConfig(binWithSibling, {
        sessionCode: 'S-172',
        taskKey: 'T1',
      });
      expect(withSiblingCfg.name).toBe('orc-worker');
      expect(withSiblingCfg.command).toBe(process.execPath);
      expect(withSiblingCfg.args).toEqual([siblingBridge]);

      const dirWithoutSibling = await makeTempDir('orc-mcp-bin-absent-');
      const binWithoutSibling = path.join(dirWithoutSibling, 'bin.js');
      await fs.writeFile(binWithoutSibling, '#!/usr/bin/env node\n', 'utf8');

      const withoutSiblingCfg = ipc.buildMcpServerConfig(binWithoutSibling);
      expect(withoutSiblingCfg.args).toEqual([binWithoutSibling, 'mcp-bridge']);

      // Dev .ts entrypoint must still use fallback even when mcp-bridge-bin.js exists alongside it
      const tsBin = path.join(dirWithSibling, 'bin.ts');
      await fs.writeFile(tsBin, '// dev ts entrypoint\n', 'utf8');
      const tsCfg = ipc.buildMcpServerConfig(tsBin);
      expect(tsCfg.args).toEqual([tsBin, 'mcp-bridge']);

      // Custom binary names must preserve exact fallback
      const customCfg = ipc.buildMcpServerConfig('/usr/local/bin/orc');
      expect(customCfg.args).toEqual(['/usr/local/bin/orc', 'mcp-bridge']);
    } finally {
      await ipc.close();
    }
  });

  it('spawns dist/cli/mcp-bridge-bin.js end-to-end against live OrcIpcServer and stays minimal', async () => {
    ensureBuiltDistBridge();

    // Verify dist/cli/mcp-bridge-bin.js is executable and starts with shebang
    const stat = await fs.stat(DIST_BRIDGE_BIN_PATH);
    expect((stat.mode & 0o111) !== 0).toBe(true);
    const builtSource = await fs.readFile(DIST_BRIDGE_BIN_PATH, 'utf8');
    expect(builtSource.startsWith('#!/usr/bin/env node\n')).toBe(true);

    // Verify runtime import graph of built thin entrypoint excludes heavy dependencies
    const graph = collectJsRuntimeImports(DIST_BRIDGE_BIN_PATH);
    expect(graph.files.length).toBeLessThanOrEqual(4);
    for (const spec of graph.specifiers) {
      expect(spec).not.toMatch(/commander|node:sqlite|harnix|pi-tui|\/tui\/|orc-app|orc-ipc-server/u);
      if (!spec.startsWith('.')) {
        expect(spec.startsWith('node:')).toBe(true);
      }
    }

    // Verify source files keep minimal runtime imports
    const srcEntry = await fs.readFile(path.join(REPO_ROOT, 'src', 'cli', 'mcp-bridge-bin.ts'), 'utf8');
    expect(srcEntry).not.toMatch(/commander|node:sqlite|harnix|tui|orc-app/u);

    // Live stdio JSON-RPC initialize + tools/list + tools/call
    const ipc = createTestIpcServer();
    await ipc.start();
    try {
      const cfg = ipc.buildMcpServerConfig(DIST_BIN_PATH, { workSessionId: 'ws_172' });
      expect(cfg.args).toEqual([DIST_BRIDGE_BIN_PATH]);

      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv['ORC_IPC_URL'];
      delete childEnv['ORC_IPC_TOKEN'];
      delete childEnv['ORC_IPC_CONFIG'];
      delete childEnv['ORC_IPC_SESSION_ID'];
      delete childEnv['ORC_IPC_WORK_SESSION_ID'];
      delete childEnv['ORC_IPC_SESSION_CODE'];
      delete childEnv['ORC_IPC_TASK_KEY'];
      delete childEnv['ORC_MCP_SERVER_NAME'];
      for (const entry of cfg.env) {
        childEnv[entry.name] = entry.value;
      }

      const result = await runBridgeProcess(cfg.command, cfg.args, childEnv, [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05' },
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'ping_thin_bridge', arguments: {} },
        }),
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');

      const responses = result.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> });

      const initResp = responses.find((r) => r.id === 1);
      expect(initResp?.result?.['capabilities']).toEqual({ tools: {} });
      expect((initResp?.result?.['serverInfo'] as { name?: string })?.name).toBe('orc-session');

      const listResp = responses.find((r) => r.id === 2);
      const tools = (listResp?.result?.['tools'] as Array<{ name: string }>) ?? [];
      expect(tools.map((t) => t.name)).toContain('ping_thin_bridge');

      const callResp = responses.find((r) => r.id === 3);
      expect(callResp?.result).toEqual({
        content: [{ type: 'text', text: 'pong-thin-bridge' }],
        isError: false,
      });
    } finally {
      await ipc.close();
    }
  });

  it('exits with code 1 and stderr message when IPC session env is missing', async () => {
    ensureBuiltDistBridge();
    const cleanEnv: NodeJS.ProcessEnv = { PATH: process.env['PATH'] };
    const result = await runBridgeProcess(process.execPath, [DIST_BRIDGE_BIN_PATH], cleanEnv, []);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/No active orc IPC session detected/u);
  });
});
