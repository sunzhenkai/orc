import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentExecutionPort, ExecuteAgentRequest, ExecuteAgentResult } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  parseQuickActionSelectionSpec,
  resolveEffectiveQuickActions,
  resolveQuickActionToken,
} from '../src/app/session-handoff-service.js';
import {
  executeKbSlashCommand,
  formatDonePostCompletionHint,
  parsePostCompletionCommand,
} from '../src/cli/kb-wrap-commands.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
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

describe('Post-Completion Workflows ($wrap) & Done Shortcuts', () => {
  it('registers only $wrap and $kb as top-level commands (no redundant $memory/$better/$retro)', () => {
    expect(isKnownDollarCommand('wrap')).toBe(true);
    expect(isKnownDollarCommand('kb')).toBe(true);
    for (const removed of ['memory', 'better', 'retro']) {
      expect(isKnownDollarCommand(removed)).toBe(false);
    }
    expect(isReadOnlyOrcSlashCommand('$kb list')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$kb probe')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$kb search tls')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$kb add foo --kind local-markdown --dir .')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$wrap config')).toBe(true);
    expect(formatDonePostCompletionHint('S-9')).toBe(
      '可选收尾：$wrap S-9（统一收尾：知识总结 + Skill 优化 + orc 优化） | 子项：$wrap check / memory / skill / orc / better S-9',
    );
  });

  it('parses $wrap subcommands and local hook settings cleanly', () => {
    expect(parsePostCompletionCommand('')).toEqual({ kind: 'dispatch', action: 'unified' });
    expect(parsePostCompletionCommand('S-12 :: check docs')).toEqual({
      kind: 'dispatch',
      action: 'unified',
      sessionQuery: 'S-12',
      userNote: 'check docs',
    });
    expect(parsePostCompletionCommand('check S-12')).toEqual({
      kind: 'dispatch',
      action: 'wrap',
      sessionQuery: 'S-12',
    });
    expect(parsePostCompletionCommand('memory S-12')).toEqual({
      kind: 'dispatch',
      action: 'memory',
      sessionQuery: 'S-12',
    });
    expect(parsePostCompletionCommand('better S-12 focus on slow tests')).toEqual({
      kind: 'dispatch',
      action: 'better',
      sessionQuery: 'S-12',
      userNote: 'focus on slow tests',
    });
    expect(parsePostCompletionCommand('mb S-12 :: focus both')).toEqual({
      kind: 'dispatch',
      action: 'memory',
      actions: ['memory', 'better'],
      sessionQuery: 'S-12',
      userNote: 'focus both',
    });
    expect(parsePostCompletionCommand('memory+better S-12')).toEqual({
      kind: 'dispatch',
      action: 'memory',
      actions: ['memory', 'better'],
      sessionQuery: 'S-12',
    });
    expect(parsePostCompletionCommand('better, memory S-12 :: canonical order')).toEqual({
      kind: 'dispatch',
      action: 'memory',
      actions: ['memory', 'better'],
      sessionQuery: 'S-12',
      userNote: 'canonical order',
    });
    expect(parsePostCompletionCommand('all S-12')).toEqual({
      kind: 'dispatch',
      action: 'wrap',
      actions: ['wrap', 'memory', 'better'],
      sessionQuery: 'S-12',
    });
    expect(parsePostCompletionCommand('memory+memory S-12')).toEqual({
      kind: 'dispatch',
      action: 'memory',
      sessionQuery: 'S-12',
    });
    expect(parsePostCompletionCommand('quick off')).toEqual({
      kind: 'toggle_quick_actions',
      enabled: false,
    });
    expect(
      parsePostCompletionCommand('hook memory --skill my-local-memory --extra "Check local rules"'),
    ).toEqual({
      kind: 'set_hook',
      action: 'memory',
      skillName: 'my-local-memory',
      extraInstructions: 'Check local rules',
    });
  });

  it('provides $wrap subcommand, session, quick, and hook argument completions without exposing top-level $memory/$better', async () => {
    const provider = new OrcAutocompleteProvider({
      cwd: process.cwd(),
      promptTemplates: [],
      acpCommands: [],
      domainSlugs: ['personal'],
      sessionCodes: ['S-8', 'S-9'],
      workSessions: [
        { code: 'S-8', title: 'Draft feature', status: 'waiting' },
        { code: 'S-9', title: 'Ship feature X', status: 'done' },
      ],
      taskKeys: [],
      providerIds: [],
    });
    const signal = new AbortController().signal;

    // Top-level `$` commands exclude removed aliases
    const cmdNames = provider.getCommandNames();
    expect(cmdNames.has('wrap')).toBe(true);
    expect(cmdNames.has('kb')).toBe(true);
    expect(cmdNames.has('memory')).toBe(false);
    expect(cmdNames.has('better')).toBe(false);
    expect(cmdNames.has('retro')).toBe(false);

    // `$wrap ` lists canonical subcommands including unified, skill, orc, repo, and combined `mb`
    const subSuggestions = await provider.getSuggestions(['$wrap '], 0, 6, { signal });
    expect(subSuggestions?.items.map((i) => i.label)).toEqual([
      'unified',
      'check',
      'memory',
      'skill',
      'orc',
      'better',
      'mb',
      'config',
      'quick on',
      'quick off',
      'repo',
      'hook',
    ]);

    // `$wrap memory `, `$wrap mb `, and `$wrap memory+better ` suggest sessions with done prioritized first
    const memSessions = await provider.getSuggestions(['$wrap memory '], 0, 13, { signal });
    expect(memSessions?.items.map((i) => i.value)).toEqual(['memory S-9', 'memory S-8']);
    const mbSessions = await provider.getSuggestions(['$wrap mb '], 0, 9, { signal });
    expect(mbSessions?.items.map((i) => i.value)).toEqual(['memory+better S-9', 'memory+better S-8']);
    const comboSessions = await provider.getSuggestions(['$wrap memory+better '], 0, 20, { signal });
    expect(comboSessions?.items.map((i) => i.value)).toEqual([
      'memory+better S-9',
      'memory+better S-8',
    ]);

    // `$wrap quick ` suggests quick on/off
    const quickOpts = await provider.getSuggestions(['$wrap quick '], 0, 12, { signal });
    expect(quickOpts?.items.map((i) => i.value)).toEqual(['quick on', 'quick off']);

    // `$wrap hook ` suggests all 6 hook targets, and `$wrap hook memory ` suggests --skill / --extra
    const hookActions = await provider.getSuggestions(['$wrap hook '], 0, 11, { signal });
    expect(hookActions?.items.map((i) => i.label).sort()).toEqual([
      'hook better',
      'hook memory',
      'hook orc',
      'hook skill',
      'hook unified',
      'hook wrap',
    ]);
    const hookFlags = await provider.getSuggestions(['$wrap hook memory '], 0, 18, { signal });
    expect(hookFlags?.items.map((i) => i.label)).toEqual([
      '--skill <name>',
      '--skill none',
      '--extra "<text>"',
      '--extra none',
    ]);

    // `$wrap S-9` completes session directly for shorthand closeout check
    const directSession = await provider.getSuggestions(['$wrap S-9'], 0, 9, { signal });
    expect(directSession?.items.map((i) => i.value)).toEqual(['S-9']);
  });

  it('surfaces single unified wrap shortcut on done Inbox items and preserves multi-select & composer post-completion controls without colliding with vim k scroll', () => {
    const actions = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
    });
    expect(actions.map((a) => a.id)).toEqual(['ack', 'archive', 'open', 'wrap']);
    expect(resolveQuickActionToken(actions, 'w')?.kind).toBe('wrap');

    const legacyThreeTrackActions = [
      ...actions,
      { id: 'memory', label: '沉淀知识', kind: 'memory' as const },
      { id: 'better', label: '复盘提效', kind: 'better' as const },
    ];
    expect(resolveQuickActionToken(legacyThreeTrackActions, 's')?.kind).toBe('memory');
    expect(resolveQuickActionToken(legacyThreeTrackActions, 'k')?.kind).toBe('memory');
    expect(resolveQuickActionToken(legacyThreeTrackActions, 'b')?.kind).toBe('better');
    expect(resolveQuickActionToken(legacyThreeTrackActions, 'retro')?.kind).toBe('better');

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

    // `w` only selects unified wrap chip until Enter -> Enter is pressed (consistent with S-165 Enter-to-submit & S-213 two-stage confirm)
    overlay.handleInput('w');
    expect(overlay.getFocusedQuickAction()?.kind).toBe('wrap');
    expect(triggered).toHaveLength(0);
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('post_completion');
    expect(triggered).toHaveLength(0);
    overlay.handleInput('\r');

    expect(triggered).toEqual([
      { type: 'post_completion', handoffId: 'hof_done_1', sessionCode: 'S-9', action: 'unified' },
    ]);

    // Switch back to composer (Tab) and test `$wrap memory :: focus`, `$wrap mb`, `$wrap memory+better`, `$s`, `$b`, `$s,b`, and `$wrap config`
    triggered.length = 0;
    overlay.setFocusArea('composer');
    for (const cmd of [
      '$wrap memory :: focus on API',
      '$wrap mb :: focus both',
      '$wrap memory+better :: check hooks',
      '$s',
      '$b',
      '$s,b 聚焦接口契约',
      '$wrap config',
    ]) {
      overlay.handleInput(cmd);
      overlay.handleInput('\r');
      expect(overlay.getPendingSubmitConfirm()).toBeDefined();
      overlay.handleInput('\r');
    }
    expect(triggered).toEqual([
      {
        type: 'post_completion',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        action: 'memory',
        userNote: 'focus on API',
      },
      {
        type: 'post_completion',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        action: 'memory',
        actions: ['memory', 'better'],
        userNote: 'focus both',
      },
      {
        type: 'post_completion',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        action: 'memory',
        actions: ['memory', 'better'],
        userNote: 'check hooks',
      },
      {
        type: 'post_completion',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        action: 'memory',
      },
      {
        type: 'post_completion',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        action: 'better',
      },
      {
        type: 'post_completion',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        action: 'memory',
        actions: ['memory', 'better'],
        userNote: '聚焦接口契约',
      },
      {
        type: 'run_command',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        rawInput: '$wrap config',
      },
    ]);

    // Action Bar Space multi-select on unified `wrap` (`w`) -> Enter -> Enter submits unified post_completion
    triggered.length = 0;
    overlay.setFocusArea('actions', { initialActionIndex: 0 }); // `wrap` (`w`)
    overlay.handleInput(' '); // check `wrap`
    expect(overlay.getSelectedReplyIds()).toEqual(['wrap']);
    expect(triggered).toHaveLength(0);
    const renderedWithCheck = overlay.render(120).join('\n');
    expect(renderedWithCheck).toContain('☑ w:统一收尾');
    overlay.handleInput('\r');
    expect(overlay.getPendingSubmitConfirm()?.actionType).toBe('post_completion');
    expect(triggered).toHaveLength(0);
    overlay.handleInput('\r');
    expect(overlay.getSelectedReplyIds()).toEqual([]);
    expect(triggered).toEqual([
      {
        type: 'post_completion',
        handoffId: 'hof_done_1',
        sessionCode: 'S-9',
        action: 'unified',
      },
    ]);

    // Legacy persisted done handoffs with split memory/better buttons automatically converge to single unified wrap button
    expect(
      resolveEffectiveQuickActions({
        ...doneHandoff,
        quickActions: legacyThreeTrackActions,
      }).map((a) => a.id),
    ).toEqual(['ack', 'archive', 'open', 'wrap']);
  });

  it('parses $do multi-select post-completion specs (s,b / s+b / s b / memory+better / mb / w,s,b) and blocks invalid mixes', () => {
    const actions = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
    });

    for (const expr of ['s,b', 's+b', 's、b', 's b', 'b,s', 'memory+better', 'mb']) {
      const parsed = parseQuickActionSelectionSpec(actions, expr);
      expect(parsed.kind, expr).toBe('multi_post_completion');
      if (parsed.kind === 'multi_post_completion') {
        expect(parsed.actions).toEqual(['memory', 'better']);
        expect(parsed.extraNote).toBe('');
      }
    }

    const withNote = parseQuickActionSelectionSpec(actions, 's,b 重点看测试耗时');
    expect(withNote.kind).toBe('multi_post_completion');
    if (withNote.kind === 'multi_post_completion') {
      expect(withNote.actions).toEqual(['memory', 'better']);
      expect(withNote.extraNote).toBe('重点看测试耗时');
    }

    const allThree = parseQuickActionSelectionSpec(actions, 'w,s,b');
    expect(allThree.kind).toBe('multi_post_completion');
    if (allThree.kind === 'multi_post_completion') {
      expect(allThree.actions).toEqual(['wrap', 'memory', 'better']);
    }

    const mixSystem = parseQuickActionSelectionSpec(actions, 's,ack');
    expect(mixSystem.kind).toBe('error');

    const withReplies = buildQuickActionsForHandoff({
      workSessionStatus: 'done',
      outcome: 'done',
      contextualReplies: [{ id: '1', label: '继续', kind: 'reply', prompt: '继续' }],
    });
    const mixGroups = parseQuickActionSelectionSpec(withReplies, '1,s');
    expect(mixGroups.kind).toBe('error');
  });

  it('dispatches combined memory+better workflow in a single 2-round prompt with both local hooks and cross-track deduplication', async () => {
    const dir = await makeTempDir('orc-post-comp-combo-');
    const kbDir = path.join(dir, 'kb');
    await fs.mkdir(kbDir, { recursive: true });
    const bridge = new FakeBridge(async () => ({
      text: 'Combined Round 1 complete.\n- [1] (推荐) 沉淀并落地改进\n- [2] 仅沉淀知识',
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

      await executeKbSlashCommand(app, {
        domainSlug: 'personal',
        cwd: dir,
        rest: `add notes --kind local-markdown --dir ${JSON.stringify(kbDir)} --domain personal --visibility private`,
      });
      app.postCompletion.updateConfig({
        hook: {
          action: 'memory',
          skillName: 'local-memory-skill',
          extraInstructions: 'Memory extra rule.',
        },
      });
      app.postCompletion.updateConfig({
        hook: {
          action: 'better',
          skillName: 'local-better-skill',
          extraInstructions: 'Better extra rule.',
        },
      });

      const ws = app.workSessions.createWorkSession({
        title: 'Ship combined workflow',
        goal: 'Ship combined workflow',
        cwd: dir,
      });
      app.workSessions.completeWorkSession(ws.id, {
        verificationSummary: 'Verified',
        actor: 'user',
      });

      const dispatched = app.postCompletion.dispatch({
        sessionRef: ws.code,
        actions: ['better', 'memory'],
        domainSlug: 'personal',
        userNote: 'focus on latency',
      });
      await dispatched.handle.promise;

      expect(dispatched.actions).toEqual(['memory', 'better']);
      expect(dispatched.displayInput).toBe(`$wrap memory+better ${ws.code}: focus on latency`);
      expect(bridge.calls).toHaveLength(1);
      const sentPrompt = bridge.calls[0]!.input;
      expect(sentPrompt).toContain('$wrap memory+better');
      expect(sentPrompt).toContain('Combined Post-Completion Workflow');
      expect(sentPrompt).toContain('Knowledge & Asset Distillation');
      expect(sentPrompt).toContain('Compound Friction Retro & Process Improvement');
      expect(sentPrompt).toContain('Cross-Track Deduplication');
      expect(sentPrompt).toContain('/local-memory-skill');
      expect(sentPrompt).toContain('Memory extra rule.');
      expect(sentPrompt).toContain('/local-better-skill');
      expect(sentPrompt).toContain('Better extra rule.');
      expect(sentPrompt).toContain('focus on latency');
    } finally {
      await app.close();
    }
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
        rest: `add notes --kind local-markdown --dir ${JSON.stringify(kbDir)} --global --visibility private`,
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
