import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { BoardOverlayComponent } from '../src/cli/tui/components/board-overlay.js';
import { highlightSkillTokensInEditorLine } from '../src/cli/tui/components/composer-dock.js';
import { FuzzyPickerModal } from '../src/cli/tui/components/pickers.js';
import { parseBindingSpec } from '../src/domain/types.js';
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
  constructor(columns = 124, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }
  start(): void {}
  stop(): void {}
  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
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

function seedRolesAndProviders(app: ReturnType<typeof createOrcApp>) {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
  });
  app.agents.addProvider({
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4',
    models: ['claude-sonnet-4', 'claude-opus-4'],
  });
  app.agents.updateHarnixSettings({
    defaultKind: 'native',
    native: { providerInstanceId: 'openai', model: 'gpt-5' },
  });
  app.roles.setRoleBinding('orchestrator', parseBindingSpec('native:anthropic@claude-opus-4'));
  app.roles.setRoleBinding('explorer', parseBindingSpec('native:openai@gpt-5-mini'));
  app.roles.setRoleBinding('oracle', parseBindingSpec('native:anthropic@claude-opus-4'));
  app.roles.setRoleBinding('designer', parseBindingSpec('native:anthropic@claude-sonnet-4'));
  app.roles.setRoleBinding('fixer', parseBindingSpec('native:openai@gpt-5'));
  app.roles.setCouncilMaster(parseBindingSpec('native:anthropic@claude-opus-4'));
  app.roles.setCouncilSeat('alpha', parseBindingSpec('native:openai@gpt-5'));
  app.roles.setCouncilSeat('beta', parseBindingSpec('native:anthropic@claude-sonnet-4'));
}

