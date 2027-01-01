import {
  isHelpFlagToken,
  normalizeAutoRoutedSlashCommand,
  parseOrcCommandArgs,
} from '../../domain/orc-command.js';
import { parseQuickPromptInput } from '../../domain/quick-prompts.js';
import { parseRoleInvocation } from '../../domain/role-mentions.js';
import { resolveSettingCommand } from '../../domain/setting-command.js';
import { COMMAND_INVOKE_PREFIX, isSessionContextShorthandCommand } from './commands.js';

export type BusyOutcome = 'completed' | 'cancelled' | 'error';

export interface BusySubmissionContext {
  readonly acpCommandNames?: ReadonlySet<string>;
  readonly skillNames?: ReadonlySet<string>;
  readonly configuredAcpIds?: ReadonlySet<string>;
  readonly presetIds?: ReadonlySet<string>;
  readonly hasActiveWorkSession?: boolean;
  readonly activeSessionCode?: string;
  /** True when only MainSessionRunner is running (not a synchronous foreground busy op) and Main is focused. */
  readonly mainOnlyRunning?: boolean;
}

export function splitQuotedArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === quote) {
        cur += quote;
        i += 1;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (cur.length > 0) {
        args.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) {
    args.push(cur);
  }
  return args;
}

export type BusySubmissionDecision =
  | { readonly kind: 'immediate'; readonly affectsNextTurn: boolean }
  | { readonly kind: 'queue' }
  | { readonly kind: 'unknown'; readonly command: string }
  | { readonly kind: 'blocked'; readonly command: string; readonly reason: string };

/**
 * Classifies a submitted TUI input while a turn is already running (`busy === true`):
 * - `immediate`: safe non-blocking config mutation (takes effect next turn) or read-only / exit command
 * - `queue`: message / turn / shell input queued FIFO and sent automatically once the active turn finishes
 * - `unknown`: unrecognized `$command` (reported immediately without disrupting the active turn)
 * - `blocked`: session/mode/task mutation, modal picker, or busy-scanning command not safe mid-turn
 */
