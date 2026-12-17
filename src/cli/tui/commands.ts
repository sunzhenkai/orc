import {
  CombinedAutocompleteProvider,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type SlashCommand,
} from '@mariozechner/pi-tui';
import type { HarnessSlashCommand } from 'harnix';
import {
  SKILL_INVOKE_PREFIX,
  type DiscoveredSkill,
  type PromptTemplate,
} from '../../adapters/workspace/workspace-inspector.js';

export interface OrcCommandMeta {
  readonly name: string;
  readonly group: 'Chat' | 'Task' | 'DAG' | 'Agent' | 'System';
  readonly argumentHint?: string;
  readonly description: string;
}

export interface OrcAutocompleteItem extends AutocompleteItem {
  readonly kind?: 'command' | 'prompt' | 'acp' | 'skill';
  readonly skillName?: string;
}

export function isSkillAutocompleteItem(
  item: AutocompleteItem | null | undefined,
): item is OrcAutocompleteItem & { readonly kind: 'skill'; readonly skillName: string } {
  return Boolean(
    item &&
      'kind' in item &&
      (item as OrcAutocompleteItem).kind === 'skill' &&
      typeof (item as OrcAutocompleteItem).skillName === 'string',
  );
}

export interface SlashTriggerContext {
  readonly prefix: string; // includes leading '/', e.g. '/task'
  readonly query: string; // text after '/', e.g. 'task'
  readonly atLineStart: boolean;
}

/**
 * Extracts a `/` completion trigger right before cursor.
 * Matches only at start-of-line or immediately after whitespace / `(` and rejects
 * nested paths containing a second `/` (e.g. `/usr/bin` or `src/app`).
 */
