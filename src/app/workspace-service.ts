import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HarnessKind } from 'harnix';
import { ROLE_MENTION_NAMES } from '../domain/role-mentions.js';
import {
  DEFAULT_SKILL_POLICIES_CONFIG,
  resolveActiveMcpProfilesForSkills,
  resolveEagerSkillPolicies,
  type SkillPoliciesConfig,
  type SkillPolicyAgentMode,
} from '../domain/skill-policy.js';
import {
  discoverContextFiles,
  discoverPromptTemplates,
  discoverSkills,
  formatAvailableSkillsPrompt,
  initWorkspace,
  inspectWorkspace,
  inspectWorkspaceInit,
  listWorkspaceFiles,
  loadEagerSkillsPrompt,
  resolveAtFileReferences,
  resolveSkillReferences,
  type DiscoveredContextFile,
  type DiscoveredSkill,
  type PromptTemplate,
  type ResolveAtReferencesResult,
  type ResolveSkillReferencesResult,
  type WorkspaceInitInspection,
  type WorkspaceInitResult,
  type WorkspaceSnapshot,
} from '../adapters/workspace/workspace-inspector.js';

const MAX_SHELL_OUTPUT_BYTES = 48 * 1024;
const MAX_CONTEXT_PROMPT_BYTES = 32 * 1024;

/**
 * ACP agents that natively discover and inject global/project `.agents/skills` / `.claude/skills`
 * into their own system prompt; duplicating the 12 KB `<available_skills>` index on every cold
 * turn wastes ~3-4K uncached input tokens. Project-only `.orc/skills` and explicit `/skill-name`
 * expansions remain unaffected.
 */
export const NATIVE_SKILLS_ACP_AGENTS = new Set([
  'antigravity',
  'claude-code',
  'codex',
  'opencode',
]);

export interface LocalShellResult {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number;
  readonly output: string;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly cancelled: boolean;
}

export interface RunLocalShellOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: string) => void;
}

export interface RuntimeWorkspaceContext {
  readonly systemPrompt?: string;
  readonly readonlyAllowedRoots: readonly string[];
  readonly contextFiles: readonly DiscoveredContextFile[];
  readonly skills: readonly DiscoveredSkill[];
  readonly eagerSkills: readonly DiscoveredSkill[];
  readonly activeMcpProfiles: readonly string[];
  readonly warnings: readonly string[];
}

export interface WorkspaceServiceOptions {
  readonly homeDir?: string;
  readonly getSkillPolicies?: () => SkillPoliciesConfig;
}

export class WorkspaceService {
  constructor(private readonly options?: WorkspaceServiceOptions) {}

  getSkillPoliciesConfig(): SkillPoliciesConfig {
    return this.options?.getSkillPolicies?.() ?? DEFAULT_SKILL_POLICIES_CONFIG;
  }

  resolveActivatedSkillMcpProfiles(
    activatedSkillNames: readonly string[],
    scope?: {
      readonly domainSlug?: string;
      readonly agentMode?: SkillPolicyAgentMode;
      readonly eagerSkillNames?: readonly string[];
    },
  ): readonly string[] {
    return resolveActiveMcpProfilesForSkills(this.getSkillPoliciesConfig(), {
      ...(scope?.domainSlug ? { domainSlug: scope.domainSlug } : {}),
      ...(scope?.agentMode ? { mode: scope.agentMode } : {}),
      ...(scope?.eagerSkillNames ? { eagerSkillNames: scope.eagerSkillNames } : {}),
      activatedSkillNames,
    });
  }

  async inspect(cwd: string): Promise<WorkspaceSnapshot> {
    return inspectWorkspace(cwd, this.options);
  }

  async inspectWorkspaceInit(cwd: string): Promise<WorkspaceInitInspection> {
    return inspectWorkspaceInit(cwd);
  }

  async initWorkspace(
    cwd: string,
    options?: { readonly addToGitignore?: boolean; readonly dryRun?: boolean },
  ): Promise<WorkspaceInitResult> {
    return initWorkspace(cwd, options);
  }

  async listFiles(cwd: string, limit = 400): Promise<string[]> {
    return listWorkspaceFiles(cwd, limit);
  }

