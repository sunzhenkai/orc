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
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/task-handoff-service.js';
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

function waitTick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

const SAMPLE_HOST_A_REPORT = [
  '### `host-a` 磁盘现状复核',
  '',
  '#### P0 · 根分区零风险清理（预计释放 ~45G）',
  '- `/home/dev/.local/vcpkg/buildtrees`: **20G**',
  '- `/home/dev/.cache/`: **11.7G**',
  '',
  '### 红线（禁止误删）',
  '- `/var/lib/mongo`（现役 `db-mongo` 挂载）',
  '',
  '## Summary',
  '- **已完成**：整理出 P0–P3 分级清理方案及不可误删红线。',
  '- **验证情况**：纯只读复核，未改动任何文件。',
  '',
  'ARTIFACTS: none',
].join('\n');

describe('Slice 28: Direct Task Execution Full Output Rendering & Reporting', () => {
  it('returns full directReply/thinking/usage/agent metadata and strips trailing ARTIFACTS from directSummary while ignoring placeholder none artifacts', async () => {
    const dir = await makeTempDir('orc-s28-orch-');
    const bridge = new FakeBridge(async () => ({
      text: SAMPLE_HOST_A_REPORT,
      thinking: 'Inspecting df, zpool, and docker mounts before drafting P0-P3 plan.',
      warnings: ['read-only audit warning'],
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const task = app.planner.createTask({
        title: '梳理 host-a 磁盘清理方案',
        problem: '梳理 host-a 磁盘清理方案',
        tier: 'simple',
      });

      let startCalled = 0;
      const res = await app.orchestrator.runTask(task.code, {
        onDirectStart: () => {
          startCalled += 1;
        },
      });

      expect(startCalled).toBe(1);
      expect(res.task.status).toBe('completed');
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

  it('renders full streaming and non-streaming direct task output in TUI foreground $run / $task run without hiding body behind Summary notice', async () => {
    const dir = await makeTempDir('orc-s28-tui-direct-');
    let mode: 'stream' | 'silent' | 'fail' = 'stream';

    const bridge = new SilentStreamBridge(async (req) => {
      if (mode === 'fail') {
        throw new Error('SSH timeout while probing host-a');
      }
      if (mode === 'stream' && req.onEvent) {
        await req.onEvent({
          type: 'tool.started',
          runId: 'r_direct_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_df_1',
          toolName: 'run_command',
          title: 'ssh host-a df -h',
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
        text: SAMPLE_HOST_A_REPORT,
        thinking: 'Checking disk usage across / and /data',
        emitEvents: mode === 'stream',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);
      const tStream = app.planner.createTask({
        title: '梳理 host-a 磁盘清理方案',
        problem: '梳理 host-a 磁盘清理方案',
        tier: 'simple',
      });
      const tSilent = app.planner.createTask({
        title: '非流式直跑任务',
        problem: '梳理 host-a 磁盘清理方案（非流式）',
        tier: 'simple',
      });
      const tFail = app.planner.createTask({
        title: '失败直跑任务',
        problem: '会失败的 direct 任务',
        tier: 'simple',
      });

      const term = new MemoryTerminal(130, 40);
      ctrl = new OrcTuiController(app, { cwd: dir, taskRef: tStream.code, terminal: term });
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
      expect(streamFeedText).toContain('/home/dev/.local/vcpkg/buildtrees');
      expect(streamFeedText).toContain('/var/lib/mongo');
      expect(streamFeedText).toContain('ssh host-a df -h');
      expect(streamFeedText).toContain(`Task ${tStream.code} finished → completed`);

      // Completion notice must not dump raw `ARTIFACTS: none`
      const finishNotice = ctrl.feed
        .getItems()
        .find((i) => i.kind === 'notice' && i.title.includes(`Task ${tStream.code} finished`));
      expect(finishNotice?.kind === 'notice' ? finishNotice.body ?? '' : '').not.toContain(
        'ARTIFACTS: none',
      );

      // 2. Non-streaming direct execution via `$task run <code`> still backfills full reply
      mode = 'silent';
      await ctrl.handleSubmit(`$task run ${tSilent.code}`);
      const silentFeedText = stripAnsi(ctrl.feed.render(120).join('\n'));
      const silentAssistantItems = ctrl.feed
        .getItems()
        .filter((i): i is AssistantFeedItem => i.kind === 'assistant');
      expect(silentAssistantItems.at(-1)?.status).toBe('done');
      expect(silentAssistantItems.at(-1)?.thinking).toContain('Checking disk usage');
      expect(silentFeedText).toContain('P0 · 根分区零风险清理');
      expect(silentFeedText).toContain('/var/lib/mongo');

      // 3. Direct task failure marks assistant feed item as error with message (not stuck streaming)
      mode = 'fail';
      await ctrl.handleSubmit(`$task run ${tFail.code}`);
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

  it('backfills non-streaming direct output into BackgroundTaskService live stream and passes full replyText to TaskHandoffService', async () => {
    const dir = await makeTempDir('orc-s28-bg-direct-');
    let summarizerSeenInput = '';

    const bridge = new SilentStreamBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        summarizerSeenInput = req.input;
        return {
          text: JSON.stringify({
            headline: '已梳理 host-a P0–P3 清理方案并明确红线',
            conclusion: 'P0 可安全释放约 45G，保留 /var/lib/mongo 现役目录。',
            outputs: ['P0: vcpkg buildtrees 20G + .cache 11.7G'],
            nextStep: '确认清理档位后执行。',
          }),
          emitEvents: false,
        };
      }
      return {
        text: SAMPLE_HOST_A_REPORT,
        thinking: 'Auditing disk pools',
        emitEvents: false,
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const task = app.planner.createTask({
        title: '后台直跑 host-a 清理方案',
        problem: '梳理 host-a 磁盘清理方案',
        tier: 'simple',
      });

      const handle = app.backgroundTasks.dispatchRunTask({ taskRef: task.code });
      const liveView = app.backgroundTasks.getLiveView(task.id)!;
      expect(liveView).toBeDefined();

      await handle.promise;

      expect(liveView.stream.status).toBe('done');
      expect(liveView.stream.text).toContain('P0 · 根分区零风险清理');
      expect(liveView.stream.thinking).toContain('Auditing disk pools');
      expect(liveView.stream.tokens).toBe(400);
      expect(summarizerSeenInput).toContain('/home/dev/.local/vcpkg/buildtrees');
      expect(summarizerSeenInput).toContain('/var/lib/mongo');

      const handoff = app.handoffs.getLatestForTask(task.id);
      expect(handoff?.summarySource).toBe('llm');
      expect(handoff?.artifacts).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('renders full direct output in REPL $run (streaming & non-streaming), CLI orc task run, and orch_run_task plugin result', async () => {
    const dir = await makeTempDir('orc-s28-repl-cli-');
    const bridge = new SilentStreamBridge(async () => ({
      text: SAMPLE_HOST_A_REPORT,
      emitEvents: false,
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // 1. REPL `$run` on a direct task prints full report even without text.delta events
      const tRepl = app.planner.createTask({
        title: 'REPL 直跑任务',
        problem: '梳理 host-a 磁盘清理方案',
        tier: 'simple',
      });
      const input = new PassThrough();
      const output = new PassThrough();
      const replOut: string[] = [];
      const origStdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const replPromise = startChatRepl(app, {
          cwd: dir,
          taskRef: tRepl.code,
          input,
          output,
        });
        await waitTick();
        input.write('$run\n');
        await waitTick(80);
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const replText = stripAnsi(replOut.join(''));
      expect(replText).toContain('P0 · 根分区零风险清理');
      expect(replText).toContain('/var/lib/mongo');
      expect(replText).toContain(`Task ${tRepl.code} finished with status: completed`);

      // 2. CLI `orc task run` prints full report when bridge does not stream text.delta
      const cliDbPath = path.join(dir, 'cli-orc.db');
      const cliSeedApp = createOrcApp({ dbPath: cliDbPath, homeDir: dir, bridge });
      let cliTaskCode: string;
      try {
        seedProvider(cliSeedApp);
        const tCli = cliSeedApp.planner.createTask({
          title: 'CLI 直跑任务',
          problem: '梳理 host-a 磁盘清理方案',
          tier: 'simple',
        });
        cliTaskCode = tCli.code;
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
        await cli.parseAsync(['node', 'orc', 'task', 'run', cliTaskCode]);
      } finally {
        process.stdout.write = origStdout;
      }
      const cliText = stripAnsi(cliOut.join(''));
      expect(cliText).toContain('P0 · 根分区零风险清理');
      expect(cliText).toContain('/var/lib/mongo');

      // 3. `orch_run_task` plugin returns directSummary, directArtifacts, and directReply
      const tPlugin = app.planner.createTask({
        title: 'Plugin 直跑任务',
        problem: '梳理 host-a 磁盘清理方案',
        tier: 'simple',
      });
      const bundle = app.plugins.resolve({
        mode: 'orchestrator',
        domainId: tPlugin.domainId,
        domainSlug: 'personal',
        sessionId: tPlugin.orchestratorSessionId,
        taskId: tPlugin.id,
        taskCode: tPlugin.code,
        cwd: dir,
        permissionMode: 'auto',
        outputMode: 'standard',
      });
      const runTool = bundle.tools.find((t) => t.name === 'orch_run_task')!;
      expect(runTool).toBeDefined();
      const toolRes = await runTool.execute(
        { taskRef: tPlugin.code },
        {
          runId: 'r_plugin_direct',
          sessionId: tPlugin.orchestratorSessionId,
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

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('ABORT_ME')) {
        return new Promise((_resolve, reject) => {
          abortableReject = reject;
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
            'ARTIFACTS: docs/host-a-cleanup.md, scripts/clean.sh',
          ].join('\n'),
        };
      }
      return { text: '## Summary\nSubtask S1 completed cleanly.\nARTIFACTS: src/s1.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    let ctrl: OrcTuiController | undefined;
    try {
      seedProvider(app);

      // 1. Direct task with real artifacts surfaces Artifacts line in notice without leaking into directSummary
      const tArt = app.planner.createTask({
        title: '带产物的直跑任务',
        problem: 'WITH_ARTIFACTS',
        tier: 'simple',
      });
      const term = new MemoryTerminal(130, 36);
      ctrl = new OrcTuiController(app, { cwd: dir, taskRef: tArt.code, terminal: term });
      void ctrl.run();

      await ctrl.handleSubmit('$run');
      const artNotice = ctrl.feed
        .getItems()
        .find((i) => i.kind === 'notice' && i.title.includes(`Task ${tArt.code} finished`));
      expect(artNotice?.kind === 'notice' ? artNotice.body : '').toContain(
        'Artifacts: docs/host-a-cleanup.md, scripts/clean.sh',
      );
      expect(app.planner.getTask(tArt.id).verificationSummary).not.toContain('ARTIFACTS:');

      // 2. DAG task with 1 subtask only mounts the subtask AssistantFeedItem (no extra empty direct item)
      const tDag = app.planner.createTask({
        title: 'DAG 任务',
        problem: 'Run single subtask',
        tier: 'simple',
      });
      app.orchestrator.addSubtask(tDag.code, {
        key: 'S1',
        title: 'Only step',
        objective: 'Do S1',
      });
      await ctrl.handleSubmit(`$task run ${tDag.code}`);
      const dagAssistants = ctrl.feed
        .getItems()
        .filter((i): i is AssistantFeedItem => i.kind === 'assistant');
      expect(dagAssistants).toHaveLength(1);
      expect(dagAssistants[0]!.agentLabel).toContain('[S1]');

      // 3. Aborted direct task transitions AssistantFeedItem to 'cancelled' (never stuck streaming)
      const tAbort = app.planner.createTask({
        title: '可取消直跑任务',
        problem: 'ABORT_ME',
        tier: 'simple',
      });
      const abortRun = ctrl.handleSubmit(`$task run ${tAbort.code}`);
      await waitTick(30);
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
