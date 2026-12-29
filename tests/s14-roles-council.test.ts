import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { extractRoleMentionNames, parseRoleInvocation } from '../src/domain/role-mentions.js';
import { ROLE_IDS } from '../src/domain/roles.js';
import { parseBindingSpec } from '../src/domain/types.js';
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
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function seedProvidersAndAcp(app: ReturnType<typeof createOrcApp>) {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
  });
  app.agents.addProvider({
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4',
    models: ['claude-sonnet-4', 'claude-opus-4'],
  });
  app.agents.updateHarnixSettings({
    defaultKind: 'native',
    native: { providerInstanceId: 'openai', model: 'gpt-5' },
    acp: {
      defaults: { readonlyOnly: false },
      maxConcurrentSessions: 2,
      agents: {
        opencode: {
          id: 'opencode',
          name: 'OpenCode',
          command: 'opencode',
          args: ['acp'],
          enabled: true,
          envPassthrough: [],
          initTimeoutMs: 5000,
          idleTimeoutMs: 5000,
          permission: { allowRead: true, allowWrite: true, allowExecute: true, readonlyOnly: false },
        },
        codex: {
          id: 'codex',
          name: 'Codex',
          command: 'codex-acp',
          args: [],
          enabled: true,
          envPassthrough: [],
          initTimeoutMs: 5000,
          idleTimeoutMs: 5000,
          permission: { allowRead: true, allowWrite: true, allowExecute: true, readonlyOnly: false },
        },
      },
    },
  });
}

