import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AcpAgentEntry } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectAcpUsageAdapter,
  detectProviderUsageAdapter,
  queryAcpAgentUsage,
  queryProviderUsage,
  sanitizeUsageError,
  type UsageAdapterDeps,
  type UsageExecFileFn,
  type UsageFetchFn,
} from '../src/adapters/usage/usage-adapters.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { COMMAND_PARITY_TABLE } from '../src/cli/command-parity.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission } from '../src/cli/tui/app.js';
import {
  ORC_SLASH_COMMANDS,
  OrcAutocompleteProvider,
} from '../src/cli/tui/commands.js';
import { isReadOnlyOrcSlashCommand } from '../src/domain/orc-command.js';
import type { ProviderConfig } from '../src/domain/types.js';
import {
  formatUsageReport,
  parseUsageCommandArgs,
  type UsageReport,
} from '../src/domain/usage-command.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain' },
  });
}

function makeAcpEntry(overrides: Partial<AcpAgentEntry> & { readonly id: string; readonly command: string }): AcpAgentEntry {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    enabled: overrides.enabled ?? true,
    command: overrides.command,
    args: overrides.args ?? [],
    envPassthrough: overrides.envPassthrough ?? [],
    cwdPolicy: overrides.cwdPolicy ?? 'workspace',
    initTimeoutMs: overrides.initTimeoutMs ?? 10_000,
    promptTimeoutMs: overrides.promptTimeoutMs ?? 0,
    idleTimeoutMs: overrides.idleTimeoutMs ?? 120_000,
    permission: overrides.permission ?? {
      mode: 'ask',
      allowRead: true,
      allowSearch: true,
      allowFetch: true,
      allowWrite: true,
      allowExecute: true,
    },
  };
}

function makeProvider(
  overrides: Partial<ProviderConfig> & { readonly id: string; readonly baseUrl: string },
): ProviderConfig {
  const now = '2026-12-30T00:00:00.000Z';
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    kind: overrides.kind ?? 'openai-compatible',
    baseUrl: overrides.baseUrl,
    defaultModel: overrides.defaultModel ?? 'default-model',
    models: overrides.models ?? ['default-model'],
    enabled: overrides.enabled ?? true,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...(overrides.apiKeyEnv ? { apiKeyEnv: overrides.apiKeyEnv } : {}),
    ...(overrides.secretRef ? { secretRef: overrides.secretRef } : {}),
  };
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '');

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
  }
  return out;
}

describe('s180: usage command parsing & formatting', () => {
  it('parses all supported scopes, targets, and flags', () => {
    expect(parseUsageCommandArgs('')).toEqual({
      scope: 'default',
      includeAll: false,
      onlyUsed: false,
      forceRefresh: false,
    });
    expect(parseUsageCommandArgs('all')).toEqual({
      scope: 'all',
      includeAll: true,
      onlyUsed: false,
      forceRefresh: false,
    });
    expect(parseUsageCommandArgs('--all --used --refresh')).toEqual({
      scope: 'all',
      includeAll: true,
      onlyUsed: true,
      forceRefresh: true,
    });
    expect(parseUsageCommandArgs('acp --active --no-cache')).toEqual({
      scope: 'agents',
      includeAll: false,
      onlyUsed: true,
      forceRefresh: true,
    });
    expect(parseUsageCommandArgs('providers --all')).toEqual({
      scope: 'providers',
      includeAll: true,
      onlyUsed: false,
      forceRefresh: false,
    });
    expect(parseUsageCommandArgs('local --days 14')).toEqual({
      scope: 'local',
      includeAll: false,
      onlyUsed: false,
      forceRefresh: false,
      days: 14,
    });
    expect(parseUsageCommandArgs('local --all')).toEqual({
      scope: 'local',
      includeAll: true,
      onlyUsed: false,
      forceRefresh: false,
    });
    expect(parseUsageCommandArgs('codex --days=3 --refresh')).toEqual({
      scope: 'target',
      targetId: 'codex',
      includeAll: false,
      onlyUsed: false,
      forceRefresh: true,
      days: 3,
    });
    expect(() => parseUsageCommandArgs('--days abc')).toThrow(/positive integer/iu);
    expect(() => parseUsageCommandArgs('--bogus')).toThrow(/Unknown option/iu);
  });

  it('formats ACP, provider windows/balances, errors, local stats, and hidden footer cleanly', () => {
    const now = new Date('2026-12-30T00:00:00.000Z');
    const reset3d17h = new Date(now.getTime() + (3 * 24 + 17) * 3_600_000).toISOString();

    const report: UsageReport = {
      scope: 'default',
      includeAll: false,
      onlyUsed: false,
      fetchedAt: now.toISOString(),
      cached: false,
      hiddenUnsupportedCount: 2,
      hiddenDisabledCount: 1,
      targets: [
        {
          id: 'codex',
          name: 'Codex',
          kind: 'acp',
          enabled: true,
          inUse: true,
          inUseRoles: ['default', 'oracle'],
          adapter: 'codex',
          status: 'ok',
          plan: 'plus',
          summary: '5h 80% left',
          windows: [
            {
              label: '7d',
              window: '7d',
              usedPercent: 38,
              remainingPercent: 62,
              resetAt: reset3d17h,
            },
          ],
          fetchedAt: now.toISOString(),
        },
        {
          id: 'gw-finite',
          name: 'Gateway Finite',
          kind: 'provider',
          enabled: true,
          inUse: true,
          inUseRoles: ['active'],
          adapter: 'new-api',
          status: 'ok',
          summary: '39.57/50.00 USD left',
          balance: {
            currency: 'USD',
            total: 50,
            used: 10.43,
            remaining: 39.57,
          },
          fetchedAt: now.toISOString(),
        },
        {
          id: 'gw-unlimited',
          name: 'Gateway Unlimited',
          kind: 'provider',
          enabled: true,
          inUse: false,
          adapter: 'new-api',
          status: 'ok',
          summary: 'Unlimited',
          balance: {
            currency: 'USD',
            unlimited: true,
            used: 12.34,
          },
          fetchedAt: now.toISOString(),
        },
        {
          id: 'opencode-inf',
          name: 'OpenCode Inference',
          kind: 'provider',
          enabled: true,
          inUse: false,
          adapter: 'opencode-inference',
          status: 'entitlement_error',
          summary: 'subscription ended',
          error: 'subscription ended',
          fetchedAt: now.toISOString(),
        },
      ],
    };

    const text = formatUsageReport(report, { now });
    expect(text).toContain('ACP Agents:');
    expect(text).toContain('* codex  [codex · plus] (default, oracle)');
    expect(text).toContain('62% left [██████░░░░]');
    expect(text).toContain('resets in 3d 17h');
    expect(text).toContain('Providers:');
    expect(text).toContain('$39.57 / $50.00 left');
    expect(text).toContain('Unlimited · used $12.34');
    expect(text).toContain('✗ entitlement: subscription ended');
    expect(text).toContain('Hidden: 2 unsupported, 1 disabled (use --all to show all)');
  });
});

