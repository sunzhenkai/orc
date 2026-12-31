import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import {
  OrcTuiController,
  formatInboxTargetFeedbackPrefix,
} from '../src/cli/tui/app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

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
                  label: '确认推送到 origin/main',
                  kind: 'reply',
                  prompt: '选 1：确认推送到 origin/main',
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
                  '```orc-quick-actions',
                  JSON.stringify([
                    {
                      label: '确认推送到 origin/main',
                      prompt: '选 1：确认推送到 origin/main',
                      recommended: true,
                    },
                    {
                      label: '暂不推送，仅保留本地分支',
                      prompt: '暂不推送，仅保留本地分支',
                    },
                  ]),
                  '```',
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
        await ctrl.handleSubmit('$main style orchestrator');

        // 1. Dispatch S-1 (quick reply + complete), S-2 (dismiss/ack), S-3 (complete)
        await ctrl.handleSubmit('$ship 发版确认 :: 准备发布');
        await ctrl.handleSubmit('$ship 清理缓存 :: 清理本地临时目录');
        await ctrl.handleSubmit('$ship 归档演练 :: 检查旧日志');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2', 'S-3']);
        await waitFor(() => ctrl.getPendingHandoffCount() === 3);

        // 2. Open Ctrl+N Inbox and submit pre-selected recommended quick action [1] on S-1 (Shift+Tab then Enter)
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;
        while (overlay.getSelectedHandoff()?.sessionCode !== 'S-1') {
          term.sendInput('\x1b[1;5B');
        }
        expect(overlay.getSelectedReplyIds()).toEqual(['1']);
        term.sendInput('\x1b[Z'); // focus Quick Action Bar
        term.sendInput('\r'); // arm confirm for pre-selected [1] 推送到远端
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
        term.sendInput('\r'); // confirm & submit
        expect(overlay.getFeedback()).toEqual({
          level: 'ok',
          message: 'S-1 发版确认 已选择处置 [1] 确认推送到 origin/main',
        });
        expect(stripAnsi(overlay.render(120).join('\n'))).toContain(
          '✓ S-1 发版确认 已选择处置 [1] 确认推送到 origin/main',
        );
        await waitFor(() => task1TurnCount === 2);
        await app.workSessionRunner.waitForSessions(['S-1']);

        // 3. In the still-open Inbox, dismiss (已读) S-2 via 'm' + Enter -> Enter
        while (overlay.getSelectedHandoff()?.sessionCode !== 'S-2') {
          term.sendInput('\x1b[1;5B');
        }
        if (overlay.getFocusArea() !== 'actions') {
          term.sendInput('\x1b[Z');
        }
        term.sendInput('m'); // select dismiss_one (ack)
        expect(app.handoffs.listPending('default').some((h) => h.sessionCode === 'S-2')).toBe(true);
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('dismiss_one');
        term.sendInput('\r');
        expect(app.handoffs.listPending('default').some((h) => h.sessionCode === 'S-2')).toBe(false);
        expect(overlay.getFeedback()).toEqual({
          level: 'ok',
          message: 'S-2 清理缓存 已标记已读',
        });

        // 4. Complete S-3 via 'd' + Enter -> Enter
        while (overlay.getSelectedHandoff()?.sessionCode !== 'S-3') {
          term.sendInput('\x1b[1;5B');
        }
        if (overlay.getFocusArea() !== 'actions') {
          term.sendInput('\x1b[Z');
        }
        term.sendInput('d'); // select complete_session
        expect(app.workSessions.getWorkSession('S-3').status).toBe('waiting');
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('complete_session');
        term.sendInput('\r');
        expect(app.workSessions.getWorkSession('S-3').status).toBe('done');
        if (ctrl.isInboxOverlayOpen()) {
          expect(overlay.getFeedback()).toEqual({
            level: 'ok',
            message: 'S-3 归档演练 已完成工作会话',
          });
        }

        // Close overlay if S-1's second turn handoff is still open
        if (ctrl.isInboxOverlayOpen()) {
          term.sendInput('\x0e');
        }

        // Verify ALL disposition choices are printed in Main Session!
        const mainPlain = feedText(ctrl);
        expect(mainPlain).toContain('已选择处置 [1] 确认推送到 origin/main → S-1: 发版确认');
        expect(mainPlain).toContain('选 1：确认推送到 origin/main');
        expect(mainPlain).toContain('Marked S-2 handoff as read: 清理缓存');
        expect(mainPlain).toContain('Completed work session S-3: 归档演练');

        // Verify S-1's Session Window prints the quick-reply disposition choice BEFORE the follow-up reply!
        await ctrl.handleSubmit('$session use S-1');
        const s1Plain = feedText(ctrl);
        const dispIdx = s1Plain.indexOf('已选择处置 [1] 确认推送到 origin/main → S-1: 发版确认');
        const replyIdx = s1Plain.indexOf('选 1：确认推送到 origin/main');
        expect(dispIdx).toBeGreaterThan(-1);
        expect(replyIdx).toBeGreaterThan(dispIdx);

        // Verify S-2's Session Window prints the dismiss (已读) disposition result!
        await ctrl.handleSubmit('$session use S-2');
        const s2Plain = feedText(ctrl);
        expect(s2Plain).toContain('Marked S-2 handoff as read: 清理缓存');
        expect(s2Plain).toContain(t('tui.app.dismissedBody').slice(0, 14));

        // Verify S-3's Session Window prints the complete disposition result!
        await ctrl.handleSubmit('$session use S-3');
        const s3Plain = feedText(ctrl);
        expect(s3Plain).toContain('Completed work session S-3: 归档演练');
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
                label: '按方案 1 立即修复并跑测试',
                kind: 'reply',
                prompt: '选 1：按方案 1 立即修复并跑测试',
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
                  '```orc-quick-actions',
                  JSON.stringify([
                    {
                      label: '按方案 1 立即修复并跑测试',
                      prompt: '选 1：按方案 1 立即修复并跑测试',
                      recommended: true,
                    },
                    {
                      label: '先仅输出诊断报告暂不修改代码',
                      prompt: '选 2：先仅输出诊断报告暂不修改代码',
                    },
                  ]),
                  '```',
                ].join('\n')
              : [
                  '## 第一轮修复已验证',
                  '',
                  '已按方案 1 修复并通过单元测试，是否继续补齐压测验证：',
                  '```orc-quick-actions',
                  JSON.stringify([
                    {
                      label: '按方案 1 立即修复并跑测试',
                      prompt: '选 1：按方案 1 立即修复并跑测试',
                      recommended: true,
                    },
                    {
                      label: '暂不补压测，直接验收完成',
                      prompt: '选 2：暂不补压测，直接验收完成',
                    },
                  ]),
                  '```',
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
        await ctrl.handleSubmit('$main style orchestrator');

        // Create S-1 and S-2
        await ctrl.handleSubmit('$ship 线上告警 :: 排查告警');
        await ctrl.handleSubmit('$ship 清理分支 :: 检查旧分支');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);
        await waitFor(() => ctrl.getPendingHandoffCount() === 2);

        // Case A: Inside S-1's Session Window, choose quick action [1] via `$do S-1 1`, then cancel S-2 via `$do S-2 cancel`
        await ctrl.handleSubmit('$session use S-1');
        await ctrl.handleSubmit('$do S-1 1');
        await waitFor(() => p1TurnCount === 2);
        await app.workSessionRunner.waitForSessions(['S-1']);

        // S-1 Session Window shows the chosen disposition
        expect(feedText(ctrl)).toContain('已选择处置 [1] 按方案 1 立即修复并跑测试 → S-1: 线上告警');

        await ctrl.handleSubmit('$do S-2 cancel');
        expect(app.workSessions.getWorkSession('S-2').status).toBe('cancelled');
        // S-1's feed must NOT be polluted by S-2's cancel notice; statusLine shows transient feedback instead
        expect(feedText(ctrl)).not.toContain('Cancelled S-2: 清理分支');
        expect(stripAnsi(ctrl.statusLine.render(140).join('\n'))).toContain('Cancelled S-2: 清理分支');

        // Return to Main Session via Ctrl+X -> MUST show BOTH S-1's quick-reply disposition AND S-2's cancel disposition!
        term.sendInput('\x18');
        const mainAfterReturn = feedText(ctrl);
        expect(mainAfterReturn).toContain('已选择处置 [1] 按方案 1 立即修复并跑测试 → S-1: 线上告警');
        expect(mainAfterReturn).toContain('按方案 1 立即修复并跑测试');
        expect(mainAfterReturn).toContain('Cancelled S-2: 清理分支');

        // Also check S-2's Session Window -> MUST show S-2's cancel disposition!
        await ctrl.handleSubmit('$session use S-2');
        expect(feedText(ctrl)).toContain('Cancelled S-2: 清理分支');
        term.sendInput('\x18');

        // Case B: While Main Session is BUSY, `$do S-1 1` still prints the chosen disposition & prompt in Main Session!
        await waitFor(() => app.handoffs.listPending('default').some((h) => h.sessionCode === 'S-1'));
        const busyPromise = ctrl.handleSubmit('$orc HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());

        await ctrl.handleSubmit('$do S-1 1');
        await waitFor(() => p1TurnCount === 3);
        const busyMainPlain = feedText(ctrl);
        expect(busyMainPlain).toContain('已选择处置 [1] 按方案 1 立即修复并跑测试 → S-1: 线上告警');
        expect(busyMainPlain).toContain('回复内容：选 1：按方案 1 立即修复并跑测试');

        busyGate.resolve('main done');
        await busyPromise;
        await app.workSessionRunner.waitForSessions(['S-1']);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('does NOT leak S-2/S-3 disposition notices into unrelated active S-1 feed and shows transient status feedback instead', async () => {
    const dir = await makeTempDir('orc-s203-no-leak-');
    let s3Turns = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        if (req.input.includes('等待方案确认')) {
          return {
            text: JSON.stringify({
              headline: '方案已就绪',
              conclusion: '已完成初步方案。',
              outputs: [],
              nextStep: '请选择是否继续。',
              quickActions: [
                {
                  id: '1',
                  label: '确认按方案 1 继续执行',
                  kind: 'reply',
                  prompt: '确认按方案 1 继续执行',
                  recommended: true,
                },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            headline: '处理完成',
            conclusion: '执行完毕。',
            outputs: [],
            nextStep: '可标记已读或验收。',
          }),
        };
      }
      if (req.input.includes('推进主线')) {
        return { text: 'S-1 主线工作进展正常。' };
      }
      if (req.input.includes('恢复入口')) {
        return { text: 'S-2 已恢复 roles 与 preset 入口。' };
      }
      if (req.input.includes('等待方案确认') || req.input.includes('确认按方案 1 继续执行')) {
        s3Turns += 1;
        return {
          text:
            s3Turns === 1
              ? [
                  '## 等待方案确认',
                  '',
                  '```orc-quick-actions',
                  JSON.stringify([
                    {
                      label: '确认按方案 1 继续执行',
                      prompt: '确认按方案 1 继续执行',
                      recommended: true,
                    },
                    { label: '暂缓处理', prompt: '暂缓处理' },
                  ]),
                  '```',
                ].join('\n')
              : 'S-3 已按方案 1 执行完成。',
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
        await ctrl.handleSubmit('$main style orchestrator');

        // Dispatch S-1 (active viewer), S-2 (to dismiss), S-3 (to quick-reply + complete)
        await ctrl.handleSubmit('$ship 推进主线任务 :: 推进主线');
        await ctrl.handleSubmit('$ship 恢复 orc roles 和 preset 入口 :: 恢复入口');
        await ctrl.handleSubmit('$ship 核对发版清单 :: 等待方案确认');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2', 'S-3']);
        await waitFor(() => ctrl.getPendingHandoffCount() === 3);

        // Enter S-1 (unrelated active WorkSession)
        await ctrl.handleSubmit('$session use S-1');
        expect(feedText(ctrl)).toContain('S-1 主线工作进展正常。');

        // 1. Open Ctrl+N Inbox and dismiss (mark as read) S-2 while viewing S-1
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const overlay = ctrl.getInboxOverlay()!;
        while (overlay.getSelectedHandoff()?.sessionCode !== 'S-2') {
          term.sendInput('\x1b[1;5B');
        }
        if (overlay.getFocusArea() !== 'actions') {
          term.sendInput('\x1b[Z');
        }
        term.sendInput('m');
        term.sendInput('\r');
        expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('dismiss_one');
        term.sendInput('\r');
        expect(app.handoffs.listPending('default').some((h) => h.sessionCode === 'S-2')).toBe(false);
        if (ctrl.isInboxOverlayOpen()) {
          term.sendInput('\x0e');
        }

        // S-1's feed MUST NOT contain S-2's dismiss notice
        const s1AfterDismiss = feedText(ctrl);
        expect(s1AfterDismiss).not.toContain('Marked S-2 handoff as read');
        expect(s1AfterDismiss).not.toContain('恢复 orc roles 和 preset 入口');
        // Lightweight transient status feedback MUST appear in statusLine (both wide and narrower terminals)
        expect(stripAnsi(ctrl.statusLine.render(140).join('\n'))).toContain(
          'Marked S-2 handoff as read',
        );
        expect(stripAnsi(ctrl.statusLine.render(90).join('\n'))).toContain(
          'Marked S-2 handoff as read',
        );

        // 2. While STILL viewing S-1, send quick-reply disposition to S-3 via `$do S-3 1`
        await ctrl.handleSubmit('$do S-3 1');
        await waitFor(() => s3Turns === 2);
        await app.workSessionRunner.waitForSessions(['S-3']);

        const s1AfterQuickReply = feedText(ctrl);
        expect(s1AfterQuickReply).not.toContain('已选择处置 [1] 确认按方案 1 继续执行 → S-3');
        expect(s1AfterQuickReply).not.toContain('核对发版清单');
        expect(stripAnsi(ctrl.statusLine.render(140).join('\n'))).toContain('S-3');

        // 3. While STILL viewing S-1, complete S-3 via `$do S-3 done`
        await waitFor(() => app.handoffs.listPending('default').some((h) => h.sessionCode === 'S-3'));
        await ctrl.handleSubmit('$do S-3 done');
        expect(app.workSessions.getWorkSession('S-3').status).toBe('done');

        const s1AfterComplete = feedText(ctrl);
        expect(s1AfterComplete).not.toContain('Completed work session S-3');
        expect(stripAnsi(ctrl.statusLine.render(140).join('\n'))).toContain(
          'Completed work session S-3',
        );

        // 4. Verify Main Session DOES receive all cross-session disposition notices
        term.sendInput('\x18');
        const mainPlain = feedText(ctrl);
        expect(mainPlain).toContain('Marked S-2 handoff as read: 恢复 orc roles 和 preset 入口');
        expect(mainPlain).toContain('已选择处置 [1] 确认按方案 1 继续执行 → S-3: 核对发版清单');
        expect(mainPlain).toContain('Completed work session S-3: 核对发版清单');

        // 5. Verify S-2's Session Window DOES receive its dismiss notice
        await ctrl.handleSubmit('$session use S-2');
        const s2Plain = feedText(ctrl);
        expect(s2Plain).toContain('Marked S-2 handoff as read: 恢复 orc roles 和 preset 入口');

        // 6. Verify S-3's Session Window DOES receive its quick-reply and complete notices
        await ctrl.handleSubmit('$session use S-3');
        const s3Plain = feedText(ctrl);
        expect(s3Plain).toContain('已选择处置 [1] 确认按方案 1 继续执行 → S-3: 核对发版清单');
        expect(s3Plain).toContain('Completed work session S-3: 核对发版清单');

        // 7. Re-enter S-1 and verify S-1's feed remains completely clean of S-2/S-3 notices
        await ctrl.handleSubmit('$session use S-1');
        const s1Reentered = feedText(ctrl);
        expect(s1Reentered).toContain('S-1 主线工作进展正常。');
        expect(s1Reentered).not.toContain('Marked S-2 handoff as read');
        expect(s1Reentered).not.toContain('已选择处置 [1] 确认按方案 1 继续执行 → S-3');
        expect(s1Reentered).not.toContain('Completed work session S-3');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('formats inbox feedback target prefix with session code and clipped title', () => {
    expect(formatInboxTargetFeedbackPrefix('S-28', '拆解 adx-server')).toBe('S-28 拆解 adx-server');
    expect(formatInboxTargetFeedbackPrefix('S-28', '')).toBe('S-28');
    expect(formatInboxTargetFeedbackPrefix('S-28', undefined)).toBe('S-28');
    const clipped = formatInboxTargetFeedbackPrefix(
      'S-28',
      '重构 adx-server bidding pipeline 并在 staging 回归验证全链路指标',
      24,
    );
    expect(clipped.startsWith('S-28 ')).toBe(true);
    expect(clipped.endsWith('…')).toBe(true);
    expect(clipped).not.toContain('\x1b');
  });
});
