import {
  isOrcConfigSection,
  ORC_CONFIG_SECTIONS,
  type OrcConfigSection,
} from './orc-command.js';

export const SETTING_CONVERGED_COMMANDS = [
  'main',
  'provider',
  'decision',
  'kb',
  'permission',
  'output',
  'lang',
  'context',
] as const;

export type SettingConvergedCommand = (typeof SETTING_CONVERGED_COMMANDS)[number];

export type SettingSubcommandGroup =
  | 'Inspect'
  | 'Preferences'
  | 'Main'
  | 'Agents'
  | 'Workflows';

export interface SettingSubcommandDefinition {
  readonly id: SettingSubcommandId;
  readonly group: SettingSubcommandGroup;
  readonly aliases?: readonly string[];
  readonly argumentHint?: string;
  readonly description: string;
}

const SETTING_SUBCOMMAND_ENTRIES = [
  {
    id: 'show',
    group: 'Inspect',
    aliases: ['status', 'config'],
    argumentHint: '[section]',
    description: 'Show sanitized orc configuration snapshot',
  },
  {
    id: 'about',
    group: 'Inspect',
    description: 'Show orc version, runtime info, and release notes',
  },
  {
    id: 'output',
    group: 'Preferences',
    argumentHint: '[standard|minimal]',
    description: 'Switch reply output mode (standard / minimal)',
  },
  {
    id: 'lang',
    group: 'Preferences',
    argumentHint: '[auto|zh|en|toggle]',
    description: 'Switch UI language (auto / zh-CN / en-US)',
  },
  {
    id: 'permission',
    group: 'Preferences',
    aliases: ['perm'],
    argumentHint: '[readonly|ask|auto|guard [on|off]]',
    description: 'Switch tool permission mode or DangerGuard',
  },
  {
    id: 'delivery',
    group: 'Preferences',
    argumentHint: '[confirm_all|auto_local_confirm_remote]',
    description: 'Configure Git delivery confirmation mode (confirm_all / auto_local_confirm_remote)',
  },
  {
    id: 'context',
    group: 'Preferences',
    argumentHint: '[list|on|off]',
    description: 'Inspect or toggle workspace context auto-injection',
  },
  {
    id: 'worktree',
    group: 'Preferences',
    argumentHint: '[status|on|off]',
    description: 'Inspect or toggle default Git worktree isolation',
  },
  {
    id: 'main',
    group: 'Main',
    argumentHint: '[show|think <lvl|inherit>|style <sage|orchestrator>|agent <spec|inherit>]',
    description: 'Configure single-active Main session (think / style / agent)',
  },
  {
    id: 'decision',
    group: 'Main',
    argumentHint: '[show|on|off|agent|think|timeout|confidence|scenario|stats|history|test]',
    description: 'Configure Decision LLM engine, scenarios & audit stats',
  },
  {
    id: 'role',
    group: 'Agents',
    aliases: ['roles'],
    argumentHint: '[list|set|fallback|scenarios|scenario|reset|council ...]',
    description: 'Configure 10 built-in roles, scenario mappings & Council seats',
  },
  {
    id: 'preset',
    group: 'Agents',
    aliases: ['presets'],
    argumentHint: '[list|use|save|add|remove|move|next]',
    description: 'Manage Shift+Tab agent+model+effort presets',
  },
  {
    id: 'provider',
    group: 'Agents',
    aliases: ['senv'],
    argumentHint: '[list|use|catalog|add|senv|refresh|enable|disable|remove]',
    description: 'Manage LLM providers (models.dev & senv)',
  },
  {
    id: 'kb',
    group: 'Workflows',
    argumentHint: '[list|add|remove|enable|disable|default|probe|spaces|search|retrieval]',
    description: 'Manage external/local knowledge bases & auto-retrieval',
  },
  {
    id: 'mcp',
    group: 'Workflows',
    argumentHint: '[list|probe|tools|profile]',
    description: 'Inspect or configure external MCP proxy servers & tool profiles',
  },
  {
    id: 'hook',
    group: 'Workflows',
    argumentHint: '[list|enable|disable|test]',
    description: 'Inspect or manage declarative lifecycle hooks (Webhook & Exec)',
  },
  {
    id: 'skill',
    group: 'Workflows',
    argumentHint: '[policy list|set|remove]',
    description: 'Configure progressive skill activation policies & MCP profile bindings',
  },
  {
    id: 'review',
    group: 'Workflows',
    argumentHint: '[show|engine <builtin|acp|clear>|save <on|off>|reset]',
    description: 'Configure default code review preferences',
  },
  {
    id: 'wrap',
    group: 'Workflows',
    argumentHint: '[config|quick <on|off>|repo <owner/repo|none>|hook ...]',
    description: 'Configure post-completion unified wrap-up, GitHub issue repo & local hooks',
  },
] as const;

