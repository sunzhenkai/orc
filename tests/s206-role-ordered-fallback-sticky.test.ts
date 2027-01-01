import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import {
  classifyPermanentDecisionError,
  classifyRoleFailoverError,
} from '../src/app/decision-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  MAX_TASK_ATTEMPTS,
  MAX_TASK_RETRIES,
  TaskRetryExhaustedError,
} from '../src/app/session-task-service.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import {
  SettingsOverlayComponent,
  type SettingsOverlayData,
} from '../src/cli/tui/components/settings-overlay.js';
import {
  getRoleProfileCandidates,
  normalizeRoleProfilesConfig,
} from '../src/domain/roles.js';
import { formatSettingUsage } from '../src/domain/setting-command.js';
import { parseBindingSpec } from '../src/domain/types.js';
import {
  buildOrcConfigSnapshot,
  formatOrcConfigSummary,
} from '../src/plugins/orc-control-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns = 120;
  rows = 34;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
  }
  stop(): void {
    this.onInput = undefined;
  }
  sendInput(data: string): void {
    this.onInput?.(data);
  }
  drainInput(): Promise<void> {
    return Promise.resolve();
  }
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

async function captureCliOutput(
  orcHome: string,
  argv: readonly string[],
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined; error?: unknown }> {
  let stdout = '';
  let stderr = '';
  const prevHome = process.env['ORC_HOME'];
  process.env['ORC_HOME'] = orcHome;
  process.exitCode = undefined;
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const cli = buildCli();
    cli.exitOverride();
    await cli.parseAsync(['node', 'orc', ...argv]);
    return { stdout, stderr, exitCode: process.exitCode };
  } catch (error) {
    return { stdout, stderr, exitCode: process.exitCode, error };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    if (prevHome === undefined) delete process.env['ORC_HOME'];
    else process.env['ORC_HOME'] = prevHome;
  }
}

function seedThreeProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'prov-alpha',
    name: 'Alpha Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://alpha.example.com/v1',
    defaultModel: 'alpha-1',
    models: ['alpha-1', 'alpha-2'],
    apiKey: 'test-key-alpha',
  });
  app.agents.addProvider({
    id: 'prov-beta',
    name: 'Beta Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://beta.example.com/v1',
    defaultModel: 'beta-1',
    models: ['beta-1'],
    apiKey: 'test-key-beta',
  });
  app.agents.addProvider({
    id: 'prov-gamma',
    name: 'Gamma Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://gamma.example.com/v1',
    defaultModel: 'gamma-1',
    models: ['gamma-1'],
    apiKey: 'test-key-gamma',
  });
  app.agents.useProvider('prov-alpha');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  process.exitCode = undefined;
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-206 (DemoApp #373): Specialist role ordered primary + fallback candidates and per-session stickiness', () => {
  it('supports RoleService candidate CRUD, normalization/dedup, legacy single-binding compatibility, and SQLite v22 failover persistence', async () => {
    const dir = await makeTempDir('orc-s206-domain-storage-');
    const dbPath = path.join(dir, 'orc.db');

    // 1. Domain normalization, deduplication, and backward compatibility with legacy single-binding profiles
    const a1 = parseBindingSpec('native:prov-alpha@alpha-1');
    const b1 = parseBindingSpec('native:prov-beta@beta-1');
    const g1 = parseBindingSpec('native:prov-gamma@gamma-1');

    const normalized = normalizeRoleProfilesConfig({
      roles: {
        fixer: {
          binding: a1,
          fallbacks: [a1, b1, b1, { harnessKind: 'invalid' }, g1],
        },
        explorer: {
          binding: a1,
          fallbacks: [a1],
        },
        reviewer: {
          binding: b1,
        },
      },
    });
    expect(normalized.roles.fixer?.binding).toEqual(a1);
    expect(normalized.roles.fixer?.fallbacks).toEqual([b1, g1]);
    expect(normalized.roles.explorer?.fallbacks).toBeUndefined();
    expect(normalized.roles.reviewer?.binding).toEqual(b1);
    expect(normalized.roles.reviewer?.fallbacks).toBeUndefined();
    expect(getRoleProfileCandidates(normalized.roles.fixer)).toEqual([a1, b1, g1]);
    expect(getRoleProfileCandidates(normalized.roles.reviewer)).toEqual([b1]);
    expect(getRoleProfileCandidates(undefined)).toEqual([]);

    // 2. RoleService CRUD, validation, preferredBinding & helper reasoningEffort precedence
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(22);
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedThreeProviders(app);
    const domain = app.domains.getActive();

    // Rejects unknown provider in candidates/fallbacks
    expect(() =>
      app.roles.setRoleCandidates('fixer', [a1, parseBindingSpec('native:nonexistent@x')], {
        domain,
      }),
    ).toThrow();

    // setRoleCandidates deduplicates while preserving order
    let view = app.roles.setRoleCandidates('fixer', [a1, b1, a1, g1], { domain });
    expect(view.configuredBinding).toEqual(a1);
    expect(view.configuredFallbacks).toEqual([b1, g1]);
    expect(view.candidateBindings).toEqual([a1, b1, g1]);
    expect(app.roles.getRoleCandidateBindings('fixer', domain)).toEqual([a1, b1, g1]);

    // Updating primary preserves existing fallbacks and dedupes new primary from fallbacks
    view = app.roles.setRoleBinding('fixer', b1, { domain });
    expect(view.configuredBinding).toEqual(b1);
    expect(view.configuredFallbacks).toEqual([g1]);

    // addRoleFallback, removeRoleFallback (spec, #1, 0), clearRoleFallbacks
    view = app.roles.addRoleFallback('fixer', a1, { domain });
    expect(view.configuredFallbacks).toEqual([g1, a1]);
    const rmBySpec = app.roles.removeRoleFallback('fixer', 'native:prov-gamma@gamma-1', { domain });
    expect(rmBySpec.removed).toBe(true);
    expect(rmBySpec.view.configuredFallbacks).toEqual([a1]);

    app.roles.addRoleFallback('fixer', g1, { domain });
    const rmByHashIdx = app.roles.removeRoleFallback('fixer', '#1', { domain });
    expect(rmByHashIdx.removed).toBe(true);
    expect(rmByHashIdx.view.configuredFallbacks).toEqual([g1]);

    view = app.roles.clearRoleFallbacks('fixer', { domain });
    expect(view.configuredBinding).toEqual(b1);
    expect(view.configuredFallbacks).toEqual([]);

    // setRoleBinding(null) resets to inherit and clears fallbacks
    app.roles.setRoleFallbacks('fixer', [a1, g1], { domain });
    view = app.roles.setRoleBinding('fixer', null, { domain });
    expect(view.configuredBinding).toBeUndefined();
    expect(view.configuredFallbacks).toEqual([]);
    expect(view.inherited).toBe(true);

    // resolveRoleExecution precedence: overrideBinding ?? preferredBinding ?? roleBinding ?? sessionBinding
    app.roles.setRoleBinding('fixer', a1, { domain });
    const prefRes = app.roles.resolveRoleExecution('fixer', {
      domain,
      callerPermissionMode: 'auto',
      preferredBinding: b1,
      sessionBinding: g1,
    });
    expect(prefRes.binding.providerId).toBe('prov-beta');
    expect(prefRes.inherited).toBe(false);

    const ovrRes = app.roles.resolveRoleExecution('fixer', {
      domain,
      callerPermissionMode: 'auto',
      overrideBinding: g1,
      preferredBinding: b1,
    });
    expect(ovrRes.binding.providerId).toBe('prov-gamma');

    // Helper retains default low effort even with high callerReasoningEffort, honoring explicit effort on preferredBinding
    app.roles.setRoleBinding('helper', a1, { domain });
    const helperDefault = app.roles.resolveRoleExecution('helper', {
      domain,
      callerPermissionMode: 'auto',
      callerReasoningEffort: 'xhigh',
      preferredBinding: b1,
    });
    expect(helperDefault.binding.providerId).toBe('prov-beta');
    expect(helperDefault.effectiveReasoningEffort).toBe('low');

    const helperExplicit = app.roles.resolveRoleExecution('helper', {
      domain,
      callerPermissionMode: 'auto',
      callerReasoningEffort: 'xhigh',
      preferredBinding: { ...b1, reasoningEffort: 'medium' },
    });
    expect(helperExplicit.effectiveReasoningEffort).toBe('medium');

    // 3. SQLite v22 persistence of WorkSession.roleFailoverState without touching settings['role_profiles']
    const beforeProfiles = JSON.stringify(app.roles.getConfig());
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Persistence Check',
      goal: 'Verify role_failover_json round-trip',
      cwd: dir,
      useWorktree: false,
    });
    const failoverState = {
      activeCandidateIndex: 1,
      activeBinding: b1,
      attemptedBindings: [a1, b1],
      transitions: [
        {
          fromIndex: 0,
          toIndex: 1,
          fromBinding: a1,
          toBinding: b1,
          reason: 'quota_exhausted' as const,
          error: 'HTTP 402 insufficient_quota',
          taskKey: 'T1',
          switchedAt: new Date().toISOString(),
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    app.workSessions.setRoleFailoverState(ws.id, 'fixer', failoverState);
    expect(app.workSessions.getRoleFailoverState(ws.id, 'fixer')).toEqual(failoverState);
    expect(JSON.stringify(app.roles.getConfig())).toBe(beforeProfiles);

    await app.close();
    openApps.pop();

    // Verify SQLite schema version and column persistence across reopen
    const rawDb = new DatabaseSync(dbPath);
    const cols = rawDb.prepare('PRAGMA table_info(work_sessions)').all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === 'role_failover_json')).toBe(true);
    rawDb.close();

    const reopened = new SqliteStore({ dbPath });
    try {
      const hydrated = reopened.getWorkSessionById(ws.id);
      expect(hydrated?.roleFailoverState?.fixer).toEqual(failoverState);
    } finally {
      reopened.close();
    }
  });

  it('classifies failover-eligible errors accurately while preserving classifyPermanentDecisionError', () => {
    expect(
      classifyRoleFailoverError(Object.assign(new Error('Payment required'), { status: 402 })),
    ).toBe('quota_exhausted');
    expect(classifyRoleFailoverError(new Error('HTTP 402: insufficient_quota'))).toBe(
      'quota_exhausted',
    );
    expect(classifyRoleFailoverError(new Error('HTTP 429: You exceeded your current quota'))).toBe(
      'quota_exhausted',
    );
    expect(classifyRoleFailoverError(new Error('Credit balance is too low'))).toBe(
      'quota_exhausted',
    );

    expect(classifyRoleFailoverError(new Error('HTTP 401 Unauthorized'))).toBe(
      'unrecoverable_error',
    );
    expect(classifyRoleFailoverError(new Error('HTTP 403 Forbidden: invalid_api_key'))).toBe(
      'unrecoverable_error',
    );
    expect(classifyRoleFailoverError(new Error("Model 'unknown-x' does not exist"))).toBe(
      'unrecoverable_error',
    );
    expect(classifyRoleFailoverError(new Error("Provider 'prov-alpha' is disabled."))).toBe(
      'unrecoverable_error',
    );

    // Transient & local workspace errors return undefined (retry normally, do NOT immediate-failover)
    expect(classifyRoleFailoverError(new Error('Upstream 429 rate limited'))).toBeUndefined();
    expect(classifyRoleFailoverError(new Error('503 Service Unavailable'))).toBeUndefined();
    expect(classifyRoleFailoverError(new Error('Request timed out'))).toBeUndefined();
    expect(
      classifyRoleFailoverError(new Error('Permission denied: workspace write gate active')),
    ).toBeUndefined();

    // Existing classifyPermanentDecisionError contract preserved
    expect(classifyPermanentDecisionError(new Error('HTTP 401 Unauthorized'))).toBe('http_401');
    expect(classifyPermanentDecisionError(new Error('HTTP 403 Forbidden'))).toBe('http_403');
    expect(classifyPermanentDecisionError(new Error('HTTP 402 Payment Required'))).toBe(
      'insufficient_quota',
    );
    expect(classifyPermanentDecisionError(new Error('Upstream 429 rate limited'))).toBeUndefined();
  });

  it('performs immediate failover on quota_exhausted and unrecoverable_error, sticks within the same WorkSession, and keeps fresh WorkSessions & global role_profiles untouched', async () => {
    const dir = await makeTempDir('orc-s206-immediate-sticky-');
    const calls: string[] = [];
    let alphaError: string | undefined = 'HTTP 402 insufficient_quota on alpha';
    let betaError: string | undefined;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const label = `${req.binding.providerId}@${req.binding.model}`;
      calls.push(label);
      if (label === 'prov-alpha@alpha-1' && alphaError) {
        throw new Error(alphaError);
      }
      if (label === 'prov-beta@beta-1' && betaError) {
        throw new Error(betaError);
      }
      return {
        text: `## Summary\nCompleted on ${label}.\n\n## Artifacts\n- src/out.ts`,
      };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedThreeProviders(app);
    const domain = app.domains.getActive();

    app.roles.setRoleCandidates(
      'fixer',
      [
        parseBindingSpec('native:prov-alpha@alpha-1'),
        parseBindingSpec('native:prov-beta@beta-1'),
        parseBindingSpec('native:prov-gamma@gamma-1'),
      ],
      { domain },
    );
    app.roles.setRoleBinding('reviewer', parseBindingSpec('native:prov-alpha@alpha-1'), { domain });
    const globalConfigBefore = JSON.stringify(app.roles.getConfig());

    // WorkSession A: T1 fails on alpha (402 quota) -> immediate failover to beta -> succeeds
    const wsA = app.workSessions.createWorkSession({
      title: 'Session A',
      goal: 'Verify immediate failover and stickiness',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'T1',
      title: 'Step 1',
      objective: 'Implement step 1',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'T2',
      title: 'Step 2',
      objective: 'Implement step 2',
      dependsOn: ['T1'],
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'T3',
      title: 'Step 3',
      objective: 'Implement step 3',
      dependsOn: ['T2'],
      roleId: 'fixer',
    });

    const w1 = await app.sessionTasks.runTaskWave(wsA.id, {
      mode: 'next_wave',
      permissionMode: 'auto',
    });
    expect(w1.failedKeys).toEqual([]);
    expect(w1.sessionPaused).toBeUndefined();
    expect(calls).toEqual(['prov-alpha@alpha-1', 'prov-beta@beta-1']);

    const t1 = app.store.getSessionTaskByKey('work_session', wsA.id, 'T1')!;
    expect(t1.status).toBe('done');
    expect(t1.binding?.providerId).toBe('prov-beta');
    expect(t1.binding?.model).toBe('beta-1');

    const failoverAfterT1 = app.workSessions.getRoleFailoverState(wsA.id, 'fixer')!;
    expect(failoverAfterT1.activeCandidateIndex).toBe(1);
    expect(failoverAfterT1.activeBinding.providerId).toBe('prov-beta');
    expect(failoverAfterT1.attemptedBindings.map((b) => b.providerId)).toEqual([
      'prov-alpha',
      'prov-beta',
    ]);
    expect(failoverAfterT1.transitions).toHaveLength(1);
    expect(failoverAfterT1.transitions[0]?.reason).toBe('quota_exhausted');
    expect(failoverAfterT1.transitions[0]?.taskKey).toBe('T1');

    // T2 in WorkSession A sticks to prov-beta directly without calling prov-alpha
    calls.length = 0;
    const w2 = await app.sessionTasks.runTaskWave(wsA.id, {
      mode: 'next_wave',
      permissionMode: 'auto',
    });
    expect(w2.failedKeys).toEqual([]);
    expect(calls).toEqual(['prov-beta@beta-1']);
    expect(app.store.getSessionTaskByKey('work_session', wsA.id, 'T2')?.binding?.providerId).toBe(
      'prov-beta',
    );

    // T3 hits unrecoverable HTTP 401 on prov-beta -> immediate failover to prov-gamma
    calls.length = 0;
    betaError = 'HTTP 401 Unauthorized: invalid_api_key';
    const w3 = await app.sessionTasks.runTaskWave(wsA.id, {
      mode: 'next_wave',
      permissionMode: 'auto',
    });
    expect(w3.failedKeys).toEqual([]);
    expect(calls).toEqual(['prov-beta@beta-1', 'prov-gamma@gamma-1']);
    const failoverAfterT3 = app.workSessions.getRoleFailoverState(wsA.id, 'fixer')!;
    expect(failoverAfterT3.activeCandidateIndex).toBe(2);
    expect(failoverAfterT3.activeBinding.providerId).toBe('prov-gamma');
    expect(failoverAfterT3.transitions.map((tr) => tr.reason)).toEqual([
      'quota_exhausted',
      'unrecoverable_error',
    ]);

    // Global settings['role_profiles'] was NEVER mutated
    expect(JSON.stringify(app.roles.getConfig())).toBe(globalConfigBefore);

    // Fresh WorkSession B starts from primary candidate (prov-alpha@alpha-1, index 0)
    calls.length = 0;
    alphaError = undefined;
    betaError = undefined;
    const wsB = app.workSessions.createWorkSession({
      title: 'Session B',
      goal: 'Fresh session uses primary candidate',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', wsB.id, {
      key: 'T1',
      title: 'Fresh task',
      objective: 'Run on primary',
      roleId: 'fixer',
    });
    const wb = await app.sessionTasks.runTaskWave(wsB.id, {
      mode: 'next_wave',
      permissionMode: 'auto',
    });
    expect(wb.failedKeys).toEqual([]);
    expect(calls).toEqual(['prov-alpha@alpha-1']);
    expect(app.workSessions.getRoleFailoverState(wsB.id, 'fixer')).toBeUndefined();
  });

  it('retries transient errors MAX_TASK_RETRIES times on primary, then fails over to fallback1 with a fresh attempt budget', async () => {
    const dir = await makeTempDir('orc-s206-transient-retry-failover-');
    const calls: string[] = [];
    let betaTransientFailsLeft = 1;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const label = `${req.binding.providerId}@${req.binding.model}`;
      calls.push(label);
      if (label === 'prov-alpha@alpha-1') {
        throw new Error('503 Service Unavailable (transient upstream error)');
      }
      if (label === 'prov-beta@beta-1' && betaTransientFailsLeft > 0) {
        betaTransientFailsLeft -= 1;
        throw new Error('502 Bad Gateway (temporary glitch on fallback)');
      }
      return {
        text: `## Summary\nRecovered cleanly on ${label}.\n\n## Artifacts\n- src/recovered.ts`,
      };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedThreeProviders(app);
    const domain = app.domains.getActive();
    app.roles.setRoleCandidates(
      'fixer',
      [
        parseBindingSpec('native:prov-alpha@alpha-1'),
        parseBindingSpec('native:prov-beta@beta-1'),
      ],
      { domain },
    );

    const ws = app.workSessions.createWorkSession({
      title: 'Transient Retry Failover',
      goal: 'Verify 2 retries on primary then failover with fresh budget on fallback',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Flaky primary task',
      objective: 'Retry then failover',
      roleId: 'fixer',
    });

    // Attempt 1 on primary fails -> 2 retries left on primary, session stays active
    const w1 = await app.sessionTasks.runTaskWave(ws.id, {
      mode: 'next_wave',
      permissionMode: 'auto',
    });
    expect(w1.failedKeys).toEqual(['T1']);
    expect(w1.sessionPaused).toBeUndefined();
    expect(w1.executed[0]?.remainingRetries).toBe(MAX_TASK_RETRIES);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');

    // Attempt 2 on primary fails -> 1 retry left on primary, still no failover
    await expect(
      app.sessionTasks.retryTask(ws.id, 'T1', {
        permissionMode: 'auto',
        enforceRetryLimit: true,
      }),
    ).rejects.toThrow(/503 Service Unavailable/u);
    expect(app.workSessions.getRoleFailoverState(ws.id, 'fixer')).toBeUndefined();

    // Attempt 3 on primary fails -> exhausts primary retries -> auto-failover to beta -> beta attempt 1 fails transiently
    await expect(
      app.sessionTasks.retryTask(ws.id, 'T1', {
        permissionMode: 'auto',
        enforceRetryLimit: true,
      }),
    ).rejects.toThrow(/502 Bad Gateway/u);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('active');
    expect(calls).toEqual([
      'prov-alpha@alpha-1',
      'prov-alpha@alpha-1',
      'prov-alpha@alpha-1',
      'prov-beta@beta-1',
    ]);

    const fsAfter = app.workSessions.getRoleFailoverState(ws.id, 'fixer')!;
    expect(fsAfter.activeCandidateIndex).toBe(1);
    expect(fsAfter.transitions[0]?.reason).toBe('retry_exhausted');

    // Task has 4 total attempts, yet fallback has a fresh retry budget (2 retries left!)
    const t1 = app.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
    expect(t1.attempts).toBe(4);
    const budget = app.sessionTasks.getTaskRetryBudget(ws.id, t1);
    expect(budget.exhausted).toBe(false);
    expect(budget.remainingRetries).toBe(2);

    // Async dispatchRetryTask succeeds on sticky prov-beta without hitting attempts >= 3 guard
    const dispatched = app.sessionTasks.dispatchRetryTask(ws.id, 'T1', {
      permissionMode: 'auto',
      enforceRetryLimit: true,
    });
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      maxWaitMs: 10_000,
    });
    expect(waited.status).toBe('completed');
    expect(calls).toEqual([
      'prov-alpha@alpha-1',
      'prov-alpha@alpha-1',
      'prov-alpha@alpha-1',
      'prov-beta@beta-1',
      'prov-beta@beta-1',
    ]);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')?.status).toBe('done');
  });

  it('auto-pauses with full role/candidate/error diagnostics when all candidates are exhausted, while preserving exact single-binding role behavior', async () => {
    const dir = await makeTempDir('orc-s206-exhausted-pause-');
    const calls: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const label = `${req.binding.providerId}@${req.binding.model}`;
      calls.push(label);
      throw new Error(`HTTP 402 insufficient_quota on ${label}`);
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedThreeProviders(app);
    const domain = app.domains.getActive();

    // 1. Multi-candidate role: all candidates exhausted -> pauses with ordered attempted bindings
    app.roles.setRoleCandidates(
      'fixer',
      [
        parseBindingSpec('native:prov-alpha@alpha-1'),
        parseBindingSpec('native:prov-beta@beta-1'),
        parseBindingSpec('native:prov-gamma@gamma-1'),
      ],
      { domain },
    );

    const wsMulti = app.workSessions.createWorkSession({
      title: 'Multi Exhausted',
      goal: 'Exhaust all candidates and verify diagnostics',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', wsMulti.id, {
      key: 'T1',
      title: 'All dead task',
      objective: 'Run across all candidates',
      roleId: 'fixer',
    });

    let caughtErr: unknown;
    try {
      await app.sessionTasks.runTask(wsMulti.id, 'T1', {
        permissionMode: 'auto',
        enforceRetryLimit: true,
        maxRetries: MAX_TASK_RETRIES,
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(TaskRetryExhaustedError);
    const exhaustedErr = caughtErr as TaskRetryExhaustedError;
    expect(exhaustedErr.sessionPaused).toBe(true);
    expect(exhaustedErr.roleId).toBe('fixer');
    expect(exhaustedErr.attemptedBindings).toEqual([
      'native:prov-alpha@alpha-1',
      'native:prov-beta@beta-1',
      'native:prov-gamma@gamma-1',
    ]);
    expect(exhaustedErr.pauseReason).toContain('@fixer');
    expect(exhaustedErr.pauseReason).toContain(
      'native:prov-alpha@alpha-1 -> native:prov-beta@beta-1 -> native:prov-gamma@gamma-1',
    );
    expect(exhaustedErr.pauseReason).toContain('HTTP 402 insufficient_quota on prov-gamma@gamma-1');
    expect(calls).toEqual([
      'prov-alpha@alpha-1',
      'prov-beta@beta-1',
      'prov-gamma@gamma-1',
    ]);
    expect(app.workSessions.getWorkSession(wsMulti.id).status).toBe('paused');

    const cp = app.checkpoints.getLatest(wsMulti.id)!;
    expect(cp.stage).toBe('paused');
    expect(cp.blockers[0]).toContain('@fixer');
    expect(cp.blockers[0]).toContain(
      'native:prov-alpha@alpha-1 -> native:prov-beta@beta-1 -> native:prov-gamma@gamma-1',
    );

    // 2. Single-binding role (no fallbacks): preserves exact existing 2-retry / 3-attempt pause behavior
    calls.length = 0;
    app.roles.setRoleBinding('reviewer', parseBindingSpec('native:prov-alpha@alpha-1'), { domain });
    const wsSingle = app.workSessions.createWorkSession({
      title: 'Single Role Behavior',
      goal: 'Preserve exact 3-attempt behavior when no fallbacks are configured',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', wsSingle.id, {
      key: 'R1',
      title: 'Review',
      objective: 'Single binding review',
      roleId: 'reviewer',
    });

    const rw1 = await app.sessionTasks.runTaskWave(wsSingle.id, {
      mode: 'next_wave',
      permissionMode: 'auto',
    });
    expect(rw1.sessionPaused).toBeUndefined();
    expect(rw1.executed[0]?.attempts).toBe(1);
    expect(rw1.executed[0]?.remainingRetries).toBe(2);

    await expect(
      app.sessionTasks.retryTask(wsSingle.id, 'R1', {
        permissionMode: 'auto',
        enforceRetryLimit: true,
      }),
    ).rejects.toThrow(/insufficient_quota/u);
    expect(app.workSessions.getWorkSession(wsSingle.id).status).toBe('active');

    await expect(
      app.sessionTasks.retryTask(wsSingle.id, 'R1', {
        permissionMode: 'auto',
        enforceRetryLimit: true,
      }),
    ).rejects.toBeInstanceOf(TaskRetryExhaustedError);
    expect(app.workSessions.getWorkSession(wsSingle.id).status).toBe('paused');
    expect(calls).toHaveLength(MAX_TASK_ATTEMPTS);
  });

  it('supports CLI role fallback commands, TUI $role slash commands, Settings Hub candidate manager, and Control/MCP surfaces', async () => {
    const dir = await makeTempDir('orc-s206-surfaces-');
    const seedApp = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
    try {
      seedThreeProviders(seedApp);
    } finally {
      await seedApp.close();
    }

    // 1. CLI: orc role set --fallback, orc role fallback add/remove/set/clear, orc role show/list
    const setRes = await captureCliOutput(dir, [
      'role',
      'set',
      'fixer',
      'native:prov-alpha@alpha-1',
      '-f',
      'native:prov-beta@beta-1',
      '--fallback',
      'native:prov-gamma@gamma-1',
      '-y',
      '--json',
    ]);
    expect(setRes.error).toBeUndefined();
    const setPayload = JSON.parse(setRes.stdout) as {
      configuredFallbacks: Array<{ providerId: string }>;
      candidateBindings: Array<{ providerId: string }>;
    };
    expect(setPayload.configuredFallbacks.map((b) => b.providerId)).toEqual([
      'prov-beta',
      'prov-gamma',
    ]);
    expect(setPayload.candidateBindings.map((b) => b.providerId)).toEqual([
      'prov-alpha',
      'prov-beta',
      'prov-gamma',
    ]);

    const showText = await captureCliOutput(dir, ['role', 'show', 'fixer']);
    expect(stripAnsi(showText.stdout)).toContain(
      'native:prov-alpha@alpha-1 -> native:prov-beta@beta-1 -> native:prov-gamma@gamma-1',
    );

    const listJsonRes = await captureCliOutput(dir, ['role', 'list', '--json']);
    const listJson = JSON.parse(listJsonRes.stdout) as {
      roles: Array<{
        id: string;
        configuredFallbacks: unknown[];
        candidateBindings: unknown[];
      }>;
    };
    const cliFixer = listJson.roles.find((r) => r.id === 'fixer')!;
    expect(cliFixer.configuredFallbacks).toHaveLength(2);
    expect(cliFixer.candidateBindings).toHaveLength(3);

    const rmRes = await captureCliOutput(dir, [
      'role',
      'fallback',
      'remove',
      'fixer',
      'native:prov-beta@beta-1',
      '-y',
      '--json',
    ]);
    expect(JSON.parse(rmRes.stdout).removed).toBe(true);

    const addRes = await captureCliOutput(dir, [
      'role',
      'fallback',
      'add',
      'fixer',
      'native:prov-beta@beta-1',
      '--effort',
      'high',
      '-y',
      '--json',
    ]);
    expect(JSON.parse(addRes.stdout).configuredFallbacks).toHaveLength(2);

    const fbSetRes = await captureCliOutput(dir, [
      'role',
      'fallback',
      'set',
      'fixer',
      'native:prov-beta@beta-1',
      'native:prov-gamma@gamma-1',
      '-y',
      '--json',
    ]);
    expect(
      (JSON.parse(fbSetRes.stdout).configuredFallbacks as Array<{ providerId: string }>).map(
        (b) => b.providerId,
      ),
    ).toEqual(['prov-beta', 'prov-gamma']);

    const clearRes = await captureCliOutput(dir, ['role', 'fallback', 'clear', 'fixer', '-y', '--json']);
    expect(JSON.parse(clearRes.stdout).configuredFallbacks).toEqual([]);

    // 2. TUI $role slash commands & Settings Hub role candidate manager + overlay summary
    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge(), handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    const domain = app.domains.getActive();
    const term = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
    let lastOverlay: unknown;
    const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
    ctrl.tui.showOverlay = ((comp, opts) => {
      lastOverlay = comp;
      return origShow(comp, opts);
    }) as typeof ctrl.tui.showOverlay;
    ctrl.tui.start();
    try {
      await ctrl.handleSubmit(
        '$role set fixer native:prov-alpha@alpha-1 --fallback native:prov-beta@beta-1',
      );
      expect(app.roles.getRoleView('fixer', domain).configuredFallbacks.map((b) => b.providerId)).toEqual([
        'prov-beta',
      ]);

      await ctrl.handleSubmit('$role fallback fixer add native:prov-gamma@gamma-1');
      expect(app.roles.getRoleView('fixer', domain).configuredFallbacks.map((b) => b.providerId)).toEqual([
        'prov-beta',
        'prov-gamma',
      ]);

      await ctrl.handleSubmit('$role fallback fixer remove 0');
      expect(app.roles.getRoleView('fixer', domain).configuredFallbacks.map((b) => b.providerId)).toEqual([
        'prov-gamma',
      ]);

      await ctrl.handleSubmit(
        '$role fallback fixer set native:prov-beta@beta-1 native:prov-gamma@gamma-1',
      );
      expect(app.roles.getRoleView('fixer', domain).configuredFallbacks.map((b) => b.providerId)).toEqual([
        'prov-beta',
        'prov-gamma',
      ]);

      // Settings Overlay shows fallback count hint on Agents tab
      const sampleOverlayData: SettingsOverlayData = {
        domainSlug: domain.slug,
        locale: 'en-US',
        languagePreference: 'auto',
        outputMode: 'standard',
        permissionMode: 'ask',
        dangerGuard: true,
        deliveryMode: 'auto_local_confirm_remote',
        injectWorkspaceContext: true,
        autoWorktree: false,
        mainReasoningEffort: 'medium',
        defaultSessionStyle: 'sage',
        roleTotalCount: 8,
        roleCustomCount: 1,
        roleFallbackCount: 2,
        presetCount: 0,
        providerCount: 3,
        activeProviderId: 'prov-alpha',
        reviewSaveByDefault: false,
        decisionEnabled: true,
        decisionMode: 'auto',
        wrapShowDoneQuickActions: true,
        wrapHookCount: 0,
        kbSourceCount: 0,
        mcpServerCount: 0,
        mcpProfileCount: 0,
        hookTotalCount: 0,
        hookEnabledCount: 0,
        skillPolicyCount: 0,
        overviewText: '',
        overviewLoading: false,
      };
      const settingsComp = new SettingsOverlayComponent(
        sampleOverlayData,
        () => {},
        () => {},
        () => {},
      );
      settingsComp.handleInput('2'); // Agents tab
      expect(stripAnsi(settingsComp.render(100).join('\n'))).toContain('+2 fallback');

      // Open Role Studio -> select @fixer -> Role Candidate Manager -> move up fallback #2 -> verify reorder
      await ctrl.handleSubmit('$role');
      expect(lastOverlay).toBeInstanceOf(FuzzyPickerModal);
      const studioPicker = lastOverlay as FuzzyPickerModal<string>;
      // Filter to fixer and select it
      for (const ch of 'fixer') studioPicker.handleInput(ch);
      studioPicker.handleInput('\r');

      expect(lastOverlay).toBeInstanceOf(FuzzyPickerModal);
      const candidateMgr = lastOverlay as FuzzyPickerModal<unknown>;
      const mgrText = stripAnsi(candidateMgr.render(100).join('\n'));
      expect(mgrText).toContain('Set Primary Binding');
      expect(mgrText).toContain('Add Ordered Fallback Candidate (2 configured)');
      expect(mgrText).toContain('Move up: native:prov-gamma@gamma-1');

      // Trigger "Move up" on prov-gamma so order becomes [prov-gamma, prov-beta]
      for (const ch of 'Move up') candidateMgr.handleInput(ch);
      candidateMgr.handleInput('\r');
      expect(app.roles.getRoleView('fixer', domain).configuredFallbacks.map((b) => b.providerId)).toEqual([
        'prov-gamma',
        'prov-beta',
      ]);

      // Trigger "Clear all"
      const reopenedMgr = lastOverlay as FuzzyPickerModal<unknown>;
      for (const ch of 'Clear all') reopenedMgr.handleInput(ch);
      reopenedMgr.handleInput('\r');
      expect(app.roles.getRoleView('fixer', domain).configuredFallbacks).toEqual([]);
    } finally {
      ctrl.stop();
    }

    // 3. Control & MCP surfaces: Main allows fallbacks, WorkSession blocks role mutation, snapshot/orch_list_roles expose fallbacks
    const mainBundle = app.plugins.resolve({
      mode: 'main',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: 'ses_main_s206',
      cwd: dir,
      permissionMode: 'auto',
    });
    const mainUpdate = mainBundle.tools.find((t) => t.name === 'orc_update_config')!;
    const mainRes = await mainUpdate.execute(
      {
        role: {
          action: 'set',
          roleId: 'fixer',
          spec: 'native:prov-alpha@alpha-1',
          fallbacks: ['native:prov-beta@beta-1', 'native:prov-gamma@gamma-1'],
        },
      },
      { runId: 'r_main', sessionId: 'ses_main_s206', signal: new AbortController().signal },
    );
    expect(mainRes.isError).toBe(false);

    const ws = app.workSessions.createWorkSession({
      title: 'MCP Check',
      goal: 'Verify WorkSession mutation guard and orch_list_roles',
      cwd: dir,
      useWorktree: false,
    });
    const wsBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    const wsUpdate = wsBundle.tools.find((t) => t.name === 'orc_update_config')!;
    const wsMutRes = await wsUpdate.execute(
      { role: { action: 'set', roleId: 'fixer', fallbacks: ['native:prov-beta@beta-1'] } },
      { runId: 'r_ws', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(wsMutRes.isError).toBe(true);

    const snap = (await buildOrcConfigSnapshot(app, dir, 'roles')) as {
      roles: {
        items: Array<{
          id: string;
          configuredFallbacks: string[];
          candidateBindings: string[];
        }>;
      };
    };
    const snapFixer = snap.roles.items.find((r) => r.id === 'fixer')!;
    expect(snapFixer.configuredFallbacks).toEqual([
      'native:prov-beta@beta-1',
      'native:prov-gamma@gamma-1',
    ]);
    expect(snapFixer.candidateBindings).toEqual([
      'native:prov-alpha@alpha-1',
      'native:prov-beta@beta-1',
      'native:prov-gamma@gamma-1',
    ]);

    const summary = await formatOrcConfigSummary(app, dir, 'all');
    expect(summary).toContain(
      'fixer=native:prov-alpha@alpha-1 -> native:prov-beta@beta-1 -> native:prov-gamma@gamma-1',
    );

    const listRolesTool = wsBundle.tools.find((t) => t.name === 'orch_list_roles')!;
    const mcpList = JSON.parse(
      (
        await listRolesTool.execute(
          {},
          { runId: 'r_list', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
        )
      ).content,
    ) as {
      roles: Array<{
        id: string;
        configuredFallbacks: unknown[];
        candidateBindings: unknown[];
      }>;
    };
    const mcpFixer = mcpList.roles.find((r) => r.id === 'fixer')!;
    expect(mcpFixer.configuredFallbacks).toHaveLength(2);
    expect(mcpFixer.candidateBindings).toHaveLength(3);
  });

  it('[P1-1] canonicalizes omitted @model specs for dedup, retry budget tracking, and failover', async () => {
    const dir = await makeTempDir('orc-s206-p1-1-');
    const calls: string[] = [];
    let alphaCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const label = `${req.binding.providerId}@${req.binding.model ?? ''}`;
      calls.push(label);
      if (req.binding.providerId === 'prov-alpha') {
        alphaCalls += 1;
        throw new Error(`HTTP 503 Service Unavailable (#${alphaCalls})`);
      }
      return { text: `ok from ${label}` };
    });

    const app = await createOrcApp({ orcHome: dir, bridge });
    openApps.push(app);
    seedThreeProviders(app);

    // Primary omits @model (resolves to defaultModel 'alpha-1'); fallback has explicit @model
    app.roles.setRoleBinding('fixer', parseBindingSpec('native:prov-alpha'), {
      fallbacks: [parseBindingSpec('native:prov-beta@beta-1')],
    });
    // Adding explicit defaultModel form must deduplicate cleanly against omitted-model primary
    const afterDup = app.roles.addRoleFallback('fixer', parseBindingSpec('native:prov-alpha@alpha-1'));
    expect(afterDup.configuredFallbacks).toHaveLength(1);
    expect(afterDup.configuredFallbacks[0]?.providerId).toBe('prov-beta');

    const ws = app.workSessions.createWorkSession({
      title: 'P1-1 Omitted Model',
      goal: 'Verify omitted @model retry budget and failover',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Fix omitted model',
      objective: 'Implement fix',
      roleId: 'fixer',
    });

    // Attempt 1: transient 503 on prov-alpha -> candidateAttempts must be 1, remainingRetries 2
    await expect(
      app.sessionTasks.runTask(ws.id, 'T1', { enforceRetryLimit: true, maxRetries: MAX_TASK_RETRIES }),
    ).rejects.toThrow(/503/u);
    const taskAfter1 = app.store.listSessionTasks('work_session', ws.id).find((t) => t.key === 'T1')!;
    const budgetAfter1 = app.sessionTasks.getTaskRetryBudget(ws.id, taskAfter1);
    expect(budgetAfter1.candidateAttempts).toBe(1);
    expect(budgetAfter1.remainingRetries).toBe(MAX_TASK_ATTEMPTS - 1);
    expect(budgetAfter1.exhausted).toBe(false);

    // Attempt 2: transient 503 -> candidateAttempts must be 2, remainingRetries 1
    await expect(
      app.sessionTasks.runTask(ws.id, 'T1', { enforceRetryLimit: true, maxRetries: MAX_TASK_RETRIES }),
    ).rejects.toThrow(/503/u);
    const taskAfter2 = app.store.listSessionTasks('work_session', ws.id).find((t) => t.key === 'T1')!;
    const budgetAfter2 = app.sessionTasks.getTaskRetryBudget(ws.id, taskAfter2);
    expect(budgetAfter2.candidateAttempts).toBe(2);
    expect(budgetAfter2.remainingRetries).toBe(MAX_TASK_ATTEMPTS - 2);

    // Attempt 3: 3rd transient 503 exhausts primary -> fails over to prov-beta@beta-1 and succeeds
    const res = await app.sessionTasks.runTask(ws.id, 'T1', {
      enforceRetryLimit: true,
      maxRetries: MAX_TASK_RETRIES,
    });
    expect(res.task.status).toBe('done');
    expect(calls).toEqual([
      'prov-alpha@alpha-1',
      'prov-alpha@alpha-1',
      'prov-alpha@alpha-1',
      'prov-beta@beta-1',
    ]);
  });

  it('[P1-2] preserves per-candidate retry budget across restart, task_replan, and replacesFailedTaskKeys', async () => {
    const dir = await makeTempDir('orc-s206-p1-2-');
    let failBetaCount = 0;

    const makeBridge = () =>
      new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.binding.providerId === 'prov-alpha') {
          throw new Error('HTTP 503 alpha down');
        }
        if (req.binding.providerId === 'prov-beta' && failBetaCount < 1) {
          failBetaCount += 1;
          throw new Error('HTTP 503 beta transient #1');
        }
        return { text: `ok from ${req.binding.providerId}@${req.binding.model ?? ''}` };
      });

    const app1 = await createOrcApp({ orcHome: dir, bridge: makeBridge() });
    openApps.push(app1);
    seedThreeProviders(app1);
    app1.roles.setRoleCandidates('fixer', [
      parseBindingSpec('native:prov-alpha@alpha-1'),
      parseBindingSpec('native:prov-beta@beta-1'),
    ]);

    const ws = app1.workSessions.createWorkSession({
      title: 'P1-2 Budget Persistence',
      goal: 'Verify budget across restart, replan, and replacesFailedTaskKeys',
      cwd: dir,
      useWorktree: false,
    });
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task 1',
      objective: 'Run task 1',
      roleId: 'fixer',
    });

    // 2 transient failures on alpha, then 3rd triggers failover (attemptsConsumed: 3) -> 1 transient failure on beta
    for (let i = 0; i < 3; i += 1) {
      await expect(
        app1.sessionTasks.runTask(ws.id, 'T1', { enforceRetryLimit: true, maxRetries: MAX_TASK_RETRIES }),
      ).rejects.toThrow(/503/u);
    }

    const failedT1BeforeRestart = app1.store
      .listSessionTasks('work_session', ws.id)
      .find((t) => t.key === 'T1')!;
    expect(failedT1BeforeRestart.attempts).toBe(4);
    const failoverBeforeRestart = app1.workSessions.getRoleFailoverState(ws.id, 'fixer');
    expect(failoverBeforeRestart?.transitions[0]?.attemptsConsumed).toBe(3);

    // Simulate process restart with a fresh OrcApp over the same SQLite DB (empty in-memory map)
    openApps.pop();
    await app1.close();
    const app2 = await createOrcApp({ orcHome: dir, bridge: makeBridge() });
    openApps.push(app2);

    const failedT1AfterRestart = app2.store
      .listSessionTasks('work_session', ws.id)
      .find((t) => t.key === 'T1')!;
    const budgetAfterRestart = app2.sessionTasks.getTaskRetryBudget(ws.id, failedT1AfterRestart);
    expect(budgetAfterRestart.candidateAttempts).toBe(1);
    expect(budgetAfterRestart.remainingRetries).toBe(MAX_TASK_ATTEMPTS - 1);
    expect(budgetAfterRestart.exhausted).toBe(false);

    // insertDynamicTask(replacesFailedTaskKeys) must inherit per-candidate attempts (1), not cross-candidate total (4)
    const inserted = app2.sessionTasks.insertDynamicTask(ws.id, {
      key: 'T1B',
      title: 'Replacement for T1',
      objective: 'Continue on beta',
      roleId: 'fixer',
      replacesFailedTaskKeys: ['T1'],
    });
    expect(inserted.task.attempts).toBe(1);
    const insertedBudget = app2.sessionTasks.getTaskRetryBudget(ws.id, inserted.task);
    expect(insertedBudget.candidateAttempts).toBe(1);
    expect(insertedBudget.exhausted).toBe(false);

    // replanRemainingTasks must also allow replanning when current candidate is not exhausted
    const replanned = app2.sessionTasks.replanRemainingTasks(ws.id, [
      { key: 'T2', title: 'Replanned task', objective: 'Finish on beta', roleId: 'fixer' },
    ]);
    expect(replanned.createdTasks).toHaveLength(1);
    expect(replanned.createdTasks[0]?.attempts).toBe(1);

    const doneRes = await app2.sessionTasks.runTask(ws.id, 'T2', {
      enforceRetryLimit: true,
      maxRetries: MAX_TASK_RETRIES,
    });
    expect(doneRes.task.status).toBe('done');
    expect(doneRes.task.binding?.providerId).toBe('prov-beta');
  });

  it('[P1-3] fails over synchronously when primary provider is disabled across assignTaskRole, runTask, and dispatchTaskWave', async () => {
    const dir = await makeTempDir('orc-s206-p1-3-');
    const executedProviders: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      executedProviders.push(`${req.binding.providerId}@${req.binding.model ?? ''}`);
      return { text: `done by ${req.binding.providerId}` };
    });

    const app = await createOrcApp({ orcHome: dir, bridge });
    openApps.push(app);
    seedThreeProviders(app);
    app.roles.setRoleCandidates('fixer', [
      parseBindingSpec('native:prov-alpha@alpha-1'),
      parseBindingSpec('native:prov-beta@beta-1'),
    ]);
    // Disable primary provider before resolution
    app.agents.setProviderEnabled('prov-alpha', false);

    // 1. runTask path
    const ws1 = app.workSessions.createWorkSession({
      title: 'P1-3 Disabled Primary runTask',
      goal: 'Fail over disabled primary during resolution',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'T1',
      title: 'Run on fallback',
      objective: 'Do work',
      roleId: 'fixer',
    });
    const res1 = await app.sessionTasks.runTask(ws1.id, 'T1', {
      enforceRetryLimit: true,
      maxRetries: MAX_TASK_RETRIES,
    });
    expect(res1.task.status).toBe('done');
    expect(executedProviders).toEqual(['prov-beta@beta-1']);
    const fo1 = app.workSessions.getRoleFailoverState(ws1.id, 'fixer');
    expect(fo1?.activeBinding.providerId).toBe('prov-beta');
    expect(fo1?.transitions[0]?.reason).toBe('unrecoverable_error');
    expect(fo1?.transitions[0]?.attemptsConsumed).toBe(0);

    // 2. assignTaskRole + dispatchTaskWave path on a fresh WorkSession
    const ws2 = app.workSessions.createWorkSession({
      title: 'P1-3 Disabled Primary wave',
      goal: 'Fail over disabled primary in assignTaskRole & dispatchTaskWave',
      cwd: dir,
      useWorktree: false,
    });
    app.sessionTasks.upsertTask('work_session', ws2.id, {
      key: 'T1',
      title: 'Wave task',
      objective: 'Do wave work',
      roleId: 'fixer',
    });
    const assigned = app.sessionTasks.assignTaskRole(ws2.id, 'T1', 'fixer');
    expect(assigned.roleId).toBe('fixer');
    const dispatch = await app.sessionTasks.dispatchWave(ws2.id, { mode: 'next_wave' });
    const waited = await app.sessionTasks.waitForDispatch(ws2.id, {
      runId: dispatch.runId,
      maxWaitMs: 10_000,
    });
    expect(waited.status).toBe('completed');
    const waveTask = app.store.listSessionTasks('work_session', ws2.id).find((t) => t.key === 'T1')!;
    expect(waveTask.status).toBe('done');
    expect(waveTask.binding?.providerId).toBe('prov-beta');
  });

  it('[P1-4] supports failover + same-session stickiness for orch_consult_role and Layer 2 @orchestrator / quick @helper', async () => {
    const dir = await makeTempDir('orc-s206-p1-4-');
    const calls: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const label = `${req.binding.providerId}@${req.binding.model ?? ''}`;
      calls.push(label);
      if (req.binding.providerId === 'prov-alpha') {
        throw new Error('HTTP 402 insufficient_quota on prov-alpha');
      }
      return { text: `reply from ${label}` };
    });

    const app = await createOrcApp({ orcHome: dir, bridge });
    openApps.push(app);
    seedThreeProviders(app);

    app.roles.setRoleCandidates('oracle', [
      parseBindingSpec('native:prov-alpha@alpha-1'),
      parseBindingSpec('native:prov-beta@beta-1'),
    ]);
    app.roles.setRoleCandidates('orchestrator', [
      parseBindingSpec('native:prov-alpha@alpha-1'),
      parseBindingSpec('native:prov-beta@beta-1'),
    ]);
    app.roles.setRoleCandidates('helper', [
      parseBindingSpec('native:prov-alpha@alpha-1'),
      parseBindingSpec('native:prov-beta@beta-1'),
    ]);

    // 1. orch_consult_role (DelegationService.runSpecialist) failover + stickiness
    const ws = app.workSessions.createWorkSession({
      title: 'P1-4 Consult & Layer 2',
      goal: 'Verify consult and orchestrator failover',
      cwd: dir,
      useWorktree: false,
    });
    const consult1 = await app.delegations.runSpecialist('oracle', 'Analyze architecture', {
      workSessionId: ws.id,
      permissionMode: 'readonly',
      cwd: dir,
    });
    expect(consult1.content).toContain('prov-beta@beta-1');
    expect(app.workSessions.getRoleFailoverState(ws.id, 'oracle')?.activeBinding.providerId).toBe(
      'prov-beta',
    );
    // Second consult in same WorkSession sticks directly to prov-beta
    const consult2 = await app.delegations.runSpecialist('oracle', 'Follow-up analysis', {
      workSessionId: ws.id,
      permissionMode: 'readonly',
      cwd: dir,
    });
    expect(consult2.content).toContain('prov-beta@beta-1');
    expect(calls).toEqual(['prov-alpha@alpha-1', 'prov-beta@beta-1', 'prov-beta@beta-1']);

    // 2. Layer 2 @orchestrator failover + stickiness
    calls.length = 0;
    const turn1 = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'Coordinate this session',
    });
    const fin1 = await turn1.promise;
    expect(fin1.outcome).toBe('completed');
    expect(fin1.summary).toContain('prov-beta@beta-1');
    expect(
      app.workSessions.getRoleFailoverState(ws.id, 'orchestrator')?.activeBinding.providerId,
    ).toBe('prov-beta');

    const turn2 = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'Second orchestrator turn',
    });
    const fin2 = await turn2.promise;
    expect(fin2.outcome).toBe('completed');
    expect(calls).toEqual(['prov-alpha@alpha-1', 'prov-beta@beta-1', 'prov-beta@beta-1']);

    // 3. Layer 2 quick @helper failover with disabled primary
    calls.length = 0;
    app.agents.setProviderEnabled('prov-alpha', false);
    const quickWs = app.workSessions.createWorkSession({
      title: 'P1-4 Quick Helper',
      goal: 'Verify quick helper failover',
      preset: 'quick',
      cwd: dir,
      useWorktree: false,
    });
    const qTurn = app.workSessionRunner.dispatchTurn({
      sessionRef: quickWs.id,
      input: 'Quick chore',
    });
    const qFin = await qTurn.promise;
    expect(qFin.outcome).toBe('completed');
    expect(qFin.summary).toContain('prov-beta@beta-1');
    expect(
      app.workSessions.getRoleFailoverState(quickWs.id, 'helper')?.activeBinding.providerId,
    ).toBe('prov-beta');

    // Effective role bindings in active domain must remain untouched
    const activeDomain = app.domains.getActive();
    expect(app.roles.getRoleBinding('oracle', activeDomain)?.providerId).toBe('prov-alpha');
    expect(app.roles.getRoleBinding('orchestrator', activeDomain)?.providerId).toBe('prov-alpha');
    expect(app.roles.getRoleBinding('helper', activeDomain)?.providerId).toBe('prov-alpha');
  });

  it('[P2-1 & P3-1] preserves explicit binding override in retryTask/restart and includes fallback in $setting help', async () => {
    const dir = await makeTempDir('orc-s206-p2-p3-');
    const executedProviders: string[] = [];
    let failFirstGamma = true;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      executedProviders.push(`${req.binding.providerId}@${req.binding.model ?? ''}`);
      if (req.binding.providerId === 'prov-alpha') {
        throw new Error('HTTP 503 alpha failure');
      }
      if (req.binding.providerId === 'prov-gamma' && failFirstGamma) {
        failFirstGamma = false;
        throw new Error('HTTP 503 gamma transient');
      }
      return { text: `ok from ${req.binding.providerId}@${req.binding.model ?? ''}` };
    });

    const app1 = await createOrcApp({ orcHome: dir, bridge });
    openApps.push(app1);
    seedThreeProviders(app1);
    app1.roles.setRoleCandidates('fixer', [
      parseBindingSpec('native:prov-alpha@alpha-1'),
      parseBindingSpec('native:prov-beta@beta-1'),
    ]);

    const ws = app1.workSessions.createWorkSession({
      title: 'P2-1 Explicit Override',
      goal: 'Verify retryTask explicit override preservation',
      cwd: dir,
      useWorktree: false,
    });
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Task with override retry',
      objective: 'Run task',
      roleId: 'fixer',
    });

    // Initial failure on alpha
    await expect(
      app1.sessionTasks.runTask(ws.id, 'T1', { enforceRetryLimit: true, maxRetries: MAX_TASK_RETRIES }),
    ).rejects.toThrow(/503/u);

    // Synchronous retryTask with explicit newBinding (prov-gamma@gamma-1, outside fixer candidates)
    await expect(
      app1.sessionTasks.retryTask(ws.id, 'T1', {
        newBinding: parseBindingSpec('native:prov-gamma@gamma-1'),
        enforceRetryLimit: true,
      }),
    ).rejects.toThrow(/gamma transient/u);
    expect(executedProviders).toEqual(['prov-alpha@alpha-1', 'prov-gamma@gamma-1']);

    // Even after simulated restart (cleared explicitOverrideBindingTaskIds), override must be preserved!
    openApps.pop();
    await app1.close();
    const app2 = await createOrcApp({ orcHome: dir, bridge });
    openApps.push(app2);

    const resAfterRestart = await app2.sessionTasks.runTask(ws.id, 'T1', {
      enforceRetryLimit: true,
      maxRetries: MAX_TASK_RETRIES,
    });
    expect(resAfterRestart.task.status).toBe('done');
    expect(executedProviders).toEqual([
      'prov-alpha@alpha-1',
      'prov-gamma@gamma-1',
      'prov-gamma@gamma-1',
    ]);

    // P3-1: $setting help includes fallback in role argumentHint
    const usage = formatSettingUsage();
    expect(usage).toContain('$setting role [list|set|fallback|scenarios|scenario|reset|council ...]');
  });
});
