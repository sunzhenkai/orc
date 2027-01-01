import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { isReadOnlyOrcPluginInvocation } from '../src/domain/orc-command.js';
import { PROMPT_OVERRIDES_SETTING_KEY } from '../src/domain/prompt-overrides.js';
import {
  sanitizeDomainForSync,
  sanitizeSettingForSync,
  SYNCABLE_SETTING_KEYS,
  SyncPayloadSecurityError,
} from '../src/domain/sync.js';
import { createOrcControlPlugin } from '../src/plugins/orc-control-plugin.js';
import type { AgentPluginContext } from '../src/plugins/types.js';
import { createOrcSyncServer, type OrcSyncServerHandle } from '../src/server/sync-server.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const liveServers: OrcSyncServerHandle[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(bootstrapToken = 'prompt-sync-bootstrap-token'): Promise<{
  readonly server: OrcSyncServerHandle;
  readonly dbPath: string;
}> {
  const dir = await makeTempDir('orc-prompt-sync-srv-');
  const dbPath = path.join(dir, 'orc-sync.db');
  const server = await createOrcSyncServer({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    bootstrapToken,
  });
  liveServers.push(server);
  return { server, dbPath };
}

afterEach(async () => {
  while (liveServers.length > 0) {
    const srv = liveServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function runCliCapture(orcHome: string, argv: string[]): Promise<string> {
  const prevHome = process.env['ORC_HOME'];
  process.env['ORC_HOME'] = orcHome;
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cli = buildCli(() => createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} }));
    cli.exitOverride();
    await cli.parseAsync(['node', 'orc', '-y', ...argv]);
    return chunks.join('');
  } finally {
    process.stdout.write = origWrite;
    if (prevHome === undefined) {
      delete process.env['ORC_HOME'];
    } else {
      process.env['ORC_HOME'] = prevHome;
    }
  }
}

async function runCliJson(orcHome: string, argv: string[]): Promise<Record<string, unknown>> {
  const out = await runCliCapture(orcHome, argv);
  return JSON.parse(out) as Record<string, unknown>;
}

function makePluginContext(overrides: Partial<AgentPluginContext> = {}): AgentPluginContext {
  return {
    cwd: process.cwd(),
    domainSlug: 'default',
    mode: 'main',
    permissionMode: 'auto',
    ...overrides,
  };
}

