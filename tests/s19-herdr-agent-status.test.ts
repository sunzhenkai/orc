import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildOrcResumeArgv,
  createHerdrAgentReporter,
  HERDR_ENV_KEYS,
  sanitizeHerdrMessage,
  stripHerdrEnv,
} from '../src/adapters/herdr/herdr-reporter.js';
import { createLocalWorkspaceTools } from '../src/adapters/tools/local-tools.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

interface RecordedHerdrRequest {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface MockHerdrServer {
  readonly socketPath: string;
  readonly requests: RecordedHerdrRequest[];
  waitFor(
    predicate: (requests: readonly RecordedHerdrRequest[]) => boolean,
    timeoutMs?: number,
  ): Promise<readonly RecordedHerdrRequest[]>;
  close(): Promise<void>;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createMockHerdrServer(options?: {
  readonly silent?: boolean;
}): Promise<MockHerdrServer> {
  const dir = await makeTempDir('orc-herdr-sock-');
  const socketPath = path.join(dir, 'herdr.sock');
  const requests: RecordedHerdrRequest[] = [];
  const listeners = new Set<() => void>();

  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const parsed = JSON.parse(line) as RecordedHerdrRequest;
          requests.push(parsed);
          for (const notify of listeners) notify();
          if (!options?.silent) {
            conn.write(`${JSON.stringify({ id: parsed.id, result: { ok: true } })}\n`);
          }
        }
        idx = buf.indexOf('\n');
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const handle: MockHerdrServer = {
    socketPath,
    requests,
    async waitFor(predicate, timeoutMs = 3000) {
      if (predicate(requests)) return [...requests];
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(onUpdate);
          reject(
            new Error(
              `Timed out waiting for Herdr requests. Received (${requests.length}): ${JSON.stringify(
                requests.map((r) => ({ method: r.method, state: r.params['state'], msg: r.params['message'] })),
              )}`,
            ),
          );
        }, timeoutMs);
        const onUpdate = () => {
          if (predicate(requests)) {
            clearTimeout(timer);
            listeners.delete(onUpdate);
            resolve([...requests]);
          }
        };
        listeners.add(onUpdate);
      });
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  cleanups.push(() => handle.close());
  return handle;
}

class MemoryTerminal implements Terminal {
  columns = 120;
  rows = 36;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  sendInput(data: string): void {
    this.onInput?.(data);
  }