export function extractSlashTriggerContext(
  cursorLine: number,
  textBeforeCursor: string,
): SlashTriggerContext | null {
  const match = /(?:^|[\s(])(\/[^\s/()]*)$/u.exec(textBeforeCursor);
  if (!match?.[1]) return null;
  const prefix = match[1];
  const tokenStart = textBeforeCursor.length - prefix.length;
  const beforeToken = textBeforeCursor.slice(0, tokenStart);
  const atLineStart = cursorLine === 0 && beforeToken.trim() === '';
  return {
    prefix,
    query: prefix.slice(1),
    atLineStart,
  };
}

export const ORC_SLASH_COMMANDS: readonly OrcCommandMeta[] = [
  // Chat & Navigation
  { name: 'switch', group: 'Chat', description: 'Quick switcher for domains, tasks, sessions & subtasks (Ctrl+K)' },
  { name: 'domain', group: 'Chat', argumentHint: '[list|use <slug>|new <slug> <name>]', description: 'Switch or create isolated domains (picker if no args)' },
  { name: 'new', group: 'Chat', argumentHint: '[title]', description: 'Start a fresh general chat session' },
  { name: 'sessions', group: 'Chat', description: 'Browse & resume chat sessions with history replay' },
  { name: 'use', group: 'Chat', argumentHint: '<session-id>', description: 'Resume a specific chat session by id' },
  { name: 'promote', group: 'Chat', argumentHint: '[title]', description: 'Promote current chat into a structured 4-section task' },

  // Task & Planning
  { name: 'task', group: 'Task', argumentHint: '[list|new <title> :: <problem>|use <code>|show|exit]', description: 'Manage structured tasks (picker if no args)' },
  { name: 'plan', group: 'Task', argumentHint: '[show]', description: 'Generate 4-section plan (or open plan viewer with show / Ctrl+P)' },
  { name: 'revise', group: 'Task', argumentHint: '<feedback>', description: 'Revise current plan into next version' },
  { name: 'approve', group: 'Task', description: 'Approve active plan version to unlock /split' },

  // Heterogeneous DAG & Takeover
  { name: 'split', group: 'DAG', description: 'Split approved plan into a validated subtask DAG' },
  { name: 'subtasks', group: 'DAG', description: 'Inspect subtask DAG status, dependencies & bindings' },
  { name: 'assign', group: 'DAG', argumentHint: '[<key> <kind:id[@model]|inherit>]', description: 'Bind distinct agent + model to a subtask (interactive if no args)' },
  { name: 'run', group: 'DAG', argumentHint: '[concurrency]', description: 'Execute subtask DAG with live progress, handoff & approval' },
  { name: 'attach', group: 'DAG', argumentHint: '[<key>]', description: 'Take over a subtask agent session directly (picker if no args)' },
  { name: 'done', group: 'DAG', argumentHint: '[summary]', description: 'Mark attached subtask completed and return to task' },
  { name: 'back', group: 'DAG', description: 'Exit subtask takeover or task mode back to parent track' },
  { name: 'retry', group: 'DAG', argumentHint: '<key> [kind:id[@model]]', description: 'Retry a failed subtask (optionally switching agent/model)' },
  { name: 'logs', group: 'DAG', argumentHint: '[key]', description: 'Inspect run logs and recorded events' },

  // Agent & Runtime
  { name: 'agent', group: 'Agent', argumentHint: '[native|pi|acp:<id>|kind:id[@model]]', description: 'Switch active agent (native / pi / one-click local ACP) (Ctrl+G)' },
  { name: 'model', group: 'Agent', argumentHint: '[all|refresh|<modelId>]', description: 'Select model for the active agent (Provider or ACP models) (Ctrl+L)' },
  { name: 'provider', group: 'Agent', argumentHint: '[list|use <id>|catalog [q]|add <id>|senv [alias]|refresh|disable <id>]', description: 'Manage LLM providers (models.dev catalog, senv import & active switch)' },
  { name: 'engine', group: 'Agent', argumentHint: '[native|pi|acp]', description: 'Switch active LLM loop engine (native vs pi vs acp)' },
  { name: 'agents', group: 'Agent', description: 'Show configured harnix harnesses, providers & ACP agents' },
  { name: 'discover', group: 'Agent', description: 'Scan and sync locally installed ACP coding agents' },
  { name: 'probe', group: 'Agent', argumentHint: '[native|pi|acp]', description: 'Probe harness connectivity & health' },
  { name: 'think', group: 'Agent', argumentHint: '[off|low|medium|high]', description: 'Set or cycle reasoning effort (Shift+Tab)' },
  { name: 'perm', group: 'Agent', argumentHint: '[readonly|ask|auto]', description: 'Switch tool execution permission mode' },

  // Workspace & System
  { name: 'context', group: 'System', argumentHint: '[on|off|list]', description: 'Inspect or toggle auto-loaded workspace context files & skills' },
  { name: 'prompt', group: 'System', argumentHint: '<template> [args]', description: 'Expand a custom prompt template from .orc/prompts/' },
  { name: 'doctor', group: 'System', description: 'Run workspace, credentials, ACP binary & skill collision diagnostics' },
  { name: 'expand', group: 'System', description: 'Toggle collapsed thinking, tool cards & shell output (Ctrl+O)' },
  { name: 'clear', group: 'System', description: 'Clear visible message feed (keeps persisted history)' },
  { name: 'help', group: 'System', description: 'Show keyboard shortcuts & command reference' },
  { name: 'exit', group: 'System', description: 'Quit orc' },
];

export interface DynamicCompletionSources {
  readonly cwd: string;
  readonly promptTemplates: readonly PromptTemplate[];
  readonly acpCommands: readonly HarnessSlashCommand[];
  readonly skills?: readonly DiscoveredSkill[];
  readonly domainSlugs: readonly string[];
  readonly taskCodes: readonly string[];
  readonly subtaskKeys: readonly string[];
  readonly providerIds: readonly string[];
}

function scoreSubsequence(text: string, query: string): number {
  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let ti = 0; ti < text.length && qi < query.length; ti += 1) {
    if (text[ti] === query[qi]) {
      qi += 1;
      consecutive += 1;
      score += consecutive * 4;
    } else {
      consecutive = 0;
    }
  }
  return qi === query.length ? score : -1;
}

