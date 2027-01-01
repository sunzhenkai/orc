import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TUI, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { QuickPromptService } from '../src/app/quick-prompt-service.js';
import {
  COMMAND_PARITY_TABLE,
  isKnownDollarCommand,
} from '../src/cli/command-parity.js';
import {
  OrcTuiController,
  resolveInboxReplyQuickPrompt,
} from '../src/cli/tui/app.js';
import { classifyBusySubmission } from '../src/cli/tui/busy-submission.js';
import {
  ORC_SLASH_COMMANDS,
  OrcAutocompleteProvider,
  QUICK_PROMPT_PREFIX,
  extractQuickPromptTriggerContext,
  isQuickPromptAutocompleteItem,
  shouldAutoSubmitAutocompleteItem,
} from '../src/cli/tui/commands.js';
import {
  ComposerDockComponent,
  highlightSkillTokensInEditorLine,
  highlightSkillTokensInPlainText,
} from '../src/cli/tui/components/composer-dock.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import type { SessionHandoffView } from '../src/domain/types.js';
import {
  BUILTIN_QUICK_PROMPTS,
  expandQuickPromptContent,
  isValidQuickPromptName,
  normalizeQuickPromptName,
  parseQuickPromptCommandArgs,
  parseQuickPromptInput,
  resolveQuickPrompts,
} from '../src/domain/quick-prompts.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class DummyTerminal implements Terminal {
  columns = 100;
  rows = 30;
  readonly kittyProtocolActive = false;
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Quick Prompts domain', () => {
  it('includes built-in why with exact required content and core built-in set', () => {
    expect(QUICK_PROMPT_PREFIX).toBe('%');
    const why = BUILTIN_QUICK_PROMPTS.find((item) => item.name === 'why');
    expect(why).toBeDefined();
    expect(why?.content).toBe('根因是什么？是否有过度设计? 是否可从设计层面优化修复？');
    expect(why?.source).toBe('builtin');

    const names = BUILTIN_QUICK_PROMPTS.map((item) => item.name);
    expect(names).toEqual(['why', 'simplify', 'impact', 'review', 'explain', 'verify', 'next']);
  });

  it('validates and normalizes quick prompt names while rejecting numeric tokens', () => {
    expect(normalizeQuickPromptName(' %Why ')).toBe('why');
    expect(isValidQuickPromptName('why')).toBe(true);
    expect(isValidQuickPromptName('%my_prompt-1')).toBe(true);

    expect(isValidQuickPromptName('')).toBe(false);
    expect(isValidQuickPromptName('100')).toBe(false);
    expect(isValidQuickPromptName('%100')).toBe(false);
    expect(isValidQuickPromptName('1abc')).toBe(false);
    expect(isValidQuickPromptName('bad/name')).toBe(false);
    expect(isValidQuickPromptName('a'.repeat(49))).toBe(false);
  });

  it('parses %<name> [rest] at line start and ignores %% and %<digit>', () => {
    expect(parseQuickPromptInput('%why')).toEqual({
      raw: '%why',
      name: 'why',
      rest: '',
    });
    expect(parseQuickPromptInput('  %WHY check auth.ts  ')).toEqual({
      raw: '%WHY check auth.ts',
      name: 'why',
      rest: 'check auth.ts',
    });
    expect(parseQuickPromptInput('%review\nfocus on race conditions')).toEqual({
      raw: '%review\nfocus on race conditions',
      name: 'review',
      rest: 'focus on race conditions',
    });

    expect(parseQuickPromptInput('%%')).toBeNull();
    expect(parseQuickPromptInput('%%why')).toBeNull();
    expect(parseQuickPromptInput('%100')).toBeNull();
    expect(parseQuickPromptInput('%50 off today')).toBeNull();
    expect(parseQuickPromptInput('%')).toBeNull();
    expect(parseQuickPromptInput('hello %why')).toBeNull();
  });

  it('expands $ARGUMENTS placeholder or appends extra args cleanly', () => {
    expect(expandQuickPromptContent('Explain $ARGUMENTS in detail', 'src/app.ts')).toBe(
      'Explain src/app.ts in detail',
    );
    expect(expandQuickPromptContent('Check $ARGUMENTS', '$& safe')).toBe('Check $& safe');
    expect(expandQuickPromptContent('Base prompt', 'extra context')).toBe(
      'Base prompt\n\nextra context',
    );
    expect(expandQuickPromptContent('Base prompt', '   ')).toBe('Base prompt');
  });

  it('resolves built-ins with custom overrides and additional custom items', () => {
    const resolved = resolveQuickPrompts([
      { name: 'why', content: 'Custom why prompt', description: 'My why' },
      { name: 'tldr', content: 'Summarize in 3 bullets', description: 'Short summary' },
    ]);

    const why = resolved.find((item) => item.name === 'why');
    expect(why).toEqual({
      name: 'why',
      content: 'Custom why prompt',
      description: 'My why',
      source: 'custom',
      overridesBuiltin: true,
    });

    const tldr = resolved.find((item) => item.name === 'tldr');
    expect(tldr).toEqual({
      name: 'tldr',
      content: 'Summarize in 3 bullets',
      description: 'Short summary',
      source: 'custom',
    });

    expect(resolved.length).toBe(BUILTIN_QUICK_PROMPTS.length + 1);
  });

  it('parses $qp subcommands with --desc and quoted/unquoted content', () => {
    expect(parseQuickPromptCommandArgs('')).toEqual({ kind: 'list' });
    expect(parseQuickPromptCommandArgs('list')).toEqual({ kind: 'list' });
    expect(parseQuickPromptCommandArgs('show %why')).toEqual({ kind: 'show', name: 'why' });
    expect(parseQuickPromptCommandArgs('rm custom-1')).toEqual({ kind: 'remove', name: 'custom-1' });
    expect(parseQuickPromptCommandArgs('reset why')).toEqual({ kind: 'remove', name: 'why' });
    expect(
      parseQuickPromptCommandArgs('set tldr --desc "Quick summary" Summarize in 3 bullets'),
    ).toEqual({
      kind: 'set',
      name: 'tldr',
      description: 'Quick summary',
      content: 'Summarize in 3 bullets',
    });
    expect(
      parseQuickPromptCommandArgs('add my_note -d "Note" "Keep it minimal"'),
    ).toEqual({
      kind: 'set',
      name: 'my_note',
      description: 'Note',
      content: 'Keep it minimal',
    });
    expect(parseQuickPromptCommandArgs('set onlyname').kind).toBe('error');
    expect(parseQuickPromptCommandArgs('unknownsub').kind).toBe('error');

    // F-4: preserve inner quotes when content is not a single wrapped string
    expect(parseQuickPromptCommandArgs('set cmp "A" vs "B"')).toEqual({
      kind: 'set',
      name: 'cmp',
      content: '"A" vs "B"',
    });
    expect(parseQuickPromptCommandArgs("set cmp2 'A' vs 'B'")).toEqual({
      kind: 'set',
      name: 'cmp2',
      content: "'A' vs 'B'",
    });
    expect(parseQuickPromptCommandArgs('set single "fully wrapped"')).toEqual({
      kind: 'set',
      name: 'single',
      content: 'fully wrapped',
    });

    // F-4: support --desc="...", --description="...", and -d="..." with spaces
    expect(
      parseQuickPromptCommandArgs('set sum --desc="short text" Summarize this'),
    ).toEqual({
      kind: 'set',
      name: 'sum',
      description: 'short text',
      content: 'Summarize this',
    });
    expect(
      parseQuickPromptCommandArgs('set sum2 --description="two words" Check $ARGUMENTS'),
    ).toEqual({
      kind: 'set',
      name: 'sum2',
      description: 'two words',
      content: 'Check $ARGUMENTS',
    });
    expect(
      parseQuickPromptCommandArgs('set sum3 -d="brief note" Do it'),
    ).toEqual({
      kind: 'set',
      name: 'sum3',
      description: 'brief note',
      content: 'Do it',
    });
  });
});

