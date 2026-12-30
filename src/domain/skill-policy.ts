import { EXTERNAL_MCP_PROFILE_ID_PATTERN } from './external-mcp.js';

export const SKILL_POLICIES_SETTING_KEY = 'skill_policies' as const;

export const SKILL_LOAD_MODES = ['on-demand', 'eager'] as const;
export type SkillLoadMode = (typeof SKILL_LOAD_MODES)[number];

export const SKILL_POLICY_AGENT_MODES = ['main', 'work_session', 'task_worker'] as const;
export type SkillPolicyAgentMode = (typeof SKILL_POLICY_AGENT_MODES)[number];

const SKILL_POLICY_AGENT_MODE_SET: ReadonlySet<string> = new Set<string>(SKILL_POLICY_AGENT_MODES);

export const SKILL_POLICY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

export interface SkillActivationPolicy {
  readonly skillName: string;
  readonly loadMode: SkillLoadMode;
  readonly domains?: readonly string[];
  readonly modes?: readonly SkillPolicyAgentMode[];
  readonly mcpProfile?: string;
  readonly enabled: boolean;
  readonly updatedAt?: string;
}

export interface SkillActivationPolicyInput {
  readonly skillName: string;
  readonly loadMode?: SkillLoadMode;
  readonly domains?: readonly string[];
  readonly modes?: readonly string[];
  readonly mcpProfile?: string | null;
  readonly enabled?: boolean;
}

export interface SkillPoliciesConfig {
  readonly policies: readonly SkillActivationPolicy[];
}

export const DEFAULT_SKILL_POLICIES_CONFIG: SkillPoliciesConfig = {
  policies: [],
};

const FORBIDDEN_WORKSPACE_SKILL_FIELDS = new Set<string>([
  'loadMode',
  'eager',
  'mcpProfile',
  'mcpServers',
  'command',
  'args',
  'url',
  'secretRef',
  'apiKey',
  'apiKeyEnv',
  'allowTools',
]);

export function isSkillLoadMode(value: unknown): value is SkillLoadMode {
  return value === 'on-demand' || value === 'eager';
}