function scoreSlashEntry(
  name: string,
  description: string,
  query: string,
  priorityBoost = 0,
): number {
  if (!query) return 100 + priorityBoost;
  const q = query.toLowerCase();
  const n = name.toLowerCase();
  const d = description.toLowerCase();

  if (n === q) return 1000 + priorityBoost;
  if (n.startsWith(q)) return 800 - (n.length - q.length) + priorityBoost;
  const idx = n.indexOf(q);
  if (idx >= 0) return 600 - idx * 2 + priorityBoost;
  const subseq = scoreSubsequence(n, q);
  if (subseq >= 0) return 400 + Math.min(150, subseq) + priorityBoost;
  if (d.includes(q)) return 200 + priorityBoost;
  return -1;
}

/**
 * Dynamic autocomplete provider combining orc's grouped slash commands,
 * workspace prompt templates, ACP-advertised slash commands, universal skills
 * (triggered via `/` at line start or inline after whitespace, replaced with `$skill-name`),
 * and `@file` path lookup.
 */
export class OrcAutocompleteProvider implements AutocompleteProvider {
  private inner: CombinedAutocompleteProvider;
  private sources: DynamicCompletionSources;
  private commandItems: OrcAutocompleteItem[] = [];
  private skillItems: OrcAutocompleteItem[] = [];

  constructor(initial: DynamicCompletionSources) {
    this.sources = initial;
    this.inner = this.buildProvider(initial);
  }

  update(sources: DynamicCompletionSources): void {
    this.sources = sources;
    this.inner = this.buildProvider(sources);
  }

  private buildProvider(sources: DynamicCompletionSources): CombinedAutocompleteProvider {
    const commands: SlashCommand[] = ORC_SLASH_COMMANDS.map((cmd) => ({
      name: cmd.name,
      description: `[${cmd.group}] ${cmd.description}`,
      ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
      getArgumentCompletions: (argPrefix: string) =>
        this.getArgumentCompletions(cmd.name, argPrefix, sources),
    }));

    const slashItems: OrcAutocompleteItem[] = ORC_SLASH_COMMANDS.map((cmd) => {
      const desc = `[${cmd.group}] ${cmd.description}`;
      const fullDesc = cmd.argumentHint ? `${cmd.argumentHint} — ${desc}` : desc;
      return {
        value: cmd.name,
        label: cmd.name,
        description: fullDesc,
        kind: 'command',
      };
    });

    // Add prompt templates as `/tpl:<name>` shortcuts
    for (const tpl of sources.promptTemplates) {
      const tplName = `tpl:${tpl.name}`;
      const desc = `[Prompt:${tpl.scope}] ${tpl.description}`;
      commands.push({
        name: tplName,
        description: desc,
        argumentHint: '[args]',
      });
      slashItems.push({
        value: tplName,
        label: tplName,
        description: `[args] — ${desc}`,
        kind: 'prompt',
      });
    }

    // Merge ACP agent advertised commands (avoid duplicating built-in orc names)
    const builtInNames = new Set(commands.map((c) => c.name));
    for (const acpCmd of sources.acpCommands) {
      const cleanName = acpCmd.name.replace(/^\/+/u, '').trim();
      if (!cleanName || builtInNames.has(cleanName)) continue;
      builtInNames.add(cleanName);
      const desc = `[ACP] ${acpCmd.description ?? 'Agent slash command'}`;
      commands.push({
        name: cleanName,
        description: desc,
        ...(acpCmd.inputHint ? { argumentHint: acpCmd.inputHint } : {}),
      });
      slashItems.push({
        value: cleanName,
        label: cleanName,
        description: acpCmd.inputHint ? `${acpCmd.inputHint} — ${desc}` : desc,
        kind: 'acp',
      });
    }

    // Universal skills (kept separate so inline `/` filters only skills and collisions with built-ins never drop skills)
    const skills = [...(sources.skills ?? [])].sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    this.skillItems = skills.map((skill) => {
      const cleanDesc = skill.description.replace(/\s+/gu, ' ').trim();
      return {
        value: skill.name,
        label: `${SKILL_INVOKE_PREFIX}${skill.name}`,
        description: `[Skill:${skill.scope}] ${cleanDesc || skill.displayPath}`,
        kind: 'skill',
        skillName: skill.name,
      };
    });

    this.commandItems = slashItems;
    return new CombinedAutocompleteProvider(commands, sources.cwd);
  }

