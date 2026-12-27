import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import type { AssistantFeedItem } from '../src/cli/tui/components/message-feed.js';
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

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 130, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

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

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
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

class SilentStreamBridge extends FakeBridge implements AgentExecutionPort {
  private readonly customExecute: (
    request: ExecuteAgentRequest,
    callIndex: number,
  ) => Promise<{
    readonly text: string;
    readonly thinking?: string;
    readonly warnings?: readonly string[];
    readonly emitEvents?: boolean;
  }>;

  constructor(
    customExecute: (
      request: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{
      readonly text: string;
      readonly thinking?: string;
      readonly warnings?: readonly string[];
      readonly emitEvents?: boolean;
    }>,
  ) {
    super();
    this.customExecute = customExecute;
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const callIndex = this.calls.length;
    this.calls.push(request);
    const out = await this.customExecute(request, callIndex);

    if (out.emitEvents && request.onEvent) {
      if (out.thinking) {
        await request.onEvent({
          type: 'thought.delta',
          runId: `silent_run_${callIndex}`,
          timestamp: new Date().toISOString(),
          text: out.thinking,
        });
      }
      await request.onEvent({
        type: 'text.delta',
        runId: `silent_run_${callIndex}`,
        timestamp: new Date().toISOString(),
        text: out.text,
      });
    }

    return {
      result: {
        runId: `silent_run_${callIndex}`,
        sessionId: request.sessionId,
        text: out.text,
        ...(out.thinking ? { thinking: out.thinking } : {}),
        stopReason: 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: { turns: 1, toolCalls: 2, inputTokens: 120, outputTokens: 280, totalTokens: 400 },
      },
      warnings: out.warnings ?? [],
    };
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForPromise<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

const SAMPLE_LNV_REPORT = [
  '### `lnv` 磁盘现状复核',
  '',
  '#### P0 · 根分区零风险清理（预计释放 ~45G）',
  '- `/home/wii/.local/vcpkg/buildtrees`: **20G**',
  '- `/home/wii/.cache/`: **11.7G**',
  '',
  '### 红线（禁止误删）',
  '- `/var/lib/mongo`（现役 `lnv-mongo` 挂载）',
  '',
  '## Summary',
  '- **已完成**：整理出 P0–P3 分级清理方案及不可误删红线。',
  '- **验证情况**：纯只读复核，未改动任何文件。',
  '',
  'ARTIFACTS: none',
].join('\n');

describe('Slice 28: Direct WorkSession Execution Full Output Rendering & Reporting', () => {
  it('returns full directReply/thinking/usage/agent metadata and strips trailing ARTIFACTS from directSummary while ignoring placeholder none artifacts', async () => {
    const dir = await makeTempDir('orc-s28-orch-');
    const bridge = new FakeBridge(async () => ({
      text: SAMPLE_LNV_REPORT,
      thinking: 'Inspecting df, zpool, and docker mounts before drafting P0-P3 plan.',
      warnings: ['read-only audit warning'],
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: '梳理 lnv 磁盘清理方案',
        goal: '梳理 lnv 磁盘清理方案',
        style: 'sage',
      });

      let startCalled = 0;
      const res = (await app.sessionTasks.runSessionTasks(ws.code, {
        onDirectStart: () => {
          startCalled += 1;
        },
      } as Parameters<typeof app.sessionTasks.runSessionTasks>[1])) as Awaited<
        ReturnType<typeof app.sessionTasks.runSessionTasks>
      > & {
        directThinking?: string;
        directUsage?: { totalTokens?: number };
        directAgentRef?: string;
        directModel?: string;
        directWarnings?: readonly string[];
        directSummary?: string;
        directArtifacts?: readonly string[];
      };

      expect(startCalled).toBe(1);
      expect(res.session.status).toBe('done');
      expect(res.directReply).toContain('P0 · 根分区零风险清理');
      expect(res.directReply).toContain('/var/lib/mongo');
      expect(res.directThinking).toContain('Inspecting df');
      expect(res.directUsage?.totalTokens).toBe(30);
      expect(res.directAgentRef).toBe('native:openai');
      expect(res.directModel).toBe('gpt-4o');
      expect(res.directWarnings).toEqual(['read-only audit warning']);
      expect(res.directSummary).toContain('P0–P3 分级清理方案');
      expect(res.directSummary).not.toContain('ARTIFACTS');
      expect(res.directArtifacts).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('renders full streaming and non-streaming direct work session output in TUI foreground $run / $session run without hiding body behind Summary notice', async () => {
    const dir = await makeTempDir('orc-s28-tui-direct-');
    let mode: 'stream' | 'silent' | 'fail' = 'stream';

    const bridge = new SilentStreamBridge(async (req) => {
      if (mode === 'fail') {
        throw new Error('SSH timeout while probing lnv');
      }
      if (mode === 'stream' && req.onEvent) {
        await req.onEvent({
          type: 'tool.started',
          runId: 'r_direct_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_df_1',
          toolName: 'run_command',
          title: 'ssh lnv df -h',
        });
        await req.onEvent({
          type: 'tool.completed',
          runId: 'r_direct_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_df_1',
          toolName: 'run_command',
          content: '/ 44% used',
          isError: false,
        });
      }
      return {
        text: SAMPLE_LNV_REPORT,
        thinking: 'Checking disk usage across / and /data',
        emitEvents: mode === 'stream',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const sStream = app.workSessions.createWorkSession({
        title: '梳理 lnv 磁盘清理方案',
        goal: '梳理 lnv 磁盘清理方案',
        style: 'sage',
      });
      const sSilent = app.workSessions.createWorkSession({
        title: '非流式直跑工作会话',
        goal: '梳理 lnv 磁盘清理方案（非流式）',
        style: 'sage',
      });
      const sFail = app.workSessions.createWorkSession({
        title: '失败直跑工作会话',
        goal: '会失败的 direct 工作会话',
        style: 'sage',
      });

      const term = new MemoryTerminal(130, 40);
      ctrl = new OrcTuiController(app, { cwd: dir, workSessionRef: sStream.code, terminal: term });
      void ctrl.run();

      // 1. Streaming direct execution via foreground `$run`
      mode = 'stream';
      await ctrl.handleSubmit('$run');

      const streamFeedText = stripAnsi(ctrl.feed.render(120).join('\n'));
      const streamAssistantItems = ctrl.feed
        .getItems()
        .filter((i): i is AssistantFeedItem => i.kind === 'assistant');
      expect(streamAssistantItems).toHaveLength(1);
      expect(streamAssistantItems[0]!.status).toBe('done');
      expect(streamAssistantItems[0]!.tools).toHaveLength(1);
      expect(streamAssistantItems[0]!.tokens).toBe(400);
      expect(streamFeedText).toContain('P0 · 根分区零风险清理');
      expect(streamFeedText).toContain('/home/wii/.local/vcpkg/buildtrees');
      expect(streamFeedText).toContain('/var/lib/mongo');
      expect(streamFeedText).toContain('ssh lnv df -h');
      expect(streamFeedText).toContain(`WorkSession ${sStream.code} tasks finished → done`);

      // Completion notice must not dump raw `ARTIFACTS: none`
      const finishNotice = ctrl.feed
        .getItems()
        .find((i) => i.kind === 'notice' && i.title.includes(`WorkSession ${sStream.code} tasks finished`));
      expect(finishNotice?.kind === 'notice' ? finishNotice.body ?? '' : '').not.toContain(
        'ARTIFACTS: none',
      );

      // 2. Non-streaming direct execution via `$session run <code>` still backfills full reply
      mode = 'silent';
      await ctrl.handleSubmit(`$session run ${sSilent.code}`);
      const silentFeedText = stripAnsi(ctrl.feed.render(120).join('\n'));
      const silentAssistantItems = ctrl.feed
        .getItems()
        .filter((i): i is AssistantFeedItem => i.kind === 'assistant');
      expect(silentAssistantItems.at(-1)?.status).toBe('done');
      expect(silentAssistantItems.at(-1)?.thinking).toContain('Checking disk usage');
      expect(silentFeedText).toContain('P0 · 根分区零风险清理');
      expect(silentFeedText).toContain('/var/lib/mongo');

      // 3. Direct session failure marks assistant feed item as error with message (not stuck streaming)
      mode = 'fail';
      await ctrl.handleSubmit(`$session run ${sFail.code}`);
      const failAssistant = ctrl.feed
        .getItems()
        .filter((i): i is AssistantFeedItem => i.kind === 'assistant')
        .at(-1);
      expect(failAssistant?.status).toBe('error');
      expect(failAssistant?.errorMessage).toContain('SSH timeout');
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('backfills non-streaming direct output into WorkSessionRunner live stream and passes full replyText to SessionHandoffService', async () => {
    const dir = await makeTempDir('orc-s28-bg-direct-');
    let summarizerSeenInput = '';

    const bridge = new SilentStreamBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        summarizerSeenInput = req.input;
        return {
          text: JSON.stringify({
            headline: '已梳理 lnv P0–P3 清理方案并明确红线',
            conclusion: 'P0 可安全释放约 45G，保留 /var/lib/mongo 现役目录。',
            outputs: ['P0: vcpkg buildtrees 20G + .cache 11.7G'],
            nextStep: '确认清理档位后执行。',
          }),
          emitEvents: false,
        };
      }
      return {
        text: SAMPLE_LNV_REPORT,
        thinking: 'Auditing disk pools',
        emitEvents: false,
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: '后台直跑 lnv 清理方案',
        goal: '梳理 lnv 磁盘清理方案',
        style: 'sage',
      });

      const handle = app.workSessionRunner.dispatchRunTasks({ sessionRef: ws.code });
      const liveView = app.workSessionRunner.getLiveView(ws.id)!;
      expect(liveView).toBeDefined();

      await handle.promise;

      expect(liveView.stream.status).toBe('done');
      expect(liveView.stream.text).toContain('P0 · 根分区零风险清理');
      expect(liveView.stream.thinking).toContain('Auditing disk pools');
      expect(liveView.stream.tokens).toBe(400);
      expect(summarizerSeenInput).toContain('/home/wii/.local/vcpkg/buildtrees');
      expect(summarizerSeenInput).toContain('/var/lib/mongo');

      const handoff = app.handoffs.getLatestForSession(ws.id);
      expect(handoff?.summarySource).toBe('llm');
      expect(handoff?.artifacts).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('renders full direct output in REPL $run (streaming & non-streaming), CLI orc session run, and task_run plugin result', async () => {
    const dir = await makeTempDir('orc-s28-repl-cli-');
    const bridge = new SilentStreamBridge(async () => ({
      text: SAMPLE_LNV_REPORT,
      emitEvents: false,
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // 1. REPL `$run` on a direct work session prints full report even without text.delta events
      const sRepl = app.workSessions.createWorkSession({
        title: 'REPL 直跑会话',
        goal: '梳理 lnv 磁盘清理方案',
        style: 'sage',
      });
      const input = new PassThrough();
      const output = new PassThrough();
      const replOut: string[] = [];
      const promptOut: string[] = [];
      output.on('data', (chunk: string | Buffer) => {
        promptOut.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      });
      const origStdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const replPromise = startChatRepl(app, {
          cwd: dir,
          workSessionRef: sRepl.code,
          input,
          output,
        });
        // 等到 REPL 真正打出提示符后再写入命令，避免固定短 sleep 在 CI 负载下丢输入。
        await waitFor(() => stripAnsi(promptOut.join('')).includes('>'));
        input.write('$run\n');
        await waitFor(() =>
          stripAnsi(replOut.join('')).includes(`Session ${sRepl.code} finished with status: done`),
        );
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const replText = stripAnsi(replOut.join(''));
      expect(replText).toContain('P0 · 根分区零风险清理');
      expect(replText).toContain('/var/lib/mongo');
      expect(replText).toContain(`Session ${sRepl.code} finished with status: done`);

      // 2. CLI `orc session run` prints full report when bridge does not stream text.delta
      const cliDbPath = path.join(dir, 'cli-orc.db');
      const cliSeedApp = createOrcApp({ dbPath: cliDbPath, homeDir: dir, bridge });
      let cliSessionCode: string;
      try {
        seedProvider(cliSeedApp);
        const sCli = cliSeedApp.workSessions.createWorkSession({
          title: 'CLI 直跑会话',
          goal: '梳理 lnv 磁盘清理方案',
          style: 'sage',
        });
        cliSessionCode = sCli.code;
      } finally {
        await cliSeedApp.close();
      }
      const cliOut: string[] = [];
      process.stdout.write = ((chunk: string | Uint8Array) => {
        cliOut.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const cli = buildCli(() => createOrcApp({ dbPath: cliDbPath, homeDir: dir, bridge }));
        cli.exitOverride();
        await cli.parseAsync(['node', 'orc', 'session', 'run', cliSessionCode]);
      } finally {
        process.stdout.write = origStdout;
      }
      const cliText = stripAnsi(cliOut.join(''));
      expect(cliText).toContain('P0 · 根分区零风险清理');
      expect(cliText).toContain('/var/lib/mongo');

      // 3. `task_run` plugin returns directSummary, directArtifacts, and directReply
      const sPlugin = app.workSessions.createWorkSession({
        title: 'Plugin 直跑会话',
        goal: '梳理 lnv 磁盘清理方案',
        style: 'sage',
      });
      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: sPlugin.domainId,
        domainSlug: 'personal',
        sessionId: sPlugin.transcriptSessionId,
        workSessionId: sPlugin.id,
        sessionCode: sPlugin.code,
        cwd: dir,
        permissionMode: 'auto',
        outputMode: 'standard',
      });
      const runTool = bundle.tools.find((t) => t.name === 'task_run')!;
      expect(runTool).toBeDefined();
      const toolRes = await runTool.execute(
        { sessionRef: sPlugin.code },
        {
          runId: 'r_plugin_direct',
          sessionId: sPlugin.transcriptSessionId,
          signal: new AbortController().signal,
        },
      );
      expect(toolRes.isError).toBe(false);
      const parsed = JSON.parse(toolRes.content) as Record<string, unknown>;
      expect(parsed['directReply']).toContain('P0 · 根分区零风险清理');
      expect(parsed['directSummary']).toContain('P0–P3 分级清理方案');
      expect(parsed['directSummary']).not.toContain('ARTIFACTS');
      expect(parsed['directArtifacts']).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('keeps DAG foreground $run free of spurious direct feed items, surfaces real direct artifacts cleanly, and marks cancelled direct runs cancelled', async () => {
    const dir = await makeTempDir('orc-s28-edge-cases-');
    let abortableReject: ((err: Error) => void) | undefined;
    let signalAbortableReady!: () => void;
    const abortableReady = new Promise<void>((resolve) => {
      signalAbortableReady = resolve;
    });

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('ABORT_ME')) {
        return new Promise((_resolve, reject) => {
          abortableReject = reject;
          signalAbortableReady();
          req.signal?.addEventListener(
            'abort',
            () => reject(new Error('Prompt aborted by user')),
            { once: true },
          );
        });
      }
      if (req.input.includes('WITH_ARTIFACTS')) {
        return {
          text: [
            '### 清理脚本已生成',
            '已生成巡检文档与清理脚本。',
            '',
            '## Summary',
            '输出了只读巡检报告与可执行脚本。',
            '',
            'ARTIFACTS: docs/lnv-cleanup.md, scripts/clean.sh',
          ].join('\n'),
        };
      }
      return { text: '## Summary\nTask T1 completed cleanly.\nARTIFACTS: src/t1.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);

      // 1. Direct session with real artifacts surfaces Artifacts line in notice without leaking into directSummary
      const sArt = app.workSessions.createWorkSession({
        title: '带产物的直跑会话',
        goal: 'WITH_ARTIFACTS',
        style: 'sage',
      });
      const term = new MemoryTerminal(130, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, workSessionRef: sArt.code, terminal: term });
      void ctrl.run();

      await ctrl.handleSubmit('$run');
      const artNotice = ctrl.feed
        .getItems()
        .find((i) => i.kind === 'notice' && i.title.includes(`WorkSession ${sArt.code} tasks finished`));
      expect(artNotice?.kind === 'notice' ? artNotice.body : '').toContain(
        'Artifacts: docs/lnv-cleanup.md, scripts/clean.sh',
      );
      expect(app.workSessions.getWorkSession(sArt.id).verificationSummary).not.toContain('ARTIFACTS:');

      // 2. DAG work session with 1 executable task only mounts the task AssistantFeedItem (no extra empty direct item)
      const sDag = app.workSessions.createWorkSession({
        title: 'DAG 工作会话',
        goal: 'Run single task',
        style: 'orchestrator',
      });
      app.sessionTasks.addExecutableTask(sDag.code, {
        key: 'T1',
        title: 'Only step',
        objective: 'Do T1',
      });
      await ctrl.handleSubmit(`$session run ${sDag.code}`);
      const dagAssistants = ctrl.feed
        .getItems()
        .filter((i): i is AssistantFeedItem => i.kind === 'assistant');
      expect(dagAssistants).toHaveLength(1);
      expect(dagAssistants[0]!.agentLabel).toContain('[T1]');

      // 3. Aborted direct work session transitions AssistantFeedItem to 'cancelled' (never stuck streaming)
      const sAbort = app.workSessions.createWorkSession({
        title: '可取消直跑会话',
        goal: 'ABORT_ME',
        style: 'sage',
      });
      const abortRun = ctrl.handleSubmit(`$session run ${sAbort.code}`);
      // 用 bridge 启动信号等待可取消执行真正挂起，避免 30ms 固定 sleep 在 CI 上抖动。
      await waitForPromise(abortableReady, 5000, 'abortable direct run did not start');
      expect(abortableReject).toBeDefined();
      term.sendInput('\x1b'); // Esc cancels active foreground run
      await abortRun;
      const abortedAssistant = ctrl.feed
        .getItems()
        .filter((i): i is AssistantFeedItem => i.kind === 'assistant')
        .at(-1);
      expect(abortedAssistant?.status).toBe('cancelled');
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});
