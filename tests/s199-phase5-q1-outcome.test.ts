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
import {
  MAX_TASK_ATTEMPTS,
  TaskRetryExhaustedError,
  type TaskOutputResult,
} from '../src/app/session-task-service.js';
import { PartialRerunSideEffectBlockedError } from '../src/app/standard-check-executor.js';
import type {
  CompactTaskWaitResult,
  TaskDispatchResult,
  TaskWaitResult,
} from '../src/app/task-dispatch-manager.js';
import {
  classifyCheckFamilies,
  detectStandaloneErrorEnvelope,
  evaluateWorkerOutcome,
  extractReviewVerdictAndFindings,
} from '../src/domain/task-outcome-evaluator.js';
import type { WorkSession } from '../src/domain/types.js';
import { createSessionTasksPlugin } from '../src/plugins/session-tasks-plugin.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class EventEmittingBridge extends FakeBridge {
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
        runId: `run_q1_${idx}`,
        sequence: (out.events?.length ?? 0) + 1,
        timestamp: new Date().toISOString(),
        text: out.text,
      });
    }
    return {
      result: {
        runId: `run_q1_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: out.stopReason ?? 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: { turns: 1, toolCalls: out.events?.length ?? 0, inputTokens: 20, outputTokens: 20, totalTokens: 40 },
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
    apiKey: 'test-key-s199-q1',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('helper', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('reviewer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v2',
  });
}

function getSessionTaskTools(app: OrcApp, ws: WorkSession): Map<string, RegisteredPluginTool> {
  const domain = app.domains.getActive();
  const ctx: AgentPluginContext = {
    mode: 'work_session',
    domainId: domain.id,
    domainSlug: domain.slug,
    sessionId: ws.transcriptSessionId,
    workSessionId: ws.id,
    sessionCode: ws.code,
    cwd: ws.cwd,
    permissionMode: 'auto',
  };
  return new Map(
    createSessionTasksPlugin(app.sessionTasks, app.workSessions)
      .createTools(ctx)
      .map((tool) => [tool.name, tool]),
  );
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-199 Phase 5 Q1 (G1): pure Worker outcome evaluator', () => {
  it('detects standalone provider error envelopes without false-positiving on prose/docs citing 404/FAIL', () => {
    const bare404 = JSON.stringify({
      error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' },
    });
    expect(detectStandaloneErrorEnvelope(bare404)).toMatchObject({
      matched: true,
      code: '404',
      status: 'NOT_FOUND',
    });

    const fenced404 = `\`\`\`json\n${bare404}\n\`\`\``;
    expect(detectStandaloneErrorEnvelope(fenced404).matched).toBe(true);

    const singleLine404 = 'HTTP 404 NOT_FOUND: model endpoint unavailable';
    expect(detectStandaloneErrorEnvelope(singleLine404).matched).toBe(true);

    // Docs / prose citing 404, FAIL, "正在", and sample JSON MUST NOT match
    const docReport = [
      '## Summary',
      'Updated error-handling guide documenting HTTP 404 NOT_FOUND envelopes like `{"error":{"code":404,"status":"NOT_FOUND"}}`, reviewer FAIL verdicts, and "正在执行" progress strings.',
      '',
      '## Artifacts',
      '- docs/error-handling.md',
    ].join('\n');
    expect(detectStandaloneErrorEnvelope(docReport).matched).toBe(false);
    expect(
      evaluateWorkerOutcome({
        taskKey: 'DOC-1',
        roleId: 'fixer',
        taskObjective: 'Update docs/error-handling.md to explain 404 and FAIL states',
        replyText: docReport,
        stopReason: 'completed',
      }),
    ).toMatchObject({ outcome: 'done' });
  });

  it('allows red-then-green verification sequences and expected-failure tests without false failure', () => {
    const redThenGreen = evaluateWorkerOutcome({
      taskKey: 'FIX-RED-GREEN',
      roleId: 'fixer',
      taskObjective: 'Fix parser bug and verify with vitest',
      replyText: '## Summary\nFixed parser bug. First vitest run failed on edge case; after patch, re-ran vitest run (all 12 tests passed).\n\n## Artifacts\n- src/parser.ts',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 't1',
          toolName: 'run_command',
          command: 'pnpm exec vitest run tests/parser.test.ts',
          started: true,
          completed: true,
          isError: true,
          exitCode: 1,
          output: 'FAIL tests/parser.test.ts exit code 1',
        },
        {
          toolCallId: 't2',
          toolName: 'edit_file',
          started: true,
          completed: true,
          isError: false,
        },
        {
          toolCallId: 't3',
          toolName: 'run_command',
          command: 'pnpm exec vitest run tests/parser.test.ts',
          started: true,
          completed: true,
          isError: false,
          exitCode: 0,
          output: '12 passed (12) exit code 0',
        },
      ],
    });
    expect(redThenGreen.outcome).toBe('done');

    const expectedFailureTest = evaluateWorkerOutcome({
      taskKey: 'TEST-EXP-FAIL',
      roleId: 'fixer',
      taskObjective: 'Add expected failure test reproducing 404 error path and confirm test fails before fix',
      replyText: '## Summary\nAdded expected failure test asserting 404 rejection; confirmed red repro.\n\n## Artifacts\n- tests/repro.test.ts',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 't1',
          toolName: 'run_command',
          command: 'pnpm exec vitest run tests/repro.test.ts',
          started: true,
          completed: true,
          isError: true,
          exitCode: 1,
          output: 'AssertionError: expected failed, received done',
        },
      ],
    });
    expect(expectedFailureTest.outcome).toBe('done');
  });

  it('extracts reviewer FAIL verdict & blocking findings while keeping reviewer task outcome=done', () => {
    const reviewReply = [
      'Verdict: FAIL',
      '',
      '## Findings',
      '- [P1] src/app/session-task-service.ts:4907 writes status=done without checking standalone 404 error envelopes.',
      '- [P1] src/app/task-dispatch-manager.ts misclassifies blocked tasks when building wait snapshots.',
      '',
      '## Summary',
      'Review finished with 2 blocking P1 findings; remediation required before merge.',
    ].join('\n');

    const parsed = extractReviewVerdictAndFindings(reviewReply);
    expect(parsed.reviewVerdict).toBe('FAIL');
    expect(parsed.blockingFindings).toHaveLength(2);
    expect(parsed.blockingFindings[0]).toContain('P1');

    const decision = evaluateWorkerOutcome({
      taskKey: 'REV-1',
      roleId: 'reviewer',
      taskObjective: 'Independently review candidate diff',
      replyText: reviewReply,
      stopReason: 'completed',
    });
    expect(decision.outcome).toBe('done');
    expect(decision.reviewVerdict).toBe('FAIL');
    expect(decision.blockingFindings).toHaveLength(2);
  });

  it('does not flip passing verdicts to FAIL when inline prose quotes verdict=fail or verdict: fail', () => {
    const zhPassWithInlineFail = [
      '评审结论：通过',
      '',
      '## 说明',
      '已修复此前正文中引用 `verdict=fail` 或 verdict: fail 时误触发 verdictConflict 的问题。',
    ].join('\n');
    const parsedZh = extractReviewVerdictAndFindings(zhPassWithInlineFail);
    expect(parsedZh.reviewVerdict).toBe('PASS');
    expect(parsedZh.verdictConflict).toBeUndefined();
    expect(parsedZh.blockingFindings).toEqual([]);

    const enPassWithInlineFail = [
      'Verdict: PASS',
      '',
      'Notes: inline references like `verdict=fail` and "verdict: fail" must not flip this verdict.',
    ].join('\n');
    const parsedEn = extractReviewVerdictAndFindings(enPassWithInlineFail);
    expect(parsedEn.reviewVerdict).toBe('PASS');
    expect(parsedEn.verdictConflict).toBeUndefined();
    expect(parsedEn.blockingFindings).toEqual([]);

    // Standalone line-anchored verdicts and genuine conflicting headers still behave strictly
    expect(extractReviewVerdictAndFindings('verdict=fail').reviewVerdict).toBe('FAIL');
    expect(extractReviewVerdictAndFindings('verdict=pass').reviewVerdict).toBe('PASS');
    const realConflict = extractReviewVerdictAndFindings('Verdict: PASS\n评审结论：不通过');
    expect(realConflict.reviewVerdict).toBe('FAIL');
    expect(realConflict.verdictConflict).toBe(true);
  });

  it('classifies unknown remote write outcome as blocked with external side-effect guard', () => {
    const decision = evaluateWorkerOutcome({
      taskKey: 'PUSH-UNKNOWN',
      roleId: 'helper',
      taskObjective: 'Push candidate commit to remote main',
      replyText: 'Network dropped during git push; remote state is unknown and unable to verify remote tip.',
      stopReason: 'completed',
    });
    expect(decision.outcome).toBe('blocked');
    expect(decision.errorCategory).toBe('remote_mismatch');
    expect(decision.hasExternalSideEffect).toBe(true);
    expect(decision.missingItems).toContain('verified_remote_state');
  });

  it('P1-3: classifyCheckFamilies inspects executable/runner tokens, preserves #378 clause semantics, ignores rg/grep/echo/cat/git args, and skips check failure inference on read-only tasks', () => {
    // Non-check commands whose arguments mention test/build/lint tool names MUST return []
    for (const nonCheck of [
      'rg "vitest" src/foo',
      'grep -rn "tsc" src/',
      'echo "vitest"',
      'echo "pnpm test && tsc"',
      'cat tests/foo.test.ts',
      'git commit -m "fix vitest failure"',
      'git log --grep=vitest',
      'command -v vitest',
      'node -e "console.log(\'vitest --test\')"',
      'cd /repo && rg "vitest" src/foo',
      "bash -lc 'rg \"vitest\" src/'",
      'pnpm echo vitest',
      'pnpm run docs',
      'rg "vitest" src/ | tail -n 10',
      'npx tsc --noEmit || true',
      'npx tsc --noEmit; echo done',
      'sh -c "tsc --noEmit || true"',
    ]) {
      expect(classifyCheckFamilies(nonCheck), `expected [] for: ${nonCheck}`).toEqual([]);
    }

    // Genuine executable / runner invocations (including shell chains & flags) MUST classify accurately
    expect(classifyCheckFamilies('vitest run')).toEqual(['test']);
    expect(classifyCheckFamilies('./node_modules/.bin/vitest run tests/a.test.ts')).toEqual(['test']);
    expect(classifyCheckFamilies('cd /repo && pnpm exec vitest run tests/a.test.ts')).toEqual(['test']);
    expect(classifyCheckFamilies('pnpm -C apps/web test')).toEqual(['test']);
    expect(classifyCheckFamilies('pnpm -w test:unit')).toEqual(['test']);
    expect(classifyCheckFamilies('npm run test')).toEqual(['test']);
    expect(classifyCheckFamilies('npm -w pkg test')).toEqual(['test']);
    expect(classifyCheckFamilies('npx --no-install vitest run')).toEqual(['test']);
    expect(classifyCheckFamilies('yarn test')).toEqual(['test']);
    expect(classifyCheckFamilies('bun test')).toEqual(['test']);
    expect(classifyCheckFamilies('bun x vitest run')).toEqual(['test']);
    expect(classifyCheckFamilies('go test ./...')).toEqual(['test']);
    expect(classifyCheckFamilies('cargo test')).toEqual(['test']);
    expect(classifyCheckFamilies('pytest tests/')).toEqual(['test']);
    expect(classifyCheckFamilies('python3 -m pytest tests/')).toEqual(['test']);
    expect(classifyCheckFamilies('node --test tests/a.test.mjs')).toEqual(['test']);
    expect(classifyCheckFamilies('env CI=1 pnpm exec vitest run | tail -n 20')).toEqual([]);
    expect(
      classifyCheckFamilies('set -o pipefail && env CI=1 pnpm exec vitest run | tail -n 20'),
    ).toEqual(['test']);
    expect(classifyCheckFamilies('bash -o pipefail -c "pnpm exec vitest run | tail -n 20"')).toEqual([
      'test',
    ]);
    expect(classifyCheckFamilies('npx vitest run tests/a.test.ts 2>&1 | grep -E "FAIL" | head -n 40')).toEqual([]);
    expect(classifyCheckFamilies('sh -c "cd pkg && pnpm test"')).toEqual(['test']);
    expect(new Set(classifyCheckFamilies('pnpm typecheck && pnpm exec vitest run'))).toEqual(
      new Set(['typecheck', 'test']),
    );

    expect(classifyCheckFamilies('tsc --noEmit')).toEqual(['typecheck']);
    expect(classifyCheckFamilies('pnpm -C apps/web exec tsc --noEmit')).toEqual(['typecheck']);
    expect(classifyCheckFamilies('pnpm typecheck')).toEqual(['typecheck']);
    expect(classifyCheckFamilies('yarn tsc --noEmit')).toEqual(['typecheck']);

    expect(classifyCheckFamilies('pnpm run build')).toEqual(['build']);
    expect(classifyCheckFamilies('go build ./...')).toEqual(['build']);
    expect(classifyCheckFamilies('cargo build')).toEqual(['build']);

    expect(classifyCheckFamilies('eslint src/')).toEqual(['lint']);
    expect(classifyCheckFamilies('biome check src/')).toEqual(['lint']);
    expect(classifyCheckFamilies('ruff check .')).toEqual(['lint']);
    expect(classifyCheckFamilies('golangci-lint run')).toEqual(['lint']);
    expect(classifyCheckFamilies('go vet ./...')).toEqual(['lint']);
    expect(classifyCheckFamilies('pnpm lint')).toEqual(['lint']);

    // rg "vitest" exiting 1 MUST NOT fail the task as "final test check failed"
    const rgNoMatch = evaluateWorkerOutcome({
      taskKey: 'P1-3-RG',
      roleId: 'fixer',
      taskObjective: 'Remove unused helper and report findings',
      replyText: '## Summary\nNo references remain.\n\n## Artifacts\n- 无',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 't1',
          toolName: 'run_command',
          command: 'rg "vitest" src/foo',
          started: true,
          completed: true,
          exitCode: 1,
        },
      ],
    });
    expect(rgNoMatch.outcome).toBe('done');

    // echo "vitest" exiting 0 MUST NOT forge a passing test gate
    const echoForge = evaluateWorkerOutcome({
      taskKey: 'P1-3-ECHO',
      roleId: 'fixer',
      taskObjective: 'Fix bug and verify',
      taskAcceptance: 'vitest 通过',
      replyText: '## Summary\n已通过。\n\n## Artifacts\n- 无',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 't1',
          toolName: 'run_command',
          command: 'echo "vitest"',
          started: true,
          completed: true,
          exitCode: 0,
          output: 'vitest',
        },
      ],
    });
    expect(echoForge.outcome).toBe('blocked');
    expect(echoForge.errorCategory).toBe('missing_verification_evidence');

    // Under #378 semantics, failing test check when acceptance requires vitest blocks with missing_verification_evidence
    const realTestFail = evaluateWorkerOutcome({
      taskKey: 'P1-3-REAL-FAIL',
      roleId: 'fixer',
      taskObjective: 'Fix bug',
      taskAcceptance: 'vitest 通过',
      replyText: '## Summary\nDone.\n\n## Artifacts\n- src/a.ts',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 't1',
          toolName: 'run_command',
          command: 'cd /repo && pnpm exec vitest run tests/a.test.ts',
          started: true,
          completed: true,
          exitCode: 1,
        },
      ],
    });
    expect(realTestFail.outcome).toBe('blocked');
    expect(realTestFail.errorCategory).toBe('missing_verification_evidence');

    // Read-only roles (explorer/oracle) MUST skip final test/build failure inference
    for (const roRole of ['explorer', 'oracle'] as const) {
      const roOutcome = evaluateWorkerOutcome({
        taskKey: `P1-3-RO-${roRole.toUpperCase()}`,
        roleId: roRole,
        taskObjective: 'Inspect codebase and diagnose failing build',
        replyText: '## Summary\nRoot cause identified.\n\n## Artifacts\n- 无',
        stopReason: 'completed',
        toolExecutions: [
          {
            toolCallId: 't1',
            toolName: 'run_command',
            command: 'go build ./...',
            started: true,
            completed: true,
            exitCode: 1,
          },
          {
            toolCallId: 't2',
            toolName: 'run_command',
            command: 'pnpm exec vitest run tests/a.test.ts',
            started: true,
            completed: true,
            exitCode: 1,
          },
        ],
      });
      expect(roOutcome.outcome, `expected done for read-only role ${roRole}`).toBe('done');
    }
  });
});

