import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveHarnessTurnPromptPayload, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import {
  applyWorkspaceContextBudget,
  MAX_WORKER_WORKSPACE_CONTEXT_CHARS_BUDGETED,
  MAX_WORKSPACE_CONTEXT_CHARS_BUDGETED,
} from '../src/app/chat-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildSageContextBrief, SAGE_CONTEXT_BUDGET_CHARS } from '../src/app/sage-context.js';
import { WORKER_BRIEF_CONTEXT_BUDGET_CHARS } from '../src/app/session-task-service.js';
import {
  resolveContextBudgetEnabled,
  resolveStablePromptPrefixEnabled,
} from '../src/domain/efficiency-flags.js';
import { parseAndValidatePlan } from '../src/domain/plan-parser.js';
import type { AgentPluginContext } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s188-p4-d3d4-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedNativeProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'mock-provider',
    name: 'Mock Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://mock.local/v1',
    apiKey: 'mock-key',
    models: ['mock-model'],
    defaultModel: 'mock-model',
    enabled: true,
  });
  app.agents.useProvider('mock-provider');
  app.agents.setDefaultHarnessKind('native');
}

const VALID_LONG_PLAN = [
  '## 问题分析',
  'Detailed root cause analysis across auth/token/session layers. '.repeat(25),
  '',
  '## 实施步骤',
  '1. Update token verification and session cleanup in src/auth/token.ts. '.repeat(15),
  '2. Update middleware and regression tests in tests/auth.test.ts. '.repeat(15),
  '',
  '## 风险与应对',
  'Watch for stale cache keys and backward compatibility across active clients. '.repeat(15),
  '',
  '## 验收标准',
  'All unit and integration tests pass with zero regressions. '.repeat(15),
].join('\n');

