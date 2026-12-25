import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/task-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class FakeBridge implements AgentExecutionPort {
  constructor(
    private readonly handler: (
      req: ExecuteAgentRequest,
    ) => Promise<{ text: string; thinking?: string }> | { text: string; thinking?: string },
  ) {}

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const out = await this.handler(request);
    return {
      result: {
        text: out.text,
        thinking: out.thinking ?? '',
        toolCalls: [],
        usage: { inputTokens: 16, outputTokens: 16, totalTokens: 32 },
      },
      warnings: [],
    };
  }

  async closeSession(): Promise<void> {}
  async closeAll(): Promise<void> {}
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  private onInput?: (data: string) => void;

  constructor(columns = 140, rows = 38) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, _onResize: () => void): void {
    this.onInput = onInput;
  }

  stop(): void {}
  async drainInput(): Promise<void> {}
  write(_data: string): void {}
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}

  sendInput(data: string): void {
    this.onInput?.(data);
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (err: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '');
}

function feedText(ctrl: OrcTuiController, width = 130): string {
  return ctrl.feed
    .render(width)
    .map((line) => stripAnsi(line).trimEnd())
    .join('\n');
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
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
}

describe('Disposition selection results visibility in Main Session and Task Window', () => {
  it('prints Inbox quick-reply, dismiss (ack), complete, and archive disposition results in BOTH Main Session and Task Window', async () => {
    const dir = await makeTempDir('orc-s40-disp-');
    let task1TurnCount = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        if (req.input.includes('等待确认推送')) {
          return {
            text: JSON.stringify({
              headline: '本地提交完成，待确认推送',
              conclusion: '已在本地提交。',
              outputs: ['commit abc123'],
              nextStep: '请选择是否推送。',
              quickActions: [
                {
                  id: '1',
                  label: '推送到远端',
                  kind: 'reply',
                  prompt: '确认推送到 origin/main',
                  recommended: true,
                },
                {
                  id: '2',
                  label: '仅保留本地',
                  kind: 'reply',
                  prompt: '暂不推送，仅保留本地分支',
                },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            headline: '处理完毕',
            conclusion: '执行完成。',
            outputs: [],
            nextStep: '可验收或标已读。',
          }),
        };
      }
      if (req.input.includes('准备发布') || req.input.includes('确认推送到 origin/main')) {
        task1TurnCount += 1;
        return {
          text:
            task1TurnCount === 1
              ? [
                  '## 本地提交与检查完成',
                  '',
                  '本次发版改动已在本地 main 分支完成提交并通过密钥扫描，当前等待确认推送到远端。',
                  '请选择处置方式：',
                  '- [1] (Recommended) 确认推送到 origin/main',
                  '- [2] 暂不推送，仅保留本地分支',
                ].join('\n')
              : '已推送到 origin/main。',
        };
      }
      return { text: '任务完成。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$switch orchestrator');

        // 1. Dispatch P-1 (quick reply + complete), P-2 (dismiss/ack), P-3 (archive)
        await ctrl.handleSubmit('$task bg 发版确认 :: 准备发布');
        await ctrl.handleSubmit('$task bg 清理缓存 :: 清理本地临时目录');
        await ctrl.handleSubmit('$task bg 归档演练 :: 检查旧日志');
        await app.backgroundTasks.waitForTasks(['P-1', 'P-2', 'P-3']);
        await waitFor(() => ctrl.getPendingHandoffCount() === 3);

        // 2. Open Ctrl+N Inbox and select quick action [1] on P-1 (action bar: Shift+Tab then '1')
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;
        while (overlay.getSelectedHandoff()?.taskCode !== 'P-1') {
          term.sendInput('\x1b[1;5B');
        }
        term.sendInput('\x1b[Z'); // focus Quick Action Bar
        term.sendInput('1'); // choose [1] 推送到远端
        await waitFor(() => task1TurnCount === 2);
        await app.backgroundTasks.waitForTasks(['P-1']);

        // 3. In the still-open Inbox, dismiss (已读) P-2 via 'm'
        while (overlay.getSelectedHandoff()?.taskCode !== 'P-2') {
          term.sendInput('\x1b[1;5B');
        }
        if (overlay.getFocusArea() !== 'actions') {
          term.sendInput('\x1b[Z');
        }
        term.sendInput('m'); // dismiss_one (ack)
        expect(app.handoffs.listPending('personal').some((h) => h.taskCode === 'P-2')).toBe(false);

        // 4. Complete P-3 via 'd'
        while (overlay.getSelectedHandoff()?.taskCode !== 'P-3') {
          term.sendInput('\x1b[1;5B');
        }
        if (overlay.getFocusArea() !== 'actions') {
          term.sendInput('\x1b[Z');
        }
        term.sendInput('d'); // complete_task
        expect(app.planner.getTask('P-3').status).toBe('completed');

        // Close overlay if P-1's second turn handoff is still open
        if (ctrl.isInboxOverlayOpen()) {
          term.sendInput('\x1b');
        }

        // Verify ALL disposition choices are printed in Main Session!
        const mainPlain = feedText(ctrl);
        expect(mainPlain).toContain('已选择处置 [1] 确认推送到 origin/main → P-1: 发版确认');
        expect(mainPlain).toContain('选 1：确认推送到 origin/main');
        expect(mainPlain).toContain('Marked P-2 handoff as read: 清理缓存');
        expect(mainPlain).toContain('Completed task P-3: 归档演练');

        // Verify P-1's Task Window prints the quick-reply disposition choice BEFORE the follow-up reply!
        await ctrl.handleSubmit('$task use P-1');
        const p1Plain = feedText(ctrl);
        const dispIdx = p1Plain.indexOf('已选择处置 [1] 确认推送到 origin/main → P-1: 发版确认');
        const replyIdx = p1Plain.indexOf('选 1：确认推送到 origin/main');
        expect(dispIdx).toBeGreaterThan(-1);
        expect(replyIdx).toBeGreaterThan(dispIdx);

        // Verify P-2's Task Window prints the dismiss (已读) disposition result!
        await ctrl.handleSubmit('$task use P-2');
        const p2Plain = feedText(ctrl);
        expect(p2Plain).toContain('Marked P-2 handoff as read: 清理缓存');
        expect(p2Plain).toContain(t('tui.app.dismissedBody').slice(0, 14));

        // Verify P-3's Task Window prints the complete disposition result!
        await ctrl.handleSubmit('$task use P-3');
        const p3Plain = feedText(ctrl);
        expect(p3Plain).toContain('Completed task P-3: 归档演练');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('mirrors dispositions made inside a Task Window back to Main Session AND shows quick-reply choices in Main Session while busy', async () => {
    const dir = await makeTempDir('orc-s40-cross-');
    const busyGate = new Deferred<string>();
    let p1TurnCount = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '待选择处置方案',
            conclusion: '分析完成，待确认。',
            outputs: [],
            nextStep: '请选择处置方式。',
            quickActions: [
              {
                id: '1',
                label: '立即修复',
                kind: 'reply',
                prompt: '按方案 1 立即修复并跑测试',
                recommended: true,
              },
            ],
          }),
        };
      }
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        return { text: await busyGate.promise };
      }
      if (req.input.includes('排查告警') || req.input.includes('按方案 1 立即修复')) {
        p1TurnCount += 1;
        return {
          text:
            p1TurnCount === 1
              ? [
                  '## 告警根因定位完成',
                  '',
                  '已定位到超时根因并准备好最小修复方案，当前等待你选择处置方式：',
                  '- [1] (Recommended) 按方案 1 立即修复并跑测试',
                  '- [2] 先仅输出诊断报告暂不修改代码',
                ].join('\n')
              : [
                  '## 第一轮修复已验证',
                  '',
                  '已按方案 1 修复并通过单元测试，是否继续补齐压测验证：',
                  '- [1] (Recommended) 按方案 1 立即修复并跑测试',
                  '- [2] 暂不补压测，直接验收完成',
                ].join('\n'),
        };
      }
      return { text: '完成。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(140, 38);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();
        await ctrl.handleSubmit('$switch orchestrator');

        // Create P-1 and P-2
        await ctrl.handleSubmit('$task bg 线上告警 :: 排查告警');
        await ctrl.handleSubmit('$task bg 清理分支 :: 检查旧分支');
        await app.backgroundTasks.waitForTasks(['P-1', 'P-2']);
        await waitFor(() => ctrl.getPendingHandoffCount() === 2);

        // Case A: Inside P-1's Task Window, choose quick action [1] via `$do P-1 1`, then cancel P-2 via `$do P-2 cancel`
        await ctrl.handleSubmit('$task use P-1');
        await ctrl.handleSubmit('$do P-1 1');
        await waitFor(() => p1TurnCount === 2);
        await app.backgroundTasks.waitForTasks(['P-1']);

        // P-1 Task Window shows the chosen disposition
        expect(feedText(ctrl)).toContain('已选择处置 [1] 按方案 1 立即修复并跑测试 → P-1: 线上告警');

        await ctrl.handleSubmit('$do P-2 cancel');
        expect(app.planner.getTask('P-2').status).toBe('cancelled');

        // Return to Main Session via Ctrl+X -> MUST show BOTH P-1's quick-reply disposition AND P-2's cancel disposition!
        term.sendInput('\x18');
        const mainAfterReturn = feedText(ctrl);
        expect(mainAfterReturn).toContain('已选择处置 [1] 按方案 1 立即修复并跑测试 → P-1: 线上告警');
        expect(mainAfterReturn).toContain('按方案 1 立即修复并跑测试');
        expect(mainAfterReturn).toContain('Cancelled P-2: 清理分支');

        // Also check P-2's Task Window -> MUST show P-2's cancel disposition!
        await ctrl.handleSubmit('$task use P-2');
        expect(feedText(ctrl)).toContain('Cancelled P-2: 清理分支');
        term.sendInput('\x18');

        // Case B: While Main Session is BUSY, `$do P-1 1` still prints the chosen disposition & prompt in Main Session!
        await waitFor(() => app.handoffs.listPending('personal').some((h) => h.taskCode === 'P-1'));
        const busyPromise = ctrl.handleSubmit('HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());

        await ctrl.handleSubmit('$do P-1 1');
        await waitFor(() => p1TurnCount === 3);
        const busyMainPlain = feedText(ctrl);
        expect(busyMainPlain).toContain('已选择处置 [1] 按方案 1 立即修复并跑测试 → P-1: 线上告警');
        expect(busyMainPlain).toContain('回复内容：选 1：按方案 1 立即修复并跑测试');

        busyGate.resolve('main done');
        await busyPromise;
        await app.backgroundTasks.waitForTasks(['P-1']);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });
});
