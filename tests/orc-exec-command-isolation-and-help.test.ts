import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDoctorCommandArgs } from '../src/app/diagnostics-service.js';
import { parseIssueCommandArgs } from '../src/app/issue-log-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { parsePostCompletionCommand } from '../src/cli/kb-wrap-commands.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { classifyBusySubmission } from '../src/cli/tui/busy-submission.js';
import {
  isReadOnlyOrcSlashCommand,
  parseOrcCommandArgs,
} from '../src/domain/orc-command.js';
import { parseReviewCommandArgs } from '../src/domain/review.js';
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
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  readonly kittyProtocolActive = false;

  constructor(columns = 128, rows = 36) {
    this.columns = columns;
    this.rows = rows;
  }

  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

describe('Slash command help handling & orc_exec_command TUI feed isolation', () => {
  it('parses help flags across slash command parsers without swallowing multi-word prompts/issues', () => {
    for (const flag of ['help', '--help', '-h']) {
      expect(parseOrcCommandArgs(flag)).toEqual({ kind: 'help' });
      expect(parseDoctorCommandArgs(flag)).toEqual({ kind: 'help' });
      expect(parseIssueCommandArgs(flag)).toEqual({ kind: 'help' });
      expect(parseReviewCommandArgs(flag)).toEqual({ action: 'help' });
      expect(parsePostCompletionCommand(flag)).toEqual({ kind: 'help' });
    }

    // Multi-word natural language starting with 'help' must still be treated as prompt / issue text
    expect(parseOrcCommandArgs('help me update reviewer role')).toEqual({
      kind: 'prompt',
      prompt: 'help me update reviewer role',
    });
    expect(parseIssueCommandArgs('help button does not open modal')).toMatchObject({
      kind: 'record',
      description: 'help button does not open modal',
    });
  });

  it('classifies $<cmd> help/--help/-h as read-only and immediate while busy', () => {
    const helpCommands = [
      '$role help',
      '$role --help',
      '$role -h',
      '$role fallback help',
      '$role council help',
      '$preset help',
      '$agent help',
      '$model help',
      '$provider help',
      '$doctor help',
      '$issue help',
      '$bug help',
      '$review help',
      '$wrap help',
      '$prompt help',
      '$orc help',
      '$domain help',
      '$session help',
      '$task help',
    ];
    for (const cmd of helpCommands) {
      expect(isReadOnlyOrcSlashCommand(cmd), cmd).toBe(true);
    }

    for (const cmd of [
      '$orc help',
      '$role help',
      '$preset help',
      '$review help',
      '$prompt help',
      '$domain help',
    ]) {
      expect(classifyBusySubmission(cmd), cmd).toEqual({
        kind: 'immediate',
        affectsNextTurn: false,
      });
    }
  });

  it('handles $role help and sibling help commands safely in TUI and isolates orc_exec_command notices from live feed', async () => {
    const dir = await makeTempDir('orc-cmd-help-iso-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath, homeDir: dir, bridge });

    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'unit-key',
      });
      app.agents.setDefaultHarnessKind('native');

      const term = new MemoryTerminal(128, 36);
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      ctrl.tui.start();

      // Seed a Main $orc turn to capture the live orc_exec_command and orc_update_config tools
      await ctrl.handleSubmit('$orc inspect current reviewer config');
      const lastCall = bridge.calls.at(-1)!;
      const getStateTool = lastCall.extraTools?.find((t) => t.name === 'orc_get_state');
      const execCmdTool = lastCall.extraTools?.find((t) => t.name === 'orc_exec_command');
      const updateCfgTool = lastCall.extraTools?.find((t) => t.name === 'orc_update_config');
      expect(getStateTool).toBeDefined();
      expect(execCmdTool).toBeDefined();
      expect(updateCfgTool).toBeDefined();

      // Slim schema for orc_update_config.role should document spec format & null effort reset
      const roleParamDesc = String(
        (updateCfgTool!.parameters as { properties?: Record<string, { description?: string }> })
          .properties?.['role']?.description ?? '',
      );
      expect(roleParamDesc).toContain('harness:id[@model]');
      expect(roleParamDesc).toContain('null');

      const feedCountBefore = ctrl.feed.getItems().length;
      const signal = new AbortController().signal;
      const initialAgentLabel = (
        JSON.parse((await getStateTool!.execute({}, { signal })).content) as {
          activeAgentLabel: string;
        }
      ).activeAgentLabel;
      expect(initialAgentLabel).toContain('gpt-4o');

      // 1. $role help and all sibling help commands succeed cleanly via orc_exec_command without polluting live feed
      const helpCmds = [
        '$role help',
        '$role fallback help',
        '$role council help',
        '$preset help',
        '$agent help',
        '$model help',
        '$doctor help',
        '$issue help',
        '$review help',
        '$wrap help',
        '$prompt help',
        '$orc help',
      ];
      for (const command of helpCmds) {
        const res = await execCmdTool!.execute({ command }, { signal });
        expect(res.isError, `${command} should not error: ${res.content}`).toBe(false);
        const parsed = JSON.parse(res.content) as {
          ok: boolean;
          output: string;
          stateChanged: boolean;
        };
        expect(parsed.ok, command).toBe(true);
        expect(parsed.stateChanged, command).toBe(false);
        expect(parsed.output, command).toContain('Usage:');
      }

      // $model help must not mutate active model to 'help'; $issue help must not write a fake issue
      const afterHelpAgentLabel = (
        JSON.parse((await getStateTool!.execute({}, { signal })).content) as {
          activeAgentLabel: string;
        }
      ).activeAgentLabel;
      expect(afterHelpAgentLabel).toBe(initialAgentLabel);
      expect(afterHelpAgentLabel).not.toContain('help');
      expect(app.issueLog.listIssues({ limit: 10 })).toHaveLength(0);

      // 2. A real error from orc_exec_command returns isError=true to the agent without leaking a red ✖ into live feed
      const errRes = await execCmdTool!.execute(
        { command: '$role bogus_unknown_role' },
        { signal },
      );
      expect(errRes.isError).toBe(true);
      const errParsed = JSON.parse(errRes.content) as {
        ok: boolean;
        output: string;
        stateChanged: boolean;
      };
      expect(errParsed.ok).toBe(false);
      expect(errParsed.stateChanged).toBe(false);
      expect(errParsed.output).toContain("Unknown role 'bogus_unknown_role'");

      // 3. A mutating orc_exec_command still updates live state while keeping its notice out of the feed
      const mutRes = await execCmdTool!.execute({ command: '$think high' }, { signal });
      expect(mutRes.isError).toBe(false);
      const mutParsed = JSON.parse(mutRes.content) as {
        ok: boolean;
        output: string;
        stateChanged: boolean;
      };
      expect(mutParsed.ok).toBe(true);
      expect(mutParsed.stateChanged).toBe(true);
      expect(app.getEffectiveUiPreferences().reasoningEffort).toBe('high');

      // Live TUI feed must remain completely untouched by all internal orc_exec_command calls above
      expect(ctrl.feed.getItems().length).toBe(feedCountBefore);
      expect(
        ctrl.feed
          .getItems()
          .some((item) => item.kind === 'notice' && item.title.includes('bogus_unknown_role')),
      ).toBe(false);

      // 4. Direct user submission of `$role help` DOES display the info usage notice in the live TUI feed
      await ctrl.handleSubmit('$role help');
      const lastItem = ctrl.feed.getItems().at(-1);
      expect(lastItem?.kind).toBe('notice');
      if (lastItem?.kind === 'notice') {
        expect(lastItem.tone).toBe('info');
        expect(lastItem.title).toContain('Usage: $role');
        expect(lastItem.body).toContain('reviewer');
      }

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('allows read-only $role help inside work_session mode via orc_exec_command', async () => {
    const dir = await makeTempDir('orc-ws-role-help-');
    const dbPath = path.join(dir, 'orc.db');
    const bridge = new FakeBridge();
    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Inspect role help',
        goal: 'Check readonly help command in work session',
      });
      const executed: string[] = [];
      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: ws.domainId,
        domainSlug: 'default',
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        cwd: dir,
        permissionMode: 'readonly',
        processControl: {
          getState: () => ({
            domainSlug: 'default',
            viewMode: 'work_session',
            activeSessionId: ws.id,
            activeBindingLabel: 'native:openai@gpt-4o',
            permissionMode: 'readonly',
            reasoningEffort: 'medium',
            outputMode: 'standard',
            language: 'auto',
            effectiveLocale: 'en-US',
            tasksSummary: {
              scopeType: 'work_session',
              scopeId: ws.id,
              total: 0,
              completed: 0,
              inProgress: 0,
            },
          }),
          executeCommand: async (command) => {
            executed.push(command);
            return { ok: true, output: 'Usage: $role', stateChanged: false };
          },
        },
      });
      const execTool = bundle.tools.find((t) => t.name === 'orc_exec_command')!;
      const res = await execTool.execute(
        { command: '$role help' },
        { runId: 'r_ws', sessionId: ws.transcriptSessionId, signal: new AbortController().signal },
      );
      expect(res.isError).toBe(false);
      expect(executed).toEqual(['$role help']);
    } finally {
      await app.close();
    }
  });
});