describe('Slice 3–4: Orchestrator role tools, role-tagged subtasks, TUI @council/@role UX & CLI --json', () => {
  it('exposes Orchestrator role/council/background tools with correct permission tiers and role:<id> subtask execution', async () => {
    const dir = await makeTempDir('orc-orch-roles-');
    const bridge = new FakeBridge(async (req) => ({
      text: `Reply[${req.binding.providerId}@${req.binding.model}|${req.binding.permissionMode}]: ${req.input.slice(0, 60)}`,
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });

    try {
      seedRolesAndProviders(app);
      const domain = app.domains.getActive();
      const orchSession = app.chat.createOrchestratorSession({ domainSlug: 'personal', cwd: dir });
      const bundle = app.plugins.resolve({
        mode: 'orchestrator',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: orchSession.id,
        cwd: dir,
        permissionMode: 'ask',
      });

      // Verify permission tiers match ADR 0003
      expect(bundle.toolTierByName.get('orch_list_roles')).toBe('readonly');
      expect(bundle.toolTierByName.get('orch_consult_role')).toBe('readonly');
      expect(bundle.toolTierByName.get('orch_convene_council')).toBe('readonly');
      expect(bundle.toolTierByName.get('orch_check_delegations')).toBe('readonly');
      expect(bundle.toolTierByName.get('orch_delegate_role')).toBe('side_effect');
      expect(bundle.systemPrompt).toContain('Explorer');
      expect(bundle.systemPrompt).toContain('Council');

      const byName = new Map(bundle.tools.map((t) => [t.name, t]));
      const toolCtx = { signal: new AbortController().signal, cwd: dir };

      // 1. orch_list_roles
      const listRes = await byName.get('orch_list_roles')!.execute({}, toolCtx);
      expect(listRes.isError).toBe(false);
      const listPayload = JSON.parse(listRes.content);
      expect(listPayload.roles).toHaveLength(6);

      // 2. Parallel background dispatch via orch_consult_role + orch_convene_council + orch_check_delegations(wait)
      const bgExp = await byName
        .get('orch_consult_role')!
        .execute({ role: 'explorer', prompt: 'locate plugins', background: true }, toolCtx);
      const bgCouncil = await byName
        .get('orch_convene_council')!
        .execute({ prompt: 'pick caching strategy', background: true }, toolCtx);
      const bgExpId = JSON.parse(bgExp.content).delegationId as string;
      const bgCouncilId = JSON.parse(bgCouncil.content).delegationId as string;

      const waitRes = await byName
        .get('orch_check_delegations')!
        .execute({ delegationIds: [bgExpId, bgCouncilId], wait: true }, toolCtx);
      const waited = JSON.parse(waitRes.content);
      expect(waited.delegations).toHaveLength(2);
      expect(waited.delegations.every((d: { status: string }) => d.status === 'completed')).toBe(true);

      // 3. Create task + role-tagged subtasks via orch_set_subtasks & orch_assign_worker
      const task = app.planner.createTask({
        domainSlug: 'personal',
        title: 'Role Subtask Demo',
        problem: 'Verify role-tagged DAG execution',
        cwd: dir,
      });
      await byName.get('orch_set_subtasks')!.execute(
        {
          taskRef: task.code,
          subtasks: [
            { key: 'S1', title: 'Scout', objective: 'Find entry', roleId: 'explorer' },
            { key: 'S2', title: 'Fix', objective: 'Apply patch', dependsOn: ['S1'], agentSpec: 'role:fixer' },
          ],
        },
        toolCtx,
      );

      const s1Res = await app.orchestrator.runSubtask(task.code, 'S1', { permissionMode: 'auto' });
      expect(s1Res.subtask.roleId).toBe('explorer');
      // Explorer subtask was forced readonly despite permissionMode='auto' and used explorer's gpt-5-mini!
      const s1Call = bridge.calls.find((c) => c.input.includes('Your Subtask (S1: Scout)'));
      expect(s1Call?.binding.model).toBe('gpt-5-mini');
      expect(s1Call?.binding.permissionMode).toBe('readonly');
      expect(s1Call?.systemPrompt).toContain('Explorer');

      // Workers view converges subtasks + delegations cleanly
      const workers = app.orchestrator.listWorkers({ domainSlug: 'personal' });
      expect(workers.some((w) => w.role === 'subtask' && w.specialistRole === 'explorer')).toBe(true);
      expect(workers.some((w) => w.role === 'delegation' && w.specialistRole === 'council')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('supports TUI @role/@council direct invocation, autocomplete merging with @path, @role highlight, /role picker & Board Workers delegations', async () => {
    const dir = await makeTempDir('orc-tui-roles-');
    await fs.writeFile(path.join(dir, 'sample.ts'), 'export const x = 1;\n', 'utf8');

    const bridge = new FakeBridge(async (req) => ({
      text: `Answer(${req.binding.model ?? req.binding.providerId})`,
    }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });

    try {
      seedRolesAndProviders(app);
      const term = new MemoryTerminal(124, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });

      let capturedOverlay: unknown;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        capturedOverlay = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      ctrl.tui.start();

      // 1. Autocomplete merges @role items with @path
      const ac = new OrcAutocompleteProvider({
        cwd: dir,
        activeMode: 'chat',
        promptTemplates: [],
        acpCommands: [],
        roleCompletions: app.roles.listRoles(app.domains.getActive()).map((r) => ({
          id: r.id,
          bindingSummary: r.effectiveLabel,
        })),
        domainSlugs: ['personal'],
        taskCodes: [],
        subtaskKeys: [],
        providerIds: ['openai', 'anthropic'],
      });
      const sug = await ac.getSuggestions(['@co'], 0, 3, { signal: new AbortController().signal });
      expect(sug?.items.some((i) => i.label === '@council')).toBe(true);
      const applied = ac.applyCompletion(['@co'], 0, 3, sug!.items[0]!, sug!.prefix);
      expect(applied.lines[0]).toBe('@council ');

      // 2. Editor line highlights @council token cleanly (and leaves @sample.ts un-styled as a file)
      const prevTerm = process.env['TERM'];
      const prevNoColor = process.env['NO_COLOR'];
      process.env['TERM'] = 'xterm-256color';
      delete process.env['NO_COLOR'];
      try {
        const colored = highlightSkillTokensInEditorLine('@council check @sample.ts', new Set());
        expect(stripAnsi(colored)).toBe('@council check @sample.ts');
        expect(colored).toContain('\x1b[38;2;56;189;248m@council\x1b[39m');
        expect(colored).not.toContain('\x1b[38;2;56;189;248m@sample.ts');
      } finally {
        if (prevTerm === undefined) delete process.env['TERM'];
        else process.env['TERM'] = prevTerm;
        if (prevNoColor === undefined) delete process.env['NO_COLOR'];
        else process.env['NO_COLOR'] = prevNoColor;
      }

      // 3. Direct @council invocation runs seats in parallel + master synthesis and renders seat cards
      await ctrl.handleSubmit('帮我用 @council 评审 @sample.ts');
      const items = ctrl.feed.getItems();
      const ast = [...items].reverse().find((i) => i.kind === 'assistant');
      expect(ast && ast.kind === 'assistant').toBe(true);
      if (ast && ast.kind === 'assistant') {
        expect(ast.agentLabel).toContain('@council:default');
        expect(ast.tools.map((t) => t.name)).toEqual(['seat[alpha]', 'seat[beta]']);
        expect(ast.status).toBe('done');
        expect(ast.text).toContain('Answer(claude-opus-4)');
      }

      // 4. Direct @explorer invocation uses explorer's gpt-5-mini in readonly
      await ctrl.handleSubmit('@explorer find exports');
      const expItem = [...ctrl.feed.getItems()].reverse().find((i) => i.kind === 'assistant');
      if (expItem && expItem.kind === 'assistant') {
        expect(expItem.agentLabel).toContain('@explorer');
        expect(expItem.agentLabel).toContain('gpt-5-mini');
      }

      // 5. /role opens Role Studio FuzzyPickerModal listing all 6 roles
      await ctrl.handleSubmit('$role');
      expect(capturedOverlay).toBeInstanceOf(FuzzyPickerModal);
      const pickerText = stripAnsi((capturedOverlay as FuzzyPickerModal<unknown>).render(96).join('\n'));
      expect(pickerText).toContain('@orchestrator');
      expect(pickerText).toContain('@council');
      expect(pickerText).toContain('@explorer');
      ctrl.tui.hideOverlay();

      // 6. /board workers displays recorded @council and @explorer delegations
      await ctrl.handleSubmit('$board workers');
      expect(capturedOverlay).toBeInstanceOf(BoardOverlayComponent);
      const boardText = stripAnsi((capturedOverlay as BoardOverlayComponent).render(108).join('\n'));
      expect(boardText).toContain('@council');
      expect(boardText).toContain('@explorer');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports scriptable CLI commands orc role & orc council with --json contracts', async () => {
    const dir = await makeTempDir('orc-cli-roles-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge(async (req) => ({
      text: `CLI[${req.binding.providerId}@${req.binding.model}]`,
    }));

    // Seed providers once
    const seedApp = createOrcApp({ dbPath, homeDir: dir, bridge });
    seedRolesAndProviders(seedApp);
    await seedApp.close();

    const runCliJson = async (args: string[]): Promise<unknown> => {
      let stdout = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      try {
        const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge }));
        await cli.parseAsync(['node', 'orc', ...args]);
      } finally {
        process.stdout.write = origWrite;
      }
      return JSON.parse(stdout);
    };

    const listJson = (await runCliJson(['role', 'list', '--json'])) as {
      roles: Array<{ id: string; effectiveLabel: string }>;
    };
    expect(listJson.roles).toHaveLength(6);

    const setJson = (await runCliJson([
      'role',
      'set',
      'fixer',
      'native:anthropic@claude-sonnet-4',
      '--json',
    ])) as { id: string; effectiveLabel: string };
    expect(setJson.id).toBe('fixer');
    expect(setJson.effectiveLabel).toBe('native:anthropic@claude-sonnet-4');

    const councilJson = (await runCliJson([
      'council',
      'Evaluate SQLite WAL mode',
      '--json',
    ])) as {
      preset: string;
      masterStatus: string;
      seats: Array<{ name: string; status: string }>;
      text: string;
    };
    expect(councilJson.preset).toBe('default');
    expect(councilJson.masterStatus).toBe('completed');
    expect(councilJson.seats.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(councilJson.text).toContain('CLI[anthropic@claude-opus-4]');
  });
});