export function parseSkillLoadModeStrict(raw: string): SkillLoadMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isSkillLoadMode(cleaned)) {
    throw new Error(
      `Invalid skill loadMode '${raw}'. Expected one of: ${SKILL_LOAD_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function parseSkillPolicyAgentModeStrict(raw: string): SkillPolicyAgentMode {
  const cleaned = raw.trim().toLowerCase();
  if (!SKILL_POLICY_AGENT_MODE_SET.has(cleaned)) {
    throw new Error(
      `Invalid skill policy mode '${raw}'. Expected one of: ${SKILL_POLICY_AGENT_MODES.join(', ')}.`,
    );
  }
  return cleaned as SkillPolicyAgentMode;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function sanitizeDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * Validates that an untrusted workspace-local skill hint/config does NOT attempt to
 * auto-promote `eager` loading, bind privileged MCP profiles, or declare servers/secrets.
 * Per ADR 0023 security invariant #3, privileged skill policies live strictly in user-global `~/.orc/orc.db`.
 */
export function validateWorkspaceSkillHint(
  raw: unknown,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: true };
  }
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined || val === null) continue;
    if (FORBIDDEN_WORKSPACE_SKILL_FIELDS.has(key)) {
      if (key === 'loadMode' && val === 'on-demand') continue;
      if (key === 'eager' && val === false) continue;
      return {
        ok: false,
        reason: `Workspace-local skill metadata cannot declare privileged field '${key}'. Configure eager skill policies and MCP profile bindings in user-global 'orc skill policy'.`,
      };
    }
  }
  return { ok: true };
}

export function validateSkillActivationPolicyInput(
  input: SkillActivationPolicyInput,
): SkillActivationPolicy {
  const skillName = typeof input.skillName === 'string' ? input.skillName.trim() : '';
  if (!SKILL_POLICY_NAME_PATTERN.test(skillName)) {
    throw new Error(
      `Invalid skill name '${input.skillName}'. Expected /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.`,
    );
  }

  const loadMode: SkillLoadMode =
    input.loadMode !== undefined ? parseSkillLoadModeStrict(input.loadMode) : 'on-demand';

  const domains = sanitizeDomains(input.domains);

  let modes: SkillPolicyAgentMode[] | undefined;
  if (input.modes !== undefined) {
    if (!Array.isArray(input.modes)) {
      throw new Error('Skill policy modes must be an array.');
    }
    const parsedModes: SkillPolicyAgentMode[] = [];
    const seen = new Set<SkillPolicyAgentMode>();
    for (const rawMode of input.modes) {
      const m = parseSkillPolicyAgentModeStrict(String(rawMode));
      if (!seen.has(m)) {
        seen.add(m);
        parsedModes.push(m);
      }
    }
    if (parsedModes.length > 0) modes = parsedModes;
  }

  let mcpProfile: string | undefined;
  if (typeof input.mcpProfile === 'string' && input.mcpProfile.trim()) {
    const cleanedProfile = input.mcpProfile.trim().toLowerCase();
    if (!EXTERNAL_MCP_PROFILE_ID_PATTERN.test(cleanedProfile)) {
      throw new Error(
        `Invalid mcpProfile '${input.mcpProfile}'. Expected /^[a-z][a-z0-9._-]{0,47}$/.`,
      );
    }
    mcpProfile = cleanedProfile;
  }

  return {
    skillName,
    loadMode,
    ...(domains.length > 0 ? { domains } : {}),
    ...(modes ? { modes } : {}),
    ...(mcpProfile ? { mcpProfile } : {}),
    enabled: input.enabled !== false,
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeSkillPoliciesConfig(raw: unknown): SkillPoliciesConfig {
  if (!isPlainRecord(raw) || !Array.isArray(raw['policies'])) {
    return { ...DEFAULT_SKILL_POLICIES_CONFIG };
  }

  const policies: SkillActivationPolicy[] = [];
  const seen = new Set<string>();
  for (const item of raw['policies']) {
    if (!isPlainRecord(item)) continue;
    const skillName = typeof item['skillName'] === 'string' ? item['skillName'].trim() : '';
    if (!SKILL_POLICY_NAME_PATTERN.test(skillName) || seen.has(skillName)) continue;

    const loadMode: SkillLoadMode = isSkillLoadMode(item['loadMode'])
      ? item['loadMode']
      : 'on-demand';
    const domains = sanitizeDomains(item['domains']);
    const modes: SkillPolicyAgentMode[] = [];
    if (Array.isArray(item['modes'])) {
      const seenModes = new Set<SkillPolicyAgentMode>();
      for (const m of item['modes']) {
        if (typeof m === 'string') {
          const clean = m.trim().toLowerCase();
          if (
            SKILL_POLICY_AGENT_MODE_SET.has(clean) &&
            !seenModes.has(clean as SkillPolicyAgentMode)
          ) {
            seenModes.add(clean as SkillPolicyAgentMode);
            modes.push(clean as SkillPolicyAgentMode);
          }
        }
      }
    }
    const rawProfile =
      typeof item['mcpProfile'] === 'string' ? item['mcpProfile'].trim().toLowerCase() : '';
    const mcpProfile =
      rawProfile && EXTERNAL_MCP_PROFILE_ID_PATTERN.test(rawProfile) ? rawProfile : undefined;

    seen.add(skillName);
    policies.push({
      skillName,
      loadMode,
      ...(domains.length > 0 ? { domains } : {}),
      ...(modes.length > 0 ? { modes } : {}),
      ...(mcpProfile ? { mcpProfile } : {}),
      enabled: typeof item['enabled'] === 'boolean' ? item['enabled'] : true,
      ...(typeof item['updatedAt'] === 'string' ? { updatedAt: item['updatedAt'] } : {}),
    });
  }

  return { policies };
}

export function matchesSkillPolicyScope(
  policy: SkillActivationPolicy,
  scope: { readonly domainSlug?: string; readonly mode?: SkillPolicyAgentMode },
): boolean {
  if (!policy.enabled) return false;
  if (policy.domains && policy.domains.length > 0) {
    const dom = scope.domainSlug?.trim().toLowerCase();
    if (!dom || !policy.domains.includes(dom)) return false;
  }
  if (policy.modes && policy.modes.length > 0) {
    if (!scope.mode || !policy.modes.includes(scope.mode)) return false;
  }
  return true;
}

export function resolveEagerSkillPolicies(
  config: SkillPoliciesConfig,
  scope: { readonly domainSlug?: string; readonly mode?: SkillPolicyAgentMode },
): readonly SkillActivationPolicy[] {
  return config.policies.filter(
    (p) => p.loadMode === 'eager' && matchesSkillPolicyScope(p, scope),
  );
}

/**
 * Resolves deduplicated MCP profile IDs bound to skills that are either eagerly active
 * (under trusted global `loadMode: 'eager'` policies matching scope) or explicitly activated
 * in this turn via `/skill-name`.
 */
export function resolveActiveMcpProfilesForSkills(
  config: SkillPoliciesConfig,
  input: {
    readonly domainSlug?: string;
    readonly mode?: SkillPolicyAgentMode;
    readonly eagerSkillNames?: readonly string[];
    readonly activatedSkillNames?: readonly string[];
  },
): readonly string[] {
  const eagerSet = new Set(input.eagerSkillNames ?? []);
  const activatedSet = new Set(input.activatedSkillNames ?? []);
  const profiles: string[] = [];
  const seen = new Set<string>();

  for (const policy of config.policies) {
    if (!policy.mcpProfile) continue;
    if (!matchesSkillPolicyScope(policy, input)) continue;

    const isEagerActive = policy.loadMode === 'eager' && eagerSet.has(policy.skillName);
    const isExplicitlyActivated = activatedSet.has(policy.skillName);
    if (!isEagerActive && !isExplicitlyActivated) continue;

    if (!seen.has(policy.mcpProfile)) {
      seen.add(policy.mcpProfile);
      profiles.push(policy.mcpProfile);
    }
  }

  return profiles;
}
