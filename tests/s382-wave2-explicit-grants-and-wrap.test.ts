import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGitDeliveryQuickActions } from '../src/adapters/git/git-delivery-inspector.js';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import {
  composeQuickReplySubmission,
  extractStructuredQuickActionsBlock,
} from '../src/app/session-handoff-service.js';
import { inferTurnDangerGrantsFromUserConfirmation } from '../src/domain/permission-policy.js';
import { isAutoWrapRequestedFromReply } from '../src/domain/post-completion.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-382 Wave 2: Declarative quick-action turnGrants/autoWrap, fail-closed free-text grants & unified auto-wrap', () => {
  it('attaches declarative turnGrants only on push Git delivery actions and propagates them through composeQuickReplySubmission and SQLite', async () => {
    const actions = buildGitDeliveryQuickActions({
      touchedPaths: ['/repo/a.ts'],
      touchedDisplayPaths: ['a.ts'],
      hasPendingDelivery: true,
      summaryLine: 'demo dirty',
      repos: [
        {
          repoRoot: '/repo',
          displayRoot: 'demo',
          repoName: 'demo',
          branch: 'feat/x',
          defaultBranch: 'main',
          isWorktree: true,
          hasRemote: true,
          touchedInRepo: ['a.ts'],
          uncommittedCount: 1,
          unpushedCount: 0,
          unmergedCount: 1,
          pendingItems: ['uncommitted_changes', 'unmerged_branch'],
        },
      ],
    });

    const pushAction = actions.find((a) => a.label === '提交、合入并推送');
    const localMergeAction = actions.find((a) => a.label === '仅本地提交合入');
    const diffAction = actions.find((a) => a.label === '先看改动 diff');
    expect(pushAction?.turnGrants).toEqual(['git_push']);
    expect(localMergeAction?.turnGrants).toBeUndefined();
    expect(diffAction?.turnGrants).toBeUndefined();

    const composedPush = composeQuickReplySubmission([pushAction!]);
    expect(composedPush?.turnGrants).toEqual(['git_push']);

    // Round-trip via SQLite quick_actions_json
    const dir = await makeTempDir('orc-s382-w2-');
    const store = new SqliteStore(path.join(dir, 'orc.db'));
    try {
      const domain = store.createDomain({ slug: 'work', name: 'Work', rootPath: dir });
      const sess = store.createSession({ domainId: domain.id, kind: 'work', title: 'S-1', cwd: dir });
      const ws = store.createWorkSession({
        domainId: domain.id,
        code: 'S-1',
        title: 't',
        goal: 'g',
        cwd: dir,
        transcriptSessionId: sess.id,
      });
      const saved = store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: 'h',
        summaryMarkdown: 'm',
        quickActions: [
          {
            id: '1',
            label: '发版并收尾',
            kind: 'reply',
            prompt: '执行发版',
            turnGrants: ['git_push', 'github_issue'],
            autoWrap: true,
          },
        ],
        summarySource: 'llm',
      });
      expect(saved.quickActions?.[0]?.turnGrants).toEqual(['git_push', 'github_issue']);
      expect(saved.quickActions?.[0]?.autoWrap).toBe(true);
    } finally {
      store.close();
    }
  });

  it('preserves turnGrants and autoWrap inside structured orc-quick-actions blocks', () => {
    const raw = [
      '```orc-quick-actions',
      JSON.stringify([
        {
          label: '直接上线',
          prompt: '按计划执行',
          turnGrants: ['git_push', 'invalid_grant'],
          autoWrap: true,
        },
      ]),
      '```',
    ].join('\n');
    const parsed = extractStructuredQuickActionsBlock(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.turnGrants).toEqual(['git_push']);
    expect(parsed[0]?.autoWrap).toBe(true);
  });

  it('honors declaredTurnGrants without regex on label/prompt, still fails closed on user negation, and rejects long/code-fenced free-text prose', () => {
    // Declarative grant works even when label/prompt contain zero push keywords
    const declared = inferTurnDangerGrantsFromUserConfirmation({
      declaredTurnGrants: ['git_push'],
      selectedActionLabel: '按方案一执行',
      selectedActionPrompt: '执行标准发布流程',
      userMessage: '1',
      sessionStatus: 'waiting',
    });
    expect(declared).toHaveLength(1);
    expect(declared[0]?.allowedMatchers).toEqual(['git_push', 'grepom_push']);

    // Empty declaredTurnGrants grants nothing even if label mentions push
    const emptyDeclared = inferTurnDangerGrantsFromUserConfirmation({
      declaredTurnGrants: [],
      selectedActionLabel: '先讨论 git push 方案',
      selectedActionPrompt: '分析 git push 策略',
      userMessage: '1',
      sessionStatus: 'waiting',
    });
    expect(emptyDeclared).toEqual([]);

    // User negation still overrides declaredTurnGrants (fail-closed)
    const negated = inferTurnDangerGrantsFromUserConfirmation({
      declaredTurnGrants: ['git_push'],
      selectedActionLabel: '提交、合入并推送',
      selectedActionPrompt: '提交并推送',
      userMessage: '先提交，暂不推送',
      sessionStatus: 'waiting',
    });
    expect(negated).toEqual([]);

    // Long / multi-paragraph / code-fenced free-text prose fails closed (never silently grants)
    const longProse = `${'背景说明：我们回顾了上周发布流程与脚本细节。'.repeat(12)}\n\n参考命令：git push origin main`;
    expect(
      inferTurnDangerGrantsFromUserConfirmation({
        userMessage: longProse,
        sessionStatus: 'waiting',
      }),
    ).toEqual([]);

    const codeFenced = '请核对这段文档里的命令有没有问题：\n```bash\ngit push origin main\n```';
    expect(
      inferTurnDangerGrantsFromUserConfirmation({
        userMessage: codeFenced,
        sessionStatus: 'waiting',
      }),
    ).toEqual([]);
  });

  it('keeps unified auto-wrap intent detection in post-completion.ts consistent', () => {
    expect(isAutoWrapRequestedFromReply('确认提交并自动收尾')).toBe(true);
    expect(isAutoWrapRequestedFromReply('确认提交，暂不收尾')).toBe(false);
    expect(isAutoWrapRequestedFromReply('deliver and auto-wrap')).toBe(true);
    expect(isAutoWrapRequestedFromReply('deliver without wrap')).toBe(false);
  });
});
