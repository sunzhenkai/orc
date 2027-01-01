import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import {
  probeAcpAgentCommands,
  resolveAcpNativeReviewCommand,
} from '../src/adapters/acp/acp-review.js';
import {
  createReadonlyReviewTools,
  inspectGitRepo,
  loadReviewDiffSnapshot,
  previewGitReview,
} from '../src/adapters/git/git-review-adapter.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ReviewDisambiguationError, ReviewEmptyScopeError } from '../src/app/review-service.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission, OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import {
  findMissingReviewEvidence,
  parseReviewCommandArgs,
  parseReviewModelOutput,
  renderReviewFullMarkdown,
  renderReviewSummaryMarkdown,
  updateReviewIndexMarkdown,
  type ReviewReport,
} from '../src/domain/review.js';
import { isReadOnlyOrcSlashCommand } from '../src/plugins/orc-control-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function initGitRepo(prefix = 'orc-review-repo-'): Promise<string> {
  const dir = await makeTempDir(prefix);
  await git(dir, 'init', '-b', 'main');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test Reviewer');
  return dir;
}

async function writeRepoFile(repoDir: string, rel: string, content: string | Buffer): Promise<void> {
  const full = path.join(repoDir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
}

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

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function setupAppWithProvidersAndAcp(orcHome: string, repoDir: string, bridge: FakeBridge) {
  const app = createOrcApp({ orcHome, bridge });
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
  });
  app.agents.updateHarnixSettings({
    defaultKind: 'native',
    native: { providerInstanceId: 'openai', model: 'gpt-4o' },
    acp: {
      defaultAgentId: 'codex',
      agents: {
        codex: {
          id: 'codex',
          name: 'Codex',
          command: 'codex-acp',
          args: [],
          enabled: true,
          envPassthrough: ['PATH'],
          permission: { allowRead: true, allowWrite: false, allowExecute: false },
          initTimeoutMs: 5000,
          promptTimeoutMs: 0,
          idleTimeoutMs: 120000,
        },
        'claude-code': {
          id: 'claude-code',
          name: 'Claude Code',
          command: 'claude-agent-acp',
          args: [],
          enabled: true,
          envPassthrough: ['PATH'],
          permission: { allowRead: true, allowWrite: false, allowExecute: false },
          initTimeoutMs: 5000,
          promptTimeoutMs: 0,
          idleTimeoutMs: 120000,
        },
        kimi: {
          id: 'kimi',
          name: 'Kimi',
          command: 'kimi',
          args: ['acp'],
          enabled: true,
          envPassthrough: ['PATH'],
          permission: { allowRead: true, allowWrite: false, allowExecute: false },
          initTimeoutMs: 5000,
          promptTimeoutMs: 0,
          idleTimeoutMs: 120000,
        },
      },
    },
  });
  app.domains.update('default', { defaultCwd: repoDir });
  return app;
}

