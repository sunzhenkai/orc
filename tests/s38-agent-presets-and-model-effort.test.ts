import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission, OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { formatBinding, type AgentBinding } from '../src/domain/types.js';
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

  constructor(columns = 132, rows = 36) {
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

async function renderFrameWithOverlays(ctrl: OrcTuiController): Promise<string> {
  ctrl.tui.requestRender(true);
  await new Promise((r) => setTimeout(r, 0));
  const internal = ctrl.tui as unknown as { previousLines: string[] };
  return stripAnsi(internal.previousLines.join('\n'));
}

function seedProvidersAndAcp(app: ReturnType<typeof createOrcApp>) {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    apiKey: 'unit-test-key',
  });
  app.agents.addProvider({
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.example/v1',
    defaultModel: 'claude-sonnet-4',
    models: ['claude-sonnet-4', 'claude-opus-4'],
    apiKey: 'unit-test-key',
  });
  app.agents.updateHarnixSettings({
    defaultKind: 'native',
    native: { providerInstanceId: 'openai', model: 'gpt-5' },
    acp: {
      defaultAgentId: 'codex',
      defaults: { readonlyOnly: false },
      agents: {
        codex: {
          id: 'codex',
          name: 'Codex',
          command: 'codex-acp',
          args: [],
          enabled: true,
          envPassthrough: [],
          initTimeoutMs: 5000,
          idleTimeoutMs: 5000,
          permission: { allowRead: true, allowWrite: true, allowExecute: true, readonlyOnly: false },
        },
        opencode: {
          id: 'opencode',
          name: 'OpenCode',
          command: 'opencode',
          args: ['acp'],
          enabled: true,
          envPassthrough: [],
          initTimeoutMs: 5000,
          idleTimeoutMs: 5000,
          permission: { allowRead: true, allowWrite: true, allowExecute: true, readonlyOnly: false },
        },
      },
    },
  });
  app.agents.useProvider('openai');
}