describe('s180: ACP agent usage adapters', () => {
  it('parses Antigravity CLI usage --json groups/buckets', async () => {
    const execFileFn: UsageExecFileFn = async (file, args) => {
      expect(file).toBe('/usr/local/bin/agy');
      expect(args).toEqual(['usage', '--json']);
      return {
        stdout: JSON.stringify({
          command: {
            data: {
              plan: 'pro',
              groups: [
                {
                  label: 'Claude / GPT',
                  buckets: [
                    {
                      label: 'Claude',
                      remaining_fraction: 0.825,
                      reset_time: '2026-12-30T12:00:00.000Z',
                    },
                  ],
                },
              ],
            },
          },
        }),
        stderr: '',
      };
    };

    const res = await queryAcpAgentUsage(
      makeAcpEntry({ id: 'antigravity', command: '/usr/local/bin/agy' }),
      { execFileFn },
    );
    expect(res.status).toBe('ok');
    expect(res.adapter).toBe('antigravity');
    expect(res.plan).toBe('pro');
    expect(res.windows).toHaveLength(1);
    expect(res.windows?.[0]).toMatchObject({
      label: 'Claude / GPT',
      remainingPercent: 82.5,
      usedPercent: 17.5,
      resetAt: '2026-12-30T12:00:00.000Z',
    });
  });

  it('parses Codex OAuth usage with Unix seconds reset_at and ChatGPT-Account-Id', async () => {
    const home = await makeTempDir('orc-s180-codex-');
    await fs.mkdir(path.join(home, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: 'codex-secret-token-xyz',
          account_id: 'acct-123',
        },
      }),
    );

    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    const fetchFn: UsageFetchFn = async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return jsonResponse({
        plan_type: 'pro',
        rate_limit: {
          primary_window: {
            used_percent: 22.5,
            limit_window_seconds: 18000,
            reset_at: 1798624800, // Unix seconds
          },
          secondary_window: {
            used_percent: 40,
            limit_window_seconds: 604800,
            reset_at: 1799229600,
          },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          balance: '15.5',
        },
      });
    };

    const res = await queryAcpAgentUsage(makeAcpEntry({ id: 'codex', command: 'codex-acp' }), {
      homeDir: home,
      fetchFn,
    });
    expect(capturedUrl).toBe('https://chatgpt.com/backend-api/wham/usage');
    expect(capturedHeaders['Authorization']).toBe('Bearer codex-secret-token-xyz');
    expect(capturedHeaders['ChatGPT-Account-Id']).toBe('acct-123');
    expect(res.status).toBe('ok');
    expect(res.plan).toBe('pro');
    expect(res.windows).toEqual([
      {
        label: '5h',
        window: '5h',
        usedPercent: 22.5,
        remainingPercent: 77.5,
        resetAt: new Date(1798624800 * 1000).toISOString(),
      },
      {
        label: '7d',
        window: '7d',
        usedPercent: 40,
        remainingPercent: 60,
        resetAt: new Date(1799229600 * 1000).toISOString(),
      },
    ]);
    expect(res.balance).toEqual({ currency: 'USD', remaining: 15.5 });
  });

  it('supports Claude OAuth, Claude New-API settings fallback, and clean unsupported when unconfigured', async () => {
    // (a) OAuth credentials
    const homeOauth = await makeTempDir('orc-s180-claude-oauth-');
    await fs.mkdir(path.join(homeOauth, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(homeOauth, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: { accessToken: 'claude-oauth-token-123', subscriptionType: 'max' },
      }),
    );
    let betaHeader = '';
    const oauthFetch: UsageFetchFn = async (_url, init) => {
      betaHeader = ((init?.headers ?? {}) as Record<string, string>)['anthropic-beta'] ?? '';
      return jsonResponse({
        five_hour: { utilization: 31.4, resets_at: '2026-12-30T18:00:00.000Z' },
        seven_day: { utilization: 12.0, resets_at: '2027-01-04T00:00:00.000Z' },
      });
    };
    const oauthRes = await queryAcpAgentUsage(
      makeAcpEntry({ id: 'claude-code', command: 'claude' }),
      { homeDir: homeOauth, fetchFn: oauthFetch },
    );
    expect(betaHeader).toBe('oauth-2025-04-20');
    expect(oauthRes.status).toBe('ok');
    expect(oauthRes.plan).toBe('max');
    expect(oauthRes.windows?.[0]).toMatchObject({ label: '5h', usedPercent: 31.4, remainingPercent: 68.6 });
    expect(oauthRes.windows?.[1]).toMatchObject({ label: '7d', usedPercent: 12, remainingPercent: 88 });

    // (b) New-API fallback via ~/.claude/settings.json
    const homeGw = await makeTempDir('orc-s180-claude-gw-');
    await fs.mkdir(path.join(homeGw, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(homeGw, '.claude', 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.example.test/anthropic',
          ANTHROPIC_AUTH_TOKEN: ['sk', 'gateway', 'test', 'token', '9999'].join('-'),
        },
      }),
    );
    let probedUrl = '';
    const gwFetch: UsageFetchFn = async (url) => {
      probedUrl = String(url);
      return jsonResponse({
        code: true,
        data: {
          object: 'token_usage',
          unlimited_quota: false,
          total_granted: 25_000_000,
          total_used: 5_000_000,
          total_available: 20_000_000,
        },
      });
    };
    const gwRes = await queryAcpAgentUsage(
      makeAcpEntry({ id: 'claude-code', command: 'claude' }),
      { homeDir: homeGw, fetchFn: gwFetch },
    );
    expect(probedUrl).toBe('https://gateway.example.test/api/usage/token');
    expect(gwRes.status).toBe('ok');
    expect(gwRes.balance).toEqual({
      currency: 'USD',
      total: 50,
      used: 10,
      remaining: 40,
    });

    // (c) No credentials
    const homeEmpty = await makeTempDir('orc-s180-claude-empty-');
    const emptyRes = await queryAcpAgentUsage(
      makeAcpEntry({ id: 'claude-code', command: 'claude' }),
      { homeDir: homeEmpty },
    );
    expect(emptyRes.status).toBe('unsupported');
  });

  it('detects expired Kimi OAuth before network call and parses valid Kimi usage', async () => {
    const homeExpired = await makeTempDir('orc-s180-kimi-exp-');
    await fs.mkdir(path.join(homeExpired, '.kimi-code', 'credentials'), { recursive: true });
    await fs.writeFile(
      path.join(homeExpired, '.kimi-code', 'credentials', 'kimi-code.json'),
      JSON.stringify({
        access_token: 'kimi-expired-tok',
        expires_at: 1700000000, // in the past
      }),
    );
    let fetched = false;
    const expRes = await queryAcpAgentUsage(makeAcpEntry({ id: 'kimi', command: 'kimi' }), {
      homeDir: homeExpired,
      now: () => Date.parse('2026-12-30T00:00:00.000Z'),
      fetchFn: async () => {
        fetched = true;
        return jsonResponse({});
      },
    });
    expect(fetched).toBe(false);
    expect(expRes.status).toBe('auth_error');
    expect(expRes.error).toBe('OAuth token expired — re-login kimi');

    // Fallback path ~/.kimi/credentials/kimi-code.json + valid response
    const homeValid = await makeTempDir('orc-s180-kimi-ok-');
    await fs.mkdir(path.join(homeValid, '.kimi', 'credentials'), { recursive: true });
    await fs.writeFile(
      path.join(homeValid, '.kimi', 'credentials', 'kimi-code.json'),
      JSON.stringify({
        access_token: 'kimi-valid-tok',
        expires_at: Math.floor(Date.parse('2027-01-01T00:00:00.000Z') / 1000),
      }),
    );
    const okRes = await queryAcpAgentUsage(makeAcpEntry({ id: 'kimi', command: 'kimi' }), {
      homeDir: homeValid,
      now: () => Date.parse('2026-12-30T00:00:00.000Z'),
      fetchFn: async () =>
        jsonResponse({
          usages: {
            limit_5h: { used_ratio: 0.25, reset_at: '2026-12-30T05:00:00.000Z' },
          },
          booster_wallet: {
            combinedMoneyLeft: { priceInCents: 1250, currency: 'USD' },
          },
        }),
    });
    expect(okRes.status).toBe('ok');
    expect(okRes.windows?.[0]).toMatchObject({ label: '5h', usedPercent: 25, remainingPercent: 75 });
    expect(okRes.balance).toEqual({ currency: 'USD', remaining: 12.5 });
  });

  it('refreshes expired Kimi OAuth via refresh_token, persists atomically and recovers stale locks', async () => {
    const homeDir = await makeTempDir('orc-s180-kimi-refresh-');
    const credDir = path.join(homeDir, '.kimi-code', 'credentials');
    const credPath = path.join(credDir, 'kimi-code.json');
    await fs.mkdir(credDir, { recursive: true });
    await fs.writeFile(credPath, JSON.stringify({
      access_token: 'kimi-expired-tok',
      refresh_token: 'kimi-refresh-1',
      expires_at: 1700000000,
      scope: 'kimi-code',
      token_type: 'Bearer',
      expires_in: 900,
    }), { mode: 0o600 });

    // Simulate a crashed kimi process leaving a stale proper-lockfile directory behind.
    const lockDir = path.join(homeDir, '.kimi-code', 'oauth', 'kimi-code.lock');
    await fs.mkdir(lockDir, { recursive: true });
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, past, past);

    const nowMs = Date.parse('2026-12-30T00:00:00.000Z');
    const calls: Array<{ url: string; method?: string; body?: string; auth?: string }> = [];
    const res = await queryAcpAgentUsage(makeAcpEntry({ id: 'kimi', command: 'kimi' }), {
      homeDir,
      now: () => nowMs,
      fetchFn: async (url, init) => {
        const headers = new Headers(init?.headers);
        const bodyStr = typeof init?.body === 'string' ? init.body : undefined;
        calls.push({
          url: String(url),
          method: init?.method,
          ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          auth: headers.get('authorization') ?? undefined,
        });
        if (String(url).endsWith('/api/oauth/token')) {
          return jsonResponse({
            access_token: 'kimi-new-tok',
            refresh_token: 'kimi-new-refresh',
            expires_in: 900,
            token_type: 'Bearer',
            scope: 'kimi-code',
          });
        }
        return jsonResponse({
          usages: { limit_5h: { used_ratio: 0.4 } },
        });
      },
    });

    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe('https://auth.kimi.com/api/oauth/token');
    expect(calls[0]?.method).toBe('POST');
    const form = new URLSearchParams(calls[0]?.body);
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('kimi-refresh-1');
    expect(form.get('client_id')).toBe('17e5f671-d194-4dfb-9706-5516cb48c098');
    expect(calls[1]?.auth).toBe('Bearer kimi-new-tok');

    const saved = JSON.parse(await fs.readFile(credPath, 'utf8'));
    expect(saved).toMatchObject({
      access_token: 'kimi-new-tok',
      refresh_token: 'kimi-new-refresh',
      expires_at: Math.floor(nowMs / 1000) + 900,
      expires_in: 900,
    });
    expect((await fs.stat(credPath)).mode & 0o777).toBe(0o600);
    await expect(fs.stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retries Kimi usage once on 401 after refreshing and reports auth_error when refresh is rejected', async () => {
    const homeDir = await makeTempDir('orc-s180-kimi-401-');
    const credDir = path.join(homeDir, '.kimi-code', 'credentials');
    const credPath = path.join(credDir, 'kimi-code.json');
    await fs.mkdir(credDir, { recursive: true });
    await fs.writeFile(credPath, JSON.stringify({
      access_token: 'stale-unexpired-tok',
      refresh_token: 'refresh-401',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }));

    let usageCalls = 0;
    const okAfter401 = await queryAcpAgentUsage(makeAcpEntry({ id: 'kimi', command: 'kimi' }), {
      homeDir,
      fetchFn: async (url, init) => {
        if (String(url).endsWith('/api/oauth/token')) {
          return jsonResponse({ access_token: 'after-401-tok', refresh_token: 'refresh-402', expires_in: 900 });
        }
        usageCalls += 1;
        const token = new Headers(init?.headers).get('authorization');
        if (token === 'Bearer after-401-tok') {
          return jsonResponse({ usages: { limit_5h: { used_ratio: 0.1 } } });
        }
        return jsonResponse({ error: 'unauthorized' }, 401);
      },
    });
    expect(okAfter401.status).toBe('ok');
    expect(usageCalls).toBe(2);

    await fs.writeFile(credPath, JSON.stringify({
      access_token: 'expired-tok-2',
      refresh_token: 'revoked-refresh',
      expires_at: 1700000000,
    }));
    const rejected = await queryAcpAgentUsage(makeAcpEntry({ id: 'kimi', command: 'kimi' }), {
      homeDir,
      now: () => Date.parse('2026-12-30T00:00:00.000Z'),
      fetchFn: async (url) => {
        if (String(url).endsWith('/api/oauth/token')) {
          return jsonResponse({ error: 'invalid_grant' }, 401);
        }
        throw new Error('usage endpoint should not be called when refresh fails');
      },
    });
    expect(rejected.status).toBe('auth_error');
    expect(rejected.error).toContain('re-login kimi');
  });

  it('parses OpenCode local stats and Grok/Cursor CLI usage with clean unsupported degradation', async () => {
    // OpenCode stats
    const ocArgsSeen: string[][] = [];
    const ocExec: UsageExecFileFn = async (_file, args) => {
      ocArgsSeen.push([...args]);
      return {
        stdout: JSON.stringify({
          sessions: 14,
          prompts: 62,
          steps: 190,
          tokens: {
            input: 100_000,
            output: 25_000,
            reasoning: 5_000,
            cache: { read: 80_000, write: 10_000 },
          },
          cost: 2.75,
          activeDays: 4,
        }),
        stderr: '',
      };
    };
    const oc7d = await queryAcpAgentUsage(
      makeAcpEntry({ id: 'opencode', command: 'opencode' }),
      { execFileFn: ocExec },
      { days: 7 },
    );
    expect(ocArgsSeen[0]).toEqual(['stats', '--json', '--days', '7']);
    expect(oc7d.status).toBe('local_only');
    expect(oc7d.localStats).toMatchObject({
      days: 7,
      sessions: 14,
      prompts: 62,
      totalTokens: 220_000,
      cost: 2.75,
    });

    await queryAcpAgentUsage(
      makeAcpEntry({ id: 'opencode', command: 'opencode' }),
      { execFileFn: ocExec },
      { includeAllDays: true },
    );
    expect(ocArgsSeen[1]).toEqual(['stats', '--json', '--all']);

    // Grok valid JSON
    const grokOk = await queryAcpAgentUsage(makeAcpEntry({ id: 'grok', command: 'grok' }), {
      execFileFn: async () => ({
        stdout: JSON.stringify({
          status: 'ok',
          plan: 'supergrok',
          period: 'monthly',
          usedPercent: 34,
          resetsAt: '2027-01-01T00:00:00.000Z',
          payAsYouGo: { used: 4.2, limit: 20, currency: 'USD' },
        }),
        stderr: '',
      }),
    });
    expect(grokOk.status).toBe('ok');
    expect(grokOk.plan).toBe('supergrok');
    expect(grokOk.windows?.[0]).toMatchObject({ label: 'monthly', usedPercent: 34, remainingPercent: 66 });
    expect(grokOk.balance).toEqual({ currency: 'USD', total: 20, used: 4.2, remaining: 15.8 });

    // Cursor-agent failing CLI degrades cleanly to unsupported
    const cursorUnsupported = await queryAcpAgentUsage(
      makeAcpEntry({ id: 'cursor-agent', command: 'cursor-agent' }),
      {
        execFileFn: async () => {
          throw new Error('unknown subcommand: usage');
        },
      },
    );
    expect(cursorUnsupported.status).toBe('unsupported');

    // Unknown ACP agent does not spawn subprocesses
    let spawned = false;
    const unknownRes = await queryAcpAgentUsage(
      makeAcpEntry({ id: 'qodercli', command: 'qodercli' }),
      {
        execFileFn: async () => {
          spawned = true;
          return { stdout: '{}', stderr: '' };
        },
      },
    );
    expect(detectAcpUsageAdapter(makeAcpEntry({ id: 'qodercli', command: 'qodercli' })).supported).toBe(false);
    expect(spawned).toBe(false);
    expect(unknownRes.status).toBe('unsupported');
  });
});

