import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import type {
  AcpSessionModelsState,
  HarnessEvent,
  HarnessUsage,
} from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AcpModelDiskCache,
  mergeLocalAndLiveAcpModels,
  readLocalAcpAgentModels,
} from '../src/adapters/acp/local-acp-models.js';
import { ModelsDevCatalog } from '../src/adapters/catalog/models-dev-catalog.js';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { formatTokenCount } from '../src/cli/tui/theme.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string): string => s.replace(ANSI_RE, '');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 120, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }

  sendInput(data: string): void {
    this.onInput?.(data);
  }

  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (err: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

interface UsageHandlerOutput {
  readonly text: string;
  readonly usage?: HarnessUsage;
  readonly events?: readonly HarnessEvent[];
  readonly acpModels?: AcpSessionModelsState;
}

class UsageAwareFakeBridge extends FakeBridge {
  private readonly usageHandler?: (
    req: ExecuteAgentRequest,
    callIndex: number,
  ) => Promise<UsageHandlerOutput>;
  private readonly liveAcpModelsByAgent = new Map<string, AcpSessionModelsState>();

  constructor(
    usageHandler?: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<UsageHandlerOutput>,
  ) {
    super();
    this.usageHandler = usageHandler;
  }

  setLiveAcpModels(acpAgentId: string, state: AcpSessionModelsState): void {
    this.liveAcpModelsByAgent.set(acpAgentId, state);
  }

  override getCachedAcpModels(acpAgentId: string): AcpSessionModelsState | undefined {
    return this.liveAcpModelsByAgent.get(acpAgentId);
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    if (!this.usageHandler) {
      return super.execute(request);
    }
    const callIndex = this.calls.length;
    this.calls.push(request);
    const out = await this.usageHandler(request, callIndex);

    if (request.onEvent) {
      for (const ev of out.events ?? []) {
        await request.onEvent(ev);
      }
      if (out.text) {
        await request.onEvent({
          type: 'text.delta',
          runId: `fake_run_${callIndex}`,
          timestamp: new Date().toISOString(),
          text: out.text,
        });
      }
    }

    const usage: HarnessUsage = out.usage ?? {
      turns: 1,
      toolCalls: 0,
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
    };

    return {
      result: {
        runId: `fake_run_${callIndex}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage,
      },
      ...(request.binding.harnessKind === 'acp'
        ? { remoteAcpSessionId: `remote_${request.sessionId}` }
        : {}),
      ...(out.acpModels ? { acpModels: out.acpModels } : {}),
      warnings: [],
    };
  }
}

function seedOpenAiProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'o3-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('S-148.1: ChatService.getSessionUsageSummary', () => {
  it('uses latest own turn contextTokens without accumulating while totalTokens remains cumulative', async () => {
    const dir = await makeTempDir('orc-s148-summary-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, orcHome: path.join(dir, '.orc'), bridge: new FakeBridge() });
    try {
      const session = app.chat.createMainSession({ cwd: dir });
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: 'turn 1',
        usage: {
          inputTokens: 10_000,
          outputTokens: 500,
          totalTokens: 10_500,
          contextTokens: 10_500,
          contextWindow: 128_000,
          turns: 1,
          toolCalls: 1,
        },
      });
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: 'turn 2',
        usage: {
          inputTokens: 15_000,
          outputTokens: 800,
          totalTokens: 15_800,
          contextTokens: 15_800,
          contextWindow: 128_000,
          turns: 1,
          toolCalls: 2,
        },
      });
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: 'turn 3',
        usage: {
          inputTokens: 19_000,
          outputTokens: 600,
          totalTokens: 19_600,
          contextTokens: 19_600,
          turns: 1,
          toolCalls: 0,
        },
      });

      const summary = app.chat.getSessionUsageSummary(session.id);
      expect(summary.contextTokens).toBe(19_600);
      expect(summary.contextWindow).toBe(128_000);
      expect(summary.totalTokens).toBe(10_500 + 15_800 + 19_600);
      expect(summary.inputTokens).toBe(44_000);
      expect(summary.outputTokens).toBe(1_900);
      expect(summary.turns).toBe(3);
      expect(summary.toolCalls).toBe(3);
    } finally {
      await app.close();
    }
  });

  it('falls back to latest single-message totalTokens (not sum) for legacy records without contextTokens', async () => {
    const dir = await makeTempDir('orc-s148-legacy-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, orcHome: path.join(dir, '.orc'), bridge: new FakeBridge() });
    try {
      const session = app.chat.createMainSession({ cwd: dir });
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: 'legacy turn 1',
        usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1_000, turns: 1 },
      });
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: 'legacy turn 2',
        usage: { inputTokens: 1_500, outputTokens: 400, totalTokens: 1_900, turns: 1 },
      });

      const summary = app.chat.getSessionUsageSummary(session.id);
      expect(summary.contextTokens).toBe(1_900);
      expect(summary.totalTokens).toBe(2_900);
    } finally {
      await app.close();
    }
  });

  it('strictly isolates externalContext (@role / @council) delegated messages and runs from parent contextTokens/contextWindow', async () => {
    const dir = await makeTempDir('orc-s148-external-');
    const bridge = new UsageAwareFakeBridge(async (req) => ({
      text: `delegated reply for ${req.input}`,
      usage: {
        turns: 1,
        toolCalls: 0,
        inputTokens: 90_000,
        outputTokens: 5_000,
        totalTokens: 95_000,
        contextTokens: 95_000,
        contextWindow: 1_048_576,
      },
    }));
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge,
    });
    try {
      seedOpenAiProvider(app);
      const session = app.chat.createMainSession({ cwd: dir });

      // Parent's own turn
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: 'parent own turn',
        usage: {
          inputTokens: 11_000,
          outputTokens: 1_000,
          totalTokens: 12_000,
          contextTokens: 12_000,
          contextWindow: 128_000,
        },
      });

      // Real @role delegation persisted onto parent session
      await app.delegations.runSpecialist('oracle', 'check architecture', {
        parentSessionId: session.id,
        persistToSessionId: session.id,
        cwd: dir,
      });

      // Explicit @council externalContext message & run persisted onto parent session
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: '[Council:default]',
        usage: {
          inputTokens: 80_000,
          outputTokens: 4_000,
          totalTokens: 84_000,
          contextTokens: 84_000,
          contextWindow: 200_000,
          externalContext: true,
        },
      });
      const councilRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'native',
        agentRef: 'council:default',
        model: 'gpt-4o',
      });
      app.store.finishRun(councilRun.id, {
        status: 'completed',
        usage: {
          inputTokens: 80_000,
          outputTokens: 4_000,
          totalTokens: 84_000,
          contextTokens: 84_000,
          contextWindow: 200_000,
          externalContext: true,
        },
      });

      // Verify DelegationService stamped externalContext: true on persisted message and run
      const persistedMsgs = app.store.listMessages(session.id);
      const oracleMsg = persistedMsgs.find((m) => m.content.includes('delegated reply'));
      expect(oracleMsg?.usage?.externalContext).toBe(true);
      expect(oracleMsg?.usage?.contextTokens).toBeUndefined();
      expect(oracleMsg?.usage?.contextWindow).toBeUndefined();

      const summary = app.chat.getSessionUsageSummary(session.id);
      expect(summary.contextTokens).toBe(12_000);
      expect(summary.contextWindow).toBe(128_000);
      // Cumulative totalTokens still reflects all messages in transcript
      expect(summary.totalTokens).toBe(12_000 + 95_000 + 84_000);
    } finally {
      await app.close();
    }
  });

  it('falls back to latest own runs.usage_json when empty reply skips message persistence while excluding external/delegation runs', async () => {
    const dir = await makeTempDir('orc-s148-empty-fallback-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge: new FakeBridge(),
    });
    try {
      const session = app.chat.createMainSession({ cwd: dir });

      // Own run finished with valid context usage, but assistant message was skipped (empty reply)
      const ownRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'acp',
        agentRef: 'acp:agy',
        model: 'gemini-3-pro',
      });
      app.store.finishRun(ownRun.id, {
        status: 'completed',
        usage: {
          inputTokens: 30_000,
          outputTokens: 100,
          totalTokens: 30_100,
          contextTokens: 30_100,
          contextWindow: 1_048_576,
        },
      });

      // Newer externalContext delegation run on same session must be excluded
      const externalRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });
      app.store.finishRun(externalRun.id, {
        status: 'completed',
        usage: {
          inputTokens: 70_000,
          outputTokens: 2_000,
          totalTokens: 72_000,
          contextTokens: 72_000,
          contextWindow: 200_000,
          externalContext: true,
        },
      });

      // Newer council run (even without externalContext flag) must also be excluded
      const legacyCouncilRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'native',
        agentRef: 'council:fast',
      });
      app.store.finishRun(legacyCouncilRun.id, {
        status: 'completed',
        usage: {
          contextTokens: 88_000,
          contextWindow: 500_000,
        },
      });

      expect(app.store.listMessages(session.id)).toHaveLength(0);
      const summary = app.chat.getSessionUsageSummary(session.id);
      expect(summary.contextTokens).toBe(30_100);
      expect(summary.contextWindow).toBe(1_048_576);
    } finally {
      await app.close();
    }
  });

  it('skips zero contextTokens placeholder messages during reverse scan and falls back to earlier valid message or runs', async () => {
    const dir = await makeTempDir('orc-s148-zero-placeholder-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge: new FakeBridge(),
    });
    try {
      // Case 1: newer message has contextTokens: 0 placeholder -> must fall back to earlier valid message
      const sessionA = app.chat.createMainSession({ cwd: dir, title: 'Zero placeholder fallback' });
      app.store.appendMessage({
        sessionId: sessionA.id,
        role: 'assistant',
        content: 'valid earlier turn',
        usage: {
          inputTokens: 17_500,
          outputTokens: 1_000,
          totalTokens: 18_500,
          contextTokens: 18_500,
          contextWindow: 128_000,
        },
      });
      app.store.appendMessage({
        sessionId: sessionA.id,
        role: 'assistant',
        content: 'interrupted placeholder frame',
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          contextTokens: 0,
        },
      });

      const summaryA = app.chat.getSessionUsageSummary(sessionA.id);
      expect(summaryA.contextTokens).toBe(18_500);
      expect(summaryA.contextWindow).toBe(128_000);

      // Case 2: only own message has contextTokens: 0 -> falls through to own runs fallback
      const sessionB = app.chat.createMainSession({ cwd: dir, title: 'Zero placeholder runs fallback' });
      const runB = app.store.createRun({
        sessionId: sessionB.id,
        harnessKind: 'native',
        agentRef: 'openai',
        model: 'gpt-4o',
      });
      app.store.finishRun(runB.id, {
        status: 'completed',
        usage: {
          inputTokens: 21_000,
          outputTokens: 1_000,
          totalTokens: 22_000,
          contextTokens: 22_000,
          contextWindow: 200_000,
        },
      });
      app.store.appendMessage({
        sessionId: sessionB.id,
        role: 'assistant',
        content: 'placeholder frame only',
        usage: {
          contextTokens: 0,
        },
      });

      const summaryB = app.chat.getSessionUsageSummary(sessionB.id);
      expect(summaryB.contextTokens).toBe(22_000);
      expect(summaryB.contextWindow).toBe(200_000);
    } finally {
      await app.close();
    }
  });
});

describe('S-148.2: local-acp-models.ts contextWindow extraction & merge', () => {
  it('extracts contextWindow from codex, opencode, kimi, qoder/qoder-cn, and cursor-agent local configs', async () => {
    const homeDir = await makeTempDir('orc-s148-local-acp-');

    // 1. Codex: context_window * effective_context_window_percent / 100
    await fs.mkdir(path.join(homeDir, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.codex', 'config.toml'),
      'model = "gpt-5.3-codex"\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(homeDir, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.3-codex',
            display_name: 'GPT-5.3 Codex',
            visibility: 'list',
            priority: 1,
            context_window: 272000,
            effective_context_window_percent: 95,
          },
          {
            slug: 'codex-raw',
            display_name: 'Codex Raw',
            visibility: 'list',
            priority: 2,
            context_window: 200000,
          },
        ],
      }),
      'utf8',
    );
    const codex = readLocalAcpAgentModels('codex', homeDir);
    expect(codex?.availableModels.find((m) => m.id === 'gpt-5.3-codex')?.contextWindow).toBe(
      258400,
    );
    expect(codex?.availableModels.find((m) => m.id === 'codex-raw')?.contextWindow).toBe(200000);

    // 2. OpenCode: provider.<prov>.models.<id>.limit.context
    await fs.mkdir(path.join(homeDir, '.config', 'opencode'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        model: 'anthropic/claude-sonnet-4',
        provider: {
          anthropic: {
            name: 'Anthropic',
            models: {
              'claude-sonnet-4': {
                name: 'Claude Sonnet 4',
                limit: { context: 200000, output: 64000 },
              },
            },
          },
        },
      }),
      'utf8',
    );
    const opencode = readLocalAcpAgentModels('opencode', homeDir);
    expect(
      opencode?.availableModels.find((m) => m.id === 'anthropic/claude-sonnet-4')?.contextWindow,
    ).toBe(200000);

    // 3. Kimi: [models."..."] max_context_size
    await fs.mkdir(path.join(homeDir, '.kimi'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.kimi', 'config.toml'),
      [
        'default_model = "kimi-k2"',
        '',
        '[models."kimi-k2"]',
        'provider = "moonshot"',
        'model = "kimi-k2-0905"',
        'max_context_size = 262_144',
      ].join('\n'),
      'utf8',
    );
    const kimi = readLocalAcpAgentModels('kimi', homeDir);
    expect(kimi?.availableModels.find((m) => m.id === 'kimi-k2')?.contextWindow).toBe(262144);

    // 4. Qoder & Qoder-CN: model.preferences.<id>.contextWindow
    await fs.mkdir(path.join(homeDir, '.qoder'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.qoder', 'settings.json'),
      JSON.stringify({
        model: {
          name: 'qoder-pro',
          preferences: {
            'qoder-pro': { contextWindow: 131072 },
          },
        },
      }),
      'utf8',
    );
    await fs.mkdir(path.join(homeDir, '.qoder-cn'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.qoder-cn', 'settings.json'),
      JSON.stringify({
        model: {
          name: 'qoder-cn-max',
          preferences: {
            'qoder-cn-max': { contextWindow: 262144 },
          },
        },
      }),
      'utf8',
    );
    const qoder = readLocalAcpAgentModels('qodercli', homeDir);
    expect(qoder?.availableModels.find((m) => m.id === 'qoder-pro')?.contextWindow).toBe(131072);
    const qoderCn = readLocalAcpAgentModels('qoderclicn', homeDir);
    expect(qoderCn?.availableModels.find((m) => m.id === 'qoder-cn-max')?.contextWindow).toBe(
      262144,
    );

    // 5. Cursor Agent: selectedModel / modelParameters context: "256k" / "1m"
    await fs.mkdir(path.join(homeDir, '.cursor'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.cursor', 'cli-config.json'),
      JSON.stringify({
        model: { modelId: 'composer-1', displayName: 'Composer 1' },
        selectedModel: {
          modelId: 'composer-1',
          parameters: [{ id: 'context', value: '256k' }],
        },
        modelParameters: {
          'gemini-2.5-pro': [{ id: 'context', value: '1m' }],
        },
      }),
      'utf8',
    );
    const cursor = readLocalAcpAgentModels('cursor-agent', homeDir);
    expect(cursor?.availableModels.find((m) => m.id === 'composer-1')?.contextWindow).toBe(256000);
    expect(cursor?.availableModels.find((m) => m.id === 'gemini-2.5-pro')?.contextWindow).toBe(
      1000000,
    );
  });

  it('mergeLocalAndLiveAcpModels prefers live contextWindow and falls back to local contextWindow', () => {
    const merged = mergeLocalAndLiveAcpModels(
      {
        currentModelId: 'model-a',
        source: 'local_config',
        detail: '~/.codex/models_cache.json',
        availableModels: [
          { id: 'model-a', name: 'Model A', contextWindow: 258400 },
          { id: 'model-b', name: 'Model B', contextWindow: 128000 },
        ],
      },
      {
        currentModelId: 'model-a',
        source: 'config_option',
        availableModels: [
          { id: 'model-a', name: 'Model A Live', contextWindow: 1048576 },
          { id: 'model-b', name: 'Model B Live' },
          { id: 'model-c', name: 'Model C Live', contextWindow: 512000 },
        ],
      },
    );

    expect(merged.availableModels.find((m) => m.id === 'model-a')?.contextWindow).toBe(1048576);
    expect(merged.availableModels.find((m) => m.id === 'model-b')?.contextWindow).toBe(128000);
    expect(merged.availableModels.find((m) => m.id === 'model-c')?.contextWindow).toBe(512000);
  });
});

describe('S-148.3: models-dev-catalog.ts popular/first-party provider priority', () => {
  it('prefers popular first-party provider (zhipuai 1000000) over non-popular third-party (cortecs 1048576) regardless of JSON key order', async () => {
    const dir = await makeTempDir('orc-s148-catalog-');
    const cachePath = path.join(dir, 'models-dev.json');
    // Put cortecs BEFORE zhipuai in JSON to prove POPULAR_RANK sorting takes effect
    await fs.writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        fetchedAt: new Date().toISOString(),
        source: 'unit-test',
        providers: {
          cortecs: {
            id: 'cortecs',
            name: 'Cortecs',
            models: {
              'glm-5': {
                id: 'glm-5',
                name: 'GLM-5 (Cortecs)',
                reasoning: true,
                limit: { context: 1048576, output: 16384 },
              },
            },
          },
          zhipuai: {
            id: 'zhipuai',
            name: 'Zhipu AI',
            models: {
              'glm-5': {
                id: 'glm-5',
                name: 'GLM-5',
                reasoning: true,
                limit: { context: 1000000, output: 32768 },
              },
            },
          },
        },
      }),
      'utf8',
    );

    const catalog = new ModelsDevCatalog({ cachePath });
    const unhinted = catalog.lookupModelMetadata('glm-5');
    expect(unhinted?.contextWindow).toBe(1_000_000);
    expect(unhinted?.outputLimit).toBe(32_768);

    // Explicit provider hint still resolves that specific provider
    expect(catalog.lookupModelMetadata('glm-5', 'cortecs')?.contextWindow).toBe(1_048_576);
  });
});

describe('S-148.4: AgentService.getModelMetadata with acpAgentId', () => {
  it('hits local/cached ACP model contextWindow while merging catalog reasoning and outputLimit', async () => {
    const dir = await makeTempDir('orc-s148-agent-meta-');
    const orcHome = path.join(dir, '.orc');
    const catalogPath = path.join(orcHome, 'cache', 'models-dev.json');
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        version: 1,
        fetchedAt: new Date().toISOString(),
        source: 'unit-test',
        providers: {
          openai: {
            id: 'openai',
            name: 'OpenAI',
            models: {
              'gpt-5.3-codex': {
                id: 'gpt-5.3-codex',
                name: 'GPT-5.3 Codex',
                reasoning: true,
                limit: { context: 400000, output: 128000 },
              },
            },
          },
        },
      }),
      'utf8',
    );

    // Local codex config with effective 95% of 272000 = 258400
    await fs.mkdir(path.join(dir, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.codex', 'config.toml'),
      'model = "gpt-5.3-codex"\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.3-codex',
            display_name: 'GPT-5.3 Codex',
            visibility: 'list',
            context_window: 272000,
            effective_context_window_percent: 95,
          },
        ],
      }),
      'utf8',
    );

    const bridge = new UsageAwareFakeBridge();
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome,
      bridge,
      catalog: new ModelsDevCatalog({ cachePath: catalogPath }),
    });
    try {
      // Without acpAgentId -> catalog contextWindow (400000)
      const catalogOnly = app.agents.getModelMetadata(undefined, 'gpt-5.3-codex');
      expect(catalogOnly?.contextWindow).toBe(400_000);
      expect(catalogOnly?.outputLimit).toBe(128_000);
      expect(catalogOnly?.reasoning).toBe(true);

      // With acpAgentId -> local codex contextWindow (258400), preserving catalog reasoning & outputLimit
      const fromLocalAcp = app.agents.getModelMetadata(undefined, 'gpt-5.3-codex', 'codex');
      expect(fromLocalAcp?.contextWindow).toBe(258_400);
      expect(fromLocalAcp?.outputLimit).toBe(128_000);
      expect(fromLocalAcp?.reasoning).toBe(true);

      // Disk cache overrides local config
      const diskCache = new AcpModelDiskCache({ orcHome });
      diskCache.set('codex', {
        currentModelId: 'gpt-5.3-codex',
        source: 'config_option',
        availableModels: [{ id: 'gpt-5.3-codex', name: 'Disk Cached', contextWindow: 300_000 }],
      });
      const fromDiskCache = app.agents.getModelMetadata(undefined, 'gpt-5.3-codex', 'codex');
      expect(fromDiskCache?.contextWindow).toBe(300_000);
      expect(fromDiskCache?.outputLimit).toBe(128_000);

      // Live pool cache overrides disk cache and local config
      bridge.setLiveAcpModels('codex', {
        currentModelId: 'gpt-5.3-codex',
        source: 'config_option',
        availableModels: [{ id: 'gpt-5.3-codex', name: 'Live Pooled', contextWindow: 512_000 }],
      });
      const fromLivePool = app.agents.getModelMetadata(undefined, 'gpt-5.3-codex', 'codex');
      expect(fromLivePool?.contextWindow).toBe(512_000);
      expect(fromLivePool?.outputLimit).toBe(128_000);
      expect(fromLivePool?.reasoning).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('S-148.5: WorkSessionRunner & MainSessionRunner streaming usage.updated', () => {
  it('updates MainSessionRunner live stream contextTokens and contextWindow on usage.updated', async () => {
    const dir = await makeTempDir('orc-s148-main-runner-');
    const gate = new Deferred<void>();
    const usageEmitted = new Deferred<void>();

    const bridge = new UsageAwareFakeBridge(async (req) => {
      if (req.onEvent) {
        await req.onEvent({
          type: 'usage.updated',
          runId: 'run_main_live',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 31_000,
            outputTokens: 1_000,
            totalTokens: 32_000,
            contextTokens: 32_000,
            contextWindow: 1_048_576,
          },
        });
        usageEmitted.resolve();
      }
      await gate.promise;
      return {
        text: 'main reply',
        usage: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 31_000,
          outputTokens: 1_200,
          totalTokens: 32_200,
          contextTokens: 32_200,
          contextWindow: 1_048_576,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge,
    });
    try {
      seedOpenAiProvider(app);
      const domain = app.domains.getActive();
      const handle = app.mainRunner.dispatchTurn({
        input: 'hello main',
        cwd: dir,
        disableAutoOffload: true,
      });

      await usageEmitted.promise;
      const liveView = app.mainRunner.getLiveView(domain.id);
      expect(liveView?.stream.contextTokens).toBe(32_000);
      expect(liveView?.stream.contextWindow).toBe(1_048_576);

      gate.resolve();
      const finished = await handle.promise;
      expect(finished.outcome).toBe('completed');
      expect(app.chat.getSessionUsageSummary(handle.session.id).contextTokens).toBe(32_200);
      expect(app.chat.getSessionUsageSummary(handle.session.id).contextWindow).toBe(1_048_576);
    } finally {
      await app.close();
    }
  });

  it('updates WorkSessionRunner stream on own usage.updated and ignores child task onTaskEvent usage.updated', async () => {
    const dir = await makeTempDir('orc-s148-ws-runner-');
    const ownGate = new Deferred<void>();
    const ownUsageSeen = new Deferred<void>();
    const childGate = new Deferred<void>();
    const childUsageEmitted = new Deferred<void>();

    const bridge = new UsageAwareFakeBridge(async (req) => {
      if (req.agentMode === 'task_worker') {
        if (req.onEvent) {
          await req.onEvent({
            type: 'usage.updated',
            runId: 'run_child_worker',
            timestamp: new Date().toISOString(),
            usage: {
              inputTokens: 900_000,
              outputTokens: 5_000,
              totalTokens: 905_000,
              contextTokens: 905_000,
              contextWindow: 2_000_000,
            },
          });
          childUsageEmitted.resolve();
        }
        await childGate.promise;
        return {
          text: 'child task done',
          usage: {
            turns: 1,
            toolCalls: 0,
            inputTokens: 900_000,
            outputTokens: 5_000,
            totalTokens: 905_000,
            contextTokens: 905_000,
            contextWindow: 2_000_000,
          },
        };
      }

      if (req.onEvent) {
        await req.onEvent({
          type: 'usage.updated',
          runId: 'run_ws_parent',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 23_000,
            outputTokens: 1_000,
            totalTokens: 24_000,
            contextTokens: 24_000,
            contextWindow: 258_400,
          },
        });
        ownUsageSeen.resolve();
      }
      await ownGate.promise;
      return {
        text: 'parent ws reply',
        usage: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 23_000,
          outputTokens: 1_000,
          totalTokens: 24_000,
          contextTokens: 24_000,
          contextWindow: 258_400,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge,
    });
    try {
      seedOpenAiProvider(app);

      // 1. Own WorkSession turn updates stream.contextTokens & stream.contextWindow
      const ws = app.workSessions.createWorkSession({
        title: 'WS live usage test',
        goal: 'Verify parent vs child usage isolation',
        cwd: dir,
        preset: 'quick',
      });
      const turnHandle = app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'parent turn',
        emitHandoff: false,
      });

      await ownUsageSeen.promise;
      const liveTurn = app.workSessionRunner.getLiveView(ws.id);
      expect(liveTurn?.stream.contextTokens).toBe(24_000);
      expect(liveTurn?.stream.contextWindow).toBe(258_400);

      ownGate.resolve();
      await turnHandle.promise;

      // 2. Child task execution under dispatchRunTasks must NOT overwrite parent stream.contextTokens
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Child worker task',
        description: 'Run child task and emit huge usage.updated',
        roleId: 'fixer',
        status: 'pending',
      });

      let seededParentStream:
        | { contextTokens?: number; contextWindow?: number }
        | undefined;
      const unsub = app.workSessionRunner.subscribe((ev) => {
        if (ev.kind === 'started' && ev.session.id === ws.id) {
          ev.view.stream.contextTokens = 24_000;
          ev.view.stream.contextWindow = 258_400;
          seededParentStream = ev.view.stream;
        }
      });

      const runTasksHandle = app.workSessionRunner.dispatchRunTasks({
        sessionRef: ws.id,
        emitHandoff: false,
      });

      await childUsageEmitted.promise;
      // Parent live stream must still hold 24_000 / 258_400 — NOT child's 905_000 / 2_000_000
      const liveRunTasks = app.workSessionRunner.getLiveView(ws.id);
      expect(liveRunTasks?.stream.contextTokens).toBe(24_000);
      expect(liveRunTasks?.stream.contextWindow).toBe(258_400);
      expect(seededParentStream?.contextTokens).toBe(24_000);

      childGate.resolve();
      await runTasksHandle.promise;
      unsub();
    } finally {
      await app.close();
    }
  });
});

describe('S-148.6: OrcTuiController context denominator & live override', () => {
  it('resolves effectiveModel denominator for ACP agent without explicit binding.model', async () => {
    const dir = await makeTempDir('orc-s148-tui-acp-');
    const orcHome = path.join(dir, '.orc');
    await fs.mkdir(path.join(dir, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.codex', 'config.toml'),
      'model = "gpt-5.3-codex"\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.3-codex',
            display_name: 'GPT-5.3 Codex',
            visibility: 'list',
            context_window: 272000,
            effective_context_window_percent: 95,
          },
        ],
      }),
      'utf8',
    );

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome,
      bridge: new FakeBridge(),
    });
    let ctrl: OrcTuiController | undefined;
    try {
      app.agents.upsertAcpAgent(
        {
          id: 'codex',
          name: 'Codex',
          command: 'codex-acp',
          args: [],
          enabled: true,
          cwdPolicy: 'workspace',
          permission: { allowWrite: false, allowExecute: false },
        },
        true,
      );
      app.agents.setDefaultHarnessKind('acp');

      const mainSession = app.chat.getOrCreateMainSession(app.domains.getActive(), dir);
      app.store.appendMessage({
        sessionId: mainSession.id,
        role: 'assistant',
        content: 'codex turn',
        usage: {
          inputTokens: 25_000,
          outputTokens: 840,
          totalTokens: 25_840,
          contextTokens: 25_840,
        },
      });

      const term = new MemoryTerminal(130, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      const composerPlain = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(composerPlain).toContain(
        `${formatTokenCount(25_840)}/${formatTokenCount(258_400)}`,
      );
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('uses subtaskBinding denominator when attached to a subtask with a different model', async () => {
    const dir = await makeTempDir('orc-s148-tui-attach-');
    const orcHome = path.join(dir, '.orc');
    const catalogPath = path.join(orcHome, 'cache', 'models-dev.json');
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        version: 1,
        fetchedAt: new Date().toISOString(),
        source: 'unit-test',
        providers: {
          openai: {
            id: 'openai',
            name: 'OpenAI',
            models: {
              'gpt-4o': { id: 'gpt-4o', name: 'GPT-4o', limit: { context: 128000, output: 16384 } },
              'o3-mini': {
                id: 'o3-mini',
                name: 'o3-mini',
                reasoning: true,
                limit: { context: 200000, output: 100000 },
              },
            },
          },
        },
      }),
      'utf8',
    );

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome,
      bridge: new FakeBridge(),
      catalog: new ModelsDevCatalog({ cachePath: catalogPath }),
    });
    let ctrl: OrcTuiController | undefined;
    try {
      seedOpenAiProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Attach denominator check',
        goal: 'Verify subtaskBinding denominator',
        cwd: dir,
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
      });
      app.store.appendMessage({
        sessionId: ws.transcriptSessionId,
        role: 'assistant',
        content: 'parent msg',
        usage: { contextTokens: 12_800, totalTokens: 12_800 },
      });

      const workerSession = app.store.createSession({
        domainId: ws.domainId,
        kind: 'task_worker',
        title: 'T1 worker',
        cwd: dir,
        workSessionId: ws.id,
      });
      app.store.appendMessage({
        sessionId: workerSession.id,
        role: 'assistant',
        content: 'worker msg',
        usage: { contextTokens: 50_000, totalTokens: 50_000 },
      });

      const task = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Large context worker task',
        status: 'in_progress',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'o3-mini' },
      });
      app.store.updateSessionTask(task.id, { workerSessionId: workerSession.id });

      const term = new MemoryTerminal(130, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // WorkSession view -> parent gpt-4o denominator (128k)
      await ctrl.handleSubmit(`$session use ${ws.code}`);
      const parentComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(parentComposer).toContain(
        `${formatTokenCount(12_800)}/${formatTokenCount(128_000)}`,
      );

      // Attach to subtask T1 -> subtaskBinding o3-mini denominator (200k), NOT 128k
      (
        ctrl as unknown as {
          selectEntity(target: { kind: 'domain' | 'work_session' | 'task'; id: string }): void;
        }
      ).selectEntity({ kind: 'task', id: 'T1' });

      const attachedComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(attachedComposer).toContain(
        `${formatTokenCount(50_000)}/${formatTokenCount(200_000)}`,
      );
      expect(attachedComposer).not.toContain(`/${formatTokenCount(128_000)}`);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('prefers liveContextWindow / usage_update.size over catalog contextWindow both live and persisted', async () => {
    const dir = await makeTempDir('orc-s148-tui-live-win-');
    const orcHome = path.join(dir, '.orc');
    const catalogPath = path.join(orcHome, 'cache', 'models-dev.json');
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        version: 1,
        fetchedAt: new Date().toISOString(),
        source: 'unit-test',
        providers: {
          openai: {
            id: 'openai',
            name: 'OpenAI',
            models: {
              'gpt-4o': { id: 'gpt-4o', name: 'GPT-4o', limit: { context: 128000, output: 16384 } },
            },
          },
        },
      }),
      'utf8',
    );

    const gate = new Deferred<void>();
    const liveUsageSent = new Deferred<void>();
    const bridge = new UsageAwareFakeBridge(async (req) => {
      if (req.onEvent) {
        await req.onEvent({
          type: 'usage.updated',
          runId: 'run_live_win',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 100_000,
            outputTokens: 4_858,
            totalTokens: 104_858,
            contextTokens: 104_858,
            contextWindow: 1_048_576,
          },
        });
        liveUsageSent.resolve();
      }
      await gate.promise;
      return {
        text: 'done with 1M context window',
        usage: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 100_000,
          outputTokens: 4_858,
          totalTokens: 104_858,
          contextTokens: 104_858,
          contextWindow: 1_048_576,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome,
      bridge,
      catalog: new ModelsDevCatalog({ cachePath: catalogPath }),
    });
    let ctrl: OrcTuiController | undefined;
    try {
      seedOpenAiProvider(app);
      const term = new MemoryTerminal(130, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // Dispatch a live Main turn that emits usage.updated with contextWindow=1_048_576 (vs catalog 128_000)
      const handle = app.mainRunner.dispatchTurn({
        input: 'check live window priority',
        cwd: dir,
        disableAutoOffload: true,
      });

      await liveUsageSent.promise;
      await waitFor(() => {
        const plain = stripAnsi(ctrl!.composer.render(130).join('\n'));
        return plain.includes(`${formatTokenCount(104_858)}/${formatTokenCount(1_048_576)}`);
      });
      const liveComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(liveComposer).toContain(
        `${formatTokenCount(104_858)}/${formatTokenCount(1_048_576)}`,
      );
      expect(liveComposer).not.toContain(`/${formatTokenCount(128_000)}`);

      // After completion, persisted cachedUsage.contextWindow (1_048_576) still beats catalog (128_000)
      gate.resolve();
      await handle.promise;
      await waitFor(() => {
        const plain = stripAnsi(ctrl!.composer.render(130).join('\n'));
        return plain.includes(`${formatTokenCount(104_858)}/${formatTokenCount(1_048_576)}`);
      });
      const settledComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(settledComposer).toContain(
        `${formatTokenCount(104_858)}/${formatTokenCount(1_048_576)}`,
      );
      expect(settledComposer).not.toContain(`/${formatTokenCount(128_000)}`);
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('$review stream does not pollute fgLiveUsage or parent composer status while updating feedItem.tokens', async () => {
    const dir = await makeTempDir('orc-s148-tui-review-');
    const orcHome = path.join(dir, '.orc');
    const catalogPath = path.join(orcHome, 'cache', 'models-dev.json');
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        version: 1,
        fetchedAt: new Date().toISOString(),
        source: 'unit-test',
        providers: {
          openai: {
            id: 'openai',
            name: 'OpenAI',
            models: {
              'gpt-4o': { id: 'gpt-4o', name: 'GPT-4o', limit: { context: 128000, output: 16384 } },
            },
          },
        },
      }),
      'utf8',
    );

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome,
      bridge: new FakeBridge(),
      catalog: new ModelsDevCatalog({ cachePath: catalogPath }),
    });
    let ctrl: OrcTuiController | undefined;
    try {
      seedOpenAiProvider(app);
      const mainSession = app.chat.getOrCreateMainSession(app.domains.getActive(), dir);
      app.store.appendMessage({
        sessionId: mainSession.id,
        role: 'assistant',
        content: 'parent main turn',
        usage: {
          inputTokens: 12_000,
          outputTokens: 800,
          totalTokens: 12_800,
          contextTokens: 12_800,
          contextWindow: 128_000,
        },
      });

      const gate = new Deferred<void>();
      const reviewEventSent = new Deferred<void>();
      const origRunReview = app.review.runReview.bind(app.review);
      app.review.runReview = (async (opts) => {
        await opts?.onEvent?.({
          type: 'usage.updated',
          runId: 'run_review_ext',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 880_000,
            outputTokens: 8_000,
            totalTokens: 888_000,
            contextTokens: 888_000,
            contextWindow: 1_048_576,
          },
        });
        reviewEventSent.resolve();
        await gate.promise;
        return {
          id: 'rev_test',
          engine: 'builtin',
          agentRef: 'openai',
          model: 'gpt-4o',
          mode: 'uncommitted',
          repoName: 'test-repo',
          gitRoot: dir,
          branch: 'main',
          scopeLabel: 'uncommitted',
          filesReviewed: 1,
          excludedFiles: 0,
          findings: [],
          summary: 'No issues found.',
          rawMarkdown: 'No issues found.',
          durationMs: 10,
          createdAt: new Date().toISOString(),
        };
      }) as typeof origRunReview;

      const term = new MemoryTerminal(130, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      const reviewPromise = (
        ctrl as unknown as {
          runReviewTurn(
            parsed: { readonly action: 'run'; readonly mode?: 'uncommitted' },
            displayInput: string,
          ): Promise<void>;
        }
      ).runReviewTurn({ action: 'run', mode: 'uncommitted' }, '$review');

      await reviewEventSent.promise;

      const fgLiveUsage = (ctrl as unknown as { fgLiveUsage?: unknown }).fgLiveUsage;
      expect(fgLiveUsage).toBeUndefined();

      const streamingComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(streamingComposer).toContain(
        `${formatTokenCount(12_800)}/${formatTokenCount(128_000)}`,
      );
      expect(streamingComposer).not.toContain(formatTokenCount(888_000));
      expect(streamingComposer).not.toContain(`/${formatTokenCount(1_048_576)}`);

      const reviewFeedItem = ctrl.feed
        .getItems()
        .find((item) => item.kind === 'assistant' && item.agentLabel.startsWith('review['));
      expect(reviewFeedItem && reviewFeedItem.kind === 'assistant' ? reviewFeedItem.tokens : undefined).toBe(
        888_000,
      );

      gate.resolve();
      await reviewPromise;
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('does not fall back to parent WorkSession context when attachedTask has no workerSessionId, and syncs workerSessionId after chat', async () => {
    const dir = await makeTempDir('orc-s148-tui-attach-unbound-');
    const orcHome = path.join(dir, '.orc');
    const catalogPath = path.join(orcHome, 'cache', 'models-dev.json');
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        version: 1,
        fetchedAt: new Date().toISOString(),
        source: 'unit-test',
        providers: {
          openai: {
            id: 'openai',
            name: 'OpenAI',
            models: {
              'gpt-4o': { id: 'gpt-4o', name: 'GPT-4o', limit: { context: 128000, output: 16384 } },
              'o3-mini': {
                id: 'o3-mini',
                name: 'o3-mini',
                reasoning: true,
                limit: { context: 200000, output: 100000 },
              },
            },
          },
        },
      }),
      'utf8',
    );

    const turn2Gate = new Deferred<void>();
    const turn2LiveEmitted = new Deferred<void>();
    let callNum = 0;
    const bridge = new UsageAwareFakeBridge(async (req) => {
      callNum += 1;
      if (callNum === 1) {
        return {
          text: 'subtask turn 1 reply',
          usage: {
            turns: 1,
            toolCalls: 0,
            inputTokens: 32_000,
            outputTokens: 1_000,
            totalTokens: 33_000,
            contextTokens: 33_000,
          },
        };
      }
      await req.onEvent?.({
        type: 'usage.updated',
        runId: 'run_subtask_turn2',
        timestamp: new Date().toISOString(),
        usage: {
          inputTokens: 43_000,
          outputTokens: 1_000,
          totalTokens: 44_000,
          contextTokens: 44_000,
          contextWindow: 512_000,
        },
      });
      turn2LiveEmitted.resolve();
      await turn2Gate.promise;
      return {
        text: 'subtask turn 2 reply',
        usage: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 43_000,
          outputTokens: 1_000,
          totalTokens: 44_000,
          contextTokens: 44_000,
          contextWindow: 512_000,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome,
      bridge,
      catalog: new ModelsDevCatalog({ cachePath: catalogPath }),
    });
    let ctrl: OrcTuiController | undefined;
    try {
      seedOpenAiProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Unbound attach check',
        goal: 'Verify unbound subtask does not show parent context',
        cwd: dir,
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
      });
      app.store.appendMessage({
        sessionId: ws.transcriptSessionId,
        role: 'assistant',
        content: 'parent ws message',
        usage: { contextTokens: 12_800, totalTokens: 12_800, contextWindow: 128_000 },
      });

      // Subtask T1 intentionally has NO workerSessionId yet
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Fresh subtask without workerSessionId',
        status: 'pending',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'o3-mini' },
      });

      const term = new MemoryTerminal(130, 36);
      ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        language: 'en-US',
        autoSummaryOnFinish: false,
      });
      ctrl.tui.start();

      // Switch to parent WorkSession -> sees parent context 12.8k/128.0k
      await ctrl.handleSubmit(`$session use ${ws.code}`);
      const parentComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(parentComposer).toContain(
        `${formatTokenCount(12_800)}/${formatTokenCount(128_000)}`,
      );

      // Attach to unbound T1 -> must NOT fall back to parent's 12.8k/128.0k
      (
        ctrl as unknown as {
          selectEntity(target: { kind: 'domain' | 'work_session' | 'task'; id: string }): void;
        }
      ).selectEntity({ kind: 'task', id: 'T1' });

      const unboundComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(unboundComposer).toContain(
        `${formatTokenCount(0)}/${formatTokenCount(200_000)}`,
      );
      expect(unboundComposer).not.toContain(formatTokenCount(12_800));
      expect(unboundComposer).not.toContain(`/${formatTokenCount(128_000)}`);

      // Turn 1 lazily creates workerSessionId -> must write back attachedTask and refresh composer to 33.0k/200.0k
      await ctrl.handleSubmit('hello subtask turn 1');
      const attachedAfterTurn1 = (
        ctrl as unknown as { attachedTask?: { workerSessionId?: string } }
      ).attachedTask;
      expect(attachedAfterTurn1?.workerSessionId).toBeTruthy();

      const afterTurn1Composer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(afterTurn1Composer).toContain(
        `${formatTokenCount(33_000)}/${formatTokenCount(200_000)}`,
      );
      expect(afterTurn1Composer).not.toContain(formatTokenCount(12_800));

      // Turn 2 streams live usage -> contextSessionId now matches workerSessionId
      const turn2Promise = ctrl.handleSubmit('hello subtask turn 2');
      await turn2LiveEmitted.promise;
      await waitFor(() => {
        const plain = stripAnsi(ctrl!.composer.render(130).join('\n'));
        return plain.includes(`${formatTokenCount(44_000)}/${formatTokenCount(512_000)}`);
      });
      const turn2LiveComposer = stripAnsi(ctrl.composer.render(130).join('\n'));
      expect(turn2LiveComposer).toContain(
        `${formatTokenCount(44_000)}/${formatTokenCount(512_000)}`,
      );

      turn2Gate.resolve();
      await turn2Promise;
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('S-182 Stage 3: auto-reuse threshold reads ONLY latest completed non-externalContext contextTokens and falls back on missing/totalTokens-only usage', async () => {
    const dir = await makeTempDir('orc-s182-trusted-ctx-');
    let callIdx = 0;
    const bridge = new UsageAwareFakeBridge(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        // Run 1: huge cumulative totalTokens (260k) but NO explicit contextTokens -> MUST NOT infer from totalTokens!
        return {
          text: '## Summary\nT1 done without contextTokens.',
          usage: {
            inputTokens: 250_000,
            outputTokens: 10_000,
            totalTokens: 260_000,
            turns: 3,
            toolCalls: 4,
          },
        };
      }
      if (callIdx === 2) {
        // Run 2 on reused worker: explicit trusted contextTokens = 210_000 (above default 200_000 threshold)
        return {
          text: '## Summary\nT2 done with trusted contextTokens.',
          usage: {
            inputTokens: 210_000,
            outputTokens: 2_000,
            totalTokens: 212_000,
            contextTokens: 210_000,
            contextWindow: 256_000,
            turns: 1,
            toolCalls: 1,
          },
        };
      }
      return {
        text: '## Summary\nT3 rotated cleanly.',
        usage: {
          inputTokens: 20_000,
          outputTokens: 500,
          totalTokens: 20_500,
          contextTokens: 20_000,
          contextWindow: 256_000,
          turns: 1,
          toolCalls: 0,
        },
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      efficiencyFlags: { contextAutoReuseThreshold: true }, // default trial threshold = 200_000
    });
    try {
      seedOpenAiProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Trusted contextTokens check',
        goal: 'Never use cumulative totalTokens or externalContext for auto-reuse threshold',
        cwd: dir,
      });

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Task 1',
        objective: 'Run T1',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Task 2',
        objective: 'Run T2',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T3',
        title: 'Task 3',
        objective: 'Run T3',
        roleId: 'fixer',
      });

      const r1 = await app.sessionTasks.runTask(ws.id, 'T1', { stickyWorker: true });
      const sid1 = r1.task.workerSessionId!;

      // Inject an externalContext delegation run on sid1 with contextTokens: 300_000 -> MUST be ignored!
      const extRun = app.store.createRun({
        sessionId: sid1,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(extRun.id, {
        status: 'completed',
        usage: {
          inputTokens: 300_000,
          outputTokens: 1_000,
          totalTokens: 301_000,
          contextTokens: 300_000,
          externalContext: true,
        },
      });

      // Latest completed non-externalContext run on sid1 has NO contextTokens -> returns undefined
      expect(app.sessionTasks.getLatestTrustedContextTokens(sid1)).toBeUndefined();

      // T2 falls back to original reuse path (reuses sid1) and increments fallbackMissingContextTokens
      const r2 = await app.sessionTasks.runTask(ws.id, 'T2', { stickyWorker: true });
      expect(r2.task.workerSessionId).toBe(sid1);
      expect(app.sessionTasks.getAutoReuseThresholdStats()).toMatchObject({
        checked: 1,
        fallbackMissingContextTokens: 1,
        skippedOverThreshold: 0,
      });

      // Now sid1's latest completed non-externalContext run has explicit trusted contextTokens: 210_000 >= 200_000
      expect(app.sessionTasks.getLatestTrustedContextTokens(sid1)).toBe(210_000);

      // T3 rotates cleanly to a fresh worker session
      const r3 = await app.sessionTasks.runTask(ws.id, 'T3', { stickyWorker: true });
      expect(r3.task.workerSessionId).not.toBe(sid1);
      expect(app.sessionTasks.getAutoReuseThresholdStats()).toMatchObject({
        checked: 2,
        fallbackMissingContextTokens: 1,
        skippedOverThreshold: 1,
        rotatedToNewWorker: 1,
      });
    } finally {
      await app.close();
    }
  });
});
