import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TUI, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import type { HarnessEvent, HarnessUsage } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { applyUsageToLiveStream, type WorkSessionLiveStream } from '../src/app/work-session-runner.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { ComposerDockComponent } from '../src/cli/tui/components/composer-dock.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import { buildSessionTaskTree, summarizeSessionTaskTree } from '../src/domain/session-task-tree.js';
import {
  aggregateTokenUsage,
  EMPTY_TOKEN_USAGE_STATS,
  formatTokenUsageCompact,
  formatTokenUsageDetailed,
  formatWorkSessionUsageBreakdown,
  mergeLiveHarnessUsage,
  mergeTokenUsageStats,
  normalizeUsageRecord,
  sumHarnessUsages,
  type TokenUsageStats,
  type WorkSessionTokenUsageSummary,
} from '../src/domain/token-usage.js';
import type { SessionTask, WorkSession } from '../src/domain/types.js';
import { CLI_EN, CLI_ZH } from '../src/i18n/messages/cli.js';
import { TUI_EN, TUI_ZH } from '../src/i18n/messages/tui.js';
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

  constructor(columns = 140, rows = 40) {
    this.columns = columns;
    this.rows = rows;
  }

  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

class CustomUsageBridge extends FakeBridge {
  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{
      readonly text: string;
      readonly usage?: HarnessUsage;
      readonly omitUsage?: boolean;
      readonly stopReason?: ExecuteAgentResponse['result']['stopReason'];
      readonly events?: readonly HarnessEvent[];
      readonly throwError?: Error;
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
    if (out.throwError) {
      throw out.throwError;
    }
    const usage: HarnessUsage | undefined = out.omitUsage
      ? undefined
      : (out.usage ?? {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          turns: 1,
          toolCalls: 0,
        });
    return {
      result: {
        runId: `run_fake_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: out.stopReason ?? 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        ...(usage !== undefined ? { usage } : {}),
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
    models: ['gpt-4o', 'o3-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

function makeSampleWorkSession(overrides?: Partial<WorkSession>): WorkSession {
  const now = new Date().toISOString();
  return {
    id: 'ws_sample_1',
    domainId: 'dom_1',
    code: 'S-155',
    title: 'Session & task token stats display',
    goal: 'Implement token usage accounting across TUI and CLI',
    status: 'active',
    policy: {
      style: 'sage',
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'quick',
    },
    autoCreated: false,
    cwd: '/tmp/repo',
    transcriptSessionId: 'ses_ws_1',
    activePlanVersion: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSampleTask(overrides: Partial<SessionTask> & { readonly id: string; readonly title: string }): SessionTask {
  const now = new Date().toISOString();
  return {
    scopeType: 'work_session',
    scopeId: 'ws_sample_1',
    position: 0,
    objective: overrides.title,
    acceptance: '',
    dependsOn: [],
    status: 'done',
    artifacts: [],
    attempts: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('S-155.1: domain token-usage normalization, aggregation & formatters', () => {
  it('normalizes Anthropic exclusive usage (both rawIn < cacheRead and rawIn >= cacheRead)', () => {
    const a1 = normalizeUsageRecord({
      inputTokens: 500,
      cacheReadTokens: 10_000,
      cacheWriteTokens: 2_000,
      outputTokens: 300,
      totalTokens: 12_800,
      turns: 2,
      toolCalls: 3,
    });
    expect(a1.inputTokens).toBe(12_500);
    expect(a1.uncachedInputTokens).toBe(500);
    expect(a1.outputTokens).toBe(300);
    expect(a1.cacheReadTokens).toBe(10_000);
    expect(a1.cacheWriteTokens).toBe(2_000);
    expect(a1.totalTokens).toBe(12_800);
    expect(a1.cacheHitRate).toBeCloseTo(10_000 / 12_500, 6);
    expect(a1.runCount).toBe(1);

    // Large uncached input where rawIn >= cacheRead, disambiguated via totalTokens
    const a2 = normalizeUsageRecord({
      inputTokens: 15_000,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 1_000,
      outputTokens: 400,
      totalTokens: 21_400,
    });
    expect(a2.inputTokens).toBe(21_000);
    expect(a2.uncachedInputTokens).toBe(15_000);
    expect(a2.cacheHitRate).toBeCloseTo(5_000 / 21_000, 6);

    // Cache write only without cacheRead: telemetry is present so cacheHitRate === 0
    const a3 = normalizeUsageRecord({
      inputTokens: 1_000,
      cacheWriteTokens: 4_000,
      outputTokens: 200,
    });
    expect(a3.inputTokens).toBe(5_000);
    expect(a3.uncachedInputTokens).toBe(1_000);
    expect(a3.totalTokens).toBe(5_200);
    expect(a3.cacheHitRate).toBe(0);
  });

  it('normalizes OpenAI & Gemini inclusive usage including thoughtTokens and missing totalTokens', () => {
    const oai = normalizeUsageRecord({
      inputTokens: 20_000,
      cacheReadTokens: 15_000,
      outputTokens: 500,
      totalTokens: 20_500,
    });
    expect(oai.inputTokens).toBe(20_000);
    expect(oai.uncachedInputTokens).toBe(5_000);
    expect(oai.cacheHitRate).toBeCloseTo(0.75, 6);

    const oaiNoTotal = normalizeUsageRecord({
      inputTokens: 12_000,
      cacheReadTokens: 9_000,
      outputTokens: 600,
    });
    expect(oaiNoTotal.inputTokens).toBe(12_000);
    expect(oaiNoTotal.uncachedInputTokens).toBe(3_000);
    expect(oaiNoTotal.totalTokens).toBe(12_600);
    expect(oaiNoTotal.cacheHitRate).toBeCloseTo(0.75, 6);

    const gemini = normalizeUsageRecord({
      inputTokens: 20_000,
      cacheReadTokens: 15_000,
      outputTokens: 500,
      thoughtTokens: 2_000,
      totalTokens: 22_500,
    });
    expect(gemini.inputTokens).toBe(20_000);
    expect(gemini.uncachedInputTokens).toBe(5_000);
    expect(gemini.thoughtTokens).toBe(2_000);
    expect(gemini.totalTokens).toBe(22_500);
    expect(gemini.cacheHitRate).toBeCloseTo(0.75, 6);
  });

  it('omits cacheHitRate when cache telemetry is absent and ignores empty/placeholder usage', () => {
    const plain = normalizeUsageRecord({
      inputTokens: 4_000,
      outputTokens: 1_000,
      totalTokens: 5_000,
    });
    expect(plain.cacheHitRate).toBeUndefined();
    expect(plain.uncachedInputTokens).toBe(4_000);

    expect(normalizeUsageRecord(undefined)).toBe(EMPTY_TOKEN_USAGE_STATS);
    expect(normalizeUsageRecord({ contextTokens: 0 })).toBe(EMPTY_TOKEN_USAGE_STATS);
    expect(normalizeUsageRecord({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }).runCount).toBe(0);
  });

  it('aggregates, merges, sums mixed-provider usages idempotently, and merges live stream frames safely', () => {
    const anthRaw: HarnessUsage = {
      inputTokens: 500,
      cacheReadTokens: 10_000,
      cacheWriteTokens: 2_000,
      outputTokens: 300,
      totalTokens: 12_800,
      turns: 1,
      toolCalls: 2,
    };
    const oaiRaw: HarnessUsage = {
      inputTokens: 20_000,
      cacheReadTokens: 15_000,
      outputTokens: 500,
      thoughtTokens: 1_000,
      totalTokens: 21_500,
      turns: 2,
      toolCalls: 1,
    };

    const agg = aggregateTokenUsage([anthRaw, oaiRaw]);
    expect(agg.inputTokens).toBe(32_500);
    expect(agg.uncachedInputTokens).toBe(5_500);
    expect(agg.outputTokens).toBe(800);
    expect(agg.cacheReadTokens).toBe(25_000);
    expect(agg.cacheWriteTokens).toBe(2_000);
    expect(agg.thoughtTokens).toBe(1_000);
    expect(agg.totalTokens).toBe(34_300);
    expect(agg.turns).toBe(3);
    expect(agg.toolCalls).toBe(3);
    expect(agg.runCount).toBe(2);
    expect(agg.cacheHitRate).toBeCloseTo(25_000 / 32_500, 6);

    // mergeTokenUsageStats matches aggregateTokenUsage
    const merged = mergeTokenUsageStats(
      normalizeUsageRecord(anthRaw),
      normalizeUsageRecord(oaiRaw),
    );
    expect(merged).toEqual(agg);

    // sumHarnessUsages preserves cache & thought tokens and re-normalizes identically
    const summed = sumHarnessUsages([anthRaw, oaiRaw]);
    expect(summed.inputTokens).toBe(32_500);
    expect(summed.cacheReadTokens).toBe(25_000);
    expect(summed.cacheWriteTokens).toBe(2_000);
    expect(summed.thoughtTokens).toBe(1_000);
    expect(summed.totalTokens).toBe(34_300);
    const renorm = normalizeUsageRecord(summed);
    expect(renorm.inputTokens).toBe(32_500);
    expect(renorm.uncachedInputTokens).toBe(5_500);

    // mergeLiveHarnessUsage never overwrites positive fields with 0/undefined
    const f1 = mergeLiveHarnessUsage(undefined, {
      inputTokens: 10_000,
      cacheReadTokens: 8_000,
      outputTokens: 200,
      totalTokens: 10_200,
      contextWindow: 128_000,
    });
    const f2 = mergeLiveHarnessUsage(f1, {
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 0,
    });
    expect(f2?.inputTokens).toBe(10_000);
    expect(f2?.cacheReadTokens).toBe(8_000);
    expect(f2?.outputTokens).toBe(200);
    expect(f2?.contextWindow).toBe(128_000);
  });

  it('formats compact, detailed, and breakdown strings accurately', () => {
    const stats: TokenUsageStats = {
      inputTokens: 120_100,
      uncachedInputTokens: 23_900,
      outputTokens: 22_200,
      totalTokens: 142_300,
      cacheReadTokens: 95_000,
      cacheWriteTokens: 1_200,
      thoughtTokens: 4_500,
      cacheHitRate: 95_000 / 120_100,
      turns: 5,
      toolCalls: 8,
      runCount: 3,
    };

    expect(formatTokenUsageCompact(stats, { includeTotal: true })).toBe(
      'Σ142k (↑120k ↓22.2k · 79% hit)',
    );
    expect(formatTokenUsageCompact(stats)).toBe('↑120k ↓22.2k · 79%');
    expect(formatTokenUsageCompact(stats, { ultraCompact: true })).toBe('Σ142k · 79%');
    expect(formatTokenUsageCompact(stats, { ultraCompact: true, includeTotal: false })).toBe('142k');
    expect(formatTokenUsageCompact(stats, { style: 'labels', includeTotal: true })).toBe(
      '142k tok (in 120k · out 22.2k · hit 79%)',
    );
    expect(formatTokenUsageCompact(normalizeUsageRecord({ totalTokens: 142_000 }))).toBe('142k tok');
    expect(formatTokenUsageCompact(EMPTY_TOKEN_USAGE_STATS)).toBe('');

    expect(formatTokenUsageDetailed(stats)).toBe(
      '142.3k total (in 120.1k · out 22.2k · cache hit 95.0k [79.1%] · cache write 1.2k · thought 4.5k)',
    );

    const noOptional = normalizeUsageRecord({
      inputTokens: 5_000,
      outputTokens: 1_200,
      totalTokens: 6_200,
    });
    expect(formatTokenUsageDetailed(noOptional)).toBe('6.2k total (in 5.0k · out 1.2k)');

    const wsSummary: WorkSessionTokenUsageSummary = {
      total: stats,
      orchestrator: normalizeUsageRecord({ inputTokens: 38_000, outputTokens: 4_100, totalTokens: 42_100 }),
      tasks: normalizeUsageRecord({ inputTokens: 90_000, outputTokens: 10_200, totalTokens: 100_200 }),
      delegations: EMPTY_TOKEN_USAGE_STATS,
      byTaskId: {},
    };
    expect(formatWorkSessionUsageBreakdown(wsSummary)).toBe('orchestrator 42.1k · tasks 100.2k');

    const withDelegations: WorkSessionTokenUsageSummary = {
      ...wsSummary,
      delegations: normalizeUsageRecord({ inputTokens: 8_000, outputTokens: 1_500, totalTokens: 9_500 }),
    };
    expect(formatWorkSessionUsageBreakdown(withDelegations)).toBe(
      'orchestrator 42.1k · tasks 100.2k · delegations 9.5k',
    );
  });
});

describe('S-155.2: runtime attribution, partial usage persistence, SQLite rollup & MCP payloads', () => {
  it('attributes sticky reused worker sessions & chatWithTaskWorker to the active task, not the first task', async () => {
    const dir = await makeTempDir('orc-s155-sticky-');
    let callCount = 0;
    const bridge = new CustomUsageBridge(async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          text: '## Summary\nT1 done',
          usage: { inputTokens: 1_000, cacheReadTokens: 8_000, outputTokens: 200, totalTokens: 9_200, turns: 1 },
        };
      }
      if (callCount === 2) {
        return {
          text: '## Summary\nT2 done',
          usage: { inputTokens: 20_000, cacheReadTokens: 15_000, outputTokens: 500, totalTokens: 20_500, turns: 2 },
        };
      }
      return {
        text: 'T2 follow-up done',
        usage: { inputTokens: 4_000, cacheReadTokens: 3_000, outputTokens: 100, totalTokens: 4_100, turns: 1 },
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, orcHome: path.join(dir, '.orc'), bridge });
    try {
      seedProvider(app);

      // Verify non-breaking indexes exist
      const idxRows = app.store.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_runs_work_session', 'idx_runs_session_task')",
        )
        .all() as Array<{ name: string }>;
      expect(idxRows.map((r) => r.name).sort()).toEqual([
        'idx_runs_session_task',
        'idx_runs_work_session',
      ]);

      const ws = app.workSessions.createWorkSession({ title: 'Sticky attribution', goal: 'Test sticky' });
      const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Task 1',
        roleId: 'fixer',
        objective: 'Do T1',
      });
      const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Task 2',
        roleId: 'fixer',
        objective: 'Do T2',
        reuseWorkerFromTaskKey: 'T1',
      });

      await app.sessionTasks.runTask(ws.id, 'T1', { stickyWorker: true });
      await app.sessionTasks.runTask(ws.id, 'T2', { stickyWorker: true });

      const freshT1 = app.store.getSessionTaskById(t1.id)!;
      const freshT2 = app.store.getSessionTaskById(t2.id)!;
      expect(freshT1.workerSessionId).toBeTruthy();
      expect(freshT2.workerSessionId).toBe(freshT1.workerSessionId);

      // Follow-up message directly to T2 via chatWithTaskWorker must attribute to T2, not T1
      await app.sessionTasks.chatWithTaskWorker(ws.id, 'T2', 'extra tweak');

      const t1Tok = app.sessionTasks.getTaskTokenUsage(t1.id);
      const t2Tok = app.sessionTasks.getTaskTokenUsage(t2.id);
      expect(t1Tok.totalTokens).toBe(9_200);
      expect(t1Tok.inputTokens).toBe(9_000);
      expect(t1Tok.cacheReadTokens).toBe(8_000);
      expect(t1Tok.runCount).toBe(1);

      expect(t2Tok.totalTokens).toBe(20_500 + 4_100);
      expect(t2Tok.inputTokens).toBe(24_000);
      expect(t2Tok.cacheReadTokens).toBe(18_000);
      expect(t2Tok.runCount).toBe(2);

      // A 3rd task sharing workerSessionId with 0 runs must NOT leak T1/T2 messages via fallback
      const t3 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T3',
        title: 'Unrun shared',
      });
      app.store.updateSessionTask(t3.id, { workerSessionId: freshT1.workerSessionId! });
      expect(app.sessionTasks.getTaskTokenUsage(t3.id).totalTokens).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('persists partial usage on interrupted/failed turns and merges live stream usage cleanly', async () => {
    const dir = await makeTempDir('orc-s155-partial-');
    const bridge = new CustomUsageBridge(async () => ({
      text: '',
      events: [
        {
          type: 'usage.updated',
          runId: 'r_err',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 8_000,
            cacheReadTokens: 6_000,
            outputTokens: 350,
            totalTokens: 8_350,
            contextTokens: 8_350,
            contextWindow: 128_000,
          },
        },
        {
          type: 'usage.updated',
          runId: 'r_err',
          timestamp: new Date().toISOString(),
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0 },
        },
        {
          type: 'text.delta',
          runId: 'r_err',
          timestamp: new Date().toISOString(),
          text: 'partial text before abort',
        },
      ],
      throwError: new Error('network reset mid-turn'),
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, orcHome: path.join(dir, '.orc'), bridge });
    try {
      seedProvider(app);
      const mainSession = app.chat.createMainSession({ cwd: dir });

      await expect(
        app.chat.sendMessage({ sessionId: mainSession.id, input: 'do something' }),
      ).rejects.toThrow('network reset mid-turn');

      const mainTok = app.store.getMainSessionTokenUsage(mainSession.id);
      expect(mainTok.totalTokens).toBe(8_350);
      expect(mainTok.inputTokens).toBe(8_000);
      expect(mainTok.cacheReadTokens).toBe(6_000);
      expect(mainTok.outputTokens).toBe(350);

      const summary = app.chat.getSessionUsageSummary(mainSession.id);
      expect(summary.totalTokens).toBe(8_350);
      expect(summary.cacheReadTokens).toBe(6_000);
      expect(summary.uncachedInputTokens).toBe(2_000);
      expect(summary.cacheHitRate).toBeCloseTo(0.75, 6);

      // Verify WorkSessionLiveStream live usage merge
      const stream: WorkSessionLiveStream = {
        agentLabel: 'native:openai@gpt-4o',
        thinking: '',
        text: '',
        tools: [],
        planEntries: [],
        warnings: [],
        status: 'streaming',
      };
      applyUsageToLiveStream(stream, {
        inputTokens: 10_000,
        cacheReadTokens: 7_500,
        outputTokens: 400,
        totalTokens: 10_400,
      });
      applyUsageToLiveStream(stream, { inputTokens: 0, contextTokens: 0 });
      expect(stream.usage?.inputTokens).toBe(10_000);
      expect(stream.usage?.cacheReadTokens).toBe(7_500);
      expect(stream.usage?.outputTokens).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('rolls up orchestrator, retried tasks, and council/role delegations with cache/thought preservation, batch map & MCP payloads', async () => {
    const dir = await makeTempDir('orc-s155-rollup-');
    let taskAttempt = 0;
    const bridge = new CustomUsageBridge(async (req) => {
      if (req.input.includes('RETRY_ME')) {
        taskAttempt += 1;
        if (taskAttempt === 1) {
          return {
            text: '',
            events: [
              {
                type: 'usage.updated',
                runId: 'r_try1',
                timestamp: new Date().toISOString(),
                usage: { inputTokens: 3_000, cacheReadTokens: 2_000, outputTokens: 100, totalTokens: 3_100 },
              },
            ],
            throwError: new Error('transient error'),
          };
        }
        return {
          text: '## Summary\nSucceeded on attempt 2',
          usage: { inputTokens: 5_000, cacheReadTokens: 4_000, outputTokens: 250, totalTokens: 5_250, turns: 1 },
        };
      }
      // Council seats & master
      return {
        text: 'Council perspective',
        usage: {
          inputTokens: 400,
          cacheReadTokens: 2_000,
          cacheWriteTokens: 500,
          outputTokens: 100,
          thoughtTokens: 300,
          totalTokens: 3_300,
          turns: 1,
        },
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, orcHome: path.join(dir, '.orc'), bridge });
    try {
      seedProvider(app);
      const ws1 = app.workSessions.createWorkSession({ title: 'Rollup WS', goal: 'Test rollup' });
      const ws2 = app.workSessions.createWorkSession({ title: 'Legacy messages WS', goal: 'Fallback test' });

      // Orchestrator run on ws1
      const orchRun = app.store.createRun({
        sessionId: ws1.transcriptSessionId,
        workSessionId: ws1.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(orchRun.id, {
        status: 'completed',
        usage: { inputTokens: 10_000, cacheReadTokens: 7_000, outputTokens: 500, totalTokens: 10_500, turns: 1 },
      });

      // Retried task on ws1 (attempt 1 fails after partial usage; attempt 2 succeeds)
      const t1 = app.sessionTasks.upsertTask('work_session', ws1.id, {
        key: 'T1',
        title: 'Retryable task',
        roleId: 'fixer',
        objective: 'RETRY_ME',
      });
      await expect(app.sessionTasks.runTask(ws1.id, 'T1')).rejects.toThrow('transient error');
      const waveRes = await app.sessionTasks.runTaskWave(ws1.id, { mode: 'single', taskRef: 'T1' });
      expect(waveRes.executed[0]?.tokenUsage?.totalTokens).toBe(3_100 + 5_250);

      // Council delegation on ws1 (2 seats + 1 master = 3 calls preserving cacheRead, cacheWrite, thought)
      app.roles.setCouncilSeat('alpha', { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' });
      app.roles.setCouncilSeat('beta', { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' });
      const councilRes = await app.delegations.runCouncil('Compare designs', {
        cwd: dir,
        parentSessionId: ws1.transcriptSessionId,
        persistToSessionId: ws1.transcriptSessionId,
        workSessionId: ws1.id,
      });
      expect(councilRes.usage.cacheReadTokens).toBe(6_000);
      expect(councilRes.usage.cacheWriteTokens).toBe(1_500);
      expect(councilRes.usage.thoughtTokens).toBe(900);
      expect(councilRes.usage.totalTokens).toBe(9_900);

      const ws1Summary = app.workSessions.getWorkSessionTokenUsage(ws1.id);
      expect(ws1Summary.orchestrator.totalTokens).toBe(10_500);
      expect(ws1Summary.tasks.totalTokens).toBe(3_100 + 5_250);
      expect(ws1Summary.byTaskId[t1.id]?.totalTokens).toBe(8_350);
      expect(ws1Summary.delegations.totalTokens).toBe(9_900);
      expect(ws1Summary.delegations.cacheReadTokens).toBe(6_000);
      expect(ws1Summary.delegations.cacheWriteTokens).toBe(1_500);
      expect(ws1Summary.delegations.thoughtTokens).toBe(900);
      expect(ws1Summary.total.totalTokens).toBe(10_500 + 8_350 + 9_900);

      // Legacy ws2 with 0 runs and only messages fallback
      app.store.appendMessage({
        sessionId: ws2.transcriptSessionId,
        role: 'assistant',
        content: 'legacy reply',
        usage: { inputTokens: 1_500, outputTokens: 250, totalTokens: 1_750 },
      });

      const batchMap = app.workSessions.getWorkSessionsTokenUsageMap([ws1.id, ws2.id]);
      expect(batchMap.get(ws1.id)?.totalTokens).toBe(28_750);
      expect(batchMap.get(ws2.id)?.totalTokens).toBe(1_750);

      // Main session token usage excludes runs linked to a work session
      const mainSes = app.chat.createMainSession({ cwd: dir });
      const mainOwnRun = app.store.createRun({
        sessionId: mainSes.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(mainOwnRun.id, {
        status: 'completed',
        usage: { inputTokens: 2_000, outputTokens: 400, totalTokens: 2_400 },
      });
      const offloadedRun = app.store.createRun({
        sessionId: mainSes.id,
        workSessionId: ws1.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(offloadedRun.id, {
        status: 'completed',
        usage: { inputTokens: 9_000, outputTokens: 1_000, totalTokens: 10_000 },
      });
      expect(app.store.getMainSessionTokenUsage(mainSes.id).totalTokens).toBe(2_400);

      // MCP tools: session_get, session_list, task_list
      const domain = app.domains.resolve();
      const wsBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws1.transcriptSessionId,
        workSessionId: ws1.id,
        sessionCode: ws1.code,
        cwd: ws1.cwd,
        permissionMode: 'ask',
        outputMode: 'standard',
      });
      const sessionGetTool = wsBundle.tools.find((t) => t.name === 'session_get')!;
      const sessionListTool = wsBundle.tools.find((t) => t.name === 'session_list')!;
      const taskListTool = wsBundle.tools.find((t) => t.name === 'task_list')!;

      const got = JSON.parse((await sessionGetTool.execute({})).content);
      expect(got.tokenUsage.total.totalTokens).toBe(38_750); // includes offloadedRun linked to ws1
      expect(got.tokenUsage.byTaskId[t1.id].totalTokens).toBe(8_350);

      const listed = JSON.parse((await sessionListTool.execute({})).content) as Array<{
        id: string;
        tokenUsage: TokenUsageStats;
      }>;
      expect(listed.find((s) => s.id === ws1.id)?.tokenUsage.totalTokens).toBe(38_750);
      expect(listed.find((s) => s.id === ws2.id)?.tokenUsage.totalTokens).toBe(1_750);

      const tasksPayload = JSON.parse((await taskListTool.execute({})).content);
      expect(tasksPayload.sessionTokenUsage.total.totalTokens).toBe(38_750);
      expect(
        tasksPayload.tasks.find((t: { id: string }) => t.id === t1.id)?.tokenUsage?.totalTokens,
      ).toBe(8_350);

      // Main scope task_list omits sessionTokenUsage
      const mainBundle = app.plugins.resolve({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: mainSes.id,
        cwd: mainSes.cwd,
        permissionMode: 'readonly',
        outputMode: 'standard',
      });
      const mainTaskList = mainBundle.tools.find((t) => t.name === 'task_list')!;
      const mainTasksPayload = JSON.parse((await mainTaskList.execute({})).content);
      expect(mainTasksPayload.sessionTokenUsage).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('batch-queries per-task token usage across work sessions via getTaskTokenUsageMapByWorkSessions while excluding delegations', async () => {
    const dir = await makeTempDir('orc-s155-batch-task-');
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      orcHome: path.join(dir, '.orc'),
      bridge: new FakeBridge(),
    });
    try {
      expect(app.workSessions.getTaskTokenUsageMapByWorkSessions([]).size).toBe(0);

      const wsA = app.workSessions.createWorkSession({ title: 'Batch A', goal: 'A' });
      const wsB = app.workSessions.createWorkSession({ title: 'Batch B', goal: 'B' });
      const tA1 = app.sessionTasks.upsertTask('work_session', wsA.id, { key: 'T1', title: 'A-T1' });
      const tB1 = app.sessionTasks.upsertTask('work_session', wsB.id, { key: 'T1', title: 'B-T1' });

      // Two task runs on tA1 (should aggregate)
      const r1 = app.store.createRun({
        sessionId: wsA.transcriptSessionId,
        workSessionId: wsA.id,
        sessionTaskId: tA1.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(r1.id, {
        status: 'completed',
        usage: { inputTokens: 1_000, cacheReadTokens: 800, outputTokens: 200, totalTokens: 1_200 },
      });
      const r2 = app.store.createRun({
        sessionId: wsA.transcriptSessionId,
        workSessionId: wsA.id,
        sessionTaskId: tA1.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(r2.id, {
        status: 'completed',
        usage: { inputTokens: 2_000, cacheReadTokens: 1_600, outputTokens: 300, totalTokens: 2_300 },
      });

      // Delegation run on wsA (must be excluded from task map)
      const rDlg = app.store.createRun({
        sessionId: wsA.transcriptSessionId,
        workSessionId: wsA.id,
        sessionTaskId: tA1.id,
        harnessKind: 'native',
        agentRef: 'council:default',
      });
      app.store.finishRun(rDlg.id, {
        status: 'completed',
        usage: { inputTokens: 9_000, outputTokens: 1_000, totalTokens: 10_000, externalContext: true },
      });

      // Orchestrator run on wsB (no sessionTaskId -> excluded from task map)
      const rOrch = app.store.createRun({
        sessionId: wsB.transcriptSessionId,
        workSessionId: wsB.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(rOrch.id, {
        status: 'completed',
        usage: { inputTokens: 5_000, outputTokens: 500, totalTokens: 5_500 },
      });

      // Task run on tB1
      const rB = app.store.createRun({
        sessionId: wsB.transcriptSessionId,
        workSessionId: wsB.id,
        sessionTaskId: tB1.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
      });
      app.store.finishRun(rB.id, {
        status: 'completed',
        usage: { inputTokens: 4_000, outputTokens: 500, totalTokens: 4_500 },
      });

      const batch = app.workSessions.getTaskTokenUsageMapByWorkSessions([wsA.id, wsB.id]);
      expect(batch.size).toBe(2);
      expect(batch.get(tA1.id)?.totalTokens).toBe(3_500);
      expect(batch.get(tA1.id)?.cacheReadTokens).toBe(2_400);
      expect(batch.get(tA1.id)?.runCount).toBe(2);
      expect(batch.get(tB1.id)?.totalTokens).toBe(4_500);
    } finally {
      await app.close();
    }
  });

  it('resets WorkSessionRunner live stream.usage across queued follow-up turns while preserving contextTokens/contextWindow', async () => {
    const dir = await makeTempDir('orc-s155-followup-reset-');
    let turn = 0;
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((res) => {
      releaseTurn1 = res;
    });
    let turn1Started!: () => void;
    const turn1StartedPromise = new Promise<void>((res) => {
      turn1Started = res;
    });
    let releaseTurn2!: () => void;
    const turn2Gate = new Promise<void>((res) => {
      releaseTurn2 = res;
    });
    let turn2Started!: () => void;
    const turn2StartedPromise = new Promise<void>((res) => {
      turn2Started = res;
    });

    const bridge = new CustomUsageBridge(async (req) => {
      turn += 1;
      if (turn === 1) {
        await req.onEvent?.({
          type: 'usage.updated',
          runId: 'r_fu_1',
          timestamp: new Date().toISOString(),
          usage: {
            inputTokens: 10_000,
            cacheReadTokens: 6_000,
            outputTokens: 500,
            totalTokens: 10_500,
            contextTokens: 10_500,
            contextWindow: 128_000,
          },
        });
        turn1Started();
        await turn1Gate;
        return {
          text: 'Turn 1 reply',
          usage: {
            inputTokens: 10_000,
            cacheReadTokens: 6_000,
            outputTokens: 500,
            totalTokens: 10_500,
            contextTokens: 10_500,
            contextWindow: 128_000,
            turns: 1,
          },
        };
      }
      turn2Started();
      await turn2Gate;
      return {
        text: 'Turn 2 reply',
        usage: {
          inputTokens: 12_000,
          cacheReadTokens: 9_000,
          outputTokens: 400,
          totalTokens: 12_400,
          contextTokens: 12_400,
          contextWindow: 128_000,
          turns: 1,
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
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Follow-up live usage reset',
        goal: 'Verify no double counting',
        cwd: dir,
        preset: 'quick',
      });

      let sawResetOnFollowUp = false;
      let preservedCtxOnReset = false;
      const unsub = app.workSessionRunner.subscribe((ev) => {
        if (
          ev.kind === 'updated' &&
          ev.workSessionId === ws.id &&
          ev.view.userInput === 'second turn'
        ) {
          if (ev.view.stream.usage === undefined) {
            sawResetOnFollowUp = true;
            preservedCtxOnReset =
              ev.view.stream.contextTokens === 10_500 &&
              ev.view.stream.contextWindow === 128_000;
          }
        }
      });

      const h1 = app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'first turn',
        emitHandoff: false,
      });
      await turn1StartedPromise;

      // Queue follow-up while turn 1 is still active
      const h2 = app.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'second turn',
        emitHandoff: false,
      });
      expect(h2.queued).toBe(true);

      releaseTurn1();
      await turn2StartedPromise;

      // At start of turn 2 (before turn 2 emits usage.updated), stream.usage must be undefined
      const liveAtTurn2Start = app.workSessionRunner.getLiveView(ws.id);
      expect(liveAtTurn2Start?.stream.usage).toBeUndefined();
      expect(liveAtTurn2Start?.stream.contextTokens).toBe(10_500);
      expect(liveAtTurn2Start?.stream.contextWindow).toBe(128_000);
      expect(sawResetOnFollowUp).toBe(true);
      expect(preservedCtxOnReset).toBe(true);

      releaseTurn2();
      await h1.promise;
      unsub();

      // Persisted total across both turns is exact sum with zero double counting
      const finalSummary = app.workSessions.getWorkSessionTokenUsage(ws.id);
      expect(finalSummary.total.totalTokens).toBe(10_500 + 12_400);
      expect(finalSummary.orchestrator.runCount).toBe(2);
    } finally {
      await app.close();
    }
  });
});

describe('S-155.3: TUI components token display & width safety (140 cols & 60 cols)', () => {
  const sessionStats: TokenUsageStats = {
    inputTokens: 120_000,
    uncachedInputTokens: 25_000,
    outputTokens: 22_000,
    totalTokens: 142_000,
    cacheReadTokens: 95_000,
    cacheWriteTokens: 0,
    thoughtTokens: 0,
    cacheHitRate: 95_000 / 120_000,
    turns: 4,
    toolCalls: 6,
    runCount: 2,
  };
  const taskStats: TokenUsageStats = {
    inputTokens: 10_200,
    uncachedInputTokens: 2_244,
    outputTokens: 2_100,
    totalTokens: 12_300,
    cacheReadTokens: 7_956,
    cacheWriteTokens: 0,
    thoughtTokens: 0,
    cacheHitRate: 7_956 / 10_200,
    turns: 2,
    toolCalls: 3,
    runCount: 1,
  };

  function assertWidthSafe(lines: readonly string[], maxWidth: number): void {
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(maxWidth);
    }
  }

  it('ComposerDockComponent shows context + cumulative token usage at 140 cols and stays width-safe at 60 cols', () => {
    const tui = new TUI(new MemoryTerminal(140, 40), true);
    const dock = new ComposerDockComponent(tui, {
      mode: 'sage',
      hasActiveWorkSession: true,
      domainSlug: 'personal',
      contextLabel: 'S-155 · active',
      agentLabel: 'native:openai@gpt-4o',
      reasoningEffort: 'medium',
      permissionMode: 'ask',
      outputMode: 'standard',
      displayCwd: '~/projects/orc',
      sessionTokens: 12_400,
      contextWindow: 1_000_000,
      sessionTokenUsage: sessionStats,
      sessionTotalDurationMs: 95_000,
      contextInjected: true,
      expandDetails: false,
      busy: false,
    });

    const wideLines = dock.render(140);
    assertWidthSafe(wideLines, 140);
    const widePlain = stripAnsi(wideLines.join('\n'));
    expect(widePlain).toContain('12.4k/1.00M');
    expect(widePlain).toContain('Σ142k');
    expect(widePlain).toContain('79%');

    const narrowLines = dock.render(60);
    assertWidthSafe(narrowLines, 60);
    expect(stripAnsi(narrowLines.join('\n'))).toContain('12.4k/1.00M');
  });

  it('MissionStripComponent shows session token badge and per-task token stats safely at 140 & 60 cols', () => {
    const ws = makeSampleWorkSession();
    const tasks = [
      makeSampleTask({ id: 't1', key: 'T1', title: 'Implement token normalization', roleId: 'fixer' }),
      makeSampleTask({ id: 't2', key: 'T2', title: 'Wire TUI displays', roleId: 'designer', status: 'in_progress' }),
    ];
    const roots = buildSessionTaskTree(tasks);
    const strip = new MissionStripComponent({
      session: ws,
      tasks,
      taskTree: {
        scopeType: 'work_session',
        scopeId: ws.id,
        roots,
        flat: tasks,
        summary: summarizeSessionTaskTree(roots),
      },
      runningSinceByTaskKey: new Map(),
      activeToolByTaskKey: new Map(),
      totalDurationMs: 42_000,
      sessionTokenUsage: sessionStats,
      taskTokenUsageById: new Map([['t1', taskStats]]),
    });

    const wideLines = strip.render(140);
    assertWidthSafe(wideLines, 140);
    const widePlain = stripAnsi(wideLines.join('\n'));
    expect(widePlain).toContain('Σ142k');
    expect(widePlain).toContain('↑10.2k ↓2.1k · 78%');

    const narrowLines = strip.render(60);
    assertWidthSafe(narrowLines, 60);
    expect(stripAnsi(narrowLines.join('\n'))).toContain('S-155');
  });

  it('TaskSidebarComponent shows compact token stats on Main, WorkSession, and Task rows safely', () => {
    const ws = makeSampleWorkSession();
    const tasks = [
      makeSampleTask({ id: 't1', key: 'T1', title: 'Normalize tokens', roleId: 'fixer' }),
    ];
    const roots = buildSessionTaskTree(tasks);
    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: 'personal',
        main: { running: false, isActive: false },
        sessions: [
          {
            session: ws,
            completedTasks: 1,
            totalTasks: 1,
            taskTree: roots,
            tokenUsage: sessionStats,
            isActive: true,
          },
        ],
        activeWorkSessionId: ws.id,
        currentPermissionMode: 'ask',
        busy: false,
        mainTokenUsage: normalizeUsageRecord({ inputTokens: 8_000, outputTokens: 1_200, totalTokens: 9_200 }),
        taskTokenUsageById: new Map([['t1', taskStats]]),
      },
      () => {},
      () => {},
    );

    const wideLines = sidebar.render(52, 20);
    assertWidthSafe(wideLines, 52);
    const widePlain = stripAnsi(wideLines.join('\n'));
    expect(widePlain).toContain('9.2k');
    expect(widePlain).toContain('142k');
    expect(widePlain).toContain('12.3k');

    const narrowLines = sidebar.render(26, 20);
    assertWidthSafe(narrowLines, 26);
  });

  it('BoardOverlayComponent renders token stats on Sessions, Tasks & Workers, and Archive tabs at 140 & 60 cols', () => {
    const ws = makeSampleWorkSession();
    const archivedWs = makeSampleWorkSession({
      id: 'ws_arch_1',
      code: 'S-150',
      title: 'Archived token session',
      status: 'done',
      archivedAt: new Date().toISOString(),
    });
    const tasks = [
      makeSampleTask({ id: 't1', key: 'T1', title: 'Accounting layer', roleId: 'fixer' }),
    ];
    const roots = buildSessionTaskTree(tasks);
    const boardData = {
      domainSlug: 'personal',
      sessions: [
        {
          session: ws,
          completedTasks: 1,
          totalTasks: 1,
          taskTree: roots,
          tokenUsage: sessionStats,
          isActive: true,
        },
      ],
      archivedSessions: [
        {
          session: archivedWs,
          completedTasks: 0,
          totalTasks: 0,
          tokenUsage: sessionStats,
          isActive: false,
        },
      ],
      taskScopes: [
        {
          id: `work_session:${ws.id}`,
          sessionCode: ws.code,
          label: `${ws.code} · ${ws.title}`,
          snapshot: {
            scopeType: 'work_session' as const,
            scopeId: ws.id,
            roots,
            flat: tasks,
            summary: summarizeSessionTaskTree(roots),
          },
        },
      ],
      workers: [
        {
          id: 't1',
          role: 'task' as const,
          specialistRole: 'fixer' as const,
          domainId: 'dom_1',
          workSessionId: ws.id,
          sessionCode: ws.code,
          sessionTitle: ws.title,
          sessionStatus: ws.status,
          taskId: 't1',
          taskKey: 'T1',
          taskTitle: 'Accounting layer',
          status: 'done' as const,
          dependsOn: [],
          effectiveAgentLabel: 'native:openai@gpt-4o',
          attempts: 1,
        },
      ],
      runningSinceByTaskKey: new Map<string, number>(),
      activeToolByTaskKey: new Map<string, string>(),
      taskTokenUsageById: new Map([['t1', taskStats]]),
    };

    // Tab 1: Sessions
    const boardSessions = new BoardOverlayComponent('sessions', boardData, () => {}, () => {});
    const tab1Wide = boardSessions.render(140);
    assertWidthSafe(tab1Wide, 140);
    expect(stripAnsi(tab1Wide.join('\n'))).toContain('Σ142k · 79%');
    assertWidthSafe(boardSessions.render(60), 60);

    // Tab 2: Tasks & Workers
    const boardTasks = new BoardOverlayComponent('tasks', boardData, () => {}, () => {});
    const tab2Wide = boardTasks.render(140);
    assertWidthSafe(tab2Wide, 140);
    expect(stripAnsi(tab2Wide.join('\n'))).toContain('↑10.2k ↓2.1k · 78%');
    assertWidthSafe(boardTasks.render(60), 60);

    // Tab 3: Archive
    const boardArchive = new BoardOverlayComponent('archive', boardData, () => {}, () => {});
    const tab3Wide = boardArchive.render(140);
    assertWidthSafe(tab3Wide, 140);
    expect(stripAnsi(tab3Wide.join('\n'))).toContain('Σ142k · 79%');
    assertWidthSafe(boardArchive.render(60), 60);
  });

  it('MessageFeedComponent renders detailed per-turn usage footer at 140 cols and falls back cleanly at 60 cols', () => {
    const feed = new MessageFeedComponent();
    const item = feed.startAssistantMessage('native:openai@gpt-4o');
    item.text = 'Completed token stats implementation.';
    item.status = 'done';
    item.tokens = 12_300;
    item.usage = {
      inputTokens: 10_200,
      cacheReadTokens: 7_956,
      outputTokens: 2_100,
      totalTokens: 12_300,
    };
    item.durationMs = 3_400;

    const wideLines = feed.render(140);
    assertWidthSafe(wideLines, 140);
    const widePlain = stripAnsi(wideLines.join('\n'));
    expect(widePlain).toContain('12.3k tok (in 10.2k · out 2.1k · hit 78%)');

    const narrowLines = feed.render(60);
    assertWidthSafe(narrowLines, 60);
    expect(stripAnsi(narrowLines.join('\n'))).toContain('12.3k tok');
  });

  it('keeps en/zh i18n keys in parity for new token labels', () => {
    expect(TUI_EN['tui.app.ctxTokens']).toContain('{tokens}');
    expect(TUI_ZH['tui.app.ctxTokens']).toContain('{tokens}');
    expect(TUI_EN['tui.app.ctxTokenBreakdown']).toContain('{breakdown}');
    expect(TUI_ZH['tui.app.ctxTokenBreakdown']).toContain('{breakdown}');
    expect(CLI_EN['cli.col.tokens']).toBeTruthy();
    expect(CLI_ZH['cli.col.tokens']).toBeTruthy();
  });
});

describe('S-182 Stage 1: A/B consecutive task attribution calibration', () => {
  it('calibrates A/B consecutive sticky-worker attribution across retry, truncation continuation, externalContext, and missing usage', async () => {
    const dir = await makeTempDir('orc-s182-ab-attr-');
    let t2Calls = 0;
    const bridge = new CustomUsageBridge(async (req) => {
      if (req.input.includes('TASK_A_OBJECTIVE')) {
        return {
          text: '## Summary\nTask A completed.\n## Artifacts\n- a.ts',
          // Anthropic-style exclusive input + cacheRead + cacheWrite
          usage: {
            inputTokens: 1_000,
            cacheReadTokens: 8_000,
            cacheWriteTokens: 1_000,
            outputTokens: 200,
            totalTokens: 10_200,
            turns: 1,
            toolCalls: 2,
          },
        };
      }
      if (req.input.includes('TASK_B_OBJECTIVE')) {
        t2Calls += 1;
        if (t2Calls === 1) {
          // Attempt 1 fails mid-turn after partial usage
          return {
            text: '',
            events: [
              {
                type: 'usage.updated',
                runId: 'r_b_try1',
                timestamp: new Date().toISOString(),
                usage: {
                  inputTokens: 2_000,
                  cacheReadTokens: 1_500,
                  outputTokens: 100,
                  totalTokens: 2_100,
                },
              },
            ],
            throwError: new Error('transient worker crash'),
          };
        }
        // Attempt 2 hits max_tokens truncation with unclosed code fence -> triggers L0 warm continuation
        return {
          text: 'Partial output before truncation:\n```ts\nconst x = 1;',
          stopReason: 'max_tokens',
          usage: {
            inputTokens: 5_000,
            cacheReadTokens: 4_000,
            outputTokens: 300,
            totalTokens: 5_300,
            turns: 1,
            toolCalls: 1,
          },
        };
      }
      if (req.input.includes('Your previous response appears truncated before completion.')) {
        return {
          text: '\n```\n## Summary\nTask B continued cleanly.\n## Artifacts\n- b.ts',
          usage: {
            inputTokens: 3_000,
            cacheReadTokens: 2_500,
            outputTokens: 150,
            totalTokens: 3_150,
            turns: 1,
            toolCalls: 0,
          },
        };
      }
      if (req.input.includes('TASK_C_MISSING_USAGE')) {
        return {
          text: '## Summary\nTask C completed without provider usage telemetry.\n## Artifacts\n- c.ts',
          omitUsage: true,
        };
      }
      // Role delegation call
      return {
        text: 'Explorer externalContext report',
        usage: {
          inputTokens: 6_000,
          cacheReadTokens: 4_000,
          outputTokens: 400,
          totalTokens: 6_400,
          turns: 1,
          toolCalls: 1,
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
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S-182 A/B calibration',
        goal: 'Verify consecutive same-worker attribution',
      });
      const tA = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Task A',
        roleId: 'fixer',
        objective: 'TASK_A_OBJECTIVE',
      });
      const tB = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Task B',
        roleId: 'fixer',
        objective: 'TASK_B_OBJECTIVE',
        reuseWorkerFromTaskKey: 'T1',
      });
      const tC = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T3',
        title: 'Task C',
        roleId: 'fixer',
        objective: 'TASK_C_MISSING_USAGE',
        reuseWorkerFromTaskKey: 'T1',
      });

      // 1. Run Task A cold on worker session S1
      await app.sessionTasks.runTask(ws.id, 'T1', { stickyWorker: true });

      // 2. Run Task B reusing S1: attempt 1 fails with partial usage, retry hits truncation + L0 continuation
      await expect(app.sessionTasks.runTask(ws.id, 'T2', { stickyWorker: true })).rejects.toThrow(
        'transient worker crash',
      );
      await app.sessionTasks.retryTask(ws.id, 'T2');

      // 3. Run Task C reusing S1 with missing usage telemetry
      await app.sessionTasks.runTask(ws.id, 'T3', { stickyWorker: true });

      // 4. Run an externalContext role delegation on the same WorkSession + a tagged externalContext run on tB
      await app.delegations.runSpecialist('explorer', 'Check repo structure', {
        cwd: dir,
        parentSessionId: ws.transcriptSessionId,
        persistToSessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
      });
      const taggedDlgRun = app.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionTaskId: tB.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
        model: 'gpt-4o',
      });
      app.store.finishRun(taggedDlgRun.id, {
        status: 'completed',
        usage: {
          inputTokens: 7_000,
          outputTokens: 500,
          totalTokens: 7_500,
          externalContext: true,
        },
      });

      // Confirm all 3 tasks shared the exact same workerSessionId while sessions.session_task_id remained tA.id
      const freshA = app.store.getSessionTaskById(tA.id)!;
      const freshB = app.store.getSessionTaskById(tB.id)!;
      const freshC = app.store.getSessionTaskById(tC.id)!;
      expect(freshA.workerSessionId).toBeTruthy();
      expect(freshB.workerSessionId).toBe(freshA.workerSessionId);
      expect(freshC.workerSessionId).toBe(freshA.workerSessionId);
      expect(app.store.getSession(freshA.workerSessionId!)?.sessionTaskId).toBe(tA.id);

      // Verify per-task attribution: zero bleed from B/C into A, zero externalContext bleed into B, zero leak into C
      const aStats = app.sessionTasks.getTaskTokenUsage(tA.id);
      expect(aStats.runCount).toBe(1);
      expect(aStats.inputTokens).toBe(10_000);
      expect(aStats.uncachedInputTokens).toBe(1_000);
      expect(aStats.cacheReadTokens).toBe(8_000);
      expect(aStats.cacheWriteTokens).toBe(1_000);
      expect(aStats.outputTokens).toBe(200);
      expect(aStats.totalTokens).toBe(10_200);

      const bStats = app.sessionTasks.getTaskTokenUsage(tB.id);
      expect(bStats.runCount).toBe(3); // attempt 1 partial + attempt 2 truncated + L0 continuation
      expect(bStats.totalTokens).toBe(2_100 + 5_300 + 3_150);
      expect(bStats.cacheReadTokens).toBe(1_500 + 4_000 + 2_500);

      // Task C had missing usage -> 0 in TaskTokenUsageStats, no fallback leak from S1
      const cStats = app.sessionTasks.getTaskTokenUsage(tC.id);
      expect(cStats.runCount).toBe(0);
      expect(cStats.totalTokens).toBe(0);

      // Consistency across getWorkSessionTokenUsage, getTaskTokenUsageMapByWorkSessions, and getSessionTaskTokenUsage
      const wsSummary = app.workSessions.getWorkSessionTokenUsage(ws.id);
      expect(wsSummary.byTaskId[tA.id]?.totalTokens).toBe(10_200);
      expect(wsSummary.byTaskId[tB.id]?.totalTokens).toBe(10_550);
      expect(wsSummary.byTaskId[tC.id]).toBeUndefined();
      expect(wsSummary.delegations.totalTokens).toBe(6_400 + 7_500);

      const batchMap = app.workSessions.getTaskTokenUsageMapByWorkSessions([ws.id]);
      expect(batchMap.get(tA.id)?.totalTokens).toBe(10_200);
      expect(batchMap.get(tB.id)?.totalTokens).toBe(10_550);

      // Fixed-window report reflects explicit unknown usage for T3 (never 0-filled), cold vs warm, and separated delegations
      const fixed = app.usage.getFixedWindowUsageReport({ workSessionId: ws.id });
      expect(fixed.byTaskId[tA.id]).toMatchObject({
        totalRunCount: 1,
        knownUsageRunCount: 1,
        unknownUsageRunCount: 0,
        usageCoverage: 'complete',
        inputTokens: 10_000,
        uncachedInputTokens: 1_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        outputTokens: 200,
        totalTokens: 10_200,
      });
      expect(fixed.byTaskId[tB.id]).toMatchObject({
        totalRunCount: 3,
        knownUsageRunCount: 3,
        unknownUsageRunCount: 0,
        usageCoverage: 'complete',
        totalTokens: 10_550,
      });
      expect(fixed.byTaskId[tC.id]).toMatchObject({
        totalRunCount: 1,
        knownUsageRunCount: 0,
        unknownUsageRunCount: 1,
        usageCoverage: 'unknown',
        inputTokens: null,
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        thoughtTokens: null,
        totalTokens: null,
      });
      expect(fixed.byTaskId[tC.id]?.knownUsage).toBeUndefined();
      expect(fixed.byContextWarmth.cold).toMatchObject({
        totalRunCount: 1,
        knownUsageRunCount: 1,
        unknownUsageRunCount: 0,
        usageCoverage: 'complete',
        totalTokens: 10_200,
      });
      expect(fixed.byContextWarmth.warm).toMatchObject({
        totalRunCount: 4,
        knownUsageRunCount: 3,
        unknownUsageRunCount: 1,
        usageCoverage: 'partial',
        totalTokens: 10_550,
      });
      expect(fixed.delegations).toMatchObject({
        totalRunCount: 2,
        knownUsageRunCount: 2,
        unknownUsageRunCount: 0,
        usageCoverage: 'complete',
        totalTokens: 13_900,
      });
      expect(fixed.primary.totalTokens).toBe(20_750);
      expect(fixed.total.totalTokens).toBe(34_650);
    } finally {
      await app.close();
    }
  });
});