describe('s180: Provider usage adapters & secret redaction', () => {
  it('parses Kimi Coding usages + limits fallback, MiniMax remaining%/0-count/ms, and Zhipu used%/ms', async () => {
    // Kimi Coding fallback to limits[] & usage
    const kimiFallback = await queryProviderUsage(
      makeProvider({ id: 'kimi', baseUrl: 'https://api.kimi.com/coding/v1' }),
      'kimi-key-123',
      {
        fetchFn: async (url) => {
          expect(String(url)).toBe('https://api.kimi.com/coding/v1/usages');
          return jsonResponse({
            limits: [
              {
                window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
                detail: { limit: '100', used: '20', remaining: '80', resetTime: '2026-12-30T10:00:00.000Z' },
              },
            ],
            usage: { limit: '1000', used: '100', remaining: '900' },
          });
        },
      },
    );
    expect(kimiFallback.status).toBe('ok');
    expect(kimiFallback.windows).toHaveLength(2);
    expect(kimiFallback.windows?.[0]).toMatchObject({
      label: '5h',
      usedPercent: 20,
      remainingPercent: 80,
      usedValue: 20,
      limitValue: 100,
      remainingValue: 80,
    });

    const kimiOverQuota = await queryProviderUsage(
      makeProvider({ id: 'kimi-over', baseUrl: 'https://api.kimi.com/coding/v1' }),
      'kimi-key-over',
      {
        fetchFn: async () =>
          jsonResponse({
            usages: {
              limit_5h: { used_ratio: 1.05, reset_at: '2026-12-30T10:00:00.000Z' },
            },
          }),
      },
    );
    expect(kimiOverQuota.status).toBe('ok');
    expect(kimiOverQuota.windows?.[0]).toMatchObject({
      label: '5h',
      usedPercent: 100,
      remainingPercent: 0,
    });

    // MiniMax Coding: remaining% (NOT used%), 0-count percentage-only windows, ms timestamps, non-video first
    const endMs = Date.parse('2026-12-30T15:00:00.000Z');
    const weekEndMs = Date.parse('2027-01-05T00:00:00.000Z');
    const mmRes = await queryProviderUsage(
      makeProvider({ id: 'minimax', baseUrl: 'https://api.minimaxi.com/anthropic' }),
      'mm-key-123',
      {
        fetchFn: async (url) => {
          expect(String(url)).toBe('https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains');
          return jsonResponse({
            base_resp: { status_code: 0, status_msg: 'success' },
            model_remains: [
              {
                model_name: 'video-01',
                current_interval_remaining_percent: 50,
                current_interval_total_count: 0,
                end_time: endMs,
              },
              {
                model_name: 'general',
                current_interval_remaining_percent: 87,
                current_interval_total_count: 0,
                current_weekly_remaining_percent: 64,
                current_weekly_total_count: 0,
                end_time: endMs,
                weekly_end_time: weekEndMs,
              },
            ],
          });
        },
      },
    );
    expect(mmRes.status).toBe('ok');
    expect(mmRes.windows?.[0]).toEqual({
      label: 'general 5h',
      window: '5h',
      remainingPercent: 87,
      usedPercent: 13,
      resetAt: new Date(endMs).toISOString(),
    });
    expect(mmRes.windows?.[1]).toEqual({
      label: 'general weekly',
      window: 'weekly',
      remainingPercent: 64,
      usedPercent: 36,
      resetAt: new Date(weekEndMs).toISOString(),
    });
    expect(mmRes.windows?.[2]?.label).toBe('video-01 5h');

    // Zhipu: percentage is USED %, nextResetTime is ms
    const zhipuResetMs = Date.parse('2026-12-30T20:00:00.000Z');
    const zhipuRes = await queryProviderUsage(
      makeProvider({ id: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' }),
      'zhipu-key-123',
      {
        fetchFn: async (url) => {
          expect(String(url)).toBe('https://open.bigmodel.cn/api/monitor/usage/quota/limit');
          return jsonResponse({
            success: true,
            code: 200,
            data: {
              level: 'Pro',
              limits: [
                { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 18, nextResetTime: zhipuResetMs },
                { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 42, nextResetTime: weekEndMs },
                {
                  type: 'TIME_LIMIT',
                  unit: 5,
                  percentage: 12,
                  currentValue: 12,
                  usage: 100,
                  remaining: 88,
                  nextResetTime: weekEndMs,
                },
              ],
            },
          });
        },
      },
    );
    expect(zhipuRes.status).toBe('ok');
    expect(zhipuRes.plan).toBe('Pro');
    expect(zhipuRes.windows).toEqual([
      {
        label: '5h',
        window: '5h',
        usedPercent: 18,
        remainingPercent: 82,
        resetAt: new Date(zhipuResetMs).toISOString(),
      },
      {
        label: 'weekly',
        window: 'weekly',
        usedPercent: 42,
        remainingPercent: 58,
        resetAt: new Date(weekEndMs).toISOString(),
      },
      {
        label: 'monthly tools',
        window: 'monthly',
        usedPercent: 12,
        remainingPercent: 88,
        usedValue: 12,
        limitValue: 100,
        remainingValue: 88,
        resetAt: new Date(weekEndMs).toISOString(),
      },
    ]);
  });

  it('parses DeepSeek, Moonshot, OpenRouter, OpenCode Inference 403, New-API finite/unlimited, and fast-path unsupported', async () => {
    // DeepSeek
    const ds = await queryProviderUsage(
      makeProvider({ id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }),
      'ds-key',
      {
        fetchFn: async () =>
          jsonResponse({
            is_available: true,
            balance_infos: [
              { currency: 'CNY', total_balance: '42.50', granted_balance: '10.00', topped_up_balance: '32.50' },
            ],
          }),
      },
    );
    expect(ds.status).toBe('ok');
    expect(ds.balance).toEqual({ currency: 'CNY', remaining: 42.5, granted: 10, toppedUp: 32.5 });

    // Moonshot
    const ms = await queryProviderUsage(
      makeProvider({ id: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1' }),
      'ms-key',
      {
        fetchFn: async () =>
          jsonResponse({
            data: { available_balance: 88.2, cash_balance: 80.0, voucher_balance: 8.2 },
          }),
      },
    );
    expect(ms.status).toBe('ok');
    expect(ms.balance).toEqual({ currency: 'CNY', remaining: 88.2, toppedUp: 80, granted: 8.2 });

    // OpenRouter
    const orRes = await queryProviderUsage(
      makeProvider({ id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' }),
      'or-key',
      {
        fetchFn: async (url) => {
          expect(String(url)).toBe('https://openrouter.ai/api/v1/key');
          return jsonResponse({
            data: { usage: 3.5, limit: 25, limit_remaining: 21.5, is_free_tier: false },
          });
        },
      },
    );
    expect(orRes.status).toBe('ok');
    expect(orRes.plan).toBe('paid');
    expect(orRes.balance).toEqual({ currency: 'USD', total: 25, used: 3.5, remaining: 21.5 });

    // OpenCode Inference 403 EntitlementError
    const ocInf = await queryProviderUsage(
      makeProvider({ id: 'opencode-inf', baseUrl: 'https://opencode.ai/inference/' }),
      'oc-key',
      {
        fetchFn: async (url) => {
          expect(String(url)).toBe('https://opencode.ai/inference/usage');
          return jsonResponse(
            { error: { type: 'EntitlementError', message: 'subscription ended' } },
            403,
          );
        },
      },
    );
    expect(ocInf.status).toBe('entitlement_error');
    expect(ocInf.error).toContain('subscription ended');

    // Generic New-API finite + unlimited + 404 unsupported
    const newApiFinite = await queryProviderUsage(
      makeProvider({ id: 'gw1', baseUrl: 'https://gateway.example.test/v1' }),
      'gw-key',
      {
        fetchFn: async () =>
          jsonResponse({
            code: true,
            data: {
              object: 'token_usage',
              unlimited_quota: false,
              total_granted: 25_000_000,
              total_used: 5_215_000,
              total_available: 19_785_000,
              expires_at: 1893456000,
            },
          }),
      },
    );
    expect(newApiFinite.status).toBe('ok');
    expect(newApiFinite.balance).toEqual({
      currency: 'USD',
      total: 50,
      used: 10.43,
      remaining: 39.57,
      expiresAt: new Date(1893456000 * 1000).toISOString(),
    });

    const newApiUnlimited = await queryProviderUsage(
      makeProvider({ id: 'gw2', baseUrl: 'https://gateway.example.test/v1' }),
      'gw-key',
      {
        fetchFn: async () =>
          jsonResponse({
            data: {
              object: 'token_usage',
              unlimited_quota: true,
              total_used: 6_170_000,
              expires_at: 0,
            },
          }),
      },
    );
    expect(newApiUnlimited.status).toBe('ok');
    expect(newApiUnlimited.balance).toEqual({
      currency: 'USD',
      unlimited: true,
      used: 12.34,
    });

    const newApi404 = await queryProviderUsage(
      makeProvider({ id: 'gw3', baseUrl: 'https://gateway.example.test/v1' }),
      'gw-key',
      { fetchFn: async () => textResponse('not found', 404) },
    );
    expect(newApi404.status).toBe('unsupported');

    // Fast-path unsupported hosts make ZERO network calls
    for (const url of [
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'https://ark.cn-beijing.volces.com/api/v3',
      'https://api.openai.com/v1',
      'https://api.anthropic.com/v1',
    ]) {
      let called = false;
      const p = makeProvider({ id: 'fast', baseUrl: url });
      expect(detectProviderUsageAdapter(p).supported).toBe(false);
      const res = await queryProviderUsage(p, 'key', {
        fetchFn: async () => {
          called = true;
          return jsonResponse({});
        },
      });
      expect(called).toBe(false);
      expect(res.status).toBe('unsupported');
    }
  });

  it('redacts API keys, Bearer tokens, and JWTs from error messages', async () => {
    const secretKey = ['sk', 'super', 'secret', 'value', '987654321'].join('-');
    const jwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiJ1c2VyMTIzIn0',
      'signaturepart123',
    ].join('.');
    const sanitized = sanitizeUsageError(
      `Authorization: Bearer ${secretKey} failed with token ${jwt}`,
      [secretKey],
    );
    expect(sanitized).not.toContain(secretKey);
    expect(sanitized).not.toContain(jwt);
    expect(sanitized).toContain('[REDACTED]');

    const errRes = await queryProviderUsage(
      makeProvider({ id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }),
      secretKey,
      {
        fetchFn: async () => {
          throw new Error(`Request rejected for Bearer ${secretKey}`);
        },
      },
    );
    expect(errRes.status).toBe('error');
    expect(errRes.error).not.toContain(secretKey);
    expect(errRes.summary).not.toContain(secretKey);
  });
});

describe('s180: SQLite local token breakdown, UsageService & surface parity', () => {
  it('aggregates local token usage from SQLite runs by harness/agent/model and filters by domain & sinceIso', async () => {
    const dir = await makeTempDir('orc-s180-sqlite-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const domA = app.domains.getActive();
      const domB = app.domains.create({ slug: 'other', name: 'Other' });
      const sesA = app.store.createSession({ domainId: domA.id, kind: 'main', title: 'Main', cwd: dir });
      const sesB = app.store.createSession({ domainId: domB.id, kind: 'main', title: 'Other', cwd: dir });

      const r1 = app.store.createRun({
        sessionId: sesA.id,
        harnessKind: 'native',
        agentRef: 'native:deepseek',
        model: 'deepseek-chat',
      });
      app.store.finishRun(r1.id, {
        status: 'completed',
        usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, turns: 1, toolCalls: 2 },
      });

      const r2 = app.store.createRun({
        sessionId: sesA.id,
        harnessKind: 'native',
        agentRef: 'native:deepseek',
        model: 'deepseek-chat',
      });
      app.store.finishRun(r2.id, {
        status: 'completed',
        usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600, turns: 1, toolCalls: 1 },
      });

      const r3 = app.store.createRun({
        sessionId: sesB.id,
        harnessKind: 'acp',
        agentRef: 'acp:codex',
        model: 'gpt-5',
      });
      app.store.finishRun(r3.id, {
        status: 'completed',
        usage: { inputTokens: 4000, outputTokens: 500, totalTokens: 4500, turns: 2, toolCalls: 0 },
      });

      const globalBreakdown = app.store.getGlobalTokenUsageBreakdown();
      expect(globalBreakdown.total.totalTokens).toBe(6300);
      expect(globalBreakdown.total.runCount).toBe(3);
      expect(globalBreakdown.rows).toHaveLength(2);
      expect(globalBreakdown.rows[0]?.agentRef).toBe('acp:codex');
      expect(globalBreakdown.rows[1]?.agentRef).toBe('native:deepseek');
      expect(globalBreakdown.rows[1]?.stats.runCount).toBe(2);

      const domOnly = app.store.getGlobalTokenUsageBreakdown({ domainId: domA.id });
      expect(domOnly.total.totalTokens).toBe(1800);
      expect(domOnly.rows).toHaveLength(1);

      const futureOnly = app.store.getGlobalTokenUsageBreakdown({
        sinceIso: '2099-01-01T00:00:00.000Z',
      });
      expect(futureOnly.total.runCount).toBe(0);
      expect(futureOnly.rows).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('S-182 Stage 1: getFixedWindowUsageReport supports explicit [start,end] windows, cold/warm, explicit unknown usage, activity/handoff counts, externalContext separation, and zero DB writes', async () => {
    const dir = await makeTempDir('orc-s182-fixed-window-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const domA = app.domains.getActive();
      const domB = app.domains.create({ slug: 'other-fw', name: 'Other FW' });
      const ws = app.workSessions.createWorkSession({
        title: 'Fixed window baseline',
        goal: 'Measure token and activity metrics in fixed window',
      });
      const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Task 1',
        roleId: 'fixer',
      });
      const t2 = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Task 2',
        roleId: 'fixer',
      });
      const workerSes = app.store.createSession({
        domainId: domA.id,
        kind: 'task_worker',
        workSessionId: ws.id,
        sessionTaskId: t1.id,
        title: 'Shared worker',
        cwd: dir,
      });
      const otherDomSes = app.store.createSession({
        domainId: domB.id,
        kind: 'main',
        title: 'Other domain main',
        cwd: dir,
      });

      const setRunTimes = (runId: string, startedAt: string, finishedAt: string): void => {
        app.store.db
          .prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?')
          .run(startedAt, finishedAt, runId);
      };

      // Pre-window run on ws.transcriptSessionId (09:00) so the 10:05 orchestrator run inside window is classified warm
      const rPre = app.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'acp',
        agentRef: 'acp:codex',
        model: 'gpt-5',
      });
      app.store.finishRun(rPre.id, {
        status: 'completed',
        usage: { inputTokens: 9_000, outputTokens: 500, totalTokens: 9_500 },
      });
      setRunTimes(rPre.id, '2026-12-30T09:00:00.000Z', '2026-12-30T09:01:00.000Z');

      // In-window warm orchestrator run (10:05) with tool/wait/approval run_events
      const rOrch = app.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'acp',
        agentRef: 'acp:codex',
        model: 'gpt-5',
      });
      app.store.finishRun(rOrch.id, {
        status: 'completed',
        usage: {
          inputTokens: 20_000,
          cacheReadTokens: 15_000,
          outputTokens: 600,
          thoughtTokens: 400,
          totalTokens: 21_000,
          turns: 2,
          toolCalls: 4,
        },
      });
      setRunTimes(rOrch.id, '2026-12-30T10:05:00.000Z', '2026-12-30T10:06:00.000Z');
      app.store.appendRunEvent(rOrch.id, 'tool.started', { toolName: 'task_dispatch' });
      app.store.appendRunEvent(rOrch.id, 'tool.started', { toolName: 'task_wait' });
      app.store.appendRunEvent(rOrch.id, 'tool.started', { toolName: 'mcp__orc__task_wait' });
      app.store.appendRunEvent(rOrch.id, 'tool.started', {
        toolName: 'call_mcp_tool',
        input: { ToolName: 'task_wait' },
      });
      app.store.appendRunEvent(rOrch.id, 'permission.requested', {
        requestId: 'perm_1',
        toolName: 'run_command',
      });
      app.store.appendRunEvent(rOrch.id, 'permission.resolved', {
        requestId: 'perm_1',
        decision: { outcome: 'allow' },
      });

      // In-window cold task run on workerSes (10:10) with Anthropic exclusive usage
      const rTask1 = app.store.createRun({
        sessionId: workerSes.id,
        workSessionId: ws.id,
        sessionTaskId: t1.id,
        harnessKind: 'native',
        agentRef: 'native:anthropic',
        model: 'claude-sonnet',
      });
      app.store.finishRun(rTask1.id, {
        status: 'completed',
        usage: {
          inputTokens: 1_500,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 2_500,
          outputTokens: 500,
          totalTokens: 14_500,
          turns: 1,
          toolCalls: 2,
        },
      });
      setRunTimes(rTask1.id, '2026-12-30T10:10:00.000Z', '2026-12-30T10:11:00.000Z');

      // In-window warm task run on same workerSes (10:20) with token-less usage (explicit unknown, NEVER 0-filled)
      const rTask2Unknown = app.store.createRun({
        sessionId: workerSes.id,
        workSessionId: ws.id,
        sessionTaskId: t2.id,
        harnessKind: 'native',
        agentRef: 'native:anthropic',
        model: 'claude-sonnet',
      });
      app.store.finishRun(rTask2Unknown.id, {
        status: 'completed',
        usage: { turns: 1, toolCalls: 3 },
      });
      setRunTimes(rTask2Unknown.id, '2026-12-30T10:20:00.000Z', '2026-12-30T10:21:00.000Z');

      // In-window externalContext delegation run (10:25) — must be separated
      const rDlg = app.store.createRun({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        harnessKind: 'native',
        agentRef: 'native:deepseek',
        model: 'deepseek-chat',
      });
      app.store.finishRun(rDlg.id, {
        status: 'completed',
        usage: {
          inputTokens: 5_000,
          outputTokens: 300,
          totalTokens: 5_300,
          externalContext: true,
        },
      });
      setRunTimes(rDlg.id, '2026-12-30T10:25:00.000Z', '2026-12-30T10:26:00.000Z');
      app.store.appendRunEvent(rDlg.id, 'tool.started', { toolName: 'read_file' });

      // Boundary run at exact endIso (11:00) in other domain
      const rBoundary = app.store.createRun({
        sessionId: otherDomSes.id,
        harnessKind: 'native',
        agentRef: 'native:openai',
        model: 'gpt-4o',
      });
      app.store.finishRun(rBoundary.id, {
        status: 'completed',
        usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 },
      });
      setRunTimes(rBoundary.id, '2026-12-30T11:00:00.000Z', '2026-12-30T11:00:30.000Z');

      // Handoffs: 1 llm + 1 heuristic inside window, 1 outside window
      const h1 = app.store.createSessionHandoff({
        domainId: domA.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'H1',
        summaryMarkdown: 'LLM handoff',
        summarySource: 'llm',
        durationMs: 1_000,
      });
      const h2 = app.store.createSessionHandoff({
        domainId: domA.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'H2',
        summaryMarkdown: 'Heuristic handoff',
        summarySource: 'heuristic',
        durationMs: 100,
      });
      const hOut = app.store.createSessionHandoff({
        domainId: domA.id,
        workSessionId: ws.id,
        workSessionStatus: 'done',
        outcome: 'done',
        headline: 'HOut',
        summaryMarkdown: 'Outside window',
        summarySource: 'llm',
        durationMs: 500,
      });
      app.store.db
        .prepare('UPDATE session_handoffs SET created_at = ? WHERE id = ?')
        .run('2026-12-30T10:15:00.000Z', h1.id);
      app.store.db
        .prepare('UPDATE session_handoffs SET created_at = ? WHERE id = ?')
        .run('2026-12-30T10:30:00.000Z', h2.id);
      app.store.db
        .prepare('UPDATE session_handoffs SET created_at = ? WHERE id = ?')
        .run('2026-12-30T12:00:00.000Z', hOut.id);

      // Snapshot DB state before read-only queries
      const snapshotDb = () => ({
        runs: app.store.db.prepare('SELECT * FROM runs ORDER BY id').all(),
        events: app.store.db.prepare('SELECT * FROM run_events ORDER BY id').all(),
        handoffs: app.store.db.prepare('SELECT * FROM session_handoffs ORDER BY id').all(),
        tasks: app.store.db.prepare('SELECT * FROM session_tasks ORDER BY id').all(),
        sessions: app.store.db.prepare('SELECT * FROM sessions ORDER BY id').all(),
      });
      const beforeSnap = snapshotDb();

      // 1. Inclusive fixed window [10:00, 11:00] across all domains
      const report = app.usage.getFixedWindowUsageReport({
        startIso: '2026-12-30T10:00:00.000Z',
        endIso: '2026-12-30T11:00:00.000Z',
      });
      expect(report.window).toEqual({
        startIso: '2026-12-30T10:00:00.000Z',
        endIso: '2026-12-30T11:00:00.000Z',
        endExclusive: false,
      });

      // Primary includes rOrch (21k, warm), rTask1 (14.5k, cold), rTask2Unknown (unknown, warm), rBoundary (1.2k, cold)
      expect(report.primary).toMatchObject({
        totalRunCount: 4,
        knownUsageRunCount: 3,
        unknownUsageRunCount: 1,
        usageCoverage: 'partial',
        inputTokens: 20_000 + 14_000 + 1_000,
        uncachedInputTokens: 5_000 + 1_500 + 1_000,
        cacheReadTokens: 15_000 + 10_000,
        cacheWriteTokens: 2_500,
        outputTokens: 600 + 500 + 200,
        thoughtTokens: 400,
        totalTokens: 21_000 + 14_500 + 1_200,
      });

      // externalContext delegation strictly separated
      expect(report.delegations).toMatchObject({
        totalRunCount: 1,
        knownUsageRunCount: 1,
        unknownUsageRunCount: 0,
        usageCoverage: 'complete',
        totalTokens: 5_300,
      });
      expect(report.delegationGroups).toHaveLength(1);
      expect(report.delegationGroups[0]).toMatchObject({
        category: 'delegation',
        externalContext: true,
        contextWarmth: 'cold',
        agentRef: 'native:deepseek',
        model: 'deepseek-chat',
      });
      expect(report.delegationActivity).toEqual({
        toolCalls: 1,
        waitCalls: 0,
        approvalRequests: 0,
      });

      // Cold vs warm breakdown (pre-window rPre made rOrch warm!)
      expect(report.byContextWarmth.cold).toMatchObject({
        totalRunCount: 2,
        knownUsageRunCount: 2,
        unknownUsageRunCount: 0,
        usageCoverage: 'complete',
        totalTokens: 14_500 + 1_200,
      });
      expect(report.byContextWarmth.warm).toMatchObject({
        totalRunCount: 2,
        knownUsageRunCount: 1,
        unknownUsageRunCount: 1,
        usageCoverage: 'partial',
        totalTokens: 21_000,
      });

      // Unknown-only group (warm native:anthropic claude-sonnet) has explicit null token metrics, NEVER 0-filled
      const unknownGroup = report.groups.find(
        (g) => g.category === 'task' && g.contextWarmth === 'warm',
      );
      expect(unknownGroup).toBeDefined();
      expect(unknownGroup?.metrics).toEqual({
        totalRunCount: 1,
        knownUsageRunCount: 0,
        unknownUsageRunCount: 1,
        usageCoverage: 'unknown',
        inputTokens: null,
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        thoughtTokens: null,
        totalTokens: null,
      });
      expect(unknownGroup?.activity.toolCalls).toBe(3);

      // Activity & handoff counts
      expect(report.activity).toEqual({
        toolCalls: 4 + 2 + 3,
        waitCalls: 3, // task_wait + mcp__orc__task_wait + call_mcp_tool(ToolName=task_wait)
        approvalRequests: 1, // permission.requested + permission.resolved not double-counted
      });
      expect(report.handoffs).toEqual({ total: 2, llm: 1, heuristic: 1 });

      // 2. Half-open window [10:00, 11:00) excludes rBoundary at exact 11:00
      const halfOpen = app.usage.getFixedWindowUsageReport({
        startIso: '2026-12-30T10:00:00.000Z',
        endIso: '2026-12-30T11:00:00.000Z',
        endExclusive: true,
      });
      expect(halfOpen.primary.totalRunCount).toBe(3);
      expect(halfOpen.primary.totalTokens).toBe(21_000 + 14_500);

      // 3. Filter by workSessionId and sessionTaskId
      const wsOnly = app.usage.getFixedWindowUsageReport({
        startIso: '2026-12-30T10:00:00.000Z',
        endIso: '2026-12-30T11:00:00.000Z',
        workSessionId: ws.id,
      });
      expect(wsOnly.primary.totalRunCount).toBe(3);
      expect(wsOnly.handoffs).toEqual({ total: 2, llm: 1, heuristic: 1 });

      const task2Only = app.usage.getFixedWindowUsageReport({
        startIso: '2026-12-30T10:00:00.000Z',
        endIso: '2026-12-30T11:00:00.000Z',
        sessionTaskId: t2.id,
      });
      expect(task2Only.primary.usageCoverage).toBe('unknown');
      expect(task2Only.primary.totalTokens).toBeNull();
      expect(task2Only.byContextWarmth.warm.totalRunCount).toBe(1);
      expect(task2Only.handoffs).toEqual({ total: 0, llm: 0, heuristic: 0 });

      // 4. Invalid window validation
      expect(() =>
        app.usage.getFixedWindowUsageReport({
          startIso: '2026-12-30T12:00:00.000Z',
          endIso: '2026-12-30T10:00:00.000Z',
        }),
      ).toThrow(/startIso.*must be <= endIso/iu);
      expect(() =>
        app.usage.getFixedWindowUsageReport({ startIso: 'not-a-timestamp' }),
      ).toThrow(/Invalid startIso/iu);

      // 5. Verify zero historical DB writes
      const afterSnap = snapshotDb();
      expect(afterSnap).toEqual(beforeSnap);
    } finally {
      await app.close();
    }
  });

  it('computes inUse attribution, caches with 60s TTL, respects --refresh, and filters scopes in UsageService', async () => {
    const dir = await makeTempDir('orc-s180-service-');
    let fetchCount = 0;
    let fakeNow = Date.parse('2026-12-30T10:00:00.000Z');

    const adapterDeps: UsageAdapterDeps = {
      homeDir: dir,
      now: () => fakeNow,
      fetchFn: async (url) => {
        fetchCount += 1;
        if (String(url).includes('deepseek')) {
          return jsonResponse({
            is_available: true,
            balance_infos: [{ currency: 'CNY', total_balance: '100.00' }],
          });
        }
        return textResponse('not found', 404);
      },
    };

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(),
      usageAdapterDeps: adapterDeps,
    });
    try {
      app.agents.addProvider({
        id: 'deepseek',
        name: 'DeepSeek',
        kind: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-chat',
        apiKey: 'ds-test-key',
      });
      app.agents.addProvider({
        id: 'openai-direct',
        name: 'OpenAI Direct',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'oa-test-key',
      });
      app.agents.addProvider({
        id: 'disabled-gw',
        name: 'Disabled Gateway',
        kind: 'openai-compatible',
        baseUrl: 'https://gateway.example.test/v1',
        defaultModel: 'm1',
        apiKey: 'gw-test-key',
        enabled: false,
      });
      app.agents.useProvider('deepseek');
      app.agents.setDefaultHarnessKind('native');
      app.roles.setRoleBinding(
        'fixer',
        { harnessKind: 'native', providerId: 'deepseek', model: 'deepseek-chat' },
        { skipValidation: true },
      );

      // Default query hides fast-path unsupported & disabled and attributes inUse roles
      const first = await app.usage.queryUsage({});
      expect(first.cached).toBe(false);
      expect(first.hiddenUnsupportedCount).toBeGreaterThanOrEqual(1);
      expect(first.hiddenDisabledCount).toBeGreaterThanOrEqual(1);
      const dsTarget = first.targets.find((t) => t.id === 'deepseek');
      expect(dsTarget).toBeDefined();
      expect(dsTarget?.inUse).toBe(true);
      expect(dsTarget?.inUseRoles).toEqual(expect.arrayContaining(['default', 'active', 'fixer']));
      expect(fetchCount).toBe(1);

      // Second query within 60s hits cache
      fakeNow += 10_000;
      const second = await app.usage.queryUsage({});
      expect(second.cached).toBe(true);
      expect(fetchCount).toBe(1);

      // --refresh bypasses cache
      const refreshed = await app.usage.queryUsage({ forceRefresh: true });
      expect(refreshed.cached).toBe(false);
      expect(fetchCount).toBe(2);

      // --all reveals unsupported & disabled targets
      const allRep = await app.usage.queryUsage({ scope: 'all', includeAll: true });
      expect(allRep.hiddenDisabledCount).toBe(0);
      expect(allRep.hiddenUnsupportedCount).toBe(0);
      expect(allRep.targets.some((t) => t.id === 'openai-direct' && t.status === 'unsupported')).toBe(true);
      expect(allRep.targets.some((t) => t.id === 'disabled-gw' && t.status === 'disabled')).toBe(true);

      // --used filters to in-use only
      const usedOnly = await app.usage.queryUsage({ includeAll: true, onlyUsed: true });
      expect(usedOnly.targets.every((t) => t.inUse)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('propagates AbortSignal cancellation without polluting the 60s TTL cache', async () => {
    const dir = await makeTempDir('orc-s180-abort-');
    let fetchCalls = 0;
    const adapterDeps: UsageAdapterDeps = {
      homeDir: dir,
      fetchFn: async (_url, init) => {
        fetchCalls += 1;
        if (init?.signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        if (fetchCalls === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                const err = new Error('caller aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          });
        }
        return jsonResponse({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '55.00' }],
        });
      },
      execFileFn: async (_file, _args, opts) => {
        if (opts.signal?.aborted) {
          const err = new Error('exec aborted');
          err.name = 'AbortError';
          throw err;
        }
        return {
          stdout: JSON.stringify({ status: 'ok', plan: 'Pro', period: 'monthly', usedPercent: 10 }),
          stderr: '',
        };
      },
    };

    // Direct cursor-agent abort rethrows instead of degrading to unsupported
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      queryAcpAgentUsage(makeAcpEntry({ id: 'cursor-agent', command: 'cursor-agent' }), adapterDeps, {
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(),
      usageAdapterDeps: adapterDeps,
    });
    try {
      app.agents.addProvider({
        id: 'deepseek',
        name: 'DeepSeek',
        kind: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-chat',
        apiKey: 'ds-abort-test-key',
      });

      const controller = new AbortController();
      const firstPromise = app.usage.queryUsage({ scope: 'providers', signal: controller.signal });
      setTimeout(() => controller.abort(), 15);
      await expect(firstPromise).rejects.toMatchObject({ name: 'AbortError' });

      // Follow-up query without --refresh must NOT get a stale cached error from the aborted call
      const recovered = await app.usage.queryUsage({ scope: 'providers' });
      expect(recovered.cached).toBe(false);
      expect(fetchCalls).toBe(2);
      const ds = recovered.targets.find((t) => t.id === 'deepseek');
      expect(ds?.status).toBe('ok');
      expect(ds?.balance?.remaining).toBe(55);
    } finally {
      await app.close();
    }
  });

  it('verifies command parity, readonly whitelist, busy submission, autocomplete, CLI usage --json, and REPL $usage', async () => {
    // 1. Parity table & ORC_SLASH_COMMANDS
    expect(ORC_SLASH_COMMANDS.some((c) => c.name === 'usage')).toBe(true);
    const parityEntry = COMMAND_PARITY_TABLE.find((c) => c.name === 'usage');
    expect(parityEntry).toMatchObject({ name: 'usage', surface: 'tui_and_repl' });

    // 2. Readonly whitelist
    expect(isReadOnlyOrcSlashCommand('$usage')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$usage codex --refresh')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$usage local --days 7')).toBe(true);

    // 3. Busy submission classification
    expect(classifyBusySubmission('$usage')).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$usage local --all')).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });

    // 4. Autocomplete for $usage
    const ac = new OrcAutocompleteProvider({
      activeMode: 'main',
      cwd: process.cwd(),
      skills: [],
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['default'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: ['deepseek', 'zhipu'],
      acpAgentIds: ['codex', 'antigravity'],
    });
    const suggestions = await ac.getSuggestions(['$usage '], 0, 7, {
      signal: new AbortController().signal,
    });
    const values = (suggestions?.items ?? []).map((i) => i.value);
    expect(values).toEqual(
      expect.arrayContaining(['all', 'agents', 'providers', 'local', '--used', '--refresh', 'codex', 'deepseek']),
    );

    // 5. CLI buildCli() usage --json smoke test
    const dir = await makeTempDir('orc-s180-cli-');
    const cli = buildCli(() =>
      createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge: new FakeBridge(),
        usageAdapterDeps: { homeDir: dir },
      }),
    );
    const jsonOut = await captureStdout(async () => {
      await cli.parseAsync(['node', 'orc', 'usage', 'local', '--json']);
    });
    const parsedJson = JSON.parse(jsonOut) as UsageReport;
    expect(parsedJson.scope).toBe('local');
    expect(parsedJson.localUsage).toBeDefined();
    expect(parsedJson.localUsage?.total.runCount).toBe(0);

    // 5b. CLI buildCli() handles target names containing spaces cleanly
    const spacedCli = buildCli(() => {
      const a = createOrcApp({
        dbPath: ':memory:',
        homeDir: dir,
        bridge: new FakeBridge(),
        usageAdapterDeps: {
          homeDir: dir,
          fetchFn: async () =>
            jsonResponse({
              data: {
                object: 'token_usage',
                unlimited_quota: true,
                total_used: 500_000,
              },
            }),
        },
      });
      a.agents.addProvider({
        id: 'my-gw',
        name: 'My Custom Gateway',
        kind: 'openai-compatible',
        baseUrl: 'https://gateway.example.test/v1',
        defaultModel: 'm1',
        apiKey: 'gw-space-test-key',
      });
      return a;
    });
    const spacedOut = await captureStdout(async () => {
      await spacedCli.parseAsync(['node', 'orc', 'usage', 'My Custom Gateway', '--json']);
    });
    const spacedReport = JSON.parse(spacedOut) as UsageReport;
    expect(spacedReport.scope).toBe('target');
    expect(spacedReport.targetId).toBe('My Custom Gateway');
    expect(spacedReport.targets[0]?.id).toBe('my-gw');
    expect(spacedReport.targets[0]?.status).toBe('ok');

    // 6. Plain REPL $usage local smoke test
    const replApp = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(),
      usageAdapterDeps: { homeDir: dir },
    });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      let replOut = '';
      let promptCount = 0;
      output.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('>')) promptCount += 1;
      });
      const origOut = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut += String(chunk);
        return true;
      }) as typeof process.stdout.write;
      try {
        const replPromise = startChatRepl(replApp, { cwd: dir, input, output });
        const deadline = Date.now() + 4000;
        while (promptCount < 1 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        const before = promptCount;
        input.write('$usage local\n');
        while (
          (promptCount <= before || !stripAnsi(replOut).includes('Local Token Usage')) &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(stripAnsi(replOut)).toContain('Local Token Usage');
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origOut;
      }
    } finally {
      await replApp.close();
    }
  });
});
