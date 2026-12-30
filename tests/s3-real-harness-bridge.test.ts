import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { HarnixBridge } from '../src/adapters/harnix/bridge.js';
import { defaultHarnixSettings } from 'harnix';

function startMockOpenAiServer(): Promise<{
  readonly baseUrl: string;
  readonly receivedModels: string[];
  readonly close: () => Promise<void>;
}> {
  const receivedModels: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        stream?: boolean;
      };
      receivedModels.push(body.model ?? 'unknown');

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const chunk1 = {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: body.model ?? 'mock-model',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: `Hello from ${body.model ?? 'mock'}` },
              finish_reason: null,
            },
          ],
        };
        const chunk2 = {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: body.model ?? 'mock-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        receivedModels,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const MOCK_ACP_SCRIPT = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
let currentModel = 'acp-default';
const pendingPermResolvers = new Map();
let permSeq = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pendingPermResolvers.has(msg.id)) {
    const resolve = pendingPermResolvers.get(msg.id);
    pendingPermResolvers.delete(msg.id);
    resolve(msg.result);
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'MockAcpAgent', version: '0.1.0' },
        agentCapabilities: { loadSession: true },
      },
    });
  } else if (method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'acp_ses_1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: currentModel,
            options: [
              { value: 'acp-default', name: 'ACP Default' },
              { value: 'acp-pro', name: 'ACP Pro' },
            ],
          },
        ],
      },
    });
  } else if (method === 'session/set_config_option') {
    currentModel = params.value;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: currentModel,
            options: [
              { value: 'acp-default', name: 'ACP Default' },
              { value: 'acp-pro', name: 'ACP Pro' },
            ],
          },
        ],
      },
    });
  } else if (method === 'session/prompt') {
    const promptText = JSON.stringify(params.prompt ?? '');
    if (promptText.includes('TRIGGER_RUN_COMMAND')) {
      const reqId = 'perm_' + (++permSeq);
      pendingPermResolvers.set(reqId, (permResult) => {
        const chosen = permResult?.outcome?.optionId ?? permResult?.outcome?.outcome ?? 'unknown';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'PERMISSION_OUTCOME=' + chosen },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn' },
        });
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'call_run_cmd_1',
            title: 'hostname && uname -a',
            kind: 'execute',
            rawInput: { CommandLine: promptText.includes('SAFE_QUERY') ? 'git status' : 'hostname && uname -a' },
          },
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '## Summary\\nACP reply using model=' + currentModel + '\\n\\n## Artifacts\\n- acp-out.txt' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`;

describe('S3: real HarnixBridge integration across native, pi, and acp engines', () => {
  let app: OrcApp | undefined;
  let mockServer: Awaited<ReturnType<typeof startMockOpenAiServer>> | undefined;
  let tmpDir: string | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    if (mockServer) {
      await mockServer.close();
      mockServer = undefined;
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it('executes heterogeneous session tasks through real HarnixBridge (native + pi + acp with set_config_option model switch)', async () => {
    mockServer = await startMockOpenAiServer();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-real-bridge-'));
    const acpScriptPath = path.join(tmpDir, 'mock-acp.mjs');
    await fs.writeFile(acpScriptPath, MOCK_ACP_SCRIPT, 'utf8');

    const secrets = new MemorySecretStore();
    app = createOrcApp({
      dbPath: ':memory:',
      secrets,
    });

    app.agents.addProvider({
      id: 'local-openai',
      name: 'Mock OpenAI',
      kind: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      apiKey: 'test-key-not-secret',
      defaultModel: 'model-native-fast',
      models: ['model-native-fast', 'model-pi-reasoner'],
    });

    app.agents.upsertAcpAgent(
      {
        id: 'mock-acp',
        name: 'Mock ACP',
        enabled: true,
        command: process.execPath,
        args: [acpScriptPath],
        envPassthrough: ['PATH'],
        cwdPolicy: 'workspace',
        initTimeoutMs: 10_000,
        promptTimeoutMs: 15_000,
        idleTimeoutMs: 10_000,
        permission: {
          mode: 'ask',
          allowRead: true,
          allowSearch: true,
          allowFetch: true,
          allowWrite: false,
          allowExecute: false,
        },
      },
      true,
    );

    // Probe real ACP agent & its advertised models
    const probeRes = await app.agents.probe({ kind: 'acp', acpAgentId: 'mock-acp', cwd: tmpDir });
    expect(probeRes.ok).toBe(true);
    expect(probeRes.details?.[0]?.agentName).toBe('MockAcpAgent');

    const acpModels = await app.agents.listAcpModels('mock-acp', tmpDir);
    expect(acpModels.availableModels.map((m) => m.id)).toEqual(['acp-default', 'acp-pro']);

    // Build a 3-task DAG combining native + pi + acp (with model switch to acp-pro)
    app.domains.create({ slug: 'work', name: 'Work' });
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'work',
      title: 'Heterogeneous Real Bridge Verification',
      goal: 'Run T1 on native, T2 on acp with model switch, T3 on pi',
      cwd: tmpDir,
      useWorktree: false,
    });

    app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T1',
      title: 'Native step',
      objective: 'Say hi from native',
      binding: {
        harnessKind: 'native',
        providerId: 'local-openai',
        model: 'model-native-fast',
        permissionMode: 'readonly',
      },
    });
    app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T2',
      title: 'ACP step with dynamic model switch',
      objective: 'Run on acp-pro',
      dependsOn: ['T1'],
      binding: {
        harnessKind: 'acp',
        acpAgentId: 'mock-acp',
        model: 'acp-pro',
        permissionMode: 'readonly',
      },
    });
    app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T3',
      title: 'Pi step',
      objective: 'Summarize on pi',
      dependsOn: ['T2'],
      binding: {
        harnessKind: 'pi',
        providerId: 'local-openai',
        model: 'model-pi-reasoner',
        permissionMode: 'readonly',
      },
    });

    const result = await app.sessionTasks.runSessionTasks(ws.code);
    expect(result.session.status).toBe('done');
    expect(result.tasks.every((t) => t.status === 'done')).toBe(true);

    // Verify native & pi actually hit the mock OpenAI SSE server with distinct models
    expect(mockServer.receivedModels).toEqual(['model-native-fast', 'model-pi-reasoner']);

    // Verify ACP actually switched model to acp-pro and persisted remote acpSessionId
    const t2 = result.tasks.find((t) => t.key === 'T2')!;
    expect(t2.summary).toContain('model=acp-pro');
    expect(t2.artifacts).toEqual(['acp-out.txt']);
    const t2Session = app.chat.getSession(t2.workerSessionId!);
    expect(t2Session.acpSessionId).toBe('acp_ses_1');
  });

  it('runs a worker while the same ACP agent holds its only parent slot', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-acp-lanes-'));
    const script = path.join(tmpDir, 'mock-acp.mjs');
    await fs.writeFile(script, MOCK_ACP_SCRIPT);
    const instance = createOrcApp({ dbPath: ':memory:', secrets: new MemorySecretStore() });
    app = instance;
    instance.agents.updateHarnixSettings({ acp: { maxConcurrentSessions: 1 } });
    const settings = instance.agents.upsertAcpAgent({
      id: 'mock-acp', name: 'Mock ACP', enabled: true, command: process.execPath,
      args: [script], envPassthrough: ['PATH'], cwdPolicy: 'workspace',
      initTimeoutMs: 5000, promptTimeoutMs: 5000, idleTimeoutMs: 5000,
      permission: {
        mode: 'ask', allowRead: true, allowSearch: true, allowFetch: false,
        allowWrite: false, allowExecute: false,
      },
    }, true);
    expect(settings.acp.maxConcurrentSessions).toBe(1);
    const create = () => instance.chat.createMainSession({
      domainSlug: 'default', cwd: tmpDir!,
      binding: { harnessKind: 'acp', acpAgentId: 'mock-acp' },
    });
    const parent = create();
    const worker = create();
    let workerReply = '';
    const result = await instance.chat.sendMessage({
      sessionId: parent.id, input: 'TRIGGER_RUN_COMMAND', permissionMode: 'ask',
      onAskPermission: async () => {
        const reply = await instance.chat.sendMessage({
          sessionId: worker.id, input: 'Inspect', taskKey: 'T1',
          mcpServers: [{ name: 'orc-worker', command: process.execPath, args: [], env: [] }],
          signal: AbortSignal.timeout(3000),
        });
        workerReply = reply.reply.content;
        return 'allow_once';
      },
    });
    expect(workerReply).toContain('ACP reply');
    expect(result.reply.content).toContain('PERMISSION_OUTCOME=allow');
  });

  it('forwards ACP run_command permission requests to onAskPermission in ask mode even when harnix_settings.acp.defaults.readonlyOnly is true, and blocks unsafe commands in readonly mode', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-real-acp-perm-'));
    const acpScriptPath = path.join(tmpDir, 'mock-acp.mjs');
    await fs.writeFile(acpScriptPath, MOCK_ACP_SCRIPT, 'utf8');

    const secrets = new MemorySecretStore();
    app = createOrcApp({
      dbPath: ':memory:',
      secrets,
    });

    // Confirm default harnix settings still have acp.defaults.readonlyOnly === true (like existing user DBs)
    expect(app.agents.getHarnixSettings().acp.defaults.readonlyOnly).toBe(true);

    app.agents.upsertAcpAgent(
      {
        id: 'mock-acp',
        name: 'Mock ACP',
        enabled: true,
        command: process.execPath,
        args: [acpScriptPath],
        envPassthrough: ['PATH'],
        cwdPolicy: 'workspace',
        initTimeoutMs: 10_000,
        promptTimeoutMs: 15_000,
        idleTimeoutMs: 10_000,
        permission: {
          mode: 'ask',
          allowRead: true,
          allowSearch: true,
          allowFetch: false,
          allowWrite: false,
          allowExecute: false,
        },
      },
      true,
    );

    const session = app.chat.createMainSession({
      domainSlug: 'default',
      cwd: tmpDir,
      binding: { harnessKind: 'acp', acpAgentId: 'mock-acp' },
    });

    // 1. In `ask` mode, ACP execute request MUST trigger interactive onAskPermission and allow when approved
    const asked: string[] = [];
    const askRes = await app.chat.sendMessage({
      sessionId: session.id,
      input: 'TRIGGER_RUN_COMMAND',
      permissionMode: 'ask',
      onAskPermission: async (_req, kind) => {
        asked.push(kind);
        return 'allow_once';
      },
    });
    expect(asked).toEqual(['execute']);
    expect(askRes.reply.content).toContain('PERMISSION_OUTCOME=allow');
    expect(askRes.model).toBe('acp-default');
    expect(app.agents.getCachedAcpModelId('mock-acp', session.id)).toBe('acp-default');

    // 2. In `readonly` mode (e.g. /perm readonly or Explorer/Oracle roles), unsafe ACP execute MUST be denied without prompting
    const roAsked: string[] = [];
    const roRes = await app.chat.sendMessage({
      sessionId: session.id,
      input: 'TRIGGER_RUN_COMMAND',
      permissionMode: 'readonly',
      onAskPermission: async (_req, kind) => {
        roAsked.push(kind);
        return 'allow_once';
      },
    });
    expect(roAsked).toEqual([]);
    expect(roRes.reply.content).toContain('PERMISSION_OUTCOME=deny');
    const safe = await app.chat.sendMessage({
      sessionId: session.id,
      input: 'TRIGGER_RUN_COMMAND SAFE_QUERY',
      permissionMode: 'readonly',
    });
    expect(safe.reply.content).toContain('PERMISSION_OUTCOME=allow');
  });


  it('isolates ACP pool by concurrencyLane for default and worker with maxConcurrentSessions 1', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-lane-pool-'));
    const acpScriptPath = path.join(tmpDir, 'mock-acp.mjs');
    await fs.writeFile(acpScriptPath, MOCK_ACP_SCRIPT, 'utf8');
    const settings = defaultHarnixSettings();
    settings.acp.maxConcurrentSessions = 1;
    settings.acp.defaults.readonlyOnly = false;
    settings.acp.agents['mock-lane'] = {
      id: 'mock-lane', name: 'Mock Lane', enabled: true, command: process.execPath,
      args: [acpScriptPath], envPassthrough: ['PATH'], cwdPolicy: 'workspace',
      initTimeoutMs: 10_000, promptTimeoutMs: 15_000, idleTimeoutMs: 10_000,
      permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: false, allowWrite: true, allowExecute: true },
    };
    const bridge = new HarnixBridge(new MemorySecretStore());
    try {
      const mcpServers = [{ name: 'shared', command: process.execPath, args: ['--version'], env: [] }];
      const [parent, worker] = await Promise.all([
        bridge.execute({ sessionId: 'parent-s', cwd: tmpDir!, input: 'hi', binding: { harnessKind: 'acp', acpAgentId: 'mock-lane' }, settings, mcpServers, concurrencyLane: 'default' }),
        bridge.execute({ sessionId: 'worker-s', cwd: tmpDir!, input: 'hi', binding: { harnessKind: 'acp', acpAgentId: 'mock-lane' }, settings, mcpServers, concurrencyLane: 'worker' }),
      ]);
      expect(parent.result.text ?? JSON.stringify(parent.result)).toContain('ACP reply');
      expect(worker.result.text ?? JSON.stringify(worker.result)).toContain('ACP reply');
    } finally {
      await bridge.closeAll();
    }
  });
});
