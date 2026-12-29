import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { PermissionRequest } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import {
  createIpcGreyZoneDangerAssessor,
} from '../src/adapters/ipc/ipc-scope-policy.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { summarizeRunEventPayload } from '../src/app/issue-log-service.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  buildRedactedPermissionRequestedPayload,
  MAX_PERMISSION_INPUT_KEYS,
  MAX_PERMISSION_OPTION_KINDS,
  MAX_SESSION_APPROVAL_ENTRIES,
  redactPermissionSummary,
  SessionApprovalStore,
} from '../src/domain/permission-policy.js';
import { AgentPluginRegistry } from '../src/plugins/registry.js';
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
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function seedProvider(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.setDefaultHarnessKind('native');
}

async function callIpcTool(
  ipc: OrcIpcServer,
  name: string,
  args: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; body: { ok: boolean; result: { content: string; isError?: boolean } } }> {
  const res = await fetch(`${ipc.url}/tools/call`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ipc.token}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ name, arguments: args }),
  });
  const body = (await res.json()) as {
    ok: boolean;
    result: { content: string; isError?: boolean };
  };
  return { status: res.status, body };
}

describe('S-130 Permission Policy Engine, Shared Approval Cache, IPC Grey-Zone Audit & Redacted Persistence', () => {
  it('enforces SessionApprovalStore scoping, clear semantics, FIFO capacity bound, and danger-never-cached invariant', () => {
    const store = new SessionApprovalStore(3);
    const scopeA = { workSessionId: 'ws_A', sessionId: 'sess_A' };
    const scopeB = { workSessionId: 'ws_B', sessionId: 'sess_B' };
    const mainScope = { sessionId: 'sess_main' };

    // 1. Danger kinds are NEVER stored even if grant() is called directly
    store.grant(scopeA, 'danger:fs_destructive');
    store.grant(scopeA, 'danger:privilege_escalation');
    expect(store.size).toBe(0);
    expect(store.has(scopeA, 'danger:fs_destructive')).toBe(false);

    // 2. Session isolation across work sessions, main, and global
    store.grant(scopeA, 'orc_control');
    expect(store.has(scopeA, 'orc_control')).toBe(true);
    expect(store.has(scopeB, 'orc_control')).toBe(false);
    expect(store.has(mainScope, 'orc_control')).toBe(false);
    expect(store.has(undefined, 'orc_control')).toBe(false);

    // 3. FIFO capacity cap evicts oldest entry
    store.grant(scopeA, 'edit');
    store.grant(scopeB, 'execute');
    expect(store.size).toBe(3);
    store.grant(mainScope, 'execute'); // exceeds maxEntries=3 -> evicts ws_A:orc_control
    expect(store.size).toBe(3);
    expect(store.has(scopeA, 'orc_control')).toBe(false);
    expect(store.has(scopeA, 'edit')).toBe(true);
    expect(store.has(scopeB, 'execute')).toBe(true);
    expect(store.has(mainScope, 'execute')).toBe(true);

    // 4. Clearing by sessionId also matches entries keyed by workSessionId without disturbing ws_B
    store.clear('sess_A');
    expect(store.has(scopeA, 'edit')).toBe(false);
    expect(store.has(scopeB, 'execute')).toBe(true);
    expect(store.has(mainScope, 'execute')).toBe(true);

    // 5. Clearing without arg wipes all entries
    store.clear();
    expect(store.size).toBe(0);

    // 6. Default capacity constant is 1024
    const defaultStore = new SessionApprovalStore();
    for (let i = 0; i < MAX_SESSION_APPROVAL_ENTRIES + 25; i += 1) {
      defaultStore.grant({ sessionId: `s_${i}` }, 'execute');
    }
    expect(defaultStore.size).toBe(MAX_SESSION_APPROVAL_ENTRIES);
    expect(defaultStore.has({ sessionId: 's_0' }, 'execute')).toBe(false);
    expect(defaultStore.has({ sessionId: `s_${MAX_SESSION_APPROVAL_ENTRIES + 24}` }, 'execute')).toBe(true);
  });

  it('keeps bridge.ts and OrcIpcServer in strict parity, shares ask allow_kind across turns and channels, isolates sessions, and never caches dangerGuard', async () => {
    const sharedStore = new SessionApprovalStore();
    const registry = new AgentPluginRegistry();
    registry.register({
      id: 'test-perm-plugin',
      name: 'Test Perm Plugin',
      description: 'Test plugin for S-130 permission policy parity',
      modes: ['main', 'work_session', 'task_worker'],
      createTools: () => [
        {
          pluginId: 'test-perm-plugin',
          name: 'test_mutate',
          description: 'Mutating test tool',
          parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
          tier: 'side_effect',
          execute: async () => ({ content: 'mutated' }),
        },
        {
          pluginId: 'test-perm-plugin',
          name: 'orc_update_config',
          description: 'Main-allowed control tool',
          parameters: { type: 'object', properties: {} },
          tier: 'side_effect',
          execute: async () => ({ content: 'config updated' }),
        },
        {
          pluginId: 'test-perm-plugin',
          name: 'test_readonly',
          description: 'Readonly test tool',
          parameters: { type: 'object', properties: {} },
          tier: 'readonly',
          execute: async () => ({ content: 'read ok' }),
        },
      ],
    });

    const ipcAsks: Array<{ toolName: string; kind: string }> = [];
    let currentMode: 'readonly' | 'ask' | 'auto' = 'ask';
    let currentAgentMode: 'main' | 'work_session' = 'work_session';
    let workspaceReadOnly = false;

    const ipc = new OrcIpcServer({
      registry,
      approvalStore: sharedStore,
      getContext: (scope) => ({
        mode: currentAgentMode,
        domainId: 'dom_1',
        domainSlug: 'personal',
        sessionId: scope?.sessionId ?? 'sess_A',
        ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
        cwd: process.cwd(),
        permissionMode: currentMode,
      }),
      isWorkspaceReadOnly: () => workspaceReadOnly,
      onAskPermission: () => async (req, kind) => {
        ipcAsks.push({ toolName: req.toolName, kind });
        return 'allow_kind';
      },
    });
    await ipc.start();

    try {
      const sig = new AbortController().signal;
      const tierResolver = (name: string) =>
        name === 'test_mutate' || name === 'orc_update_config'
          ? ('side_effect' as const)
          : name === 'test_readonly'
            ? ('readonly' as const)
            : undefined;

      // 1. IPC grants allow_kind ('orc_control') in ws_A -> bridge in ws_A reuses it WITHOUT prompting!
      const ipcFirst = await callIpcTool(
        ipc,
        'test_mutate',
        {},
        { 'x-orc-work-session-id': 'ws_A', 'x-orc-session-id': 'sess_A' },
      );
      expect(ipcFirst.body.result.isError).toBeUndefined();
      expect(ipcAsks).toEqual([{ toolName: 'test_mutate', kind: 'orc_control' }]);

      const bridgeAsks: Array<{ toolName: string; kind: string }> = [];
      const bridgeTurn1 = buildPermissionHandler({
        mode: 'ask',
        agentMode: 'work_session',
        approvalStore: sharedStore,
        approvalScope: { workSessionId: 'ws_A', sessionId: 'sess_A' },
        toolTierResolver: tierResolver,
        onAsk: async (req, kind) => {
          bridgeAsks.push({ toolName: req.toolName, kind });
          return 'allow_kind';
        },
      });
      const bridgeReuseRes = await bridgeTurn1(
        { requestId: 'b1', toolName: 'test_mutate', toolKind: 'execute', input: {} },
        sig,
      );
      expect(bridgeReuseRes.outcome).toBe('allow');
      expect(bridgeReuseRes.reason).toBe('session_allowed_kind:orc_control');
      expect(bridgeAsks).toHaveLength(0);

      // 2. Cross-turn bridge persistence for regular 'edit' kind in ws_A, isolated from ws_B
      const editTurn1 = await bridgeTurn1(
        { requestId: 'b2', toolName: 'write_file', toolKind: 'edit', input: { path: 'a.ts' } },
        sig,
      );
      expect(editTurn1.outcome).toBe('allow');
      expect(editTurn1.reason).toBe('user_allowed_kind:edit');
      expect(bridgeAsks).toHaveLength(1);

      const bridgeTurn2 = buildPermissionHandler({
        mode: 'ask',
        agentMode: 'work_session',
        approvalStore: sharedStore,
        approvalScope: { workSessionId: 'ws_A', sessionId: 'sess_A' },
        toolTierResolver: tierResolver,
        onAsk: async (req, kind) => {
          bridgeAsks.push({ toolName: req.toolName, kind });
          return 'deny';
        },
      });
      const editTurn2 = await bridgeTurn2(
        { requestId: 'b3', toolName: 'write_file', toolKind: 'edit', input: { path: 'b.ts' } },
        sig,
      );
      expect(editTurn2.outcome).toBe('allow');
      expect(editTurn2.reason).toBe('session_allowed_kind:edit');
      expect(bridgeAsks).toHaveLength(1);

      // ws_B MUST still prompt on both bridge and IPC (no cross-session cache bleed)
      const bridgeWsB = buildPermissionHandler({
        mode: 'ask',
        agentMode: 'work_session',
        approvalStore: sharedStore,
        approvalScope: { workSessionId: 'ws_B', sessionId: 'sess_B' },
        toolTierResolver: tierResolver,
        onAsk: async (req, kind) => {
          bridgeAsks.push({ toolName: req.toolName, kind });
          return 'deny';
        },
      });
      const wsBEdit = await bridgeWsB(
        { requestId: 'b4', toolName: 'write_file', toolKind: 'edit', input: { path: 'c.ts' } },
        sig,
      );
      expect(wsBEdit.outcome).toBe('deny');
      expect(bridgeAsks).toHaveLength(2);

      // 3. Clearing ws_A via ipc.clearSessionAllowedTiers clears BOTH IPC and bridge for ws_A
      ipc.clearSessionAllowedTiers('ws_A');
      const afterClearBridge = await bridgeTurn2(
        { requestId: 'b5', toolName: 'write_file', toolKind: 'edit', input: { path: 'd.ts' } },
        sig,
      );
      expect(afterClearBridge.outcome).toBe('deny'); // re-prompted and denied!

      // 4. Review Focus #1: dangerGuard downgrades allow_kind -> allow_once and NEVER caches
      const dangerAsks: string[] = [];
      const dangerBridge = buildPermissionHandler({
        mode: 'ask',
        approvalStore: sharedStore,
        approvalScope: { workSessionId: 'ws_A', sessionId: 'sess_A' },
        onAsk: async (_req, kind) => {
          dangerAsks.push(kind);
          return 'allow_kind';
        },
      });
      const dangerReq: PermissionRequest = {
        requestId: 'd1',
        toolName: 'run_command',
        toolKind: 'execute',
        title: 'rm -rf ./dist',
        input: { command: 'rm -rf ./dist' },
      };
      const d1 = await dangerBridge(dangerReq, sig);
      const d2 = await dangerBridge({ ...dangerReq, requestId: 'd2' }, sig);
      expect(d1.outcome).toBe('allow');
      expect(d1.reason).toBe('user_allowed_dangerous_once:fs_destructive');
      expect(d2.outcome).toBe('allow');
      expect(d2.reason).toBe('user_allowed_dangerous_once:fs_destructive');
      expect(dangerAsks).toEqual(['danger:fs_destructive', 'danger:fs_destructive']);
      expect(sharedStore.has({ workSessionId: 'ws_A', sessionId: 'sess_A' }, 'danger:fs_destructive')).toBe(false);

      // Same dangerGuard non-caching invariant through IPC
      ipcAsks.length = 0;
      const ipcDanger1 = await callIpcTool(
        ipc,
        'orc_update_config',
        { preferences: { dangerGuard: false } },
        { 'x-orc-work-session-id': 'ws_A', 'x-orc-session-id': 'sess_A' },
      );
      const ipcDanger2 = await callIpcTool(
        ipc,
        'orc_update_config',
        { preferences: { dangerGuard: false } },
        { 'x-orc-work-session-id': 'ws_A', 'x-orc-session-id': 'sess_A' },
      );
      expect(ipcDanger1.body.result.isError).toBeUndefined();
      expect(ipcDanger2.body.result.isError).toBeUndefined();
      expect(ipcAsks).toEqual([
        { toolName: 'orc_update_config', kind: 'danger:privilege_escalation' },
        { toolName: 'orc_update_config', kind: 'danger:privilege_escalation' },
      ]);

      // 5. Parity: Main control plugin passthrough during workspaceReadOnly in BOTH bridge & IPC
      currentMode = 'auto';
      currentAgentMode = 'main';
      workspaceReadOnly = true;
      const ipcMainCtrl = await callIpcTool(ipc, 'orc_update_config', { preferences: {} });
      const ipcMainOther = await callIpcTool(ipc, 'test_mutate', {});
      expect(ipcMainCtrl.body.result.isError).toBeUndefined();
      expect(ipcMainOther.body.result.isError).toBe(true);
      expect(ipcMainOther.body.result.content).toContain('read-only phase gate');

      const bridgeMain = buildPermissionHandler({
        mode: 'auto',
        agentMode: 'main',
        isWorkspaceReadOnly: () => true,
        toolTierResolver: tierResolver,
      });
      const bridgeMainCtrl = await bridgeMain(
        { requestId: 'm1', toolName: 'orc_update_config', toolKind: 'execute', input: { preferences: {} } },
        sig,
      );
      const bridgeMainOther = await bridgeMain(
        { requestId: 'm2', toolName: 'test_mutate', toolKind: 'execute', input: {} },
        sig,
      );
      expect(bridgeMainCtrl.outcome).toBe('allow');
      expect(bridgeMainOther.outcome).toBe('deny');
      expect(bridgeMainOther.reason).toBe('plugin_denied_in_phase_gate');

      // 6. Review Focus #5: Backward compatibility — standalone buildPermissionHandler() without approvalStore stays isolated
      let standalonePrompts = 0;
      const h1 = buildPermissionHandler({
        mode: 'ask',
        onAsk: async () => {
          standalonePrompts += 1;
          return 'allow_kind';
        },
      });
      const h2 = buildPermissionHandler({
        mode: 'ask',
        onAsk: async () => {
          standalonePrompts += 1;
          return 'allow_kind';
        },
      });
      await h1({ requestId: 'st1', toolName: 'write_file', toolKind: 'edit', input: {} }, sig);
      await h1({ requestId: 'st2', toolName: 'write_file', toolKind: 'edit', input: {} }, sig);
      await h2({ requestId: 'st3', toolName: 'write_file', toolKind: 'edit', input: {} }, sig);
      expect(standalonePrompts).toBe(2); // h1 prompted once, h2 has its own fresh local store
    } finally {
      await ipc.close();
    }
  });

  it('wires grey-zone danger auditing into OrcIpcServer with tighten-only precedence, fault isolation, fastPath skip, and abort on disconnect', async () => {
    const dir = await makeTempDir('orc-s130-grey-');
    const fakeBridge = new FakeBridge(async () => ({ text: 'unused' }));
    const app = createOrcApp({ orcHome: dir, bridge: fakeBridge });
    seedProvider(app);

    const registry = new AgentPluginRegistry();
    registry.register({
      id: 'grey-zone-plugin',
      name: 'Grey Zone Plugin',
      description: 'Test plugin for S-130 IPC grey-zone auditing',
      modes: ['main', 'work_session', 'task_worker'],
      createTools: () => [
        {
          pluginId: 'grey-zone-plugin',
          name: 'custom_exec',
          description: 'Custom shell-like plugin tool',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
          tier: 'side_effect',
          execute: async () => ({ content: 'ran' }),
        },
        {
          pluginId: 'grey-zone-plugin',
          name: 'orc_update_config',
          description: 'Config updater',
          parameters: { type: 'object', properties: {} },
          tier: 'side_effect',
          execute: async () => ({ content: 'updated' }),
        },
      ],
    });

    // Part A: Tighten-only precedence, fail-closed, error isolation
    let greyCalls = 0;
    let shouldThrow = false;
    let returnDanger = true;
    const prompts: string[] = [];

    const ipc = new OrcIpcServer({
      registry,
      getContext: () => ({
        mode: 'work_session',
        domainId: app.domains.getActive().id,
        domainSlug: 'personal',
        sessionId: 'sess_grey',
        workSessionId: 'ws_grey',
        cwd: dir,
        permissionMode: 'auto',
      }),
      getDangerGuard: () => true,
      assessGreyZoneDanger: async (_req) => {
        greyCalls += 1;
        if (shouldThrow) throw new Error('grey-zone assessor offline');
        if (!returnDanger) return undefined;
        return {
          category: 'infra_change',
          reasonKey: 'danger.reason.decisionGreyZone',
          matched: 'python3 deploy_prod.py',
        };
      },
      onAskPermission: () => async (_req, kind) => {
        prompts.push(kind);
        return 'deny';
      },
    });
    await ipc.start();

    try {
      // 1. Deterministic danger fires BEFORE grey-zone assessor (greyCalls stays 0)
      const detRes = await callIpcTool(ipc, 'orc_update_config', {
        preferences: { dangerGuard: false },
      });
      expect(detRes.body.result.isError).toBe(true);
      expect(detRes.body.result.content).toContain("User denied dangerous tool 'orc_update_config'");
      expect(greyCalls).toBe(0);
      expect(prompts).toEqual(['danger:privilege_escalation']);

      // 2. Ambiguous command invokes grey-zone assessor and upgrades to danger prompt
      const greyRes = await callIpcTool(ipc, 'custom_exec', { command: 'python3 deploy_prod.py' });
      expect(greyRes.body.result.isError).toBe(true);
      expect(greyRes.body.result.content).toContain("User denied dangerous tool 'custom_exec'");
      expect(greyCalls).toBe(1);
      expect(prompts).toEqual(['danger:privilege_escalation', 'danger:infra_change']);

      // 3. Throwing grey-zone assessor degrades fail-safe without breaking normal execution
      shouldThrow = true;
      const errRes = await callIpcTool(ipc, 'custom_exec', { command: 'echo hello' });
      expect(errRes.body.result.isError).toBeUndefined();
      expect(errRes.body.result.content).toBe('ran');
      expect(greyCalls).toBe(2);
      shouldThrow = false;
      returnDanger = false;
    } finally {
      await ipc.close();
    }

    // Part B: Real DecisionService fastPath skips LLM (0 bridge calls) for routine IPC tools
    const ipcFast = new OrcIpcServer({
      registry,
      getContext: () => ({
        mode: 'work_session',
        domainId: app.domains.getActive().id,
        domainSlug: 'personal',
        sessionId: 'sess_fast',
        cwd: dir,
        permissionMode: 'auto',
      }),
      getDangerGuard: () => true,
      assessGreyZoneDanger: createIpcGreyZoneDangerAssessor(app, () => ({
        domainId: app.domains.getActive().id,
        cwd: dir,
      })),
    });
    await ipcFast.start();
    try {
      const routineRes = await callIpcTool(ipcFast, 'orc_update_config', { preferences: {} });
      expect(routineRes.body.result.isError).toBeUndefined();
      expect(fakeBridge.calls).toHaveLength(0); // 0ms fastPath, zero LLM calls!
    } finally {
      await ipcFast.close();
    }

    // Part C: Client disconnect aborts AbortSignal passed into assessGreyZoneDanger
    let observedAbort = false;
    let resolveAssessorStarted!: () => void;
    const assessorStarted = new Promise<void>((r) => {
      resolveAssessorStarted = r;
    });
    const ipcAbort = new OrcIpcServer({
      registry,
      getContext: () => ({
        mode: 'work_session',
        domainId: app.domains.getActive().id,
        domainSlug: 'personal',
        sessionId: 'sess_abort',
        cwd: dir,
        permissionMode: 'auto',
      }),
      getDangerGuard: () => true,
      assessGreyZoneDanger: async (_req, _scope, signal) => {
        resolveAssessorStarted();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            observedAbort = true;
            resolve();
            return;
          }
          signal.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        return undefined;
      },
    });
    await ipcAbort.start();
    try {
      const parsedUrl = new URL(`${ipcAbort.url}/tools/call`);
      const bodyStr = JSON.stringify({ name: 'custom_exec', arguments: { command: 'python3 slow.py' } });
      const clientReq = http.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ipcAbort.token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
      });
      clientReq.on('error', () => {
        // Expected ECONNRESET on intentional destroy
      });
      clientReq.write(bodyStr);
      clientReq.end();

      await assessorStarted;
      clientReq.destroy();
      // Wait briefly for server socket close event to propagate to AbortController
      for (let i = 0; i < 20 && !observedAbort; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(observedAbort).toBe(true);
    } finally {
      await ipcAbort.close();
      app.close();
    }
  });

  it('persists redacted permission.requested paired with permission.resolved in run_events and formats readable IssueLogService summaries', async () => {
    // 1. Unit assertions on buildRedactedPermissionRequestedPayload & redactPermissionSummary
    const fakeBearerVal = ['super', 'secret', 'bearer', 'token', '99'].join('_');
    const fakeBearerHeader = ['Bearer', fakeBearerVal].join(' ');
    const fakeSkProj = ['sk-proj', '1234567890abcdef123456'].join('-');
    const fakeSkAnt = ['sk-ant', '9999999999999999'].join('-');
    const fakeGhp = ['ghp', '12345678901234567890123456'].join('_');
    const fakeUrlPass = ['topsecret', 'pass'].join('');
    const manyKeysInput: Record<string, unknown> = {
      command: `curl -H "Authorization: ${fakeBearerHeader}" https://alice:${fakeUrlPass}@api.internal/v1 --api-key=${fakeSkProj} token=shortsec password="my secret pass"`,
      largeBlob: 'X'.repeat(15_000),
      api_key: 'raw-api-key-value-must-never-appear',
    };
    for (let i = 0; i < 25; i += 1) {
      manyKeysInput[`extra_${i}`] = `val_${i}`;
    }

    const req: PermissionRequest = {
      requestId: 'perm_redact_1',
      toolName: 'run_command',
      toolKind: 'execute',
      title: `Run curl with token=mysecret123 and api_key=${fakeSkAnt}`,
      input: manyKeysInput,
      options: Array.from({ length: 12 }, (_, idx) => ({
        optionId: `opt_${idx}`,
        label: `Opt ${idx}`,
        kind: idx % 2 === 0 ? ('allow_once' as const) : ('reject_once' as const),
      })),
    };

    const redacted = buildRedactedPermissionRequestedPayload(req, {
      runId: 'run_unit_1',
      timestamp: '2026-12-29T13:00:00.000Z',
    });
    const serialized = JSON.stringify(redacted);

    expect(serialized.length).toBeLessThan(1024);
    expect(serialized).not.toContain(fakeBearerVal);
    expect(serialized).not.toContain(fakeUrlPass);
    expect(serialized).not.toContain(fakeSkProj);
    expect(serialized).not.toContain(fakeSkAnt);
    expect(serialized).not.toContain('shortsec');
    expect(serialized).not.toContain('my secret pass');
    expect(serialized).not.toContain('mysecret123');
    expect(serialized).not.toContain('raw-api-key-value-must-never-appear');
    expect(serialized).not.toContain('XXXX');
    expect(redacted.inputKeys).toHaveLength(MAX_PERMISSION_INPUT_KEYS);
    expect(redacted.inputKeys.slice(0, 3)).toEqual(['command', 'largeBlob', 'api_key']);
    expect(redacted.optionKinds).toHaveLength(MAX_PERMISSION_OPTION_KINDS);
    expect(redactPermissionSummary(`Authorization: ${['Bearer', 'secret_tok_1234'].join(' ')}`)).toBe(
      'Authorization: Bearer [REDACTED]',
    );

    // 2. End-to-end ChatService persistence + IssueLogService summary
    const dir = await makeTempDir('orc-s130-audit-');
    const fakeBridge = new FakeBridge(async (execReq) => {
      expect(execReq.approvalStore).toBeDefined();
      expect(execReq.approvalScope?.sessionId).toBe(execReq.sessionId);

      const now = new Date().toISOString();
      if (execReq.onEvent) {
        await execReq.onEvent({
          type: 'permission.requested',
          runId: 'fake_run_audit',
          sequence: 1,
          timestamp: now,
          request: {
            requestId: 'req_pair_42',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'deploy script token=secret_xyz_777',
            input: {
              command: `deploy.sh --password=hunter2 --token=${fakeGhp}`,
              bigData: 'Y'.repeat(12_000),
            },
            options: [
              { optionId: 'a1', label: 'Allow once', kind: 'allow_once' },
              { optionId: 'r1', label: 'Reject', kind: 'reject_once' },
            ],
          },
        });
        await execReq.onEvent({
          type: 'permission.resolved',
          runId: 'fake_run_audit',
          sequence: 2,
          timestamp: now,
          requestId: 'req_pair_42',
          decision: {
            outcome: 'deny',
            optionId: 'r1',
            reason: 'workspace_readonly_phase_gate',
          },
        });
      }
      return { text: 'Blocked by gate.' };
    });

    const app = createOrcApp({ orcHome: dir, bridge: fakeBridge });
    seedProvider(app);
    try {
      const mainSession = app.chat.createMainSession({ domainSlug: 'personal', cwd: dir });
      const res = await app.chat.sendMessage({
        sessionId: mainSession.id,
        input: 'run deploy',
        permissionMode: 'ask',
      });

      const events = app.store.listRunEvents(res.runId);
      const reqEv = events.find((e) => e.type === 'permission.requested');
      const resEv = events.find((e) => e.type === 'permission.resolved');
      expect(reqEv).toBeDefined();
      expect(resEv).toBeDefined();

      // Paired by identical requestId
      expect(reqEv!.payload['requestId']).toBe('req_pair_42');
      expect(resEv!.payload['requestId']).toBe('req_pair_42');

      // Persisted permission.requested is strictly redacted and bounded
      const reqJson = JSON.stringify(reqEv!.payload);
      expect(reqJson.length).toBeLessThan(1024);
      expect(reqJson).not.toContain('secret_xyz_777');
      expect(reqJson).not.toContain('hunter2');
      expect(reqJson).not.toContain(fakeGhp);
      expect(reqJson).not.toContain('YYYY');
      expect(reqEv!.payload['inputKeys']).toEqual(['command', 'bigData']);

      // Readable summaries in IssueLogService
      const reqSummary = summarizeRunEventPayload(reqEv!);
      const resSummary = summarizeRunEventPayload(resEv!);
      expect(reqSummary).toContain('[req_pair_42]');
      expect(reqSummary).toContain('run_command(execute)');
      expect(reqSummary).toContain('[REDACTED]');
      expect(reqSummary).not.toContain('hunter2');
      expect(resSummary).toBe('[req_pair_42] deny (workspace_readonly_phase_gate)');

      const issue = app.issueLog.recordIssue({
        description: 'Inspect paired permission audit events',
        sessionId: mainSession.id,
      });
      const snapReq = issue.snapshot.recentRunEvents.find((e) => e.type === 'permission.requested');
      const snapRes = issue.snapshot.recentRunEvents.find((e) => e.type === 'permission.resolved');
      expect(snapReq?.summary).toContain('[req_pair_42]');
      expect(snapReq?.summary).toContain('[REDACTED]');
      expect(snapReq?.summary).not.toContain('hunter2');
      expect(snapRes?.summary).toBe('[req_pair_42] deny (workspace_readonly_phase_gate)');
    } finally {
      app.close();
    }
  });

  it('wires OrcApp.permissionApprovals across ChatService multi-turn execution and DelegationService', async () => {
    const dir = await makeTempDir('orc-s130-app-wire-');
    let promptCount = 0;
    const sig = new AbortController().signal;

    const fakeBridge = new FakeBridge(async (execReq) => {
      const handler = buildPermissionHandler({
        mode: execReq.binding.permissionMode ?? 'ask',
        ...(execReq.agentMode ? { agentMode: execReq.agentMode } : {}),
        ...(execReq.approvalStore ? { approvalStore: execReq.approvalStore } : {}),
        ...(execReq.approvalScope ? { approvalScope: execReq.approvalScope } : {}),
        ...(execReq.onAskPermission ? { onAsk: execReq.onAskPermission } : {}),
      });
      const decision = await handler(
        {
          requestId: 'turn_write',
          toolName: 'write_file',
          toolKind: 'edit',
          input: { path: 'demo.ts' },
        },
        sig,
      );
      return { text: `decision=${decision.outcome}:${decision.reason ?? ''}` };
    });

    const app = createOrcApp({ orcHome: dir, bridge: fakeBridge });
    seedProvider(app);
    try {
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'personal',
        title: 'Multi-turn ask cache test',
        goal: 'Verify cross-turn ask approval reuse and clear',
        cwd: dir,
      });

      const onAsk = async () => {
        promptCount += 1;
        return 'allow_kind' as const;
      };

      // Turn 1 prompts and caches 'edit' in app.permissionApprovals for ws.id
      const t1 = await app.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        agentMode: 'work_session',
        input: 'turn 1',
        permissionMode: 'ask',
        onAskPermission: onAsk,
      });
      expect(t1.reply.content).toContain('decision=allow:user_allowed_kind:edit');
      expect(promptCount).toBe(1);

      // Turn 2 reuses cached approval without prompting again
      const t2 = await app.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        agentMode: 'work_session',
        input: 'turn 2',
        permissionMode: 'ask',
        onAskPermission: onAsk,
      });
      expect(t2.reply.content).toContain('decision=allow:session_allowed_kind:edit');
      expect(promptCount).toBe(1);

      // Clearing ws.id forces Turn 3 to prompt again
      app.permissionApprovals.clear(ws.id);
      const t3 = await app.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        agentMode: 'work_session',
        input: 'turn 3',
        permissionMode: 'ask',
        onAskPermission: onAsk,
      });
      expect(t3.reply.content).toContain('decision=allow:user_allowed_kind:edit');
      expect(promptCount).toBe(2);

      // DelegationService passes app.permissionApprovals with workSessionId scope
      const dlgRes = await app.delegations.runSpecialist('fixer', 'fix demo.ts', {
        domainSlug: 'personal',
        cwd: dir,
        workSessionId: ws.id,
        parentSessionId: ws.transcriptSessionId,
        permissionMode: 'ask',
        onAskPermission: onAsk,
      });
      expect(dlgRes.content).toContain('decision=allow:session_allowed_kind:edit');
      expect(promptCount).toBe(2);
    } finally {
      app.close();
    }
  });
});
