import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  COMMAND_ALIASES,
  COMMAND_PARITY_TABLE,
  isKnownDollarCommand,
} from '../src/cli/command-parity.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission, OrcTuiController } from '../src/cli/tui/app.js';
import {
  BUILT_IN_COMMAND_NAME_SET,
  ORC_SLASH_COMMANDS,
  OrcAutocompleteProvider,
} from '../src/cli/tui/commands.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import { SettingsOverlayComponent } from '../src/cli/tui/components/settings-overlay.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';
import { isReadOnlyOrcSlashCommand, ORC_CONFIG_SECTIONS } from '../src/domain/orc-command.js';
import {
  resolveSettingCommand,
  SETTING_CONVERGED_COMMANDS,
  SETTING_SUBCOMMANDS,
} from '../src/domain/setting-command.js';
import { t } from '../src/i18n/index.js';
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
  columns = 128;
  rows = 36;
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

describe('s142: $setting command convergence, routing, autocomplete, REPL & TUI Settings Hub', () => {
  it('resolves all $setting subcommands, aliases, validations, and unknown inputs', () => {
    // Empty -> hub
    expect(resolveSettingCommand('')).toEqual({ kind: 'hub' });
    expect(resolveSettingCommand('   ')).toEqual({ kind: 'hub' });

    // Help forms
    expect(resolveSettingCommand('help')).toEqual({ kind: 'help' });
    expect(resolveSettingCommand('-h')).toEqual({ kind: 'help' });
    expect(resolveSettingCommand('--help')).toEqual({ kind: 'help' });

    // About form
    expect(resolveSettingCommand('about')).toEqual({ kind: 'about' });
    expect(resolveSettingCommand('about extra')).toMatchObject({
      kind: 'invalid',
      subcommand: 'about',
    });

    // Show / status / config snapshots
    expect(resolveSettingCommand('show')).toEqual({ kind: 'snapshot', section: 'all' });
    expect(resolveSettingCommand('status')).toEqual({ kind: 'snapshot', section: 'all' });
    expect(resolveSettingCommand('config')).toEqual({ kind: 'snapshot', section: 'all' });
    expect(resolveSettingCommand('show preferences')).toEqual({
      kind: 'snapshot',
      section: 'preferences',
    });
    expect(resolveSettingCommand('status roles')).toEqual({ kind: 'snapshot', section: 'roles' });
    expect(resolveSettingCommand('config providers')).toEqual({
      kind: 'snapshot',
      section: 'providers',
    });
    expect(resolveSettingCommand('show bogus')).toMatchObject({
      kind: 'invalid',
      subcommand: 'show',
    });
    expect(resolveSettingCommand('show preferences extra')).toMatchObject({
      kind: 'invalid',
      subcommand: 'show',
    });

    // All converged commands (8 hidden) + top-level role/preset still callable via $setting
    for (const cmd of [...SETTING_CONVERGED_COMMANDS, 'role', 'preset'] as const) {
      const resolved = resolveSettingCommand(cmd);
      expect(resolved).toEqual({
        kind: 'delegate',
        subcommand: cmd,
        targetCommand: cmd,
        targetRest: cmd === 'main' ? 'show' : '',
      });
    }

    // Bare main -> main show; explicit args preserved
    expect(resolveSettingCommand('main')).toEqual({
      kind: 'delegate',
      subcommand: 'main',
      targetCommand: 'main',
      targetRest: 'show',
    });
    expect(resolveSettingCommand('main think high')).toEqual({
      kind: 'delegate',
      subcommand: 'main',
      targetCommand: 'main',
      targetRest: 'think high',
    });

    // Aliases: perm, roles, presets, senv
    expect(resolveSettingCommand('perm guard off')).toEqual({
      kind: 'delegate',
      subcommand: 'permission',
      targetCommand: 'permission',
      targetRest: 'guard off',
    });
    expect(resolveSettingCommand('roles list')).toEqual({
      kind: 'delegate',
      subcommand: 'role',
      targetCommand: 'role',
      targetRest: 'list',
    });
    expect(resolveSettingCommand('presets list')).toEqual({
      kind: 'delegate',
      subcommand: 'preset',
      targetCommand: 'preset',
      targetRest: 'list',
    });
    expect(resolveSettingCommand('senv')).toEqual({
      kind: 'delegate',
      subcommand: 'provider',
      targetCommand: 'provider',
      targetRest: 'senv',
    });
    expect(resolveSettingCommand('senv work')).toEqual({
      kind: 'delegate',
      subcommand: 'provider',
      targetCommand: 'provider',
      targetRest: 'senv work',
    });

    // Worktree config subset only
    expect(resolveSettingCommand('worktree')).toEqual({
      kind: 'delegate',
      subcommand: 'worktree',
      targetCommand: 'worktree',
      targetRest: 'status',
    });
    expect(resolveSettingCommand('worktree status')).toEqual({
      kind: 'delegate',
      subcommand: 'worktree',
      targetCommand: 'worktree',
      targetRest: 'status',
    });
    expect(resolveSettingCommand('worktree on')).toEqual({
      kind: 'delegate',
      subcommand: 'worktree',
      targetCommand: 'worktree',
      targetRest: 'on',
    });
    expect(resolveSettingCommand('worktree off')).toEqual({
      kind: 'delegate',
      subcommand: 'worktree',
      targetCommand: 'worktree',
      targetRest: 'off',
    });
    expect(resolveSettingCommand('worktree clean')).toMatchObject({
      kind: 'invalid',
      subcommand: 'worktree',
    });

    // Review prefs subset only + prefs dedup
    expect(resolveSettingCommand('review')).toEqual({
      kind: 'delegate',
      subcommand: 'review',
      targetCommand: 'review',
      targetRest: 'prefs show',
    });
    expect(resolveSettingCommand('review show')).toEqual({
      kind: 'delegate',
      subcommand: 'review',
      targetCommand: 'review',
      targetRest: 'prefs show',
    });
    expect(resolveSettingCommand('review engine acp')).toEqual({
      kind: 'delegate',
      subcommand: 'review',
      targetCommand: 'review',
      targetRest: 'prefs engine acp',
    });
    expect(resolveSettingCommand('review prefs engine acp')).toEqual({
      kind: 'delegate',
      subcommand: 'review',
      targetCommand: 'review',
      targetRest: 'prefs engine acp',
    });
    expect(resolveSettingCommand('review pref')).toEqual({
      kind: 'delegate',
      subcommand: 'review',
      targetCommand: 'review',
      targetRest: 'prefs show',
    });
    expect(resolveSettingCommand('review save on')).toEqual({
      kind: 'delegate',
      subcommand: 'review',
      targetCommand: 'review',
      targetRest: 'prefs save on',
    });
    expect(resolveSettingCommand('review reset')).toEqual({
      kind: 'delegate',
      subcommand: 'review',
      targetCommand: 'review',
      targetRest: 'prefs reset',
    });
    expect(resolveSettingCommand('review uncommitted')).toMatchObject({
      kind: 'invalid',
      subcommand: 'review',
    });
    expect(resolveSettingCommand('review prefs bogus')).toMatchObject({
      kind: 'invalid',
      subcommand: 'review',
    });

    // Wrap config subset only
    expect(resolveSettingCommand('wrap')).toEqual({
      kind: 'delegate',
      subcommand: 'wrap',
      targetCommand: 'wrap',
      targetRest: 'config',
    });
    expect(resolveSettingCommand('wrap config')).toEqual({
      kind: 'delegate',
      subcommand: 'wrap',
      targetCommand: 'wrap',
      targetRest: 'config',
    });
    expect(resolveSettingCommand('wrap quick off')).toEqual({
      kind: 'delegate',
      subcommand: 'wrap',
      targetCommand: 'wrap',
      targetRest: 'quick off',
    });
    expect(resolveSettingCommand('wrap hook wrap --skill session-wrap')).toEqual({
      kind: 'delegate',
      subcommand: 'wrap',
      targetCommand: 'wrap',
      targetRest: 'hook wrap --skill session-wrap',
    });
    expect(resolveSettingCommand('wrap check')).toMatchObject({
      kind: 'invalid',
      subcommand: 'wrap',
    });

    // Unknown subcommand
    expect(resolveSettingCommand('foobar')).toMatchObject({
      kind: 'unknown',
      subcommand: 'foobar',
    });
  });

  it('maintains catalog, parity table, aliases, and known-command sets consistently', () => {
    const slashNames = new Set(ORC_SLASH_COMMANDS.map((c) => c.name));
    expect(slashNames.has('setting')).toBe(true);
    expect(slashNames.has('preset')).toBe(true);
    expect(slashNames.has('role')).toBe(true);
    for (const cmd of SETTING_CONVERGED_COMMANDS) {
      expect(slashNames.has(cmd), `converged command should be omitted from top-level: ${cmd}`).toBe(
        false,
      );
    }

    const presetEntry = COMMAND_PARITY_TABLE.find((c) => c.name === 'preset');
    expect(presetEntry).toBeDefined();
    expect(presetEntry?.surface).toBe('tui_and_repl');
    expect(presetEntry?.aliases).toEqual(['presets']);
    expect(COMMAND_ALIASES['presets']).toBe('preset');
    expect(COMMAND_ALIASES['preset']).toBeUndefined();

    const roleEntry = COMMAND_PARITY_TABLE.find((c) => c.name === 'role');
    expect(roleEntry).toBeDefined();
    expect(roleEntry?.surface).toBe('tui_and_repl');
    expect(roleEntry?.aliases).toEqual(['roles']);
    expect(COMMAND_ALIASES['roles']).toBe('role');
    expect(COMMAND_ALIASES['role']).toBeUndefined();

    const settingEntry = COMMAND_PARITY_TABLE.find((c) => c.name === 'setting');
    expect(settingEntry).toBeDefined();
    expect(settingEntry?.surface).toBe('tui_and_repl');
    expect(settingEntry?.aliases).toContain('settings');
    for (const cmd of SETTING_CONVERGED_COMMANDS) {
      expect(settingEntry?.aliases).toContain(cmd);
      expect(COMMAND_ALIASES[cmd]).toBe('setting');
    }

    const expectedKnown = [
      'setting',
      'settings',
      'role',
      'roles',
      'preset',
      'presets',
      ...SETTING_CONVERGED_COMMANDS,
      'perm',
      'senv',
    ];
    for (const name of expectedKnown) {
      expect(isKnownDollarCommand(name), `isKnownDollarCommand(${name})`).toBe(true);
      expect(BUILT_IN_COMMAND_NAME_SET.has(name), `BUILT_IN_COMMAND_NAME_SET(${name})`).toBe(true);
    }
  });

  it('provides top-level, 2-level $setting, applyCompletion, and hidden legacy autocomplete', async () => {
    const dir = await makeTempDir('orc-s142-ac-');
    const signal = new AbortController().signal;
    const baseSources = {
      cwd: dir,
      activeMode: 'main' as const,
      promptTemplates: [],
      acpCommands: [],
      skills: [],
      domainSlugs: ['personal'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: ['openai'],
      agentPresets: [{ id: 'fast', summary: 'native:openai@gpt-4o-mini', active: true }],
    };

    // Main scope: includes setting, preset, role; excludes all 8 converged commands
    const mainAc = new OrcAutocompleteProvider(baseSources);
    const mainSugg = await mainAc.getSuggestions(['$'], 0, 1, { signal });
    const mainNames = (mainSugg?.items ?? []).map((i) => i.value);
    expect(mainNames).toContain('setting');
    expect(mainNames).toContain('preset');
    expect(mainNames).toContain('role');
    for (const cmd of SETTING_CONVERGED_COMMANDS) {
      expect(mainNames).not.toContain(cmd);
    }

    // Direct top-level $role/$roles and $preset/$presets argument completions work
    const directRoleSugg = await mainAc.getSuggestions(['$role '], 0, 6, { signal });
    expect((directRoleSugg?.items ?? []).map((i) => i.value)).toContain('list');
    const directRolesAliasSugg = await mainAc.getSuggestions(['$roles '], 0, 7, { signal });
    expect((directRolesAliasSugg?.items ?? []).map((i) => i.value)).toContain('list');
    const directPresetSugg = await mainAc.getSuggestions(['$preset '], 0, 8, { signal });
    expect((directPresetSugg?.items ?? []).map((i) => i.value)).toContain('use fast');
    const directPresetsAliasSugg = await mainAc.getSuggestions(['$presets '], 0, 9, { signal });
    expect((directPresetsAliasSugg?.items ?? []).map((i) => i.value)).toContain('use fast');

    // Inbox scope: includes setting, excludes all 8 converged commands
    const inboxAc = new OrcAutocompleteProvider({ ...baseSources, scope: 'inbox' });
    const inboxSugg = await inboxAc.getSuggestions(['$'], 0, 1, { signal });
    const inboxNames = (inboxSugg?.items ?? []).map((i) => i.value);
    expect(inboxNames).toContain('setting');
    for (const cmd of SETTING_CONVERGED_COMMANDS) {
      expect(inboxNames).not.toContain(cmd);
    }

    // $setting <empty> lists all subcommands (including about, delivery, mcp, hook & skill)
    const subSugg = await mainAc.getSuggestions(['$setting '], 0, 9, { signal });
    const subLabels = (subSugg?.items ?? []).map((i) => i.label);
    expect(subLabels).toEqual(SETTING_SUBCOMMANDS.map((s) => s.id));
    expect(subLabels).toHaveLength(19);
    expect(subLabels).toContain('about');
    expect(subLabels).toContain('delivery');
    expect(subLabels).toContain('mcp');
    expect(subLabels).toContain('hook');
    expect(subLabels).toContain('skill');

    // 2-level completions
    const showSugg = await mainAc.getSuggestions(['$setting show '], 0, 14, { signal });
    expect((showSugg?.items ?? []).map((i) => i.value)).toEqual(
      ORC_CONFIG_SECTIONS.map((s) => `show ${s}`),
    );

    const roleSetSugg = await mainAc.getSuggestions(['$setting role set explorer '], 0, 27, {
      signal,
    });
    expect((roleSetSugg?.items ?? []).map((i) => i.value)).toEqual([
      'role set explorer fast',
      'role set explorer inherit',
    ]);

    const outputSugg = await mainAc.getSuggestions(['$setting output '], 0, 16, { signal });
    expect((outputSugg?.items ?? []).map((i) => i.value)).toEqual([
      'output standard',
      'output minimal',
    ]);

    const langSugg = await mainAc.getSuggestions(['$setting lang '], 0, 14, { signal });
    expect((langSugg?.items ?? []).map((i) => i.value)).toEqual([
      'lang auto',
      'lang zh-CN',
      'lang en-US',
      'lang toggle',
    ]);

    const permSugg = await mainAc.getSuggestions(['$setting permission '], 0, 20, { signal });
    expect((permSugg?.items ?? []).map((i) => i.value)).toEqual([
      'permission readonly',
      'permission ask',
      'permission auto',
      'permission guard',
      'permission guard on',
      'permission guard off',
    ]);

    const reviewSugg = await mainAc.getSuggestions(['$setting review '], 0, 16, { signal });
    expect((reviewSugg?.items ?? []).map((i) => i.value)).toContain('review show');
    expect((reviewSugg?.items ?? []).map((i) => i.value)).toContain('review engine acp');
    expect((reviewSugg?.items ?? []).map((i) => i.value)).toContain('review reset');

    const wrapSugg = await mainAc.getSuggestions(['$setting wrap '], 0, 14, { signal });
    expect((wrapSugg?.items ?? []).map((i) => i.value)).toEqual([
      'wrap config',
      'wrap quick on',
      'wrap quick off',
      'wrap repo ',
      'wrap hook ',
    ]);

    const wtSugg = await mainAc.getSuggestions(['$setting worktree '], 0, 18, { signal });
    expect((wtSugg?.items ?? []).map((i) => i.value)).toEqual([
      'worktree status',
      'worktree on',
      'worktree off',
    ]);

    const kbSugg = await mainAc.getSuggestions(['$setting kb '], 0, 12, { signal });
    expect((kbSugg?.items ?? []).map((i) => i.value)).toContain('kb list');
    expect((kbSugg?.items ?? []).map((i) => i.value)).toContain('kb probe');

    const mainCfgSugg = await mainAc.getSuggestions(['$setting main '], 0, 14, { signal });
    expect((mainCfgSugg?.items ?? []).map((i) => i.value)).toContain('main show');
    expect((mainCfgSugg?.items ?? []).map((i) => i.value)).toContain('main think low');
    expect((mainCfgSugg?.items ?? []).map((i) => i.value)).toContain('main style sage');

    // applyCompletion verification
    const outMinimalItem = outputSugg!.items.find((i) => i.value === 'output minimal')!;
    const appliedOut = mainAc.applyCompletion(
      ['$setting output '],
      0,
      16,
      outMinimalItem,
      outputSugg!.prefix,
    );
    expect(appliedOut.lines[0]).toBe('$setting output minimal');
    expect(appliedOut.cursorCol).toBe('$setting output minimal'.length);

    const roleFastItem = roleSetSugg!.items.find((i) => i.value === 'role set explorer fast')!;
    const appliedRole = mainAc.applyCompletion(
      ['$setting role set explorer '],
      0,
      27,
      roleFastItem,
      roleSetSugg!.prefix,
    );
    expect(appliedRole.lines[0]).toBe('$setting role set explorer fast');

    // Hidden legacy direct argument completion still works
    const legacyOut = await mainAc.getSuggestions(['$output '], 0, 8, { signal });
    expect((legacyOut?.items ?? []).map((i) => i.value)).toEqual(['standard', 'minimal']);
    const legacyLang = await mainAc.getSuggestions(['$lang '], 0, 6, { signal });
    expect((legacyLang?.items ?? []).map((i) => i.value)).toEqual([
      'auto',
      'zh-CN',
      'en-US',
      'toggle',
    ]);
  });

  it('classifies $setting read-only vs mutating commands accurately', () => {
    const readOnlyCases = [
      '$setting',
      '$settings',
      '$setting help',
      '$setting about',
      '$setting show',
      '$setting show roles',
      '$setting main',
      '$setting decision stats',
      '$setting kb list',
      '$setting mcp list',
      '$setting hook list',
      '$setting skill policy list',
      '$setting preset list',
      '$setting review',
      '$setting review show',
      '$setting wrap config',
      '$setting worktree status',
      '$setting context',
    ];
    for (const cmd of readOnlyCases) {
      expect(isReadOnlyOrcSlashCommand(cmd), `expected readonly=true for ${cmd}`).toBe(true);
    }

    const mutatingCases = [
      '$setting output',
      '$setting output minimal',
      '$setting lang zh',
      '$setting permission',
      '$setting permission auto',
      '$setting main think high',
      '$setting decision off',
      '$setting review engine acp',
      '$setting wrap quick off',
      '$setting hook enable alerts',
      '$setting skill policy set foo --load-mode eager',
      '$setting worktree off',
      '$setting context off',
      '$setting unknown',
    ];
    for (const cmd of mutatingCases) {
      expect(isReadOnlyOrcSlashCommand(cmd), `expected readonly=false for ${cmd}`).toBe(false);
    }
  });

  it('routes $setting submissions correctly while busy', () => {
    const busyCtx = { hasActiveWorkSession: false, mainOnlyRunning: true };

    expect(classifyBusySubmission('$setting', busyCtx)).toMatchObject({
      kind: 'blocked',
      command: '$setting',
    });
    expect(classifyBusySubmission('$setting show', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$setting mcp list', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$setting hook list', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$setting skill policy list', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$setting help', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$setting about', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$setting output minimal', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: true,
    });
    expect(classifyBusySubmission('$setting lang zh', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: true,
    });
    expect(classifyBusySubmission('$setting permission auto', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: true,
    });
    expect(classifyBusySubmission('$setting role', busyCtx)).toMatchObject({
      kind: 'blocked',
      command: '$setting role',
    });
    expect(classifyBusySubmission('$setting preset', busyCtx)).toMatchObject({
      kind: 'blocked',
      command: '$setting preset',
    });
    expect(classifyBusySubmission('$setting provider', busyCtx)).toMatchObject({
      kind: 'blocked',
      command: '$setting provider',
    });
  });

  it('executes $setting subcommands and hidden legacy aliases in live Plain REPL', async () => {
    const dir = await makeTempDir('orc-s142-repl-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      setActiveLocale('en-US');

      const input = new PassThrough();
      const output = new PassThrough();
      let replOut = '';
      let promptCount = 0;
      output.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        replOut += text;
        if (stripAnsi(text).includes(':main>')) {
          promptCount += 1;
        }
      });
      const origOut = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut += String(chunk);
        return true;
      }) as typeof process.stdout.write;

      try {
        const replPromise = startChatRepl(app, { cwd: dir, input, output });
        await waitFor(() => promptCount >= 1);

        const sendAndReadDelta = async (cmd: string): Promise<string> => {
          const beforePrompts = promptCount;
          const beforeLen = replOut.length;
          input.write(`${cmd}\n`);
          await waitFor(() => promptCount > beforePrompts);
          return stripAnsi(replOut.slice(beforeLen));
        };

        const overview = await sendAndReadDelta('$setting');
        expect(overview).toContain('Settings Overview ($setting)');

        const snap = await sendAndReadDelta('$setting show preferences');
        expect(snap).toContain('preferences');

        const aboutOut = await sendAndReadDelta('$setting about');
        expect(aboutOut).toContain('orc v0.1.0');
        expect(aboutOut).toContain('Version & Runtime:');
        expect(aboutOut).toContain('Release Notes:');

        const outMin = await sendAndReadDelta('$setting output minimal');
        expect(outMin).toMatch(/minimal/i);
        expect(app.getEffectiveUiPreferences().outputMode).toBe('minimal');

        const langZh = await sendAndReadDelta('$setting lang zh');
        expect(langZh).toMatch(/zh-CN|简体中文/);
        expect(getActiveLocale()).toBe('zh-CN');

        const guardOff = await sendAndReadDelta('$setting permission guard off');
        expect(guardOff).toMatch(/guard|off/i);
        expect(app.getEffectiveUiPreferences().dangerGuard).toBe(false);

        const mainCfg = await sendAndReadDelta('$setting main');
        expect(mainCfg).toContain('Main Session');
        expect(mainCfg).toContain('default session style');

        const revShow = await sendAndReadDelta('$setting review show');
        expect(revShow).toMatch(/review/i);

        const wrapCfg = await sendAndReadDelta('$setting wrap config');
        expect(wrapCfg).toMatch(/quick|wrap|hook/i);

        const wtStatus = await sendAndReadDelta('$setting worktree status');
        expect(wtStatus).toMatch(/worktree/i);

        // $setting mcp | hook | skill live REPL handlers
        const mcpList = await sendAndReadDelta('$setting mcp list');
        expect(mcpList).toContain('External MCP (0 server(s), 0 profile(s))');

        const mcpProfSet = await sendAndReadDelta(
          '$setting mcp profile set ops --server-tool demo:status --global',
        );
        expect(mcpProfSet).toContain("Saved external MCP profile 'ops'");
        expect(app.listExternalMcpProfiles().map((p) => p.id)).toEqual(['ops']);

        app.lifecycleHooks.upsertHook({
          id: 'notify',
          transport: 'webhook',
          events: ['session.finished'],
          url: 'https://hooks.example.invalid/notify',
        });
        const hookList = await sendAndReadDelta('$setting hook list');
        expect(hookList).toContain('Lifecycle Hooks (1)');
        expect(hookList).toContain('notify');
        const hookDisable = await sendAndReadDelta('$setting hook disable notify');
        expect(hookDisable).toContain("Lifecycle hook 'notify' disabled");
        expect(app.lifecycleHooks.getHook('notify')?.enabled).toBe(false);

        const skillSet = await sendAndReadDelta(
          '$setting skill policy set release-check --load-mode eager --domain personal --mcp-profile ops',
        );
        expect(skillSet).toContain("Saved skill policy 'release-check'");
        const skillList = await sendAndReadDelta('$setting skill policy list');
        expect(skillList).toContain('release-check');
        const skillRm = await sendAndReadDelta('$setting skill policy remove release-check');
        expect(skillRm).toContain("Removed skill policy 'release-check'");
        expect(app.listSkillPolicies()).toHaveLength(0);

        const unknown = await sendAndReadDelta('$setting unknown');
        expect(unknown).toContain("Unknown setting 'unknown'");

        // Plain REPL $help lists top-level $preset and $role plus setting compat note
        const helpOut = await sendAndReadDelta('$help');
        expect(helpOut).toContain('$preset');
        expect(helpOut).toContain('$role');
        expect(helpOut).toContain('$setting');

        // Both top-level ($role/$roles/$preset/$presets) and $setting role/preset work in Plain REPL
        const topRoleList = await sendAndReadDelta('$role list');
        expect(topRoleList).toMatch(/explorer|orchestrator/i);
        const aliasRolesList = await sendAndReadDelta('$roles list');
        expect(aliasRolesList).toMatch(/explorer|orchestrator/i);
        const settingRoleList = await sendAndReadDelta('$setting role list');
        expect(settingRoleList).toMatch(/explorer|orchestrator/i);
        const topPresetList = await sendAndReadDelta('$preset list');
        expect(topPresetList).toMatch(/preset/i);
        const aliasPresetsList = await sendAndReadDelta('$presets list');
        expect(aliasPresetsList).toMatch(/preset/i);
        const settingPresetList = await sendAndReadDelta('$setting preset list');
        expect(settingPresetList).toMatch(/preset/i);

        // Hidden legacy compatibility
        const legacyOut = await sendAndReadDelta('$output standard');
        expect(legacyOut).toMatch(/standard/i);
        expect(app.getUiPreferences().outputMode).toBe('standard');

        const legacyLang = await sendAndReadDelta('$lang en-US');
        expect(legacyLang).toMatch(/en-US|English/i);
        expect(getActiveLocale()).toBe('en-US');

        expect(bridge.calls.length).toBe(0);

        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origOut;
      }
    } finally {
      await app.close();
    }
  });

  it('opens Settings Hub modal, runs $setting commands, updates $help, and preserves legacy $output in live TUI', async () => {
    const dir = await makeTempDir('orc-s142-tui-');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      setActiveLocale('en-US');

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let capturedModal: SettingsOverlayComponent | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof SettingsOverlayComponent) {
          capturedModal = comp;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();
      try {
        // $setting opens fixed-size tabbed Settings modal cleanly
        await ctrl.handleSubmit('$setting');
        expect(capturedModal).toBeDefined();
        const modalRendered = stripAnsi(capturedModal!.render(96).join('\n'));
        expect(modalRendered).toContain('Settings');
        expect(modalRendered).toContain('Preferences');
        expect(modalRendered).toContain('Language');
        expect(modalRendered).toContain('Output Mode');
        expect(modalRendered).toContain('Agents');
        ctrl.tui.hideOverlay();

        // $setting about opens Settings modal directly on the About tab
        await ctrl.handleSubmit('$setting about');
        expect(capturedModal).toBeDefined();
        expect(capturedModal!.getActiveTab()).toBe('about');
        await waitFor(() => {
          const text = stripAnsi(capturedModal!.render(96).join('\n'));
          return text.includes('orc v0.1.0') && text.includes('Version & Runtime:');
        });
        ctrl.tui.hideOverlay();

        // $setting output minimal
        await ctrl.handleSubmit('$setting output minimal');
        expect(ctrl.getOutputMode()).toBe('minimal');
        expect(app.getEffectiveUiPreferences().outputMode).toBe('minimal');

        // $setting lang zh
        await ctrl.handleSubmit('$setting lang zh');
        expect(getActiveLocale()).toBe('zh-CN');

        // $setting show
        const beforeShow = ctrl.feed.getItems().length;
        await ctrl.handleSubmit('$setting show');
        const showNotices = ctrl.feed
          .getItems()
          .slice(beforeShow)
          .filter((it) => it.kind === 'notice');
        expect(showNotices.some((n) => n.title.includes('orc Configuration Snapshot'))).toBe(true);

        // $help shows $setting + convergence footnote, excludes converged commands from main groups
        const beforeHelp = ctrl.feed.getItems().length;
        await ctrl.handleSubmit('$help');
        const helpNotice = ctrl.feed
          .getItems()
          .slice(beforeHelp)
          .find((it) => it.kind === 'notice');
        expect(helpNotice).toBeDefined();
        const helpBody = helpNotice && helpNotice.kind === 'notice' ? (helpNotice.body ?? '') : '';
        expect(helpBody).toContain('$setting');
        expect(helpBody).toContain(t('cmd.help.settingCompatNote'));

        const mainHelpLines = helpBody
          .split('\n')
          .filter((line) => /^\s+\$[a-z]+/u.test(line));
        expect(mainHelpLines.some((l) => /^\s+\$setting(\s|$)/u.test(l))).toBe(true);
        expect(mainHelpLines.some((l) => /^\s+\$preset(\s|$)/u.test(l))).toBe(true);
        expect(mainHelpLines.some((l) => /^\s+\$role(\s|$)/u.test(l))).toBe(true);
        for (const converged of SETTING_CONVERGED_COMMANDS) {
          expect(
            mainHelpLines.some((l) => new RegExp(`^\\s+\\$${converged}(?:\\s|$)`, 'u').test(l)),
            `$help main groups should exclude converged command $${converged}`,
          ).toBe(false);
        }

        // Hidden legacy $output standard
        await ctrl.handleSubmit('$output standard');
        expect(ctrl.getOutputMode()).toBe('standard');
        expect(app.getUiPreferences().outputMode).toBe('standard');

        // $setting mcp | hook | skill live TUI handlers
        const beforeExt = ctrl.feed.getItems().length;
        await ctrl.handleSubmit('$setting mcp list');
        await ctrl.handleSubmit('$setting hook list');
        await ctrl.handleSubmit(
          '$setting skill policy set tui-skill --load-mode eager --mcp-profile ops --global',
        );
        await ctrl.handleSubmit('$setting skill policy list');
        const extNotices = ctrl.feed
          .getItems()
          .slice(beforeExt)
          .filter((it) => it.kind === 'notice');
        expect(extNotices.some((n) => n.title.includes('External MCP'))).toBe(true);
        expect(extNotices.some((n) => n.title.includes('Lifecycle Hooks'))).toBe(true);
        expect(extNotices.some((n) => n.title.includes("Saved skill policy 'tui-skill'"))).toBe(
          true,
        );
        expect(extNotices.some((n) => n.title.includes('Skill Activation Policies (1)'))).toBe(
          true,
        );
        expect(app.listSkillPolicies().map((p) => p.skillName)).toEqual(['tui-skill']);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});
