import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  mapSenvProfileToOrcTarget,
  parseSenvCredentialRef,
  parseSenvProviderListAliases,
  parseSenvProviderShowOutput,
  SenvProviderLoader,
  type SenvCommandRunner,
} from '../src/adapters/senv/senv-provider-loader.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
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

const SAMPLE_LIST = [
  'gateway\thttps://llm-gateway.example.com/v1\t模型数 3\t默认 deepseek-chat\t形态 -\t形态地址 chat=- responses=- anthropic=-\t目录 -\tFirst line of multi-line note',
  'Second continuation line without tabs should be ignored',
  'anthropic-hub\thttps://anth.example.com/v1\t模型数 2\t默认 claude-sonnet-4\t形态 anthropic\t形态地址 chat=- responses=- anthropic=https://anth.example.com\t目录 anthropic\tAnthropic profile',
].join('\n');

const SAMPLE_SHOW_GATEWAY = [
  '别名：gateway',
  'Base URL：https://llm-gateway.example.com/v1',
  '凭据引用：text:llm-keys/gateway',
  '目录 provider：-',
  '接入形态：-',
  '形态地址：chat=https://llm-gateway.example.com/v1 responses=- anthropic=https://llm-gateway.example.com/anthropic',
  '模型（3）：deepseek-chat, gpt-4o, kimi-k2',
  '模型信息：',
  '  deepseek-chat: context=128000 output=8192',
  '默认模型：deepseek-chat',
  '后台模型：deepseek-chat',
  '说明：Line 1',
  'Line 2',
].join('\n');

const SAMPLE_SHOW_ANTHROPIC = [
  '别名：anthropic-hub',
  'Base URL：https://anth.example.com/v1',
  '凭据引用：env:prod/ANTHROPIC_KEY',
  '目录 provider：anthropic',
  '接入形态：anthropic',
  '形态地址：chat=- responses=- anthropic=https://anth.example.com',
  '模型（2）：claude-sonnet-4, claude-haiku-4',
  '默认模型：claude-sonnet-4',
  '说明：Anthropic profile',
].join('\n');

function createFakeSenvRunner(): { runner: SenvCommandRunner; syncCalls: string[][] } {
  const syncCalls: string[][] = [];
  const runner: SenvCommandRunner = {
    async runAsync(args) {
      if (args.join(' ') === 'ai provider list') return SAMPLE_LIST;
      if (args.join(' ') === 'ai provider show gateway') return SAMPLE_SHOW_GATEWAY;
      if (args.join(' ') === 'ai provider show anthropic-hub') return SAMPLE_SHOW_ANTHROPIC;
      throw new Error(`Unexpected async args: ${args.join(' ')}`);
    },
    runSync(args) {
      syncCalls.push([...args]);
      if (args.join(' ') === 'text get -g llm-keys gateway') return 'fake-senv-gateway-key\n';
      if (args.join(' ') === 'env get -g prod ANTHROPIC_KEY') return 'fake-senv-anth-key\n';
      throw new Error(`Unexpected sync args: ${args.join(' ')}`);
    },
  };
  return { runner, syncCalls };
}

