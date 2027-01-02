import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultHarnixSettings,
  type AcpHarness,
  type HarnessRunRequest,
  type HarnessRunResult,
  type PermissionDecision,
} from 'harnix';
import {
  buildPermissionHandler,
  HarnixBridge,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import {
  isReadOnlyTaskRunInvocation,
  isWorkSessionWriteGated,
  resolveScopedWorkSessionPermissionMode,
} from '../src/adapters/ipc/ipc-scope-policy.js';
import { createLocalWorkspaceTools } from '../src/adapters/tools/local-tools.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  classifyReadOnlyShellCommand,
  isSafeReadOnlyShellCommand,
  isStrictReadOnlyShellCommand,
} from '../src/domain/readonly-shell.js';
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

describe('S-129 Permission Model Hardening (Phase 1 + Phase 2)', () => {
  it('allows exact S-129 explorer reconnaissance commands under unified strict read-only classifier while blocking unsafe flags, globs, and mutations', async () => {
    const s129AllowedCommands = [
      // Exact SCOUT-FRONTEND turn 1
      'cd /home/dev/projects/demo-workspace/demo-ui && git log -n 8 --oneline && echo "=== ROOT ===" && ls -la && echo "=== BUILD ===" && ls -la build/ 2>/dev/null || true && echo "=== SRC ===" && find src -maxdepth 3 -type d | sort && echo "=== DOCS/DESIGN ===" && ls -la .ui-template-design/ 2>/dev/null || true && echo "=== 3RD ===" && ls -la 3rd/ 2>/dev/null || true && git submodule status 2>/dev/null || true && echo "=== DIST ===" && ls -la dist/ 2>/dev/null || ls -la build-out/ 2>/dev/null || true',
      // Exact SCOUT-FRONTEND turn 2
      'find /home/dev/projects/demo-workspace/demo-ui/src -type f',
      // Exact SCOUT-BACKEND turn 1
      `cd /home/dev/projects/demo-workspace/demo-server && git rev-parse HEAD && git log --oneline -n 15 && echo "--- FILES ---" && find . -maxdepth 4 -not -path '*/.*' -not -path '*/__pycache__/*' -not -path '*/venv/*' -not -path '*/.venv/*' -not -path '*/staticfiles/*' -not -path '*/node_modules/*' | sort`,
      // Exact SCOUT-BACKEND turn 2 (path-prefixed globs)
      'wc -l /home/dev/projects/demo-workspace/demo-server/api/*.py /home/dev/projects/demo-workspace/demo-server/demo/*.py',
      // Exact SCOUT-OPS-ECO turn 1 (semicolons, 2>/dev/null, find escaped parens)
      'git -C /home/dev/projects/demo-workspace log -n 15 --oneline; echo "=== OPEN SPEC ==="; ls -la /home/dev/projects/demo-workspace/openspec/changes/ 2>/dev/null',
      'find /home/dev/projects/demo-workspace -maxdepth 3 \\( -name ".github" -o -name ".gitlab*" -o -name "*ci*" \\) 2>/dev/null',
      // Safe glob after --
      'wc -l -- *.py',
      // Git refs containing tilde mid-token
      'git diff --stat HEAD~1',
    ];

    const roHandler = buildPermissionHandler({ mode: 'readonly' });
    const sig = new AbortController().signal;
    const options = [
      { optionId: 'allow', label: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', label: 'Deny', kind: 'reject_once' as const },
    ];

    for (const cmd of s129AllowedCommands) {
      expect(classifyReadOnlyShellCommand(cmd), cmd).toMatchObject({ allowed: true });
      expect(isSafeReadOnlyShellCommand(cmd), cmd).toBe(true);
      expect(isStrictReadOnlyShellCommand(cmd), cmd).toBe(true);
      const res = await roHandler(
        {
          requestId: 's129-ok',
          toolName: 'run_command',
          toolKind: 'execute',
          title: cmd,
          input: { CommandLine: cmd },
          options,
        },
        sig,
      );
      expect(res, cmd).toMatchObject({ outcome: 'allow', optionId: 'allow', reason: 'readonly_shell_allowed' });
    }

    const deniedCommands = [
      // Bare current-dir globs that could expand to leading-dash options
      'wc -l *.py',
      'ls *',
      'ls */foo',
      'rg foo *.ts',
      // Dangerous flags previously missed by blacklist-based classifier
      'rg --hostname-bin=evil foo src',
      'sort --compress-program=sh README.md',
      'grep --unknown foo src',
      'find . -exec rm {} \\;',
      'find . -delete',
      'find . -fprint out.txt',
      'git -c core.pager=evil status',
      'cd -',
      'cd /tmp && rm -rf x',
      'ls ~',
      'cat ~/.ssh/id_rsa',
      'ls > out.txt',
      'ls 2>err.log',
      'ls $(pwd)',
      'cat < /etc/passwd',
    ];

    for (const cmd of deniedCommands) {
      expect(isSafeReadOnlyShellCommand(cmd), `safe DENY: ${cmd}`).toBe(false);
      expect(isStrictReadOnlyShellCommand(cmd), `strict DENY: ${cmd}`).toBe(false);
      const res = await roHandler(
        {
          requestId: 's129-deny',
          toolName: 'run_command',
          toolKind: 'execute',
          title: cmd,
          input: { CommandLine: cmd },
          options,
        },
        sig,
      );
      expect(res.outcome, `handler DENY: ${cmd}`).toBe('deny');
    }
  });

  it('tightens task_worker IPC permissionMode to readonly for readonly roles, hides DAG mutation tools, and gates session_prepare_worktree in phaseGate', async () => {
    const dir = await makeTempDir('orc-s129-ipc-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'Epic audit',
        goal: 'Inspect repo before plan',
        cwd: dir,
        policy: { preset: 'epic', phaseGate: 'plan_approval' },
        permissionMode: 'auto',
      });
      const scoutTask = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'SCOUT',
        title: 'Scout codebase',
        objective: 'Read repo structure',
        roleId: 'explorer',
      });
      const fixerTask = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'FIX',
        title: 'Apply patch',
        objective: 'Modify file',
        roleId: 'fixer',
        dependsOn: ['SCOUT'],
      });

      // 1. Scoped IPC permissionMode tightens @explorer worker to readonly even under auto WorkSession
      expect(
        resolveScopedWorkSessionPermissionMode(app, ws, { taskKey: scoutTask.key }, 'auto'),
      ).toBe('readonly');
      // Write-capable @fixer worker inherits session auto mode
      expect(
        resolveScopedWorkSessionPermissionMode(app, ws, { taskKey: fixerTask.key }, 'auto'),
      ).toBe('auto');

      // 2. Write gate helper accurately detects unapproved plan_approval
      expect(isWorkSessionWriteGated(app, ws.id)).toBe(true);

      // 3. session_prepare_worktree is now side_effect and blocked in phaseGate/readonly
      const domain = app.domains.getActive();
      const wsBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(wsBundle.toolTierByName.get('session_prepare_worktree')).toBe('side_effect');
      expect(wsBundle.toolTierByName.get('task_set_tree')).toBe('tracking');

      const workerBundle = app.plugins.resolve({
        mode: 'task_worker',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: scoutTask.workerSessionId ?? ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        taskKey: scoutTask.key,
        cwd: dir,
        permissionMode: 'readonly',
      });
      expect(workerBundle.tools.map((t) => t.name).sort()).toEqual([
        'code_outline',
        'read_symbol',
        'task_list',
        'task_propose',
      ]);
      expect(workerBundle.toolTierByName.get('code_outline')).toBe('readonly');
      expect(workerBundle.toolTierByName.get('read_symbol')).toBe('readonly');

      const gatedHandler = buildPermissionHandler({
        mode: 'auto',
        isWorkspaceReadOnly: () => isWorkSessionWriteGated(app, ws.id),
        toolTierResolver: (name) => wsBundle.toolTierByName.get(name.toLowerCase()),
        isReadOnlyPluginInvocation: (toolName, inputArgs) =>
          isReadOnlyTaskRunInvocation(app, ws.id, toolName, inputArgs),
      });
      const sig = new AbortController().signal;

      // session_prepare_worktree is blocked while phaseGate is active
      expect(
        (await gatedHandler({ requestId: 'wt', toolName: 'session_prepare_worktree' }, sig)).outcome,
      ).toBe('deny');

      // 4. task_run for next_wave (only SCOUT @explorer is runnable) is ALLOWED in phaseGate!
      expect(
        (
          await gatedHandler(
            {
              requestId: 'tr_ro',
              toolName: 'task_run',
              input: { mode: 'next_wave' },
            },
            sig,
          )
        ).outcome,
      ).toBe('allow');

      // task_run targeting write-capable FIX (@fixer) is DENIED in phaseGate!
      expect(
        (
          await gatedHandler(
            {
              requestId: 'tr_wr',
              toolName: 'task_run',
              input: { mode: 'single', taskRef: 'FIX' },
            },
            sig,
          )
        ).outcome,
      ).toBe('deny');
      expect(
        (
          await gatedHandler(
            {
              requestId: 'tr_all',
              toolName: 'task_run',
              input: { mode: 'all' },
            },
            sig,
          )
        ).outcome,
      ).toBe('deny');

      // 5. OrcIpcServer enforces the same phaseGate rules over HTTP /tools/call
      const ipc = new OrcIpcServer({
        registry: app.plugins,
        getContext: (scope) => ({
          mode: scope?.taskKey ? 'task_worker' : 'work_session',
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: scope?.sessionId ?? ws.transcriptSessionId,
          workSessionId: ws.id,
          sessionCode: ws.code,
          ...(scope?.taskKey ? { taskKey: scope.taskKey } : {}),
          cwd: dir,
          permissionMode: resolveScopedWorkSessionPermissionMode(app, ws, scope, 'auto'),
        }),
        isWorkspaceReadOnly: () => isWorkSessionWriteGated(app, ws.id),
        isReadOnlyPluginInvocation: (toolName, args) =>
          isReadOnlyTaskRunInvocation(app, ws.id, toolName, args),
      });
      const baseUrl = await ipc.start();
      try {
        const callIpc = async (name: string, args: Record<string, unknown>, taskKey?: string) => {
          const resp = await fetch(`${baseUrl}/tools/call`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ipc.token}`,
              'Content-Type': 'application/json',
              'x-orc-work-session-id': ws.id,
              ...(taskKey ? { 'x-orc-task-key': taskKey } : {}),
            },
            body: JSON.stringify({ name, arguments: args }),
          });
          return (await resp.json()) as { ok: boolean; result: { content: string; isError: boolean } };
        };

        // session_prepare_worktree blocked by phaseGate over IPC
        const wtBlocked = await callIpc('session_prepare_worktree', {});
        expect(wtBlocked.result.isError).toBe(true);
        expect(wtBlocked.result.content).toContain('read-only phase gate');

        // task_run targeting write-capable FIX blocked by phaseGate over IPC
        const fixBlocked = await callIpc('task_run', { mode: 'single', taskRef: 'FIX' });
        expect(fixBlocked.result.isError).toBe(true);
        expect(fixBlocked.result.content).toContain('read-only phase gate');

        // task_worker cannot invoke task_remove over IPC (404 / not available in task_worker mode)
        const workerRm = await callIpc('task_remove', { taskRef: 'SCOUT' }, 'SCOUT');
        expect(workerRm.ok).toBe(false);
        expect(workerRm.result.content).toContain('not available');
      } finally {
        await ipc.close();
      }
    } finally {
      await app.close();
    }
  });

  it('blocks symlink and dangling-symlink write escapes in local-tools and enforces readonly shellMode', async () => {
    const base = await makeTempDir('orc-s129-local-');
    const workspace = path.join(base, 'ws');
    const outside = path.join(base, 'outside');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    const outsideExisting = path.join(outside, 'secret.txt');
    await fs.writeFile(outsideExisting, 'original', 'utf8');
    await fs.symlink(outsideExisting, path.join(workspace, 'escape-existing.txt'));
    await fs.symlink(path.join(outside, 'created-via-dangling.txt'), path.join(workspace, 'escape-dangling.txt'));
    await fs.symlink(outside, path.join(workspace, 'escape-dir'));

    const fullTools = createLocalWorkspaceTools({ cwd: workspace, allowWrite: true, shellMode: 'full' });
    const writeFile = fullTools.find((t) => t.name === 'write_file')!;
    const ctx = { runId: 'r_local', sessionId: 's_local', signal: new AbortController().signal };

    for (const badPath of [
      'escape-existing.txt',
      'escape-dangling.txt',
      'escape-dir/pwn.txt',
      '../outside/pwn.txt',
    ]) {
      const res = await writeFile.execute({ path: badPath, content: 'pwned' }, ctx);
      expect(res.isError, badPath).toBe(true);
      expect(res.content, badPath).toContain('escapes workspace root');
    }
    expect(await fs.readFile(outsideExisting, 'utf8')).toBe('original');
    await expect(fs.stat(path.join(outside, 'created-via-dangling.txt'))).rejects.toThrow();

    // Legitimate nested file inside workspace succeeds
    const okWrite = await writeFile.execute({ path: 'sub/ok.txt', content: 'hello' }, ctx);
    expect(okWrite.isError).toBe(false);
    expect(await fs.readFile(path.join(workspace, 'sub/ok.txt'), 'utf8')).toBe('hello');

    // Readonly shellMode registers run_command (without write_file) and enforces readonly allowlist
    const roTools = createLocalWorkspaceTools({
      cwd: workspace,
      allowWrite: false,
      shellMode: 'readonly',
    });
    expect(roTools.some((t) => t.name === 'write_file')).toBe(false);
    const roCmd = roTools.find((t) => t.name === 'run_command')!;
    expect(roCmd).toBeDefined();

    const okFind = await roCmd.execute({ command: 'find . -type f' }, ctx);
    expect(okFind.isError).toBe(false);
    expect(okFind.content).toContain('ok.txt');

    const deniedMut = await roCmd.execute({ command: 'touch pwn.txt' }, ctx);
    expect(deniedMut.isError).toBe(true);
    expect(deniedMut.content).toContain('Blocked non-readonly command');
  });

  it('recovers in runTask without persisting empty messages, and surfaces final denial first when recovery fails', async () => {
    const dir = await makeTempDir('orc-s129-worker-rec-');
    let scenario: 'recover' | 'exhaust' = 'recover';
    let callNum = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      callNum += 1;
      if (callNum === 1) {
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r1',
          timestamp: new Date().toISOString(),
          request: {
            requestId: 'c1',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'cmd1',
            input: { CommandLine: 'python3 -c "print(1)"' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r1',
          timestamp: new Date().toISOString(),
          requestId: 'c1',
          decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
        });
        return { text: '' };
      }
      if (scenario === 'recover') {
        return { text: '## Summary\nRecovered cleanly after permission denial.\n## Artifacts\n- none' };
      }
      await req.onEvent?.({
        type: 'permission.requested',
        runId: 'r2',
        timestamp: new Date().toISOString(),
        request: {
          requestId: 'c2',
          toolName: 'run_command',
          toolKind: 'execute',
          title: 'cmd2',
          input: { CommandLine: 'wc -l *.py' },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: 'r2',
        timestamp: new Date().toISOString(),
        requestId: 'c2',
        decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
      });
      return { text: '' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({ title: 'Rec', goal: 'Scout', cwd: dir });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Scout',
        objective: 'Inspect files',
        roleId: 'explorer',
      });
      const res = await app.sessionTasks.runTask(ws.id, 'T1');
      expect(res.task.status).toBe('done');
      expect(callNum).toBe(2);

      // No empty ghost assistant messages persisted!
      const msgs = app.chat.listMessages(res.task.workerSessionId!);
      expect(msgs.filter((m) => m.role === 'assistant' && m.content.trim() === '')).toHaveLength(0);
      expect(msgs.filter((m) => m.role === 'assistant')).toHaveLength(1);

      // Exhaustion surfaces the latest denial first while preserving first denial context
      scenario = 'exhaust';
      callNum = 0;
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T2',
        title: 'Scout 2',
        objective: 'Inspect more files',
        roleId: 'explorer',
      });
      await expect(app.sessionTasks.runTask(ws.id, 'T2')).rejects.toThrow(
        /^Execution turn returned empty output after permission denial \(wc -l \*\.py\)/,
      );
      const failedT2 = app.store.getSessionTaskByKey('work_session', ws.id, 'T2')!;
      expect(failedT2.error).toContain('python3 -c "print(1)"');
      expect(app.chat.listMessages(failedT2.workerSessionId!).filter((m) => m.role === 'assistant')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('recovers and fails honestly (no silent empty completed result) in DelegationService and ReviewService on permission denial', async () => {
    const dir = await makeTempDir('orc-s129-dlg-rev-');
    // Init minimal git repo with a commit and unstaged change for ReviewService
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    await fs.writeFile(path.join(dir, 'a.ts'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', 'a.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    await fs.writeFile(path.join(dir, 'a.ts'), 'export const x = 2;\n', 'utf8');

    let mode: 'recover' | 'fail' = 'recover';
    let calls = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      calls += 1;
      if (mode === 'recover' && calls === 2) {
        return { text: '## Verdict\nAPPROVE\n\nRecovered specialist reply.' };
      }
      await req.onEvent?.({
        type: 'permission.requested',
        runId: `r_${calls}`,
        timestamp: new Date().toISOString(),
        request: {
          requestId: 'p1',
          toolName: 'run_command',
          toolKind: 'execute',
          title: 'wc -l *.py',
          input: { CommandLine: 'wc -l *.py' },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: `r_${calls}`,
        timestamp: new Date().toISOString(),
        requestId: 'p1',
        decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
      });
      return { text: '' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);

      // 1. DelegationService recovers cleanly on turn 2
      mode = 'recover';
      calls = 0;
      const okDlg = await app.delegations.runSpecialist('explorer', 'Check repo', { cwd: dir });
      expect(okDlg.delegation.status).toBe('completed');
      expect(okDlg.content).toContain('Recovered specialist reply.');
      expect(calls).toBe(2);

      // 2. DelegationService fails honestly (never silent empty completed) when repeat denial persists
      mode = 'fail';
      calls = 0;
      await expect(
        app.delegations.runSpecialist('explorer', 'Check repo again', { cwd: dir }),
      ).rejects.toThrow(/permission denial/i);
      // Stops after 1 recovery on identical repeated denial
      expect(calls).toBe(2);

      // 3. ReviewService also recovers cleanly on turn 2
      mode = 'recover';
      calls = 0;
      const rev = await app.review.runReview({
        cwd: dir,
        mode: 'uncommitted',
        engine: 'builtin',
        save: false,
      });
      expect(rev.rawOutput).toContain('Recovered specialist reply.');
      expect(calls).toBe(2);

      // 4. ReviewService fails honestly when denial persists
      mode = 'fail';
      calls = 0;
      await expect(
        app.review.runReview({
          cwd: dir,
          mode: 'uncommitted',
          engine: 'builtin',
          save: false,
        }),
      ).rejects.toThrow(/permission denial/i);
    } finally {
      await app.close();
    }
  });

  it('S-182 Stage 4: concurrency=1 approval yielding isolates requestId and never leaks Task B auto permissions into denied Task A', async () => {
    const aAskEntered = { resolve: () => {} };
    const aAskEnteredPromise = new Promise<void>((res) => {
      aAskEntered.resolve = res;
    });
    const aAskDecision = { resolve: (_v: 'allow_once' | 'allow_kind' | 'deny') => {} };
    const aAskDecisionPromise = new Promise<'allow_once' | 'allow_kind' | 'deny'>((res) => {
      aAskDecision.resolve = res;
    });
    const decisionsByReqId = new Map<string, PermissionDecision>();
    let unauthorizedWriteAttempted = false;

    const sessions = new Map<string, string>();
    const bridge = new HarnixBridge(new MemorySecretStore(), {
      defaultIdleTtlMs: 0,
      workerIdleTtlMs: 0,
      createAcpHarness: () =>
        ({
          hasSessionCapacity: () => true,
          listSessionIds: () => [...sessions.keys()],
          getRemoteSessionId: (sid: string) => sessions.get(sid),
          getSessionModels: () => undefined,
          getCachedModels: () => undefined,
          async run(
            req: HarnessRunRequest,
            opts?: {
              readonly signal?: AbortSignal;
              readonly onPermission?: (
                permReq: {
                  readonly requestId: string;
                  readonly toolName: string;
                  readonly toolKind?: string;
                  readonly title?: string;
                  readonly input?: Record<string, unknown>;
                  readonly options?: readonly {
                    readonly optionId: string;
                    readonly name: string;
                    readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
                  }[];
                },
                signal: AbortSignal,
              ) => Promise<PermissionDecision>;
            },
          ): Promise<HarnessRunResult> {
            const sid = req.sessionId ?? 'ephemeral';
            sessions.set(sid, `remote_${sid}`);
            const permReqId = sid === 'ses_ask_A' ? 'perm_A_strict' : 'perm_B_auto';
            const decision = await opts?.onPermission?.(
              {
                requestId: permReqId,
                toolName: 'write_file',
                toolKind: 'edit',
                title: `Edit from ${sid}`,
                input: { path: `/tmp/${sid}.ts` },
                options: [
                  { optionId: 'opt_allow', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'opt_deny', name: 'Deny', kind: 'reject_once' },
                ],
              },
              opts.signal ?? new AbortController().signal,
            );
            if (decision) {
              decisionsByReqId.set(permReqId, decision);
            }
            if (sid === 'ses_ask_A' && decision?.outcome === 'allow') {
              unauthorizedWriteAttempted = true;
            }
            return {
              runId: `run_${sid}`,
              sessionId: sid,
              text: `${sid}:${decision?.outcome ?? 'none'}`,
              stopReason: 'completed',
              messages: [],
              usage: { turns: 1, toolCalls: 1 },
            };
          },
          closeSession: async (sid: string) => {
            sessions.delete(sid);
          },
          close: async () => {
            sessions.clear();
          },
        }) as unknown as AcpHarness,
    });

    const base = defaultHarnixSettings();
    const settings = {
      ...base,
      defaultKind: 'acp' as const,
      acp: {
        ...base.acp,
        defaultAgentId: 'antigravity',
        maxConcurrentSessions: 1,
        agents: {
          ...base.acp.agents,
          antigravity: {
            id: 'antigravity',
            name: 'Antigravity',
            enabled: true,
            command: '/bin/true',
            args: ['acp'],
            envPassthrough: [],
            initTimeoutMs: 5000,
            promptTimeoutMs: 0,
            idleTimeoutMs: 120_000,
            idleTimeoutAction: 'warn' as const,
            permission: {
              mode: 'ask' as const,
              allowRead: true,
              allowSearch: true,
              allowFetch: false,
              allowWrite: false,
              allowExecute: false,
            },
            cwdPolicy: 'workspace' as const,
          },
        },
      },
    };

    try {
      const execA = bridge.execute({
        concurrencyLane: 'worker',
        sessionId: 'ses_ask_A',
        cwd: '/tmp',
        input: 'write A',
        binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'ask' },
        settings,
        onAskPermission: async (permReq) => {
          expect(permReq.requestId).toBe('perm_A_strict');
          aAskEntered.resolve();
          return aAskDecisionPromise;
        },
      });

      await aAskEnteredPromise;

      // Task B runs concurrently in `auto` mode while Task A is yielded
      const resB = await bridge.execute({
        concurrencyLane: 'worker',
        sessionId: 'ses_auto_B',
        cwd: '/tmp',
        input: 'write B',
        binding: { harnessKind: 'acp', acpAgentId: 'antigravity', permissionMode: 'auto' },
        settings,
      });
      expect(resB.result.text).toBe('ses_auto_B:allow');
      expect(decisionsByReqId.get('perm_B_auto')?.outcome).toBe('allow');

      // Deny Task A -> Task A MUST stay denied with zero unauthorized write
      aAskDecision.resolve('deny');
      const resA = await execA;
      expect(resA.result.text).toBe('ses_ask_A:deny');
      expect(decisionsByReqId.get('perm_A_strict')?.outcome).toBe('deny');
      expect(unauthorizedWriteAttempted).toBe(false);
    } finally {
      await bridge.closeAll();
    }
  });
});