afterEach(async () => {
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

describe('S-188 Phase 4 Batch 1 (D3 stable prompt prefix & D4 context budget)', () => {
  it('supports ORC_EXP_STABLE_PROMPT_PREFIX and ORC_EXP_CONTEXT_BUDGET defaults & rollback switches', () => {
    expect(resolveStablePromptPrefixEnabled({ env: {} })).toBe(true);
    expect(resolveStablePromptPrefixEnabled({ env: { ORC_EXP_STABLE_PROMPT_PREFIX: '0' } })).toBe(
      false,
    );
    expect(
      resolveStablePromptPrefixEnabled({ env: { ORC_EXP_STABLE_PROMPT_PREFIX: 'false' } }),
    ).toBe(false);
    expect(resolveStablePromptPrefixEnabled({ env: { ORC_EXP_STABLE_PROMPT_PREFIX: 'off' } })).toBe(
      false,
    );
    expect(
      resolveStablePromptPrefixEnabled({
        env: { ORC_EXP_STABLE_PROMPT_PREFIX: '0' },
        override: true,
      }),
    ).toBe(true);

    expect(resolveContextBudgetEnabled({ env: {} })).toBe(true);
    expect(resolveContextBudgetEnabled({ env: { ORC_EXP_CONTEXT_BUDGET: '0' } })).toBe(false);
    expect(resolveContextBudgetEnabled({ env: { ORC_EXP_CONTEXT_BUDGET: 'false' } })).toBe(false);
    expect(resolveContextBudgetEnabled({ env: { ORC_EXP_CONTEXT_BUDGET: 'off' } })).toBe(false);
    expect(
      resolveContextBudgetEnabled({
        env: { ORC_EXP_CONTEXT_BUDGET: '0' },
        override: true,
      }),
    ).toBe(true);
  });

  it('D3: keeps work_session static system prompt prefix byte-identical across mid-session state mutations', async () => {
    const orcHome = makeTempDir();
    const workspace = makeTempDir('orc-s188-d3-ws-');
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Repo Guide\nFollow strict types.\n');
    fs.writeFileSync(path.join(workspace, 'README.md'), '# Project\n');

    const capturedSystemPrompts: string[] = [];
    const app = createOrcApp({
      orcHome,
      dbPath: ':memory:',
      bridge: new FakeBridge(async (req) => {
        capturedSystemPrompts.push(req.systemPrompt ?? '');
        return { text: 'acknowledged' };
      }),
      env: { ORC_EXP_STABLE_PROMPT_PREFIX: '1' },
    });
    openApps.push(app);
    seedNativeProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'D3 Prefix Cache Stability Session',
      goal: 'Verify static prompt prefix stays byte-identical across turns',
      preset: 'epic',
      style: 'sage',
      cwd: workspace,
    });

    // Turn 1: initial active state
    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      agentMode: 'work_session',
      input: 'Start exploring the codebase.',
    });

    // Mutate volatile mid-session state:
    // 0. Async autoTitle update + session_prepare_worktree transition (must NOT bust static prefix!)
    app.workSessions.renameWorkSession(ws.id, 'D3 Auto-Titled Session After Turn 1');
    const wtDir = path.join(workspace, '.worktrees', 's-1-wt');
    fs.mkdirSync(wtDir, { recursive: true });
    // Mirror git-tracked anchor files inside the worktree just like `git worktree add`
    fs.copyFileSync(path.join(workspace, 'AGENTS.md'), path.join(wtDir, 'AGENTS.md'));
    fs.copyFileSync(path.join(workspace, 'README.md'), path.join(wtDir, 'README.md'));
    const activeWt = {
      repoRoot: workspace,
      sourceCwd: workspace,
      worktreePath: wtDir,
      worktreeCwd: wtDir,
      branch: 'session/s-1-wt',
      baseBranch: 'main',
      baseCommit: 'abcdef1234567890',
      createdAt: new Date().toISOString(),
      status: 'active' as const,
    };
    app.store.updateWorkSessionWorktreeBinding(ws.id, wtDir, activeWt);
    // 1. WorkSession status (active -> waiting)
    app.workSessions.transitionWorkSession(ws.id, 'waiting', { actor: 'agent' });
    // 2. Workflow step progress
    app.workSessions.advanceWorkflowStep(ws.id, {
      stepId: 'explore',
      status: 'done',
      summary: 'Explored auth and token modules.',
    });
    // 3. Task tree counts (pending / done / failed)
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'Inspect auth',
      objective: 'Read src/auth.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T2',
      title: 'Fix token',
      objective: 'Edit src/auth.ts',
      roleId: 'fixer',
      dependsOn: ['T1'],
    });
    const tasks = app.store.listSessionTasks('work_session', ws.id);
    app.store.updateSessionTask(tasks[0]!.id, { status: 'done', summary: 'Found root cause' });
    app.store.updateSessionTask(tasks[1]!.id, { status: 'failed', lastError: 'transient error' });
    // 4. Draft plan creation (changes Phase Gate message & plan status)
    const parsedPlan = parseAndValidatePlan(VALID_LONG_PLAN);
    app.store.createSessionPlan({
      workSessionId: ws.id,
      markdown: VALID_LONG_PLAN,
      sections: parsedPlan.sections!,
    });
    // 5. New domain wrap-up memory
    app.store.upsertSessionWrapup({
      workSessionId: ws.id,
      domainId: ws.domainId,
      deliverySummary: 'Captured initial exploration findings',
      knowledgeCorrected: ['Tokens are persisted in SQLite, not Redis.'],
      lessonsLearned: ['Always validate domain slug before persisting snapshots.'],
      followUps: [{ title: 'Add prefix-cache telemetry counter', category: 'followup', priority: 'medium' }],
    });

    // Turn 2: after all volatile mutations + active worktree + transient resume override
    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      agentMode: 'work_session',
      systemPromptOverride: '## Resume Breakpoint\nContinue from step 2 after user confirmation.',
      input: 'Continue with the plan.',
    });

    // Turn 3: after session_cleanup_worktree marks worktree cleaned and restores cwd
    app.store.updateWorkSessionWorktreeBinding(ws.id, workspace, {
      ...activeWt,
      status: 'cleaned',
      cleanedAt: new Date().toISOString(),
    });
    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      agentMode: 'work_session',
      input: 'Wrap up after worktree cleanup.',
    });

    expect(capturedSystemPrompts).toHaveLength(3);
    const [turn1, turn2, turn3] = capturedSystemPrompts as [string, string, string];

    const dynMarker = '\n\n## Dynamic Session State\n';
    const idx1 = turn1.indexOf(dynMarker);
    const idx2 = turn2.indexOf(dynMarker);
    const idx3 = turn3.indexOf(dynMarker);
    expect(idx1).toBeGreaterThan(200);
    expect(idx2).toBeGreaterThan(200);
    expect(idx3).toBeGreaterThan(200);

    const staticPrefix1 = turn1.slice(0, idx1);
    const staticPrefix2 = turn2.slice(0, idx2);
    const staticPrefix3 = turn3.slice(0, idx3);
    const dynamicTail1 = turn1.slice(idx1);
    const dynamicTail2 = turn2.slice(idx2);
    const dynamicTail3 = turn3.slice(idx3);

    // Core D3 invariant: static prefix before ## Dynamic Session State is byte-identical across autoTitle & worktree lifecycle!
    expect(staticPrefix2).toBe(staticPrefix1);
    expect(staticPrefix3).toBe(staticPrefix1);
    expect(staticPrefix1).not.toContain('D3 Prefix Cache Stability Session');
    expect(staticPrefix1).not.toContain('D3 Auto-Titled Session After Turn 1');
    expect(staticPrefix1).not.toContain('session/s-1-wt');

    // Volatile state updates appear strictly in the trailing dynamic block
    expect(dynamicTail1).toContain('D3 Prefix Cache Stability Session');
    expect(dynamicTail1).toContain('`active`');
    expect(dynamicTail2).toContain('D3 Auto-Titled Session After Turn 1');
    expect(dynamicTail2).toContain('Git Worktree Isolation (ACTIVE');
    expect(dynamicTail2).toContain('session/s-1-wt');
    expect(dynamicTail2).toContain('`waiting`');
    expect(dynamicTail2).toContain('total=2 (pending=0, running=0, done=1, failed=1)');
    expect(dynamicTail2).toContain('Draft Plan v1 is already saved');
    expect(dynamicTail2).toContain('Tokens are persisted in SQLite, not Redis.');
    expect(dynamicTail2).toContain('## Resume Breakpoint');
    expect(dynamicTail3).not.toContain('Git Worktree Isolation (ACTIVE');

    // Main Command Deck: static prefix stays byte-identical when active sessions & pending handoffs mutate
    const mainSession = app.chat.getOrCreateMainSession('default', workspace);
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'Status check 1',
    });
    const ws2 = app.workSessions.createWorkSession({
      title: 'Second concurrent session',
      goal: 'Mutate active sessions list',
      cwd: workspace,
    });
    await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws2.id,
      turnOutcome: 'completed',
      replyText: 'Completed secondary check.',
      durationMs: 120,
    });
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'Status check 2',
    });

    const mainTurn1 = capturedSystemPrompts[3]!;
    const mainTurn2 = capturedSystemPrompts[4]!;
    const mIdx1 = mainTurn1.indexOf(dynMarker);
    const mIdx2 = mainTurn2.indexOf(dynMarker);
    expect(mIdx1).toBeGreaterThan(200);
    expect(mIdx2).toBeGreaterThan(200);
    expect(mainTurn2.slice(0, mIdx2)).toBe(mainTurn1.slice(0, mIdx1));
    expect(mainTurn2.slice(mIdx2)).toContain(ws2.code);
  });

  it('D3 rollback: ORC_EXP_STABLE_PROMPT_PREFIX=0 restores legacy inline prompt layout', () => {
    const orcHome = makeTempDir();
    const workspace = makeTempDir('orc-s188-d3-off-');
    const app = createOrcApp({
      orcHome,
      dbPath: ':memory:',
      bridge: new FakeBridge(async () => ({ text: 'ok' })),
      env: { ORC_EXP_STABLE_PROMPT_PREFIX: '0' },
    });
    openApps.push(app);

    const domain = app.domains.getActive();
    const ws = app.workSessions.createWorkSession({
      title: 'Legacy Prompt Session',
      goal: 'Test D3 rollback',
      preset: 'epic',
      cwd: workspace,
    });
    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: workspace,
      permissionMode: 'ask',
    });

    expect(bundle.dynamicSystemPrompt).toBeUndefined();
    expect(bundle.systemPrompt).not.toContain('## Dynamic Session State');
    expect(bundle.systemPrompt).toContain(`## WorkSession ${ws.code} — ${ws.title} (sage · complex · ${ws.status})`);
  });

  it('D3 KV prefix cache invariant: isolates dynamic state into wire user turn and keeps static wire systemPrompt byte-identical across distinct sessions & repos', async () => {
    const orcHome = makeTempDir();
    const repoA = makeTempDir('orc-s188-d3-repoA-');
    const repoB = makeTempDir('orc-s188-d3-repoB-');
    fs.writeFileSync(path.join(repoA, 'README.md'), '# Repo A\n');
    fs.writeFileSync(path.join(repoB, 'README.md'), '# Repo B\n');
    // Distinct workspace anchor file in repoB (like cat3 vs cat5) must NOT bust static wire systemPrompt
    fs.writeFileSync(path.join(repoB, 'package.json'), '{"name":"repo-b"}\n');

    const capturedReqs: ExecuteAgentRequest[] = [];
    const app = createOrcApp({
      orcHome,
      dbPath: ':memory:',
      bridge: new FakeBridge(async (req) => {
        capturedReqs.push(req);
        return { text: 'ok' };
      }),
      env: {
        ORC_EXP_PROMPT_SLIM: '1',
        ORC_EXP_TOOL_SCHEMA_SLIM: '1',
        ORC_EXP_STABLE_PROMPT_PREFIX: '1',
        ORC_EXP_CONTEXT_BUDGET: '1',
      },
    });
    openApps.push(app);
    seedNativeProvider(app);

    const ws1 = app.workSessions.createWorkSession({
      title: 'Session Alpha Title',
      goal: 'Goal Alpha',
      cwd: repoA,
      style: 'sage',
    });
    const ws2 = app.workSessions.createWorkSession({
      title: 'Session Beta Title',
      goal: 'Goal Beta',
      cwd: repoB,
      style: 'sage',
    });

    // Session 1 Turn 1
    await app.chat.sendMessage({
      sessionId: ws1.transcriptSessionId,
      workSessionId: ws1.id,
      sessionCode: ws1.code,
      agentMode: 'work_session',
      input: 'Inspect alpha config.',
    });
    // Mutate Session 1 state before Turn 2
    app.workSessions.renameWorkSession(ws1.id, 'Session Alpha Renamed');
    app.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'T1',
      title: 'Read alpha',
      objective: 'Read alpha',
      roleId: 'explorer',
    });
    await app.chat.sendMessage({
      sessionId: ws1.transcriptSessionId,
      workSessionId: ws1.id,
      sessionCode: ws1.code,
      agentMode: 'work_session',
      systemPromptOverride: '## Resume Breakpoint\nContinue alpha.',
      input: 'Continue alpha.',
    });
    // Session 2 Turn 1 (different ws.code S-2, different title, different repo anchors)
    await app.chat.sendMessage({
      sessionId: ws2.transcriptSessionId,
      workSessionId: ws2.id,
      sessionCode: ws2.code,
      agentMode: 'work_session',
      input: 'Inspect beta config.',
    });
    // Internal disablePlugins call (e.g. decision/summarizer) keeps systemPromptOverride in wire systemPrompt
    await app.chat.sendMessage({
      sessionId: ws1.transcriptSessionId,
      agentMode: 'main',
      disablePlugins: true,
      skipUserMessagePersist: true,
      systemPromptOverride: '[orc:decision:test]\nReturn JSON only.',
      input: 'Classify this.',
    });

    expect(capturedReqs).toHaveLength(4);
    const [reqS1T1, reqS1T2, reqS2T1, reqInternal] = capturedReqs as [
      ExecuteAgentRequest,
      ExecuteAgentRequest,
      ExecuteAgentRequest,
      ExecuteAgentRequest,
    ];

    const wireS1T1 = resolveHarnessTurnPromptPayload(reqS1T1);
    const wireS1T2 = resolveHarnessTurnPromptPayload(reqS1T2);
    const wireS2T1 = resolveHarnessTurnPromptPayload(reqS2T1);
    const wireInternal = resolveHarnessTurnPromptPayload(reqInternal);

    // Core KV prefix invariant: wire systemPrompt is 100% byte-identical across turns AND distinct WorkSessions/repos
    expect(wireS1T1.systemPrompt).toBeDefined();
    expect(wireS1T2.systemPrompt).toBe(wireS1T1.systemPrompt);
    expect(wireS2T1.systemPrompt).toBe(wireS1T1.systemPrompt);
    expect(wireS1T1.systemPrompt).not.toContain('\n## Dynamic Session State\n');
    expect(wireS1T1.systemPrompt).not.toContain(ws1.code);
    expect(wireS1T1.systemPrompt).not.toContain(ws2.code);
    expect(wireS1T1.systemPrompt).not.toContain('Session Alpha Title');
    expect(wireS1T1.systemPrompt).not.toContain('Workspace Anchors');

    // Dynamic session state (code, title, anchors, tasks, resume override) is delivered in wire user input (after tools)
    expect(wireS1T1.input).toContain('## Dynamic Session State');
    expect(wireS1T1.input).toContain(ws1.code);
    expect(wireS1T1.input).toContain('Session Alpha Title');
    expect(wireS1T1.input).toContain('Inspect alpha config.');
    expect(wireS1T2.input).toContain('Session Alpha Renamed');
    expect(wireS1T2.input).toContain('total=1');
    expect(wireS1T2.input).toContain('## Resume Breakpoint');
    expect(wireS2T1.input).toContain(ws2.code);
    expect(wireS2T1.input).toContain('Session Beta Title');
    expect(wireS2T1.input).toContain('`package.json`');
    expect(wireS2T1.input).toContain('Inspect beta config.');

    // Internal disablePlugins calls do NOT move systemPromptOverride into input
    expect(reqInternal.dynamicSystemPrompt).toBeUndefined();
    expect(wireInternal.systemPrompt).toContain('[orc:decision:test]');
    expect(wireInternal.input).toBe('Classify this.');

    // Rollback (ORC_EXP_STABLE_PROMPT_PREFIX=0) keeps legacy wire payload untouched
    const appOff = createOrcApp({
      orcHome: makeTempDir(),
      dbPath: ':memory:',
      bridge: new FakeBridge(async (req) => {
        capturedReqs.push(req);
        return { text: 'ok' };
      }),
      env: { ORC_EXP_STABLE_PROMPT_PREFIX: '0' },
    });
    openApps.push(appOff);
    seedNativeProvider(appOff);
    const wsOff = appOff.workSessions.createWorkSession({
      title: 'Rollback Session',
      goal: 'Verify rollback',
      cwd: repoA,
      style: 'sage',
    });
    await appOff.chat.sendMessage({
      sessionId: wsOff.transcriptSessionId,
      workSessionId: wsOff.id,
      sessionCode: wsOff.code,
      agentMode: 'work_session',
      input: 'Legacy turn.',
    });
    const reqOff = capturedReqs[4]!;
    const wireOff = resolveHarnessTurnPromptPayload(reqOff);
    expect(reqOff.staticSystemPrompt).toBeUndefined();
    expect(reqOff.dynamicSystemPrompt).toBeUndefined();
    expect(wireOff.systemPrompt).toBe(reqOff.systemPrompt);
    expect(wireOff.input).toBe('Legacy turn.');
  });

  it('D4: enforces deterministic char budgets on Sage context, Worker Brief, and Workspace AGENTS.md with rollback', async () => {
    const workspace = makeTempDir('orc-s188-d4-ws-');
    // Populate 10+ anchor files
    for (const rel of [
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'GLOSSARY.md',
      'package.json',
      'go.mod',
      'pyproject.toml',
      'Cargo.toml',
      'Makefile',
    ]) {
      fs.writeFileSync(path.join(workspace, rel), `placeholder ${rel}\n`);
    }
    fs.mkdirSync(path.join(workspace, 'docs', 'adr'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'openspec'), { recursive: true });

    // Oversized AGENTS.md (12KB) with top & tail markers + local skill
    const oversizedAgents = [
      '# Workspace Rules (TOP_CONSTRAINT_MARKER)',
      'Always keep migrations reversible and deterministic.',
      ...Array.from({ length: 140 }, (_, idx) => `- Verbose rule ${idx}: ${'detail '.repeat(12)}`),
      '## Final Redline (TAIL_CONSTRAINT_MARKER)',
      'Never run destructive git commands without explicit approval.',
    ].join('\n');
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), oversizedAgents);
    fs.mkdirSync(path.join(workspace, '.orc', 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.orc', 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill for budget test\n---\n# Demo Skill\n',
    );

    // 1. Direct unit check on applyWorkspaceContextBudget
    const fakeWorkspacePrompt = `Workspace & Global Context Files (auto-loaded):\n\n# Context File [project]: AGENTS.md\n${oversizedAgents}\n\n## Available Skills\n- demo-skill: Demo skill for budget test`;
    const budgetedWorkSession = applyWorkspaceContextBudget(fakeWorkspacePrompt, 'work_session')!;
    const budgetedWorker = applyWorkspaceContextBudget(fakeWorkspacePrompt, 'task_worker')!;
    expect(budgetedWorkSession.length).toBeLessThanOrEqual(MAX_WORKSPACE_CONTEXT_CHARS_BUDGETED);
    expect(budgetedWorker.length).toBeLessThanOrEqual(MAX_WORKER_WORKSPACE_CONTEXT_CHARS_BUDGETED);
    expect(budgetedWorkSession).toContain('TOP_CONSTRAINT_MARKER');
    expect(budgetedWorkSession).toContain('TAIL_CONSTRAINT_MARKER');
    expect(budgetedWorkSession).toContain('demo-skill');
    expect(budgetedWorker).toContain('TOP_CONSTRAINT_MARKER');
    expect(budgetedWorker).toContain('TAIL_CONSTRAINT_MARKER');

    // 2. Compare Sage context, Worker Brief, and ChatService workspace context with ORC_EXP_CONTEXT_BUDGET=1 vs =0
    const runScenario = async (contextBudgetEnv: '0' | '1') => {
      const orcHome = makeTempDir();
      const capturedInputs: Record<string, string> = {};
      const capturedSysPrompts: string[] = [];
      const app = createOrcApp({
        orcHome,
        dbPath: ':memory:',
        bridge: new FakeBridge(async (req) => {
          capturedSysPrompts.push(req.systemPrompt ?? '');
          const match = req.input.match(/# Task Execution Brief: S-\d+ · ([A-Z0-9_-]+)/u);
          if (match) {
            capturedInputs[match[1]!] = req.input;
          }
          return {
            text: [
              '## Summary',
              'Updated token verifier in src/auth/token.ts:42 with strict expiry check.',
              '## Artifacts',
              '- src/auth/token.ts',
            ].join('\n'),
          };
        }),
        env: {
          ORC_EXP_CONTEXT_BUDGET: contextBudgetEnv,
          ORC_EXP_CONTEXT_SCOPED_READ_HINT: '1',
        },
      });
      openApps.push(app);
      seedNativeProvider(app);

      // Add verbose domain policy + guidelines
      const domain = app.domains.create({
        slug: 'team-d4',
        name: 'Team D4',
        cwd: workspace,
        policy: {
          delivery: { mode: 'mr_required' },
          guidelines: `CRITICAL_GUIDELINE: ${'Keep API schema backward-compatible. '.repeat(14)}`,
        },
      });
      app.domains.use(domain.slug);

      // Seed verbose prior wrap-ups
      for (let i = 1; i <= 4; i += 1) {
        const prev = app.workSessions.createWorkSession({
          domainSlug: domain.slug,
          title: `Prior session ${i}`,
          goal: `Prior goal ${i}`,
          cwd: workspace,
        });
        app.store.upsertSessionWrapup({
          workSessionId: prev.id,
          domainId: domain.id,
          deliverySummary: `Prior delivery ${i}`,
          knowledgeCorrected: [
            `Correction ${i}A: ${'stale cache assumption fixed '.repeat(8)}`,
            `Correction ${i}B: ${'old schema field renamed '.repeat(8)}`,
          ],
          knowledgeAdded: [`Knowledge ${i}: ${'verified architecture detail '.repeat(8)}`],
          lessonsLearned: [`Lesson ${i}: ${'always run full typecheck '.repeat(8)}`],
          followUps: [
            { title: `Followup ${i}A: ${'verify edge case '.repeat(8)}`, category: 'followup', priority: 'high' },
            { title: `Followup ${i}B: ${'clean up dead flag '.repeat(8)}`, category: 'followup', priority: 'medium' },
          ],
        });
      }

      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'D4 Budget Test Session',
        goal: `Primary user goal constraint: KEEP_USER_INVARIANT. ${'Background context details. '.repeat(55)}`,
        preset: 'epic',
        style: 'sage',
        cwd: workspace,
      });

      const parsedPlan = parseAndValidatePlan(VALID_LONG_PLAN);
      app.store.createSessionPlan({
        workSessionId: ws.id,
        markdown: VALID_LONG_PLAN,
        sections: parsedPlan.sections!,
      });
      app.checkpoints.saveCheckpoint(ws.id, {
        stage: 'active',
        confirmedIntent: 'KEEP_CONFIRMED_INTENT in auth token verification.',
        criterion: 'All tests pass with zero regressions.',
        decisions: Array.from(
          { length: 10 },
          (_, k) => `Decision ${k}: ${'agreed architecture constraint '.repeat(8)}`,
        ),
        blockers: [
          'PERMISSION_GATE_BLOCKER: Requires explicit approval before DB migration',
          ...Array.from(
            { length: 5 },
            (_, k) => `Blocker ${k + 1}: ${'external dependency constraint '.repeat(4)}`,
          ),
        ],
        nextAction: 'Run fixer then reviewer',
        contextSummary: 'executing',
      });

      const ctx: AgentPluginContext = {
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: workspace,
        permissionMode: 'ask',
      };
      const sageBrief = buildSageContextBrief(app, ctx);

      // Run a work_session chat turn to capture workspace AGENTS.md injection
      await app.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        agentMode: 'work_session',
        input: 'Inspect workspace context.',
      });
      const wsTurnSystemPrompt = capturedSysPrompts[capturedSysPrompts.length - 1]!;

      // Run upstream fixer task + downstream fixer task + downstream independent reviewer task
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Fix auth token',
        objective: 'Update src/auth/token.ts:42 expiry check.',
        acceptance: 'Tests pass',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Add follow-up test',
        objective: 'Add unit test for src/auth/token.ts:42.',
        acceptance: 'Unit tests pass',
        dependsOn: ['T1'],
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T3',
        title: 'Independent review',
        objective: 'Independently review src/auth/token.ts changes.',
        acceptance: 'No P0/P1 defects',
        dependsOn: ['T1'],
        roleId: 'reviewer',
      });
      await app.sessionTasks.runTask(ws.id, 'T1');
      await app.sessionTasks.runTask(ws.id, 'T2');
      await app.sessionTasks.runTask(ws.id, 'T3');

      // Also test identical goal === objective deduplication & 1200-char goal retention when brief fits
      const wsSameGoal = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Same goal session',
        goal: 'Exact same objective string',
        cwd: workspace,
      });
      app.sessionTasks.upsertTask('work_session', wsSameGoal.id, {
        key: 'SAME',
        title: 'Same goal task',
        objective: 'Exact same objective string',
        roleId: 'fixer',
      });
      await app.sessionTasks.runTask(wsSameGoal.id, 'SAME');

      const longGoal950 = `START_GOAL_950 ${'preserve user request detail '.repeat(30)} END_GOAL_950`;
      const wsGoal1200 = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Goal 1200 retention session',
        goal: longGoal950,
        cwd: workspace,
      });
      app.sessionTasks.upsertTask('work_session', wsGoal1200.id, {
        key: 'GOAL1200',
        title: 'Scoped task',
        objective: 'Implement scoped task',
        roleId: 'fixer',
      });
      await app.sessionTasks.runTask(wsGoal1200.id, 'GOAL1200');

      return {
        sageBrief,
        wsTurnSystemPrompt,
        briefT2: capturedInputs['T2']!,
        briefT3: capturedInputs['T3']!,
        briefSame: capturedInputs['SAME']!,
        briefGoal1200: capturedInputs['GOAL1200']!,
      };
    };

    const legacy = await runScenario('0');
    const budgeted = await runScenario('1');

    // Sage context budget assertions
    expect(budgeted.sageBrief.length).toBeLessThanOrEqual(SAGE_CONTEXT_BUDGET_CHARS);
    expect(budgeted.sageBrief.length).toBeLessThan(legacy.sageBrief.length);
    expect(budgeted.sageBrief).toContain('`AGENTS.md`');
    expect(budgeted.sageBrief).toContain('Domain Policy (`team-d4`)');
    expect(budgeted.sageBrief).toContain('User Review Preferences');
    expect(budgeted.sageBrief).toContain('CRITICAL_GUIDELINE');

    // ChatService workspace AGENTS.md budget assertions
    expect(budgeted.wsTurnSystemPrompt.length).toBeLessThan(legacy.wsTurnSystemPrompt.length - 4000);
    expect(budgeted.wsTurnSystemPrompt).toContain('TOP_CONSTRAINT_MARKER');
    expect(budgeted.wsTurnSystemPrompt).toContain('TAIL_CONSTRAINT_MARKER');
    expect(legacy.wsTurnSystemPrompt).toContain('Verbose rule 70:');
    expect(budgeted.wsTurnSystemPrompt).not.toContain('Verbose rule 70:');

    // Worker Brief budget, blocker preservation & deduplication assertions
    expect(budgeted.briefT2.length).toBeLessThanOrEqual(WORKER_BRIEF_CONTEXT_BUDGET_CHARS);
    expect(budgeted.briefT2.length).toBeLessThan(legacy.briefT2.length);
    expect(budgeted.briefT2).not.toContain('## Dynamic Discovery & Scope Discipline');
    expect(legacy.briefT2).toContain('## Dynamic Discovery & Scope Discipline');
    expect(budgeted.briefT2).toContain('KEEP_USER_INVARIANT');
    expect(budgeted.briefT2).toContain('KEEP_CONFIRMED_INTENT');
    expect(budgeted.briefT2).toContain('src/auth/token.ts');
    expect(budgeted.briefT2).toContain('## Scoped Reading Guidance');
    // ALL 6 blockers (including permission/gate blocker) preserved without 6->4 truncation!
    expect(budgeted.briefT2).toContain('PERMISSION_GATE_BLOCKER: Requires explicit approval before DB migration');
    for (let b = 1; b <= 5; b += 1) {
      expect(budgeted.briefT2).toContain(`Blocker ${b}:`);
    }
    // Lower-priority Plan folded with explicit pointer before dropping core context
    expect(budgeted.briefT2).toMatch(/Plan (?:folded|excerpt trimmed)/u);

    // User Original Request retains up to 1200 chars when brief fits without overflow
    expect(budgeted.briefGoal1200).toContain('START_GOAL_950');
    expect(budgeted.briefGoal1200).toContain('END_GOAL_950');
    expect(budgeted.briefGoal1200).not.toContain('... [omitted');

    // Goal === objective deduplication
    expect(budgeted.briefSame).not.toContain('## User Original Request (Verbatim)');
    expect(legacy.briefSame).toContain('## User Original Request (Verbatim)');

    // Independent reviewer isolation preserved under D4 budget
    expect(budgeted.briefT3).toContain('Independent Review Isolation');
    expect(budgeted.briefT3).toContain('upstreamClaim(unverified)');
    expect(budgeted.briefT3).toContain('src/auth/token.ts');
    expect(budgeted.briefT3).toContain('Independently review src/auth/token.ts changes.');

    // Verify WORKER_BRIEF_SUPPLEMENTAL_MAX_CHARS_BUDGETED + summary pointer applies in BOTH contextAutoReuseThreshold branches
    for (const autoReuse of [false, true]) {
      const home = makeTempDir('orc-s188-d4-sup-');
      const captured: string[] = [];
      const supApp = createOrcApp({
        orcHome: home,
        dbPath: ':memory:',
        bridge: new FakeBridge(async (req) => {
          captured.push(req.input);
          return { text: '## Summary\nDone.\n## Artifacts\n- src/a.ts' };
        }),
        efficiencyFlags: {
          contextAutoReuseThreshold: autoReuse,
          contextScopedReadHint: true,
        },
        env: { ORC_EXP_CONTEXT_BUDGET: '1' },
      });
      openApps.push(supApp);
      seedNativeProvider(supApp);

      const supWs = supApp.workSessions.createWorkSession({
        title: `Supplemental cap autoReuse=${autoReuse}`,
        goal: 'Keep supplemental upstream bounded with pointer',
        cwd: workspace,
      });
      supApp.checkpoints.saveCheckpoint(supWs.id, {
        stage: 'active',
        confirmedIntent: 'Keep all blockers intact',
        criterion: 'Tests pass',
        decisions: Array.from({ length: 8 }, (_, k) => `DEC_${k}: ${'rationale '.repeat(20)}`),
        blockers: [
          'GATE_BLOCKER_1: Approval required before prod write',
          'GATE_BLOCKER_2: Keep DB schema backwards compatible',
          'GATE_BLOCKER_3: No force push',
          'GATE_BLOCKER_4: Preserve audit log',
          'GATE_BLOCKER_5: Keep legacy flag rollback',
          'GATE_BLOCKER_6: Verify zero secret leaks',
        ],
        nextAction: 'run downstream',
        contextSummary: 'active',
      });
      const deps: string[] = [];
      for (let u = 1; u <= 6; u += 1) {
        const key = `UP${u}`;
        deps.push(key);
        const ut = supApp.sessionTasks.upsertTask('work_session', supWs.id, {
          key,
          title: `Upstream ${u}`,
          objective: `Inspect module ${u}`,
          roleId: 'explorer',
        });
        supApp.store.updateSessionTask(ut.id, {
          status: 'done',
          summary: `Detailed findings for src/mod${u}.ts:L10-L90 ${'verbose analysis '.repeat(30)}`,
          artifacts: [`src/mod${u}.ts`],
        });
      }
      supApp.sessionTasks.upsertTask('work_session', supWs.id, {
        key: 'DOWN',
        title: 'Downstream task',
        objective: 'Apply fix across modules',
        acceptance: 'All checks pass',
        dependsOn: deps,
        roleId: 'fixer',
      });
      await supApp.sessionTasks.runTask(supWs.id, 'DOWN');
      const downBrief = captured[0]!;
      expect(downBrief.length).toBeLessThanOrEqual(WORKER_BRIEF_CONTEXT_BUDGET_CHARS);
      expect(downBrief).toMatch(/(?:trimmed to budget|folded to fit brief budget)/u);
      for (let b = 1; b <= 6; b += 1) {
        expect(downBrief).toContain(`GATE_BLOCKER_${b}:`);
      }
    }
  });
});
