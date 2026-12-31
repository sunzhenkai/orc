import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  extractReplyQuickActionsFromDispositionSection,
  extractReplyQuickActionsFromText,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { renderInboxSummaryLines } from '../src/cli/tui/inbox-summary-formatter.js';
import { ORC_DECISION_MARKER, type SessionHandoffView } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\]8;;[^\x07]*\x07/gu, '');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-382 Wave 1: Handoff timeout raw fallback, no free-text option guessing & structured summary direct render', () => {
  it('migrates SQLite to v24 and round-trips structuredSummary and distillFailureReason', async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(24);
    const dir = await makeTempDir('orc-s382-v24-');
    const store = new SqliteStore(path.join(dir, 'orc.db'));
    try {
      const domain = store.createDomain({ slug: 'work', name: 'Work', rootPath: dir });
      const transcript = store.createSession({
        domainId: domain.id,
        kind: 'work',
        title: 'S-31',
        cwd: dir,
      });
      const ws = store.createWorkSession({
        domainId: domain.id,
        code: 'S-31',
        title: 'moss 登录权限',
        goal: '排查登录死循环',
        cwd: dir,
        transcriptSessionId: transcript.id,
      });

      const rawHandoff = store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'raw headline',
        summaryMarkdown: '### Conclusion & Decision\n- 原始完整回复',
        summarySource: 'heuristic',
      });
      expect(rawHandoff.structuredSummary).toBeUndefined();
      expect(rawHandoff.distillFailureReason).toBeUndefined();

      const failed = store.markSessionHandoffDistillFailed(rawHandoff.id, 'timeout');
      expect(failed?.distillFailureReason).toBe('timeout');

      const enriched = store.updateSessionHandoffSummaryEnrichment(rawHandoff.id, {
        headline: '租户不匹配导致 401 死循环',
        summaryMarkdown: '**结论**：需对齐 Casdoor portal 应用并补齐身份投影。',
        structuredSummary: {
          conclusion: '需对齐 Casdoor portal 应用并补齐身份投影。',
          deliverables: [
            {
              label: 'moss-preview',
              url: 'https://moss-preview.fegtech.com',
              kind: 'preview',
              detail: '待修复',
            },
          ],
          dispositions: [
            {
              target: '双线推进',
              tag: '推荐',
              action: '补齐身份投影并整理运维交接清单',
              reason: '一次闭环',
            },
          ],
          outputs: ['authz-decision 返回 401 organization tenant mismatch'],
          nextStep: '请选择推进方式',
        },
        summarySource: 'llm',
      });

      expect(enriched?.summarySource).toBe('llm');
      expect(enriched?.distillFailureReason).toBeUndefined();
      expect(enriched?.structuredSummary?.conclusion).toContain('Casdoor portal');
      expect(enriched?.structuredSummary?.deliverables?.[0]?.url).toBe(
        'https://moss-preview.fegtech.com',
      );
      // Async summary enrichment must never mutate authoritative quickActions (S-188 invariant)
      expect(enriched?.quickActions).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('never guesses quick actions from free-text [1] / `[1]` / 1. / **处置方案** while keeping explicit orc-quick-actions blocks', () => {
    const freeTextWithBackticks = [
      '### Conclusion & Decision',
      '- 需同时修复两项才能闭环。',
      '',
      '### Choices',
      '- `[1] (推荐)` 双线推进：补齐身份投影与配置并整理交接清单',
      '- `[2]` 仅先改代码与配置并提手动 MR',
      '- `[3]` 改迁至 algogear 租户',
    ].join('\n');

    expect(extractReplyQuickActionsFromText(freeTextWithBackticks)).toEqual([]);
    expect(
      extractReplyQuickActionsFromText('请选择：\n- [1] (推荐) 执行单测\n- [2] 查看 diff'),
    ).toEqual([]);
    expect(
      extractReplyQuickActionsFromDispositionSection(
        '**处置方案**：\n- [推荐] 立即执行清理\n- [可选] 保持现状',
      ),
    ).toEqual([]);

    const withStructuredBlock = [
      freeTextWithBackticks,
      '',
      '```orc-quick-actions',
      JSON.stringify([
        { label: '双线推进', prompt: '选 1：双线推进', recommended: true },
        { label: '仅改代码提 MR', prompt: '选 2：仅改代码提 MR' },
      ]),
      '```',
    ].join('\n');
    const extracted = extractReplyQuickActionsFromText(withStructuredBlock);
    expect(extracted.map((a) => a.label)).toEqual(['双线推进', '仅改代码提 MR']);
    expect(extracted[0]?.recommended).toBe(true);
  });

  it('reproduces S-31: timeout fallback displays full raw reply with timeout banner, keeps ### Conclusion & Decision intact, and injects zero Git buttons on read-only waiting turns even with historical dirty repos', async () => {
    const orcHome = await makeTempDir('orc-s382-s31-home-');
    const workspaceDir = await makeTempDir('orc-s382-s31-ws-');
    const dirtyRepoDir = path.join(workspaceDir, 'moss-backend');
    await fs.mkdir(dirtyRepoDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dirtyRepoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dirtyRepoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dirtyRepoDir });
    const trackedFile = path.join(dirtyRepoDir, 'auth.js');
    await fs.writeFile(trackedFile, 'export const v = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: dirtyRepoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dirtyRepoDir });
    // Leave dirty uncommitted change in historical repo
    await fs.writeFile(trackedFile, 'export const v = 2;\n', 'utf8');

    const longFacts = Array.from(
      { length: 34 },
      (_, i) => `- 排查事实 ${i + 1}：moss-preview Pod 日志返回 401 organization tenant mismatch（algogear vs fengine）。`,
    ).join('\n');
    const s31Reply = [
      '### Key Facts',
      longFacts,
      '',
      '### Conclusion & Decision',
      '- 需同时修复租户对齐与身份投影两项才能闭环。',
      '',
      '### Questions/Risks',
      '- 切换 moss-backend-config.enc.yaml 需要运维 SOPS KMS 权限。',
      '',
      '### Choices',
      '- `[1] (推荐)` 双线推进：补齐 AuthZ 身份投影并整理运维交接清单',
      '- `[2]` 仅先改代码与配置并提手动 MR',
      '- `[3]` 将 AuthZ moss 改迁至 algogear 租户（不推荐）',
    ].join('\n');
    expect(s31Reply.length).toBeGreaterThan(2400);

    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        // Simulate LLM distill timeout by waiting until aborted
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) {
        return { text: '' };
      }
      // Pure read-only tool call
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_s31',
        sessionId: req.sessionId,
        sequence: 1,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc_read',
        toolName: 'read_file',
        input: { Path: trackedFile },
      });
      return { text: s31Reply };
    });

    const app = createOrcApp({
      orcHome,
      bridge,
      handoffDistillTimeoutMs: 220,
      immediateHandoffGraceMs: 30,
    });
    try {
      app.agents.addProvider({
        id: 'mock-distill',
        name: 'Mock',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9',
        defaultModel: 'mock-flash',
        enabled: true,
      });
      app.agents.useProvider('mock-distill');

      const handle = app.workSessionRunner.dispatchTurn({
        preset: 'shape',
        title: 'moss 登录权限系统与 portal 导航统一',
        goal: '排查 moss-preview 登录死循环',
        input: '看下为什么登录死循环',
        cwd: workspaceDir,
      });
      const finished = await handle.promise;
      // Seed historical task artifact pointing at the dirty repo to verify read-only turn ignores it
      app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: finished.session.id,
        key: 'OLD-TASK',
        title: '历史任务',
        status: 'done',
        artifacts: [trackedFile],
      });

      await app.handoffs.waitForPendingEnrichments(finished.session.id);

      const handoff = app.handoffs.getLatestForSession(finished.session.id)!;
      expect(handoff).toBeDefined();
      expect(handoff.summarySource).toBe('heuristic');
      expect(handoff.distillFailureReason).toBe('timeout');
      // Full untruncated reply preserved, including all 3 Choices beyond 2400 chars
      expect(handoff.summaryMarkdown).toContain('双线推进：补齐 AuthZ 身份投影');
      expect(handoff.summaryMarkdown).toContain('将 AuthZ moss 改迁至 algogear 租户');
      // Zero guessed reply actions and zero hijacked Git commit/push actions
      const effectiveReplies = resolveEffectiveQuickActions(handoff).filter(
        (a) => a.kind === 'reply',
      );
      expect(effectiveReplies).toEqual([]);

      // Render in Inbox formatter: shows timeout notice, keeps Conclusion & Decision intact (never orphan "& Decision")
      const rendered = stripAnsi(
        renderInboxSummaryLines({
          summaryMarkdown: handoff.summaryMarkdown,
          summarySource: handoff.summarySource,
          distillFailureReason: handoff.distillFailureReason,
          fallbackReplyText: s31Reply,
          quickActions: resolveEffectiveQuickActions(handoff),
          outcome: handoff.outcome,
          workSessionStatus: handoff.currentSessionStatus,
          width: 100,
        }).join('\n'),
      );
      expect(rendered).toContain('摘要提炼超时');
      expect(rendered).toContain('Conclusion & Decision');
      expect(rendered).not.toMatch(/^\s*& Decision\s*$/mu);
      expect(rendered).toContain('双线推进：补齐 AuthZ 身份投影');
    } finally {
      await app.close();
    }
  });

  it('renders structuredSummary directly without regex-parsing markdown headings', () => {
    const rendered = stripAnsi(
      renderInboxSummaryLines({
        summaryMarkdown: 'legacy fallback markdown should be ignored when structuredSummary exists',
        structuredSummary: {
          conclusion: '已完成租户排查并确认根因。',
          deliverables: [
            {
              label: 'moss-backend MR !57',
              url: 'https://gitlab.example.com/moss-backend/-/merge_requests/57',
              kind: 'mr',
              detail: '待合入',
            },
          ],
          dispositions: [
            {
              target: '方案①',
              tag: '推荐',
              action: '双线推进身份投影与交接清单',
              reason: '一步闭环',
            },
          ],
          outputs: ['authz-decision 返回 401'],
          nextStep: '请选择方案①或方案②',
        },
        summarySource: 'llm',
        outcome: 'awaiting_action',
        workSessionStatus: 'waiting',
        width: 100,
      }).join('\n'),
    );
    expect(rendered).toContain('已完成租户排查并确认根因。');
    expect(rendered).toContain('https://gitlab.example.com/moss-backend/-/merge_requests/57');
    expect(rendered).toContain('双线推进身份投影与交接清单');
    expect(rendered).toContain('请选择方案①或方案②');
    expect(rendered).not.toContain('legacy fallback markdown should be ignored');

    // Legacy summary without structuredSummary must also NOT split "### Conclusion & Decision"
    const legacyRendered = stripAnsi(
      renderInboxSummaryLines({
        summaryMarkdown: '**结论**：概览\n\n### Conclusion & Decision\n- 保持完整标题',
        summarySource: 'llm',
        outcome: 'awaiting_action',
        workSessionStatus: 'waiting',
        width: 100,
      }).join('\n'),
    );
    expect(legacyRendered).toContain('Conclusion & Decision');
    expect(legacyRendered).not.toMatch(/^\s*& Decision\s*$/mu);
  });

  it('does not invent reply actions via resolveEffectiveQuickActions on legacy persisted rows without structured blocks', () => {
    const legacyRow: SessionHandoffView = {
      id: 'hof_legacy',
      domainId: 'dom_1',
      workSessionId: 'ws_1',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: 'legacy',
      summaryMarkdown: '**结论**：排查完成\n\n- [1] (推荐) 选项一\n- [2] 选项二',
      artifacts: [],
      quickActions: [],
      summarySource: 'heuristic',
      deliveryState: 'pending',
      durationMs: 100,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      sessionCode: 'S-31',
      sessionTitle: 'test',
    };
    const actions = resolveEffectiveQuickActions(legacyRow);
    expect(actions.filter((a) => a.kind === 'reply')).toEqual([]);
  });
});