describe('Slice 38: Agent+Model+Effort Presets, Shift+Tab Quick Switch, Chained Model->Effort & Agent/Role Preset Selection', () => {
  it('persists presets across restarts, strips permissionMode, rejects invalid/reserved inputs, tolerates corrupt storage, and formats binding effort', async () => {
    const dir = await makeTempDir('orc-presets-persist-');
    const dbPath = path.join(dir, 'orc.db');

    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      seedProvidersAndAcp(app1);

      const saved1 = app1.agents.saveAgentPreset({
        id: 'Fast',
        label: 'Quick Draft',
        binding: {
          harnessKind: 'native',
          providerId: 'openai',
          model: 'gpt-5-mini',
          permissionMode: 'auto', // MUST be stripped
        },
        reasoningEffort: 'low',
        description: 'Low-latency coding',
      });
      expect(saved1.id).toBe('fast');
      expect(saved1.binding.permissionMode).toBeUndefined();

      app1.agents.saveAgentPreset({
        id: 'codex-deep',
        binding: { harnessKind: 'acp', acpAgentId: 'codex', model: 'o3' },
        reasoningEffort: 'high',
      });
      app1.agents.saveAgentPreset({
        id: 'claude-med',
        binding: { harnessKind: 'pi', providerId: 'anthropic', model: 'claude-sonnet-4' },
        reasoningEffort: 'medium',
      });

      // Reorder: move claude-med to position 1
      app1.agents.moveAgentPreset('claude-med', 1);
      expect(app1.agents.listAgentPresets().map((p) => p.id)).toEqual([
        'claude-med',
        'fast',
        'codex-deep',
      ]);

      // Activate globally & validate error paths
      app1.agents.activateAgentPreset('codex-deep', { global: true });
      expect(app1.agents.getActiveAgentPresetId()).toBe('codex-deep');

      expect(() =>
        app1.agents.saveAgentPreset({
          id: 'inherit',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
          reasoningEffort: 'low',
        }),
      ).toThrow(/reserved/i);
      expect(() =>
        app1.agents.saveAgentPreset({
          id: 'bad:colon',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
          reasoningEffort: 'low',
        }),
      ).toThrow(/Invalid preset id/i);
      expect(() =>
        app1.agents.saveAgentPreset({
          id: 'bad-effort',
          binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-5' },
          reasoningEffort: 'ultra' as never,
        }),
      ).toThrow(/Invalid reasoning effort/i);

      // formatBinding shows effort only when explicitly present
      const withoutEffort: AgentBinding = { harnessKind: 'acp', acpAgentId: 'codex', model: 'o3' };
      const withEffort: AgentBinding = { ...withoutEffort, reasoningEffort: 'high' };
      expect(formatBinding(withoutEffort)).toBe('acp:codex@o3');
      expect(formatBinding(withEffort)).toBe('acp:codex@o3 · think:high');
    } finally {
      await app1.close();
    }

    // Reopen DB and confirm full persistence + corrupt-entry resilience
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      expect(app2.agents.listAgentPresets().map((p) => p.id)).toEqual([
        'claude-med',
        'fast',
        'codex-deep',
      ]);
      expect(app2.agents.getActiveAgentPresetId()).toBe('codex-deep');

      // Remove active preset clears activePresetId
      const removed = app2.agents.removeAgentPreset('codex-deep');
      expect(removed.removed).toBe(true);
      expect(app2.agents.getActiveAgentPresetId()).toBeUndefined();

      // Malformed settings value is sanitized gracefully
      app2.store.setSetting('agent_presets', {
        activePresetId: 'dangling-id',
        presets: [
          null,
          { id: 'native', binding: { harnessKind: 'native', providerId: 'openai' }, reasoningEffort: 'low' },
          { id: 'ok-one', binding: { harnessKind: 'acp', acpAgentId: 'codex', model: 'o3', permissionMode: 'auto' }, reasoningEffort: 'high' },
          { id: 'ok-one', binding: { harnessKind: 'acp', acpAgentId: 'opencode' }, reasoningEffort: 'low' }, // duplicate
        ],
      });
      const cleaned = app2.agents.getAgentPresetsConfig();
      expect(cleaned.activePresetId).toBeUndefined();
      expect(cleaned.presets).toHaveLength(1);
      expect(cleaned.presets[0]?.id).toBe('ok-one');
      expect(cleaned.presets[0]?.binding.permissionMode).toBeUndefined();
    } finally {
      await app2.close();
    }
  });

  it('replaces main dialog Shift+Tab with preset cycling (empty/single/multi/skip-invalid/preserve-perm/restart) while keeping $think and Task Inbox Shift+Tab intact', async () => {
    const dir = await makeTempDir('orc-shift-tab-presets-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge(async (req) => ({
      text: `ACK ${req.binding.harnessKind}:${req.binding.providerId ?? req.binding.acpAgentId}@${req.binding.model ?? 'default'} effort=${req.reasoningEffort ?? 'none'} perm=${req.binding.permissionMode ?? 'none'}`,
    }));

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      app.updateUiPreferences({
        defaultSessionStyle: 'sage',
        mainReasoningEffort: 'inherit',
        permissionMode: 'readonly',
        reasoningEffort: 'medium',
      });

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      const runPromise = ctrl.run();

      // 1. Empty presets: Shift+Tab does not crash and shows helpful save/add hint
      term.sendInput('\x1b[Z');
      let rendered = stripAnsi(ctrl.tui.render(132).join('\n'));
      expect(rendered).toContain('No agent+model+effort presets configured yet');
      expect(rendered).toContain('Shift+Tab preset');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('medium');

      // 2. Save current config via $preset save -> single preset (activates in active domain)
      await ctrl.handleSubmit('$preset save primary');
      expect(app.agents.listAgentPresets().map((p) => p.id)).toEqual(['primary']);
      expect(app.domains.getActive().policy?.session?.mainBinding).toBeDefined();

      // Single preset already active -> pressing Shift+Tab gives clear single-preset guidance
      term.sendInput('\x1b[Z');
      rendered = stripAnsi(ctrl.tui.render(132).join('\n'));
      expect(rendered).toContain("Preset 'primary' is the only configured preset");

      // 3. Add two more presets: anthropic (pi, low) and acp:codex@o3 (high)
      await ctrl.handleSubmit('$preset add claude-fast pi:anthropic@claude-sonnet-4 --effort low');
      await ctrl.handleSubmit('$preset add codex-deep acp:codex@o3 --effort high');

      // Cycle: primary -> claude-fast -> codex-deep -> primary
      term.sendInput('\x1b[Z');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('low');
      expect(app.getEffectiveUiPreferences().permissionMode).toBe('readonly'); // permission untouched!
      rendered = stripAnsi(ctrl.tui.render(132).join('\n'));
      expect(rendered).toContain('★claude-fast');
      expect(rendered).toContain('pi:anthropic@claude-sonnet-4');
      expect(rendered).toContain('think:low');

      term.sendInput('\x1b[Z');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');
      rendered = stripAnsi(ctrl.tui.render(132).join('\n'));
      expect(rendered).toContain('★codex-deep');
      expect(rendered).toContain('acp:codex@o3');
      expect(rendered).toContain('think:high');

      // Send a direct Main turn via $orc -> verify bridge gets exact ACP model, effort, and preserved readonly permission
      await ctrl.handleSubmit('$orc ping codex preset');
      const lastCall = bridge.calls[bridge.calls.length - 1]!;
      expect(lastCall.binding.harnessKind).toBe('acp');
      expect(lastCall.binding.acpAgentId).toBe('codex');
      expect(lastCall.binding.model).toBe('o3');
      expect(lastCall.reasoningEffort).toBe('high');
      expect(lastCall.binding.permissionMode).toBe('readonly');

      // 4. Disable anthropic provider -> Shift+Tab from primary skips claude-fast cleanly with warn & lands on codex-deep
      term.sendInput('\x1b[Z'); // codex-deep -> primary
      expect(stripAnsi(ctrl.tui.render(132).join('\n'))).toContain('★primary');
      app.agents.setProviderEnabled('anthropic', false);
      term.sendInput('\x1b[Z'); // skips claude-fast -> codex-deep
      rendered = stripAnsi(ctrl.tui.render(132).join('\n'));
      expect(rendered).toContain('★codex-deep');
      expect(rendered).toContain('skipped unavailable');
      expect(rendered).toContain('claude-fast');
      app.agents.setProviderEnabled('anthropic', true);

      // 5. $think still adjusts effort standalone and clears preset badge when mismatched
      await ctrl.handleSubmit('$think low');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('low');
      rendered = stripAnsi(ctrl.tui.render(132).join('\n'));
      expect(rendered).toContain('think:low');
      expect(rendered).not.toContain('★codex-deep');

      // Switch back to codex-deep and verify Session Inbox Shift+Tab does NOT cycle presets
      await ctrl.handleSubmit('$preset use codex-deep');
      expect(stripAnsi(ctrl.tui.render(132).join('\n'))).toContain('★codex-deep');
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Inbox Isolation Check',
        goal: 'Verify Shift+Tab inside Inbox stays focus toggle',
        cwd: dir,
      });
      app.store.createSessionHandoff({
        domainId: app.domains.getActive().id,
        workSessionId: ws.id,
        workSessionStatus: 'done',
        outcome: 'done',
        headline: 'Done cleanly',
        summaryMarkdown: 'Finished.',
        artifacts: [],
        summarySource: 'heuristic',
        durationMs: 100,
      });
      term.sendInput('\x0e'); // Ctrl+N opens Task Inbox
      expect(ctrl.isInboxOverlayOpen()).toBe(true);
      term.sendInput('\x1b[Z'); // Shift+Tab inside Task Inbox toggles focus, NOT preset
      expect(stripAnsi(ctrl.tui.render(132).join('\n'))).toContain('★codex-deep');
      term.sendInput('\x1b'); // Esc closes Inbox

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }

    // 6. Restarting TUI restores activePresetId, ACP model override, and reasoningEffort
    const appRestart = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      const term2 = new MemoryTerminal(132, 36);
      const ctrl2 = new OrcTuiController(appRestart, { cwd: dir, terminal: term2 });
      const rendered2 = stripAnsi(ctrl2.tui.render(132).join('\n'));
      expect(rendered2).toContain('★codex-deep');
      expect(rendered2).toContain('acp:codex@o3');
      expect(rendered2).toContain('think:high');
      ctrl2.stop();
    } finally {
      await appRestart.close();
    }
  });

  it('chains Model Picker ($model) directly into Effort Picker for native/pi, ACP, and subtasks, keeping model on Esc', async () => {
    const dir = await makeTempDir('orc-model-effort-chain-');
    const bridge = new FakeBridge(async (req) => ({
      text: `OK ${req.binding.model ?? 'default'} ${req.reasoningEffort ?? 'none'}`,
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      // Seed ACP cached models for codex so $model opens immediately without subprocess
      app.agents.recordLiveAcpModels('codex', {
        currentModelId: 'gpt-5-codex',
        availableModels: [
          { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
          { id: 'o3', name: 'o3 Deep' },
        ],
        source: 'config_option',
      });
      app.updateUiPreferences({
        defaultSessionStyle: 'sage',
        mainReasoningEffort: 'inherit',
        reasoningEffort: 'medium',
      });

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      const runPromise = ctrl.run();

      // 1. Native/pi $model: Ctrl+L is removed; $model picks gpt-5-mini -> Effort Picker opens pre-highlighting 'medium' -> down to 'high' -> Enter
      term.sendInput('\x0c'); // Ctrl+L
      expect(ctrl.tui.hasOverlay()).toBe(false);
      await ctrl.handleSubmit('$model');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      let rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Model');
      expect(rendered).toContain('Step 1/2');

      term.sendInput('\x1b[B'); // down to gpt-5-mini
      term.sendInput('\r'); // select model -> MUST immediately open Effort Picker!
      expect(ctrl.tui.hasOverlay()).toBe(true);
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort (openai@gpt-5-mini)');
      expect(rendered).toContain('Step 2/2');
      expect(rendered).toContain('medium');

      // Current effort is 'medium' (pre-selected); pressing down once moves to 'high'
      term.sendInput('\x1b[B');
      term.sendInput('\r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');

      await ctrl.handleSubmit('$orc check native model+effort');
      expect(bridge.calls[0]?.binding.model).toBe('gpt-5-mini');
      expect(bridge.calls[0]?.reasoningEffort).toBe('high');

      // 2. Native/pi Esc on Effort Picker: select gpt-5 -> press Esc -> model updates to gpt-5, effort stays 'high'
      await ctrl.handleSubmit('$model');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\r'); // first item: gpt-5
      expect(ctrl.tui.hasOverlay()).toBe(true); // Effort Picker opened
      term.sendInput('\x1b'); // Esc keeps existing effort ('high')
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');

      await ctrl.handleSubmit('$orc check kept effort');
      expect(bridge.calls[1]?.binding.model).toBe('gpt-5');
      expect(bridge.calls[1]?.reasoningEffort).toBe('high');

      // 3. ACP $model: switch to acp:codex, open $model, pick o3 -> Effort Picker opens -> pick 'low'
      await ctrl.handleSubmit('$agent acp:codex --global');
      await ctrl.handleSubmit('$model');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Model (acp:codex)');
      term.sendInput('o3'); // fuzzy filter to o3
      term.sendInput('\r'); // select o3 -> Effort Picker opens
      expect(ctrl.tui.hasOverlay()).toBe(true);
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Select Effort (acp:codex@o3)');
      // Current effort is 'high' (index 3); press up twice -> medium -> low
      term.sendInput('\x1b[A');
      term.sendInput('\x1b[A');
      term.sendInput('\r');
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('low');

      await ctrl.handleSubmit('$orc check acp model+effort');
      const acpCall = bridge.calls[2]!;
      expect(acpCall.binding.harnessKind).toBe('acp');
      expect(acpCall.binding.acpAgentId).toBe('codex');
      expect(acpCall.binding.model).toBe('o3');
      expect(acpCall.reasoningEffort).toBe('low');

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }
  });

  it('pins presets at top of Agent Picker ($agent) and Role/Council Picker ($role), propagates effort on execution, and supports autocomplete, busy mode, CLI & REPL', async () => {
    const dir = await makeTempDir('orc-agent-role-presets-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge(async (req) => ({
      text: `EXEC[${req.binding.harnessKind}:${req.binding.providerId ?? req.binding.acpAgentId}@${req.binding.model ?? 'default'} effort=${req.reasoningEffort ?? 'none'}]`,
    }));

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      app.agents.saveAgentPreset({
        id: 'codex-high',
        label: 'Codex Deep',
        binding: { harnessKind: 'acp', acpAgentId: 'codex', model: 'o3' },
        reasoningEffort: 'high',
      });
      app.agents.saveAgentPreset({
        id: 'claude-low',
        label: 'Claude Fast',
        binding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
        reasoningEffort: 'low',
      });

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      const runPromise = ctrl.run();

      // 1. $agent Agent Picker lists PRESET group at the top -> Enter applies codex-high in one step
      await ctrl.handleSubmit('$agent');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      let rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('PRESET');
      expect(rendered).toContain('codex-high');
      expect(rendered).toContain('claude-low');
      const presetPos = rendered.indexOf('PRESET');
      const builtinPos = rendered.indexOf('BUILTIN');
      expect(presetPos).toBeGreaterThan(-1);
      expect(builtinPos).toBeGreaterThan(presetPos);

      term.sendInput('\r'); // pick top item: codex-high
      expect(ctrl.tui.hasOverlay()).toBe(false);
      expect(app.domains.getActive().policy?.session?.mainBinding?.acpAgentId).toBe('codex');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');

      // 2. $agent <presetId> direct switch & busy classification
      await ctrl.handleSubmit('$agent claude-low');
      expect(app.domains.getActive().policy?.session?.mainBinding?.providerId).toBe('anthropic');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('low');

      const busyPresetUse = classifyBusySubmission('$preset use codex-high');
      expect(busyPresetUse).toEqual({ kind: 'immediate', affectsNextTurn: true });
      const busyAgentPreset = classifyBusySubmission('$agent codex-high', {
        presetIds: new Set(['codex-high', 'claude-low']),
      });
      expect(busyAgentPreset).toEqual({ kind: 'immediate', affectsNextTurn: true });

      // 3. $role interactive picker: pick @explorer -> Role Candidate Manager -> Set Primary Binding -> pins PRESET at very top (index 0)
      await ctrl.handleSubmit('$role');
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('explorer');
      term.sendInput('\r'); // opens @explorer Primary & Fallbacks candidate manager
      expect(ctrl.tui.hasOverlay()).toBe(true);
      term.sendInput('\r'); // index 0 = Set Primary Binding -> opens Bind @explorer picker
      expect(ctrl.tui.hasOverlay()).toBe(true);
      rendered = await renderFrameWithOverlays(ctrl);
      expect(rendered).toContain('Bind @explorer');
      expect(rendered).toContain('PRESET');
      expect(rendered).toContain('codex-high');
      expect(rendered.indexOf('PRESET')).toBeLessThan(rendered.indexOf('DEFAULT'));
      // Index 0 = codex-high (first preset) -> Enter immediately binds preset and returns to candidate manager
      term.sendInput('\r');
      term.sendInput('\x1b'); // Esc closes candidate manager -> back to Role Studio
      term.sendInput('\x1b'); // Esc closes Role Studio
      expect(ctrl.tui.hasOverlay()).toBe(false);

      const explorerView = app.roles.getRoleView('explorer', app.domains.getActive());
      expect(explorerView.effectiveLabel).toBe('acp:codex@o3 · think:high');

      // Delegating to @explorer enforces hard readonly cap AND passes preset's effort='high'
      await app.delegations.runSpecialist('explorer', 'map presets', {
        cwd: dir,
        permissionMode: 'auto',
      });
      const explorerCall = bridge.calls[bridge.calls.length - 1]!;
      expect(explorerCall.binding.acpAgentId).toBe('codex');
      expect(explorerCall.binding.model).toBe('o3');
      expect(explorerCall.binding.permissionMode).toBe('readonly');
      expect(explorerCall.reasoningEffort).toBe('high');

      // 4. $role set / council commands accept preset names directly
      await ctrl.handleSubmit('$role set oracle claude-low');
      expect(app.roles.getRoleView('oracle', app.domains.getActive()).effectiveLabel).toBe(
        'native:anthropic@claude-sonnet-4 · think:low',
      );
      await ctrl.handleSubmit('$role council master codex-high');
      await ctrl.handleSubmit('$role council add alpha claude-low');
      const councilView = app.roles.getRoleView('council', app.domains.getActive());
      expect(councilView.council?.effectiveMasterLabel).toBe('acp:codex@o3 · think:high');
      expect(councilView.council?.seats[0]?.binding.reasoningEffort).toBe('low');

      // 5. Session task assignment via preset preserves and propagates reasoningEffort on runTask
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Preset Task Verification',
        goal: 'Verify session task assigned to preset propagates effort',
        cwd: dir,
      });
      app.sessionTasks.addExecutableTask(ws.code, {
        key: 'S1',
        title: 'Inspect with preset',
        objective: 'Check preset propagation',
      });
      await ctrl.handleSubmit(`$session use ${ws.code}`);
      await ctrl.handleSubmit('$assign S1 codex-high');
      const sub = app.store.getSessionTaskByKey('work_session', ws.id, 'S1');
      expect(sub?.binding?.acpAgentId).toBe('codex');
      expect(sub?.binding?.model).toBe('o3');
      expect(sub?.binding?.reasoningEffort).toBe('high');

      await app.sessionTasks.runTask(ws.id, 'S1', { reasoningEffort: 'low' });
      const subCall = bridge.calls[bridge.calls.length - 1]!;
      expect(subCall.binding.acpAgentId).toBe('codex');
      expect(subCall.binding.model).toBe('o3');
      // Session task's own preset effort ('high') wins over caller default ('low')
      expect(subCall.reasoningEffort).toBe('high');

      // 6. Autocomplete suggests presets for $preset, $agent, and $role set <role>
      const provider = new OrcAutocompleteProvider({
        cwd: dir,
        promptTemplates: [],
        acpCommands: [],
        agentPresets: [
          { id: 'codex-high', summary: 'acp:codex@o3 · think:high', active: true },
          { id: 'claude-low', summary: 'native:anthropic@claude-sonnet-4 · think:low' },
        ],
        domainSlugs: ['default'],
        sessionCodes: [],
        taskKeys: [],
        providerIds: ['openai', 'anthropic'],
      });
      const presetSug = await provider.getSuggestions(['$preset '], 0, 8, { signal: new AbortController().signal });
      expect(presetSug?.items.some((i) => i.value === 'use codex-high')).toBe(true);
      const agentSug = await provider.getSuggestions(['$agent '], 0, 7, { signal: new AbortController().signal });
      expect(agentSug?.items[0]?.value).toBe('codex-high');
      const roleSetSug = await provider.getSuggestions(['$role set explorer '], 0, 19, { signal: new AbortController().signal });
      expect(roleSetSug?.items.some((i) => i.value === 'set explorer codex-high')).toBe(true);

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }

    // 7. CLI `orc preset` + `orc role set <role> <preset>` + `orc subtask assign ... <preset>`
    const runCliJson = async (args: string[]): Promise<unknown> => {
      let stdout = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      try {
        const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge }));
        await cli.parseAsync(['node', 'orc', '-y', ...args]);
      } finally {
        process.stdout.write = origWrite;
      }
      return JSON.parse(stdout);
    };

    const addedCli = (await runCliJson([
      'preset',
      'add',
      'cli-med',
      'native:openai@gpt-5',
      '--effort',
      'medium',
      '--label',
      'CLI Medium',
      '--json',
    ])) as { id: string; reasoningEffort: string };
    expect(addedCli.id).toBe('cli-med');
    expect(addedCli.reasoningEffort).toBe('medium');

    const usedCli = (await runCliJson(['preset', 'use', 'cli-med', '--json'])) as {
      preset: { id: string };
    };
    expect(usedCli.preset.id).toBe('cli-med');

    const roleCli = (await runCliJson(['role', 'set', 'fixer', 'cli-med', '--json'])) as {
      id: string;
      effectiveLabel: string;
    };
    expect(roleCli.id).toBe('fixer');
    expect(roleCli.effectiveLabel).toBe('native:openai@gpt-5 · think:medium');

    // 8. Plain REPL supports $preset, $agent <preset>, and $role set <role> <preset>
    const replApp = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      let replOut = '';
      output.on('data', (chunk) => {
        replOut += String(chunk);
      });
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;

      const sendLine = async (line: string) => {
        input.write(`${line}\n`);
        await new Promise((r) => setTimeout(r, 25));
      };

      try {
        const replPromise = startChatRepl(replApp, { cwd: dir, input, output });
        await new Promise((r) => setTimeout(r, 25));
        await sendLine('$preset list');
        await sendLine('$preset use codex-high');
        await sendLine('$role set designer claude-low');
        await sendLine('$exit');
        await replPromise;
      } finally {
        process.stdout.write = origWrite;
      }

      expect(replOut).toContain('codex-high');
      expect(replOut).toContain('Active preset -> codex-high');
      expect(replApp.roles.getRoleView('designer', replApp.domains.getActive()).effectiveLabel).toBe(
        'native:anthropic@claude-sonnet-4 · think:low',
      );
    } finally {
      await replApp.close();
    }
  });

  it('supports 7-level standard efforts (minimal/xhigh/max) and dynamic model-advertised effort choices', async () => {
    const dir = await makeTempDir('orc-xhigh-effort-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge(async (req) => ({
      text: `ACK effort=${req.reasoningEffort ?? 'none'}`,
    }));

    const { buildDynamicEffortOptions } = await import('../src/domain/types.js');
    // Standard fallback includes all 7 levels
    expect(buildDynamicEffortOptions().map((o) => o.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    // Dynamic ACP options preserve model-specific levels + future unknown levels like `ultra`
    expect(
      buildDynamicEffortOptions([
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
        { value: 'ultra', name: 'Ultra' },
      ]).map((o) => o.value),
    ).toEqual(['off', 'low', 'high', 'xhigh', 'ultra']);

    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      app.updateUiPreferences({ defaultSessionStyle: 'sage', mainReasoningEffort: 'inherit' });

      const term = new MemoryTerminal(132, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      const runPromise = ctrl.run();

      await ctrl.handleSubmit('$think xhigh');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('xhigh');
      expect(stripAnsi(ctrl.tui.render(132).join('\n'))).toContain('think:xhigh');

      await ctrl.handleSubmit('$think max');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('max');
      expect(stripAnsi(ctrl.tui.render(132).join('\n'))).toContain('think:max');

      await ctrl.handleSubmit('$think minimal');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('minimal');
      expect(stripAnsi(ctrl.tui.render(132).join('\n'))).toContain('think:min');

      await ctrl.handleSubmit('$preset add neon-xhigh acp:codex@o3 --effort xhigh');
      expect(app.agents.getAgentPreset('neon-xhigh')?.reasoningEffort).toBe('xhigh');

      await ctrl.handleSubmit('$orc test minimal');
      expect(bridge.calls[bridge.calls.length - 1]?.reasoningEffort).toBe('minimal');

      ctrl.stop();
      await runPromise;
    } finally {
      await app.close();
    }
  });

  it('preserves Composer think level across restarts in Main view while keeping LaunchDeck MAIN think:low (ACP $model, WorkSession $model, and Native $model/$think)', async () => {
    const getComposerLine = (ctrl: OrcTuiController): string => {
      const lines = stripAnsi(ctrl.tui.render(132).join('\n')).split('\n');
      const line = [...lines].reverse().find((l) => l.includes('permission:') && l.includes('think:'));
      expect(line, 'expected Composer status line').toBeDefined();
      return line!;
    };

    const getLaunchDeckMainCol = (ctrl: OrcTuiController): string => {
      const lines = stripAnsi(ctrl.tui.render(132).join('\n')).split('\n');
      const line = lines.find((l) => l.includes('MAIN') && l.includes('think:'));
      expect(line, 'expected LaunchDeck MAIN badge line').toBeDefined();
      return line!.split('│')[1] ?? line!;
    };

    // Scenario A: ACP $model selects o3 + xhigh under default mainReasoningEffort ('low'), then restarts
    {
      const dir = await makeTempDir('orc-restart-acp-think-');
      const dbPath = path.join(dir, 'orc.db');
      const bridge = new FakeBridge(async (req) => ({
        text: `ACK ${req.binding.model ?? 'default'} ${req.reasoningEffort ?? 'none'}`,
      }));

      const app1 = createOrcApp({ dbPath, homeDir: dir, bridge });
      try {
        seedProvidersAndAcp(app1);
        app1.agents.updateHarnixSettings({ defaultKind: 'acp', acp: { defaultAgentId: 'codex' } });
        app1.agents.recordLiveAcpModels('codex', {
          currentModelId: 'gpt-5-codex',
          availableModels: [
            { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
            { id: 'o3', name: 'o3 Deep' },
          ],
          source: 'config_option',
        });
        expect(app1.getEffectiveUiPreferences().mainReasoningEffort).toBe('low');

        const term1 = new MemoryTerminal(132, 36);
        const ctrl1 = new OrcTuiController(app1, { cwd: dir, terminal: term1 });
        const runPromise1 = ctrl1.run();

        await ctrl1.handleSubmit('$agent acp:codex');
        await ctrl1.handleSubmit('$model');
        expect(ctrl1.tui.hasOverlay()).toBe(true);
        term1.sendInput('o3');
        term1.sendInput('\r');
        expect(ctrl1.tui.hasOverlay()).toBe(true);
        term1.sendInput('xhigh');
        term1.sendInput('\r');
        expect(ctrl1.tui.hasOverlay()).toBe(false);

        expect(app1.getEffectiveUiPreferences().reasoningEffort).toBe('xhigh');
        expect(app1.getEffectiveUiPreferences().mainReasoningEffort).toBe('low');
        expect(getComposerLine(ctrl1)).toContain('think:xhigh');

        ctrl1.stop();
        await runPromise1;
      } finally {
        await app1.close();
      }

      const app2 = createOrcApp({ dbPath, homeDir: dir, bridge });
      try {
        const term2 = new MemoryTerminal(132, 36);
        const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
        const runPromise2 = ctrl2.run();

        const composerAfter = getComposerLine(ctrl2);
        expect(composerAfter).toContain('think:xhigh');
        expect(composerAfter).not.toContain('think:low');
        expect(getLaunchDeckMainCol(ctrl2)).toContain('think:low');

        await ctrl2.handleSubmit('$model');
        expect(ctrl2.tui.hasOverlay()).toBe(true);
        term2.sendInput('o3');
        term2.sendInput('\r');
        expect(ctrl2.tui.hasOverlay()).toBe(true);
        const effortOverlay = await renderFrameWithOverlays(ctrl2);
        expect(effortOverlay).toContain('Select Effort (acp:codex@o3)');
        expect(effortOverlay).toContain('Esc keeps think:xhigh');
        const xhighLine = effortOverlay.split('\n').find((l) => l.includes('xhigh') && l.includes('active'));
        expect(xhighLine).toBeDefined();
        term2.sendInput('\x1b');

        ctrl2.stop();
        await runPromise2;
      } finally {
        await app2.close();
      }
    }

    // Scenario B: WorkSession $model selects xhigh under default mainReasoningEffort ('low'), then restarts into Main view
    {
      const dir = await makeTempDir('orc-restart-ws-think-');
      const dbPath = path.join(dir, 'orc.db');
      const bridge = new FakeBridge(async () => ({ text: 'ACK' }));

      const app1 = createOrcApp({ dbPath, homeDir: dir, bridge });
      try {
        seedProvidersAndAcp(app1);
        expect(app1.getEffectiveUiPreferences().mainReasoningEffort).toBe('low');
        const ws = app1.workSessions.createWorkSession({
          domainSlug: 'default',
          title: 'Think Restart Check',
          goal: 'Verify WorkSession $model effort survives restart into Main view',
          cwd: dir,
        });

        const term1 = new MemoryTerminal(132, 36);
        const ctrl1 = new OrcTuiController(app1, { cwd: dir, terminal: term1 });
        const runPromise1 = ctrl1.run();

        await ctrl1.handleSubmit(`$session use ${ws.code}`);
        await ctrl1.handleSubmit('$model');
        expect(ctrl1.tui.hasOverlay()).toBe(true);
        term1.sendInput('gpt-5-mini');
        term1.sendInput('\r');
        expect(ctrl1.tui.hasOverlay()).toBe(true);
        term1.sendInput('xhigh');
        term1.sendInput('\r');
        expect(ctrl1.tui.hasOverlay()).toBe(false);

        expect(app1.getEffectiveUiPreferences().reasoningEffort).toBe('xhigh');
        expect(app1.getEffectiveUiPreferences().mainReasoningEffort).toBe('low');
        expect(getComposerLine(ctrl1)).toContain('think:xhigh');

        ctrl1.stop();
        await runPromise1;
      } finally {
        await app1.close();
      }

      const app2 = createOrcApp({ dbPath, homeDir: dir, bridge });
      try {
        const term2 = new MemoryTerminal(132, 36);
        const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
        const runPromise2 = ctrl2.run();

        expect(app2.getEffectiveUiPreferences().reasoningEffort).toBe('xhigh');
        expect(app2.getEffectiveUiPreferences().mainReasoningEffort).toBe('low');
        const composerAfter = getComposerLine(ctrl2);
        expect(composerAfter).toContain('think:xhigh');
        expect(composerAfter).not.toContain('think:low');
        expect(getLaunchDeckMainCol(ctrl2)).toContain('think:low');

        ctrl2.stop();
        await runPromise2;
      } finally {
        await app2.close();
      }
    }

    // Scenario C: Native/Pi $model + parameterless $think cycle under default mainReasoningEffort ('low'), then restarts
    {
      const dir = await makeTempDir('orc-restart-native-think-');
      const dbPath = path.join(dir, 'orc.db');
      const bridge = new FakeBridge(async () => ({ text: 'ACK' }));

      const app1 = createOrcApp({ dbPath, homeDir: dir, bridge });
      try {
        seedProvidersAndAcp(app1);
        expect(app1.getEffectiveUiPreferences().mainReasoningEffort).toBe('low');

        const term1 = new MemoryTerminal(132, 36);
        const ctrl1 = new OrcTuiController(app1, { cwd: dir, terminal: term1 });
        const runPromise1 = ctrl1.run();

        // Pick native model + 'high' via $model, then cycle once via parameterless $think -> 'xhigh'
        await ctrl1.handleSubmit('$model');
        expect(ctrl1.tui.hasOverlay()).toBe(true);
        term1.sendInput('gpt-5-mini');
        term1.sendInput('\r');
        expect(ctrl1.tui.hasOverlay()).toBe(true);
        term1.sendInput('high');
        term1.sendInput('\r');
        expect(ctrl1.tui.hasOverlay()).toBe(false);
        expect(app1.getEffectiveUiPreferences().reasoningEffort).toBe('high');

        await ctrl1.handleSubmit('$think');
        expect(app1.getEffectiveUiPreferences().reasoningEffort).toBe('xhigh');
        expect(app1.getEffectiveUiPreferences().mainReasoningEffort).toBe('low');
        expect(getComposerLine(ctrl1)).toContain('think:xhigh');

        ctrl1.stop();
        await runPromise1;
      } finally {
        await app1.close();
      }

      const app2 = createOrcApp({ dbPath, homeDir: dir, bridge });
      try {
        const term2 = new MemoryTerminal(132, 36);
        const ctrl2 = new OrcTuiController(app2, { cwd: dir, terminal: term2 });
        const runPromise2 = ctrl2.run();

        const composerAfter = getComposerLine(ctrl2);
        expect(composerAfter).toContain('think:xhigh');
        expect(composerAfter).not.toContain('think:low');
        expect(getLaunchDeckMainCol(ctrl2)).toContain('think:low');

        ctrl2.stop();
        await runPromise2;
      } finally {
        await app2.close();
      }
    }
  });
});