describe('senv AI provider integration', () => {
  it('parses multi-line list output, show profiles, shape URLs and credential references', () => {
    expect(parseSenvProviderListAliases(SAMPLE_LIST)).toEqual(['gateway', 'anthropic-hub']);

    const gw = parseSenvProviderShowOutput(SAMPLE_SHOW_GATEWAY);
    expect(gw.alias).toBe('gateway');
    expect(gw.baseUrl).toBe('https://llm-gateway.example.com/v1');
    expect(gw.credentialRef).toBe('text:llm-keys/gateway');
    expect(gw.models).toEqual(['deepseek-chat', 'gpt-4o', 'kimi-k2']);
    expect(gw.defaultModel).toBe('deepseek-chat');
    expect(gw.shapeUrls.anthropic).toBe('https://llm-gateway.example.com/anthropic');
    expect(mapSenvProfileToOrcTarget(gw)).toEqual({
      kind: 'openai-compatible',
      baseUrl: 'https://llm-gateway.example.com/v1',
    });
    expect(mapSenvProfileToOrcTarget(gw, 'anthropic')).toEqual({
      kind: 'anthropic',
      baseUrl: 'https://llm-gateway.example.com/anthropic',
    });

    const anth = parseSenvProviderShowOutput(SAMPLE_SHOW_ANTHROPIC);
    expect(mapSenvProfileToOrcTarget(anth)).toEqual({
      kind: 'anthropic',
      baseUrl: 'https://anth.example.com',
    });

    expect(parseSenvCredentialRef('senv:text:llm-keys/gateway')).toEqual({
      source: 'text',
      group: 'llm-keys',
      key: 'gateway',
    });
    expect(parseSenvCredentialRef('senv:env:prod/ANTHROPIC_KEY')).toEqual({
      source: 'env',
      group: 'prod',
      key: 'ANTHROPIC_KEY',
    });
  });

  it('syncs providers from senv with zero plaintext key persistence and resolves credentials on demand with caching', async () => {
    const orcHome = await makeTempDir('orc-senv-home-');
    const { runner, syncCalls } = createFakeSenvRunner();
    const loader = new SenvProviderLoader(runner);

    const app = createOrcApp({ orcHome, senvLoader: loader, bridge: new FakeBridge() });
    try {
      const res = await app.agents.syncProvidersFromSenv();
      expect(res.synced).toHaveLength(2);

      const gw = app.agents.getProvider('senv-gateway');
      const anth = app.agents.getProvider('senv-anthropic-hub');
      expect(gw?.kind).toBe('openai-compatible');
      expect(gw?.defaultModel).toBe('deepseek-chat');
      expect(gw?.models).toEqual(['deepseek-chat', 'gpt-4o', 'kimi-k2']);
      expect(gw?.secretRef).toBe('senv:text:llm-keys/gateway');

      expect(anth?.kind).toBe('anthropic');
      expect(anth?.baseUrl).toBe('https://anth.example.com');
      expect(anth?.secretRef).toBe('senv:env:prod/ANTHROPIC_KEY');

      // Verify zero plaintext secret written to secrets.json
      const secretsPath = path.join(orcHome, 'secrets.json');
      await expect(fs.access(secretsPath)).rejects.toThrow();

      // Verify on-demand credential resolution + in-memory cache
      expect(app.secrets.resolveProviderApiKey({ secretRef: gw!.secretRef })).toBe(
        'fake-senv-gateway-key',
      );
      expect(app.secrets.resolveProviderApiKey({ secretRef: gw!.secretRef })).toBe(
        'fake-senv-gateway-key',
      );
      expect(app.secrets.resolveProviderApiKey({ secretRef: anth!.secretRef })).toBe(
        'fake-senv-anth-key',
      );
      expect(syncCalls).toEqual([
        ['text', 'get', '-g', 'llm-keys', 'gateway'],
        ['env', 'get', '-g', 'prod', 'ANTHROPIC_KEY'],
      ]);

      // Diagnostics sees both senv providers as ready
      const domain = app.domains.resolve('personal');
      const diag = app.diagnostics.inspect({ domain });
      expect(diag.readyProviderCount).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('supports /senv sync inside Mission Deck TUI', async () => {
    const orcHome = await makeTempDir('orc-senv-tui-');
    const { runner } = createFakeSenvRunner();
    const loader = new SenvProviderLoader(runner);
    const app = createOrcApp({ orcHome, senvLoader: loader, bridge: new FakeBridge() });
    try {
      const ctrl = new OrcTuiController(app, {
        cwd: orcHome,
        terminal: {
          columns: 120,
          rows: 36,
          kittyProtocolActive: false,
          start() {},
          stop() {},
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
        },
      });
      await ctrl.handleSubmit('/senv sync gateway');
      expect(app.agents.getProvider('senv-gateway')?.defaultModel).toBe('deepseek-chat');
      expect(app.agents.getProvider('senv-anthropic-hub')).toBeUndefined();
      ctrl.stop();
    } finally {
      await app.close();
    }
  });
});
