import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessMessage } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { storedMessagesToHistory } from '../src/app/chat-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  resolveHistoryCompactEnabled,
  resolveTieredToolsEnabled,
} from '../src/domain/efficiency-flags.js';
import {
  compactHistoryMessages,
  compactHistoryWithStats,
  DEFAULT_HISTORY_COMPACT_MAX_TOOL_RESULT_CHARS,
  formatCompactedAssistantMarker,
  formatPrunedToolOutputMarker,
  isErrorOrDenialToolContent,
  isProtectedOlderAssistantContent,
} from '../src/domain/history-compactor.js';
import {
  AgentPluginRegistry,
  WORK_SESSION_DEFERRED_TOOLS,
} from '../src/plugins/registry.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openServers: OrcIpcServer[] = [];

function makeTempDir(prefix = 'orc-s188-p4-d5d6-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedNativeProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'mock-provider',
    name: 'Mock Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://mock.local/v1',
    apiKey: 'mock-key',
    models: ['mock-model'],
    defaultModel: 'mock-model',
    enabled: true,
  });
  app.agents.useProvider('mock-provider');
  app.agents.setDefaultHarnessKind('native');
}

function serializeToolSchemas(tools: readonly RegisteredPluginTool[]): string {
  return JSON.stringify(
    tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  );
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-188 Phase 4 Batch 2 (D5 tiered tool exposure & D6 multi-turn history compaction)', () => {
  it('resolves ORC_EXP_TIERED_TOOLS and ORC_EXP_HISTORY_COMPACT with default ON and explicit 0/false/off rollback', () => {
    expect(resolveTieredToolsEnabled({ env: {} })).toBe(true);
    expect(resolveTieredToolsEnabled({ env: { ORC_EXP_TIERED_TOOLS: '1' } })).toBe(true);
    expect(resolveTieredToolsEnabled({ env: { ORC_EXP_TIERED_TOOLS: '0' } })).toBe(false);
    expect(resolveTieredToolsEnabled({ env: { ORC_EXP_TIERED_TOOLS: 'false' } })).toBe(false);
    expect(resolveTieredToolsEnabled({ env: { ORC_EXP_TIERED_TOOLS: 'off' } })).toBe(false);
    expect(resolveTieredToolsEnabled({ env: { ORC_EXP_TIERED_TOOLS: '0' }, override: true })).toBe(
      true,
    );

    expect(resolveHistoryCompactEnabled({ env: {} })).toBe(true);
    expect(resolveHistoryCompactEnabled({ env: { ORC_EXP_HISTORY_COMPACT: '1' } })).toBe(true);
    expect(resolveHistoryCompactEnabled({ env: { ORC_EXP_HISTORY_COMPACT: '0' } })).toBe(false);
    expect(resolveHistoryCompactEnabled({ env: { ORC_EXP_HISTORY_COMPACT: 'false' } })).toBe(false);
    expect(resolveHistoryCompactEnabled({ env: { ORC_EXP_HISTORY_COMPACT: 'no' } })).toBe(false);
    expect(
      resolveHistoryCompactEnabled({ env: { ORC_EXP_HISTORY_COMPACT: '0' }, override: true }),
    ).toBe(true);
  });

  it('D5: reduces work_session wire tool schema bytes by >=25% on top of D2 while preserving all core tools, direct callability, and ORC_EXP_TIERED_TOOLS=0 rollback', async () => {
    const dir = makeTempDir();
    const capturedOn: ExecuteAgentRequest[] = [];
    const capturedOff: ExecuteAgentRequest[] = [];

    const appOn = createOrcApp({
      orcHome: makeTempDir(),
      dbPath: ':memory:',
      bridge: new FakeBridge(async (req) => {
        capturedOn.push(req);
        return { text: 'ok' };
      }),
      env: {
        ORC_EXP_TOOL_SCHEMA_SLIM: '1',
        ORC_EXP_TIERED_TOOLS: '1',
      },
    });
    const appOff = createOrcApp({
      orcHome: makeTempDir(),
      dbPath: ':memory:',
      bridge: new FakeBridge(async (req) => {
        capturedOff.push(req);
        return { text: 'ok' };
      }),
      env: {
        ORC_EXP_TOOL_SCHEMA_SLIM: '1',
        ORC_EXP_TIERED_TOOLS: '0',
      },
    });
    openApps.push(appOn, appOff);
    seedNativeProvider(appOn);
    seedNativeProvider(appOff);

    const domainOn = appOn.domains.getActive();
    const domainOff = appOff.domains.getActive();
    const wsOn = appOn.workSessions.createWorkSession({
      title: 'D5 Tiered On',
      goal: 'Verify tiered wire schema exposure',
      cwd: dir,
      style: 'sage',
      preset: 'fix',
    });
    const wsOff = appOff.workSessions.createWorkSession({
      title: 'D5 Tiered Off',
      goal: 'Verify rollback full wire schema exposure',
      cwd: dir,
      style: 'sage',
      preset: 'fix',
    });

    const ctxOn: AgentPluginContext = {
      mode: 'work_session',
      domainId: domainOn.id,
      domainSlug: domainOn.slug,
      sessionId: wsOn.transcriptSessionId,
      workSessionId: wsOn.id,
      sessionCode: wsOn.code,
      cwd: dir,
      permissionMode: 'auto',
    };
    const ctxOff: AgentPluginContext = {
      mode: 'work_session',
      domainId: domainOff.id,
      domainSlug: domainOff.slug,
      sessionId: wsOff.transcriptSessionId,
      workSessionId: wsOff.id,
      sessionCode: wsOff.code,
      cwd: dir,
      permissionMode: 'auto',
    };

    const bundleOn = appOn.plugins.resolve(ctxOn);
    const bundleOff = appOff.plugins.resolve(ctxOff);

    const d2FullBytes = Buffer.byteLength(serializeToolSchemas(bundleOff.wireTools), 'utf8');
    const d5WireBytes = Buffer.byteLength(serializeToolSchemas(bundleOn.wireTools), 'utf8');
    const additionalDrop = 1 - d5WireBytes / d2FullBytes;

    // Target: >=25% additional reduction on top of D2 slimmed schemas
    expect(additionalDrop).toBeGreaterThanOrEqual(0.25);
    expect(bundleOn.deferredTools.length).toBeGreaterThanOrEqual(12);

    // Every deferred administrative/diagnostic tool is omitted from routine work_session wireTools
    const wireNamesOn = new Set(bundleOn.wireTools.map((t) => t.name));
    const callableNamesOn = new Set(bundleOn.tools.map((t) => t.name));
    const expectedDeferred = [
      'orc_github_issue',
      'orc_list_issues',
      'orc_record_issue',
      'orc_init_workspace',
      'orc_update_config',
      'orch_get_review_prefs',
      'session_list_wrapups',
      'session_pause',
      'session_resume',
      'session_cancel',
    ];
    for (const name of expectedDeferred) {
      expect(WORK_SESSION_DEFERRED_TOOLS.has(name)).toBe(true);
      expect(wireNamesOn.has(name), `${name} should be omitted from wireTools`).toBe(false);
      // Direct callability & permission metadata remain intact!
      expect(callableNamesOn.has(name), `${name} must remain directly callable in bundle.tools`).toBe(
        true,
      );
      expect(bundleOn.toolTierByName.has(name)).toBe(true);
      expect(bundleOn.toolMetaByName.get(name)?.exposureTier).toBe('deferred');
    }

    // Prompt/tool consistency under D5: work_session prompt does NOT advertise hidden orc_* or orch_get_review_prefs
    // while ORC_EXP_TIERED_TOOLS=0 restores full legacy prompt & tools
    const promptOn = bundleOn.systemPrompt ?? '';
    const promptOff = bundleOff.systemPrompt ?? '';
    expect(promptOn).not.toContain('orc_update_config');
    expect(promptOn).not.toContain('orc_github_issue');
    expect(promptOn).not.toContain('orc_init_workspace');
    expect(promptOn).not.toContain('orch_get_review_prefs');
    expect(promptOn).toContain('orch_run_review');
    expect(promptOn).toContain('global harness/provider/preset/role bindings are blocked in WorkSessions');
    expect(promptOff).toContain('orc_update_config');
    expect(promptOff).toContain('orch_get_review_prefs');

    // ALL core orchestration, execution, council/delegation recovery, verification, symbol-reading, and delivery tools remain intact in wireTools
    const requiredCoreTools = [
      'task_list',
      'task_set_tree',
      'task_upsert',
      'task_insert',
      'task_split',
      'task_replan',
      'task_skip',
      'task_remove',
      'task_complete',
      'task_adopt_proposal',
      'task_message',
      'task_dispatch',
      'task_wait',
      'task_retry',
      'task_get_output',
      'session_list',
      'session_get',
      'session_update_policy',
      'session_advance_step',
      'session_transition',
      'session_save_checkpoint',
      'session_save_plan',
      'session_approve_plan',
      'session_prepare_worktree',
      'session_cleanup_worktree',
      'session_record_wrapup',
      'session_complete',
      'orch_consult_role',
      'orch_delegate_role',
      'orch_run_council',
      'orch_list_delegations',
      'orch_run_review',
      'code_outline',
      'read_symbol',
    ];
    for (const name of requiredCoreTools) {
      expect(wireNamesOn.has(name), `core tool ${name} must stay in wireTools`).toBe(true);
      expect(bundleOn.toolMetaByName.get(name)?.exposureTier).toBe('core');
    }

    // ChatService passes wireTools as extraTools to the harness, and rollback restores full list
    await appOn.chat.sendMessage({
      sessionId: wsOn.transcriptSessionId,
      workSessionId: wsOn.id,
      sessionCode: wsOn.code,
      agentMode: 'work_session',
      input: 'Run routine inspection.',
    });
    await appOff.chat.sendMessage({
      sessionId: wsOff.transcriptSessionId,
      workSessionId: wsOff.id,
      sessionCode: wsOff.code,
      agentMode: 'work_session',
      input: 'Run rollback inspection.',
    });

    const sentOnNames = new Set((capturedOn[0]?.extraTools ?? []).map((t) => t.name));
    const sentOffNames = new Set((capturedOff[0]?.extraTools ?? []).map((t) => t.name));
    expect(sentOnNames.has('orc_update_config')).toBe(false);
    expect(sentOnNames.has('orch_run_council')).toBe(true);
    expect(sentOnNames.has('orch_list_delegations')).toBe(true);
    expect(sentOnNames.has('task_dispatch')).toBe(true);
    expect(sentOnNames.has('session_complete')).toBe(true);
    expect(sentOffNames.has('orc_update_config')).toBe(true);
    expect(sentOffNames.has('orch_get_review_prefs')).toBe(true);
    expect(bundleOff.deferredTools).toHaveLength(0);
    expect(bundleOff.wireTools.length).toBe(bundleOff.tools.length);

    // Direct callability of a deferred tool works both directly and via IPC (/tools omits it, /tools/call executes it)
    const directUpdate = bundleOn.toolMetaByName.get('orc_update_config')!;
    const directRes = await directUpdate.execute(
      { preferences: { outputMode: 'minimal' } },
      { runId: 'r_direct', sessionId: wsOn.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(directRes.isError).toBe(false);
    expect(appOn.getEffectiveUiPreferences().outputMode).toBe('minimal');

    const ipc = new OrcIpcServer({
      registry: appOn.plugins,
      getContext: () => ctxOn,
    });
    openServers.push(ipc);
    const url = await ipc.start();
    const { token } = JSON.parse(fs.readFileSync(ipc.configPath!, 'utf8')) as { token: string };
    const listResp = await fetch(`${url}/tools`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const listJson = (await listResp.json()) as { ok: boolean; tools: { name: string }[] };
    expect(listJson.ok).toBe(true);
    expect(listJson.tools.some((t) => t.name === 'orc_update_config')).toBe(false);
    expect(listJson.tools.some((t) => t.name === 'session_complete')).toBe(true);

    const callResp = await fetch(`${url}/tools/call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'orch_get_review_prefs',
        arguments: {},
      }),
    });
    const callJson = (await callResp.json()) as { ok: boolean; result: { isError: boolean; content: string } };
    expect(callJson.ok).toBe(true);
    expect(callJson.result.isError).toBe(false);

    // Main mode keeps full tool exposure; task_worker omits any deferred tools
    const mainBundle = appOn.plugins.resolve({ ...ctxOn, mode: 'main' });
    expect(mainBundle.wireTools.length).toBe(mainBundle.tools.length);
    expect(mainBundle.wireTools.some((t) => t.name === 'orc_update_config')).toBe(true);

    const customReg = new AgentPluginRegistry({
      env: { ORC_EXP_TOOL_SCHEMA_SLIM: '1', ORC_EXP_TIERED_TOOLS: '1' },
    });
    customReg.register({
      id: 'worker-tier-test',
      name: 'Worker Tier Test',
      description: 'Tests deferred filtering in task_worker',
      modes: ['task_worker'],
      createTools: () => [
        {
          pluginId: 'worker-tier-test',
          tier: 'readonly',
          name: 'task_list',
          description: 'Core worker tool',
          parameters: { type: 'object', properties: {} },
          execute: () => ({ content: 'ok', isError: false }),
        },
        {
          pluginId: 'worker-tier-test',
          tier: 'readonly',
          exposureTier: 'deferred',
          name: 'diag_dump_stats',
          description: 'Rare diagnostic tool',
          parameters: { type: 'object', properties: {} },
          execute: () => ({ content: 'stats', isError: false }),
        },
      ],
    });
    const workerBundle = customReg.resolve({ ...ctxOn, mode: 'task_worker' });
    expect(workerBundle.wireTools.map((t) => t.name)).toEqual(['task_list']);
    expect(workerBundle.tools.map((t) => t.name)).toEqual(['task_list', 'diag_dump_stats']);
  });

  it('D6: prunes oversized older tool outputs deterministically while preserving recent 2 turns, user messages, errors/denials, SQLite transcripts, and rollback', async () => {
    const bulkyPayloadA = `{"files": [${Array.from({ length: 80 }, (_, i) => `"src/module-${i}.ts"`).join(', ')}]}`;
    const bulkyPayloadB = `LINE_001_HEADER\n${'stdout log detail entry for build step\n'.repeat(60)}LINE_END`;
    const bulkyErrorPayload = `Error: ECONNREFUSED 127.0.0.1:6379\n${'at Socket.connect (node:net:1234:16)\n'.repeat(50)}`;
    const bulkyDenialPayload = `User denied dangerous tool 'run_command' (dangerGuard): ${'audit context '.repeat(120)}`;
    const smallPayload = 'Short tool output under 1200 chars.';
    const recentBulkyPayload = `RECENT_TURN_BULKY_OUTPUT: ${'fresh file contents '.repeat(120)}`;
    const bulkyOldThinking = `Old chain-of-thought reasoning trace. ${'step detail '.repeat(140)}`;
    const recentThinking = `Recent chain-of-thought reasoning trace. ${'fresh reasoning '.repeat(140)}`;

    expect(bulkyPayloadA.length).toBeGreaterThan(DEFAULT_HISTORY_COMPACT_MAX_TOOL_RESULT_CHARS);
    expect(bulkyPayloadB.length).toBeGreaterThan(DEFAULT_HISTORY_COMPACT_MAX_TOOL_RESULT_CHARS);
    expect(isErrorOrDenialToolContent(bulkyErrorPayload)).toBe(true);
    expect(isErrorOrDenialToolContent(bulkyDenialPayload)).toBe(true);
    expect(isErrorOrDenialToolContent(bulkyPayloadA)).toBe(false);

    const history: HarnessMessage[] = [
      // Turn 1 (older -> eligible for pruning)
      { role: 'user', content: 'Turn 1 user prompt with important constraints. '.repeat(40) },
      { role: 'assistant', content: 'Turn 1 assistant reply.', thinking: bulkyOldThinking },
      { role: 'tool', toolCallId: 'tc1', toolName: 'list_dir', content: bulkyPayloadA },
      { role: 'tool', toolCallId: 'tc2', toolName: 'read_file', content: smallPayload },
      // Turn 2 (older -> eligible for pruning, except error & permission denial!)
      { role: 'user', content: 'Turn 2 user prompt.' },
      { role: 'tool', toolCallId: 'tc3', toolName: 'run_command', content: bulkyPayloadB },
      {
        role: 'tool',
        toolCallId: 'tc4',
        toolName: 'run_command',
        content: bulkyErrorPayload,
        isError: true,
      },
      {
        role: 'tool',
        toolCallId: 'tc5',
        toolName: 'run_command',
        content: bulkyDenialPayload,
      },
      { role: 'assistant', content: 'Turn 2 assistant summary.' },
      // Turn 3 (recent #2 -> MUST stay 100% verbatim)
      { role: 'user', content: 'Turn 3 user prompt.' },
      { role: 'tool', toolCallId: 'tc6', toolName: 'read_file', content: recentBulkyPayload },
      { role: 'assistant', content: 'Turn 3 assistant reply.', thinking: recentThinking },
      // Turn 4 (recent #1 -> MUST stay 100% verbatim)
      { role: 'user', content: 'Turn 4 user prompt.' },
      { role: 'tool', toolCallId: 'tc7', toolName: 'code_outline', content: recentBulkyPayload },
      { role: 'assistant', content: 'Turn 4 assistant reply.' },
    ];

    const stats = compactHistoryWithStats(history, { enabled: true });
    const statsRepeat = compactHistoryWithStats(history, { enabled: true });

    // Deterministic output for KV prefix cache stability
    expect(stats.messages).toEqual(statsRepeat.messages);
    expect(stats.prunedToolCount).toBe(2);
    expect(stats.prunedThinkingCount).toBe(1);
    expect(stats.savedBytes).toBeGreaterThan(3000);

    // Turn 1 user message preserved verbatim even if >1200 chars; old thinking dropped; bulky tool pruned; small tool intact
    expect(stats.messages[0]).toEqual(history[0]);
    expect((stats.messages[1] as { thinking?: string }).thinking).toBeUndefined();
    expect(stats.messages[2]!.content).toBe(formatPrunedToolOutputMarker('list_dir', bulkyPayloadA));
    expect(stats.messages[2]!.content).toMatch(
      /^\[pruned tool output: list_dir, \d+B, head: \{"files": /u,
    );
    expect(stats.messages[3]!.content).toBe(smallPayload);

    // Turn 2 bulky normal output pruned; error & permission-denial preserved 100% verbatim
    expect(stats.messages[5]!.content).toBe(
      formatPrunedToolOutputMarker('run_command', bulkyPayloadB),
    );
    expect(stats.messages[6]!.content).toBe(bulkyErrorPayload);
    expect(stats.messages[7]!.content).toBe(bulkyDenialPayload);

    // Recent 2 turns (Turns 3 & 4) preserved 100% verbatim (including bulky tool outputs & thinking)
    expect(stats.messages.slice(9)).toEqual(history.slice(9));

    // Disabled (ORC_EXP_HISTORY_COMPACT=0) returns messages untouched
    expect(compactHistoryMessages(history, { enabled: false })).toEqual(history);

    // End-to-end ChatService integration:
    // (a) wire-valid paired assistant.toolCalls + tool results compact cleanly while orphan tool rows are NEVER emitted
    // (b) real multi-turn user+assistant transcripts compact oversized older non-protected assistant replies while preserving protected plan/option/approval replies
    // (c) persisted SQLite transcript stays untouched & ORC_EXP_HISTORY_COMPACT=0 restores exact baseline storedMessagesToHistory
    const bulkyAssistantReply = `Detailed exploratory notes across modules: ${'inspected handler entry points and export signatures. '.repeat(35)}`;
    const protectedPlanAssistantReply = `## 问题分析\n${'Root cause details across token store. '.repeat(40)}\n- [1] (推荐) 保持兼容并补单测\n- [2] 仅做只读审计`;
    expect(bulkyAssistantReply.length).toBeGreaterThan(DEFAULT_HISTORY_COMPACT_MAX_TOOL_RESULT_CHARS);
    expect(isProtectedOlderAssistantContent(bulkyAssistantReply)).toBe(false);
    expect(isProtectedOlderAssistantContent(protectedPlanAssistantReply)).toBe(true);

    // Direct storedMessagesToHistory wire-pairing & orphan-drop guard
    const rawStored = [
      { id: 'm1', sessionId: 's', role: 'user' as const, content: 'Hi', createdAt: '2026-01-01T00:00:00Z' },
      // Orphan tool message without preceding assistant.toolCalls -> MUST be dropped!
      {
        id: 'm_orphan',
        sessionId: 's',
        role: 'tool' as const,
        content: 'orphan output',
        toolCalls: [{ toolCallId: 'orphan_id', toolName: 'read_file' }],
        createdAt: '2026-01-01T00:00:01Z',
      },
      // Assistant with 1 matched toolCall + 1 unmatched toolCall
      {
        id: 'm2',
        sessionId: 's',
        role: 'assistant' as const,
        content: 'Inspecting files',
        toolCalls: [
          { id: 'call_ok', name: 'read_file', arguments: { path: 'a.ts' } },
          { id: 'call_missing_result', name: 'list_dir', arguments: {} },
        ],
        createdAt: '2026-01-01T00:00:02Z',
      },
      {
        id: 'm3',
        sessionId: 's',
        role: 'tool' as const,
        content: 'file a contents',
        toolCalls: [{ toolCallId: 'call_ok', toolName: 'read_file', isError: false }],
        createdAt: '2026-01-01T00:00:03Z',
      },
      {
        id: 'm4',
        sessionId: 's',
        role: 'tool' as const,
        content: 'stray unmatched tool result',
        toolCalls: [{ toolCallId: 'unknown_call', toolName: 'read_file', isError: false }],
        createdAt: '2026-01-01T00:00:04Z',
      },
    ];
    const baselineHistory = storedMessagesToHistory(rawStored, { includeToolMessages: false });
    expect(baselineHistory.some((m) => m.role === 'tool')).toBe(false);
    expect(baselineHistory).toEqual([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Inspecting files' },
    ]);

    const wirePairedHistory = storedMessagesToHistory(rawStored, { includeToolMessages: true });
    expect(wirePairedHistory).toHaveLength(3);
    expect(wirePairedHistory[0]).toEqual({ role: 'user', content: 'Hi' });
    expect(wirePairedHistory[1]).toEqual({
      role: 'assistant',
      content: 'Inspecting files',
      toolCalls: [{ id: 'call_ok', name: 'read_file', arguments: { path: 'a.ts' } }],
    });
    expect(wirePairedHistory[2]).toEqual({
      role: 'tool',
      toolCallId: 'call_ok',
      toolName: 'read_file',
      content: 'file a contents',
      isError: false,
    });

    const runIntegration = async (compactEnv: '0' | '1') => {
      const capturedHistories: (readonly HarnessMessage[])[] = [];
      const app = createOrcApp({
        orcHome: makeTempDir(),
        dbPath: ':memory:',
        bridge: new FakeBridge(async (req) => {
          capturedHistories.push(req.history ?? []);
          return { text: 'acknowledged' };
        }),
        env: { ORC_EXP_HISTORY_COMPACT: compactEnv },
      });
      openApps.push(app);
      seedNativeProvider(app);

      const ws = app.workSessions.createWorkSession({
        title: `D6 Integration compact=${compactEnv}`,
        goal: 'Verify history compaction in ChatService',
        cwd: makeTempDir(),
      });
      const sid = ws.transcriptSessionId;

      // Turn 1 (older): paired assistant.toolCalls + bulky tool output + error tool output + bulky plain assistant reply
      app.store.appendMessage({ sessionId: sid, role: 'user', content: 'Turn 1 request' });
      app.store.appendMessage({
        sessionId: sid,
        role: 'assistant',
        content: bulkyAssistantReply,
        thinking: bulkyOldThinking,
        toolCalls: [
          { id: 'old_tc_1', name: 'read_file', arguments: { path: 'a.ts' } },
          { id: 'old_tc_err', name: 'run_command', arguments: { cmd: 'npm test' } },
        ],
      });
      app.store.appendMessage({
        sessionId: sid,
        role: 'tool',
        content: bulkyPayloadA,
        toolCalls: [{ toolCallId: 'old_tc_1', toolName: 'read_file', isError: false }],
      });
      app.store.appendMessage({
        sessionId: sid,
        role: 'tool',
        content: bulkyErrorPayload,
        toolCalls: [{ toolCallId: 'old_tc_err', toolName: 'run_command', isError: true }],
      });

      // Turn 2 (older): real user+assistant transcript with protected plan/option reply -> MUST stay verbatim!
      app.store.appendMessage({ sessionId: sid, role: 'user', content: 'Turn 2 request' });
      app.store.appendMessage({
        sessionId: sid,
        role: 'assistant',
        content: protectedPlanAssistantReply,
      });

      // Turn 3 (recent #2): real user+assistant bulky reply -> MUST stay verbatim!
      app.store.appendMessage({ sessionId: sid, role: 'user', content: 'Turn 3 request' });
      app.store.appendMessage({
        sessionId: sid,
        role: 'assistant',
        content: recentBulkyPayload,
        thinking: recentThinking,
      });

      // Turn 4 (recent #1): real user+assistant bulky reply -> MUST stay verbatim!
      app.store.appendMessage({ sessionId: sid, role: 'user', content: 'Turn 4 request' });
      app.store.appendMessage({
        sessionId: sid,
        role: 'assistant',
        content: recentBulkyPayload,
      });

      await app.chat.sendMessage({
        sessionId: sid,
        workSessionId: ws.id,
        sessionCode: ws.code,
        agentMode: 'work_session',
        input: 'Turn 5 request',
      });

      const persisted = app.store.listMessages(sid);
      return { llmHistory: capturedHistories[0]!, persisted };
    };

    const compactedRun = await runIntegration('1');
    const rollbackRun = await runIntegration('0');

    // Compacted run: Turn 1 assistant content compacted & thinking dropped while keeping paired toolCalls intact!
    const t1Assistant = compactedRun.llmHistory[1] as Extract<HarnessMessage, { role: 'assistant' }>;
    expect(t1Assistant.role).toBe('assistant');
    expect(t1Assistant.content).toBe(formatCompactedAssistantMarker(bulkyAssistantReply));
    expect(t1Assistant.thinking).toBeUndefined();
    expect(t1Assistant.toolCalls?.map((c) => c.id)).toEqual(['old_tc_1', 'old_tc_err']);
    // Turn 1 paired tool results: non-error pruned, error preserved verbatim
    expect(compactedRun.llmHistory[2]!.role).toBe('tool');
    expect(compactedRun.llmHistory[2]!.content).toMatch(/^\[pruned tool output: read_file, \d+B, head:/u);
    expect(compactedRun.llmHistory[3]!.role).toBe('tool');
    expect(compactedRun.llmHistory[3]!.content).toBe(bulkyErrorPayload);
    // Turn 2 protected plan/option assistant reply preserved verbatim even though >1200 chars & older than 2 turns!
    expect(compactedRun.llmHistory[5]!.content).toBe(protectedPlanAssistantReply);
    // Recent 2 turns (Turns 3 & 4) preserved verbatim (content + thinking)
    expect(compactedRun.llmHistory[7]!.content).toBe(recentBulkyPayload);
    expect((compactedRun.llmHistory[7] as { thinking?: string }).thinking).toBe(recentThinking);
    expect(compactedRun.llmHistory[9]!.content).toBe(recentBulkyPayload);

    // Persisted SQLite transcript is NEVER mutated!
    expect(compactedRun.persisted[1]!.content).toBe(bulkyAssistantReply);
    expect(compactedRun.persisted[1]!.thinking).toBe(bulkyOldThinking);
    expect(compactedRun.persisted[2]!.content).toBe(bulkyPayloadA);

    // Rollback ORC_EXP_HISTORY_COMPACT=0 restores exact pre-D6 baseline (no tool messages emitted, full unpruned assistant content + thinking)
    expect(rollbackRun.llmHistory.some((m) => m.role === 'tool')).toBe(false);
    expect(rollbackRun.llmHistory[1]!.content).toBe(bulkyAssistantReply);
    expect((rollbackRun.llmHistory[1] as { thinking?: string }).thinking).toBe(bulkyOldThinking);
  });
});
