import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { formatDecisionStatusReport } from '../src/app/decision-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { ORC_DECISION_MARKER } from '../src/domain/types.js';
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

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

class MemoryTerminal implements Terminal {
  columns = 128;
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

function seedFastProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'fast-openai',
    name: 'FastOpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKey: 'test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('S-107 Wave 1A: lightweight smart planning on default Main dispatch & Decision performanceHint', () => {
  it('classifies clear fix / shape / epic / research cues via zero-latency deterministic fast-path without calling LLM', async () => {
    const dir = await makeTempDir('orc-s107-fastpath-');
    let llmCalls = 0;
    const bridge = new FakeBridge(async () => {
      llmCalls += 1;
      return { text: '{}' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedFastProvider(app);

      const fix = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '修复 login.ts 空指针报错并补单测',
        cwd: dir,
      });
      expect(fix.source).toBe('fast_path');
      expect(fix.result.preset).toBe('fix');
      expect(fix.result.complexity).toBe('medium');
      expect(fix.result.requireWorktree).toBe(true);

      const shape = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '给产品新增审批工作流功能，先梳理下交互',
        cwd: dir,
      });
      expect(shape.source).toBe('fast_path');
      expect(shape.result.preset).toBe('shape');
      expect(shape.result.complexity).toBe('medium');
      expect(shape.result.requireWorktree).toBe(true);

      const epic = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '跨模块重构任务调度引擎并拆分前后端性能优化',
        cwd: dir,
      });
      expect(epic.source).toBe('fast_path');
      expect(epic.result.preset).toBe('epic');
      expect(epic.result.complexity).toBe('complex');
      expect(epic.result.requireWorktree).toBe(true);

      const research = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '只读调研全仓 SQLite 查询索引情况，不要改代码',
        cwd: dir,
      });
      expect(research.source).toBe('fast_path');
      expect(research.result.preset).toBe('research');
      expect(research.result.complexity).toBe('simple');
      expect(research.result.requireWorktree).toBe(false);

      // Strict read-only guard MUST win over epic/shape keywords when user forbids editing
      const readonlyOverEpic = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '只读评估跨模块重构方案，不要改代码',
        cwd: dir,
      });
      expect(readonlyOverEpic.result.preset).toBe('research');
      expect(readonlyOverEpic.result.requireWorktree).toBe(false);

      const readonlyOverShape = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '只读分析新增审批流程的影响',
        cwd: dir,
      });
      expect(readonlyOverShape.result.preset).toBe('research');
      expect(readonlyOverShape.result.requireWorktree).toBe(false);

      expect(llmCalls).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('skips blocking LLM call when Decision inherits slow ACP and surfaces performanceHint when a fast native provider exists', async () => {
    const dir = await makeTempDir('orc-s107-acp-hint-');
    let llmCalls = 0;
    const bridge = new FakeBridge(async () => {
      llmCalls += 1;
      return { text: '{}' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.addProvider({
        id: 'fast-api',
        name: 'senv:api',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'deepseek-v4.1-flash',
        apiKey: 'test-key',
      });
      app.agents.upsertAcpAgent(
        {
          id: 'antigravity',
          name: 'Antigravity',
          command: 'agy',
          args: ['acp'],
          enabled: true,
          allowWrite: false,
        },
        true,
      );
      app.agents.setDefaultHarnessKind('acp');
      app.decisions.updateConfig({ mode: 'inherit', binding: null });

      const status = app.decisions.getEffectiveStatus('personal');
      expect(status.effectiveBinding?.harnessKind).toBe('acp');
      expect(status.performanceHint).toContain('$decision agent auto');
      expect(formatDecisionStatusReport(status)).toContain('Hint:');

      // Ambiguous mutation cue should NOT call slow ACP
      const res = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '把保存按钮文案改为提交并补测',
        cwd: dir,
      });
      expect(res.source).toBe('fallback');
      expect(res.fallbackReason).toBe('skip_slow_acp_launch_classify');
      expect(res.result.preset).toBeUndefined();
      expect(res.logId).toBeDefined();
      expect(
        app.decisions
          .listLogs({ scenario: 'main_route', limit: 5 })
          .some((l) => l.fallbackReason === 'skip_slow_acp_launch_classify'),
      ).toBe(true);
      expect(llmCalls).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('uses short-timeout native LLM classification for ambiguous mutation prompts when fast provider is active', async () => {
    const dir = await makeTempDir('orc-s107-fast-llm-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes('[orc:decision:default_work_session_launch]')) {
        return {
          text: JSON.stringify({
            preset: 'ship',
            complexity: 'simple',
            requireWorktree: true,
            confidence: 'high',
            rationale: '范围明确的轻量文案小改',
            signals: ['small_scoped_edit'],
          }),
        };
      }
      return { text: 'ok' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedFastProvider(app);
      app.decisions.updateConfig({ mode: 'auto', binding: null });

      const res = await app.decisions.classifyDefaultWorkSessionLaunch({
        userInput: '把保存按钮文案改为提交并补测',
        cwd: dir,
      });
      expect(res.source).toBe('decision_llm');
      expect(res.result.preset).toBe('ship');
      expect(res.result.complexity).toBe('simple');
      expect(res.result.requireWorktree).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('TUI default plain Main input automatically attaches preset, workflowSteps, and routeReason without calling decideMainRoute', async () => {
    const dir = await makeTempDir('orc-s107-tui-plan-');
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '{}' };
      }
      return { text: 'done' };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    const decideMainRouteSpy = vi.spyOn(app.decisions, 'decideMainRoute');
    const term = new MemoryTerminal();
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term, autoSummaryOnFinish: false });

    try {
      seedFastProvider(app);
      ctrl.tui.start();

      await ctrl.handleSubmit('修复用户登录接口 500 报错并补充回归测试');
      expect(decideMainRouteSpy).not.toHaveBeenCalled();

      const ws = app.workSessions.getWorkSession('S-1');
      expect(ws.policy.preset).toBe('fix');
      expect(ws.workflowSteps?.map((s) => s.id)).toEqual(['reproduce', 'diagnose', 'fix', 'verify']);
      expect(ws.routeReason).toContain('智能规划($fix)');
      const rendered = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(rendered).toContain('$fix');
      expect(rendered).toContain('智能规划($fix)');
    } finally {
      ctrl.stop();
      await app.close();
    }
  });
});
