import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessRunResult } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { clipDecisionPromptBody } from '../src/app/decision-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  ORC_HANDOFF_SUMMARIZER_MARKER,
  trimReplyForHandoffDistill,
} from '../src/app/session-handoff-service.js';
import { renderInboxSummaryLines } from '../src/cli/tui/inbox-summary-formatter.js';
import {
  extractDeliverablesFromText,
  isNoiseArtifact,
  mergeDeliverables,
  sanitizeArtifacts,
} from '../src/domain/handoff-content.js';
import { t } from '../src/i18n/index.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix = 'orc-s185-p0-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/gu, '');
}

function createFakeBridge(
  handler: (req: ExecuteAgentRequest) => Promise<{ text: string }> | { text: string },
): AgentExecutionPort {
  let seq = 0;
  return {
    listDescriptors: () => [],
    discoverLocalAcpAgents: async () => [],
    probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
    probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
    async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
      seq += 1;
      const out = await handler(req);
      const result: HarnessRunResult = {
        runId: `run_s185_${seq}`,
        sessionId: req.sessionId,
        text: out.text,
        stopReason: 'completed',
        messages: [],
        usage: { turns: 1, toolCalls: 0, inputTokens: 120, outputTokens: 40, totalTokens: 160 },
      };
      return { result, warnings: [] };
    },
    closeSession: async () => {},
    closeAll: async () => {},
  };
}

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    kind: 'openai-compatible',
    name: 'OpenAI',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini'],
    enabled: true,
    apiKey: 'sk-test-s185',
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

const S31_MR_URLS = {
  apiService: 'https://gitlab.example.com/acme/api-service/-/merge_requests/11',
  webApp: 'https://gitlab.example.com/acme/web-app/-/merge_requests/22',
  portalApi: 'https://gitlab.example.com/acme/portal-api/-/merge_requests/33',
  helmCharts: 'https://gitlab.example.com/acme/app-charts/-/merge_requests/44',
} as const;

