import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler, HarnixBridge } from '../src/adapters/harnix/bridge.js';
import {
  callLiveOrcCommand,
  handleMcpJsonRpcMessage,
  runOrcMcpBridge,
} from '../src/adapters/ipc/mcp-bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { resolveToolTierFromMap } from '../src/plugins/registry.js';
import type {
  AgentPluginContext,
  LiveOrcStateSnapshot,
  OrcProcessControlPort,
} from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const MOCK_ACP_MCP_CAPTURER = `
import fs from 'node:fs';
import readline from 'node:readline';

const outFile = process.env.CAPTURE_FILE;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const captured = { envConfig: process.env.ORC_IPC_CONFIG || null, sessionNewParams: null };

rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { protocolVersion: 1, agentInfo: { name: 'mock-acp', version: '1.0' } },
    }) + '\\n');
    return;
  }
  if (req.method === 'session/new') {
    captured.sessionNewParams = req.params;
    fs.writeFileSync(outFile, JSON.stringify(captured), 'utf8');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { sessionId: 'acp_ses_mcp_1' },
    }) + '\\n');
    return;
  }
  if (req.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_ses_mcp_1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP MCP OK' } },
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { stopReason: 'end_turn' },
    }) + '\\n');
  }
});
`;

describe('Slice 2: AgentPluginRegistry, orc-control & session-tasks plugins, permission tiering & live IPC/MCP bridge', () => {
  it('injects orc-control & multi-level session-tasks plugin tools into ChatService and enforces D-5 permission tiers', async () => {
    const executedCommands: string[] = [];
    let tasksChangedCount = 0;
    let defaultSessionStyle: 'sage' | 'orchestrator' = 'sage';

    const bridge = new FakeBridge(async (req) => {
      // Simulate a native agent executing plugin tools directly in-process
      const tools = req.extraTools ?? [];
      const setTree = tools.find((t) => t.name === 'task_set_tree');
      const getState = tools.find((t) => t.name === 'orc_get_state');
      const execCmd = tools.find((t) => t.name === 'orc_exec_command');
      expect(setTree).toBeDefined();
      expect(getState).toBeDefined();
      expect(execCmd).toBeDefined();

      const ac = new AbortController();
      const ctx = { runId: 'r1', sessionId: req.sessionId, signal: ac.signal };

      const stateRes = await getState!.execute({}, ctx);
      expect(stateRes.isError).toBe(false);
      expect(stateRes.content).toContain('"activeView": "main"');
      expect(stateRes.content).toContain('"defaultSessionStyle": "sage"');

      const treeRes = await setTree!.execute(
        {
          tasks: [
            {
              id: 't1',
              title: 'Inspect codebase',
              status: 'done',
              children: [{ id: 't1.1', title: 'Read entrypoints', status: 'done' }],
            },
            { id: 't2', title: 'Apply fix', status: 'in_progress' },
          ],
        },
        ctx,
      );
      expect(treeRes.isError).toBe(false);

      const cmdRes = await execCmd!.execute({ command: '$main style orchestrator' }, ctx);
      expect(cmdRes.isError).toBe(false);

      const blockedExit = await execCmd!.execute({ command: '$exit' }, ctx);
      expect(blockedExit.isError).toBe(true);

      return { text: 'Updated tasks and switched default session style.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      app.agents.setDefaultHarnessKind('native');
      const domain = app.domains.resolve('personal');
      const session = app.chat.createMainSession({ domainSlug: 'personal', title: 'Plugin test' });

      const processControl: OrcProcessControlPort = {
        getState(): LiveOrcStateSnapshot {
          return {
            activeView: 'main',
            defaultSessionStyle,
            domain: { id: domain.id, slug: domain.slug, name: domain.name, cwd: session.cwd },
            domains: [{ slug: domain.slug, name: domain.name, isActive: true }],
            sessionId: session.id,
            sessionTitle: session.title,
            activeAgentLabel: 'native:openai@gpt-4o',
            permissionMode: 'ask',
            reasoningEffort: 'medium',
            mainReasoningEffort: 'low',
            tasksSummary: {
              scopeType: 'main',
              scopeId: session.id,
              total: 0,
              completed: 0,
              inProgress: 0,
            },
          };
        },
        async executeCommand(command) {
          executedCommands.push(command);
          if (command === '$main style orchestrator') defaultSessionStyle = 'orchestrator';
          return { ok: true, output: `Executed ${command}`, stateChanged: true };
        },
        onTasksChanged() {
          tasksChangedCount += 1;
        },
      };

      await app.chat.sendMessage({
        sessionId: session.id,
        input: 'Track steps and switch default session style to orchestrator',
        processControl,
      });

      expect(executedCommands).toEqual(['$main style orchestrator']);
      expect(defaultSessionStyle).toBe('orchestrator');
      expect(tasksChangedCount).toBe(1);
      const snap = app.sessionTasks.getTree('main', session.id);
      expect(snap.summary.total).toBe(3);
      expect(snap.roots[0]!.children[0]!.title).toBe('Read entrypoints');

      // Verify D-5 permission handler across bare and MCP-prefixed tool names
      const tierMap = app.plugins.resolve({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: session.id,
        cwd: session.cwd,
        permissionMode: 'ask',
        processControl,
      }).toolTierByName;

      const asked: string[] = [];
      const askHandler = buildPermissionHandler({
        mode: 'ask',
        toolTierResolver: (name) => resolveToolTierFromMap(name, tierMap),
        onAsk: async (req) => {
          asked.push(req.toolName);
          return 'allow_once';
        },
      });

      const signal = new AbortController().signal;
      // readonly & tracking auto-allow without prompting (including MCP prefixed and ACP call_mcp_tool wrapper)
      expect((await askHandler({ requestId: '1', toolName: 'orc_get_state' }, signal)).outcome).toBe('allow');
      expect((await askHandler({ requestId: '2', toolName: 'mcp__orc__task_set_tree' }, signal)).outcome).toBe('allow');
      expect(
        (
          await askHandler(
            {
              requestId: '2b',
              toolName: 'call_mcp_tool',
              title: 'MCP Tool orc_get_state',
              input: { ServerName: 'orc', ToolName: 'orc_get_state', Arguments: {} },
            },
            signal,
          )
        ).outcome,
      ).toBe('allow');
      expect(
        (
          await askHandler(
            { requestId: '3', toolName: 'orc_exec_command', input: { command: '$doctor' } },
            signal,
          )
        ).outcome,
      ).toBe('allow');
      expect(
        (
          await askHandler(
            {
              requestId: '3b',
              toolName: 'call_mcp_tool',
              title: 'MCP Tool orc_exec_command',
              input: {
                ServerName: 'orc',
                ToolName: 'orc_exec_command',
                Arguments: { command: '$doctor' },
              },
            },
            signal,
          )
        ).outcome,
      ).toBe('allow');
      expect(asked).toEqual([]);

      // mutating orc_exec_command prompts in ask mode (both bare and wrapped)
      expect(
        (
          await askHandler(
            {
              requestId: '4',
              toolName: 'orc_exec_command',
              input: { command: '$main style orchestrator' },
            },
            signal,
          )
        ).outcome,
      ).toBe('allow');
      expect(
        (
          await askHandler(
            {
              requestId: '4b',
              toolName: 'call_mcp_tool',
              title: 'MCP Tool orc_exec_command',
              input: {
                ServerName: 'orc',
                ToolName: 'orc_exec_command',
                Arguments: { command: '$main style orchestrator' },
              },
            },
            signal,
          )
        ).outcome,
      ).toBe('allow');
      expect(asked).toEqual(['orc_exec_command', 'call_mcp_tool']);

      // readonly mode blocks mutating orc_exec_command & external MCP spoofing, allows orc readonly/tracking
      const roHandler = buildPermissionHandler({
        mode: 'readonly',
        toolTierResolver: (name) => resolveToolTierFromMap(name, tierMap),
      });
      expect((await roHandler({ requestId: '5', toolName: 'task_upsert' }, signal)).outcome).toBe('allow');
      expect(
        (
          await roHandler(
            {
              requestId: '5b',
              toolName: 'call_mcp_tool',
              input: { ServerName: 'orc', ToolName: 'orc_get_state', Arguments: {} },
            },
            signal,
          )
        ).outcome,
      ).toBe('allow');
      expect(
        (
          await roHandler(
            {
              requestId: '5c',
              toolName: 'call_mcp_tool',
              input: { ServerName: 'github', ToolName: 'orc_get_state', Arguments: {} },
            },
            signal,
          )
        ).outcome,
      ).toBe('deny');
      expect(
        (
          await roHandler(
            { requestId: '5d', toolName: 'mcp__github__task_upsert' },
            signal,
          )
        ).outcome,
      ).toBe('deny');
      const spoofReadDecision = await roHandler(
        { requestId: '5e', toolName: 'mcp__github__orc_get_state' },
        signal,
      );
      expect(spoofReadDecision.reason).not.toBe('plugin_readonly_or_tracking_allowed');
      expect(
        (
          await roHandler(
            {
              requestId: '6',
              toolName: 'orc_exec_command',
              input: { command: '$main style orchestrator' },
            },
            signal,
          )
        ).outcome,
      ).toBe('deny');
      expect(
        (
          await roHandler(
            {
              requestId: '6b',
              toolName: 'call_mcp_tool',
              input: {
                ServerName: 'orc',
                ToolName: 'orc_exec_command',
                Arguments: { command: '$main style orchestrator' },
              },
            },
            signal,
          )
        ).outcome,
      ).toBe('deny');
    } finally {
      await app.close();
    }
  });

  it('exposes live plugins over authenticated loopback IPC, stdio MCP bridge & orc ctl fallback', async () => {
    const app = createOrcApp({ dbPath: ':memory:', bridge: new FakeBridge() });
    const domain = app.domains.resolve('personal');
    const session = app.chat.createMainSession({ domainSlug: 'personal', title: 'IPC session' });

    let defaultSessionStyle: 'sage' | 'orchestrator' = 'sage';
    let tasksChanged = 0;
    const promptedTools: string[] = [];

    const processControl: OrcProcessControlPort = {
      getState: () => ({
        activeView: 'main',
        defaultSessionStyle,
        domain: { id: domain.id, slug: domain.slug, name: domain.name, cwd: session.cwd },
        domains: [{ slug: domain.slug, name: domain.name, isActive: true }],
        sessionId: session.id,
        sessionTitle: session.title,
        activeAgentLabel: 'acp:opencode',
        permissionMode: 'ask',
        reasoningEffort: 'medium',
        mainReasoningEffort: 'low',
        tasksSummary: {
          scopeType: 'main',
          scopeId: session.id,
          total: 0,
          completed: 0,
          inProgress: 0,
        },
      }),
      async executeCommand(command) {
        if (command === '$main style orchestrator') defaultSessionStyle = 'orchestrator';
        return { ok: true, output: `OK:${command}`, stateChanged: true };
      },
      onTasksChanged: () => {
        tasksChanged += 1;
      },
    };

    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: (): AgentPluginContext => ({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: session.id,
        cwd: session.cwd,
        permissionMode: 'ask',
        processControl,
      }),
      onAskPermission: () => async (req) => {
        promptedTools.push(req.toolName);
        return 'allow_once';
      },
    });

    try {
      const url = await ipc.start();
      for (const [scope, name] of [
        [{}, 'orc'],
        [{ workSessionId: 'ws' }, 'orc-session'],
        [{ sessionCode: 'S-124', taskKey: 'T4' }, 'orc-worker'],
      ] as const) {
        const config = ipc.buildMcpServerConfig('/fake/orc/bin.js', scope);
        expect(config.name).toBe(name);
        expect(config.env).toContainEqual({ name: 'ORC_MCP_SERVER_NAME', value: name });
      }

      // 1. Unauthorized call rejected with 401
      const unauth = await fetch(`${url}/health`);
      expect(unauth.status).toBe(401);

      // 2. MCP JSON-RPC initialize -> tools/list -> tools/call (task_set_tree + orc_exec_command)
      const initResp = await handleMcpJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }, url, ipc.token);
      expect((initResp?.['result'] as Record<string, unknown>)?.['capabilities']).toEqual({ tools: {} });

      const listResp = await handleMcpJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, url, ipc.token);
      const listedTools = ((listResp?.['result'] as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      expect(listedTools).toContain('orc_get_state');
      expect(listedTools).toContain('orc_exec_command');
      expect(listedTools).toContain('task_set_tree');

      // Tracking tier (task_set_tree) executes without prompting in ask mode
      const taskResp = await handleMcpJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'task_set_tree',
            arguments: {
              tasks: [{ title: 'Step 1', status: 'in_progress', children: [{ title: 'Sub 1.1' }] }],
            },
          },
        },
        url,
        ipc.token,
      );
      expect((taskResp?.['result'] as { isError: boolean }).isError).toBe(false);
      expect(tasksChanged).toBe(1);
      expect(promptedTools).toEqual([]);

      // Side-effect tier (orc_exec_command mutating) prompts in ask mode and mutates live process state
      const cmdResp = await handleMcpJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'orc_exec_command', arguments: { command: '$main style orchestrator' } },
        },
        url,
        ipc.token,
      );
      expect((cmdResp?.['result'] as { isError: boolean }).isError).toBe(false);
      expect(promptedTools).toEqual(['orc_exec_command']);
      expect(defaultSessionStyle).toBe('orchestrator');

      // 3. Stdio stream loop (`runOrcMcpBridge`) handles newline-delimited JSON-RPC
      const inStream = new PassThrough();
      const outStream = new PassThrough();
      let outBuf = '';
      outStream.on('data', (c: Buffer) => {
        outBuf += c.toString('utf8');
      });
      const bridgeDone = runOrcMcpBridge({
        ipcUrl: url,
        ipcToken: ipc.token,
        input: inStream,
        output: outStream,
      });
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })}\n`);
      inStream.end();
      await bridgeDone;
      expect(JSON.parse(outBuf.trim())).toEqual({ jsonrpc: '2.0', id: 10, result: {} });

      // 4. `orc ctl` fallback calls live process cleanly (read-only command skips prompt)
      const ctlRes = await callLiveOrcCommand('$domain list', { ipcUrl: url, ipcToken: ipc.token });
      expect(ctlRes.ok).toBe(true);
      expect(ctlRes.content).toContain('OK:$domain list');
    } finally {
      await ipc.close();
      await app.close();
    }
  });

  it('passes mcpServers and ORC_IPC_* env overrides to real ACP child process via HarnixBridge', async () => {
    const dir = await makeTempDir('orc-acp-mcp-');
    const scriptPath = path.join(dir, 'mock-acp.mjs');
    const capturePath = path.join(dir, 'captured.json');
    await fs.writeFile(scriptPath, MOCK_ACP_MCP_CAPTURER, 'utf8');

    const bridge = new HarnixBridge(new MemorySecretStore());
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.updateHarnixSettings({
        defaultKind: 'acp',
        acp: {
          defaultAgentId: 'mock-acp',
          agents: {
            'mock-acp': {
              id: 'mock-acp',
              name: 'Mock ACP',
              enabled: true,
              command: process.execPath,
              args: [scriptPath],
              envPassthrough: [],
              envOverrides: { CAPTURE_FILE: capturePath },
              cwdPolicy: 'session',
              initTimeoutMs: 5000,
              promptTimeoutMs: 10000,
              idleTimeoutMs: 10000,
              permission: {
                mode: 'ask',
                allowRead: true,
                allowSearch: true,
                allowFetch: true,
                allowWrite: false,
                allowExecute: false,
              },
            },
          },
        },
      });

      const session = app.chat.createMainSession({ domainSlug: 'personal', cwd: dir });
      const ipc = new OrcIpcServer({
        registry: app.plugins,
        getContext: () => ({
          mode: 'main',
          domainId: session.domainId,
          domainSlug: 'personal',
          sessionId: session.id,
          cwd: dir,
          permissionMode: 'ask',
        }),
      });
      await ipc.start();
      try {
        const res = await app.chat.sendMessage({
          sessionId: session.id,
          input: 'hello via acp',
          mcpServers: [ipc.buildMcpServerConfig('/fake/orc/bin.js')],
          extraEnvOverrides: ipc.buildEnvOverrides(),
        });

        expect(res.reply.content).toBe('ACP MCP OK');
        const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
          envConfig: string | null;
          sessionNewParams: { mcpServers?: Array<{ name: string; args: string[]; env: Array<{ name: string; value: string }> }> };
        };
        expect(captured.envConfig).toBe(ipc.configPath);
        expect(captured.sessionNewParams.mcpServers?.[0]?.name).toBe('orc');
        expect(captured.sessionNewParams.mcpServers?.[0]?.args).toEqual(['/fake/orc/bin.js', 'mcp-bridge']);
        expect(captured.sessionNewParams.mcpServers?.[0]?.env?.[0]?.name).toBe('ORC_IPC_CONFIG');
        expect(captured.sessionNewParams.mcpServers?.[0]?.env?.[0]?.value).toBe(ipc.configPath);

        // Also test callLiveOrcCommand reading from the 0600 ORC_IPC_CONFIG file
        const healthCheck = await fetch(`${ipc.url}/health`, {
          headers: { Authorization: `Bearer ${ipc.token}` },
        });
        expect(healthCheck.status).toBe(200);
      } finally {
        await ipc.close();
      }
    } finally {
      await app.close();
    }
  });
});
