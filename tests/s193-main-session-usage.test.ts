import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessEvent, HarnessUsage } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { EMPTY_TOKEN_USAGE_STATS } from '../src/domain/token-usage.js';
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
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class StreamingUsageBridge extends FakeBridge {
  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{
      readonly text: string;
      readonly usage: HarnessUsage;
      readonly events?: readonly HarnessEvent[];
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.handler(request, idx);
    if (request.onEvent) {
      for (const ev of out.events ?? []) {
        await request.onEvent(ev);
      }
    }
    return {
      result: {
        runId: `run_s193_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: out.usage,
      },
      warnings: [],
    };
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('S-193.1: ChatService.sendMessage merges latestStreamUsage with response.result.usage', () => {
  it('preserves contextTokens, contextWindow, and token fields from usage.updated when final result.usage is sparse', async () => {
    const dir = await makeTempDir('orc-s193-stream-sparse-');
    const bridge = new StreamingUsageBridge(async () => ({
      text: 'done',
      events: [
        {
          type: 'usage.updated',
          runId: 'r_sparse',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 12_000,
            cacheReadTokens: 9_000,
            outputTokens: 600,
            totalTokens: 12_600,
            contextTokens: 12_600,
            contextWindow: 128_000,
          },
        },
      ],
      usage: {
        turns: 1,
        toolCalls: 2,
      },
    }));

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge,
    });
    try {
      seedProvider(app);
      const session = app.chat.createMainSession({ cwd: dir });
      const res = await app.chat.sendMessage({ sessionId: session.id, input: 'check status' });

      expect(res.usage).toEqual({
        turns: 1,
        toolCalls: 2,
        inputTokens: 12_000,
        cacheReadTokens: 9_000,
        outputTokens: 600,
        totalTokens: 12_600,
        contextTokens: 12_600,
        contextWindow: 128_000,
      });
      expect(res.reply.usage).toEqual(res.usage);

      const persistedRun = app.store.listRunsBySession(session.id).find((r) => r.id === res.runId);
      expect(persistedRun?.usage).toEqual(res.usage);

      const summary = app.chat.getSessionUsageSummary(session.id);
      expect(summary.contextTokens).toBe(12_600);
      expect(summary.contextWindow).toBe(128_000);
      expect(summary.totalTokens).toBe(12_600);

      const mainTok = app.store.getMainSessionTokenUsage(session.id);
      expect(mainTok.totalTokens).toBe(12_600);
      expect(mainTok.inputTokens).toBe(12_000);
      expect(mainTok.outputTokens).toBe(600);
      expect(mainTok.cacheReadTokens).toBe(9_000);
      expect(mainTok.turns).toBe(1);
      expect(mainTok.toolCalls).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('prefers positive final result.usage fields without overwriting positive streamed contextTokens/contextWindow with 0 or undefined', async () => {
    const dir = await makeTempDir('orc-s193-stream-merge-');
    const bridge = new StreamingUsageBridge(async () => ({
      text: 'merged reply',
      events: [
        {
          type: 'usage.updated',
          runId: 'r_merge',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 18_000,
            outputTokens: 400,
            totalTokens: 18_400,
            contextTokens: 24_000,
            contextWindow: 200_000,
          },
        },
      ],
      usage: {
        inputTokens: 22_000,
        outputTokens: 900,
        totalTokens: 22_900,
        turns: 2,
        toolCalls: 3,
        contextTokens: 0,
      },
    }));

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge,
    });
    try {
      seedProvider(app);
      const session = app.chat.createMainSession({ cwd: dir });
      const res = await app.chat.sendMessage({ sessionId: session.id, input: 'analyze' });

      expect(res.usage).toEqual({
        turns: 2,
        toolCalls: 3,
        inputTokens: 22_000,
        outputTokens: 900,
        totalTokens: 22_900,
        contextTokens: 24_000,
        contextWindow: 200_000,
      });
      expect(res.reply.usage).toEqual(res.usage);
      expect(
        app.store.listRunsBySession(session.id).find((r) => r.id === res.runId)?.usage,
      ).toEqual(res.usage);

      const summary = app.chat.getSessionUsageSummary(session.id);
      expect(summary.contextTokens).toBe(24_000);
      expect(summary.contextWindow).toBe(200_000);
      expect(summary.totalTokens).toBe(22_900);
    } finally {
      await app.close();
    }
  });

  it('passes response.result.usage through unchanged when no usage.updated events were streamed', async () => {
    const dir = await makeTempDir('orc-s193-no-stream-');
    const bridge = new StreamingUsageBridge(async () => ({
      text: 'plain reply',
      usage: {
        inputTokens: 4_000,
        outputTokens: 500,
        totalTokens: 4_500,
        contextTokens: 4_500,
        contextWindow: 128_000,
        turns: 1,
        toolCalls: 0,
      },
    }));

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge,
    });
    try {
      seedProvider(app);
      const session = app.chat.createMainSession({ cwd: dir });
      const res = await app.chat.sendMessage({ sessionId: session.id, input: 'hello' });

      expect(res.usage).toEqual({
        turns: 1,
        toolCalls: 0,
        inputTokens: 4_000,
        outputTokens: 500,
        totalTokens: 4_500,
        contextTokens: 4_500,
        contextWindow: 128_000,
      });
      expect(app.store.getMainSessionTokenUsage(session.id).totalTokens).toBe(4_500);
    } finally {
      await app.close();
    }
  });
});

describe('S-193.2: SqliteStore.getMainSessionTokenUsage filtering and messages fallback', () => {
  it('excludes externalContext: true runs and council:* runs from main session token aggregation', async () => {
    const dir = await makeTempDir('orc-s193-filter-runs-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge: new FakeBridge(),
    });
    try {
      const session = app.chat.createMainSession({ cwd: dir });

      const ownRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(ownRun.id, {
        status: 'completed',
        usage: { inputTokens: 3_000, outputTokens: 500, totalTokens: 3_500, turns: 1, toolCalls: 1 },
      });

      const externalRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(externalRun.id, {
        status: 'completed',
        usage: {
          inputTokens: 50_000,
          outputTokens: 2_000,
          totalTokens: 52_000,
          externalContext: true,
        },
      });

      const councilRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'native',
        agentRef: 'council:default',
      });
      app.store.finishRun(councilRun.id, {
        status: 'completed',
        usage: { inputTokens: 80_000, outputTokens: 4_000, totalTokens: 84_000 },
      });

      const stats = app.store.getMainSessionTokenUsage(session.id);
      expect(stats.totalTokens).toBe(3_500);
      expect(stats.inputTokens).toBe(3_000);
      expect(stats.outputTokens).toBe(500);
      expect(stats.runCount).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('falls back to messages.usage_json when runs only record turns/toolCalls (totalTokens === 0) while skipping externalContext messages', async () => {
    const dir = await makeTempDir('orc-s193-fallback-msg-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge: new FakeBridge(),
    });
    try {
      const session = app.chat.createMainSession({ cwd: dir });

      // Historical run with only turns/toolCalls and no token fields
      const legacyRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'acp',
        agentRef: 'acp:antigravity',
      });
      app.store.finishRun(legacyRun.id, {
        status: 'completed',
        usage: { turns: 1, toolCalls: 4 },
      });

      // Council and externalContext runs must not short-circuit or pollute fallback
      const councilRun = app.store.createRun({
        sessionId: session.id,
        harnessKind: 'native',
        agentRef: 'council:default',
      });
      app.store.finishRun(councilRun.id, {
        status: 'completed',
        usage: { inputTokens: 70_000, outputTokens: 3_000, totalTokens: 73_000 },
      });

      // External delegated message on the same session must be filtered in fallback
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: '[Council:default]',
        usage: {
          inputTokens: 70_000,
          outputTokens: 3_000,
          totalTokens: 73_000,
          externalContext: true,
        },
      });

      // Own assistant message with real token usage
      app.store.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        content: 'own reply',
        usage: {
          inputTokens: 10_000,
          outputTokens: 1_200,
          totalTokens: 11_200,
          turns: 1,
          toolCalls: 4,
        },
      });

      const stats = app.store.getMainSessionTokenUsage(session.id);
      expect(stats.totalTokens).toBe(11_200);
      expect(stats.inputTokens).toBe(10_000);
      expect(stats.outputTokens).toBe(1_200);
      expect(stats.runCount).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('returns runAgg when both runs and messages have 0 tokens, and returns msgAgg or EMPTY_TOKEN_USAGE_STATS when no runs exist', async () => {
    const dir = await makeTempDir('orc-s193-zero-fallback-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge: new FakeBridge(),
    });
    try {
      // Session 1: zero-token run + zero-token / external-only messages -> returns runAgg
      const s1 = app.chat.createMainSession({ cwd: dir });
      const run1 = app.store.createRun({
        sessionId: s1.id,
        harnessKind: 'acp',
        agentRef: 'acp:antigravity',
      });
      app.store.finishRun(run1.id, {
        status: 'completed',
        usage: { turns: 2, toolCalls: 5 },
      });
      app.store.appendMessage({
        sessionId: s1.id,
        role: 'assistant',
        content: 'delegated only',
        usage: { inputTokens: 40_000, outputTokens: 1_000, totalTokens: 41_000, externalContext: true },
      });

      const stats1 = app.store.getMainSessionTokenUsage(s1.id);
      expect(stats1.totalTokens).toBe(0);
      expect(stats1.turns).toBe(2);
      expect(stats1.toolCalls).toBe(5);
      expect(stats1.runCount).toBe(1);

      // Session 2: no runs, only zero-token own message -> returns msgAgg
      const s2 = app.chat.createMainSession({ cwd: dir });
      app.store.appendMessage({
        sessionId: s2.id,
        role: 'assistant',
        content: 'turns only',
        usage: { turns: 1, toolCalls: 3 },
      });
      const stats2 = app.store.getMainSessionTokenUsage(s2.id);
      expect(stats2.totalTokens).toBe(0);
      expect(stats2.turns).toBe(1);
      expect(stats2.toolCalls).toBe(3);
      expect(stats2.runCount).toBe(1);

      // Session 3: only externalContext/council usage -> EMPTY_TOKEN_USAGE_STATS
      const s3 = app.chat.createMainSession({ cwd: dir });
      const councilOnly = app.store.createRun({
        sessionId: s3.id,
        harnessKind: 'native',
        agentRef: 'council:default',
      });
      app.store.finishRun(councilOnly.id, {
        status: 'completed',
        usage: { inputTokens: 5_000, outputTokens: 500, totalTokens: 5_500 },
      });
      expect(app.store.getMainSessionTokenUsage(s3.id)).toEqual(EMPTY_TOKEN_USAGE_STATS);
    } finally {
      await app.close();
    }
  });
});
