import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGitDeliveryQuickActions,
  inspectGitDeliveryState,
} from '../src/adapters/git/git-delivery-inspector.js';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import {
  defaultLocalDeliveryCommandRunner,
  executeLocalDeliveryAction,
  type LocalDeliveryCommandRunner,
} from '../src/app/local-delivery-executor.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  composeQuickReplySubmission,
  isKeepLocalCompleteChoice,
  parseQuickActionSelectionSpec,
  resolveEffectiveQuickActions,
  resolveQuickActionToken,
} from '../src/app/session-handoff-service.js';
import { sanitizeWorkSessionForSync } from '../src/domain/sync.js';
import type { SessionQuickAction } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'orc-test',
      GIT_AUTHOR_EMAIL: 'orc-test@example.com',
      GIT_COMMITTER_NAME: 'orc-test',
      GIT_COMMITTER_EMAIL: 'orc-test@example.com',
    },
  });
  return stdout.trim();
}

async function initRepoWithBareRemote(
  parentDir: string,
  name: string,
): Promise<{ readonly repoDir: string; readonly remoteDir: string }> {
  const remoteDir = path.join(parentDir, `${name}.git`);
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(remoteDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '-b', 'main']);
  await git(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
  await git(repoDir, ['add', 'README.md']);
  await git(repoDir, ['commit', '-m', 'chore: init']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);
  return { repoDir, remoteDir };
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'mock-openai',
    name: 'Mock OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9999/v1',
    defaultModel: 'mock-model',
    models: ['mock-model'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-257: Domain persistence, handoff alignment, keep-local promotion, and zero-LLM local delivery', () => {
  it('round-trips local_delivery, directDelivery, and contextual complete through SQLite and sync payloads', async () => {
    const dir = await makeTempDir('orc-s257-persist-');
    const store = new SqliteStore(path.join(dir, 'orc.db'));
    try {
      const domain = store.createDomain({ slug: 'work', name: 'Work', rootPath: dir });
      const sess = store.createSession({ domainId: domain.id, kind: 'work', title: 'S-1', cwd: dir });
      const ws = store.createWorkSession({
        domainId: domain.id,
        code: 'S-1',
        title: 'Direct delivery test',
        goal: 'Push commits',
        cwd: dir,
        transcriptSessionId: sess.id,
      });

      const actions: SessionQuickAction[] = [
        {
          id: '1',
          label: '推送到远端',
          kind: 'local_delivery',
          description: '本地直执推送',
          recommended: true,
          turnGrants: ['git_push'],
          contextual: true,
          source: 'git_delivery',
          directDelivery: {
            repoPaths: ['/tmp/repo-a'],
            push: true,
            secretScan: true,
            completeSession: true,
            autoWrap: false,
          },
        },
        {
          id: '2',
          label: '推送并统一收尾',
          kind: 'local_delivery',
          turnGrants: ['git_push'],
          autoWrap: true,
          contextual: true,
          source: 'git_delivery',
          directDelivery: {
            repoPaths: ['/tmp/repo-a'],
            push: true,
            secretScan: true,
            completeSession: true,
            autoWrap: true,
          },
        },
        {
          id: '3',
          label: '暂不推送，保留本地',
          kind: 'complete',
          contextual: true,
          source: 'git_delivery',
        },
      ];

      const saved = store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '待推送',
        summaryMarkdown: '已提交到本地 main',
        quickActions: actions,
        summarySource: 'heuristic',
      });

      expect(saved.quickActions).toHaveLength(3);
      expect(saved.quickActions?.[0]).toMatchObject({
        id: '1',
        kind: 'local_delivery',
        turnGrants: ['git_push'],
        contextual: true,
        source: 'git_delivery',
        directDelivery: {
          repoPaths: ['/tmp/repo-a'],
          push: true,
          secretScan: true,
          completeSession: true,
          autoWrap: false,
        },
      });
      expect(saved.quickActions?.[1]?.autoWrap).toBe(true);
      expect(saved.quickActions?.[1]?.directDelivery?.autoWrap).toBe(true);
      expect(saved.quickActions?.[2]).toMatchObject({
        id: '3',
        kind: 'complete',
        contextual: true,
        source: 'git_delivery',
      });

      // Sync payload round-trip
      const syncBuilt = sanitizeWorkSessionForSync({
        domainSlug: domain.slug,
        domainName: domain.name,
        workSession: ws,
        messages: [],
        tasks: [],
        checkpoints: [],
        handoffs: [saved],
        wrapup: null,
        plans: [],
        exportedAt: new Date().toISOString(),
      });
      expect(syncBuilt.payload.handoffs[0]?.quickActions).toEqual(saved.quickActions);
    } finally {
      store.close();
    }
  });

  it('emits direct-exec local_delivery ($1/$2) and contextual complete ($3) for clean unpushed default-branch repos', async () => {
    const dir = await makeTempDir('orc-s257-git-');
    const { repoDir } = await initRepoWithBareRemote(dir, 'demo');

    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo updated\n', 'utf8');
    await git(repoDir, ['add', 'README.md']);
    await git(repoDir, ['commit', '-m', 'feat: update readme']);

    const snap = await inspectGitDeliveryState({
      touchedPaths: [path.join(repoDir, 'README.md')],
      cwd: repoDir,
    });
    expect(snap.hasPendingDelivery).toBe(true);
    expect(snap.repos[0]?.pendingItems).toEqual(['unpushed_commits']);

    const actions = buildGitDeliveryQuickActions(snap);
    expect(actions).toHaveLength(3);
    expect(actions[0]).toMatchObject({
      id: '1',
      label: '推送到远端',
      kind: 'local_delivery',
      recommended: true,
      turnGrants: ['git_push'],
      contextual: true,
      source: 'git_delivery',
      directDelivery: {
        repoPaths: [repoDir],
        push: true,
        secretScan: true,
        completeSession: true,
        autoWrap: false,
      },
    });
    expect(actions[1]).toMatchObject({
      id: '2',
      label: '推送并统一收尾',
      kind: 'local_delivery',
      turnGrants: ['git_push'],
      autoWrap: true,
      contextual: true,
      source: 'git_delivery',
      directDelivery: {
        repoPaths: [repoDir],
        push: true,
        secretScan: true,
        completeSession: true,
        autoWrap: true,
      },
    });
    expect(actions[2]).toMatchObject({
      id: '3',
      label: '暂不推送，保留本地',
      kind: 'complete',
      contextual: true,
      source: 'git_delivery',
    });
  });

  it('detects keep-local choices accurately and promotes them to zero-LLM contextual complete only when session can complete', async () => {
    expect(isKeepLocalCompleteChoice({ label: '暂不推送，保留本地', prompt: '暂不推送，保留本地提交' })).toBe(true);
    expect(isKeepLocalCompleteChoice({ label: '不推送，仅结束等待', prompt: '仅结束等待' })).toBe(true);
    expect(isKeepLocalCompleteChoice({ label: '仅本地提交合入', prompt: 'commit 并合入 main，暂不推送' })).toBe(false);
    expect(isKeepLocalCompleteChoice({ label: '先看改动 diff', prompt: '先看 diff 摘要，暂不推送' })).toBe(false);

    const dir = await makeTempDir('orc-s257-promote-');
    const bridge = new FakeBridge((req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '本地改动已就绪，待确认是否发布',
            deliverables: [],
            nextStep: '请确认是否发布或保留本地',
            quickActions: [
              { label: '发布到测试环境', prompt: '执行测试环境发布脚本', recommended: true },
              { label: '暂不推送，保留本地', prompt: '暂不推送，保留本地提交，仅结束等待' },
            ],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({
      orcHome: path.join(dir, 'home'),
      bridge,
      handoffImmediateEnabled: false,
    });
    try {
      seedProvider(app);
      const domain = app.store.createDomain({ slug: 'work', name: 'Work', rootPath: dir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Keep-local promotion test',
        goal: 'Deploy or keep local',
        cwd: dir,
      });
      app.store.updateWorkSession(ws.id, { status: 'waiting' });

      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: [
          '## 构建与验证结果',
          '- 所有单元测试与类型检查均已通过（共 42 项）。',
          '- 本地构建产物已生成在 `dist/` 目录，等待确认后续发布动作。',
          '',
          '### 请选择下一步',
          '- [1] 发布到测试环境',
          '- [2] 暂不推送，保留本地',
        ].join('\n'),
        durationMs: 1200,
      });

      expect(handoff).toBeDefined();
      const effective = resolveEffectiveQuickActions(handoff!);
      const a1 = resolveQuickActionToken(effective, '1');
      const a2 = resolveQuickActionToken(effective, '2');
      expect(a1).toMatchObject({ id: '1', kind: 'reply', label: '发布到测试环境' });
      expect(a2).toMatchObject({
        id: '2',
        kind: 'complete',
        contextual: true,
        label: '暂不推送，保留本地',
      });
      // `composeQuickReplySubmission` ignores non-reply actions cleanly
      expect(composeQuickReplySubmission([a2!])).toBeUndefined();
      // Single-token parse selects contextual complete directly without mixing multi-select
      const parsed2 = parseQuickActionSelectionSpec(effective, '2');
      expect(parsed2).toMatchObject({ kind: 'single', action: { id: '2', kind: 'complete' } });

      // When a draft plan is pending approval, keep-local must NOT be promoted to complete
      const wsDraft = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Draft plan gate test',
        goal: 'Plan first',
        cwd: dir,
        policy: { preset: 'epic', phaseGate: 'plan_approval' },
      });
      app.store.updateWorkSession(wsDraft.id, { status: 'waiting' });
      app.store.createSessionPlan({
        workSessionId: wsDraft.id,
        markdown: '## 方案\n- Step 1',
        sections: {
          goal: 'Plan first',
          architecture: 'Step 1',
          verification: 'Run tests',
          risks: 'None',
        },
      });
      const draftHandoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: wsDraft.id,
        turnOutcome: 'completed',
        replyText: '方案已拟定，请确认：[1] 发布到测试环境 [2] 暂不推送，保留本地',
        durationMs: 1000,
      });
      expect(draftHandoff?.quickActions?.some((a) => a.kind === 'complete')).toBe(false);
    } finally {
      app.close();
    }
  });

  it('preserves authoritative git_delivery metadata (local_delivery, directDelivery, turnGrants, autoWrap, contextual) against LLM distillation overwrite', async () => {
    const dir = await makeTempDir('orc-s257-preserve-');
    const { repoDir } = await initRepoWithBareRemote(dir, 'demo');
    await fs.writeFile(path.join(repoDir, 'README.md'), '# committed\n', 'utf8');
    await git(repoDir, ['add', 'README.md']);
    await git(repoDir, ['commit', '-m', 'feat: local commit']);

    const gitDelivery = await inspectGitDeliveryState({
      touchedPaths: [path.join(repoDir, 'README.md')],
      cwd: repoDir,
    });

    // LLM summarizer attempts to downgrade all three choices into plain kind='reply' without metadata
    const bridge = new FakeBridge((req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '本地提交完成，待确认推送',
            deliverables: [],
            nextStep: '请选择是否推送到远端',
            quickActions: [
              { label: '推送到远端', prompt: '请执行 git push 推送到远端', recommended: true },
              { label: '推送并统一收尾', prompt: '推送后收尾' },
              { label: '暂不推送', prompt: '暂不推送，保留本地提交' },
            ],
          }),
        };
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({
      orcHome: path.join(dir, 'home'),
      bridge,
      handoffImmediateEnabled: false,
    });
    try {
      seedProvider(app);
      const domain = app.store.createDomain({ slug: 'work', name: 'Work', rootPath: dir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Ship unpushed commit',
        goal: 'Commit and deliver',
        cwd: repoDir,
        policy: { preset: 'ship' },
      });
      app.store.updateWorkSession(ws.id, { status: 'waiting' });

      const handoff = await app.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: [
          '## 本地交付完成',
          '本地 `main` 分支已完成提交并通过构建验证，当前领先 `origin/main` 1 个提交。',
          '',
          '### 请确认推送方式',
          '- [1] 推送到远端',
          '- [2] 推送并统一收尾',
          '- [3] 暂不推送，保留本地',
        ].join('\n'),
        gitDelivery,
        durationMs: 1500,
      });

      expect(handoff).toBeDefined();
      expect(handoff!.summarySource).toBe('llm');
      const effective = resolveEffectiveQuickActions(handoff!);
      const a1 = resolveQuickActionToken(effective, '1');
      const a2 = resolveQuickActionToken(effective, '2');
      const a3 = resolveQuickActionToken(effective, '3');

      expect(a1).toMatchObject({
        id: '1',
        kind: 'local_delivery',
        source: 'git_delivery',
        turnGrants: ['git_push'],
        contextual: true,
        directDelivery: {
          repoPaths: [repoDir],
          push: true,
          secretScan: true,
          completeSession: true,
          autoWrap: false,
        },
      });
      expect(a2).toMatchObject({
        id: '2',
        kind: 'local_delivery',
        source: 'git_delivery',
        turnGrants: ['git_push'],
        autoWrap: true,
        contextual: true,
        directDelivery: {
          repoPaths: [repoDir],
          push: true,
          secretScan: true,
          completeSession: true,
          autoWrap: true,
        },
      });
      expect(a3).toMatchObject({
        id: '3',
        kind: 'complete',
        source: 'git_delivery',
        contextual: true,
      });

      // Multi-select must reject mixing local_delivery with other actions
      const multiErr = parseQuickActionSelectionSpec(effective, '1,2');
      expect(multiErr.kind).toBe('error');
    } finally {
      app.close();
    }
  });

  it('executeLocalDeliveryAction: happy path scans, pushes without --force, completes session, and disposes handoff', async () => {
    const dir = await makeTempDir('orc-s257-exec-ok-');
    const { repoDir, remoteDir } = await initRepoWithBareRemote(dir, 'demo');
    await fs.writeFile(path.join(repoDir, 'feature.txt'), 'hello\n', 'utf8');
    await git(repoDir, ['add', 'feature.txt']);
    await git(repoDir, ['commit', '-m', 'feat: add feature']);
    const localHead = await git(repoDir, ['rev-parse', 'HEAD']);

    const app = createOrcApp({ orcHome: path.join(dir, 'home') });
    try {
      const domain = app.store.createDomain({ slug: 'work', name: 'Work', rootPath: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Push feature',
        goal: 'Deliver feature',
        cwd: repoDir,
      });
      app.store.updateWorkSession(ws.id, { status: 'waiting' });
      app.store.createSessionHandoff({
        domainId: domain.id,
        workSessionId: ws.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '待推送',
        summaryMarkdown: '已提交到本地',
        summarySource: 'heuristic',
      });

      const recordedCommands: Array<{ cmd: string; args: readonly string[] }> = [];
      const runner: LocalDeliveryCommandRunner = async (cmd, args, opts) => {
        recordedCommands.push({ cmd, args });
        if (cmd === 'grepom') {
          return { exitCode: 0, stdout: 'clean', stderr: '' };
        }
        return defaultLocalDeliveryCommandRunner(cmd, args, opts);
      };

      const action: SessionQuickAction = {
        id: '1',
        label: '推送到远端',
        kind: 'local_delivery',
        turnGrants: ['git_push'],
        contextual: true,
        source: 'git_delivery',
        directDelivery: {
          repoPaths: [repoDir],
          push: true,
          secretScan: true,
          completeSession: true,
          autoWrap: false,
        },
      };

      const res = await executeLocalDeliveryAction({
        sessionRef: ws.code,
        action,
        handoffs: app.handoffs,
        workSessions: app.workSessions,
        runCommand: runner,
      });

      expect(res.ok).toBe(true);
      expect(res.repos).toHaveLength(1);
      expect(res.repos[0]).toMatchObject({
        repoPath: repoDir,
        branch: 'main',
        scanner: 'grepom',
        pushed: true,
        aheadCountBeforePush: 1,
      });
      expect(res.completedSession?.status).toBe('done');
      expect(app.handoffs.listPending(domain.slug)).toHaveLength(0);

      // Verify remote actually received the commit and --force was NEVER passed
      const remoteHead = await git(remoteDir, ['rev-parse', 'refs/heads/main']);
      expect(remoteHead).toBe(localHead);
      const pushCalls = recordedCommands.filter((c) => c.cmd === 'git' && c.args[0] === 'push');
      expect(pushCalls).toHaveLength(1);
      expect(pushCalls[0]!.args.some((a) => a.includes('force') || a === '-f')).toBe(false);
    } finally {
      app.close();
    }
  });

  it('executeLocalDeliveryAction: triggers unified autoWrap when autoWrap is true', async () => {
    const dir = await makeTempDir('orc-s257-exec-wrap-');
    const { repoDir } = await initRepoWithBareRemote(dir, 'demo');
    await fs.writeFile(path.join(repoDir, 'a.txt'), 'ok\n', 'utf8');
    await git(repoDir, ['add', 'a.txt']);
    await git(repoDir, ['commit', '-m', 'feat: a']);

    const app = createOrcApp({ orcHome: path.join(dir, 'home') });
    try {
      const domain = app.store.createDomain({ slug: 'work', name: 'Work', rootPath: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Push and wrap',
        goal: 'Deliver and wrap',
        cwd: repoDir,
      });
      app.store.updateWorkSession(ws.id, { status: 'waiting' });

      const wrappedSessions: string[] = [];
      const runner: LocalDeliveryCommandRunner = async (cmd, args, opts) => {
        if (cmd === 'grepom') return { exitCode: 0, stdout: 'clean', stderr: '' };
        return defaultLocalDeliveryCommandRunner(cmd, args, opts);
      };

      const res = await executeLocalDeliveryAction({
        sessionRef: ws.code,
        action: {
          id: '2',
          label: '推送并统一收尾',
          kind: 'local_delivery',
          turnGrants: ['git_push'],
          autoWrap: true,
          contextual: true,
          directDelivery: {
            repoPaths: [repoDir],
            push: true,
            secretScan: true,
            completeSession: true,
            autoWrap: true,
          },
        },
        handoffs: app.handoffs,
        workSessions: app.workSessions,
        runCommand: runner,
        triggerAutoWrap: (session) => {
          wrappedSessions.push(session.code);
        },
      });

      expect(res.ok).toBe(true);
      expect(res.autoWrapTriggered).toBe(true);
      expect(wrappedSessions).toEqual([ws.code]);
      expect(app.workSessions.getWorkSession(ws.id).status).toBe('done');
    } finally {
      app.close();
    }
  });

  it('executeLocalDeliveryAction: fails closed on secret scan findings, dirty repo, and push rejection without completing session', async () => {
    const dir = await makeTempDir('orc-s257-exec-fail-');
    const { repoDir } = await initRepoWithBareRemote(dir, 'demo');
    await fs.writeFile(path.join(repoDir, 'b.txt'), 'secret-test\n', 'utf8');
    await git(repoDir, ['add', 'b.txt']);
    await git(repoDir, ['commit', '-m', 'feat: b']);

    const app = createOrcApp({ orcHome: path.join(dir, 'home') });
    try {
      const domain = app.store.createDomain({ slug: 'work', name: 'Work', rootPath: repoDir });
      const ws = app.workSessions.createWorkSession({
        domainSlug: domain.slug,
        title: 'Fail-closed test',
        goal: 'Test failures',
        cwd: repoDir,
      });
      app.store.updateWorkSession(ws.id, { status: 'waiting' });

      const action: SessionQuickAction = {
        id: '1',
        label: '推送到远端',
        kind: 'local_delivery',
        directDelivery: {
          repoPaths: [repoDir],
          push: true,
          secretScan: true,
          completeSession: true,
        },
      };

      // 1. Secret scan block (grepom returns exit code 1) -> never pushes, session stays waiting
      let pushCalled = false;
      const secretBlockRes = await executeLocalDeliveryAction({
        sessionRef: ws.code,
        action,
        handoffs: app.handoffs,
        workSessions: app.workSessions,
        runCommand: async (cmd, args, opts) => {
          if (cmd === 'grepom') {
            return { exitCode: 1, stdout: '', stderr: 'LEAK DETECTED: aws-access-key' };
          }
          if (cmd === 'git' && args[0] === 'push') {
            pushCalled = true;
          }
          return defaultLocalDeliveryCommandRunner(cmd, args, opts);
        },
      });
      expect(secretBlockRes.ok).toBe(false);
      expect(secretBlockRes.stage).toBe('secret_scan');
      expect(secretBlockRes.error).toContain('LEAK DETECTED');
      expect(pushCalled).toBe(false);
      expect(app.workSessions.getWorkSession(ws.id).status).toBe('waiting');

      // 2. Push failure (non-fast-forward / rejected) -> structured git_push failure, session stays waiting
      const pushFailRes = await executeLocalDeliveryAction({
        sessionRef: ws.code,
        action,
        handoffs: app.handoffs,
        workSessions: app.workSessions,
        runCommand: async (cmd, args, opts) => {
          if (cmd === 'grepom') return { exitCode: 127, stdout: '', stderr: '', notFound: true };
          if (cmd === 'gitleaks') return { exitCode: 0, stdout: 'no leaks', stderr: '' };
          if (cmd === 'git' && args[0] === 'push') {
            return { exitCode: 1, stdout: '', stderr: '! [rejected] main -> main (non-fast-forward)' };
          }
          return defaultLocalDeliveryCommandRunner(cmd, args, opts);
        },
      });
      expect(pushFailRes.ok).toBe(false);
      expect(pushFailRes.stage).toBe('git_push');
      expect(pushFailRes.error).toContain('non-fast-forward');
      expect(app.workSessions.getWorkSession(ws.id).status).toBe('waiting');

      // 3. Dirty repo -> fails closed at git_status before scan or push
      await fs.writeFile(path.join(repoDir, 'untracked.tmp'), 'dirty\n', 'utf8');
      let scanCalled = false;
      const dirtyRes = await executeLocalDeliveryAction({
        sessionRef: ws.code,
        action,
        handoffs: app.handoffs,
        workSessions: app.workSessions,
        runCommand: async (cmd, args, opts) => {
          if (cmd === 'grepom' || cmd === 'gitleaks') scanCalled = true;
          return defaultLocalDeliveryCommandRunner(cmd, args, opts);
        },
      });
      expect(dirtyRes.ok).toBe(false);
      expect(dirtyRes.stage).toBe('git_status');
      expect(dirtyRes.error).toContain('未提交改动');
      expect(scanCalled).toBe(false);
      expect(app.workSessions.getWorkSession(ws.id).status).toBe('waiting');
    } finally {
      app.close();
    }
  });
});
