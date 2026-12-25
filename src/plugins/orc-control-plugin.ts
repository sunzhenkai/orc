import type { AgentPlugin, RegisteredPluginTool } from './types.js';

const FORBIDDEN_LIVE_COMMANDS = new Set(['exit', 'quit']);

const READONLY_COMMAND_PREFIXES: readonly string[] = [
  '$help',
  '$doctor',
  '$context list',
  '$domain list',
  '$session list',
  '$sessions',
  '$task list',
  '$task show',
  '$show',
  '$task archives',
  '$task archived',
  '$subtasks',
  '$logs',
  '$agent list',
  '$agents',
  '$role list',
  '$role show',
  '$role council list',
  '$role council show',
  '$roles',
  '$provider list',
  '$review inspect',
  '$review probe',
  '$review prefs',
  '$board',
  '$lang',
];

export function normalizeOrcCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('$')) return trimmed;
  if (trimmed.startsWith('/')) return `$${trimmed.slice(1)}`;
  return `$${trimmed}`;
}

export function isReadOnlyOrcSlashCommand(raw: string): boolean {
  const normalized = normalizeOrcCommand(raw).replace(/\s+/gu, ' ').toLowerCase();
  if (!normalized.startsWith('$')) return false;
  if (normalized === '$lang' || normalized === '$lang show') return true;
  if (normalized.startsWith('$lang ')) return false;
  return READONLY_COMMAND_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix} `),
  );
}

/**
 * Built-in Live Process Control Agent Plugin (`orc-control`):
 * empowers agents in both Chat and Orchestrator modes to inspect and invoke commands
 * directly on the currently running `orc` process.
 */
export function createOrcControlPlugin(): AgentPlugin {
  return {
    id: 'orc-control',
    name: 'Live orc Process Control',
    description: 'Inspect live orc state and invoke commands on the current running orc process',
    modes: ['chat', 'orchestrator'],

    buildSystemPrompt(ctx) {
      if (!ctx.processControl) return undefined;
      return [
        '## Live orc Process Control (`orc_get_state`, `orc_exec_command`)',
        'You can inspect and control the currently running `orc` process directly:',
        '- Call `orc_get_state` to inspect active mode, domain, tasks, workers, agent/model, and todo progress.',
        '- Call `orc_exec_command` with an `orc` built-in command (e.g. `$switch orchestrator`, `$board workers`, `$domain use work`, `$agent opencode`, `$model <id>`, `$think high`, `$output minimal`, `$lang zh`, `$task list`, `$doctor`) whenever the user asks you to operate `orc` itself.',
      ].join('\n');
    },

    createTools(ctx): readonly RegisteredPluginTool[] {
      const getStateTool: RegisteredPluginTool = {
        pluginId: 'orc-control',
        tier: 'readonly',
        name: 'orc_get_state',
        description:
          'Read live state of the current running orc process (work mode, domain, session, active task & checkpoint, active agent/model, permission/effort/output mode, todos summary).',
        parameters: {
          type: 'object',
          properties: {},
        },
        execute() {
          if (!ctx.processControl) {
            return { content: 'No live orc process controller attached.', isError: true };
          }
          try {
            return {
              content: JSON.stringify(ctx.processControl.getState(), null, 2),
              isError: false,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const execCommandTool: RegisteredPluginTool = {
        pluginId: 'orc-control',
        tier: 'side_effect',
        name: 'orc_exec_command',
        description:
          'Execute an orc built-in command directly in the current running orc process (updates live TUI state immediately). Examples: "$switch orchestrator", "$board workers", "$domain use work", "$model gpt-4o", "$think high", "$output minimal", "$task list", "$doctor".',
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'Built-in command to execute in the live orc process (must start with "$")',
            },
          },
          required: ['command'],
        },
        async execute(args) {
          if (!ctx.processControl) {
            return { content: 'No live orc process controller attached.', isError: true };
          }
          const raw = typeof args['command'] === 'string' ? args['command'].trim() : '';
          if (!raw) {
            return { content: 'Missing required argument: command', isError: true };
          }
          const normalized = normalizeOrcCommand(raw);
          const head = normalized.slice(1).split(/\s+/u)[0]?.toLowerCase() ?? '';
          if (!head || FORBIDDEN_LIVE_COMMANDS.has(head)) {
            return {
              content: `Command '${normalized}' is blocked from agent invocation to protect the live orc process.`,
              isError: true,
            };
          }
          const isReadOnly =
            ctx.processControl.isReadOnlyCommand?.(normalized) ??
            isReadOnlyOrcSlashCommand(normalized);
          if (ctx.permissionMode === 'readonly' && !isReadOnly) {
            return {
              content: `Blocked mutating command '${normalized}' in readonly permission mode.`,
              isError: true,
            };
          }
          try {
            const res = await ctx.processControl.executeCommand(normalized);
            return {
              content: JSON.stringify(res, null, 2),
              isError: !res.ok,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      return [getStateTool, execCommandTool];
    },
  };
}