export type SettingSubcommandId = (typeof SETTING_SUBCOMMAND_ENTRIES)[number]['id'];

export const SETTING_SUBCOMMANDS: readonly SettingSubcommandDefinition[] =
  SETTING_SUBCOMMAND_ENTRIES;

export type ParsedSettingCommand =
  | { readonly kind: 'hub' }
  | { readonly kind: 'help' }
  | { readonly kind: 'about' }
  | { readonly kind: 'snapshot'; readonly section: OrcConfigSection }
  | {
      readonly kind: 'delegate';
      readonly subcommand: SettingSubcommandId;
      readonly targetCommand: string;
      readonly targetRest: string;
    }
  | {
      readonly kind: 'invalid';
      readonly subcommand: SettingSubcommandId;
      readonly message: string;
    }
  | {
      readonly kind: 'unknown';
      readonly subcommand: string;
      readonly message: string;
    };

const REVIEW_PREF_SUBACTIONS: ReadonlySet<string> = new Set([
  'show',
  'engine',
  'save',
  'reset',
]);

function splitHeadTail(input: string): { readonly head: string; readonly tail: string } {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(input);
  return {
    head: (match?.[1] ?? '').toLowerCase(),
    tail: (match?.[2] ?? '').trim(),
  };
}

export function resolveSettingCommand(rawRest: string): ParsedSettingCommand {
  const trimmed = rawRest.trim();
  if (!trimmed) {
    return { kind: 'hub' };
  }

  const { head, tail } = splitHeadTail(trimmed);

  if (head === 'help' || head === '-h' || head === '--help') {
    return { kind: 'help' };
  }

  if (head === 'about') {
    if (!tail) {
      return { kind: 'about' };
    }
    return {
      kind: 'invalid',
      subcommand: 'about',
      message: 'Usage: $setting about',
    };
  }

  if (head === 'show' || head === 'status' || head === 'config') {
    if (!tail) {
      return { kind: 'snapshot', section: 'all' };
    }
    const tokens = tail.split(/\s+/u).filter(Boolean);
    const tok = (tokens[0] ?? '').toLowerCase();
    if (tokens.length === 1 && isOrcConfigSection(tok)) {
      return { kind: 'snapshot', section: tok };
    }
    return {
      kind: 'invalid',
      subcommand: 'show',
      message: `Usage: $setting show [${ORC_CONFIG_SECTIONS.join('|')}]`,
    };
  }

  if (head === 'main') {
    return {
      kind: 'delegate',
      subcommand: 'main',
      targetCommand: 'main',
      targetRest: tail || 'show',
    };
  }

  if (head === 'role' || head === 'roles') {
    return {
      kind: 'delegate',
      subcommand: 'role',
      targetCommand: 'role',
      targetRest: tail,
    };
  }

  if (head === 'preset' || head === 'presets') {
    return {
      kind: 'delegate',
      subcommand: 'preset',
      targetCommand: 'preset',
      targetRest: tail,
    };
  }

  if (head === 'provider') {
    return {
      kind: 'delegate',
      subcommand: 'provider',
      targetCommand: 'provider',
      targetRest: tail,
    };
  }

  if (head === 'senv') {
    return {
      kind: 'delegate',
      subcommand: 'provider',
      targetCommand: 'provider',
      targetRest: tail ? `senv ${tail}` : 'senv',
    };
  }

  if (
    head === 'decision' ||
    head === 'kb' ||
    head === 'mcp' ||
    head === 'hook' ||
    head === 'skill' ||
    head === 'output' ||
    head === 'lang' ||
    head === 'context'
  ) {
    return {
      kind: 'delegate',
      subcommand: head,
      targetCommand: head,
      targetRest: tail,
    };
  }

  if (head === 'permission' || head === 'perm') {
    return {
      kind: 'delegate',
      subcommand: 'permission',
      targetCommand: 'permission',
      targetRest: tail,
    };
  }

  if (head === 'delivery') {
    return {
      kind: 'delegate',
      subcommand: 'delivery',
      targetCommand: 'delivery',
      targetRest: tail,
    };
  }

  if (head === 'worktree') {
    if (!tail) {
      return {
        kind: 'delegate',
        subcommand: 'worktree',
        targetCommand: 'worktree',
        targetRest: 'status',
      };
    }
    const tokens = tail.split(/\s+/u).filter(Boolean);
    const tok = (tokens[0] ?? '').toLowerCase();
    if (tokens.length === 1 && (tok === 'status' || tok === 'on' || tok === 'off')) {
      return {
        kind: 'delegate',
        subcommand: 'worktree',
        targetCommand: 'worktree',
        targetRest: tok,
      };
    }
    return {
      kind: 'invalid',
      subcommand: 'worktree',
      message:
        'Usage: $setting worktree [status | on | off] (use $worktree for list/create/clean/prune)',
    };
  }

  if (head === 'review') {
    if (!tail) {
      return {
        kind: 'delegate',
        subcommand: 'review',
        targetCommand: 'review',
        targetRest: 'prefs show',
      };
    }
    const { head: t0, tail: afterPrefs } = splitHeadTail(tail);
    if (t0 === 'prefs' || t0 === 'pref') {
      if (!afterPrefs) {
        return {
          kind: 'delegate',
          subcommand: 'review',
          targetCommand: 'review',
          targetRest: 'prefs show',
        };
      }
      const { head: nextTok } = splitHeadTail(afterPrefs);
      if (REVIEW_PREF_SUBACTIONS.has(nextTok)) {
        return {
          kind: 'delegate',
          subcommand: 'review',
          targetCommand: 'review',
          targetRest: `prefs ${afterPrefs}`,
        };
      }
    } else if (REVIEW_PREF_SUBACTIONS.has(t0)) {
      return {
        kind: 'delegate',
        subcommand: 'review',
        targetCommand: 'review',
        targetRest: `prefs ${tail}`,
      };
    }
    return {
      kind: 'invalid',
      subcommand: 'review',
      message:
        'Usage: $setting review [show | engine <builtin|acp|clear> | save <on|off> | reset]',
    };
  }

  if (head === 'wrap') {
    if (!tail) {
      return {
        kind: 'delegate',
        subcommand: 'wrap',
        targetCommand: 'wrap',
        targetRest: 'config',
      };
    }
    const { head: t0 } = splitHeadTail(tail);
    if (t0 === 'show' || t0 === 'status') {
      return {
        kind: 'delegate',
        subcommand: 'wrap',
        targetCommand: 'wrap',
        targetRest: 'config',
      };
    }
    if (t0 === 'config' || t0 === 'quick' || t0 === 'hook' || t0 === 'repo') {
      return {
        kind: 'delegate',
        subcommand: 'wrap',
        targetCommand: 'wrap',
        targetRest: tail,
      };
    }
    return {
      kind: 'invalid',
      subcommand: 'wrap',
      message:
        'Usage: $setting wrap [config | quick <on|off> | repo <owner/repo|none> | hook <unified|wrap|memory|better|skill|orc> ...]',
    };
  }

  return {
    kind: 'unknown',
    subcommand: head,
    message: `Unknown setting '${head}'. Available: ${SETTING_SUBCOMMANDS.map((s) => s.id).join(', ')}`,
  };
}

export function formatSettingUsage(): string {
  const lines: string[] = [
    'Usage: $setting [subcommand [args]]  (alias: $settings)',
    '  $setting                              — Open Settings Hub',
    '  $setting help                         — Show this settings reference',
  ];
  for (const sub of SETTING_SUBCOMMANDS) {
    const cmd = sub.argumentHint ? `$setting ${sub.id} ${sub.argumentHint}` : `$setting ${sub.id}`;
    lines.push(`  ${cmd} — ${sub.description}`);
  }
  return lines.join('\n');
}
