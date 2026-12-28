import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission, OrcTuiController } from '../src/cli/tui/app.js';
import { ORC_SLASH_COMMANDS } from '../src/cli/tui/commands.js';
import { extractRawOrcPrompt, wrapOrcPromptForTurn } from '../src/domain/orc-command.js';
import { ORC_DECISION_MARKER } from '../src/domain/types.js';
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

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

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
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('S-88: Default background WorkSession dispatch, $orc direct Main chat, and $bg removal', () => {
  it('removes $bg from command catalog & busy classification and extracts raw $orc prompts cleanly', () => {
    expect(ORC_SLASH_COMMANDS.some((c) => c.name === 'bg')).toBe(false);
    expect(ORC_SLASH_COMMANDS.some((c) => c.name === 'orc')).toBe(true);
    expect(classifyBusySubmission('$bg do work')).toEqual({ kind: 'unknown', command: 'bg' });

    const wrapped = wrapOrcPromptForTurn('总结当前所有会话进展', {
      cwd: '/tmp/demo',
      domainSlug: 'personal',
    });
    expect(extractRawOrcPrompt(wrapped)).toBe('总结当前所有会话进展');
    expect(extractRawOrcPrompt('plain text')).toBe('plain text');
  });

  it('TUI: plain Main input dispatches directly to background WorkSession with zero routing latency, rejects $bg, and uses $orc for direct Main chat (with Ctrl+J offload & non-blocking plain bg dispatch)', async () => {
    const dir = await makeTempDir('orc-s88-tui-');
    const bg1Gate = createDeferred<string>();
    const mainHoldGate = createDeferred<string>();
    const mainHoldStarted = createDeferred<void>();
    const offloadTargetStarted = createDeferred<void>();
    const offloadBgGate = createDeferred<string>();
    const calls: Array<{ sessionId: string; input: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '{}' };
      }
      calls.push({ sessionId: req.sessionId, input: req.input });
      if (req.input.includes('PLAIN_BG_TASK_1')) {
        return { text: await bg1Gate.promise };
      }
      if (req.input.includes('MAIN_DIRECT_HOLD')) {
        mainHoldStarted.resolve();
        return await new Promise((resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          void mainHoldGate.promise.then((text) => resolve({ text }));
        });
      }
      if (req.input.includes('OFFLOAD_TARGET_TURN')) {
        if (req.input.includes('[User $orc Request]')) {
          offloadTargetStarted.resolve();
          return await new Promise((_, reject) => {
            if (req.signal?.aborted) {
              reject(new Error('aborted'));
              return;
            }
            req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return { text: await offloadBgGate.promise };
      }
      return { text: `ok: ${extractRawOrcPrompt(req.input)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    const decideMainRouteSpy = vi.spyOn(app.decisions, 'decideMainRoute');
    const term = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });

    try {
      seedProvider(app);
      ctrl.tui.start();

      // 1. Plain input in Main directly spawns background WorkSession without calling decideMainRoute
      await ctrl.handleSubmit('PLAIN_BG_TASK_1 梳理目录结构');
      expect(decideMainRouteSpy).not.toHaveBeenCalled();
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(ctrl.getRunningWorkSessionCount()).toBe(1);
      const s1 = app.workSessions.getWorkSession('S-1');
      expect(s1.status).toBe('active');

      // 2. Removed `$bg` reports unknown command without creating any WorkSession
      await ctrl.handleSubmit('$bg should fail');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain("Unknown command '$bg'");
      expect(app.workSessions.listWorkSessions('personal')).toHaveLength(1);

      // 3. `$orc <prompt>` converses directly in Main without spawning a WorkSession or calling decideMainRoute
      await ctrl.handleSubmit('$orc 今天系统整体状态怎么样？');
      expect(decideMainRouteSpy).not.toHaveBeenCalled();
      expect(app.workSessions.listWorkSessions('personal')).toHaveLength(1);
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain('ok: 今天系统整体状态怎么样？');

      // 4. `$orc <prompt>` invoked while focused inside a WorkSession switches back to Main and runs in Main
      await ctrl.handleSubmit('$session use S-1');
      expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');
      await ctrl.handleSubmit('$orc 从工作会话直接回到主会话对话');
      expect(ctrl.getActiveWorkSession()).toBeUndefined();
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain(
        'ok: 从工作会话直接回到主会话对话',
      );

      // 5. While `$orc` Main turn is running, plain input immediately spawns a new background WorkSession without queueing!
      const mainTurnPromise = ctrl.handleSubmit('$orc MAIN_DIRECT_HOLD');
      await mainHoldStarted.promise;
      expect(ctrl.isMainRunning()).toBe(true);

      await ctrl.handleSubmit('CONCURRENT_PLAIN_BG_WHILE_ORC_RUNNING');
      expect(ctrl.getQueuedInputs()).toEqual([]);
      expect(app.workSessions.listWorkSessions('personal').map((s) => s.code).sort()).toEqual([
        'S-1',
        'S-2',
      ]);

      mainHoldGate.resolve('main direct done');
      await mainTurnPromise;
      bg1Gate.resolve('bg1 done');
      await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);

      // 6. Ctrl+J manually offloads an active `$orc` Main turn into a background WorkSession with clean prompt
      const offloadTurn = ctrl.handleSubmit('$orc OFFLOAD_TARGET_TURN 深入分析模块依赖');
      await offloadTargetStarted.promise;
      expect(ctrl.isMainRunning()).toBe(true);
      const offloaded = await ctrl.offloadActiveMainTurnInUi();
      expect(offloaded).toBeDefined();
      expect(offloaded!.code).toBe('S-3');
      expect(offloaded!.goal).toBe('OFFLOAD_TARGET_TURN 深入分析模块依赖');
      await offloadTurn;
      offloadBgGate.resolve('offloaded work done');
      await app.workSessionRunner.waitForSessions(['S-3']);

      const bgCall = calls.find(
        (c) =>
          c.sessionId === offloaded!.transcriptSessionId &&
          c.input.includes('OFFLOAD_TARGET_TURN'),
      );
      expect(bgCall).toBeDefined();
      expect(bgCall!.input).not.toContain('Main Session Direct Mode');
    } finally {
      ctrl.stop();
      await app.close();
    }
  });

  it('REPL: plain Main input dispatches directly to WorkSession, $orc converses in Main, and $bg / $session bg are removed', async () => {
    const dir = await makeTempDir('orc-s88-repl-');
    const seenBySession: Array<{ sessionId: string; input: string }> = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '{}' };
      }
      seenBySession.push({ sessionId: req.sessionId, input: req.input });
      return { text: `REPL_OK:${extractRawOrcPrompt(req.input)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const input = new PassThrough();
      const output = new PassThrough();
      let replOut = '';
      let promptCount = 0;
      output.on('data', (chunk: Buffer) => {
        const s = chunk.toString('utf8');
        replOut += s;
        if (s.includes('>')) promptCount += 1;
      });
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut += String(chunk);
        return true;
      }) as typeof process.stdout.write;

      try {
        const replPromise = startChatRepl(app, { cwd: dir, input, output });
        await waitFor(() => promptCount >= 1);

        const sendAndWait = async (line: string, expected: string) => {
          const before = promptCount;
          input.write(`${line}\n`);
          await waitFor(() => promptCount > before && stripAnsi(replOut).includes(expected));
        };

        // 1. $bg is removed
        await sendAndWait('$bg legacy', "Unknown command '$bg'");
        expect(app.workSessions.listWorkSessions('personal')).toHaveLength(0);

        // 2. $orc <prompt> chats directly in Main without creating a WorkSession
        await sendAndWait('$orc 直接在主会话聊天', 'REPL_OK:直接在主会话聊天');
        expect(app.workSessions.listWorkSessions('personal')).toHaveLength(0);

        // 3. Plain Main input dispatches a WorkSession directly
        await sendAndWait('排查登录接口超时', 'Dispatched WorkSession S-1');
        expect(app.workSessions.listWorkSessions('personal')).toHaveLength(1);
        expect(stripAnsi(replOut)).toContain('REPL_OK:排查登录接口超时');

        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origWrite;
      }
    } finally {
      await app.close();
    }
  });
});