describe('QuickPromptService & SqliteStore persistence', () => {
  it('persists custom prompts, overrides built-ins, and restores built-ins on remove', async () => {
    const dir = await makeTempDir('orc-qp-db-');
    const dbPath = path.join(dir, 'orc.db');

    const store1 = new SqliteStore({ dbPath });
    const svc1 = new QuickPromptService(store1);

    expect(svc1.get('why')?.source).toBe('builtin');

    // Add custom prompt
    const added = svc1.upsert({
      name: 'tldr',
      content: '请用 3 条要点总结 $ARGUMENTS',
      description: '三点总结',
    });
    expect(added.source).toBe('custom');
    expect(added.overridesBuiltin).toBeUndefined();

    // Override builtin prompt
    const overridden = svc1.upsert({
      name: 'why',
      content: '我的自定义根因排查提示词',
      description: '自定义 why',
    });
    expect(overridden.source).toBe('custom');
    expect(overridden.overridesBuiltin).toBe(true);

    // Expand with arguments
    expect(svc1.expand('tldr', '这次重构').prompt).toBe('请用 3 条要点总结 这次重构');
    expect(() => svc1.expand('nonexistent')).toThrow(/未知快捷提示词 '%nonexistent'/u);

    store1.close();

    // Reopen SQLite database to verify persistence
    const store2 = new SqliteStore({ dbPath });
    const svc2 = new QuickPromptService(store2);

    expect(svc2.get('tldr')?.content).toBe('请用 3 条要点总结 $ARGUMENTS');
    expect(svc2.get('why')?.content).toBe('我的自定义根因排查提示词');
    expect(svc2.get('why')?.overridesBuiltin).toBe(true);

    // Removing overridden builtin restores builtin default
    const resetRes = svc2.remove('why');
    expect(resetRes.removed).toBe(true);
    expect(resetRes.restoredBuiltin?.source).toBe('builtin');
    expect(resetRes.restoredBuiltin?.content).toBe(
      '根因是什么？是否有过度设计? 是否可从设计层面优化修复？',
    );
    expect(svc2.get('why')?.source).toBe('builtin');

    // Cannot delete a non-overridden builtin
    expect(() => svc2.remove('why')).toThrow(/built-in/iu);

    // Remove custom prompt
    const rmRes = svc2.remove('tldr');
    expect(rmRes.removed).toBe(true);
    expect(rmRes.restoredBuiltin).toBeUndefined();
    expect(svc2.get('tldr')).toBeUndefined();

    store2.close();
  });

  it('wires quickPrompts onto OrcApp', async () => {
    const dir = await makeTempDir('orc-qp-app-');
    const app = createOrcApp({
      orcHome: dir,
      dbPath: ':memory:',
      secrets: new MemorySecretStore(),
      bridge: new FakeBridge(),
    });
    try {
      expect(app.quickPrompts.get('why')?.content).toBe(
        '根因是什么？是否有过度设计? 是否可从设计层面优化修复？',
      );
      app.quickPrompts.upsert({ name: 'diag', content: 'Diagnose issue' });
      expect(app.quickPrompts.get('diag')?.content).toBe('Diagnose issue');
    } finally {
      await app.close();
    }
  });
});