  private filterSlashEntries(
    entries: readonly OrcAutocompleteItem[],
    query: string,
  ): OrcAutocompleteItem[] {
    if (!query) return [...entries];
    const scored: Array<{ item: OrcAutocompleteItem; score: number; order: number }> = [];
    entries.forEach((item, idx) => {
      const boost = item.kind === 'skill' && item.description?.startsWith('[Skill:project]') ? 5 : 0;
      const score = scoreSlashEntry(item.value, item.description ?? '', query, boost);
      if (score >= 0) {
        scored.push({ item, score, order: idx });
      }
    });
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    return scored.map((s) => s.item);
  }

  private getArgumentCompletions(
    cmdName: string,
    argPrefix: string,
    sources: DynamicCompletionSources,
  ): AutocompleteItem[] | null {
    const lower = argPrefix.toLowerCase();
    const filterItems = (items: AutocompleteItem[]): AutocompleteItem[] | null => {
      const matched = lower
        ? items.filter(
            (i) =>
              i.value.toLowerCase().includes(lower) ||
              i.label.toLowerCase().includes(lower),
          )
        : items;
      return matched.length > 0 ? matched : null;
    };

    if (cmdName === 'think') {
      return filterItems([
        { value: 'off', label: 'off', description: 'Disable extended reasoning' },
        { value: 'low', label: 'low', description: 'Fast minimal reasoning' },
        { value: 'medium', label: 'medium', description: 'Balanced reasoning' },
        { value: 'high', label: 'high', description: 'Deep reasoning effort' },
      ]);
    }
    if (cmdName === 'perm') {
      return filterItems([
        { value: 'readonly', label: 'readonly', description: 'Block all writes & shell execution' },
        { value: 'ask', label: 'ask', description: 'Prompt interactively for write/exec' },
        { value: 'auto', label: 'auto', description: 'Auto-approve workspace tool calls' },
      ]);
    }
    if (cmdName === 'context') {
      return filterItems([
        { value: 'list', label: 'list', description: 'Show loaded context files, skills & templates' },
        { value: 'on', label: 'on', description: 'Auto-inject workspace context files' },
        { value: 'off', label: 'off', description: 'Disable auto context injection' },
      ]);
    }
    if (cmdName === 'provider') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List configured providers & active selection' },
        { value: 'catalog', label: 'catalog', description: 'Browse & add 3rd-party providers from models.dev' },
        { value: 'senv', label: 'senv', description: 'Import provider(s) from senv ai provider' },
        { value: 'refresh', label: 'refresh', description: 'Refresh local models.dev catalog cache' },
        ...sources.providerIds.map((id) => ({
          value: `use ${id}`,
          label: `use ${id}`,
          description: `Set '${id}' as active provider`,
        })),
      ]);
    }
    if (cmdName === 'engine') {
      return filterItems([
        { value: 'native', label: 'native', description: 'Use built-in native tool loop harness' },
        { value: 'pi', label: 'pi', description: 'Use pi-agent-core harness' },
        { value: 'acp', label: 'acp', description: 'Use local ACP coding agent harness' },
      ]);
    }
    if (cmdName === 'model') {
      return filterItems([
        { value: 'all', label: 'all', description: 'Show models across all enabled providers' },
        { value: 'refresh', label: 'refresh', description: 'Re-probe models advertised by active ACP agent' },
      ]);
    }
    if (cmdName === 'agent') {
      return filterItems([
        { value: 'native', label: 'native', description: 'Switch to built-in native harness' },
        { value: 'pi', label: 'pi', description: 'Switch to pi-agent-core harness' },
      ]);
    }
    if (cmdName === 'probe') {
      return filterItems([
        { value: 'native', label: 'native', description: 'Probe native LLM harness' },
        { value: 'pi', label: 'pi', description: 'Probe pi harness' },
        { value: 'acp', label: 'acp', description: 'Probe configured ACP coding agents' },
      ]);
    }
    if (cmdName === 'prompt') {
      return filterItems(
        sources.promptTemplates.map((t) => ({
          value: t.name,
          label: t.name,
          description: `[${t.scope}] ${t.description}`,
        })),
      );
    }
    if (cmdName === 'domain') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List all domains' },
        ...sources.domainSlugs.map((slug) => ({
          value: `use ${slug}`,
          label: `use ${slug}`,
          description: `Switch to domain '${slug}'`,
        })),
      ]);
    }
    if (cmdName === 'task') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List tasks in current domain' },
        { value: 'show', label: 'show', description: 'Show active task overview' },
        { value: 'exit', label: 'exit', description: 'Return to general chat' },
        ...sources.taskCodes.map((code) => ({
          value: `use ${code}`,
          label: `use ${code}`,
          description: `Open task ${code}`,
        })),
      ]);
    }
    if (cmdName === 'attach' || cmdName === 'assign' || cmdName === 'retry' || cmdName === 'logs') {
      return filterItems(
        sources.subtaskKeys.map((k) => ({
          value: k,
          label: k,
          description: `Subtask ${k}`,
        })),
      );
    }
    return null;
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const currentLine = lines[cursorLine] ?? '';
    const textBeforeCursor = currentLine.slice(0, cursorCol);

    // 1. Check slash trigger (at line start: commands + templates + ACP + universal skills; inline: universal skills only)
    const slashCtx = extractSlashTriggerContext(cursorLine, textBeforeCursor);
    if (slashCtx) {
      if (slashCtx.atLineStart) {
        const candidates = [...this.commandItems, ...this.skillItems];
        const filtered = this.filterSlashEntries(candidates, slashCtx.query);
        if (filtered.length === 0) return null;
        return { items: filtered, prefix: slashCtx.prefix };
      }
      // Inline `/` (after whitespace or `(`) filters universal skills
      if (this.skillItems.length > 0) {
        const filtered = this.filterSlashEntries(this.skillItems, slashCtx.query);
        if (filtered.length > 0) {
          return { items: filtered, prefix: slashCtx.prefix };
        }
      }
      // If user explicitly pressed Tab on a non-matching inline slash, fall through to file completion
      if (!options.force) return null;
    }

    return this.inner.getSuggestions(lines, cursorLine, cursorCol, options);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    if (isSkillAutocompleteItem(item)) {
      const currentLine = lines[cursorLine] ?? '';
      const startCol = Math.max(0, cursorCol - prefix.length);
      const beforePrefix = currentLine.slice(0, startCol);
      const afterCursor = currentLine.slice(cursorCol);
      const token = `${SKILL_INVOKE_PREFIX}${item.skillName}`;
      const hasFollowingSpace = afterCursor.startsWith(' ');
      const inserted = hasFollowingSpace ? token : `${token} `;
      const newLine = `${beforePrefix}${inserted}${afterCursor}`;
      const newLines = [...lines];
      newLines[cursorLine] = newLine;
      return {
        lines: newLines,
        cursorLine,
        cursorCol: beforePrefix.length + token.length + 1,
      };
    }

    return this.inner.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  }

  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    const currentLine = lines[cursorLine] ?? '';
    const textBeforeCursor = currentLine.slice(0, cursorCol);
    if (extractSlashTriggerContext(cursorLine, textBeforeCursor) && this.skillItems.length > 0) {
      return true;
    }
    return this.inner.shouldTriggerFileCompletion(lines, cursorLine, cursorCol);
  }

  getSkillCount(): number {
    return this.sources.skills?.length ?? 0;
  }
}
