import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ApprovalCardComponent, type ApprovalOutcome } from '../src/cli/tui/components/approval-card.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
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
  readonly writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 128, rows = 36) {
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

const VALID_PLAN_MD = [
  '## 问题分析',
  '当前接口缺少限流，突发流量会打满后端连接池。',
  '',
  '## 实施步骤',
  '1. 实现令牌桶限流中间件',
  '2. 补充单元测试与压力验证',
  '',
  '## 风险与应对',
  '避免误杀健康检查接口，增加白名单开关。',
  '',
  '## 验收标准',
  '单测全绿且超限返回 429 与 Retry-After。',
].join('\n');

describe('Slice 2 & 3: Mission Deck TUI layout, overlays, shortcuts & dual-track workflow', () => {
  it('renders LaunchDeck, MissionStrip & ComposerDock within exact width bounds across 84 and 130 columns', async () => {
    const projectDir = await makeTempDir('orc-tui-width-');
    await fs.writeFile(path.join(projectDir, 'AGENTS.md'), '# Rules\nKeep it tight.\n');

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge: new FakeBridge() });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-test-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(130, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      await ctrl.refreshWorkspaceAndDiagnostics();

      for (const width of [84, 130]) {
        const lines = ctrl.tui.render(width);
        expect(lines.length).toBeGreaterThan(6);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
        const plain = stripAnsi(lines.join('\n'));
        expect(plain).toContain('orc');
        expect(plain).toContain('default');
        expect(plain).toContain('think:low');
        expect(plain).toContain('permission:ask');
        if (width >= 96) {
          expect(plain).toContain('MAIN');
          expect(plain).toContain('ACTIVE SESSIONS');
          expect(plain).toContain('RECENT & ENGINES');
        }
      }

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports Shift+Tab preset cycle, Ctrl+O expand toggle, local !/!! shell, @file attach, streaming tools, Main promote, Ctrl+P PlanViewer approval & $attach', async () => {
    const projectDir = await makeTempDir('orc-tui-flow-');
    await fs.writeFile(path.join(projectDir, 'note.txt'), 'token-bucket-spec-42');

    let lastInput = '';
    const bridge = new FakeBridge(async (req) => {
      lastInput = req.input;
      if (req.onEvent) {
        await req.onEvent({
          type: 'tool.started',
          runId: 'r1',
          sequence: 1,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc1',
          toolName: 'read_file',
          title: 'note.txt',
          input: { path: 'note.txt' },
        });
        await req.onEvent({
          type: 'tool.completed',
          runId: 'r1',
          sequence: 2,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc1',
          toolName: 'read_file',
          content: 'token-bucket-spec-42',
          isError: false,
        });
        await req.onEvent({
          type: 'plan.updated',
          runId: 'r1',
          sequence: 3,
          timestamp: new Date().toISOString(),
          entries: [{ content: 'Verify spec', status: 'completed' }],
        });
      }
      if (req.systemPrompt?.includes('Lead Solution Architect')) {
        return { text: VALID_PLAN_MD, thinking: 'Drafting 4-section plan carefully.' };
      }
      return {
        text: 'Analyzed **note.txt** successfully.',
        thinking: 'Checking workspace file reference.',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    try {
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
      app.agents.saveAgentPreset({
        id: 'deep',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
        reasoningEffort: 'high',
      });
      app.agents.saveAgentPreset({
        id: 'fast',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o-mini' },
        reasoningEffort: 'low',
      });

      const term = new MemoryTerminal(120, 36);
      const ctrl = new OrcTuiController(app, { cwd: projectDir, terminal: term });
      const runPromise = ctrl.run();

      // 1. Shift+Tab cycles saved agent+model+effort presets: none -> deep (high) in active domain
      term.sendInput('\x1b[Z');
      expect(app.domains.getActive().policy?.session?.mainBinding?.model).toBe('gpt-4o');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');

      // 2. Local shell !! injects output into next chat turn
      await ctrl.handleSubmit('!! printf "SHELL_PROBE_OK"');
      let rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('SHELL_PROBE_OK');
      expect(rendered).toContain('exit 0');

      // 3. Direct Main chat turn via $orc with @note.txt reference + injected shell output
      await ctrl.handleSubmit('$orc Inspect @note.txt please');
      expect(lastInput).toContain('token-bucket-spec-42');
      expect(lastInput).toContain('SHELL_PROBE_OK');

      rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('▸ Thinking');
      expect(rendered).not.toContain('read_file');
      expect(rendered).toContain('已完成 1 步操作');
      expect(rendered).toContain('Verify spec');

      // 4. Ctrl+O toggles expanded view for thinking & tool details
      term.sendInput('\x0f');
      expect(ctrl.feed.getExpandDetails()).toBe(true);
      rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('▾ Thinking');
      expect(rendered).toContain('read_file');
      expect(rendered).toContain('Checking workspace file reference.');

      // 5. Promote Main -> WorkSession, generate plan, open Ctrl+P PlanViewer and press 'a' to approve
      const mainSession = app.chat.listMainSessions('default')[0]!;
      const promoted = app.workSessions.promoteMainToWorkSession(mainSession.id, {
        title: 'Rate Limiter',
      });
      await ctrl.handleSubmit(`$session use ${promoted.code}`);
      await ctrl.handleSubmit('$plan');
      rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('Plan v1');

      // Open PlanViewer via Ctrl+P
      term.sendInput('\x10');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      // Approve plan inside viewer with 'a' -> approves immediately and auto-dispatches background continuation
      term.sendInput('a');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      const sessions = app.workSessions.listWorkSessions('default');
      expect(sessions[0]?.status).toBe('active');
      expect(app.workSessions.getActivePlan(sessions[0]!.code)?.status).toBe('approved');
      // Wait for auto-dispatched implementation turn to settle before continuing synchronous checks
      await new Promise((r) => setTimeout(r, 40));
      await app.workSessionRunner.waitForSessions([sessions[0]!.id]);

      // 6. Add executable session task & attach to T1 -> verify Mission Strip & task worker track
      app.sessionTasks.addExecutableTask(sessions[0]!.code, {
        key: 'T1',
        title: 'Implement middleware',
        objective: 'Write limiter',
      });
      await ctrl.handleSubmit('$attach T1');
      rendered = stripAnsi(ctrl.tui.render(120).join('\n'));
      expect(rendered).toContain('T1');
      expect(rendered).toContain('[attach]');

      await ctrl.handleSubmit('$done Middleware implemented');
      const tasks = app.sessionTasks.listTasks(sessions[0]!.code);
      expect(tasks[0]?.status).toBe('done');

      // 7. Removed global shortcuts (Ctrl+K / Ctrl+B / Ctrl+G / Ctrl+L) do not open overlays
      for (const seq of ['\x0b', '\x02', '\x07', '\x0c']) {
        term.sendInput(seq);
        expect(ctrl.tui.hasOverlay()).toBe(false);
      }

      // 8. $model opens Model Picker, Esc closes cleanly, and Enter (\r) submits normally without opening picker
      await ctrl.handleSubmit('$model');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\x1b');
      expect(ctrl.tui.hasOverlay()).toBe(false);

      for (const ch of '$clear') term.sendInput(ch);
      term.sendInput('\r');
      await new Promise((r) => setTimeout(r, 20));
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(ctrl.feed.getItems().length).toBe(0);

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }
  });

  it('handles interactive ApprovalCard single-key shortcuts Y / A / N / Esc', () => {
    const outcomes: ApprovalOutcome[] = [];
    const req = {
      requestId: 'req_1',
      toolName: 'write_file',
      title: 'src/index.ts',
      input: { path: 'src/index.ts', content: 'export const x = 1;' },
    };

    const c1 = new ApprovalCardComponent(req, 'edit', (o) => outcomes.push(o));
    const lines = c1.render(76);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(76);
    }
    expect(stripAnsi(lines.join('\n'))).toContain('Approval Required');
    c1.handleInput('y');

    const c2 = new ApprovalCardComponent(req, 'edit', (o) => outcomes.push(o));
    c2.handleInput('a');

    const c3 = new ApprovalCardComponent(req, 'edit', (o) => outcomes.push(o));
    c3.handleInput('\x1b');

    expect(outcomes).toEqual(['allow_once', 'allow_kind', 'deny']);
  });

  it('renders live ACP liveness note while streaming and clears it once completed', () => {
    const feed = new MessageFeedComponent();
    const item = feed.startAssistantMessage('acp:demo@model');
    item.text = 'Running build script...';
    item.livenessNote = 'Waiting on run_command (silent 2m0s · 3 child procs)';

    const streamingOut = stripAnsi(feed.render(100).join('\n'));
    expect(streamingOut).toContain('Waiting on run_command (silent 2m0s · 3 child procs)');
    expect(streamingOut).toContain('Esc to cancel');

    item.status = 'done';
    const doneOut = stripAnsi(feed.render(100).join('\n'));
    expect(doneOut).not.toContain('Waiting on run_command');
  });
});