describe('S-236 T4 · CLI orc prompt & domain summary', () => {
  it('supports global and --domain (slug/id/name) prompt set/get/list/unset and --effective view', async () => {
    const orcHome = await makeTempDir('orc-prompt-cli-');
    const promptFile = path.join(orcHome, 'council-master.txt');
    await fs.writeFile(promptFile, 'Synthesize dissent explicitly before verdict.\n', 'utf8');

    // Create a custom domain to test slug / id / name resolution
    const createdDomain = await runCliJson(orcHome, [
      'domain',
      'create',
      'acme-work',
      '--name',
      'Acme Engineering',
      '--json',
    ]);
    const domainId = String(createdDomain['id']);

    // 1. Set global overrides via --content and --file
    const setGlobalPlan = await runCliJson(orcHome, [
      'prompt',
      'set',
      'plan',
      '--global',
      '--content',
      'Always include rollback steps.',
      '--mode',
      'append',
      '--json',
    ]);
    expect(setGlobalPlan['ok']).toBe(true);
    expect(setGlobalPlan['scope']).toBe('global');
    expect(setGlobalPlan['target']).toBe('plan');

    const setGlobalMaster = await runCliJson(orcHome, [
      'prompt',
      'set',
      'council:master',
      '--global',
      '--file',
      promptFile,
      '--mode',
      'prepend',
      '--json',
    ]);
    expect(setGlobalMaster['ok']).toBe(true);
    expect((setGlobalMaster['override'] as Record<string, unknown>)['mode']).toBe('prepend');
    expect((setGlobalMaster['override'] as Record<string, unknown>)['content']).toBe(
      'Synthesize dissent explicitly before verdict.',
    );

    // 2. List & get global overrides
    const globalList = await runCliJson(orcHome, ['prompt', 'list', '--json']);
    expect(globalList['scope']).toBe('global');
    expect(globalList['count']).toBe(2);

    const globalPlan = await runCliJson(orcHome, ['prompt', 'get', 'plan', '--json']);
    expect(globalPlan['found']).toBe(true);
    expect((globalPlan['entry'] as Record<string, unknown>)['content']).toBe(
      'Always include rollback steps.',
    );

    // 3. Set domain overrides resolving by slug, id, and name
    const setBySlug = await runCliJson(orcHome, [
      'prompt',
      'set',
      'plan',
      '--domain',
      'acme-work',
      '--content',
      'Check canary rollout gates.',
      '--mode',
      'append',
      '--json',
    ]);
    expect(setBySlug['scope']).toBe('domain:acme-work');
    expect(setBySlug['domainSlug']).toBe('acme-work');

    const setById = await runCliJson(orcHome, [
      'prompt',
      'set',
      'role:fixer',
      '--domain',
      domainId,
      '--content',
      'Keep diffs minimal and run targeted vitest.',
      '--mode',
      'replace',
      '--json',
    ]);
    expect(setById['domainSlug']).toBe('acme-work');

    // Resolve by display name for --effective get & list
    const effectivePlan = await runCliJson(orcHome, [
      'prompt',
      'get',
      'plan',
      '--domain',
      'Acme Engineering',
      '--effective',
      '--json',
    ]);
    expect(effectivePlan['found']).toBe(true);
    const effectiveEntry = effectivePlan['entry'] as Record<string, unknown>;
    expect(effectiveEntry['source']).toBe('global+domain');
    expect(String(effectiveEntry['content'])).toContain('Always include rollback steps.');
    expect(String(effectiveEntry['content'])).toContain('Check canary rollout gates.');

    const effectiveList = await runCliJson(orcHome, [
      'prompt',
      'list',
      '--domain',
      'acme-work',
      '--effective',
      '--json',
    ]);
    expect(effectiveList['count']).toBe(3);

    // 4. Domain list & domain show surface prompt override summary
    const domainListText = await runCliCapture(orcHome, ['domain', 'list']);
    expect(domainListText).toContain('prompts=2');

    const domainShowText = await runCliCapture(orcHome, ['domain', 'show', 'acme-work']);
    expect(domainShowText).toContain('prompts=2');
    expect(domainShowText).toContain('Prompt Overrides: 2');
    expect(domainShowText).toContain('role:fixer[replace]');
    expect(domainShowText).toContain('plan[append]');

    // 5. Unset domain and global overrides
    const unsetDomain = await runCliJson(orcHome, [
      'prompt',
      'unset',
      'role:fixer',
      '--domain',
      'acme-work',
      '--json',
    ]);
    expect(unsetDomain['removed']).toBe(true);

    const unsetGlobal = await runCliJson(orcHome, ['prompt', 'unset', 'plan', '--global', '--json']);
    expect(unsetGlobal['removed']).toBe(true);

    const afterUnset = await runCliJson(orcHome, ['prompt', 'get', 'plan', '--json']);
    expect(afterUnset['found']).toBe(false);
  });

  it('validates invalid prompt target and conflicting/missing content flags clearly', async () => {
    const orcHome = await makeTempDir('orc-prompt-cli-err-');
    await expect(runCliCapture(orcHome, ['prompt', 'get', 'unknown:foo'])).rejects.toThrow(
      /Invalid prompt target 'unknown:foo'.*scenario:.*role:.*council:seat.*council:master.*plan/u,
    );
    await expect(runCliCapture(orcHome, ['prompt', 'set', 'plan'])).rejects.toThrow(
      /Provide prompt content via '--content <text>' or '--file <path>'/u,
    );
    await expect(
      runCliCapture(orcHome, [
        'prompt',
        'set',
        'plan',
        '--content',
        'a',
        '--file',
        '/tmp/nonexistent.txt',
      ]),
    ).rejects.toThrow(/not both/u);
  });
});

