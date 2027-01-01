import fs from 'node:fs';
import path from 'node:path';
import type { OrcApp } from '../app/orc-app.js';
import {
  formatMutationScope,
  formatMutationScopeTag,
} from '../app/mutation-scope.js';
import {
  ALL_PROMPT_TARGET_KEYS,
  DEFAULT_PROMPT_OVERRIDE_MODE,
  parsePromptOverrideModeStrict,
  parsePromptTarget,
  type ParsedPromptTarget,
} from '../domain/prompt-overrides.js';
import { fmt, printJson } from './cli-format.js';
import type { ConfigChangePreview } from './config-confirm.js';
import { renderTable } from './render.js';

type WithAppFn = <T>(fn: (app: OrcApp) => Promise<T>) => Promise<T>;

export function parsePromptTargetWithHelp(raw: string): ParsedPromptTarget {
  const parsed = parsePromptTarget(raw);
  if (!parsed) {
    throw new Error(
      `Invalid prompt target '${raw}'. Expected one of: ${ALL_PROMPT_TARGET_KEYS.join(', ')}.`,
    );
  }
  return parsed;
}

function summarizeContent(content: string, maxChars = 64): string {
  const oneLine = content.replace(/\s+/gu, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
}

function resolvePromptContentInput(opts: {
  readonly content?: string;
  readonly file?: string;
}): string {
  const hasContent = opts.content !== undefined;
  const hasFile = opts.file !== undefined;
  if (hasContent && hasFile) {
    throw new Error("Specify either '--content <text>' or '--file <path>', not both.");
  }
  if (!hasContent && !hasFile) {
    throw new Error("Provide prompt content via '--content <text>' or '--file <path>'.");
  }
  if (hasFile) {
    const resolved = path.resolve(String(opts.file));
    try {
      return fs.readFileSync(resolved, 'utf8');
    } catch (err) {
      throw new Error(
        `Failed to read prompt file '${resolved}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return String(opts.content);
}

export interface PromptListCommandOptions {
  readonly domain?: string;
  readonly effective?: boolean;
  readonly json?: boolean;
}

export interface PromptGetCommandOptions {
  readonly domain?: string;
  readonly effective?: boolean;
  readonly json?: boolean;
}

export interface PromptSetCommandOptions {
  readonly content?: string;
  readonly file?: string;
  readonly mode?: string;
  readonly domain?: string;
  readonly global?: boolean;
  readonly json?: boolean;
  readonly confirm?: (preview: ConfigChangePreview) => Promise<boolean>;
}

export interface PromptUnsetCommandOptions {
  readonly domain?: string;
  readonly global?: boolean;
  readonly json?: boolean;
  readonly confirm?: (preview: ConfigChangePreview) => Promise<boolean>;
}

export async function runPromptListCommand(
  withApp: WithAppFn,
  opts: PromptListCommandOptions,
): Promise<void> {
  await withApp(async (app) => {
    const domain = opts.domain ? app.prompts.resolveDomainRef(opts.domain) : undefined;
    const effective = Boolean(opts.effective);
    const scope = effective ? 'effective' : domain ? 'domain' : 'global';
    const entries = app.prompts.listOverrides({
      ...(domain ? { domain } : {}),
      ...(effective ? { effective: true } : {}),
    });
    if (opts.json) {
      printJson({
        scope,
        ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
        effective,
        count: entries.length,
        entries,
      });
      return;
    }
    if (entries.length === 0) {
      const scopeLabel = domain
        ? effective
          ? `effective view for domain '${domain.slug}'`
          : `domain '${domain.slug}'`
        : effective
          ? 'effective global view'
          : 'global scope';
      process.stdout.write(
        `${fmt.dim(`(No custom prompt overrides configured for ${scopeLabel}.)`)}\n`,
      );
      return;
    }
    process.stdout.write(
      `${renderTable(
        ['Target', 'Mode', 'Source', 'Updated', 'Preview'],
        entries.map((entry) => [
          entry.target,
          entry.mode,
          entry.source,
          entry.updatedAt ?? '-',
          summarizeContent(entry.content),
        ]),
      )}\n`,
    );
  });
}

export async function runPromptGetCommand(
  withApp: WithAppFn,
  target: string,
  opts: PromptGetCommandOptions,
): Promise<void> {
  const parsed = parsePromptTargetWithHelp(target);
  await withApp(async (app) => {
    const domain = opts.domain ? app.prompts.resolveDomainRef(opts.domain) : undefined;
    const effective = Boolean(opts.effective);
    const scope = effective ? 'effective' : domain ? 'domain' : 'global';
    const entry = app.prompts.getOverrideEntry(parsed, {
      ...(domain ? { domain } : {}),
      ...(effective ? { effective: true } : {}),
    });
    if (opts.json) {
      printJson({
        scope,
        target: parsed.key,
        found: Boolean(entry),
        ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
        effective,
        entry: entry ?? null,
      });
      return;
    }
    if (!entry) {
      const scopeLabel = domain ? `domain '${domain.slug}'` : 'global scope';
      process.stdout.write(
        `${fmt.dim(`(No custom prompt override set for '${parsed.key}' in ${scopeLabel}.)`)}\n`,
      );
      return;
    }
    const lines: string[] = [
      `Target: ${entry.target}`,
      `Scope: ${entry.scope}${domain ? ` (${domain.slug})` : ''}`,
      `Mode: ${entry.mode}`,
      `Source: ${entry.source}`,
      ...(entry.updatedAt ? [`Updated: ${entry.updatedAt}`] : []),
      '',
      entry.content,
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  });
}

export async function runPromptSetCommand(
  withApp: WithAppFn,
  target: string,
  opts: PromptSetCommandOptions,
): Promise<void> {
  const parsed = parsePromptTargetWithHelp(target);
  const mode = parsePromptOverrideModeStrict(opts.mode ?? DEFAULT_PROMPT_OVERRIDE_MODE);
  const content = resolvePromptContentInput(opts);
  await withApp(async (app) => {
    const resolvedDomain =
      opts.domain && !opts.global ? app.prompts.resolveDomainRef(opts.domain) : undefined;
    const scopeOpts = {
      ...(opts.global ? { global: true } : {}),
      ...(opts.domain ? { domain: resolvedDomain ?? opts.domain } : {}),
    };
    const resolvedScope = app.resolveMutationScope(scopeOpts);
    const domain = resolvedScope.kind === 'domain' ? resolvedScope.domain : undefined;
    const scopeLabel = domain ? `domain '${domain.slug}'` : 'global';
    if (opts.confirm) {
      const existing = app.prompts.getOverrideEntry(parsed, {
        ...(domain ? { domain } : {}),
      });
      const ok = await opts.confirm({
        action: 'prompt set',
        target: `${parsed.key} (${scopeLabel})`,
        changes: [
          { field: 'mode', before: existing?.mode ?? '(none)', after: mode },
          {
            field: 'content',
            before: existing ? summarizeContent(existing.content) : '(none)',
            after: summarizeContent(content),
          },
        ],
      });
      if (!ok) return;
    }
    const { scope, override: saved } = app.prompts.setOverride(
      parsed,
      { mode, content },
      scopeOpts,
    );
    const scopeStr = formatMutationScope(scope);
    const scopeTag = formatMutationScopeTag(scope);
    if (opts.json) {
      printJson({
        ok: true,
        scope: scopeStr,
        target: parsed.key,
        ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
        override: saved,
      });
      return;
    }
    process.stdout.write(
      `${fmt.green(`Updated ${scopeLabel} prompt override '${parsed.key}'`)} (mode=${saved.mode ?? mode}) ${scopeTag}\n`,
    );
  });
}

export async function runPromptUnsetCommand(
  withApp: WithAppFn,
  target: string,
  opts: PromptUnsetCommandOptions,
): Promise<void> {
  const parsed = parsePromptTargetWithHelp(target);
  await withApp(async (app) => {
    const resolvedDomain =
      opts.domain && !opts.global ? app.prompts.resolveDomainRef(opts.domain) : undefined;
    const scopeOpts = {
      ...(opts.global ? { global: true } : {}),
      ...(opts.domain ? { domain: resolvedDomain ?? opts.domain } : {}),
    };
    const resolvedScope = app.resolveMutationScope(scopeOpts);
    const domain = resolvedScope.kind === 'domain' ? resolvedScope.domain : undefined;
    const scopeLabel = domain ? `domain '${domain.slug}'` : 'global';
    if (opts.confirm) {
      const existing = app.prompts.getOverrideEntry(parsed, {
        ...(domain ? { domain } : {}),
      });
      const ok = await opts.confirm({
        action: 'prompt unset',
        target: `${parsed.key} (${scopeLabel})`,
        danger: true,
        changes: [
          {
            field: 'override',
            before: existing ? `${existing.mode}: ${summarizeContent(existing.content)}` : '(not set)',
            after: '(removed)',
          },
        ],
      });
      if (!ok) return;
    }
    const { scope, removed } = app.prompts.unsetOverride(parsed, scopeOpts);
    const scopeStr = formatMutationScope(scope);
    const scopeTag = formatMutationScopeTag(scope);
    if (opts.json) {
      printJson({
        ok: true,
        removed,
        scope: scopeStr,
        target: parsed.key,
        ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
      });
      return;
    }
    if (removed) {
      process.stdout.write(
        `${fmt.green(`Removed ${scopeLabel} prompt override '${parsed.key}'`)} ${scopeTag}\n`,
      );
    } else {
      process.stdout.write(
        `${fmt.dim(`No ${scopeLabel} prompt override was set for '${parsed.key}'.`)} ${scopeTag}\n`,
      );
    }
  });
}