export function classifyBusySubmission(
  trimmed: string,
  ctx: BusySubmissionContext = {},
): BusySubmissionDecision {
  const routed = normalizeAutoRoutedSlashCommand(trimmed);
  if (routed.startsWith('!')) {
    const command = (routed.startsWith('!!') ? routed.slice(2) : routed.slice(1)).trim();
    return command.length > 0
      ? { kind: 'queue' }
      : { kind: 'immediate', affectsNextTurn: false };
  }

  if (!routed.startsWith(COMMAND_INVOKE_PREFIX)) {
    if (parseQuickPromptInput(routed)) {
      return { kind: 'queue' };
    }
    const roleInvocation = parseRoleInvocation(routed);
    if (roleInvocation && !roleInvocation.prompt) {
      return {
        kind: 'blocked',
        command: `@${roleInvocation.roleId}`,
        reason: 'Include a prompt after the role mention to queue a turn.',
      };
    }
    if (!roleInvocation && ctx.mainOnlyRunning && !ctx.hasActiveWorkSession) {
      return { kind: 'immediate', affectsNextTurn: false };
    }
    return { kind: 'queue' };
  }

  const spaceIdx = routed.indexOf(' ');
  const cmdName = (spaceIdx >= 0 ? routed.slice(1, spaceIdx) : routed.slice(1)).toLowerCase();
  const rest = spaceIdx >= 0 ? routed.slice(spaceIdx + 1).trim() : '';

  if (cmdName.startsWith('tpl:')) {
    return { kind: 'queue' };
  }

  switch (cmdName) {
    case 'exit':
    case 'quit':
    case 'help':
    case 'expand':
    case 'sidebar':
    case 'inbox':
    case 'do':
    case 'agents':
    case 'usage':
    case 'logs':
    case 'issue':
    case 'bug':
    case 'ship':
    case 'shape':
    case 'fix':
    case 'epic':
    case 'research':
    case 'quick':
      return { kind: 'immediate', affectsNextTurn: false };

    case 'setting':
    case 'settings': {
      const resolved = resolveSettingCommand(rest);
      if (resolved.kind === 'hub') {
        return {
          kind: 'blocked',
          command: '$setting',
          reason:
            'Interactive Settings Hub is unavailable while busy; pass a subcommand (e.g. $setting show, $setting output minimal, $setting lang zh).',
        };
      }
      if (
        resolved.kind === 'help' ||
        resolved.kind === 'about' ||
        resolved.kind === 'snapshot' ||
        resolved.kind === 'unknown' ||
        resolved.kind === 'invalid'
      ) {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      const inner = classifyBusySubmission(
        '$' + resolved.targetCommand + (resolved.targetRest ? ' ' + resolved.targetRest : ''),
        ctx,
      );
      return inner.kind === 'blocked'
        ? { ...inner, command: '$setting ' + resolved.subcommand }
        : inner;
    }

    case 'main':
      return { kind: 'immediate', affectsNextTurn: Boolean(rest && rest.toLowerCase() !== 'show') };

    case 'decision': {
      const sub = rest.trim().split(/\s+/u)[0]?.toLowerCase() ?? 'show';
      const isReadOnly =
        !rest.trim() ||
        sub === 'show' ||
        sub === 'status' ||
        sub === 'stats' ||
        sub === 'history' ||
        sub === 'logs' ||
        sub === 'test';
      return { kind: 'immediate', affectsNextTurn: !isReadOnly };
    }

    case 'audit': {
      const tokens = rest.trim().split(/\s+/u).filter(Boolean).map((t) => t.toLowerCase());
      const sub = tokens[0] ?? 'list';
      const isReadOnly =
        sub === 'list' ||
        sub === 'ls' ||
        sub === 'show' ||
        sub === 'diff' ||
        sub === 'help' ||
        (sub === 'rollback' && tokens.includes('--dry-run'));
      return { kind: 'immediate', affectsNextTurn: !isReadOnly };
    }

    case 'digest':
      return { kind: 'queue' };

    case 'permission':
    case 'perm':
    case 'think':
    case 'output':
    case 'lang':
    case 'engine':
      return { kind: 'immediate', affectsNextTurn: true };

    case 'context':
      return {
        kind: 'immediate',
        affectsNextTurn: rest === 'on' || rest === 'off',
      };

    case 'model': {
      const lower = rest.toLowerCase();
      if (!rest || lower === 'all' || lower === 'refresh') {
        return {
          kind: 'blocked',
          command: '$model',
          reason: 'Interactive model picker/probe is unavailable while busy; pass a model ID directly (e.g. $model <id>).',
        };
      }
      return { kind: 'immediate', affectsNextTurn: true };
    }

    case 'agent': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$agent',
          reason: 'Interactive agent picker is unavailable while busy; pass an agent spec directly (e.g. $agent acp:<id>).',
        };
      }
      const sub = rest.split(/\s+/u)[0]!.toLowerCase();
      if (sub === 'list') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'discover' || sub === 'probe') {
        return {
          kind: 'blocked',
          command: `$agent ${sub}`,
          reason: 'Scanning or probing agents is unavailable while a turn is running.',
        };
      }
      const lower = rest.toLowerCase();
      if (
        lower === 'native' ||
        lower === 'pi' ||
        rest.includes(':') ||
        ctx.configuredAcpIds?.has(rest) ||
        ctx.presetIds?.has(lower)
      ) {
        return { kind: 'immediate', affectsNextTurn: true };
      }
      return {
        kind: 'blocked',
        command: `$agent ${rest}`,
        reason: 'Unregistered agent lookup requires scanning and is unavailable while busy; use kind:id format or wait until idle.',
      };
    }

    case 'preset':
    case 'presets': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$preset',
          reason: 'Interactive preset picker is unavailable while busy; use $preset list | use <id> | save <id> | next.',
        };
      }
      const sub = rest.split(/\s+/u)[0]!.toLowerCase();
      if (sub === 'list' || sub === 'ls' || isHelpFlagToken(sub)) {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      return { kind: 'immediate', affectsNextTurn: true };
    }

    case 'provider': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$provider',
          reason: 'Interactive provider hub is unavailable while busy; use $provider use|enable|disable|remove <id>.',
        };
      }
      const parts = rest.split(/\s+/u);
      const sub = parts[0]!.toLowerCase();
      if (sub === 'list') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'use' || sub === 'enable' || sub === 'disable' || sub === 'remove') {
        return { kind: 'immediate', affectsNextTurn: Boolean(parts[1]) };
      }
      if (sub === 'catalog' || sub === 'add' || sub === 'refresh' || sub === 'senv') {
        return {
          kind: 'blocked',
          command: `$provider ${sub}`,
          reason: 'Provider catalog, refresh, and senv import commands are unavailable while busy.',
        };
      }
      return { kind: 'immediate', affectsNextTurn: false };
    }

    case 'role':
    case 'roles': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$role',
          reason: 'Interactive role studio is unavailable while busy; pass a subcommand (e.g. $role set ...).',
        };
      }
      const tokens = rest.split(/\s+/u).filter(Boolean);
      const sub = (tokens[0] ?? '').toLowerCase();
      if (sub === 'list' || sub === 'ls' || sub === 'show') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'set' || sub === 'reset') {
        return { kind: 'immediate', affectsNextTurn: true };
      }
      if (sub === 'council') {
        const action = (tokens[1] ?? '').toLowerCase();
        if (
          action === 'preset' ||
          action === 'master' ||
          action === 'add' ||
          action === 'add-seat' ||
          action === 'remove' ||
          action === 'rm' ||
          action === 'remove-seat' ||
          action === 'clear'
        ) {
          return { kind: 'immediate', affectsNextTurn: true };
        }
        return { kind: 'immediate', affectsNextTurn: false };
      }
      return { kind: 'immediate', affectsNextTurn: false };
    }

    case 'assign': {
      const parts = rest ? rest.split(/\s+/u) : [];
      if (parts.length >= 2) {
        return { kind: 'immediate', affectsNextTurn: true };
      }
      return {
        kind: 'blocked',
        command: '$assign',
        reason: 'Interactive subtask/agent picker is unavailable while busy; pass $assign <key> <spec>.',
      };
    }

    case 'worktree': {
      return { kind: 'immediate', affectsNextTurn: true };
    }

    case 'orc': {
      const parsedOrc = parseOrcCommandArgs(rest);
      if (parsedOrc.kind === 'menu') {
        return {
          kind: 'blocked',
          command: '$orc',
          reason:
            'Interactive $orc menu is unavailable while busy; pass $orc init --gitignore, $orc config, or $orc <prompt>.',
        };
      }
      if (parsedOrc.kind === 'config' || parsedOrc.kind === 'help') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (parsedOrc.kind === 'init') {
        if (parsedOrc.dryRun || parsedOrc.addToGitignore !== undefined) {
          return { kind: 'immediate', affectsNextTurn: false };
        }
        return {
          kind: 'blocked',
          command: '$orc init',
          reason:
            'Interactive .gitignore confirmation is unavailable while busy; pass $orc init --gitignore or $orc init --no-gitignore.',
        };
      }
      return { kind: 'queue' };
    }

    case 'council':
      return rest ? { kind: 'queue' } : { kind: 'immediate', affectsNextTurn: false };

    case 'review': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$review',
          reason:
            'Interactive review picker is unavailable while busy; pass an explicit scope (e.g. $review uncommitted) to queue it.',
        };
      }
      const sub = rest.split(/\s+/u)[0]!.toLowerCase();
      if (
        isHelpFlagToken(sub) ||
        sub === 'inspect' ||
        sub === 'status' ||
        sub === 'preview' ||
        sub === 'prefs' ||
        sub === 'pref'
      ) {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'probe') {
        return {
          kind: 'blocked',
          command: '$review probe',
          reason: 'Probing ACP review capabilities is unavailable while a turn is running.',
        };
      }
      return { kind: 'queue' };
    }

    case 'kb':
    case 'mcp':
    case 'hook':
    case 'skill':
    case 'wrap':
    case 'qp':
    case 'quick-prompt':
      return { kind: 'immediate', affectsNextTurn: false };

    case 'prompt':
      if (isHelpFlagToken(rest)) {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      return rest
        ? { kind: 'queue' }
        : {
            kind: 'blocked',
            command: '$prompt',
            reason: 'Interactive prompt picker is unavailable while busy; pass $prompt <template> [args].',
          };

    case 'domain': {
      const lower = rest.toLowerCase();
      return isHelpFlagToken(lower) || lower === 'list' || lower === 'show' || lower.startsWith('show ')
        ? { kind: 'immediate', affectsNextTurn: false }
        : {
            kind: 'blocked',
            command: '$domain',
            reason: 'Switching, creating, renaming, or deleting domains is unavailable while a turn is running.',
          };
    }

    case 'session': {
      if (
        rest === 'list' ||
        rest.startsWith('list ') ||
        rest === 'show' ||
        rest.startsWith('show ') ||
        rest === 'wrapup' ||
        (rest.startsWith('wrapup ') && !/(?:^|\s)clear$/iu.test(rest.slice(6).trim())) ||
        rest === 'inbox' ||
        rest === 'ack' ||
        rest.startsWith('ack ')
      ) {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (rest === 'digest' || rest.startsWith('digest ')) {
        return { kind: 'queue' };
      }
      const sp = rest.indexOf(' ');
      const sesSub = (sp >= 0 ? rest.slice(0, sp) : rest).toLowerCase();
      const sesSubRest = sp >= 0 ? rest.slice(sp + 1).trim() : '';
      if (
        (sesSub === 'pause' ||
          sesSub === 'cancel' ||
          sesSub === 'archive' ||
          sesSub === 'resume' ||
          sesSub === 'reply') &&
        sesSubRest.length > 0
      ) {
        const firstTarget = sesSubRest.split(/\s+/u)[0] ?? '';
        const targetsActive =
          Boolean(ctx.activeSessionCode) &&
          firstTarget.toLowerCase() === ctx.activeSessionCode!.toLowerCase();
        if (!targetsActive) {
          return { kind: 'immediate', affectsNextTurn: false };
        }
      }
      return {
        kind: 'blocked',
        command: '$session',
        reason: 'Switching or mutating the active work session is unavailable while a turn is running.',
      };
    }

    case 'task': {
      const sub = rest.split(/\s+/u)[0]?.toLowerCase() ?? '';
      if (!sub || sub === 'list' || sub === 'ls') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      return {
        kind: 'blocked',
        command: '$task',
        reason: 'Mutating session tasks is unavailable while a synchronous turn is running.',
      };
    }

    case 'clear':
      return {
        kind: 'blocked',
        command: '$clear',
        reason: 'Clearing the feed is unavailable while a turn is streaming.',
      };

    case 'board':
    case 'new':
    case 'back':
    case 'attach':
    case 'done':
    case 'subtask':
    case 'plan':
    case 'revise':
    case 'approve':
    case 'split':
    case 'run':
    case 'retry':
    case 'discover':
    case 'probe':
    case 'senv':
      return {
        kind: 'blocked',
        command: `$${cmdName}`,
        reason: 'Unavailable while a turn is running; wait for completion or press Esc to cancel.',
      };

    case 'doctor': {
      const sub = rest.trim().split(/\s+/u)[0]?.toLowerCase() ?? '';
      if (sub === 'history' || sub === 'list' || sub === 'ls' || sub === 'show' || sub === 'view') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      return {
        kind: 'blocked',
        command: '$doctor',
        reason: 'Unavailable while a turn is running; wait for completion or press Esc to cancel.',
      };
    }

    default: {
      if (isSessionContextShorthandCommand(cmdName)) {
        if (ctx.hasActiveWorkSession) {
          if (cmdName === 'show' || cmdName === 'ack') {
            return { kind: 'immediate', affectsNextTurn: false };
          }
          return {
            kind: 'blocked',
            command: `$${cmdName}`,
            reason: 'Mutating the active work session is unavailable while a turn is running; wait for completion or press Esc to cancel.',
          };
        }
        if (ctx.acpCommandNames?.has(cmdName)) {
          return { kind: 'queue' };
        }
        return {
          kind: 'blocked',
          command: `$${cmdName}`,
          reason: `'$${cmdName}' requires an active work session context. Enter a work session first ($session use) or use '$session ${cmdName}'.`,
        };
      }
      if (ctx.acpCommandNames?.has(cmdName)) {
        return { kind: 'queue' };
      }
      return { kind: 'unknown', command: cmdName };
    }
  }
}

