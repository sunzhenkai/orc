import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import type { PermissionRequest } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalWaitTimeoutError,
  HarnixBridge,
  runInteractiveAskWithTimeout,
  type AgentExecutionPort,
  type ExecuteAgentRequest,
  type ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { detectPrematureProgressReply } from '../src/domain/delivery-preflight.js';
import { getActiveLocale, setActiveLocale, type Locale } from '../src/domain/i18n.js';
import type { InteractivePermissionPromptMeta } from '../src/domain/permission-policy.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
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

class ScriptedBridge implements AgentExecutionPort {
  readonly calls: ExecuteAgentRequest[] = [];

  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{ text: string; thinking?: string }> | { text: string; thinking?: string },
    private readonly approvalWaitTimeoutMs?: number,
  ) {}

  getApprovalWaitTimeoutMs(): number | undefined {
    return this.approvalWaitTimeoutMs;
  }

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.handler(request, idx);
    return {
      result: {
        runId: `run_${Date.now()}_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        thinking: out.thinking ?? '',
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0, inputTokens: 16, outputTokens: 16, totalTokens: 32 },
      },
      warnings: [],
    };
  }

  listDescriptors() {
    return [];
  }
  async discoverLocalAcpAgents() {
    return [];
  }
  async probe() {
    return { ok: true, kind: 'native' as const, message: 'ok' };
  }
  async probeAcpModels() {
    return { availableModels: [], source: 'none' as const };
  }
  async closeSession(): Promise<void> {}
  async closeAll(): Promise<void> {}
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 132, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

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

describe('S-185 O1 (#5): task_get_output MCP tool & stickyWorker isolation', () => {
  it('reads full output, supports offset/maxChars pagination, tail=true, stickyWorker isolation, and missing task errors', async () => {
    const tmp = await makeTempDir('orc-s185-o1-output-');
    const longT1Body = `T1-BEGIN ${'ALPHA_DETAIL '.repeat(120)}\n## Summary\nT1 finished cleanly.\n## Artifacts\n- src/a.ts`;
    const longT2Body = `T2-BEGIN ${'BETA_DETAIL '.repeat(120)}\n## Summary\nT2 finished cleanly.\n## Artifacts\n- src/b.ts`;

    const bridge = new ScriptedBridge((req) => {
      if (req.input.includes('· T1 —')) return { text: longT1Body };
      return { text: longT2Body };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge });
    try {
      seedProvider(app);
      const domain = app.domains.resolve('default');
      const ws = app.workSessions.createWorkSession({
        title: 'O1 full output test',
        goal: 'Verify task_get_output',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'First sticky task',
        objective: 'Produce long output 1',
        roleId: 'fixer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Second sticky task',
        objective: 'Produce long output 2',
        roleId: 'fixer',
        dependsOn: ['T1'],
        reuseWorkerFromTaskKey: 'T1',
      });

      const r1 = await app.sessionTasks.runTask(ws.id, 'T1', {
        stickyWorker: true,
        retainWorkerSession: true,
      });
      const r2 = await app.sessionTasks.runTask(ws.id, 'T2', {
        stickyWorker: true,
      });

      // Confirm T1 and T2 genuinely share the same workerSessionId (stickyWorker)
      expect(r1.task.workerSessionId).toBeTruthy();
      expect(r2.task.workerSessionId).toBe(r1.task.workerSessionId);

      // 1. Full read of T1 and T2 are strictly isolated (no cross-bleed)
      const fullT1 = app.sessionTasks.getTaskOutput(ws.code, 'T1');
      expect(fullT1.taskKey).toBe('T1');
      expect(fullT1.status).toBe('done');
      expect(fullT1.truncated).toBe(false);
      expect(fullT1.nextOffset).toBeUndefined();
      expect(fullT1.output).toBe(longT1Body);
      expect(fullT1.output).not.toContain('BETA_DETAIL');

      const fullT2 = app.sessionTasks.getTaskOutput(ws.code, 'T2');
      expect(fullT2.taskKey).toBe('T2');
      expect(fullT2.output).toBe(longT2Body);
      expect(fullT2.output).not.toContain('ALPHA_DETAIL');

      // 2. Pagination with offset / maxChars / nextOffset
      const page1 = app.sessionTasks.getTaskOutput(ws.code, 'T1', { offset: 0, maxChars: 600 });
      expect(page1.offset).toBe(0);
      expect(page1.returnedChars).toBe(600);
      expect(page1.truncated).toBe(true);
      expect(page1.nextOffset).toBe(600);

      const page2 = app.sessionTasks.getTaskOutput(ws.code, 'T1', {
        offset: page1.nextOffset!,
        maxChars: 600,
      });
      expect(page2.offset).toBe(600);
      expect(page2.returnedChars).toBe(600);
      expect(page2.truncated).toBe(true);

      const page3 = app.sessionTasks.getTaskOutput(ws.code, 'T1', {
        offset: page2.nextOffset!,
        maxChars: 5000,
      });
      expect(page3.truncated).toBe(false);
      expect(page3.nextOffset).toBeUndefined();
      expect(page1.output + page2.output + page3.output).toBe(longT1Body);

      // 3. tail: true returns the final slice including ## Summary / ## Artifacts
      const tailRes = app.sessionTasks.getTaskOutput(ws.code, 'T2', {
        tail: true,
        maxChars: 120,
      });
      expect(tailRes.truncated).toBe(true);
      expect(tailRes.offset).toBe(longT2Body.length - 120);
      expect(tailRes.returnedChars).toBe(120);
      expect(tailRes.nextOffset).toBeUndefined();
      expect(tailRes.output).toContain('T2 finished cleanly.');
      expect(tailRes.output).toContain('src/b.ts');

      // 4. Missing taskRef throws
      expect(() => app.sessionTasks.getTaskOutput(ws.code, 'T999')).toThrow(/not found/i);

      // 5. MCP tool `task_get_output` registration & execution (tier = readonly)
      const plugin = createSessionTasksPlugin(app.sessionTasks, app.workSessions);
      const tools = plugin.createTools({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        permissionMode: 'default',
      });
      const getOutputTool = tools.find((t) => t.name === 'task_get_output');
      expect(getOutputTool).toBeDefined();
      expect(getOutputTool!.tier).toBe('readonly');

      const toolOk = await getOutputTool!.execute(
        { taskRef: 'T1', tail: true, maxChars: 80 },
        {},
      );
      expect(toolOk.isError).toBe(false);
      const parsed = JSON.parse(toolOk.content) as {
        taskKey: string;
        output: string;
        totalChars: number;
      };
      expect(parsed.taskKey).toBe('T1');
      expect(parsed.totalChars).toBe(longT1Body.length);
      expect(parsed.output).toContain('T1 finished cleanly.');

      const toolMissing = await getOutputTool!.execute({ taskRef: 'NO_SUCH_TASK' }, {});
      expect(toolMissing.isError).toBe(true);
      expect(toolMissing.content).toMatch(/not found/i);
    } finally {
      await app.close();
    }
  });
});

