import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { withCliIpcServer } from '../src/cli/bin.js';
import { WORK_SESSION_DEFERRED_TOOLS } from '../src/plugins/registry.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const WRAP_TOOLS = ['orc_github_issue', 'orc_record_issue', 'session_list_wrapups'] as const;

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s265-issue14-'): string {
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

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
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

describe('S-265 Issue #14: un-defer $wrap tools during post-completion turns', () => {
  it('exposes wrap deferred tools in native extraTools during $wrap turns, refreshes warm sessions on toggle, and does not leak to queued follow-up turns', async () => {
    const workspaceDir = makeTempDir();
    const captured: ExecuteAgentRequest[] = [];
    const wrapStarted = createDeferred<void>();
    const releaseWrap = createDeferred<void>();
    let turnIndex = 0;

    const bridge = new FakeBridge(async (req) => {
      captured.push(req);
      const currentIdx = turnIndex++;
      if (currentIdx === 1) {
        // Hold the $wrap turn open long enough to enqueue a normal follow-up turn
        wrapStarted.resolve();
        await releaseWrap.promise;
      }
      return { text: `ok-${currentIdx}` };
    });

    const app = createOrcApp({
      orcHome: makeTempDir(),
      dbPath: ':memory:',
      bridge,
      env: {
        ORC_EXP_TOOL_SCHEMA_SLIM: '1',
        ORC_EXP_TIERED_TOOLS: '1',
      },
    });
    openApps.push(app);
    seedNativeProvider(app);

    // Deferred set stays intact for routine work_session turns
    for (const toolName of WRAP_TOOLS) {
      expect(WORK_SESSION_DEFERRED_TOOLS.has(toolName)).toBe(true);
    }

    const ws = app.workSessions.createWorkSession({
      title: 'Issue 14 Native Wrap Test',
      goal: 'Verify wrap tools exposure',
      cwd: workspaceDir,
      style: 'sage',
      preset: 'fix',
    });

    // 1. Routine work_session turn: deferred wrap tools remain hidden, no session close yet
    const routine1 = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: workspaceDir,
      input: 'Run a normal routine turn.',
    });
    await routine1.promise;

    expect(bridge.closedSessions).toEqual([]);
    const routine1Tools = new Set((captured[0]?.extraTools ?? []).map((t) => t.name));
    for (const toolName of WRAP_TOOLS) {
      expect(routine1Tools.has(toolName), `routine turn 1 must hide ${toolName}`).toBe(false);
    }

    // 2. $wrap post-completion turn (false -> true triggers closeSession) + queued normal follow-up turn (true -> false triggers closeSession)
    const wrapDispatched = app.postCompletion.dispatch({
      sessionRef: ws.id,
      action: 'unified',
    });
    await wrapStarted.promise;
    expect(bridge.closedSessions).toEqual([ws.transcriptSessionId]);

    const queuedFollowUp = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: workspaceDir,
      input: 'Follow-up normal question after wrap.',
    });
    expect(queuedFollowUp.queued).toBe(true);

    releaseWrap.resolve();
    await wrapDispatched.handle.promise;

    expect(captured).toHaveLength(3);
    expect(bridge.closedSessions).toEqual([ws.transcriptSessionId, ws.transcriptSessionId]);

    const wrapTools = new Set((captured[1]?.extraTools ?? []).map((t) => t.name));
    for (const toolName of WRAP_TOOLS) {
      expect(wrapTools.has(toolName), `$wrap turn must expose ${toolName}`).toBe(true);
    }

    const queuedTools = new Set((captured[2]?.extraTools ?? []).map((t) => t.name));
    for (const toolName of WRAP_TOOLS) {
      expect(queuedTools.has(toolName), `queued follow-up turn must hide ${toolName}`).toBe(false);
    }

    // 3. Subsequent separate normal turn after $wrap also keeps them deferred (false -> false, no extra closeSession)
    const routine2 = app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: workspaceDir,
      input: 'Another routine turn after wrap.',
    });
    await routine2.promise;

    expect(bridge.closedSessions).toEqual([ws.transcriptSessionId, ws.transcriptSessionId]);
    const routine2Tools = new Set((captured[3]?.extraTools ?? []).map((t) => t.name));
    for (const toolName of WRAP_TOOLS) {
      expect(routine2Tools.has(toolName), `post-wrap routine turn must hide ${toolName}`).toBe(
        false,
      );
    }
  });

  it('persists includeDeferredTools across $wrap Round 1 -> waiting -> Round 2 confirmation turn and clears on terminal status', async () => {
    const workspaceDir = makeTempDir();
    const captured: ExecuteAgentRequest[] = [];
    let markDoneOnNextTurn = false;
    let targetWsId = '';

    const bridge = new FakeBridge(async (req) => {
      captured.push(req);
      if (markDoneOnNextTurn && targetWsId) {
        markDoneOnNextTurn = false;
        app.workSessions.completeWorkSession(targetWsId, {
          verificationSummary: 'Wrap-up Round 2 completed',
          reason: 'Wrap-up Round 2 completed',
          actor: 'agent',
          allowIncompleteClosure: true,
        });
      }
      return { text: 'ok' };
    });

    const app = createOrcApp({
      orcHome: makeTempDir(),
      dbPath: ':memory:',
      bridge,
      env: {
        ORC_EXP_TOOL_SCHEMA_SLIM: '1',
        ORC_EXP_TIERED_TOOLS: '1',
      },
    });
    openApps.push(app);
    seedNativeProvider(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Issue 14 Round 2 Confirmation Test',
      goal: 'Verify Round 2 keeps wrap tools until done',
      cwd: workspaceDir,
      style: 'sage',
      preset: 'fix',
    });
    targetWsId = ws.id;

    // Turn 0: Routine work turn -> waiting
    await app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: workspaceDir,
      input: 'Implement feature.',
    }).promise;
    expect(app.store.getWorkSessionById(ws.id)?.status).toBe('waiting');
    expect(bridge.closedSessions).toEqual([]);

    // Turn 1: $wrap Round 1 -> waiting (toggles false -> true, calls closeSession once)
    await app.postCompletion.dispatch({
      sessionRef: ws.id,
      action: 'unified',
    }).handle.promise;
    expect(app.store.getWorkSessionById(ws.id)?.status).toBe('waiting');
    expect(bridge.closedSessions).toEqual([ws.transcriptSessionId]);
    const round1Tools = new Set((captured[1]?.extraTools ?? []).map((t) => t.name));
    for (const toolName of WRAP_TOOLS) {
      expect(round1Tools.has(toolName), `$wrap Round 1 must expose ${toolName}`).toBe(true);
    }

    // Turn 2: User Round 2 confirmation reply (dispatchTurn WITHOUT includeDeferredTools) -> done
    // Stays true -> true (no toggle closeSession before turn), then terminal 'done' clears flag & closes ACP
    markDoneOnNextTurn = true;
    await app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: workspaceDir,
      input: '确认提交 GitHub Issue 并沉淀知识',
    }).promise;
    expect(app.store.getWorkSessionById(ws.id)?.status).toBe('done');
    const round2Tools = new Set((captured[2]?.extraTools ?? []).map((t) => t.name));
    for (const toolName of WRAP_TOOLS) {
      expect(round2Tools.has(toolName), `$wrap Round 2 confirmation must expose ${toolName}`).toBe(
        true,
      );
    }
    // 1 close on false->true toggle + 1 close on terminal 'done' cleanup
    expect(bridge.closedSessions).toEqual([ws.transcriptSessionId, ws.transcriptSessionId]);

    // Turn 3: Normal turn after terminal 'done' must have deferred tools hidden again
    await app.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: workspaceDir,
      input: 'Start a fresh follow-up task after done.',
    }).promise;
    const afterDoneTools = new Set((captured[3]?.extraTools ?? []).map((t) => t.name));
    for (const toolName of WRAP_TOOLS) {
      expect(afterDoneTools.has(toolName), `turn after terminal done must hide ${toolName}`).toBe(
        false,
      );
    }
  });

  it('exposes wrap deferred tools via production withCliIpcServer GET /tools during $wrap Round 1 & Round 2 and clears on terminal failure', async () => {
    const workspaceDir = makeTempDir();
    let activeStarted = createDeferred<void>();
    let releaseActive = createDeferred<void>();
    let shouldFailNext = false;

    const app = createOrcApp({
      orcHome: makeTempDir(),
      dbPath: ':memory:',
      bridge: new FakeBridge(async () => {
        activeStarted.resolve();
        await releaseActive.promise;
        if (shouldFailNext) {
          throw new Error('simulated wrap failure');
        }
        return { text: 'done' };
      }),
      env: {
        ORC_EXP_TOOL_SCHEMA_SLIM: '1',
        ORC_EXP_TIERED_TOOLS: '1',
      },
    });
    openApps.push(app);
    seedNativeProvider(app);

    const domain = app.domains.getActive();
    const wsWrap = app.workSessions.createWorkSession({
      title: 'Issue 14 IPC Wrap Target',
      goal: 'Verify production IPC GET /tools during $wrap',
      cwd: workspaceDir,
      style: 'sage',
      preset: 'fix',
    });
    const wsOther = app.workSessions.createWorkSession({
      title: 'Issue 14 IPC Other Session',
      goal: 'Verify isolation from sibling session',
      cwd: workspaceDir,
      style: 'sage',
      preset: 'fix',
    });

    await withCliIpcServer(app, { domainSlug: domain.slug }, async (ipc) => {
      const url = ipc.url!;
      const { token } = JSON.parse(fs.readFileSync(ipc.configPath!, 'utf8')) as { token: string };

      const fetchToolNames = async (ws: typeof wsWrap): Promise<Set<string>> => {
        const resp = await fetch(`${url}/tools`, {
          headers: {
            Authorization: `Bearer ${token}`,
            'x-orc-session-id': ws.transcriptSessionId,
            'x-orc-work-session-id': ws.id,
            'x-orc-session-code': ws.code,
          },
        });
        const json = (await resp.json()) as { ok: boolean; tools: { name: string }[] };
        expect(json.ok).toBe(true);
        return new Set(json.tools.map((t) => t.name));
      };

      // Before $wrap: deferred tools are omitted from GET /tools
      const beforeNames = await fetchToolNames(wsWrap);
      for (const toolName of WRAP_TOOLS) {
        expect(beforeNames.has(toolName), `before $wrap IPC /tools must hide ${toolName}`).toBe(
          false,
        );
      }

      // During active $wrap Round 1: target session exposes deferred tools, sibling session stays deferred
      const wrap1 = app.postCompletion.dispatch({
        sessionRef: wsWrap.id,
        action: 'unified',
      });
      await activeStarted.promise;

      const duringWrapNames = await fetchToolNames(wsWrap);
      const duringOtherNames = await fetchToolNames(wsOther);
      for (const toolName of WRAP_TOOLS) {
        expect(
          duringWrapNames.has(toolName),
          `during $wrap Round 1 IPC /tools must expose ${toolName}`,
        ).toBe(true);
        expect(
          duringOtherNames.has(toolName),
          `sibling session IPC /tools must keep ${toolName} deferred`,
        ).toBe(false);
      }

      releaseActive.resolve();
      await wrap1.handle.promise;

      // Between Round 1 and Round 2 (waiting): turn hook is cleared outside active turn
      expect(app.turnHooks.get(wsWrap.transcriptSessionId)).toBeUndefined();
      const betweenRoundsNames = await fetchToolNames(wsWrap);
      for (const toolName of WRAP_TOOLS) {
        expect(
          betweenRoundsNames.has(toolName),
          `idle waiting IPC /tools must hide ${toolName}`,
        ).toBe(false);
      }

      // During Round 2 confirmation turn (dispatched without includeDeferredTools): IPC /tools exposes them again,
      // and terminal failure clears both turnHooks and post-completion persistence
      activeStarted = createDeferred<void>();
      releaseActive = createDeferred<void>();
      shouldFailNext = true;

      const round2Fail = app.workSessionRunner.dispatchTurn({
        sessionRef: wsWrap.id,
        cwd: workspaceDir,
        input: '确认执行',
      });
      await activeStarted.promise;
      const duringRound2Names = await fetchToolNames(wsWrap);
      for (const toolName of WRAP_TOOLS) {
        expect(
          duringRound2Names.has(toolName),
          `during $wrap Round 2 IPC /tools must expose ${toolName}`,
        ).toBe(true);
      }

      releaseActive.resolve();
      await round2Fail.promise;

      expect(app.store.getWorkSessionById(wsWrap.id)?.status).toBe('failed');
      expect(app.turnHooks.get(wsWrap.transcriptSessionId)).toBeUndefined();

      // Next normal turn after terminal 'failed' must NOT inherit includeDeferredTools
      activeStarted = createDeferred<void>();
      releaseActive = createDeferred<void>();
      shouldFailNext = false;

      const postFailNormal = app.workSessionRunner.dispatchTurn({
        sessionRef: wsWrap.id,
        cwd: workspaceDir,
        input: 'Resume normal work after failure.',
      });
      await activeStarted.promise;
      const duringPostFailNormalNames = await fetchToolNames(wsWrap);
      for (const toolName of WRAP_TOOLS) {
        expect(
          duringPostFailNormalNames.has(toolName),
          `normal turn after terminal failed must hide ${toolName}`,
        ).toBe(false);
      }

      releaseActive.resolve();
      await postFailNormal.promise;
    });
  });
});
