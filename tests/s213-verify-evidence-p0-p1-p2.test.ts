import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessEvent } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { validateAcceptanceSpec } from '../src/domain/acceptance-spec.js';
import { runDeliveryPreflightCheck } from '../src/domain/delivery-preflight.js';
import {
  classifyCheckFamilies,
  evaluateWorkerOutcome,
  isMutatingDeniedPermission,
} from '../src/domain/task-outcome-evaluator.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ScriptedEventBridge extends FakeBridge {
  constructor(
    private readonly scripted: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{
      readonly text: string;
      readonly stopReason?: 'completed' | 'cancelled' | 'error';
      readonly events?: readonly HarnessEvent[];
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.scripted(request, idx);
    if (request.onEvent) {
      for (const ev of out.events ?? []) {
        await request.onEvent(ev);
      }
      await request.onEvent({
        type: 'text.delta',
        runId: `run_s213_${idx}`,
        sequence: (out.events?.length ?? 0) + 1,
        timestamp: new Date().toISOString(),
        text: out.text,
      });
    }
    return {
      result: {
        runId: `run_s213_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: out.stopReason ?? 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: {
          turns: 1,
          toolCalls: out.events?.length ?? 0,
          inputTokens: 20,
          outputTokens: 20,
          totalTokens: 40,
        },
      },
      warnings: [],
    };
  }
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s213-evidence',
    defaultModel: 'model-v1',
    models: ['model-v1'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    await app.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('S-213 Verification Evidence Hardening (P0 + P1 + P2)', () => {
  it('P0-1: treats 2>&1 / devnull / temp-log redirections accurately without false write invalidation or false pipe passes', () => {
    // Harmless stderr/devnull redirections must NOT be treated as mutating permissions
    expect(
      isMutatingDeniedPermission({
        toolName: 'run_command',
        commandSummary: 'rg -n "foo" src/ 2>&1',
      }),
    ).toBe(false);
    expect(
      isMutatingDeniedPermission({
        toolName: 'run_command',
        commandSummary: 'ls -la src/ 2>/dev/null',
      }),
    ).toBe(false);
    // Real file redirections (including `2>&1>/tmp/a.txt`) remain mutating for permission checks
    expect(
      isMutatingDeniedPermission({
        toolName: 'run_command',
        commandSummary: 'ls 2>&1>/tmp/a.txt',
      }),
    ).toBe(true);
    expect(
      isMutatingDeniedPermission({
        toolName: 'run_command',
        commandSummary: 'echo x > src/a.ts',
      }),
    ).toBe(true);

    // Pipe exit-code masking: non-pipefail pipelines must NOT forge a passing check
    expect(
      classifyCheckFamilies(
        'cd /repo && npx vitest run tests/a.test.ts 2>&1 | grep -E "FAIL|Error" | head -n 40',
      ),
    ).toEqual([]);
    expect(classifyCheckFamilies('pnpm exec vitest run | tail -n 20')).toEqual([]);
    expect(classifyCheckFamilies('set -o pipefail; set +o pipefail; pnpm test | tail -n 20')).toEqual([]);

    // Explicit pipefail enables all stages in the pipeline
    expect(classifyCheckFamilies('set -o pipefail && pnpm exec vitest run | tail -n 20')).toEqual([
      'test',
    ]);
    expect(
      new Set(
        classifyCheckFamilies('set -euo pipefail; pnpm typecheck && pnpm exec vitest run | tail -n 20'),
      ),
    ).toEqual(new Set(['typecheck', 'test']));
    expect(classifyCheckFamilies('bash -o pipefail -c "pnpm exec vitest run | tail -n 20"')).toEqual([
      'test',
    ]);

    // 2>&1 and > /tmp/check.log after a clean passing check must NOT wipe out earlier passing evidence
    const keptAfterHarmlessAndTmpLog = evaluateWorkerOutcome({
      taskKey: 'P0-KEEP',
      roleId: 'fixer',
      taskObjective: 'Fix bug and verify',
      taskAcceptance: 'npm run typecheck && npx vitest run',
      replyText: '## Summary\nDone.\n\n## Artifacts\n- src/a.ts',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 'w1',
          toolName: 'edit_file',
          title: 'src/a.ts',
          started: true,
          completed: true,
        },
        {
          toolCallId: 'c1',
          toolName: 'run_command',
          command: 'npm run typecheck && npx vitest run 2>&1',
          started: true,
          completed: true,
          exitCode: 0,
        },
        {
          toolCallId: 'r1',
          toolName: 'run_command',
          command: 'git diff --stat > /tmp/diff-summary.log 2>&1',
          started: true,
          completed: true,
          exitCode: 0,
        },
      ],
    });
    expect(keptAfterHarmlessAndTmpLog.outcome).toBe('done');

    // Path traversal like `> /tmp/../src/a.ts` MUST still count as a workspace write and invalidate prior checks
    const traversalInvalidates = evaluateWorkerOutcome({
      taskKey: 'P0-TRAV',
      roleId: 'fixer',
      taskObjective: 'Fix bug and verify',
      taskAcceptance: 'npm run typecheck',
      replyText: '## Summary\nDone.\n\n## Artifacts\n- src/a.ts',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 'c1',
          toolName: 'run_command',
          command: 'npm run typecheck',
          started: true,
          completed: true,
          exitCode: 0,
        },
        {
          toolCallId: 'w2',
          toolName: 'run_command',
          command: 'echo x > /tmp/../src/a.ts',
          started: true,
          completed: true,
          exitCode: 0,
        },
      ],
    });
    expect(traversalInvalidates.outcome).toBe('blocked');
    expect(traversalInvalidates.errorCategory).toBe('missing_verification_evidence');
  });

  it('P1-1: diagnoses stale_after_write, masked_exit_code, failed_last_run, and never_run accurately', () => {
    // Reproduces S-213: typecheck/build ran before edit_file (stale), vitest ran after edit_file but masked by `;` and `|`
    const s213Like = evaluateWorkerOutcome({
      taskKey: 'S213-DIAG',
      roleId: 'fixer',
      taskObjective: 'Implement inbox two-stage confirm',
      taskAcceptance: 'npm run typecheck, npm run build, npx vitest run pass',
      replyText: '## Summary\nDone.\n\n## Artifacts\n- src/a.ts',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 't1',
          toolName: 'run_command',
          command: 'npm run typecheck && npm run build',
          started: true,
          completed: true,
          exitCode: 0,
        },
        {
          toolCallId: 't2',
          toolName: 'edit_file',
          title: 'tests/a.test.ts',
          started: true,
          completed: true,
        },
        {
          toolCallId: 't3',
          toolName: 'run_command',
          command: 'npx vitest run tests/a.test.ts > /tmp/v.log 2>&1; tail -n 20 /tmp/v.log; git diff --stat',
          started: true,
          completed: true,
          exitCode: 0,
        },
        {
          toolCallId: 't4',
          toolName: 'run_command',
          command: 'npx vitest run tests/a.test.ts 2>&1 | grep -E "FAIL" | head -n 40',
          started: true,
          completed: true,
          exitCode: 0,
        },
      ],
    });
    expect(s213Like.outcome).toBe('blocked');
    expect(s213Like.errorCategory).toBe('missing_verification_evidence');
    expect(s213Like.eligibleForVerificationContinuation).toBe(true);
    expect(s213Like.missingEvidenceDiagnostics).toEqual(
      expect.arrayContaining([
        { checkId: 'acceptance:typecheck', family: 'typecheck', cause: 'stale_after_write' },
        { checkId: 'acceptance:build', family: 'build', cause: 'stale_after_write' },
        { checkId: 'acceptance:test', family: 'test', cause: 'masked_exit_code' },
      ]),
    );
    expect(s213Like.reason).toContain('stale_after_write');
    expect(s213Like.reason).toContain('masked_exit_code');

    // Failed last run must NOT trigger auto verification continuation
    const failedRun = evaluateWorkerOutcome({
      taskKey: 'S213-FAIL',
      roleId: 'fixer',
      taskObjective: 'Fix test',
      taskAcceptance: 'npx vitest run',
      replyText: '## Summary\nTried.\n\n## Artifacts\n- src/a.ts',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 'w1',
          toolName: 'edit_file',
          title: 'src/a.ts',
          started: true,
          completed: true,
        },
        {
          toolCallId: 'c1',
          toolName: 'run_command',
          command: 'npx vitest run',
          started: true,
          completed: true,
          exitCode: 1,
        },
      ],
    });
    expect(failedRun.outcome).toBe('blocked');
    expect(failedRun.missingEvidenceDiagnostics).toEqual([
      { checkId: 'acceptance:test', family: 'test', cause: 'failed_last_run' },
    ]);
    expect(failedRun.eligibleForVerificationContinuation).toBeUndefined();
  });

  it('P1-2: auto-runs single verification continuation turn to recover stale/masked checks and tailors PROTECTED_TASK hint', async () => {
    const dir = await makeTempDir('orc-s213-p1-cont-');
    await fsp.writeFile(path.join(dir, 'index.ts'), 'export const ok = true;\n', 'utf8');

    const now = new Date().toISOString();
    const bridge = new ScriptedEventBridge(async (req, idx) => {
      if (idx === 0) {
        // Turn 1: edits file, runs masked vitest command -> triggers 1 automatic verification continuation
        return {
          text: '## Summary\nUpdated index.ts.\n\n## Artifacts\n- index.ts',
          stopReason: 'completed',
          events: [
            {
              type: 'tool.started',
              runId: 'r0',
              sequence: 1,
              timestamp: now,
              toolCallId: 'e1',
              toolName: 'edit_file',
              title: 'index.ts',
            },
            {
              type: 'tool.completed',
              runId: 'r0',
              sequence: 2,
              timestamp: now,
              toolCallId: 'e1',
              toolName: 'edit_file',
              content: '{}',
            },
            {
              type: 'tool.started',
              runId: 'r0',
              sequence: 3,
              timestamp: now,
              toolCallId: 'c1',
              toolName: 'run_command',
              title: 'npx vitest run | tail -n 20',
              input: { CommandLine: 'npx vitest run | tail -n 20' },
            },
            {
              type: 'tool.completed',
              runId: 'r0',
              sequence: 4,
              timestamp: now,
              toolCallId: 'c1',
              toolName: 'run_command',
              content: JSON.stringify({ output: 'ok', exit_code: 0 }),
            },
          ],
        };
      }
      if (idx === 1) {
        // Turn 2 (continuation): prompt must mention masked_exit_code / clean && chain
        expect(req.input).toContain('acceptance:test (masked_exit_code)');
        return {
          text: '## Summary\nRe-ran verification cleanly.\n\n## Artifacts\n- index.ts',
          stopReason: 'completed',
          events: [
            {
              type: 'tool.started',
              runId: 'r1',
              sequence: 1,
              timestamp: now,
              toolCallId: 'c2',
              toolName: 'run_command',
              title: 'npm run typecheck && npx vitest run',
              input: { CommandLine: 'npm run typecheck && npx vitest run' },
            },
            {
              type: 'tool.completed',
              runId: 'r1',
              sequence: 2,
              timestamp: now,
              toolCallId: 'c2',
              toolName: 'run_command',
              content: JSON.stringify({ output: 'passed', exit_code: 0 }),
            },
          ],
        };
      }
      // Subsequent calls (for blocked task test): always return text-only with no tools
      return {
        text: '## Summary\nClaimed done without tools.\n\n## Artifacts\n- index.ts',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'S213 Verification Continuation',
      goal: 'Auto-recover stale/masked verification in 1 continuation turn',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    const tRecover = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'RECOVER-CONT',
      title: 'Edit and verify',
      objective: 'Update index.ts and verify',
      acceptance: 'npm run typecheck && npx vitest run',
      roleId: 'fixer',
    });
    const res = await app.sessionTasks.runTask(ws.id, tRecover.id);
    expect(res.task.status).toBe('done');
    expect(bridge.calls).toHaveLength(2);

    // Task without acceptanceSpec.checks blocked -> completeTask must NOT mislead with bare checksOnly
    const tNoSpec = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'NO-SPEC-BLOCKED',
      title: 'Blocked without acceptanceSpec',
      objective: 'Fix and verify',
      acceptance: 'npm run typecheck',
      roleId: 'fixer',
    });
    const rBlocked = await app.sessionTasks.runTask(ws.id, tNoSpec.id);
    expect(rBlocked.task.status).toBe('blocked');
    expect(() => app.sessionTasks.completeTask(ws.id, tNoSpec.id)).toThrow(
      /configure acceptanceSpec\.checks via task_upsert before checksOnly/,
    );
  });

  it('P2: supports acceptanceSpec.cwd and fallback sub-repo worktree roots for checks and delivery preflight', async () => {
    const metaRoot = await makeTempDir('orc-s213-p2-meta-');
    const subRepoWorktree = path.join(metaRoot, 'worktrees', 's-213', 'sub-repo');
    await fsp.mkdir(path.join(subRepoWorktree, 'src'), { recursive: true });
    await fsp.writeFile(path.join(subRepoWorktree, '.git'), 'gitdir: /tmp/fake-gitdir\n', 'utf8');
    await fsp.writeFile(path.join(subRepoWorktree, 'src', 'widget.js'), 'export const w = 1;\n', 'utf8');

    // validateAcceptanceSpec: allows clean absolute/relative cwd, rejects traversal/shell metachars
    expect(
      validateAcceptanceSpec({ version: 1, kind: 'implementation', cwd: subRepoWorktree }).ok,
    ).toBe(true);
    expect(
      validateAcceptanceSpec({ version: 1, kind: 'implementation', cwd: 'worktrees/s-213/sub-repo' }).ok,
    ).toBe(true);
    expect(
      validateAcceptanceSpec({ version: 1, kind: 'implementation', cwd: '../escape' }).ok,
    ).toBe(false);
    expect(
      validateAcceptanceSpec({ version: 1, kind: 'implementation', cwd: '/tmp/a;rm -rf /' }).ok,
    ).toBe(false);

    // Delivery preflight resolves relative artifacts via fallbackCwds without false missing warnings
    const preflightOk = runDeliveryPreflightCheck({
      cwd: metaRoot,
      fallbackCwds: [subRepoWorktree],
      replyText: '## Summary\nDone.\n\n## Artifacts\n- src/widget.js',
      declaredArtifacts: ['src/widget.js'],
    });
    expect(preflightOk.missingArtifacts).toEqual([]);
    expect(preflightOk.warnings).toEqual([]);

    const preflightMissing = runDeliveryPreflightCheck({
      cwd: metaRoot,
      fallbackCwds: [subRepoWorktree],
      replyText: '## Summary\nDone.\n\n## Artifacts\n- src/does-not-exist.js',
      declaredArtifacts: ['src/does-not-exist.js'],
    });
    expect(preflightMissing.missingArtifacts).toEqual(['src/does-not-exist.js']);

    // End-to-end: SessionTaskService executes acceptanceSpec.checks in acceptanceSpec.cwd
    const executedCwds: string[] = [];
    const bridge = new FakeBridge(async () => ({
      text: [
        '## Summary',
        'Updated sub-repo widget.',
        '',
        '## Artifacts',
        `- ${path.join(subRepoWorktree, 'src', 'widget.js')}`,
        '- src/widget.js',
      ].join('\n'),
      stopReason: 'completed',
    }));

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: metaRoot,
      bridge,
      env: { ORC_EXP_STANDARD_CHECK: '1' },
      standardCheckProcessRunner: async (params) => {
        executedCwds.push(params.cwd);
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 5 };
      },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Meta-Workspace Sub-Repo Task',
      goal: 'Run acceptance checks and preflight in sub-repo worktree',
      cwd: metaRoot,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });

    const t = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SUBREPO-TASK',
      title: 'Update widget in sub-repo',
      objective: 'Edit src/widget.js in sub-repo worktree',
      roleId: 'fixer',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        cwd: subRepoWorktree,
        checks: [{ id: 'syntax', templateId: 'node_check_syntax', args: ['src/widget.js'] }],
      },
    });

    const res = await app.sessionTasks.runTask(ws.id, t.id);
    expect(res.task.status).toBe('done');
    expect(executedCwds).toEqual([subRepoWorktree]);
    expect(res.task.summary ?? '').not.toContain('Declared artifact(s) not found on disk');

    // Also verify checksOnly recovery uses acceptanceSpec.cwd
    const chkOnly = await app.sessionTasks.retryTask(ws.id, t.id, { checksOnly: true });
    expect(chkOnly.task.status).toBe('done');
    expect(executedCwds).toEqual([subRepoWorktree, subRepoWorktree]);
  });
});
