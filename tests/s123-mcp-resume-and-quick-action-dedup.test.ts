import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPermissionHandler,
  type AcpStdioMcpServerConfig,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  buildQuickActionsForHandoff,
  extractReplyQuickActionsFromText,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { isInternalOrcMcpServerName } from '../src/domain/internal-mcp.js';
import type { SessionHandoffView, SessionQuickAction, WorkSession } from '../src/domain/types.js';
import type { AgentPluginContext } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openIpcServers: OrcIpcServer[] = [];
const openControllers: OrcTuiController[] = [];

async function makeTempDir(prefix = 'orc-s123-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns = 132;
  rows = 36;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

class Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve!: (value: T | PromiseLike<T>) => void;
  reject!: (reason?: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  describeState?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      const detail = describeState ? `: ${describeState()}` : '';
      throw new Error(`Timed out waiting for condition${detail}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function seedNativeAndAcp(
  app: OrcApp,
  defaultHarness: 'native' | 'acp' = 'acp',
): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-s123',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.updateHarnixSettings({
    acp: {
      defaultAgentId: 'codex',
      agents: {
        codex: {
          id: 'codex',
          name: 'Codex',
          enabled: true,
          command: 'codex',
          args: [],
          envPassthrough: [],
          cwdPolicy: 'session',
          initTimeoutMs: 5000,
          promptTimeoutMs: 10000,
          idleTimeoutMs: 10000,
          permission: {
            mode: 'ask',
            allowRead: true,
            allowSearch: true,
            allowFetch: true,
            allowWrite: false,
            allowExecute: false,
          },
        },
      },
    },
  });
  app.agents.setDefaultHarnessKind(defaultHarness);
}

function getMcpEnvMap(
  mcpServers: readonly AcpStdioMcpServerConfig[] | undefined,
): Record<string, string> | undefined {
  const orcServer = mcpServers?.find((s) => isInternalOrcMcpServerName(s.name));
  if (!orcServer) return undefined;
  return Object.fromEntries(orcServer.env.map((e) => [e.name, e.value]));
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openControllers.length > 0) {
    const ctrl = openControllers.pop()!;
    ctrl.stop();
    const closePromise = (ctrl as unknown as { ipcClosePromise?: Promise<void> }).ipcClosePromise;
    if (closePromise) {
      await closePromise.catch(() => {});
    }
  }
  while (openIpcServers.length > 0) {
    await openIpcServers.pop()!.close().catch(() => {});
  }
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-123: IPC cold-start MCP bridge, orchestration-only deadlock guard & quick-action dedup', () => {
  it('1. OrcIpcServer.start() is single-flight, hides url/configPath until config file is written, and cleans up for retry on write failure', async () => {
    const dir = await makeTempDir('orc-s123-ipc-');
    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
    openApps.push(app);
    const domain = app.domains.resolve('default');
    const mainSession = app.chat.createMainSession({ domainSlug: 'default' });

    const createIpc = () => new OrcIpcServer({
      registry: app.plugins,
      getContext: (): AgentPluginContext => ({
        mode: 'main',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: mainSession.id,
        cwd: dir,
        permissionMode: 'auto',
      }),
    });
    const ipc = createIpc();
    openIpcServers.push(ipc);

    // 1a. Concurrent start() binds once and does not expose url/configPath before writeFile finishes
    const writeStarted = new Deferred<void>();
    const releaseWrite = new Deferred<void>();
    const realWriteFile = fs.writeFile.bind(fs);
    let writeCount = 0;

    const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      writeCount += 1;
      writeStarted.resolve();
      await releaseWrite.promise;
      return await realWriteFile(...args);
    });

    const p1 = ipc.start();
    const p2 = ipc.start();
    const p3 = ipc.start();

    await writeStarted.promise;
    // Before writeFile completes, url and configPath MUST remain hidden
    expect(ipc.url).toBeUndefined();
    expect(ipc.configPath).toBeUndefined();
    expect(ipc.buildEnvOverrides({ sessionId: mainSession.id })).toEqual({});
    expect(() => ipc.buildMcpServerConfig('/bin/orc')).toThrow(/must be started/u);
    expect(writeCount).toBe(1);

    releaseWrite.resolve();
    const [url1, url2, url3] = await Promise.all([p1, p2, p3]);
    expect(url1).toBe(url2);
    expect(url2).toBe(url3);
    expect(ipc.url).toBe(url1);
    expect(ipc.configPath).toBeTruthy();
    await fs.access(ipc.configPath!);
    expect(writeCount).toBe(1);

    const env = ipc.buildEnvOverrides({ sessionId: mainSession.id });
    expect(env['ORC_IPC_CONFIG']).toBe(ipc.configPath);
    expect(env['ORC_IPC_SESSION_ID']).toBe(mainSession.id);

    await ipc.close();
    writeSpy.mockRestore();

    // 1b. writeFile failure cleans up server & configPath and allows subsequent start() retry
    const retryIpc = createIpc();
    openIpcServers.push(retryIpc);

    let failedPath: string | undefined;
    const failOnceSpy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (filePath) => {
      failedPath = String(filePath);
      throw new Error('ENOSPC: simulated config write failure');
    });

    await expect(retryIpc.start()).rejects.toThrow(/ENOSPC/u);
    expect(retryIpc.url).toBeUndefined();
    expect(retryIpc.configPath).toBeUndefined();
    expect(failedPath).toBeTruthy();
    await expect(fs.access(failedPath!)).rejects.toThrow();
    failOnceSpy.mockRestore();

    // Retry succeeds cleanly and writes valid JSON config
    const recoveredUrl = await retryIpc.start();
    expect(recoveredUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(retryIpc.url).toBe(recoveredUrl);
    expect(retryIpc.configPath).toBeTruthy();
    const rawCfg = JSON.parse(await fs.readFile(retryIpc.configPath!, 'utf8')) as {
      url: string;
      token: string;
      pid: number;
    };
    expect(rawCfg.url).toBe(recoveredUrl);
    expect(rawCfg.token).toBe(retryIpc.token);
    expect(rawCfg.pid).toBe(process.pid);

    // 1c. Close while the config exists but writeFile has not returned.
    const closingIpc = createIpc();
    openIpcServers.push(closingIpc);
    const written = new Deferred<string>();
    const finishWrite = new Deferred<void>();
    const blockedWrite = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
      await realWriteFile(...args);
      written.resolve(String(args[0]));
      await finishWrite.promise;
    });
    const starting = closingIpc.start();
    try {
      const cfgPath = await written.promise;
      const { url } = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as { url: string };
      const closing = closingIpc.close();
      const result = starting.catch((err: unknown) => err);
      finishWrite.resolve();
      await closing;
      await expect(fs.access(cfgPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(closingIpc.url).toBeUndefined();
      expect(closingIpc.configPath).toBeUndefined();
      await expect(fetch(url)).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
      expect(await result).toEqual(new Error('OrcIpcServer is closed'));
      await expect(closingIpc.start()).rejects.toThrow('OrcIpcServer is closed');
    } finally {
      finishWrite.resolve();
      blockedWrite.mockRestore();
      await starting.catch(() => {});
      await closingIpc.close();
    }
  });

  it('2. TUI cold start starts IPC and passes scoped mcpServers on $session resume, batch/single task run, and mixed native-Main + ACP-WorkSession/Worker', async () => {
    // 2a. Cold-start TUI (no normal message sent first) -> `$session resume` starts IPC & passes scoped mcpServers
    {
      const dir = await makeTempDir('orc-s123-tui-resume-');
      const capturedReqs: ExecuteAgentRequest[] = [];
      const bridge = new FakeBridge(async (req) => {
        capturedReqs.push(req);
        return { text: 'Resumed with MCP mounted.' };
      });
      const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
      openApps.push(app);
      seedNativeAndAcp(app, 'acp');

      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Cold Start Resume',
        goal: 'Resume directly after TUI cold start',
        cwd: dir,
      });

      const controller = new OrcTuiController(app, { terminal: new MemoryTerminal() });
      openControllers.push(controller);
      // Cold start: do NOT send any normal message; trigger `$session resume` directly
      await controller.handleSubmit(`$session resume ${ws.code} :: continue work`);
      await waitFor(
        () => capturedReqs.length >= 1,
        5000,
        () => `capturedReqs=${capturedReqs.length}`,
      );

      const req = capturedReqs[0]!;
      const envMap = getMcpEnvMap(req.mcpServers);
      expect(envMap).toBeDefined();
      expect(envMap!['ORC_IPC_CONFIG']).toBeTruthy();
      await fs.access(envMap!['ORC_IPC_CONFIG']!);
      expect(envMap!['ORC_IPC_WORK_SESSION_ID']).toBe(ws.id);
      expect(envMap!['ORC_IPC_SESSION_CODE']).toBe(ws.code);
      expect(envMap!['ORC_IPC_SESSION_ID']).toBe(ws.transcriptSessionId);
      expect(req.extraEnvOverrides?.['ORC_IPC_CONFIG']).toBe(envMap!['ORC_IPC_CONFIG']);

      // Wait for background dispatch to settle before closing
      await waitFor(() => !app.workSessionRunner.isRunning(ws.id), 5000);
    }

    // 2b. Cold-start TUI with Main=native (non-ACP) + WorkSession/Worker=ACP:
    //     resumeSessionInUi, runSessionTasksInUi (batch), and runSingleTaskInUi (single) all mount IPC mcpServers
    {
      const dir = await makeTempDir('orc-s123-tui-mixed-');
      const capturedReqs: ExecuteAgentRequest[] = [];
      const bridge = new FakeBridge(async (req) => {
        capturedReqs.push(req);
        return { text: '## Summary\nDone with ACP MCP.\n\n## Artifacts\n- src/ok.ts' };
      });
      const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
      openApps.push(app);
      // Main session defaults to native (non-ACP)
      seedNativeAndAcp(app, 'native');

      const acpBinding = { harnessKind: 'acp' as const, acpAgentId: 'codex' };

      // 2b-i: resumeSessionInUi on cold-start TUI with native Main & ACP WorkSession
      const wsResume = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Mixed Native Main + ACP WorkSession Resume',
        goal: 'Verify resume starts IPC even when Main is native',
        cwd: dir,
        binding: acpBinding,
      });
      const ctrlResume = new OrcTuiController(app, { terminal: new MemoryTerminal() });
      openControllers.push(ctrlResume);
      (
        ctrlResume as unknown as {
          resumeSessionInUi: (ref: string, opts?: { prompt?: string }) => void;
        }
      ).resumeSessionInUi(wsResume.code, { prompt: 'resume mixed' });
      await waitFor(() => capturedReqs.length >= 1 && !app.workSessionRunner.isRunning(wsResume.id), 5000);

      const resumeEnv = getMcpEnvMap(capturedReqs[0]!.mcpServers);
      expect(resumeEnv).toBeDefined();
      expect(resumeEnv!['ORC_IPC_CONFIG']).toBeTruthy();
      expect(resumeEnv!['ORC_IPC_WORK_SESSION_ID']).toBe(wsResume.id);
      expect(resumeEnv!['ORC_IPC_SESSION_CODE']).toBe(wsResume.code);
      expect(resumeEnv!['ORC_IPC_SESSION_ID']).toBe(wsResume.transcriptSessionId);

      // 2b-ii: Batch task run (runSessionTasksInUi) on fresh cold-start TUI with native Main + ACP Worker
      capturedReqs.length = 0;
      const wsBatch = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Cold Start Batch Run',
        goal: 'Execute batch tasks on ACP worker',
        cwd: dir,
      });
      app.sessionTasks.replaceExecutableTasks(wsBatch.id, [
        {
          key: 'T1',
          title: 'Batch worker task',
          objective: 'Run batch task with MCP',
          acceptance: 'Passes',
          dependsOn: [],
          binding: acpBinding,
        },
      ]);

      const ctrlBatch = new OrcTuiController(app, { terminal: new MemoryTerminal() });
      openControllers.push(ctrlBatch);
      await (
        ctrlBatch as unknown as {
          runSessionTasksInUi: (
            target: WorkSession,
            opts: { bg: boolean; concurrency: number },
          ) => Promise<void>;
        }
      ).runSessionTasksInUi(wsBatch, { bg: false, concurrency: 1 });

      expect(capturedReqs.length).toBeGreaterThanOrEqual(1);
      const batchWorkerReq = capturedReqs.find((r) => r.input.includes('# Task Execution Brief:'));
      expect(batchWorkerReq).toBeDefined();
      const batchEnv = getMcpEnvMap(batchWorkerReq!.mcpServers);
      expect(batchEnv).toBeDefined();
      expect(batchEnv!['ORC_IPC_CONFIG']).toBeTruthy();
      await fs.access(batchEnv!['ORC_IPC_CONFIG']!);
      expect(batchEnv!['ORC_IPC_WORK_SESSION_ID']).toBe(wsBatch.id);
      expect(batchEnv!['ORC_IPC_SESSION_CODE']).toBe(wsBatch.code);
      expect(batchEnv!['ORC_IPC_TASK_KEY']).toBe('T1');
      expect(batchEnv!['ORC_IPC_SESSION_ID']).toBeTruthy();

      // 2b-iii: Single task run (runSingleTaskInUi) on fresh cold-start TUI with native Main + ACP Worker
      capturedReqs.length = 0;
      const wsSingle = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Cold Start Single Task Run',
        goal: 'Execute single task on ACP worker',
        cwd: dir,
      });
      const [singleTask] = app.sessionTasks.replaceExecutableTasks(wsSingle.id, [
        {
          key: 'T2',
          title: 'Single worker task',
          objective: 'Run single task with MCP',
          acceptance: 'Passes',
          dependsOn: [],
          binding: acpBinding,
        },
      ]);

      const ctrlSingle = new OrcTuiController(app, { terminal: new MemoryTerminal() });
      openControllers.push(ctrlSingle);
      await (
        ctrlSingle as unknown as {
          runSingleTaskInUi: (
            target: WorkSession,
            task: NonNullable<typeof singleTask>,
            opts: { bg: boolean },
          ) => Promise<void>;
        }
      ).runSingleTaskInUi(wsSingle, singleTask!, { bg: false });

      expect(capturedReqs.length).toBeGreaterThanOrEqual(1);
      const singleWorkerReq = capturedReqs.find((r) => r.input.includes('# Task Execution Brief:'));
      expect(singleWorkerReq).toBeDefined();
      const singleEnv = getMcpEnvMap(singleWorkerReq!.mcpServers);
      expect(singleEnv).toBeDefined();
      expect(singleEnv!['ORC_IPC_CONFIG']).toBeTruthy();
      await fs.access(singleEnv!['ORC_IPC_CONFIG']!);
      expect(singleEnv!['ORC_IPC_WORK_SESSION_ID']).toBe(wsSingle.id);
      expect(singleEnv!['ORC_IPC_SESSION_CODE']).toBe(wsSingle.code);
      expect(singleEnv!['ORC_IPC_TASK_KEY']).toBe('T2');
      expect(singleEnv!['ORC_IPC_SESSION_ID']).toBeTruthy();
    }
  });

  it('3. SessionTaskService.splitSessionWithAgent and runDirectSession both receive WorkSession-scoped mcpServers via defaultWorkSessionMcpBridgeProvider', async () => {
    const dir = await makeTempDir('orc-s123-session-task-mcp-');
    const capturedReqs: ExecuteAgentRequest[] = [];
    const bridge = new FakeBridge(async (req) => {
      capturedReqs.push(req);
      if (req.input.includes('Decompose session')) {
        return {
          text: [
            '```json',
            JSON.stringify([
              {
                key: 'T1',
                title: 'Inspect IPC wiring',
                objective: 'Verify WorkSession MCP bridge injection',
                acceptance: 'Done',
                dependsOn: [],
                recommendedRole: 'explorer',
              },
            ]),
            '```',
          ].join('\n'),
        };
      }
      return { text: 'Direct session execution completed.' };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedNativeAndAcp(app, 'acp');

    const domain = app.domains.resolve('default');
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: (scope): AgentPluginContext => ({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: scope?.sessionId ?? 'ses_fallback',
        ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
        ...(scope?.sessionCode ? { sessionCode: scope.sessionCode } : {}),
        cwd: dir,
        permissionMode: 'auto',
      }),
    });
    openIpcServers.push(ipc);
    await ipc.start();

    app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider((ws) => {
      const scope = {
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
      };
      return {
        mcpServers: [ipc.buildMcpServerConfig('/usr/local/bin/orc', scope)],
        extraEnvOverrides: ipc.buildEnvOverrides(scope),
      };
    });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'WorkSession MCP Provider Test',
      goal: 'Verify direct run and split both receive WorkSession MCP bridge',
      cwd: dir,
    });

    // 3a. runDirectSession (invoked by runSessionTasks when no subtasks exist)
    const directRes = await app.sessionTasks.runSessionTasks(ws.id, { permissionMode: 'auto' });
    expect(directRes.directError).toBeUndefined();
    expect(capturedReqs).toHaveLength(1);
    const directEnv = getMcpEnvMap(capturedReqs[0]!.mcpServers);
    const expectedIpcEnv = {
      ORC_IPC_CONFIG: ipc.configPath!,
      ORC_IPC_SESSION_ID: ws.transcriptSessionId,
      ORC_IPC_WORK_SESSION_ID: ws.id,
      ORC_IPC_SESSION_CODE: ws.code,
    };
    expect(directEnv).toEqual({ ...expectedIpcEnv, ORC_MCP_SERVER_NAME: 'orc-session' });
    expect(capturedReqs[0]!.extraEnvOverrides).toEqual(expectedIpcEnv);

    // 3b. splitSessionWithAgent
    const splitRes = await app.sessionTasks.splitSessionWithAgent(ws.id);
    expect(splitRes.tasks).toHaveLength(1);
    expect(capturedReqs).toHaveLength(2);
    const splitEnv = getMcpEnvMap(capturedReqs[1]!.mcpServers);
    expect(splitEnv).toEqual({ ...expectedIpcEnv, ORC_MCP_SERVER_NAME: 'orc-session' });
    expect(capturedReqs[1]!.extraEnvOverrides).toEqual(expectedIpcEnv);
  });

  it('4. ChatService warns and skips work_session_orchestration_only when ACP work_session lacks mcpServers while keeping read-only/permission/dangerGuard active, and strictly enforces orchestration-only when MCP is mounted or harness is non-ACP', async () => {
    const dir = await makeTempDir('orc-s123-chat-guard-');
    const observed: Array<{
      readonly label: string;
      readonly req: ExecuteAgentRequest;
    }> = [];
    let currentLabel = '';

    const bridge = new FakeBridge(async (req) => {
      observed.push({ label: currentLabel, req });
      return { text: `ok:${currentLabel}` };
    });

    const app = createOrcApp({ orcHome: dir, bridge, handoffDistillTimeoutMs: 50 });
    openApps.push(app);
    seedNativeAndAcp(app, 'acp');

    const signal = new AbortController().signal;

    // 4a. ACP work_session WITHOUT mcpServers (phaseGate=none): warns & avoids orchestration_only deadlock,
    //     while permissionMode=readonly and dangerGuard remain enforced
    const wsOpen = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'ACP Without MCP (Open)',
      goal: 'Test no-deadlock fallback',
      cwd: dir,
      policy: { style: 'sage', preset: 'ship', phaseGate: 'none', verificationMode: 'quick' },
    });
    currentLabel = 'acp-no-mcp-open';
    const resNoMcp = await app.chat.sendMessage({
      sessionId: wsOpen.transcriptSessionId,
      workSessionId: wsOpen.id,
      sessionCode: wsOpen.code,
      input: 'edit file directly since mcp missing',
      permissionMode: 'auto',
    });
    expect(
      resNoMcp.warnings.some(
        (w) => w.includes('work_session_orchestration_only') && w.includes('not mounted'),
      ),
    ).toBe(true);

    const noMcpReq = observed.find((o) => o.label === 'acp-no-mcp-open')!.req;
    expect(noMcpReq.isOrchestrationOnly).toBeUndefined();
    expect(noMcpReq.dangerGuard).toBe(true);

    const permAuto = buildPermissionHandler({
      mode: 'auto',
      ...(noMcpReq.isWorkspaceReadOnly ? { isWorkspaceReadOnly: noMcpReq.isWorkspaceReadOnly } : {}),
      ...(noMcpReq.isOrchestrationOnly ? { isOrchestrationOnly: noMcpReq.isOrchestrationOnly } : {}),
      ...(noMcpReq.dangerGuard !== undefined ? { dangerGuard: noMcpReq.dangerGuard } : {}),
    });
    // Edit is NOT deadlocked by work_session_orchestration_only
    const openEdit = await permAuto(
      { requestId: 'e1', toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/a.ts' } },
      signal,
    );
    expect(openEdit.outcome).toBe('allow');

    // dangerGuard still blocks dangerous shell commands
    const dangerousCmd = await permAuto(
      {
        requestId: 'd1',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: 'rm -rf /' },
      },
      signal,
    );
    expect(dangerousCmd.outcome).toBe('deny');

    // permissionMode: 'readonly' still denies edits
    const permReadonly = buildPermissionHandler({
      mode: 'readonly',
      ...(noMcpReq.isWorkspaceReadOnly ? { isWorkspaceReadOnly: noMcpReq.isWorkspaceReadOnly } : {}),
      ...(noMcpReq.isOrchestrationOnly ? { isOrchestrationOnly: noMcpReq.isOrchestrationOnly } : {}),
      ...(noMcpReq.dangerGuard !== undefined ? { dangerGuard: noMcpReq.dangerGuard } : {}),
    });
    const roEdit = await permReadonly(
      { requestId: 'e2', toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/a.ts' } },
      signal,
    );
    expect(roEdit.outcome).toBe('deny');

    // 4a-ii. ACP work_session WITHOUT mcpServers + phaseGate='plan_approval':
    //        isWorkspaceReadOnly already locks writes with workspace_readonly_phase_gate, so no redundant warning is emitted
    const wsGated = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'ACP Without MCP (Plan Gated)',
      goal: 'Verify isWorkspaceReadOnly still enforces plan gate',
      cwd: dir,
      policy: { style: 'sage', preset: 'epic', phaseGate: 'plan_approval', verificationMode: 'standard' },
    });
    currentLabel = 'acp-no-mcp-gated';
    const resGated = await app.chat.sendMessage({
      sessionId: wsGated.transcriptSessionId,
      workSessionId: wsGated.id,
      sessionCode: wsGated.code,
      input: 'draft plan first',
      permissionMode: 'auto',
    });
    expect(
      resGated.warnings.some((w) => w.includes('work_session_orchestration_only')),
    ).toBe(false);
    const gatedReq = observed.find((o) => o.label === 'acp-no-mcp-gated')!.req;
    expect(gatedReq.isOrchestrationOnly).toBeUndefined();
    expect(gatedReq.isWorkspaceReadOnly?.()).toBe(true);
    const permGated = buildPermissionHandler({
      mode: 'auto',
      ...(gatedReq.isWorkspaceReadOnly ? { isWorkspaceReadOnly: gatedReq.isWorkspaceReadOnly } : {}),
      ...(gatedReq.isOrchestrationOnly ? { isOrchestrationOnly: gatedReq.isOrchestrationOnly } : {}),
    });
    const gatedEdit = await permGated(
      { requestId: 'e3', toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/a.ts' } },
      signal,
    );
    expect(gatedEdit.outcome).toBe('deny');
    expect(gatedEdit.reason).toBe('workspace_readonly_phase_gate');

    // 4b. ACP work_session WITH mcpServers: no warning, work_session_orchestration_only strictly blocks writes
    currentLabel = 'acp-with-mcp';
    const resWithMcp = await app.chat.sendMessage({
      sessionId: wsOpen.transcriptSessionId,
      workSessionId: wsOpen.id,
      sessionCode: wsOpen.code,
      input: 'orchestrate via mcp',
      permissionMode: 'auto',
      mcpServers: [
        {
          name: 'orc',
          command: process.execPath,
          args: ['/usr/local/bin/orc', 'mcp-bridge'],
          env: [{ name: 'ORC_IPC_CONFIG', value: '/tmp/fake-ipc.json' }],
        },
      ],
    });
    expect(
      resWithMcp.warnings.some((w) => w.includes('work_session_orchestration_only')),
    ).toBe(false);
    const withMcpReq = observed.find((o) => o.label === 'acp-with-mcp')!.req;
    expect(withMcpReq.isOrchestrationOnly?.()).toBe(true);
    const permWithMcp = buildPermissionHandler({
      mode: 'auto',
      ...(withMcpReq.isWorkspaceReadOnly
        ? { isWorkspaceReadOnly: withMcpReq.isWorkspaceReadOnly }
        : {}),
      ...(withMcpReq.isOrchestrationOnly
        ? { isOrchestrationOnly: withMcpReq.isOrchestrationOnly }
        : {}),
      ...(withMcpReq.toolTierResolver ? { toolTierResolver: withMcpReq.toolTierResolver } : {}),
    });
    const mcpBlockedEdit = await permWithMcp(
      { requestId: 'e4', toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/a.ts' } },
      signal,
    );
    expect(mcpBlockedEdit.outcome).toBe('deny');
    expect(mcpBlockedEdit.reason).toBe('work_session_orchestration_only');

    // 4c. Non-ACP (native) work_session (no mcpServers needed): no warning, work_session_orchestration_only strictly blocks writes
    currentLabel = 'native-ws';
    const resNative = await app.chat.sendMessage({
      sessionId: wsOpen.transcriptSessionId,
      workSessionId: wsOpen.id,
      sessionCode: wsOpen.code,
      input: 'orchestrate via native extraTools',
      permissionMode: 'auto',
      overrideBinding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
    });
    expect(
      resNative.warnings.some((w) => w.includes('work_session_orchestration_only')),
    ).toBe(false);
    const nativeReq = observed.find((o) => o.label === 'native-ws')!.req;
    expect(nativeReq.isOrchestrationOnly?.()).toBe(true);
    const permNative = buildPermissionHandler({
      mode: 'auto',
      ...(nativeReq.isWorkspaceReadOnly
        ? { isWorkspaceReadOnly: nativeReq.isWorkspaceReadOnly }
        : {}),
      ...(nativeReq.isOrchestrationOnly
        ? { isOrchestrationOnly: nativeReq.isOrchestrationOnly }
        : {}),
    });
    const nativeBlockedEdit = await permNative(
      { requestId: 'e5', toolName: 'edit_file', toolKind: 'edit', input: { path: 'src/a.ts' } },
      signal,
    );
    expect(nativeBlockedEdit.outcome).toBe('deny');
    expect(nativeBlockedEdit.reason).toBe('work_session_orchestration_only');
  });

  it('5. quick-action label preservation, long-prefix collision disambiguation, S-121 persisted handoff self-healing, prompt dedup & placeholder filtering', () => {
    // 5a. Exact S-121 reproduction: short labels with Chinese comma are preserved verbatim
    const s121Replies: SessionQuickAction[] = [
      {
        id: '1',
        label: 'MCP已修，按方案落地',
        kind: 'reply',
        prompt: '选 1：MCP已修，按方案落地',
        recommended: true,
      },
      {
        id: '2',
        label: 'MCP已修，加AI研判按钮',
        kind: 'reply',
        prompt: '选 2：MCP已修，加AI研判按钮',
      },
    ];
    const builtS121 = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: s121Replies,
    }).filter((a) => a.kind === 'reply');
    expect(builtS121.map((a) => a.label)).toEqual([
      'MCP已修，按方案落地',
      'MCP已修，加AI研判按钮',
    ]);

    // Also via structured orc-quick-actions block extraction
    const extractedS121 = extractReplyQuickActionsFromText(
      [
        '请确认下一步：',
        '```orc-quick-actions',
        JSON.stringify([
          { label: 'MCP已修，按方案落地', prompt: '选 1：MCP已修，按方案落地', recommended: true },
          { label: 'MCP已修，加AI研判按钮', prompt: '选 2：MCP已修，加AI研判按钮' },
        ]),
        '```',
      ].join('\n'),
    );
    expect(extractedS121.map((a) => a.label)).toEqual([
      'MCP已修，按方案落地',
      'MCP已修，加AI研判按钮',
    ]);

    // 5b-i. Long common prefix (>22 chars) WITH Chinese comma -> auto-disambiguated, distinct, <= 22 chars
    const longWithComma = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: [
        {
          id: '1',
          label: '完成本地服务与数据库迁移验证，直接推送主分支并触发线上灰度发布',
          kind: 'reply',
          prompt: '选 1：完成本地服务与数据库迁移验证，直接推送主分支并触发线上灰度发布',
          recommended: true,
        },
        {
          id: '2',
          label: '完成本地服务与数据库迁移验证，先保留本地提交并输出完整对比报告',
          kind: 'reply',
          prompt: '选 2：完成本地服务与数据库迁移验证，先保留本地提交并输出完整对比报告',
        },
      ],
    }).filter((a) => a.kind === 'reply');
    expect(longWithComma).toHaveLength(2);
    expect(longWithComma[0]!.label).not.toBe(longWithComma[1]!.label);
    for (const action of longWithComma) {
      expect(action.label.length).toBeGreaterThan(0);
      expect(action.label.length).toBeLessThanOrEqual(22);
    }

    // 5b-ii. Long common prefix (>22 chars) WITHOUT Chinese comma -> auto-disambiguated, distinct, <= 22 chars
    const longNoComma = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: [
        {
          id: '1',
          label: '升级全量微前端构建产物配置与依赖版本并同步发布到预发环境验证',
          kind: 'reply',
          prompt: '选 1：升级全量微前端构建产物配置与依赖版本并同步发布到预发环境验证',
        },
        {
          id: '2',
          label: '升级全量微前端构建产物配置与依赖版本并生成全量依赖兼容性报告',
          kind: 'reply',
          prompt: '选 2：升级全量微前端构建产物配置与依赖版本并生成全量依赖兼容性报告',
        },
      ],
    }).filter((a) => a.kind === 'reply');
    expect(longNoComma).toHaveLength(2);
    expect(longNoComma[0]!.label).not.toBe(longNoComma[1]!.label);
    for (const action of longNoComma) {
      expect(action.label.length).toBeGreaterThan(0);
      expect(action.label.length).toBeLessThanOrEqual(22);
    }

    // 5c. Persisted S-121 historical handoff `hof_8e6dc57a62b0` (both labels stored as "MCP已修", prompts differ)
    const persistedS121Handoff: SessionHandoffView = {
      id: 'hof_8e6dc57a62b0',
      domainId: 'dom_personal',
      workSessionId: 'wses_s121',
      sessionCode: 'S-121',
      sessionTitle: 'DemoInvest 改造待确认',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      headline: 'MCP 已修复，请确认落地范围',
      summaryMarkdown: '**结论**：MCP 已修复，待确认后续范围。',
      artifacts: [],
      quickActions: [
        {
          id: '1',
          label: 'MCP已修',
          kind: 'reply',
          prompt: '选 1：MCP已修，按方案落地',
          recommended: true,
        },
        {
          id: '2',
          label: 'MCP已修',
          kind: 'reply',
          prompt: '选 2：MCP已修，加AI研判按钮',
        },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
      summarySource: 'llm',
      deliveryState: 'pending',
      durationMs: 1200,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const healedS121 = resolveEffectiveQuickActions(persistedS121Handoff).filter(
      (a) => a.kind === 'reply',
    );
    expect(healedS121).toHaveLength(2);
    expect(healedS121[0]!.label).not.toBe(healedS121[1]!.label);
    expect(healedS121.map((a) => a.label)).toEqual([
      'MCP已修，按方案落地',
      'MCP已修，加AI研判按钮',
    ]);
    for (const action of healedS121) {
      expect(action.label.length).toBeLessThanOrEqual(22);
    }

    // 5c-ii. Real S-121 persisted long prompts with identical "MCP已修" labels
    const persistedS121LongHandoff: SessionHandoffView = {
      ...persistedS121Handoff,
      quickActions: [
        {
          id: '1',
          label: 'MCP已修',
          kind: 'reply',
          prompt:
            'orc 内部 MCP 已恢复可用，请按「手动维护 + Agent API/定时写回」方案创建 worktree 并派发 Worker 落地 demo-invest 热点题材功能与验证。',
          recommended: true,
        },
        {
          id: '2',
          label: 'MCP已修',
          kind: 'reply',
          prompt:
            'orc 内部 MCP 已恢复可用，请按方案落地 demo-invest 热点题材功能，并额外增加按钮触发内置 AI 研判生成的能力，创建 worktree 派发 Worker 执行并验证。',
        },
        { id: 'done', label: '验收完成', kind: 'complete' },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
    };
    const healedS121Long = resolveEffectiveQuickActions(persistedS121LongHandoff).filter(
      (a) => a.kind === 'reply',
    );
    expect(healedS121Long).toHaveLength(2);
    expect(healedS121Long[0]!.label).not.toBe(healedS121Long[1]!.label);
    for (const action of healedS121Long) {
      expect(action.label.length).toBeGreaterThan(0);
      expect(action.label.length).toBeLessThanOrEqual(22);
    }

    // 5d. Same prompt is still deduplicated and placeholders are still filtered
    const dedupAndFilter = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: [
        {
          id: '1',
          label: 'MCP已修，按方案落地',
          kind: 'reply',
          prompt: '选 1：MCP已修，按方案落地',
          recommended: true,
        },
        {
          id: '2',
          label: '按方案落地（重复提示词）',
          kind: 'reply',
          prompt: '选 1：mcp已修，按方案落地',
        },
        {
          id: '3',
          label: '暂不推送',
          kind: 'reply',
          prompt: '先不推送，保留本地提交，我稍后再决定',
        },
        {
          id: '4',
          label: '保持现状',
          kind: 'reply',
          prompt: '保持现状即可，不需要调整。',
        },
        {
          id: '5',
          label: 'MCP已修，加AI研判按钮',
          kind: 'reply',
          prompt: '选 2：MCP已修，加AI研判按钮',
        },
      ],
    }).filter((a) => a.kind === 'reply');

    expect(dedupAndFilter.map((a) => `${a.id}:${a.label}`)).toEqual([
      '1:MCP已修，按方案落地',
      '2:MCP已修，加AI研判按钮',
    ]);
  });
});
