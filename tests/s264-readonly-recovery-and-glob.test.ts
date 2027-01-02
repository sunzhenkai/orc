import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES,
  executeBridgeWithPermissionRecovery,
  runChatWithPermissionRecovery,
} from '../src/app/permission-recovery.js';
import {
  classifyReadOnlyShellCommand,
  isSafeReadOnlyShellCommand,
} from '../src/domain/readonly-shell.js';
import { READONLY_SHELL_GUIDELINE } from '../src/domain/roles.js';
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

describe('S-264: readonly recovery budget, safe literal-prefix globs, and readonly role prompt injection', () => {
  describe('1. Recovery budget (DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES = 3)', () => {
    it('exports DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES = 3', () => {
      expect(DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES).toBe(3);
    });

    it('recovers up to 3 distinct benign readonly_shell_denied turns and succeeds on turn 4', async () => {
      const commands = [
        'rg -n "--yes" src/',
        'rg -n "--force" src/',
        'ls *.ts',
      ];
      let calls = 0;

      const recovered = await runChatWithPermissionRecovery(
        async () => {
          calls += 1;
          if (calls <= 3) {
            const cmd = commands[calls - 1]!;
            return {
              sessionId: 'ses_rec_3',
              reply: {
                id: `msg_${calls}`,
                sessionId: 'ses_rec_3',
                role: 'assistant',
                content: '',
                createdAt: new Date().toISOString(),
              },
              deniedPermissions: [
                {
                  requestId: `req_${calls}`,
                  toolName: 'run_command',
                  commandSummary: cmd,
                  reason: 'readonly_shell_denied',
                },
              ],
            };
          }
          return {
            sessionId: 'ses_rec_3',
            reply: {
              id: 'msg_4',
              sessionId: 'ses_rec_3',
              role: 'assistant',
              content: 'Recovered cleanly after 3 distinct benign denials.',
              createdAt: new Date().toISOString(),
            },
          };
        },
        { sessionId: 'ses_rec_3', input: 'inspect codebase' },
      );

      expect(calls).toBe(4);
      expect(recovered.recoveries).toBe(3);
      expect(recovered.emptyOrInterrupted).toBeNull();
      expect(recovered.result.reply.content).toContain('Recovered cleanly');
    });

    it('fails after exhausting all 3 distinct benign recoveries on the 4th distinct denial', async () => {
      const commands = [
        'rg -n "--one" src/',
        'rg -n "--two" src/',
        'rg -n "--three" src/',
        'rg -n "--four" src/',
      ];
      let calls = 0;

      const recovered = await runChatWithPermissionRecovery(
        async () => {
          calls += 1;
          const cmd = commands[calls - 1]!;
          return {
            sessionId: 'ses_rec_exhaust',
            reply: {
              id: `msg_${calls}`,
              sessionId: 'ses_rec_exhaust',
              role: 'assistant',
              content: '',
              createdAt: new Date().toISOString(),
            },
            deniedPermissions: [
              {
                requestId: `req_${calls}`,
                toolName: 'run_command',
                commandSummary: cmd,
                reason: 'readonly_shell_denied',
              },
            ],
          };
        },
        { sessionId: 'ses_rec_exhaust', input: 'inspect codebase' },
      );

      expect(calls).toBe(4);
      expect(recovered.recoveries).toBe(3);
      expect(recovered.emptyOrInterrupted?.code).toBe('empty_output_after_permission_denial');
      expect(recovered.failureReason).toContain('共 4 次权限拦截');
    });

    it('fails fast immediately on repeated denial fingerprint without burning remaining recovery budget', async () => {
      let calls = 0;
      const recovered = await runChatWithPermissionRecovery(
        async () => {
          calls += 1;
          return {
            sessionId: 'ses_rec_repeat',
            reply: {
              id: `msg_${calls}`,
              sessionId: 'ses_rec_repeat',
              role: 'assistant',
              content: '',
              createdAt: new Date().toISOString(),
            },
            deniedPermissions: [
              {
                requestId: `req_${calls}`,
                toolName: 'run_command',
                commandSummary: 'rg -n "--yes" src/',
                reason: 'readonly_shell_denied',
              },
            ],
          };
        },
        { sessionId: 'ses_rec_repeat', input: 'inspect codebase' },
      );

      // Turn 1 triggers recovery 1; Turn 2 repeats identical fingerprint -> immediate fail-fast
      expect(calls).toBe(2);
      expect(recovered.recoveries).toBe(1);
      expect(recovered.emptyOrInterrupted?.code).toBe('empty_output_after_permission_denial');
    });

    it('fails fast immediately on non-benign user_denied and mutating denials', async () => {
      for (const denial of [
        { toolName: 'run_command', commandSummary: 'rg -n "--yes" src/', reason: 'user_denied' },
        { toolName: 'write_file', commandSummary: 'src/a.ts', reason: 'readonly_shell_denied' },
        { toolName: 'run_command', commandSummary: 'rm -rf tmp', reason: 'readonly_shell_denied' },
      ]) {
        let calls = 0;
        const recovered = await runChatWithPermissionRecovery(
          async () => {
            calls += 1;
            return {
              sessionId: 'ses_rec_nonbenign',
              reply: {
                id: `msg_${calls}`,
                sessionId: 'ses_rec_nonbenign',
                role: 'assistant',
                content: '',
                createdAt: new Date().toISOString(),
              },
              deniedPermissions: [{ requestId: `req_${calls}`, ...denial }],
            };
          },
          { sessionId: 'ses_rec_nonbenign', input: 'inspect codebase' },
        );

        expect(calls, `denial=${JSON.stringify(denial)}`).toBe(1);
        expect(recovered.recoveries).toBe(0);
        expect(recovered.emptyOrInterrupted?.code).toBe('empty_output_after_permission_denial');
      }
    });

    it('recovers a reviewer SessionTask across 3 distinct benign readonly_shell_denied turns', async () => {
      const dir = await makeTempDir('orc-s264-reviewer-3rec-');
      const commands = [
        'rg -n "--yes" src/',
        'rg -n "--dry-run" src/',
        'ls *.ts',
      ];
      let turn = 0;

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        turn += 1;
        if (turn <= 3) {
          const cmd = commands[turn - 1]!;
          await req.onEvent?.({
            type: 'permission.requested',
            runId: `r_${turn}`,
            timestamp: new Date().toISOString(),
            request: {
              requestId: `req_${turn}`,
              toolName: 'run_command',
              toolKind: 'execute',
              title: cmd,
              input: { CommandLine: cmd },
            },
          });
          await req.onEvent?.({
            type: 'permission.resolved',
            runId: `r_${turn}`,
            timestamp: new Date().toISOString(),
            requestId: `req_${turn}`,
            decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
          });
          return { text: '' };
        }
        return {
          text: [
            '## Summary',
            'Reviewed cleanly after 3 distinct benign denials.',
            '',
            '```orc-review-result',
            '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
        };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      try {
        seedProvider(app);
        const ws = app.workSessions.createWorkSession({
          title: 'S264 reviewer 3 recoveries',
          goal: 'Verify 3 distinct recoveries',
          cwd: dir,
        });
        app.sessionTasks.upsertTask('work_session', ws.id, {
          key: 'R1',
          title: 'Review code',
          objective: 'Inspect flags',
          roleId: 'reviewer',
        });

        const res = await app.sessionTasks.runTask(ws.id, 'R1');
        expect(res.task.status).toBe('done');
        expect(turn).toBe(4);
      } finally {
        await app.close();
      }
    });
  });

  describe('2. Narrow unsafe_glob to allow safe non-empty literal prefixes', () => {
    it('allows unquoted globs without slash when prefixed with safe [A-Za-z0-9._] literal', () => {
      const allowed = [
        'ls vitest*',
        'ls tsconfig*.json',
        'cat package*.json',
        'ls .env*',
        'ls _draft*.md',
        'ls 01-intro*.md',
        'ls ./vitest*',
        'ls src/*.ts',
        'ls /tmp/*.log',
        'ls -- *.ts',
      ];

      for (const cmd of allowed) {
        const check = classifyReadOnlyShellCommand(cmd);
        expect(check, `expected allowed: ${cmd}`).toMatchObject({ allowed: true });
        expect(isSafeReadOnlyShellCommand(cmd), `isSafe: ${cmd}`).toBe(true);
      }
    });

    it('continues rejecting leading wildcards, leading dash globs, and leading plus globs', () => {
      const rejected = [
        'ls *',
        'ls *.ts',
        'ls ?foo',
        'ls [a-z]*',
        'ls -a*',
        'ls +foo*',
        'ls +foo/*',
      ];

      for (const cmd of rejected) {
        const check = classifyReadOnlyShellCommand(cmd);
        expect(check, `expected unsafe_glob: ${cmd}`).toMatchObject({
          allowed: false,
          reasonCode: 'unsafe_glob',
        });
        expect(isSafeReadOnlyShellCommand(cmd), `isSafe: ${cmd}`).toBe(false);
      }
    });

    it('F-1: rejects unquoted globs for maxPositionals commands (uniq) and sensitive git positions while preserving safe globs', () => {
      const rejected = [
        'uniq package*.json',
        'uniq ./package*.json',
        'uniq -- package*.json',
        'git -C a* status',
        'git -C ./a* status',
        'git branch --abbrev 8*',
        'git branch --color a*',
        'git branch --color=a*',
        'git tag --points-at v1*',
        'git stat* ',
        'ls +foo/*',
      ];

      for (const cmd of rejected) {
        const check = classifyReadOnlyShellCommand(cmd);
        expect(check.allowed, `expected rejected: ${cmd}`).toBe(false);
        expect(check.reasonCode, `expected unsafe_glob: ${cmd}`).toBe('unsafe_glob');
        expect(isSafeReadOnlyShellCommand(cmd), `isSafe: ${cmd}`).toBe(false);
      }

      const allowed = [
        'ls -la vitest*',
        'rg -n foo tsconfig*.json',
        'git status',
        'git diff -- src/*.ts',
        'git log -n 5',
        'git branch -l v1*',
        'uniq package.json',
      ];

      for (const cmd of allowed) {
        const check = classifyReadOnlyShellCommand(cmd);
        expect(check, `expected allowed: ${cmd}`).toMatchObject({ allowed: true });
        expect(isSafeReadOnlyShellCommand(cmd), `isSafe: ${cmd}`).toBe(true);
      }
    });
  });

  describe('3. Prepend concise readonly shell rules to read-only role prompts', () => {
    it('prepends READONLY_SHELL_GUIDELINE for read-only roles and omits it for write-enabled roles', async () => {
      const dir = await makeTempDir('orc-s264-role-prompts-');
      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
      try {
        seedProvider(app);
        const domain = app.domains.getActive();

        for (const roleId of ['explorer', 'reviewer', 'oracle', 'decider', 'council'] as const) {
          const prompt = app.roles.buildRoleSystemPrompt(roleId, { domain });
          expect(prompt.startsWith(READONLY_SHELL_GUIDELINE), `role=${roleId}`).toBe(true);
        }

        // Also preserved when replace override is applied on a readonly role
        app.prompts.setGlobalOverride('role:reviewer', {
          mode: 'replace',
          content: 'CUSTOM_REVIEWER_PROMPT',
        });
        const replacedReviewer = app.roles.buildRoleSystemPrompt('reviewer', { domain });
        expect(replacedReviewer.startsWith(READONLY_SHELL_GUIDELINE)).toBe(true);
        expect(replacedReviewer).toContain('CUSTOM_REVIEWER_PROMPT');

        for (const roleId of ['fixer', 'helper', 'designer', 'main', 'orchestrator'] as const) {
          const prompt = app.roles.buildRoleSystemPrompt(roleId, { domain });
          expect(prompt, `role=${roleId}`).not.toContain(READONLY_SHELL_GUIDELINE);
        }
      } finally {
        await app.close();
      }
    });

    it('injects READONLY_SHELL_GUIDELINE into readonly worker executions but not fixer/helper/designer workers', async () => {
      const dir = await makeTempDir('orc-s264-worker-prompts-');
      const capturedByRole = new Map<string, string>();

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        const key = req.input.match(/S264-ROLE:([a-z_]+)/)?.[1] ?? 'unknown';
        capturedByRole.set(key, req.systemPrompt ?? '');
        if (key === 'reviewer') {
          return {
            text: [
              '## Summary',
              'ok',
              '```orc-review-result',
              '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
              '```',
            ].join('\n'),
          };
        }
        return { text: '## Summary\nok\n\n## Artifacts\n- none' };
      });

      const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
      try {
        seedProvider(app);
        const ws = app.workSessions.createWorkSession({
          title: 'S264 worker prompt check',
          goal: 'Check readonly shell guideline injection',
          cwd: dir,
          permissionMode: 'auto',
        });

        for (const roleId of ['explorer', 'reviewer', 'oracle', 'fixer', 'helper', 'designer'] as const) {
          const taskKey = `T_${roleId.toUpperCase()}`;
          app.sessionTasks.upsertTask('work_session', ws.id, {
            key: taskKey,
            title: `Task for ${roleId}`,
            objective: `S264-ROLE:${roleId}`,
            roleId,
          });
          await app.sessionTasks.runTask(ws.id, taskKey);
        }

        // Also test a task without roleId running under explicit permissionMode='readonly'
        const roWs = app.workSessions.createWorkSession({
          title: 'S264 readonly ws without role',
          goal: 'Check permissionMode=readonly injection',
          cwd: dir,
          permissionMode: 'readonly',
        });
        app.sessionTasks.upsertTask('work_session', roWs.id, {
          key: 'T_RO_NOROLE',
          title: 'Readonly task',
          objective: 'S264-ROLE:readonly_norole',
        });
        await app.sessionTasks.runTask(roWs.id, 'T_RO_NOROLE');

        for (const roleId of ['explorer', 'reviewer', 'oracle', 'readonly_norole']) {
          const sp = capturedByRole.get(roleId) ?? '';
          expect(sp, `expected guideline for ${roleId}`).toContain(READONLY_SHELL_GUIDELINE);
        }
        for (const roleId of ['fixer', 'helper', 'designer']) {
          const sp = capturedByRole.get(roleId) ?? '';
          expect(sp, `expected NO guideline for ${roleId}`).not.toContain(READONLY_SHELL_GUIDELINE);
        }
      } finally {
        await app.close();
      }
    });
  });

  describe('4. F-2: executeBridgeWithPermissionRecovery default recovery gating', () => {
    function makeBridgeRequest(permissionMode: 'readonly' | 'auto' | 'ask'): ExecuteAgentRequest {
      return {
        sessionId: 'ses_bridge_f2',
        agentMode: 'task_worker',
        cwd: '/tmp',
        input: 'inspect codebase',
        history: [],
        binding: {
          harnessKind: 'native',
          providerId: 'openai',
          model: 'gpt-4o',
          permissionMode,
        },
        settings: {} as ExecuteAgentRequest['settings'],
      };
    }

    it('recovers up to 3 distinct benign readonly_shell_denied turns in readonly mode and succeeds on turn 4', async () => {
      const commands = ['rg -n "--one" src/', 'rg -n "--two" src/', 'ls *.ts'];
      let calls = 0;

      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        calls += 1;
        if (calls <= 3) {
          const cmd = commands[calls - 1]!;
          await req.onEvent?.({
            type: 'permission.requested',
            runId: `r_f2_${calls}`,
            timestamp: new Date().toISOString(),
            request: {
              requestId: `req_f2_${calls}`,
              toolName: 'run_command',
              toolKind: 'execute',
              title: cmd,
              input: { CommandLine: cmd },
            },
          });
          await req.onEvent?.({
            type: 'permission.resolved',
            runId: `r_f2_${calls}`,
            timestamp: new Date().toISOString(),
            requestId: `req_f2_${calls}`,
            decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
          });
          return { text: '' };
        }
        return { text: 'Bridge recovered cleanly on turn 4.' };
      });

      const res = await executeBridgeWithPermissionRecovery(bridge, makeBridgeRequest('readonly'));
      expect(calls).toBe(4);
      expect(res.result.text).toContain('Bridge recovered cleanly');
    });

    it('fails fast on repeated fingerprint in readonly mode without burning all 3 recoveries', async () => {
      let calls = 0;
      const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
        calls += 1;
        await req.onEvent?.({
          type: 'permission.requested',
          runId: `r_f2_rep_${calls}`,
          timestamp: new Date().toISOString(),
          request: {
            requestId: `req_f2_rep_${calls}`,
            toolName: 'run_command',
            toolKind: 'execute',
            title: 'rg -n "--yes" src/',
            input: { CommandLine: 'rg -n "--yes" src/' },
          },
        });
        await req.onEvent?.({
          type: 'permission.resolved',
          runId: `r_f2_rep_${calls}`,
          timestamp: new Date().toISOString(),
          requestId: `req_f2_rep_${calls}`,
          decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
        });
        return { text: '' };
      });

      await expect(
        executeBridgeWithPermissionRecovery(bridge, makeBridgeRequest('readonly')),
      ).rejects.toThrow(/Execution turn returned empty output after permission denial/);
      expect(calls).toBe(2);
    });

    it('fails fast on turn 1 for user_denied, approval_wait_timeout, write_file, and mutating denials', async () => {
      const cases = [
        { toolName: 'run_command', cmd: 'rg -n "--yes" src/', reason: 'user_denied' },
        { toolName: 'run_command', cmd: 'rg -n "--yes" src/', reason: 'approval_wait_timeout' },
        { toolName: 'write_file', cmd: 'src/a.ts', reason: 'readonly_shell_denied' },
        { toolName: 'run_command', cmd: 'rm -rf tmp', reason: 'readonly_shell_denied' },
      ];

      for (const c of cases) {
        let calls = 0;
        const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
          calls += 1;
          await req.onEvent?.({
            type: 'permission.requested',
            runId: `r_f2_nb_${calls}`,
            timestamp: new Date().toISOString(),
            request: {
              requestId: `req_f2_nb_${calls}`,
              toolName: c.toolName,
              toolKind: c.toolName === 'write_file' ? 'edit' : 'execute',
              title: c.cmd,
              input: c.toolName === 'write_file' ? { path: c.cmd } : { CommandLine: c.cmd },
            },
          });
          await req.onEvent?.({
            type: 'permission.resolved',
            runId: `r_f2_nb_${calls}`,
            timestamp: new Date().toISOString(),
            requestId: `req_f2_nb_${calls}`,
            decision: { outcome: 'deny', reason: c.reason },
          });
          return { text: '' };
        });

        await expect(
          executeBridgeWithPermissionRecovery(bridge, makeBridgeRequest('readonly')),
          `case=${JSON.stringify(c)}`,
        ).rejects.toThrow(/Execution turn returned empty output after permission denial/);
        expect(calls, `case=${JSON.stringify(c)}`).toBe(1);
      }
    });

    it('fails fast on turn 1 when not in readonly mode (auto / ask)', async () => {
      for (const mode of ['auto', 'ask'] as const) {
        let calls = 0;
        const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
          calls += 1;
          await req.onEvent?.({
            type: 'permission.requested',
            runId: `r_f2_mode_${calls}`,
            timestamp: new Date().toISOString(),
            request: {
              requestId: `req_f2_mode_${calls}`,
              toolName: 'run_command',
              toolKind: 'execute',
              title: 'rg -n "--yes" src/',
              input: { CommandLine: 'rg -n "--yes" src/' },
            },
          });
          await req.onEvent?.({
            type: 'permission.resolved',
            runId: `r_f2_mode_${calls}`,
            timestamp: new Date().toISOString(),
            requestId: `req_f2_mode_${calls}`,
            decision: { outcome: 'deny', reason: 'readonly_shell_denied' },
          });
          return { text: '' };
        });

        await expect(
          executeBridgeWithPermissionRecovery(bridge, makeBridgeRequest(mode)),
          `mode=${mode}`,
        ).rejects.toThrow(/Execution turn returned empty output after permission denial/);
        expect(calls, `mode=${mode}`).toBe(1);
      }
    });
  });
});