describe('S-236 T4 · MCP orc_control prompt actions & permissions', () => {
  it('supports prompt_list, prompt_get, prompt_set, prompt_unset and respects Layer 1 / Layer 2 & readonly gates', async () => {
    const orcHome = await makeTempDir('orc-prompt-mcp-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} });
    try {
      const workDomain = app.domains.create({ slug: 'work', name: 'Work Domain' });
      const plugin = createOrcControlPlugin(app);

      // Readonly classification helper
      expect(isReadOnlyOrcPluginInvocation('orc_prompt', { action: 'prompt_list' })).toBe(true);
      expect(isReadOnlyOrcPluginInvocation('orc_prompt', { action: 'prompt_get' })).toBe(true);
      expect(isReadOnlyOrcPluginInvocation('orc_prompt', { action: 'prompt_set' })).toBe(false);
      expect(isReadOnlyOrcPluginInvocation('orc_prompt', { action: 'prompt_unset' })).toBe(false);

      // Main (Layer 1) tools
      let stateChangedCount = 0;
      const mainTools = plugin.createTools(
        makePluginContext({
          mode: 'main',
          permissionMode: 'auto',
          processControl: {
            getState: () => {
              throw new Error('unused');
            },
            executeCommand: async () => ({ ok: true, output: '' }),
            onStateChanged: () => {
              stateChangedCount += 1;
            },
          },
        }),
      );
      const promptTool = mainTools.find((t) => t.name === 'orc_prompt')!;
      const getConfigTool = mainTools.find((t) => t.name === 'orc_get_config')!;
      const updateConfigTool = mainTools.find((t) => t.name === 'orc_update_config')!;
      expect(promptTool).toBeDefined();

      // Set global & domain overrides via orc_prompt
      const setGlobalRes = await promptTool.execute({
        action: 'prompt_set',
        scope: 'global',
        target: 'scenario:review',
        content: 'Prioritize security and regression checks.',
        mode: 'append',
      });
      expect(setGlobalRes.isError).toBe(false);
      expect(stateChangedCount).toBe(1);

      const setDomainRes = await promptTool.execute({
        action: 'prompt_set',
        target: 'scenario:review',
        domainId: workDomain.id,
        content: 'Enforce strict API backward compatibility.',
        mode: 'append',
      });
      expect(setDomainRes.isError).toBe(false);
      expect(stateChangedCount).toBe(2);

      // List & get effective via orc_prompt
      const listEffectiveRes = await promptTool.execute({
        action: 'prompt_list',
        domain: 'Work Domain',
        effective: true,
      });
      expect(listEffectiveRes.isError).toBe(false);
      const listParsed = JSON.parse(listEffectiveRes.content) as Record<string, unknown>;
      expect(listParsed['count']).toBe(1);

      const getEffectiveRes = await promptTool.execute({
        action: 'prompt_get',
        target: 'scenario:review',
        domain: 'work',
        effective: true,
      });
      expect(getEffectiveRes.isError).toBe(false);
      const getParsed = JSON.parse(getEffectiveRes.content) as Record<string, unknown>;
      expect(getParsed['found']).toBe(true);
      expect((getParsed['entry'] as Record<string, unknown>)['source']).toBe('global+domain');

      // orc_get_config({ section: 'prompts' }) exposes global + activeDomain
      const cfgRes = await getConfigTool.execute({ section: 'prompts' });
      expect(cfgRes.isError).toBe(false);
      const cfgParsed = JSON.parse(cfgRes.content) as Record<string, unknown>;
      expect(cfgParsed['prompts']).toBeDefined();

      // Readonly mode blocks mutations but allows prompt_list / prompt_get
      const readonlyTools = plugin.createTools(
        makePluginContext({ mode: 'main', permissionMode: 'readonly' }),
      );
      const readonlyPrompt = readonlyTools.find((t) => t.name === 'orc_prompt')!;
      expect((await readonlyPrompt.execute({ action: 'prompt_list' })).isError).toBe(false);
      expect(
        (await readonlyPrompt.execute({ action: 'prompt_get', target: 'scenario:review' }))
          .isError,
      ).toBe(false);
      const blockedReadonly = await readonlyPrompt.execute({
        action: 'prompt_set',
        target: 'plan',
        content: 'blocked',
      });
      expect(blockedReadonly.isError).toBe(true);
      expect(blockedReadonly.content).toContain('readonly');

      // Layer 2 (work_session) blocks global prompt_set/prompt_unset, allows domain-scoped
      const wsTools = plugin.createTools(
        makePluginContext({ mode: 'work_session', permissionMode: 'auto' }),
      );
      const wsPrompt = wsTools.find((t) => t.name === 'orc_prompt')!;
      const wsUpdateCfg = wsTools.find((t) => t.name === 'orc_update_config')!;

      const blockedGlobalWs = await wsPrompt.execute({
        action: 'prompt_set',
        scope: 'global',
        target: 'plan',
        content: 'global from ws',
      });
      expect(blockedGlobalWs.isError).toBe(true);
      expect(blockedGlobalWs.content).toContain('cannot modify global prompt overrides');

      const blockedGlobalUpdateCfg = await wsUpdateCfg.execute({
        prompt: { action: 'set', target: 'plan', content: 'global from ws' },
      });
      expect(blockedGlobalUpdateCfg.isError).toBe(true);
      expect(blockedGlobalUpdateCfg.content).toContain('prompt (global)');

      const allowedDomainWs = await wsPrompt.execute({
        action: 'prompt_set',
        target: 'council:seat',
        domain: 'work',
        content: 'Focus on reliability risks.',
      });
      expect(allowedDomainWs.isError).toBe(false);

      // Unset via orc_prompt and orc_update_config
      const unsetRes = await promptTool.execute({
        action: 'prompt_unset',
        target: 'council:seat',
        domain: 'work',
      });
      expect(unsetRes.isError).toBe(false);
      expect((JSON.parse(unsetRes.content) as Record<string, unknown>)['removed']).toBe(true);

      const updateUnsetGlobal = await updateConfigTool.execute({
        scope: 'global',
        prompt: { action: 'unset', target: 'scenario:review' },
      });
      expect(updateUnsetGlobal.isError).toBe(false);
      expect(app.prompts.getGlobalOverrides()).toEqual({});
    } finally {
      await app.close();
    }
  });
});

describe('S-236 T4 · Sync round-trip for Global + Domain custom prompts', () => {
  it('sanitizes prompt_overrides setting and rejects plaintext secrets', () => {
    expect(SYNCABLE_SETTING_KEYS).toContain(PROMPT_OVERRIDES_SETTING_KEY);

    const sanitized = sanitizeSettingForSync(PROMPT_OVERRIDES_SETTING_KEY, {
      plan: { mode: 'append', content: '  Keep plan concise.  ' },
      scenarios: { review: { mode: 'prepend', content: 'Check edge cases.' } },
    });
    expect(sanitized).toBeDefined();
    expect(sanitized?.key).toBe(PROMPT_OVERRIDES_SETTING_KEY);
    expect(sanitized?.value).toEqual({
      plan: { mode: 'append', content: 'Keep plan concise.' },
      scenarios: { review: { mode: 'prepend', content: 'Check edge cases.' } },
    });

    expect(() =>
      sanitizeSettingForSync(PROMPT_OVERRIDES_SETTING_KEY, {
        plan: { mode: 'append', content: 'Use key sk-1234567890abcdefghijklmnop' },
      }),
    ).toThrow(SyncPayloadSecurityError);

    const domainPayload = sanitizeDomainForSync({
      slug: 'work',
      name: 'Work',
      description: 'Work domain',
      policy: {
        prompts: {
          roles: { fixer: { mode: 'replace', content: 'Always verify tests.' } },
        },
      },
    });
    expect(domainPayload.policy?.prompts?.roles?.fixer?.content).toBe('Always verify tests.');
  });

  it('syncs global prompt_overrides and per-domain policy.prompts across devices (push/pull & unset)', async () => {
    const bootstrapToken = 'prompt-sync-test-token';
    const { server } = await startTestServer(bootstrapToken);
    const homeA = await makeTempDir('orc-prompt-sync-a-');
    const homeB = await makeTempDir('orc-prompt-sync-b-');

    const appA = createOrcApp({ orcHome: homeA, bridge: new FakeBridge(), env: {} });
    const appB = createOrcApp({ orcHome: homeB, bridge: new FakeBridge(), env: {} });

    try {
      await appA.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'device-a',
      });
      await appB.sync.bootstrap({
        serverUrl: server.url,
        bootstrapToken,
        deviceName: 'device-b',
      });

      // Device A configures global + domain custom prompts
      appA.domains.create({ slug: 'team-x', name: 'Team X' });
      appA.prompts.setGlobalOverride('plan', {
        mode: 'append',
        content: 'Global plan guideline.',
      });
      appA.prompts.setGlobalOverride('scenario:review', {
        mode: 'prepend',
        content: 'Global review checklist.',
      });
      appA.prompts.setDomainOverride('team-x', 'role:fixer', {
        mode: 'replace',
        content: 'Domain fixer strict instructions.',
      });
      appA.prompts.setDomainOverride('team-x', 'council:master', {
        mode: 'append',
        content: 'Domain council synthesis rule.',
      });

      const pushRes = await appA.sync.push();
      expect(pushRes.conflicts).toHaveLength(0);
      expect(pushRes.pushed).toBeGreaterThan(0);

      // Device B pulls and verifies both global & domain prompt overrides arrived intact
      const pullRes = await appB.sync.pull();
      expect(pullRes.conflicts).toHaveLength(0);
      expect(pullRes.applied).toBeGreaterThan(0);

      const bGlobal = appB.prompts.getGlobalOverrides();
      expect(bGlobal.plan?.content).toBe('Global plan guideline.');
      expect(bGlobal.plan?.mode).toBe('append');
      expect(bGlobal.scenarios?.review?.content).toBe('Global review checklist.');
      expect(bGlobal.scenarios?.review?.mode).toBe('prepend');

      const bDomain = appB.prompts.getDomainOverrides('team-x');
      expect(bDomain.roles?.fixer?.content).toBe('Domain fixer strict instructions.');
      expect(bDomain.roles?.fixer?.mode).toBe('replace');
      expect(bDomain.council?.master?.content).toBe('Domain council synthesis rule.');

      // Device A unsets all global overrides and one domain override, pushes -> Device B pulls
      appA.prompts.unsetGlobalOverride('plan');
      appA.prompts.unsetGlobalOverride('scenario:review');
      appA.prompts.unsetDomainOverride('team-x', 'role:fixer');

      const pushUnset = await appA.sync.push();
      expect(pushUnset.conflicts).toHaveLength(0);

      const pullUnset = await appB.sync.pull();
      expect(pullUnset.conflicts).toHaveLength(0);

      expect(appB.prompts.getGlobalOverrides()).toEqual({});
      const bDomainAfter = appB.prompts.getDomainOverrides('team-x');
      expect(bDomainAfter.roles?.fixer).toBeUndefined();
      expect(bDomainAfter.council?.master?.content).toBe('Domain council synthesis rule.');
    } finally {
      await appA.close();
      await appB.close();
    }
  });
});
