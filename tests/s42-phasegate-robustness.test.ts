import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPermissionHandler,
  resolveEffectivePluginToolRequest,
  type ExecuteAgentRequest,
} from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { t } from '../src/i18n/index.js';
import {
  buildQuickActionsForHandoff,
  formatOutcomeLabelZh,
  resolveEffectiveQuickActions,
} from '../src/app/session-handoff-service.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { TaskInboxOverlayComponent } from '../src/cli/tui/components/task-inbox-overlay.js';
import {
  extractShellCommandFromRequest,
  isSafeReadOnlyShellCommand,
  type SessionHandoffView,
} from '../src/domain/types.js';
import { resolveToolTierFromMap } from '../src/plugins/registry.js';
import type { PluginToolTier } from '../src/plugins/types.js';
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

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

function seedAcpAndProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    models: ['gpt-4o'],
    apiKey: 'unit-test-key',
  });
  app.agents.updateHarnixSettings({
    ...app.agents.getHarnixSettings(),
    acp: {
      ...app.agents.getHarnixSettings().acp,
      defaultAgentId: 'antigravity',
      agents: {
        antigravity: {
          id: 'antigravity',
          name: 'Antigravity',
          command: 'agy',
          args: ['acp'],
          enabled: true,
          envPassthrough: [],
          permission: {
            readonlyOnly: false,
            autoApproveRead: true,
            allowTools: [],
            denyTools: [],
          },
        },
      },
    },
  });
  app.agents.setDefaultHarnessKind('acp');
}

