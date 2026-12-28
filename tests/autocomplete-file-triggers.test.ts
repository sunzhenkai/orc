import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TUI, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { ComposerDockComponent } from '../src/cli/tui/components/composer-dock.js';

const tempDirs: string[] = [];

async function makeWorkspaceFixture(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-ac-files-'));
  tempDirs.push(dir);
  await fs.mkdir(path.join(dir, '.agents'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src', 'app'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src', 'cli'), { recursive: true });
  await fs.writeFile(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'cli', 'commands.ts'), 'export {};\n', 'utf8');
  return dir;
}

class HeadlessTerminal implements Terminal {
  columns = 120;
  rows = 36;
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

function makeProvider(cwd: string): OrcAutocompleteProvider {
  return new OrcAutocompleteProvider({
    cwd,
    // Force the Node fallback path so tests do not depend on a host `fd` binary.
    fdPath: null,
    activeMode: 'main',
    promptTemplates: [],
    acpCommands: [],
    skills: [
      {
        name: 'taskrail',
        description: 'Persistent task track',
        scope: 'global',
        filePath: '/skills/taskrail/SKILL.md',
        displayPath: '~/.agents/skills/taskrail/SKILL.md',
        dirPath: '/skills/taskrail',
      },
      {
        name: 'way2ship',
        description: 'Single-session auto delivery',
        scope: 'global',
        filePath: '/skills/way2ship/SKILL.md',
        displayPath: '~/.agents/skills/way2ship/SKILL.md',
        dirPath: '/skills/way2ship',
      },
    ],
    domainSlugs: ['personal'],
    sessionCodes: ['S-1'],
    workSessions: [{ code: 'S-1', title: 'Sample session', status: 'active', style: 'sage' }],
    taskKeys: [],
    providerIds: ['openai'],
  });
}

async function flushAutocomplete(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 120));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('OrcAutocompleteProvider file completion triggers', () => {
  it('never falls back to cwd file listing for non-@ spaces, command arguments, paths, or # tokens unless forced', async () => {
    const dir = await makeWorkspaceFixture();
    const ac = makeProvider(dir);
    const signal = new AbortController().signal;

    const suppressedCases = [
      '$ship /taskrail ',
      '$ship /way2ship /tmp/a/b.png orc : ',
      '$ship /tmp/a/b.png',
      '$ship ./src/',
      '$ship "quoted',
      '$orc /taskrail ',
      '$session new my-session ',
      '$council ',
      '$help ',
      '$doctor evolve --offline ',
      'email foo@bar.com ',
      'help me with /taskrail ',
      'ask @oracle ',
      '#src/cli',
      'check src/cli/ ',
      'just a space ',
    ];

    for (const line of suppressedCases) {
      const res = await ac.getSuggestions([line], 0, line.length, { signal, force: false });
      expect(res, `unexpected suggestions for "${line}"`).toBeNull();
    }
  });

  it('closes popup instead of switching to cwd files when typing space after /skill or @role or $ship in ComposerDock', async () => {
    const dir = await makeWorkspaceFixture();
    const tui = new TUI(new HeadlessTerminal());
    const dock = new ComposerDockComponent(tui, {
      mode: 'sage',
      domainSlug: 'personal',
      contextLabel: 'Main',
      agentLabel: 'native',
      reasoningEffort: 'medium',
      permissionMode: 'ask',
      outputMode: 'standard',
      displayCwd: '~/projects',
      sessionTokens: 0,
      contextInjected: true,
      expandDetails: false,
      busy: false,
    });
    dock.setAutocompleteProvider(makeProvider(dir));
    dock.setSkillNames(['taskrail', 'way2ship']);
    dock.focused = true;

    const typeText = async (text: string) => {
      for (const ch of text) {
        dock.handleInput(ch);
      }
      await flushAutocomplete();
    };

    // Screenshot 1 scenario: `$ship /taskrail `
    await typeText('$ship /taskrail');
    expect(dock.editor.isShowingAutocomplete()).toBe(true);
    await typeText(' ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    // Screenshot 2 scenario: continuing free-form text with path + spaces
    await typeText('/tmp/clip-0.png orc : ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    // Non-line-start `/skill ` should also dismiss popup rather than listing files
    dock.editor.setText('');
    await typeText('run /way2ship');
    expect(dock.editor.isShowingAutocomplete()).toBe(true);
    await typeText(' ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    // `@role ` followed by space should dismiss popup rather than listing files
    dock.editor.setText('');
    await typeText('@oracle');
    expect(dock.editor.isShowingAutocomplete()).toBe(true);
    await typeText(' ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    // Explicit `@src/` inside `$ship` opens file completion popup
    dock.editor.setText('');
    await typeText('$ship @src/');
    expect(dock.editor.isShowingAutocomplete()).toBe(true);
    await typeText(' ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);
  });

  it('keeps @file completion, @role + @file merge, explicit Tab path completion, and valid command/skill completions working', async () => {
    const dir = await makeWorkspaceFixture();
    const ac = makeProvider(dir);
    const signal = new AbortController().signal;

    // Valid `$session use ` argument completion still works
    const sessionUse = await ac.getSuggestions(['$session use '], 0, '$session use '.length, {
      signal,
      force: false,
    });
    expect(sessionUse?.items.some((i) => i.value === 'use S-1')).toBe(true);

    // Inline `/skill` inside `$ship /task` still works
    const inlineSkill = await ac.getSuggestions(['$ship /task'], 0, '$ship /task'.length, {
      signal,
      force: false,
    });
    expect(inlineSkill?.items.some((i) => i.value === 'taskrail')).toBe(true);

    // `@file` completion works (including scoped `@src/` and top-level `@README`)
    const atFile = await ac.getSuggestions(['check @README'], 0, 'check @README'.length, {
      signal,
      force: false,
    });
    expect(atFile?.prefix).toBe('@README');
    expect(atFile?.items.some((i) => i.value === '@README.md')).toBe(true);

    const atScoped = await ac.getSuggestions(['$ship @src/'], 0, '$ship @src/'.length, {
      signal,
      force: false,
    });
    expect(atScoped?.prefix).toBe('@src/');
    expect(atScoped?.items.some((i) => i.value.includes('commands.ts'))).toBe(true);

    const atWithoutFd = await new OrcAutocompleteProvider({
      cwd: dir,
      fdPath: null,
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: [],
      skills: [],
      domainSlugs: ['personal'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: [],
    }).getSuggestions(['@README'], 0, '@README'.length, { signal, force: false });
    expect(atWithoutFd?.items.some((i) => i.value === '@README.md')).toBe(true);

    // `@` merges roles and files
    const atAll = await ac.getSuggestions(['@'], 0, 1, { signal, force: false });
    expect(atAll?.items.some((i) => i.label === '@oracle')).toBe(true);
    expect(atAll?.items.some((i) => i.value === '@README.md' || i.value === '@src/')).toBe(true);

    // Explicit Tab (`force: true`) still allows path completion
    const forcedPath = await ac.getSuggestions(['open src/'], 0, 'open src/'.length, {
      signal,
      force: true,
    });
    expect(forcedPath?.items.some((i) => i.value === 'src/cli/')).toBe(true);

    // Applying `@file` completion right after `$session ` uses file applyCompletion (adds trailing space)
    const applied = ac.applyCompletion(
      ['$session @READ'],
      0,
      '$session @READ'.length,
      { value: '@README.md', label: 'README.md' },
      '@READ',
    );
    expect(applied.lines[0]).toBe('$session @README.md ');
  });

  it('rejects forced Tab file listing on empty input, trailing spaces, bare words, unknown single-slash skills, #, $, and URLs', async () => {
    const dir = await makeWorkspaceFixture();
    const ac = makeProvider(dir);
    const signal = new AbortController().signal;

    const suppressedForcedCases = [
      '',
      '   ',
      '$ship /taskrail ',
      '$ship /way2ship /tmp/a/b.png orc : ',
      'open src/ ',
      'open "',
      'open "hello world',
      'open READ',
      '$bg R',
      '$bg d',
      'just a space ',
      '#src/cli',
      'run $foo/bar',
      'run /nonexistent-skill',
      'see https://example.com/foo',
      '//comment',
    ];

    for (const line of suppressedForcedCases) {
      expect(
        ac.shouldTriggerFileCompletion([line], 0, line.length),
        `shouldTriggerFileCompletion should be false for "${line}"`,
      ).toBe(false);
      const res = await ac.getSuggestions([line], 0, line.length, { signal, force: true });
      expect(res, `unexpected forced suggestions for "${line}"`).toBeNull();
    }

    // Legitimate explicit path prefixes still work on Tab (`force: true`)
    const allowedForcedCases: Array<{ line: string; expectedSubstring: string }> = [
      { line: 'open src/', expectedSubstring: 'src/cli/' },
      { line: 'open src/cl', expectedSubstring: 'src/cli/' },
      { line: 'open ./', expectedSubstring: './README.md' },
      { line: 'open ./READ', expectedSubstring: './README.md' },
      { line: 'open "src/', expectedSubstring: '"src/cli/"' },
      { line: '--file=src/', expectedSubstring: 'src/cli/' },
      { line: `open ${dir}/`, expectedSubstring: `${dir}/README.md` },
    ];

    for (const { line, expectedSubstring } of allowedForcedCases) {
      expect(
        ac.shouldTriggerFileCompletion([line], 0, line.length),
        `shouldTriggerFileCompletion should be true for "${line}"`,
      ).toBe(true);
      const res = await ac.getSuggestions([line], 0, line.length, { signal, force: true });
      expect(
        res?.items.some((i) => i.value.includes(expectedSubstring)),
        `expected "${expectedSubstring}" for forced "${line}", got ${JSON.stringify(res?.items)}`,
      ).toBe(true);
    }
  });

  it('prevents Tab-forced autocomplete from leaking sticky force mode into spaces or bare words and ignores Tab on trailing spaces', async () => {
    const dir = await makeWorkspaceFixture();
    const tui = new TUI(new HeadlessTerminal());
    const dock = new ComposerDockComponent(tui, {
      mode: 'sage',
      domainSlug: 'personal',
      contextLabel: 'Main',
      agentLabel: 'native',
      reasoningEffort: 'medium',
      permissionMode: 'ask',
      outputMode: 'standard',
      displayCwd: '~/projects',
      sessionTokens: 0,
      contextInjected: true,
      expandDetails: false,
      busy: false,
    });
    dock.setAutocompleteProvider(makeProvider(dir));
    dock.setSkillNames(['taskrail', 'way2ship']);
    dock.focused = true;

    const sendKeys = async (keys: string) => {
      for (const ch of keys) {
        dock.handleInput(ch);
      }
      await flushAutocomplete();
    };

    // 1. Direct Tab on empty line or trailing space must not open cwd file listing
    dock.handleInput('\t');
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    await sendKeys('$bg /taskrail ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);
    dock.handleInput('\t');
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    await sendKeys('/tmp/clip-0.png orc : ');
    dock.handleInput('\t');
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    // 2. Sticky force leak: open `$session ` via Tab (`autocompleteState = 'force'`),
    // then keep typing `new /taskrail ` or `R` without picking from the menu
    dock.editor.setText('');
    await sendKeys('$session ');
    dock.handleInput('\x1b'); // Esc closes regular popup
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    dock.handleInput('\t'); // Opens `$session ` subcommands in Tab-forced state
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(true);

    await sendKeys('new ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    await sendKeys('/taskrail');
    expect(dock.editor.isShowingAutocomplete()).toBe(true);
    await sendKeys(' ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    await sendKeys('R');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    // 3. Explicit Tab on `open src/` opens multi-item popup, narrows on `c`,
    // and closes cleanly (not frozen, not cwd files) on space or backspace out of path
    dock.editor.setText('');
    await sendKeys('open src/');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    dock.handleInput('\t');
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(true);

    await sendKeys(' ');
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    dock.editor.setText('');
    await sendKeys('open src/');
    dock.handleInput('\t');
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(true);

    dock.handleInput('\x7f'); // Backspace -> `open src`
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(false);

    dock.editor.setText('');
    await sendKeys('open src/');
    dock.handleInput('\t');
    await flushAutocomplete();
    expect(dock.editor.isShowingAutocomplete()).toBe(true);
    await sendKeys('c'); // Narrows to `src/cli/`
    expect(dock.editor.isShowingAutocomplete()).toBe(true);
    dock.handleInput('\t');
    await flushAutocomplete();
    expect(dock.editor.getText()).toBe('open src/cli/');
  });
});
