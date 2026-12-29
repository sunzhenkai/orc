import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AcpAgentEntry } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import { upgradeAcpAgentEntry } from '../src/adapters/acp/acp-compat.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { createPermissionPolicyHandler } from '../src/domain/permission-policy.js';
import { classifyReadOnlyShellCommand } from '../src/domain/readonly-shell.js';
import { parseBindingSpec } from '../src/domain/types.js';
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
    apiKey: 'test-key-s140',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

describe('S-140: @helper orchestration, safeReadonlyScripts, and Go env passthrough', () => {
  it('P0-2: keeps inherited helper clean of [ask], preserves low default effort, accepts roleId=helper across task tools, and guides multi-repo two-phase delivery', async () => {
    const dir = await makeTempDir('orc-s140-helper-');
    const bridge = new FakeBridge(async () => ({ text: 'Helper worker completed.' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedProviders(app);
    const domain = app.domains.getActive();

    // 1. Inherited helper view hides [ask] and ignores high callerReasoningEffort
    const inheritedView = app.roles.getRoleView('helper', domain);
    expect(inheritedView.inherited).toBe(true);
    expect(inheritedView.effectiveLabel).toContain('(inherited)');
    expect(inheritedView.effectiveLabel).not.toContain('[ask]');

    const inheritedResolved = app.roles.resolveRoleExecution('helper', {
      domain,
      callerPermissionMode: 'auto',
      callerReasoningEffort: 'xhigh',
    });
    expect(inheritedResolved.inherited).toBe(true);
    expect(inheritedResolved.effectiveReasoningEffort).toBe('low');

    // Explicit bound reasoningEffort still takes precedence over default low
    const bound = app.roles.setRoleBinding(
      'helper',
      {
        ...parseBindingSpec('native:openai@gpt-5-mini'),
        reasoningEffort: 'medium',
      },
      { domain },
    );
    expect(bound.inherited).toBe(false);

    const boundResolved = app.roles.resolveRoleExecution('helper', {
      domain,
      callerPermissionMode: 'auto',
      callerReasoningEffort: 'xhigh',
    });
    expect(boundResolved.inherited).toBe(false);
    expect(boundResolved.effectiveReasoningEffort).toBe('medium');

    // Reset back to inherited for task orchestration test
    app.roles.resetRole('helper', domain);

    // 2. WorkSession system prompt & all task_* tools accepting roleId: 'helper'
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: 'S-140 helper orchestration',
      goal: 'Verify helper routing and async wave dispatch',
      preset: 'ship',
      cwd: dir,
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

    const sysPrompt = wsBundle.systemPrompt ?? '';
    expect(sysPrompt).toContain('helper');
    expect(sysPrompt).toContain('@helper');
    expect(sysPrompt).toContain('task_dispatch');
    expect(sysPrompt).toContain('task_wait');
    expect(sysPrompt).toContain('Multi-repo two-phase parallel delivery');
    expect(sysPrompt).toContain('Phase 1');
    expect(sysPrompt).toContain('Phase 2');

    const wsTools = new Map(wsBundle.tools.map((tool) => [tool.name, tool]));
    const signal = new AbortController().signal;
    const wsExecCtx = { runId: 'r_ws_s140', sessionId: ws.transcriptSessionId, signal };

    const setTreeRes = await wsTools.get('task_set_tree')!.execute(
      {
        tasks: [
          {
            key: 'T1',
            title: 'Run mechanical sync',
            objective: 'Execute initial helper task',
            roleId: 'helper',
          },
        ],
      },
      wsExecCtx,
    );
    expect(setTreeRes.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T1')?.roleId).toBe('helper');

    const insertRes = await wsTools.get('task_insert')!.execute(
      {
        key: 'T2',
        title: 'Run follow-up scan',
        afterTaskKeys: ['T1'],
        roleId: 'helper',
      },
      wsExecCtx,
    );
    expect(insertRes.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T2')?.roleId).toBe('helper');

    const upsertRes = await wsTools.get('task_upsert')!.execute(
      {
        key: 'T3',
        title: 'Update release checklist',
        roleId: 'helper',
      },
      wsExecCtx,
    );
    expect(upsertRes.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T3')?.roleId).toBe('helper');

    const splitRes = await wsTools.get('task_split')!.execute(
      {
        taskRef: 'T2',
        subTasks: [
          { key: 'T2A', title: 'Scan repo A', roleId: 'helper' },
          { key: 'T2B', title: 'Scan repo B', roleId: 'helper' },
        ],
      },
      wsExecCtx,
    );
    expect(splitRes.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T2A')?.roleId).toBe('helper');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'T2B')?.roleId).toBe('helper');

    const replanRes = await wsTools.get('task_replan')!.execute(
      {
        tasks: [
          {
            key: 'R1',
            title: 'Batch push and open PR',
            objective: 'Execute replanned helper delivery',
            roleId: 'helper',
          },
        ],
      },
      wsExecCtx,
    );
    expect(replanRes.isError).toBe(false);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'R1')?.roleId).toBe('helper');

    const retryRes = await wsTools.get('task_retry')!.execute(
      {
        taskRef: 'R1',
        roleId: 'helper',
        note: 'Retry with helper role',
      },
      wsExecCtx,
    );
    expect(retryRes.isError).toBe(false);
    const retried = JSON.parse(retryRes.content) as { roleId?: string; status?: string };
    expect(retried.roleId).toBe('helper');
    expect(retried.status).toBe('done');
  });

  it('P1-5: enforces safeReadonlyScripts in classifier + orchestration-only permission policy and persists via orc_update_config/orc_get_config', async () => {
    const dir = await makeTempDir('orc-s140-scripts-');
    const scriptsDir = path.join(dir, 'scripts');
    await fs.mkdir(scriptsDir, { recursive: true });
    await fs.writeFile(path.join(scriptsDir, 'probe.sh'), '#!/bin/sh\necho ok\n', 'utf8');
    await fs.writeFile(path.join(scriptsDir, 'probe.py'), 'print("ok")\n', 'utf8');
    await fs.writeFile(path.join(scriptsDir, 'other.sh'), '#!/bin/sh\necho nope\n', 'utf8');

    const safeReadonlyScripts = ['./scripts/probe.sh', './scripts/probe.py'];
    const roOpts = { cwd: dir, safeReadonlyScripts };

    const allowedCommands = [
      'git -C /abs/repo worktree list',
      './scripts/probe.sh --status',
      'bash ./scripts/probe.sh --status',
      'python3 ./scripts/probe.py --check',
    ];
    const deniedCommands = [
      './scripts/other.sh',
      'bash ./scripts/other.sh',
      './scripts/../scripts/probe.sh',
      'bash ../scripts/probe.sh',
      'bash -c "./scripts/probe.sh"',
      'python3 -c "print(1)"',
      './scripts/probe.sh > out.txt',
      'bash ./scripts/probe.sh >> out.txt',
    ];

    for (const cmd of allowedCommands) {
      expect(classifyReadOnlyShellCommand(cmd, roOpts).allowed, cmd).toBe(true);
    }
    for (const cmd of deniedCommands) {
      expect(classifyReadOnlyShellCommand(cmd, roOpts).allowed, cmd).toBe(false);
    }

    const perm = createPermissionPolicyHandler({
      mode: 'auto',
      isWorkspaceReadOnly: () => true,
      cwd: dir,
      safeReadonlyScripts,
    });
    const signal = new AbortController().signal;

    for (const [idx, cmd] of allowedCommands.entries()) {
      const dec = await perm(
        {
          requestId: `allow_${idx}`,
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: cmd },
        },
        signal,
      );
      expect(dec.outcome, cmd).toBe('allow');
    }

    for (const [idx, cmd] of deniedCommands.entries()) {
      const dec = await perm(
        {
          requestId: `deny_${idx}`,
          toolName: 'run_command',
          toolKind: 'execute',
          input: { command: cmd },
        },
        signal,
      );
      expect(dec.outcome, cmd).toBe('deny');
      expect(dec.reason, cmd).toBe('workspace_readonly_phase_gate');
    }

    // Also verify Layer 1 mainReadonlyGuard enforces safeReadonlyScripts
    const offloadTriggers: string[] = [];
    const mainPerm = createPermissionPolicyHandler({
      mode: 'auto',
      agentMode: 'main',
      cwd: dir,
      safeReadonlyScripts,
      mainReadonlyGuard: {
        onWriteAttempt: (_req, reason) => {
          offloadTriggers.push(reason);
        },
      },
    });
    const mainAllow = await mainPerm(
      {
        requestId: 'main_allow_0',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: './scripts/probe.sh --status' },
      },
      signal,
    );
    expect(mainAllow.outcome).toBe('allow');
    expect(mainAllow.reason).toBe('main_readonly_shell_allowed');

    const mainDeny = await mainPerm(
      {
        requestId: 'main_deny_0',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: './scripts/other.sh' },
      },
      signal,
    );
    expect(mainDeny.outcome).toBe('deny');
    expect(mainDeny.reason).toBe('main_session_offload_triggered');
    expect(offloadTriggers).toHaveLength(1);

    // Verify orc_update_config / orc_get_config persistence for preferences.safeReadonlyScripts
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    openApps.push(app);
    seedProviders(app);
    const domain = app.domains.getActive();
    const mainBundle = app.plugins.resolve({
      mode: 'main',
      domainId: domain.id,
      domainSlug: domain.slug,
      sessionId: 'ses_main_s140',
      cwd: dir,
      permissionMode: 'auto',
    });
    const mainTools = new Map(mainBundle.tools.map((tool) => [tool.name, tool]));
    const mainExecCtx = { runId: 'r_cfg_s140', sessionId: 'ses_main_s140', signal };

    const updateRes = await mainTools.get('orc_update_config')!.execute(
      {
        preferences: {
          safeReadonlyScripts: ['./scripts/probe.sh', ' ./scripts/probe.py ', './scripts/probe.sh'],
        },
      },
      mainExecCtx,
    );
    expect(updateRes.isError).toBe(false);

    const getRes = await mainTools.get('orc_get_config')!.execute(
      { section: 'preferences' },
      mainExecCtx,
    );
    expect(getRes.isError).toBe(false);
    const snapshot = JSON.parse(getRes.content) as {
      preferences?: { safeReadonlyScripts?: string[] };
    };
    expect(snapshot.preferences?.safeReadonlyScripts).toEqual([
      './scripts/probe.sh',
      './scripts/probe.py',
    ]);
  });

  it('P2: upgradeAcpAgentEntry includes GOTMPDIR and GOCACHE in envPassthrough', () => {
    const baseEntry: AcpAgentEntry = {
      id: 'codex',
      name: 'Codex CLI',
      enabled: true,
      command: 'npx',
      args: ['-y', '@agentclientprotocol/codex-acp@latest'],
      envPassthrough: ['PATH', 'HOME', 'LANG'],
      cwdPolicy: 'workspace',
      initTimeoutMs: 30_000,
      promptTimeoutMs: 0,
      idleTimeoutMs: 120_000,
      idleTimeoutAction: 'warn',
      permission: {
        mode: 'ask',
        allowRead: true,
        allowSearch: true,
        allowFetch: false,
        allowWrite: false,
        allowExecute: false,
      },
    };

    const upgraded = upgradeAcpAgentEntry(baseEntry);
    expect(upgraded.changed).toBe(true);
    expect(upgraded.entry.envPassthrough).toContain('GOTMPDIR');
    expect(upgraded.entry.envPassthrough).toContain('GOCACHE');
  });
});
