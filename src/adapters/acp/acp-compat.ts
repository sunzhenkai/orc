import type { AcpAgentEntry, DiscoveredLocalAgent } from 'harnix';

const COMMON_RUNTIME_ENV_PASSTHROUGH: readonly string[] = [
  'USER',
  'SHELL',
  'TERM',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
];

const AGENT_EXTRA_ENV_PASSTHROUGH: Readonly<Record<string, readonly string[]>> = {
  codex: ['CODEX_HOME', 'OPENAI_BASE_URL'],
  'claude-code': ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'],
};

/**
 * Upgrades deprecated @zed-industries/* ACP bridges (which embed stale cores and
 * fail on newer models) and unpinned @agentclientprotocol/* npx specs (which
 * stick indefinitely to stale ~/.npm/_npx caches) to official @latest packages.
 */
function upgradeNpxPackageArg(arg: string): string {
  const trimmed = arg.trim();
  if (/^@zed-industries\/codex-acp(?:@.+)?$/u.test(trimmed)) {
    return '@agentclientprotocol/codex-acp@latest';
  }
  if (trimmed === '@agentclientprotocol/codex-acp') {
    return '@agentclientprotocol/codex-acp@latest';
  }
  if (/^@zed-industries\/claude-agent-acp(?:@.+)?$/u.test(trimmed)) {
    return '@agentclientprotocol/claude-agent-acp@latest';
  }
  if (trimmed === '@agentclientprotocol/claude-agent-acp') {
    return '@agentclientprotocol/claude-agent-acp@latest';
  }
  return arg;
}

export function upgradeAcpAgentEntry(entry: AcpAgentEntry): {
  readonly entry: AcpAgentEntry;
  readonly changed: boolean;
} {
  let changed = false;

  const isNpx = entry.command === 'npx' || entry.command.endsWith('/npx');
  const nextArgs = isNpx
    ? entry.args.map((arg) => {
        const upgraded = upgradeNpxPackageArg(arg);
        if (upgraded !== arg) changed = true;
        return upgraded;
      })
    : entry.args;

  const extraEnv = [
    ...COMMON_RUNTIME_ENV_PASSTHROUGH,
    ...(AGENT_EXTRA_ENV_PASSTHROUGH[entry.id] ?? []),
  ];
  const existingEnvSet = new Set(entry.envPassthrough);
  const missingEnv = extraEnv.filter((k) => !existingEnvSet.has(k));
  let nextEnv = entry.envPassthrough;
  if (missingEnv.length > 0) {
    nextEnv = [...entry.envPassthrough, ...missingEnv];
    changed = true;
  }

  if (!changed) {
    return { entry, changed: false };
  }

  return {
    changed: true,
    entry: {
      ...entry,
      args: nextArgs,
      envPassthrough: nextEnv,
    },
  };
}

export function upgradeDiscoveredLocalAgent(item: DiscoveredLocalAgent): DiscoveredLocalAgent {
  const { entry, changed } = upgradeAcpAgentEntry(item.suggestedEntry);
  const nextInstallHint = item.installHint
    ?.replace(/@zed-industries\/codex-acp/gu, '@agentclientprotocol/codex-acp')
    .replace(/@zed-industries\/claude-agent-acp/gu, '@agentclientprotocol/claude-agent-acp');

  if (!changed && nextInstallHint === item.installHint) {
    return item;
  }
  return {
    ...item,
    suggestedEntry: entry,
    ...(nextInstallHint !== undefined ? { installHint: nextInstallHint } : {}),
  };
}

export function stripAnsiCodes(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');
}

/**
 * Returns true ONLY when an error specifically indicates that the ACP agent rejected
 * the requested model ID (so retrying with agent default is safe).
 * Prevents false-positive retries on API/version/auth/rate-limit errors that merely
 * mention the word "model".
 */
export function shouldRetryWithoutAcpModel(rawError: string): boolean {
  const clean = stripAnsiCodes(rawError);
  if (
    /requires a newer version|upgrade to the latest|rate.?limit|quota|overloaded|unauthorized|authentication|\b401\b|\b403\b|\b429\b|timed out|ECONNREFUSED|ENOTFOUND/iu.test(
      clean,
    )
  ) {
    return false;
  }
  if (/RPC 'session\/(?:set_model|set_config_option)' failed/iu.test(clean)) {
    return true;
  }
  if (
    /(?:model_not_found|unknown model|unsupported model|invalid model|model ['"`]?[^\s'"`]+['"`]? (?:is not supported|not available|does not exist))/iu.test(
      clean,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Extracts a concise, human-readable error message from noisy ACP RPC / stderr dumps
 * (which often start with mid-line truncated JSON before the real final ERROR line).
 */
export function formatAgentErrorMessage(raw: string): string {
  const clean = stripAnsiCodes(raw).trim();
  if (!clean) return 'Unknown error';

  // Preserve short single-line errors verbatim
  if (clean.length <= 240 && !clean.includes('\n')) {
    return clean;
  }

  const rpcMatch = /^(RPC '[^']+' failed(?:: [^:\n]+)?)/u.exec(clean);
  const rpcPrefix = rpcMatch?.[1];

  // 1. Prefer structured JSON error message (take the last occurrence in chronological stderr)
  let jsonMsg: string | undefined;
  const jsonErrRegex = /"error"\s*:\s*\{[^{}]*"message"\s*:\s*"((?:\\.|[^"\\])+)"/gu;
  for (const m of clean.matchAll(jsonErrRegex)) {
    if (m[1]) {
      try {
        jsonMsg = JSON.parse(`"${m[1]}"`) as string;
      } catch {
        jsonMsg = m[1];
      }
    }
  }
  if (jsonMsg) {
    return rpcPrefix ? `${rpcPrefix}: ${jsonMsg}` : jsonMsg;
  }

  // 2. Otherwise look for the last ERROR / Error: line in multi-line stderr
  const lines = clean
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const errLine = /(?:\bERROR\b[^:]*:\s*|Error:\s*)(.+)$/u.exec(line);
    if (errLine?.[1] && errLine[1].trim().length > 4) {
      const detail = errLine[1].trim().slice(0, 400);
      if (rpcPrefix && !detail.startsWith(rpcPrefix)) {
        return `${rpcPrefix}: ${detail}`;
      }
      return detail;
    }
  }

  // 3. Fallback: keep RPC prefix + clean tail instead of mid-line truncated head garbage
  const tail = lines.slice(-2).join(' | ').slice(-320).trim();
  if (rpcPrefix && !tail.startsWith(rpcPrefix)) {
    return `${rpcPrefix}: ${tail}`;
  }
  return tail || clean.slice(0, 320);
}
