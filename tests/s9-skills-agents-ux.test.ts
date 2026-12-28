import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CURSOR_MARKER, visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createLocalWorkspaceTools } from '../src/adapters/tools/local-tools.js';
import {
  discoverContextFiles,
  discoverSkills,
  resolveSkillReferences,
} from '../src/adapters/workspace/workspace-inspector.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider, filterNonSkillAcpCommands } from '../src/cli/tui/commands.js';
import {
  highlightSkillTokensInEditorLine,
  highlightSkillTokensInPlainText,
} from '../src/cli/tui/components/composer-dock.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b_[^\x07]*\x07/gu, '');
}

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

function startCapturingOpenAiServer(): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<{
    readonly model?: string;
    readonly messages: Array<{ readonly role: string; readonly content: unknown }>;
  }>;
  readonly close: () => Promise<void>;
}> {
  const requests: Array<{
    readonly model?: string;
    readonly messages: Array<{ readonly role: string; readonly content: unknown }>;
  }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        stream?: boolean;
        messages?: Array<{ role: string; content: unknown }>;
      };
      requests.push({
        ...(body.model ? { model: body.model } : {}),
        messages: body.messages ?? [],
      });

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const chunk1 = {
          id: 'chatcmpl-skill',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: body.model ?? 'mock-model',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'Acknowledged with loaded context and skills.' },
              finish_reason: null,
            },
          ],
        };
        const chunk2 = {
          id: 'chatcmpl-skill',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: body.model ?? 'mock-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-skill',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const CAPTURING_ACP_SCRIPT = `
import fs from 'node:fs';
import readline from 'node:readline';

const logFile = process.env.ORC_ACP_LOG_FILE;
const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'CaptureAcpAgent', version: '0.1.0' },
        agentCapabilities: { loadSession: true },
      },
    });
  } else if (method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id,
      result: { sessionId: 'acp_capture_1' },
    });
  } else if (method === 'session/prompt') {
    const promptBlocks = params?.prompt ?? [];
    const text = promptBlocks.map((b) => b.text ?? '').join('\\n');
    if (logFile) {
      fs.appendFileSync(logFile, JSON.stringify({ prompt: text }) + '\\n', 'utf8');
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ACP turn processed.' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`;

async function waitTick(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition in s9 test');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

const originalTerm = process.env['TERM'];
const originalNoColor = process.env['NO_COLOR'];

beforeEach(() => {
  process.env['TERM'] = 'xterm-256color';
  delete process.env['NO_COLOR'];
});

afterEach(async () => {
  if (originalTerm === undefined) delete process.env['TERM'];
  else process.env['TERM'] = originalTerm;
  if (originalNoColor === undefined) delete process.env['NO_COLOR'];
  else process.env['NO_COLOR'] = originalNoColor;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('S9: Universal skills & AGENTS.md loading across native/pi/acp + TUI / skill UX', () => {
  it('discovers ancestor + global AGENTS.md and multi-source skills, deduplicating symlink mirrors cleanly', async () => {
    const repoRoot = await makeTempDir('orc-s9-repo-');
    const subDir = path.join(repoRoot, 'packages', 'app');
    const fakeHome = await makeTempDir('orc-s9-home-');

    await fs.mkdir(path.join(repoRoot, '.git'), { recursive: true });
    await fs.mkdir(subDir, { recursive: true });

    // Global & nested AGENTS.md + byte-identical global CLAUDE.md mirror (e.g. synced by dotfiles)
    await fs.mkdir(path.join(fakeHome, '.agents'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.claude'), { recursive: true });
    await fs.writeFile(path.join(fakeHome, '.agents', 'AGENTS.md'), 'GLOBAL_AGENT_RULE\n');
    await fs.writeFile(path.join(fakeHome, '.claude', 'CLAUDE.md'), 'GLOBAL_AGENT_RULE\n');
    await fs.writeFile(path.join(repoRoot, 'AGENTS.md'), 'ROOT_AGENT_RULE\n');
    await fs.writeFile(path.join(subDir, 'AGENTS.md'), 'SUBDIR_AGENT_RULE\n');

    // Project skills at repo root (.agents/skills) + symlink mirror (.claude/skills -> .agents/skills)
    await fs.mkdir(path.join(repoRoot, '.agents', 'skills', 'repo-guide'), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, '.agents', 'skills', 'repo-guide', 'SKILL.md'),
      ['---', 'name: repo-guide', 'description: >', '  Multi-line repository', '  guidance skill.', '---', '# Repo Guide', 'Follow root conventions.'].join('\n'),
    );
    await fs.mkdir(path.join(repoRoot, '.claude'), { recursive: true });
    await fs.symlink(
      path.join(repoRoot, '.agents', 'skills'),
      path.join(repoRoot, '.claude', 'skills'),
    );

    // Global skills across .agents/skills, identical copy in .claude/skills (no false collision),
    // .codex/skills, plus a true divergent global duplicate for collision test
    await fs.mkdir(path.join(fakeHome, '.agents', 'skills', 'global-audit'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.agents', 'skills', 'global-audit', 'SKILL.md'),
      '---\nname: global-audit\ndescription: Security audit helper\n---\nCheck secrets carefully.',
    );
    await fs.mkdir(path.join(fakeHome, '.claude', 'skills', 'global-audit'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.claude', 'skills', 'global-audit', 'SKILL.md'),
      '---\nname: global-audit\ndescription: Security audit helper\n---\nCheck secrets carefully.',
    );
    await fs.mkdir(path.join(fakeHome, '.codex', 'skills', 'codex-helper'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.codex', 'skills', 'codex-helper', 'SKILL.md'),
      '---\nname: codex-helper\ndescription: Codex universal skill\n---\nUse codex workflow.',
    );
    await fs.mkdir(path.join(fakeHome, '.agents', 'skills', 'repo-guide'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.agents', 'skills', 'repo-guide', 'SKILL.md'),
      '---\nname: repo-guide\ndescription: Global shadowed version\n---\nShadowed.',
    );

    const ctxFiles = await discoverContextFiles(subDir, { homeDir: fakeHome });
    // Symlinked global CLAUDE.md must be deduplicated; order is global -> root -> subdir
    expect(ctxFiles.map((f) => [f.scope, path.basename(path.dirname(f.path)), path.basename(f.path)])).toEqual([
      ['global', '.agents', 'AGENTS.md'],
      ['project', path.basename(repoRoot), 'AGENTS.md'],
      ['project', 'app', 'AGENTS.md'],
    ]);

    const { skills, collisions } = await discoverSkills(subDir, { homeDir: fakeHome });
    expect(skills.map((s) => s.name)).toEqual(['codex-helper', 'global-audit', 'repo-guide']);
    expect(skills.find((s) => s.name === 'repo-guide')?.scope).toBe('project');
    expect(skills.find((s) => s.name === 'repo-guide')?.description).toBe(
      'Multi-line repository guidance skill.',
    );
    // Only the true physical duplicate (global repo-guide) should collide; symlink mirror must NOT collide
    expect(collisions).toHaveLength(1);
    expect(collisions[0]?.name).toBe('repo-guide');

    // Explicit /skill resolution expands known skills only and ignores file paths & unknown tokens
    const resolved = await resolveSkillReferences(
      subDir,
      'Please run /global-audit on /usr/bin and /unknown-token with $HOME',
      { skills },
    );
    expect(resolved.references.map((r) => r.skill.name)).toEqual(['global-audit']);
    expect(resolved.augmentedInput).toContain('<activated_skill name="global-audit"');
    expect(resolved.augmentedInput).toContain('Check secrets carefully.');

    // Even when a skill happens to share a name with a leading path segment, `/repo-guide/foo` is NOT expanded
    const pathCollision = await resolveSkillReferences(
      subDir,
      'Inspect /repo-guide/README.md without triggering skill',
      { skills },
    );
    expect(pathCollision.references).toEqual([]);
  });

  it('allows read_file/list_dir on discovered skill roots (read-only) while keeping write_file locked to cwd', async () => {
    const workspaceDir = await makeTempDir('orc-s9-tools-ws-');
    const fakeHome = await makeTempDir('orc-s9-tools-home-');
    const skillDir = path.join(fakeHome, '.agents', 'skills', 'demo-skill');
    const secretOutsideDir = await makeTempDir('orc-s9-tools-outside-');

    await fs.mkdir(path.join(skillDir, 'references'), { recursive: true });
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '# Demo Skill Body');
    await fs.writeFile(path.join(skillDir, 'references', 'checklist.md'), '- Check item A');
    await fs.writeFile(path.join(secretOutsideDir, 'private.txt'), 'TOP_SECRET');
    await fs.symlink(
      path.join(secretOutsideDir, 'private.txt'),
      path.join(skillDir, 'escape-link.txt'),
    );

    const tools = createLocalWorkspaceTools({
      cwd: workspaceDir,
      allowWriteAndExec: true,
      readonlyAllowedRoots: [skillDir],
      homeDir: fakeHome,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = {
      runId: 'r1',
      signal: new AbortController().signal,
      emitUpdate: async () => {},
    };

    // Reading via ~/ path & absolute path inside skill root works
    const readSkill = await byName.get('read_file')!.execute({ path: '~/.agents/skills/demo-skill/SKILL.md' }, ctx);
    expect(readSkill.isError).toBe(false);
    expect(readSkill.content).toContain('# Demo Skill Body');

    const readRef = await byName.get('read_file')!.execute(
      { path: path.join(skillDir, 'references', 'checklist.md') },
      ctx,
    );
    expect(readRef.isError).toBe(false);
    expect(readRef.content).toContain('Check item A');

    const listSkill = await byName.get('list_dir')!.execute({ path: skillDir }, ctx);
    expect(listSkill.isError).toBe(false);
    expect(listSkill.content).toContain('SKILL.md');
    expect(listSkill.content).toContain('references/');

    // Unrelated outside path and symlink escape from inside skill dir are both blocked
    const readOutside = await byName.get('read_file')!.execute(
      { path: path.join(secretOutsideDir, 'private.txt') },
      ctx,
    );
    expect(readOutside.isError).toBe(true);

    const readSymlinkEscape = await byName.get('read_file')!.execute(
      { path: path.join(skillDir, 'escape-link.txt') },
      ctx,
    );
    expect(readSymlinkEscape.isError).toBe(true);
    expect(readSymlinkEscape.content).toContain('escapes');

    // write_file remains strictly confined to workspace cwd (cannot mutate skill directory)
    const writeSkill = await byName.get('write_file')!.execute(
      { path: path.join(skillDir, 'pwn.txt'), content: 'nope' },
      ctx,
    );
    expect(writeSkill.isError).toBe(true);
    expect(writeSkill.content).toContain('escapes workspace root');
  });

  it('loads AGENTS.md + universal skills for native & pi, and universal skills + multi-turn /skill for real ACP', async () => {
    const projectDir = await makeTempDir('orc-s9-real-proj-');
    const fakeHome = await makeTempDir('orc-s9-real-home-');
    const acpLogFile = path.join(projectDir, 'acp-prompts.jsonl');
    const acpScriptPath = path.join(projectDir, 'capture-acp.mjs');

    await fs.writeFile(path.join(projectDir, 'AGENTS.md'), 'PROJECT_AGENTS_MD_MARKER');
    await fs.mkdir(path.join(fakeHome, '.agents', 'skills', 'code-audit'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.agents', 'skills', 'code-audit', 'SKILL.md'),
      '---\nname: code-audit\ndescription: Audit code quality and security\n---\nAUDIT_SKILL_INSTRUCTIONS_V1',
    );
    await fs.writeFile(acpScriptPath, CAPTURING_ACP_SCRIPT, 'utf8');

    const mockServer = await startCapturingOpenAiServer();
    let app: OrcApp | undefined;
    try {
      process.env['ORC_ACP_LOG_FILE'] = acpLogFile;
      app = createOrcApp({
        dbPath: ':memory:',
        homeDir: fakeHome,
        secrets: new MemorySecretStore(),
      });

      app.agents.addProvider({
        id: 'mock-openai',
        name: 'Mock OpenAI',
        kind: 'openai-compatible',
        baseUrl: mockServer.baseUrl,
        apiKey: 'unit-test-key',
        defaultModel: 'gpt-mock',
      });
      app.agents.upsertAcpAgent(
        {
          id: 'capture-acp',
          name: 'Capture ACP',
          enabled: true,
          command: process.execPath,
          args: [acpScriptPath],
          envPassthrough: ['PATH', 'ORC_ACP_LOG_FILE'],
          cwdPolicy: 'workspace',
          initTimeoutMs: 10_000,
          promptTimeoutMs: 15_000,
          idleTimeoutMs: 10_000,
          permission: {
            mode: 'ask',
            allowRead: true,
            allowSearch: true,
            allowFetch: true,
            allowWrite: false,
            allowExecute: false,
          },
        },
        true,
      );

      // 1. Native harness: receives AGENTS.md + <available_skills> in system message and <activated_skill> in user message
      const nativeSession = app.chat.createMainSession({ domainSlug: 'personal', cwd: projectDir });
      const nativeRes = await app.chat.sendMessage({
        sessionId: nativeSession.id,
        input: '/code-audit inspect src/index.ts',
        overrideBinding: { harnessKind: 'native', providerId: 'mock-openai', model: 'gpt-mock' },
      });
      expect(nativeRes.activatedSkills).toEqual(['code-audit']);

      const nativeReq = mockServer.requests[0]!;
      const nativeSys = String(nativeReq.messages.find((m) => m.role === 'system')?.content ?? '');
      const nativeUser = String(nativeReq.messages.find((m) => m.role === 'user')?.content ?? '');
      expect(nativeSys).toContain('PROJECT_AGENTS_MD_MARKER');
      expect(nativeSys).toContain('<available_skills>');
      expect(nativeSys).toContain('code-audit');
      expect(nativeUser).toContain('<activated_skill name="code-audit"');
      expect(nativeUser).toContain('AUDIT_SKILL_INSTRUCTIONS_V1');

      // Persisted SQLite history stays clean (does not embed expanded SKILL.md body)
      const storedNativeMsgs = app.chat.listMessages(nativeSession.id);
      expect(storedNativeMsgs[0]?.content).toBe('/code-audit inspect src/index.ts');
      expect(storedNativeMsgs[0]?.content).not.toContain('AUDIT_SKILL_INSTRUCTIONS_V1');

      // 2. Built-in Pi harness: also receives AGENTS.md + <available_skills> + <activated_skill>
      const piSession = app.chat.createMainSession({ domainSlug: 'personal', cwd: projectDir });
      await app.chat.sendMessage({
        sessionId: piSession.id,
        input: '/code-audit check pi path',
        overrideBinding: { harnessKind: 'pi', providerId: 'mock-openai', model: 'gpt-mock' },
      });

      const piReq = mockServer.requests[1]!;
      const piSys = String(
        piReq.messages.find((m) => m.role === 'system' || m.role === 'developer')?.content ?? '',
      );
      const piUser = JSON.stringify(piReq.messages.find((m) => m.role === 'user')?.content ?? '');
      expect(piSys).toContain('PROJECT_AGENTS_MD_MARKER');
      expect(piSys).toContain('<available_skills>');
      expect(piSys).toContain('code-audit');
      expect(piUser).toContain('AUDIT_SKILL_INSTRUCTIONS_V1');

      // 3. Real ACP harness across 2 turns:
      //    Turn 1 receives <available_skills> without duplicating workspace AGENTS.md
      //    Turn 2 (historyReplayed === true) still receives full <activated_skill> on explicit /code-audit
      const acpSession = app.chat.createMainSession({ domainSlug: 'personal', cwd: projectDir });
      await app.chat.sendMessage({
        sessionId: acpSession.id,
        input: 'Hello ACP first turn',
        overrideBinding: { harnessKind: 'acp', acpAgentId: 'capture-acp' },
      });
      await app.chat.sendMessage({
        sessionId: acpSession.id,
        input: '/code-audit review second turn',
        overrideBinding: { harnessKind: 'acp', acpAgentId: 'capture-acp' },
      });

      const rawLog = await fs.readFile(acpLogFile, 'utf8');
      const acpTurns = rawLog
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { prompt: string });
      expect(acpTurns).toHaveLength(2);
      expect(acpTurns[0]!.prompt).toContain('<available_skills>');
      expect(acpTurns[0]!.prompt).toContain('code-audit');
      expect(acpTurns[0]!.prompt).not.toContain('PROJECT_AGENTS_MD_MARKER');

      expect(acpTurns[1]!.prompt).toContain('<activated_skill name="code-audit"');
      expect(acpTurns[1]!.prompt).toContain('AUDIT_SKILL_INSTRUCTIONS_V1');
    } finally {
      delete process.env['ORC_ACP_LOG_FILE'];
      if (app) await app.close();
      await mockServer.close();
    }
  });

  it('triggers $ for commands only and / for skills at start & inline, avoids early Enter submit for skills, submits $cmd on Enter, colors skill tokens in composer & feed, and resolves direct /skill input', async () => {
    const projectDir = await makeTempDir('orc-s9-tui-proj-');
    const fakeHome = await makeTempDir('orc-s9-tui-home-');

    await fs.mkdir(path.join(projectDir, '.agents', 'skills', 'proj-helper'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.agents', 'skills', 'proj-helper', 'SKILL.md'),
      '---\nname: proj-helper\ndescription: 项目辅助工具\n---\nPROJ_HELPER_BODY',
    );
    await fs.mkdir(path.join(fakeHome, '.agents', 'skills', 'code-audit'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.agents', 'skills', 'code-audit', 'SKILL.md'),
      '---\nname: code-audit\ndescription: 代码审计助手\n---\nCODE_AUDIT_BODY',
    );

    const captured: ExecuteAgentRequest[] = [];
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes('[orc:')) {
        return { text: '{}' };
      }
      captured.push(req);
      return { text: 'Done with skills.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: fakeHome, bridge });
    let ctrl: OrcTuiController | undefined;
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

      const term = new MemoryTerminal(120, 36);
      ctrl = new OrcTuiController(app, {
        cwd: projectDir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      const runPromise = ctrl.run();
      await ctrl.refreshWorkspaceAndDiagnostics();

      // 0. Leading `$` lists built-in commands ONLY (never mixes in `/skill` items)
      term.sendInput('$');
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const cmdPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(cmdPopup).toContain('main');
      expect(cmdPopup).not.toContain('/code-audit');
      expect(cmdPopup).not.toContain('[Skill:');

      // Typing `$code-a` finds no command and closes autocomplete rather than showing skills
      for (const ch of 'code-a') term.sendInput(ch);
      await waitFor(() => !ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      ctrl.composer.editor.setText('');

      // `$main ` triggers argument completion automatically and Tab applies `style orchestrator`
      for (const ch of '$main style o') term.sendInput(ch);
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const argPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(argPopup).toContain('orchestrator');
      term.sendInput('\t');
      await waitFor(() => ctrl.composer.editor.getText() === '$main style orchestrator');
      expect(ctrl.composer.editor.getText()).toBe('$main style orchestrator');

      // Selected `$command` renders with distinct warm amber color (different from `/skill` fuchsia)
      const cmdComposerLines = ctrl.composer.render(120);
      for (const line of cmdComposerLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(120);
      }
      const rawCmdComposer = cmdComposerLines.join('\n');
      expect(rawCmdComposer).toContain('\x1b[38;2;251;191;36m$main\x1b[39m');
      expect(rawCmdComposer).not.toContain('\x1b[38;2;232;121;249m$main\x1b[39m');
      ctrl.composer.editor.setText('');

      // Selecting `$ship` + `/code-audit` in the same composer input distinguishes command vs skill with different colors
      for (const ch of '$sh') term.sendInput(ch);
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      term.sendInput('\t');
      await waitFor(() => ctrl.composer.editor.getText().startsWith('$'));
      const selectedCmdText = ctrl.composer.editor.getText();
      const selectedCmdToken = selectedCmdText.trim().split(/\s+/u)[0]!;
      for (const ch of '/code-a') term.sendInput(ch);
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      term.sendInput('\r');
      await waitFor(() => ctrl.composer.editor.getText().includes('/code-audit '));
      const comboRaw = ctrl.composer.render(120).join('\n');
      expect(comboRaw).toContain(`\x1b[38;2;251;191;36m${selectedCmdToken}\x1b[39m`);
      expect(comboRaw).toContain('\x1b[38;2;232;121;249m/code-audit\x1b[39m');
      ctrl.composer.editor.setText('');

      // 1. Leading `/` opens skills list ONLY (excludes built-in commands)
      term.sendInput('/');
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const allSkillsPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(allSkillsPopup).toContain('/proj-helper');
      expect(allSkillsPopup).toContain('/code-audit');
      expect(allSkillsPopup).not.toContain('main');

      // Filtering `/code-a` + pressing Enter applies `/code-audit ` WITHOUT submitting
      for (const ch of 'code-a') term.sendInput(ch);
      await waitFor(() => {
        if (!ctrl.composer.editor.isShowingAutocomplete()) return false;
        const p = stripAnsi(ctrl.composer.render(120).join('\n'));
        return p.includes('/code-audit') && !p.includes('/proj-helper');
      });
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const popupPlain = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(popupPlain).toContain('/code-audit');
      expect(popupPlain).toContain('[Skill:global]');

      // Press Enter to select the highlighted skill
      term.sendInput('\r');
      await waitFor(
        () =>
          !ctrl.composer.editor.isShowingAutocomplete() &&
          ctrl.composer.editor.getText() === '/code-audit ',
      );
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      expect(ctrl.composer.editor.getText()).toBe('/code-audit ');
      expect(captured).toHaveLength(0); // Did NOT prematurely submit!

      // Composer renders `/code-audit` with distinct vivid fuchsia ANSI color & valid width
      const composerLines = ctrl.composer.render(120);
      for (const line of composerLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(120);
      }
      const rawComposer = composerLines.join('\n');
      expect(rawComposer).toContain('\x1b[38;2;232;121;249m/code-audit\x1b[39m');

      // 2. Inline `$` does NOT open completion; inline `/` filters universal skills & Tab applies `/proj-helper `
      for (const ch of '再配合 $proj') term.sendInput(ch);
      await waitTick();
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);

      // Replace `$proj` with `/proj`
      for (let i = 0; i < 5; i += 1) term.sendInput('\x7f');
      for (const ch of '/proj') term.sendInput(ch);
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const inlinePopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(inlinePopup).toContain('/proj-helper');
      expect(inlinePopup).not.toContain('clear'); // Built-in commands excluded

      term.sendInput('\t');
      await waitFor(() => ctrl.composer.editor.getText() === '/code-audit 再配合 /proj-helper ');
      expect(ctrl.composer.editor.getText()).toBe('/code-audit 再配合 /proj-helper ');

      // Both skills are colored in the composer without breaking CJK width bounds
      const twoSkillLines = ctrl.composer.render(120);
      for (const line of twoSkillLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(120);
      }
      const twoSkillRaw = twoSkillLines.join('\n');
      expect(twoSkillRaw).toContain('\x1b[38;2;232;121;249m/code-audit\x1b[39m');
      expect(twoSkillRaw).toContain('\x1b[38;2;232;121;249m/proj-helper\x1b[39m');

      // Submit the composed message (with /usr/bin and $HOME untouched and not falsely triggering completion)
      for (const ch of '检查 /usr/bin $HOME') term.sendInput(ch);
      await waitTick();
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      term.sendInput('\r');
      await waitFor(
        () =>
          captured.length >= 1 &&
          !ctrl!.isMainRunning() &&
          app.workSessionRunner.getRunningCount() === 0,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]!.input).toContain('CODE_AUDIT_BODY');
      expect(captured[0]!.input).toContain('PROJ_HELPER_BODY');
      expect(captured[0]!.readonlyAllowedRoots?.some((r) => r.includes('code-audit'))).toBe(true);
      expect(captured[0]!.readonlyAllowedRoots?.some((r) => r.includes('proj-helper'))).toBe(true);

      // Feed displays activated skill badge and colored skill tokens in user message
      const feedRaw = ctrl.feed.render(120).join('\n');
      expect(feedRaw).toContain('\x1b[38;2;232;121;249m/code-audit\x1b[39m');
      expect(feedRaw).toContain('\x1b[38;2;232;121;249m/proj-helper\x1b[39m');
      expect(feedRaw).not.toContain('\x1b[38;2;232;121;249m/usr\x1b[39m');
      expect(feedRaw).not.toContain('\x1b[38;2;232;121;249m$HOME\x1b[39m');

      // 3. Built-in command `$clear` + Enter still submits immediately
      for (const ch of '$clear') term.sendInput(ch);
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      term.sendInput('\r');
      await waitFor(() => ctrl.feed.getItems().length === 0);
      expect(ctrl.feed.getItems()).toHaveLength(0);

      // 4. Esc closes `/` skill & `$` command completion cleanly; Backspace from `/zzz` or `$zzz` reopens it
      for (const ch of '/zzz') term.sendInput(ch);
      await waitFor(() => !ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      for (let i = 0; i < 3; i += 1) term.sendInput('\x7f');
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      term.sendInput('\x1b');
      await waitFor(() => !ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      ctrl.composer.editor.setText('');

      for (const ch of '$zzz') term.sendInput(ch);
      await waitFor(() => !ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      for (let i = 0; i < 3; i += 1) term.sendInput('\x7f');
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      term.sendInput('\x1b');
      await waitFor(() => !ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      ctrl.composer.editor.setText('');

      // 5. Typing a path like `src/app` or `price$100` does NOT falsely open completion
      for (const ch of 'check src/app price$100') term.sendInput(ch);
      await waitTick();
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(false);
      ctrl.composer.editor.setText('');

      // 6. Direct `/<skill-name> ...` invokes the skill directly via Main ($orc) turn
      await ctrl.handleSubmit('$orc /code-audit 快速审查');
      await waitFor(
        () =>
          captured.length >= 2 &&
          !ctrl!.isMainRunning() &&
          app.workSessionRunner.getRunningCount() === 0,
      );
      expect(captured).toHaveLength(2);
      expect(captured[1]!.input).toContain('CODE_AUDIT_BODY');

      // 7. Unknown `$cmd` reports clear built-in command hint pointing to `$` commands and `/` skills
      await ctrl.handleSubmit('$nonexistent-cmd');
      const unknownFeed = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(unknownFeed).toContain("Unknown command '$nonexistent-cmd'");
      expect(unknownFeed).toContain('Type $ for commands, / for skills, or $help');

      ctrl.stop();
      await runPromise;
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });

  it('preserves hardware cursor marker, reverse-video cursor cell, CJK width and NO_COLOR in highlightSkillTokensInEditorLine', () => {
    const known = new Set(['taskrail', 'way2fix']);

    // Cursor placed right on 't' inside `/taskrail`
    const lineWithCursor = `中文 /${CURSOR_MARKER}\x1b[7mt\x1b[0maskrail 和 /taskrail/sub 与 /unknown`;
    const highlighted = highlightSkillTokensInEditorLine(lineWithCursor, known);

    expect(highlighted).toContain(CURSOR_MARKER);
    expect(highlighted).toContain('\x1b[7m\x1b[1m\x1b[38;2;232;121;249mt\x1b[39m\x1b[22m\x1b[0m');
    expect(highlighted).toContain('\x1b[38;2;232;121;249m/\x1b[39m');
    expect(highlighted).toContain('\x1b[38;2;232;121;249maskrail\x1b[39m');
    expect(highlighted).not.toContain('\x1b[38;2;232;121;249m/taskrail\x1b[39m/sub');
    expect(highlighted).not.toContain('\x1b[38;2;232;121;249m/unknown');
    expect(visibleWidth(highlighted)).toBe(visibleWidth(lineWithCursor));
    expect(stripAnsi(highlighted)).toBe(stripAnsi(lineWithCursor));

    // Respects NO_COLOR
    process.env['NO_COLOR'] = '1';
    const noColorOut = highlightSkillTokensInEditorLine(`/taskrail \x1b[7m \x1b[0m`, known);
    expect(noColorOut).not.toContain('\x1b[38;2;');
    expect(visibleWidth(noColorOut)).toBe(visibleWidth(`/taskrail \x1b[7m \x1b[0m`));
  });

  it('distinguishes $command, /skill, and @role tokens with different colors while guarding non-commands and cursor state', () => {
    const knownSkills = new Set(['taskrail', 'way2fix']);
    const commandNames = new Set(['ship', 'tpl:review', '1']);

    // 1. Combined line: $command (warm amber), /skill (vivid fuchsia), @role (cool cyan)
    const combo = '$ship /way2fix @council 修一下 $ship 与 $unknown';
    const colored = highlightSkillTokensInEditorLine(combo, knownSkills, { commandNames });
    expect(colored).toContain('\x1b[1m\x1b[38;2;251;191;36m$ship\x1b[39m\x1b[22m');
    expect(colored).toContain('\x1b[1m\x1b[38;2;232;121;249m/way2fix\x1b[39m\x1b[22m');
    expect(colored).toContain('\x1b[1m\x1b[38;2;56;189;248m@council\x1b[39m\x1b[22m');
    // Second inline `$ship` and `$unknown` remain unstyled
    expect(colored.match(/38;2;251;191;36m/gu)?.length).toBe(1);
    expect(colored).not.toContain('38;2;251;191;36m$unknown');
    expect(visibleWidth(colored)).toBe(visibleWidth(combo));
    expect(stripAnsi(colored)).toBe(combo);

    // 2. Cursor inside `$command` preserves hardware cursor marker, reverse-video cell & width
    const cmdWithCursor = `$s${CURSOR_MARKER}\x1b[7mh\x1b[0mip /taskrail`;
    const cursorColored = highlightSkillTokensInEditorLine(cmdWithCursor, knownSkills, { commandNames });
    expect(cursorColored).toContain(CURSOR_MARKER);
    expect(cursorColored).toContain('\x1b[7m\x1b[1m\x1b[38;2;251;191;36mh\x1b[39m\x1b[22m\x1b[0m');
    expect(cursorColored).toContain('\x1b[38;2;251;191;36m$s\x1b[39m');
    expect(cursorColored).toContain('\x1b[38;2;251;191;36mip\x1b[39m');
    expect(cursorColored).toContain('\x1b[38;2;232;121;249m/taskrail\x1b[39m');
    expect(visibleWidth(cursorColored)).toBe(visibleWidth(cmdWithCursor));
    expect(stripAnsi(cursorColored)).toBe(stripAnsi(cmdWithCursor));

    // 3. Dynamic prompt templates, inbox quick-action IDs, and case-insensitive commands
    const tplColored = highlightSkillTokensInPlainText('$TPL:REVIEW /taskrail', knownSkills, (s) => s, {
      commandNames,
    });
    expect(tplColored).toContain('\x1b[38;2;251;191;36m$TPL:REVIEW\x1b[39m');
    expect(tplColored).toContain('\x1b[38;2;232;121;249m/taskrail\x1b[39m');

    const quickColored = highlightSkillTokensInEditorLine('$1 确认合并', knownSkills, { commandNames });
    expect(quickColored).toContain('\x1b[38;2;251;191;36m$1\x1b[39m');

    // 4. Non-first lines (allowCommandAtLineStart: false) skip `$command` while keeping `/skill`
    const line2 = highlightSkillTokensInEditorLine('$ship /taskrail', knownSkills, {
      commandNames,
      allowCommandAtLineStart: false,
    });
    expect(line2).not.toContain('38;2;251;191;36m');
    expect(line2).toContain('\x1b[38;2;232;121;249m/taskrail\x1b[39m');

    // 5. Rejects `$ship/sub`, `$100`, and respects NO_COLOR
    expect(highlightSkillTokensInEditorLine('$ship/sub', knownSkills, { commandNames })).not.toContain(
      '38;2;251;191;36m',
    );
    expect(highlightSkillTokensInEditorLine('$100 预算', knownSkills, { commandNames })).not.toContain(
      '38;2;251;191;36m',
    );

    process.env['NO_COLOR'] = '1';
    const noColorCmd = highlightSkillTokensInEditorLine('$ship /taskrail', knownSkills, { commandNames });
    expect(noColorCmd).not.toContain('\x1b[38;2;');
  });

  it('filters ACP-advertised commands that collide with discovered skills out of $ completion, submission, and busy queue while keeping non-skill ACP commands', async () => {
    const projectDir = await makeTempDir('orc-s9-acp-skill-proj-');
    const fakeHome = await makeTempDir('orc-s9-acp-skill-home-');

    await fs.mkdir(path.join(projectDir, '.agents', 'skills', 'project-ask'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.agents', 'skills', 'project-ask', 'SKILL.md'),
      '---\nname: project-ask\ndescription: 项目知识库问答\n---\nPROJECT_ASK_BODY',
    );
    await fs.mkdir(path.join(fakeHome, '.agents', 'skills', 'taskflow'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.agents', 'skills', 'taskflow', 'SKILL.md'),
      '---\nname: taskflow\ndescription: 代码执行与 worktree 隔离\n---\nTASKFLOW_BODY',
    );

    // 1. Direct helper & OrcAutocompleteProvider filtering (handles leading `/` and case differences)
    const acpPayload = [
      { name: '/taskflow', description: '代码执行与 worktree 隔离' },
      { name: 'PROJECT-ASK', description: '项目知识库问答' },
      { name: '/compact', description: 'Compact conversation history' },
      { name: '  /  ', description: 'Malformed empty command' },
    ];
    const discovered = (await discoverSkills(projectDir, { homeDir: fakeHome })).skills;
    expect(filterNonSkillAcpCommands(acpPayload, discovered).map((c) => c.name)).toEqual([
      '/compact',
    ]);

    const ac = new OrcAutocompleteProvider({
      cwd: projectDir,
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: acpPayload,
      skills: discovered,
      domainSlugs: ['personal'],
      sessionCodes: [],
      taskKeys: [],
      providerIds: ['openai'],
    });
    const signal = new AbortController().signal;
    const dollarTask = await ac.getSuggestions(['$task'], 0, '$task'.length, { signal });
    const dollarTaskValues = (dollarTask?.items ?? []).map((i) => i.value);
    expect(dollarTaskValues).toContain('task');
    expect(dollarTaskValues).not.toContain('taskflow');
    expect(dollarTaskValues).not.toContain('PROJECT-ASK');

    const dollarCompact = await ac.getSuggestions(['$comp'], 0, '$comp'.length, { signal });
    expect(dollarCompact?.items.some((i) => i.value === 'compact' && i.description?.includes('[ACP]'))).toBe(
      true,
    );

    const slashTask = await ac.getSuggestions(['/task'], 0, '/task'.length, { signal });
    expect(slashTask?.items.some((i) => i.value === 'taskflow')).toBe(true);
    expect(slashTask?.items.some((i) => i.value === 'compact')).toBe(false);

    // 2. End-to-end TUI controller: agent.commands_updated, $ completion, direct submit, /skill submit, and busy queue
    const captured: ExecuteAgentRequest[] = [];
    const busyTurnEntered = createDeferred<void>();
    const busyTurnRelease = createDeferred<void>();
    const bridge = new FakeBridge(async (req, idx) => {
      captured.push(req);
      if (idx === 0) {
        await req.onEvent?.({
          type: 'agent.commands_updated',
          runId: `fake_run_${idx}`,
          timestamp: new Date().toISOString(),
          commands: acpPayload,
        });
      }
      if (req.input.includes('HOLD_BUSY_TURN')) {
        busyTurnEntered.resolve();
        await busyTurnRelease.promise;
      }
      return { text: `ok:${idx}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: fakeHome, bridge });
    let ctrl: OrcTuiController | undefined;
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

      const term = new MemoryTerminal(120, 36);
      ctrl = new OrcTuiController(app, {
        cwd: projectDir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      const runPromise = ctrl.run();
      await ctrl.refreshWorkspaceAndDiagnostics();

      // Seed ACP commands via real agent.commands_updated event on turn 0 ($orc direct Main turn)
      await ctrl.handleSubmit('$orc hello');
      expect(captured).toHaveLength(1);

      // Typing `$task` lists built-in `task` but never leaks ACP-advertised `taskflow` or `project-ask`
      for (const ch of '$task') term.sendInput(ch);
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const taskPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(taskPopup).toContain('task');
      expect(taskPopup).not.toContain('taskflow');
      expect(taskPopup).not.toContain('project-ask');
      expect(taskPopup).not.toContain('PROJECT-ASK');
      ctrl.composer.editor.setText('');

      // Typing `$comp` still surfaces genuine non-skill ACP command `compact`
      for (const ch of '$comp') term.sendInput(ch);
      await waitFor(() => ctrl.composer.editor.isShowingAutocomplete());
      expect(ctrl.composer.editor.isShowingAutocomplete()).toBe(true);
      const compactPopup = stripAnsi(ctrl.composer.render(120).join('\n'));
      expect(compactPopup).toContain('compact');
      expect(compactPopup).toContain('[ACP]');
      ctrl.composer.editor.setText('');

      // Direct `$taskflow` submission is rejected instead of forwarding `/taskflow`
      await ctrl.handleSubmit('$taskflow do something');
      expect(captured).toHaveLength(1);
      const afterSkillCmd = stripAnsi(ctrl.feed.render(120).join('\n'));
      expect(afterSkillCmd).toContain("Unknown command '$taskflow'");

      // Direct `$compact` submission still forwards `/compact` to the agent
      await ctrl.handleSubmit('$compact now');
      expect(captured).toHaveLength(2);
      expect(captured[1]!.input).toBe('/compact now');

      // Direct `/taskflow` still triggers the universal skill (in Main via $orc or background WorkSession)
      await ctrl.handleSubmit('$orc /taskflow execute');
      await waitFor(
        () =>
          captured.length >= 3 &&
          !ctrl!.isMainRunning() &&
          app.workSessionRunner.getRunningCount() === 0,
      );
      expect(captured).toHaveLength(3);
      expect(captured[2]!.input).toContain('TASKFLOW_BODY');

      // While busy: `$taskflow` is rejected as unknown (not queued), while `$compact` is queued and executed
      const busyTurn = ctrl.handleSubmit('$orc HOLD_BUSY_TURN');
      await busyTurnEntered.promise;
      await ctrl.handleSubmit('$taskflow while busy');
      await ctrl.handleSubmit('$compact queued');
      expect(stripAnsi(ctrl.feed.render(120).join('\n'))).toContain("Unknown command '$taskflow'");
      busyTurnRelease.resolve();
      await busyTurn;
      await waitFor(() => captured.length >= 5);

      expect(captured).toHaveLength(5);
      expect(captured[4]!.input).toBe('/compact queued');

      ctrl.stop();
      await runPromise;
    } finally {
      ctrl?.stop();
      await app.close();
    }
  });
});
