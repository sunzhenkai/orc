import { describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOrcApp } from '../src/app/orc-app.js';
import { resolveTaskAcceptanceRequirements } from '../src/domain/acceptance-spec.js';
import { detectPrematureProgressReply } from '../src/domain/delivery-preflight.js';
import { isDesignReviewTask } from '../src/domain/review-governance.js';
import { BUILT_IN_ROLE_SPECS, inferDefaultSpecialistRole } from '../src/domain/roles.js';
import {
  extractReviewVerdictAndFindings,
  extractStructuredReviewResultBlock,
} from '../src/domain/task-outcome-evaluator.js';
import { isSessionTaskKind, SESSION_TASK_KINDS } from '../src/domain/types.js';
import { evaluateSessionVerificationGate } from '../src/domain/verification-gate.js';
import { FakeBridge } from './helpers/fake-bridge.js';

describe('S-382 Wave 3: Structured reviewer protocol, explicit taskKind enums & deduplicated heuristics', () => {
  it('parses fenced ```orc-review-result and HTML comment payloads with precedence over conflicting prose', () => {
    const fencedReply = [
      '本次审查讨论了历史 FAIL 样例与代码里的 `PASS` 常量，最终结论见结构化结果：',
      '```orc-review-result',
      JSON.stringify({
        verdict: 'PASS',
        findings: [
          {
            id: 'F-1',
            severity: 'P2',
            summary: '建议给辅助函数补充边界注释',
            targetKeys: ['T1'],
          },
        ],
      }),
      '```',
    ].join('\n');

    const structured = extractStructuredReviewResultBlock(fencedReply);
    expect(structured?.reviewVerdict).toBe('PASS');
    expect(structured?.blockingFindings).toEqual([]);
    expect(structured?.structuredFindings).toHaveLength(1);
    expect(structured?.structuredFindings[0]).toMatchObject({
      localId: 'F-1',
      severity: 'P2',
      targetKeys: ['T1'],
    });

    // extractReviewVerdictAndFindings must use the structured block and never trigger a prose PASS+FAIL conflict
    const evaluated = extractReviewVerdictAndFindings(fencedReply);
    expect(evaluated.reviewVerdict).toBe('PASS');
    expect(evaluated.blockingFindings).toEqual([]);

    // HTML comment form with P0/P1 blocking findings + premature-progress protection
    const commentReply = [
      '审查已完成。',
      '<!-- orc-review-result: {"verdict":"FAIL","findings":[{"id":"R-1","severity":"P0","summary":"SQL 注入未参数化","targetKeys":["T2"]}]} -->',
    ].join('\n');
    const failEval = extractReviewVerdictAndFindings(commentReply);
    expect(failEval.reviewVerdict).toBe('FAIL');
    expect(failEval.blockingFindings).toEqual(['SQL 注入未参数化']);
    expect(detectPrematureProgressReply(commentReply).isPremature).toBe(false);
  });

  it('returns empty verdict/findings when no structured block or malformed JSON is present (prose scraping removed)', () => {
    const malformed = [
      '```orc-review-result',
      '{not-json',
      '```',
      'Verdict: FAIL',
      '- [P1] 缺少空值校验导致崩溃',
    ].join('\n');
    const evaluated = extractReviewVerdictAndFindings(malformed);
    expect(evaluated.reviewVerdict).toBeUndefined();
    expect(evaluated.blockingFindings).toEqual([]);
  });

  it('supports explicit delivery and design_review taskKind enums across role inference, review governance, and acceptance requirements', () => {
    expect(SESSION_TASK_KINDS).toContain('delivery');
    expect(SESSION_TASK_KINDS).toContain('design_review');
    expect(isSessionTaskKind('delivery')).toBe(true);
    expect(isSessionTaskKind('design_review')).toBe(true);

    // Role inference respects explicit taskKind without needing title keywords
    expect(inferDefaultSpecialistRole({ title: '最终步骤', taskKind: 'delivery' })).toBe('helper');
    expect(inferDefaultSpecialistRole({ title: '阶段卡点', taskKind: 'design_review' })).toBe(
      'reviewer',
    );
    expect(inferDefaultSpecialistRole({ title: '阶段卡点', taskKind: 'verification' })).toBe(
      'reviewer',
    );

    // Review governance recognizes explicit taskKind === 'design_review' without title/key regex
    expect(
      isDesignReviewTask({
        key: 'T9',
        title: '任意自定义标题',
        roleId: 'oracle',
        taskKind: 'design_review',
      }),
    ).toBe(true);

    // Acceptance requirements skip forced prose code checks for design_review tasks without explicit checks
    const reqs = resolveTaskAcceptanceRequirements({
      task: {
        title: '任意自定义标题',
        taskKind: 'design_review',
        acceptance: '确认方案里写清 vitest 与 pnpm build 计划',
      },
    });
    expect(reqs.hasMachineCheckRequirement).toBe(false);
  });

  it('closes reviewer structured contract (verifiesFindingIds + systemPrompt + brief) and downgrades unpersisted prose review FAIL to warning', async () => {
    // 1) Parser extracts verifiesFindingIds cleanly
    const reReviewReply = [
      '```orc-review-result',
      JSON.stringify({
        verdict: 'PASS',
        findings: [],
        verifiesFindingIds: ['F-1', ' F-2 ', 'F-1'],
      }),
      '```',
    ].join('\n');
    const parsed = extractStructuredReviewResultBlock(reReviewReply);
    expect(parsed?.reviewVerdict).toBe('PASS');
    expect(parsed?.verifiesFindingIds).toEqual(['F-1', 'F-2']);

    // 2) Built-in reviewer prompt documents exact schema
    const revPrompt = BUILT_IN_ROLE_SPECS.reviewer.systemPrompt;
    expect(revPrompt).toContain('orc-review-result');
    expect(revPrompt).toContain('"verdict"');
    expect(revPrompt).toContain('"findings"');
    expect(revPrompt).toContain('"verifiesFindingIds"');

    // 3) Worker brief for reviewer tasks requires orc-review-result JSON block, and unpersisted prose FAIL only warns
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orc-s221-step1-'));
    let capturedReviewBrief = '';
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· REV-BRIEF ')) {
        capturedReviewBrief = req.input;
      }
      return {
        text: [
          '## Summary',
          'Checked.',
          '```orc-review-result',
          '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
          '```',
        ].join('\n'),
        stopReason: 'completed',
      };
    });
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    try {
      app.agents.addProvider({
        id: 'primary',
        name: 'Primary',
        kind: 'openai-compatible',
        baseUrl: 'https://primary.example.com/v1',
        apiKey: 'test-key-s221-step1',
        defaultModel: 'model-v1',
        models: ['model-v1'],
        enabled: true,
      });
      app.agents.useProvider('primary');
      app.agents.setDefaultHarnessKind('native');
      app.roles.setRoleBinding('reviewer', {
        harnessKind: 'native',
        providerId: 'primary',
        model: 'model-v1',
      });

      const ws = app.workSessions.createWorkSession({
        title: 'S221 Step1 Contract',
        goal: 'Verify reviewer brief contract and prose fallback downgrade',
        cwd: dir,
        preset: 'fix',
        useWorktree: false,
      });

      const revTask = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV-BRIEF',
        title: 'Review change',
        objective: 'Check diff',
        roleId: 'reviewer',
        stepId: 'verify',
      });
      await app.sessionTasks.runTask(ws.id, revTask.id);
      expect(capturedReviewBrief).toContain('orc-review-result');
      expect(capturedReviewBrief).toContain('"verifiesFindingIds"');

      // Legacy reviewer task with NO persisted task_acceptance_results or review_findings, only prose FAIL in transcript
      const workerSess = app.store.createSession({
        domainId: ws.domainId,
        kind: 'task_worker',
        workSessionId: ws.id,
        title: 'Legacy review worker',
        cwd: dir,
      });
      app.store.appendMessage({
        sessionId: workerSess.id,
        role: 'user',
        content: `# Task Execution Brief: ${ws.code} · LEGACY-REV — Old review`,
      });
      app.store.appendMessage({
        sessionId: workerSess.id,
        role: 'assistant',
        content: 'Verdict: FAIL\n- [P1] Unpersisted prose defect',
      });
      const legacyRev = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'LEGACY-REV',
        title: 'Old review',
        objective: 'Legacy review without persisted rows',
        roleId: 'reviewer',
        stepId: 'verify',
      });
      app.store.updateSessionTask(legacyRev.id, {
        status: 'done',
        attempts: 1,
        workerSessionId: workerSess.id,
        summary: 'Verdict: FAIL\n- [P1] Unpersisted prose defect',
      });

      const gate = app.workSessions.evaluateVerificationGate(ws.id, {
        targetKind: 'session_complete',
      });
      expect(gate.allowed).toBe(true);
      expect(gate.blockingKeys).toEqual([]);

      // Direct unit check on evaluateSessionVerificationGate with rawOutput-only hint (no persisted rows)
      const directGate = evaluateSessionVerificationGate({
        session: ws,
        targetKind: 'session_complete',
        tasks: [app.store.getSessionTaskById(legacyRev.id)!],
        taskOutcomes: new Map([
          [legacyRev.id, { rawOutput: 'Verdict: FAIL\n- [P1] Prose only' }],
        ]),
      });
      expect(directGate.allowed).toBe(true);
      expect(directGate.blockingKeys).toEqual([]);
    } finally {
      await app.close();
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
