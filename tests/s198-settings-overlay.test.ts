import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import {
  SETTINGS_TABS,
  SettingsOverlayComponent,
  type SettingsOverlayAction,
  type SettingsOverlayData,
} from '../src/cli/tui/components/settings-overlay.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';
import { formatOrcConfigSummary } from '../src/plugins/orc-control-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

const tempDirs: string[] = [];
const originalLocale = getActiveLocale();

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

function makeSampleData(overrides?: Partial<SettingsOverlayData>): SettingsOverlayData {
  return {
    domainSlug: 'personal',
    locale: 'en-US',
    languagePreference: 'auto',
    outputMode: 'standard',
    permissionMode: 'ask',
    dangerGuard: true,
    deliveryMode: 'auto_local_confirm_remote',
    injectWorkspaceContext: true,
    autoWorktree: false,
    mainReasoningEffort: 'medium',
    defaultSessionStyle: 'sage',
    roleTotalCount: 8,
    roleCustomCount: 2,
    presetCount: 3,
    activePresetId: 'fast',
    providerCount: 2,
    activeProviderId: 'openai',
    reviewDefaultEngine: 'builtin',
    reviewSaveByDefault: false,
    decisionEnabled: true,
    decisionMode: 'auto',
    wrapShowDoneQuickActions: true,
    wrapIssueRepo: 'sunzhenkai/orc',
    wrapHookCount: 1,
    kbSourceCount: 2,
    kbDefaultSourceId: 'wiki',
    mcpServerCount: 1,
    mcpProfileCount: 2,
    hookTotalCount: 3,
    hookEnabledCount: 2,
    skillPolicyCount: 4,
    overviewText: Array.from({ length: 40 }, (_, i) => `config.line.${i + 1} = value_${i + 1}`).join('\n'),
    overviewLoading: false,
    aboutText: [
      'orc v0.1.0',
      '',
      'Version & Runtime:',
      '  version=0.1.0',
      '  node=v22.13.0  platform=linux x64',
      '',
      'Release Notes:',
      ...Array.from({ length: 30 }, (_, i) => `  - note item ${i + 1}`),
    ].join('\n'),
    aboutLoading: false,
    ...overrides,
  };
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  setActiveLocale(originalLocale);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('s198: SettingsOverlayComponent fixed-size tabbed modal', () => {
  it('maintains exact fixed height and exact column width across all 6 tabs and narrow viewports (en-US & zh-CN)', () => {
    const viewports: readonly { readonly width: number; readonly maxHeight: number }[] = [
      { width: 96, maxHeight: 24 },
      { width: 68, maxHeight: 19 }, // ~86% of 80x24
      { width: 56, maxHeight: 14 }, // very compact terminal
    ];

    for (const locale of ['en-US', 'zh-CN'] as const) {
      setActiveLocale(locale);
      for (const vp of viewports) {
        const modal = new SettingsOverlayComponent(
          makeSampleData({ locale }),
          () => {},
          () => {},
        );
        modal.setMaxHeightProvider(() => vp.maxHeight);

        for (const tab of SETTINGS_TABS) {
          modal.handleInput(tab.key);
          expect(modal.getActiveTab()).toBe(tab.id);
          const lines = modal.render(vp.width);
          expect(lines.length).toBe(vp.maxHeight);
          for (const line of lines) {
            expect(visibleWidth(line)).toBe(vp.width);
          }
        }
        modal.dispose();
      }
    }
  });

  it('switches tabs via Tab, Shift+Tab, Left/Right, h/l, and 1-6 keys', () => {
    setActiveLocale('en-US');
    const actions: SettingsOverlayAction[] = [];
    const modal = new SettingsOverlayComponent(
      makeSampleData(),
      (a) => actions.push(a),
      () => {},
    );

    expect(modal.getActiveTab()).toBe('preferences');
    modal.handleInput('\t'); // Tab
    expect(modal.getActiveTab()).toBe('agents');
    modal.handleInput('\x1b[C'); // Right arrow
    expect(modal.getActiveTab()).toBe('workflows');
    modal.handleInput('l');
    expect(modal.getActiveTab()).toBe('extensions');
    modal.handleInput('\t');
    expect(modal.getActiveTab()).toBe('overview');
    modal.handleInput('\t');
    expect(modal.getActiveTab()).toBe('about');
    modal.handleInput('\t'); // wraps to preferences
    expect(modal.getActiveTab()).toBe('preferences');

    modal.handleInput('\x1b[Z'); // Shift+Tab wraps backwards to about
    expect(modal.getActiveTab()).toBe('about');
    modal.handleInput('\x1b[D'); // Left arrow
    expect(modal.getActiveTab()).toBe('overview');
    modal.handleInput('\x1b[D'); // Left arrow
    expect(modal.getActiveTab()).toBe('extensions');
    modal.handleInput('h');
    expect(modal.getActiveTab()).toBe('workflows');

    // Direct 1-6 keys
    modal.handleInput('1');
    expect(modal.getActiveTab()).toBe('preferences');
    modal.handleInput('4');
    expect(modal.getActiveTab()).toBe('extensions');
    modal.handleInput('5');
    expect(modal.getActiveTab()).toBe('overview');
    modal.handleInput('6');
    expect(modal.getActiveTab()).toBe('about');
    modal.handleInput('2');
    expect(modal.getActiveTab()).toBe('agents');

    expect(actions.filter((a) => a.type === 'tab_changed').length).toBeGreaterThanOrEqual(13);
    modal.dispose();
  });

  it('navigates rows, shows focused inspector details + CLI hint, activates on Enter/Space, and closes on Esc/q', () => {
    setActiveLocale('en-US');
    const actions: SettingsOverlayAction[] = [];
    const modal = new SettingsOverlayComponent(
      makeSampleData(),
      (a) => actions.push(a),
      () => {},
    );
    modal.setMaxHeightProvider(() => 24);

    // Default focused item on Preferences is lang
    expect(modal.getSelectedItemId()).toBe('lang');
    let text = stripAnsi(modal.render(92).join('\n'));
    expect(text).toContain('$setting lang <auto|zh|en>');
    expect(text).toContain('auto | zh-CN | en-US');
    expect(text).not.toContain('‹');
    expect(text).not.toContain('›');

    // Down -> output
    modal.handleInput('\x1b[B');
    expect(modal.getSelectedItemId()).toBe('output');
    text = stripAnsi(modal.render(92).join('\n'));
    expect(text).toContain('$setting output <standard|minimal>');

    // Enter activates focused item
    modal.handleInput('\r');
    expect(actions[actions.length - 1]).toEqual({
      type: 'activate_item',
      itemId: 'output',
      tab: 'preferences',
    });

    // Space also activates focused item
    modal.handleInput(' ');
    expect(actions[actions.length - 1]).toEqual({
      type: 'activate_item',
      itemId: 'output',
      tab: 'preferences',
    });

    // Show saved feedback without changing height
    modal.showSavedFeedback('output → minimal', 0);
    const withSaved = modal.render(92);
    expect(withSaved.length).toBe(24);
    expect(stripAnsi(withSaved.join('\n'))).toContain('✓ Saved · output → minimal');

    // Esc closes
    modal.handleInput('\x1b');
    expect(actions[actions.length - 1]).toEqual({ type: 'close' });

    // q also closes
    modal.handleInput('q');
    expect(actions[actions.length - 1]).toEqual({ type: 'close' });
    modal.dispose();
  });

  it('scrolls Overview tab with arrows, j/k, PgUp/PgDn, g/G and displays line range indicator', () => {
    setActiveLocale('en-US');
    const actions: SettingsOverlayAction[] = [];
    const modal = new SettingsOverlayComponent(
      makeSampleData(),
      (a) => actions.push(a),
      () => {},
      'overview',
    );
    modal.setMaxHeightProvider(() => 20); // inner=18, header=2, inspector=4, body=12

    const initial = stripAnsi(modal.render(90).join('\n'));
    expect(initial).toContain('Lines 1-12 / 40');
    expect(initial).toContain('config.line.1 = value_1');

    modal.handleInput('j');
    expect(modal.getOverviewScrollOffset()).toBe(1);
    const afterDown = stripAnsi(modal.render(90).join('\n'));
    expect(afterDown).toContain('Lines 2-13 / 40');

    modal.handleInput('\x1b[6~'); // PageDown
    expect(modal.getOverviewScrollOffset()).toBeGreaterThan(5);

    modal.handleInput('G'); // Jump to bottom
    expect(modal.getOverviewScrollOffset()).toBe(28);
    const atBottom = stripAnsi(modal.render(90).join('\n'));
    expect(atBottom).toContain('Lines 29-40 / 40');
    expect(atBottom).toContain('config.line.40 = value_40');

    modal.handleInput('g'); // Jump to top
    expect(modal.getOverviewScrollOffset()).toBe(0);

    modal.handleInput('r'); // Refresh
    expect(actions).toContainEqual({ type: 'refresh_overview' });
    modal.dispose();
  });

  it('respects short viewports (maxHeight 6..11) and narrow widths without clipping borders or overflowing', () => {
    setActiveLocale('en-US');
    const heights = [6, 7, 8, 9, 10, 11] as const;
    const widths = [20, 32, 48, 60] as const;

    for (const maxHeight of heights) {
      for (const width of widths) {
        const modal = new SettingsOverlayComponent(
          makeSampleData({ locale: 'en-US' }),
          () => {},
          () => {},
        );
        modal.setMaxHeightProvider(() => maxHeight);

        for (const tab of SETTINGS_TABS) {
          modal.handleInput(tab.key);
          const lines = modal.render(width);
          expect(lines.length, `tab=${tab.id} width=${width} maxHeight=${maxHeight}`).toBe(maxHeight);
          for (const line of lines) {
            expect(visibleWidth(line), `tab=${tab.id} width=${width} maxHeight=${maxHeight}`).toBe(width);
          }
          const first = stripAnsi(lines[0]!);
          const last = stripAnsi(lines[lines.length - 1]!);
          expect(first.startsWith('╭') && first.endsWith('╮')).toBe(true);
          expect(last.startsWith('╰') && last.endsWith('╯')).toBe(true);
        }
        modal.dispose();
      }
    }
  });

  it('scrolls About tab independently from Overview, emits refresh_about on r, and renders 6:About at narrow width 56', () => {
    setActiveLocale('en-US');
    const actions: SettingsOverlayAction[] = [];
    const modal = new SettingsOverlayComponent(
      makeSampleData(),
      (a) => actions.push(a),
      () => {},
      'overview',
    );
    modal.setMaxHeightProvider(() => 20);
    modal.render(90);
    modal.handleInput('j');
    modal.handleInput('j');
    expect(modal.getOverviewScrollOffset()).toBe(2);

    modal.handleInput('6');
    expect(modal.getActiveTab()).toBe('about');
    expect(modal.getAboutScrollOffset()).toBe(0);

    const initialAbout = stripAnsi(modal.render(90).join('\n'));
    expect(initialAbout).toContain('orc v0.1.0');
    expect(initialAbout).toContain('$setting about');
    expect(initialAbout).toContain('1-6/Tab/←→ tab');

    // Narrow width 56 keeps active 6:About label and exact width
    const narrowLines = modal.render(56);
    expect(narrowLines.length).toBe(20);
    for (const line of narrowLines) {
      expect(visibleWidth(line)).toBe(56);
    }
    expect(stripAnsi(narrowLines[1]!)).toContain('6:About');
    expect(stripAnsi(narrowLines.join('\n'))).toContain('1-6/←→ tab');

    modal.handleInput('G');
    expect(modal.getAboutScrollOffset()).toBeGreaterThan(0);
    expect(modal.getOverviewScrollOffset()).toBe(2);
    const bottomAbout = stripAnsi(modal.render(90).join('\n'));
    expect(bottomAbout).toContain('note item 30');

    modal.handleInput('r');
    expect(actions).toContainEqual({ type: 'refresh_about' });
    modal.dispose();
  });

  it('renders clean bilingual zh-CN across all 6 tabs and every row without English leaks', () => {
    setActiveLocale('zh-CN');
    const zhModal = new SettingsOverlayComponent(
      makeSampleData({
        locale: 'zh-CN',
        languagePreference: 'zh-CN',
        languageOverrideSource: 'env',
        worktreeEnvOverride: true,
        decisionMode: 'dedicated',
        decisionBindingLabel: 'native:openai@gpt-4o-mini',
      }),
      () => {},
      () => {},
    );
    zhModal.setMaxHeightProvider(() => 24);

    for (const tab of SETTINGS_TABS) {
      zhModal.handleInput(tab.key);
      if (tab.id === 'overview') {
        const rendered = stripAnsi(zhModal.render(96).join('\n'));
        expect(rendered).toContain('设置中心');
        expect(rendered).toContain('总览');
        expect(rendered).toContain('实时脱敏配置快照');
        expect(rendered).not.toContain('Overview');
        expect(rendered).not.toContain('Live sanitized');
        continue;
      }
      if (tab.id === 'about') {
        const rendered = stripAnsi(zhModal.render(96).join('\n'));
        expect(rendered).toContain('设置中心');
        expect(rendered).toContain('关于');
        expect(rendered).toContain('版本信息、运行环境与更新日志');
        expect(rendered).not.toContain('Release Notes (read-only)');
        expect(rendered).toContain('1-6/Tab/←→ 切页');
        continue;
      }

      // Walk every row in the tab so every focused inspector optionsHint & description is verified
      const visited = new Set<string>();
      for (let step = 0; step < 12; step += 1) {
        const itemId = zhModal.getSelectedItemId();
        if (!itemId || visited.has(itemId)) break;
        visited.add(itemId);
        const rendered = stripAnsi(zhModal.render(96).join('\n'));
        expect(rendered).toContain('设置中心');
        expect(rendered).not.toContain('on | off');
        expect(rendered).not.toContain('custom via CLI');
        expect(rendered).not.toContain('env override:');
        expect(rendered).not.toContain('Preferences');
        expect(rendered).not.toContain('Output Mode');
        expect(rendered).not.toContain('Decision Mode');
        if (itemId === 'decision_mode') {
          expect(rendered).toContain('dedicated');
          expect(rendered).toContain('native:openai@gpt-4o-mini');
          expect(rendered).not.toContain('custom');
        }
        if (itemId === 'lang') {
          expect(rendered).toContain('ORC_LANG 覆盖：zh-CN');
        }
        if (itemId === 'worktree') {
          expect(rendered).toContain('环境变量覆盖：开启');
        }
        zhModal.handleInput('\x1b[B');
      }
      expect(visited.size).toBeGreaterThan(0);
    }

    setActiveLocale('en-US');
    const enPrefs = stripAnsi(zhModal.render(96).join('\n'));
    expect(enPrefs).toContain('Settings');
    expect(enPrefs).toContain('Preferences');
    expect(enPrefs).toContain('Agents');
    expect(enPrefs).toContain('Workflows');
    expect(enPrefs).toContain('Extensions');
    expect(enPrefs).toContain('Overview');
    expect(enPrefs).not.toContain('设置中心');
    expect(enPrefs).not.toContain('界面语言');
    zhModal.dispose();
  });
});

describe('s198: Live OrcTuiController $setting modal integration', () => {
  it('supports in-place edits with persistence, live locale switch, sub-picker return, and Overview loading', async () => {
    const dir = await makeTempDir('orc-s198-tui-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      setActiveLocale('en-US');

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let lastShownComponent: unknown;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        lastShownComponent = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      try {
        await ctrl.handleSubmit('$setting');
        const modal = ctrl.getSettingsOverlay();
        expect(modal).toBeDefined();
        expect(modal!.getActiveTab()).toBe('preferences');

        // 1. Live language cycle in-place (auto -> zh-CN)
        expect(modal!.getSelectedItemId()).toBe('lang');
        modal!.handleInput('\r');
        expect(app.getEffectiveUiPreferences().language).toBe('zh-CN');
        expect(getActiveLocale()).toBe('zh-CN');
        expect(stripAnsi(modal!.render(96).join('\n'))).toContain('设置中心');
        expect(stripAnsi(modal!.render(96).join('\n'))).toContain('✓ 已保存');

        // Switch back to en-US (zh-CN -> en-US)
        modal!.handleInput('\r');
        expect(app.getEffectiveUiPreferences().language).toBe('en-US');
        expect(getActiveLocale()).toBe('en-US');

        // 2. Output mode toggle in-place
        modal!.handleInput('\x1b[B'); // output
        expect(modal!.getSelectedItemId()).toBe('output');
        modal!.handleInput(' ');
        expect(ctrl.getOutputMode()).toBe('minimal');
        expect(app.getEffectiveUiPreferences().outputMode).toBe('minimal');

        // 3. Permission mode cycle in-place
        modal!.handleInput('\x1b[B'); // permission
        expect(modal!.getSelectedItemId()).toBe('permission');
        const beforePerm = app.getEffectiveUiPreferences().permissionMode;
        modal!.handleInput('\r');
        expect(app.getEffectiveUiPreferences().permissionMode).not.toBe(beforePerm);

        // 4. DangerGuard toggle in-place
        modal!.handleInput('\x1b[B'); // dangerGuard
        expect(modal!.getSelectedItemId()).toBe('dangerGuard');
        const beforeGuard = app.getEffectiveUiPreferences().dangerGuard;
        modal!.handleInput('\r');
        expect(app.getEffectiveUiPreferences().dangerGuard).toBe(!beforeGuard);

        // 5. Workflows tab in-place toggles (review engine, review save, decision enabled, wrap quick)
        modal!.handleInput('3');
        expect(modal!.getActiveTab()).toBe('workflows');
        expect(modal!.getSelectedItemId()).toBe('review_engine');
        modal!.handleInput('\r');
        expect(app.review.getEffectivePreferences().defaultEngine).toBe('builtin');

        modal!.handleInput('\x1b[B'); // review_save
        modal!.handleInput('\r');
        expect(app.review.getEffectivePreferences().saveByDefault).toBe(true);

        modal!.handleInput('\x1b[B'); // decision_enabled
        const beforeDecision = app.decisions.getEffectiveStatus().config.enabled;
        modal!.handleInput('\r');
        expect(app.decisions.getEffectiveStatus().config.enabled).toBe(!beforeDecision);

        // 6. Overview tab loads live config snapshot asynchronously
        modal!.handleInput('5');
        expect(modal!.getActiveTab()).toBe('overview');
        await waitFor(() => {
          const rendered = stripAnsi(modal!.render(96).join('\n'));
          return rendered.includes('Lines 1-') || rendered.includes('preferences');
        });

        // 6b. About tab loads version + release notes asynchronously
        modal!.handleInput('6');
        expect(modal!.getActiveTab()).toBe('about');
        await waitFor(() => {
          const rendered = stripAnsi(modal!.render(96).join('\n'));
          return rendered.includes('orc v0.1.0') && rendered.includes('Version & Runtime:');
        });

        // 7. Agents tab launches Role Studio sub-picker and returns to Settings modal on Esc
        modal!.handleInput('2');
        expect(modal!.getActiveTab()).toBe('agents');
        modal!.handleInput('\x1b[B'); // main_think
        modal!.handleInput('\x1b[B'); // main_style
        modal!.handleInput('\x1b[B'); // role
        expect(modal!.getSelectedItemId()).toBe('role');
        modal!.handleInput('\r');
        expect(lastShownComponent).toBeInstanceOf(FuzzyPickerModal);

        // Pressing Esc in Role Studio returns to Settings modal on the Agents tab with preserved focus
        (lastShownComponent as FuzzyPickerModal<unknown>).handleInput('\x1b');
        const reopened = ctrl.getSettingsOverlay();
        expect(reopened).toBeDefined();
        expect(reopened!.getActiveTab()).toBe('agents');
        expect(reopened!.getSelectedItemId()).toBe('role');
        expect(reopened!.getSelectedIndex('agents')).toBe(3);

        // Esc closes Settings modal cleanly
        reopened!.handleInput('\x1b');
        expect(ctrl.getSettingsOverlay()).toBeUndefined();
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('routes live terminal mouse-wheel events to activeSettingsOverlay for both list and Overview tabs', async () => {
    const dir = await makeTempDir('orc-s198-wheel-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      setActiveLocale('en-US');

      const term = new MemoryTerminal();
      term.columns = 100;
      term.rows = 16;
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();
      try {
        await ctrl.handleSubmit('$setting');
        const modal = ctrl.getSettingsOverlay();
        expect(modal).toBeDefined();
        expect(modal!.getSelectedItemId()).toBe('lang');

        // SGR wheel_down / wheel_up through live terminal input listener
        term.sendInput('\x1b[<65;40;8M');
        expect(modal!.getSelectedItemId()).toBe('output');
        term.sendInput('\x1b[<65;40;8M');
        expect(modal!.getSelectedItemId()).toBe('permission');
        term.sendInput('\x1b[<64;40;8M');
        expect(modal!.getSelectedItemId()).toBe('output');

        // Switch to Overview tab and wait for config snapshot, then scroll via live mouse wheel
        term.sendInput('5');
        expect(modal!.getActiveTab()).toBe('overview');
        await waitFor(() => {
          const rendered = stripAnsi(modal!.render(84).join('\n'));
          return rendered.includes('Lines 1-');
        });
        expect(modal!.getOverviewScrollOffset()).toBe(0);
        term.sendInput('\x1b[<65;40;8M');
        expect(modal!.getOverviewScrollOffset()).toBeGreaterThan(0);
        const afterDown = modal!.getOverviewScrollOffset();
        term.sendInput('\x1b[<64;40;8M');
        expect(modal!.getOverviewScrollOffset()).toBeLessThan(afterDown);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('keeps top and bottom borders intact on short live terminals (rows <= 14)', async () => {
    const dir = await makeTempDir('orc-s198-short-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      setActiveLocale('en-US');

      for (const rows of [10, 12, 14] as const) {
        const term = new MemoryTerminal();
        term.columns = 80;
        term.rows = rows;
        const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
        ctrl.tui.start();
        try {
          await ctrl.handleSubmit('$setting');
          const modal = ctrl.getSettingsOverlay();
          expect(modal).toBeDefined();

          for (const tab of SETTINGS_TABS) {
            modal!.handleInput(tab.key);
            const composited = ctrl.tui.render(term.columns);
            const viewport = composited.slice(-rows).map(stripAnsi).join('\n');
            expect(viewport, `rows=${rows} tab=${tab.id} missing top border`).toContain('╭─');
            expect(viewport, `rows=${rows} tab=${tab.id} missing bottom border`).toContain('╰─');
          }
        } finally {
          ctrl.stop();
        }
      }
    } finally {
      await app.close();
    }
  });

  it('preserves dedicated DecisionConfig.binding while cycling decision_mode and displays the binding summary', async () => {
    const dir = await makeTempDir('orc-s198-decision-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      setActiveLocale('en-US');

      app.decisions.setAgentBinding('native:openai@gpt-4o-mini');
      const initialCfg = app.decisions.getEffectiveConfig();
      expect(initialCfg.mode).toBe('dedicated');
      expect(initialCfg.binding).toEqual({
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o-mini',
      });

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();
      try {
        await ctrl.handleSubmit('$setting');
        const modal = ctrl.getSettingsOverlay()!;
        modal.handleInput('3'); // Workflows
        modal.handleInput('\x1b[B'); // review_save
        modal.handleInput('\x1b[B'); // decision_enabled
        modal.handleInput('\x1b[B'); // decision_mode
        expect(modal.getSelectedItemId()).toBe('decision_mode');

        const rendered = stripAnsi(modal.render(96).join('\n'));
        expect(rendered).toContain('dedicated');
        expect(rendered).toContain('native:openai@gpt-4o-mini');
        expect(rendered).not.toContain('custom');

        // Cycling dedicated -> auto -> inherit -> dedicated never wipes binding
        modal.handleInput('\r');
        expect(app.decisions.getEffectiveConfig().mode).toBe('auto');
        expect(app.decisions.getEffectiveConfig().binding).toEqual(initialCfg.binding);

        modal.handleInput('\r');
        expect(app.decisions.getEffectiveConfig().mode).toBe('inherit');
        expect(app.decisions.getEffectiveConfig().binding).toEqual(initialCfg.binding);

        modal.handleInput('\r');
        expect(app.decisions.getEffectiveConfig().mode).toBe('dedicated');
        expect(app.decisions.getEffectiveConfig().binding).toEqual(initialCfg.binding);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('toggles persisted worktree and cycles persisted lang under ORC_WORKTREE, domain policy, --lang, and ORC_LANG overrides', async () => {
    const dir = await makeTempDir('orc-s198-overrides-');
    const bridge = new FakeBridge();
    const prevOrcLang = process.env['ORC_LANG'];

    // 1. ORC_WORKTREE=1 + --lang zh override
    const appEnv = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ...process.env, ORC_WORKTREE: '1' },
    });
    try {
      seedProvider(appEnv);
      appEnv.worktrees.setPreferenceEnabled(false);
      delete process.env['ORC_LANG'];
      setActiveLocale('zh-CN');

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(appEnv, { cwd: dir, terminal: term, language: 'zh' });
      ctrl.tui.start();
      try {
        await ctrl.handleSubmit('$setting');
        const modal = ctrl.getSettingsOverlay()!;

        // Lang cycles persisted preference auto -> zh-CN -> en-US -> auto while keeping activeLocale = zh-CN (--lang override)
        expect(modal.getSelectedItemId()).toBe('lang');
        expect(appEnv.getEffectiveUiPreferences().language).toBe('auto');
        expect(stripAnsi(modal.render(96).join('\n'))).toContain('--lang 覆盖：zh-CN');

        modal.handleInput('\r');
        expect(appEnv.getEffectiveUiPreferences().language).toBe('zh-CN');
        expect(getActiveLocale()).toBe('zh-CN');

        modal.handleInput('\r');
        expect(appEnv.getEffectiveUiPreferences().language).toBe('en-US');
        expect(getActiveLocale()).toBe('zh-CN');

        modal.handleInput('\r');
        expect(appEnv.getEffectiveUiPreferences().language).toBe('auto');
        expect(getActiveLocale()).toBe('zh-CN');

        // Worktree reads & toggles persisted preference even with ORC_WORKTREE=1
        modal.handleInput('G'); // jump to bottom row (worktree)
        expect(modal.getSelectedItemId()).toBe('worktree');
        expect(appEnv.getEffectiveUiPreferences().useWorktree).toBe(false);
        expect(stripAnsi(modal.render(96).join('\n'))).toContain('环境变量覆盖：开启');

        modal.handleInput('\r');
        expect(appEnv.getEffectiveUiPreferences().useWorktree).toBe(true);
        expect(modal.getSavedFeedback()).toContain('自动 Worktree → 开启');

        modal.handleInput('\r');
        expect(appEnv.getEffectiveUiPreferences().useWorktree).toBe(false);
        expect(modal.getSavedFeedback()).toContain('自动 Worktree → 关闭');
      } finally {
        ctrl.stop();
      }
    } finally {
      await appEnv.close();
      if (prevOrcLang === undefined) delete process.env['ORC_LANG'];
      else process.env['ORC_LANG'] = prevOrcLang;
    }

    // 2. ORC_LANG=zh + domain policy safety.useWorktree=true (without ORC_WORKTREE env)
    const dir2 = await makeTempDir('orc-s198-overrides-2-');
    const cleanEnv = { ...process.env };
    delete cleanEnv['ORC_WORKTREE'];
    const appDomain = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir2,
      bridge: new FakeBridge(),
      env: cleanEnv,
    });
    try {
      seedProvider(appDomain);
      appDomain.worktrees.setPreferenceEnabled(true);
      const activeDomain = appDomain.domains.getActive();
      appDomain.domains.updatePolicy(activeDomain.slug, {
        safety: { ...(activeDomain.policy?.safety ?? {}), useWorktree: false },
      });
      process.env['ORC_LANG'] = 'zh';
      appDomain.syncActiveLocale();

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(appDomain, { cwd: dir2, terminal: term });
      ctrl.tui.start();
      try {
        await ctrl.handleSubmit('$setting');
        const modal = ctrl.getSettingsOverlay()!;

        expect(stripAnsi(modal.render(96).join('\n'))).toContain('ORC_LANG 覆盖：zh-CN');
        modal.handleInput('\r'); // auto -> zh-CN
        modal.handleInput('\r'); // zh-CN -> en-US
        expect(appDomain.getEffectiveUiPreferences().language).toBe('en-US');
        expect(getActiveLocale()).toBe('zh-CN');

        modal.handleInput('G'); // worktree
        expect(modal.getSelectedItemId()).toBe('worktree');
        expect(stripAnsi(modal.render(96).join('\n'))).toContain('域策略覆盖：关闭');
        expect(appDomain.getEffectiveUiPreferences().useWorktree).toBe(false);
        modal.handleInput('\r');
        expect(appDomain.getEffectiveUiPreferences().useWorktree).toBe(true);
      } finally {
        ctrl.stop();
      }
    } finally {
      await appDomain.close();
      if (prevOrcLang === undefined) delete process.env['ORC_LANG'];
      else process.env['ORC_LANG'] = prevOrcLang;
    }
  });

  it('preserves return path and focused row across 2nd-level role/council pickers, presets, providers, and localizes zh-CN saved feedback', async () => {
    const dir = await makeTempDir('orc-s198-return-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.updateUiPreferences({ language: 'zh-CN' });
      setActiveLocale('zh-CN');

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let lastShownComponent: unknown;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        lastShownComponent = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      try {
        await ctrl.handleSubmit('$setting');
        let modal = ctrl.getSettingsOverlay()!;

        // Verify zh-CN saved feedback has no leaked English labels/on/off and displays target scope
        modal.handleInput('\x1b[B'); // output
        modal.handleInput('\r');
        expect(modal.getSavedFeedback()).toBe('✓ 已保存 · 输出模式 → minimal [scope: domain:default]');
        modal.handleInput('\x1b[B'); // permission
        modal.handleInput('\x1b[B'); // dangerGuard
        modal.handleInput('\r');
        expect(modal.getSavedFeedback()).toBe('✓ 已保存 · 高危命令防护 → 关闭 [scope: domain:default]');

        // Agents tab -> role (index 3) -> Role Studio -> 2nd-level RoleBindingPicker -> Esc -> Role Studio -> Esc -> Settings (Agents, role)
        modal.handleInput('2');
        modal.handleInput('\x1b[B'); // main_think (1)
        modal.handleInput('\x1b[B'); // main_style (2)
        modal.handleInput('\x1b[B'); // role (3)
        expect(modal.getSelectedItemId()).toBe('role');
        modal.handleInput('\r');
        const roleStudio = lastShownComponent as FuzzyPickerModal<unknown>;
        expect(roleStudio).toBeInstanceOf(FuzzyPickerModal);

        // Open 2nd-level role binding picker for the first role
        roleStudio.handleInput('\r');
        const roleBindingPicker = lastShownComponent as FuzzyPickerModal<unknown>;
        expect(roleBindingPicker).toBeInstanceOf(FuzzyPickerModal);
        expect(roleBindingPicker).not.toBe(roleStudio);

        // Esc in role binding picker returns to Role Studio
        roleBindingPicker.handleInput('\x1b');
        const returnedRoleStudio = lastShownComponent as FuzzyPickerModal<unknown>;
        expect(returnedRoleStudio).toBeInstanceOf(FuzzyPickerModal);

        // Jump to Council item in Role Studio and open 2nd-level CouncilManagerPicker
        returnedRoleStudio.handleInput('council');
        returnedRoleStudio.handleInput('\r');
        const councilPicker = lastShownComponent as FuzzyPickerModal<unknown>;
        expect(councilPicker).toBeInstanceOf(FuzzyPickerModal);

        // Esc in CouncilManagerPicker returns to Role Studio, Esc again returns to Settings (Agents, role)
        councilPicker.handleInput('\x1b');
        const returnedRoleStudio2 = lastShownComponent as FuzzyPickerModal<unknown>;
        expect(returnedRoleStudio2).toBeInstanceOf(FuzzyPickerModal);
        returnedRoleStudio2.handleInput('\x1b');
        modal = ctrl.getSettingsOverlay()!;
        expect(modal).toBeDefined();
        expect(modal.getActiveTab()).toBe('agents');
        expect(modal.getSelectedItemId()).toBe('role');
        expect(modal.getSelectedIndex('agents')).toBe(3);

        // Preset picker (index 4) -> Esc returns to Agents tab with preset focused
        modal.handleInput('\x1b[B'); // preset (4)
        expect(modal.getSelectedItemId()).toBe('preset');
        modal.handleInput('\r');
        (lastShownComponent as FuzzyPickerModal<unknown>).handleInput('\x1b');
        modal = ctrl.getSettingsOverlay()!;
        expect(modal.getActiveTab()).toBe('agents');
        expect(modal.getSelectedItemId()).toBe('preset');
        expect(modal.getSelectedIndex('agents')).toBe(4);

        // Provider picker (index 5) -> Esc returns to Agents tab with provider focused
        modal.handleInput('\x1b[B'); // provider (5)
        expect(modal.getSelectedItemId()).toBe('provider');
        modal.handleInput('\r');
        await waitFor(() => lastShownComponent instanceof FuzzyPickerModal);
        (lastShownComponent as FuzzyPickerModal<unknown>).handleInput('\x1b');
        modal = ctrl.getSettingsOverlay()!;
        expect(modal.getActiveTab()).toBe('agents');
        expect(modal.getSelectedItemId()).toBe('provider');
        expect(modal.getSelectedIndex('agents')).toBe(5);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});

describe('s211: Structured config summary and Overview soft-wrapping', () => {
  it('formats formatOrcConfigSummary(app, cwd, "all") into grouped multi-line sections with one role per line', async () => {
    const dir = await makeTempDir('orc-s211-summary-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvider(app);
      const summary = await formatOrcConfigSummary(app, dir, 'all');
      const lines = summary.split('\n');

      // Expect grouped section headers separated by blank lines
      expect(lines).toContain('Preferences:');
      expect(lines).toContain('Agents & Harness:');
      expect(lines.some((l) => /^Roles \(\d+\):$/u.test(l))).toBe(true);
      expect(lines).toContain('Workflows:');
      expect(lines).toContain('Knowledge:');
      expect(lines).toContain('Domains & Workspace:');
      expect(summary).toContain('\n\nAgents & Harness:\n');
      expect(summary).toContain('\n\nWorkflows:\n');
      expect(summary).toContain('\n\nKnowledge:\n');
      expect(summary).toContain('\n\nDomains & Workspace:\n');

      // Legacy flat single-line Roles dump is gone; each role sits on its own indented line
      expect(summary).not.toMatch(/^Roles: .* \| /mu);
      const rolesStart = lines.findIndex((l) => /^Roles \(\d+\):$/u.test(l));
      const nextBlank = lines.indexOf('', rolesStart);
      const roleEntries = lines.slice(rolesStart + 1, nextBlank);
      expect(roleEntries.length).toBeGreaterThan(0);
      for (const entry of roleEntries) {
        expect(entry).toMatch(/^  [A-Za-z0-9._-]+=.+/u);
        expect(entry).not.toContain(' | ');
      }

      // Existing key=value tokens stay intact
      expect(summary).toContain('defaultStyle=');
      expect(summary).toContain('delivery=');
      expect(summary).toContain('mainOffload=');
      expect(summary).toContain('harness=');
      expect(summary).toContain('presets (');
      expect(summary).toContain('providers (');
      expect(summary).toContain('post-completion:');
      expect(summary).toContain('retrieval:');
      expect(summary).toContain('domains (');
      expect(summary).toContain('workspace (');
    } finally {
      await app.close();
    }
  });

  it('soft-wraps long Overview lines with hanging indent without ellipsis, styles headers/badges, and syncs scroll to wrapped line count', () => {
    setActiveLocale('en-US');
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    if (prevTerm === 'dumb') process.env['TERM'] = 'xterm-256color';
    try {
      const overviewText = [
        'Preferences:',
        '  dangerGuard=on  context=off',
        '',
        'Agents & Harness:',
        '  providers (6): prov-alpha, prov-beta, prov-gamma, prov-delta, prov-epsilon, prov-zeta',
        '',
        'Roles (2):',
        '  fixer=native:prov-alpha@alpha-1 -> native:prov-beta@beta-1 -> native:prov-gamma@gamma-1',
        '  reviewer=native:prov-alpha@alpha-1',
        '',
        'Domains & Workspace:',
        '  workspace (/tmp/demo): .tmp/✓  .worktrees/✗  git (.gitignore missing: .tmp/, .worktrees/)',
      ].join('\n');

      for (const width of [80, 44] as const) {
        const modal = new SettingsOverlayComponent(
          makeSampleData({ overviewText, overviewLoading: false }),
          () => {},
          () => {},
          'overview',
        );
        modal.setMaxHeightProvider(() => 18); // inner=16, header=2, inspector=4, body=10

        const rawRendered = modal.render(width);
        expect(rawRendered.length).toBe(18);
        for (const line of rawRendered) {
          expect(visibleWidth(line)).toBe(width);
        }

        const strippedJoined = rawRendered.map(stripAnsi).join('\n');
        const bodyRows = rawRendered.slice(3, 13).map(stripAnsi);
        expect(bodyRows.join('\n')).not.toContain('…');

        // Header styling uses bold + info ANSI codes; keys/badges use ok / warn / subtle
        const ansiJoined = rawRendered.join('\n');
        expect(ansiJoined).toContain('\x1b[1m\x1b[38;2;96;165;250mPreferences:');
        expect(ansiJoined).toContain('\x1b[38;2;100;116;139mdangerGuard=');
        expect(ansiJoined).toContain('\x1b[38;2;52;211;153mon\x1b[39m');
        expect(ansiJoined).toContain('\x1b[38;2;100;116;139moff\x1b[39m');
        expect(ansiJoined).toContain('\x1b[1m\x1b[38;2;96;165;250mAgents & Harness:');

        // Total visual lines strictly exceed the raw lines due to wrapping
        const headerMatch = strippedJoined.match(/Lines (\d+)-(\d+) \/ (\d+)/u);
        expect(headerMatch).not.toBeNull();
        const totalVisual = Number(headerMatch![3]);
        expect(totalVisual).toBeGreaterThan(overviewText.split('\n').length);

        // Wrapped continuation lines preserve the 2-space hanging indent
        const innerBodies = bodyRows.map((row) => row.slice(2, -2));
        expect(innerBodies.some((b) => b.startsWith('  prov-') || b.startsWith('  native:'))).toBe(true);

        // Jump to bottom ('G') uses wrapped visual line count and reveals role chain + workspace badges
        modal.handleInput('G');
        const bottomRendered = modal.render(width);
        const bottomStripped = bottomRendered.map(stripAnsi).join('\n');
        const bottomBodyRows = bottomRendered.slice(3, 13).map(stripAnsi);
        const bottomAnsi = bottomRendered.join('\n');
        expect(bottomStripped).toContain(`Lines ${totalVisual - 9}-${totalVisual} / ${totalVisual}`);
        expect(bottomBodyRows.join('\n')).not.toContain('…');
        expect(bottomAnsi).toContain('\x1b[38;2;100;116;139mfixer=');
        expect(bottomAnsi).toContain('\x1b[38;2;100;116;139m->');
        expect(bottomAnsi).toContain('\x1b[38;2;52;211;153m✓');
        expect(bottomAnsi).toContain('\x1b[38;2;251;191;36m✗');
        expect(bottomAnsi).toContain('\x1b[38;2;251;191;36mmissing:');

        // Re-rendering wider clamps scroll offset to the smaller wrapped total
        const widerStripped = modal.render(140).map(stripAnsi).join('\n');
        const widerMatch = widerStripped.match(/Lines (\d+)-(\d+) \/ (\d+)/u);
        expect(widerMatch).not.toBeNull();
        expect(Number(widerMatch![3])).toBeLessThan(totalVisual);
        expect(Number(widerMatch![2])).toBe(Number(widerMatch![3]));

        modal.handleInput('g');
        expect(modal.getOverviewScrollOffset()).toBe(0);
        modal.dispose();
      }
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });
});
