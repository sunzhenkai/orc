import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentExecutionPort, ExecuteAgentRequest, ExecuteAgentResult } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  resolveEffectiveQuickActions,
  resolveQuickActionToken,
} from '../src/app/session-handoff-service.js';
import {
  executeKbSlashCommand,
  parsePostCompletionCommand,
} from '../src/cli/kb-wrap-commands.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { isKnownDollarCommand } from '../src/cli/command-parity.js';
import { isReadOnlyOrcSlashCommand } from '../src/domain/orc-command.js';
import type { SessionHandoffView } from '../src/domain/types.js';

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

class FakeBridge implements AgentExecutionPort {
  readonly calls: ExecuteAgentRequest[] = [];

  constructor(private readonly handler: (req: ExecuteAgentRequest) => Promise<{ text: string }>) {}

  async execute(req: ExecuteAgentRequest): Promise<ExecuteAgentResult> {
    this.calls.push(req);
    const out = await this.handler(req);
    return {
      text: out.text,
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
    };
  }

  async closeAll(): Promise<void> {}
}

describe('Post-Completion Workflows ($wrap / $memory / $better) & Done Shortcuts', () => {
  it('registers $wrap, $memory, $better, $retro, and $kb in command parity & readonly allowlist', () => {
    for (const cmd of ['wrap', 'memory', 'better', 'retro', 'kb']) {
      expect(isKnownDollarCommand(cmd)).toBe(true);
    }
    expect(isReadOnlyOrcSlashCommand('$kb list')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$kb probe')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$kb search tls')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$kb add foo --kind local-markdown --dir .')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$wrap config')).toBe(true);
  });

  it('parses $wrap / $memory / $better / $retro command forms and local hook settings cleanly', () => {
    expect(parsePostCompletionCommand('wrap', '')).toEqual({ kind: 'dispatch', action: 'wrap' });
    expect(parsePostCompletionCommand('wrap', 'S-12 :: check docs')).toEqual({
      kind: 'dispatch',
      action: 'wrap',
      sessionQuery: 'S-12',
      userNote: 'check docs',
    });
    expect(parsePostCompletionCommand('wrap', 'memory S-12')).toEqual({
      kind: 'dispatch',
      action: 'memory',
      sessionQuery: 'S-12',
    });
    expect(parsePostCompletionCommand('retro', 'S-12 focus on slow tests')).toEqual({
      kind: 'dispatch',
      action: 'better',
      sessionQuery: 'S-12',
      userNote: 'focus on slow tests',
    });
    expect(parsePostCompletionCommand('wrap', 'quick off')).toEqual({
      kind: 'toggle_quick_actions',
      enabled: false,
    });
    expect(
      parsePostCompletionCommand('wrap', 'hook memory --skill my-local-memory --extra "Check local rules"'),
    ).toEqual({
      kind: 'set_hook',
      action: 'memory',
      skillName: 'my-local-memory',
      extraInstructions: 'Check local rules',
    });
  });

  it('surfaces optional w/s/b post-completion shortcuts on done Inbox items without colliding with vim k scroll', () => {
    const actions = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
    });
    expect(actions.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap', 'memory', 'better']);
    expect(resolveQuickActionToken(actions, 'w')?.kind).toBe('wrap');
    expect(resolveQuickActionToken(actions, 's')?.kind).toBe('memory');
    expect(resolveQuickActionToken(actions, 'k')?.kind).toBe('memory');
    expect(resolveQuickActionToken(actions, 'b')?.kind).toBe('better');
    expect(resolveQuickActionToken(actions, 'retro')?.kind).toBe('better');

    const doneHandoff: SessionHandoffView = {
      id: 'hof_done_1',
      domainId: 'dom_1',
      workSessionId: 'wses_1',
      sessionCode: 'S-9',
      sessionTitle: 'Ship feature X',
      workSessionStatus: 'done',
      currentSessionStatus: 'done',
      outcome: 'done',
      headline: 'Feature X shipped and verified',
      summaryMarkdown: '**结论**：已完成并验证。',
      artifacts: [],
      quickActions: actions,
      summarySource: 'heuristic',
      deliveryState: 'pending',
      durationMs: 12000,
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
    };

    expect(
      resolveEffectiveQuickActions(doneHandoff, { includeDonePostCompletionActions: false }).map(
        (a) => a.id,
      ),
    ).toEqual(['ack', 'archive', 'open']);

    const triggered: TaskInboxAction[] = [];
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        handoffs: [doneHandoff],
        busy: false,
        showDonePostCompletionActions: true,
      },
      (act) => triggered.push(act),
      () => {},
    );
    overlay.focused = true;

    // Shift+Tab focuses Quick Action Bar
    overlay.handleInput('\x1b[Z');
    expect(overlay.getFocusArea()).toBe('actions');

    // `k` remains vim scroll-up (must NOT trigger memory)
    overlay.handleInput('k');
    expect(triggered).toHaveLength(0);

    // `w`, `s`, `b` trigger wrap, memory, better respectively
    overlay.handleInput('w');
    overlay.handleInput('s');
    overlay.handleInput('b');
    expect(triggered).toEqual([
      { type: 'post_completion', handoffId: 'hof_done_1', sessionCode: 'S-9', action: 'wrap' },
      { type: 'post_completion', handoffId: 'hof_done_1', sessionCode: 'S-9', action: 'memory' },
      { type: 'post_completion', handoffId: 'hof_done_1', sessionCode: 'S-9', action: 'better' },
    ]);
  });

  it('builds open-source 2-round prompts with KB context, local hook isolation, and reopens done sessions cleanly', async () => {
    const dir = await makeTempDir('orc-post-comp-');
    const kbDir = path.join(dir, 'kb');
    await fs.mkdir(kbDir, { recursive: true });
    const bridge = new FakeBridge(async () => ({
      text: 'Round 1 read-only audit complete.\n- [1] (推荐) 写入确认项\n- [2] 仅记录本地 wrapup',
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      app.agents.addProvider({
        id: 'mock',
        name: 'Mock',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'mock-model',
        apiKey: 'mock-key-for-test',
      });
      app.agents.setDefaultHarnessKind('native');
      app.agents.useProvider('mock');

      // Add KB via shared $kb command helper
      const addRes = await executeKbSlashCommand(app, {
        domainSlug: 'personal',
        cwd: dir,
        rest: `add notes --kind local-markdown --dir ${JSON.stringify(kbDir)} --visibility private`,
      });
      expect(addRes.ok).toBe(true);

      // Configure optional user-local hook (stored only in local sqlite)
      app.postCompletion.updateConfig({
        hook: {
          action: 'memory',
          skillName: 'custom-local-memory',
          extraInstructions: 'Prefer concise bullet points.',
        },
      });

      const ws = app.workSessions.createWorkSession({
        title: 'Implement feature Y',
        goal: 'Implement feature Y',
        cwd: dir,
      });
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'All tests passed',
        actor: 'user',
      });

      // Simulate cleaned worktree dir no longer existing on disk -> falls back safely
      app.store.updateWorkSession(ws.id, { cwd: path.join(dir, 'deleted-worktree-dir') });

      const dispatched = app.postCompletion.dispatch({
        sessionRef: ws.code,
        action: 'memory',
        domainSlug: 'personal',
        userNote: 'focus on API contract',
      });
      await dispatched.handle.promise;

      expect(bridge.calls).toHaveLength(1);
      const sentPrompt = bridge.calls[0]!.input;
      expect(sentPrompt).toContain('Round 1 — Strictly Read-Only');
      expect(sentPrompt).toContain('kb_search');
      expect(sentPrompt).toContain('`notes`');
      expect(sentPrompt).toContain('/custom-local-memory');
      expect(sentPrompt).toContain('Prefer concise bullet points.');
      expect(sentPrompt).toContain('focus on API contract');

      const refreshed = app.workSessions.getWorkSession(ws.id);
      expect(refreshed.cwd).not.toContain('deleted-worktree-dir');
    } finally {
      await app.close();
    }
  });
});
