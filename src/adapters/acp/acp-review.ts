import path from 'node:path';
import {
  JsonRpcConn,
  combineSignals,
  decodeSessionUpdate,
  firstAcpAuthMethodId,
  isAcpAuthRequiredError,
  lookPath,
  spawnAcpProcess,
  type AcpAgentSpawnConfig,
  type AcpInitializeResult,
  type HarnessSlashCommand,
} from 'harnix';
import type {
  AcpReviewCommandResolution,
  AcpReviewDiscoverySource,
  GitReviewPreview,
} from '../../domain/review.js';

export interface ProbeAcpCommandsResult {
  readonly ok: boolean;
  readonly commands: readonly HarnessSlashCommand[];
  readonly message?: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_SETTLE_WAIT_MS = 400;

const NATIVE_REVIEW_COMMAND_NAMES = new Set([
  'review',
  'review-branch',
  'review-commit',
  'code-review',
]);

interface KnownAcpAdapterProfile {
  readonly commands: readonly string[];
  readonly note: string;
}

/**
 * Known ACP adapters with built-in native review slash commands.
 * Used ONLY when an ACP probe yields an empty command list before the first prompt
 * (some adapters send `available_commands_update` lazily). If an adapter explicitly
 * advertises a non-empty command list containing no review command, this table is NOT
 * used to override the live advertisement.
 */
const KNOWN_ACP_REVIEW_ADAPTERS: Readonly<Record<string, KnownAcpAdapterProfile>> = {
  codex: {
    commands: ['review', 'review-branch', 'review-commit'],
    note: 'Codex ACP native review commands (/review, /review-branch, /review-commit)',
  },
  'claude-code': {
    commands: ['code-review', 'review'],
    note: 'Claude Code ACP native review commands (/code-review, /review)',
  },
};

function normalizeCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/u, '').trim().toLowerCase();
}

/**
 * Probes an ACP agent process to capture `available_commands_update` notifications sent
 * during or immediately after `session/new` (before any `session/prompt` is issued).
 */
export async function probeAcpAgentCommands(
  config: AcpAgentSpawnConfig,
  options?: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly settleMs?: number;
  },
): Promise<ProbeAcpCommandsResult> {
  const pathEnv = config.env?.['PATH'] ?? config.envOverrides?.['PATH'];
  const found = await lookPath(config.command, pathEnv);
  if (!found) {
    return {
      ok: false,
      commands: [],
      message: `Command '${config.command}' not found in PATH`,
    };
  }

  let endpoint;
  try {
    endpoint = spawnAcpProcess(config);
  } catch (err) {
    return {
      ok: false,
      commands: [],
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const timeoutMs = Math.min(config.initTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS, options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const settleMs = options?.settleMs ?? DEFAULT_SETTLE_WAIT_MS;
  const { signal, cleanup } = combineSignals(options?.signal, timeoutMs);

  let commands: readonly HarnessSlashCommand[] = [];
  let commandsReceived = false;
  let resolveCommandsWaiter: (() => void) | undefined;
  const commandsArrivedPromise = new Promise<void>((resolve) => {
    resolveCommandsWaiter = resolve;
  });

  const conn = new JsonRpcConn(endpoint, {
    ...(config.maxLineBytes ? { maxLineBytes: config.maxLineBytes } : {}),
  });
  conn.setNotificationHandler((method, params) => {
    if (method !== 'session/update') return;
    const decoded = decodeSessionUpdate(params);
    if (decoded.kind === 'available_commands') {
      commands = decoded.commands ?? [];
      commandsReceived = true;
      resolveCommandsWaiter?.();
    }
  });
  conn.setRequestHandler(async () => ({ outcome: { outcome: 'cancelled' } }));

  try {
    const initResult = (await conn.call(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: config.clientInfo ?? { name: 'orc', title: 'orc', version: '0.1.0' },
      },
      signal,
    )) as AcpInitializeResult;

    const openSession = async () =>
      conn.call(
        'session/new',
        {
          cwd: path.resolve(config.cwd ?? process.cwd()),
          mcpServers: [...(config.mcpServers ?? [])],
        },
        signal,
      );

    try {
      await openSession();
    } catch (err) {
      const methodId = firstAcpAuthMethodId(initResult);
      if (methodId && isAcpAuthRequiredError(err)) {
        await conn.call('authenticate', { methodId }, signal);
        await openSession();
      } else {
        throw err;
      }
    }

    if (!commandsReceived && settleMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          commandsArrivedPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, settleMs);
          }),
          ...(signal
            ? [
                new Promise<void>((resolve) => {
                  if (signal.aborted) resolve();
                  else signal.addEventListener('abort', () => resolve(), { once: true });
                }),
              ]
            : []),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    return { ok: true, commands };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stderr = endpoint.stderrTail();
    return {
      ok: false,
      commands,
      message: stderr && !msg.includes(stderr) ? `${msg}: ${stderr}` : msg,
    };
  } finally {
    cleanup();
    await endpoint.close().catch(() => {});
  }
}