describe('Slice 1–2: Six-Role Pantheon, SQLite v3 migration, RoleService & Council consensus', () => {
  it('parses leading @role invocations only and ignores mid-sentence, quoted, multiline, code or @path mentions', () => {
    expect(parseRoleInvocation('@explorer find all sqlite migrations')).toEqual({
      roleId: 'explorer',
      prompt: 'find all sqlite migrations',
      rawToken: '@explorer',
      isInline: false,
    });

    expect(parseRoleInvocation('@council:fast should we use SQLite or Postgres?')).toEqual({
      roleId: 'council',
      preset: 'fast',
      prompt: 'should we use SQLite or Postgres?',
      rawToken: '@council:fast',
      isInline: false,
    });

    for (const input of [
      '@council',
      '  @council 评估一下方案',
      '@council\n评估一下方案',
      '@explorer\nfind exports',
    ]) {
      const inv = parseRoleInvocation(input);
      expect(inv, input).not.toBeNull();
      expect(inv!.isInline).toBe(false);
      if (input.startsWith('@explorer')) expect(inv!.roleId).toBe('explorer');
      else expect(inv!.roleId).toBe('council');
    }

    // Mid-sentence @council (and other roles) should NOT trigger
    for (const input of [
      '请用 @council 评估一下方案 A 和方案 B',
      'orc 的 @council 是干嘛的？',
      'we should let @explorer handle search later',
      'let @oracle review and @reviewer check, @designer polish, @fixer patch, @orchestrator split',
      'orc 的 \'@council (Council · 多模型共识) inherit\' 这个是干嘛的?',
      '"@council 评估方案"',
      '“@council 评估方案”',
      '‘@council:fast 评估方案’',
      '之前对话：\n用户: 你好\n助手: 可以用 @council 试试\n用户: @council:default 再来一次',
      '@explorer:fast should fail because non-council preset is unsupported',
      'mentioning `@council` in backticks',
      '```txt\n@council test\n```',
      '@src/app/orc-app.ts explain this',
      '见 @src/council.ts 里的 @council',
    ]) {
      expect(parseRoleInvocation(input), input).toBeNull();
    }

    expect(extractRoleMentionNames('@oracle review @src/app/orc-app.ts with @council')).toEqual([
      'oracle',
      'council',
    ]);
  });

  it('excludes @role mentions from @path file attachment while keeping real @file mentions working', async () => {
    const dir = await makeTempDir('orc-at-coexist-');
    await fs.writeFile(path.join(dir, 'council'), 'trap file named council', 'utf8');
    await fs.writeFile(path.join(dir, 'notes.md'), 'real attachment content', 'utf8');

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const res = await app.workspace.resolveAtReferences(
        dir,
        '@council:default review @notes.md and @oracle advice',
      );
      expect(res.references.map((r) => r.relPath)).toEqual(['notes.md']);
      expect(res.augmentedInput).toContain('real attachment content');
      expect(res.augmentedInput).not.toContain('trap file named council');
      expect(res.warnings).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('persists all 6 role bindings and council master/presets/seats across restarts and migrates v2 DB to v3', async () => {
    const dir = await makeTempDir('orc-roles-v3-');
    const dbPath = path.join(dir, 'orc.db');

    // First create a DB and check v3 tables exist cleanly
    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvidersAndAcp(app1);
      const initial = app1.roles.listRoles(app1.domains.getActive());
      expect(initial.map((r) => r.id)).toEqual([...ROLE_IDS]);
      expect(initial.every((r) => r.inherited)).toBe(true);

      app1.roles.setRoleBinding('orchestrator', parseBindingSpec('native:anthropic@claude-opus-4'));
      app1.roles.setRoleBinding('explorer', parseBindingSpec('native:openai@gpt-5-mini'));
      app1.roles.setRoleBinding('oracle', parseBindingSpec('acp:codex@o3'));
      app1.roles.setRoleBinding('designer', parseBindingSpec('acp:opencode@claude-sonnet-4'));
      app1.roles.setRoleBinding('fixer', parseBindingSpec('native:openai@gpt-5'));
      app1.roles.setCouncilMaster(parseBindingSpec('native:anthropic@claude-opus-4'));
      app1.roles.setCouncilSeat('alpha', parseBindingSpec('native:openai@gpt-5'), {
        focus: 'pragmatism',
      });
      app1.roles.setCouncilSeat('beta', parseBindingSpec('acp:opencode@claude-sonnet-4'), {
        focus: 'architecture',
      });
      app1.roles.useCouncilPreset('fast', undefined, { create: true });
      app1.roles.setCouncilSeat('quick', parseBindingSpec('native:openai@gpt-5-mini'));
      app1.roles.useCouncilPreset('default');
    } finally {
      await app1.close();
    }

    // Reopen and verify full persistence + schema version 3
    const rawDb = new DatabaseSync(dbPath);
    const versions = rawDb
      .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
      .all() as Array<{ version: number }>;
    expect(versions.map((v) => v.version)).toContain(3);
    rawDb.close();

    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const domain = app2.domains.getActive();
      const views = app2.roles.listRoles(domain);
      const byId = new Map(views.map((v) => [v.id, v]));
      expect(byId.get('orchestrator')?.effectiveLabel).toBe('native:anthropic@claude-opus-4');
      expect(byId.get('explorer')?.effectiveLabel).toBe('native:openai@gpt-5-mini');
      expect(byId.get('oracle')?.effectiveLabel).toBe('acp:codex@o3');
      expect(byId.get('designer')?.effectiveLabel).toBe('acp:opencode@claude-sonnet-4');
      expect(byId.get('fixer')?.effectiveLabel).toBe('native:openai@gpt-5');
      expect(byId.get('council')?.council?.seats.map((s) => s.name)).toEqual(['alpha', 'beta']);
      expect(byId.get('council')?.council?.effectiveMasterLabel).toBe('native:anthropic@claude-opus-4');
      expect(byId.get('council')?.council?.presetNames).toEqual(['default', 'fast']);

      // WorkSession turns inherit orchestrator role binding automatically
      const ws = app2.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Role Check',
        goal: 'Verify orchestrator role binding inheritance',
        style: 'orchestrator',
      });
      const res = await app2.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        input: 'status check',
        agentMode: 'work_session',
      });
      expect(res.agentRef).toBe('native:anthropic');
      expect(res.model).toBe('claude-opus-4');
    } finally {
      await app2.close();
    }
  });

  it('enforces hard readonly cap on explorer/oracle/council even under perm=auto while allowing designer/fixer workspace writes', async () => {
    const dir = await makeTempDir('orc-role-perms-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      app.roles.setRoleBinding('explorer', parseBindingSpec('native:openai@gpt-5-mini'));
      app.roles.setRoleBinding('oracle', parseBindingSpec('acp:codex@o3'));
      app.roles.setRoleBinding('fixer', parseBindingSpec('native:openai@gpt-5'));
      app.roles.setRoleBinding('designer', parseBindingSpec('acp:opencode@claude-sonnet-4'));

      await app.delegations.runSpecialist('explorer', 'map src/', {
        cwd: dir,
        permissionMode: 'auto',
      });
      await app.delegations.runSpecialist('oracle', 'review architecture', {
        cwd: dir,
        permissionMode: 'auto',
      });
      await app.delegations.runSpecialist('fixer', 'fix null check', {
        cwd: dir,
        permissionMode: 'auto',
      });
      await app.delegations.runSpecialist('designer', 'polish TUI card', {
        cwd: dir,
        permissionMode: 'ask',
      });

      expect(bridge.calls[0]?.binding.permissionMode).toBe('readonly');
      expect(bridge.calls[0]?.systemPrompt).toContain('Explorer');
      expect(bridge.calls[1]?.binding.permissionMode).toBe('readonly');
      expect(bridge.calls[1]?.systemPrompt).toContain('Oracle');
      // ACP ephemeral session cleaned up in finally
      expect(bridge.closedSessions.some((s) => s.includes('role_oracle_'))).toBe(true);
      expect(bridge.calls[2]?.binding.permissionMode).toBe('auto');
      expect(bridge.calls[3]?.binding.permissionMode).toBe('ask');
    } finally {
      await app.close();
    }
  });

  it('runs @council seats in parallel with ACP semaphore + closeSession cleanup, synthesizes via master, and survives partial seat & master failures', async () => {
    const dir = await makeTempDir('orc-council-run-');
    let concurrentOnOpenCode = 0;
    let peakOnOpenCode = 0;

    const bridge = new FakeBridge(async (req) => {
      if (req.binding.harnessKind === 'acp' && req.binding.acpAgentId === 'opencode') {
        concurrentOnOpenCode += 1;
        peakOnOpenCode = Math.max(peakOnOpenCode, concurrentOnOpenCode);
        await new Promise((r) => setTimeout(r, 25));
        concurrentOnOpenCode -= 1;
      }
      if (req.sessionId.includes('_seat1_beta')) {
        throw new Error('simulated upstream 503');
      }
      if (req.sessionId.endsWith('_master')) {
        return {
          text: `SYNTHESIZED VERDICT from prompt len=${req.input.length}\nContains alpha & gamma.`,
        };
      }
      return { text: `Seat answer from ${req.binding.model ?? req.binding.acpAgentId}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      // 0 seats error gives actionable config instructions
      await expect(app.delegations.runCouncil('test zero seats', { cwd: dir })).rejects.toThrow(
        '$role council add',
      );

      // 3 seats on same ACP agent (maxConcurrentSessions = 2) -> peak must be <= 2!
      app.roles.setCouncilSeat('alpha', parseBindingSpec('acp:opencode@m1'));
      app.roles.setCouncilSeat('beta', parseBindingSpec('acp:opencode@m2'));
      app.roles.setCouncilSeat('gamma', parseBindingSpec('acp:opencode@m3'));
      app.roles.setCouncilMaster(parseBindingSpec('native:anthropic@claude-opus-4'));

      const session = app.chat.createMainSession({ domainSlug: 'personal', cwd: dir });
      const res = await app.delegations.runCouncil('SQLite vs Postgres?', {
        cwd: dir,
        parentSessionId: session.id,
        persistToSessionId: session.id,
      });

      expect(peakOnOpenCode).toBeLessThanOrEqual(2);
      expect(res.payload.masterStatus).toBe('completed');
      expect(res.payload.seats.map((s) => [s.name, s.status])).toEqual([
        ['alpha', 'completed'],
        ['beta', 'failed'],
        ['gamma', 'completed'],
      ]);
      expect(res.content).toContain('SYNTHESIZED VERDICT');
      expect(res.warnings.some((w) => w.includes('partial failure'))).toBe(true);
      // All 3 ACP seat sessions were closed in finally
      expect(bridge.closedSessions.filter((s) => s.includes('council_')).length).toBe(3);

      // Master input received both succeeded seats and failure note for beta
      const masterCall = bridge.calls.find((c) => c.sessionId.endsWith('_master'));
      expect(masterCall?.input).toContain('Councillor [alpha]');
      expect(masterCall?.input).toContain('Councillor [gamma]');
      expect(masterCall?.input).toContain('simulated upstream 503');
      expect(masterCall?.binding.permissionMode).toBe('readonly');

      // Exchange persisted to active session for follow-up continuity
      const msgs = app.chat.listMessages(session.id);
      expect(msgs.length).toBe(2);
      expect(msgs[1]?.content).toContain('Council:default');

      // Master failure degrades gracefully to raw councillor outputs instead of losing work
      bridge.setHandler(async (req) => {
        if (req.sessionId.endsWith('_master')) {
          throw new Error('master quota exceeded');
        }
        return { text: `Independent take from ${req.binding.model}` };
      });
      const fallback = await app.delegations.runCouncil('Fallback test', { cwd: dir });
      expect(fallback.payload.masterStatus).toBe('fallback_raw');
      expect(fallback.content).toContain('Independent take from m1');
      expect(fallback.content).toContain('master quota exceeded');
    } finally {
      await app.close();
    }
  });

  it('supports background specialist/council dispatch, waitDelegations, and stale recovery on restart', async () => {
    const dir = await makeTempDir('orc-bg-dlg-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge(async (req) => {
      await new Promise((r) => setTimeout(r, 20));
      return { text: `BG output for ${req.input}` };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      app.roles.setRoleBinding('explorer', parseBindingSpec('native:openai@gpt-5-mini'));
      app.roles.setRoleBinding('oracle', parseBindingSpec('native:anthropic@claude-sonnet-4'));

      const d1 = app.delegations.dispatchBackground('explorer', 'scan routes', { cwd: dir });
      const d2 = app.delegations.dispatchBackground('oracle', 'audit auth', { cwd: dir });
      expect(d1.status).toBe('running');
      expect(d2.status).toBe('running');

      const finished = await app.delegations.waitDelegations([d1.id, d2.id]);
      expect(finished.map((f) => f.status)).toEqual(['completed', 'completed']);
      expect(finished[0]?.resultContent).toContain('BG output for scan routes');
      expect(finished[1]?.resultContent).toContain('BG output for audit auth');

      // Simulate crashed process leaving a stale running row
      app.store.createRoleDelegation({
        domainId: app.domains.getActive().id,
        roleId: 'explorer',
        mode: 'background',
        prompt: 'stale job',
        bindingLabel: 'native:openai@gpt-5-mini',
        status: 'running',
      });
    } finally {
      await app.close();
    }

    // Next process recovers stale row as cancelled automatically
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      const list = app2.delegations.listDelegations({ domainSlug: 'personal' });
      const stale = list.find((d) => d.prompt === 'stale job');
      expect(stale?.status).toBe('cancelled');
    } finally {
      await app2.close();
    }
  });
});
