import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { CURSOR_MARKER, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DiscoveredSkill } from '../src/adapters/workspace/workspace-inspector.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  normalizeAutoRoutedSlashCommand as parityNormalizeAutoRoutedSlashCommand,
  parseDollarCommand,
} from '../src/cli/command-parity.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission, OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import {
  highlightSkillTokensInEditorLine,
  highlightSkillTokensInPlainText,
} from '../src/cli/tui/components/composer-dock.js';
import { palette } from '../src/cli/tui/theme.js';
import { normalizeAutoRoutedSlashCommand } from '../src/domain/orc-command.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const originalTerm = process.env['TERM'];
const originalNoColor = process.env['NO_COLOR'];

beforeEach(() => {
  process.env['TERM'] = 'xterm-256color';
  delete process.env['NO_COLOR'];
});

afterEach(async () => {
  if (originalTerm === undefined) delete process.env['TERM'];
  else process.env['TERM'] = originalTerm;
  if (originalNoColor === undefined) delete process.env['NO_COLOR'];
  else process.env['NO_COLOR'] = originalNoColor;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

class MemoryTerminal implements Terminal {
  columns = 120;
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

  async drainInput(): Promise<void> {}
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
    apiKey: 'test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

function makeSkill(name: string, description: string): DiscoveredSkill {
  return {
    name,
    description,
    scope: 'project',
    filePath: `/tmp/skills/${name}/SKILL.md`,
    displayPath: `.agents/skills/${name}/SKILL.md`,
  };
}

describe('s151: /exit -> $exit auto-routing across domain, parity, autocomplete, composer, TUI & REPL', () => {
  it('normalizeAutoRoutedSlashCommand strictly routes /exit (and --force / -f) while leaving non-matches untouched', () => {
    expect(parityNormalizeAutoRoutedSlashCommand).toBe(normalizeAutoRoutedSlashCommand);

    expect(normalizeAutoRoutedSlashCommand('/exit')).toBe('$exit');
    expect(normalizeAutoRoutedSlashCommand('  /exit  ')).toBe('$exit');
    expect(normalizeAutoRoutedSlashCommand('/EXIT')).toBe('$exit');
    expect(normalizeAutoRoutedSlashCommand('/exit --force')).toBe('$exit --force');
    expect(normalizeAutoRoutedSlashCommand('/Exit   --FORCE')).toBe('$exit --force');
    expect(normalizeAutoRoutedSlashCommand('/exit -f')).toBe('$exit -f');
    expect(normalizeAutoRoutedSlashCommand('  /EXIT  -F  ')).toBe('$exit -f');

    // Non-matching cases must remain trimmed verbatim
    expect(normalizeAutoRoutedSlashCommand('/exit now')).toBe('/exit now');
    expect(normalizeAutoRoutedSlashCommand('/exit --force extra')).toBe('/exit --force extra');
    expect(normalizeAutoRoutedSlashCommand('/exit --unknown')).toBe('/exit --unknown');
    expect(normalizeAutoRoutedSlashCommand('/exit-hook')).toBe('/exit-hook');
    expect(normalizeAutoRoutedSlashCommand('/exit/foo')).toBe('/exit/foo');
    expect(normalizeAutoRoutedSlashCommand('please /exit')).toBe('please /exit');
    expect(normalizeAutoRoutedSlashCommand('/quit')).toBe('/quit');
    expect(normalizeAutoRoutedSlashCommand('/help')).toBe('/help');
    expect(normalizeAutoRoutedSlashCommand('$exit')).toBe('$exit');
    expect(normalizeAutoRoutedSlashCommand('   ')).toBe('');
  });

  it('parseDollarCommand routes /exit variants and leaves non-matches as null', () => {
    expect(parseDollarCommand('/exit')).toEqual({
      raw: '$exit',
      name: 'exit',
      rest: '',
    });
    expect(parseDollarCommand('  /exit --force  ')).toEqual({
      raw: '$exit --force',
      name: 'exit',
      rest: '--force',
    });
    expect(parseDollarCommand('/EXIT -F')).toEqual({
      raw: '$exit -f',
      name: 'exit',
      rest: '-f',
    });

    expect(parseDollarCommand('/exit now')).toBeNull();
    expect(parseDollarCommand('/exit-hook')).toBeNull();
    expect(parseDollarCommand('/exit/foo')).toBeNull();
    expect(parseDollarCommand('please /exit')).toBeNull();
    expect(parseDollarCommand('/quit')).toBeNull();
    expect(parseDollarCommand('/help')).toBeNull();
  });

  it('classifyBusySubmission treats /exit variants as immediate non-mutating commands and queues non-matches', () => {
    for (const cmd of ['/exit', ' /exit ', '/EXIT', '/exit --force', '/exit -f', '/Exit -F']) {
      expect(classifyBusySubmission(cmd), cmd).toEqual({
        kind: 'immediate',
        affectsNextTurn: false,
      });
      expect(
        classifyBusySubmission(cmd, { hasActiveWorkSession: true, activeSessionCode: 'S-1' }),
        `work_session ${cmd}`,
      ).toEqual({
        kind: 'immediate',
        affectsNextTurn: false,
      });
    }

    for (const nonExit of ['/exit now', '/exit-hook', '/exit/foo', 'please /exit', '/quit']) {
      expect(classifyBusySubmission(nonExit), nonExit).toEqual({ kind: 'queue' });
    }
  });

  it('OrcAutocompleteProvider prepends /exit -> $exit ahead of matching skills and respects scope/position/boundary', async () => {
    const exitMentionSkill = makeSkill(
      'session-wrap',
      'Wrap up and exit a session cleanly with verification checklist',
    );
    const exitHyphenSkill = makeSkill('exit-hook', 'Run cleanup hooks on exit');

    const baseSources = {
      cwd: process.cwd(),
      promptTemplates: [],
      acpCommands: [],
      skills: [exitMentionSkill, exitHyphenSkill],
      domainSlugs: ['personal'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: [],
    };

    const mainProvider = new OrcAutocompleteProvider(baseSources);
    const signal = new AbortController().signal;

    // 1. Line-start /exit prepends auto-routed $exit item ahead of skills mentioning 'exit'
    expect(mainProvider.shouldTriggerFileCompletion(['/exit'], 0, 5)).toBe(true);
    const res = await mainProvider.getSuggestions(['/exit'], 0, 5, { signal });
    expect(res).not.toBeNull();
    expect(res!.prefix).toBe('/exit');
    expect(res!.items[0]).toMatchObject({
      value: 'exit',
      label: '/exit -> $exit',
      kind: 'command',
      autoSubmitOnConfirm: true,
    });
    expect(res!.items.some((i) => i.value === 'session-wrap')).toBe(true);

    // Applying the first suggestion replaces `/exit` with `$exit `
    const applied = mainProvider.applyCompletion(['/exit'], 0, 5, res!.items[0]!, res!.prefix);
    expect(applied.lines[0]).toBe('$exit ');

    // Case-insensitive `/EXIT` preserves user prefix in label
    const upperRes = await mainProvider.getSuggestions(['/EXIT'], 0, 5, { signal });
    expect(upperRes?.items[0]).toMatchObject({
      value: 'exit',
      label: '/EXIT -> $exit',
      kind: 'command',
      autoSubmitOnConfirm: true,
    });

    // Works even with zero skills configured
    const noSkillProvider = new OrcAutocompleteProvider({ ...baseSources, skills: [] });
    expect(noSkillProvider.shouldTriggerFileCompletion(['/exit'], 0, 5)).toBe(true);
    const noSkillRes = await noSkillProvider.getSuggestions(['/exit'], 0, 5, { signal });
    expect(noSkillRes?.items).toHaveLength(1);
    expect(noSkillRes?.items[0]).toMatchObject({
      value: 'exit',
      label: '/exit -> $exit',
      kind: 'command',
      autoSubmitOnConfirm: true,
    });

    // 2. Inbox scope does NOT offer `/exit -> $exit`
    const inboxProvider = new OrcAutocompleteProvider({
      ...baseSources,
      scope: 'inbox',
      skills: [],
    });
    expect(inboxProvider.shouldTriggerFileCompletion(['/exit'], 0, 5)).toBe(false);
    expect(await inboxProvider.getSuggestions(['/exit'], 0, 5, { signal })).toBeNull();

    const inboxWithSkill = new OrcAutocompleteProvider({
      ...baseSources,
      scope: 'inbox',
    });
    const inboxSkillRes = await inboxWithSkill.getSuggestions(['/exit'], 0, 5, { signal });
    expect(inboxSkillRes?.items.every((i) => i.kind !== 'command')).toBe(true);

    // 3. Inline `/exit` does NOT offer `/exit -> $exit`
    const inlineRes = await mainProvider.getSuggestions(['please /exit'], 0, 12, { signal });
    expect(inlineRes?.items.every((i) => i.kind !== 'command')).toBe(true);
    expect(noSkillProvider.shouldTriggerFileCompletion(['please /exit'], 0, 12)).toBe(false);

    // 4. Second line `/exit` does NOT offer `/exit -> $exit`
    const line1Res = await mainProvider.getSuggestions(['first line', '/exit'], 1, 5, { signal });
    expect(line1Res?.items.every((i) => i.kind !== 'command')).toBe(true);

    // 5. `/exit-` does NOT offer `/exit -> $exit`
    const hyphenRes = await mainProvider.getSuggestions(['/exit-'], 0, 6, { signal });
    expect(hyphenRes?.items.every((i) => i.kind !== 'command')).toBe(true);
    expect(hyphenRes?.items.some((i) => i.value === 'exit-hook')).toBe(true);

    // 6. `/quit` does NOT offer auto-routed command
    expect(noSkillProvider.shouldTriggerFileCompletion(['/quit'], 0, 5)).toBe(false);
    expect(await noSkillProvider.getSuggestions(['/quit'], 0, 5, { signal })).toBeNull();
  });

  it('composer highlights line-start auto-routed /exit as command without duplicate skill overlap', () => {
    const emptySkills = new Set<string>();
    const withExitSkill = new Set<string>(['exit', 'exit-hook']);

    // Line-start `/exit`, `/exit --force`, `/EXIT -f` get commandToken even with zero skills
    const plainExit = highlightSkillTokensInPlainText('/exit', emptySkills);
    expect(plainExit).toBe(palette.commandToken('/exit'));

    const plainForce = highlightSkillTokensInPlainText('  /exit --force', emptySkills);
    expect(plainForce).toBe(`  ${palette.commandToken('/exit')} --force`);

    const plainShortFlag = highlightSkillTokensInPlainText('/EXIT -f', emptySkills);
    expect(plainShortFlag).toBe(`${palette.commandToken('/EXIT')} -f`);

    // Editor line with cursor marker + trailing padding highlights `/exit` as command and preserves width
    const rendered = `/exit${CURSOR_MARKER}\x1b[7m \x1b[0m   `;
    const styledEditor = highlightSkillTokensInEditorLine(rendered, emptySkills);
    expect(styledEditor).toContain(palette.commandToken('/exit'));
    expect(styledEditor).toContain(CURSOR_MARKER);
    expect(visibleWidth(styledEditor)).toBe(visibleWidth(rendered));

    // When a skill named `exit` exists, `/exit` is highlighted only once as command (not skill)
    const dedupStyled = highlightSkillTokensInPlainText('/exit', withExitSkill);
    expect(dedupStyled).toBe(palette.commandToken('/exit'));
    expect(dedupStyled).not.toContain(palette.skillToken('/exit'));

    // Non-auto-routed lines do NOT get commandToken
    expect(highlightSkillTokensInPlainText('/exit now', emptySkills)).toBe('/exit now');
    expect(highlightSkillTokensInPlainText('/exit-hook', withExitSkill)).toBe(
      palette.skillToken('/exit-hook'),
    );
    expect(highlightSkillTokensInPlainText('/exit/foo', emptySkills)).toBe('/exit/foo');
    expect(highlightSkillTokensInPlainText('please /exit', emptySkills)).toBe('please /exit');
    expect(highlightSkillTokensInPlainText('/quit', emptySkills)).toBe('/quit');

    // Disallowed when allowCommandAtLineStart is false (multiline line 1+) or `exit` absent from commandNames
    expect(
      highlightSkillTokensInEditorLine('/exit', emptySkills, { allowCommandAtLineStart: false }),
    ).toBe('/exit');
    expect(
      highlightSkillTokensInEditorLine('/exit', emptySkills, {
        commandNames: new Set(['help', 'orc']),
      }),
    ).toBe('/exit');
  });

  it('OrcTuiController routes /exit in Main idle, WorkSession idle, TaskWorker idle, running bg 2-step confirm, and /exit --force / -f', async () => {
    // 1. Main idle
    {
      const dir = await makeTempDir('orc-s151-main-idle-');
      const bridge = new FakeBridge(async () => ({ text: 'should not be called' }));
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      try {
        seedProvider(app);
        const ctrl = new OrcTuiController(app, {
          terminal: new MemoryTerminal(),
          cwd: dir,
          autoSummaryOnFinish: false,
        });
        const runPromise = ctrl.run();
        await ctrl.handleSubmit('/exit');
        await runPromise;
        expect(bridge.calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    }

    // 2. WorkSession idle
    {
      const dir = await makeTempDir('orc-s151-ws-idle-');
      const bridge = new FakeBridge(async () => ({ text: 'should not be called' }));
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      try {
        seedProvider(app);
        const ws = app.workSessions.createWorkSession({
          title: 'Active WorkSession',
          goal: 'Verify /exit in work session',
          cwd: dir,
        });
        const ctrl = new OrcTuiController(app, {
          terminal: new MemoryTerminal(),
          cwd: dir,
          workSessionRef: ws.code,
          autoSummaryOnFinish: false,
        });
        const runPromise = ctrl.run();
        await ctrl.handleSubmit('/exit');
        await runPromise;
        expect(bridge.calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    }

    // 3. TaskWorker idle
    {
      const dir = await makeTempDir('orc-s151-worker-idle-');
      const bridge = new FakeBridge(async () => ({ text: 'should not be called' }));
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      try {
        seedProvider(app);
        const ws = app.workSessions.createWorkSession({
          title: 'TaskWorker Session',
          goal: 'Verify /exit in attached task worker',
          cwd: dir,
        });
        const task = app.sessionTasks.addExecutableTask(ws.code, {
          key: 'T-1',
          title: 'Worker task',
          objective: 'Test task worker /exit',
        });
        const ctrl = new OrcTuiController(app, {
          terminal: new MemoryTerminal(),
          cwd: dir,
          workSessionRef: ws.code,
          taskKey: task.key!,
          autoSummaryOnFinish: false,
        });
        const runPromise = ctrl.run();
        expect(
          (ctrl as unknown as { attachedTask?: { key?: string } }).attachedTask?.key,
        ).toBe('T-1');
        await ctrl.handleSubmit('/exit');
        await runPromise;
        expect(bridge.calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    }

    // 4. Running background WorkSession: 2-step 10s graceful-exit confirmation
    {
      const dir = await makeTempDir('orc-s151-bg-confirm-');
      const bgStarted = createDeferred<void>();
      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('HOLD_BG')) {
          bgStarted.resolve();
          return await new Promise((_res, rej) => {
            req.signal?.addEventListener('abort', () => rej(new Error('Aborted')), { once: true });
          });
        }
        return { text: 'ok' };
      });
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      try {
        seedProvider(app);
        const ctrl = new OrcTuiController(app, {
          terminal: new MemoryTerminal(),
          cwd: dir,
          autoSummaryOnFinish: false,
        });
        const runPromise = ctrl.run();
        const handle = app.workSessionRunner.dispatchTurn({
          domainSlug: 'personal',
          title: 'Running bg task',
          goal: 'HOLD_BG',
          input: 'HOLD_BG',
          cwd: dir,
        });
        await bgStarted.promise;

        // First /exit warns and stays open
        await ctrl.handleSubmit('/exit');
        const warnText = stripAnsi(ctrl.feed.render(120).join('\n'));
        expect(warnText).toContain(handle.session.code);
        expect(app.workSessionRunner.isRunning(handle.session.id)).toBe(true);

        // Second /exit within 10s pauses bg session and quits cleanly
        await ctrl.handleSubmit('/exit');
        await runPromise;
        await handle.promise.catch(() => {});
        expect(app.workSessions.getWorkSession(handle.session.id).status).toBe('paused');
      } finally {
        await app.close();
      }
    }

    // 5. Busy foreground / bg with `/exit --force` and `/exit -f` exits immediately in 1 step
    for (const forceCmd of ['/exit --force', '/exit -f']) {
      const dir = await makeTempDir('orc-s151-force-');
      const fgStarted = createDeferred<void>();
      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('HOLD_MAIN')) {
          fgStarted.resolve();
          return await new Promise((_res, rej) => {
            req.signal?.addEventListener('abort', () => rej(new Error('Aborted')), { once: true });
          });
        }
        return { text: 'ok' };
      });
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      try {
        seedProvider(app);
        const ctrl = new OrcTuiController(app, {
          terminal: new MemoryTerminal(),
          cwd: dir,
          autoSummaryOnFinish: false,
        });
        const runPromise = ctrl.run();
        const fgTurn = ctrl.handleSubmit('$orc HOLD_MAIN');
        await fgStarted.promise;

        await ctrl.handleSubmit(forceCmd);
        await runPromise;
        await fgTurn.catch(() => {});
      } finally {
        await app.close();
      }
    }
  });

  it('OrcTuiController editor typing /exit + Enter exits instead of completing a skill whose description mentions exit', async () => {
    const dir = await makeTempDir('orc-s151-editor-skill-');
    const skillDir = path.join(dir, '.agents', 'skills', 'session-wrap');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: session-wrap',
        'description: Wrap up and exit a session cleanly with verification',
        '---',
        'Always verify before exit.',
      ].join('\n'),
      'utf8',
    );

    const bridge = new FakeBridge(async () => ({ text: 'should not be called' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, {
        terminal: term,
        cwd: dir,
        autoSummaryOnFinish: false,
      });
      const runPromise = ctrl.run();

      // Wait for async workspace skill discovery to register `session-wrap`
      await waitFor(() => ctrl.composer.editor.getText() === '' && ctrl.composer.render(120).length > 0);
      await waitFor(() => {
        const rendered = stripAnsi(ctrl.composer.render(120).join('\n'));
        return rendered.length > 0;
      });
      // Give workspace snapshot refresh a moment to populate discovered skills
      await waitFor(() => {
        const provider = (ctrl as unknown as { autocomplete: OrcAutocompleteProvider }).autocomplete;
        return provider.getSkillCount() > 0;
      });

      for (const ch of '/exit') {
        term.sendInput(ch);
      }
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());

      const popup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(popup).toContain('/exit -> $exit');

      // Pressing Enter confirms the auto-routed `$exit` item and exits cleanly (never inserts `/session-wrap`)
      term.sendInput('\r');
      await runPromise;

      expect(bridge.calls).toHaveLength(0);
      expect(ctrl.composer.editor.getText()).not.toContain('/session-wrap');
    } finally {
      await app.close();
    }

    // Also verify autocomplete retrigger & Enter exit when NO skills exist in workspace
    const emptyDir = await makeTempDir('orc-s151-editor-noskill-');
    const emptyBridge = new FakeBridge(async () => ({ text: 'should not be called' }));
    const emptyApp = createOrcApp({ dbPath: ':memory:', homeDir: emptyDir, bridge: emptyBridge });
    try {
      seedProvider(emptyApp);
      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(emptyApp, {
        terminal: term,
        cwd: emptyDir,
        autoSummaryOnFinish: false,
      });
      const runPromise = ctrl.run();

      for (const ch of '/exit') {
        term.sendInput(ch);
      }
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(stripAnsi(ctrl.composer.render(120).join('\n'))).toContain('/exit -> $exit');

      term.sendInput('\r');
      await runPromise;
      expect(emptyBridge.calls).toHaveLength(0);
    } finally {
      await emptyApp.close();
    }
  });

  it('plain REPL exits cleanly on /exit without invoking the LLM bridge', async () => {
    const dir = await makeTempDir('orc-s151-repl-');
    const bridge = new FakeBridge(async () => ({ text: 'should not be called' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const input = new PassThrough();
      const output = new PassThrough();
      let promptCount = 0;
      output.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('>')) {
          promptCount += 1;
        }
      });

      const origOut = process.stdout.write.bind(process.stdout);
      process.stdout.write = (() => true) as typeof process.stdout.write;
      try {
        const replPromise = startChatRepl(app, {
          cwd: dir,
          input,
          output,
        });
        await waitFor(() => promptCount >= 1);

        input.write('/exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origOut;
      }

      expect(bridge.calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
