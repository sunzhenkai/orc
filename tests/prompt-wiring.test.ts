import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-prompt-wiring-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@orc.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'orc-test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function createSeededApp(
  bridge: FakeBridge,
  env: Readonly<Record<string, string | undefined>> = {},
): OrcApp {
  const orcHome = makeTempDir('orc-pw-home-');
  const app = createOrcApp({
    orcHome,
    dbPath: path.join(orcHome, 'orc.db'),
    bridge,
    env,
  });
  app.agents.addProvider({
    id: 'test-llm',
    name: 'Test LLM',
    kind: 'openai-compatible',
    baseUrl: 'https://test.local/v1',
    defaultModel: 'test-model',
    models: ['test-model'],
    apiKey: 'sk-test-key',
    enabled: true,
  });
  app.agents.useProvider('test-llm');
  app.agents.setDefaultHarnessKind('native');
  openApps.push(app);
  return app;
}

afterEach(() => {
  while (openApps.length > 0) {
    openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PromptService end-to-end wiring across scenarios, roles, council, plan, and review', () => {
  it('wires role-service domain overrides over global & legacy systemPromptOverride and preserves safetyTail on replace', () => {
    const bridge = new FakeBridge();
    const app = createSeededApp(bridge);
    const domain = app.domains.create({
      slug: 'fintech',
      name: 'Fintech',
    });

    // Legacy systemPromptOverride fallback
    app.roles.setRoleBinding('fixer', null, {
      global: true,
      systemPromptOverride: 'LEGACY_FIXER_RULE',
    });
    expect(app.roles.buildRoleSystemPrompt('fixer', { domain })).toContain('LEGACY_FIXER_RULE');

    // Global prompt override takes precedence over legacy
    app.prompts.setGlobalOverride('role:fixer', {
      mode: 'append',
      content: 'GLOBAL_FIXER_RULE',
    });
    const afterGlobal = app.roles.buildRoleSystemPrompt('fixer', { domain });
    expect(afterGlobal).toContain('GLOBAL_FIXER_RULE');
    expect(afterGlobal).not.toContain('LEGACY_FIXER_RULE');

    // Domain role override layers on top of global
    app.prompts.setDomainOverride(domain.slug, 'role:fixer', {
      mode: 'append',
      content: 'DOMAIN_FINTECH_FIXER_RULE',
    });
    const afterDomain = app.roles.buildRoleSystemPrompt('fixer', { domain });
    expect(afterDomain).toContain('GLOBAL_FIXER_RULE');
    expect(afterDomain).toContain('DOMAIN_FINTECH_FIXER_RULE');

    // Domain replace on readonly reviewer preserves Strict Read-Only & orc-review-result contract
    app.prompts.setDomainOverride(domain.slug, 'role:reviewer', {
      mode: 'replace',
      content: 'CUSTOM_FINTECH_REVIEWER_ONLY',
    });
    const reviewerPrompt = app.roles.buildRoleSystemPrompt('reviewer', { domain });
    expect(reviewerPrompt).toContain('CUSTOM_FINTECH_REVIEWER_ONLY');
    expect(reviewerPrompt).toContain('Strict Read-Only');
    expect(reviewerPrompt).toContain('orc-review-result');
  });

  it('wires review-service with domain.systemPrompt, domain.policy.guidelines, role:reviewer, and scenario:review (preserving safetyTail on replace)', async () => {
    const repoDir = makeTempDir('orc-pw-review-repo-');
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\n', 'utf8');

    const bridge = new FakeBridge(async () => ({
      text: [
        '```json',
        JSON.stringify({
          status: 'complete',
          message: 'builtin review: 0 finding(s) across 1 file(s)',
          comments: [],
          warnings: ['[verified] app.ts (app.ts:1): clean change'],
        }),
        '```',
      ].join('\n'),
    }));
    const app = createSeededApp(bridge);

    const domain = app.domains.create({
      slug: 'payments',
      name: 'Payments',
      defaultCwd: repoDir,
      systemPrompt: 'PAYMENTS_DOMAIN_SYSTEM_PROMPT',
      policy: {
        guidelines: 'PAYMENTS_DOMAIN_GUIDELINES: verify idempotency',
      },
    });
    app.domains.use('payments');

    app.prompts.setGlobalOverride('role:reviewer', {
      mode: 'append',
      content: 'GLOBAL_REVIEWER_RULE',
    });
    app.prompts.setDomainOverride(domain.slug, 'role:reviewer', {
      mode: 'append',
      content: 'DOMAIN_REVIEWER_RULE',
    });
    app.prompts.setGlobalOverride('scenario:review', {
      mode: 'append',
      content: 'GLOBAL_SCENARIO_REVIEW_RULE',
    });
    app.prompts.setDomainOverride(domain.slug, 'scenario:review', {
      mode: 'append',
      content: 'DOMAIN_SCENARIO_REVIEW_RULE',
    });

    await app.review.runReview({
      domainSlug: domain.slug,
      cwd: repoDir,
      mode: 'uncommitted',
      engine: 'builtin',
    });

    expect(bridge.calls).toHaveLength(1);
    const sysPrompt = bridge.calls[0]!.systemPrompt ?? '';
    expect(sysPrompt).toContain('PAYMENTS_DOMAIN_SYSTEM_PROMPT');
    expect(sysPrompt).toContain('PAYMENTS_DOMAIN_GUIDELINES: verify idempotency');
    expect(sysPrompt).toContain('GLOBAL_REVIEWER_RULE');
    expect(sysPrompt).toContain('DOMAIN_REVIEWER_RULE');
    expect(sysPrompt).toContain('GLOBAL_SCENARIO_REVIEW_RULE');
    expect(sysPrompt).toContain('DOMAIN_SCENARIO_REVIEW_RULE');

    // Now test replace mode on scenario:review — safetyTail JSON contract & readonly must survive!
    app.prompts.setDomainOverride(domain.slug, 'scenario:review', {
      mode: 'replace',
      content: 'REPLACED_REVIEW_PROMPT_BODY',
    });

    await app.review.runReview({
      domainSlug: domain.slug,
      cwd: repoDir,
      mode: 'uncommitted',
      engine: 'builtin',
    });

    expect(bridge.calls).toHaveLength(2);
    const replacedSysPrompt = bridge.calls[1]!.systemPrompt ?? '';
    expect(replacedSysPrompt).toContain('REPLACED_REVIEW_PROMPT_BODY');
    expect(replacedSysPrompt).toContain('Strict read-only boundary');
    expect(replacedSysPrompt).toContain('"comments"');
  });

  it('wires council seat and master prompt overrides (global + domain + guidelines + replace safetyTail)', async () => {
    const cwd = makeTempDir('orc-pw-council-');
    const bridge = new FakeBridge(async (req) => ({
      text: `Response for ${req.sessionId}`,
    }));
    const app = createSeededApp(bridge);

    const domain = app.domains.create({
      slug: 'arch',
      name: 'Arch',
      defaultCwd: cwd,
      systemPrompt: 'ARCH_DOMAIN_SYSTEM',
      policy: {
        guidelines: 'ARCH_GUIDELINES: prefer simple designs',
      },
    });
    app.domains.use('arch');

    app.roles.setCouncilSeat(
      'alpha',
      {
        harnessKind: 'native',
        providerId: 'test-llm',
        model: 'test-model',
      },
      { focus: 'scalability' },
    );
    app.prompts.setGlobalOverride('scenario:council', {
      mode: 'append',
      content: 'GLOBAL_SCENARIO_COUNCIL_NOTE',
    });
    app.prompts.setGlobalOverride('council:seat', {
      mode: 'append',
      content: 'GLOBAL_COUNCIL_SEAT_NOTE',
    });
    app.prompts.setDomainOverride(domain.slug, 'council:seat', {
      mode: 'append',
      content: 'DOMAIN_COUNCIL_SEAT_NOTE',
    });
    app.prompts.setDomainOverride(domain.slug, 'council:master', {
      mode: 'replace',
      content: 'DOMAIN_REPLACED_MASTER_PROMPT',
    });

    await app.delegations.runCouncil('Should we use SQLite or Postgres?', {
      domainSlug: domain.slug,
      cwd,
    });

    // Call 0: seat alpha; Call 1: master synthesis
    expect(bridge.calls.length).toBeGreaterThanOrEqual(2);
    const seatPrompt = bridge.calls[0]!.systemPrompt ?? '';
    const masterPrompt = bridge.calls[1]!.systemPrompt ?? '';

    expect(seatPrompt).toContain('ARCH_DOMAIN_SYSTEM');
    expect(seatPrompt).toContain('ARCH_GUIDELINES: prefer simple designs');
    expect(seatPrompt).toContain('GLOBAL_SCENARIO_COUNCIL_NOTE');
    expect(seatPrompt).toContain('GLOBAL_COUNCIL_SEAT_NOTE');
    expect(seatPrompt).toContain('DOMAIN_COUNCIL_SEAT_NOTE');

    expect(masterPrompt).toContain('ARCH_DOMAIN_SYSTEM');
    expect(masterPrompt).toContain('ARCH_GUIDELINES: prefer simple designs');
    expect(masterPrompt).toContain('DOMAIN_REPLACED_MASTER_PROMPT');
    expect(masterPrompt).toContain('Strict Read-Only');
  });

  it('wires plan prompt override and preserves 4-section contract safetyTail even on replace', async () => {
    const cwd = makeTempDir('orc-pw-plan-');
    const validPlanMarkdown = [
      '## 问题分析',
      'Root cause analysis here.',
      '',
      '## 实施步骤',
      '1. Implement change.',
      '',
      '## 风险与应对',
      'Low risk with rollback.',
      '',
      '## 验收标准',
      'All tests pass.',
    ].join('\n');

    const bridge = new FakeBridge(async () => ({
      text: validPlanMarkdown,
    }));
    const app = createSeededApp(bridge);

    const domain = app.domains.create({
      slug: 'infra',
      name: 'Infra',
      defaultCwd: cwd,
    });
    app.domains.use('infra');

    app.prompts.setGlobalOverride('plan', {
      mode: 'append',
      content: 'GLOBAL_PLAN_RULE',
    });
    app.prompts.setDomainOverride(domain.slug, 'plan', {
      mode: 'replace',
      content: 'DOMAIN_INFRA_REPLACED_PLAN_PROMPT',
    });

    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Migrate DB',
      goal: 'Plan database migration safely',
      cwd,
      autoTitle: false,
      useWorktree: false,
    });

    await app.workSessions.generatePlan(ws.id);

    expect(bridge.calls).toHaveLength(1);
    const sysPrompt = bridge.calls[0]!.systemPrompt ?? '';
    expect(sysPrompt).toContain('DOMAIN_INFRA_REPLACED_PLAN_PROMPT');
    expect(sysPrompt).not.toContain('GLOBAL_PLAN_RULE');
    // 4-section contract safetyTail must ALWAYS be preserved
    expect(sysPrompt).toContain('## 问题分析');
    expect(sysPrompt).toContain('## 实施步骤');
    expect(sysPrompt).toContain('## 风险与应对');
    expect(sysPrompt).toContain('## 验收标准');
  });

  it('wires decision-service scenario overrides and preserves JSON contract safetyTail on replace', async () => {
    const cwd = makeTempDir('orc-pw-decision-');
    const bridge = new FakeBridge(async () => ({
      text: JSON.stringify({
        title: '修复支付回调重试',
        confidence: 'high',
        rationale: '简洁概括目标',
      }),
    }));
    const app = createSeededApp(bridge);

    const domain = app.domains.create({
      slug: 'orders',
      name: 'Orders',
      defaultCwd: cwd,
    });
    app.domains.use('orders');

    app.prompts.setGlobalOverride('scenario:session_title', {
      mode: 'append',
      content: 'GLOBAL_TITLE_HINT',
    });
    app.prompts.setDomainOverride(domain.slug, 'scenario:session_title', {
      mode: 'replace',
      content: 'DOMAIN_ORDERS_CUSTOM_TITLE_PROMPT',
    });

    const outcome = await app.decisions.decideSessionTitle(
      {
        goal: '帮我修复支付回调在超时场景下没有幂等重试的 bug',
        cwd,
      },
      {
        domainId: domain.id,
        cwd,
        forceLlm: true,
      },
    );

    expect(outcome.source).toBe('decision_llm');
    expect(outcome.result.title).toBe('修复支付回调重试');
    expect(bridge.calls).toHaveLength(1);
    const sysPrompt = bridge.calls[0]!.systemPrompt ?? '';
    expect(sysPrompt).toContain('DOMAIN_ORDERS_CUSTOM_TITLE_PROMPT');
    expect(sysPrompt).toContain('[orc:decision:session_title]');
    expect(sysPrompt).toContain('JSON');
  });

  it('wires chat-service main_chat scenario override into static prefix (not dynamicSystemPrompt)', async () => {
    const cwd = makeTempDir('orc-pw-chat-');
    const bridge = new FakeBridge(async () => ({ text: 'Hello back!' }));
    const app = createSeededApp(bridge, { ORC_EXP_STABLE_PROMPT_PREFIX: '1' });

    const domain = app.domains.create({
      slug: 'core',
      name: 'Core',
      defaultCwd: cwd,
      systemPrompt: 'CORE_DOMAIN_SYSTEM',
    });
    app.domains.use('core');

    app.prompts.setGlobalOverride('scenario:main_chat', {
      mode: 'append',
      content: 'GLOBAL_MAIN_CHAT_RULE',
    });
    app.prompts.setDomainOverride(domain.slug, 'scenario:main_chat', {
      mode: 'append',
      content: 'DOMAIN_CORE_MAIN_CHAT_RULE',
    });

    const session = app.chat.createMainSession({
      domainSlug: domain.slug,
      cwd,
      title: 'Main Chat',
    });
    await app.chat.sendMessage({
      sessionId: session.id,
      agentMode: 'main',
      input: 'hi',
      systemPromptOverride: 'TRANSIENT_DYNAMIC_STATE',
    });

    expect(bridge.calls).toHaveLength(1);
    const call = bridge.calls[0]!;
    expect(call.staticSystemPrompt).toContain('CORE_DOMAIN_SYSTEM');
    expect(call.staticSystemPrompt).toContain('GLOBAL_MAIN_CHAT_RULE');
    expect(call.staticSystemPrompt).toContain('DOMAIN_CORE_MAIN_CHAT_RULE');
    // Must NOT leak into dynamicSystemPrompt (preserving ORC_EXP_STABLE_PROMPT_PREFIX)
    expect(call.dynamicSystemPrompt).toContain('TRANSIENT_DYNAMIC_STATE');
    expect(call.dynamicSystemPrompt ?? '').not.toContain('GLOBAL_MAIN_CHAT_RULE');
    expect(call.dynamicSystemPrompt ?? '').not.toContain('DOMAIN_CORE_MAIN_CHAT_RULE');
  });

  it('F-1 & F-3: wires role:main, role:orchestrator, preserves domain.systemPrompt on replace, and keeps readonly guardrail with disablePlugins', async () => {
    const cwd = makeTempDir('orc-pw-f1-f3-chat-');
    const bridge = new FakeBridge(async () => ({ text: 'ok' }));
    const app = createSeededApp(bridge, { ORC_EXP_STABLE_PROMPT_PREFIX: '1' });

    const domain = app.domains.create({
      slug: 'sec',
      name: 'Security',
      defaultCwd: cwd,
      systemPrompt: 'SEC_DOMAIN_SYSTEM_PROMPT',
    });
    app.domains.use('sec');

    app.prompts.setGlobalOverride('role:main', {
      mode: 'append',
      content: 'GLOBAL_MAIN_ROLE_RULE',
    });
    app.prompts.setDomainOverride(domain.slug, 'role:main', {
      mode: 'append',
      content: 'DOMAIN_SEC_MAIN_ROLE_RULE',
    });

    const mainSession = app.chat.createMainSession({
      domainSlug: domain.slug,
      cwd,
      title: 'Main Sec',
    });
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      input: 'hello',
      systemPromptOverride: 'TRANSIENT_MAIN_STATE',
    });
    const mainCall = bridge.calls[0]!;
    expect(mainCall.staticSystemPrompt).toContain('SEC_DOMAIN_SYSTEM_PROMPT');
    expect(mainCall.staticSystemPrompt).toContain('GLOBAL_MAIN_ROLE_RULE');
    expect(mainCall.staticSystemPrompt).toContain('DOMAIN_SEC_MAIN_ROLE_RULE');

    // F-3: scenario:main_chat replace must NOT wipe domain.systemPrompt and must keep readonly guardrail even when disablePlugins=true
    app.prompts.setDomainOverride(domain.slug, 'scenario:main_chat', {
      mode: 'replace',
      content: 'CUSTOM_REPLACED_MAIN_CHAT',
    });
    await app.chat.sendMessage({
      sessionId: mainSession.id,
      agentMode: 'main',
      permissionMode: 'readonly',
      disablePlugins: true,
      input: 'readonly check',
    });
    const replacedCall = bridge.calls[1]!;
    const replacedSys = replacedCall.staticSystemPrompt ?? replacedCall.systemPrompt ?? '';
    expect(replacedSys).toContain('SEC_DOMAIN_SYSTEM_PROMPT');
    expect(replacedSys).toContain('CUSTOM_REPLACED_MAIN_CHAT');
    expect(replacedSys).toContain('Strict Read-Only');

    // F-1: role:orchestrator wired into work_session static prefix
    app.prompts.setGlobalOverride('role:orchestrator', {
      mode: 'append',
      content: 'GLOBAL_ORCHESTRATOR_RULE',
    });
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'Orch WS',
      goal: 'Plan work',
      cwd,
    });
    await app.chat.sendMessage({
      sessionId: ws.transcriptSessionId,
      agentMode: 'work_session',
      workSessionId: ws.id,
      input: 'plan work',
      systemPromptOverride: 'TRANSIENT_WS_STATE',
    });
    const wsCall = bridge.calls[2]!;
    expect(wsCall.staticSystemPrompt).toContain('GLOBAL_ORCHESTRATOR_RULE');
    expect(wsCall.staticSystemPrompt).toContain('SEC_DOMAIN_SYSTEM_PROMPT');
  });

  it('F-1 & F-3: review-service resolves overridden role (role:oracle) and preserves domain.systemPrompt + guidelines under replace', async () => {
    const repoDir = makeTempDir('orc-pw-f1-f3-review-');
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 3;\n', 'utf8');

    const bridge = new FakeBridge(async () => ({
      text: [
        '```json',
        JSON.stringify({
          status: 'complete',
          message: 'builtin review: 0 finding(s) across 1 file(s)',
          comments: [],
          warnings: ['[verified] app.ts (app.ts:1): clean'],
        }),
        '```',
      ].join('\n'),
    }));
    const app = createSeededApp(bridge);
    const domain = app.domains.create({
      slug: 'audit',
      name: 'Audit',
      defaultCwd: repoDir,
      systemPrompt: 'AUDIT_DOMAIN_SYSTEM_PROMPT',
      policy: {
        guidelines: 'AUDIT_DOMAIN_GUIDELINES',
      },
    });
    app.domains.use('audit');

    app.prompts.setGlobalOverride('role:oracle', {
      mode: 'replace',
      content: 'CUSTOM_ORACLE_REVIEW_PROMPT',
    });
    app.prompts.setGlobalOverride('role:reviewer', {
      mode: 'append',
      content: 'SHOULD_NOT_APPLY_WHEN_ORACLE',
    });

    await app.review.runReview({
      cwd: repoDir,
      domainSlug: domain.slug,
      mode: 'uncommitted',
      engine: 'builtin',
      agentSpec: 'role:oracle',
      saveReport: false,
    });

    expect(bridge.calls).toHaveLength(1);
    const sysPrompt = bridge.calls[0]!.systemPrompt ?? '';
    expect(sysPrompt).toContain('CUSTOM_ORACLE_REVIEW_PROMPT');
    expect(sysPrompt).not.toContain('SHOULD_NOT_APPLY_WHEN_ORACLE');
    // F-3: domain.systemPrompt and domain.policy.guidelines preserved despite replace
    expect(sysPrompt).toContain('AUDIT_DOMAIN_SYSTEM_PROMPT');
    expect(sysPrompt).toContain('AUDIT_DOMAIN_GUIDELINES');
    expect(sysPrompt).toContain('Strict read-only');

    // F-3 (ACP native review): contextNote + domain context preserved despite scenario:review replace
    bridge.setCachedAcpCommands('codex', [{ name: 'review', description: 'Review changes' }]);
    app.agents.upsertAcpAgent({
      id: 'codex',
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      enabled: true,
    });
    app.prompts.setDomainOverride(domain.slug, 'scenario:review', {
      mode: 'replace',
      content: 'CUSTOM_ACP_REVIEW_ONLY',
    });
    await app.review.runReview({
      cwd: repoDir,
      domainSlug: domain.slug,
      mode: 'uncommitted',
      engine: 'acp',
      agentSpec: 'acp:codex',
      contextNote: 'FOCUS_ON_IDEMPOTENCY_TOKEN',
      saveReport: false,
    });
    expect(bridge.calls).toHaveLength(2);
    const acpSysPrompt = bridge.calls[1]!.systemPrompt ?? '';
    expect(acpSysPrompt).toContain('CUSTOM_ACP_REVIEW_ONLY');
    expect(acpSysPrompt).toContain('AUDIT_DOMAIN_SYSTEM_PROMPT');
    expect(acpSysPrompt).toContain('AUDIT_DOMAIN_GUIDELINES');
    expect(acpSysPrompt).toContain('FOCUS_ON_IDEMPOTENCY_TOKEN');
    expect(acpSysPrompt).toContain('Strict review safety guardrails');
  });

  it('F-1 & F-2: decision-service wires role:decider and preserves spec-specific safetyTail on replace for launch, task_health, and handoff_distill', async () => {
    const cwd = makeTempDir('orc-pw-f2-dec-');
    let callIdx = 0;
    const responses = [
      JSON.stringify({
        preset: 'fix',
        complexity: 'medium',
        requireWorktree: true,
        confidence: 'high',
        rationale: 'bug fix',
        signals: ['bug'],
      }),
      JSON.stringify({
        verdict: 'working',
        confidence: 'high',
        reason: 'active',
        suggestion: 'wait',
      }),
      JSON.stringify({
        headline: 'Done',
        deliverables: [],
        nextStep: 'Review',
        quickActions: [],
      }),
    ];
    const bridge = new FakeBridge(async () => ({
      text: responses[callIdx++] ?? '{}',
    }));
    const app = createSeededApp(bridge);
    const domain = app.domains.create({
      slug: 'ops',
      name: 'Ops',
      defaultCwd: cwd,
    });
    app.domains.use('ops');

    // F-1: role:decider override applied alongside scenario override
    app.prompts.setGlobalOverride('role:decider', {
      mode: 'append',
      content: 'GLOBAL_DECIDER_RULE',
    });

    // F-2a: classifyDefaultWorkSessionLaunch under scenario:main_route replace
    app.prompts.setDomainOverride(domain.slug, 'scenario:main_route', {
      mode: 'replace',
      content: 'CUSTOM_LAUNCH_PROMPT',
    });
    await app.decisions.classifyDefaultWorkSessionLaunch(
      { userInput: 'implement monthly billing export columns for finance reports', cwd },
      { domainId: domain.id, cwd, forceLlm: true },
    );
    const launchSys = bridge.calls[0]!.systemPrompt ?? '';
    expect(launchSys).toContain('CUSTOM_LAUNCH_PROMPT');
    expect(launchSys).toContain('[orc:decision:default_work_session_launch]');
    expect(launchSys).toContain('"preset"');
    expect(launchSys).not.toContain('"targetSessionCode"');

    // F-2b: decideTaskHealth under scenario:task_health replace preserves inp.systemMarker
    app.prompts.setDomainOverride(domain.slug, 'scenario:task_health', {
      mode: 'replace',
      content: 'CUSTOM_HEALTH_PROMPT',
    });
    await app.decisions.decideTaskHealth(
      {
        processAlive: true,
        systemMarker: '[orc:health-observer]',
        promptBody: 'telemetry snapshot',
        heuristicFallback: {
          verdict: 'working',
          confidence: 'medium',
          reason: 'heuristic',
          suggestion: 'wait',
        },
      },
      { domainId: domain.id, cwd, forceLlm: true },
    );
    const healthSys = bridge.calls[1]!.systemPrompt ?? '';
    expect(healthSys).toContain('CUSTOM_HEALTH_PROMPT');
    expect(healthSys).toContain('[orc:health-observer]');
    expect(healthSys).toContain('[orc:decision:task_health]');

    // F-2c: decideHandoffDistill under scenario:handoff_distill append (checks role:decider) + replace (checks systemMarker)
    app.prompts.setDomainOverride(domain.slug, 'scenario:handoff_distill', {
      mode: 'append',
      content: 'EXTRA_HANDOFF_HINT',
    });
    await app.decisions.decideHandoffDistill(
      {
        systemMarker: '[orc:handoff-summarizer]',
        systemPrompt: '[orc:handoff-summarizer]\nbase handoff prompt',
        promptBody: 'session logs',
      },
      { domainId: domain.id, cwd, forceLlm: true },
    );
    const handoffAppendSys = bridge.calls[2]!.systemPrompt ?? '';
    expect(handoffAppendSys).toContain('GLOBAL_DECIDER_RULE');
    expect(handoffAppendSys).toContain('EXTRA_HANDOFF_HINT');

    app.prompts.setDomainOverride(domain.slug, 'scenario:handoff_distill', {
      mode: 'replace',
      content: 'CUSTOM_HANDOFF_PROMPT',
    });
    await app.decisions.decideHandoffDistill(
      {
        systemMarker: '[orc:handoff-summarizer]',
        systemPrompt: '[orc:handoff-summarizer]\nbase handoff prompt',
        promptBody: 'session logs',
      },
      { domainId: domain.id, cwd, forceLlm: true },
    );
    const handoffReplaceSys = bridge.calls[3]!.systemPrompt ?? '';
    expect(handoffReplaceSys).toContain('CUSTOM_HANDOFF_PROMPT');
    expect(handoffReplaceSys).toContain('[orc:handoff-summarizer]');
    expect(handoffReplaceSys).toContain('[orc:decision:handoff_distill]');
  });
});
