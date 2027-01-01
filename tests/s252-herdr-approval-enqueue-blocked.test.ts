import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import type { PermissionRequest } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createHerdrAgentReporter,
  type HerdrAgentReporter,
} from '../src/adapters/herdr/herdr-reporter.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController, type ApprovalSourceMeta } from '../src/cli/tui/app.js';
import { ApprovalCardComponent } from '../src/cli/tui/components/approval-card.js';
import { getActiveLocale, setActiveLocale, type Locale } from '../src/domain/i18n.js';
import type { InteractivePermissionPromptMeta } from '../src/domain/permission-policy.js';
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

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function withLocale<T>(locale: Locale, fn: () => Promise<T> | T): Promise<T> {
  const prev = getActiveLocale();
  setActiveLocale(locale);
  try {
    return await fn();
  } finally {
    setActiveLocale(prev);
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function createMockHerdrServer(): Promise<MockHerdrServer> {
  const dir = await makeTempDir('orc-s252-herdr-sock-');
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
          conn.write(`${JSON.stringify({ id: parsed.id, result: { ok: true } })}\n`);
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
                requests.map((r) => ({
                  method: r.method,
                  state: r.params['state'],
                  msg: r.params['message'],
                })),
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

class TrackingHerdrReporter implements HerdrAgentReporter {
  readonly enabled = true;
  readonly enteredMessages: Array<string | undefined> = [];
  enterBlockedCalls = 0;
  releaseBlockedCalls = 0;
  activeBlockedCount = 0;
  droppedToZeroCount = 0;

  constructor(private readonly delegate?: HerdrAgentReporter) {}

  start(ctx: Parameters<HerdrAgentReporter['start']>[0]): void {
    this.delegate?.start(ctx);
  }
  updateSession(ctx: Parameters<HerdrAgentReporter['updateSession']>[0]): void {
    this.delegate?.updateSession(ctx);
  }
  enterWorking(): () => void {
    return this.delegate?.enterWorking() ?? (() => {});
  }
  setWorking(active: boolean): void {
    this.delegate?.setWorking(active);
  }
  enterBlocked(message?: string): () => void {
    this.enterBlockedCalls += 1;
    this.activeBlockedCount += 1;
    this.enteredMessages.push(message);
    const delegateRelease = this.delegate?.enterBlocked(message);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseBlockedCalls += 1;
      this.activeBlockedCount -= 1;
      if (this.activeBlockedCount === 0) {
        this.droppedToZeroCount += 1;
      }
      delegateRelease?.();
    };
  }
  async release(): Promise<void> {
    await this.delegate?.release();
  }
}

class MemoryTerminal implements Terminal {
  columns = 132;
  rows = 36;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
  }
  stop(): void {
    this.onInput = undefined;
  }
  sendInput(data: string): void {
    this.onInput?.(data);
  }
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

type InternalControllerAccess = {
  createPermissionPrompt: (
    source?: ApprovalSourceMeta,
  ) => (
    req: PermissionRequest,
    inferredKind: string,
    meta?: InteractivePermissionPromptMeta,
  ) => Promise<'allow_once' | 'allow_kind' | 'allow_scope' | 'deny'>;
  cancelPendingApprovalsForWorkSession: (workSessionId: string) => void;
  cancelPendingApprovalsForSession: (sessionId: string) => void;
  cancelAllPendingApprovals: () => void;
};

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

function makePermissionRequest(id: string, command: string): PermissionRequest {
  return {
    requestId: id,
    toolName: 'run_command',
    toolKind: 'execute',
    title: command,
    input: { command },
  };
}

describe('S-252: Herdr blocked notification on queued TUI approvals under overlay', () => {
  it('immediately triggers herdr.enterBlocked() and shows transient status notice when enqueued under an open overlay, then releases on settle', async () => {
    await withLocale('zh-CN', async () => {
      const dir = await makeTempDir('orc-s252-overlay-enqueue-');
      const server = await createMockHerdrServer();
      const realReporter = createHerdrAgentReporter({
        env: {
          HERDR_ENV: '1',
          HERDR_SOCKET_PATH: server.socketPath,
          HERDR_PANE_ID: 'w1:p252',
        },
        idleDebounceMs: 20,
      });
      const tracker = new TrackingHerdrReporter(realReporter);
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
      seedProvider(app);
      const terminal = new MemoryTerminal();
      const controller = new OrcTuiController(app, {
        cwd: dir,
        terminal,
        language: 'zh-CN',
        herdrReporter: tracker,
        autoSummaryOnFinish: false,
      });
      const runPromise = controller.run();

      try {
        await server.waitFor(
          (reqs) =>
            reqs.some((r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle'),
        );

        // Open BoardOverlay so tui.hasOverlay() blocks immediate ApprovalCard presentation
        await controller.handleSubmit('$board sessions');
        expect(controller.tui.hasOverlay()).toBe(true);

        const internal = controller as unknown as InternalControllerAccess;
        const prompt = internal.createPermissionPrompt({
          sessionCode: 'S-252',
          sessionKind: 'task_worker',
        });

        const decisionPromise = prompt(
          makePermissionRequest(
            'call_5497727948796119108',
            '/home/wii/code/scripts/deploy-llmwiki.sh --skip-tests --record-ledger',
          ),
          'execute',
        );

        // Immediately blocked in Herdr even though BoardOverlay is still open
        expect(tracker.enterBlockedCalls).toBe(1);
        expect(tracker.activeBlockedCount).toBe(1);
        expect(tracker.enteredMessages[0]).toContain('[S-252]');
        expect(controller.getPendingApprovalCount()).toBe(1);

        await server.waitFor(
          (reqs) =>
            reqs.some(
              (r) =>
                r.method === 'pane.report_agent' &&
                r.params['state'] === 'blocked' &&
                String(r.params['message'] ?? '').includes('[S-252]'),
            ),
        );

        // Transient status notice informs user that approval is queued behind overlay
        const statusText = stripAnsi(controller.statusLine.render(160).join('\n'));
        expect(statusText).toContain('新审批已排队');
        expect(statusText).toContain('Esc');

        // Close BoardOverlay -> ApprovalCard is presented without re-entering blocked
        terminal.sendInput('\x1b');
        expect(controller.tui.hasOverlay()).toBe(true);
        expect(tracker.enterBlockedCalls).toBe(1);
        expect(tracker.activeBlockedCount).toBe(1);

        // Approve via 'y' -> releases blocked cleanly and returns Herdr to idle
        terminal.sendInput('y');
        expect(await decisionPromise).toBe('allow_once');
        expect(tracker.activeBlockedCount).toBe(0);
        expect(tracker.releaseBlockedCalls).toBe(1);
        expect(controller.getPendingApprovalCount()).toBe(0);

        await server.waitFor((reqs) => {
          const last = reqs.at(-1);
          return last?.method === 'pane.report_agent' && last.params['state'] === 'idle';
        });
      } finally {
        controller.stop();
        await runPromise;
        await app.close();
      }
    });
  });

  it('releases blocked state cleanly on expire/invalidate and on workSession/session/all cancellations', async () => {
    await withLocale('en-US', async () => {
      const dir = await makeTempDir('orc-s252-cancel-expire-');
      const tracker = new TrackingHerdrReporter();
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
      seedProvider(app);
      const terminal = new MemoryTerminal();
      const controller = new OrcTuiController(app, {
        cwd: dir,
        terminal,
        language: 'en-US',
        herdrReporter: tracker,
        autoSummaryOnFinish: false,
      });
      const runPromise = controller.run();

      try {
        const internal = controller as unknown as InternalControllerAccess;

        // Open BoardOverlay so queued entries stay queued
        await controller.handleSubmit('$board sessions');
        expect(controller.tui.hasOverlay()).toBe(true);

        // 1. External invalidate / timeout on queued entry releases blocked
        const pExpire = internal.createPermissionPrompt({
          workSessionId: 'ws-expire',
          sessionCode: 'S-10',
          sessionKind: 'work',
        })(makePermissionRequest('req-expire', 'echo expire'), 'execute');
        expect(tracker.activeBlockedCount).toBe(1);
        const statusEn = stripAnsi(controller.statusLine.render(160).join('\n'));
        expect(statusEn).toContain('Approval queued');
        controller.handleExternalPermissionResolved('req-expire', 'approval_wait_timeout');
        expect(await pExpire).toBe('deny');
        expect(tracker.activeBlockedCount).toBe(0);

        // 2. cancelPendingApprovalsForWorkSession releases queued entries
        const pWs = internal.createPermissionPrompt({
          workSessionId: 'ws-cancel',
          sessionCode: 'S-11',
          sessionKind: 'work',
        })(makePermissionRequest('req-ws-cancel', 'echo ws'), 'execute');
        expect(tracker.activeBlockedCount).toBe(1);
        internal.cancelPendingApprovalsForWorkSession('ws-cancel');
        expect(await pWs).toBe('deny');
        expect(tracker.activeBlockedCount).toBe(0);

        // 3. cancelPendingApprovalsForSession releases queued entries
        const pSes = internal.createPermissionPrompt({
          workSessionId: 'ws-ses',
          sessionId: 'ses-cancel-1',
          sessionCode: 'S-12',
          sessionKind: 'task_worker',
        })(makePermissionRequest('req-ses-cancel', 'echo ses'), 'execute');
        expect(tracker.activeBlockedCount).toBe(1);
        internal.cancelPendingApprovalsForSession('ses-cancel-1');
        expect(await pSes).toBe('deny');
        expect(tracker.activeBlockedCount).toBe(0);

        // 4. cancelAllPendingApprovals releases both active and queued entries
        terminal.sendInput('\x1b'); // close BoardOverlay
        expect(controller.tui.hasOverlay()).toBe(false);

        const pActive = internal.createPermissionPrompt({
          workSessionId: 'ws-all-1',
          sessionCode: 'S-13',
          sessionKind: 'work',
        })(makePermissionRequest('req-all-1', 'echo all-1'), 'execute');
        const pQueued = internal.createPermissionPrompt({
          workSessionId: 'ws-all-2',
          sessionCode: 'S-14',
          sessionKind: 'work',
        })(makePermissionRequest('req-all-2', 'echo all-2'), 'execute');
        expect(tracker.activeBlockedCount).toBe(2);

        internal.cancelAllPendingApprovals();
        expect(await pActive).toBe('deny');
        expect(await pQueued).toBe('deny');
        expect(tracker.activeBlockedCount).toBe(0);
        expect(tracker.releaseBlockedCalls).toBe(tracker.enterBlockedCalls);
      } finally {
        controller.stop();
        await runPromise;
        await app.close();
      }
    });
  });

  it('keeps Herdr blocked across multiple queued approvals until all are resolved or cancelled', async () => {
    const dir = await makeTempDir('orc-s252-multi-queue-');
    const server = await createMockHerdrServer();
    const realReporter = createHerdrAgentReporter({
      env: {
        HERDR_ENV: '1',
        HERDR_SOCKET_PATH: server.socketPath,
        HERDR_PANE_ID: 'w1:p252-multi',
      },
      idleDebounceMs: 20,
    });
    const tracker = new TrackingHerdrReporter(realReporter);
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    seedProvider(app);
    const terminal = new MemoryTerminal();
    const controller = new OrcTuiController(app, {
      cwd: dir,
      terminal,
      language: 'en-US',
      herdrReporter: tracker,
      autoSummaryOnFinish: false,
    });
    const runPromise = controller.run();

    try {
      await server.waitFor(
        (reqs) =>
          reqs.some((r) => r.method === 'pane.report_agent' && r.params['state'] === 'idle'),
      );

      await controller.handleSubmit('$board sessions');
      const internal = controller as unknown as InternalControllerAccess;

      const p1 = internal.createPermissionPrompt({
        workSessionId: 'ws-m1',
        sessionCode: 'S-21',
        sessionKind: 'work',
      })(makePermissionRequest('req-m1', 'echo first'), 'execute');
      const p2 = internal.createPermissionPrompt({
        workSessionId: 'ws-m2',
        sessionCode: 'S-22',
        sessionKind: 'work',
      })(makePermissionRequest('req-m2', 'echo second'), 'execute');

      expect(tracker.activeBlockedCount).toBe(2);
      expect(tracker.enterBlockedCalls).toBe(2);

      // Close BoardOverlay -> first ApprovalCard pops
      terminal.sendInput('\x1b');

      // Resolve first approval -> MUST remain blocked because second is still pending
      terminal.sendInput('y');
      expect(await p1).toBe('allow_once');
      expect(tracker.activeBlockedCount).toBe(1);
      expect(tracker.droppedToZeroCount).toBe(0);

      // Wait briefly to confirm Herdr has not transitioned to idle while second is pending
      await new Promise((r) => setTimeout(r, 40));
      expect(server.requests.at(-1)?.params['state']).toBe('blocked');

      // Deny second approval -> now all pending approvals are settled -> returns to idle
      terminal.sendInput('n');
      expect(await p2).toBe('deny');
      expect(tracker.activeBlockedCount).toBe(0);
      expect(tracker.droppedToZeroCount).toBe(1);

      await server.waitFor((reqs) => {
        const last = reqs.at(-1);
        return last?.method === 'pane.report_agent' && last.params['state'] === 'idle';
      });
    } finally {
      controller.stop();
      await runPromise;
      await app.close();
    }
  });

  it('preserves blocked state without premature release when restoreHiddenApprovalOverlayIfNeeded re-queues an unsettled approval', async () => {
    const dir = await makeTempDir('orc-s252-restore-overlay-');
    const tracker = new TrackingHerdrReporter();
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    seedProvider(app);
    const terminal = new MemoryTerminal();
    const controller = new OrcTuiController(app, {
      cwd: dir,
      terminal,
      language: 'en-US',
      herdrReporter: tracker,
      autoSummaryOnFinish: false,
    });

    let approvalShows = 0;
    const origShow = controller.tui.showOverlay.bind(controller.tui);
    controller.tui.showOverlay = ((comp, opts) => {
      if (comp instanceof ApprovalCardComponent) approvalShows += 1;
      return origShow(comp, opts);
    }) as typeof controller.tui.showOverlay;

    const runPromise = controller.run();

    try {
      const internal = controller as unknown as InternalControllerAccess;
      const p = internal.createPermissionPrompt({
        workSessionId: 'ws-restore',
        sessionCode: 'S-30',
        sessionKind: 'work',
      })(makePermissionRequest('req-restore', 'echo restore'), 'execute');

      expect(approvalShows).toBe(1);
      expect(tracker.enterBlockedCalls).toBe(1);
      expect(tracker.activeBlockedCount).toBe(1);
      expect(tracker.droppedToZeroCount).toBe(0);

      // Replace ApprovalCard with BoardOverlay
      await controller.handleSubmit('$board sessions');
      expect(controller.tui.hasOverlay()).toBe(true);
      expect(tracker.activeBlockedCount).toBe(1);

      // Close BoardOverlay -> restoreHiddenApprovalOverlayIfNeeded re-queues and re-presents ApprovalCard
      terminal.sendInput('\x1b');
      expect(approvalShows).toBe(2);
      expect(controller.tui.hasOverlay()).toBe(true);
      // Must NOT have dropped blocked state or called enterBlocked a second time
      expect(tracker.enterBlockedCalls).toBe(1);
      expect(tracker.releaseBlockedCalls).toBe(0);
      expect(tracker.activeBlockedCount).toBe(1);
      expect(tracker.droppedToZeroCount).toBe(0);

      // Settle restored ApprovalCard -> releases blocked exactly once
      terminal.sendInput('y');
      expect(await p).toBe('allow_once');
      expect(tracker.releaseBlockedCalls).toBe(1);
      expect(tracker.activeBlockedCount).toBe(0);
      expect(tracker.droppedToZeroCount).toBe(1);
    } finally {
      controller.stop();
      await runPromise;
      await app.close();
    }
  });
});
