import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessRunResult } from 'harnix';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';

const tempDirs: string[] = [];
const openStores: SqliteStore[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s172-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (openStores.length > 0) {
    openStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-172 Package C — SQLite PRAGMAs, prepared statement cache & decision_logs governance', () => {
  it('applies synchronous=NORMAL (1), temp_store=MEMORY (2), and cache_size=-16384 on file-backed SqliteStore', () => {
    const dir = makeTempDir('orc-s172-pragma-');
    const dbPath = path.join(dir, 'orc.db');
    const store = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    openStores.push(store);

    const synchronous = store.db.prepare('PRAGMA synchronous').get() as { synchronous?: number };
    const tempStore = store.db.prepare('PRAGMA temp_store').get() as { temp_store?: number };
    const cacheSize = store.db.prepare('PRAGMA cache_size').get() as { cache_size?: number };
    const journalMode = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };

    expect(journalMode.journal_mode?.toLowerCase()).toBe('wal');
    expect(synchronous.synchronous).toBe(1);
    expect(tempStore.temp_store).toBe(2);
    expect(cacheSize.cache_size).toBe(-16384);
  });

  it('constructs DecisionLogRecord directly in createDecisionLog without issuing SELECT and caches hot prepared statements', () => {
    const dir = makeTempDir('orc-s172-stmt-');
    const dbPath = path.join(dir, 'orc.db');
    const store = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    openStores.push(store);

    const domain = store.getActiveDomain();
    const session = store.createSession({ domainId: domain.id, kind: 'main', title: 'S', cwd: dir });
    const ws = store.createWorkSession({
      domainId: domain.id,
      title: 'Perf WS',
      goal: 'Benchmark prepared statements',
      cwd: dir,
    });
    const run = store.createRun({
      sessionId: session.id,
      workSessionId: ws.id,
      harnessKind: 'native',
      agentRef: 'native:test',
    });

    const prepareSpy = vi.spyOn(store.db, 'prepare');

    // 1. createDecisionLog with full optional fields + rounded/clamped latencyMs + undefined property in decision
    const createdFull = store.createDecisionLog({
      domainId: domain.id,
      workSessionId: ws.id,
      sessionId: session.id,
      scenario: 'main_route',
      source: 'decision_llm',
      bindingLabel: 'openai/gpt-4o-mini',
      model: 'gpt-4o-mini',
      confidence: 'high',
      decision: { action: 'dispatch_new', optionalNote: undefined, nested: { ok: true } },
      rationale: '明确要求修改代码',
      signals: ['code_edit', 'explicit_fix'],
      latencyMs: 42.6,
      fallbackReason: 'none_test',
    });

    // No SELECT query should have been prepared during createDecisionLog
    const preparedSqlsAfterFirst = prepareSpy.mock.calls.map((c) => String(c[0]));
    expect(preparedSqlsAfterFirst.some((sql) => /^\s*SELECT\b/iu.test(sql))).toBe(false);
    expect(preparedSqlsAfterFirst).toHaveLength(1);
    expect(createdFull.latencyMs).toBe(43);

    // 2. Second createDecisionLog with minimal fields reuses cached INSERT statement (0 new prepares)
    const createdMin = store.createDecisionLog({
      scenario: 'danger_guard',
      source: 'fast_path',
      confidence: 'high',
      decision: { dangerous: true },
      rationale: '命中确定性高危规则',
      latencyMs: -3.2,
    });
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(createdMin.latencyMs).toBe(0);
    expect(createdMin.signals).toEqual([]);
    expect('domainId' in createdMin).toBe(false);
    expect('workSessionId' in createdMin).toBe(false);
    expect('sessionId' in createdMin).toBe(false);
    expect('bindingLabel' in createdMin).toBe(false);
    expect('model' in createdMin).toBe(false);
    expect('fallbackReason' in createdMin).toBe(false);
    expect('feedback' in createdMin).toBe(false);
    expect('feedbackNote' in createdMin).toBe(false);

    // Verify exact shape/field parity with getDecisionLog(id)
    expect(createdFull).toEqual(store.getDecisionLog(createdFull.id));
    expect(createdMin).toEqual(store.getDecisionLog(createdMin.id));

    // 3. Verify statement caching on appendRunEvent, getDomainById, and getWorkSessionById
    prepareSpy.mockClear();
    store.appendRunEvent(run.id, 'tool.started', { step: 1 });
    store.appendRunEvent(run.id, 'tool.completed', { step: 2 });
    store.appendRunEvent(run.id, 'run.progress', { step: 3 });
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    prepareSpy.mockClear();
    expect(store.getDomainById(domain.id)?.id).toBe(domain.id);
    expect(store.getDomainById(domain.id)?.id).toBe(domain.id);
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    // getWorkSessionById was already warmed during createWorkSession -> 0 new prepares here
    prepareSpy.mockClear();
    expect(store.getWorkSessionById(ws.id)?.id).toBe(ws.id);
    expect(store.getWorkSessionById(ws.id)?.id).toBe(ws.id);
    expect(prepareSpy).toHaveBeenCalledTimes(0);

    // Close & reopen to verify cache lifecycle and cold->warm caching on getWorkSessionById
    store.close();
    openStores.pop();
    const freshStore = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    openStores.push(freshStore);
    const freshPrepareSpy = vi.spyOn(freshStore.db, 'prepare');
    expect(freshStore.getWorkSessionById(ws.id)?.id).toBe(ws.id);
    expect(freshStore.getWorkSessionById(ws.id)?.id).toBe(ws.id);
    expect(freshPrepareSpy).toHaveBeenCalledTimes(1);
  });

  it('prunes expired and excess decision_logs while preserving feedback rows, and runs on startup auto-maintenance', () => {
    const dir = makeTempDir('orc-s172-prune-');
    const dbPath = path.join(dir, 'orc.db');
    const store = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    openStores.push(store);

    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 30 * 86_400_000).toISOString();
    const ins = store.db.prepare(`
      INSERT INTO decision_logs (
        id, scenario, source, confidence, decision_json, rationale,
        signals_json, latency_ms, feedback, feedback_note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 4 old rows without feedback (should be deleted by age)
    for (let i = 0; i < 4; i += 1) {
      ins.run(
        `dec_old_${i}`,
        'main_route',
        'decision_llm',
        'high',
        '{"action":"direct"}',
        'old unreviewed',
        '[]',
        10,
        null,
        null,
        oldIso,
      );
    }

    // 2 old rows WITH feedback (MUST NEVER be deleted)
    ins.run(
      'dec_old_fb_1',
      'main_route',
      'decision_llm',
      'high',
      '{"action":"direct"}',
      'old confirmed',
      '[]',
      10,
      'confirmed',
      'good route',
      oldIso,
    );
    ins.run(
      'dec_old_fb_2',
      'danger_guard',
      'decision_llm',
      'medium',
      '{"dangerous":true}',
      'old false positive',
      '[]',
      15,
      'false_positive',
      'safe script',
      oldIso,
    );

    // 5 recent rows without feedback (with maxRows=3, oldest 2 should be deleted by cap)
    for (let i = 0; i < 5; i += 1) {
      const ts = new Date(nowMs - (5 - i) * 60_000).toISOString();
      ins.run(
        `dec_recent_${i}`,
        'main_route',
        'decision_llm',
        'high',
        `{"idx":${i}}`,
        `recent ${i}`,
        '[]',
        12,
        null,
        null,
        ts,
      );
    }

    const pruned = store.pruneOldDecisionLogs({ retentionDays: 14, maxRows: 3, nowMs });
    expect(pruned.deletedByAge).toBe(4);
    expect(pruned.deletedByCap).toBe(2);

    // Feedback rows preserved; only 3 newest non-feedback rows remain
    expect(store.getDecisionLog('dec_old_fb_1')?.feedback).toBe('confirmed');
    expect(store.getDecisionLog('dec_old_fb_2')?.feedback).toBe('false_positive');
    expect(store.getDecisionLog('dec_recent_0')).toBeUndefined();
    expect(store.getDecisionLog('dec_recent_1')).toBeUndefined();
    expect(store.getDecisionLog('dec_recent_2')).toBeDefined();
    expect(store.getDecisionLog('dec_recent_3')).toBeDefined();
    expect(store.getDecisionLog('dec_recent_4')).toBeDefined();

    // Seed another expired unreviewed row and reopen store WITH startup auto-maintenance enabled
    ins.run(
      'dec_startup_old',
      'session_title',
      'decision_llm',
      'high',
      '{"title":"Old"}',
      'expired before startup',
      '[]',
      8,
      null,
      null,
      oldIso,
    );
    store.close();
    openStores.pop();

    const reopened = new SqliteStore({ dbPath });
    openStores.push(reopened);

    expect(reopened.getDecisionLog('dec_startup_old')).toBeUndefined();
    expect(reopened.getDecisionLog('dec_old_fb_1')?.feedback).toBe('confirmed');
    expect(reopened.getDecisionLog('dec_old_fb_2')?.feedback).toBe('false_positive');
    expect(reopened.getDecisionLog('dec_recent_4')).toBeDefined();
  });

  it('skips decision_logs DB persistence for benign danger_guard fast_path while auditing risky, LLM, fallback, forceAudit, and other scenarios', async () => {
    const cwd = makeTempDir('orc-s172-dec-cwd-');
    const orcHome = makeTempDir('orc-s172-dec-home-');
    let llmMode: 'danger' | 'safe' | 'fail' | 'route' = 'danger';

    const bridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        if (llmMode === 'fail') {
          throw new Error('simulated decision timeout');
        }
        let text = '';
        if (req.systemPrompt?.includes('[orc:decision:danger_guard]')) {
          text =
            llmMode === 'danger'
              ? JSON.stringify({
                  dangerous: true,
                  category: 'fs_destructive',
                  reason: 'Python 递归删除目录',
                  confidence: 'high',
                })
              : JSON.stringify({
                  dangerous: false,
                  category: null,
                  reason: '纯本地只读计算',
                  confidence: 'high',
                });
        } else {
          text = JSON.stringify({
            action: 'direct',
            requireWorktree: false,
            confidence: 'high',
            rationale: '简单问答直答即可',
          });
        }
        const result: HarnessRunResult = {
          runId: 'run_s172',
          sessionId: req.sessionId,
          text,
          stopReason: 'completed',
          messages: [],
          usage: { turns: 1, toolCalls: 0, inputTokens: 50, outputTokens: 20, totalTokens: 70 },
        };
        return { result, warnings: [] };
      },
      closeSession: async () => {},
      closeAll: async () => {},
    };

    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      decisionTimeoutMs: 5000,
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o-mini',
      models: ['gpt-4o-mini'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');
    app.decisions.updateConfig({ enabled: true, mode: 'auto', auditEnabled: true });

    // 1. Benign danger_guard fast_path (read-only shell, local test, non-execute tool) -> 0 DB rows
    const benign1 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { command: 'git status -sb' } } },
      { domainSlug: 'personal', cwd },
    );
    const benign2 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { command: 'pnpm test' } } },
      { domainSlug: 'personal', cwd },
    );
    const benign3 = await app.decisions.decideDangerGuard(
      { request: { toolName: 'read_file', toolKind: 'read', input: { path: 'README.md' } } },
      { domainSlug: 'personal', cwd },
    );
    expect(benign1.source).toBe('fast_path');
    expect(benign1.result.dangerous).toBe(false);
    expect(benign1.logId).toBeUndefined();
    expect(benign2.logId).toBeUndefined();
    expect(benign3.logId).toBeUndefined();
    expect(app.store.listDecisionLogs({ limit: 50 })).toHaveLength(0);

    // 2. forceAudit: true overrides skip for benign danger_guard fast_path
    const forced = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { command: 'git status -sb' } } },
      { domainSlug: 'personal', cwd, forceAudit: true },
    );
    expect(forced.source).toBe('fast_path');
    expect(forced.result.dangerous).toBe(false);
    expect(forced.logId).toBeDefined();
    expect(app.store.listDecisionLogs({ limit: 50 })).toHaveLength(1);

    // 3. Deterministic dangerous=true fast_path -> MUST persist audit row
    const detDanger = await app.decisions.decideDangerGuard(
      { request: { toolName: 'run_command', toolKind: 'execute', input: { command: 'rm -rf ./dist' } } },
      { domainSlug: 'personal', cwd },
    );
    expect(detDanger.source).toBe('fast_path');
    expect(detDanger.result.dangerous).toBe(true);
    expect(detDanger.logId).toBeDefined();

    // 4. decision_llm (dangerous=true and dangerous=false) -> MUST persist audit rows
    llmMode = 'danger';
    const llmDanger = await app.decisions.decideDangerGuard(
      {
        request: {
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: 'python3 -c "import shutil; shutil.rmtree(\'/tmp/target\')"' },
        },
      },
      { domainSlug: 'personal', cwd },
    );
    expect(llmDanger.source).toBe('decision_llm');
    expect(llmDanger.result.dangerous).toBe(true);
    expect(llmDanger.logId).toBeDefined();

    llmMode = 'safe';
    const llmSafe = await app.decisions.decideDangerGuard(
      {
        request: {
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: 'python3 -c "print(1 + 2)"' },
        },
      },
      { domainSlug: 'personal', cwd },
    );
    expect(llmSafe.source).toBe('decision_llm');
    expect(llmSafe.result.dangerous).toBe(false);
    expect(llmSafe.logId).toBeDefined();

    // 5. fallback -> MUST persist audit row
    llmMode = 'fail';
    const llmFallback = await app.decisions.decideDangerGuard(
      {
        request: {
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: 'python3 -c "print(999)"' },
        },
      },
      { domainSlug: 'personal', cwd },
    );
    expect(llmFallback.source).toBe('fallback');
    expect(llmFallback.logId).toBeDefined();

    // 6. Other scenario (main_route) -> MUST persist audit row
    llmMode = 'route';
    const routeRes = await app.decisions.decideMainRoute(
      {
        userInput: '帮我看一下这个模块的架构设计',
        activeSessions: [],
        pendingHandoffs: [],
        cwd,
      },
      { domainSlug: 'personal', cwd },
    );
    expect(routeRes.source).toBe('decision_llm');
    expect(routeRes.logId).toBeDefined();

    const allLogs = app.store.listDecisionLogs({ limit: 50 });
    expect(allLogs).toHaveLength(6);
    expect(allLogs.map((l) => `${l.scenario}:${l.source}`).sort()).toEqual([
      'danger_guard:decision_llm',
      'danger_guard:decision_llm',
      'danger_guard:fallback',
      'danger_guard:fast_path',
      'danger_guard:fast_path',
      'main_route:decision_llm',
    ]);
  });
});