describe('S-185 O1 (#5): detectPrematureProgressReply & L0 auto-continuation', () => {
  it('flags pure progress announcements without false-positiving on normal short conclusions or structured reports', () => {
    expect(
      detectPrematureProgressReply('接下来我将核查 git diff 和相关单测，稍后给出审查结论。', {
        roleId: 'reviewer',
      }).isPremature,
    ).toBe(true);
    expect(
      detectPrematureProgressReply('下面检查 src/app/session-task-service.ts 的权限处理逻辑。', {
        roleId: 'explorer',
      }).isPremature,
    ).toBe(true);
    expect(
      detectPrematureProgressReply('Let me inspect the diff and run the unit tests next.', {
        roleId: 'reviewer',
      }).isPremature,
    ).toBe(true);
    expect(
      detectPrematureProgressReply('Next, I will check the approval timeout handler in app.ts.', {
        roleId: 'oracle',
      }).isPremature,
    ).toBe(true);

    // Normal short conclusions must NOT be flagged
    expect(detectPrematureProgressReply('已确认无问题。', { roleId: 'reviewer' }).isPremature).toBe(
      false,
    );
    expect(
      detectPrematureProgressReply('无需修改，现有实现已覆盖该边界场景。', {
        roleId: 'reviewer',
      }).isPremature,
    ).toBe(false);
    expect(
      detectPrematureProgressReply('LGTM, no issues found.', { roleId: 'reviewer' }).isPremature,
    ).toBe(false);
    expect(
      detectPrematureProgressReply('审核通过，未发现缺陷。', { roleId: 'reviewer' }).isPremature,
    ).toBe(false);

    // Structured reports mentioning "接下来" inside prose must NOT be flagged
    const structuredReport = [
      '## Summary',
      '审查了 3 个文件，确认未发现阻断性问题；接下来建议在发布后观察监控。',
      '- P2: `src/foo.ts:12` 可补充空值检查',
      '## Artifacts',
      '- src/foo.ts',
    ].join('\n');
    expect(
      detectPrematureProgressReply(structuredReport, { roleId: 'reviewer' }).isPremature,
    ).toBe(false);
  });

  it('triggers at most 1 silent continuation on premature progress reply and warns if still premature', async () => {
    const tmp = await makeTempDir('orc-s185-o1-premature-');
    let t1Calls = 0;
    let t2Calls = 0;
    const bridge = new ScriptedBridge((req) => {
      if (req.input.includes('· T1 —') || (t1Calls === 1 && t2Calls === 0)) {
        t1Calls += 1;
        if (t1Calls === 1) {
          return { text: '接下来我将核查改动文件并检查边界用例。' };
        }
        return {
          text: [
            '审查已完成，未发现 P0/P1 缺陷。',
            '## Summary',
            '确认 2 个文件均符合验收标准，无阻断问题。',
            '## Artifacts',
            '- 无',
          ].join('\n'),
        };
      }
      t2Calls += 1;
      return { text: 'Next, I will inspect the remaining files and check tests...' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Premature progress guard test',
        goal: 'Verify reviewer premature progress continuation',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Review change A',
        objective: 'Review A',
        roleId: 'reviewer',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Review change B',
        objective: 'Review B',
        roleId: 'reviewer',
      });

      // Case A: recovers on 1st automatic continuation
      const res1 = await app.sessionTasks.runTask(ws.id, 'T1');
      expect(t1Calls).toBe(2);
      expect(res1.prematureProgressWarning).toBeUndefined();
      expect(res1.task.summary).toContain('确认 2 个文件均符合验收标准');

      // Case B: still premature after 1 continuation -> strictly stops at 2 calls and surfaces warning
      const res2 = await app.sessionTasks.runTask(ws.id, 'T2');
      expect(t2Calls).toBe(2);
      expect(res2.prematureProgressWarning).toBeTruthy();
      expect(res2.preflightWarnings?.some((w) => w.includes('intermediate progress'))).toBe(true);
      expect(res2.task.summary).toContain('[preflight]');
    } finally {
      await app.close();
    }
  });
});

