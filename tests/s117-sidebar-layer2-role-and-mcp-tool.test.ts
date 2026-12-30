import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  extractSidebarRoleFromToolCall,
  OrcTuiController,
} from '../src/cli/tui/app.js';
import type { TaskSidebarComponent } from '../src/cli/tui/components/task-sidebar.js';
import { parseBindingSpec } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

function makeTempDir(prefix = 'orc-s117-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  constructor(columns = 132, rows = 30) {
    this.columns = columns;
    this.rows = rows;
  }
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
  resolve!: (value: T) => void;
  reject!: (reason?: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-s117',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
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

describe('S-117: Layer 2 session role visibility and call_mcp_tool role extraction', () => {
  it('extracts active roles from direct, prefixed, and generic ACP MCP wrapper tools (call_mcp_tool)', () => {
    expect(extractSidebarRoleFromToolCall('orch_consult_role', { roleId: 'Oracle' })).toEqual({
      roleId: 'oracle',
      label: '@oracle',
    });
    expect(
      extractSidebarRoleFromToolCall('mcp__orc__orch_delegate_role', { roleId: 'fixer' }),
    ).toEqual({
      roleId: 'fixer',
      label: '@fixer',
    });
    expect(
      extractSidebarRoleFromToolCall('orc:orch_run_council', { preset: 'arch' }),
    ).toEqual({
      roleId: 'council',
      label: '@council:arch',
    });
    expect(
      extractSidebarRoleFromToolCall('orc/orch_run_review', { agentSpec: '@designer' }),
    ).toEqual({
      roleId: 'designer',
      label: '@designer',
    });

    // Antigravity call_mcp_tool with PascalCase fields
    expect(
      extractSidebarRoleFromToolCall('call_mcp_tool', {
        ServerName: 'orc',
        ToolName: 'orch_consult_role',
        Arguments: { roleId: 'oracle', question: 'check design' },
      }),
    ).toEqual({
      roleId: 'oracle',
      label: '@oracle',
    });

    // JSON-encoded Arguments string & lowercase wrapper variant
    expect(
      extractSidebarRoleFromToolCall('mcp_call', {
        serverName: 'orc',
        toolName: 'orch_run_council',
        arguments: JSON.stringify({ preset: 'security' }),
      }),
    ).toEqual({
      roleId: 'council',
      label: '@council:security',
    });

    // Default reviewer when agentSpec omitted inside use_mcp_tool
    expect(
      extractSidebarRoleFromToolCall('use_mcp_tool', {
        tool_name: 'orch_run_review',
        args: { mode: 'uncommitted' },
      }),
    ).toEqual({
      roleId: 'reviewer',
      label: '@reviewer',
    });

    // Ignores non-orc MCP servers and non-orchestration tools
    expect(
      extractSidebarRoleFromToolCall('call_mcp_tool', {
        ServerName: 'github',
        ToolName: 'orch_consult_role',
        Arguments: { roleId: 'oracle' },
      }),
    ).toBeUndefined();
    expect(
      extractSidebarRoleFromToolCall('call_mcp_tool', {
        ServerName: 'orc',
        ToolName: 'session_get',
        Arguments: { sessionRef: 'S-116' },
      }),
    ).toBeUndefined();
    expect(extractSidebarRoleFromToolCall('read_file', { Path: '/tmp/a.ts' })).toBeUndefined();
  });

  it('shows Layer 2 primary role (@sage / @orchestrator) for running WorkSessions and yields to Layer 3 sub-roles cleanly', async () => {
    const dir = makeTempDir('orc-s117-layer2-');
    const sageStarted = new Deferred<void>();
    const releaseSage = new Deferred<void>();
    const orchStarted = new Deferred<void>();
    const releaseOrch = new Deferred<void>();
    const consultStarted = new Deferred<void>();
    const releaseConsult = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('diagnose gate bug')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'fake_sage',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_read_1',
          toolName: 'read_file',
          input: { Path: '/tmp/a.ts' },
        });
        sageStarted.resolve();
        await releaseSage.promise;
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'fake_sage',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_read_1',
          toolName: 'read_file',
          content: 'ok',
        });
        return { text: 'fixed' };
      }
      if (req.input.includes('orchestrate migration')) {
        orchStarted.resolve();
        await releaseOrch.promise;
        return { text: 'done' };
      }
      if (req.input.includes('review architecture')) {
        consultStarted.resolve();
        await releaseConsult.promise;
        return { text: 'advice' };
      }
      return { text: 'ok' };
    });

    const orcHome = makeTempDir('orc-s117-home-');
    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      handoffDistillTimeoutMs: 50,
    });
    openApps.push(app);
    seedProvider(app);
    app.roles.setRoleBinding('oracle', parseBindingSpec('native:openai@gpt-4o'));
    app.domains.update('default', { defaultCwd: dir });

    const wsSage = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: '修复 Main 只读门禁',
      goal: '修复门禁误拦',
      preset: 'fix',
      style: 'sage',
      cwd: dir,
    });
    const wsOrch = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: '编排数据迁移',
      goal: '分批迁移表结构',
      style: 'orchestrator',
      cwd: dir,
    });

    const ctrl = new OrcTuiController(app, {
      domainSlug: 'default',
      cwd: dir,
      terminal: new MemoryTerminal(132, 30),
    });
    openControllers.push(ctrl);

    const renderSidebarPlain = (width = 48) => {
      const rendered = (ctrl as unknown as { taskSidebar: TaskSidebarComponent }).taskSidebar.render(
        width,
        24,
      );
      for (const line of rendered) {
        expect(visibleWidth(line), `width=${width}`).toBeLessThanOrEqual(width);
      }
      return rendered.map(stripAnsi).join('\n');
    };

    // Idle sessions show no active role rows
    ctrl.refreshUi();
    const idlePlain = renderSidebarPlain(48);
    expect(idlePlain).not.toContain('@sage');
    expect(idlePlain).not.toContain('@orchestrator');

    // Start both WorkSessions directly (Layer 2 runs with no delegations/tasks)
    const sageHandle = app.workSessionRunner.dispatchTurn({
      sessionRef: wsSage.code,
      input: 'diagnose gate bug',
      agentLabel: 'acp:antigravity@gemini-4-neon',
    });
    const orchHandle = app.workSessionRunner.dispatchTurn({
      sessionRef: wsOrch.code,
      input: 'orchestrate migration',
      agentLabel: 'native:openai@gpt-4o',
    });
    await Promise.all([sageStarted.promise, orchStarted.promise]);
    ctrl.refreshUi();

    // Both running sessions surface their Layer 2 primary role (+ active workflow step / model detail)
    const runningWide = renderSidebarPlain(60);
    expect(runningWide).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @sage · reproduce · antigravity@gemini-4-neon/u);
    expect(runningWide).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @orchestrator · openai@gpt-4o/u);

    // Standard 48-col and narrow 32-col sidebars keep both primary role labels visible without overflow
    const runningStd = renderSidebarPlain(48);
    expect(runningStd).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @sage · reproduce · antigravity@/u);
    expect(runningStd).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @orchestrator · openai@gpt-4o/u);
    const runningNarrow = renderSidebarPlain(32);
    expect(runningNarrow).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @sage/u);
    expect(runningNarrow).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @orchestrator/u);

    // When wsSage delegates to @oracle, sidebar switches wsSage's role row to @oracle (no duplicate @sage)
    const consultPromise = app.delegations.runSpecialist('oracle', 'review architecture', {
      domainSlug: 'default',
      cwd: dir,
      parentSessionId: wsSage.transcriptSessionId,
      workSessionId: wsSage.id,
      onStateChanged: () =>
        ctrl.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false }),
    });
    await consultStarted.promise;
    const withOracle = renderSidebarPlain(52);
    expect(withOracle).toContain('@oracle');
    expect(withOracle).not.toContain('@sage');
    expect(withOracle).toContain('@orchestrator');

    // Once @oracle completes while wsSage is still running, sidebar returns to @sage
    releaseConsult.resolve();
    await consultPromise;
    const afterOracle = renderSidebarPlain(52);
    expect(afterOracle).not.toContain('@oracle');
    expect(afterOracle).toContain('@sage');

    // Once both turns finish, Layer 2 role rows disappear cleanly
    releaseSage.resolve();
    releaseOrch.resolve();
    await Promise.all([sageHandle.promise, orchHandle.promise]);
    ctrl.refreshUi();
    const donePlain = renderSidebarPlain(52);
    expect(donePlain).not.toContain('@sage');
    expect(donePlain).not.toContain('@orchestrator');
  });

  it('surfaces in-flight call_mcp_tool role calls immediately on both WorkSession and Main sidebar rows', async () => {
    const dir = makeTempDir('orc-s117-mcp-');
    const wsToolStarted = new Deferred<void>();
    const releaseWs = new Deferred<void>();
    const mainToolStarted = new Deferred<void>();
    const releaseMain = new Deferred<void>();

    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('ws mcp consult')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'fake_ws_mcp',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_mcp_ws',
          toolName: 'call_mcp_tool',
          input: {
            ServerName: 'orc',
            ToolName: 'orch_consult_role',
            Arguments: { roleId: 'oracle', question: 'check' },
          },
        });
        wsToolStarted.resolve();
        await releaseWs.promise;
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'fake_ws_mcp',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_mcp_ws',
          toolName: 'call_mcp_tool',
          content: 'done',
        });
        return { text: 'ws done' };
      }
      if (req.input.includes('main mcp explore')) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'fake_main_mcp',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_mcp_main',
          toolName: 'call_mcp_tool',
          input: {
            ServerName: 'orc',
            ToolName: 'orch_consult_role',
            Arguments: { roleId: 'explorer', question: 'scan' },
          },
        });
        mainToolStarted.resolve();
        await releaseMain.promise;
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'fake_main_mcp',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_mcp_main',
          toolName: 'call_mcp_tool',
          content: 'done',
        });
        return { text: 'main done' };
      }
      return { text: 'ok' };
    });

    const orcHome = makeTempDir('orc-s117-mcp-home-');
    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
      handoffDistillTimeoutMs: 50,
    });
    openApps.push(app);
    seedProvider(app);
    app.domains.update('default', { defaultCwd: dir });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: '验证 call_mcp_tool 实时角色',
      goal: '验证 Antigravity MCP 封装识别',
      cwd: dir,
    });

    const ctrl = new OrcTuiController(app, {
      domainSlug: 'default',
      cwd: dir,
      terminal: new MemoryTerminal(132, 30),
    });
    openControllers.push(ctrl);

    const wsHandle = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.code,
      input: 'ws mcp consult',
      agentLabel: 'acp:antigravity@gemini-4-neon',
    });
    const mainHandle = app.mainRunner.dispatchTurn({
      domainSlug: 'default',
      cwd: dir,
      input: 'main mcp explore',
    });

    await Promise.all([wsToolStarted.promise, mainToolStarted.promise]);
    ctrl.refreshUi();

    const sidebarPlain = (
      ctrl as unknown as { taskSidebar: TaskSidebarComponent }
    ).taskSidebar
      .render(44, 24)
      .map(stripAnsi)
      .join('\n');

    expect(sidebarPlain).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @explorer/u);
    expect(sidebarPlain).toMatch(/└─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] @oracle/u);
    expect(sidebarPlain).not.toContain('@sage');

    releaseWs.resolve();
    releaseMain.resolve();
    await Promise.all([wsHandle.promise, mainHandle.promise]);
  });
});