  typeAndEnter(text: string): void {
    for (const ch of text) this.sendInput(ch);
    this.sendInput('\r');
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

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('S19: Herdr agent status reporting', () => {
  it('reports idle -> working -> concurrent blocked -> working -> idle, session updates, monotonic seq, and release_agent over socket', async () => {
    const server = await createMockHerdrServer();
    const reporter = createHerdrAgentReporter({
      env: {
        HERDR_ENV: '1',
        HERDR_SOCKET_PATH: server.socketPath,
        HERDR_PANE_ID: 'w1:p42',
      },
      idleDebounceMs: 60,
    });

    expect(reporter.enabled).toBe(true);

    // 1. Startup claims pane with idle + session + resume_argv
    reporter.start({ sessionId: 'ses-alpha', domainSlug: 'work' });
    await server.waitFor((reqs) => reqs.length >= 1);
    expect(server.requests[0]!.method).toBe('pane.report_agent');
    expect(server.requests[0]!.params).toMatchObject({
      pane_id: 'w1:p42',
      source: 'custom:orc',
      agent: 'orc',
      state: 'idle',
      agent_session_id: 'ses-alpha',
      resume_argv: ['orc', '-d', 'work', '-s', 'ses-alpha'],
    });

    // 2. Enter working
    const doneWork1 = reporter.enterWorking();
    await server.waitFor(
      (reqs) => reqs.some((r) => r.method === 'pane.report_agent' && r.params['state'] === 'working'),
    );

    // 3. Concurrent / nested approvals keep state blocked until ALL are released
    const doneBlock1 = reporter.enterBlocked('Approve write_file (edit)');
    await server.waitFor(
      (reqs) =>
        reqs.some(
          (r) =>
            r.method === 'pane.report_agent' &&
            r.params['state'] === 'blocked' &&
            r.params['message'] === 'Approve write_file (edit)',
        ),
    );

    const doneBlock2 = reporter.enterBlocked('Approve run_command (execute)');
    await server.waitFor(
      (reqs) =>
        reqs.some(
          (r) =>
            r.method === 'pane.report_agent' &&
            r.params['state'] === 'blocked' &&
            r.params['message'] === 'Approve run_command (execute)',
        ),
    );

    // Releasing first blocker must stay blocked because second is still active
    doneBlock1();
    doneBlock1(); // idempotent double release
    await new Promise((r) => setTimeout(r, 30));
    expect(server.requests.at(-1)?.params['state']).toBe('blocked');

    // Releasing second blocker returns to working (because doneWork1 is still active)
    doneBlock2();
    await server.waitFor((reqs) => {
      const last = reqs.at(-1);
      return last?.method === 'pane.report_agent' && last.params['state'] === 'working';
    });

    // 4. Queued turn within idleDebounceMs must NOT flicker an intermediate idle report
    const idleCountBefore = server.requests.filter(
      (r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle',
    ).length;
    doneWork1();
    await new Promise((r) => setTimeout(r, 20));
    const doneWork2 = reporter.enterWorking();
    await new Promise((r) => setTimeout(r, 80));
    const idleCountDuringQueue = server.requests.filter(
      (r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle',
    ).length;
    expect(idleCountDuringQueue).toBe(idleCountBefore);

    // Now finish work and let debounce settle to idle
    doneWork2();
    await server.waitFor(
      (reqs) =>
        reqs.filter((r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle')
          .length ===
        idleCountBefore + 1,
    );

    // 5. Session switch sends pane.report_agent_session and deduplicates identical calls
    reporter.updateSession({ sessionId: 'ses-beta', domainSlug: 'personal' });
    reporter.updateSession({ sessionId: 'ses-beta', domainSlug: 'personal' });
    await server.waitFor((reqs) => reqs.some((r) => r.method === 'pane.report_agent_session'));
    const sessionReqs = server.requests.filter((r) => r.method === 'pane.report_agent_session');
    expect(sessionReqs).toHaveLength(1);
    expect(sessionReqs[0]!.params).toMatchObject({
      pane_id: 'w1:p42',
      source: 'custom:orc',
      agent: 'orc',
      agent_session_id: 'ses-beta',
      session_start_source: 'select',
      resume_argv: ['orc', '-d', 'personal', '-s', 'ses-beta'],
    });

    // 6. Release is idempotent and sends pane.release_agent
    await Promise.all([reporter.release(), reporter.release()]);
    const releaseReqs = server.requests.filter((r) => r.method === 'pane.release_agent');
    expect(releaseReqs).toHaveLength(1);
    expect(releaseReqs[0]!.params).toMatchObject({
      pane_id: 'w1:p42',
      source: 'custom:orc',
      agent: 'orc',
    });

    // Verify all seq values are strictly monotonically increasing
    const seqs = server.requests.map((r) => Number(r.params['seq']));
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }
  });

  it('validates and sanitizes resume_argv and messages, stays no-op outside Herdr, and degrades silently on unreachable/silent sockets', async () => {
    expect(buildOrcResumeArgv({ sessionId: 's1', domainSlug: 'work' })).toEqual([
      'orc',
      '-d',
      'work',
      '-s',
      's1',
    ]);
    expect(buildOrcResumeArgv({ sessionId: 's1', domainSlug: 'work', plain: true })).toEqual([
      'orc',
      '-d',
      'work',
      '-s',
      's1',
      '--plain',
    ]);
    // Disallowed apostrophe or control char drops resume_argv instead of failing Herdr validation
    expect(buildOrcResumeArgv({ sessionId: "bad'id", domainSlug: 'work' })).toBeUndefined();
    expect(buildOrcResumeArgv({ sessionId: 'bad\nid', domainSlug: 'work' })).toBeUndefined();
    expect(sanitizeHerdrMessage('\x1b[31mApprove\x1b[0m\twrite_file\nnow')).toBe(
      'Approve write_file now',
    );
    expect(sanitizeHerdrMessage('a'.repeat(200))?.length).toBe(120);

    // Non-Herdr env -> completely disabled
    const disabled = createHerdrAgentReporter({ env: { PATH: '/usr/bin' } });
    expect(disabled.enabled).toBe(false);
    disabled.start({ sessionId: 's1' });
    disabled.setWorking(true);
    const done = disabled.enterBlocked('x');
    done();
    await expect(disabled.release()).resolves.toBeUndefined();

    // Explicit opt-out env -> disabled even when HERDR_* present
    const optedOut = createHerdrAgentReporter({
      env: {
        HERDR_ENV: '1',
        HERDR_SOCKET_PATH: '/tmp/nonexistent.sock',
        HERDR_PANE_ID: 'w1:p1',
        ORC_DISABLE_HERDR: '1',
      },
    });
    expect(optedOut.enabled).toBe(false);

    // Unreachable socket path -> never throws and release finishes quickly
    const missingReporter = createHerdrAgentReporter({
      env: {
        HERDR_ENV: '1',
        HERDR_SOCKET_PATH: path.join(os.tmpdir(), `orc-missing-${Date.now()}.sock`),
        HERDR_PANE_ID: 'w1:p99',
      },
      connectTimeoutMs: 60,
      retryTimeoutMs: 60,
      releaseTimeoutMs: 80,
    });
    missingReporter.start({ sessionId: 's1' });
    missingReporter.setWorking(true);
    const t0 = Date.now();
    await expect(missingReporter.release()).resolves.toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);

    // Silent socket (accepts connection, never writes response) -> bounded timeout, never hangs
    const silentServer = await createMockHerdrServer({ silent: true });
    const silentReporter = createHerdrAgentReporter({
      env: {
        HERDR_ENV: '1',
        HERDR_SOCKET_PATH: silentServer.socketPath,
        HERDR_PANE_ID: 'w1:p100',
      },
      connectTimeoutMs: 80,
      retryTimeoutMs: 80,
      releaseTimeoutMs: 80,
    });
    silentReporter.start({ sessionId: 's-silent' });
    await silentServer.waitFor((reqs) => reqs.length >= 1);
    const t1 = Date.now();
    await expect(silentReporter.release()).resolves.toBeUndefined();
    expect(Date.now() - t1).toBeLessThan(1000);
  });

  it('integrates end-to-end with OrcTuiController (idle -> working -> blocked approval -> working -> idle -> session switch -> release)', async () => {
    const homeDir = await makeTempDir('orc-herdr-tui-home-');
    const cwd = await makeTempDir('orc-herdr-tui-cwd-');
    const server = await createMockHerdrServer();

    const approvalPrompted = createDeferred<void>();
    const finishTurn = createDeferred<void>();

    const bridge = new FakeBridge(async (req) => {
      const answer = await (async () => {
        const p = req.onAskPermission?.(
          {
            toolName: 'write_file',
            title: 'Create hello.txt',
            input: { path: 'hello.txt', content: 'hi' },
          },
          'edit',
        );
        approvalPrompted.resolve();
        return p;
      })();
      await finishTurn.promise;
      const reply = `Approved=${answer ?? 'none'}`;
      await req.onEvent?.({ type: 'text.delta', text: reply, timestamp: Date.now() });
      return { text: reply };
    });

    const app = createOrcApp({ orcHome: homeDir, homeDir, bridge });
    cleanups.push(async () => app.close());

    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://example.invalid/v1',
      defaultModel: 'gpt-test',
      apiKeyEnv: 'OPENAI_API_KEY',
    });

    const terminal = new MemoryTerminal();
    const reporter = createHerdrAgentReporter({
      env: {
        HERDR_ENV: '1',
        HERDR_SOCKET_PATH: server.socketPath,
        HERDR_PANE_ID: 'w1:p-tui',
      },
      idleDebounceMs: 20,
    });

    const controller = new OrcTuiController(app, {
      domainSlug: 'personal',
      cwd,
      terminal,
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-test' },
      permissionMode: 'ask',
      herdrReporter: reporter,
    });

    const runPromise = controller.run();

    // Startup reports idle
    await server.waitFor(
      (reqs) => reqs.some((r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle'),
    );
    const initialSessionId = server.requests[0]!.params['agent_session_id'] as string;
    expect(initialSessionId).toBeTruthy();

    // Submit message -> working -> blocked on approval card
    terminal.typeAndEnter('Please write hello.txt');
    await approvalPrompted.promise;

    await server.waitFor(
      (reqs) =>
        reqs.some(
          (r) =>
            r.method === 'pane.report_agent' &&
            r.params['state'] === 'blocked' &&
            String(r.params['message'] ?? '').includes('write_file'),
        ),
    );

    // Approve via 'y' -> returns to working
    terminal.sendInput('y');
    await server.waitFor((reqs) => {
      const last = reqs.at(-1);
      return last?.method === 'pane.report_agent' && last.params['state'] === 'working';
    });

    // Complete turn -> settles to idle
    finishTurn.resolve();
    await server.waitFor((reqs) => {
      const idleReqs = reqs.filter(
        (r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle',
      );
      return idleReqs.length >= 2;
    });

    // Switch to new session -> pane.report_agent_session
    terminal.typeAndEnter('$new Fresh Herdr Session');
    await server.waitFor((reqs) => reqs.some((r) => r.method === 'pane.report_agent_session'));
    const sessionReport = server.requests.find((r) => r.method === 'pane.report_agent_session')!;
    expect(sessionReport.params['agent_session_id']).not.toBe(initialSessionId);
    expect(sessionReport.params['resume_argv']).toEqual([
      'orc',
      '-d',
      'personal',
      '-s',
      sessionReport.params['agent_session_id'],
    ]);

    // Stop TUI -> pane.release_agent
    controller.stop();
    await runPromise;
    expect(server.requests.some((r) => r.method === 'pane.release_agent')).toBe(true);
  });

  it('integrates end-to-end with plain REPL (idle -> working -> blocked -> idle -> session switch -> release with --plain)', async () => {
    const homeDir = await makeTempDir('orc-herdr-repl-home-');
    const cwd = await makeTempDir('orc-herdr-repl-cwd-');
    const server = await createMockHerdrServer();

    const bridge = new FakeBridge(async (req) => {
      const answer = await req.onAskPermission?.(
        {
          toolName: 'run_command',
          title: 'Echo test',
          input: { command: 'echo ok' },
        },
        'execute',
      );
      const reply = `repl-reply:${answer ?? 'none'}`;
      await req.onEvent?.({ type: 'text.delta', text: reply, timestamp: Date.now() });
      return { text: reply };
    });

    const app = createOrcApp({ orcHome: homeDir, homeDir, bridge });
    cleanups.push(async () => app.close());

    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://example.invalid/v1',
      defaultModel: 'gpt-test',
      apiKeyEnv: 'OPENAI_API_KEY',
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const reporter = createHerdrAgentReporter({
      env: {
        HERDR_ENV: '1',
        HERDR_SOCKET_PATH: server.socketPath,
        HERDR_PANE_ID: 'w1:p-repl',
      },
      idleDebounceMs: 10,
    });

    const replPromise = startChatRepl(app, {
      domainSlug: 'personal',
      cwd,
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-test' },
      permissionMode: 'ask',
      herdrReporter: reporter,
      input,
      output,
    });

    await server.waitFor(
      (reqs) => reqs.some((r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle'),
    );
    expect(server.requests[0]!.params['resume_argv']).toContain('--plain');

    input.write('Run echo\n');
    await server.waitFor(
      (reqs) =>
        reqs.some(
          (r) =>
            r.method === 'pane.report_agent' &&
            r.params['state'] === 'blocked' &&
            String(r.params['message'] ?? '').includes('run_command'),
        ),
    );

    input.write('y\n');
    await server.waitFor((reqs) => {
      const idleReqs = reqs.filter(
        (r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle',
      );
      return idleReqs.length >= 2;
    });

    input.write('$new Repl Session 2\n');
    await server.waitFor((reqs) => reqs.some((r) => r.method === 'pane.report_agent_session'));
    const sessionReport = server.requests.find((r) => r.method === 'pane.report_agent_session')!;
    expect(sessionReport.params['resume_argv']).toContain('--plain');

    input.write('$exit\n');
    await replPromise;
    expect(server.requests.some((r) => r.method === 'pane.release_agent')).toBe(true);
  });

  it('strips HERDR_* environment variables in local-tools run_command subprocesses', async () => {
    const cwd = await makeTempDir('orc-herdr-env-');
    const saved: Record<string, string | undefined> = {};
    for (const key of HERDR_ENV_KEYS) {
      saved[key] = process.env[key];
    }

    process.env['HERDR_ENV'] = '1';
    process.env['HERDR_SOCKET_PATH'] = '/tmp/fake-herdr.sock';
    process.env['HERDR_PANE_ID'] = 'w1:p99';
    process.env['HERDR_TAB_ID'] = 'w1:t9';
    process.env['HERDR_WORKSPACE_ID'] = 'w1';

    try {
      const stripped = stripHerdrEnv(process.env);
      for (const key of HERDR_ENV_KEYS) {
        expect(stripped[key]).toBeUndefined();
      }
      expect(stripped['PATH']).toBe(process.env['PATH']);

      const tools = createLocalWorkspaceTools({ cwd, allowWriteAndExec: true });
      const runCmd = tools.find((t) => t.name === 'run_command')!;
      const res = await runCmd.execute(
        {
          command:
            'printf "ENV=%s|SOCK=%s|PANE=%s|TAB=%s|WS=%s" "$HERDR_ENV" "$HERDR_SOCKET_PATH" "$HERDR_PANE_ID" "$HERDR_TAB_ID" "$HERDR_WORKSPACE_ID"',
        },
        { cwd, sessionId: 'test-ses', signal: new AbortController().signal },
      );

      expect(res.isError).toBe(false);
      expect(res.content).toBe('ENV=|SOCK=|PANE=|TAB=|WS=');
    } finally {
      for (const key of HERDR_ENV_KEYS) {
        if (saved[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved[key];
        }
      }
    }
  });
});