  async listSkills(cwd: string): Promise<readonly DiscoveredSkill[]> {
    const res = await discoverSkills(cwd, this.options);
    return res.skills;
  }

  async listPromptTemplates(cwd: string): Promise<PromptTemplate[]> {
    return discoverPromptTemplates(cwd, this.options);
  }

  async expandPromptTemplate(
    cwd: string,
    name: string,
    argsText = '',
  ): Promise<{ readonly template: PromptTemplate; readonly prompt: string }> {
    const templates = await this.listPromptTemplates(cwd);
    const target = templates.find((t) => t.name === name);
    if (!target) {
      throw new Error(
        `Prompt template '${name}' not found in .orc/prompts/ or ~/.orc/prompts/.`,
      );
    }
    const trimmedArgs = argsText.trim();
    const prompt = target.content.includes('$ARGUMENTS')
      ? target.content.replace(/\$ARGUMENTS/gu, trimmedArgs)
      : trimmedArgs
        ? `${target.content}\n\n${trimmedArgs}`
        : target.content;
    return { template: target, prompt };
  }

  private async formatContextFilesSection(
    files: readonly DiscoveredContextFile[],
  ): Promise<string | undefined> {
    if (files.length === 0) return undefined;

    const parts: string[] = [];
    let usedBytes = 0;
    for (const file of files) {
      if (usedBytes >= MAX_CONTEXT_PROMPT_BYTES) break;
      try {
        const raw = await fs.readFile(file.path, 'utf8');
        const remaining = MAX_CONTEXT_PROMPT_BYTES - usedBytes;
        const snippet = raw.length > remaining ? `${raw.slice(0, remaining)}\n...[truncated]` : raw;
        usedBytes += snippet.length;
        parts.push(`# Context File [${file.scope}]: ${file.displayPath}\n${snippet.trim()}`);
      } catch {
        // Ignore unreadable file
      }
    }
    if (parts.length === 0) return undefined;
    return `Workspace & Global Context Files (auto-loaded):\n\n${parts.join('\n\n')}`;
  }

  async buildContextSystemPrompt(cwd: string): Promise<string | undefined> {
    const files = await discoverContextFiles(cwd, this.options);
    return this.formatContextFilesSection(files);
  }

  /**
   * Builds engine-appropriate system context (AGENTS.md / context files + universal skills index)
   * and readonly skill directory roots for built-in native/pi file tools.
   */
  async buildRuntimeContext(
    cwd: string,
    options: {
      readonly harnessKind: HarnessKind;
      readonly acpAgentId?: string;
      readonly domainSlug?: string;
      readonly agentMode?: SkillPolicyAgentMode;
      readonly injectWorkspaceContext?: boolean;
      readonly skills?: readonly DiscoveredSkill[];
    },
  ): Promise<RuntimeWorkspaceContext> {
    const inject = options.injectWorkspaceContext !== false;
    const isAcp = options.harnessKind === 'acp';
    const normalizedAcpId = options.acpAgentId?.trim().toLowerCase() ?? '';
    const acpHasNativeSkills =
      isAcp && normalizedAcpId.length > 0 && NATIVE_SKILLS_ACP_AGENTS.has(normalizedAcpId);

    const [contextFiles, skills] = await Promise.all([
      inject && !isAcp
        ? discoverContextFiles(cwd, this.options)
        : Promise.resolve<DiscoveredContextFile[]>([]),
      options.skills
        ? Promise.resolve(options.skills)
        : discoverSkills(cwd, this.options).then((r) => r.skills),
    ]);

    const skillPoliciesConfig = this.getSkillPoliciesConfig();
    const matchedEagerPolicies = resolveEagerSkillPolicies(skillPoliciesConfig, {
      ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
      ...(options.agentMode ? { mode: options.agentMode } : {}),
    });
    const eagerRequestedNames = matchedEagerPolicies.map((p) => p.skillName);

    const promptSections: string[] = [];
    let eagerSkills: readonly DiscoveredSkill[] = [];
    let warnings: readonly string[] = [];

    if (inject) {
      if (!isAcp) {
        const ctxPrompt = await this.formatContextFilesSection(contextFiles);
        if (ctxPrompt) promptSections.push(ctxPrompt);
      }
      const promptSkills = acpHasNativeSkills
        ? skills.filter(
            (s) => s.scope === 'project' && s.source.toLowerCase().includes('.orc'),
          )
        : skills;
      const skillsPrompt = formatAvailableSkillsPrompt(promptSkills, { forAcp: isAcp });
      if (skillsPrompt) promptSections.push(skillsPrompt);

      if (eagerRequestedNames.length > 0) {
        const eagerResult = await loadEagerSkillsPrompt(skills, eagerRequestedNames);
        eagerSkills = eagerResult.references.map((r) => r.skill);
        warnings = eagerResult.warnings;
        if (eagerResult.prompt) {
          promptSections.push(eagerResult.prompt);
        }
      }
    } else if (eagerRequestedNames.length > 0) {
      const discoveredByName = new Map(skills.map((s) => [s.name, s]));
      eagerSkills = eagerRequestedNames
        .map((name) => discoveredByName.get(name))
        .filter((s): s is DiscoveredSkill => Boolean(s));
    }

    const activeMcpProfiles = resolveActiveMcpProfilesForSkills(skillPoliciesConfig, {
      ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
      ...(options.agentMode ? { mode: options.agentMode } : {}),
      eagerSkillNames: eagerSkills.map((s) => s.name),
    });

    const readonlyAllowedRoots = isAcp
      ? []
      : [...new Set(skills.map((s) => path.resolve(s.dir)))];

    return {
      ...(promptSections.length > 0 ? { systemPrompt: promptSections.join('\n\n') } : {}),
      readonlyAllowedRoots,
      contextFiles,
      skills,
      eagerSkills,
      activeMcpProfiles,
      warnings,
    };
  }

