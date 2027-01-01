import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { handleMcpJsonRpcMessage } from '../src/adapters/ipc/mcp-bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import {
  initWorkspace,
  inspectWorkspaceInit,
  listWorkspaceFiles,
} from '../src/adapters/workspace/workspace-inspector.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission, OrcTuiController } from '../src/cli/tui/app.js';
import { ORC_SLASH_COMMANDS, OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { parseOrcCommandArgs } from '../src/domain/orc-command.js';
import type {
  LiveOrcStateSnapshot,
  OrcProcessControlPort,
} from '../src/plugins/types.js';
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

  constructor(columns = 120, rows = 36) {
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Slice 46: $orc command, workspace initialization (.tmp/.worktrees/.gitignore), and internal MCP config control', () => {
  it('initializes .tmp & .worktrees in non-git, git root, and git subdirs idempotently and respects dryRun/addToGitignore', async () => {
    // 1. Non-git workspace
    const nonGitDir = await makeTempDir('orc-init-nongit-');
    const nonGitRes = await initWorkspace(nonGitDir);
    expect(nonGitRes.isGitRepo).toBe(false);
    expect(nonGitRes.gitignoreStatus).toBe('not_git_repo');
    expect(nonGitRes.directories.map((d) => [d.name, d.status])).toEqual([
      ['.tmp', 'created'],
      ['.worktrees', 'created'],
    ]);
    await expect(fs.stat(path.join(nonGitDir, '.tmp'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(nonGitDir, '.worktrees'))).resolves.toBeDefined();

    // Ensure listWorkspaceFiles ignores .worktrees and .tmp
    await fs.writeFile(path.join(nonGitDir, '.tmp', 'scratch.txt'), 'temp');
    await fs.writeFile(path.join(nonGitDir, '.worktrees', 'wt.txt'), 'wt');
    await fs.writeFile(path.join(nonGitDir, 'README.md'), '# hello');
    const listed = await listWorkspaceFiles(nonGitDir);
    expect(listed).toEqual(['README.md']);

    // 2. Git repository: dryRun -> skip -> default add -> idempotent re-run
    const gitRepoDir = await makeTempDir('orc-init-git-');
    await fs.mkdir(path.join(gitRepoDir, '.git'));
    await fs.writeFile(path.join(gitRepoDir, '.gitignore'), 'node_modules/\n', 'utf8');

    const dry = await initWorkspace(gitRepoDir, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.gitignoreStatus).toBe('would_update');
    expect(dry.missingGitignoreEntries).toEqual(['.tmp/', '.worktrees/']);
    await expect(fs.access(path.join(gitRepoDir, '.tmp'))).rejects.toThrow();

    const skipped = await initWorkspace(gitRepoDir, { addToGitignore: false });
    expect(skipped.gitignoreStatus).toBe('skipped');
    expect(skipped.missingGitignoreEntries).toEqual(['.tmp/', '.worktrees/']);
    expect(await fs.readFile(path.join(gitRepoDir, '.gitignore'), 'utf8')).toBe('node_modules/\n');

    const added = await initWorkspace(gitRepoDir);
    expect(added.gitignoreStatus).toBe('updated');
    expect(added.addedGitignoreEntries).toEqual(['.tmp/', '.worktrees/']);
    expect(added.directories.map((d) => d.status)).toEqual(['already_exists', 'already_exists']);
    const giContent = await fs.readFile(path.join(gitRepoDir, '.gitignore'), 'utf8');
    expect(giContent).toContain('.tmp/');
    expect(giContent).toContain('.worktrees/');

    // Idempotent second run
    const again = await initWorkspace(gitRepoDir);
    expect(again.gitignoreStatus).toBe('already_ignored');
    expect(await fs.readFile(path.join(gitRepoDir, '.gitignore'), 'utf8')).toBe(giContent);

    // 3. Git subdirectory with fresh repo
    const subRepoRoot = await makeTempDir('orc-init-subrepo-');
    await fs.mkdir(path.join(subRepoRoot, '.git'));
    const subDir = path.join(subRepoRoot, 'packages', 'web');
    await fs.mkdir(subDir, { recursive: true });
    const subInspect = await inspectWorkspaceInit(subDir);
    expect(subInspect.isGitRepo).toBe(true);
    expect(subInspect.gitRoot).toBe(subRepoRoot);
    expect(subInspect.missingGitignoreEntries).toEqual([
      'packages/web/.tmp/',
      'packages/web/.worktrees/',
    ]);
    const subInit = await initWorkspace(subDir);
    expect(subInit.gitignoreStatus).toBe('updated');
    const rootGi = await fs.readFile(path.join(subRepoRoot, '.gitignore'), 'utf8');
    expect(rootGi).toContain('packages/web/.tmp/');
    expect(rootGi).toContain('packages/web/.worktrees/');
  });

  it('parses $orc arguments, provides autocomplete items, and classifies busy submissions accurately', async () => {
    expect(parseOrcCommandArgs('')).toEqual({ kind: 'menu' });
    expect(parseOrcCommandArgs('init')).toEqual({ kind: 'init' });
    expect(parseOrcCommandArgs('init --no-gitignore')).toEqual({
      kind: 'init',
      addToGitignore: false,
    });
    expect(parseOrcCommandArgs('init --gitignore --dry-run')).toEqual({
      kind: 'init',
      addToGitignore: true,
      dryRun: true,
    });
    // Natural language starting with "init" routes to prompt instead of erroring
    expect(parseOrcCommandArgs('init workspace and switch output to minimal')).toEqual({
      kind: 'prompt',
      prompt: 'init workspace and switch output to minimal',
    });
    expect(parseOrcCommandArgs('config')).toEqual({ kind: 'config', section: 'all' });
    expect(parseOrcCommandArgs('config preferences')).toEqual({
      kind: 'config',
      section: 'preferences',
    });
    expect(parseOrcCommandArgs('status')).toEqual({ kind: 'config', section: 'all' });
    expect(parseOrcCommandArgs('把输出模式改成 minimal')).toEqual({
      kind: 'prompt',
      prompt: '把输出模式改成 minimal',
    });

    expect(ORC_SLASH_COMMANDS.some((c) => c.name === 'orc')).toBe(true);

    const provider = new OrcAutocompleteProvider({
      cwd: process.cwd(),
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['default'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: [],
    });
    const ac = new AbortController();
    const cmdSuggestions = await provider.getSuggestions(['$or'], 0, 3, { signal: ac.signal });
    expect(cmdSuggestions?.items.some((i) => i.value === 'orc')).toBe(true);

    const argSuggestions = await provider.getSuggestions(['$orc '], 0, 5, { signal: ac.signal });
    expect(argSuggestions?.items.map((i) => i.value)).toEqual(
      expect.arrayContaining(['init', 'init --gitignore', 'init --no-gitignore', 'config']),
    );

    expect(classifyBusySubmission('$orc')).toMatchObject({ kind: 'blocked', command: '$orc' });
    expect(classifyBusySubmission('$orc init')).toMatchObject({
      kind: 'blocked',
      command: '$orc init',
    });
    expect(classifyBusySubmission('$orc init --gitignore')).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$orc config')).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$orc 帮我把默认模型改成 gpt-4o')).toEqual({ kind: 'queue' });
  });

  it('exposes orc_get_config, orc_update_config, and orc_init_workspace over internal MCP / IPC with secret redaction & permissions', async () => {
    const projectDir = await makeTempDir('orc-mcp-config-');
    await fs.mkdir(path.join(projectDir, '.git'));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge: new FakeBridge() });
    let stateChangedCount = 0;
    const processControl: OrcProcessControlPort = {
      getState(): LiveOrcStateSnapshot {
        const domain = app.domains.getActive();
        return {
          activeView: 'main',
          defaultSessionStyle: app.getUiPreferences().defaultSessionStyle,
          mainReasoningEffort: app.getUiPreferences().mainReasoningEffort,
          domain: { id: domain.id, slug: domain.slug, name: domain.name, cwd: projectDir },
          domains: app.domains.list().map((d) => ({
            slug: d.slug,
            name: d.name,
            isActive: d.isActive,
          })),
          sessionId: 'ses_mcp_test',
          sessionTitle: 'MCP Test',
          activeAgentLabel: 'native:openai@gpt-4o',
          permissionMode: app.getUiPreferences().permissionMode,
          reasoningEffort: app.getUiPreferences().reasoningEffort,
          outputMode: app.getUiPreferences().outputMode,
          tasksSummary: {
            scopeType: 'main',
            scopeId: 'ses_mcp_test',
            total: 0,
            completed: 0,
            inProgress: 0,
          },
        };
      },
      async executeCommand(command) {
        return { ok: true, output: `Executed ${command}`, stateChanged: true };
      },
      onStateChanged() {
        stateChangedCount += 1;
      },
    };

    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: () => {
        const domain = app.domains.getActive();
        return {
          mode: 'main',
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: 'ses_mcp_test',
          cwd: projectDir,
          permissionMode: 'auto',
          outputMode: app.getUiPreferences().outputMode,
          processControl,
        };
      },
    });

    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'super-secret-plaintext-token-12345',
      });
      app.agents.setDefaultHarnessKind('native');

      const ipcUrl = await ipc.start();

      // 1. tools/list via MCP JSON-RPC includes new internal orc config & workspace tools
      const listResp = await handleMcpJsonRpcMessage(
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        ipcUrl,
        ipc.token,
      );
      const listedTools = (listResp?.['result'] as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(listedTools).toEqual(
        expect.arrayContaining([
          'orc_get_state',
          'orc_get_config',
          'orc_update_config',
          'orc_init_workspace',
          'orc_exec_command',
        ]),
      );

      // 2. orc_get_config never leaks API key plaintext
      const getCfgResp = await handleMcpJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'orc_get_config', arguments: { section: 'all' } },
        },
        ipcUrl,
        ipc.token,
      );
      const cfgText = (
        getCfgResp?.['result'] as { content: Array<{ text: string }>; isError: boolean }
      ).content[0]!.text;
      expect(cfgText).not.toContain('super-secret-plaintext-token-12345');
      const parsedCfg = JSON.parse(cfgText) as {
        providers: { items: Array<{ id: string; keySource: string }> };
        workspace: { isGitRepo: boolean };
      };
      expect(parsedCfg.providers.items[0]).toMatchObject({
        id: 'openai',
        keySource: 'local-secret',
      });
      expect(parsedCfg.workspace.isGitRepo).toBe(true);

      // 3. orc_update_config updates preferences, reviewPrefs, preset, role, and creates/uses domain
      const updateResp = await handleMcpJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'orc_update_config',
            arguments: {
              preferences: { outputMode: 'minimal', reasoningEffort: 'high' },
              reviewPreferences: { saveByDefault: true },
              preset: {
                action: 'save',
                id: 'fast',
                spec: 'native:openai@gpt-4o',
                reasoningEffort: 'low',
                activate: true,
              },
              role: { action: 'set', roleId: 'oracle', spec: 'native:openai@gpt-4o' },
              domain: { action: 'create', slug: 'lab', name: 'Lab Domain', defaultCwd: projectDir },
            },
          },
        },
        ipcUrl,
        ipc.token,
      );
      const updateResult = updateResp?.['result'] as { isError: boolean; content: Array<{ text: string }> };
      expect(updateResult.isError).toBe(false);
      expect(stateChangedCount).toBe(1);
      const activeDom = app.domains.getActive();
      expect(app.getEffectiveUiPreferences(activeDom).outputMode).toBe('minimal');
      expect(app.getEffectiveUiPreferences(activeDom).reasoningEffort).toBe('high');
      expect(app.review.getEffectivePreferences(activeDom).saveByDefault).toBe(true);
      expect(activeDom.policy?.session?.mainBinding?.providerId).toBe('openai');
      expect(app.roles.getRoleBinding('oracle', activeDom)?.providerId).toBe('openai');
      expect(app.domains.list().some((d) => d.slug === 'lab')).toBe(true);

      // 4. orc_init_workspace creates .tmp/.worktrees and adds to .gitignore by default
      const initResp = await handleMcpJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'orc_init_workspace', arguments: {} },
        },
        ipcUrl,
        ipc.token,
      );
      const initResult = initResp?.['result'] as { isError: boolean; content: Array<{ text: string }> };
      expect(initResult.isError).toBe(false);
      expect(stateChangedCount).toBe(2);
      const gi = await fs.readFile(path.join(projectDir, '.gitignore'), 'utf8');
      expect(gi).toContain('.tmp/');
      expect(gi).toContain('.worktrees/');

      // 5. orc_exec_command blocks recursive `$orc <prompt>`
      const recursiveResp = await handleMcpJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'orc_exec_command', arguments: { command: '$orc change something' } },
        },
        ipcUrl,
        ipc.token,
      );
      const recursiveResult = recursiveResp?.['result'] as { isError: boolean; content: Array<{ text: string }> };
      expect(recursiveResult.isError).toBe(true);
      expect(recursiveResult.content[0]!.text).toContain("Recursive '$orc <prompt>' is blocked");
    } finally {
      await ipc.close();
      await app.close();
    }
  });

  it('supports TUI $orc init (with default-yes .gitignore modal) and $orc <prompt> (internal MCP config update without auto-task)', async () => {
    const projectDir = await makeTempDir('orc-tui-orc-cmd-');
    await fs.mkdir(path.join(projectDir, '.git'));

    let capturedPrompt = '';
    const bridge = new FakeBridge(async (req) => {
      capturedPrompt = req.input;
      const updateTool = req.extraTools?.find((t) => t.name === 'orc_update_config');
      expect(updateTool).toBeDefined();
      const ac = new AbortController();
      const res = await updateTool!.execute(
        { preferences: { outputMode: 'minimal', reasoningEffort: 'high' } },
        { runId: 'r_orc_1', sessionId: req.sessionId, signal: ac.signal },
      );
      expect(res.isError).toBe(false);
      return { text: 'Updated outputMode=minimal and reasoningEffort=high via orc_update_config.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: projectDir, bridge });
    const term = new MemoryTerminal(120, 36);
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'tui-key',
      });
      app.agents.setDefaultHarnessKind('native');
      app.updateUiPreferences({ permissionMode: 'auto' });

      const ctrl = new OrcTuiController(app, {
        cwd: projectDir,
        terminal: term,
        permissionMode: 'auto',
      });
      ctrl.tui.start();

      // 1. Trigger `$orc init` -> opens .gitignore confirmation modal with "Yes (default)" preselected
      await (ctrl as unknown as { handleSlashCommand(cmd: string): Promise<void> }).handleSlashCommand(
        '$orc init',
      );
      // Confirm default choice via Enter
      term.sendInput('\r');

      await waitFor(async () => {
        try {
          const gi = await fs.readFile(path.join(projectDir, '.gitignore'), 'utf8');
          return gi.includes('.tmp/') && gi.includes('.worktrees/');
        } catch {
          return false;
        }
      });

      await expect(fs.stat(path.join(projectDir, '.tmp'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(projectDir, '.worktrees'))).resolves.toBeDefined();

      // 2. Trigger `$orc <prompt>` -> runs with MCP config tools, syncs live TUI state, and does NOT auto-create a task
      await (ctrl as unknown as { handleSlashCommand(cmd: string): Promise<void> }).handleSlashCommand(
        '$orc 请帮我把输出模式改成 minimal 并且把思考深度改成 high，然后检查整体配置',
      );

      expect(capturedPrompt).toContain('$orc');
      expect(capturedPrompt).toContain('orc_update_config');
      expect(app.getEffectiveUiPreferences().outputMode).toBe('minimal');
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');
      expect(app.workSessions.listWorkSessions('default')).toHaveLength(0);

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('supports REPL $orc init (default-yes prompt on Enter), $orc <prompt>, and CLI `orc init --json`', async () => {
    const replDir = await makeTempDir('orc-repl-orc-cmd-');
    await fs.mkdir(path.join(replDir, '.git'));

    const bridge = new FakeBridge(async (req) => {
      const updateTool = req.extraTools?.find((t) => t.name === 'orc_update_config');
      expect(updateTool).toBeDefined();
      const ac = new AbortController();
      await updateTool!.execute(
        { preferences: { outputMode: 'minimal' } },
        { runId: 'r_repl_1', sessionId: req.sessionId, signal: ac.signal },
      );
      return { text: 'REPL orc config updated.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: replDir, bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'repl-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const input = new PassThrough();
      const output = new PassThrough();
      let collectedOut = '';
      output.on('data', (chunk) => {
        collectedOut += chunk.toString('utf8');
      });

      const replPromise = startChatRepl(app, {
        cwd: replDir,
        permissionMode: 'auto',
        input,
        output,
      });

      // $orc init -> wait for .gitignore [Y/n] prompt -> blank line accepts default Y
      input.write('$orc init\n');
      await waitFor(() => collectedOut.includes('[Y/n]'));
      input.write('\n');
      await waitFor(() => collectedOut.includes('Workspace:'));
      input.write('$orc 把 output 改成 minimal\n');
      await waitFor(() => app.getEffectiveUiPreferences().outputMode === 'minimal');
      input.write('$exit\n');
      input.end();
      await replPromise;

      const gi = await fs.readFile(path.join(replDir, '.gitignore'), 'utf8');
      expect(gi).toContain('.tmp/');
      expect(gi).toContain('.worktrees/');
      expect(app.getEffectiveUiPreferences().outputMode).toBe('minimal');
      expect(collectedOut).toContain('Workspace:');
    } finally {
      await app.close();
    }

    // CLI `orc init --cwd <dir> --json`
    const cliDir = await makeTempDir('orc-cli-init-');
    await fs.mkdir(path.join(cliDir, '.git'));
    const cliApp = createOrcApp({ dbPath: ':memory:', homeDir: cliDir, bridge: new FakeBridge() });
    let stdoutBuf = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      const program = buildCli(() => cliApp);
      await program.parseAsync(['node', 'orc', 'init', '--cwd', cliDir, '--json']);
    } finally {
      process.stdout.write = origWrite;
    }
    const parsedCli = JSON.parse(stdoutBuf) as {
      isGitRepo: boolean;
      gitignoreStatus: string;
      addedGitignoreEntries: string[];
    };
    expect(parsedCli.isGitRepo).toBe(true);
    expect(parsedCli.gitignoreStatus).toBe('updated');
    expect(parsedCli.addedGitignoreEntries).toEqual(['.tmp/', '.worktrees/']);
  });
});
