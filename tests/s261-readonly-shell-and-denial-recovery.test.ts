import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  classifyReadOnlyShellCommand,
  isSafeReadOnlyShellCommand,
} from '../src/domain/readonly-shell.js';
import {
  detectEmptyOrInterruptedTurn,
  isBenignReadOnlyShellDenial,
  isOnlyBenignReadOnlyShellDenials,
} from '../src/domain/work-session-state-machine.js';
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

describe('S-261 P1-READONLY-SHELL: rg/grep parsing fixes & benign readonly_shell_denied recovery', () => {
  it('allows escaped-dash patterns, -e/--regexp values, and common read-only short flag clusters for rg/grep/egrep/fgrep', () => {
    const allowedCommands = [
      // Escaped leading dashes in double and single quotes
      'rg -n "\\-\\-yes" src/',
      "rg -n '\\-\\-yes' src/",
      'rg -n "\\--yes" src/',
      'grep -n "\\-\\-yes" src/',
      'egrep -rn "\\-\\-yes" src/',
      'fgrep -rn "\\-\\-yes" src/',
      // Explicit `--` separator before dash-prefixed pattern
      'rg -n -- "--yes" src/',
      'grep -rl -- "--yes" src/',
      // `-e` / `--regexp` separate, attached, and combined with short boolean flags
      'rg -e "--yes" src/',
      'rg -ne "--yes" src/',
      'rg -Fe "--yes" src/',
      'rg -e"--yes" src/',
      'rg --regexp "--yes" src/',
      'rg --regexp="--yes" src/',
      'rg --regexp="" src/',
      'grep -rl "pattern" src/',
      'grep -rn "pattern" src/',
      'grep -rniE "foo|bar" src/',
      'grep -rne "--yes" src/',
      'grep -rle "--yes" src/',
      'grep -e"--yes" src/',
      'grep --regexp "--yes" src/',
      'grep --regexp="--yes" src/',
      'egrep -rne "--yes" src/',
      'fgrep -rle "--yes" src/',
      // Combined short boolean + numeric context flags
      'rg -nC 2 "foo" src/',
      'rg -nC2 "foo" src/',
      'rg -p -N -x "foo" src/',
      'grep -rnC 2 "foo" src/',
      'grep -rnA2 "foo" src/',
    ];

    for (const cmd of allowedCommands) {
      const check = classifyReadOnlyShellCommand(cmd);
      expect(check, `expected allowed: ${cmd}`).toMatchObject({ allowed: true });
      expect(isSafeReadOnlyShellCommand(cmd), `isSafe: ${cmd}`).toBe(true);
    }
  });

  it('rejects disallowed options and missing values with actionable rewrite hints in detail', () => {
    // Unescaped leading-dash pattern without `--` or `-e`
    const unescapedRg = classifyReadOnlyShellCommand('rg -n "--yes" src/');
    expect(unescapedRg.allowed).toBe(false);
    expect(unescapedRg.reasonCode).toBe('option_not_allowed');
    expect(unescapedRg.detail).toContain("rg -- '--yes'");
    expect(unescapedRg.detail).toContain("rg -e '--yes'");
    expect(unescapedRg.detail).toContain('read_file');
    expect(unescapedRg.detail).toContain('code_outline');

    // Dangerous preprocessor option on rg must remain rejected with rewrite hint
    const preRg = classifyReadOnlyShellCommand('rg --pre=sh "foo" src/');
    expect(preRg.allowed).toBe(false);
    expect(preRg.reasonCode).toBe('option_not_allowed');
    expect(preRg.detail).toContain('read_file');

    // Unknown grep option rejected with rewrite hint
    const badGrep = classifyReadOnlyShellCommand('grep --unknown-opt "foo" src/');
    expect(badGrep.allowed).toBe(false);
    expect(badGrep.reasonCode).toBe('option_not_allowed');
    expect(badGrep.detail).toContain("grep -- '--unknown-opt'");

    // Non-search spec command option rejection also includes actionable hint
    const badCat = classifyReadOnlyShellCommand('cat --unknown-opt README.md');
    expect(badCat.allowed).toBe(false);
    expect(badCat.reasonCode).toBe('option_not_allowed');
    expect(badCat.detail).toContain('read_file');

    // Unquoted backslash escape outside quotes remains rejected with actionable hint
    const unquotedEsc = classifyReadOnlyShellCommand('rg -n \\-\\-yes src/');
    expect(unquotedEsc.allowed).toBe(false);
    expect(unquotedEsc.reasonCode).toBe('forbidden_metachar');
    expect(unquotedEsc.detail).toContain('--');

    // Missing value for combined value flag must be rejected
    expect(classifyReadOnlyShellCommand('rg -ne')).toMatchObject({
      allowed: false,
      reasonCode: 'unsafe_arguments',
    });
    expect(classifyReadOnlyShellCommand('grep -rne')).toMatchObject({
      allowed: false,
      reasonCode: 'unsafe_arguments',
    });

    // Shell substitution inside double quotes remains strictly blocked
    expect(classifyReadOnlyShellCommand('rg -n "$(id)" src/')).toMatchObject({
      allowed: false,
      reasonCode: 'forbidden_metachar',
    });
    expect(classifyReadOnlyShellCommand('rg -n "`id`" src/')).toMatchObject({
      allowed: false,
      reasonCode: 'forbidden_metachar',
    });
  });

  it('classifies benign readonly_shell_denied vs user_denied and mutating denials accurately', () => {
    expect(
      isBenignReadOnlyShellDenial({
        toolName: 'run_command',
        commandSummary: 'rg -n "--yes" src/',
        reason: 'readonly_shell_denied',
      }),
    ).toBe(true);

    expect(
      isBenignReadOnlyShellDenial({
        toolName: 'run_command',
        commandSummary: 'rg -n "--yes" src/',
        reason: 'user_denied',
      }),
    ).toBe(false);

    expect(
      isBenignReadOnlyShellDenial({
        toolName: 'write_file',
        reason: 'readonly_shell_denied',
      }),
    ).toBe(false);

    expect(
      isBenignReadOnlyShellDenial({
        toolName: 'run_command',
        commandSummary: 'rm -rf tmp',
        reason: 'readonly_shell_denied',
      }),
    ).toBe(false);

    expect(
      isOnlyBenignReadOnlyShellDenials([
        { toolName: 'run_command', commandSummary: 'rg -n "--yes" src/', reason: 'readonly_shell_denied' },
      ]),
    ).toBe(true);

    expect(
      isOnlyBenignReadOnlyShellDenials([
        { toolName: 'run_command', commandSummary: 'rg -n "--yes" src/', reason: 'readonly_shell_denied' },
        { toolName: 'run_command', commandSummary: 'git status', reason: 'user_denied' },
      ]),
    ).toBe(false);

    const benignTurn = detectEmptyOrInterruptedTurn({
      replyContent: '',
      deniedPermissions: [
        { toolName: 'run_command', commandSummary: 'rg -n "--yes" src/', reason: 'readonly_shell_denied' },
      ],
    });
    expect(benignTurn).toMatchObject({
      code: 'empty_output_after_permission_denial',
      benignReadOnlyShellOnly: true,
    });

    const userDeniedTurn = detectEmptyOrInterruptedTurn({
      replyContent: '',
      deniedPermissions: [
        { toolName: 'run_command', commandSummary: 'rg -n "--yes" src/', reason: 'user_denied' },
      ],
    });
    expect(userDeniedTurn).toMatchObject({
      code: 'empty_output_after_permission_denial',
      benignReadOnlyShellOnly: false,
    });
  });

  it('auto-recovers reviewer task with 1 continuation turn carrying the rewrite hint after benign readonly_shell_denied', async () => {
    const dir = await makeTempDir('orc-s261-reviewer-rec-');
    const seenInputs: string[] = [];
    let turn = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      turn += 1;
      seenInputs.push(req.input);
      if (turn === 1) {
        await req.onEvent?.({
          type: 'permission.requested',
          runId: 'r_rev_1',
          timestamp: new Date().toISOString(),
          request: {
            requestId: 'req_rev_1',
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'rg -n "--yes" src/',
            input: { CommandLine: 'rg -n "--yes" src/' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: 'r_rev_1',
          timestamp: new Date().toISOString(),
          requestId: 'req_rev_1',
          decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
        });
        return { text: '' };
      }
      return {
        text: '## Verdict\nPASS\n\n## Summary\nReviewed code after rewriting search command with `--`.\n\n## Artifacts\n- none',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 reviewer recovery',
        goal: 'Review search usage',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'R1',
        title: 'Review changes',
        objective: 'Check --yes flag usage',
        roleId: 'reviewer',
      });

      const res = await app.sessionTasks.runTask(ws.id, 'R1');
      expect(res.task.status).toBe('done');
      expect(turn).toBe(2);
      expect(seenInputs).toHaveLength(2);
      // Turn 2 continuation prompt carries the actionable rewrite hint
      expect(seenInputs[1]).toContain("rg -- '--yes'");
      expect(seenInputs[1]).toContain('code_outline');
    } finally {
      await app.close();
    }
  });

  it('auto-recovers explorer task when native local-tools blocks a readonly shell command and the turn ends empty', async () => {
    const dir = await makeTempDir('orc-s261-explorer-localtool-');
    const seenInputs: string[] = [];
    let turn = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      turn += 1;
      seenInputs.push(req.input);
      if (turn === 1) {
        const detail = classifyReadOnlyShellCommand('rg -n "--yes" src/').detail!;
        await req.onEvent?.({
          type: 'tool.started',
          runId: 'r_exp_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_exp_1',
          toolName: 'run_command',
          input: { command: 'rg -n "--yes" src/' },
        });
        await req.onEvent?.({
          type: 'tool.completed',
          runId: 'r_exp_1',
          timestamp: new Date().toISOString(),
          toolCallId: 'tc_exp_1',
          toolName: 'run_command',
          isError: true,
          content: `Blocked non-readonly command in readonly mode: ${detail}`,
        });
        return { text: '' };
      }
      return {
        text: '## Summary\nCompleted exploration using `rg -- \'--yes\' src/`.\n\n## Artifacts\n- none',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 explorer local-tool recovery',
        goal: 'Explore --yes usage',
        cwd: dir,
      });
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'E1',
        title: 'Explore flags',
        objective: 'Find --yes flag occurrences',
        roleId: 'explorer',
      });

      const res = await app.sessionTasks.runTask(ws.id, 'E1');
      expect(res.task.status).toBe('done');
      expect(turn).toBe(2);
      expect(seenInputs).toHaveLength(2);
      expect(seenInputs[1]).toContain("rg -- '--yes'");
    } finally {
      await app.close();
    }
  });

  it('does NOT auto-continue read-only tasks after user_denied or mutating write_file denial', async () => {
    const dir = await makeTempDir('orc-s261-no-rec-');
    let scenario: 'user_denied' | 'write_tool' = 'user_denied';
    let calls = 0;

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      calls += 1;
      if (scenario === 'user_denied') {
        await req.onEvent?.({
          type: 'permission.requested',
          runId: `r_ud_${calls}`,
          timestamp: new Date().toISOString(),
          request: {
            requestId: `req_ud_${calls}`,
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'rg -n "--yes" src/',
            input: { CommandLine: 'rg -n "--yes" src/' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: `r_ud_${calls}`,
          timestamp: new Date().toISOString(),
          requestId: `req_ud_${calls}`,
          decision: { outcome: 'deny', reason: 'user_denied' },
        });
        return { text: '' };
      }

      await req.onEvent?.({
        type: 'permission.requested',
        runId: `r_wf_${calls}`,
        timestamp: new Date().toISOString(),
        request: {
          requestId: `req_wf_${calls}`,
          toolName: 'write_file',
          toolKind: 'edit',
          title: 'write_file src/a.ts',
          input: { path: 'src/a.ts', content: 'x' },
        },
      });
      await req.onEvent?.({
        type: 'permission.resolved',
        runId: `r_wf_${calls}`,
        timestamp: new Date().toISOString(),
        requestId: `req_wf_${calls}`,
        decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
      });
      return { text: '' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvider(app);
      const ws = app.workSessions.createWorkSession({
        title: 'S261 no recovery on user/mutating denial',
        goal: 'Verify strict recovery gating',
        cwd: dir,
      });

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'U1',
        title: 'Explorer user denied',
        objective: 'Check files',
        roleId: 'explorer',
      });
      await expect(app.sessionTasks.runTask(ws.id, 'U1')).rejects.toThrow(
        /empty output after permission denial/i,
      );
      expect(calls).toBe(1);

      scenario = 'write_tool';
      calls = 0;
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'W1',
        title: 'Reviewer write denied',
        objective: 'Review files',
        roleId: 'reviewer',
      });
      await expect(app.sessionTasks.runTask(ws.id, 'W1')).rejects.toThrow(
        /empty output after permission denial/i,
      );
      expect(calls).toBe(1);
    } finally {
      await app.close();
    }
  });
});
