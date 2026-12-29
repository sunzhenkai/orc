import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessEvent, HarnessRunResult } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import { extractTouchedPathsFromRunEvents } from '../src/adapters/git/git-delivery-inspector.js';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { clipUtf8HeadTail, sanitizeRunEventPayload } from '../src/app/run-event-sanitizer.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openStores: SqliteStore[] = [];

function makeTempDir(prefix = 'orc-s363-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (openStores.length > 0) {
    openStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S363 — run_events truncation, redaction, retention pruning & migration backup rotation', () => {
  it('truncates oversized tool.completed content safely for UTF-8 and redacts secrets while preserving consumer metadata', () => {
    const emojiChunk = '🚀日志内容'.repeat(600);
    const fakeSk = 'sk-' + 'live_1234567890abcdef123456';
    const fakeBearer = 'Bearer ' + 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_payload';
    const hugeContent = `HEAD_MARKER ${fakeSk}\n${emojiChunk}\nTAIL_MARKER ${fakeBearer}`;

    const completed = sanitizeRunEventPayload('tool.completed', {
      type: 'tool.completed',
      toolCallId: 'tc_1',
      toolName: 'read_file',
      content: hugeContent,
      isError: false,
    });

    const content = String(completed['content'] ?? '');
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(4 * 1024 + 80);
    expect(content).toContain('HEAD_MARKER');
    expect(content).toContain('TAIL_MARKER');
    expect(content).toContain('[truncated ');
    expect(content).not.toContain(fakeSk);
    expect(content).not.toContain(fakeBearer);
    expect(content).toContain('[REDACTED_SK]');
    expect(content).toContain('Bearer [REDACTED]');
    expect(completed['contentTruncated']).toBe(true);
    expect(completed['contentOriginalBytes']).toBeGreaterThan(8000);
    // Verify no broken UTF-16 surrogate pairs
    expect(content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);

    // Clip helper handles short strings without truncation
    const shortClip = clipUtf8HeadTail('hello', 4096);
    expect(shortClip.truncated).toBe(false);
    expect(shortClip.text).toBe('hello');
  });

  it('persists sanitized tool.started and tool.completed in ChatService while keeping extractTouchedPathsFromRunEvents intact', async () => {
    const cwd = makeTempDir('orc-s363-cwd-');
    const orcHome = makeTempDir('orc-s363-home-');
    const editedFile = path.join(cwd, 'src', 'demo.ts');
    fs.mkdirSync(path.dirname(editedFile), { recursive: true });
    fs.writeFileSync(editedFile, 'export const a = 1;\n', 'utf8');

    const fakeToken = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz123456';
    const bigBody = 'x'.repeat(20_000) + ` token=${fakeToken} END_BODY`;

    const bridge: AgentExecutionPort = {
      listDescriptors: () => [],
      discoverLocalAcpAgents: async () => [],
      probe: async () => ({ kind: 'native', ok: true, message: 'ok' }),
      probeAcpModels: async () => ({ availableModels: [], source: 'none' }),
      async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
        const startedEv: HarnessEvent = {
          type: 'tool.started',
          runId: 'run_x',
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_edit',
          toolName: 'edit_file',
          title: `edit ${editedFile}`,
          input: {
            Path: editedFile,
            Replacement: bigBody,
            api_key: 'super-secret-value-12345',
          },
        };
        const completedEv: HarnessEvent = {
          type: 'tool.completed',
          runId: 'run_x',
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_edit',
          toolName: 'edit_file',
          content: bigBody,
          isError: false,
        };
        await req.onEvent?.(startedEv);
        await req.onEvent?.(completedEv);
        const result: HarnessRunResult = {
          runId: 'run_x',
          sessionId: req.sessionId,
          text: 'done',
          stopReason: 'completed',
          messages: [],
          usage: { turns: 1, toolCalls: 1 },
        };
        return { result, warnings: [] };
      },
      closeSession: async () => {},
      closeAll: async () => {},
    };

    const app = createOrcApp({
      orcHome,
      dbPath: path.join(orcHome, 'orc.db'),
      bridge,
    });
    openApps.push(app);
    app.agents.addProvider({
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      enabled: true,
      apiKey: 'sk-test-fake',
    });
    app.agents.useProvider('openai');
    app.agents.setDefaultHarnessKind('native');
    app.domains.update('personal', { defaultCwd: cwd });

    const sess = app.chat.createMainSession({ domainSlug: 'personal', cwd });
    const res = await app.chat.sendMessage({ sessionId: sess.id, input: 'edit file' });
    const events = app.store.listRunEvents(res.runId);

    expect(events).toHaveLength(2);
    const rawStored = JSON.stringify(events);
    expect(rawStored).not.toContain(fakeToken);
    expect(rawStored).not.toContain('super-secret-value-12345');

    const completedEv = events.find((e) => e.type === 'tool.completed')!;
    expect(completedEv.payload['contentTruncated']).toBe(true);
    expect(String(completedEv.payload['content']).length).toBeLessThan(5000);

    // Consumer compatibility: extractTouchedPathsFromRunEvents still recovers edited file path
    const touched = extractTouchedPathsFromRunEvents(events, cwd);
    expect(touched).toContain(editedFile);
  });

  it('prunes expired and excess run_events for finished runs only, never touching actively running runs, and rotates migration backups', () => {
    const dir = makeTempDir('orc-s363-store-');
    const dbPath = path.join(dir, 'orc.db');
    const store = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    openStores.push(store);

    const domain = store.getActiveDomain()!;
    const session = store.createSession({ domainId: domain.id, kind: 'main', title: 'S', cwd: dir });
    const finishedRun = store.createRun({
      sessionId: session.id,
      harnessKind: 'acp',
      agentRef: 'acp:antigravity',
    });
    store.finishRun(finishedRun.id, { status: 'completed' });

    const runningRun = store.createRun({
      sessionId: session.id,
      harnessKind: 'acp',
      agentRef: 'acp:antigravity',
    });

    // Insert 5 old events on finishedRun, 3 old events on runningRun, and 5 recent events on finishedRun
    const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const recentIso = new Date().toISOString();
    const ins = store.db.prepare(
      'INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)',
    );
    for (let i = 0; i < 5; i += 1) {
      ins.run(finishedRun.id, 'tool.completed', JSON.stringify({ n: i }), oldIso);
    }
    for (let i = 0; i < 3; i += 1) {
      ins.run(runningRun.id, 'tool.completed', JSON.stringify({ live: i }), oldIso);
    }
    for (let i = 0; i < 5; i += 1) {
      ins.run(finishedRun.id, 'tool.completed', JSON.stringify({ recent: i }), recentIso);
    }

    const res = store.pruneOldRunEvents({ retentionDays: 14, maxRows: 3 });
    expect(res.deletedByAge).toBe(5);
    expect(res.deletedByCap).toBe(2);
    expect(store.listRunEvents(finishedRun.id)).toHaveLength(3);
    // Active running run's events must remain untouched even if old
    expect(store.listRunEvents(runningRun.id)).toHaveLength(3);

    // Migration backup rotation keeps only latest 2 backups
    const baks = [
      'orc.db.bak-v8-to-v9',
      'orc.db.bak-v9-to-v10',
      'orc.db.bak-v10-to-v11',
      'orc.db.bak-v11-to-v12',
    ];
    baks.forEach((name, idx) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, `bak-${idx}`);
      const t = new Date(Date.now() - (baks.length - idx) * 60_000);
      fs.utimesSync(p, t, t);
    });
    const removed = store.rotateMigrationBackups(2);
    expect(removed).toBe(2);
    const remaining = fs.readdirSync(dir).filter((f) => f.startsWith('orc.db.bak-v')).sort();
    expect(remaining).toEqual(['orc.db.bak-v10-to-v11', 'orc.db.bak-v11-to-v12']);
  });
});