describe('s40: first-class review command (builtin way2cr + ACP native review)', () => {
  it('parses review command arguments, normalizes P0-P3 findings, checks evidence, and never misreports unparsed ACP prose as No findings', () => {
    expect(parseReviewCommandArgs('')).toEqual({ action: 'run', interactive: true });
    expect(parseReviewCommandArgs('inspect --cwd /tmp/repo')).toEqual({
      action: 'inspect',
      cwd: '/tmp/repo',
    });
    expect(parseReviewCommandArgs('probe --agent acp:codex')).toEqual({
      action: 'probe',
      agentSpec: 'acp:codex',
    });
    expect(parseReviewCommandArgs('prefs engine acp save on')).toEqual({
      action: 'prefs',
      subAction: 'set',
      defaultEngine: 'acp',
      saveByDefault: true,
    });
    expect(
      parseReviewCommandArgs(
        'uncommitted --engine builtin --agent role:oracle --effort high --save -b "Check auth guards"',
      ),
    ).toEqual({
      action: 'run',
      interactive: false,
      mode: 'uncommitted',
      engine: 'builtin',
      agentSpec: 'role:oracle',
      effort: 'high',
      save: true,
      contextNote: 'Check auth guards',
    });
    expect(parseReviewCommandArgs('origin/main..HEAD --full')).toEqual({
      action: 'run',
      interactive: false,
      mode: 'range',
      fromRef: 'origin/main',
      toRef: 'HEAD',
      full: true,
    });
    expect(() => parseReviewCommandArgs('--engine invalid')).toThrow(/Invalid review engine/u);

    // Structured JSON normalization + P0/P1 evidence enforcement
    const structured = parseReviewModelOutput(
      [
        'Analysis complete.',
        '```json',
        JSON.stringify({
          status: 'complete',
          message: 'builtin review: 3 findings',
          comments: [
            {
              path: 'src/b.ts',
              start_line: 30,
              severity: 'low',
              content: 'Minor naming improvement',
            },
            {
              path: 'src/auth.ts',
              start_line: 12,
              end_line: 18,
              priority: 'P0',
              title: 'Auth bypass on empty token',
              content: 'Empty Bearer header passes token check and grants admin role.',
              evidence: { level: 'traced', detail: 'src/router.ts:22 -> src/auth.ts:12' },
              suggestion_code: 'if (!token) throw new UnauthorizedError();',
            },
            {
              path: 'src/cache.ts',
              start_line: 55,
              priority: 'P1',
              content: 'Race condition on cache refresh without lock',
            },
          ],
          warnings: [],
        }),
        '```',
      ].join('\n'),
      'builtin',
    );
    expect(structured.structuredParsed).toBe(true);
    expect(structured.findings.map((f) => f.priority)).toEqual(['P0', 'P1', 'P3']);
    const missing = findMissingReviewEvidence(structured.findings);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('[P1]');

    // Free-form ACP prose describing a real bug MUST NOT be misclassified as No findings
    const freeformAcp = parseReviewModelOutput(
      'I found a potential null pointer dereference in `src/handler.ts` around line 88 when `req.user` is undefined.',
      'acp',
    );
    expect(freeformAcp.structuredParsed).toBe(false);
    expect(freeformAcp.explicitNoFindings).toBe(false);
    expect(freeformAcp.findings).toEqual([]);
    expect(freeformAcp.warnings[0]).toMatch(/free-form output/iu);

    const mockProseReport: ReviewReport = {
      engine: 'acp',
      acpCommand: '/review',
      status: 'complete',
      sessionId: 'review_acp_1',
      agentRef: 'acp:codex',
      meta: {
        repo: 'demo',
        gitRoot: '/tmp/demo',
        mode: 'uncommitted',
        date: '2026-12-25',
        changeName: 'demo-main-uncommitted',
        branch: 'main',
        defaultBranch: 'main',
        guidelines: [],
        reviewableFiles: 1,
        excludedFiles: 0,
        insertions: 5,
        deletions: 1,
      },
      summary: {
        filesReviewed: 1,
        findings: 0,
        counts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
        missingEvidence: [],
        durationMs: 120,
      },
      findings: [],
      warnings: freeformAcp.warnings,
      message: 'acp review (/review)',
      rawOutput:
        'I found a potential null pointer dereference in `src/handler.ts` around line 88 when `req.user` is undefined.',
      structuredParsed: false,
      explicitNoFindings: false,
    };
    const proseSummary = renderReviewSummaryMarkdown(mockProseReport);
    expect(proseSummary).not.toContain('No findings.');
    expect(proseSummary).toContain('### Native ACP Review Output');
    expect(proseSummary).toContain('null pointer dereference');

    // Explicit no-findings with [verified] checks
    const cleanOut = parseReviewModelOutput(
      '```json\n{"comments":[],"warnings":["[verified] src/auth.ts:12 callers checked"]}\n```',
      'builtin',
    );
    expect(cleanOut.structuredParsed).toBe(true);
    expect(cleanOut.explicitNoFindings).toBe(true);

    // Markdown tagged finding extraction
    const tagged = parseReviewModelOutput(
      '- [P1] Unbounded retry loop — `src/worker.ts:44-52`',
      'acp',
    );
    expect(tagged.structuredParsed).toBe(true);
    expect(tagged.findings).toHaveLength(1);
    expect(tagged.findings[0]?.path).toBe('src/worker.ts');
    expect(tagged.findings[0]?.start_line).toBe(44);
    expect(tagged.findings[0]?.end_line).toBe(52);

    // Full markdown + idempotent INDEX update
    const fullMd = renderReviewFullMarkdown(mockProseReport);
    expect(fullMd).toContain('acp_command: /review');
    const idx1 = updateReviewIndexMarkdown(
      undefined,
      mockProseReport,
      '2026-12-25/demo-main-uncommitted/review.md',
    );
    const idx2 = updateReviewIndexMarkdown(
      idx1,
      mockProseReport,
      '2026-12-25/demo-main-uncommitted/review.md',
    );
    expect(idx2.split('demo-main-uncommitted').length - 1).toBe(3); // change + link text + link url (single row)
  });

  it('inspects and previews real git scopes (unborn HEAD, exclusions, ask gate, ref-accurate guidelines, readonly git tools, injection defense)', async () => {
    // 1. Unborn HEAD (zero commits) + binary / lockfile / generated exclusions
    const unbornRepo = await initGitRepo('orc-review-unborn-');
    await writeRepoFile(unbornRepo, 'src/index.ts', 'export const x = 1;\n');
    await git(unbornRepo, 'add', 'src/index.ts');
    await writeRepoFile(unbornRepo, 'src/extra.ts', 'export const y = 2;\n');
    await writeRepoFile(unbornRepo, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    await writeRepoFile(unbornRepo, 'dist/app.min.js', 'console.log(1);');
    await writeRepoFile(unbornRepo, 'assets/raw.dat', Buffer.from([0x89, 0x50, 0x00, 0x47]));

    const unbornInspect = await inspectGitRepo(unbornRepo);
    expect(unbornInspect.hasCommits).toBe(false);
    expect(unbornInspect.recommendation).toBe('uncommitted');

    const unbornPreview = await previewGitReview(unbornRepo, { mode: 'uncommitted' });
    expect(unbornPreview.reviewableFiles.map((f) => f.path).sort()).toEqual([
      'src/extra.ts',
      'src/index.ts',
    ]);
    const excludedByPath = new Map(unbornPreview.excludedFiles.map((f) => [f.path, f.reason]));
    expect(excludedByPath.get('pnpm-lock.yaml')).toBe('lockfile');
    expect(excludedByPath.get('dist/app.min.js')).toBe('generated');
    expect(excludedByPath.get('assets/raw.dat')).toBe('binary/media');

    // 2. Repo with commits, feature branch, ask disambiguation, and ref-accurate AGENTS.md
    const repo = await initGitRepo('orc-review-full-');
    await writeRepoFile(repo, 'AGENTS.md', '# Baseline Rules\n- Never swallow errors.\n');
    await writeRepoFile(repo, 'src/math.ts', 'export function add(a: number, b: number) { return a + b; }\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'init');

    const cleanInspect = await inspectGitRepo(repo);
    expect(cleanInspect.recommendation).toBe('nothing');
    expect(cleanInspect.guidelines).toEqual(['AGENTS.md']);

    await git(repo, 'checkout', '-b', 'feat/mul');
    await writeRepoFile(
      repo,
      'AGENTS.md',
      '# Feature Commit Rules\n- Always validate finite numbers.\n',
    );
    await writeRepoFile(
      repo,
      'src/math.ts',
      'export function add(a: number, b: number) { return a + b; }\nexport function mul(a: number, b: number) { return a * b; }\n',
    );
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'feat: add mul');
    const featSha = await git(repo, 'rev-parse', '--short', 'HEAD');

    const branchOnlyInspect = await inspectGitRepo(repo);
    expect(branchOnlyInspect.recommendation).toBe('default-branch');
    expect(branchOnlyInspect.aheadOfDefault).toBe(1);

    // Dirty working tree on top of branch commit -> MUST recommend 'ask'
    await writeRepoFile(repo, 'AGENTS.md', '# Dirty Local Rule\n');
    await writeRepoFile(repo, 'src/wip.ts', 'export const wip = true;\n');
    const askInspect = await inspectGitRepo(repo);
    expect(askInspect.recommendation).toBe('ask');
    expect(askInspect.dirty).toBe(true);
    expect(askInspect.aheadOfDefault).toBe(1);

    // Commit mode reads AGENTS.md from the commit ref, NOT dirty working tree
    const commitPreview = await previewGitReview(repo, { mode: 'commit', commit: featSha });
    const commitSnap = await loadReviewDiffSnapshot(commitPreview);
    expect(commitSnap.guidelines[0]?.content).toContain('Feature Commit Rules');
    expect(commitSnap.guidelines[0]?.content).not.toContain('Dirty Local Rule');
    expect(commitSnap.diffText).toContain('export function mul');

    // Injection & traversal defense
    await expect(
      previewGitReview(repo, { mode: 'commit', commit: '--all' }),
    ).rejects.toThrow(/rejected/u);
    const tools = createReadonlyReviewTools(repo, commitPreview);
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    const ctx = { cwd: repo, signal: new AbortController().signal };

    const traversal = await toolMap.get('git_show_file')!.execute({ path: '../etc/passwd' }, ctx);
    expect(traversal.isError).toBe(true);
    expect(traversal.content).toMatch(/escapes repository root/u);

    const badRef = await toolMap
      .get('git_show_file')!
      .execute({ path: 'src/math.ts', ref: '--evil' }, ctx);
    expect(badRef.isError).toBe(true);

    const grepRes = await toolMap.get('git_grep')!.execute({ pattern: 'export function mul' }, ctx);
    expect(grepRes.isError).toBe(false);
    expect(grepRes.content).toContain('src/math.ts');

    const diffRes = await toolMap.get('git_review_diff')!.execute({ path: 'src/math.ts' }, ctx);
    expect(diffRes.isError).toBe(false);
    expect(diffRes.content).toContain('+export function mul');
  });

  it('probes real ACP available_commands_update over JSON-RPC stdio and resolves native review commands without silent fallback', async () => {
    const tmp = await makeTempDir('orc-mock-acp-');
    const mockScript = path.join(tmp, 'mock-acp-agent.mjs');
    await fs.writeFile(
      mockScript,
      [
        "import readline from 'node:readline';",
        'const mode = process.argv[2] || "with-review";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0.0" } } });',
        '  } else if (msg.method === "session/new") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_1" } });',
        '    const cmds = mode === "with-review"',
        '      ? [{ name: "review", description: "Review changes" }, { name: "review-branch", description: "Review branch" }, { name: "review-commit", description: "Review commit" }, { name: "init", description: "Init" }]',
        '      : [{ name: "init", description: "Init" }, { name: "compact", description: "Compact" }];',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_1", update: { sessionUpdate: "available_commands_update", availableCommands: cmds } } });',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const probedWithReview = await probeAcpAgentCommands({
      command: process.execPath,
      args: [mockScript, 'with-review'],
      cwd: tmp,
      envPassthrough: ['PATH'],
    });
    expect(probedWithReview.ok).toBe(true);
    expect(probedWithReview.commands.map((c) => c.name)).toEqual([
      'review',
      'review-branch',
      'review-commit',
      'init',
    ]);

    const dummyPreview = {
      gitRoot: tmp,
      repoName: 'demo',
      mode: 'default-branch' as const,
      branch: 'feat/x',
      defaultBranch: 'main',
      comparisonRef: 'origin/main',
      fromRef: 'origin/main',
      toRef: 'HEAD',
      mergeBase: 'abc1234',
      guidelines: ['AGENTS.md'],
      reviewableFiles: [{ path: 'src/a.ts', status: 'M', insertions: 3, deletions: 1 }],
      excludedFiles: [],
      summary: { reviewable: 1, excluded: 0, insertions: 3, deletions: 1 },
    };

    const resolvedBranch = resolveAcpNativeReviewCommand({
      acpAgentId: 'codex',
      advertisedCommands: probedWithReview.commands,
      discoverySourceHint: 'probed_commands',
      preview: dummyPreview,
    });
    expect(resolvedBranch.supported).toBe(true);
    expect(resolvedBranch.commandName).toBe('/review-branch');
    expect(resolvedBranch.invocation).toBe('/review-branch origin/main');
    expect(resolvedBranch.discoverySource).toBe('probed_commands');

    // Non-review ACP agent: explicitly advertised commands without review MUST fail cleanly
    const probedWithoutReview = await probeAcpAgentCommands({
      command: process.execPath,
      args: [mockScript, 'no-review'],
      cwd: tmp,
      envPassthrough: ['PATH'],
    });
    expect(probedWithoutReview.ok).toBe(true);
    const rejected = resolveAcpNativeReviewCommand({
      acpAgentId: 'codex',
      advertisedCommands: probedWithoutReview.commands,
      discoverySourceHint: 'probed_commands',
      preview: dummyPreview,
    });
    expect(rejected.supported).toBe(false);
    expect(rejected.reason).toContain('does not expose a built-in native review command');
    expect(rejected.reason).toContain('/init, /compact');

    // Known adapter fallback when probe returned empty commands (lazy push)
    const knownClaude = resolveAcpNativeReviewCommand({
      acpAgentId: 'claude-code',
      advertisedCommands: [],
      preview: { ...dummyPreview, mode: 'commit', commit: 'deadbee' },
    });
    expect(knownClaude.supported).toBe(true);
    expect(knownClaude.commandName).toBe('/code-review');
    expect(knownClaude.invocation).toContain('deadbee');
    expect(knownClaude.invocation).not.toContain('--fix');
    expect(knownClaude.invocation).not.toContain('--comment');
    expect(knownClaude.discoverySource).toBe('known_adapter');

    // Unknown adapter with empty commands fails explicitly
    const unknownRejected = resolveAcpNativeReviewCommand({
      acpAgentId: 'kimi',
      advertisedCommands: [],
      preview: dummyPreview,
    });
    expect(unknownRejected.supported).toBe(false);
  });

  it('executes builtin and acp reviews via ReviewService with strict readonly isolation, presets/roles, save artifacts, and disambiguation', async () => {
    const repo = await initGitRepo('orc-review-svc-');
    await writeRepoFile(repo, 'AGENTS.md', '# Rules\n- Always close handles.\n');
    await writeRepoFile(repo, 'src/app.ts', 'export const v = 1;\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'init');
    await writeRepoFile(repo, 'src/app.ts', 'export const v = 2;\nexport const leaked = true;\n');

    const orcHome = await makeTempDir('orc-review-home-');
    const bridge = new FakeBridge(async (req) => {
      if (req.binding.harnessKind === 'acp') {
        return {
          text: 'Potential leak: `leaked` flag is never cleared on shutdown in src/app.ts.',
        };
      }
      return {
        text: [
          'Done.',
          '```json',
          JSON.stringify({
            status: 'complete',
            comments: [
              {
                path: 'src/app.ts',
                start_line: 2,
                priority: 'P1',
                title: 'Resource handle not closed',
                content: 'Leaked flag violates AGENTS.md handle closure rule.',
                evidence: { level: 'traced', detail: 'src/app.ts:2' },
              },
            ],
            warnings: [],
          }),
          '```',
        ].join('\n'),
      };
    });
    bridge.setCachedAcpCommands('codex', [
      { name: 'review', description: 'Native review' },
      { name: 'review-branch', description: 'Branch review' },
    ]);
    bridge.setProbeAcpCommandsResult('kimi', {
      ok: true,
      commands: [{ name: 'init', description: 'Init' }],
    });

    const app = setupAppWithProvidersAndAcp(orcHome, repo, bridge);
    try {
      // Save a preset and bind oracle role
      app.agents.saveAgentPreset({
        id: 'fast-rev',
        binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o-mini' },
        reasoningEffort: 'low',
      });
      app.roles.setRoleBinding('oracle', {
        harnessKind: 'native',
        providerId: 'openai',
        model: 'gpt-4o',
      });

      // 1. Builtin review with preset + --save
      const builtinReport = await app.review.runReview({
        engine: 'builtin',
        agentSpec: 'fast-rev',
        save: true,
        contextNote: 'Check resource cleanup',
      });
      expect(builtinReport.engine).toBe('builtin');
      expect(builtinReport.model).toBe('gpt-4o-mini');
      expect(builtinReport.reasoningEffort).toBe('low');
      expect(builtinReport.findings).toHaveLength(1);
      expect(builtinReport.summary.counts.P1).toBe(1);
      expect(builtinReport.summary.missingEvidence).toEqual([]);
      expect(builtinReport.savedFiles).toBeDefined();

      // Verify readonly isolation, injected git tools, guidelines in prompt, and session cleanup
      const call0 = bridge.calls[0]!;
      expect(call0.binding.permissionMode).toBe('readonly');
      expect(call0.extraTools?.map((t) => t.name).sort()).toEqual([
        'git_grep',
        'git_review_diff',
        'git_show_file',
      ]);
      expect(call0.toolTierResolver?.('git_grep')).toBe('readonly');
      expect(call0.input).toContain('Always close handles.');
      expect(call0.input).toContain('Check resource cleanup');
      expect(bridge.closedSessions).toContain(call0.sessionId);

      // Verify persisted artifacts exist under orcHome (without polluting the reviewed git repo)
      const savedReview = await fs.readFile(
        path.resolve(repo, builtinReport.savedFiles!.reviewPath),
        'utf8',
      );
      expect(savedReview).toContain('Resource handle not closed');
      const savedIndex = await fs.readFile(
        path.resolve(repo, builtinReport.savedFiles!.indexPath),
        'utf8',
      );
      expect(savedIndex).toContain(builtinReport.meta.changeName);
      expect(builtinReport.savedFiles!.outDir).not.toContain(path.join(repo, 'docs', 'reviews'));
      await expect(fs.access(path.join(repo, 'docs', 'reviews'))).rejects.toThrow();

      // 2. Builtin review via role:oracle
      const oracleReport = await app.review.runReview({
        engine: 'builtin',
        agentSpec: 'role:oracle',
      });
      expect(oracleReport.model).toBe('gpt-4o');

      // 3. ACP native review via acp:codex (free-form prose preserved verbatim)
      const acpReport = await app.review.runReview({
        engine: 'acp',
        agentSpec: 'acp:codex',
        mode: 'uncommitted',
      });
      expect(acpReport.engine).toBe('acp');
      expect(acpReport.acpCommand).toBe('/review');
      expect(acpReport.structuredParsed).toBe(false);
      expect(acpReport.explicitNoFindings).toBe(false);
      expect(acpReport.rawOutput).toContain('Potential leak');
      const acpCall = bridge.calls[bridge.calls.length - 1]!;
      expect(acpCall.binding.permissionMode).toBe('readonly');
      expect(acpCall.input).toBe('/review');
      expect(bridge.closedSessions).toContain(acpCall.sessionId);

      // 4. ACP engine errors explicitly on non-ACP target and unsupported ACP agent
      await expect(
        app.review.runReview({ engine: 'acp', agentSpec: 'native:openai@gpt-4o' }),
      ).rejects.toThrow(/requires an ACP agent/u);
      await expect(
        app.review.runReview({ engine: 'acp', agentSpec: 'acp:kimi', mode: 'uncommitted' }),
      ).rejects.toThrow(/does not expose a built-in native review command/u);

      // 5. Preferences persistence
      expect(app.review.getPreferences().defaultEngine).toBeUndefined();
      const updatedPrefs = app.review.updatePreferences({
        defaultEngine: 'acp',
        saveByDefault: true,
      });
      expect(updatedPrefs).toEqual({ defaultEngine: 'acp', saveByDefault: true });
      expect(app.review.resetPreferences()).toEqual({ saveByDefault: false });

      // 6. Disambiguation error when both branch commits AND dirty changes exist
      await git(repo, 'checkout', '-b', 'feat/ambig');
      await writeRepoFile(repo, 'src/committed.ts', 'export const c = 1;\n');
      await git(repo, 'add', 'src/committed.ts');
      await git(repo, 'commit', '-m', 'add committed');
      await expect(app.review.runReview({})).rejects.toBeInstanceOf(ReviewDisambiguationError);

      // 7. Empty scope error on clean repo on main
      await git(repo, 'checkout', '--', 'src/app.ts');
      await git(repo, 'checkout', 'main');
      await expect(app.review.runReview({})).rejects.toBeInstanceOf(ReviewEmptyScopeError);
    } finally {
      await app.close();
    }
  });

  it('supports CLI (orc review), REPL ($review), TUI ($review pickers + autocomplete + busy queue), and orc-control readonly checks', async () => {
    const repo = await initGitRepo('orc-review-ui-');
    await writeRepoFile(repo, 'src/main.ts', 'export const a = 1;\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'init');
    await git(repo, 'checkout', '-b', 'feat/ui');
    await writeRepoFile(repo, 'src/main.ts', 'export const a = 2;\n');
    await git(repo, 'add', 'src/main.ts');
    await git(repo, 'commit', '-m', 'bump a');
    // Also add uncommitted change to trigger `ask` disambiguation!
    await writeRepoFile(repo, 'src/dirty.ts', 'export const dirty = true;\n');

    const orcHome = await makeTempDir('orc-review-ui-home-');
    const bridge = new FakeBridge(async (req) => {
      if (req.binding.harnessKind === 'acp') {
        return { text: 'No findings.' };
      }
      return {
        text: '```json\n{"comments":[],"warnings":["[verified] src/dirty.ts:1 checked"]}\n```',
      };
    });
    bridge.setCachedAcpCommands('codex', [
      { name: 'review', description: 'Review uncommitted changes' },
      { name: 'review-branch', description: 'Review branch diff' },
    ]);

    // ---- 1. CLI tests ----
    const captureCli = async (argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> => {
      let stdout = '';
      let stderr = '';
      process.exitCode = undefined;
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += String(chunk);
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += String(chunk);
        return true;
      }) as typeof process.stderr.write;
      try {
        const cli = buildCli(() => setupAppWithProvidersAndAcp(orcHome, repo, bridge));
        await cli.parseAsync(['node', 'orc', ...argv]);
        return { stdout, stderr, exitCode: process.exitCode };
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
    };

    const inspectCli = await captureCli(['review', 'inspect', '--cwd', repo, '--json']);
    const inspectJson = JSON.parse(inspectCli.stdout) as { recommendation: string; dirty: boolean; aheadOfDefault: number };
    expect(inspectJson.recommendation).toBe('ask');
    expect(inspectJson.dirty).toBe(true);
    expect(inspectJson.aheadOfDefault).toBe(1);

    // Ambiguous CLI run must NOT merge diffs; returns exitCode 2 + needsDisambiguation
    const ambigCli = await captureCli(['review', '--cwd', repo, '--json']);
    expect(ambigCli.exitCode).toBe(2);
    const ambigJson = JSON.parse(ambigCli.stdout) as { ok: boolean; needsDisambiguation: boolean };
    expect(ambigJson.ok).toBe(false);
    expect(ambigJson.needsDisambiguation).toBe(true);

    // Explicit uncommitted builtin CLI run (default: no disk persistence)
    const runCli = await captureCli(['review', 'uncommitted', '--cwd', repo, '--engine', 'builtin', '--json']);
    expect(runCli.exitCode).toBeUndefined();
    const runJson = JSON.parse(runCli.stdout) as { ok: boolean; report: ReviewReport };
    expect(runJson.ok).toBe(true);
    expect(runJson.report.engine).toBe('builtin');
    expect(runJson.report.explicitNoFindings).toBe(true);
    expect(runJson.report.savedFiles).toBeUndefined();

    // Explicit branch ACP native CLI run
    const acpCli = await captureCli([
      'review',
      'branch',
      '--cwd',
      repo,
      '--engine',
      'acp',
      '--agent',
      'acp:codex',
      '--json',
    ]);
    const acpJson = JSON.parse(acpCli.stdout) as { ok: boolean; report: ReviewReport };
    expect(acpJson.ok).toBe(true);
    expect(acpJson.report.engine).toBe('acp');
    expect(acpJson.report.acpCommand).toBe('/review-branch');

    // Probe & prefs CLI
    const probeCli = await captureCli(['review', 'probe', '--cwd', repo, '--agent', 'codex', '--json']);
    const probeJson = JSON.parse(probeCli.stdout) as { capabilities: Array<{ acpAgentId: string; supported: boolean }> };
    expect(probeJson.capabilities[0]?.acpAgentId).toBe('codex');
    expect(probeJson.capabilities[0]?.supported).toBe(true);

    const prefsSetCli = await captureCli(['review', 'prefs', 'set', '--engine', 'acp', '--save', 'on', '-y', '--json']);
    expect(JSON.parse(prefsSetCli.stdout)).toMatchObject({
      defaultEngine: 'acp',
      saveByDefault: true,
      scope: 'domain:default',
    });
    await captureCli(['review', 'prefs', 'reset', '-y', '--json']);

    // ---- 2. REPL interactive disambiguation test ----
    const replApp = setupAppWithProvidersAndAcp(orcHome, repo, bridge);
    const input = new PassThrough();
    const output = new PassThrough();
    let replOut = '';
    let promptOut = '';
    output.on('data', (chunk: Buffer) => {
      promptOut += chunk.toString('utf8');
    });
    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      replOut += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      const replPromise = startChatRepl(replApp, { input, output, cwd: repo });
      await waitUntil(() => promptOut.includes('>'));
      input.write('$review inspect\n');
      await waitUntil(() => replOut.includes('Review Inspect'));
      input.write('$review\n');
      await waitUntil(() => promptOut.includes('Choose scope'));
      input.write('1\n'); // choose uncommitted on disambiguation prompt
      await waitUntil(() => replOut.includes('Review 总结'));
      input.write('$exit\n');
      await replPromise;
    } finally {
      process.stdout.write = origOut;
      await replApp.close();
    }
    expect(replOut).toContain('Review Inspect');
    expect(replOut).toContain('Review 总结');
    expect(replOut).toContain('No findings.');

    // ---- 3. Autocomplete, busy classification, orc-control readonly ----
    expect(isReadOnlyOrcSlashCommand('$review inspect')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$review probe')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$review prefs')).toBe(true);

    expect(classifyBusySubmission('$review')).toMatchObject({ kind: 'blocked' });
    expect(classifyBusySubmission('$review probe')).toMatchObject({ kind: 'blocked' });
    expect(classifyBusySubmission('$review inspect')).toEqual({ kind: 'immediate', affectsNextTurn: false });
    expect(classifyBusySubmission('$review prefs show')).toEqual({ kind: 'immediate', affectsNextTurn: false });
    expect(classifyBusySubmission('$review uncommitted --engine builtin')).toEqual({ kind: 'queue' });

    const ac = new OrcAutocompleteProvider({
      cwd: repo,
      activeMode: 'orchestrator',
      promptTemplates: [],
      acpCommands: [{ name: 'review', description: 'ACP review' }],
      agentPresets: [{ id: 'fast-rev', summary: 'native:openai@gpt-4o-mini · think:low' }],
      domainSlugs: ['default'],
      taskCodes: [],
      subtaskKeys: [],
      providerIds: ['openai'],
    });
    const revCmd = await ac.getSuggestions(['$rev'], 0, 4, { signal: new AbortController().signal });
    expect(revCmd?.items.some((i) => i.value === 'review' && (i as { kind?: string }).kind === 'command')).toBe(true);
    const engineOpts = await ac.getSuggestions(['$review --engine '], 0, 17, {
      signal: new AbortController().signal,
    });
    expect(engineOpts?.items.map((i) => i.label)).toEqual(['builtin', 'acp']);

    // ---- 4. TUI interactive chained Scope -> Engine picker + execution ----
    const tuiApp = setupAppWithProvidersAndAcp(orcHome, repo, bridge);
    const terminal = new MemoryTerminal();
    const controller = new OrcTuiController(tuiApp, { terminal, cwd: repo });
    const runPromise = controller.run();
    try {
      // Zero-arg $review opens Scope picker (dirty + branch commits)
      await controller.handleSubmit('$review');
      expect(controller.tui.hasOverlay()).toBe(true);
      await waitUntil(() => stripAnsi(terminal.writes.join('')).includes('Code Review Scope'));

      // Press Enter to select first scope (Uncommitted) -> opens Engine picker (BUILTIN + ACP NATIVE)
      terminal.sendInput('\r');
      await waitUntil(() => {
        const rendered = stripAnsi(terminal.writes.join(''));
        return rendered.includes('Code Review Engine') && rendered.includes('ACP native review');
      });

      // Press Down + Enter to choose ACP native review (codex) -> executes review and renders summary
      terminal.sendInput('\x1b[B');
      terminal.sendInput('\r');
      await waitUntil(() => {
        const rendered = stripAnsi(terminal.writes.join(''));
        return rendered.includes('review[acp:/review') && rendered.includes('No findings.');
      });

      // Direct non-interactive $review uncommitted --engine builtin
      const callsBefore = bridge.calls.length;
      await controller.handleSubmit('$review uncommitted --engine builtin');
      expect(bridge.calls.length).toBe(callsBefore + 1);
      expect(bridge.calls[bridge.calls.length - 1]?.binding.permissionMode).toBe('readonly');

      await controller.handleSubmit('$exit');
      await runPromise;
    } finally {
      await tuiApp.close();
    }
  });
});
