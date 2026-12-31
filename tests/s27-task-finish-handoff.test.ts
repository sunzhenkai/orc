import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/session-handoff-service.js';
import { ORC_DECISION_MARKER } from '../src/domain/types.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 130, rows = 36) {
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
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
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
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

function seedSyntheticV5Database(dbPath: string, cwd: string): { domainId: string; taskId: string } {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES
      (1,'2026-01-01'),(2,'2026-01-01'),(3,'2026-01-01'),(4,'2026-01-01'),(5,'2026-01-01');

    CREATE TABLE domains (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', default_cwd TEXT, system_prompt TEXT,
      default_binding_json TEXT, allowed_providers_json TEXT, env_passthrough_json TEXT,
      is_active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO domains VALUES ('dom_p','personal','Personal','',NULL,NULL,NULL,NULL,NULL,1,'2026-01-01','2026-01-01');

    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL,
      api_key_env TEXT, secret_ref TEXT, default_model TEXT NOT NULL, models_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'orchestrator', 'task_orchestrator', 'subtask')),
      task_id TEXT, subtask_id TEXT, title TEXT NOT NULL, binding_json TEXT, acp_session_id TEXT,
      cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO sessions VALUES ('ses_v5_1','dom_p','task_orchestrator','tsk_v5_1',NULL,'[P-1] Legacy v5 task',NULL,NULL,'${cwd}','2026-01-01','2026-01-01');

    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, thinking TEXT, tool_calls_json TEXT, usage_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, problem TEXT NOT NULL, status TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'simple', policy_json TEXT NOT NULL, auto_created INTEGER NOT NULL DEFAULT 0,
      route_reason TEXT, verification_summary TEXT, cwd TEXT NOT NULL, origin_session_id TEXT,
      orchestrator_session_id TEXT NOT NULL, active_plan_version INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, permission_mode TEXT
    );
    INSERT INTO tasks VALUES (
      'tsk_v5_1','dom_p','P-1','Legacy v5 task','Check migration','draft','simple',
      '{"planMode":"none","executionMode":"direct","verificationMode":"quick"}',0,
      NULL,NULL,'${cwd}',NULL,'ses_v5_1',NULL,'2026-01-01','2026-01-01',NULL
    );

    CREATE TABLE task_plans (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, markdown TEXT NOT NULL, sections_json TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id, version)
    );
    CREATE TABLE subtasks (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      key TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, acceptance TEXT NOT NULL DEFAULT '',
      depends_on_json TEXT NOT NULL DEFAULT '[]', binding_json TEXT, status TEXT NOT NULL,
      session_id TEXT NOT NULL, summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]', error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, role_id TEXT, UNIQUE(task_id, key)
    );
    CREATE TABLE task_todos (
      id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
      parent_id TEXT REFERENCES task_todos(id) ON DELETE CASCADE, position INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL, status TEXT NOT NULL, note TEXT, owner_subtask_key TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE task_checkpoints (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, stage TEXT NOT NULL, confirmed_intent TEXT, criterion TEXT,
      decisions_json TEXT NOT NULL DEFAULT '[]', blockers_json TEXT NOT NULL DEFAULT '[]',
      next_action TEXT NOT NULL DEFAULT '', context_summary TEXT NOT NULL DEFAULT '',
      active_subtask_keys_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, UNIQUE(task_id, version)
    );
    CREATE TABLE task_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_status TEXT NOT NULL, to_status TEXT NOT NULL, from_tier TEXT NOT NULL, to_tier TEXT NOT NULL,
      reason TEXT, actor TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      task_id TEXT, subtask_id TEXT, harness_kind TEXT NOT NULL, agent_ref TEXT NOT NULL,
      model TEXT, status TEXT NOT NULL, usage_json TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE TABLE run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE role_delegations (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      parent_session_id TEXT, task_id TEXT, role_id TEXT NOT NULL, mode TEXT NOT NULL,
      prompt TEXT NOT NULL, binding_label TEXT NOT NULL, status TEXT NOT NULL,
      result_summary TEXT, result_content TEXT, council_payload_json TEXT, error TEXT,
      duration_ms INTEGER, started_at TEXT NOT NULL, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  db.close();
  return { domainId: 'dom_p', taskId: 'tsk_v5_1' };
}

describe('Slice 27: Post-Turn Human-Readable WorkSession Handoffs, Non-Interruptive Inbox & Main-Session Disposition', () => {
  it('migrates SQLite v5 -> v12 cleanly, deduplicates pending handoffs per work session via superseded, and cascades on work session deletion', async () => {
    const dir = await makeTempDir('orc-s27-migration-');
    const dbPath = path.join(dir, 'orc.db');

    // Seed a genuine legacy pre-v6 DB (no task_handoffs / session_handoffs table yet)
    const { domainId, taskId } = seedSyntheticV5Database(dbPath, dir);

    // Reopen -> migrations v6..v12 create session_handoffs & migrate legacy task to work_sessions with clean FK integrity
    const app = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    try {
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const migratedWs = app.workSessions.getWorkSession(taskId);
      expect(migratedWs.code).toBe('P-1');

      const h1 = app.store.createSessionHandoff({
        domainId,
        workSessionId: migratedWs.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第一轮结论',
        summaryMarkdown: '**结论**：第一轮结论',
        summarySource: 'heuristic',
      });
      expect(app.handoffs.listPending('personal').map((h) => h.id)).toEqual([h1.id]);

      // Second pending handoff for the same work session automatically supersedes the first
      const h2 = app.store.createSessionHandoff({
        domainId,
        workSessionId: migratedWs.id,
        workSessionStatus: 'waiting',
        outcome: 'awaiting_action',
        headline: '第二轮结论',
        summaryMarkdown: '**结论**：第二轮结论',
        summarySource: 'heuristic',
      });
      expect(app.handoffs.listPending('personal').map((h) => h.id)).toEqual([h2.id]);
      expect(app.store.getSessionHandoffById(h1.id)?.deliveryState).toBe('superseded');

      // Deleting the work session (after archiving) cascades cleanly with zero orphan handoffs
      app.workSessionRunner.archiveSession(migratedWs.id);
      app.workSessionRunner.abortSession(migratedWs.id);
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
      expect(app.store.getSessionHandoffById(h2.id)).toBeUndefined();
      expect(app.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('distills rich outputs via lightweight LLM with guaranteed timeout/error fallback, keeps single turns in waiting unless explicitly completed, and records failures cleanly', async () => {
    const dir = await makeTempDir('orc-s27-distill-');
    let distillCalls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        distillCalls += 1;
        if (req.input.includes('TRIGGER_TIMEOUT')) {
          return new Promise((_resolve, reject) => {
            req.signal?.addEventListener('abort', () => reject(new Error('Distill timeout')), {
              once: true,
            });
          });
        }
        if (req.input.includes('TRIGGER_LLM_ERR')) {
          throw new Error('Upstream 503');
        }
        return {
          text: JSON.stringify({
            headline: '已定位 3 处缓存热点并给出清理顺序',
            conclusion: '分析完 host-a 磁盘占用，/var/lib/docker 与旧构建缓存合计可释放 38GB。',
            outputs: ['推荐清理命令清单（可释放 38GB）', '保留运行中容器卷不影响业务'],
            nextStep: '本轮仅产出清理方案（工作会话尚未完结），请确认是否执行清理或直接验收完成。',
          }),
        };
      }

      if (req.input.includes('SHORT_TURN')) {
        return { text: '已核对 nginx 配置，端口 8080 监听正常。' };
      }
      if (req.input.includes('VERBOSE_LLM')) {
        return {
          text: [
            '## 详细排查过程',
            '执行 `df -h` 与 `docker system df` 后发现多处空间占用：',
            '```bash',
            'docker builder prune -af',
            'journalctl --vacuum-size=200M',
            '```',
            '总计可安全释放约 38GB 空间，建议先执行无损缓存清理，再由用户决定是否清理旧镜像。'.repeat(4),
            'ARTIFACTS: docs/host-a-cleanup.md',
          ].join('\n'),
        };
      }
      if (req.input.includes('VERBOSE_TIMEOUT')) {
        return {
          text: `## Summary\nTRIGGER_TIMEOUT 已完成巡检，发现 2 个大日志文件。\n${'补充细节 '.repeat(80)}\nARTIFACTS: report/disk.log`,
        };
      }
      if (req.input.includes('VERBOSE_ERR')) {
        return {
          text: `TRIGGER_LLM_ERR 分析完成，已整理清理建议。${'冗余输出 '.repeat(80)}`,
        };
      }
      if (req.input.includes('EXPLICIT_COMPLETE')) {
        const tool = (req.extraTools ?? []).find((t) => t.name === 'session_complete');
        expect(tool).toBeDefined();
        await tool!.execute(
          { verificationSummary: '单测全部通过，改动已确认完成' },
          { runId: 'r_done', sessionId: req.sessionId, signal: new AbortController().signal },
        );
        return { text: '已显式完成该工作会话。' };
      }
      if (req.input.includes('FAIL_TASK')) {
        throw new Error('SSH connection refused on port 22');
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      handoffDistillTimeoutMs: 220,
    });
    try {
      seedProvider(app);

      // 1. Short plain reply -> fast-path heuristic (0 LLM distill calls), lands in 'waiting' (NOT 'done')
      const hShort = app.workSessionRunner.dispatchTurn({
        title: '短回复检查',
        goal: 'SHORT_TURN',
        input: 'SHORT_TURN',
        style: 'sage',
      });
      await hShort.promise;
      expect(distillCalls).toBe(0);
      expect(app.workSessions.getWorkSession(hShort.session.id).status).toBe('waiting');
      const shortHof = app.handoffs.getLatestForSession(hShort.session.id)!;
      expect(shortHof.summarySource).toBe('heuristic');
      expect(shortHof.outcome).toBe('awaiting_action');
      expect(shortHof.deliveryState).toBe('pending');
      expect(shortHof.summaryMarkdown).toContain('**结论**：');
      expect(shortHof.summaryMarkdown).toContain('nginx 配置');

      // 2. Verbose/code reply -> lightweight LLM distillation produces clean 3-section human summary
      const hRich = app.workSessionRunner.dispatchTurn({
        title: 'HOST-A 磁盘清理方案',
        goal: 'VERBOSE_LLM',
        input: 'VERBOSE_LLM',
        style: 'sage',
      });
      await hRich.promise;
      expect(distillCalls).toBe(1);
      expect(app.workSessions.getWorkSession(hRich.session.id).status).toBe('waiting');
      const richHof = app.handoffs.getLatestForSession(hRich.session.id)!;
      expect(richHof.summarySource).toBe('llm');
      expect(richHof.headline).toContain('缓存热点');
      expect(richHof.summaryMarkdown).toContain('**结论**：');
      expect(richHof.summaryMarkdown).toContain('**关键产出**：');
      expect(richHof.summaryMarkdown).toContain('**需关注与下一步**：');
      expect(richHof.artifacts).toContain('docs/host-a-cleanup.md');

      // 3. Distillation timeout -> gracefully falls back to heuristic without hanging or failing session
      const hTimeout = app.workSessionRunner.dispatchTurn({
        title: '超时降级验证',
        goal: 'VERBOSE_TIMEOUT',
        input: 'VERBOSE_TIMEOUT',
        style: 'sage',
      });
      await hTimeout.promise;
      expect(app.workSessions.getWorkSession(hTimeout.session.id).status).toBe('waiting');
      const timeoutHof = app.handoffs.getLatestForSession(hTimeout.session.id)!;
      expect(timeoutHof.summarySource).toBe('heuristic');
      expect(timeoutHof.summaryMarkdown).toContain('2 个大日志文件');
      expect(timeoutHof.artifacts).toContain('report/disk.log');

      // 4. Distillation LLM error -> gracefully falls back to heuristic
      const hLlmErr = app.workSessionRunner.dispatchTurn({
        title: '蒸馏报错降级',
        goal: 'VERBOSE_ERR',
        input: 'VERBOSE_ERR',
        style: 'sage',
      });
      await hLlmErr.promise;
      const llmErrHof = app.handoffs.getLatestForSession(hLlmErr.session.id)!;
      expect(llmErrHof.summarySource).toBe('heuristic');
      expect(llmErrHof.summaryMarkdown).toContain('分析完成');

      // 5. Explicit session_complete inside turn -> stays 'done' with outcome 'done'
      const hDone = app.workSessionRunner.dispatchTurn({
        title: '显式完结工作会话',
        goal: 'EXPLICIT_COMPLETE',
        input: 'EXPLICIT_COMPLETE',
        style: 'orchestrator',
      });
      await hDone.promise;
      expect(app.workSessions.getWorkSession(hDone.session.id).status).toBe('done');
      const doneHof = app.handoffs.getLatestForSession(hDone.session.id)!;
      expect(doneHof.outcome).toBe('done');

      // 6. Session execution error -> records failed handoff with actionable hint
      const hFail = app.workSessionRunner.dispatchTurn({
        title: '失败工作会话验证',
        goal: 'FAIL_TASK',
        input: 'FAIL_TASK',
        style: 'sage',
      });
      await hFail.promise;
      expect(app.workSessions.getWorkSession(hFail.session.id).status).toBe('failed');
      const failHof = app.handoffs.getLatestForSession(hFail.session.id)!;
      expect(failHof.outcome).toBe('failed');
      expect(failHof.summaryMarkdown).toContain('SSH connection refused');
    } finally {
      await app.close();
    }
  });

  it('prevents cross-session feed pollution, supports Ctrl+N Inbox in-place disposition (reply/complete/dismiss), and returns to Main Session via Ctrl+X', async () => {
    const dir = await makeTempDir('orc-s27-tui-inbox-');
    const s1Turn1Gate = new Deferred<string>();
    const s1Turn2Gate = new Deferred<string>();
    const s2Gate = new Deferred<string>();
    let s1Calls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('梳理 host-a') || req.input.includes('按方案清理 docker')) {
        s1Calls += 1;
        if (s1Calls === 1) {
          return { text: await s1Turn1Gate.promise };
        }
        return { text: await s1Turn2Gate.promise };
      }
      if (req.input.includes('梳理 host-b')) {
        return { text: await s2Gate.promise };
      }
      const marker = '[User $orc Request]\n';
      const raw = req.input.includes(marker)
        ? req.input.slice(req.input.indexOf(marker) + marker.length).trim()
        : req.input;
      return { text: `reply: ${raw}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      try {
        void ctrl.run();

        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');

        // Switch user focus into S-2 while S-1 finishes -> S-1 must NOT pollute S-2's feed!
        await ctrl.handleSubmit('$session use S-2');
        expect(ctrl.getActiveWorkSession()?.code).toBe('S-2');

        s1Turn1Gate.resolve('HOST-A 初步梳理完成：docker cache 32GB，是否执行清理？');
        await app.workSessionRunner.waitForSessions(['S-1']);

        const s2FeedPlain = stripAnsi(ctrl.feed.render(100).join('\n'));
        expect(s2FeedPlain).not.toContain('HOST-A 初步梳理完成');
        expect(s2FeedPlain).not.toContain('Background session S-1');
        expect(ctrl.getPendingHandoffCount()).toBe(1);

        // StatusLine inside S-2 shows BOTH `Ctrl+X main` AND `Ctrl+N inbox(1)`!
        const screenInS2 = stripAnsi(ctrl.tui.render(130).join('\n'));
        expect(screenInS2).toContain(`Ctrl+X ${t('tui.status.main')}`);
        expect(screenInS2).toContain(`Ctrl+N ${t('tui.status.inboxCount', { count: 1 })}`);
        expect(screenInS2).toContain(t('tui.status.ready', { count: 1 }));
        expect(screenInS2).toContain(t('tui.composer.pendingBadge', { count: 1 }));

        // One-key Ctrl+X returns immediately to single-active Main Session!
        term.sendInput('\x18'); // Ctrl+X
        expect(ctrl.getActiveWorkSession()).toBeUndefined();

        // Finish S-2 as well -> now 2 pending handoffs in Inbox
        s2Gate.resolve('HOST-B 清理建议：清理 Xcode DerivedData 可释放 45GB。');
        await app.workSessionRunner.waitForSessions(['S-2']);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Press Ctrl+N to open interactive Session Inbox overlay -> width-safe at 110 & 72 cols
        term.sendInput('\x0e'); // Ctrl+N
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        const inboxOverlay = ctrl.getInboxOverlay()!;
        expect(inboxOverlay).toBeDefined();
        for (const w of [110, 72]) {
          const lines = inboxOverlay.render(w);
          for (const l of lines) {
            expect(visibleWidth(l)).toBeLessThanOrEqual(w);
          }
        }
        for (const w of [130, 84]) {
          const lines = ctrl.tui.render(w);
          for (const l of lines) {
            expect(visibleWidth(l)).toBeLessThanOrEqual(w);
          }
        }
        const inboxPlain = stripAnsi(inboxOverlay.render(108).join('\n'));
        expect(inboxPlain).toContain('Session Inbox');
        expect(inboxPlain).toContain('S-2');
        expect(inboxPlain).toContain('S-1');
        expect(inboxPlain).toContain(t('task.outcome.awaiting'));
        // Composer Inbox strip keeps action hints visible alongside previews
        const deckPlain = stripAnsi(ctrl.tui.render(130).join('\n'));
        expect(deckPlain).toContain(t('tui.composer.pendingHint'));

        // Shift+Tab -> Quick Action Bar -> clear default selection via Esc, then press 'd' selects complete without submitting until Enter!
        term.sendInput('\x1b[Z'); // Shift+Tab to Quick Action Bar
        term.sendInput('\x1b'); // Clear default recommended selection first
        term.sendInput('d');
        expect(app.workSessions.getWorkSession('S-2').status).toBe('waiting');
        term.sendInput('\r');
        expect(inboxOverlay.getPendingSubmitConfirm()?.actionType).toBe('complete_session');
        term.sendInput('\r');
        expect(app.workSessions.getWorkSession('S-2').status).toBe('done');
        expect(ctrl.getPendingHandoffCount()).toBe(1);
        expect(ctrl.getActiveWorkSession()).toBeUndefined();
        expect(ctrl.isInboxOverlayOpen()).toBe(true); // S-1 still pending in overlay

        // Press 'i' back to always-on Composer on S-1 -> type reply directly & press Enter -> Enter!
        term.sendInput('i'); // Return to Composer
        term.sendInput('按方案清理 docker');
        term.sendInput('\r');
        expect(inboxOverlay.getPendingSubmitConfirm()?.actionType).toBe('reply_session');
        term.sendInput('\r'); // Enter confirms & sends reply in background!

        await waitFor(() => ctrl.getRunningWorkSessionCount() === 1);
        expect(ctrl.getActiveWorkSession()).toBeUndefined(); // Still on Main Session!
        expect(ctrl.isInboxOverlayOpen()).toBe(false); // Auto-closed when 0 pending left!
        expect(ctrl.getPendingHandoffCount()).toBe(0);

        s1Turn2Gate.resolve('已执行清理，成功释放 32GB 空间。');
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(ctrl.getPendingHandoffCount()).toBe(1);
        expect(app.handoffs.getLatestForSession('S-1')!.summaryMarkdown).toContain('释放 32GB');

        // Press Ctrl+N then Shift+Tab + 'v' + Enter to inspect S-1 full transcript, then Ctrl+X to jump right back to Main
        term.sendInput('\x0e');
        term.sendInput('\x1b[Z');
        term.sendInput('v');
        expect(ctrl.getActiveWorkSession()).toBeUndefined();
        term.sendInput('\r');
        expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');
        expect(stripAnsi(ctrl.feed.render(100).join('\n'))).toContain('成功释放 32GB');

        term.sendInput('\x18'); // Ctrl+X back to Main Session!
        expect(ctrl.getActiveWorkSession()).toBeUndefined();
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('supports batch $digest into Main Session history without spurious auto-session creation, queues $digest when Main is busy, and injects pending summaries on next Main turn without swallowing on new bg dispatch', async () => {
    const dir = await makeTempDir('orc-s27-digest-busy-');
    const busyMainGate = new Deferred<string>();
    const s1Gate = new Deferred<string>();
    const s2Gate = new Deferred<string>();
    const mainTurnInputs: Array<{ input: string; systemPrompt?: string }> = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('以下是后台工作会话传回主会话的结构化人话简报')) {
        mainTurnInputs.push({
          input: req.input,
          ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        });
        return { text: `主会话已综合消化：${req.input.slice(0, 60)}` };
      }
      if (req.input.includes('HOLD_MAIN_BUSY')) {
        const reply = await busyMainGate.promise;
        return { text: reply };
      }
      if (req.input.includes('梳理 host-a')) {
        return { text: await s1Gate.promise };
      }
      if (req.input.includes('梳理 host-b')) {
        return { text: await s2Gate.promise };
      }
      if (req.input.includes('梳理 nas')) {
        return { text: 'NAS 建议：清理旧快照释放 120GB。' };
      }
      if (req.input.includes('梳理 router')) {
        return { text: 'Router 日志已轮转。' };
      }
      mainTurnInputs.push({
        input: req.input,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
      });
      return { text: `主会话已综合消化：${req.input.slice(0, 60)}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      try {
        void ctrl.run();

        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');

        // 1. Main Session starts an ongoing turn via $orc BEFORE S-1 & S-2 finish
        const busyTurnPromise = ctrl.handleSubmit('$orc HOLD_MAIN_BUSY');
        await waitFor(() => ctrl.isBusy());

        // Now S-1 & S-2 finish WHILE Main Session is actively running -> zero interruption!
        s1Gate.resolve('HOST-A 建议：清理 docker 缓存释放 32GB。');
        s2Gate.resolve('HOST-B 建议：清理 DerivedData 释放 48GB。');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);
        expect(ctrl.isBusy()).toBe(true);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Pressing Ctrl+N while busy MUST NOT be blocked or interrupt the foreground turn
        term.sendInput('\x0e');
        expect(ctrl.isInboxOverlayOpen()).toBe(true);
        // Submitting `$digest all` from the always-on Inbox composer while busy closes overlay & queues digest!
        term.sendInput('$digest all');
        term.sendInput('\r');
        expect(ctrl.getInboxOverlay()?.getPendingSubmitConfirm()?.actionType).toBe('digest_all');
        term.sendInput('\r');
        expect(ctrl.isInboxOverlayOpen()).toBe(false);
        expect(ctrl.isBusy()).toBe(true);
        expect(ctrl.getQueuedInputs()).toHaveLength(1);
        expect(ctrl.getQueuedInputs()[0]).toContain('S-1');
        expect(ctrl.getQueuedInputs()[0]).toContain('S-2');

        // Release foreground turn -> queued digest drains automatically!
        busyMainGate.resolve('主会话当前讨论已回复。');
        await busyTurnPromise;
        await waitFor(() => !ctrl.isBusy() && ctrl.getPendingHandoffCount() === 0);

        // Verify digest ran in Main session, persisted in SQLite, did NOT create spurious S-3,
        // and preserved S-1 / S-2 session transcripts read-only!
        expect(app.workSessions.listWorkSessions('default').map((s) => s.code).sort()).toEqual(['S-1', 'S-2']);
        const mainSes = app.chat.getOrCreateMainSession(app.domains.resolve('default'), dir);
        const mainMessages = app.chat.listMessages(mainSes.id);
        expect(mainMessages.some((m) => m.content.includes('合并消化 2 条后台会话汇报'))).toBe(true);
        expect(mainMessages.some((m) => m.content.includes('主会话已综合消化'))).toBe(true);
        expect(app.handoffs.getLatestForSession('S-1')?.deliveryState).toBe('digested');
        expect(app.handoffs.getLatestForSession('S-2')?.deliveryState).toBe('digested');
        expect(app.chat.listMessages(app.workSessions.getWorkSession('S-1').transcriptSessionId).length).toBeGreaterThanOrEqual(2);

        // 2. Ambient next-turn awareness: finish S-3 -> dispatch new S-4 (must NOT swallow S-3) -> then chat inline in Main via $orc
        await ctrl.handleSubmit('梳理 nas 磁盘清理方案');
        await app.workSessionRunner.waitForSessions(['S-3']);
        expect(ctrl.getPendingHandoffCount()).toBe(1);

        // Dispatching a new background session S-4 does NOT swallow S-3's pending report
        await ctrl.handleSubmit('梳理 router 日志清理方案');
        await app.workSessionRunner.waitForSessions(['S-4']);
        expect(ctrl.getPendingHandoffCount()).toBe(2);

        // Now send a direct inline question in Main Session via $orc -> auto-injects S-3 & S-4 summaries into systemPrompt and marks digested!
        mainTurnInputs.length = 0;
        await ctrl.handleSubmit('$orc 解释一下刚才两台机器该先清哪台？');
        expect(mainTurnInputs).toHaveLength(1);
        expect(mainTurnInputs[0]!.systemPrompt).toContain('Pending Background Work Session Reports');
        expect(mainTurnInputs[0]!.systemPrompt).toContain('S-3');
        expect(mainTurnInputs[0]!.systemPrompt).toContain('S-4');
        expect(ctrl.getPendingHandoffCount()).toBe(0);
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('exposes work-sessions plugin tools (session_list_inbox, session_get_result, session_ack_handoff), CLI (inbox/ack/reply/complete), and REPL ($inbox/$digest/$session complete)', async () => {
    const dir = await makeTempDir('orc-s27-plugin-cli-repl-');
    const dbPath = path.join(dir, 'orc.db');
    const makeBridge = () =>
      new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.input.includes('INSPECT_HANDOFF_TOOLS')) {
          const tools = new Map((req.extraTools ?? []).map((t) => [t.name, t]));
          const ctx = { runId: 'r_tools', sessionId: req.sessionId, signal: new AbortController().signal };
          const listRes = await tools.get('session_list_inbox')!.execute({}, ctx);
          expect(listRes.isError).toBe(false);
          const listJson = JSON.parse(listRes.content) as Array<{ sessionCode: string }>;
          expect(listJson).toHaveLength(1);
          expect(listJson[0]!.sessionCode).toBe('S-1');

          const resultRes = await tools.get('session_get_result')!.execute(
            { sessionRef: 'S-1', includeTranscript: true, maxMessages: 4 },
            ctx,
          );
          expect(resultRes.isError).toBe(false);
          const resultJson = JSON.parse(resultRes.content) as {
            transcript: Array<{ role: string; content: string }>;
            latestHandoff: { summaryMarkdown: string };
          };
          expect(resultJson.transcript.length).toBeGreaterThanOrEqual(2);
          expect(resultJson.latestHandoff.summaryMarkdown).toContain('巡检结果');

          const ackRes = await tools.get('session_ack_handoff')!.execute(
            { refs: ['S-1'] },
            ctx,
          );
          expect(ackRes.isError).toBe(false);
          expect((JSON.parse(ackRes.content) as { dismissed: number }).dismissed).toBe(1);
          return { text: 'Plugin tools verified.' };
        }
        return { text: `巡检结果：${req.input.slice(0, 60)}` };
      });

    // 1. Plugin tools check
    const app1 = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
    try {
      seedProvider(app1);
      const h1 = app1.workSessionRunner.dispatchTurn({
        title: '巡检工作会话',
        goal: '梳理服务巡检方案',
        input: '梳理服务巡检方案',
        style: 'orchestrator',
      });
      await h1.promise;
      expect(app1.handoffs.listPending('default')).toHaveLength(1);

      const mainSes = app1.chat.getOrCreateMainSession(app1.domains.resolve('default'), dir);
      await app1.chat.sendMessage({
        sessionId: mainSes.id,
        agentMode: 'main',
        input: 'INSPECT_HANDOFF_TOOLS',
      });
      expect(app1.handoffs.listPending('default')).toHaveLength(0);
    } finally {
      await app1.close();
    }

    // 2. CLI parity (`orc session reply`, `orc session inbox --json`, `orc session ack --json`, `orc session complete`)
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      const cli = buildCli(() => createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() }));
      cli.exitOverride();

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'reply', 'S-1', '补充核对内存水位', '--json']);
      const replyJson = JSON.parse(stdoutChunks.join('')) as {
        session: { status: string };
        handoff: { deliveryState: string };
      };
      expect(replyJson.session.status).toBe('waiting');
      expect(replyJson.handoff.deliveryState).toBe('pending');

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'inbox', '--json']);
      const inboxJson = JSON.parse(stdoutChunks.join('')) as { count: number };
      expect(inboxJson.count).toBe(1);

      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'ack', 'S-1', '--json']);
      const ackJson = JSON.parse(stdoutChunks.join('')) as { updatedCount: number };
      expect(ackJson.updatedCount).toBe(1);

      // Strict session completes cleanly via `orc session complete S-1` using handoff headline!
      stdoutChunks.length = 0;
      await cli.parseAsync(['node', 'orc', 'session', 'complete', 'S-1', '--json']);
      const compJson = JSON.parse(stdoutChunks.join('')) as { status: string; verificationSummary: string };
      expect(compJson.status).toBe('done');
      expect(compJson.verificationSummary.length).toBeGreaterThan(0);
    } finally {
      process.stdout.write = origWrite;
    }

    // 3. Plain REPL parity (`$inbox`, `$digest`, `$session complete`)
    const app2 = createOrcApp({ dbPath, homeDir: dir, bridge: makeBridge() });
    try {
      const h2 = app2.workSessionRunner.dispatchTurn({
        title: 'REPL 待处置会话',
        goal: '检查 REPL 汇报',
        input: '检查 REPL 汇报',
        style: 'sage',
      });
      await h2.promise;

      const input = new PassThrough();
      const output = new PassThrough();
      const replOut: string[] = [];
      const origStdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        replOut.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      try {
        const replPromise = startChatRepl(app2, { cwd: dir, input, output });
        await new Promise((r) => setTimeout(r, 20));
        input.write('$inbox\n');
        await new Promise((r) => setTimeout(r, 40));
        input.write('$digest all\n');
        await new Promise((r) => setTimeout(r, 80));
        input.write('$session complete S-2\n');
        await new Promise((r) => setTimeout(r, 40));
        input.write('$exit\n');
        await replPromise;
      } finally {
        process.stdout.write = origStdout;
      }

      const plain = stripAnsi(replOut.join(''));
      expect(plain).toContain('S-2');
      expect(plain).toContain('Digested 1 handoff(s): S-2');
      expect(plain).toContain('Completed session S-2');
      expect(app2.workSessions.getWorkSession('S-2').status).toBe('done');
      expect(app2.handoffs.listPending('default')).toHaveLength(0);
    } finally {
      await app2.close();
    }
  });

  it('preserves single-active Main feed content across work session inspection and Ctrl+X return, avoids main session overwrite on $tpl, and keeps $clear intact', async () => {
    const dir = await makeTempDir('orc-s27-ctrlx-preserve-');
    await fs.mkdir(path.join(dir, '.orc', 'prompts'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.orc', 'prompts', 'check.md'),
      'Check status for $ARGUMENTS',
      'utf8',
    );

    const s3LiveGate = new Deferred<string>();
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_DECISION_MARKER)) return { text: '' };
      if (req.input.includes('梳理 host-a')) {
        return { text: 'HOST-A 方案：清理 docker 缓存。' };
      }
      if (req.input.includes('梳理 host-b')) {
        return { text: 'HOST-B 方案：清理 Xcode 缓存。' };
      }
      if (req.input.includes('梳理 nas')) {
        return { text: await s3LiveGate.promise };
      }
      if (req.input.includes('继续补充 host-a')) {
        return { text: 'HOST-A 补充：再清理 journald 日志。' };
      }
      if (req.input.includes('Check status for S-1')) {
        return { text: 'Template check completed for S-1.' };
      }
      const marker = '[User $orc Request]\n';
      const raw = req.input.includes(marker)
        ? req.input.slice(req.input.indexOf(marker) + marker.length).trim()
        : req.input;
      return { text: `reply: ${raw}` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const term = new MemoryTerminal(130, 34);
      const ctrl = new OrcTuiController(app, {
        cwd: dir,
        terminal: term,
        autoSummaryOnFinish: false,
      });
      try {
        void ctrl.run();

        // 1. Main session: direct $orc Q&A + default bg dispatches + local shell + $session list -> enter session -> Ctrl+X
        await ctrl.handleSubmit('$orc 你好');
        await ctrl.handleSubmit('梳理 host-a 磁盘清理方案');
        await ctrl.handleSubmit('梳理 host-b 机器磁盘清理方案');
        await ctrl.handleSubmit('!echo main_shell_marker');
        await ctrl.handleSubmit('$session list');
        await app.workSessionRunner.waitForSessions(['S-1', 'S-2']);

        await ctrl.handleSubmit('$session use S-1');
        expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');
        const s1Feed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(s1Feed).toContain('HOST-A 方案：清理 docker 缓存');

        // Running $tpl inside S-1 must execute in S-1's work session and NOT overwrite Main session!
        await ctrl.handleSubmit('$tpl:check S-1');
        await app.workSessionRunner.waitForSessions(['S-1']);
        expect(stripAnsi(ctrl.feed.render(110).join('\n'))).toContain(
          'Template check completed for S-1.',
        );

        term.sendInput('\x18'); // Ctrl+X back to Main Session
        expect(ctrl.getActiveWorkSession()).toBeUndefined();

        const restoredMainFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(restoredMainFeed).toContain('你好');
        expect(restoredMainFeed).toContain('reply: 你好');
        expect(restoredMainFeed).toContain('梳理 host-a 磁盘清理方案');
        expect(restoredMainFeed).toContain('Dispatched background session S-1');
        expect(restoredMainFeed).toContain('梳理 host-b 机器磁盘清理方案');
        expect(restoredMainFeed).toContain('Dispatched background session S-2');
        expect(restoredMainFeed).toContain('main_shell_marker');
        expect(restoredMainFeed).toContain("WorkSessions in 'default'");
        expect(restoredMainFeed).not.toContain('Returned to Main session (Ctrl+X).');
        expect(restoredMainFeed).not.toContain('Template check completed for S-1.');

        // Background follow-up while in Main -> re-entering S-1 appends new turn without duplicating earlier turn
        await ctrl.handleSubmit('$session reply S-1 继续补充 host-a 日志');
        await waitFor(() =>
          app.chat
            .listMessages(app.workSessions.getWorkSession('S-1').transcriptSessionId)
            .some((m) => m.content.includes('HOST-A 补充：再清理 journald 日志')),
        );
        await app.workSessionRunner.waitForSessions(['S-1']);
        await ctrl.handleSubmit('$session use S-1');
        const s1UpdatedFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(s1UpdatedFeed).toContain('HOST-A 方案：清理 docker 缓存');
        expect(s1UpdatedFeed).toContain('HOST-A 补充：再清理 journald 日志');
        expect(s1UpdatedFeed.match(/HOST-A 方案：清理 docker 缓存/gu)).toHaveLength(1);

        // Live-streaming session viewed -> Ctrl+X -> finishes in background -> re-enter has no duplicate reply
        term.sendInput('\x18');
        await ctrl.handleSubmit('梳理 nas 磁盘清理方案');
        await ctrl.handleSubmit('$session use S-3');
        expect(ctrl.getActiveWorkSession()?.code).toBe('S-3');
        term.sendInput('\x18'); // Ctrl+X while S-3 is still running
        expect(ctrl.getActiveWorkSession()).toBeUndefined();
        s3LiveGate.resolve('NAS 方案：删除过期快照。');
        await app.workSessionRunner.waitForSessions(['S-3']);
        await ctrl.handleSubmit('$session use S-3');
        const s3AfterFinish = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(s3AfterFinish).toContain('NAS 方案：删除过期快照。');
        expect(s3AfterFinish.match(/NAS 方案：删除过期快照。/gu)).toHaveLength(1);
        term.sendInput('\x18');
        expect(stripAnsi(ctrl.feed.render(110).join('\n'))).toContain('梳理 nas 磁盘清理方案');

        // Return to Main, run $clear, visit S-2, then Ctrl+X -> $clear stays cleared
        await ctrl.handleSubmit('$clear');
        await ctrl.handleSubmit('$session use S-2');
        term.sendInput('\x18');
        const clearedMainFeed = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(clearedMainFeed).not.toContain('main_shell_marker');
        expect(clearedMainFeed).not.toContain('reply: 你好');
        expect(clearedMainFeed).not.toContain('Returned to Main session (Ctrl+X).');

        // 2. Main conversation via $orc -> enter S-1 -> jump to S-2 -> Ctrl+X returns directly to Main with original content
        await ctrl.handleSubmit('$orc 主会话里的重要上下文');
        expect(stripAnsi(ctrl.feed.render(110).join('\n'))).toContain('主会话里的重要上下文');

        await ctrl.handleSubmit('$session use S-1');
        expect(ctrl.getActiveWorkSession()?.code).toBe('S-1');
        await ctrl.handleSubmit('$session use S-2');
        expect(ctrl.getActiveWorkSession()?.code).toBe('S-2');

        term.sendInput('\x18'); // Ctrl+X returns to Main!
        expect(ctrl.getActiveWorkSession()).toBeUndefined();
        const restoredMainAfterJump = stripAnsi(ctrl.feed.render(110).join('\n'));
        expect(restoredMainAfterJump).toContain('主会话里的重要上下文');
        expect(restoredMainAfterJump).toContain('reply: 主会话里的重要上下文');
        expect(restoredMainAfterJump).not.toContain('Returned to Main session (Ctrl+X).');
      } finally {
        ctrl.stop();
      }
    } finally {
      await app.close();
    }
  });

  it('S-182 Stage 4: handoffSimpleWaitRule defaults OFF, skips LLM only for strictly qualifying multi-task ordinary waiting turns when ON, and routes all complex/risky cases to LLM', async () => {
    const dir = await makeTempDir('orc-s182-handoff-rule-');
    let distillCalls = 0;

    const makeBridge = () =>
      new FakeBridge(async (req: ExecuteAgentRequest) => {
        if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
          distillCalls += 1;
          return {
            text: JSON.stringify({
              headline: `LLM提炼 #${distillCalls}`,
              conclusion: 'LLM提炼结论。',
              outputs: [],
              nextStep: '请确认下一步',
              quickActions: [],
            }),
          };
        }
        return { text: 'ok' };
      });

    // 1. Default OFF: multi-task (>=2 keyed tasks) short plain waiting reply STILL calls LLM
    const appOff = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: makeBridge(),
      handoffDistillTimeoutMs: 5000,
      env: {},
    });
    try {
      seedProvider(appOff);
      expect(appOff.efficiencyFlags.handoffSimpleWaitRule).toBe(false);
      const wsOff = appOff.workSessions.createWorkSession({
        title: 'Multi-task flag OFF',
        goal: 'Test default OFF',
        cwd: dir,
      });
      appOff.sessionTasks.upsertTask('work_session', wsOff.id, { key: 'T1', title: 'T1', status: 'done' });
      appOff.sessionTasks.upsertTask('work_session', wsOff.id, { key: 'T2', title: 'T2', status: 'done' });
      appOff.workSessions.transitionWorkSession(wsOff.id, 'waiting', { reason: 'waiting', actor: 'agent' });

      const hOff = await appOff.handoffs.recordFromBackgroundFinish({
        workSessionId: wsOff.id,
        turnOutcome: 'completed',
        replyText: '已完成第一批任务整理，等待你补充后续范围。',
        durationMs: 300,
      });
      expect(hOff?.summarySource).toBe('llm');
      expect(distillCalls).toBe(1);
    } finally {
      await appOff.close();
    }

    // 2. Flag ON: strictly qualifying multi-task waiting skips LLM and preserves explicit next step + quick actions
    distillCalls = 0;
    const appOn = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: makeBridge(),
      handoffDistillTimeoutMs: 5000,
      efficiencyFlags: { handoffSimpleWaitRule: true },
    });
    try {
      seedProvider(appOn);
      const ws = appOn.workSessions.createWorkSession({
        title: 'Multi-task flag ON',
        goal: 'Test fast-path qualification',
        cwd: dir,
      });
      const t1 = appOn.sessionTasks.upsertTask('work_session', ws.id, { key: 'T1', title: 'T1', status: 'done' });
      const t2 = appOn.sessionTasks.upsertTask('work_session', ws.id, { key: 'T2', title: 'T2', status: 'done' });
      appOn.workSessions.transitionWorkSession(ws.id, 'waiting', { reason: 'waiting', actor: 'agent' });

      const hFast = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '已完成第一批任务整理，等待你补充后续范围。',
        durationMs: 300,
      });
      expect(hFast?.summarySource).toBe('heuristic');
      expect(distillCalls).toBe(0);
      expect(hFast?.followUpHint).toBeTruthy();
      expect(hFast?.summaryMarkdown).toContain('**需关注与下一步**');
      expect(hFast?.quickActions.length).toBeGreaterThan(0);

      // Disqualifier A: code fence -> routes to LLM
      const hCode = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '```ts\nconst a = 1;\n```',
        durationMs: 200,
      });
      expect(hCode?.summarySource).toBe('llm');
      expect(distillCalls).toBe(1);

      // Disqualifier B: markdown table -> routes to LLM
      const hTable = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '| ColA | ColB |\n|---|---|\n| 1 | 2 |',
        durationMs: 200,
      });
      expect(hTable?.summarySource).toBe('llm');
      expect(distillCalls).toBe(2);

      // Disqualifier C: nested list -> routes to LLM
      const hNested = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '- 外层事项\n  - 嵌套子项',
        durationMs: 200,
      });
      expect(hNested?.summarySource).toBe('llm');
      expect(distillCalls).toBe(3);

      // Disqualifier D: multi-option choice -> routes to LLM
      const hChoice = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '请选择方案 A 还是方案 B？',
        durationMs: 200,
      });
      expect(hChoice?.summarySource).toBe('llm');
      expect(distillCalls).toBe(4);

      // Disqualifier E: pending approval task -> routes to LLM
      appOn.store.updateSessionTask(t2.id, { status: 'waiting_approval' });
      const hApproval = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '已完成第一批任务整理，等待你补充后续范围。',
        durationMs: 200,
      });
      expect(hApproval?.summarySource).toBe('llm');
      expect(distillCalls).toBe(5);

      // Disqualifier F: failed task -> routes to LLM
      appOn.store.updateSessionTask(t2.id, { status: 'failed', error: 'lint error' });
      const hFailTask = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '已完成第一批任务整理，等待你补充后续范围。',
        durationMs: 200,
      });
      expect(hFailTask?.summarySource).toBe('llm');
      expect(distillCalls).toBe(6);

      // Disqualifier G: pending draft plan -> routes to LLM
      appOn.store.updateSessionTask(t1.id, { status: 'done' });
      appOn.store.updateSessionTask(t2.id, { status: 'done' });
      appOn.store.createSessionPlan({
        workSessionId: ws.id,
        markdown: '## 问题分析\nA\n## 实施步骤\nB\n## 风险与应对\nC\n## 验收标准\nD',
        sections: {
          analysis: 'A',
          steps: 'B',
          risks: 'C',
          acceptance: 'D',
        },
      });
      const hPlan = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: ws.id,
        turnOutcome: 'completed',
        replyText: '已完成方案整理，等待你查看。',
        durationMs: 200,
      });
      expect(hPlan?.summarySource).toBe('llm');
      expect(distillCalls).toBe(7);

      // Disqualifier H: plan_approval gate pending even BEFORE any draft plan row exists -> routes to LLM
      const wsPlanGate = appOn.workSessions.createWorkSession({
        title: 'Plan gate pending without draft',
        goal: 'Test planGatePending disqualifier',
        cwd: dir,
        policy: { phaseGate: 'plan_approval' },
      });
      appOn.sessionTasks.upsertTask('work_session', wsPlanGate.id, {
        key: 'P1',
        title: 'P1',
        status: 'done',
      });
      appOn.sessionTasks.upsertTask('work_session', wsPlanGate.id, {
        key: 'P2',
        title: 'P2',
        status: 'done',
      });
      appOn.workSessions.transitionWorkSession(wsPlanGate.id, 'waiting', {
        reason: 'waiting',
        actor: 'agent',
      });
      const hPlanGate = await appOn.handoffs.recordFromBackgroundFinish({
        workSessionId: wsPlanGate.id,
        turnOutcome: 'completed',
        replyText: '已完成只读探查，等待你确认方案方向。',
        durationMs: 200,
      });
      expect(hPlanGate?.summarySource).toBe('llm');
      expect(distillCalls).toBe(8);
    } finally {
      await appOn.close();
    }
  });
});