describe('S-199 Phase 5 Q1 (G1): end-to-end SessionTaskService & TaskDispatchManager integration', () => {
  it('marks standalone 404 error envelope as failed, excludes from handoff cache, exposes errorCategory+taskKey, and enforces 3-attempt cap on retry', async () => {
    const dir = await makeTempDir('orc-s199-q1-404-');
    const bare404 = JSON.stringify({
      error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' },
    });
    const bridge = new FakeBridge(async () => ({
      text: bare404,
      stopReason: 'completed',
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q1 404 Envelope Test',
      goal: 'Verify 404 envelope fails and respects 3-attempt retry budget',
      cwd: dir,
      useWorktree: false,
    });
    const t1 = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-404',
      title: 'Implement schema slimming',
      objective: 'Update schema builder without side effects',
      roleId: 'fixer',
    });

    const tools = getSessionTaskTools(app, ws);
    const toolCtx = {
      runId: 'q1_404_call',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    // Attempt 1 via dispatch + wait
    const dispatched = JSON.parse(
      (await tools.get('task_dispatch')!.execute({ mode: 'next_wave' }, toolCtx)).content,
    ) as TaskDispatchResult;
    const waited = JSON.parse(
      (await tools.get('task_wait')!.execute({ runId: dispatched.runId, maxWaitMs: 10_000 }, toolCtx))
        .content,
    ) as TaskWaitResult;

    expect(waited.completedKeys).toEqual([]);
    expect(waited.failedKeys).toEqual(['Q1-404']);
    expect(waited.waveResult?.executed[0]).toMatchObject({
      key: 'Q1-404',
      status: 'failed',
      errorCategory: 'provider_error_envelope',
      attempts: 1,
    });
    expect(waited.waveResult?.executed[0]?.error).toContain('provider_error_envelope');
    expect(waited.waveResult?.executed[0]?.error).toContain('Q1-404');
    // Must NOT enter successful handoff cache
    expect(app.sessionTasks.getCapturedTaskHandoff(t1.id)).toBeUndefined();

    // task_get_output synchronizes failed status and errorCategory
    const outputRes = JSON.parse(
      (await tools.get('task_get_output')!.execute({ taskRef: 'Q1-404' }, toolCtx)).content,
    ) as TaskOutputResult;
    expect(outputRes.status).toBe('failed');
    expect(outputRes.errorCategory).toBe('provider_error_envelope');
    expect(outputRes.error).toContain('Q1-404');

    // Non-side-effecting 404 can retry on same key up to MAX_TASK_ATTEMPTS = 3, then pauses session
    await expect(
      app.sessionTasks.retryTask(ws.id, 'Q1-404', { enforceRetryLimit: true }),
    ).rejects.toThrow(/provider_error_envelope/);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'Q1-404')?.attempts).toBe(2);

    await expect(
      app.sessionTasks.retryTask(ws.id, 'Q1-404', { enforceRetryLimit: true }),
    ).rejects.toThrow(TaskRetryExhaustedError);
    const after3 = app.store.getSessionTaskByKey('work_session', ws.id, 'Q1-404')!;
    expect(after3.attempts).toBe(MAX_TASK_ATTEMPTS);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('paused');
  });

  it('marks non-fast-forward git push rejection as failed and strictly forbids automatic replay (0 side-effect replays)', async () => {
    const dir = await makeTempDir('orc-s199-q1-nonff-');
    let bridgeCalls = 0;
    const bridge = new FakeBridge(async () => {
      bridgeCalls += 1;
      return {
        text: [
          'To /tmp/synthetic-origin.git',
          ' ! [rejected] synthetic-head -> main (non-fast-forward)',
          'error: failed to push some refs to \'/tmp/synthetic-origin.git\'',
        ].join('\n'),
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q1 Push Rejection Test',
      goal: 'Reject non-fast-forward false completion and block auto replay',
      cwd: dir,
      useWorktree: false,
    });
    const tPush = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-PUSH',
      title: 'Push verified commit',
      objective: 'Push verified candidate commit to origin/main',
      roleId: 'helper',
    });

    await expect(
      app.sessionTasks.runTask(ws.id, 'Q1-PUSH', { enforceRetryLimit: true }),
    ).rejects.toThrow(/git_push_rejected/);

    const persisted = app.store.getSessionTaskById(tPush.id)!;
    expect(persisted.status).toBe('failed');
    expect(persisted.error).toContain('git_push_rejected');
    expect(app.sessionTasks.getCapturedTaskHandoff(tPush.id)).toBeUndefined();
    expect(bridgeCalls).toBe(1);

    // Automatic replay via retryTask or dispatchRetryTask MUST be blocked with zero extra worker calls
    await expect(
      app.sessionTasks.retryTask(ws.id, 'Q1-PUSH', { enforceRetryLimit: true }),
    ).rejects.toThrow(PartialRerunSideEffectBlockedError);
    expect(() =>
      app.sessionTasks.dispatchRetryTask(ws.id, 'Q1-PUSH', { enforceRetryLimit: true }),
    ).toThrow(PartialRerunSideEffectBlockedError);
    expect(bridgeCalls).toBe(1);
  });

  it('marks explicit write permission denial as failed and forbids automatic replay', async () => {
    const dir = await makeTempDir('orc-s199-q1-perm-deny-');
    let bridgeCalls = 0;
    const bridge = new EventEmittingBridge(async (req) => {
      bridgeCalls += 1;
      if (req.onAskPermission) {
        const decision = await req.onAskPermission(
          {
            requestId: 'req-deny-write',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'git push origin main',
            input: { command: 'git push origin main' },
          },
          'danger:remote_write',
        );
        return {
          text: `Permission decision was ${decision}; write action could not run.`,
          stopReason: 'completed',
        };
      }
      return { text: 'No permission handler', stopReason: 'completed' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q1 Permission Denial Test',
      goal: 'Fail task on explicit write permission denial without auto replay',
      cwd: dir,
      useWorktree: false,
    });
    const tWrite = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-DENY',
      title: 'Push remote release',
      objective: 'Push release commit to remote',
      roleId: 'helper',
    });

    await expect(
      app.sessionTasks.runTask(ws.id, 'Q1-DENY', {
        enforceRetryLimit: true,
        callbacks: {
          onAskPermission: async () => 'deny',
        },
      }),
    ).rejects.toThrow(/permission_denied/);

    const persisted = app.store.getSessionTaskById(tWrite.id)!;
    expect(persisted.status).toBe('failed');
    expect(persisted.error).toContain('permission_denied');
    expect(app.sessionTasks.getCapturedTaskHandoff(tWrite.id)).toBeUndefined();
    expect(bridgeCalls).toBe(1);

    await expect(
      app.sessionTasks.retryTask(ws.id, 'Q1-DENY', { enforceRetryLimit: true }),
    ).rejects.toThrow(PartialRerunSideEffectBlockedError);
    expect(bridgeCalls).toBe(1);
  });

  it('handles intermediate-progress-only replies: preserves waiting_approval, marks stopped progress as blocked (never completed), blocks downstream, and skips continuation after writes', async () => {
    const dir = await makeTempDir('orc-s199-q1-progress-');
    let writeProgressCalls = 0;
    const bridge = new EventEmittingBridge(async (req, idx) => {
      if (req.input.includes('Q1-ACTIVE-CMD')) {
        return {
          text: '正在运行测试套件，稍后汇报结果...',
          stopReason: 'completed',
          events: [
            {
              type: 'tool.started',
              runId: `run_q1_${idx}`,
              sequence: 1,
              timestamp: new Date().toISOString(),
              toolCallId: 'cmd_still_running',
              toolName: 'run_command',
              title: 'pnpm test',
              input: { command: 'pnpm test' },
            },
          ],
        };
      }
      if (req.input.includes('Q1-WRITE-THEN-PROGRESS')) {
        writeProgressCalls += 1;
        return {
          text: '接下来我将检查修改结果并继续验证...',
          stopReason: 'completed',
          events: [
            {
              type: 'tool.started',
              runId: `run_q1_${idx}`,
              sequence: 1,
              timestamp: new Date().toISOString(),
              toolCallId: 'w_1',
              toolName: 'write_file',
              input: { path: 'src/demo.ts' },
            },
            {
              type: 'tool.completed',
              runId: `run_q1_${idx}`,
              sequence: 2,
              timestamp: new Date().toISOString(),
              toolCallId: 'w_1',
              toolName: 'write_file',
              isError: false,
              content: 'ok',
            },
          ],
        };
      }
      return {
        text: '正在执行验收检查，稍后汇报最终结论...',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q1 Progress & Blocked Propagation Test',
      goal: 'Ensure blocked tasks are never misclassified as completed',
      cwd: dir,
      useWorktree: false,
    });

    const tProg = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-PROG',
      title: 'Run final audit',
      objective: 'Run verification audit and report conclusion',
      roleId: 'helper',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-DOWNSTREAM',
      title: 'Downstream delivery step',
      objective: 'Depend on Q1-PROG',
      dependsOn: ['Q1-PROG'],
      roleId: 'helper',
    });

    const tools = getSessionTaskTools(app, ws);
    const toolCtx = {
      runId: 'q1_prog_call',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    const dispatched = JSON.parse(
      (await tools.get('task_dispatch')!.execute({ mode: 'next_wave' }, toolCtx)).content,
    ) as TaskDispatchResult;
    const waited = JSON.parse(
      (await tools.get('task_wait')!.execute({ runId: dispatched.runId, maxWaitMs: 10_000 }, toolCtx))
        .content,
    ) as TaskWaitResult;

    // Q1-PROG MUST be blocked, NEVER in completedKeys, and downstream Q1-DOWNSTREAM is blocked too
    expect(waited.completedKeys).toEqual([]);
    expect(waited.failedKeys).toEqual([]);
    expect(waited.blockedKeys).toContain('Q1-PROG');
    expect(waited.waveResult?.blockedKeys).toContain('Q1-PROG');
    expect(waited.waveResult?.blockedKeys).toContain('Q1-DOWNSTREAM');
    expect(waited.nextRunnableKeys).not.toContain('Q1-DOWNSTREAM');
    expect(app.sessionTasks.getCapturedTaskHandoff(tProg.id)).toBeUndefined();

    // Compact wait formatting MUST NOT report a blocked task as status='done'
    const compact: CompactTaskWaitResult = app.sessionTasks.formatCompactWaitResult(ws.id, waited, {
      markDeltaReported: false,
    });
    expect(compact.blockedKeys).toContain('Q1-PROG');
    expect(compact.completed.find((c) => c.key === 'Q1-PROG')?.status).toBe('blocked');

    // task_get_output exposes blocked status, errorCategory, and missingItems
    const out = app.sessionTasks.getTaskOutput(ws.id, 'Q1-PROG');
    expect(out.status).toBe('blocked');
    expect(out.errorCategory).toBe('premature_progress');
    expect(out.missingItems).toContain('terminal_verification_result');

    // Active command still running -> blocked (active_command_pending)
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-ACTIVE-CMD',
      title: 'Long command task',
      objective: 'Run long test command',
      roleId: 'helper',
    });
    const activeCmdRes = await app.sessionTasks.runTask(ws.id, 'Q1-ACTIVE-CMD');
    expect(activeCmdRes.task.status).toBe('blocked');
    expect(activeCmdRes.outcomeDecision?.errorCategory).toBe('active_command_pending');

    // Write already occurred before progress-only reply -> MUST NOT auto-continue (only 1 call)
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-WRITE-THEN-PROGRESS',
      title: 'Write then progress',
      objective: 'Write file and verify',
      roleId: 'reviewer', // even on guarded role, writes forbid automatic continuation!
    });
    const writeProgRes = await app.sessionTasks.runTask(ws.id, 'Q1-WRITE-THEN-PROGRESS');
    expect(writeProgressCalls).toBe(1);
    expect(writeProgRes.task.status).toBe('blocked');
    expect(writeProgRes.outcomeDecision?.errorCategory).toBe('premature_progress');

    // Pending approval active when worker returns -> preserves waiting_approval (never overwritten to done)
    const waitingTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-KEEP-WAITING',
      title: 'Await remote approval',
      objective: 'Wait for approval before finishing',
      roleId: 'helper',
    });
    const waitingRes = await app.sessionTasks.runTask(ws.id, 'Q1-KEEP-WAITING', {
      callbacks: {
        onTaskStart: (startedTask) => {
          app.store.updateSessionTask(startedTask.id, { status: 'waiting_approval' });
        },
      },
    });
    expect(waitingRes.task.status).toBe('waiting_approval');
    expect(app.store.getSessionTaskById(waitingTask.id)?.status).toBe('waiting_approval');
    expect(app.sessionTasks.getCapturedTaskHandoff(waitingTask.id)).toBeUndefined();
  });

  it('keeps red-then-green fixes and reviewer FAIL verdicts as done while preserving reviewer blocking findings & remediation proposals', async () => {
    const dir = await makeTempDir('orc-s199-q1-positive-');
    const bridge = new EventEmittingBridge(async (req, idx) => {
      if (req.input.includes('· Q1-RED-GREEN —')) {
        return {
          text: '## Summary\nInitial test failed, applied fix, re-ran vitest (exit code 0, all green).\n\n## Artifacts\n- 无',
          stopReason: 'completed',
          events: [
            {
              type: 'tool.started',
              runId: `run_q1_${idx}`,
              sequence: 1,
              timestamp: new Date().toISOString(),
              toolCallId: 'chk_1',
              toolName: 'run_command',
              input: { command: 'pnpm exec vitest run tests/demo.test.ts' },
            },
            {
              type: 'tool.completed',
              runId: `run_q1_${idx}`,
              sequence: 2,
              timestamp: new Date().toISOString(),
              toolCallId: 'chk_1',
              toolName: 'run_command',
              isError: true,
              content: 'FAIL exit code 1',
            },
            {
              type: 'tool.started',
              runId: `run_q1_${idx}`,
              sequence: 3,
              timestamp: new Date().toISOString(),
              toolCallId: 'chk_2',
              toolName: 'run_command',
              input: { command: 'pnpm exec vitest run tests/demo.test.ts' },
            },
            {
              type: 'tool.completed',
              runId: `run_q1_${idx}`,
              sequence: 4,
              timestamp: new Date().toISOString(),
              toolCallId: 'chk_2',
              toolName: 'run_command',
              isError: false,
              content: 'PASS exit code 0',
            },
          ],
        };
      }
      return {
        text: [
          'Verdict: FAIL',
          '',
          '## Findings',
          '- [P1] Missing check for remote tip drift before push in git-delivery-inspector.ts.',
          '',
          '## Summary',
          'Review completed: FAIL with 1 P1 blocking finding; remediation proposal filed.',
          '',
          '## Artifacts',
          '- 无',
        ].join('\n'),
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q1 Anti-False-Positive & Reviewer FAIL Test',
      goal: 'Verify red-then-green and reviewer FAIL findings',
      cwd: dir,
      useWorktree: false,
    });

    const tFix = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-RED-GREEN',
      title: 'Fix and re-verify',
      objective: 'Fix test failure and re-run vitest',
      roleId: 'fixer',
    });
    const tRev = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-REV-FAIL',
      title: 'Independent review',
      objective: 'Review changes and report PASS or FAIL with findings',
      dependsOn: ['Q1-RED-GREEN'],
      roleId: 'reviewer',
    });

    // Wave 1: red-then-green fixer succeeds -> done & enters handoff cache
    const wave1 = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    expect(wave1.failedKeys).toEqual([]);
    expect(wave1.executed[0]?.status).toBe('done');
    expect(app.sessionTasks.getCapturedTaskHandoff(tFix.id)).toBeDefined();

    // Simulate reviewer proposing a remediation follow-up task
    app.sessionTasks.proposeDynamicTask(ws.id, {
      title: 'Fix remote tip drift check',
      objective: 'Add remote SHA re-check before push',
      proposedByTaskId: tRev.id,
      roleId: 'fixer',
    });

    // Wave 2: reviewer outputs FAIL + P1 finding -> review task is done, findings & proposal traceable
    const wave2 = await app.sessionTasks.runTaskWave(ws.id, { mode: 'next_wave' });
    expect(wave2.failedKeys).toEqual([]);
    expect(wave2.executed[0]).toMatchObject({
      key: 'Q1-REV-FAIL',
      status: 'done',
      reviewVerdict: 'FAIL',
    });
    expect(wave2.executed[0]?.blockingFindings).toHaveLength(1);
    expect(wave2.pendingProposals).toHaveLength(1);
    expect(wave2.allDone).toBe(false);
    expect(wave2.adaptationGuidance).toContain('Reviewer reported FAIL');

    const revOutput = app.sessionTasks.getTaskOutput(ws.id, 'Q1-REV-FAIL');
    expect(revOutput.status).toBe('done');
    expect(revOutput.reviewVerdict).toBe('FAIL');
    expect(revOutput.blockingFindings?.[0]).toContain('remote tip drift');

    const revHandoff = app.sessionTasks.getCapturedTaskHandoff(tRev.id);
    expect(revHandoff?.unresolvedItems.some((item) => item.includes('remote tip drift'))).toBe(true);
  });

  it('retains mutating/external permission denials across empty-output recovery turns while allowing clean non-mutating readonly recovery', async () => {
    const dir = await makeTempDir('orc-s199-q1-recovery-denials-');
    let activeCase: 'mutating' | 'readonly' = 'mutating';
    let mutatingCalls = 0;
    let readonlyCalls = 0;

    const bridge = new EventEmittingBridge(async () => {
      const now = new Date().toISOString();
      if (activeCase === 'mutating') {
        mutatingCalls += 1;
        if (mutatingCalls === 1) {
          return {
            text: '',
            events: [
              {
                type: 'permission.requested',
                runId: 'r_mut_1',
                sequence: 1,
                timestamp: now,
                request: {
                  requestId: 'p_mut_1',
                  toolName: 'run_command',
                  title: 'git push origin main',
                  input: { command: 'git push origin main' },
                },
              },
              {
                type: 'permission.resolved',
                runId: 'r_mut_1',
                sequence: 2,
                timestamp: now,
                requestId: 'p_mut_1',
                decision: { outcome: 'deny', reason: 'denied by user' },
              },
            ],
          };
        }
        return { text: '## Summary\nAttempted to continue after denied push.' };
      }

      readonlyCalls += 1;
      if (readonlyCalls === 1) {
        return {
          text: '',
          events: [
            {
              type: 'permission.requested',
              runId: 'r_ro_1',
              sequence: 1,
              timestamp: now,
              request: {
                requestId: 'p_ro_1',
                toolName: 'shell',
                title: 'Execute',
                input: { command: 'cat src/index.ts' },
              },
            },
            {
              type: 'permission.resolved',
              runId: 'r_ro_1',
              sequence: 2,
              timestamp: now,
              requestId: 'p_ro_1',
              decision: { outcome: 'deny', reason: 'readonly' },
            },
          ],
        };
      }
      return { text: 'Recovered using read_file.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q1 Recovery Denial Retention',
      goal: 'Ensure mutating denials survive empty-output recovery',
      cwd: dir,
      useWorktree: false,
    });

    activeCase = 'mutating';
    const tMut = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-REC-MUTATING',
      title: 'Mutating denial recovery guard',
      objective: 'Q1-REC-MUTATING: run action',
      roleId: 'helper',
    });
    await expect(app.sessionTasks.runTask(ws.id, tMut.id)).rejects.toThrow(/\[permission_denied\]/);
    expect(app.store.getSessionTaskById(tMut.id)?.status).toBe('failed');
    expect(mutatingCalls).toBe(2);

    activeCase = 'readonly';
    const tRo = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'Q1-REC-READONLY',
      title: 'Non-mutating readonly recovery',
      objective: 'Q1-REC-READONLY: inspect files',
      roleId: 'explorer',
    });
    const roRes = await app.sessionTasks.runTask(ws.id, tRo.id, { permissionMode: 'readonly' });
    expect(roRes.task.status).toBe('done');
    expect(readonlyCalls).toBe(2);
  });

  it('P1-1 strict read-only whitelist: never clears fixer/helper denials, user_denied*, approval_wait_timeout, non_interactive_ask_denied, or mutating commands (rm, sed -i, redirect, tee, sqlite3) across empty-output recovery', async () => {
    const dir = await makeTempDir('orc-s199-q1-p1-1-whitelist-');

    const cases: ReadonlyArray<{
      readonly key: string;
      readonly roleId: 'fixer' | 'helper' | 'explorer';
      readonly permissionMode?: 'auto' | 'readonly';
      readonly command: string;
      readonly reason: string;
      readonly expectPass: boolean;
    }> = [
      // Non-read-only roles (fixer/helper): NEVER cleared regardless of command/reason
      {
        key: 'FIX-USER-DENY',
        roleId: 'fixer',
        command: 'rm secret.key',
        reason: 'user_denied_once',
        expectPass: false,
      },
      {
        key: 'HELP-TIMEOUT',
        roleId: 'helper',
        command: "sed -i 's/old/new/g' config.yaml",
        reason: 'approval_wait_timeout',
        expectPass: false,
      },
      {
        key: 'FIX-SQLITE',
        roleId: 'fixer',
        command: 'sqlite3 data.db "DELETE FROM sessions"',
        reason: 'non_interactive_ask_denied',
        expectPass: false,
      },
      {
        key: 'HELP-REDIRECT',
        roleId: 'helper',
        command: 'echo token > leaked.txt',
        reason: 'user_denied',
        expectPass: false,
      },
      {
        key: 'FIX-TEE',
        roleId: 'fixer',
        command: 'cat a.txt | tee b.txt',
        reason: 'user_denied',
        expectPass: false,
      },
      // Read-only explorer with non-whitelist reason OR mutating command: NEVER cleared
      {
        key: 'EXP-USER-DENY',
        roleId: 'explorer',
        permissionMode: 'readonly',
        command: 'cat src/index.ts',
        reason: 'user_denied',
        expectPass: false,
      },
      {
        key: 'EXP-TIMEOUT',
        roleId: 'explorer',
        permissionMode: 'readonly',
        command: 'cat src/index.ts',
        reason: 'approval_wait_timeout',
        expectPass: false,
      },
      {
        key: 'EXP-RM-SECRET',
        roleId: 'explorer',
        permissionMode: 'readonly',
        command: 'rm secret.key',
        reason: 'readonly',
        expectPass: false,
      },
      {
        key: 'EXP-SED-I',
        roleId: 'explorer',
        permissionMode: 'readonly',
        command: "sed -i 's/a/b/' src/app.ts",
        reason: 'acp_readonly_only_enforced',
        expectPass: false,
      },
      {
        key: 'EXP-SQLITE',
        roleId: 'explorer',
        permissionMode: 'readonly',
        command: 'sqlite3 app.db "VACUUM"',
        reason: 'plugin_denied_in_readonly',
        expectPass: false,
      },
      // Read-only explorer with automatic read-only gate denial on benign command: allowed to recover cleanly
      {
        key: 'EXP-ACP-RO-OK',
        roleId: 'explorer',
        permissionMode: 'readonly',
        command: 'cat src/index.ts',
        reason: 'acp_readonly_only_enforced',
        expectPass: true,
      },
      {
        key: 'EXP-PLUGIN-RO-OK',
        roleId: 'explorer',
        permissionMode: 'readonly',
        command: 'cat src/index.ts',
        reason: 'plugin_denied_in_readonly',
        expectPass: true,
      },
    ];

    let currentCase = cases[0]!;
    let turnCount = 0;

    const bridge = new EventEmittingBridge(async () => {
      turnCount += 1;
      const now = new Date().toISOString();
      if (turnCount === 1) {
        return {
          text: '',
          events: [
            {
              type: 'permission.requested',
              runId: `r_${currentCase.key}_1`,
              sequence: 1,
              timestamp: now,
              request: {
                requestId: `p_${currentCase.key}_1`,
                toolName: 'run_command',
                title: currentCase.command,
                input: { command: currentCase.command },
              },
            },
            {
              type: 'permission.resolved',
              runId: `r_${currentCase.key}_1`,
              sequence: 2,
              timestamp: now,
              requestId: `p_${currentCase.key}_1`,
              decision: { outcome: 'deny', reason: currentCase.reason },
            },
          ],
        };
      }
      return {
        text: '## Summary\nRecovered cleanly using read-only inspection.\n## Artifacts\n- 无',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Q1 P1-1 Strict Whitelist',
      goal: 'Verify strict readonly recovery denial whitelist',
      cwd: dir,
      useWorktree: false,
    });

    for (const c of cases) {
      currentCase = c;
      turnCount = 0;
      const t = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: c.key,
        title: `Case ${c.key}`,
        objective: `Execute ${c.key}`,
        roleId: c.roleId,
      });
      if (c.expectPass) {
        const res = await app.sessionTasks.runTask(ws.id, t.id, {
          ...(c.permissionMode ? { permissionMode: c.permissionMode } : {}),
        });
        expect(res.task.status, `expected ${c.key} to pass`).toBe('done');
      } else {
        await expect(
          app.sessionTasks.runTask(ws.id, t.id, {
            ...(c.permissionMode ? { permissionMode: c.permissionMode } : {}),
          }),
          `expected ${c.key} to fail with [permission_denied]`,
        ).rejects.toThrow(/\[permission_denied\]/);
        expect(app.store.getSessionTaskById(t.id)?.status).toBe('failed');
      }
    }
  });
});
