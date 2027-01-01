import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { COMMAND_PARITY_TABLE, isKnownDollarCommand } from '../src/cli/command-parity.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { withLocale } from '../src/domain/i18n.js';
import { createPermissionPolicyHandler } from '../src/domain/permission-policy.js';
import { extractRoleMentionNames, parseRoleInvocation } from '../src/domain/role-mentions.js';
import {
  BUILT_IN_ROLE_SPECS,
  isReadOnlyRole,
  parseRoleAssignReference,
  ROLE_IDS,
  SINGLE_BINDING_ROLE_IDS,
  SPECIALIST_ROLE_IDS,
} from '../src/domain/roles.js';
import {
  inferDefaultComplexityForPreset,
  parseBindingSpec,
  parsePresetLaunchArgs,
  resolvePresetLaunchConfig,
  WORK_SESSION_LAUNCH_PRESETS,
} from '../src/domain/types.js';
import { shouldAutoProvisionWorktree } from '../src/domain/worktree.js';
import { t } from '../src/i18n/index.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s135',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

describe('S-135: Helper specialist role & $quick single-layer preset', () => {
  it('registers @helper metadata, RoleService binding/reset/resolve, role_delegations persistence, and CLI commands', async () => {
    expect(ROLE_IDS).toContain('helper');
    expect(ROLE_IDS).toHaveLength(10);
    expect(SPECIALIST_ROLE_IDS).toContain('helper');
    expect(SINGLE_BINDING_ROLE_IDS).toContain('helper');
    expect(BUILT_IN_ROLE_SPECS.helper.permissionPolicy).toBe('workspace');
    expect(BUILT_IN_ROLE_SPECS.helper.defaultReasoningEffort).toBe('low');
    expect(BUILT_IN_ROLE_SPECS.helper.supportsMultipleSeats).toBe(false);
    expect(isReadOnlyRole('helper')).toBe(false);

    expect(parseRoleAssignReference('@helper')).toBe('helper');
    expect(parseRoleAssignReference('role:helper')).toBe('helper');
    expect(parseRoleInvocation('@helper 格式化 README 表格')).toEqual({
      roleId: 'helper',
      prompt: '格式化 README 表格',
      rawToken: '@helper',
      isInline: false,
    });
    expect(extractRoleMentionNames('@helper 检查 @src/index.ts 并交给 @fixer')).toEqual([
      'helper',
      'fixer',
    ]);

    const dir = await makeTempDir('orc-s135-helper-');
    const bridge = new FakeBridge(async () => ({ text: 'Helper chore done.' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);
    const domain = app.domains.getActive();

    // Default view & RoleService binding / resolve / reset
    const initial = app.roles.getRoleView('helper', domain);
    expect(initial.permissionPolicy).toBe('workspace');
    expect(initial.inherited).toBe(true);

    const bound = app.roles.setRoleBinding('helper', parseBindingSpec('native:openai@gpt-5-mini'), {
      domain,
      systemPromptOverride: 'Keep responses under 3 bullets.',
    });
    expect(bound.inherited).toBe(false);
    expect(bound.effectiveLabel).toBe('native:openai@gpt-5-mini');
    expect(bound.systemPromptOverride).toBe('Keep responses under 3 bullets.');

    const resolved = app.roles.resolveRoleExecution('helper', {
      domain,
      callerPermissionMode: 'auto',
    });
    expect(resolved.binding.model).toBe('gpt-5-mini');
    expect(resolved.effectivePermissionMode).toBe('auto');
    expect(resolved.effectiveReasoningEffort).toBe('low');
    expect(resolved.roleSystemPrompt).toContain('## Role: Helper');
    expect(resolved.roleSystemPrompt).toContain('Keep responses under 3 bullets.');

    // Delegations persist into role_delegations with workspace permission and low effort
    const delegated = await app.delegations.runSpecialist('helper', 'Clean up temp notes', {
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(delegated.delegation.roleId).toBe('helper');
    expect(delegated.delegation.status).toBe('completed');
    expect(bridge.calls[0]?.binding.permissionMode).toBe('auto');
    expect(bridge.calls[0]?.binding.model).toBe('gpt-5-mini');
    expect(bridge.calls[0]?.reasoningEffort).toBe('low');
    expect(app.delegations.listDelegations({ domainSlug: 'default' }).map((d) => d.roleId)).toContain(
      'helper',
    );

    const reset = app.roles.resetRole('helper', domain);
    expect(reset.inherited).toBe(true);
    expect(reset.systemPromptOverride).toBeUndefined();

    // CLI `orc role list` and `orc role set helper`
    const cliHome = await makeTempDir('orc-s135-cli-');
    const seedApp = createOrcApp({ orcHome: cliHome, bridge });
    seedProviders(seedApp);
    await seedApp.close();

    let stdout = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli1 = buildCli(() => createOrcApp({ orcHome: cliHome, bridge }));
      await cli1.parseAsync(['node', 'orc', 'role', 'list', '--json']);
      const listJson = JSON.parse(stdout) as { roles: Array<{ id: string; permissionPolicy: string }> };
      expect(listJson.roles).toHaveLength(10);
      expect(listJson.roles.find((r) => r.id === 'helper')?.permissionPolicy).toBe('workspace');

      stdout = '';
      const cli2 = buildCli(() => createOrcApp({ orcHome: cliHome, bridge }));
      await cli2.parseAsync([
        'node',
        'orc',
        'role',
        'set',
        'helper',
        'native:openai@gpt-5-mini',
        '--effort',
        'low',
        '-y',
        '--json',
      ]);
      const setJson = JSON.parse(stdout) as { id: string; effectiveLabel: string };
      expect(setJson.id).toBe('helper');
      expect(setJson.effectiveLabel).toBe('native:openai@gpt-5-mini · think:low');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('configures $quick preset, worktree opt-in persistence across reload, command parity, TUI autocomplete, and EN/ZH i18n', async () => {
    expect(WORK_SESSION_LAUNCH_PRESETS.some((p) => p.id === 'quick')).toBe(true);
    const launch = resolvePresetLaunchConfig('quick');
    expect(launch.policy).toEqual({
      style: 'sage',
      preset: 'quick',
      phaseGate: 'none',
      verificationMode: 'quick',
      noWorktree: true,
    });
    expect(inferDefaultComplexityForPreset(launch.policy.preset)).toBe('simple');
    expect(parsePresetLaunchArgs('--worktree 整理脚本 :: 只改 tools/')).toEqual({
      title: '整理脚本',
      goal: '整理脚本\n\n只改 tools/',
      prompt: '整理脚本\n\n只改 tools/',
      useWorktree: true,
    });
    expect(parsePresetLaunchArgs('--no-worktree 改一行文案')?.useWorktree).toBe(false);

    // Worktree auto-provision rules
    expect(shouldAutoProvisionWorktree(launch.policy, { defaultEnabled: true })).toBe(false);
    expect(
      shouldAutoProvisionWorktree(launch.policy, { defaultEnabled: true, explicitOverride: true }),
    ).toBe(true);

    // Explicit useWorktree: true clears noWorktree and survives DB reload
    const dir = await makeTempDir('orc-s135-wt-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProviders(app);

    const defaultQuick = app.workSessions.createWorkSession({
      title: '默认快办',
      goal: '默认不建 worktree',
      preset: 'quick',
      cwd: dir,
    });
    expect(defaultQuick.policy.noWorktree).toBe(true);
    expect(app.store.getWorkSessionById(defaultQuick.id)?.policy.noWorktree).toBe(true);

    const wtQuick = app.workSessions.createWorkSession({
      title: '隔离快办',
      goal: '显式开启 worktree',
      preset: 'quick',
      useWorktree: true,
      cwd: dir,
    });
    expect(wtQuick.policy.preset).toBe('quick');
    expect(wtQuick.policy.noWorktree).toBeUndefined();
    const reloaded = app.store.getWorkSessionById(wtQuick.id);
    expect(reloaded?.policy.preset).toBe('quick');
    expect(reloaded?.policy.noWorktree).toBeUndefined();

    // Command parity & TUI autocomplete for $quick and @helper
    const quickEntry = COMMAND_PARITY_TABLE.find((entry) => entry.name === 'quick');
    expect(quickEntry).toMatchObject({ name: 'quick', surface: 'tui_and_repl' });
    expect(isKnownDollarCommand('quick')).toBe(true);

    const ac = new OrcAutocompleteProvider({
      cwd: dir,
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['default'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: ['openai'],
    });
    const signal = new AbortController().signal;
    const dollarSug = await ac.getSuggestions(['$qu'], 0, 3, { signal });
    expect((dollarSug?.items ?? []).map((i) => i.value)).toContain('quick');
    const atSug = await ac.getSuggestions(['@he'], 0, 3, { signal });
    expect((atSug?.items ?? []).some((i) => i.value === 'helper' && i.label === '@helper')).toBe(
      true,
    );

    // EN/ZH i18n messages
    const enDesc = withLocale('en-US', () => t('task.preset.desc.quick'));
    const enRoute = withLocale('en-US', () => t('task.preset.route.quick'));
    const zhDesc = withLocale('zh-CN', () => t('task.preset.desc.quick'));
    const zhRoute = withLocale('zh-CN', () => t('task.preset.route.quick'));
    expect(enDesc.length).toBeGreaterThan(0);
    expect(enRoute.length).toBeGreaterThan(0);
    expect(zhDesc.length).toBeGreaterThan(0);
    expect(zhRoute.length).toBeGreaterThan(0);
    expect(enDesc).not.toBe(zhDesc);
    expect(enRoute).not.toBe(zhRoute);
  });

  it('runs $quick single-layer with @helper binding/effort/prompt isolation and keeps DangerGuard & permissionMode active', async () => {
    const dir = await makeTempDir('orc-s135-quick-run-');
    const captured: ExecuteAgentRequest[] = [];
    const bridge = new FakeBridge(async (req) => {
      captured.push(req);
      return { text: 'Quick chore finished directly.' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProviders(app);
    const domain = app.domains.getActive();

    app.roles.setRoleBinding(
      'orchestrator',
      { ...parseBindingSpec('native:openai@gpt-5'), reasoningEffort: 'high' },
      { domain },
    );
    app.roles.setRoleBinding(
      'helper',
      { ...parseBindingSpec('native:openai@gpt-5-mini'), reasoningEffort: 'low' },
      { domain, systemPromptOverride: 'HELPER_CUSTOM_DIRECTIVE_S135: keep output concise.' },
    );
    app.updateUiPreferences({ permissionMode: 'auto' });

    // Turn 1: Main passes reasoningEffort='xhigh', $quick must isolate to @helper binding & low effort
    const turn1 = await app.workSessionRunner.dispatchTurn({
      preset: 'quick',
      title: '修错别字',
      goal: '修正 README 错别字',
      input: '修正 README 错别字',
      cwd: dir,
      permissionMode: 'auto',
      reasoningEffort: 'xhigh',
    }).promise;
    expect(turn1.outcome).toBe('completed');

    // Turn 2: Follow-up turn stays on @helper binding & low effort
    const turn2 = await app.workSessionRunner.dispatchTurn({
      sessionRef: turn1.session.id,
      input: '再检查一下结尾标点',
      cwd: dir,
      permissionMode: 'auto',
      reasoningEffort: 'xhigh',
    }).promise;
    expect(turn2.outcome).toBe('completed');

    // Turn 3: dispatchResume also stays on @helper binding & low effort
    const resumed = await app.workSessionRunner.dispatchResume({
      sessionRef: turn1.session.id,
      userNote: '补完最后一行',
      permissionMode: 'auto',
      reasoningEffort: 'xhigh',
    }).handle.promise;
    expect(resumed.outcome).toBe('completed');

    expect(captured).toHaveLength(3);
    for (const req of captured) {
      expect(req.binding.model).toBe('gpt-5-mini');
      expect(req.reasoningEffort).toBe('low');
      expect(req.isOrchestrationOnly).toBeUndefined();
      expect(req.dangerGuard).toBe(true);
      expect(req.systemPrompt).toContain('HELPER_CUSTOM_DIRECTIVE_S135: keep output concise.');
      expect(req.systemPrompt).toContain('## Role: Helper');
      expect(req.systemPrompt).toContain('Work Session Preset: $quick');
      expect(req.systemPrompt).not.toContain('Orchestration-Only Discipline');
      expect(req.systemPrompt).not.toContain('Do NOT directly edit/write');
    }

    // Permission policy verification on captured $quick request:
    // direct edits allowed in auto, DangerGuard blocks force-push, readonly blocks edits, ask prompts
    const quickReq = captured[0]!;
    const signal = new AbortController().signal;

    const autoPerm = createPermissionPolicyHandler({
      mode: 'auto',
      dangerGuard: quickReq.dangerGuard,
      ...(quickReq.isWorkspaceReadOnly ? { isWorkspaceReadOnly: quickReq.isWorkspaceReadOnly } : {}),
      ...(quickReq.isOrchestrationOnly ? { isOrchestrationOnly: quickReq.isOrchestrationOnly } : {}),
      ...(quickReq.toolTierResolver ? { toolTierResolver: quickReq.toolTierResolver } : {}),
    });
    expect(
      (
        await autoPerm(
          { requestId: 'q_edit', toolName: 'edit_file', toolKind: 'edit', input: { path: 'a.ts' } },
          signal,
        )
      ).outcome,
    ).toBe('allow');
    expect(
      (
        await autoPerm(
          {
            requestId: 'q_cmd',
            toolName: 'run_command',
            toolKind: 'execute',
            input: { command: 'pnpm test' },
          },
          signal,
        )
      ).outcome,
    ).toBe('allow');
    const dangerDec = await autoPerm(
      {
        requestId: 'q_danger',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: 'git push --force origin main' },
      },
      signal,
    );
    expect(dangerDec.outcome).toBe('deny');
    expect(dangerDec.reason).toBe('dangerous_action_requires_confirmation');

    const roPerm = createPermissionPolicyHandler({
      mode: 'readonly',
      dangerGuard: quickReq.dangerGuard,
      ...(quickReq.isOrchestrationOnly ? { isOrchestrationOnly: quickReq.isOrchestrationOnly } : {}),
    });
    expect(
      (
        await roPerm(
          { requestId: 'q_ro_edit', toolName: 'edit_file', toolKind: 'edit', input: { path: 'a.ts' } },
          signal,
        )
      ).outcome,
    ).toBe('deny');

    let askPrompted = false;
    const askPerm = createPermissionPolicyHandler({
      mode: 'ask',
      dangerGuard: quickReq.dangerGuard,
      ...(quickReq.isOrchestrationOnly ? { isOrchestrationOnly: quickReq.isOrchestrationOnly } : {}),
      onAsk: async () => {
        askPrompted = true;
        return 'reject_once';
      },
    });
    expect(
      (
        await askPerm(
          { requestId: 'q_ask_edit', toolName: 'edit_file', toolKind: 'edit', input: { path: 'a.ts' } },
          signal,
        )
      ).outcome,
    ).toBe('deny');
    expect(askPrompted).toBe(true);
  });

  it('keeps work_session_orchestration_only strictly enforced for non-quick presets ($ship)', async () => {
    const dir = await makeTempDir('orc-s135-nonquick-');
    let shipReq: ExecuteAgentRequest | undefined;
    const bridge = new FakeBridge(async (req) => {
      shipReq = req;
      return { text: 'Ship turn orchestrated.' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProviders(app);

    const res = await app.workSessionRunner.dispatchTurn({
      preset: 'ship',
      title: '常规交付任务',
      goal: '修改核心模块',
      input: '修改核心模块',
      cwd: dir,
      permissionMode: 'auto',
    }).promise;
    expect(res.outcome).toBe('completed');
    expect(shipReq?.isOrchestrationOnly?.()).toBe(true);
    expect(shipReq?.systemPrompt).toContain('Orchestration-Only Discipline');

    const perm = createPermissionPolicyHandler({
      mode: 'auto',
      ...(shipReq?.isWorkspaceReadOnly ? { isWorkspaceReadOnly: shipReq.isWorkspaceReadOnly } : {}),
      ...(shipReq?.isOrchestrationOnly ? { isOrchestrationOnly: shipReq.isOrchestrationOnly } : {}),
      ...(shipReq?.toolTierResolver ? { toolTierResolver: shipReq.toolTierResolver } : {}),
    });
    const editDec = await perm(
      { requestId: 's_edit', toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/a.ts' } },
      new AbortController().signal,
    );
    expect(editDec.outcome).toBe('deny');
    expect(editDec.reason).toBe('work_session_orchestration_only');
  });

  it('supports session_dispatch(preset:"quick"), orch_delegate_role(roleId:"helper"), and task_set_tree(roleId:"helper")', async () => {
    const dir = await makeTempDir('orc-s135-plugins-');
    const bridge = new FakeBridge(async (req) => ({
      text: `Handled by ${req.binding.model ?? 'default'}`,
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProviders(app);
    const domain = app.domains.getActive();
    app.roles.setRoleBinding('helper', parseBindingSpec('native:openai@gpt-5-mini'), { domain });

    const signal = new AbortController().signal;

    // 1. Main plugin: session_dispatch({ preset: 'quick' })
    const mainBundle = app.plugins.resolve({
      mode: 'main',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: 'ses_main_s135',
      cwd: dir,
      permissionMode: 'auto',
    });
    const dispatchTool = mainBundle.tools.find((tool) => tool.name === 'session_dispatch')!;
    const dispatchRes = await dispatchTool.execute(
      { prompt: '帮我整理发布说明', preset: 'quick' },
      { runId: 'r_dispatch', sessionId: 'ses_main_s135', signal },
    );
    expect(dispatchRes.isError).toBe(false);
    const dispatchPayload = JSON.parse(dispatchRes.content) as {
      dispatched: boolean;
      code: string;
      policy: string;
    };
    expect(dispatchPayload.dispatched).toBe(true);
    expect(dispatchPayload.policy).toContain('$quick');
    const quickWs = app.workSessions.getWorkSession(dispatchPayload.code);
    expect(quickWs.policy.preset).toBe('quick');
    expect(quickWs.policy.noWorktree).toBe(true);
    // Wait for background quick dispatch to settle cleanly before closing app
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (app.workSessionRunner.getRunningCount() === 0) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });

    // 2. WorkSession plugins: task_set_tree(roleId:'helper') & orch_delegate_role(roleId:'helper')
    const shipWs = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: '插件联调',
      goal: '验证 helper 任务与委派',
      preset: 'ship',
      cwd: dir,
    });
    const wsBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: shipWs.transcriptSessionId,
      workSessionId: shipWs.id,
      sessionCode: shipWs.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    const wsTools = new Map(wsBundle.tools.map((tool) => [tool.name, tool]));
    const wsExecCtx = { runId: 'r_ws', sessionId: shipWs.transcriptSessionId, signal };

    const treeRes = await wsTools.get('task_set_tree')!.execute(
      {
        tasks: [
          {
            key: 'T1',
            title: '批量替换文案',
            objective: '把旧标题替换为新标题',
            roleId: 'helper',
          },
        ],
      },
      wsExecCtx,
    );
    expect(treeRes.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', shipWs.id, 'T1')?.roleId).toBe('helper');

    const delegateRes = await wsTools.get('orch_delegate_role')!.execute(
      { roleId: 'helper', prompt: '生成一行 changelog 条目' },
      wsExecCtx,
    );
    expect(delegateRes.isError).toBe(false);
    expect(delegateRes.content).toContain('gpt-5-mini');
  });
});