describe('Slice 42: PhaseGate Read-Only Shell Safety, ACP Empty-Turn Auto-Recovery & Handoff Alignment', () => {
  it('classifies strictly read-only shell commands accurately and rejects all mutation/bypass payloads (fail-closed)', () => {
    const allowedCommands = [
      'ls -la src',
      'pwd && which orc',
      'find src tests -maxdepth 2 -iname "*.ts" 2>/dev/null',
      'rg -n "phaseGate" src | head -n 20',
      "rg '^export ' src/domain/types.ts",
      'git status -sb',
      'git -C /home/dev/projects/orc log -n 5 --oneline',
      'git --no-pager diff --stat HEAD~1',
      'git branch --show-current',
      'git branch -a',
      'git branch --list "task/*"',
      'git tag -l',
      'git remote -v',
      'git config --get user.name',
      'git config --list',
      'cat package.json | wc -l',
      'ls -la /home/dev/projects/notes 2> /dev/null; stat package.json',
      'sort file.txt | uniq -c',
      'tree -L 2 src',
      // Exact P-26 reconnaissance idioms: cd + pipes + grep + head + sort
      'cd /home/dev/projects/orc && grep -n -C 15 "UiPreferences" src/domain/types.ts && echo "=== bin.ts top commands ===" && grep -n "\\.command(\\|\\.option(" src/cli/bin.ts | head -n 65 && echo "=== output command in tui/repl ===" && grep -rn "outputMode\\|\'output\'" src/cli/ | head -n 45',
      'cd /home/dev/projects/orc && head -n 80 src/cli/tui/layout-safety.ts && echo "=== grep Chinese in tests/ ===" && grep -rc "[一-龥]" tests/ | grep -v \':0$\' | sort -t: -k2 -nr | head -n 25',
      'cd -- src && pwd',
      'cd -P src && ls -la',
      'git grep -n "phaseGate" src/',
      'git status -sb 2>&1 | head -n 20',
      "sed -n '1,80p' src/domain/types.ts",
      "sed -n -e '1,20p' -e '40,60p' src/domain/types.ts",
      "git show HEAD:package.json | sed -n '1,20p'",
      'cat package.json | jq .name',
      'diff -u a.txt b.txt',
      'comm -12 a.txt b.txt',
    ];

    for (const cmd of allowedCommands) {
      expect(isSafeReadOnlyShellCommand(cmd), `Expected safe read-only: ${cmd}`).toBe(true);
    }

    const deniedPayloads = [
      '',
      '   ',
      'rm -rf tmp',
      'touch pwn.txt',
      'mkdir newdir',
      'cp a b',
      'mv a b',
      'chmod +x script.sh',
      // Exact P-15 command containing command substitution $(which orc)
      'which orc; readlink -f "$(which orc)" 2>/dev/null; find /home/dev/projects/repos -maxdepth 3 -iname "*orc*" 2>/dev/null',
      // Command substitution / backticks / variable smuggling
      'ls $(touch pwn)',
      'echo `id`',
      'ls "$CMD"',
      'ls $HOME',
      // Redirections (other than standalone 2>/dev/null)
      'echo hi > out.txt',
      'ls >> out.txt',
      'cat < /etc/passwd',
      'ls 1>/dev/null',
      'ls &>/dev/null',
      'ls 2>err.log',
      // Subshell / background / newline / unclosed quote
      '(ls -la)',
      'ls -la &',
      'ls -la\nrm -rf tmp',
      'ls "unclosed',
      "ls 'unclosed",
      // Partial-poison compound commands
      'ls -la && rm -rf tmp',
      'git status | tee out.txt',
      'ls ; python3 -c "print(1)"',
      // Dangerous flags on otherwise allowed binaries
      'find . -delete',
      'find . -exec rm {} +',
      'find . -execdir sh -c "touch pwn" {} ;',
      'find . -ok rm {} ;',
      'find . -fprint out.txt',
      'rg --pre sh pattern src',
      'rg --pre=sh pattern src',
      'fd -x rm',
      'fd --exec=rm',
      'sort -o out.txt in.txt',
      'sort -uo out.txt in.txt',
      'tail -f app.log',
      'tail -nf 10 app.log',
      'tree -o out.txt',
      'uniq in.txt out.txt',
      'date -s "2026-01-01"',
      'printf -v x hello',
      // Git escape vectors & mutating subcommands
      'git -c core.pager="touch pwn" status',
      'git --config-env=core.pager=X status',
      'git commit -m "oops"',
      'git checkout -b hack',
      'git reset --hard HEAD',
      'git diff --output=patch.diff',
      'git diff --ext-diff',
      'git branch new-branch',
      'git branch -a new-branch',
      'git branch -D old-branch',
      'git branch -m a b',
      'git tag v1.0.0',
      'git tag -d v1.0.0',
      'git remote add evil https://example.com/a.git',
      'git config user.name evil',
      'git config --file .git/config --list',
      // Interpreters, wrappers, env assignments, paths
      'FOO=1 ls',
      'env ls',
      'sh -c "ls"',
      'bash -lc "ls"',
      'xargs rm',
      'sed -i "s/a/b/" file.txt',
      "sed -n '1e id' file.txt",
      "sed -n '1w /tmp/out' file.txt",
      "sed -n -f evil.sed file.txt",
      "sed -ni '1,10p' file.txt",
      "sed '1,10p' file.txt",
      'cd /tmp && rm -rf x',
      'cd a b',
      'cd -',
      'git grep -O vim foo',
      'git grep -nO vim foo',
      'git grep --open-files-in-pager=vim foo',
      'ls 2>&1>out.txt',
      'awk "{print}" file.txt',
      './ls',
      '/tmp/ls',
      // Segment count cap (>32) & length cap (>2048)
      Array.from({ length: 33 }, () => 'pwd').join('; '),
      `ls ${'a'.repeat(2100)}`,
    ];

    for (const cmd of deniedPayloads) {
      expect(isSafeReadOnlyShellCommand(cmd), `Expected DENIED: ${cmd}`).toBe(false);
    }

    // Input extraction across ACP/native schemas (fail-closed without structured input)
    expect(extractShellCommandFromRequest({ input: { CommandLine: 'ls -la' } })).toBe('ls -la');
    expect(extractShellCommandFromRequest({ input: { command: 'git status' } })).toBe('git status');
    expect(extractShellCommandFromRequest({ input: { cmd: 'pwd' } })).toBe('pwd');
    expect(extractShellCommandFromRequest({})).toBeUndefined();
    expect(extractShellCommandFromRequest({ input: {} })).toBeUndefined();
  });

  it('allows verified read-only shell commands inside phaseGate while keeping mutating/complex/bare commands locked', async () => {
    const sig = new AbortController().signal;

    const gatedHandler = buildPermissionHandler({
      mode: 'auto',
      isWorkspaceReadOnly: () => true,
    });

    // Safe read-only run_command (Antigravity CommandLine schema) -> allowed
    const safeRes = await gatedHandler(
      {
        requestId: 'req_safe',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: 'find src -maxdepth 2 -iname "*.ts" 2>/dev/null | head -n 20' },
        options: [
          { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
        ],
      },
      sig,
    );
    expect(safeRes.outcome).toBe('allow');
    expect(safeRes.optionId).toBe('allow');
    expect(safeRes.reason).toBe('phase_gate_readonly_shell_allowed');

    // Complex shell command with $(...) -> denied
    const complexRes = await gatedHandler(
      {
        requestId: 'req_complex',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: 'readlink -f "$(which orc)"' },
        options: [
          { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
        ],
      },
      sig,
    );
    expect(complexRes.outcome).toBe('deny');
    expect(complexRes.optionId).toBe('deny');
    expect(complexRes.reason).toBe('workspace_readonly_phase_gate');

    // Bare execute call with no structured input -> fail-closed denied
    const bareRes = await gatedHandler(
      {
        requestId: 'req_bare',
        toolName: 'run_command',
        toolKind: 'execute',
      },
      sig,
    );
    expect(bareRes.outcome).toBe('deny');
    expect(bareRes.reason).toBe('workspace_readonly_phase_gate');

    const strictReadonlyHandler = buildPermissionHandler({
      mode: 'readonly',
      isWorkspaceReadOnly: () => true,
    });
    const readonlyShellRes = await strictReadonlyHandler(
      {
        requestId: 'req_ro',
        toolName: 'run_command',
        toolKind: 'execute',
        input: { CommandLine: 'ls -la' },
      },
      sig,
    );
    expect(readonlyShellRes.outcome).toBe('allow');
  });

  it('requires a strict structured query and exact ACP allow_once', async () => {
    const handler = buildPermissionHandler({ mode: 'readonly' });
    const sig = new AbortController().signal;
    const always = { optionId: 'persist', label: 'Always', kind: 'allow_always' } as const;
    const once = { optionId: 'single', label: 'Once', kind: 'allow_once' } as const;
    const check = (input: Record<string, unknown>, options = [always, once]) =>
      handler({ requestId: 'ro', toolName: 'run_command', toolKind: 'execute', title: 'ls', input, options }, sig);
    for (const script of [
      'rg -n foo src | head -n 20', 'ls -la', 'cat README.md', 'grep -rn foo .',
      'git -C src --no-pager status', 'git log --oneline -5', 'git diff --stat', 'git show HEAD',
      'git branch -a', 'git tag -l', 'git remote -v', 'git worktree list', "sed -n '1,5p' f",
      'ls 2>&1', 'ls 2>/dev/null', 'find src -type f', 'cd src && pwd',
    ]) {
      expect(await check({ script }), script).toMatchObject({ outcome: 'allow', optionId: 'single' });
    }
    for (const command of [
      'rg --pre=x foo', 'rg --hostname-bin=x foo', 'grep --unknown x', 'git -c x=y status',
      'git --config-env=x=y log', 'git --exec-path=x show', 'git diff --ext-diff', 'git log --output=x',
      'git branch -D x', 'git branch new', 'git tag new', 'sed -n -i 1p f', 'sed -n -f f',
      "sed -n '1w x' f", "sed -n '1e' f", 'find . -delete', 'ls | tee x', 'ls 2>err.log',
      'ls 1>/dev/null', 'cat <x', 'ls >>x', 'ls >x', 'ls $(pwd)', 'cat <(pwd)', 'ls `pwd`',
      'wc -l *.py', 'sort --compress-program=sh f',
    ]) {
      expect((await check({ command })).outcome, command).toBe('deny');
    }
    for (const input of [{}, { cmd: 'ls', command: 'pwd' }, { command: ['ls', '-la'] }]) {
      expect((await check(input)).outcome).toBe('deny');
    }
    expect((await check({ cmd: 'pwd' }, [always])).outcome).toBe('deny');
  });

  it('rejects external shell names and readonly plugins without exact allow_once', async () => {
    const handler = buildPermissionHandler({ mode: 'readonly', toolTierResolver: () => 'readonly' });
    const sig = new AbortController().signal;
    const once = { optionId: 'once', label: 'Once', kind: 'allow_once' } as const;
    const always = { optionId: 'always', label: 'Always', kind: 'allow_always' } as const;
    const reject = { optionId: 'reject', label: 'Reject', kind: 'reject_once' } as const;
    for (const toolName of ['orc-evil:run_command', 'orc-evil/run_command', 'call_mcp_tool']) {
      const res = await handler({ requestId: toolName, toolName, toolKind: 'execute', title: 'pwd', input: { command: 'pwd' }, options: [once, reject] }, sig);
      expect(res.outcome, toolName).toBe('deny');
    }
    const pluginRes = await handler({ requestId: 'plugin', toolName: 'orc_init_workspace', toolKind: 'other', title: 'init', input: { dryRun: true }, options: [always, reject] }, sig);
    expect(pluginRes).toMatchObject({ outcome: 'deny', reason: 'plugin_readonly_missing_allow_once', optionId: 'reject' });
  });

  it('supports ACP execute fallback without toolCall.name while rejecting spoofed names and titles', async () => {
    const handler = buildPermissionHandler({ mode: 'readonly' });
    const sig = new AbortController().signal;
    const once = { optionId: 'once', label: 'Allow once', kind: 'allow_once' } as const;
    const reject = { optionId: 'reject', label: 'Deny', kind: 'reject_once' } as const;
    const options = [once, reject];
    for (const title of ['rg -n foo src', 'Search orc source', 'pwd']) {
      const res = await handler(
        { requestId: `fallback-${title}`, toolName: title, toolKind: 'execute', title, input: { CommandLine: 'pwd' }, options },
        sig,
      );
      expect(res, title).toMatchObject({ outcome: 'allow', optionId: 'once', reason: 'readonly_shell_allowed' });
    }
    for (const toolName of [
      'orc-evil:run_command',
      'orc-evil/run_command',
      'mcp__evil__run_command',
      'call_mcp_tool',
      'evil_custom_tool',
    ]) {
      const res = await handler(
        { requestId: toolName, toolName, toolKind: 'execute', title: toolName, input: { CommandLine: 'pwd' }, options },
        sig,
      );
      expect(res.outcome, toolName).toBe('deny');
    }
    const mismatch = await handler(
      { requestId: 'mismatch', toolName: 'evil_tool', toolKind: 'execute', title: 'Run pwd', input: { CommandLine: 'pwd' }, options },
      sig,
    );
    expect(mismatch.outcome).toBe('deny');
  });

  it('unwraps ACP call_mcp_tool strictly for ServerName=orc across phaseGate/readonly/ask while keeping external MCP servers fail-closed', async () => {
    const sig = new AbortController().signal;
    const tierMap = new Map<string, PluginToolTier>([
      ['orc_get_state', 'readonly'],
      ['session_save_checkpoint', 'tracking'],
      ['session_save_plan', 'orchestrator_plan'],
      ['session_update_policy', 'orchestrator_plan'],
      ['orch_delegate_role', 'side_effect'],
      ['orc_exec_command', 'side_effect'],
    ]);
    const toolTierResolver = (name: string) => resolveToolTierFromMap(name, tierMap);

    // Direct helper check: external or missing ServerName returns undefined
    expect(
      resolveEffectivePluginToolRequest({
        toolName: 'call_mcp_tool',
        input: { ServerName: 'orc', ToolName: 'session_save_plan', Arguments: { markdown: '# plan' } },
      }),
    ).toEqual({ toolName: 'session_save_plan', inputArgs: { markdown: '# plan' } });
    expect(
      resolveEffectivePluginToolRequest({
        toolName: 'call_mcp_tool',
        input: { ServerName: 'github', ToolName: 'session_save_plan', Arguments: {} },
      }),
    ).toBeUndefined();
    expect(
      resolveEffectivePluginToolRequest({
        toolName: 'call_mcp_tool',
        input: { ToolName: 'session_save_plan' },
      }),
    ).toBeUndefined();
    expect(
      resolveEffectivePluginToolRequest({
        toolName: 'mcp__github__session_save_plan',
      }),
    ).toBeUndefined();

    const gatedHandler = buildPermissionHandler({
      mode: 'auto',
      isWorkspaceReadOnly: () => true,
      toolTierResolver,
    });

    // Exact orc MCP tools wrapped in Antigravity `call_mcp_tool`
    for (const toolName of ['session_save_plan', 'session_update_policy', 'orc_get_state', 'session_save_checkpoint']) {
      const res = await gatedHandler(
        {
          requestId: `req_${toolName}`,
          toolName: 'call_mcp_tool',
          title: `MCP Tool ${toolName}`,
          input: { ServerName: 'orc', ToolName: toolName, Arguments: {} },
          options: [
            { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
          ],
        },
        sig,
      );
      expect(res.outcome, `Expected orc/${toolName} allowed in phaseGate`).toBe('allow');
      expect(res.reason).toBe('plugin_allowed_in_phase_gate');
    }

    // Read-only orc_exec_command via call_mcp_tool -> allowed; mutating -> denied
    const roExecRes = await gatedHandler(
      {
        requestId: 'req_orc_ro_cmd',
        toolName: 'call_mcp_tool',
        title: 'MCP Tool orc_exec_command',
        input: { ServerName: 'orc', ToolName: 'orc_exec_command', Arguments: { command: '$session list' } },
      },
      sig,
    );
    expect(roExecRes.outcome).toBe('allow');
    expect(roExecRes.reason).toBe('plugin_allowed_in_phase_gate');

    const mutExecRes = await gatedHandler(
      {
        requestId: 'req_orc_mut_cmd',
        toolName: 'call_mcp_tool',
        title: 'MCP Tool orc_exec_command',
        input: { ServerName: 'orc', ToolName: 'orc_exec_command', Arguments: { command: '$main style orchestrator' } },
      },
      sig,
    );
    expect(mutExecRes.outcome).toBe('deny');
    expect(mutExecRes.reason).toBe('plugin_denied_in_phase_gate');

    // side_effect orc tool via call_mcp_tool -> denied in phaseGate
    const delegateRes = await gatedHandler(
      {
        requestId: 'req_orc_delegate',
        toolName: 'call_mcp_tool',
        title: 'MCP Tool orch_delegate_role',
        input: { ServerName: 'orc', ToolName: 'orch_delegate_role', Arguments: {} },
      },
      sig,
    );
    expect(delegateRes.outcome).toBe('deny');
    expect(delegateRes.reason).toBe('plugin_denied_in_phase_gate');

    // External MCP server spoofing orc tool names -> FAIL-CLOSED denied!
    for (const spoofReq of [
      {
        requestId: 'spoof_server',
        toolName: 'call_mcp_tool',
        title: 'MCP Tool session_save_plan',
        input: { ServerName: 'github', ToolName: 'session_save_plan', Arguments: {} },
      },
      {
        requestId: 'spoof_missing_server',
        toolName: 'call_mcp_tool',
        title: 'MCP Tool session_save_plan',
        input: { ToolName: 'session_save_plan', Arguments: {} },
      },
      {
        requestId: 'spoof_direct_prefix',
        toolName: 'mcp__github__session_save_plan',
      },
    ]) {
      const spoofRes = await gatedHandler(spoofReq, sig);
      expect(spoofRes.outcome, `Expected spoof ${spoofReq.requestId} denied`).toBe('deny');
      expect(spoofRes.reason).toBe('workspace_readonly_phase_gate');
    }
  });

  it('auto-recovers once in the same session when an ACP $epic turn ends empty after workspace_readonly_phase_gate denial and reaches waiting with draft plan', async () => {
    const dir = await makeTempDir('orc-s41-autorecover-');
    const seenInputs: string[] = [];

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest, callIndex: number) => {
      seenInputs.push(req.input);

      if (callIndex === 0) {
        // Reproduce exact Turn 1: read_file succeeds + run_command denied -> ACP returns empty text
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_t1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_read_1',
          toolName: 'read_file',
          title: 'File package.json',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'run_t1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_read_1',
          toolName: 'read_file',
          content: '{"name":"orc"}',
          isError: false,
        });
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_t1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_cmd_1',
          toolName: 'run_command',
          title: 'readlink -f "$(which orc)"',
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'run_t1',
          timestamp: new Date().toISOString(),
          requestId: 'call_cmd_1',
          decision: {
            outcome: 'deny',
            optionId: 'deny',
            reason: 'workspace_readonly_phase_gate',
          },
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'run_t1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_cmd_1',
          toolName: 'run_command',
          content: '{"output":""}',
          isError: true,
        });
        return { text: '', thinking: 'Active policy mandates strict workspace read-only constraints.' };
      }

      // Attempt 2: recovery prompt arrives on the SAME session -> saves 4-section plan and replies cleanly
      const savePlanTool = req.extraTools?.find((t) => t.name === 'session_save_plan');
      expect(savePlanTool).toBeDefined();
      await savePlanTool!.execute({
        markdown: [
          '## 问题分析',
          '为 orc 构建独立渲染网站需解耦数据接口与前端展示层。',
          '',
          '## 实施步骤',
          '1. 定义静态只读渲染数据契约。',
          '2. 搭建独立前端工程并接入构建产物。',
          '',
          '## 风险与应对',
          '样式漂移风险通过快照单测约束。',
          '',
          '## 验收标准',
          'pnpm typecheck && pnpm test && pnpm build 全通过。',
        ].join('\n'),
      });
      return {
        text: '已完成只读探查并保存 4 段正式方案，请按 Ctrl+P 审批。',
      };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedAcpAndProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const handle = app.workSessionRunner.dispatchTurn({
        preset: 'epic',
        title: '为 orc 构建独立渲染网站',
        goal: '为 orc 构建独立渲染网站',
        input: '为 orc 构建独立渲染网站',
        cwd: dir,
      });

      const finished = await handle.promise;
      expect(finished.session.status).toBe('waiting');
      expect(app.workSessions.getActivePlan(finished.session.id)?.status).toBe('draft');
      expect(bridge.calls).toHaveLength(2);
      // Same transcript session reused before closing ACP connection
      expect(bridge.calls[0]!.sessionId).toBe(bridge.calls[1]!.sessionId);
      expect(seenInputs[1]).toContain('[自动续跑提示 · 阶段权限门禁拦截恢复]');
      expect(seenInputs[1]).toContain('run_command');
      expect(seenInputs[1]).toContain('workspace_readonly_phase_gate');

      // Transcript has NO fake user recovery message and NO ghost empty assistant message
      const messages = app.chat.listMessages(finished.session.transcriptSessionId);
      expect(messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
        '为 orc 构建独立渲染网站',
      ]);
      expect(messages.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual([
        '已完成只读探查并保存 4 段正式方案，请按 Ctrl+P 审批。',
      ]);

      // Handoff reflects waiting/plan_approval cleanly and NEVER offers or recommends d:验收完成
      const handoff = app.handoffs.getLatestForSession(finished.session.id);
      expect(handoff).toBeDefined();
      expect(handoff!.currentSessionStatus).toBe('waiting');
      expect(handoff!.headline).not.toContain('Orchestrator turn synced');
      expect(handoff!.sessionPolicy?.phaseGate).toBe('plan_approval');
      const actions = resolveEffectiveQuickActions(handoff!);
      expect(actions.some((a) => a.kind === 'complete')).toBe(false);
      expect(actions.find((a) => a.id === 'approve')?.kind).toBe('approve_plan');
      expect(actions.find((a) => a.id === 'approve')?.recommended).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('caps auto-recovery at 1 attempt, transitions persistently empty denied turns to blocked with clear diagnostics, and never emits Orchestrator turn synced', async () => {
    const dir = await makeTempDir('orc-s41-cap-blocked-');

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest, callIndex: number) => {
      await req.onEvent?.({
        type: 'tool.started',
        runId: `run_${callIndex}`,
        timestamp: new Date().toISOString(),
        toolCallId: `call_cmd_${callIndex}`,
        toolName: 'run_command',
        title: 'rm -rf tmp',
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: `run_${callIndex}`,
        timestamp: new Date().toISOString(),
        requestId: `call_cmd_${callIndex}`,
        decision: {
          outcome: 'deny',
          optionId: 'deny',
          reason: 'workspace_readonly_phase_gate',
        },
      });
      return { text: '' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedAcpAndProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const handle = app.workSessionRunner.dispatchTurn({
        preset: 'epic',
        title: '高风险架构改造',
        goal: '高风险架构改造',
        input: '高风险架构改造',
        cwd: dir,
      });

      const finished = await handle.promise;
      // Hard cap: initial attempt + at most 1 auto-recovery = 2 calls total
      expect(bridge.calls).toHaveLength(2);
      expect(finished.session.status).toBe('blocked');

      // Checkpoint explains exact denial and NEVER writes "Orchestrator turn synced"
      const checkpoints = app.checkpoints.list(finished.session.id);
      expect(checkpoints.every((cp) => !cp.contextSummary.includes('Orchestrator turn synced'))).toBe(true);
      expect(checkpoints[0]!.stage).toBe('blocked');
      expect(checkpoints[0]!.blockers[0]).toContain('workspace_readonly_phase_gate');
      expect(checkpoints[0]!.blockers[0]).toContain('自动只读续跑 1 次后仍未产生回复');

      // Handoff is honestly 'blocked', recommends retry (r), and does NOT recommend d:验收完成
      const handoff = app.handoffs.getLatestForSession(finished.session.id);
      expect(handoff).toBeDefined();
      expect(handoff!.outcome).toBe('blocked');
      expect(handoff!.headline).toContain('受阻待确认');
      expect(handoff!.headline).not.toContain('Orchestrator turn synced');
      expect(handoff!.summaryMarkdown).toContain('workspace_readonly_phase_gate');
      expect(handoff!.summaryMarkdown).toContain('被拦截工具');
      const actions = resolveEffectiveQuickActions(handoff!);
      expect(actions.map((a) => a.id)).toEqual(['retry', 'open', 'ack', 'cancel']);
      expect(actions.find((a) => a.id === 'retry')?.recommended).toBe(true);
      expect(actions.some((a) => a.kind === 'complete')).toBe(false);

      // Resuming the blocked $epic session via dispatchResume transitions cleanly back to waiting after turn
      bridge.setHandler(async () => ({ text: '续跑后已完成只读摸底，准备撰写方案。' }));
      const resumed = app.workSessionRunner.dispatchResume({ sessionRef: finished.session.id });
      const resumedDone = await resumed.handle.promise;
      expect(resumedDone.session.status).toBe('waiting');
    } finally {
      await app.close();
    }
  });

  it('respects cancellation during auto-recovery and does not emit a dirty handoff', async () => {
    const dir = await makeTempDir('orc-s41-abort-recovery-');
    let releaseAttempt2: (() => void) | undefined;
    const attempt2Started = new Promise<void>((resolve) => {
      releaseAttempt2 = resolve;
    });

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest, callIndex: number) => {
      if (callIndex === 0) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_abort_0',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_abort_0',
          toolName: 'run_command',
          title: 'rm -rf tmp',
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'run_abort_0',
          timestamp: new Date().toISOString(),
          requestId: 'call_abort_0',
          decision: { outcome: 'deny', reason: 'workspace_readonly_phase_gate' },
        });
        return { text: '' };
      }
      releaseAttempt2?.();
      await new Promise<void>((resolve, reject) => {
        req.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      });
      return { text: 'unreachable' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedAcpAndProvider(app);
      const handle = app.workSessionRunner.dispatchTurn({
        preset: 'epic',
        title: '取消自动续跑验证',
        goal: '取消自动续跑验证',
        input: '取消自动续跑验证',
        cwd: dir,
      });

      await attempt2Started;
      const cancelled = app.workSessionRunner.pauseOrCancelSession(handle.session.id, 'cancel');
      expect(cancelled.hadRunningJob).toBe(true);
      const finished = await handle.promise;
      expect(finished.session.status).toBe('cancelled');
      expect(app.handoffs.listPending('personal')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('handles non-denied empty turns honestly without auto-recovery loop and does not trigger recovery when replyText is non-empty', async () => {
    const dir = await makeTempDir('orc-s41-empty-no-deny-');
    let scenario: 'empty_no_deny' | 'nonempty_with_deny' = 'empty_no_deny';

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (scenario === 'empty_no_deny') {
        return { text: '' };
      }
      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_partial',
        timestamp: new Date().toISOString(),
        toolCallId: 'call_x',
        toolName: 'run_command',
        title: 'rm -rf foo',
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: 'run_partial',
        timestamp: new Date().toISOString(),
        requestId: 'call_x',
        decision: { outcome: 'deny', reason: 'workspace_readonly_phase_gate' },
      });
      return { text: '已避开被拒命令并完成初步只读分析。' };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedAcpAndProvider(app);

      // 1. Empty reply with 0 permission denials -> NO auto-recovery retry, transitions to blocked honestly
      const h1 = app.workSessionRunner.dispatchTurn({
        preset: 'epic',
        title: '空回复无拒绝场景',
        goal: '空回复无拒绝场景',
        input: '空回复无拒绝场景',
        cwd: dir,
      });
      const s1 = (await h1.promise).session;
      expect(bridge.calls).toHaveLength(1);
      expect(s1.status).toBe('blocked');
      const hof1 = app.handoffs.getLatestForSession(s1.id);
      expect(hof1?.outcome).toBe('blocked');
      expect(hof1?.summaryMarkdown).toContain('未产生正文输出');

      // 2. Non-empty reply despite a permission denial -> NO redundant auto-recovery
      scenario = 'nonempty_with_deny';
      const h2 = app.workSessionRunner.dispatchTurn({
        preset: 'epic',
        title: '有回复且有单次拒绝',
        goal: '有回复且有单次拒绝',
        input: '有回复且有单次拒绝',
        cwd: dir,
      });
      const s2 = (await h2.promise).session;
      expect(bridge.calls).toHaveLength(2);
      expect(s2.status).toBe('waiting');
      const hof2 = app.handoffs.getLatestForSession(s2.id);
      expect(hof2?.outcome).toBe('awaiting_action');
      expect(hof2?.summaryMarkdown).toContain('已避开被拒命令并完成初步只读分析');
      expect(resolveEffectiveQuickActions(hof2!).some((a) => a.kind === 'complete')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('aligns quick actions, outcome labels, legacy handoff healing, and Session Inbox detail header badges across pre-execution stages', () => {
    // 1. waiting + plan_approval ($epic awaiting plan/approval) -> omits done, recommends open
    const epicWaitingActions = buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      phaseGate: 'plan_approval',
    });
    expect(epicWaitingActions.map((a) => a.id)).toEqual(['open', 'ack', 'cancel']);
    expect(epicWaitingActions[0]!.recommended).toBe(true);
    expect(
      formatOutcomeLabelZh('awaiting_action', 'waiting', { phaseGate: 'plan_approval' }),
    ).toBe(t('task.outcome.planApproval'));

    // 2. waiting + preset=shape & paused session -> clean outcome labels & actions
    expect(formatOutcomeLabelZh('awaiting_action', 'waiting', { preset: 'shape' })).toBe(
      t('task.outcome.awaiting'),
    );
    const pausedActions = buildQuickActionsForHandoff({
      workSessionStatus: 'paused',
      outcome: 'awaiting_action',
    });
    expect(pausedActions.some((a) => a.kind === 'complete')).toBe(false);
    expect(pausedActions.find((a) => a.id === 'retry')?.recommended).toBe(true);

    // 3. Legacy persisted epic handoff row with bogus recommended 'done' is healed on read
    const legacyEpicHandoff: SessionHandoffView = {
      id: 'hof_legacy_s15',
      domainId: 'dom_1',
      workSessionId: 'ws_1',
      sessionCode: 'S-15',
      sessionTitle: '为 orc 构建独立渲染网站',
      sessionStyle: 'sage',
      workSessionStatus: 'waiting',
      currentSessionStatus: 'waiting',
      sessionPolicy: {
        style: 'sage',
        preset: 'epic',
        phaseGate: 'plan_approval',
        verificationMode: 'strict',
      },
      outcome: 'awaiting_action',
      headline: '方案探查中',
      summaryMarkdown: '**结论**：方案探查中',
      artifacts: [],
      quickActions: [
        { id: 'done', label: '验收完成', kind: 'complete', recommended: true },
        { id: 'open', label: '进会话', kind: 'inspect' },
        { id: 'ack', label: '标已读', kind: 'dismiss' },
        { id: 'cancel', label: '取消', kind: 'cancel' },
      ],
      summarySource: 'heuristic',
      deliveryState: 'pending',
      digestedSessionId: 'ses_main',
      durationMs: 14600,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const healed = resolveEffectiveQuickActions(legacyEpicHandoff);
    expect(healed.some((a) => a.kind === 'complete')).toBe(false);
    expect(healed.find((a) => a.id === 'open')?.recommended).toBe(true);

    // 4. Session Inbox single-item header displays BOTH semantic status badge AND Briefed badge
    const overlay = new TaskInboxOverlayComponent(
      {
        domainSlug: 'personal',
        busy: false,
        handoffs: [legacyEpicHandoff],
      },
      () => {},
      () => {},
    );
    const rendered = stripAnsi(overlay.render(120).join('\n'));
    expect(rendered).toContain(`[${t('task.outcome.planApproval')}]`);
    expect(rendered).toContain(t('tui.inbox.summarizedPill').trim());
    expect(rendered).not.toContain('d:验收完成');
    expect(rendered).toContain('v:进会话');
  });

  it('renders an in-place recovery marker between attempt tools and suppresses stale Empty reply warnings during and after successful auto-recovery', async () => {
    const dir = await makeTempDir('orc-s42-live-recovery-ui-');
    let releaseAttempt2: (() => void) | undefined;
    const attempt2ToolDone = new Promise<void>((resolve) => {
      releaseAttempt2 = resolve;
    });
    let allowAttempt2Finish: (() => void) | undefined;
    const attempt2FinishGate = new Promise<void>((resolve) => {
      allowAttempt2Finish = resolve;
    });

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest, callIndex: number) => {
      if (callIndex === 0) {
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_ui_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_read_1',
          toolName: 'read_file',
          title: 'File clipboard.png',
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'run_ui_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_read_1',
          toolName: 'read_file',
          content: 'ok',
          isError: false,
        });
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'run_ui_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_cmd_denied',
          toolName: 'run_command',
          title: 'ls -la $(which orc)',
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'run_ui_1',
          timestamp: new Date().toISOString(),
          requestId: 'call_cmd_denied',
          decision: {
            outcome: 'deny',
            optionId: 'deny',
            reason: 'workspace_readonly_phase_gate',
          },
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'run_ui_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'call_cmd_denied',
          toolName: 'run_command',
          content: '{"output":""}',
          isError: true,
        });
        return {
          text: '',
          thinking: 'Inspecting workspace.',
          warnings: ['Custom bridge warning'],
        };
      }

      await req.onEvent?.({
        type: 'tool.started',
        runId: 'run_ui_2',
        timestamp: new Date().toISOString(),
        toolCallId: 'call_find_ok',
        toolName: 'run_command',
        title: 'find /home/dev/projects/repos -maxdepth 4 -iname "*orc*" -type d',
      });
      await req.onEvent?.({
        type: 'tool.completed',
        runId: 'run_ui_2',
        timestamp: new Date().toISOString(),
        toolCallId: 'call_find_ok',
        toolName: 'run_command',
        content: '/home/dev/projects/orc',
        isError: false,
      });
      releaseAttempt2?.();
      await attempt2FinishGate;
      return {
        text: '已完成只读分析。',
        warnings: ['Custom bridge warning'],
      };
    });

    const app = createOrcApp({ orcHome: dir, bridge });
    try {
      seedAcpAndProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const handle = app.workSessionRunner.dispatchTurn({
        preset: 'epic',
        title: '排查 orc 侧边栏展示',
        goal: '排查 orc 侧边栏展示',
        input: '排查 orc 侧边栏展示',
        cwd: dir,
      });

      await attempt2ToolDone;
      const liveMid = app.workSessionRunner.getLiveView(handle.session.id)!;
      expect(liveMid).toBeDefined();
      expect(liveMid.stream.status).toBe('streaming');
      expect(liveMid.stream.warnings).toEqual(['Custom bridge warning']);

      const feed = new MessageFeedComponent();
      feed.attachBackgroundLiveView(liveMid, 'task');
      const midRendered = stripAnsi(feed.render(120).join('\n'));
      expect(midRendered).not.toContain('Empty reply after permission denial');
      expect(midRendered).toContain('streaming…');
      expect(midRendered).toContain('↻ 检测到只读门禁拦截导致空回复，正在自动续跑…');
      expect(midRendered).not.toContain('↻ ↻');

      const deniedIdx = midRendered.indexOf('denied: workspace_readonly_phase_gate');
      const recoveryIdx = midRendered.indexOf('↻ 检测到只读门禁拦截导致空回复，正在自动续跑…');
      const findIdx = midRendered.indexOf('find /home/dev/projects/repos');
      expect(deniedIdx).toBeGreaterThan(-1);
      expect(recoveryIdx).toBeGreaterThan(deniedIdx);
      expect(findIdx).toBeGreaterThan(recoveryIdx);

      allowAttempt2Finish?.();
      await handle.promise;

      expect(liveMid.stream.status).toBe('done');
      expect(liveMid.stream.warnings).toEqual(['Custom bridge warning']);
      const doneRendered = stripAnsi(feed.render(120).join('\n'));
      expect(doneRendered).not.toContain('Empty reply after permission denial');
      expect(doneRendered).toContain('↻ 检测到只读门禁拦截导致空回复，正在自动续跑…');
      expect(doneRendered).not.toContain('↻ ↻');
      expect(doneRendered).toContain('已完成只读分析。');
      expect(doneRendered.split('Custom bridge warning').length - 1).toBe(1);
    } finally {
      allowAttempt2Finish?.();
      await app.close();
    }
  });

  it('surfaces Empty reply after permission denial once at turn completion only if auto-recovery still ends empty', async () => {
    const dir = await makeTempDir('orc-s42-empty-recovery-warn-');

    const runScenario = async (secondAttemptDenied: boolean) => {
      let attempt2Ready: (() => void) | undefined;
      const attempt2Started = new Promise<void>((resolve) => {
        attempt2Ready = resolve;
      });
      let finishAttempt2: (() => void) | undefined;
      const attempt2Gate = new Promise<void>((resolve) => {
        finishAttempt2 = resolve;
      });

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest, callIndex: number) => {
        if (callIndex === 0 || secondAttemptDenied) {
          await req.onEvent?.({
            type: 'tool.started',
            runId: `run_ew_${callIndex}`,
            timestamp: new Date().toISOString(),
            toolCallId: `call_ew_${callIndex}`,
            toolName: 'run_command',
            title: 'rm -rf tmp',
          });
          await req.onEvent?.({
            type: 'permission.resolved',
            runId: `run_ew_${callIndex}`,
            timestamp: new Date().toISOString(),
            requestId: `call_ew_${callIndex}`,
            decision: {
              outcome: 'deny',
              optionId: 'deny',
              reason: 'workspace_readonly_phase_gate',
            },
          });
        }
        if (callIndex === 1) {
          attempt2Ready?.();
          await attempt2Gate;
        }
        return { text: '' };
      });

      const app = createOrcApp({ orcHome: dir, bridge });
      try {
        seedAcpAndProvider(app);
        app.updateUiPreferences({ permissionMode: 'auto' });
        const handle = app.workSessionRunner.dispatchTurn({
          preset: 'epic',
          title: `空续跑告警验证-${secondAttemptDenied ? 'double-deny' : 'silent-empty'}`,
          goal: '空续跑告警验证',
          input: '空续跑告警验证',
          cwd: dir,
        });

        await attempt2Started;
        const liveMid = app.workSessionRunner.getLiveView(handle.session.id)!;
        expect(liveMid.stream.warnings.some((w) => w.includes('Empty reply after permission denial'))).toBe(
          false,
        );

        finishAttempt2?.();
        const finished = await handle.promise;
        expect(finished.session.status).toBe('blocked');
        const emptyDenialWarnings = liveMid.stream.warnings.filter((w) =>
          w.startsWith('Empty reply after permission denial:'),
        );
        expect(emptyDenialWarnings).toHaveLength(1);
        expect(emptyDenialWarnings[0]).toContain('run_command (workspace_readonly_phase_gate)');
      } finally {
        finishAttempt2?.();
        await app.close();
      }
    };

    await runScenario(false);
    await runScenario(true);
  });
});
