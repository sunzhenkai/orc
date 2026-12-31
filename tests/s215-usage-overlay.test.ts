import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import type { QueryUsageOptions } from '../src/app/usage-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { UsageOverlayComponent } from '../src/cli/tui/components/usage-overlay.js';
import {
  type LocalTokenUsageReport,
  type UsageReport,
  type UsageTargetReport,
} from '../src/domain/usage-command.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

class MemoryTerminal implements Terminal {
  columns = 110;
  rows = 32;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
  }
  stop(): void {
    this.onInput = undefined;
  }
  sendInput(data: string): void {
    this.onInput?.(data);
  }
  drainInput(): Promise<void> {
    return Promise.resolve();
  }
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

const FIXED_NOW = new Date('2026-12-31T00:00:00.000Z');
const RESET_IN_2D_5H = new Date(FIXED_NOW.getTime() + (2 * 24 + 5) * 3_600_000).toISOString();
const RESET_IN_4H = new Date(FIXED_NOW.getTime() + 4 * 3_600_000).toISOString();

function makeSampleTargets(): UsageTargetReport[] {
  return [
    {
      id: 'antigravity',
      name: 'Antigravity',
      kind: 'acp',
      enabled: true,
      inUse: true,
      inUseRoles: [
        'default',
        'orchestrator',
        'explorer',
        'oracle',
        'reviewer',
        'council:neon',
        'council:carbon',
        'designer',
        'fixer',
        'helper',
        'preset:agy',
      ],
      adapter: 'antigravity',
      status: 'ok',
      plan: 'Pro',
      summary: 'Weekly 32.3% left',
      windows: [
        {
          label: 'Gemini Models (Weekly Limit Remaining)',
          window: '7d',
          remainingPercent: 32.3,
          usedPercent: 67.7,
          resetAt: RESET_IN_2D_5H,
        },
        {
          label: 'Gemini Models (Five Hour Limit Remaining)',
          window: '5h',
          remainingPercent: 92.4,
          usedPercent: 7.6,
          resetAt: RESET_IN_4H,
        },
        {
          label: 'Critical Window',
          window: '1h',
          remainingPercent: 12,
          usedPercent: 88,
          usedValue: 88,
          limitValue: 100,
          remainingValue: 12,
          unit: 'req',
        },
      ],
      fetchedAt: FIXED_NOW.toISOString(),
      latencyMs: 142,
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      kind: 'acp',
      enabled: true,
      inUse: false,
      adapter: 'opencode',
      status: 'local_only',
      summary: 'local stats',
      localStats: {
        days: 7,
        sessions: 3,
        prompts: 5,
        steps: 19,
        activeDays: 2,
        inputTokens: 12000,
        outputTokens: 3000,
        totalTokens: 15000,
        cost: 0.42,
        currency: 'USD',
      },
      fetchedAt: FIXED_NOW.toISOString(),
    },
    {
      id: 'gateway',
      name: 'Gateway Credits',
      kind: 'provider',
      enabled: true,
      inUse: true,
      inUseRoles: ['fallback'],
      adapter: 'new-api',
      status: 'ok',
      summary: '$39.57 / $50.00 left',
      balance: {
        currency: 'USD',
        unlimited: false,
        total: 50,
        used: 10.43,
        remaining: 39.57,
        granted: 20,
        toppedUp: 30,
        expiresAt: '2027-06-30T00:00:00.000Z',
      },
      fetchedAt: FIXED_NOW.toISOString(),
      latencyMs: 88,
    },
    {
      id: 'kimi-broken',
      name: 'Kimi Broken',
      kind: 'provider',
      enabled: true,
      inUse: false,
      adapter: 'kimi-coding',
      status: 'auth_error',
      summary: 'unauthorized',
      error: 'OAuth token expired — re-login kimi',
      fetchedAt: FIXED_NOW.toISOString(),
    },
    {
      id: 'plain-provider',
      name: 'Plain Provider',
      kind: 'provider',
      enabled: true,
      inUse: false,
      adapter: 'custom',
      status: 'ok',
      summary: 'Healthy endpoint with no structured metrics.',
      fetchedAt: FIXED_NOW.toISOString(),
    },
  ];
}