describe('S-185 O2 (#6): task_wait(waiting_approval) redacted pendingApproval summary', () => {
  it('exposes redacted commandSummary, toolName, reason, and TTL in remainingTasks & compact waitingApprovalTasks', async () => {
    const tmp = await makeTempDir('orc-s185-o2-wait-');
    const approvalGate = new Deferred<'allow_once' | 'deny'>();
    const enteredApproval = new Deferred<void>();

    const secretToken = ['sk', 'live', 'placeholder', '0000000000abcdef'].join('-');
    const secretEnvVal = 'topsecret_db_password_42';
    const sensitiveCmd = `curl -H "Authorization: Bearer ${secretToken}" https://api.example.com/deploy --data API_KEY=${secretEnvVal}`;

    const bridge = new ScriptedBridge(async (req) => {
      if (req.onAskPermission) {
        const expiresAtMs = Date.now() + 60_000;
        const permReq: PermissionRequest = {
          requestId: 'req-o2-1',
          toolName: 'bash',
          toolKind: 'execute',
          title: 'Run deploy webhook',
          input: { command: sensitiveCmd },
        };
        const askPromise = req.onAskPermission(permReq, 'execute', {
          timeoutMs: 60_000,
          expiresAtMs,
        });
        enteredApproval.resolve();
        await askPromise;
      }
      return { text: '## Summary\nDone after approval.\n## Artifacts\n- 无' };
    }, 60_000);

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Waiting approval snapshot test',
        goal: 'Verify waiting_approval pendingApproval summary',
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Deploy step',
        objective: 'Trigger shell command',
        roleId: 'fixer',
      });

      const dispatched = await app.sessionTasks.dispatchWave(ws.id, {
        mode: 'single',
        taskRef: 'T1',
        callbacks: {
          onAskPermission: async () => approvalGate.promise,
        },
      });
      await enteredApproval.promise;

      // Snapshot while task is waiting_approval
      const waitRes = await app.sessionTasks.waitForDispatch(ws.id, {
        runId: dispatched.runId,
        maxWaitMs: 30,
      });
      expect(waitRes.status).toBe('running');
      expect(waitRes.runningKeys).toContain('T1');
      const t1Remain = waitRes.remainingTasks.find((t) => t.key === 'T1');
      expect(t1Remain?.status).toBe('waiting_approval');
      expect(t1Remain?.pendingApproval).toBeDefined();
      expect(t1Remain?.pendingApproval?.toolName).toBe('bash');
      expect(t1Remain?.pendingApproval?.commandSummary).toContain('curl');
      expect(t1Remain?.pendingApproval?.commandSummary).toContain('[REDACTED]');
      expect(t1Remain?.pendingApproval?.expiresAt).toBeTruthy();
      expect(t1Remain?.pendingApproval?.remainingMs).toBeGreaterThan(0);

      // Assert secrets NEVER leak into waitResult or compact wait result
      const serializedFull = JSON.stringify(waitRes);
      expect(serializedFull).not.toContain(secretToken);
      expect(serializedFull).not.toContain(secretEnvVal);

      const compact = app.sessionTasks.formatCompactWaitResult(ws.id, waitRes, {
        markDeltaReported: false,
      });
      expect(compact.waitingApprovalTasks).toHaveLength(1);
      expect(compact.waitingApprovalTasks![0]!.key).toBe('T1');
      expect(compact.waitingApprovalTasks![0]!.pendingApproval?.toolName).toBe('bash');
      expect(compact.waitingApprovalTasks![0]!.pendingApproval?.commandSummary).toContain(
        '[REDACTED]',
      );
      expect(JSON.stringify(compact)).not.toContain(secretToken);
      expect(JSON.stringify(compact)).not.toContain(secretEnvVal);

      // Release approval and wait for completion
      approvalGate.resolve('allow_once');
      const doneRes = await app.sessionTasks.waitForDispatch(ws.id, {
        runId: dispatched.runId,
        maxWaitMs: 3000,
      });
      expect(doneRes.status).toBe('completed');
      expect(doneRes.completedKeys).toContain('T1');
    } finally {
      approvalGate.resolve('deny');
      await app.close();
    }
  });
});

