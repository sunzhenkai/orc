import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { visibleWidth } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import {
  buildAcpTurnOutputModeDirective,
  buildOutputModeSystemPrompt,
  MINIMAL_COUNCIL_MASTER_PROMPT,
  MINIMAL_COUNCIL_SEAT_PROMPT,
  MINIMAL_OUTPUT_MODE_PROMPT,
  normalizeOutputMode,
  parseOutputMode,
  requireOutputMode,
  toggleOutputMode,
} from '../src/domain/output-mode.js';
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

describe('Output modes: standard vs minimal (domain, Chat/ACP, Roles/Council, TUI & CLI)', () => {
  it('parses canonical names and aliases, builds minimal prompts, and handles ACP turn directives', () => {
    expect(parseOutputMode('standard')).toBe('standard');
    expect(parseOutputMode('STD')).toBe('standard');
    expect(parseOutputMode('标准')).toBe('standard');
    expect(parseOutputMode('标准模式')).toBe('standard');
    expect(parseOutputMode('minimal')).toBe('minimal');
    expect(parseOutputMode('min')).toBe('minimal');
    expect(parseOutputMode('极简')).toBe('minimal');
    expect(parseOutputMode('极简模式')).toBe('minimal');
    expect(parseOutputMode('verbose')).toBeUndefined();
    expect(() => requireOutputMode('verbose')).toThrow(/Invalid output mode/u);

    expect(normalizeOutputMode(undefined)).toBe('standard');
    expect(normalizeOutputMode('invalid')).toBe('standard');
    expect(normalizeOutputMode('minimal')).toBe('minimal');
    expect(toggleOutputMode('standard')).toBe('minimal');
    expect(toggleOutputMode('minimal')).toBe('standard');

    expect(buildOutputModeSystemPrompt('standard')).toBeUndefined();
    expect(buildOutputModeSystemPrompt('standard', { context: 'council_seat' })).toBeUndefined();
    expect(buildOutputModeSystemPrompt('standard', { context: 'council_master' })).toBeUndefined();

    const minimalDefault = buildOutputModeSystemPrompt('minimal', { locale: 'zh-CN' });
    expect(minimalDefault).toBe(MINIMAL_OUTPUT_MODE_PROMPT);
    expect(minimalDefault).toContain('关键事实');
    expect(minimalDefault).toContain('结论与决策');
    expect(minimalDefault).toContain('问题');
    expect(minimalDefault).toContain('选择');
    const minimalEn = buildOutputModeSystemPrompt('minimal', { locale: 'en-US' });
    expect(minimalEn).toContain('Key Facts');
    expect(minimalEn).toContain('Conclusion & Decision');
    expect(minimalEn).toContain('Choices');
    expect(buildOutputModeSystemPrompt('minimal', { context: 'council_seat', locale: 'zh-CN' })).toBe(
      MINIMAL_COUNCIL_SEAT_PROMPT,
    );
    expect(buildOutputModeSystemPrompt('minimal', { context: 'council_master', locale: 'zh-CN' })).toBe(
      MINIMAL_COUNCIL_MASTER_PROMPT,
    );

    expect(buildAcpTurnOutputModeDirective('standard')).toBeUndefined();
    expect(buildAcpTurnOutputModeDirective('standard', 'standard')).toBeUndefined();
    expect(buildAcpTurnOutputModeDirective('minimal')).toContain('[Output Mode: Minimal');
    expect(buildAcpTurnOutputModeDirective('standard', 'minimal')).toContain(
      '[Output Mode: Standard',
    );
  });

  it('persists UiPreferences.outputMode across restarts and defaults legacy settings safely to standard', async () => {
    const dir = await makeTempDir('orc-output-prefs-');
    const dbPath = path.join(dir, 'orc.db');

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      // Simulate legacy DB row without outputMode
      app1.store.setSetting('ui_preferences', { reasoningEffort: 'high', permissionMode: 'ask' });
      expect(app1.getUiPreferences().outputMode).toBe('standard');

      app1.updateUiPreferences({ outputMode: 'minimal' });
      expect(app1.getEffectiveUiPreferences().outputMode).toBe('minimal');
    } finally {
      await app1.close();
    }

    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      expect(app2.getUiPreferences().outputMode).toBe('minimal');
    } finally {
      await app2.close();
    }
  });

  it('injects minimal prompt on native and enforces bidirectional mid-session switches on continuing ACP sessions without polluting history', async () => {
    const dir = await makeTempDir('orc-output-chat-acp-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath, homeDir: dir, bridge });

    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      app.agents.setDefaultHarnessKind('native');
      app.agents.upsertAcpAgent({
        id: 'opencode',
        name: 'OpenCode',
        command: 'opencode',
        args: ['acp'],
        enabled: true,
      });

      // 1. Native chat: standard -> minimal -> standard
      const nativeSession = app.chat.createMainSession({ domainSlug: 'default', cwd: dir });
      await app.chat.sendMessage({ sessionId: nativeSession.id, input: 'turn 1 native' });
      expect(bridge.calls[0]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');

      app.updateUiPreferences({ outputMode: 'minimal' });
      await app.chat.sendMessage({ sessionId: nativeSession.id, input: 'turn 2 native' });
      expect(bridge.calls[1]!.systemPrompt ?? '').toContain('Output Mode: Minimal');
      expect(bridge.calls[1]!.input).toBe('turn 2 native');

      app.updateUiPreferences({ outputMode: 'standard' });
      await app.chat.sendMessage({ sessionId: nativeSession.id, input: 'turn 3 native' });
      expect(bridge.calls[2]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');

      // 2. ACP continuing session: Turn 1 standard -> Turn 2 minimal -> Turn 3 back to standard -> Turn 4 standard
      const acpSession = app.chat.createMainSession({
        domainSlug: 'default',
        cwd: dir,
        binding: { harnessKind: 'acp', acpAgentId: 'opencode' },
      });

      await app.chat.sendMessage({
        sessionId: acpSession.id,
        input: 'acp turn 1 standard',
        outputMode: 'standard',
      });
      expect(bridge.calls[3]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');
      expect(bridge.calls[3]!.input).toBe('acp turn 1 standard');

      await app.chat.sendMessage({
        sessionId: acpSession.id,
        input: 'acp turn 2 minimal',
        outputMode: 'minimal',
      });
      expect(bridge.calls[4]!.systemPrompt ?? '').toContain('Output Mode: Minimal');
      expect(bridge.calls[4]!.input).toContain('[Output Mode: Minimal');
      expect(bridge.calls[4]!.input).toContain('acp turn 2 minimal');

      await app.chat.sendMessage({
        sessionId: acpSession.id,
        input: 'acp turn 3 revert',
        outputMode: 'standard',
      });
      expect(bridge.calls[5]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');
      expect(bridge.calls[5]!.input).toContain('[Output Mode: Standard');
      expect(bridge.calls[5]!.input).toContain('acp turn 3 revert');

      await app.chat.sendMessage({
        sessionId: acpSession.id,
        input: 'acp turn 4 normal',
        outputMode: 'standard',
      });
      expect(bridge.calls[6]!.input).toBe('acp turn 4 normal');

      // Persisted user messages in SQLite must stay clean (no injected directives)
      const persistedUserInputs = app.chat
        .listMessages(acpSession.id)
        .filter((m) => m.role === 'user')
        .map((m) => m.content);
      expect(persistedUserInputs).toEqual([
        'acp turn 1 standard',
        'acp turn 2 minimal',
        'acp turn 3 revert',
        'acp turn 4 normal',
      ]);
    } finally {
      await app.close();
    }
  });

  it('applies outputMode to specialist roles and Council while exempting machine-parsed $plan, $split, and runTask', async () => {
    const dir = await makeTempDir('orc-output-roles-plan-');
    const dbPath = path.join(dir, 'orc.db');
    const validPlanMd = [
      '## 问题分析',
      'Root cause analysis.',
      '',
      '## 实施步骤',
      '1. Implement feature.',
      '',
      '## 风险与应对',
      'Low risk.',
      '',
      '## 验收标准',
      'All tests pass.',
    ].join('\n');
    const validSplitJson = [
      '```json',
      JSON.stringify([
        {
          key: 'T1',
          title: 'First task',
          objective: 'Do the work',
          acceptance: 'Tests pass',
          dependsOn: [],
        },
      ]),
      '```',
    ].join('\n');

    const bridge = new FakeBridge(async (req) => {
      if ((req.systemPrompt ?? '').includes('STRICT OUTPUT REQUIREMENT')) {
        return { text: validPlanMd };
      }
      if (req.input.includes('Decompose session ')) {
        return { text: validSplitJson };
      }
      return { text: '## Summary\nDone\n## Artifacts\n- src/example.ts' };
    });

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      app.agents.setDefaultHarnessKind('native');
      app.roles.setCouncilSeat('alpha', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
      });
      app.roles.setCouncilSeat('beta', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
      });

      // Enable minimal mode globally
      app.updateUiPreferences({ outputMode: 'minimal' });

      // Specialist role honors minimal mode
      await app.delegations.runSpecialist('explorer', 'Find output mode entrypoints', {
        domainSlug: 'default',
        cwd: dir,
      });
      expect(bridge.calls.at(-1)!.systemPrompt ?? '').toContain('Output Mode: Minimal');

      // Council seats & master honor minimal mode
      const beforeCouncil = bridge.calls.length;
      await app.delegations.runCouncil('Compare SQLite vs Postgres', {
        domainSlug: 'default',
        cwd: dir,
      });
      const councilCalls = bridge.calls.slice(beforeCouncil);
      expect(councilCalls.length).toBe(3);
      expect(councilCalls[0]!.systemPrompt ?? '').toMatch(/席位输出|Council Seat/u);
      expect(councilCalls[1]!.systemPrompt ?? '').toMatch(/席位输出|Council Seat/u);
      expect(councilCalls[2]!.systemPrompt ?? '').toMatch(/主席综合|Council Synthesis/u);

      // Machine-parsed internal calls MUST stay exempt from minimal mode
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Test Plan & Split',
        goal: 'Verify internal prompts stay intact in minimal mode',
        cwd: dir,
      });

      const beforePlan = bridge.calls.length;
      await app.workSessions.generatePlan(ws.code);
      expect(bridge.calls[beforePlan]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');

      const beforeRevise = bridge.calls.length;
      await app.workSessions.revisePlan(ws.code, 'Tighten acceptance criteria');
      expect(bridge.calls[beforeRevise]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');

      app.workSessions.approvePlan(ws.code);
      const beforeSplit = bridge.calls.length;
      await app.sessionTasks.splitSessionWithAgent(ws.code);
      expect(bridge.calls[beforeSplit]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');

      const beforeRunTask = bridge.calls.length;
      await app.sessionTasks.runTask(ws.code, 'T1');
      expect(bridge.calls[beforeRunTask]!.systemPrompt ?? '').not.toContain('Output Mode: Minimal');

      // Interactive $attach takeover DOES honor minimal mode
      const beforeAttach = bridge.calls.length;
      await app.sessionTasks.chatWithTaskWorker(ws.code, 'T1', 'Give status');
      expect(bridge.calls[beforeAttach]!.systemPrompt ?? '').toContain('Output Mode: Minimal');

      // WorkSessions plugin propagates non-persisted explicit outputMode override to delegated roles
      app.updateUiPreferences({ outputMode: 'standard' });
      const mainSession = app.chat.createMainSession({ domainSlug: 'default', cwd: dir });
      await app.chat.sendMessage({
        sessionId: mainSession.id,
        input: 'Inspect via explorer',
        agentMode: 'main',
        outputMode: 'minimal',
      });
      const mainCall = bridge.calls.at(-1)!;
      expect(mainCall.systemPrompt ?? '').toContain('Output Mode: Minimal');
      const consultTool = mainCall.extraTools?.find((t) => t.name === 'orch_consult_role');
      expect(consultTool).toBeDefined();
      const beforeConsult = bridge.calls.length;
      const consultRes = await consultTool!.execute(
        { roleId: 'explorer', prompt: 'Check module boundaries' },
        { runId: 'r_consult', sessionId: mainSession.id, signal: new AbortController().signal },
      );
      expect(consultRes.isError).toBe(false);
      expect(bridge.calls[beforeConsult]!.systemPrompt ?? '').toContain('Output Mode: Minimal');
    } finally {
      await app.close();
    }
  });

  it('supports $output autocomplete, TUI switching, composer badge, persistence & orc-control live updates', async () => {
    const dir = await makeTempDir('orc-output-tui-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge();

    const provider = new OrcAutocompleteProvider({
      cwd: dir,
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: [],
      skills: [],
      domainSlugs: ['default'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: [],
    });
    const cmdSug = await provider.getSuggestions(['$out'], 0, 4, {
      signal: new AbortController().signal,
    });
    expect(cmdSug?.items.some((i) => i.value === 'output') ?? false).toBe(false);

    const settingOutSug = await provider.getSuggestions(['$setting out'], 0, 12, {
      signal: new AbortController().signal,
    });
    expect(settingOutSug?.items.some((i) => i.value === 'output ')).toBe(true);

    const settingArgSug = await provider.getSuggestions(['$setting output '], 0, 16, {
      signal: new AbortController().signal,
    });
    expect(settingArgSug?.items.map((i) => i.value)).toEqual(['output standard', 'output minimal']);

    const argSug = await provider.getSuggestions(['$output '], 0, 8, {
      signal: new AbortController().signal,
    });
    expect(argSug?.items.map((i) => i.value)).toEqual(['standard', 'minimal']);

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      app1.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      app1.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(128, 36);
      const ctrl = new OrcTuiController(app1, { cwd: dir, terminal: term });
      ctrl.tui.start();

      expect(ctrl.getOutputMode()).toBe('standard');
      expect(stripAnsi(ctrl.composer.render(128).join('\n'))).toContain('out:std');

      // Toggle without arg -> minimal
      await ctrl.handleSubmit('$output');
      expect(ctrl.getOutputMode()).toBe('minimal');
      expect(app1.getEffectiveUiPreferences().outputMode).toBe('minimal');
      expect(stripAnsi(ctrl.composer.render(128).join('\n'))).toContain('out:min');

      // Narrow viewport safety: composer lines stay within exact terminal width with output badge
      const narrowLines = ctrl.composer.render(80);
      for (const line of narrowLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(80);
      }

      // Send a direct Main chat turn via $orc in TUI -> minimal prompt injected & live orc-control reflects outputMode
      await ctrl.handleSubmit('$orc 总结当前方案');
      const lastCall = bridge.calls.at(-1)!;
      expect(lastCall.systemPrompt ?? '').toContain('Output Mode: Minimal');
      const getStateTool = lastCall.extraTools?.find((t) => t.name === 'orc_get_state');
      const execCmdTool = lastCall.extraTools?.find((t) => t.name === 'orc_exec_command');
      expect(getStateTool).toBeDefined();
      expect(execCmdTool).toBeDefined();
      const stateRes = await getStateTool!.execute({}, { signal: new AbortController().signal });
      expect(JSON.parse(stateRes.content).outputMode).toBe('minimal');

      // Agent live control via orc_exec_command can switch outputMode immediately
      const switchRes = await execCmdTool!.execute(
        { command: '$output standard' },
        { signal: new AbortController().signal },
      );
      expect(switchRes.isError).toBe(false);
      expect(ctrl.getOutputMode()).toBe('standard');
      await execCmdTool!.execute(
        { command: '$output minimal' },
        { signal: new AbortController().signal },
      );
      expect(ctrl.getOutputMode()).toBe('minimal');

      // Invalid arg leaves mode unchanged
      await ctrl.handleSubmit('$output bogus');
      expect(ctrl.getOutputMode()).toBe('minimal');

      // Chinese alias switches back to standard
      await ctrl.handleSubmit('$output 标准');
      expect(ctrl.getOutputMode()).toBe('standard');
      expect(app1.getUiPreferences().outputMode).toBe('standard');
      expect(stripAnsi(ctrl.composer.render(128).join('\n'))).toContain('out:std');

      // Switch to minimal before stopping to verify persistence on next launch
      await ctrl.handleSubmit('$output 极简');
      expect(ctrl.getOutputMode()).toBe('minimal');
      ctrl.stop();
    } finally {
      await app1.close();
    }

    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      const term2 = new MemoryTerminal(128, 36);
      const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
      expect(ctrl2.getOutputMode()).toBe('minimal');
      expect(stripAnsi(ctrl2.composer.render(128).join('\n'))).toContain('out:min');
      ctrl2.stop();
    } finally {
      await app2.close();
    }
  });

  it('forwards CLI --output-mode for chat, role run, and council without overwriting persisted preferences', async () => {
    const dir = await makeTempDir('orc-output-cli-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge();

    const seedApp = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedApp.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      seedApp.agents.setDefaultHarnessKind('native');
      seedApp.roles.setCouncilSeat('alpha', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
      });
    } finally {
      await seedApp.close();
    }

    const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge }));
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await cli.parseAsync(['chat', '--output-mode', 'minimal', '--json', 'one-shot question'], {
        from: 'user',
      });
      expect(bridge.calls.at(-1)!.systemPrompt ?? '').toContain('Output Mode: Minimal');

      await cli.parseAsync(
        ['role', 'run', 'explorer', '--output-mode', 'minimal', '--json', 'locate config'],
        { from: 'user' },
      );
      expect(bridge.calls.at(-1)!.systemPrompt ?? '').toContain('Output Mode: Minimal');

      const beforeCouncil = bridge.calls.length;
      await cli.parseAsync(
        ['council', '--output-mode', 'minimal', '--json', 'pick architecture'],
        { from: 'user' },
      );
      const councilCalls = bridge.calls.slice(beforeCouncil);
      expect(councilCalls.length).toBe(2);
      expect(councilCalls[0]!.systemPrompt ?? '').toMatch(/席位输出|Council Seat/u);
      expect(councilCalls[1]!.systemPrompt ?? '').toMatch(/主席综合|Council Synthesis/u);

      await expect(
        cli.parseAsync(['chat', '--output-mode', 'bogus', '--json', 'bad'], { from: 'user' }),
      ).rejects.toThrow(/Invalid output mode/u);
    } finally {
      process.stdout.write = origWrite;
    }

    // Persisted preference must remain untouched ('standard') after one-shot CLI overrides
    const checkApp = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      expect(checkApp.getUiPreferences().outputMode).toBe('standard');
    } finally {
      await checkApp.close();
    }
  });
});
