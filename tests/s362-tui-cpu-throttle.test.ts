import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Markdown, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessRunResult } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

function makeTempDir(prefix = 'orc-s362-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns = 120;
  rows = 36;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  start(): void {}
  stop(): void {}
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

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  constructor() {
    this.promise = new Promise<T>((res) => {
      this.resolve = res;
    });
  }
}

class FakeBridge implements AgentExecutionPort {
  constructor(
    private readonly handler: (req: ExecuteAgentRequest) => Promise<ExecuteAgentResponse>,
  ) {}
  listDescriptors = () => [];
  discoverLocalAcpAgents = async () => [];
  probe = async () => ({ kind: 'native' as const, ok: true, message: 'ok' });
  probeAcpModels = async () => ({ availableModels: [], source: 'none' as const });
  execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    return this.handler(request);
  }
  closeSession = async () => {};
  closeAll = async () => {};
}

function makeOk(text: string): ExecuteAgentResponse {
  const result: HarnessRunResult = {
    runId: 'run_1',
    text,
    stopReason: 'completed',
    messages: [],
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, turns: 1 },
  };
  return { result, warnings: [] };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openControllers.length > 0) {
    openControllers.pop()!.stop();
  }
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S362 — TUI CPU throttling & MessageFeed render cache preservation', () => {
  it('preserves completed historical Markdown render caches across repeated live ticks and streaming updates', () => {
    const feed = new MessageFeedComponent();
    for (let i = 0; i < 8; i += 1) {
      feed.addUserMessage(`Historical question ${i}`, 'chat');
      const done = feed.startAssistantMessage('acp:antigravity');
      done.text = `## Heading ${i}\n\n- bullet A\n- bullet B with \`code_${i}\`\n\n\`\`\`ts\nconst x = ${i};\n\`\`\``;
      done.status = 'done';
    }

    // Initial render populates both mdCache and itemRenderCache
    const initialLines = feed.render(100);
    expect(initialLines.length).toBeGreaterThan(20);

    const mdRenderSpy = vi.spyOn(Markdown.prototype, 'render');
    const mdInvalidateSpy = vi.spyOn(Markdown.prototype, 'invalidate');

    // Simulate 50 background spinner ticks (no streaming item) -> zero Markdown re-renders or invalidations
    for (let i = 0; i < 50; i += 1) {
      if (feed.hasActiveStreamingItem()) {
        feed.invalidateStreamingOnly();
      }
      const lines = feed.render(100);
      expect(lines.length).toBe(initialLines.length);
    }
    expect(mdRenderSpy).toHaveBeenCalledTimes(0);
    expect(mdInvalidateSpy).toHaveBeenCalledTimes(0);

    // Start a live streaming item: only the active streaming item renders Markdown; 8 completed items stay cached
    const live = feed.startAssistantMessage('acp:antigravity');
    live.text = 'Streaming chunk 1';
    expect(feed.hasActiveStreamingItem()).toBe(true);
    feed.invalidateStreamingOnly();
    feed.render(100);
    expect(mdRenderSpy).toHaveBeenCalledTimes(1);
    expect(mdInvalidateSpy).toHaveBeenCalledTimes(0);

    live.text += ' and chunk 2';
    feed.invalidateStreamingOnly();
    const afterDelta = feed.render(100);
    expect(afterDelta.join('\n')).toContain('Streaming chunk 1 and chunk 2');
    expect(mdRenderSpy).toHaveBeenCalledTimes(2);

    // Width change or expandDetails toggle properly re-renders completed items
    feed.setExpandDetails(true);
    feed.render(100);
    expect(mdRenderSpy.mock.calls.length).toBeGreaterThan(2);

    const beforeResize = mdRenderSpy.mock.calls.length;
    feed.render(80);
    expect(mdRenderSpy.mock.calls.length).toBeGreaterThan(beforeResize);
  });

  it('keeps historical mdCache untouched during OrcTuiController live spinner ticks and uses unified 80ms spinner for foreground and background', async () => {
    const cwd = makeTempDir('orc-s362-cwd-');
    const orcHome = makeTempDir('orc-s362-home-');
    const hold = new Deferred<ExecuteAgentResponse>();
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('HOLD_BG')) return hold.promise;
      return makeOk('## Done\n\nRendered history item');
    });
    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      handoffDistillTimeoutMs: 50,
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');
    app.domains.update('personal', { defaultCwd: cwd });

    const controller = new OrcTuiController(app, {
      cwd,
      terminal: new MemoryTerminal(),
      autoSummaryOnFinish: false,
    });
    openControllers.push(controller);

    const internals = controller as unknown as {
      spinnerIntervalMs: number;
      setBusy: (busy: boolean, label?: string) => void;
      syncSpinnerTimer: () => void;
      renderLiveTick: () => void;
    };

    // Seed completed messages into the feed and prime render cache
    const done1 = controller.feed.startAssistantMessage('native:openai@gpt-4o');
    done1.text = '## Completed History\n\nStable markdown paragraph.';
    done1.status = 'done';
    controller.feed.render(100);

    const mdInvalidateSpy = vi.spyOn(Markdown.prototype, 'invalidate');
    const mdRenderSpy = vi.spyOn(Markdown.prototype, 'render');

    // Dispatch a background WorkSession while Main stays focused (no foreground streaming item)
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'personal',
      title: 'Background job',
      goal: 'HOLD_BG',
      cwd,
      style: 'sage',
      preset: 'quick',
    });
    app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'HOLD_BG',
      emitHandoff: false,
    });

    // Trigger syncSpinnerTimer and several live ticks
    controller.refreshUi();
    expect(internals.spinnerIntervalMs).toBe(80);

    for (let i = 0; i < 20; i += 1) {
      internals.renderLiveTick();
      controller.feed.render(100);
    }

    expect(mdInvalidateSpy).toHaveBeenCalledTimes(0);
    expect(mdRenderSpy).toHaveBeenCalledTimes(0);

    hold.resolve(makeOk('bg done'));
    await app.workSessionRunner.waitForSessions([ws.code]);
    controller.refreshUi();
    expect(internals.spinnerIntervalMs).toBe(0);

    // Re-prime feed at width 100 after await flushed TUI's scheduled render at terminal width
    controller.feed.render(100);
    mdRenderSpy.mockClear();

    // Foreground busy (without streaming item) also uses 80ms and preserves historical mdCache
    internals.setBusy(true, 'Foreground busy');
    expect(internals.spinnerIntervalMs).toBe(80);
    internals.renderLiveTick();
    controller.feed.render(100);
    expect(mdInvalidateSpy).toHaveBeenCalledTimes(0);
    expect(mdRenderSpy).toHaveBeenCalledTimes(0);

    // Foreground streaming also uses 80ms and only renders the active streaming item
    const live = controller.feed.startAssistantMessage('native:openai@gpt-4o');
    live.text = 'Foreground streaming chunk';
    internals.syncSpinnerTimer();
    expect(internals.spinnerIntervalMs).toBe(80);
    internals.renderLiveTick();
    controller.feed.render(100);
    expect(mdInvalidateSpy).toHaveBeenCalledTimes(0);
    expect(mdRenderSpy).toHaveBeenCalledTimes(1);

    // Stopping foreground activity resets spinnerIntervalMs back to 0
    live.status = 'done';
    internals.setBusy(false);
    expect(internals.spinnerIntervalMs).toBe(0);
  });
});
