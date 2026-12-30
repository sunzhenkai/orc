import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { resolveBudgetAnalyticsEnabled } from '../src/domain/efficiency-flags.js';
import {
  computeVerifiableModelCostUsd,
  formatUsageReport,
  parseUsageCommandArgs,
  PRICING_TABLE_VERSION,
  type UsageReport,
} from '../src/domain/usage-command.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '');

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
  }
  return out;
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s188-c2',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  process.exitCode = undefined;
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 3 C2: session/task/window usage analytics, verifiable cost & once-only budget warning', () => {
  it('filters by session, task, and time window and reports failed, retry, wait, missing-usage counts, pricing version, and non-double-counted cost', async () => {
    const dir = await makeTempDir('orc-s188-c2-filters-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvider(app);

    const ws1 = app.workSessions.createWorkSession({
      title: 'Session One',
      goal: 'C2 analytics session 1',
      cwd: dir,
    });
    const ws2 = app.workSessions.createWorkSession({
      title: 'Session Two',
      goal: 'C2 analytics session 2',
      cwd: dir,
    });

    const t1 = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'T1',
      title: 'Auth refactor',
      objective: 'Refactor auth',
      acceptance: 'All auth tests pass',
      roleId: 'fixer',
    });
    const t2 = app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'T2',
      title: 'Missing usage task',
      objective: 'Check missing usage',
      roleId: 'explorer',
    });
    const tOther = app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'T_OTHER',
      title: 'Other session task',
      objective: 'Other work',
      roleId: 'fixer',
    });

    // T1 attempt 1 (failed, with partial usage + 1 task_wait)
    const r1Fail = app.store.createRun({
      sessionId: ws1.transcriptSessionId,
      workSessionId: ws1.id,
      sessionTaskId: t1.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.appendRunEvent(r1Fail.id, 'tool.started', { toolName: 'mcp__orc__task_wait' });
    app.store.finishRun(r1Fail.id, {
      status: 'failed',
      error: 'test failed',
      usage: {
        inputTokens: 20_000,
        cacheReadTokens: 10_000,
        outputTokens: 1_000,
        thoughtTokens: 400, // already included in outputTokens -> must NOT double-bill
        totalTokens: 21_000,
        turns: 1,
        toolCalls: 2,
      },
    });

    // T1 attempt 2 (retry succeeded + 2 task_wait calls)
    const r1Retry = app.store.createRun({
      sessionId: ws1.transcriptSessionId,
      workSessionId: ws1.id,
      sessionTaskId: t1.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.appendRunEvent(r1Retry.id, 'tool.started', { toolName: 'task_wait' });
    app.store.appendRunEvent(r1Retry.id, 'tool.started', { toolName: 'mcp__orc__task_wait' });
    app.store.finishRun(r1Retry.id, {
      status: 'completed',
      usage: {
        inputTokens: 100_000,
        cacheReadTokens: 60_000,
        outputTokens: 5_000,
        thoughtTokens: 2_000,
        totalTokens: 105_000,
        turns: 2,
        toolCalls: 4,
      },
    });

    // T2 run with missing usage_json
    const r2Missing = app.store.createRun({
      sessionId: ws1.transcriptSessionId,
      workSessionId: ws1.id,
      sessionTaskId: t2.id,
      harnessKind: 'acp',
      agentRef: 'acp:codex',
      model: 'gpt-5-mini',
    });
    app.store.finishRun(r2Missing.id, { status: 'completed' });

    // Other session run (must be excluded by --session ws1)
    const rOther = app.store.createRun({
      sessionId: ws2.transcriptSessionId,
      workSessionId: ws2.id,
      sessionTaskId: tOther.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.finishRun(rOther.id, {
      status: 'completed',
      usage: {
        inputTokens: 500_000,
        outputTokens: 10_000,
        totalTokens: 510_000,
        turns: 1,
        toolCalls: 1,
      },
    });

    // Set deterministic timestamps to test --since / --until windowing
    app.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-20T00:00:00.000Z', r1Fail.id);
    app.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-30T10:00:00.000Z', r1Retry.id);
    app.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-30T11:00:00.000Z', r2Missing.id);
    app.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-30T12:00:00.000Z', rOther.id);

    // 1. Session-filtered query (ws1 only)
    const ws1Rep = await app.usage.queryUsageFromArgs(`local --session ${ws1.code}`);
    const lu1 = ws1Rep.localUsage!;
    expect(lu1.sessionCode).toBe(ws1.code);
    expect(lu1.total.totalTokens).toBe(126_000);
    expect(lu1.runBreakdown).toEqual({
      totalRuns: 3,
      completedRuns: 2,
      failedRuns: 1,
      cancelledRuns: 0,
      runningRuns: 0,
      retryRuns: 1,
      waitCalls: 3,
      missingUsageRuns: 1,
    });
    // Exact gpt-5 cost: uncached=(10k+40k)=50k * 1.25/1M = 0.0625; cacheRead=70k * 0.125/1M = 0.00875;
    // output=6k * 10/1M = 0.06 -> total = 0.13125 (thoughtTokens NOT double-billed!)
    // Because r2Missing has missing usage (missingUsageRuns=1), overall session status is 'partial'
    expect(lu1.costSummary?.pricingVersion).toBe(PRICING_TABLE_VERSION);
    expect(lu1.costSummary?.status).toBe('partial');
    expect(lu1.costSummary?.verifiableCostUsd).toBeCloseTo(0.13125, 6);
    expect(lu1.topDrivers?.[0]?.taskKey).toBe('T1');
    const t2Driver = lu1.topDrivers?.find((d) => d.taskKey === 'T2');
    expect(t2Driver?.costStatus).toBe('unpriced');
    expect(t2Driver?.verifiableCostUsd).toBeNull();

    // 2. Session + task filter (T1 only — 0 missing usage -> status is 'verified')
    const t1Rep = await app.usage.queryUsageFromArgs(
      `local --session ${ws1.code} --task T1`,
    );
    expect(t1Rep.localUsage?.taskKey).toBe('T1');
    expect(t1Rep.localUsage?.costSummary?.status).toBe('verified');
    expect(t1Rep.localUsage?.runBreakdown).toMatchObject({
      totalRuns: 2,
      failedRuns: 1,
      retryRuns: 1,
      waitCalls: 3,
      missingUsageRuns: 0,
    });

    // 3. Time-window filter (--since / --until excludes old 2026-12-20 failed run)
    const winRep = await app.usage.queryUsageFromArgs(
      `local --session ${ws1.code} --since 2026-12-30T00:00:00.000Z --until 2026-12-30T11:30:00.000Z`,
    );
    expect(winRep.localUsage?.runBreakdown).toMatchObject({
      totalRuns: 2,
      failedRuns: 0,
      waitCalls: 2,
      missingUsageRuns: 1,
    });
    expect(winRep.localUsage?.total.totalTokens).toBe(105_000);
  });

  it('never reports $0 for models with missing pricing (reports unpriced/null and partial accurately)', async () => {
    // Unit verification
    const unpricedUnit = computeVerifiableModelCostUsd('custom-unpriced-model-x', {
      inputTokens: 100_000,
      uncachedInputTokens: 100_000,
      outputTokens: 10_000,
      totalTokens: 110_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 0,
      turns: 1,
      toolCalls: 1,
      runCount: 1,
    });
    expect(unpricedUnit.status).toBe('unpriced');
    expect(unpricedUnit.costUsd).toBeNull();

    const dir = await makeTempDir('orc-s188-c2-unpriced-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Unpriced model session',
      goal: 'Verify unknown pricing never reports $0',
      cwd: dir,
    });

    const rUnpriced = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      harnessKind: 'native',
      agentRef: 'native:local-vllm',
      model: 'custom-unpriced-local-v9',
    });
    app.store.finishRun(rUnpriced.id, {
      status: 'completed',
      usage: {
        inputTokens: 50_000,
        outputTokens: 10_000,
        totalTokens: 60_000,
        turns: 1,
        toolCalls: 0,
      },
    });

    // Purely unpriced session -> verifiableCostUsd === null (NEVER 0)
    const repUnpriced = await app.usage.queryUsageFromArgs(`local --session ${ws.code}`);
    expect(repUnpriced.localUsage?.costSummary?.status).toBe('unpriced');
    expect(repUnpriced.localUsage?.costSummary?.verifiableCostUsd).toBeNull();
    expect(repUnpriced.localUsage?.costSummary?.unpricedModels).toContain(
      'custom-unpriced-local-v9',
    );
    expect(repUnpriced.localUsage?.rows[0]?.verifiableCostUsd).toBeNull();
    const formattedUnpriced = formatUsageReport(repUnpriced);
    expect(formattedUnpriced).toContain('unknown / unpriced');
    expect(formattedUnpriced).toContain('custom-unpriced-local-v9');
    expect(formattedUnpriced).not.toContain('$0.00');

    // Unpriced session must NOT trigger a budget warning
    const budgetCheckUnpriced = app.usage.evaluateSessionBudget(ws.code, { thresholdUsd: 0.0001 });
    expect(budgetCheckUnpriced.exceeded).toBe(false);
    expect(budgetCheckUnpriced.warning).toBeUndefined();

    // Add a priced gpt-5 run -> status becomes 'partial' with only verifiable gpt-5 cost
    const rPriced = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.finishRun(rPriced.id, {
      status: 'completed',
      usage: {
        inputTokens: 100_000,
        outputTokens: 10_000,
        totalTokens: 110_000,
        turns: 1,
        toolCalls: 1,
      },
    });
    const repPartial = await app.usage.queryUsageFromArgs(`local --session ${ws.code}`);
    expect(repPartial.localUsage?.costSummary?.status).toBe('partial');
    // 100k * 1.25/1M + 10k * 10/1M = 0.125 + 0.1 = 0.225
    expect(repPartial.localUsage?.costSummary?.verifiableCostUsd).toBeCloseTo(0.225, 6);
    expect(repPartial.localUsage?.costSummary?.unpricedRowCount).toBe(1);
    expect(formatUsageReport(repPartial)).toContain('partial; 1 unpriced');
  });

  it('fires session budget threshold warning at most once with top drivers without mutating model, acceptance, or budget', async () => {
    const dir = await makeTempDir('orc-s188-c2-budget-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Budget guard test',
      goal: 'Warn once without side effects',
      cwd: dir,
    });
    const tBig = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'BIG',
      title: 'Heavy synthesis',
      objective: 'Analyze large repo',
      acceptance: 'STRICT_ACCEPTANCE_CRITERION_MUST_NOT_CHANGE',
      roleId: 'fixer',
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
    });
    const tSmall = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SMALL',
      title: 'Small lookup',
      objective: 'Quick check',
      roleId: 'explorer',
    });

    const rBig = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: tBig.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.finishRun(rBig.id, {
      status: 'completed',
      usage: { inputTokens: 200_000, outputTokens: 20_000, totalTokens: 220_000, turns: 2, toolCalls: 3 },
    });
    const rSmall = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: tSmall.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5-mini',
    });
    app.store.finishRun(rSmall.id, {
      status: 'completed',
      usage: { inputTokens: 10_000, outputTokens: 1_000, totalTokens: 11_000, turns: 1, toolCalls: 1 },
    });

    app.usage.setSessionBudget(ws.code, 0.1);

    // 1st query triggers warning once with BIG as top driver
    const first = await app.usage.queryUsageFromArgs(`local --session ${ws.code}`);
    expect(first.localUsage?.budgetWarning).toBeDefined();
    expect(first.localUsage?.budgetWarning?.thresholdUsd).toBe(0.1);
    expect(first.localUsage?.budgetWarning?.verifiableCostUsd).toBeGreaterThan(0.4);
    expect(first.localUsage?.budgetWarning?.topDrivers[0]?.taskKey).toBe('BIG');
    expect(formatUsageReport(first)).toContain('Budget Warning');

    // 2nd query MUST NOT re-fire warning
    const second = await app.usage.queryUsageFromArgs(`local --session ${ws.code}`);
    expect(second.localUsage?.budgetWarning).toBeUndefined();
    expect(second.localUsage?.budgetWarningAlreadyFired).toBe(true);
    expect(formatUsageReport(second)).not.toContain('Budget Warning');

    // Direct evaluateSessionBudget also reports alreadyWarned=true with no duplicate warning
    const direct = app.usage.evaluateSessionBudget(ws.code);
    expect(direct.exceeded).toBe(true);
    expect(direct.alreadyWarned).toBe(true);
    expect(direct.warning).toBeUndefined();

    // Strict non-mutation invariant: model, acceptance, and budget remain untouched
    const taskAfter = app.store.getSessionTaskByKey('work_session', ws.id, 'BIG')!;
    expect(taskAfter.binding?.model).toBe('gpt-5');
    expect(taskAfter.acceptance).toBe('STRICT_ACCEPTANCE_CRITERION_MUST_NOT_CHANGE');
    expect(app.usage.getSessionBudget(ws.code)).toBe(0.1);
    expect(app.agents.getActiveProvider()?.defaultModel).toBe('gpt-5');
  });

  it('maintains 3-surface parity across CLI (orc usage local), REPL ($usage), and TUI/UsageService, and honors ORC_EXP_BUDGET_ANALYTICS=0 rollback', async () => {
    expect(resolveBudgetAnalyticsEnabled({ env: {} })).toBe(true);
    expect(resolveBudgetAnalyticsEnabled({ env: { ORC_EXP_BUDGET_ANALYTICS: '0' } })).toBe(false);

    const parsed = parseUsageCommandArgs(
      'local --session S-1 --task T1 --window 24h --budget 0.5',
    );
    expect(parsed).toMatchObject({
      scope: 'local',
      sessionRef: 'S-1',
      taskRef: 'T1',
      window: '24h',
      budgetUsd: 0.5,
    });

    const dir = await makeTempDir('orc-s188-c2-parity-');
    const dbPath = path.join(dir, 'orc.db');
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Parity session',
      goal: '3-surface usage parity',
      cwd: dir,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Parity task',
      objective: 'Run check',
      roleId: 'fixer',
    });
    const r1 = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: t1.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.appendRunEvent(r1.id, 'tool.started', { toolName: 'task_wait' });
    app.store.finishRun(r1.id, {
      status: 'completed',
      usage: { inputTokens: 40_000, outputTokens: 4_000, totalTokens: 44_000, turns: 1, toolCalls: 2 },
    });

    // Surface 1: TUI / shared UsageService path (`parseUsageCommandArgs` -> `app.usage.queryUsage` -> `formatUsageReport`)
    const tuiReport = await app.usage.queryUsageFromArgs(
      `local --session ${ws.code} --task T1`,
    );
    const tuiFormatted = formatUsageReport(tuiReport);

    // Surface 2: CLI (`orc usage local --session ... --task ... --json` & text)
    const cli = buildCli(() =>
      createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() }),
    );
    const cliJsonRaw = await captureStdout(async () => {
      await cli.parseAsync(
        ['usage', 'local', '--session', ws.code, '--task', 'T1', '--json'],
        { from: 'user' },
      );
    });
    const cliReport = JSON.parse(cliJsonRaw) as UsageReport;

    const cliText = stripAnsi(
      await captureStdout(async () => {
        await cli.parseAsync(
          ['usage', 'local', '--session', ws.code, '--task', 'T1'],
          { from: 'user' },
        );
      }),
    ).trim();

    // Surface 3: REPL (`$usage local --session ... --task ...`)
    const input = new PassThrough();
    const output = new PassThrough();
    let promptCount = 0;
    output.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('>')) promptCount += 1;
    });
    const replOut = stripAnsi(
      await captureStdout(async () => {
        const replPromise = startChatRepl(app, { cwd: dir, input, output });
        const deadline = Date.now() + 4000;
        while (promptCount < 1 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        const before = promptCount;
        input.write(`$usage local --session ${ws.code} --task T1\n`);
        while (promptCount <= before && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        input.write('$exit\n');
        await replPromise;
      }),
    );

    // Exact accounting parity across CLI, REPL, and TUI
    expect(cliReport.localUsage?.total).toEqual(tuiReport.localUsage?.total);
    expect(cliReport.localUsage?.runBreakdown).toEqual(tuiReport.localUsage?.runBreakdown);
    expect(cliReport.localUsage?.costSummary).toEqual(tuiReport.localUsage?.costSummary);
    expect(cliText).toBe(tuiFormatted);
    expect(replOut).toContain(`Local Token Usage (all time · session=${ws.code} · task=T1):`);
    expect(replOut).toContain(`Cost (${PRICING_TABLE_VERSION}): $0.09 (verified)`);
    expect(replOut).toContain('Runs: total=1 · failed=0 · retries=0 · waits=1 · missing_usage=0');

    // Rollback switch: ORC_EXP_BUDGET_ANALYTICS=0 disables C2 analytics & budget warnings cleanly
    const appOff = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(),
      env: { ORC_EXP_BUDGET_ANALYTICS: '0' },
    });
    openApps.push(appOff);
    expect(appOff.usage.isBudgetAnalyticsEnabled()).toBe(false);

    const offRep = await appOff.usage.queryUsageFromArgs(
      `local --session ${ws.code} --budget 0.01`,
    );
    expect(offRep.localUsage?.runBreakdown).toBeUndefined();
    expect(offRep.localUsage?.costSummary).toBeUndefined();
    expect(offRep.localUsage?.topDrivers).toBeUndefined();
    expect(offRep.localUsage?.budgetWarning).toBeUndefined();
    expect(appOff.usage.evaluateSessionBudget(ws.code, { thresholdUsd: 0.01 })).toEqual({
      exceeded: false,
      alreadyWarned: false,
    });
  });

  it('never prices activity-only ({turns,toolCalls}) or NULL-usage runs as $0.00 (verified) and marks missingUsageRuns as unpriced/partial', async () => {
    const dir = await makeTempDir('orc-s188-c2-missing-usage-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Missing & activity-only usage session',
      goal: 'Ensure missing token usage never reports $0.00',
      cwd: dir,
    });
    const tActivity = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'ACT',
      title: 'Activity-only run',
      objective: 'Run with turns/toolCalls only',
      roleId: 'explorer',
    });
    const tNull = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'NUL',
      title: 'NULL-usage run',
      objective: 'Run with null usage_json',
      roleId: 'explorer',
    });

    // Activity-only usage_json (known priced model gpt-5, 0 tokens, turns=2, toolCalls=3)
    const rAct = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: tActivity.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.finishRun(rAct.id, {
      status: 'completed',
      usage: { turns: 2, toolCalls: 3 },
    });

    // NULL usage_json (known priced model gpt-5-mini)
    const rNull = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: tNull.id,
      harnessKind: 'acp',
      agentRef: 'acp:codex',
      model: 'gpt-5-mini',
    });
    app.store.finishRun(rNull.id, { status: 'completed' });

    const repOnlyMissing = await app.usage.queryUsageFromArgs(`local --session ${ws.code}`);
    const luMissing = repOnlyMissing.localUsage!;
    expect(luMissing.rows).toEqual([]);
    expect(luMissing.total.runCount).toBe(0);
    expect(luMissing.runBreakdown?.totalRuns).toBe(2);
    expect(luMissing.runBreakdown?.missingUsageRuns).toBe(2);
    expect(luMissing.costSummary?.status).toBe('unpriced');
    expect(luMissing.costSummary?.verifiableCostUsd).toBeNull();
    expect(luMissing.topDrivers?.length).toBe(2);
    for (const drv of luMissing.topDrivers ?? []) {
      expect(drv.costStatus).toBe('unpriced');
      expect(drv.verifiableCostUsd).toBeNull();
    }
    const formattedOnlyMissing = formatUsageReport(repOnlyMissing);
    expect(formattedOnlyMissing).toContain('unknown / unpriced');
    expect(formattedOnlyMissing).not.toContain('$0.00');
    expect(formattedOnlyMissing).not.toContain('(verified)');

    // Adding a known-token priced run transitions costSummary.status to 'partial' (missingUsageRuns > 0)
    const tKnown = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'KNOWN',
      title: 'Known token run',
      objective: 'Run with real token usage',
      roleId: 'fixer',
    });
    const rKnown = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: tKnown.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.finishRun(rKnown.id, {
      status: 'completed',
      usage: { inputTokens: 100_000, outputTokens: 10_000, totalTokens: 110_000, turns: 1, toolCalls: 1 },
    });

    const repPartial = await app.usage.queryUsageFromArgs(`local --session ${ws.code}`);
    const luPartial = repPartial.localUsage!;
    expect(luPartial.costSummary?.status).toBe('partial');
    expect(luPartial.costSummary?.verifiableCostUsd).toBeCloseTo(0.225, 6);
    expect(luPartial.rows.length).toBe(1);
    expect(luPartial.rows[0]?.stats.runCount).toBe(1);
    const actDrv = luPartial.topDrivers?.find((d) => d.taskKey === 'ACT');
    const nulDrv = luPartial.topDrivers?.find((d) => d.taskKey === 'NUL');
    const knownDrv = luPartial.topDrivers?.find((d) => d.taskKey === 'KNOWN');
    expect(actDrv?.costStatus).toBe('unpriced');
    expect(actDrv?.verifiableCostUsd).toBeNull();
    expect(nulDrv?.costStatus).toBe('unpriced');
    expect(nulDrv?.verifiableCostUsd).toBeNull();
    expect(knownDrv?.costStatus).toBe('verified');
    expect(knownDrv?.verifiableCostUsd).toBeCloseTo(0.225, 6);
    const formattedPartial = formatUsageReport(repPartial);
    expect(formattedPartial).toContain('partial; 2 missing usage');
    expect(formattedPartial).not.toContain('$0.00');
  });

  it('evaluates session budget against full-session spend on task/window-filtered queries and rejects --budget without --session', async () => {
    const dir = await makeTempDir('orc-s188-c2-budget-scope-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Budget scope test',
      goal: 'Ensure budget checks full session even with task/window filters',
      cwd: dir,
    });
    const tBig = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'BIG',
      title: 'Expensive old task',
      objective: 'Spend > $0.40',
      roleId: 'fixer',
    });
    const tTiny = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'TINY',
      title: 'Cheap recent task',
      objective: 'Spend < $0.01',
      roleId: 'explorer',
    });

    const rBig = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: tBig.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app.store.finishRun(rBig.id, {
      status: 'completed',
      usage: { inputTokens: 200_000, outputTokens: 20_000, totalTokens: 220_000, turns: 1, toolCalls: 1 },
    });
    const rTiny = app.store.createRun({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionTaskId: tTiny.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5-mini',
    });
    app.store.finishRun(rTiny.id, {
      status: 'completed',
      usage: { inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100, turns: 1, toolCalls: 1 },
    });

    app.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-20T00:00:00.000Z', rBig.id);
    app.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-30T10:00:00.000Z', rTiny.id);

    // Reject --budget without --session
    await expect(app.usage.queryUsageFromArgs('local --budget 0.1')).rejects.toThrow(
      /--budget requires --session/i,
    );
    expect(() => app.usage.getLocalTokenUsage({ budgetUsd: 0.1 })).toThrow(
      /--budget requires --session/i,
    );
    expect(() => app.usage.getLocalTokenUsage({ taskRef: tTiny.id, budgetUsd: 0.1 })).toThrow(
      /--budget requires --session/i,
    );

    // Task-filtered query (--task TINY) still evaluates full-session spend (~$0.45 > $0.10)
    const taskFiltered = await app.usage.queryUsageFromArgs(
      `local --session ${ws.code} --task TINY --budget 0.1`,
    );
    expect(taskFiltered.localUsage?.total.totalTokens).toBe(1_100);
    expect(taskFiltered.localUsage?.budgetWarning).toBeDefined();
    expect(taskFiltered.localUsage?.budgetWarning?.verifiableCostUsd).toBeGreaterThan(0.4);
    expect(taskFiltered.localUsage?.budgetWarning?.topDrivers[0]?.taskKey).toBe('BIG');

    // Window-filtered query on a fresh app instance also evaluates full-session spend
    const app2 = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app2);
    seedProvider(app2);
    const ws2 = app2.workSessions.createWorkSession({
      title: 'Window budget scope test',
      goal: 'Check window filter budget evaluation',
      cwd: dir,
    });
    const rOld = app2.store.createRun({
      sessionId: ws2.transcriptSessionId,
      workSessionId: ws2.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5',
    });
    app2.store.finishRun(rOld.id, {
      status: 'completed',
      usage: { inputTokens: 200_000, outputTokens: 20_000, totalTokens: 220_000, turns: 1, toolCalls: 1 },
    });
    const rNew = app2.store.createRun({
      sessionId: ws2.transcriptSessionId,
      workSessionId: ws2.id,
      harnessKind: 'native',
      agentRef: 'native:openai',
      model: 'gpt-5-mini',
    });
    app2.store.finishRun(rNew.id, {
      status: 'completed',
      usage: { inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100, turns: 1, toolCalls: 1 },
    });
    app2.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-20T00:00:00.000Z', rOld.id);
    app2.store['db']
      .prepare('UPDATE runs SET started_at = ? WHERE id = ?')
      .run('2026-12-30T10:00:00.000Z', rNew.id);

    const winFiltered = await app2.usage.queryUsageFromArgs(
      `local --session ${ws2.code} --since 2026-12-30T00:00:00.000Z --budget 0.1`,
    );
    expect(winFiltered.localUsage?.total.totalTokens).toBe(1_100);
    expect(winFiltered.localUsage?.budgetWarning).toBeDefined();
    expect(winFiltered.localUsage?.budgetWarning?.verifiableCostUsd).toBeGreaterThan(0.4);
  });
});
