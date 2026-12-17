import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverLocalAgents } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ORC_EXTRA_LOCAL_AGENT_PRESETS,
  formatAgentErrorMessage,
  mergeLocalAgentPresets,
  mergeSearchPath,
  shouldRetryWithoutAcpModel,
  stripAnsiCodes,
  upgradeAcpAgentEntry,
  upgradeDiscoveredLocalAgent,
} from '../src/adapters/acp/acp-compat.js';
import { LOCAL_AGENT_PRESETS } from '../src/adapters/harnix/bridge.js';
import {
  AcpModelDiskCache,
  mergeLocalAndLiveAcpModels,
  readLocalAcpAgentModels,
} from '../src/adapters/acp/local-acp-models.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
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

describe('Fast local-first ACP model resolution & disk cache', () => {
  it('reads codex models_cache.json filtered by visibility=list and sorted by priority, plus model_catalog_json override', async () => {
    const home = await makeTempDir('orc-codex-home-');
    const codexDir = path.join(home, '.codex');
    await fs.mkdir(codexDir, { recursive: true });

    await fs.writeFile(
      path.join(codexDir, 'config.toml'),
      'model = "model-alpha"\n[features]\nfoo = true\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(codexDir, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'model-beta', display_name: 'Model Beta', visibility: 'list', priority: 2 },
          { slug: 'model-hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 },
          { slug: 'model-alpha', display_name: 'Model Alpha', visibility: 'list', priority: 1, description: 'Flagship' },
        ],
      }),
      'utf8',
    );

    const res = readLocalAcpAgentModels('codex', home);
    expect(res).toBeDefined();
    expect(res?.source).toBe('local_config');
    expect(res?.detail).toBe('~/.codex/models_cache.json');
    expect(res?.isCompleteCatalog).toBe(true);
    expect(res?.currentModelId).toBe('model-alpha');
    expect(res?.availableModels.map((m) => m.id)).toEqual(['model-alpha', 'model-beta']);

    // Custom model_catalog_json overrides models_cache.json
    await fs.writeFile(
      path.join(codexDir, 'custom-catalog.json'),
      JSON.stringify({
        models: [
          { slug: 'custom-v2', display_name: 'Custom V2', priority: 1 },
          { slug: 'custom-v1', display_name: 'Custom V1', priority: 2 },
        ],
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(codexDir, 'config.toml'),
      'model = "custom-v2"\nmodel_catalog_json = "custom-catalog.json"\n',
      'utf8',
    );
    const customRes = readLocalAcpAgentModels('codex', home);
    expect(customRes?.detail).toBe('~/.codex/config.toml (model_catalog_json)');
    expect(customRes?.availableModels.map((m) => m.id)).toEqual(['custom-v2', 'custom-v1']);
  });

  it('reads local models for opencode, kimi, claude-code, cursor-agent, qodercli and qoderclicn', async () => {
    const home = await makeTempDir('orc-all-acp-home-');

    // opencode
    await fs.mkdir(path.join(home, '.config', 'opencode'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        model: 'prov/m-fast',
        provider: {
          prov: { name: 'Example Provider', models: { 'm-fast': { name: 'Fast' }, 'm-pro': { name: 'Pro' } } },
        },
      }),
    );

    // kimi
    await fs.mkdir(path.join(home, '.kimi-code'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.kimi-code', 'config.toml'),
      [
        'default_model = "kimi-main"',
        '[models."kimi-main"]',
        'provider = "moonshot"',
        'model = "kimi-k2"',
        '[models.kimi-lite]',
        'provider = "moonshot"',
        'model = "kimi-k2-lite"',
      ].join('\n'),
    );

    // claude-code
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-next',
        availableModels: ['claude-opus-next'],
        env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-next' },
      }),
    );

    // cursor-agent
    await fs.mkdir(path.join(home, '.cursor'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.cursor', 'cli-config.json'),
      JSON.stringify({
        model: { modelId: 'cursor-main', displayName: 'Cursor Main' },
        modelParameters: { default: {}, 'cursor-alt': {} },
      }),
    );

    // qodercli & qoderclicn
    await fs.mkdir(path.join(home, '.qoder'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.qoder', 'settings.json'),
      JSON.stringify({ model: { name: 'q-auto', preferences: { 'q-pro': { contextWindow: 200000 } } } }),
    );
    await fs.mkdir(path.join(home, '.qoder-cn'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.qoder-cn', 'settings.json'),
      JSON.stringify({ model: { name: 'q-cn-auto', preferences: { 'q-cn-max': { contextWindow: 128000 } } } }),
    );

    const oc = readLocalAcpAgentModels('opencode', home);
    expect(oc?.currentModelId).toBe('prov/m-fast');
    expect(oc?.availableModels.map((m) => m.id)).toEqual(['prov/m-fast', 'prov/m-pro']);
    expect(oc?.isCompleteCatalog).toBe(true);

    const kimi = readLocalAcpAgentModels('kimi', home);
    expect(kimi?.currentModelId).toBe('kimi-main');
    expect(kimi?.availableModels.map((m) => m.id)).toEqual(['kimi-main', 'kimi-lite']);
    expect(kimi?.isCompleteCatalog).toBe(true);

    const claude = readLocalAcpAgentModels('claude-code', home);
    expect(claude?.currentModelId).toBe('claude-sonnet-next');
    expect(claude?.availableModels.map((m) => m.id)).toEqual([
      'claude-sonnet-next',
      'claude-opus-next',
      'claude-haiku-next',
    ]);

    const cursor = readLocalAcpAgentModels('cursor-agent', home);
    expect(cursor?.currentModelId).toBe('cursor-main');
    expect(cursor?.availableModels.map((m) => m.id)).toEqual(['cursor-main', 'cursor-alt']);

    const qoder = readLocalAcpAgentModels('qodercli', home);
    expect(qoder?.currentModelId).toBe('q-auto');
    expect(qoder?.availableModels.map((m) => m.id)).toEqual(['q-auto', 'q-pro']);

    const qoderCn = readLocalAcpAgentModels('qoderclicn', home);
    expect(qoderCn?.currentModelId).toBe('q-cn-auto');
    expect(qoderCn?.availableModels.map((m) => m.id)).toEqual(['q-cn-auto', 'q-cn-max']);
  });

  it('skips slow live probe when complete local catalog exists, persists disk cache on live probe, and merges local-first', async () => {
    const orcHome = await makeTempDir('orc-acp-svc-home-');
    const fakeHome = await makeTempDir('orc-acp-user-home-');
    await fs.mkdir(path.join(fakeHome, '.codex'), { recursive: true });
    await fs.writeFile(path.join(fakeHome, '.codex', 'config.toml'), 'model = "new-local-1"\n');
    await fs.writeFile(
      path.join(fakeHome, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'new-local-1', display_name: 'New Local 1', visibility: 'list', priority: 1 },
          { slug: 'new-local-2', display_name: 'New Local 2', visibility: 'list', priority: 2 },
        ],
      }),
    );

    let probeCalls = 0;
    const bridge = new FakeBridge();
    bridge.probeAcpModels = async () => {
      probeCalls += 1;
      return {
        currentModelId: 'stale-bridge-1',
        availableModels: [
          { id: 'stale-bridge-1', name: 'Stale Bridge 1' },
          { id: 'new-local-2', name: 'Duplicate Old' },
        ],
        source: 'config_option',
        configId: 'model',
      };
    };

    const app = createOrcApp({ orcHome, homeDir: fakeHome, bridge });
    try {
      // 1. Default call for codex hits local_config instantly with ZERO subprocess probe
      const fast = await app.agents.listAcpModels('codex');
      expect(probeCalls).toBe(0);
      expect(fast.source).toBe('local_config');
      expect(fast.currentModelId).toBe('new-local-1');
      expect(fast.availableModels.map((m) => m.id)).toEqual(['new-local-1', 'new-local-2']);

      // 2. Explicit forceLiveProbe invokes bridge, persists cache, and keeps local models first
      const forced = await app.agents.listAcpModels('codex', undefined, { forceLiveProbe: true });
      expect(probeCalls).toBe(1);
      expect(forced.currentModelId).toBe('new-local-1');
      expect(forced.availableModels.map((m) => m.id)).toEqual([
        'new-local-1',
        'new-local-2',
        'stale-bridge-1',
      ]);

      // 3. Subsequent default call for codex still stays clean (complete local catalog not polluted)
      const after = await app.agents.listAcpModels('codex');
      expect(probeCalls).toBe(1);
      expect(after.availableModels.map((m) => m.id)).toEqual(['new-local-1', 'new-local-2']);

      // 4. Agent without local config probes once, then hits disk cache across fresh instances
      const custom1 = await app.agents.listAcpModels('custom-acp');
      expect(probeCalls).toBe(2);
      expect(custom1.availableModels.map((m) => m.id)).toEqual(['stale-bridge-1', 'new-local-2']);

      const custom2 = await app.agents.listAcpModels('custom-acp');
      expect(probeCalls).toBe(2);
      expect(custom2.source).toBe('disk_cache');

      // 5. Partial local config (qoderclicn) merges with cached live probe models on subsequent opens
      await fs.mkdir(path.join(fakeHome, '.qoder-cn'), { recursive: true });
      await fs.writeFile(
        path.join(fakeHome, '.qoder-cn', 'settings.json'),
        JSON.stringify({ model: { name: 'q-default' } }),
      );
      await app.agents.listAcpModels('qoderclicn', undefined, { forceLiveProbe: true });
      expect(probeCalls).toBe(3);
      const qoderMerged = await app.agents.listAcpModels('qoderclicn');
      expect(probeCalls).toBe(3);
      expect(qoderMerged.availableModels.map((m) => m.id)).toEqual([
        'q-default',
        'stale-bridge-1',
        'new-local-2',
      ]);
    } finally {
      await app.close();
    }
  });

  it('merges local and live models without losing local ordering and supports disk cache TTL', async () => {
    const orcHome = await makeTempDir('orc-acp-cache-ttl-');
    const cache = new AcpModelDiskCache({ orcHome });
    cache.set('demo', {
      currentModelId: 'live-1',
      availableModels: [{ id: 'live-1', name: 'Live 1' }],
      source: 'config_option',
    });
    expect(cache.get('demo')?.source).toBe('disk_cache');
    expect(cache.get('demo', -1)).toBeUndefined();

    const merged = mergeLocalAndLiveAcpModels(
      {
        currentModelId: 'local-1',
        availableModels: [{ id: 'local-1', name: 'Local 1' }],
        source: 'local_config',
        detail: '~/.demo',
      },
      {
        currentModelId: 'live-1',
        availableModels: [
          { id: 'local-1', name: 'Overwritten' },
          { id: 'live-2', name: 'Live 2' },
        ],
        source: 'config_option',
      },
    );
    expect(merged.currentModelId).toBe('local-1');
    expect(merged.availableModels).toEqual([
      { id: 'local-1', name: 'Local 1' },
      { id: 'live-2', name: 'Live 2' },
    ]);
  });

  it('upgrades deprecated @zed-industries/* and unpinned npx bridges, enriches proxy/XDG env, and migrates persisted DB settings', async () => {
    const orcHome = await makeTempDir('orc-acp-migrate-');
    const app = createOrcApp({ orcHome, homeDir: orcHome, bridge: new FakeBridge() });
    try {
      // Simulate an older persisted DB containing deprecated @zed-industries/* entries
      app.store.setSetting('harnix_settings', {
        ...app.agents.getHarnixSettings(),
        acp: {
          defaultAgentId: 'codex',
          maxConcurrentSessions: 4,
          defaults: { readonlyOnly: true, onUnavailable: 'error' },
          agents: {
            codex: {
              id: 'codex',
              name: 'Codex CLI',
              enabled: true,
              command: 'npx',
              args: ['-y', '@zed-industries/codex-acp'],
              envPassthrough: ['PATH', 'HOME', 'LANG', 'OPENAI_API_KEY'],
              cwdPolicy: 'workspace',
              initTimeoutMs: 30000,
              promptTimeoutMs: 600000,
              idleTimeoutMs: 120000,
              permission: { mode: 'ask', allowRead: true, allowSearch: true, allowFetch: false, allowWrite: false, allowExecute: false },
            },
            'claude-code': {
              id: 'claude-code',
              name: 'Claude Code',
              enabled: true,
              command: 'npx',
              args: ['-y', '@agentclientprotocol/claude-agent-acp'],
              envPassthrough: ['PATH', 'HOME', 'LANG', 'ANTHROPIC_API_KEY'],
              cwdPolicy: 'workspace',
              initTimeoutMs: 30000,
              promptTimeoutMs: 600000,
              idleTimeoutMs: 120000,
              permission: { mode: 'ask', allowRead: true, allowSearch: true, allowFetch: false, allowWrite: false, allowExecute: false },
            },
          },
        },
      });

      const migrated = app.agents.getHarnixSettings();
      expect(migrated.acp.agents['codex']?.args).toEqual(['-y', '@agentclientprotocol/codex-acp@latest']);
      expect(migrated.acp.agents['codex']?.envPassthrough).toContain('HTTPS_PROXY');
      expect(migrated.acp.agents['codex']?.envPassthrough).toContain('CODEX_HOME');
      expect(migrated.acp.agents['claude-code']?.args).toEqual([
        '-y',
        '@agentclientprotocol/claude-agent-acp@latest',
      ]);
      expect(migrated.acp.agents['claude-code']?.envPassthrough).toContain('ANTHROPIC_BASE_URL');

      // Explicit semver pin is respected
      const pinned = upgradeAcpAgentEntry({
        ...migrated.acp.agents['codex']!,
        args: ['-y', '@agentclientprotocol/codex-acp@2.16.1'],
      });
      expect(pinned.entry.args).toEqual(['-y', '@agentclientprotocol/codex-acp@2.16.1']);
    } finally {
      await app.close();
    }
  });

  it('prevents false-positive model retry on API/version errors and extracts real error from noisy ANSI stderr dumps', () => {
    const noisyCodexErr = [
      "RPC 'session/prompt' failed: Internal error: ot be read, say so briefly and continue with the best fallback.\\n- How to use a skill...",
      '\x1b[2m2026-12-17T11:51:40.385546Z\x1b[0m \x1b[31mERROR\x1b[0m \x1b[2mcodex_acp::thread\x1b[0m: Unhandled error during turn: {"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6-astra\' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."}} Some(Other)',
    ].join('\n');

    expect(shouldRetryWithoutAcpModel(noisyCodexErr)).toBe(false);
    expect(shouldRetryWithoutAcpModel("RPC 'session/set_config_option' failed: Invalid value for model")).toBe(true);
    expect(shouldRetryWithoutAcpModel("RPC 'session/set_model' failed: unknown model 'foo'")).toBe(true);

    const formatted = formatAgentErrorMessage(noisyCodexErr);
    expect(formatted).toContain("The 'gpt-6-astra' model requires a newer version of Codex");
    expect(formatted).not.toContain('ot be read');

    // MessageFeedComponent wraps long error messages across lines instead of clipping to 1 line
    const feed = new MessageFeedComponent();
    const item = feed.startAssistantMessage('acp:codex@gpt-6-luna');
    item.status = 'error';
    item.errorMessage = formatted;
    const rendered = stripAnsiCodes(feed.render(72).join('\n')).replace(/\s+/gu, ' ');
    expect(rendered).toContain('newer version of Codex');
    expect(rendered).toContain('upgrade to the latest app or CLI');
  });

  it('registers Antigravity (agy acp) local preset with deduplication, search path, auth env passthrough, and live+cached model flow', async () => {
    const home = await makeTempDir('orc-agy-home-');
    const orcHome = await makeTempDir('orc-agy-orc-home-');

    // 1. Exported LOCAL_AGENT_PRESETS includes antigravity and mergeLocalAgentPresets deduplicates by id
    const agyPreset = LOCAL_AGENT_PRESETS.find((p) => p.id === 'antigravity');
    expect(agyPreset).toBeDefined();
    expect(agyPreset?.acpCommand).toBe('agy');
    expect(agyPreset?.acpArgs).toEqual(['acp']);
    expect(agyPreset?.cliCommand).toBe('agy');

    const deduped = mergeLocalAgentPresets(LOCAL_AGENT_PRESETS, ORC_EXTRA_LOCAL_AGENT_PRESETS);
    expect(deduped.filter((p) => p.id === 'antigravity')).toHaveLength(1);

    // 2. Search path includes Antigravity bin dirs without duplicating existing entries
    const mergedPath = mergeSearchPath('/usr/bin', undefined, home);
    expect(mergedPath.split(path.delimiter)).toContain(path.join(home, '.gemini', 'antigravity-cli', 'bin'));
    expect(mergedPath.split(path.delimiter)).toContain(path.join(home, '.gemini', 'antigravity', 'bin'));
    const twiceMerged = mergeSearchPath(mergedPath, undefined, home);
    expect(twiceMerged).toBe(mergedPath);

    // 3. Discovery detects agy as ready and upgradeDiscoveredLocalAgent preserves args & enriches envPassthrough
    const rawDiscovered = await discoverLocalAgents({
      presets: LOCAL_AGENT_PRESETS,
      homeDir: home,
      pathEnv: mergedPath,
      lookPathFn: async (cmd) => (cmd === 'agy' ? '/home/test/.local/bin/agy' : null),
      existsFn: async (p) => p.endsWith('.gemini/antigravity-cli'),
    });
    const agyRaw = rawDiscovered.find((d) => d.id === 'antigravity');
    expect(agyRaw).toBeDefined();
    expect(agyRaw?.status).toBe('ready');
    expect(agyRaw?.configDirFound).toBe(true);
    const agyDiscovered = upgradeDiscoveredLocalAgent(agyRaw!);
    expect(agyDiscovered.suggestedEntry.command).toBe('/home/test/.local/bin/agy');
    expect(agyDiscovered.suggestedEntry.args).toEqual(['acp']);
    expect(agyDiscovered.suggestedEntry.envPassthrough).toEqual(
      expect.arrayContaining([
        'PATH',
        'HOME',
        'HTTPS_PROXY',
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'GOOGLE_APPLICATION_CREDENTIALS',
        'GOOGLE_CLOUD_PROJECT',
        'GOOGLE_CLOUD_LOCATION',
      ]),
    );

    // 4. Persisted manual antigravity entry gets Google/Gemini + proxy env enriched on upgrade
    const upgradedManual = upgradeAcpAgentEntry({
      ...agyRaw!.suggestedEntry,
      envPassthrough: ['PATH', 'HOME'],
    });
    expect(upgradedManual.changed).toBe(true);
    expect(upgradedManual.entry.envPassthrough).toContain('GOOGLE_CLOUD_PROJECT');
    expect(upgradedManual.entry.envPassthrough).toContain('HTTPS_PROXY');

    // 5. Antigravity settings.json stores human display name, so readLocalAcpAgentModels does not fabricate invalid model IDs
    await fs.mkdir(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }),
      'utf8',
    );
    expect(readLocalAcpAgentModels('antigravity', home)).toBeUndefined();

    // 6. AgentService syncs discovered antigravity and resolves models via live ACP probe + disk cache
    let liveProbes = 0;
    const bridge = new FakeBridge();
    bridge.discoverLocalAcpAgents = async () => [agyDiscovered];
    bridge.probeAcpModels = async () => {
      liveProbes += 1;
      return {
        currentModelId: 'gemini-4-neon',
        availableModels: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
        source: 'config_option',
        configId: 'model',
      };
    };

    const app = createOrcApp({ orcHome, homeDir: home, bridge });
    try {
      const syncRes = await app.agents.discoverLocalAgents({ sync: true });
      expect(syncRes.syncedIds).toEqual(['antigravity']);
      expect(app.agents.getHarnixSettings().acp.agents['antigravity']?.args).toEqual(['acp']);

      const firstModels = await app.agents.listAcpModels('antigravity');
      expect(liveProbes).toBe(1);
      expect(firstModels.source).toBe('config_option');
      expect(firstModels.currentModelId).toBe('gemini-4-neon');
      expect(firstModels.availableModels.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-4-carbon']);

      const cachedModels = await app.agents.listAcpModels('antigravity');
      expect(liveProbes).toBe(1);
      expect(cachedModels.source).toBe('disk_cache');
      expect(cachedModels.availableModels.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-4-carbon']);

      // 7. Unknown model error from agy acp triggers safe fallback retry; quota error does not
      expect(
        shouldRetryWithoutAcpModel(
          "RPC 'session/set_config_option' failed: Invalid params: Unknown model ID: nonexistent-model",
        ),
      ).toBe(true);
      expect(shouldRetryWithoutAcpModel('RPC error -32602: Unknown model ID: foo')).toBe(true);
      expect(shouldRetryWithoutAcpModel('quota exceeded for model gemini-4-neon')).toBe(false);
    } finally {
      await app.close();
    }
  });
});