  async resolveAtReferences(
    cwd: string,
    input: string,
    options?: { readonly ignoredTokens?: ReadonlySet<string> },
  ): Promise<ResolveAtReferencesResult> {
    return resolveAtFileReferences(cwd, input, {
      ignoredTokens: options?.ignoredTokens ?? ROLE_MENTION_NAMES,
    });
  }

  async resolveSkillReferences(
    cwd: string,
    input: string,
    skills?: readonly DiscoveredSkill[],
  ): Promise<ResolveSkillReferencesResult> {
    return resolveSkillReferences(cwd, input, {
      ...(this.options?.homeDir ? { homeDir: this.options.homeDir } : {}),
      ...(skills ? { skills } : {}),
    });
  }

  async runLocalShell(
    cwd: string,
    command: string,
    options: RunLocalShellOptions = {},
  ): Promise<LocalShellResult> {
    const trimmed = command.trim();
    if (!trimmed) {
      throw new Error('Command cannot be empty.');
    }

    const resolvedCwd = path.resolve(cwd);
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30_000, 500), 120_000);
    const startedAt = Date.now();

    return new Promise<LocalShellResult>((resolve) => {
      const child = spawn('sh', ['-c', trimmed], {
        cwd: resolvedCwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      let truncated = false;
      let cancelled = false;
      let settled = false;

      const appendChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        options.onOutput?.(text);
        if (output.length >= MAX_SHELL_OUTPUT_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_SHELL_OUTPUT_BYTES - output.length;
        if (text.length > remaining) {
          output += text.slice(0, remaining);
          truncated = true;
        } else {
          output += text;
        }
      };

      child.stdout.on('data', appendChunk);
      child.stderr.on('data', appendChunk);

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve({
          command: trimmed,
          cwd: resolvedCwd,
          exitCode,
          output: output.trimEnd(),
          durationMs: Date.now() - startedAt,
          truncated,
          cancelled,
        });
      };

      const onAbort = () => {
        cancelled = true;
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!settled) child.kill('SIGKILL');
        }, 500).unref();
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        truncated = true;
        output += `\n[timed out after ${timeoutMs}ms]`;
        child.kill('SIGTERM');
      }, timeoutMs);
      timer.unref();

      child.on('error', (err) => {
        output += (output ? '\n' : '') + err.message;
        finish(1);
      });

      child.on('close', (code) => {
        finish(cancelled ? 130 : (code ?? 1));
      });
    });
  }
}
