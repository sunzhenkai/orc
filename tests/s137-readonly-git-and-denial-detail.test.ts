import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPermissionHandler, type ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  buildReadOnlyDenialRecoveryPrompt,
  executeBridgeWithPermissionRecovery,
  runChatWithPermissionRecovery,
} from '../src/app/permission-recovery.js';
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

describe('S-137: Read-only git allowlist expansion & untruncated denial detail propagation', () => {
  it('allows the exact S-18 git log -S command and expanded read-only git flags under readonly mode', async () => {
    const s18Command =
      'git -C /home/dev/work/demo-platform/core/demo-protocols log origin/main -S "DEMOFLAG_" --format="%h %ai %an %s" -- proto/sample-model/sample_context.proto';

    const allowedCommands = [
      s18Command,
      // Pickaxe & regex/search flags
      'git log -S "DEMOFLAG_" --oneline',
      'git log -SDEMOFLAG_ --oneline',
      'git log -S "-foo" --oneline',
      'git log -G "^func\\s+foo" --oneline',
      'git log -G^func --oneline',
      'git log -S "foo.*bar" --pickaxe-regex --pickaxe-all -i -E --all-match --invert-grep',
      'git log -F --fixed-strings --basic-regexp --perl-regexp --regexp-ignore-case --extended-regexp --grep "fix"',
      'git log --committer "alice" --committer=bob -n 5',
      // Traversal / diff / formatting flags
      'git log --diff-filter=AM --diff-filter AM --full-history --ancestry-path --simplify-by-decoration',
      'git log --dense --sparse --topo-order --date-order --author-date-order --parents --children --source',
      'git log --left-only --right-only --boundary --skip=5 --skip 10 --no-decorate --no-textconv',
      `git log --branches='feat/*' --remotes='origin/*' --tags='v*' --glob='refs/heads/*' --exclude='refs/stash'`,
      'git diff -M90% -C50% --find-copies=80% --find-copies-harder --break-rewrites=50%/60% -W --function-context',
      'git diff --patch --raw --ignore-blank-lines --ignore-space-at-eol --check --exit-code --relative=src --abbrev=7 --full-index',
      'git show -q --quiet -c --cc -m --root --no-commit-id HEAD',
      'git for-each-ref --sort=-committerdate --sort committerdate --format="%(refname:short)"',
      'git merge-base --is-ancestor HEAD~1 HEAD',
      'git rev-list --objects --all --count',
      'git blame --show-name --show-number --line-porcelain -L 1,20 src/a.ts',
    ];

    const onAsk = vi.fn(async () => 'allow_once' as const);
    const roHandler = buildPermissionHandler({ mode: 'readonly', onAsk });
    const sig = new AbortController().signal;
    const options = [
      { optionId: 'allow', label: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', label: 'Deny', kind: 'reject_once' as const },
    ];

    for (const cmd of allowedCommands) {
      expect(classifyReadOnlyShellCommand(cmd), cmd).toMatchObject({ allowed: true });
      expect(isSafeReadOnlyShellCommand(cmd), cmd).toBe(true);
      expect(isStrictReadOnlyShellCommand(cmd), cmd).toBe(true);
      const decision = await roHandler(
        {
          requestId: 's137-allow',
          toolName: 'run_command',
          toolKind: 'execute',
          title: cmd,
          input: { CommandLine: cmd },
          options,
        },
        sig,
      );
      expect(decision, cmd).toMatchObject({
        outcome: 'allow',
        optionId: 'allow',
        reason: 'readonly_shell_allowed',
      });
    }
    expect(onAsk).not.toHaveBeenCalled();
  });

  it('strictly rejects dangerous/mutating git flags, missing value flags, and shell loops without ever invoking onAsk in readonly mode', async () => {
    const deniedCommands = [
      'git diff --output=/tmp/x',
      'git diff --output /tmp/x',
      'git log --output=/tmp/x',
      'git diff --ext-diff',
      'git show --textconv HEAD:a.txt',
      'git log --exec=id',
      'git log --exec id',
      'git log --paginate',
      'git log -P',
      'git -c core.pager=sh log',
      'git fetch origin',
      'git push origin main',
      'git checkout main',
      'git reset --hard HEAD',
      'git clean -fd',
      'git log -S',
      'git log -G',
      'git log --diff-filter',
      'git log --committer',
      'git log --skip',
      'git for-each-ref --sort',
      'for d in a b; do echo $d; done',
      'for d in \\\n a',
    ];

    const onAsk = vi.fn(async () => 'allow_once' as const);
    const roHandler = buildPermissionHandler({ mode: 'readonly', onAsk });
    const sig = new AbortController().signal;
    const options = [
      { optionId: 'allow', label: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', label: 'Deny', kind: 'reject_once' as const },
    ];

    for (const cmd of deniedCommands) {
      expect(isSafeReadOnlyShellCommand(cmd), `safe DENY: ${cmd}`).toBe(false);
      expect(isStrictReadOnlyShellCommand(cmd), `strict DENY: ${cmd}`).toBe(false);
      const decision = await roHandler(
        {
          requestId: 's137-deny',
          toolName: 'run_command',
          toolKind: 'execute',
          title: cmd,
          input: { CommandLine: cmd },
          options,
        },
        sig,
      );
      expect(decision.outcome, `readonly DENY: ${cmd}`).toBe('deny');
      expect(decision.reason, `readonly reason: ${cmd}`).toBe('readonly_shell_denied');
    }
    expect(onAsk).not.toHaveBeenCalled();
  });

  it('propagates untruncated real denyDetail through ChatService and SessionTaskService.runTask without misdiagnosing unclosed quotes', async () => {
    const dir = await makeTempDir('orc-s137-chat-task-');
    const longSshCommand = `ssh -o BatchMode=yes build-host 'cd /home/dev/work/demo-platform/core/demo-protocols && git status -sb && ls -la proto/sample-model/sample_context.proto && echo "remote inspection complete"'`;
    const longGitOutputCommand = `git -C /home/dev/work/demo-platform/core/demo-protocols log origin/main --output=/tmp/pwn --format="%h %ai %an %s" -- proto/sample-model/sample_context.proto "extra quoted arg for length > 160"`;
    expect(longSshCommand.length).toBeGreaterThan(160);
    expect(longGitOutputCommand.length).toBeGreaterThan(160);

    const seenInputs: string[] = [];
    let callNum = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      callNum += 1;
      seenInputs.push(req.input);
      const cmd = callNum === 1 ? longSshCommand : longGitOutputCommand;
      await req.onEvent?.({
        type: 'permission.requested',
        runId: `r_${callNum}`,
        timestamp: new Date().toISOString(),
        request: {
          requestId: `req_${callNum}`,
          toolName: 'run_command',
          toolKind: 'execute',
          title: cmd,
          input: { CommandLine: cmd },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: `r_${callNum}`,
        timestamp: new Date().toISOString(),
        requestId: `req_${callNum}`,
        decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
      });
      return { text: '' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S137 denial propagation',
        goal: 'Inspect protocols',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Inspect remote',
        objective: 'Check proto history',
        roleId: 'explorer',
      });

      let thrownErr: unknown;
      try {
        await app.sessionTasks.runTask(ws.id, 'T1');
      } catch (err) {
        thrownErr = err;
      }
      expect(thrownErr).toBeInstanceOf(Error);
      const errMsg = (thrownErr as Error).message;

      // Turn 2 recovery prompt carries the true reason for longSshCommand, NOT unclosed quote
      expect(seenInputs).toHaveLength(2);
      expect(seenInputs[1]).toContain("拦截原因：命令 'ssh' 不在只读白名单中");
      expect(seenInputs[1]).not.toContain('命令存在未闭合的引号');

      // Final failure preserves prefix compatibility and includes latest real denyDetail + multi-turn summary
      expect(errMsg).toMatch(/^Execution turn returned empty output after permission denial \(/);
      expect(errMsg).toContain(
        "（拦截原因：git log 不允许选项 '--output=/tmp/pwn'；自动续跑失败，共 2 次权限拦截；首次：",
      );
      expect(errMsg).not.toContain('命令存在未闭合的引号');

      // Single-turn failure (maxRecoveries: 0) formats `（拦截原因：...）`
      callNum = 0;
      const singleSession = app.chat.createMainSession({ cwd: dir });
      const singleRes = await runChatWithPermissionRecovery(
        (opts) => app.chat.sendMessage(opts),
        { sessionId: singleSession.id, input: 'check' },
        { maxRecoveries: 0 },
      );
      expect(singleRes.failureReason).toMatch(
        /^Execution turn returned empty output after permission denial \(.+\)\.（拦截原因：命令 'ssh' 不在只读白名单中）$/u,
      );
      expect(singleRes.failureReason).not.toContain('命令存在未闭合的引号');
    } finally {
      await app.close();
    }
  });

  it('propagates untruncated real denyDetail through executeBridgeWithPermissionRecovery without misdiagnosing unclosed quotes', async () => {
    const longSshCommand = `ssh -o BatchMode=yes build-host 'cd /home/dev/work/demo-platform/core/demo-protocols && git log -n 5 --oneline && echo "this command is well over 160 characters long"'`;
    const longGitCommand = `git -C /home/dev/work/demo-platform/core/demo-protocols/packages/sample log --output=/tmp/leak --format="%h %ai %an %s" -- proto/sample-model/sample_context.proto "quoted tail"`;
    expect(longSshCommand.length).toBeGreaterThan(160);
    expect(longGitCommand.length).toBeGreaterThan(160);

    const seenInputs: string[] = [];
    let turn = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      turn += 1;
      seenInputs.push(req.input);
      const cmd = turn === 1 ? longSshCommand : longGitCommand;
      await req.onEvent?.({
        type: 'permission.requested',
        runId: `br_${turn}`,
        timestamp: new Date().toISOString(),
        request: {
          requestId: `breq_${turn}`,
          toolName: 'run_command',
          toolKind: 'execute',
          title: cmd,
          input: { CommandLine: cmd },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: `br_${turn}`,
        timestamp: new Date().toISOString(),
        requestId: `breq_${turn}`,
        decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
      });
      return { text: '' };
    });

    const baseReq: ExecuteAgentRequest = {
      sessionId: 'ses_br',
      agentMode: 'task_worker',
      cwd: '/tmp',
      input: 'inspect',
      history: [],
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o', permissionMode: 'readonly' },
      settings: {} as ExecuteAgentRequest['settings'],
    };

    let multiErr: unknown;
    try {
      await executeBridgeWithPermissionRecovery(bridge, baseReq, {
        maxRecoveries: 1,
        canRecover: () => true,
      });
    } catch (err) {
      multiErr = err;
    }
    expect(multiErr).toBeInstanceOf(Error);
    expect(seenInputs).toHaveLength(2);
    expect(seenInputs[1]).toContain("拦截原因：命令 'ssh' 不在只读白名单中");
    expect(seenInputs[1]).not.toContain('命令存在未闭合的引号');
    expect((multiErr as Error).message).toMatch(
      /^Execution turn returned empty output after permission denial \(/,
    );
    expect((multiErr as Error).message).toContain(
      "（拦截原因：git log 不允许选项 '--output=/tmp/leak'；自动续跑失败，共 2 次权限拦截；首次：",
    );
    expect((multiErr as Error).message).not.toContain('命令存在未闭合的引号');

    // Single-turn failure (maxRecoveries: 0)
    turn = 0;
    let singleErr: unknown;
    try {
      await executeBridgeWithPermissionRecovery(bridge, baseReq, { maxRecoveries: 0 });
    } catch (err) {
      singleErr = err;
    }
    expect(singleErr).toBeInstanceOf(Error);
    expect((singleErr as Error).message).toMatch(
      /^Execution turn returned empty output after permission denial \(.+\)\.（拦截原因：命令 'ssh' 不在只读白名单中）$/u,
    );
  });

  it('redacts secrets in denyDetail and does not attach denyDetail to user_denied or user_denied_dangerous', async () => {
    const dir = await makeTempDir('orc-s137-redact-');
    const secretToken = ['sk', '1234567890abcdef1234567890'].join('-');
    const secretCmd = `git log --output=https://alice:supersecret99@example.com/out --api-key=${secretToken}`;

    const reasons: Array<string | undefined> = [
      'readonly_shell_denied',
      'user_denied',
      'user_denied_dangerous:shell_rm_rf',
      'work_session_orchestration_only',
      undefined,
    ];
    let idx = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      const reason = reasons[idx++]!;
      await req.onEvent?.({
        type: 'permission.requested',
        runId: `r_${idx}`,
        timestamp: new Date().toISOString(),
        request: {
          requestId: `p_${idx}`,
          toolName: 'run_command',
          toolKind: 'execute',
          title: secretCmd,
          input: { CommandLine: secretCmd },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: `r_${idx}`,
        timestamp: new Date().toISOString(),
        requestId: `p_${idx}`,
        decision: reason ? { outcome: 'deny', reason } : { outcome: 'deny' },
      });
      return { text: 'done' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ses = app.chat.createMainSession({ cwd: dir });

      // 1. readonly_shell_denied -> redacted denyDetail present
      const r1 = await app.chat.sendMessage({ sessionId: ses.id, input: '1' });
      expect(r1.deniedPermissions?.[0]?.denyDetail).toBeDefined();
      expect(r1.deniedPermissions?.[0]?.denyDetail).toContain('[REDACTED]');
      expect(r1.deniedPermissions?.[0]?.denyDetail).not.toContain('supersecret99');
      expect(r1.deniedPermissions?.[0]?.denyDetail).not.toContain(secretToken);

      // 2. user_denied -> denyDetail omitted
      const r2 = await app.chat.sendMessage({ sessionId: ses.id, input: '2' });
      expect(r2.deniedPermissions?.[0]?.reason).toBe('user_denied');
      expect(r2.deniedPermissions?.[0]?.denyDetail).toBeUndefined();

      // 3. user_denied_dangerous -> denyDetail omitted
      const r3 = await app.chat.sendMessage({ sessionId: ses.id, input: '3' });
      expect(r3.deniedPermissions?.[0]?.reason).toBe('user_denied_dangerous:shell_rm_rf');
      expect(r3.deniedPermissions?.[0]?.denyDetail).toBeUndefined();

      // 4. work_session_orchestration_only -> redacted denyDetail present
      const r4 = await app.chat.sendMessage({ sessionId: ses.id, input: '4' });
      expect(r4.deniedPermissions?.[0]?.reason).toBe('work_session_orchestration_only');
      expect(r4.deniedPermissions?.[0]?.denyDetail).toBeDefined();
      expect(r4.deniedPermissions?.[0]?.denyDetail).not.toContain('supersecret99');

      // 5. unspecified reason -> redacted denyDetail present
      const r5 = await app.chat.sendMessage({ sessionId: ses.id, input: '5' });
      expect(r5.deniedPermissions?.[0]?.reason).toBeUndefined();
      expect(r5.deniedPermissions?.[0]?.denyDetail).toBeDefined();
      expect(r5.deniedPermissions?.[0]?.denyDetail).not.toContain('supersecret99');
    } finally {
      await app.close();
    }

    // Also verify executeBridgeWithPermissionRecovery redacts denyDetail and skips user_denied
    const baseReq: ExecuteAgentRequest = {
      sessionId: 'ses_br_redact',
      agentMode: 'task_worker',
      cwd: '/tmp',
      input: 'inspect',
      history: [],
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o', permissionMode: 'readonly' },
      settings: {} as ExecuteAgentRequest['settings'],
    };

    const redactBridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      await req.onEvent?.({
        type: 'permission.requested',
        runId: 'r_sec',
        timestamp: new Date().toISOString(),
        request: {
          requestId: 'p_sec',
          toolName: 'run_command',
          toolKind: 'execute',
          title: secretCmd,
          input: { CommandLine: secretCmd },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: 'r_sec',
        timestamp: new Date().toISOString(),
        requestId: 'p_sec',
        decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
      });
      return { text: '' };
    });

    await expect(
      executeBridgeWithPermissionRecovery(redactBridge, baseReq, { maxRecoveries: 0 }),
    ).rejects.toThrow(/拦截原因：.*\[REDACTED\]/);
    try {
      await executeBridgeWithPermissionRecovery(redactBridge, baseReq, { maxRecoveries: 0 });
    } catch (err) {
      expect((err as Error).message).not.toContain('supersecret99');
      expect((err as Error).message).not.toContain(secretToken);
    }

    const userDeniedBridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      await req.onEvent?.({
        type: 'permission.requested',
        runId: 'r_ud',
        timestamp: new Date().toISOString(),
        request: {
          requestId: 'p_ud',
          toolName: 'run_command',
          toolKind: 'execute',
          title: secretCmd,
          input: { CommandLine: secretCmd },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: 'r_ud',
        timestamp: new Date().toISOString(),
        requestId: 'p_ud',
        decision: { outcome: 'deny', reason: 'user_denied' },
      });
      return { text: '' };
    });
    try {
      await executeBridgeWithPermissionRecovery(userDeniedBridge, baseReq, { maxRecoveries: 0 });
    } catch (err) {
      expect((err as Error).message).not.toContain('拦截原因：');
    }
  });

  it('appends denyDetail in WorkSessionRunner recovery summary while preserving reason tags, and skips fallback classification for truncated commandSummary without denyDetail', async () => {
    // 1. Manual truncated commandSummary without denyDetail must NOT misdiagnose unclosed quote
    const truncatedPrompt = buildReadOnlyDenialRecoveryPrompt(
      [
        {
          requestId: 'req_trunc',
          toolName: 'run_command',
          commandSummary: `ssh -o BatchMode=yes build-host 'cd /some/very/long/path/that/was/truncated/mid/quote…`,
          reason: 'readonly_shell_denied',
        },
      ],
      'Execution turn returned empty output after permission denial.',
    );
    expect(truncatedPrompt).not.toContain('命令存在未闭合的引号');
    expect(truncatedPrompt).not.toContain('拦截原因：');

    // Non-truncated commandSummary without denyDetail still falls back cleanly
    const untruncatedPrompt = buildReadOnlyDenialRecoveryPrompt(
      [
        {
          requestId: 'req_short',
          toolName: 'run_command',
          commandSummary: 'python3 -c "print(1)"',
          reason: 'readonly_shell_denied',
        },
      ],
      'Execution turn returned empty output after permission denial.',
    );
    expect(untruncatedPrompt).toContain("拦截原因：命令 'python3' 不在只读白名单中");

    // Non-truncated short command with user_denied must NOT fall back to readonly denial reason
    const userDeniedPrompt = buildReadOnlyDenialRecoveryPrompt(
      [
        {
          requestId: 'req_user_denied',
          toolName: 'run_command',
          commandSummary: 'python3 -c "print(1)"',
          reason: 'user_denied',
        },
      ],
      'Execution turn returned empty output after permission denial.',
    );
    expect(userDeniedPrompt).not.toContain('拦截原因：');

    // Fallback check.detail must also be redacted when commandSummary contains credentials
    const redactedFallbackPrompt = buildReadOnlyDenialRecoveryPrompt(
      [
        {
          requestId: 'req_redact_fallback',
          toolName: 'run_command',
          commandSummary: 'git log --output=https://alice:supersecret99@example.com/out',
          reason: 'readonly_shell_denied',
        },
      ],
      'Execution turn returned empty output after permission denial.',
    );
    expect(redactedFallbackPrompt).toContain('拦截原因：');
    expect(redactedFallbackPrompt).toContain('[REDACTED]');
    expect(redactedFallbackPrompt).not.toContain('supersecret99');

    // 2. WorkSessionRunner appends （denyDetail） after [work_session_orchestration_only]
    const dir = await makeTempDir('orc-s137-ws-runner-');
    const longSsh = `ssh -o BatchMode=yes build-host 'cd /home/dev/work/demo-platform/core/demo-protocols/packages/sample && git status -sb && echo "very long remote command over 160 characters"'`;
    const seenInputs: string[] = [];
    let wsTurn = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      wsTurn += 1;
      seenInputs.push(req.input);
      if (wsTurn === 1) {
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'ws_r1',
          timestamp: new Date().toISOString(),
          request: {
            requestId: 'ws_p1',
            toolName: 'run_command',
            toolKind: 'execute',
            title: longSsh,
            input: { CommandLine: longSsh },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'ws_r1',
          timestamp: new Date().toISOString(),
          requestId: 'ws_p1',
          decision: { outcome: 'deny', reason: 'work_session_orchestration_only' },
        });
        return { text: '' };
      }
      return { text: '已改用只读工具完成排查。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const handle = await app.workSessionRunner.dispatchTurn({
        cwd: dir,
        input: '检查远端仓库状态',
        title: 'S137 WS recovery',
      });
      const finished = await handle.promise;
      expect(finished.outcome).toBe('completed');
      expect(seenInputs).toHaveLength(2);
      expect(seenInputs[1]).toContain(
        "[work_session_orchestration_only]（命令 'ssh' 不在只读白名单中）",
      );
      expect(seenInputs[1]).not.toContain('命令存在未闭合的引号');
    } finally {
      await app.close();
    }
  });
});
