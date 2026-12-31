import { isRoleId, ROLE_IDS, type RoleId } from './roles.js';

export const ROLE_MENTION_NAMES: ReadonlySet<string> = new Set<string>(ROLE_IDS);
const NON_INVOCABLE_MENTION_ROLES: ReadonlySet<RoleId> = new Set<RoleId>(['main', 'decider']);

export interface RoleInvocation {
  readonly roleId: RoleId;
  readonly preset?: string;
  readonly prompt: string;
  readonly rawToken: string;
  readonly isInline: boolean;
}

const LEADING_ROLE_REGEX =
  /^@([A-Za-z][A-Za-z0-9_-]*)(?::([A-Za-z0-9_-]+))?(?:\s+([\s\S]*)|$)$/u;

const ROLE_TOKEN_SCAN_REGEX =
  /(?:^|[\s(（])@([A-Za-z][A-Za-z0-9_-]*)(?::([A-Za-z0-9_-]+))?(?=$|[\s)）,.，。:;!?！？])/gu;

/**
 * Replaces fenced code blocks and inline code spans with same-length spaces so
 * `extractRoleMentionNames` never highlights tokens inside code samples.
 */
function maskCodeSpans(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]*`/gu, (m) => ' '.repeat(m.length));
}

/**
 * Parses an explicit `@role` invocation from user input:
 * - Leading `@orchestrator`, `@explorer`, `@oracle`, `@reviewer`, `@council[:preset]`, `@designer`, `@fixer`
 *   (only at the start of trimmed input, for all 7 built-in roles)
 *
 * Returns `null` for mid-sentence mentions, quoted/pasted text, ordinary prompts, or `@path` file references.
 * `RoleInvocation.isInline` is retained for type compatibility and is always `false`.
 */
export function parseRoleInvocation(rawInput: string): RoleInvocation | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const leading = LEADING_ROLE_REGEX.exec(trimmed);
  if (leading?.[1]) {
    const candidate = leading[1].toLowerCase();
    const presetRaw = leading[2]?.trim().toLowerCase();
    if (isRoleId(candidate) && !NON_INVOCABLE_MENTION_ROLES.has(candidate)) {
      if (presetRaw && candidate !== 'council') {
        return null;
      }
      const rawToken = presetRaw ? `@${leading[1]}:${leading[2]}` : `@${leading[1]}`;
      const prompt = (leading[3] ?? '').trim();
      return {
        roleId: candidate,
        ...(presetRaw ? { preset: presetRaw } : {}),
        prompt,
        rawToken,
        isInline: false,
      };
    }
  }

  return null;
}

/**
 * Extracts all known `@role` token names appearing in text (for UI badge/highlighting).
 */
export function extractRoleMentionNames(text: string): RoleId[] {
  if (!text.includes('@')) return [];
  const found: RoleId[] = [];
  const seen = new Set<RoleId>();
  const masked = maskCodeSpans(text);
  ROLE_TOKEN_SCAN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ROLE_TOKEN_SCAN_REGEX.exec(masked)) !== null) {
    const name = match[1]?.toLowerCase();
    const preset = match[2];
    if (!name || !isRoleId(name)) continue;
    if (preset && name !== 'council') continue;
    if (!seen.has(name)) {
      seen.add(name);
      found.push(name);
    }
  }
  return found;
}
