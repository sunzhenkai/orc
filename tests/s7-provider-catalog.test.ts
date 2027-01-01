import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelsDevCatalog } from '../src/adapters/catalog/models-dev-catalog.js';
import {
  SenvProviderLoader,
  type SenvCommandRunner,
} from '../src/adapters/senv/senv-provider-loader.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import { palette } from '../src/cli/tui/theme.js';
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

const MOCK_MODELS_DEV_PAYLOAD = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'https://api.deepseek.com/v1',
    env: ['DEEPSEEK_API_KEY'],
    models: {
      'deepseek-chat': {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        reasoning: false,
        release_date: '2025-03-01',
        limit: { context: 128000, output: 8192 },
      },
      'deepseek-reasoner': {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        reasoning: true,
        release_date: '2025-05-01',
        limit: { context: 128000, output: 65536 },
      },
    },
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    env: ['ANTHROPIC_API_KEY'],
    npm: '@ai-sdk/anthropic',
    models: {
      'claude-sonnet-4': {
        id: 'claude-sonnet-4',
        name: 'Claude Sonnet 4',
        reasoning: true,
        release_date: '2025-05-22',
        limit: { context: 200000, output: 64000 },
      },
    },
  },
};

function makeFakeCatalogFetch(): {
  fetchFn: (url: string) => Promise<Response>;
  getCallCount: () => number;
} {
  let calls = 0;
  return {
    getCallCount: () => calls,
    async fetchFn() {
      calls += 1;
      return new Response(JSON.stringify(MOCK_MODELS_DEV_PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

function makeFakeTerminal() {
  let inputHandler: ((d: string) => void) | undefined;
  return {
    columns: 120,
    rows: 36,
    kittyProtocolActive: false,
    start(onInput: (d: string) => void) {
      inputHandler = onInput;
    },
    stop() {
      inputHandler = undefined;
    },
    send(d: string) {
      inputHandler?.(d);
    },
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
  };
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

describe('Unified /provider, models.dev cache & focused single-engine $model picker', () => {
  it('fetches, caches and reloads models.dev catalog with metadata and offline fallback', async () => {
    const orcHome = await makeTempDir('orc-cat-');
    const { fetchFn, getCallCount } = makeFakeCatalogFetch();
    const catalog = new ModelsDevCatalog({ orcHome, fetchFn });

    expect(catalog.getStatus().cached).toBe(false);
    const refreshed = await catalog.refresh();
    expect(refreshed.cached).toBe(true);
    expect(refreshed.providerCount).toBe(2);
    expect(refreshed.modelCount).toBe(3);
    expect(getCallCount()).toBe(1);

    // Second instance reads disk cache without hitting network
    const catalog2 = new ModelsDevCatalog({ orcHome, fetchFn });
    await catalog2.ensureLoaded({ allowNetwork: true });
    expect(getCallCount()).toBe(1);

    const anth = catalog2.getProvider('anthropic');
    expect(anth?.kind).toBe('anthropic');
    expect(anth?.defaultBaseUrl).toBe('https://api.anthropic.com');
    expect(anth?.env).toEqual(['ANTHROPIC_API_KEY']);

    const meta = catalog2.lookupModelMetadata('deepseek-reasoner', 'deepseek');
    expect(meta?.contextWindow).toBe(128000);
    expect(meta?.reasoning).toBe(true);
  });

  it('keeps $model focused strictly on active provider with single LLM engine (no native+pi duplication or leaking unselected providers)', async () => {
    const orcHome = await makeTempDir('orc-focus-');
    const { fetchFn } = makeFakeCatalogFetch();
    const catalog = new ModelsDevCatalog({ orcHome, fetchFn });
    await catalog.refresh();

    const senvRunner: SenvCommandRunner = {
      async runAsync(args) {
        if (args.join(' ') === 'ai provider list') {
          return [
            'api\thttps://gw1.example.com/v1\t模型数 2\t默认 alpha-1\t形态 -\t形态地址 chat=- responses=- anthropic=-\t目录 -\tdesc',
            'other\thttps://gw2.example.com/v1\t模型数 3\t默认 beta-1\t形态 -\t形态地址 chat=- responses=- anthropic=-\t目录 -\tdesc',
          ].join('\n');
        }
        if (args.join(' ') === 'ai provider show api') {
          return [
            '别名：api',
            'Base URL：https://gw1.example.com/v1',
            '凭据引用：text:llm-keys/api',
            '模型（2）：alpha-1, alpha-2',
            '模型信息：',
            '  alpha-1: context=1000000 output=128000 reasoning=low;high',
            '默认模型：alpha-1',
          ].join('\n');
        }
        if (args.join(' ') === 'ai provider show other') {
          return [
            '别名：other',
            'Base URL：https://gw2.example.com/v1',
            '凭据引用：text:llm-keys/other',
            '模型（3）：beta-1, beta-2, beta-3',
            '默认模型：beta-1',
          ].join('\n');
        }
        throw new Error(`unexpected ${args.join(' ')}`);
      },
      runSync() {
        return 'fake-key';
      },
    };

    const app = createOrcApp({
      orcHome,
      catalog,
      senvLoader: new SenvProviderLoader(senvRunner),
      bridge: new FakeBridge(),
    });
    try {
      // Populate 3 providers into DB: senv-other (3 models), deepseek (2 models), senv-api (2 models)
      await app.agents.syncProvidersFromSenv({ aliases: ['other'] });
      app.agents.addProviderFromCatalog('deepseek', { activate: false });
      await app.agents.syncProvidersFromSenv({ aliases: ['api'], activate: true });

      expect(app.agents.getActiveProviderId()).toBe('senv-api');
      expect(app.agents.getModelMetadata('senv-api', 'alpha-1')?.contextWindow).toBe(1000000);

      const term = makeFakeTerminal();
      const ctrl = new OrcTuiController(app, { cwd: orcHome, terminal: term });
      ctrl.tui.start();

      // Open $model picker -> inspect rendered overlay via internal active component
      let capturedModal: FuzzyPickerModal<string> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<string>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      await ctrl.handleSubmit('$model');
      expect(capturedModal).toBeDefined();
      const rawModalLines = capturedModal!.render(96);
      const modalText = stripAnsi(rawModalLines.join('\n'));

      // Only active provider senv-api models should appear (alpha-1, alpha-2)
      expect(modalText).toContain('alpha-1');
      expect(modalText).toContain('alpha-2');
      expect(modalText).toContain('1.00M ctx');
      expect(modalText).toContain('reasoning');
      // Unselected providers must NOT flood the picker
      expect(modalText).not.toContain('beta-1');
      expect(modalText).not.toContain('deepseek-reasoner');
      // Single engine only: MODEL entries for active provider only, zero ACP/PI duplication
      expect(modalText).toContain('MODEL');
      expect(modalText).not.toContain('PI  alpha-1');
      expect(modalText).not.toContain('acp:');

      // Switch to 3rd-party provider via `/provider add deepseek --global`
      ctrl.tui.hideOverlay();
      await ctrl.handleSubmit('$provider add deepseek --global');
      expect(app.agents.getActiveProviderId()).toBe('deepseek');

      // Composer dock should now show context window denominator (128.0k)
      const dockText = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(dockText).toContain('/128.0k');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('renders opaque modal background on FuzzyPickerModal when color is enabled', () => {
    const modal = new FuzzyPickerModal(
      'Test Picker',
      [{ id: '1', group: 'PROV', label: 'deepseek', value: 'deepseek' }],
      () => {},
      () => {},
      () => {},
    );
    const lines = modal.render(64);
    expect(lines.length).toBeGreaterThan(4);
    // In non-NO_COLOR terminals, opaqueBg wraps every line with the modal background code
    if (!process.env['NO_COLOR'] && process.env['TERM'] !== 'dumb') {
      for (const line of lines) {
        expect(line).toContain(palette.modalBgCode);
      }
    }
  });

  it('separates /agent (one-click ACP connect) from /model (ACP model probe)', async () => {
    const orcHome = await makeTempDir('orc-agent-sep-');
    const bridge = new FakeBridge();
    bridge.discoverLocalAcpAgents = async () => [
      {
        id: 'opencode',
        name: 'OpenCode',
        status: 'ready',
        commandPath: '/usr/local/bin/opencode',
        suggestedEntry: {
          id: 'opencode',
          name: 'OpenCode',
          enabled: true,
          command: 'opencode',
          args: ['acp'],
          envPassthrough: [],
          cwdPolicy: 'session',
          initTimeoutMs: 10000,
          promptTimeoutMs: 60000,
          idleTimeoutMs: 120000,
          permission: {
            mode: 'ask',
            allowRead: true,
            allowSearch: true,
            allowFetch: true,
            allowWrite: false,
            allowExecute: false,
          },
        },
      },
    ];

    const app = createOrcApp({ orcHome, homeDir: orcHome, bridge });
    try {
      const term = makeFakeTerminal();
      const ctrl = new OrcTuiController(app, { cwd: orcHome, terminal: term });
      ctrl.tui.start();
      await ctrl.refreshWorkspaceAndDiagnostics();

      let capturedModal: FuzzyPickerModal<string> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<string>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      // 1. Ctrl+G global shortcut is removed; $agent opens dedicated Agent Picker showing native, pi & auto-discovered local ACP agent
      term.send('\x07');
      await new Promise((r) => setTimeout(r, 20));
      expect(capturedModal).toBeUndefined();
      await ctrl.handleSubmit('$agent');
      expect(capturedModal).toBeDefined();
      const agentPickerText = stripAnsi(capturedModal!.render(100).join('\n'));
      expect(agentPickerText).toContain('Select Agent');
      expect(agentPickerText).toContain('BUILTIN');
      expect(agentPickerText).toContain('native');
      expect(agentPickerText).toContain('pi');
      expect(agentPickerText).toContain('CONNECT');
      expect(agentPickerText).toContain('opencode');
      ctrl.tui.hideOverlay();

      // 2. One-click connect via `/agent opencode --global` auto-syncs into settings & switches active agent
      await ctrl.handleSubmit('$agent opencode --global');
      const settings = app.agents.getHarnixSettings();
      expect(settings.defaultKind).toBe('acp');
      expect(settings.acp.agents['opencode']?.enabled).toBe(true);

      // 3. $model now opens ACP-specific Model Picker probed from opencode
      capturedModal = undefined;
      await ctrl.handleSubmit('$model');
      expect(capturedModal).toBeDefined();
      const modelPickerText = stripAnsi(capturedModal!.render(100).join('\n'));
      expect(modelPickerText).toContain('Select Model (acp:opencode)');
      expect(modelPickerText).toContain('fake-model-a');
      expect(modelPickerText).toContain('fake-model-b');
      ctrl.tui.hideOverlay();

      // 4. Bare `/model fake-model-b` switches model on active acp:opencode
      await ctrl.handleSubmit('$model fake-model-b');
      const dockText = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(dockText).toContain('acp:opencode@fake-model-b');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('auto-discovers and connects antigravity on cold-start `/agent antigravity` before opening $agent', async () => {
    const orcHome = await makeTempDir('orc-agent-agy-cold-');
    const bridge = new FakeBridge();
    bridge.discoverLocalAcpAgents = async () => [
      {
        id: 'antigravity',
        name: 'Antigravity',
        description: 'Google Antigravity CLI (agy) with native ACP mode',
        status: 'ready',
        acpCommand: 'agy',
        acpArgs: ['acp'],
        resolvedCommand: '/home/test/.local/bin/agy',
        resolvedCliPath: '/home/test/.local/bin/agy',
        configDirFound: true,
        installHint: 'https://antigravity.google/docs/getting-started',
        canAutoInstall: false,
        suggestedEntry: {
          id: 'antigravity',
          name: 'Antigravity',
          enabled: true,
          command: '/home/test/.local/bin/agy',
          args: ['acp'],
          envPassthrough: ['PATH', 'HOME', 'LANG'],
          cwdPolicy: 'workspace',
          initTimeoutMs: 30000,
          promptTimeoutMs: 600000,
          idleTimeoutMs: 120000,
          permission: {
            mode: 'ask',
            allowRead: true,
            allowSearch: true,
            allowFetch: false,
            allowWrite: false,
            allowExecute: false,
          },
        },
      },
    ];
    bridge.probeAcpModels = async () => ({
      currentModelId: 'gemini-4-neon',
      availableModels: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
      source: 'config_option',
      configId: 'model',
    });

    const app = createOrcApp({ orcHome, homeDir: orcHome, bridge });
    try {
      const term = makeFakeTerminal();
      // Do NOT call refreshWorkspaceAndDiagnostics() or $agent first — simulate cold-start `/agent antigravity`
      const ctrl = new OrcTuiController(app, { cwd: orcHome, terminal: term });
      ctrl.tui.start();

      let capturedModal: FuzzyPickerModal<string> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<string>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      await ctrl.handleSubmit('$agent antigravity --global');
      const settings = app.agents.getHarnixSettings();
      expect(settings.defaultKind).toBe('acp');
      expect(settings.acp.defaultAgentId).toBe('antigravity');
      expect(settings.acp.agents['antigravity']?.enabled).toBe(true);
      expect(settings.acp.agents['antigravity']?.args).toEqual(['acp']);

      await ctrl.handleSubmit('$model');
      expect(capturedModal).toBeDefined();
      const modelPickerText = stripAnsi(capturedModal!.render(100).join('\n'));
      expect(modelPickerText).toContain('Select Model (acp:antigravity)');
      expect(modelPickerText).toContain('gemini-4-neon');
      expect(modelPickerText).toContain('gemini-4-carbon');
      ctrl.tui.hideOverlay();

      // After cold-start warmup / model resolution, composer dock displays acp:antigravity@gemini-4-neon
      const composerWide = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(composerWide).toContain('acp:antigravity@gemini-4-neon');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('displays ACP effective model in composer dock from disk cache (even if >24h old), live turns, cold-start warmup, and narrow widths without marking default as explicit override', async () => {
    const orcHome = await makeTempDir('orc-composer-acp-model-');
    const cacheDir = path.join(orcHome, 'cache');
    await fs.mkdir(cacheDir, { recursive: true });
    // Seed a >24h stale disk cache entry for antigravity (matching real-world expiry)
    await fs.writeFile(
      path.join(cacheDir, 'acp-models.json'),
      JSON.stringify({
        antigravity: {
          fetchedAt: '2020-01-01T00:00:00.000Z',
          state: {
            currentModelId: 'gemini-4-neon',
            availableModels: [
              { id: 'gemini-4-neon', name: 'Gemini Neon' },
              { id: 'gemini-4-carbon', name: 'Gemini Carbon' },
            ],
            source: 'config_option',
            configId: 'model',
          },
        },
      }),
      'utf8',
    );

    const bridge = new FakeBridge(async () => ({ text: 'live turn ok' }));
    let liveModelId: string | undefined;
    bridge.getCachedAcpModels = (acpAgentId) =>
      acpAgentId === 'antigravity' && liveModelId
        ? {
            currentModelId: liveModelId,
            availableModels: [
              { id: 'gemini-4-neon', name: 'Gemini Neon' },
              { id: 'gemini-4-carbon', name: 'Gemini Carbon' },
            ],
            source: 'config_option',
            configId: 'model',
          }
        : undefined;

    const app = createOrcApp({ orcHome, homeDir: orcHome, bridge });
    try {
      app.agents.upsertAcpAgent(
        {
          id: 'antigravity',
          name: 'Antigravity',
          enabled: true,
          command: '/usr/bin/env',
          args: ['agy', 'acp'],
          envPassthrough: ['PATH', 'HOME'],
          cwdPolicy: 'workspace',
          initTimeoutMs: 10000,
          promptTimeoutMs: 60000,
          idleTimeoutMs: 60000,
          permission: {
            mode: 'ask',
            allowRead: true,
            allowSearch: true,
            allowFetch: false,
            allowWrite: false,
            allowExecute: false,
          },
        },
        true,
      );
      app.agents.setDefaultHarnessKind('acp');

      const term = makeFakeTerminal();
      const ctrl = new OrcTuiController(app, { cwd: orcHome, terminal: term });
      ctrl.tui.start();

      // 1. Immediately on startup (no $model override, >24h disk cache), composer dock shows full agent@model
      const initialDock = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(initialDock).toContain('acp:antigravity@gemini-4-neon');

      // 2. Narrow split-pane width compacts prefix (`acp:` -> omitted) so model still stays visible instead of vanishing
      const narrowDock = stripAnsi(ctrl.composer.render(76).join('\n'));
      expect(narrowDock).toContain('antigravity@gemini-4-neon');

      // 3. Live ACP pool model immediately takes precedence over disk cache
      liveModelId = 'gemini-4-carbon';
      ctrl.refreshUi();
      const liveDock = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(liveDock).toContain('acp:antigravity@gemini-4-carbon');

      // 4. $model picker still recognizes no explicit override (default entry shows active badge)
      let capturedModal: FuzzyPickerModal<string> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<string>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      await ctrl.handleSubmit('$model');
      expect(capturedModal).toBeDefined();
      const pickerText = stripAnsi(capturedModal!.render(100).join('\n'));
      expect(pickerText).toContain('default (');
      ctrl.tui.hideOverlay();

      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});