function makeSampleReport(overrides?: Partial<UsageReport>): UsageReport {
  return {
    scope: 'default',
    includeAll: false,
    onlyUsed: false,
    fetchedAt: FIXED_NOW.toISOString(),
    cached: false,
    targets: makeSampleTargets(),
    hiddenUnsupportedCount: 2,
    hiddenDisabledCount: 1,
    ...overrides,
  };
}

function makeSampleLocalUsage(): LocalTokenUsageReport {
  return {
    days: 7,
    windowLabel: 'last 7d',
    total: {
      inputTokens: 120_000,
      uncachedInputTokens: 25_000,
      outputTokens: 22_000,
      totalTokens: 142_000,
      cacheReadTokens: 95_000,
      cacheWriteTokens: 0,
      thoughtTokens: 4_000,
      cacheHitRate: 95_000 / 120_000,
      turns: 18,
      toolCalls: 9,
      runCount: 6,
    },
    runBreakdown: {
      totalRuns: 6,
      completedRuns: 5,
      failedRuns: 1,
      cancelledRuns: 0,
      runningRuns: 0,
      retryRuns: 2,
      waitCalls: 3,
      missingUsageRuns: 0,
    },
    costSummary: {
      pricingVersion: 'orc-pricing-2026-12-v1',
      currency: 'USD',
      status: 'verified',
      verifiableCostUsd: 1.25,
      pricedRowCount: 2,
      unpricedRowCount: 0,
      unpricedModels: [],
    },
    topDrivers: [
      {
        kind: 'task',
        label: 'S-215 implement usage modal',
        agentRef: 'native:openai',
        model: 'gpt-5',
        totalTokens: 90_000,
        runCount: 4,
        failedRuns: 1,
        retryRuns: 2,
        costStatus: 'verified',
        verifiableCostUsd: 0.95,
      },
    ],
    rows: [
      {
        harnessKind: 'native',
        agentRef: 'native:openai',
        model: 'gpt-5',
        stats: {
          inputTokens: 100_000,
          uncachedInputTokens: 20_000,
          outputTokens: 20_000,
          totalTokens: 120_000,
          cacheReadTokens: 80_000,
          cacheWriteTokens: 0,
          thoughtTokens: 3_000,
          cacheHitRate: 0.8,
          turns: 12,
          toolCalls: 6,
          runCount: 4,
        },
        costStatus: 'verified',
        verifiableCostUsd: 1.05,
      },
      {
        harnessKind: 'native',
        agentRef: 'native:claude',
        model: 'custom-unpriced',
        stats: {
          inputTokens: 20_000,
          uncachedInputTokens: 5_000,
          outputTokens: 2_000,
          totalTokens: 22_000,
          cacheReadTokens: 15_000,
          cacheWriteTokens: 0,
          thoughtTokens: 1_000,
          cacheHitRate: 0.75,
          turns: 6,
          toolCalls: 3,
          runCount: 2,
        },
        costStatus: 'unpriced',
        verifiableCostUsd: null,
      },
    ],
    budgetWarning: {
      workSessionId: 'ws-1',
      sessionCode: 'S-215',
      thresholdUsd: 1.0,
      verifiableCostUsd: 1.25,
      pricingVersion: 'orc-pricing-2026-12-v1',
      costStatus: 'verified',
      triggeredAt: FIXED_NOW.toISOString(),
      topDrivers: [],
      message: 'Session S-215 exceeded budget $1.00 (actual $1.25)',
    },
    generatedAt: FIXED_NOW.toISOString(),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('s215: UsageOverlayComponent unit tests', () => {
  it('renders loading and error states cleanly with fixed height and exact width', () => {
    const onChange = vi.fn();
    const modal = new UsageOverlayComponent({
      loading: true,
      onClose: () => {},
      onChange,
      now: () => FIXED_NOW,
    });
    modal.setMaxHeightProvider(() => 18);

    expect(modal.isLoading()).toBe(true);
    const loadingLines = modal.render(80);
    expect(loadingLines.length).toBe(18);
    for (const line of loadingLines) {
      expect(visibleWidth(line)).toBe(80);
    }
    expect(stripAnsi(loadingLines.join('\n'))).toContain('Loading usage quotas…');

    modal.setError('Network unreachable');
    expect(modal.isLoading()).toBe(false);
    expect(modal.getError()).toBe('Network unreachable');
    const errorLines = modal.render(80);
    expect(errorLines.length).toBe(18);
    for (const line of errorLines) {
      expect(visibleWidth(line)).toBe(80);
    }
    const errText = stripAnsi(errorLines.join('\n'));
    expect(errText).toContain('Usage query failed');
    expect(errText).toContain('Network unreachable');
    modal.dispose();
  });

  it('renders Overview grouped sections, status icons, quotas, hidden hint, and supports cursor + Enter jump', () => {
    const modal = new UsageOverlayComponent({
      report: makeSampleReport(),
      onClose: () => {},
      onChange: () => {},
      now: () => FIXED_NOW,
    });
    modal.setMaxHeightProvider(() => 22);

    const rendered = stripAnsi(modal.render(100).join('\n'));
    expect(rendered).toContain('ACP Agents');
    expect(rendered).toContain('Providers');
    expect(rendered).toContain('●*antigravity');
    expect(rendered).toContain('32.3% left');
    expect(rendered).toContain('resets in 2d 5h');
    expect(rendered).toContain('opencode');
    expect(rendered).toContain('local (7d): 3 sessions · 5 prompts');
    expect(rendered).toContain('$39.57 / $50.00 left');
    expect(rendered).toContain('auth: OAuth token expired');
    expect(rendered).toContain('Hidden: 2 unsupported, 1 disabled (press a to show all)');

    // Move cursor down twice (antigravity -> opencode -> gateway) and press Enter
    expect(modal.getOverviewSelectedIndex()).toBe(0);
    modal.handleInput('\x1b[B');
    expect(modal.getOverviewSelectedIndex()).toBe(1);
    modal.handleInput('j');
    expect(modal.getOverviewSelectedIndex()).toBe(2);
    modal.handleInput('\r');
    expect(modal.getActiveTabId()).toBe('target:gateway');
    modal.dispose();
  });

  it('supports Tab/Shift+Tab/Left/Right/h/l and 1-9 direct jumps with wrapping', () => {
    const modal = new UsageOverlayComponent({
      report: makeSampleReport(),
      onClose: () => {},
      onChange: () => {},
      now: () => FIXED_NOW,
    });

    // Tabs: 0=overview, 1=antigravity, 2=opencode, 3=gateway, 4=kimi-broken, 5=plain-provider, 6=local
    expect(modal.getTabs().length).toBe(7);
    expect(modal.getActiveTabIndex()).toBe(0);

    modal.handleInput('\t');
    expect(modal.getActiveTabIndex()).toBe(1);
    modal.handleInput('\x1b[C'); // Right
    expect(modal.getActiveTabIndex()).toBe(2);
    modal.handleInput('l');
    expect(modal.getActiveTabIndex()).toBe(3);

    modal.handleInput('\x1b[Z'); // Shift+Tab
    expect(modal.getActiveTabIndex()).toBe(2);
    modal.handleInput('\x1b[D'); // Left
    expect(modal.getActiveTabIndex()).toBe(1);
    modal.handleInput('h');
    expect(modal.getActiveTabIndex()).toBe(0);

    // Wrap backwards from 0 -> last (local)
    modal.handleInput('h');
    expect(modal.getActiveTabId()).toBe('local');
    // Wrap forwards from last -> 0 (overview)
    modal.handleInput('l');
    expect(modal.getActiveTabId()).toBe('overview');

    // Direct 1-9 jumps
    modal.handleInput('4');
    expect(modal.getActiveTabIndex()).toBe(3);
    expect(modal.getActiveTabId()).toBe('target:gateway');
    modal.handleInput('7');
    expect(modal.getActiveTabId()).toBe('local');
    modal.handleInput('9'); // out of range -> ignored
    expect(modal.getActiveTabId()).toBe('local');
    modal.handleInput('1');
    expect(modal.getActiveTabId()).toBe('overview');
    modal.dispose();
  });

  it('supports initialScope=local and initialScope=target matching', () => {
    const localModal = new UsageOverlayComponent({
      initialScope: 'local',
      report: makeSampleReport({ scope: 'local', targets: [] }),
      localUsage: makeSampleLocalUsage(),
      onClose: () => {},
      onChange: () => {},
      now: () => FIXED_NOW,
    });
    expect(localModal.getActiveTabId()).toBe('local');
    localModal.dispose();

    const targetModal = new UsageOverlayComponent({
      initialScope: 'target',
      initialTargetId: 'gateway',
      report: makeSampleReport(),
      onClose: () => {},
      onChange: () => {},
      now: () => FIXED_NOW,
    });
    expect(targetModal.getActiveTabId()).toBe('target:gateway');
    targetModal.dispose();
  });

  it('windows the horizontal tab bar with ‹ and › when many providers exist', () => {
    const manyTargets: UsageTargetReport[] = Array.from({ length: 14 }, (_, i) => ({
      id: `provider-num-${i + 1}`,
      name: `Provider ${i + 1}`,
      kind: 'provider',
      enabled: true,
      inUse: i === 0,
      adapter: 'custom',
      status: 'ok',
      summary: 'ok',
      fetchedAt: FIXED_NOW.toISOString(),
    }));
    const modal = new UsageOverlayComponent({
      report: makeSampleReport({ targets: manyTargets }),
      onClose: () => {},
      onChange: () => {},
      now: () => FIXED_NOW,
    });
    modal.setMaxHeightProvider(() => 18);

    // At tab 0 on width 64 -> right overflow › should appear, not left ‹
    const firstLines = modal.render(64);
    expect(firstLines.length).toBe(18);
    expect(visibleWidth(firstLines[1]!)).toBe(64);
    const firstTabBar = stripAnsi(firstLines[1]!);
    expect(firstTabBar).toContain('›');
    expect(firstTabBar).not.toContain('‹');

    // Move to middle tab -> both ‹ and › should appear
    for (let i = 0; i < 7; i += 1) modal.handleInput('\t');
    const midLines = modal.render(64);
    expect(visibleWidth(midLines[1]!)).toBe(64);
    const midTabBar = stripAnsi(midLines[1]!);
    expect(midTabBar).toContain('‹');
    expect(midTabBar).toContain('›');
    expect(midTabBar).toContain('provider-num-7');

    // Move to Local (last tab) -> left ‹ should appear, not right ›
    modal.handleInput('h'); // go somewhere, then jump to overview and wrap back to local
    while (modal.getActiveTabId() !== 'local') modal.handleInput('\t');
    const lastLines = modal.render(64);
    expect(visibleWidth(lastLines[1]!)).toBe(64);
    const lastTabBar = stripAnsi(lastLines[1]!);
    expect(lastTabBar).toContain('‹');
    expect(lastTabBar).not.toContain('›');
    expect(lastTabBar).toContain('Local');
    modal.dispose();
  });

  it('renders rich detail tabs (color bars, wrapped inUseRoles, balance, localStats, auth_error, summary fallback)', () => {
    const modal = new UsageOverlayComponent({
      report: makeSampleReport(),
      onClose: () => {},
      onChange: () => {},
      now: () => FIXED_NOW,
    });
    modal.setMaxHeightProvider(() => 30);

    // 1. Antigravity: windows + color codes + wrapped inUseRoles
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';
    let agyRaw = '';
    try {
      modal.handleInput('2');
      expect(modal.getActiveTabId()).toBe('target:antigravity');
      agyRaw = modal.render(70).join('\n');
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
    const agyText = stripAnsi(agyRaw);
    expect(agyText).toContain('Antigravity');
    expect(agyText).toContain('ACP Agent');
    expect(agyText).toContain('142ms');
    expect(agyText).toContain('In Use');
    expect(agyText).toContain('orchestrator');
    expect(agyText).toContain('preset:agy');
    expect(agyText).toContain('32.3% left'); // amber (20-49%)
    expect(agyText).toContain('92.4% left'); // green (>=50%)
    expect(agyText).toContain('12% left'); // red (<20%)
    expect(agyText).toContain('88/100 req used (12 left)');
    expect(agyRaw).toContain('\x1b[38;2;251;191;36m'); // amber
    expect(agyRaw).toContain('\x1b[38;2;52;211;153m'); // green
    expect(agyRaw).toContain('\x1b[38;2;248;113;113m'); // red

    // 2. OpenCode: localStats
    modal.handleInput('3');
    const ocText = stripAnsi(modal.render(80).join('\n'));
    expect(ocText).toContain('Local Stats');
    expect(ocText).toContain('Sessions');
    expect(ocText).toContain('ActiveDays');
    expect(ocText).toContain('$0.42');

    // 3. Gateway: Balance
    modal.handleInput('4');
    const gwText = stripAnsi(modal.render(80).join('\n'));
    expect(gwText).toContain('Balance');
    expect(gwText).toContain('$39.57');
    expect(gwText).toContain('$10.43');
    expect(gwText).toContain('$50.00');
    expect(gwText).toContain('$20.00');
    expect(gwText).toContain('$30.00');
    expect(gwText).toContain('2027-06-30');

    // 4. Kimi Broken: auth_error block
    modal.handleInput('5');
    const kimiText = stripAnsi(modal.render(80).join('\n'));
    expect(kimiText).toContain('Authentication Error');
    expect(kimiText).toContain('OAuth token expired — re-login kimi');
    expect(kimiText).toContain('re-login');

    // 5. Plain Provider: summary fallback
    modal.handleInput('6');
    const plainText = stripAnsi(modal.render(80).join('\n'));
    expect(plainText).toContain('Summary');
    expect(plainText).toContain('Healthy endpoint with no structured metrics.');
    modal.dispose();
  });

  it('lazily loads Local tab via onLoadLocal and renders all local usage sections', () => {
    const onLoadLocal = vi.fn();
    const modal = new UsageOverlayComponent({
      report: makeSampleReport(),
      onClose: () => {},
      onChange: () => {},
      onLoadLocal,
      now: () => FIXED_NOW,
    });
    modal.setMaxHeightProvider(() => 34);

    expect(onLoadLocal).not.toHaveBeenCalled();
    modal.handleInput('7'); // Local tab
    expect(modal.getActiveTabId()).toBe('local');
    expect(onLoadLocal).toHaveBeenCalledTimes(1);
    expect(modal.isLocalLoading()).toBe(true);
    expect(stripAnsi(modal.render(90).join('\n'))).toContain('Loading local token usage…');

    modal.setLocalUsage(makeSampleLocalUsage());
    expect(modal.isLocalLoading()).toBe(false);
    const text = stripAnsi(modal.render(90).join('\n'));
    expect(text).toContain('Local Token Usage');
    expect(text).toContain('Budget Warning');
    expect(text).toContain('exceeded budget $1.00');
    expect(text).toContain('Total Tokens');
    expect(text).toContain('142.0k total');
    expect(text).toContain('Run Breakdown');
    expect(text).toContain('failed=1');
    expect(text).toContain('Cost Summary');
    expect(text).toContain('$1.25 (verified)');
    expect(text).toContain('Top Cost Drivers');
    expect(text).toContain('S-215 implement usage modal');
    expect(text).toContain('Breakdown by Agent / Model');
    expect(text).toContain('custom-unpriced');
    expect(text).toContain('unpriced');

    // Switching away and back does NOT re-invoke onLoadLocal once loaded
    modal.handleInput('1');
    modal.handleInput('7');
    expect(onLoadLocal).toHaveBeenCalledTimes(1);
    modal.dispose();
  });

  it('handles refresh without blanking data, a/u toggles, scrolling + mouse wheel, Esc/q close, and idempotent dispose', () => {
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    const onOptionsChange = vi.fn();
    const onDispose = vi.fn();

    const modal = new UsageOverlayComponent({
      report: makeSampleReport({ cached: true }),
      onClose,
      onChange: () => {},
      onRefresh,
      onOptionsChange,
      onDispose,
      now: () => FIXED_NOW,
    });
    modal.setMaxHeightProvider(() => 10);

    // Refresh preserves existing report and displays refreshing…
    modal.handleInput('r');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(modal.isRefreshing()).toBe(true);
    const refreshingText = stripAnsi(modal.render(90).join('\n'));
    expect(refreshingText).toContain('refreshing…');
    expect(refreshingText).toContain('antigravity'); // NOT blanked!

    // Toggles includeAll (a) and onlyUsed (u)
    modal.handleInput('a');
    expect(modal.getIncludeAll()).toBe(true);
    expect(onOptionsChange).toHaveBeenLastCalledWith({ includeAll: true, onlyUsed: false });
    modal.handleInput('U');
    expect(modal.getOnlyUsed()).toBe(true);
    expect(onOptionsChange).toHaveBeenLastCalledWith({ includeAll: true, onlyUsed: true });

    // Scrolling & mouse wheel on detail tab
    modal.handleInput('2'); // antigravity detail (long)
    modal.render(70);
    expect(modal.getScrollOffset()).toBe(0);
    modal.handleInput('j');
    expect(modal.getScrollOffset()).toBe(1);
    modal.handleInput('\x1b[6~'); // PageDown
    expect(modal.getScrollOffset()).toBeGreaterThan(1);
    modal.handleInput('G');
    const bottomOffset = modal.getScrollOffset();
    expect(bottomOffset).toBeGreaterThan(1);
    modal.handleInput('\x1b[<64;20;5M'); // SGR mouse wheel_up
    expect(modal.getScrollOffset()).toBeLessThan(bottomOffset);
    modal.handleInput('\x1b[<65;20;5M'); // SGR mouse wheel_down
    expect(modal.getScrollOffset()).toBeGreaterThan(0);
    modal.handleInput('g');
    expect(modal.getScrollOffset()).toBe(0);

    // Key repeat on Esc/q is ignored; normal Esc/q closes and dispose fires once
    modal.handleInput('\x1b[27;1;113:2u'); // kitty repeat 'q' -> ignore (or release)
    modal.handleInput('\x1b');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDispose).toHaveBeenCalledTimes(1);
    modal.dispose();
    expect(onDispose).toHaveBeenCalledTimes(1);
  });

  it('maintains exact fixed height and fitWidth invariants across narrow/short viewports', () => {
    const heights = [6, 7, 8, 12, 20] as const;
    const widths = [24, 36, 52, 72] as const;
    for (const maxHeight of heights) {
      for (const width of widths) {
        const modal = new UsageOverlayComponent({
          report: makeSampleReport(),
          localUsage: makeSampleLocalUsage(),
          onClose: () => {},
          onChange: () => {},
          now: () => FIXED_NOW,
        });
        modal.setMaxHeightProvider(() => maxHeight);

        for (let i = 0; i < modal.getTabs().length; i += 1) {
          if (i > 0) modal.handleInput('\t');
          const lines = modal.render(width);
          expect(lines.length, `tab=${i} w=${width} h=${maxHeight}`).toBe(maxHeight);
          for (const line of lines) {
            expect(visibleWidth(line), `tab=${i} w=${width} h=${maxHeight}`).toBe(width);
          }
          expect(stripAnsi(lines[0]!).startsWith('╭')).toBe(true);
          expect(stripAnsi(lines[lines.length - 1]!).startsWith('╰')).toBe(true);
        }
        modal.dispose();
      }
    }
  });
});

describe('s215: OrcTuiController $usage modal integration', () => {
  it('opens UsageOverlayComponent without dumping into feed, routes wheel, and aborts on close', async () => {
    const dir = await makeTempDir('orc-s215-tui-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);

      const signals: AbortSignal[] = [];
      const calls: QueryUsageOptions[] = [];
      let resolveFirst!: (report: UsageReport) => void;
      const firstPromise = new Promise<UsageReport>((resolve) => {
        resolveFirst = resolve;
      });

      const querySpy = vi
        .spyOn(app.usage, 'queryUsage')
        .mockImplementation((opts: QueryUsageOptions = {}) => {
          calls.push(opts);
          if (opts.signal) signals.push(opts.signal);
          if (opts.scope === 'local') {
            return Promise.resolve({
              scope: 'local',
              includeAll: false,
              onlyUsed: false,
              fetchedAt: FIXED_NOW.toISOString(),
              cached: false,
              targets: [],
              hiddenUnsupportedCount: 0,
              hiddenDisabledCount: 0,
              localUsage: makeSampleLocalUsage(),
            });
          }
          if (calls.filter((c) => c.scope !== 'local').length === 1) {
            return firstPromise;
          }
          return Promise.resolve(makeSampleReport({ cached: false }));
        });

      const term = new MemoryTerminal();
      term.columns = 100;
      term.rows = 24;
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();
      try {
        await ctrl.handleSubmit('$usage');
        const overlay = ctrl.getUsageOverlay();
        expect(overlay).toBeDefined();
        expect(overlay!.isLoading()).toBe(true);
        expect(ctrl.tui.hasOverlay()).toBe(true);

        // Should NOT dump usage report text into chat feed
        const feedTextBefore = stripAnsi(ctrl.feed.render(80).join('\n'));
        expect(feedTextBefore).not.toContain('Querying provider & ACP agent usage');
        expect(feedTextBefore).not.toContain('Gemini Models');

        // Resolve initial async query
        resolveFirst(makeSampleReport({ cached: true }));
        await waitFor(() => !overlay!.isLoading());
        expect(overlay!.getTabs().length).toBe(7);

        // Chat feed still has no dumped usage report
        const feedTextAfter = stripAnsi(ctrl.feed.render(80).join('\n'));
        expect(feedTextAfter).not.toContain('Gemini Models');
        expect(feedTextAfter).not.toContain('Usage (cached)');

        // Live terminal mouse wheel routes to activeUsageOverlay
        expect(overlay!.getOverviewSelectedIndex()).toBe(0);
        term.sendInput('\x1b[<65;40;8M'); // wheel_down
        expect(overlay!.getOverviewSelectedIndex()).toBe(1);
        term.sendInput('\x1b[<64;40;8M'); // wheel_up
        expect(overlay!.getOverviewSelectedIndex()).toBe(0);

        // Switching to Local tab triggers lazy local query
        term.sendInput('7');
        await waitFor(() => overlay!.getLocalUsage() !== undefined);
        expect(calls.some((c) => c.scope === 'local')).toBe(true);

        // Refresh on Overview triggers forceRefresh: true and preserves report
        term.sendInput('1');
        term.sendInput('r');
        await waitFor(() => calls.some((c) => c.forceRefresh === true && c.scope !== 'local'));

        // Open a second hanging request and close via Esc -> signal must be aborted
        let pendingSignal: AbortSignal | undefined;
        querySpy.mockImplementationOnce((opts: QueryUsageOptions = {}) => {
          pendingSignal = opts.signal;
          return new Promise(() => {}); // hangs forever
        });
        term.sendInput('r');
        expect(pendingSignal).toBeDefined();
        expect(pendingSignal!.aborted).toBe(false);

        term.sendInput('\x1b'); // Esc closes & disposes
        expect(ctrl.getUsageOverlay()).toBeUndefined();
        expect(pendingSignal!.aborted).toBe(true);
      } finally {
        ctrl.stop();
      }
      expect(signals.every((s) => s !== undefined)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