function buildRealisticS31Reply(): string {
  const fillerA =
    '质量门禁核查详情：各仓库单测、静态检查、依赖漏洞扫描与跨服务契约比对均已复核通过，已清理废弃草案并核验权限矩阵一致性。'.repeat(
      26,
    );
  const fillerB =
    '代码评审修复记录：已补齐 登录 token 刷新边界处理、账号映射校验、配置模板以及 Helm values 回滚守卫。'.repeat(
      24,
    );

  return [
    '## 结论',
    'TASK#18 / TICKET#80 跨 4 个仓库开发已完成，质量门禁与审查问题全部通过，任务已置为 review，当前等待 4 个 MR 评审合入。',
    '',
    fillerA,
    '',
    '## 交付 MR 清单',
    '| 仓库 | 分支 | MR | 状态 |',
    '|------|------|----|------|',
    `| api-service | feat/task18-auth | [!11](${S31_MR_URLS.apiService}) | Open |`,
    `| web-app | feat/task18-nav | ${S31_MR_URLS.webApp} | Open |`,
    `| portal-api | feat/task18-portal | [!33](${S31_MR_URLS.portalApi}) | Open |`,
    `| app-charts | feat/task18-charts | [!44](${S31_MR_URLS.helmCharts}) | Open |`,
    '',
    fillerB,
    '',
    '## Usage',
    '- 应用导航入口：启用 `APP_MENU_FLAG` 且设置 `enabled: true`，访问 `/nav` 进入统一导航中心。',
    '- 同步应用菜单：在 `portal-api` 执行 `python3 scripts/sync_menu.py --manifest <web-app>/src/router/menu-manifest.json`（默认 `--dry-run` 预览；加 `--apply --regen` 同步 `menu-source.json` 并重生成权限声明；加 `--export-config <out.json>` 导出配置）。',
    '',
    '## 待确认与上线前置',
    '请确认是否先合入以上 4 个 MR；合入后是否继续按上线前置 ① 配置回调地址 ② 绑定服务账号 ③ 写入配置模板 ④ 发布并更新 APP_MENU_FLAG ⑤ 发布并验证。',
    '- [1] (推荐) 跟进 4 个 MR 评审与合入',
    '- [2] 准备上线前置执行清单',
  ].join('\n');
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-185 P0 — Deliverables preservation, relaxed Usage gate, and Artifacts sanitization', () => {
  it('filters read-only / no-modification noise artifacts while preserving real paths and URLs', () => {
    const raw = [
      '无（只读 Explorer 角色，未修改任何文件）',
      '无受跟踪文件修改（仅向 .tmp/task18_mr_check.json 写入临时检查数据）',
      '(none — read-only exploration)',
      '未修改任何文件',
      'no files modified',
      'No tracked files changed (read-only analysis)',
      '无（只读 Explorer 角色',
      '未修改任何文件）',
      '仅向 .tmp/probe.json 写入临时文件',
      'None',
      'N/A',
      '-',
      '`src/router/menu-manifest.json`',
      'src/router/menu-manifest.json',
      'tests/no-changes-bug.test.ts',
      '/home/dev/projects/worktrees/s-185/orc',
      S31_MR_URLS.apiService,
    ];

    expect(isNoiseArtifact('无（只读 Explorer 角色，未修改任何文件）')).toBe(true);
    expect(isNoiseArtifact('无受跟踪文件修改（仅向 .tmp/task18_mr_check.json 写入...）')).toBe(true);
    expect(isNoiseArtifact('(none — read-only exploration)')).toBe(true);
    expect(isNoiseArtifact('no files modified')).toBe(true);
    expect(isNoiseArtifact('tests/no-changes-bug.test.ts')).toBe(false);
    expect(isNoiseArtifact(S31_MR_URLS.apiService)).toBe(false);

    expect(sanitizeArtifacts(raw)).toEqual([
      'src/router/menu-manifest.json',
      'tests/no-changes-bug.test.ts',
      '/home/dev/projects/worktrees/s-185/orc',
      S31_MR_URLS.apiService,
    ]);
  });

  it('protects middle MR/PR/Issue/http(s) table rows and Usage sections in both trimReplyForHandoffDistill and clipDecisionPromptBody', () => {
    const s31Reply = buildRealisticS31Reply();
    expect(s31Reply.length).toBeGreaterThan(4000);

    const trimmedReply = trimReplyForHandoffDistill(s31Reply, 2500);
    for (const url of Object.values(S31_MR_URLS)) {
      expect(trimmedReply).toContain(url);
    }
    expect(trimmedReply).toContain('sync_menu.py');
    expect(trimmedReply).toContain('APP_MENU_FLAG');
    expect(trimmedReply).toContain('TASK#18 / TICKET#80');

    const oversizedPrompt = [
      '工作会话：S-31 — demo 登录权限系统与 portal 导航统一',
      s31Reply,
      '额外上下文背景说明。'.repeat(250),
      '尾部待确认选项：请回复 [1] 跟进 MR 合入。',
    ].join('\n\n');
    expect(oversizedPrompt.length).toBeGreaterThan(6000);

    const clippedPrompt = clipDecisionPromptBody(oversizedPrompt, 5000);
    for (const url of Object.values(S31_MR_URLS)) {
      expect(clippedPrompt).toContain(url);
    }
    expect(clippedPrompt).toContain('sync_menu.py');
    expect(clippedPrompt).toContain('尾部待确认选项');
  });

  it('extracts and backfills deliverables with semantic labels while skipping code fences, curl commands, localhost, and placeholders', () => {
    const raw = [
      '```bash',
      'curl https://internal.example.com/should-ignore-in-fence',
      '```',
      '- curl https://api.example.com/health',
      '- 本地开发地址：http://localhost:3000/navigation',
      '- 模板链接：https://gitlab.example.com/<group>/<repo>/-/merge_requests/1',
      '| 仓库 | MR |',
      '|------|----|',
      `| api-service | [!11](${S31_MR_URLS.apiService}) |`,
      '- PR #42: https://github.com/org/orc/pull/42',
      '- Issue: https://github.com/org/orc/issues/185',
      '- 预览环境：https://deploy-preview-42.vercel.app/login',
      '- 设计文档：[权限架构](https://wiki.example.com/docs/app-auth)',
    ].join('\n');

    const extracted = extractDeliverablesFromText(raw);
    expect(extracted.map((d) => d.url)).toEqual([
      S31_MR_URLS.apiService,
      'https://github.com/org/orc/pull/42',
      'https://github.com/org/orc/issues/185',
      'https://deploy-preview-42.vercel.app/login',
      'https://wiki.example.com/docs/app-auth',
    ]);
    expect(extracted[0]).toMatchObject({ label: 'api-service MR !11', kind: 'mr' });
    expect(extracted[1]).toMatchObject({ kind: 'pr' });
    expect(extracted[2]).toMatchObject({ kind: 'issue' });
    expect(extracted[3]).toMatchObject({ kind: 'preview' });
    expect(extracted[4]).toMatchObject({ label: '权限架构', kind: 'doc' });

    // Deterministic backfill replaces truncated LLM URL and fills omitted URLs
    const merged = mergeDeliverables(
      [
        { label: 'api-service MR !11', url: S31_MR_URLS.apiService, kind: 'mr' },
        { label: 'broken', url: 'https://github.com/org/orc/.../42', kind: 'pr' },
      ],
      [raw],
    );
    expect(merged.map((d) => d.url)).toEqual([
      S31_MR_URLS.apiService,
      'https://github.com/org/orc/pull/42',
      'https://github.com/org/orc/issues/185',
      'https://deploy-preview-42.vercel.app/login',
      'https://wiki.example.com/docs/app-auth',
    ]);
  });

  it('S-31 regression (LLM path): preserves 100% of 4 MR URLs via deterministic backfill, keeps Usage in awaiting_action, and strips read-only artifact noise', async () => {
    const dir = await makeTempDir('orc-s185-s31-llm-');
    let capturedDistillInput = '';
    const s31Reply = buildRealisticS31Reply();

    const bridge = createFakeBridge((req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        capturedDistillInput = req.input;
        // Simulate an imperfect LLM that only returns 1 of 4 MRs, truncates 1 URL, and drops Usage
        return {
          text: JSON.stringify({
            headline: 'TASK#18 / TICKET#80 跨 4 仓开发完成，待评审合入',
            conclusion:
              '4 个仓库 MR 已创建并通过质量门禁，当前等待评审与合入确认。',
            deliverables: [
              { label: 'api-service MR !11', url: S31_MR_URLS.apiService, kind: 'mr', detail: 'Open' },
              { label: 'web-app MR !22', url: 'https://gitlab.example.com/.../22', kind: 'mr' },
            ],
            usage: [],
            outputs: ['质量门禁与代码审查全部通过'],
            nextStep: '等待 4 个 MR 评审与合入确认，合入后按 5 项上线前置推进。',
            quickActions: [
              { label: '跟进4个MR评审与合入', prompt: '跟进 4 个 MR 评审与合入状态', recommended: true },
              { label: '准备上线前置执行清单', prompt: '整理 5 项上线前置执行清单' },
            ],
          }),
        };
      }
      return { text: s31Reply };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'demo 登录权限系统与 portal 导航统一',
      goal: 'TASK#18 / TICKET#80 跨 4 仓登录与菜单统一',
      cwd: dir,
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'Awaiting MR merge',
      actor: 'agent',
    });

    // Seed noisy task rows (simulating Explorer/Reviewer + Fixer workers)
    app.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: ws.id,
      key: 'T1',
      title: '只读勘察',
      status: 'done',
      artifacts: [
        '无（只读 Explorer 角色，未修改任何文件）',
        '(none — read-only exploration)',
      ],
    });
    app.store.createSessionTask({
      scopeType: 'work_session',
      scopeId: ws.id,
      key: 'T2',
      title: 'MR 交付与校验',
      status: 'done',
      artifacts: [
        '无受跟踪文件修改（仅向 .tmp/task18_check.json 写入临时检查数据）',
        'src/router/menu-manifest.json',
      ],
    });

    const handoff = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: ws.id,
      turnOutcome: 'completed',
      replyText: s31Reply,
      directArtifacts: [
        'no files modified',
        '未修改任何文件',
        'src/router/menu-manifest.json',
      ],
      durationMs: 515_000,
    });

    expect(handoff).toBeDefined();
    expect(handoff!.outcome).toBe('awaiting_action');
    expect(handoff!.summarySource).toBe('llm');

    // 1. Prompt sent to LLM preserved all 4 middle MR URLs and Usage
    for (const url of Object.values(S31_MR_URLS)) {
      expect(capturedDistillInput).toContain(url);
    }
    expect(capturedDistillInput).toContain('sync_menu.py');

    // 2. Final summaryMarkdown preserves full raw reply verbatim with all 4 full MR URLs & Usage intact,
    //    and structuredSummary.deliverables backfills all 4 MR URLs deterministically
    for (const url of Object.values(S31_MR_URLS)) {
      expect(handoff!.summaryMarkdown).toContain(url);
    }
    expect(handoff!.structuredSummary?.deliverables?.map((d) => d.url)).toEqual(
      expect.arrayContaining(Object.values(S31_MR_URLS)),
    );

    // 3. Usage is preserved in awaiting_action both in raw reply and structuredSummary.usage
    expect(handoff!.summaryMarkdown).toContain('sync_menu.py');
    expect(handoff!.summaryMarkdown).toContain('APP_MENU_FLAG');
    expect(handoff!.structuredSummary?.usage?.join('\n')).toContain('sync_menu.py');

    // 4. Artifacts completely stripped of read-only / no-modification noise
    expect(handoff!.artifacts).toEqual(['src/router/menu-manifest.json']);

    // 5. Formatter renders Deliverables, Usage, and clean Artifacts
    const rendered = renderInboxSummaryLines({
      summaryMarkdown: handoff!.summaryMarkdown,
      structuredSummary: handoff!.structuredSummary,
      artifacts: handoff!.artifacts,
      quickActions: handoff!.quickActions ?? [],
      outcome: handoff!.outcome,
      workSessionStatus: handoff!.currentSessionStatus,
      width: 140,
    })
      .map(stripAnsi)
      .join('\n');

    expect(rendered).toContain(`▌ ${t('tui.inboxFmt.secDeliverables')}`);
    for (const url of Object.values(S31_MR_URLS)) {
      expect(rendered).toContain(url);
    }
    expect(rendered).toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(rendered).toContain('sync_menu.py');
    expect(rendered).not.toContain('只读 Explorer');
    expect(rendered).not.toContain('无受跟踪文件修改');
    expect(rendered).not.toContain('no files modified');
  });

  it('S-31 regression (heuristic fallback) preserves 4 MR URLs + awaiting Usage, while pure investigation never fabricates Usage', async () => {
    const dir = await makeTempDir('orc-s185-s31-heuristic-');
    const s31Reply = buildRealisticS31Reply();

    const bridge = createFakeBridge((req) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        if (req.input.includes('PURE_RESEARCH_CASE')) {
          return {
            text: JSON.stringify({
              headline: '已完成依赖排查，未修改代码',
              conclusion: '确认问题根因位于上游超时配置，无新增命令或用法变更。',
              deliverables: [],
              usage: [],
              outputs: ['排查了 3 个调用点'],
              nextStep: '是否按方案一调整超时阈值？',
              quickActions: [],
            }),
          };
        }
        throw new Error('Force heuristic fallback for S-31');
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvider(app);

    const wsS31 = app.workSessions.createWorkSession({
      title: 'S-31 heuristic',
      goal: 'S-31 fallback test',
      cwd: dir,
    });
    app.workSessions.transitionWorkSession(wsS31.id, 'waiting', {
      reason: 'Awaiting review',
      actor: 'agent',
    });

    const hFallback = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: wsS31.id,
      turnOutcome: 'completed',
      replyText: s31Reply,
      directArtifacts: ['无（只读 Explorer 角色，未修改任何文件）', 'scripts/sync_menu.py'],
      durationMs: 3000,
    });

    expect(hFallback).toBeDefined();
    expect(hFallback!.summarySource).toBe('heuristic');
    for (const url of Object.values(S31_MR_URLS)) {
      expect(hFallback!.summaryMarkdown).toContain(url);
    }
    expect(hFallback!.summaryMarkdown).toContain('sync_menu.py');
    expect(hFallback!.artifacts).toEqual(['scripts/sync_menu.py']);

    // Pure investigation task: no Usage section fabricated
    const wsResearch = app.workSessions.createWorkSession({
      title: '纯排查任务',
      goal: 'PURE_RESEARCH_CASE',
      cwd: dir,
    });
    app.workSessions.transitionWorkSession(wsResearch.id, 'waiting', {
      reason: 'Awaiting decision',
      actor: 'agent',
    });
    const hResearch = await app.handoffs.recordFromBackgroundFinish({
      workSessionId: wsResearch.id,
      turnOutcome: 'completed',
      replyText: 'PURE_RESEARCH_CASE: '.concat('已定位根因位于上游超时配置，无用法变更。'.repeat(18)),
      directArtifacts: ['无（只读 Explorer 角色，未修改任何文件）'],
      durationMs: 1200,
    });

    expect(hResearch).toBeDefined();
    expect(hResearch!.summaryMarkdown).not.toContain('**Usage**');
    expect(hResearch!.summaryMarkdown).not.toContain('**交付产物**');
    expect(hResearch!.artifacts).toEqual([]);
  });

  it('sanitizes read-only worker artifacts in SessionTaskService and cleans legacy persisted handoffs on replay', async () => {
    const dir = await makeTempDir('orc-s185-legacy-');
    const bridge = createFakeBridge(() => ({
      text: [
        '## Summary',
        '完成只读勘察并定位入口。',
        '',
        '## Artifacts',
        '- 无（只读 Explorer 角色，未修改任何文件）',
        '- (none — read-only exploration)',
        '- 无受跟踪文件修改（仅向 .tmp/probe.json 写入临时结果）',
        '',
        'ARTIFACTS: 无（只读 Explorer 角色，未修改任何文件）, no files modified',
      ].join('\n'),
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Legacy & Worker Sanitization',
      goal: 'Test worker artifact filtering and legacy replay',
      cwd: dir,
    });
    const createdTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'T1',
      title: '只读勘察任务',
      objective: 'Read-only exploration',
      roleId: 'explorer',
    });
    const runRes = await app.sessionTasks.runTask(ws.id, createdTask.id);
    expect(runRes.task.status).toBe('done');
    expect(runRes.task.artifacts).toEqual([]);

    // Legacy persisted handoff replay: old DB row with noisy artifacts, noisy **产物** section,
    // no **交付产物** section, and a **Usage** section in awaiting_action state
    const legacyHandoff = app.store.createSessionHandoff({
      domainId: ws.domainId,
      workSessionId: ws.id,
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: '旧版 S-31 历史记录',
      summaryMarkdown: [
        '**结论**：4 个仓库 MR 已创建，等待评审合入。',
        '',
        '**Usage**：',
        '- 执行 `python3 scripts/sync_menu.py --dry-run` 预览同步差异',
        '',
        '**产物**：`无（只读 Explorer 角色，未修改任何文件）`, `(none — read-only exploration)`',
      ].join('\n'),
      artifacts: [
        '无（只读 Explorer 角色，未修改任何文件）',
        '无受跟踪文件修改（仅向 .tmp/task18_mr.json 写入临时数据）',
        '(none — read-only exploration)',
        'no files modified',
        'scripts/sync_menu.py',
      ],
      summarySource: 'llm',
      deliveryState: 'pending',
      durationMs: 12000,
    });

    const replayedLines = renderInboxSummaryLines({
      summaryMarkdown: legacyHandoff.summaryMarkdown,
      artifacts: legacyHandoff.artifacts,
      fallbackReplyText: buildRealisticS31Reply(),
      outcome: legacyHandoff.outcome,
      workSessionStatus: legacyHandoff.currentSessionStatus,
      width: 140,
    })
      .map(stripAnsi)
      .join('\n');

    expect(replayedLines).toContain(`▌ ${t('tui.inboxFmt.secDeliverables')}`);
    for (const url of Object.values(S31_MR_URLS)) {
      expect(replayedLines).toContain(url);
    }
    expect(replayedLines).toContain(`▌ ${t('tui.inboxFmt.secUsage')}`);
    expect(replayedLines).toContain('sync_menu.py --dry-run');
    expect(replayedLines).toContain('scripts/sync_menu.py');
    expect(replayedLines).not.toContain('只读 Explorer');
    expect(replayedLines).not.toContain('无受跟踪文件修改');
    expect(replayedLines).not.toContain('read-only exploration');
    expect(replayedLines).not.toContain('no files modified');

    // Legacy result packet & digest prompt also filter persisted noise artifacts
    const packet = app.handoffs.buildSessionResultPacket(ws.id);
    const latestInPacket = packet['latestHandoff'] as { artifacts: string[] };
    expect(latestInPacket.artifacts).toEqual(['scripts/sync_menu.py']);

    const digest = app.handoffs.buildMainSessionDigestPrompt([legacyHandoff], { autoSummary: false });
    expect(digest.input).toContain('scripts/sync_menu.py');
    expect(digest.input).not.toContain('只读 Explorer');
    expect(digest.input).not.toContain('no files modified');
  });
});