describe('TUI % autocomplete, highlighting, composer behavior, and parity', () => {
  const createProvider = (quickPrompts = BUILTIN_QUICK_PROMPTS) =>
    new OrcAutocompleteProvider({
      cwd: process.cwd(),
      fdPath: null,
      promptTemplates: [],
      quickPrompts,
      acpCommands: [],
      skills: [],
      domainSlugs: ['default'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: [],
    });

  it('extracts % trigger at line start and excludes %% and %<digit>', () => {
    expect(extractQuickPromptTriggerContext(0, '%')).toEqual({
      prefix: '%',
      query: '',
      atLineStart: true,
    });
    expect(extractQuickPromptTriggerContext(0, '%wh')).toEqual({
      prefix: '%wh',
      query: 'wh',
      atLineStart: true,
    });
    expect(extractQuickPromptTriggerContext(0, 'hello %wh')).toEqual({
      prefix: '%wh',
      query: 'wh',
      atLineStart: false,
    });
    expect(extractQuickPromptTriggerContext(1, '%wh')).toEqual({
      prefix: '%wh',
      query: 'wh',
      atLineStart: false,
    });
    expect(extractQuickPromptTriggerContext(0, '%%')).toBeNull();
    expect(extractQuickPromptTriggerContext(0, '%%why')).toBeNull();
    expect(extractQuickPromptTriggerContext(0, '%100')).toBeNull();
  });

  it('provides % suggestions, fuzzy filters by name/desc/content, applies %<name> , and refreshes dynamically', async () => {
    const provider = createProvider();
    const ac = new AbortController();

    expect(provider.shouldTriggerFileCompletion(['%'], 0, 1)).toBe(true);
    expect(provider.shouldTriggerFileCompletion(['%100'], 0, 4)).toBe(false);
    expect(provider.shouldTriggerFileCompletion(['%%'], 0, 2)).toBe(false);

    const allRes = await provider.getSuggestions(['%'], 0, 1, { signal: ac.signal });
    expect(allRes).not.toBeNull();
    expect(allRes?.prefix).toBe('%');
    expect(allRes?.items.length).toBe(BUILTIN_QUICK_PROMPTS.length);
    const first = allRes!.items[0]!;
    expect(isQuickPromptAutocompleteItem(first)).toBe(true);
    expect(shouldAutoSubmitAutocompleteItem(first)).toBe(true);
    expect(first.label).toBe('%why');
    expect(first.description).toContain('[Builtin]');

    // Fuzzy filter by content text
    const contentMatch = await provider.getSuggestions(['%根因'], 0, 3, { signal: ac.signal });
    expect(contentMatch?.items.some((i) => i.value === 'why')).toBe(true);

    // Apply completion inserts '%why '
    const applied = provider.applyCompletion(['%wh'], 0, 3, first, '%wh');
    expect(applied.lines).toEqual(['%why ']);
    expect(applied.cursorCol).toBe(5);

    // Dynamic refresh via setQuickPrompts
    provider.setQuickPrompts([
      ...BUILTIN_QUICK_PROMPTS,
      { name: 'shipit', content: 'Prepare release checklist', source: 'custom' },
    ]);
    expect(provider.getQuickPromptNames().has('shipit')).toBe(true);
    const customRes = await provider.getSuggestions(['%ship'], 0, 5, { signal: ac.signal });
    expect(customRes?.items[0]?.value).toBe('shipit');
    expect(customRes?.items[0]?.description).toContain('[Custom]');

    // $qp argument completions
    const qpSub = await provider.getSuggestions(['$qp '], 0, 4, { signal: ac.signal });
    expect(qpSub?.items.map((i) => i.value)).toContain('list');
    expect(qpSub?.items.map((i) => i.value)).toContain('show ');
    expect(qpSub?.items.map((i) => i.value)).toContain('set ');
    expect(qpSub?.items.map((i) => i.value)).toContain('rm ');

    const qpShow = await provider.getSuggestions(['$qp show w'], 0, 10, { signal: ac.signal });
    expect(qpShow?.items.some((i) => i.value === 'show why')).toBe(true);

    const qpRm = await provider.getSuggestions(['$qp rm '], 0, 7, { signal: ac.signal });
    expect(qpRm?.items.map((i) => i.value)).toEqual(['rm shipit']);
  });

  it('highlights known %<name> tokens at line start without highlighting unknown or numeric tokens', () => {
    const known = new Set(['why', 'tldr']);
    const markBase = (s: string) => `<base>${s}</base>`;

    const plain = highlightSkillTokensInPlainText('%why check this', new Set(), markBase, {
      quickPromptNames: known,
      allowCommandAtLineStart: true,
    });
    expect(plain).not.toContain('<base>%why');
    expect(plain).toContain('<base> check this</base>');

    const unknownPlain = highlightSkillTokensInPlainText('%unknown test', new Set(), markBase, {
      quickPromptNames: known,
      allowCommandAtLineStart: true,
    });
    expect(unknownPlain).toBe('<base>%unknown test</base>');

    const numericPlain = highlightSkillTokensInPlainText('%100 done', new Set(), markBase, {
      quickPromptNames: known,
      allowCommandAtLineStart: true,
    });
    expect(numericPlain).toBe('<base>%100 done</base>');

    const midLinePlain = highlightSkillTokensInPlainText('ask %why now', new Set(), markBase, {
      quickPromptNames: known,
      allowCommandAtLineStart: true,
    });
    expect(midLinePlain).toBe('<base>ask %why now</base>');

    const editorLine = highlightSkillTokensInEditorLine('%why extra', new Set(), {
      quickPromptNames: known,
      allowCommandAtLineStart: true,
    });
    expect(editorLine).toContain('%why');
    expect(editorLine).toContain('extra');

    // F-3: trailing '$' in args must not suppress line-start '%<name>' highlight
    const withDollarArg = highlightSkillTokensInPlainText(
      '%why check $HOME and $ARGUMENTS',
      new Set(),
      markBase,
      {
        quickPromptNames: known,
        allowCommandAtLineStart: true,
      },
    );
    expect(withDollarArg).not.toContain('<base>%why');
    expect(withDollarArg).toContain('<base> check $HOME and $ARGUMENTS</base>');
  });

  it('triggers autocomplete on % in ComposerDock: Tab inserts %<name> , Enter completes and submits', async () => {
    const tui = new TUI(new DummyTerminal());
    const composer = new ComposerDockComponent(tui, {
      mode: 'sage',
      domainSlug: 'default',
      contextLabel: 'Main',
      agentLabel: 'native',
      reasoningEffort: 'medium',
      permissionMode: 'ask',
      outputMode: 'standard',
      displayCwd: '~',
      sessionTokens: 0,
      contextInjected: true,
      expandDetails: false,
      busy: false,
    });
    const provider = createProvider();
    composer.setAutocompleteProvider(provider);

    const submitted: string[] = [];
    composer.editor.onSubmit = (text) => {
      submitted.push(text);
    };

    // Type '%' -> autocomplete opens
    composer.handleInput('%');
    await new Promise((r) => setTimeout(r, 10));
    expect(composer.editor.isShowingAutocomplete()).toBe(true);

    // Tab completes '%why ' without submitting
    composer.handleInput('\t');
    expect(composer.editor.getText()).toBe('%why ');
    expect(submitted).toEqual([]);

    // Clear and test Enter auto-submit
    composer.editor.setText('');
    composer.handleInput('%');
    await new Promise((r) => setTimeout(r, 10));
    expect(composer.editor.isShowingAutocomplete()).toBe(true);

    composer.handleInput('\r');
    expect(submitted).toEqual(['%why']);
  });

  it('classifies %<name> and $qp in busy-submission and registers qp in command parity', () => {
    expect(classifyBusySubmission('%why')).toEqual({ kind: 'queue' });
    expect(classifyBusySubmission('%why extra', { mainOnlyRunning: true })).toEqual({
      kind: 'queue',
    });
    expect(classifyBusySubmission('$qp list')).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$quick-prompt show why')).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });

    expect(ORC_SLASH_COMMANDS.some((c) => c.name === 'qp')).toBe(true);
    expect(COMMAND_PARITY_TABLE.find((c) => c.name === 'qp')?.surface).toBe('tui_and_repl');
    expect(isKnownDollarCommand('qp')).toBe(true);
    expect(isKnownDollarCommand('quick-prompt')).toBe(true);
  });

  it('F-2: switches Inbox from actions focus to composer on % and expands %<name> in [c] custom input paired with selected reply', () => {
    const sampleHandoff: SessionHandoffView = {
      id: 'ho_1',
      workSessionId: 'ws_1',
      sessionCode: 'S-1',
      sessionTitle: 'Demo session',
      domainId: 'dom_1',
      domainSlug: 'default',
      outcome: 'needs_input',
      currentSessionStatus: 'waiting',
      headline: 'Need confirmation',
      summaryMarkdown: 'Please choose an option.',
      summarySource: 'heuristic',
      quickActions: [
        {
          id: '1',
          kind: 'reply',
          label: 'Option A',
          prompt: 'Proceed with Option A',
          recommended: true,
        },
      ],
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const actions: TaskInboxAction[] = [];
    const tui = new TUI(new DummyTerminal());
    const provider = createProvider();
    const overlay = new TaskInboxOverlayComponent(
      { domainSlug: 'default', handoffs: [sampleHandoff], busy: false },
      (action) => actions.push(action),
      () => {},
      {
        tui,
        autocompleteProvider: provider,
        quickPromptNames: provider.getQuickPromptNames(),
      },
    );

    // Move focus to actions bar via Shift+Tab
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');

    // Pressing '%' immediately switches back to composer and inserts '%'
    overlay.handleInput('%');
    expect(overlay.getFocusArea()).toBe('composer');
    expect(overlay.getComposerEditor().getText()).toBe('%');

    // Test resolveInboxReplyQuickPrompt for [c] custom input paired with selected reply
    const store = new SqliteStore({ dbPath: ':memory:' });
    const qpService = new QuickPromptService(store);
    try {
      const expanded = resolveInboxReplyQuickPrompt(qpService, {
        prompt: 'Proceed with Option A\n\n补充说明：\n%why 重点看并发',
        actionId: '1',
        extraNote: '%why 重点看并发',
        actionPrompt: 'Proceed with Option A\n\n补充说明：\n%why 重点看并发',
      });
      expect(expanded.ok).toBe(true);
      if (expanded.ok) {
        expect(expanded.prompt).toContain(
          '根因是什么？是否有过度设计? 是否可从设计层面优化修复？',
        );
        expect(expanded.prompt).toContain('重点看并发');
        expect(expanded.prompt).not.toContain('%why');
      }

      const unknown = resolveInboxReplyQuickPrompt(qpService, {
        prompt: 'Proceed with Option A\n\n补充说明：\n%no_such_qp',
        actionId: '1',
        extraNote: '%no_such_qp',
      });
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) {
        expect(unknown.error).toContain('%no_such_qp');
      }
    } finally {
      store.close();
    }
  });

  it('F-1: supports $qp and $quick-prompt inline inside Inbox overlay and refreshes completions', async () => {
    const dir = await makeTempDir('orc-qp-inbox-');
    const app = createOrcApp({
      orcHome: dir,
      dbPath: ':memory:',
      secrets: new MemorySecretStore(),
      bridge: new FakeBridge(),
    });
    const controller = new OrcTuiController(app, {
      terminal: new DummyTerminal(),
      cwd: dir,
    });
    try {
      const sampleHandoff: SessionHandoffView = {
        id: 'ho_2',
        workSessionId: 'ws_2',
        sessionCode: 'S-2',
        sessionTitle: 'Inbox qp test',
        domainId: app.domains.getActive().id,
        domainSlug: app.domains.getActive().slug,
        outcome: 'needs_input',
        currentSessionStatus: 'waiting',
        headline: 'Waiting',
        summaryMarkdown: 'Waiting for reply.',
        summarySource: 'heuristic',
        quickActions: [],
        status: 'pending',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const overlay = new TaskInboxOverlayComponent(
        { domainSlug: app.domains.getActive().slug, handoffs: [sampleHandoff], busy: false },
        () => {},
        () => {},
        { tui: controller.tui },
      );
      const internal = controller as unknown as {
        activeInboxOverlay?: TaskInboxOverlayComponent;
        inboxAutocomplete: OrcAutocompleteProvider;
        handleInboxInlineCommand: (sessionCode: string, rawInput: string) => Promise<void>;
      };
      internal.activeInboxOverlay = overlay;

      await internal.handleInboxInlineCommand('S-2', '$qp list');
      expect(overlay.getFeedback()?.level).toBe('info');
      expect(overlay.getFeedback()?.message).toContain('%why');

      await internal.handleInboxInlineCommand('S-2', '$qp set ping --desc="Quick ping" Check health');
      expect(overlay.getFeedback()?.level).toBe('ok');
      expect(app.quickPrompts.get('ping')?.content).toBe('Check health');
      expect(internal.inboxAutocomplete.getQuickPromptNames().has('ping')).toBe(true);

      await internal.handleInboxInlineCommand('S-2', '$quick-prompt show ping');
      expect(overlay.getFeedback()?.level).toBe('info');
      expect(overlay.getFeedback()?.message).toContain('Check health');
    } finally {
      await controller.stop();
      await app.close();
    }
  });
});