function buildScopeInstruction(preview: GitReviewPreview, contextNote?: string): string {
  const parts: string[] = [
    'Read-only code review only (do NOT edit files, do NOT run git checkout/stash/reset, do NOT post remote comments).',
  ];
  if (preview.mode === 'uncommitted') {
    parts.push('Scope: local uncommitted changes (staged, unstaged, and untracked files).');
  } else if (preview.mode === 'commit' && preview.commit) {
    parts.push(`Scope: single commit ${preview.commit}.`);
  } else {
    parts.push(
      `Scope: git diff ${preview.mergeBase ?? preview.fromRef ?? preview.comparisonRef}..${preview.toRef ?? 'HEAD'}.`,
    );
  }
  if (preview.guidelines.length > 0) {
    parts.push(`Follow repository guidelines in ${preview.guidelines.join(', ')}.`);
  }
  if (contextNote?.trim()) {
    parts.push(`Focus / business context: ${contextNote.trim()}`);
  }
  return parts.join(' ');
}

function selectReviewSlashInvocation(
  availableSet: ReadonlySet<string>,
  preview: GitReviewPreview,
  contextNote?: string,
): { readonly commandName: string; readonly invocation: string; readonly note?: string } | undefined {
  const cleanContext = contextNote?.replace(/\s+/gu, ' ').trim();

  if (preview.mode === 'commit' && preview.commit) {
    if (availableSet.has('review-commit')) {
      // Keep `/review-commit <sha>` crisp so adapters expecting a commit hash parse it cleanly
      return {
        commandName: '/review-commit',
        invocation: `/review-commit ${preview.commit}`,
        ...(cleanContext ? { note: 'Focus context passed via system prompt to preserve /review-commit <sha> syntax.' } : {}),
      };
    }
    if (availableSet.has('code-review')) {
      return {
        commandName: '/code-review',
        invocation: `/code-review ${buildScopeInstruction(preview, cleanContext)}`,
      };
    }
    if (availableSet.has('review')) {
      return {
        commandName: '/review',
        invocation: `/review ${buildScopeInstruction(preview, cleanContext)}`,
      };
    }
    return undefined;
  }

  if (preview.mode === 'default-branch' || (preview.mode === 'range' && (preview.toRef ?? 'HEAD') === 'HEAD')) {
    const baseRef = preview.fromRef ?? preview.comparisonRef;
    if (availableSet.has('review-branch')) {
      return {
        commandName: '/review-branch',
        invocation: `/review-branch ${baseRef}`,
        ...(cleanContext ? { note: 'Focus context passed via system prompt to preserve /review-branch <base> syntax.' } : {}),
      };
    }
    if (availableSet.has('code-review')) {
      return {
        commandName: '/code-review',
        invocation: `/code-review ${buildScopeInstruction(preview, cleanContext)}`,
      };
    }
    if (availableSet.has('review')) {
      return {
        commandName: '/review',
        invocation: `/review ${buildScopeInstruction(preview, cleanContext)}`,
      };
    }
    return undefined;
  }

  if (preview.mode === 'range') {
    if (availableSet.has('code-review')) {
      return {
        commandName: '/code-review',
        invocation: `/code-review ${buildScopeInstruction(preview, cleanContext)}`,
      };
    }
    if (availableSet.has('review')) {
      return {
        commandName: '/review',
        invocation: `/review ${buildScopeInstruction(preview, cleanContext)}`,
      };
    }
    return undefined;
  }

  // uncommitted
  if (availableSet.has('review')) {
    return {
      commandName: '/review',
      invocation: cleanContext
        ? `/review ${buildScopeInstruction(preview, cleanContext)}`
        : '/review',
    };
  }
  if (availableSet.has('code-review')) {
    return {
      commandName: '/code-review',
      invocation: `/code-review ${buildScopeInstruction(preview, cleanContext)}`,
    };
  }
  return undefined;
}

export interface ResolveAcpNativeReviewInput {
  readonly acpAgentId: string;
  readonly advertisedCommands?: readonly HarnessSlashCommand[];
  readonly discoverySourceHint?: 'live_commands' | 'probed_commands' | 'none';
  readonly preview: GitReviewPreview;
  readonly contextNote?: string;
}

