import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnixError, type AcpAgentEntry, type HarnessEvent, type HarnixSettings } from 'harnix';
import { HarnixBridge, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import {
  assessTaskHealthHeuristic,
  ORC_HEALTH_OBSERVER_MARKER,
  type TaskHealthSnapshot,
} from '../src/app/task-health-observer.js';
import { buildCli } from '../src/cli/bin.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { StatusLineComponent } from '../src/cli/tui/components/status-line.js';
import { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import {
  formatWorkSessionStatusBadge,
  formatWorkSessionStatusIcon,
  resolveWorkSessionVisualState,
} from '../src/cli/tui/task-status-icons.js';
import { createWorkSessionsPlugin } from '../src/plugins/work-sessions-plugin.js';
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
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
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

function makeAcpEntry(id: string, overrides: Partial<AcpAgentEntry> = {}): AcpAgentEntry {
  return {
    id,
    name: id,
    command: 'echo',
    args: ['acp'],
    envPassthrough: ['PATH', 'HOME'],
    cwdPolicy: 'workspace',
    enabled: true,
    initTimeoutMs: 30_000,
    promptTimeoutMs: 0,
    idleTimeoutMs: 180_000,
    permission: {
      mode: 'ask',
      allowRead: true,
      allowSearch: true,
      allowFetch: false,
      allowWrite: false,
      allowExecute: false,
    },
    ...overrides,
  };
}

describe('Slice 31: Observe-First ACP Health Observer, Non-Destructive Alerts & Interrupted Progress Recovery', () => {
  it('migrates legacy 600s ACP timeout to observe-first defaults, supports orc agent timeout CLI, and invalidates pool fingerprint on timeout changes', async () => {
    const homeDir = await makeTempDir('orc-s31-mig-');
    const app = createOrcApp({ homeDir, bridge: new FakeBridge() });

    // Seed legacy SQLite settings directly (simulating pre-migration ~/.orc/orc.db)
    const legacySettings = {
      version: 1,
      defaultKind: 'acp',
      native: { maxTurns: 16, timeoutMs: 120_000 },
      pi: { maxTurns: 16, timeoutMs: 120_000 },
      acp: {
        defaultAgentId: 'codex',
        maxConcurrentSessions: 4,
        defaults: { readonlyOnly: true, onUnavailable: 'error' },
        agents: {
          codex: {
            ...makeAcpEntry('codex'),
            promptTimeoutMs: 600_000,
          },
          custom: {
            ...makeAcpEntry('custom'),
            promptTimeoutMs: 1_800_000,
          },
        },
      },
    };
    app.store.setSetting('harnix_settings', legacySettings);

    // 1. Reading settings migrates legacy 600_000 -> 0 + idleTimeoutAction: 'warn',
    // while preserving custom non-legacy 1_800_000 and adding idleTimeoutAction: 'warn'.
    const migrated = app.agents.getHarnixSettings();
    expect(migrated.acp.agents['codex']?.promptTimeoutMs).toBe(0);
    expect(migrated.acp.agents['codex']?.idleTimeoutAction).toBe('warn');
    expect(migrated.acp.agents['custom']?.promptTimeoutMs).toBe(1_800_000);
    expect(migrated.acp.agents['custom']?.idleTimeoutAction).toBe('warn');

    // 2. CLI `orc agent timeout` updates values and preserves explicit 600000 after migration
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      stdoutChunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const cli = buildCli(() => createOrcApp({ homeDir, bridge: new FakeBridge() }));
      await cli.parseAsync([
        'node',
        'orc',
        'agent',
        'timeout',
        'codex',
        '--prompt-ms',
        '600000',
        '--idle-ms',
        '90000',
        '--init-ms',
        '45000',
        '--idle-action',
        'abort',
        '-y',
        '--json',
      ]);
    } finally {
      process.stdout.write = origWrite;
    }

    const cliJson = JSON.parse(stdoutChunks.join('')) as AcpAgentEntry;
    expect(cliJson.promptTimeoutMs).toBe(600_000);
    expect(cliJson.idleTimeoutMs).toBe(90_000);
    expect(cliJson.initTimeoutMs).toBe(45_000);
    expect(cliJson.idleTimeoutAction).toBe('abort');

    // Re-reading settings does NOT revert explicit post-migration 600_000 back to 0
    const reloaded = app.agents.getHarnixSettings();
    expect(reloaded.acp.agents['codex']?.promptTimeoutMs).toBe(600_000);
    expect(reloaded.acp.agents['codex']?.idleTimeoutMs).toBe(90_000);
    expect(reloaded.acp.agents['codex']?.initTimeoutMs).toBe(45_000);
    expect(reloaded.acp.agents['codex']?.idleTimeoutAction).toBe('abort');

    // 3. HarnixBridge pool fingerprint incorporates timeout & idleTimeoutAction settings
    const secrets = new MemorySecretStore();
    const realBridge = new HarnixBridge(secrets);
    const getPooled = (
      realBridge as unknown as {
        getOrCreateAcpHarness: (
          settings: HarnixSettings,
          acpAgentId: string,
          cwd: string,
        ) => { readonly poolEntry: { readonly poolKey: string } };
      }
    ).getOrCreateAcpHarness.bind(realBridge);

    const k1 = getPooled(reloaded, 'codex', homeDir).poolEntry.poolKey;
    app.agents.updateAcpAgentTimeouts('codex', { promptTimeoutMs: 0, idleTimeoutAction: 'warn' });
    const warnSettings = app.agents.getHarnixSettings();
    const k2 = getPooled(warnSettings, 'codex', homeDir).poolEntry.poolKey;
    app.agents.updateAcpAgentTimeouts('codex', { idleTimeoutMs: 120_000 });
    const idleChangedSettings = app.agents.getHarnixSettings();
    const k3 = getPooled(idleChangedSettings, 'codex', homeDir).poolEntry.poolKey;

    expect(k1).not.toBe(k2);
    expect(k2).not.toBe(k3);
    expect(k2).toContain('"idleTimeoutAction":"warn"');
    expect(k1).toContain('"idleTimeoutAction":"abort"');

    await realBridge.closeAll();
    await app.close();
  });

  it('runs readonly TaskHealthObserver on suspected_stuck, avoids false positives on working verdict, renders orange alerts on stuck verdict without killing the session, enforces cooldown, exposes live status in session_list, and auto-clears on resumed activity', async () => {
    const homeDir = await makeTempDir('orc-s31-obs-');
    const workDir = await makeTempDir('orc-s31-work-');
    const taskGate = new Deferred<void>();
    let emitSessionEvent: ((event: HarnessEvent) => Promise<void>) | undefined;
    let observerCallCount = 0;
    let nextObserverVerdict: 'working' | 'stuck' = 'working';
    const observerRequests: ExecuteAgentRequest[] = [];

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HEALTH_OBSERVER_MARKER)) {
        observerCallCount += 1;
        observerRequests.push(req);
        if (nextObserverVerdict === 'working') {
          return {
            text: JSON.stringify({
              verdict: 'working',
              confidence: 'high',
              reason: '正在运行全量 Vitest 编译测试，属正常耗时',
              suggestion: '建议继续等待',
            }),
          };
        }
        return {
          text: JSON.stringify({
            verdict: 'stuck',
            confidence: 'high',
            reason: '进程静默无子进程，疑似锁阻塞',
            suggestion: '可按 p 暂停或 x 取消后按 r 续跑',
          }),
        };
      }
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '工作会话顺利完成',
            conclusion: '恢复活动后完成全部构建。',
            outputs: ['修复完成'],
            nextStep: '可验收',
          }),
        };
      }

      emitSessionEvent = async (event: HarnessEvent) => {
        await req.onEvent?.(event);
      };
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_obs_1',
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_1',
        toolName: 'run_command',
        title: 'pnpm test',
      });
      await taskGate.promise;
      await req.onEvent?.({
        type: 'tool.completed',
        runId: 'run_obs_1',
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_1',
        toolName: 'run_command',
        content: 'all tests passed',
        isError: false,
      });
      return { text: '全部验证已完成。' };
    });

    const app = createOrcApp({
      homeDir,
      bridge,
      healthInspectCooldownMs: 120,
    });
    seedProvider(app);

    const domain = app.domains.create({
      slug: 'obs-demo',
      name: 'Observer Demo',
      defaultCwd: workDir,
    });
    const ws = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: '观察者健康检查测试会话',
      goal: '验证观察优先告警与自动恢复',
      cwd: workDir,
    });

    const started = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: '执行全量验证',
    });
    expect(started.queued).toBe(false);
    await waitFor(() => Boolean(emitSessionEvent));

    // Phase 1: suspected_stuck arrives, observer judges 'working' -> NO false positive warning
    nextObserverVerdict = 'working';
    await emitSessionEvent!({
      type: 'agent.liveness',
      runId: 'run_obs_1',
      timestamp: new Date().toISOString(),
      liveness: {
        status: 'suspected_stuck',
        silentMs: 185_000,
        elapsedMs: 210_000,
        processAlive: true,
        childProcessCount: 1,
        cpuActive: false,
        stderrActive: false,
        message: '无输出 185s',
      },
    });
    await waitFor(() => observerCallCount === 1);
    await waitFor(() => app.workSessionRunner.getLiveView(ws.id)?.healthAssessment?.verdict === 'working');

    const workingReq = observerRequests[0]!;
    expect(workingReq.binding.harnessKind).toBe('native');
    expect(workingReq.binding.permissionMode).toBe('readonly');
    expect(workingReq.reasoningEffort).toBe('low');
    expect(workingReq.history).toEqual([]);

    const viewAfterWorking = app.workSessionRunner.getLiveView(ws.id)!;
    expect(viewAfterWorking.suspectedStuck).toBe(false);
    expect(app.workSessionRunner.listRunningViews().filter((v) => v.suspectedStuck)).toHaveLength(0);
    expect(viewAfterWorking.stream.livenessNote).toContain('观察正常');
    expect(app.workSessionRunner.isRunning(ws.id)).toBe(true);

    // Phase 2: Wait out short test cooldown, emit suspected_stuck -> observer judges 'stuck'
    await new Promise((r) => setTimeout(r, 150));
    nextObserverVerdict = 'stuck';
    await emitSessionEvent!({
      type: 'agent.liveness',
      runId: 'run_obs_1',
      timestamp: new Date().toISOString(),
      liveness: {
        status: 'suspected_stuck',
        silentMs: 370_000,
        elapsedMs: 400_000,
        processAlive: true,
        childProcessCount: 0,
        cpuActive: false,
        stderrActive: false,
        stderrTail: 'Waiting for file lock /tmp/test.lock',
        message: '无输出 370s（疑似卡住）',
      },
    });
    await waitFor(() => observerCallCount === 2);
    await waitFor(() => app.workSessionRunner.getLiveView(ws.id)?.suspectedStuck === true);

    const viewAfterStuck = app.workSessionRunner.getLiveView(ws.id)!;
    expect(viewAfterStuck.suspectedStuck).toBe(true);
    expect(viewAfterStuck.healthAssessment?.verdict).toBe('stuck');
    expect(viewAfterStuck.healthAssessment?.source).toBe('llm');
    expect(app.workSessionRunner.listRunningViews().filter((v) => v.suspectedStuck)).toHaveLength(1);
    // Crucial: session is NEVER killed automatically!
    expect(app.workSessionRunner.isRunning(ws.id)).toBe(true);
    expect(app.store.getWorkSessionById(ws.id)?.status).toBe('active');

    // Emit another suspected_stuck immediately within cooldown -> must NOT re-invoke observer LLM
    await emitSessionEvent!({
      type: 'agent.liveness',
      runId: 'run_obs_1',
      timestamp: new Date().toISOString(),
      liveness: {
        status: 'suspected_stuck',
        silentMs: 390_000,
        elapsedMs: 420_000,
        processAlive: true,
        childProcessCount: 0,
        cpuActive: false,
        stderrActive: false,
        message: '无输出 390s',
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(observerCallCount).toBe(2);

    // Verify visual status icons & priority (waiting_approval > suspected_stuck > live_running)
    expect(resolveWorkSessionVisualState('active', { suspectedStuck: true })).toBe('suspected_stuck');
    expect(
      resolveWorkSessionVisualState('active', { waitingApproval: true, suspectedStuck: true }),
    ).toBe('waiting_approval');
    expect(stripAnsi(formatWorkSessionStatusIcon('suspected_stuck', 0))).toBe('⠋');
    expect(stripAnsi(formatWorkSessionStatusIcon('suspected_stuck', 1))).toBe('⠙');
    expect(stripAnsi(formatWorkSessionStatusBadge('suspected_stuck', 0))).toBe(`⠋ ${t('tui.badge.stuck')}`);

    // Verify TUI components render orange ⚠ alerts consistently
    const liveMap = new Map([
      [
        ws.id,
        {
          startedAt: viewAfterStuck.startedAt,
          ...(viewAfterStuck.activeToolName ? { activeToolName: viewAfterStuck.activeToolName } : {}),
          waitingApproval: false,
          suspectedStuck: true,
          ...(viewAfterStuck.healthAssessment?.reason
            ? { stuckReason: viewAfterStuck.healthAssessment.reason }
            : {}),
          ...(viewAfterStuck.stream.livenessNote
            ? { livenessNote: viewAfterStuck.stream.livenessNote }
            : {}),
          queuedCount: 0,
        },
      ],
    ]);
    const sidebar = new TaskSidebarComponent(
      {
        domainSlug: domain.slug,
        sessions: [
          {
            session: app.store.getWorkSessionById(ws.id)!,
            completedTasks: 0,
            totalTasks: 0,
            isActive: true,
          },
        ],
        activeWorkSessionId: ws.id,
        currentPermissionMode: 'ask',
        busy: false,
        liveByWorkSessionId: liveMap,
      },
      () => {},
      () => {},
    );
    const sidebarRendered = stripAnsi(sidebar.render(60, 12).join('\n'));
    expect(sidebarRendered).toContain('⚠1');
    expect(sidebarRendered).toContain(t('tui.sidebar.stuckDetail', { prefix: 'bg', dur: '', reason: '' }).split('·')[0]!.trim());
    expect(sidebarRendered).toContain('进程静默无子进程');

    const statusLine = new StatusLineComponent({
      sidebarEnabled: true,
      sidebarFocused: false,
      hasActiveWorkSession: true,
      openSessionCount: 1,
      totalSessionCount: 1,
      busy: false,
      backgroundRunningCount: 1,
      suspectedStuckCount: 1,
    });
    const statusRendered = stripAnsi(statusLine.render(130).join('\n'));
    expect(statusRendered).toContain(t('tui.status.stuckCount', { count: 1 }));

    const feed = new MessageFeedComponent();
    feed.attachBackgroundLiveView(viewAfterStuck, 'task');
    const feedRendered = stripAnsi(feed.render(100).join('\n'));
    expect(feedRendered).toContain('⚠');
    expect(feedRendered).toContain('进程静默无子进程');
    expect(feedRendered).toContain(t('tui.feed.stuckActionHint', { note: '进程静默无子进程' }).split('·')[1]!.trim().slice(0, 4));

    // Verify work-sessions plugin exposes running session telemetry
    const plugin = createWorkSessionsPlugin(app);
    const pluginCtx = {
      domainSlug: domain.slug,
      domainId: domain.id,
      sessionId: ws.transcriptSessionId,
      mode: 'work_session' as const,
      cwd: workDir,
      permissionMode: 'readonly' as const,
      outputMode: 'standard' as const,
      workSessionId: ws.id,
      sessionCode: ws.code,
    };
    const listTool = plugin.createTools!(pluginCtx).find((tool) => tool.name === 'session_list')!;
    const listRaw = await listTool.execute(
      { query: ws.code },
      {
        runId: 'r_list_obs',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      },
    );
    const listPayload = JSON.parse(listRaw.content) as Array<{
      code: string;
      running: boolean;
      status: string;
    }>;
    expect(listPayload).toHaveLength(1);
    expect(listPayload[0]?.code).toBe(ws.code);
    expect(listPayload[0]?.running).toBe(true);
    expect(viewAfterStuck.stream.tools).toHaveLength(1);
    expect(viewAfterStuck.stream.tools[0]?.name).toBe('run_command');
    expect(viewAfterStuck.lastLiveness?.status).toBe('suspected_stuck');

    // Phase 3: Resumed activity automatically clears suspected_stuck warning without manual reset
    await emitSessionEvent!({
      type: 'text.delta',
      runId: 'run_obs_1',
      timestamp: new Date().toISOString(),
      text: '已恢复输出，测试通过。',
    });
    const viewAfterResume = app.workSessionRunner.getLiveView(ws.id)!;
    expect(viewAfterResume.suspectedStuck).toBe(false);
    expect(Boolean(viewAfterResume.stream.suspectedStuck)).toBe(false);
    expect(viewAfterResume.stream.livenessNote).toBeUndefined();
    expect(app.workSessionRunner.listRunningViews().filter((v) => v.suspectedStuck)).toHaveLength(0);

    // Finish session cleanly
    taskGate.resolve();
    await app.workSessionRunner.waitForSessions([ws.code]);
    expect(app.store.getWorkSessionById(ws.id)?.status).toBe('waiting');
    await app.close();
  });

  it('falls back deterministically to heuristic assessment when no active LLM provider is available', async () => {
    const homeDir = await makeTempDir('orc-s31-heur-');
    const app = createOrcApp({ homeDir, bridge: new FakeBridge() });
    const domain = app.domains.resolve();

    const base: Omit<TaskHealthSnapshot, 'liveness'> = {
      workSessionId: 'wses_h',
      sessionCode: 'S-1',
      sessionTitle: 'Heuristic test',
      cwd: homeDir,
      domainId: domain.id,
      startedAt: Date.now() - 250_000,
      elapsedMs: 250_000,
      activeTool: {
        name: 'run_command',
        title: 'ssh deploy@host',
        status: 'running',
      },
      recentTools: [],
    };

    const working = assessTaskHealthHeuristic({
      ...base,
      liveness: {
        status: 'process_active',
        silentMs: 120_000,
        elapsedMs: 250_000,
        processAlive: true,
        childProcessCount: 2,
        cpuActive: true,
        stderrActive: false,
      },
    });
    expect(working.verdict).toBe('working');
    expect(working.source).toBe('heuristic');

    const waitingInput = assessTaskHealthHeuristic({
      ...base,
      liveness: {
        status: 'waiting_tool',
        silentMs: 360_000,
        elapsedMs: 400_000,
        processAlive: true,
        childProcessCount: 1,
        cpuActive: false,
        stderrActive: false,
        stderrTail: 'Are you sure you want to continue connecting [y/n]?',
      },
    });
    expect(waitingInput.verdict).toBe('waiting_input');
    expect(waitingInput.source).toBe('heuristic');

    const stuck = await app.healthObserver.inspect({
      ...base,
      liveness: {
        status: 'suspected_stuck',
        silentMs: 400_000,
        elapsedMs: 500_000,
        processAlive: true,
        childProcessCount: 0,
        cpuActive: false,
        stderrActive: false,
      },
    });
    expect(stuck.verdict).toBe('stuck');
    expect(stuck.source).toBe('heuristic');
    await app.close();
  });

  it('persists acpSessionId immediately on agent.session_bound, retains interrupted tool/text progress on failure or cancel, and avoids spurious progress messages on 0-tool instant errors', async () => {
    const homeDir = await makeTempDir('orc-s31-rec-');
    const workDir = await makeTempDir('orc-s31-rec-work-');
    const boundReady = new Deferred<void>();
    const continueFailure = new Deferred<void>();
    const cancelReady = new Deferred<void>();
    let scenario: 'fail_with_progress' | 'cancel_with_progress' | 'instant_error' = 'fail_with_progress';

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        throw new Error('force heuristic handoff summary in test');
      }

      if (scenario === 'fail_with_progress') {
        await req.onEvent?.({
          type: 'agent.session_bound',
          runId: 'run_fail_1',
          timestamp: new Date().toISOString(),
          remoteSessionId: 'acp_sess_early_42',
          resumed: false,
        });
        boundReady.resolve();
        await continueFailure.promise;

        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_fail_1',
          timestamp: new Date().toISOString(),
          toolCallId: 't1',
          toolName: 'read_file',
          title: 'src/app/chat-service.ts',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'run_fail_1',
          timestamp: new Date().toISOString(),
          toolCallId: 't1',
          toolName: 'read_file',
          content: 'ok',
          isError: false,
        });
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_fail_1',
          timestamp: new Date().toISOString(),
          toolCallId: 't2',
          toolName: 'run_command',
          title: 'pnpm typecheck && pnpm test',
        });
        await req.onEvent?.({
          type: 'text.delta',
          runId: 'run_fail_1',
          timestamp: new Date().toISOString(),
          text: '已修改前两处并启动全量验证。',
        });
        throw new HarnixError('TIMEOUT', 'Simulated explicit timeout cutoff', {
          details: {
            acpSessionId: 'acp_sess_early_42',
            elapsedMs: 600_000,
            toolCalls: 2,
          },
        });
      }

      if (scenario === 'cancel_with_progress') {
        await req.onEvent?.({
          type: 'agent.session_bound',
          runId: 'run_cancel_1',
          timestamp: new Date().toISOString(),
          remoteSessionId: 'acp_sess_cancel_77',
          resumed: false,
        });
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_cancel_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_c1',
          toolName: 'edit_file',
          title: 'src/cli/tui/app.ts',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'run_cancel_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_c1',
          toolName: 'edit_file',
          content: 'applied',
          isError: false,
        });
        cancelReady.resolve();
        return await new Promise<never>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            reject(new HarnixError('ABORTED', 'Run cancelled by user'));
          });
        });
      }

      // instant_error: 0 tools, 0 text
      throw new Error('Authentication failed: invalid API key');
    });

    const app = createOrcApp({ homeDir, bridge });
    app.agents.upsertAcpAgent(makeAcpEntry('codex'));
    const domain = app.domains.create({
      slug: 'rec-demo',
      name: 'Recovery Demo',
      defaultCwd: workDir,
      defaultBinding: {
        harnessKind: 'acp',
        acpAgentId: 'codex',
      },
    });

    // Case A: Early session_bound + tool/text progress before failure
    const wsA = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: '长会话中断恢复验证',
      goal: '验证早落库 acpSessionId 与进度留痕',
      cwd: workDir,
    });
    app.workSessionRunner.dispatchTurn({
      sessionRef: wsA.id,
      input: '修复并跑全量测试',
    });

    // Verify acpSessionId is persisted IMMEDIATELY while the turn is still in flight!
    await boundReady.promise;
    await waitFor(
      () => app.store.getSession(wsA.transcriptSessionId)?.acpSessionId === 'acp_sess_early_42',
    );
    expect(app.store.getSession(wsA.transcriptSessionId)?.acpSessionId).toBe(
      'acp_sess_early_42',
    );

    continueFailure.resolve();
    await app.workSessionRunner.waitForSessions([wsA.code]);

    expect(app.store.getWorkSessionById(wsA.id)?.status).toBe('failed');
    expect(app.store.getSession(wsA.transcriptSessionId)?.acpSessionId).toBe(
      'acp_sess_early_42',
    );

    const messagesA = app.store.listMessages(wsA.transcriptSessionId);
    const partialMsgA = messagesA.find((m) => m.role === 'assistant' && m.content.includes('[中断前进度'));
    expect(partialMsgA).toBeDefined();
    expect(partialMsgA!.content).toContain('已修改前两处并启动全量验证');
    expect(partialMsgA!.content).toContain('已执行 2 次工具');

    const chkA = app.store.getLatestSessionCheckpoint(wsA.id);
    expect(chkA?.contextSummary).toContain('已执行 2 次工具');

    const handoffA = app.handoffs.listPending(domain.slug).find((h) => h.workSessionId === wsA.id);
    expect(handoffA).toBeDefined();
    expect(handoffA!.summaryMarkdown).toContain('中断前进度');
    expect(handoffA!.summaryMarkdown).toContain('已保留原 ACP 会话');

    const packetA = app.handoffs.buildSessionResultPacket(wsA.id) as {
      session: { hasSavedAcpSession?: boolean };
      latestRun?: { status: string; progressSummary?: string };
    };
    expect(packetA.session.hasSavedAcpSession).toBe(true);
    expect(packetA.latestRun?.status).toBe('failed');
    expect(packetA.latestRun?.progressSummary).toContain('已执行 2 次工具');

    // Case B: Manual cancel after tool progress -> run recorded as 'cancelled' + progress retained
    scenario = 'cancel_with_progress';
    const wsB = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: '手动取消进度留痕验证',
      goal: '验证手动取消留痕',
      cwd: workDir,
    });
    app.workSessionRunner.dispatchTurn({
      sessionRef: wsB.id,
      input: '执行修改后手动取消',
    });
    await cancelReady.promise;
    expect(app.workSessionRunner.pauseOrCancelSession(wsB.id, 'cancel').hadRunningJob).toBe(true);
    await waitFor(() => !app.workSessionRunner.isRunning(wsB.id));

    expect(app.store.getSession(wsB.transcriptSessionId)?.acpSessionId).toBe(
      'acp_sess_cancel_77',
    );
    const runsB = app.store.listRuns({ workSessionId: wsB.id, limit: 5 });
    expect(runsB[0]?.status).toBe('cancelled');
    const messagesB = app.store.listMessages(wsB.transcriptSessionId);
    const partialMsgB = messagesB.find((m) => m.role === 'assistant' && m.content.includes('[中断前进度'));
    expect(partialMsgB).toBeDefined();
    expect(partialMsgB!.content).toContain('edit_file');

    // Case C: 0-tool, 0-text instant error -> NO spurious [中断前进度] message
    scenario = 'instant_error';
    const wsC = app.workSessions.createWorkSession({
      domainSlug: domain.slug,
      title: '瞬时报错无冗余进度验证',
      goal: '验证零进度不写假进度',
      cwd: workDir,
    });
    app.workSessionRunner.dispatchTurn({
      sessionRef: wsC.id,
      input: '立刻失败的请求',
    });
    await app.workSessionRunner.waitForSessions([wsC.code]);

    const messagesC = app.store.listMessages(wsC.transcriptSessionId);
    expect(messagesC.some((m) => m.role === 'assistant')).toBe(false);

    await app.close();
  });

  it('S-182 Stage 2: recovers cleanly after process restart during an active yieldToRunner wait without phantom listeners', async () => {
    const homeDir = await makeTempDir('orc-s182-yield-restart-');
    const dbPath = path.join(homeDir, '.orc', 'orc.db');
    const workerGate = new Deferred<void>();
    const workerStarted = new Deferred<void>();
    let runId1 = '';

    const bridge1 = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.agentMode === 'task_worker') {
        workerStarted.resolve();
        await workerGate.promise;
        return { text: '## Summary\nWorker finished.' };
      }
      const dispatchTool = req.extraTools?.find((t) => t.name === 'task_dispatch')!;
      const waitTool = req.extraTools?.find((t) => t.name === 'task_wait')!;
      const dRes = JSON.parse(
        (
          await dispatchTool.execute(
            { mode: 'single', taskRef: 'T1' },
            { runId: 'd_rst', sessionId: req.sessionId, signal: req.signal! },
          )
        ).content,
      ) as { runId: string };
      runId1 = dRes.runId;
      await workerStarted.promise;
      await waitTool.execute(
        { runId: dRes.runId, yieldToRunner: true },
        { runId: 'w_rst', sessionId: req.sessionId, signal: req.signal! },
      );
      return { text: 'Yielding before restart.' };
    });

    const app1 = createOrcApp({
      homeDir,
      dbPath,
      bridge: bridge1,
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    seedProvider(app1);

    const ws = app1.workSessions.createWorkSession({
      title: 'Yield restart recovery',
      goal: 'Recover cleanly after restart during yield wait',
      cwd: homeDir,
    });
    app1.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: 'In-flight worker',
      objective: 'Run across restart',
      roleId: 'explorer',
    });

    const h1 = app1.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      input: 'Dispatch and yield',
      emitHandoff: false,
    });
    await waitFor(
      () => app1.workSessionRunner.getLiveView(ws.id)?.activeToolName === 'task_wait (yielded)',
    );
    expect(app1.sessionTasks.getActiveDispatchCompletionListenerCount(runId1)).toBe(1);

    // Clean shutdown of app1 unsubscribes active yield wait listeners in finally
    await app1.close();
    workerGate.resolve();
    await h1.promise;
    expect(app1.sessionTasks.getActiveDispatchCompletionListenerCount(runId1)).toBe(0);

    // Simulate hard crash state in SQLite (active session + stale lease heartbeat + in_progress task)
    const appCrashPatch = createOrcApp({
      homeDir,
      dbPath,
      bridge: new FakeBridge(),
      recoverOnStart: false,
    });
    appCrashPatch.store.db
      .prepare(
        "UPDATE work_sessions SET status = 'active', owner_pid = 999999, owner_token = 'crashed_inst', heartbeat_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      )
      .run(ws.id);
    appCrashPatch.store.db
      .prepare("UPDATE session_tasks SET status = 'in_progress' WHERE scope_id = ? AND key = 'T1'")
      .run(ws.id);
    await appCrashPatch.close();

    // Restart with recoverOnStart: true -> recovers stale active session cleanly with zero phantom yields
    const app2 = createOrcApp({
      homeDir,
      dbPath,
      bridge: new FakeBridge(async () => ({ text: 'Resumed after restart cleanly.' })),
      recoverOnStart: true,
      staleLeaseTtlMs: 1_000,
      efficiencyFlags: { waitYield: true, waitCompactResult: true },
    });
    try {
      const recoveredWs = app2.workSessions.getWorkSession(ws.id);
      expect(recoveredWs.status).toBe('paused');
      const recoveredTask = app2.store.getSessionTaskByKey('work_session', ws.id, 'T1')!;
      expect(recoveredTask.status).toBe('pending');
      expect(app2.sessionTasks.getPendingYieldWait(ws.id)).toBeUndefined();

      // Resuming after restart runs normally without hanging
      const resumed = await app2.workSessionRunner.dispatchTurn({
        sessionRef: ws.id,
        input: 'Resume after restart',
        emitHandoff: false,
      }).promise;
      expect(resumed.outcome).toBe('completed');
    } finally {
      await app2.close();
    }
  });
});
