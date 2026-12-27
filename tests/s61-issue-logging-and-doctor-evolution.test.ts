import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseDoctorCommandArgs,
} from '../src/app/diagnostics-service.js';
import {
  IssueLogService,
  parseIssueCommandArgs,
  redactSensitiveText,
  redactSensitiveValue,
} from '../src/app/issue-log-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { classifyBusySubmission } from '../src/cli/tui/app.js';
import { isReadOnlyOrcSlashCommand } from '../src/domain/orc-command.js';
import { FakeBridge } from './helpers/fake-bridge.js';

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

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '');

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function captureOutput(
  fn: () => Promise<void>,
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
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
    await fn();
    return { stdout, stderr, exitCode: process.exitCode };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    apiKey: 'unit-test-placeholder',
  });
  app.agents.setDefaultHarnessKind('native');
}

describe('s61: Issue logging (manual snapshots + auto runtime errors) & doctor self-evolution exploration', () => {
  it('redacts secrets cleanly and rotates runtime-errors.jsonl when exceeding max bytes', async () => {
    const dir = await makeTempDir('orc-s61-redact-');
    const fakeSk = ['sk', 'proj', 'AbCdEf1234567890XyZ'].join('-');
    const fakeBearer = ['Bearer', 'eyJhbGciOiJIUzI1NiJ9.payload.sig12345'].join(' ');
    const fakeUrl = `https://alice:${['super', 'secret', '99'].join('')}@example.com/api`;
    const fakeApiKey = ['my', 'hidden', 'key', '1234'].join('_');
    const sample = `token=${fakeSk} auth="${fakeBearer}" url=${fakeUrl} api_key=${fakeApiKey}`;
    const redacted = redactSensitiveText(sample);

    expect(redacted).not.toContain(fakeSk);
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('supersecret99');
    expect(redacted).not.toContain(fakeApiKey);
    expect(redacted).toContain('[REDACTED');

    const objRedacted = redactSensitiveValue({
      apiKey: 'secret-value-abc',
      nested: { note: `header ${fakeBearer}` },
    }) as Record<string, unknown>;
    expect(objRedacted['apiKey']).toBe('[REDACTED]');
    expect((objRedacted['nested'] as Record<string, unknown>)['note']).not.toContain('eyJhbGciOiJIUzI1NiJ9');

    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
    try {
      const rotatingLog = new IssueLogService(
        app.store,
        app.domains,
        app.agents,
        app.decisions,
        { orcHome: dir, maxRuntimeLogBytes: 1024, maxRuntimeLogBackups: 2 },
      );

      for (let i = 0; i < 12; i += 1) {
        rotatingLog.recordRuntimeError({
          source: 'chat',
          message: `Simulated failure #${i} with ${fakeSk} ${'x'.repeat(120)}`,
        });
      }

      const paths = rotatingLog.getLogPaths();
      await expect(fs.stat(paths.runtimeErrorsPath)).resolves.toBeDefined();
      await expect(fs.stat(`${paths.runtimeErrorsPath}.1`)).resolves.toBeDefined();

      const raw = await fs.readFile(paths.runtimeErrorsPath, 'utf8');
      expect(raw).not.toContain(fakeSk);
      expect(raw).toContain('[REDACTED_SK]');
    } finally {
      await app.close();
    }
  });

  it('auto-captures runtime errors from ChatService / MainRunner / DecisionService and correlates them into manual issue snapshots', async () => {
    const dir = await makeTempDir('orc-s61-auto-capture-');
    const wsDir = await makeTempDir('orc-s61-ws-');
    const failingBridge = new FakeBridge(async () => {
      throw new Error('Upstream 502 gateway failure with api_key=leak_me_please_999');
    });
    const app = createOrcApp({ orcHome: dir, bridge: failingBridge });
    try {
      seedProvider(app);
      app.domains.update('personal', { defaultCwd: wsDir });

      // 1. Failing chat turn triggers automatic runtime error log
      const mainSession = app.chat.getOrCreateMainSession('personal');
      await expect(
        app.chat.sendMessage({
          sessionId: mainSession.id,
          input: 'hello',
          cwd: wsDir,
        }),
      ).rejects.toThrow(/Upstream 502/);

      // 2. Failing DecisionService call triggers automatic decision error log
      app.decisions.updateConfig({ enabled: true, mode: 'inherit' });
      const dec = await app.decisions.decideMainRoute(
        {
          userInput: 'Please refactor the entire build system and write tests',
          activeSessions: [],
          pendingHandoffs: [],
        },
        { domainSlug: 'personal', sessionId: mainSession.id },
      );
      expect(dec.source).toBe('fallback');

      const errors = app.issueLog.listRuntimeErrors({ limit: 20 });
      expect(errors.length).toBeGreaterThanOrEqual(2);
      expect(errors.some((e) => e.source === 'chat')).toBe(true);
      expect(errors.some((e) => e.source === 'decision')).toBe(true);
      for (const err of errors) {
        expect(err.message).not.toContain('leak_me_please_999');
      }

      // 3. Create a WorkSession + task so snapshot captures full orchestration context
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Debug gateway retries',
        goal: 'Fix 502 retries',
        cwd: wsDir,
      });
      app.sessionTasks.setTree('work_session', ws.id, [
        { key: 'T1', title: 'Inspect retries', status: 'failed' },
      ]);

      const issue = app.issueLog.recordIssue({
        description: 'Gateway 502 caused unexpected silent fallback with api_key=should_not_persist',
        category: 'bug',
        severity: 'high',
        expected: 'Retry once and surface clear notice',
        actual: 'Failed immediately',
        tags: ['Gateway', 'Retry'],
        workSession: ws,
        taskKey: 'T1',
        viewMode: 'work_session',
        cwd: wsDir,
      });

      expect(issue.id).toMatch(/^iss_/);
      expect(issue.category).toBe('bug');
      expect(issue.severity).toBe('high');
      expect(issue.tags).toEqual(['gateway', 'retry']);
      expect(issue.relatedErrorIds.length).toBeGreaterThanOrEqual(2);
      expect(issue.snapshot.workSession?.code).toBe(ws.code);
      expect(issue.snapshot.workSession?.taskCounts.failed).toBe(1);
      expect(issue.snapshot.recentDecisions.length).toBeGreaterThanOrEqual(1);

      const md = await fs.readFile(issue.markdownPath, 'utf8');
      expect(md).toContain(`# Issue ${issue.id}:`);
      expect(md).toContain('## Expected vs Actual');
      expect(md).toContain('## Recent Runtime Errors');
      expect(md).toContain('## Recent Decisions');
      expect(md).not.toContain('should_not_persist');
      expect(md).toContain('[REDACTED]');

      const lookedUp = app.issueLog.getIssue('1');
      expect(lookedUp?.record.id).toBe(issue.id);
      expect(lookedUp?.markdown).toContain('Retry once and surface clear notice');
    } finally {
      await app.close();
    }
  });

  it('runs doctor context-based self-evolution exploration in both LLM (read-only) and heuristic modes and persists reports to files', async () => {
    const dir = await makeTempDir('orc-s61-doctor-');
    const wsDir = await makeTempDir('orc-s61-doctor-ws-');
    let observedPermissionMode: string | undefined;
    let observedPrompt = '';

    const bridge = new FakeBridge(async (req) => {
      observedPermissionMode = req.binding.permissionMode;
      observedPrompt = req.input;
      return {
        text: [
          '## 1. Executive Diagnosis',
          '- Found recurring chat timeout and decision fallback friction.',
          '## 2. Recurring Failure & Friction Patterns',
          '- Repeated `chat` socket reset errors.',
          '## 3. Prioritized Self-Evolution Proposals (P0 / P1 / P2)',
          '- **[P0]** Add retry jitter to ACP/chat transport.',
          '## 4. Quick Wins (Config & Workflow)',
          '- Increase decision timeout via `$decision timeout 15000`.',
          '## 5. Suggested Follow-up WorkSessions',
          '- `$fix Harden chat retry handling`',
        ].join('\n'),
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180 },
      };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedProvider(app);
      app.domains.update('personal', { defaultCwd: wsDir });
      const domain = app.domains.getActive();

      // Seed rich context: runtime errors, manual issue, failed WorkSession, wrapup lesson
      app.issueLog.recordRuntimeError({
        source: 'chat',
        message: 'socket hang up while streaming response',
        domainSlug: domain.slug,
      });
      app.issueLog.recordRuntimeError({
        source: 'chat',
        message: 'socket hang up while streaming response',
        domainSlug: domain.slug,
      });
      const recIssue = app.issueLog.recordIssue({
        description: 'TUI status bar lags after background session completes',
        category: 'ux',
        severity: 'high',
        domain,
        cwd: wsDir,
      });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Flaky transport session',
        goal: 'Reproduce hang',
        cwd: wsDir,
      });
      app.workSessions.transitionWorkSession(ws.id, 'failed', {
        reason: 'Socket hang up',
        actor: 'system',
      });
      app.store.upsertSessionWrapup({
        workSessionId: ws.id,
        domainId: domain.id,
        deliverySummary: 'Captured transport failure',
        lessonsLearned: ['Need exponential backoff on transient socket resets'],
        followUps: [{ title: 'Add reconnect telemetry', category: 'improvement', status: 'open' }],
      });

      // 1. LLM read-only exploration -> default ~/.orc/logs/doctor/ file
      const llmReport = await app.diagnostics.exploreSelfEvolution({
        domain,
        cwd: wsDir,
        focus: 'transport reliability and UX latency',
      });

      expect(llmReport.mode).toBe('llm');
      expect(observedPermissionMode).toBe('readonly');
      expect(observedPrompt).toContain(recIssue.id);
      expect(observedPrompt).toContain('socket hang up');
      expect(observedPrompt).toContain('Need exponential backoff on transient socket resets');
      expect(llmReport.stats.issuesAnalyzed).toBe(1);
      expect(llmReport.stats.runtimeErrorsAnalyzed).toBe(2);
      expect(llmReport.stats.problematicSessionsAnalyzed).toBe(1);

      const savedLlmMd = await fs.readFile(llmReport.reportPath, 'utf8');
      expect(savedLlmMd).toContain(`# orc Self-Evolution Exploration Report (${llmReport.id})`);
      expect(savedLlmMd).toContain('Add retry jitter to ACP/chat transport');

      // 2. Offline heuristic exploration -> explicit custom --out path
      const customOut = path.join(wsDir, 'custom', 'orc-evolve.md');
      const heuristicReport = await app.diagnostics.exploreSelfEvolution({
        domain,
        cwd: wsDir,
        mode: 'heuristic',
        outPath: customOut,
        focus: 'recurring errors',
      });

      expect(heuristicReport.mode).toBe('heuristic');
      expect(heuristicReport.reportPath).toBe(customOut);
      const savedHeuristicMd = await fs.readFile(customOut, 'utf8');
      expect(savedHeuristicMd).toContain('## 3. Prioritized Self-Evolution Proposals');
      expect(savedHeuristicMd).toContain('Eliminate top recurring runtime error');
      expect(savedHeuristicMd).toContain(recIssue.id);

      // 3. History & show lookup
      const history = app.diagnostics.listEvolutionReports(10);
      expect(history).toHaveLength(2);
      expect(history[0]?.id).toBe(heuristicReport.id);
      expect(history[1]?.id).toBe(llmReport.id);

      const latest = app.diagnostics.getEvolutionReport('1');
      expect(latest?.entry.id).toBe(heuristicReport.id);
      expect(latest?.markdown).toContain('Eliminate top recurring runtime error');

      // 4. Static inspect keeps items clean while surfacing logSummary
      const staticRep = app.diagnostics.inspect({ domain });
      expect(staticRep.items).toEqual([]);
      expect(staticRep.logSummary?.totalIssues).toBe(1);
      expect(staticRep.logSummary?.totalRuntimeErrors).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('exposes CLI, REPL, TUI busy policy, read-only rules, and internal MCP tools cleanly', async () => {
    const dir = await makeTempDir('orc-s61-surfaces-');
    const wsDir = await makeTempDir('orc-s61-surfaces-ws-');
    const makeApp = () => {
      const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
      seedProvider(app);
      app.domains.update('personal', { defaultCwd: wsDir });
      return app;
    };

    // 1. Parsers & read-only / busy policies
    expect(parseIssueCommandArgs('--category bug --severity high "Command hung"')).toEqual({
      kind: 'record',
      description: 'Command hung',
      category: 'bug',
      severity: 'high',
      tags: [],
    });
    expect(parseDoctorCommandArgs('evolve --offline --out ./evo.md focus topic')).toEqual({
      kind: 'evolve',
      mode: 'heuristic',
      outPath: './evo.md',
      focus: 'focus topic',
    });
    expect(isReadOnlyOrcSlashCommand('$issue list')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$issue errors')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$issue something broke')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$doctor')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$doctor history')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$doctor evolve')).toBe(false);

    expect(classifyBusySubmission('$issue stuck during streaming', { hasActiveWorkSession: false })).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$bug sidebar glitch', { hasActiveWorkSession: false })).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$doctor history', { hasActiveWorkSession: false })).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$doctor evolve', { hasActiveWorkSession: false }).kind).toBe('blocked');

    // 2. CLI: orc issue + orc doctor evolve + history
    const cli = buildCli(makeApp);
    const cliIssueOut = await captureOutput(async () => {
      await cli.parseAsync([
        'node',
        'orc',
        'issue',
        'CLI reported unexpected formatting',
        '--category',
        'ux',
        '--severity',
        'medium',
        '--json',
      ]);
    });
    const parsedCliIssue = JSON.parse(cliIssueOut.stdout) as { id: string; markdownPath: string };
    expect(parsedCliIssue.id).toMatch(/^iss_/);
    await expect(fs.stat(parsedCliIssue.markdownPath)).resolves.toBeDefined();

    const cliEvoPath = path.join(wsDir, 'cli-evo.md');
    const cliEvoOut = await captureOutput(async () => {
      await cli.parseAsync([
        'node',
        'orc',
        'doctor',
        'evolve',
        'ux polish',
        '--offline',
        '--out',
        cliEvoPath,
        '--json',
      ]);
    });
    const parsedCliEvo = JSON.parse(cliEvoOut.stdout) as { ok: boolean; reportPath: string; mode: string };
    expect(parsedCliEvo.ok).toBe(true);
    expect(parsedCliEvo.mode).toBe('heuristic');
    expect(parsedCliEvo.reportPath).toBe(cliEvoPath);
    await expect(fs.stat(cliEvoPath)).resolves.toBeDefined();

    // 3. Internal MCP plugin tools: orc_record_issue, orc_list_issues, orc_doctor_evolve
    const app = makeApp();
    try {
      const { tools } = app.plugins.resolve({
        mode: 'main',
        domainId: app.domains.getActive().id,
        domainSlug: 'personal',
        sessionId: app.chat.getOrCreateMainSession('personal').id,
        cwd: wsDir,
        permissionMode: 'auto',
      });
      const recordTool = tools.find((t) => t.name === 'orc_record_issue');
      const listTool = tools.find((t) => t.name === 'orc_list_issues');
      const evolveTool = tools.find((t) => t.name === 'orc_doctor_evolve');
      expect(recordTool).toBeDefined();
      expect(listTool).toBeDefined();
      expect(evolveTool).toBeDefined();

      const recRes = await recordTool!.execute({
        description: 'Agent observed unexpected tool retry loop',
        category: 'bug',
        severity: 'high',
        tags: ['agent'],
      });
      expect(recRes.isError).toBe(false);
      const recJson = JSON.parse(recRes.content) as { ok: boolean; id: string };
      expect(recJson.ok).toBe(true);

      const listRes = await listTool!.execute({ limit: 5 });
      expect(listRes.isError).toBe(false);
      const listJson = JSON.parse(listRes.content) as { issues: unknown[]; evolutionReports: unknown[] };
      expect(listJson.issues.length).toBeGreaterThanOrEqual(2);
      expect(listJson.evolutionReports.length).toBeGreaterThanOrEqual(1);

      const evoRes = await evolveTool!.execute({ mode: 'heuristic', focus: 'retry loop' });
      expect(evoRes.isError).toBe(false);
      const evoJson = JSON.parse(evoRes.content) as { ok: boolean; reportPath: string };
      expect(evoJson.ok).toBe(true);
      await expect(fs.stat(evoJson.reportPath)).resolves.toBeDefined();

      // 4. Plain REPL: $bug + $issue list + $doctor evolve --offline + $doctor history
      const input = new PassThrough();
      const output = new PassThrough();
      let promptCount = 0;
      output.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('>')) {
          promptCount += 1;
        }
      });
      const replOut = await captureOutput(async () => {
        const replPromise = startChatRepl(app, {
          domainSlug: 'personal',
          cwd: wsDir,
          input,
          output,
        });
        await waitFor(() => promptCount >= 1);
        const sendLine = async (cmd: string) => {
          const before = promptCount;
          input.write(`${cmd}\n`);
          await waitFor(() => promptCount > before);
        };
        await sendLine('$bug REPL recorded odd prompt wrapping');
        await sendLine('$issue list 5');
        await sendLine('$doctor evolve --offline prompt wrapping');
        await sendLine('$doctor history 5');
        input.write('$exit\n');
        await replPromise;
      });
      const cleanRepl = stripAnsi(replOut.stdout);
      expect(cleanRepl).toContain('Saved issue iss_');
      expect(cleanRepl).toContain('REPL recorded odd prompt wrapping');
      expect(cleanRepl).toContain('Saved doctor self-evolution report ->');
      expect(cleanRepl).toContain('evo_');
    } finally {
      await app.close();
    }
  });
});