describe('S-185 O2 (#6): TUI approval timeout cleanup & late-approve guard', () => {
  it('immediately closes ApprovalCard overlay on timeout and blocks late approve keypresses with clear feedback', async () => {
    await withLocale('zh', async () => {
      const tmp = await makeTempDir('orc-s185-o2-tui-');
      const app = createOrcApp({
        dbPath: ':memory:',
        homeDir: tmp,
        bridge: new ScriptedBridge(() => ({ text: 'ok' })),
      });
      seedProvider(app);
      const terminal = new MemoryTerminal(132, 36);
      const controller = new OrcTuiController(app, { terminal, language: 'zh' });
      void controller.run();
      try {
        const prompt = (
          controller as unknown as {
            createPermissionPrompt: (source?: { sessionCode?: string }) => (
              req: PermissionRequest,
              kind: string,
              meta?: InteractivePermissionPromptMeta,
            ) => Promise<'allow_once' | 'allow_kind' | 'deny'>;
          }
        ).createPermissionPrompt({ sessionCode: 'S-185' });

        // Case 1: End-to-end timeout via runInteractiveAskWithTimeout -> aborts meta.signal -> closes overlay immediately
        const req1: PermissionRequest = {
          requestId: 'req-tui-timeout-1',
          toolName: 'bash',
          toolKind: 'execute',
          title: 'Deploy script',
          input: { command: 'curl -H "Authorization: Bearer sk-secret-abc123456" https://x.test' },
        };
        await expect(
          runInteractiveAskWithTimeout(prompt, req1, 'execute', 45),
        ).rejects.toBeInstanceOf(ApprovalWaitTimeoutError);
        expect(controller.tui.hasOverlay()).toBe(false);
        expect(controller.getPendingApprovalCount()).toBe(0);

        const feedLines1 = controller.feed.render(120).join('\n');
        expect(feedLines1).toContain('审批已超时拒批，命令未执行');
        expect(feedLines1).not.toContain('sk-secret-abc123456');

        // Case 2: External permission.resolved(deny) cleans up open ApprovalCard immediately
        const req2: PermissionRequest = {
          requestId: 'req-tui-ext-2',
          toolName: 'bash',
          toolKind: 'execute',
          title: 'Run migration',
          input: { command: 'npm run migrate' },
        };
        const outcomePromise2 = prompt(req2, 'execute', {
          timeoutMs: 30_000,
          expiresAtMs: Date.now() + 30_000,
        });
        expect(controller.tui.hasOverlay()).toBe(true);

        controller.handleExternalPermissionResolved('req-tui-ext-2', 'approval_wait_timeout');
        expect(await outcomePromise2).toBe('deny');
        expect(controller.tui.hasOverlay()).toBe(false);

        // Case 3: Late approve keypress right at/after deadline is blocked with explicit notice
        const req3: PermissionRequest = {
          requestId: 'req-tui-late-3',
          toolName: 'bash',
          toolKind: 'execute',
          title: 'Push tag',
          input: { command: 'git push origin v1.0.0' },
        };
        const outcomePromise3 = prompt(req3, 'execute', {
          timeoutMs: 10_000,
          expiresAtMs: Date.now() + 10_000,
        });
        expect(controller.tui.hasOverlay()).toBe(true);

        // Force entry deadline to be already elapsed before user presses 'y' (simulating clock race before timer fires)
        const activeEntry = (
          controller as unknown as { activeApprovalEntry?: { expiresAtMs?: number } }
        ).activeApprovalEntry;
        expect(activeEntry).toBeDefined();
        activeEntry!.expiresAtMs = Date.now() - 5;

        // User presses 'y' (allow_once) on the already-expired approval card
        terminal.sendInput('y');
        const outcome3 = await outcomePromise3;
        expect(outcome3).toBe('deny');
        expect(controller.tui.hasOverlay()).toBe(false);

        const feedLines3 = controller.feed.render(120).join('\n');
        expect(feedLines3).toContain('该审批已过期失效，命令未执行');
      } finally {
        controller.stop();
        await app.close();
      }
    });
  });

  it('HarnixBridge.getApprovalWaitTimeoutMs reflects configured timeout', async () => {
    const secrets = new MemorySecretStore();
    const bridge = new HarnixBridge(secrets, { approvalWaitTimeoutMs: 40 });
    expect(bridge.getApprovalWaitTimeoutMs()).toBe(40);
  });
});
