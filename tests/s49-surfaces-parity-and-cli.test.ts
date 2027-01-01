import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli, isDirectCliEntrypoint, runCliEntrypoint } from '../src/cli/bin.js';
import {
  COMMAND_PARITY_TABLE,
  getTuiOnlyCommandHint,
  parseDollarCommand,
  TUI_ONLY_COMMAND_SET,
} from '../src/cli/command-parity.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission, OrcTuiController } from '../src/cli/tui/app.js';
import { ORC_SLASH_COMMANDS } from '../src/cli/tui/commands.js';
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

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '');

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
  columns = 132;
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

async function captureOutput(
  fn: () => Promise<void>,
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined; error?: unknown }> {
  let stdout = '';
  let stderr = '';
  process.exitCode = undefined;
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
    return { stdout, stderr, exitCode: process.exitCode };
  } catch (error) {
    return { stdout, stderr, exitCode: process.exitCode, error };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    apiKey: 'test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('s49: Three-surface command parity, active preset resolution, CLI contracts & TUI busy/exit/doctor hardening', () => {
  it('enforces command-parity matrix, whitespace boundary tokenization, unknown-$ rejection, REPL parity commands, SIGINT abort, and @role write-gate (A11)', async () => {
    // 1. Tokenizer boundary checks
    expect(parseDollarCommand('$task list')).toEqual({
      raw: '$task list',
      name: 'task',
      rest: 'list',
    });
    expect(parseDollarCommand('$task-foo bar')).toEqual({
      raw: '$task-foo bar',
      name: 'task-foo',
      rest: 'bar',
    });
    expect(parseDollarCommand('$100 for lunch')).toBeNull();
    expect(parseDollarCommand('$$escaped')).toBeNull();

    // 2. Every ORC_SLASH_COMMANDS entry is classified in COMMAND_PARITY_TABLE
    const parityNames = new Set(COMMAND_PARITY_TABLE.map((c) => c.name));
    for (const cmd of ORC_SLASH_COMMANDS) {
      expect(parityNames.has(cmd.name), `missing in COMMAND_PARITY_TABLE: ${cmd.name}`).toBe(true);
    }
    for (const tuiOnly of TUI_ONLY_COMMAND_SET) {
      expect(getTuiOnlyCommandHint(tuiOnly)).toBeTruthy();
    }

    // 3. Live REPL verification: TUI-only hints, unknown $ rejection, new parity commands, SIGINT abort & @fixer write-gate
    const dir = await makeTempDir('orc-s49-repl-');
    const slowTurnStarted = createDeferred<void>();
    let observedAbort = false;
    let observedSpecialistWriteGated: boolean | undefined;
    let observedSpecialistEffort: string | undefined;
    let observedSpecialistTaskId: string | undefined;

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('SLOW_SIGINT_TURN')) {
        slowTurnStarted.resolve();
        return await new Promise((_res, rej) => {
          req.signal?.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              rej(new Error('Aborted by SIGINT'));
            },
            { once: true },
          );
        });
      }
      if (req.input.includes('FIXER_GATE_CHECK')) {
        observedSpecialistWriteGated = req.isWorkspaceReadOnly?.();
        observedSpecialistEffort = req.reasoningEffort;
        observedSpecialistTaskId = req.sessionId;
        return { text: 'Fixer checked gate.' };
      }
      return { text: `Echo: ${req.input}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      // Create a write-gated $epic WorkSession (plan_approval) to verify @fixer receives isWorkspaceReadOnly=true
      const gatedSession = app.workSessions.createWorkSession({
        title: 'Epic write-gated session',
        goal: 'Design formal plan before edits',
        preset: 'epic',
        cwd: dir,
      });

      const input = new PassThrough();
      const output = new PassThrough();
      let replOut = '';
      let promptCount = 0;
      let triggerSigint: (() => void) | undefined;
      output.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('>')) {
          promptCount += 1;
        }
      });
      const origOut = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut += String(chunk);
        return true;
      }) as typeof process.stdout.write;

      try {
        const replPromise = startChatRepl(app, {
          cwd: dir,
          input,
          output,
          onReady: (ctrl) => {
            triggerSigint = ctrl.triggerSigint;
          },
        });
        await waitFor(() => promptCount >= 1);

        const callsBeforeCmds = bridge.calls.length;

        const sendAndWait = async (cmd: string, expectedText: string) => {
          const beforePrompts = promptCount;
          input.write(`${cmd}\n`);
          await waitFor(
            () => promptCount > beforePrompts && stripAnsi(replOut).includes(expectedText),
          );
        };

        // TUI-only commands produce clear hint without hitting LLM; $switch sets default WorkSession style in Plain REPL!
        await sendAndWait('$board', "'$board' is TUI-only");
        await sendAndWait('$switch orchestrator', 'Default WorkSession style -> orchestrator');
        await sendAndWait('$switch sage', 'Default WorkSession style -> sage');
        // Unknown / prefix-colliding commands rejected cleanly without hitting LLM
        await sendAndWait('$premission auto', "Unknown command '$premission'");
        await sendAndWait('$task-typo', "Unknown command '$task-typo'");
        // Newly added REPL parity commands
        await sendAndWait('$session list', gatedSession.code);
        await sendAndWait('$model', 'gpt-4o');
        await sendAndWait('$think high', 'Reasoning effort set to high');
        await sendAndWait('$provider list', 'openai');
        await sendAndWait('$context list', 'Workspace Context');
        await sendAndWait('$prompt', 'No prompt templates');
        await sendAndWait('$doctor', 'All checks passed');
        await sendAndWait('$session digest', 'No pending session handoffs to digest');
        expect(bridge.calls.length).toBe(callsBeforeCmds);

        const plainCmds = stripAnsi(replOut);
        expect(plainCmds).toContain("'$board' is TUI-only");
        expect(plainCmds).toContain('Default WorkSession style -> sage');
        expect(plainCmds).toContain("Unknown command '$premission'");
        expect(plainCmds).toContain("Unknown command '$task-typo'");
        expect(plainCmds).toContain('Reasoning effort set to high');
        expect(plainCmds).toContain('Workspace Context');
        expect(plainCmds).toContain('All checks passed');

        // Enter write-gated $epic session and run @fixer -> forwards sessionId, effort='high', and write gate
        await sendAndWait(
          `$session use ${gatedSession.code}`,
          `Switched to session ${gatedSession.code}`,
        );
        await sendAndWait('@fixer FIXER_GATE_CHECK', 'Fixer checked gate.');
        expect(observedSpecialistWriteGated).toBe(true);
        expect(observedSpecialistEffort).toBe('high');
        expect(observedSpecialistTaskId).toBeTruthy();

        // SIGINT cancels active turn without exiting REPL!
        const beforeSigintPrompts = promptCount;
        input.write('SLOW_SIGINT_TURN\n');
        await slowTurnStarted.promise;
        triggerSigint?.();
        await waitFor(
          () =>
            observedAbort &&
            replOut.includes('[Cancelled active turn]') &&
            promptCount > beforeSigintPrompts,
        );

        // REPL is still alive after SIGINT abort and accepts $exit cleanly
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origOut;
      }
    } finally {
      await app.close();
    }
  });

  it('propagates active ACP preset model & effort across CLI/REPL/TUI and preserves manual model override on TUI restart (B8)', async () => {
    const dir = await makeTempDir('orc-s49-b8-');
    const observed: Array<{ model?: string; effort?: string; agentRef?: string }> = [];
    const bridge = new FakeBridge(async (req) => {
      observed.push({
        model: req.binding.model,
        effort: req.reasoningEffort,
        agentRef: req.binding.acpAgentId ?? req.binding.providerId,
      });
      return { text: 'Preset ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      app.agents.updateHarnixSettings({
        acp: {
          agents: {
            codex: {
              id: 'codex',
              name: 'Codex',
              enabled: true,
              command: process.execPath,
              args: [],
              envPassthrough: [],
              cwdPolicy: 'session',
              initTimeoutMs: 5000,
              promptTimeoutMs: 10000,
              idleTimeoutMs: 10000,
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
        },
      });

      app.agents.saveAgentPreset({
        id: 'codex-deep',
        binding: { harnessKind: 'acp', acpAgentId: 'codex', model: 'gpt-5-codex' },
        reasoningEffort: 'high',
        activate: true,
      });
      app.agents.activateAgentPreset('codex-deep', { global: true });

      // Direct resolveBinding (used by CLI & REPL) now preserves ACP model + reasoningEffort!
      const domain = app.domains.resolve('default');
      const resolved = app.agents.resolveBinding({ domain });
      expect(resolved.binding.harnessKind).toBe('acp');
      expect(resolved.binding.acpAgentId).toBe('codex');
      expect(resolved.binding.model).toBe('gpt-5-codex');
      expect(resolved.binding.reasoningEffort).toBe('high');

      // ChatService.sendMessage forwards both model and reasoningEffort without TUI
      const ses = app.chat.createMainSession({ domainSlug: 'default', cwd: dir });
      await app.chat.sendMessage({ sessionId: ses.id, input: 'check preset' });
      expect(observed[0]).toEqual({
        model: 'gpt-5-codex',
        effort: 'high',
        agentRef: 'codex',
      });

      // Native preset + subsequent manual model change -> TUI restart MUST NOT overwrite manual model
      app.agents.saveAgentPreset({
        id: 'mini-fast',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o-mini' },
        reasoningEffort: 'medium',
      });
      app.agents.activateAgentPreset('mini-fast', { global: true });
      // Simulate manual model switch updating harnix_settings.native.model without clearing activePresetId
      app.agents.updateHarnixSettings({
        native: { providerInstanceId: 'openai', model: 'gpt-4o' },
      });
      expect(app.agents.getEffectiveActivePreset()).toBeUndefined();

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { terminal: term, cwd: dir });
      expect(app.agents.resolveBinding({ domain }).binding.model).toBe('gpt-4o');
      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('enforces CLI --json exit codes, JSON error envelope, doctor, -m without -a, B7 ask warning, B15 task rm safety, and symlink entrypoint (A10/B7/B15)', async () => {
    const orcHome = await makeTempDir('orc-s49-cli-home-');
    const cwd = await makeTempDir('orc-s49-cli-cwd-');
    const seenModels: Array<string | undefined> = [];

    const makeBridge = () =>
      new FakeBridge(async (req) => {
        seenModels.push(req.binding.model);
        if (req.input.includes('FAIL_TASK_RUN')) {
          throw new Error('Synthetic run failure');
        }
        return { text: 'CLI OK' };
      });

    const makeApp = () => {
      const app = createOrcApp({ orcHome, homeDir: cwd, bridge: makeBridge() });
      if (app.agents.listProviders().length === 0) {
        seedProvider(app);
      }
      return app;
    };

    // 1. A10: agent probe --json failure sets exitCode=1 while printing JSON
    const probeFail = await captureOutput(async () => {
      const failingBridge = new FakeBridge();
      failingBridge.probe = async () => ({
        ok: false,
        kind: 'acp',
        message: 'No ACP agents available',
      });
      const cli = buildCli(() =>
        createOrcApp({ orcHome: path.join(orcHome, 'empty-probe'), homeDir: cwd, bridge: failingBridge }),
      );
      await cli.parseAsync(['node', 'orc', 'agent', 'probe', 'acp', '--json']);
    });
    expect(probeFail.exitCode).toBe(1);
    expect(JSON.parse(probeFail.stdout)).toMatchObject({ ok: false });

    // 2. A10: top-level runCliEntrypoint with --json outputs structured error JSON + exitCode=1
    const jsonErr = await captureOutput(async () => {
      await runCliEntrypoint(
        ['node', 'orc', 'provider', 'add', 'bad', '-k', 'invalid', '-u', 'https://x', '-m', 'm', '--json'],
        makeApp,
      );
    });
    expect(jsonErr.exitCode).toBe(1);
    const errPayload = JSON.parse(jsonErr.stdout) as { ok: boolean; error: { message: string } };
    expect(errPayload.ok).toBe(false);
    expect(errPayload.error.message).toMatch(/Invalid provider kind/u);

    // 3. A10: provider remove --json returns structured JSON & exitCode=1 when missing
    const rmMissing = await captureOutput(async () => {
      const cli = buildCli(makeApp);
      await cli.parseAsync(['node', 'orc', 'provider', 'remove', 'does-not-exist', '-y', '--json']);
    });
    expect(rmMissing.exitCode).toBe(1);
    expect(JSON.parse(rmMissing.stdout)).toMatchObject({ ok: false, removed: false });

    // 4. -m <model> works even when -a is omitted in `orc chat`
    const chatModelRes = await captureOutput(async () => {
      const cli = buildCli(makeApp);
      await cli.parseAsync([
        'node',
        'orc',
        'chat',
        'hello model override',
        '-m',
        'gpt-4o-mini',
        '--permission',
        'auto',
        '--cwd',
        cwd,
        '--json',
      ]);
    });
    expect(chatModelRes.error).toBeUndefined();
    expect(JSON.parse(chatModelRes.stdout)).toMatchObject({ model: 'gpt-4o-mini', text: 'CLI OK' });
    expect(seenModels.at(-1)).toBe('gpt-4o-mini');

    // 5. B7: non-TTY `orc chat` with permissionMode='ask' emits warning to stderr
    const askWarn = await captureOutput(async () => {
      const cli = buildCli(makeApp);
      await cli.parseAsync(['node', 'orc', 'chat', 'hi ask', '--permission', 'ask', '--cwd', cwd]);
    });
    expect(askWarn.stderr).toContain('--permission auto');

    // 6. `orc doctor --json`: passes when configured, fails (exitCode=1) when unconfigured
    const docOk = await captureOutput(async () => {
      const cli = buildCli(makeApp);
      await cli.parseAsync(['node', 'orc', 'doctor', '--cwd', cwd, '--json']);
    });
    expect(docOk.exitCode).toBeUndefined();
    expect(JSON.parse(docOk.stdout)).toMatchObject({ ok: true });

    const docFail = await captureOutput(async () => {
      const cli = buildCli(() =>
        createOrcApp({ orcHome: path.join(orcHome, 'empty-doc'), homeDir: cwd, bridge: makeBridge() }),
      );
      await cli.parseAsync(['node', 'orc', 'doctor', '--cwd', cwd, '--json']);
    });
    expect(docFail.exitCode).toBe(1);
    expect(JSON.parse(docFail.stdout)).toMatchObject({ ok: false });

    // 7. B15: `orc session rm` removes `abort` alias, rejects fuzzy title, requires `--yes` in non-TTY
    const setupApp = makeApp();
    const ws = setupApp.workSessions.createWorkSession({
      title: 'Unique Delete Guard Session',
      goal: 'Guard deletion',
      cwd,
    });
    setupApp.workSessionRunner.archiveSession(ws.id);
    await setupApp.close();

    // `orc session abort` is not a registered subcommand alias
    const cliForCheck = buildCli(makeApp);
    const sessionSub = cliForCheck.commands.find((c) => c.name() === 'session');
    const rmCmd = sessionSub?.commands.find((c) => c.name() === 'rm');
    expect(rmCmd?.aliases()).not.toContain('abort');

    // Fuzzy title match rejected even with --yes
    const fuzzyRm = await captureOutput(async () => {
      await runCliEntrypoint(
        ['node', 'orc', 'session', 'rm', 'Unique Delete', '--yes', '--json'],
        makeApp,
      );
    });
    expect(fuzzyRm.exitCode).toBe(1);
    expect(JSON.parse(fuzzyRm.stdout).error.message).toContain('exact code');

    // Exact code WITHOUT --yes rejected in non-TTY / JSON mode
    const noYesRm = await captureOutput(async () => {
      await runCliEntrypoint(['node', 'orc', 'session', 'rm', ws.code, '--json'], makeApp);
    });
    expect(noYesRm.exitCode).toBe(1);
    expect(JSON.parse(noYesRm.stdout).error.message).toContain('--yes');

    // Exact code WITH --yes succeeds
    const okRm = await captureOutput(async () => {
      const cli = buildCli(makeApp);
      await cli.parseAsync(['node', 'orc', 'session', 'rm', ws.code, '--yes', '--json']);
    });
    expect(okRm.error).toBeUndefined();
    expect(JSON.parse(okRm.stdout).session.code).toBe(ws.code);

    // 8. A10: `orc session run --json` failure sets exitCode=1
    const failSetup = makeApp();
    const failSession = failSetup.workSessions.createWorkSession({
      title: 'Failing session',
      goal: 'FAIL_TASK_RUN',
      cwd,
    });
    await failSetup.close();
    const failRunRes = await captureOutput(async () => {
      const cli = buildCli(makeApp);
      await cli.parseAsync([
        'node',
        'orc',
        'session',
        'run',
        failSession.code,
        '--permission',
        'auto',
        '--json',
      ]);
    });
    expect(failRunRes.exitCode).toBe(1);
    expect(JSON.parse(failRunRes.stdout).session.status).toBe('failed');

    // 9. Symlink entrypoint resolution
    const linkPath = path.join(cwd, 'orc-symlink');
    const binTarget = path.resolve(process.cwd(), 'src/cli/bin.ts');
    await fs.symlink(binTarget, linkPath);
    expect(isDirectCliEntrypoint(linkPath)).toBe(true);
  });

  it('hardens TUI busy cross-session controls + shortcut hints, active-bg $exit confirmation + follow-up checkpointing, and $doctor error surfacing (B10/B14/$doctor)', async () => {
    // 1. B14: classifyBusySubmission allows cross-session $ship / $session pause/cancel while blocking active session pause
    expect(
      classifyBusySubmission('$ship run tests', {
        hasActiveWorkSession: true,
        activeSessionCode: 'S-1',
      }),
    ).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(
      classifyBusySubmission('$bg run tests', {
        hasActiveWorkSession: true,
        activeSessionCode: 'S-1',
      }),
    ).toEqual({
      kind: 'unknown',
      command: 'bg',
    });
    expect(
      classifyBusySubmission('$session pause S-2', {
        hasActiveWorkSession: true,
        activeSessionCode: 'S-1',
      }),
    ).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(
      classifyBusySubmission('$session cancel S-2', {
        hasActiveWorkSession: true,
        activeSessionCode: 'S-1',
      }),
    ).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(
      classifyBusySubmission('$session pause S-1', {
        hasActiveWorkSession: true,
        activeSessionCode: 'S-1',
      }).kind,
    ).toBe('blocked');
    expect(
      classifyBusySubmission('$session pause', {
        hasActiveWorkSession: true,
        activeSessionCode: 'S-1',
      }).kind,
    ).toBe('blocked');

    // 2. B10 + B14 + $doctor live in OrcTuiController
    const dir = await makeTempDir('orc-s49-tui-');
    const bgStarted = createDeferred<void>();
    const bgHold = createDeferred<string>();
    const fgStarted = createDeferred<void>();
    const fgHold = createDeferred<string>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('HOLD_BG')) {
        bgStarted.resolve();
        return await new Promise((resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
          void bgHold.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('HOLD_FG')) {
        fgStarted.resolve();
        return { text: await fgHold.promise };
      }
      return { text: 'ok' };
    });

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

      // Non-blocking multi-session: Ctrl+K/B/G/L are removed, while Ctrl+N Inbox opens without blocking Main ($orc)
      const fgTurn = ctrl.handleSubmit('$orc HOLD_FG');
      await fgStarted.promise;
      for (const seq of ['\x0b', '\x02', '\x07', '\x0c']) {
        term.sendInput(seq);
        expect(ctrl.tui.hasOverlay()).toBe(false);
      }
      term.sendInput('\x0e'); // Ctrl+N opens Inbox overlay without blocking Main
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      term.sendInput('\x1b'); // Esc closes Inbox overlay cleanly
      expect(ctrl.isInboxOverlayOpen()).toBe(false);
      fgHold.resolve('fg done');
      await fgTurn;
      await waitFor(() => !ctrl.isMainRunning());

      // $doctor: if workspace.inspect throws, NEVER report "All checks passed"
      const origInspect = app.workspace.inspect.bind(app.workspace);
      app.workspace.inspect = async () => {
        throw new Error('EACCES: cannot read workspace');
      };
      await ctrl.handleSubmit('$doctor');
      const docFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(docFeed).toContain('Workspace or diagnostics inspection failed');
      expect(docFeed).toContain('EACCES: cannot read workspace');
      expect(docFeed).not.toContain('All checks passed');
      app.workspace.inspect = origInspect;

      // B10: Running background WorkSession + queued follow-up requires confirmation on $exit and preserves follow-up in checkpoint
      const handle = app.workSessionRunner.dispatchTurn({
        domainSlug: 'default',
        title: 'Long bg session',
        goal: 'HOLD_BG',
        input: 'HOLD_BG',
        cwd: dir,
      });
      await bgStarted.promise;
      // Enqueue a follow-up prompt on the running background WorkSession
      app.workSessionRunner.dispatchTurn({
        sessionRef: handle.session.id,
        input: 'FOLLOW_UP_TO_PRESERVE',
        displayInput: 'FOLLOW_UP_TO_PRESERVE',
      });

      // First $exit warns and stays open!
      await ctrl.handleSubmit('$exit');
      const exitWarnFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(exitWarnFeed).toContain(handle.session.code);
      expect(exitWarnFeed).toContain('1 queued follow-up');
      expect(app.workSessionRunner.isRunning(handle.session.id)).toBe(true);

      // Second $exit within 10s pauses bg session, persists queued follow-up in checkpoint, and quits cleanly
      await ctrl.handleSubmit('$exit');
      await runPromise;
      await handle.promise.catch(() => {});

      const pausedSession = app.workSessions.getWorkSession(handle.session.id);
      expect(pausedSession.status).toBe('paused');
      const chk = app.checkpoints.getLatest(handle.session.id);
      expect(chk?.blockers.some((b) => b.includes('FOLLOW_UP_TO_PRESERVE'))).toBe(true);
    } finally {
      await app.close();
    }
  });
});