export function listSupportedNativeReviewCommands(
  acpAgentId: string,
  advertisedCommands?: readonly HarnessSlashCommand[],
  discoverySourceHint: 'live_commands' | 'probed_commands' | 'none' = 'none',
): {
  readonly supportedCommands: readonly string[];
  readonly advertisedNames: readonly string[];
  readonly discoverySource: AcpReviewDiscoverySource;
  readonly note?: string;
} {
  const advertisedNames = [
    ...new Set((advertisedCommands ?? []).map((c) => normalizeCommandName(c.name)).filter(Boolean)),
  ];
  const matchedAdvertised = advertisedNames.filter((name) => NATIVE_REVIEW_COMMAND_NAMES.has(name));

  if (matchedAdvertised.length > 0) {
    return {
      supportedCommands: matchedAdvertised.map((c) => `/${c}`),
      advertisedNames,
      discoverySource: discoverySourceHint === 'none' ? 'live_commands' : discoverySourceHint,
    };
  }

  // If the agent explicitly advertised commands and NONE of them is a review command, respect live truth
  if (advertisedNames.length > 0) {
    return {
      supportedCommands: [],
      advertisedNames,
      discoverySource: discoverySourceHint === 'none' ? 'live_commands' : discoverySourceHint,
    };
  }

  // Empty advertisement before first prompt: fall back to known adapter native review catalog
  const known = KNOWN_ACP_REVIEW_ADAPTERS[acpAgentId.trim().toLowerCase()];
  if (known) {
    return {
      supportedCommands: known.commands.map((c) => `/${c}`),
      advertisedNames: [],
      discoverySource: 'known_adapter',
      note: known.note,
    };
  }

  return {
    supportedCommands: [],
    advertisedNames: [],
    discoverySource: 'none',
  };
}

/**
 * Resolves the native ACP review slash command for a given ACP agent and git review scope.
 * Never silently falls back to builtin; returns `{ supported: false, reason }` when unavailable.
 */
export function resolveAcpNativeReviewCommand(
  input: ResolveAcpNativeReviewInput,
): AcpReviewCommandResolution {
  const capability = listSupportedNativeReviewCommands(
    input.acpAgentId,
    input.advertisedCommands,
    input.discoverySourceHint ?? 'none',
  );

  if (capability.supportedCommands.length === 0) {
    const advertisedHint =
      capability.advertisedNames.length > 0
        ? ` Advertised commands: ${capability.advertisedNames.map((n) => `/${n}`).join(', ')}.`
        : '';
    return {
      supported: false,
      acpAgentId: input.acpAgentId,
      discoverySource: capability.discoverySource,
      advertisedCommands: capability.advertisedNames,
      reason:
        `ACP agent '${input.acpAgentId}' does not expose a built-in native review command (/review, /review-branch, /review-commit, or /code-review).` +
        `${advertisedHint} Use '--engine builtin' to run orc's built-in review with this agent instead.`,
    };
  }

  const availableSet = new Set(capability.supportedCommands.map((c) => normalizeCommandName(c)));
  const selected = selectReviewSlashInvocation(availableSet, input.preview, input.contextNote);
  if (!selected) {
    return {
      supported: false,
      acpAgentId: input.acpAgentId,
      discoverySource: capability.discoverySource,
      advertisedCommands: capability.advertisedNames,
      reason: `ACP agent '${input.acpAgentId}' native commands (${capability.supportedCommands.join(', ')}) do not support scope '${input.preview.mode}'. Use '--engine builtin' instead.`,
    };
  }

  const notes = [capability.note, selected.note].filter(Boolean).join(' · ') || undefined;
  return {
    supported: true,
    acpAgentId: input.acpAgentId,
    commandName: selected.commandName,
    invocation: selected.invocation,
    discoverySource: capability.discoverySource,
    advertisedCommands: capability.advertisedNames,
    ...(notes ? { note: notes } : {}),
  };
}

export function buildAcpNativeReviewSystemPrompt(
  preview: GitReviewPreview,
  contextNote?: string,
): string {
  const lines = [
    'Strict review safety guardrails:',
    '- Perform a read-only code review only. NEVER edit files, NEVER run git checkout/stash/reset/commit/push, and NEVER post remote PR/MR comments.',
    '- Prioritize concrete bugs, concurrency/resource risks, security flaws, data/API compatibility issues, and violations of repository guidelines.',
    '- When reporting findings, include file path, line numbers, severity/priority (P0-P3), concrete trigger conditions, and evidence.',
  ];
  if (preview.guidelines.length > 0) {
    lines.push(`- Repository guideline files present: ${preview.guidelines.join(', ')}.`);
  }
  if (contextNote?.trim()) {
    lines.push(`- Review focus / business context: ${contextNote.trim()}`);
  }
  return lines.join('\n');
}
