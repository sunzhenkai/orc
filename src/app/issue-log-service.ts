import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveOrcHome } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { scoreWeightedFields } from '../domain/fuzzy-search.js';
import { extractInternalOrcMcpToolName } from '../domain/internal-mcp.js';
import { summarizeSessionTasks } from '../domain/session-task-tree.js';
import { formatBinding, type AgentBinding, type DecisionLogRecord, type Domain, type RunEventRecord, type StoredMessage, type WorkSession } from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { DecisionService } from './decision-service.js';
import type { DomainService } from './domain-service.js';

export const ISSUE_CATEGORIES = [
  'bug',
  'unexpected',
  'ux',
  'performance',
  'improvement',
  'other',
] as const;

export type IssueCategory = (typeof ISSUE_CATEGORIES)[number];

export const ISSUE_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number];

export type IssueSource = 'user' | 'agent' | 'auto';

export const RUNTIME_ERROR_SOURCES = [
  'chat',
  'main_runner',
  'work_session',
  'session_task',
  'decision',
  'acp',
  'process',
  'cli',
  'tui',
  'permission',
  'command',
  'tool',
  'ipc',
  'hook',
  'check',
  'mcp',
  'other',
] as const;

export type RuntimeErrorSource = (typeof RUNTIME_ERROR_SOURCES)[number];

export interface IssueLogPaths {
  readonly orcHome: string;
  readonly logsDir: string;
  readonly issuesDir: string;
  readonly issuesIndexPath: string;
  readonly runtimeErrorsPath: string;
  readonly doctorDir: string;
  readonly doctorHistoryPath: string;
}

export interface RuntimeErrorRecord {
  readonly id: string;
  readonly timestamp: string;
  readonly level: 'error' | 'warn';
  readonly source: RuntimeErrorSource;
  readonly code?: string;
  readonly message: string;
  readonly stack?: string;
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly workSessionId?: string;
  readonly workSessionCode?: string;
  readonly taskKey?: string;
  readonly agentRef?: string;
  readonly model?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface RecordRuntimeErrorInput {
  readonly level?: 'error' | 'warn';
  readonly source: RuntimeErrorSource;
  readonly code?: string;
  readonly error?: unknown;
  readonly message?: string;
  readonly stack?: string;
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly workSessionId?: string;
  readonly workSessionCode?: string;
  readonly taskKey?: string;
  readonly agentRef?: string;
  readonly model?: string;
  readonly metadata?: Record<string, unknown>;
  /** Optional explicit deduplication key for the time-window throttle. */
  readonly dedupeKey?: string;
  /** Optional per-call override for deduplication window in ms (0 disables dedupe for this call). */
  readonly dedupeWindowMs?: number;
}

export interface RuntimeErrorLogger {
  recordRuntimeError(input: RecordRuntimeErrorInput): RuntimeErrorRecord | undefined;
  markErrorRecorded?(error: unknown): void;
}

export interface IssueContextSnapshot {
  readonly environment: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly pid: number;
  };
  readonly domain?: {
    readonly slug: string;
    readonly name: string;
    readonly defaultCwd?: string;
  };
  readonly cwd?: string;
  readonly viewMode?: string;
  readonly permissionMode?: string;
  readonly reasoningEffort?: string;
  readonly outputMode?: string;
  readonly agentRef?: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly workSession?: {
    readonly id: string;
    readonly code: string;
    readonly title: string;
    readonly status: string;
    readonly style: string;
    readonly preset?: string;
    readonly branch?: string;
    readonly orcVersion?: string;
    readonly orcCommit?: string;
    readonly lastOrcVersion?: string;
    readonly lastOrcCommit?: string;
    readonly taskCounts: {
      readonly total: number;
      readonly done: number;
      readonly inProgress: number;
      readonly failed: number;
      readonly pending: number;
    };
  };
  readonly taskKey?: string;
  readonly recentMessages: readonly {
    readonly role: string;
    readonly createdAt: string;
    readonly preview: string;
  }[];
  readonly recentRunEvents: readonly {
    readonly runId: string;
    readonly type: string;
    readonly createdAt: string;
    readonly summary: string;
  }[];
  readonly recentDecisions: readonly {
    readonly id: string;
    readonly scenario: string;
    readonly source: string;
    readonly confidence: string;
    readonly latencyMs: number;
    readonly fallbackReason?: string;
    readonly rationale: string;
    readonly createdAt: string;
  }[];
  readonly recentRuntimeErrors: readonly {
    readonly id: string;
    readonly timestamp: string;
    readonly level: 'error' | 'warn';
    readonly source: RuntimeErrorSource;
    readonly message: string;
  }[];
  readonly extraContext?: Record<string, unknown>;
}

export interface IssueRecord {
  readonly id: string;
  readonly timestamp: string;
  readonly source: IssueSource;
  readonly category: IssueCategory;
  readonly severity: IssueSeverity;
  readonly title: string;
  readonly description: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly tags: readonly string[];
  readonly domainSlug?: string;
  readonly cwd?: string;
  readonly viewMode?: string;
  readonly sessionId?: string;
  readonly workSessionId?: string;
  readonly workSessionCode?: string;
  readonly taskKey?: string;
  readonly agentRef?: string;
  readonly model?: string;
  readonly markdownPath: string;
  readonly relatedErrorIds: readonly string[];
  readonly contextSummary: string;
  readonly snapshot: IssueContextSnapshot;
}

export interface RecordIssueInput {
  readonly title?: string;
  readonly description: string;
  readonly category?: IssueCategory;
  readonly severity?: IssueSeverity;
  readonly source?: IssueSource;
  readonly expected?: string;
  readonly actual?: string;
  readonly tags?: readonly string[];
  readonly domain?: Domain;
  readonly domainSlug?: string;
  readonly cwd?: string;
  readonly viewMode?: string;
  readonly permissionMode?: string;
  readonly reasoningEffort?: string;
  readonly outputMode?: string;
  readonly sessionId?: string;
  readonly workSession?: WorkSession;
  readonly workSessionId?: string;
  readonly taskKey?: string;
  readonly binding?: AgentBinding;
  readonly agentRef?: string;
  readonly model?: string;
  readonly extraContext?: Record<string, unknown>;
}

export interface ListIssuesOptions {
  readonly limit?: number;
  readonly category?: IssueCategory;
  readonly severity?: IssueSeverity;
  readonly domainSlug?: string;
  readonly query?: string;
}

export interface ListRuntimeErrorsOptions {
  readonly limit?: number;
  readonly source?: RuntimeErrorSource;
  readonly domainSlug?: string;
  readonly sinceIso?: string;
}

export interface IssueLogStatsSummary {
  readonly totalIssues: number;
  readonly totalRuntimeErrors: number;
  readonly issuesByCategory: Readonly<Record<string, number>>;
  readonly issuesBySeverity: Readonly<Record<string, number>>;
  readonly errorsBySource: Readonly<Record<string, number>>;
  readonly latestIssueAt?: string;
  readonly latestErrorAt?: string;
}

export interface IssueLogServiceOptions {
  readonly orcHome?: string;
  readonly maxRuntimeLogBytes?: number;
  readonly maxRuntimeLogBackups?: number;
  readonly dedupeWindowMs?: number;
}

const DEFAULT_MAX_RUNTIME_LOG_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_RUNTIME_LOG_BACKUPS = 3;
export const DEFAULT_RUNTIME_ERROR_DEDUPE_WINDOW_MS = 5_000;
export const DEFAULT_MAX_METADATA_STRING_LENGTH = 500;
const DEFAULT_MAX_METADATA_OBJECT_KEYS = 40;
const MAX_DEDUPE_ENTRIES = 512;

export interface RedactValueOptions {
  readonly maxStringLength?: number;
  readonly maxObjectKeys?: number;
}

/**
 * Normalizes a permission denial reason into a canonical runtime error code.
 */
export function classifyPermissionDenialCode(reason?: string): string {
  const normalized = reason?.trim().toLowerCase() ?? '';
  if (!normalized) return 'PERMISSION_DENIED';
  if (normalized === 'readonly_shell_denied') return 'READONLY_SHELL_BLOCKED';
  if (
    normalized === 'dangerous_action_requires_confirmation' ||
    normalized.startsWith('user_denied_dangerous:')
  ) {
    return 'DANGER_GUARD_DENIED';
  }
  if (normalized === 'approval_wait_timeout') return 'APPROVAL_WAIT_TIMEOUT';
  if (
    normalized === 'workspace_readonly_phase_gate' ||
    normalized === 'plugin_denied_in_phase_gate' ||
    normalized === 'work_session_orchestration_only'
  ) {
    return 'PHASE_GATE_DENIED';
  }
  return 'PERMISSION_DENIED';
}

/**
 * Returns true when a permission denial is an expected control-flow transition
 * (e.g., Main session offloading write intent to a WorkSession) rather than an error.
 */
export function isExemptPermissionDenialReason(reason?: string): boolean {
  return reason?.trim().toLowerCase() === 'main_session_offload_triggered';
}

function normalizeDedupeSnippet(raw: string): string {
  return redactSensitiveText(raw)
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120)
    .toLowerCase();
}

/**
 * Builds a canonical cross-layer deduplication key for tool/command/IPC failures
 * so the same failure observed in local-tools, OrcIpcServer, and ChatService is persisted once.
 */
export function buildToolErrorDedupeKey(
  scopeId: string | undefined,
  toolName: string,
  detail: string,
): string {
  const baseTool = (extractInternalOrcMcpToolName(toolName) ?? toolName).trim().toLowerCase();
  return `tool_err:${scopeId ?? ''}:${baseTool}:${normalizeDedupeSnippet(detail)}`;
}

/**
 * Builds a canonical cross-layer deduplication key for external MCP tool failures
 * shared between McpClientManager and ChatService.
 */
export function buildMcpErrorDedupeKey(
  serverId: string,
  toolName: string,
  detail: string,
): string {
  return `mcp_err:${serverId.trim().toLowerCase()}:${toolName.trim().toLowerCase()}:${normalizeDedupeSnippet(detail)}`;
}

export function isIssueCategory(value: string): value is IssueCategory {
  return (ISSUE_CATEGORIES as readonly string[]).includes(value);
}

export function isIssueSeverity(value: string): value is IssueSeverity {
  return (ISSUE_SEVERITIES as readonly string[]).includes(value);
}

export function parseIssueCategoryStrict(raw: string): IssueCategory {
  const normalized = raw.trim().toLowerCase();
  if (isIssueCategory(normalized)) return normalized;
  throw new Error(
    `Invalid issue category '${raw}'. Expected one of: ${ISSUE_CATEGORIES.join(', ')}.`,
  );
}

export function parseIssueSeverityStrict(raw: string): IssueSeverity {
  const normalized = raw.trim().toLowerCase();
  if (isIssueSeverity(normalized)) return normalized;
  throw new Error(
    `Invalid issue severity '${raw}'. Expected one of: ${ISSUE_SEVERITIES.join(', ')}.`,
  );
}

/**
 * Scrubs API keys, bearer tokens, private keys, URL credentials, and common secret fields
 * before persisting any diagnostic/problem payload to disk.
 */
export function redactSensitiveText(input: string): string {
  if (!input) return input;
  let out = input;

  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    '[REDACTED_PRIVATE_KEY]',
  );

  // URL basic auth credentials (scheme://user:pass@host)
  out = out.replace(/(https?:\/\/[^:/\s]+:)([^@\s]+)(@)/giu, '$1[REDACTED]$3');

  // Authorization Bearer / Basic tokens
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/giu, '$1 [REDACTED]');

  // Provider / platform token prefixes
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED_SK]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_GH_PAT]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[REDACTED_GOOGLE_KEY]');
  out = out.replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/gu, '[REDACTED_SLACK_TOKEN]');
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, '[REDACTED_AWS_KEY]');

  // CLI secret headers: -H "Authorization: ..." / --header "X-API-Key: ..." / Cookie
  out = out.replace(
    /(^|[\s;|&(])(-H|--header)((?:\s+|=))(["'])([^"']*?(?:authorization|proxy-authorization|x-api-key|api[-_]?key|x-auth-token|x-secret|cookie)\s*:\s*)([^"']+)(\4)/giu,
    (
      full,
      lead: string,
      flag: string,
      sep: string,
      quote: string,
      headerPrefix: string,
      val: string,
      endQuote: string,
    ) => {
      const trimmedVal = val.trim();
      if (
        trimmedVal.startsWith('[REDACTED') ||
        /^(?:Bearer|Basic)\s+\[REDACTED\]$/iu.test(trimmedVal)
      ) {
        return full;
      }
      return `${lead}${flag}${sep}${quote}${headerPrefix}[REDACTED]${endQuote}`;
    },
  );

  // CLI basic-auth user:pass flags: curl -u user:pass / --user=user:pass
  out = out.replace(
    /(^|[\s;|&(])(-u|--user)((?:\s+|=))(["']?)([^"'\s:]+:)([^"'\s]+)(\4)/giu,
    (
      full,
      lead: string,
      flag: string,
      sep: string,
      quote: string,
      userPart: string,
      passVal: string,
      endQuote: string,
    ) => {
      if (passVal.startsWith('[REDACTED')) return full;
      return `${lead}${flag}${sep}${quote}${userPart}[REDACTED]${endQuote}`;
    },
  );

  // CLI secret flags: --token val, --api-key=val, --password "my secret", --github-token abc
  out = out.replace(
    /(^|[\s;|&(])(--(?:[a-z0-9_-]*[-_])?(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|password|passwd|passphrase|secret|token|credential|authorization))(=|\s+)(?!--)("[^"]*"|'[^']*'|[^\s,;}\]]+)/giu,
    (full, lead: string, flag: string, sep: string, rawVal: string) => {
      const stripped = rawVal.replace(/^["']|["']$/gu, '');
      if (
        stripped.startsWith('[REDACTED') ||
        stripped === 'undefined' ||
        stripped === 'null' ||
        stripped === 'true' ||
        stripped === 'false'
      ) {
        return full;
      }
      const quote =
        (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ? rawVal[0]!
          : '';
      return `${lead}${flag}${sep}${quote}[REDACTED]${quote}`;
    },
  );

  // Key-value / env-var / JSON secret fields
  out = out.replace(
    /((?:["'])?(?:[a-z0-9_]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|passphrase|secret|token|authorization)(?:["'])?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/giu,
    (full, prefix: string, rawVal: string) => {
      const stripped = rawVal.replace(/^["']|["']$/gu, '');
      if (
        !stripped ||
        stripped.startsWith('[REDACTED') ||
        stripped === 'undefined' ||
        stripped === 'null' ||
        stripped === 'true' ||
        stripped === 'false' ||
        /^(?:Bearer|Basic)\b/iu.test(stripped)
      ) {
        return full;
      }
      const quote =
        (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ? rawVal[0]!
          : '';
      return `${prefix}${quote}[REDACTED]${quote}`;
    },
  );

  return out;
}

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:[a-z0-9_]*[_-])?(?:api[_-]?key|apikey|secret|password|passwd|passphrase|token|authorization|private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|credential|cookie)$/iu;

const SENSITIVE_CLI_FLAG_NAME_RE =
  /^--(?:[a-z0-9_-]*[-_])?(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|password|passwd|passphrase|secret|token|credential|authorization)$/iu;

const SENSITIVE_HEADER_VALUE_RE =
  /^([^:\r\n]*?(?:authorization|proxy-authorization|x-api-key|api[-_]?key|x-auth-token|x-secret|cookie)\s*:\s*)(.+)$/iu;

function redactSplitCliArgValue(
  prevFlag: string,
  rawArg: string,
  maxStringLength?: number,
): string | undefined {
  const trimmedFlag = prevFlag.trim();
  const trimmedArg = rawArg.trim();
  if (!trimmedArg) return undefined;

  if (SENSITIVE_CLI_FLAG_NAME_RE.test(trimmedFlag)) {
    if (trimmedArg.startsWith('--')) return undefined;
    if (
      trimmedArg.startsWith('[REDACTED') ||
      trimmedArg === 'undefined' ||
      trimmedArg === 'null' ||
      trimmedArg === 'true' ||
      trimmedArg === 'false'
    ) {
      return capRedactedString(rawArg, maxStringLength);
    }
    return '[REDACTED]';
  }

  if (trimmedFlag === '-u' || trimmedFlag === '--user') {
    const colonIdx = rawArg.indexOf(':');
    if (colonIdx > 0 && colonIdx < rawArg.length - 1) {
      return capRedactedString(`${rawArg.slice(0, colonIdx + 1)}[REDACTED]`, maxStringLength);
    }
    return undefined;
  }

  if (trimmedFlag === '-H' || trimmedFlag === '--header') {
    const hdrMatch = SENSITIVE_HEADER_VALUE_RE.exec(rawArg);
    if (hdrMatch?.[1] && hdrMatch[2]) {
      const valRedacted = redactSensitiveText(hdrMatch[2].trim());
      if (
        valRedacted.startsWith('[REDACTED') ||
        /^(?:Bearer|Basic)\s+\[REDACTED\]$/iu.test(valRedacted)
      ) {
        return capRedactedString(`${hdrMatch[1]}${valRedacted}`, maxStringLength);
      }
      return capRedactedString(`${hdrMatch[1]}[REDACTED]`, maxStringLength);
    }
    return undefined;
  }

  return undefined;
}

function capRedactedString(text: string, maxStringLength?: number): string {
  const redacted = redactSensitiveText(text);
  if (maxStringLength !== undefined && maxStringLength > 0 && redacted.length > maxStringLength) {
    return `${redacted.slice(0, Math.max(0, maxStringLength - 1))}…`;
  }
  return redacted;
}

export function redactSensitiveValue(
  value: unknown,
  depth = 0,
  options?: RedactValueOptions,
): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return capRedactedString(value, options?.maxStringLength);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: capRedactedString(value.message, options?.maxStringLength),
      ...(value.stack ? { stack: capRedactedString(value.stack, options?.maxStringLength) } : {}),
    };
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, 50);
    const out: unknown[] = [];
    for (let i = 0; i < sliced.length; i += 1) {
      const item = sliced[i];
      const prev = i > 0 ? sliced[i - 1] : undefined;
      if (typeof prev === 'string' && typeof item === 'string') {
        const redactedFlagVal = redactSplitCliArgValue(prev, item, options?.maxStringLength);
        if (redactedFlagVal !== undefined) {
          out.push(redactedFlagVal);
          continue;
        }
      }
      out.push(redactSensitiveValue(item, depth + 1, options));
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const maxKeys = options?.maxObjectKeys ?? 50;
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= maxKeys) {
        out['__truncatedKeys'] = true;
        break;
      }
      count += 1;
      if (SENSITIVE_OBJECT_KEY_RE.test(k) && typeof v === 'string' && v.trim().length > 0) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveValue(v, depth + 1, options);
      }
    }
    return out;
  }
  return capRedactedString(String(value), options?.maxStringLength);
}

function clipText(raw: string, maxLen: number): string {
  const single = raw.trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1))}…`;
}

function compactTimestampForFile(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function deriveTitle(description: string, explicitTitle?: string): string {
  const candidate = (explicitTitle?.trim() || description.trim().split(/\r?\n/u)[0] || '').trim();
  if (!candidate) return 'Untitled issue';
  return clipText(candidate, 96);
}

function readJsonLines<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const items: T[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed) as T);
    } catch {
      // skip malformed lines
    }
  }
  return items;
}

export function summarizeRunEventPayload(event: RunEventRecord): string {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object') return '';

  if (event.type === 'permission.requested') {
    const reqId = typeof payload['requestId'] === 'string' ? payload['requestId'].trim() : '';
    const toolName = typeof payload['toolName'] === 'string' ? payload['toolName'].trim() : '';
    const toolKind = typeof payload['toolKind'] === 'string' ? payload['toolKind'].trim() : '';
    const detail =
      (typeof payload['commandSummary'] === 'string' && payload['commandSummary'].trim()) ||
      (typeof payload['title'] === 'string' && payload['title'].trim()) ||
      '';
    const inputKeys = Array.isArray(payload['inputKeys'])
      ? payload['inputKeys']
          .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          .slice(0, 6)
      : [];
    const parts: string[] = [];
    if (reqId) parts.push(`[${reqId}]`);
    if (toolName) parts.push(toolKind ? `${toolName}(${toolKind})` : toolName);
    if (detail) parts.push(detail);
    if (inputKeys.length > 0) parts.push(`keys=${inputKeys.join(',')}`);
    if (parts.length > 0) {
      return clipText(redactSensitiveText(parts.join(' ').replace(/\s+/gu, ' ')), 160);
    }
  }

  if (event.type === 'permission.resolved') {
    const reqId = typeof payload['requestId'] === 'string' ? payload['requestId'].trim() : '';
    const decision =
      payload['decision'] && typeof payload['decision'] === 'object'
        ? (payload['decision'] as Record<string, unknown>)
        : undefined;
    const outcome =
      typeof decision?.['outcome'] === 'string' ? decision['outcome'].trim() : '';
    const reason =
      typeof decision?.['reason'] === 'string' ? decision['reason'].trim() : '';
    if (reqId || outcome || reason) {
      const parts: string[] = [];
      if (reqId) parts.push(`[${reqId}]`);
      if (outcome) parts.push(outcome);
      if (reason) parts.push(`(${reason})`);
      return clipText(redactSensitiveText(parts.join(' ').replace(/\s+/gu, ' ')), 160);
    }
  }

  const msg = payload['message'] ?? payload['error'] ?? payload['toolName'] ?? payload['name'] ?? payload['text'];
  if (typeof msg === 'string' && msg.trim()) {
    return clipText(redactSensitiveText(msg.replace(/\s+/gu, ' ')), 160);
  }
  try {
    return clipText(redactSensitiveText(JSON.stringify(payload)), 160);
  } catch {
    return '';
  }
}

export class IssueLogService implements RuntimeErrorLogger {
  private readonly orcHomeOverride?: string;
  private readonly maxRuntimeLogBytes: number;
  private readonly maxRuntimeLogBackups: number;
  private readonly dedupeWindowMs: number;
  private readonly recordedErrorObjects = new WeakSet<object>();
  private readonly recentDedupeEntries = new Map<string, number>();

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly decisions?: DecisionService,
    options?: IssueLogServiceOptions,
  ) {
    if (options?.orcHome) this.orcHomeOverride = options.orcHome;
    this.maxRuntimeLogBytes = Math.max(
      1024,
      options?.maxRuntimeLogBytes ?? DEFAULT_MAX_RUNTIME_LOG_BYTES,
    );
    this.maxRuntimeLogBackups = Math.max(
      1,
      options?.maxRuntimeLogBackups ?? DEFAULT_MAX_RUNTIME_LOG_BACKUPS,
    );
    this.dedupeWindowMs = Math.max(
      0,
      options?.dedupeWindowMs ?? DEFAULT_RUNTIME_ERROR_DEDUPE_WINDOW_MS,
    );
  }

  /**
   * Marks an Error/object instance as already persisted so outer catch layers do not duplicate it.
   */
  markErrorRecorded(error: unknown): void {
    if (error && typeof error === 'object') {
      this.recordedErrorObjects.add(error);
    }
  }

  hasRecordedError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && this.recordedErrorObjects.has(error));
  }

  private pruneDedupeMap(nowMs: number, windowMs: number): void {
    if (this.recentDedupeEntries.size < MAX_DEDUPE_ENTRIES) return;
    for (const [k, ts] of this.recentDedupeEntries.entries()) {
      if (nowMs - ts >= windowMs) {
        this.recentDedupeEntries.delete(k);
      }
    }
    while (this.recentDedupeEntries.size >= MAX_DEDUPE_ENTRIES) {
      const oldest = this.recentDedupeEntries.keys().next().value;
      if (oldest === undefined) break;
      this.recentDedupeEntries.delete(oldest);
    }
  }

  getLogPaths(): IssueLogPaths {
    const orcHome = resolveOrcHome(this.orcHomeOverride);
    const logsDir = path.join(orcHome, 'logs');
    const issuesDir = path.join(logsDir, 'issues');
    const doctorDir = path.join(logsDir, 'doctor');
    return {
      orcHome,
      logsDir,
      issuesDir,
      issuesIndexPath: path.join(logsDir, 'issues.jsonl'),
      runtimeErrorsPath: path.join(logsDir, 'runtime-errors.jsonl'),
      doctorDir,
      doctorHistoryPath: path.join(doctorDir, 'evolution-history.jsonl'),
    };
  }

  private ensureDirs(): IssueLogPaths {
    const paths = this.getLogPaths();
    fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.issuesDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.doctorDir, { recursive: true, mode: 0o700 });
    return paths;
  }

  private rotateFileIfNeeded(filePath: string, incomingBytes: number): void {
    try {
      if (!fs.existsSync(filePath)) return;
      const stat = fs.statSync(filePath);
      if (stat.size + incomingBytes <= this.maxRuntimeLogBytes) return;

      for (let i = this.maxRuntimeLogBackups - 1; i >= 1; i -= 1) {
        const src = `${filePath}.${i}`;
        const dst = `${filePath}.${i + 1}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
      fs.renameSync(filePath, `${filePath}.1`);
    } catch {
      // Never block or crash callers on log rotation failures
    }
  }

  /**
   * Appends a redacted runtime error/warning entry to `<orcHome>/logs/runtime-errors.jsonl`.
   * Applies cross-layer Error-object WeakSet deduplication and 5s time-window deduplication,
   * caps metadata string lengths, and is strictly fail-safe (never throws into callers).
   */
  recordRuntimeError(input: RecordRuntimeErrorInput): RuntimeErrorRecord | undefined {
    try {
      const effectiveWindowMs = Math.max(0, input.dedupeWindowMs ?? this.dedupeWindowMs);
      const errorObj = input.error && typeof input.error === 'object' ? input.error : undefined;

      // Cross-layer Error-object deduplication (unless dedupe explicitly disabled via dedupeWindowMs=0)
      if (errorObj && input.dedupeWindowMs !== 0 && this.recordedErrorObjects.has(errorObj)) {
        return undefined;
      }

      const now = new Date();
      const nowMs = now.getTime();
      const rawMessage =
        input.message?.trim() ||
        (input.error instanceof Error
          ? input.error.message
          : input.error !== undefined
            ? String(input.error)
            : 'Unknown runtime error');
      const rawStack =
        input.stack ??
        (input.error instanceof Error && input.error.stack ? input.error.stack : undefined);
      const rawCode =
        input.code ??
        (input.error &&
        typeof input.error === 'object' &&
        'code' in input.error &&
        typeof (input.error as { code?: unknown }).code === 'string'
          ? (input.error as { code: string }).code
          : undefined);

      const redactedCode = rawCode ? redactSensitiveText(rawCode) : undefined;
      const redactedMessage = clipText(redactSensitiveText(rawMessage), 1000);

      // Time-window deduplication for structured error codes, explicit dedupeKey, or explicit window
      const explicitKey = input.dedupeKey?.trim();
      const shouldTimeDedupe =
        effectiveWindowMs > 0 &&
        Boolean(explicitKey || redactedCode || input.dedupeWindowMs !== undefined);
      if (shouldTimeDedupe) {
        const dedupeKey =
          explicitKey ||
          [
            input.source,
            redactedCode ?? '',
            input.sessionId ?? '',
            input.workSessionId ?? '',
            input.taskKey ?? '',
            redactedMessage.replace(/\s+/gu, ' ').slice(0, 160).toLowerCase(),
          ].join('|');
        const prevMs = this.recentDedupeEntries.get(dedupeKey);
        if (prevMs !== undefined && nowMs - prevMs < effectiveWindowMs) {
          if (errorObj) this.recordedErrorObjects.add(errorObj);
          return undefined;
        }
        this.pruneDedupeMap(nowMs, effectiveWindowMs);
        this.recentDedupeEntries.set(dedupeKey, nowMs);
      }

      if (errorObj) {
        this.recordedErrorObjects.add(errorObj);
      }

      const paths = this.ensureDirs();
      const record: RuntimeErrorRecord = {
        id: `err_${compactTimestampForFile(now)}_${crypto.randomBytes(3).toString('hex')}`,
        timestamp: now.toISOString(),
        level: input.level ?? 'error',
        source: input.source,
        ...(redactedCode ? { code: redactedCode } : {}),
        message: redactedMessage,
        ...(rawStack ? { stack: clipText(redactSensitiveText(rawStack), 3000) } : {}),
        ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.workSessionId ? { workSessionId: input.workSessionId } : {}),
        ...(input.workSessionCode ? { workSessionCode: input.workSessionCode } : {}),
        ...(input.taskKey ? { taskKey: input.taskKey } : {}),
        ...(input.agentRef ? { agentRef: input.agentRef } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.metadata
          ? {
              metadata: redactSensitiveValue(input.metadata, 0, {
                maxStringLength: DEFAULT_MAX_METADATA_STRING_LENGTH,
                maxObjectKeys: DEFAULT_MAX_METADATA_OBJECT_KEYS,
              }) as Record<string, unknown>,
            }
          : {}),
      };

      const line = `${JSON.stringify(record)}\n`;
      this.rotateFileIfNeeded(paths.runtimeErrorsPath, Buffer.byteLength(line, 'utf8'));
      fs.appendFileSync(paths.runtimeErrorsPath, line, { encoding: 'utf8', mode: 0o600 });
      return record;
    } catch {
      return undefined;
    }
  }

  listRuntimeErrors(options?: ListRuntimeErrorsOptions): RuntimeErrorRecord[] {
    const paths = this.getLogPaths();
    let entries = readJsonLines<RuntimeErrorRecord>(paths.runtimeErrorsPath);
    if (options?.source) {
      entries = entries.filter((e) => e.source === options.source);
    }
    if (options?.domainSlug) {
      entries = entries.filter((e) => e.domainSlug === options.domainSlug);
    }
    if (options?.sinceIso) {
      const sinceMs = Date.parse(options.sinceIso);
      if (Number.isFinite(sinceMs)) {
        entries = entries.filter((e) => Date.parse(e.timestamp) >= sinceMs);
      }
    }
    entries.reverse();
    const limit = Math.max(1, Math.min(200, options?.limit ?? 30));
    return entries.slice(0, limit);
  }

  /**
   * Captures a full redacted runtime context snapshot, writes a readable Markdown issue file,
   * and appends a structured index record to `<orcHome>/logs/issues.jsonl`.
   */
  recordIssue(input: RecordIssueInput): IssueRecord {
    const description = redactSensitiveText(input.description.trim());
    if (!description) {
      throw new Error('Issue description cannot be empty.');
    }

    const paths = this.ensureDirs();
    const now = new Date();
    const id = `iss_${compactTimestampForFile(now)}_${crypto.randomBytes(3).toString('hex')}`;
    const category = input.category ?? 'unexpected';
    const severity = input.severity ?? 'medium';
    const source = input.source ?? 'user';
    const title = redactSensitiveText(deriveTitle(description, input.title));
    const expected = input.expected?.trim() ? redactSensitiveText(input.expected.trim()) : undefined;
    const actual = input.actual?.trim() ? redactSensitiveText(input.actual.trim()) : undefined;
    const tags = [
      ...new Set(
        (input.tags ?? [])
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];

    const domain =
      input.domain ??
      (input.domainSlug
        ? this.store.getDomainBySlug(input.domainSlug.trim().toLowerCase())
        : undefined) ??
      this.domains.getActive();
    const cwd = input.cwd ?? domain?.defaultCwd;

    const workSession =
      input.workSession ??
      (input.workSessionId ? this.store.getWorkSessionById(input.workSessionId) : undefined);

    const effectiveSessionId =
      input.sessionId ??
      workSession?.transcriptSessionId ??
      (domain ? this.store.listSessions(domain.id, 'main')[0]?.id : undefined);

    let agentRef = input.agentRef;
    let model = input.model;
    if (!agentRef && input.binding) {
      agentRef = formatBinding(input.binding);
      model = model ?? input.binding.model;
    } else if (!agentRef && domain) {
      try {
        const resolved = this.agents.resolveBinding({ domain });
        agentRef = resolved.agentRef;
        model = model ?? resolved.binding.model;
      } catch {
        // leave undefined when no binding is configured
      }
    }

    // Recent messages
    const rawMessages: StoredMessage[] = effectiveSessionId
      ? this.store.listMessages(effectiveSessionId).slice(-10)
      : [];
    const recentMessages = rawMessages.map((m) => ({
      role: m.role,
      createdAt: m.createdAt,
      preview: clipText(redactSensitiveText(m.content.replace(/\s+/gu, ' ')), 400),
    }));

    // Recent runs & events
    const runs = this.store.listRuns({
      ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      ...(domain && !effectiveSessionId ? { domainId: domain.id } : {}),
      limit: 5,
    });
    const recentRunEvents: {
      readonly runId: string;
      readonly type: string;
      readonly createdAt: string;
      readonly summary: string;
    }[] = [];
    for (const run of runs) {
      const events = this.store.listRunEvents(run.id).slice(-8);
      for (const ev of events) {
        recentRunEvents.push({
          runId: run.id,
          type: ev.type,
          createdAt: ev.createdAt,
          summary: summarizeRunEventPayload(ev),
        });
      }
    }
    const trimmedRunEvents = recentRunEvents.slice(-20);

    // Recent decision logs
    const decisionLogs: DecisionLogRecord[] = this.decisions
      ? this.decisions.listLogs({
          ...(domain ? { domainSlug: domain.slug } : {}),
          limit: 10,
        })
      : this.store.listDecisionLogs({
          ...(domain ? { domainId: domain.id } : {}),
          limit: 10,
        });
    const recentDecisions = decisionLogs.map((d) => ({
      id: d.id,
      scenario: d.scenario,
      source: d.source,
      confidence: d.confidence,
      latencyMs: d.latencyMs,
      ...(d.fallbackReason ? { fallbackReason: redactSensitiveText(d.fallbackReason) } : {}),
      rationale: clipText(redactSensitiveText(d.rationale), 200),
      createdAt: d.createdAt,
    }));

    // Recent auto-captured runtime errors
    const runtimeErrors = this.listRuntimeErrors({ limit: 10 });
    const recentRuntimeErrors = runtimeErrors.map((e) => ({
      id: e.id,
      timestamp: e.timestamp,
      level: e.level,
      source: e.source,
      message: e.message,
    }));
    const relatedErrorIds = runtimeErrors.map((e) => e.id);

    // WorkSession task counts
    let workSessionSnap: IssueContextSnapshot['workSession'];
    if (workSession) {
      const tasks = this.store.listSessionTasks('work_session', workSession.id);
      const taskSummary = summarizeSessionTasks(tasks);
      workSessionSnap = {
        id: workSession.id,
        code: workSession.code,
        title: workSession.title,
        status: workSession.status,
        style: workSession.policy.style,
        ...(workSession.policy.preset ? { preset: workSession.policy.preset } : {}),
        ...(workSession.worktree?.branch ? { branch: workSession.worktree.branch } : {}),
        ...(workSession.orcVersion !== undefined ? { orcVersion: workSession.orcVersion } : {}),
        ...(workSession.orcCommit !== undefined ? { orcCommit: workSession.orcCommit } : {}),
        ...(workSession.lastOrcVersion !== undefined ? { lastOrcVersion: workSession.lastOrcVersion } : {}),
        ...(workSession.lastOrcCommit !== undefined ? { lastOrcCommit: workSession.lastOrcCommit } : {}),
        taskCounts: {
          total: taskSummary.total,
          done: taskSummary.done,
          inProgress: taskSummary.inProgress,
          failed: taskSummary.failed,
          pending: taskSummary.pending,
        },
      };
    }

    const snapshot: IssueContextSnapshot = {
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
      },
      ...(domain
        ? {
            domain: {
              slug: domain.slug,
              name: domain.name,
              ...(domain.defaultCwd ? { defaultCwd: domain.defaultCwd } : {}),
            },
          }
        : {}),
      ...(cwd ? { cwd } : {}),
      ...(input.viewMode ? { viewMode: input.viewMode } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.outputMode ? { outputMode: input.outputMode } : {}),
      ...(agentRef ? { agentRef } : {}),
      ...(model ? { model } : {}),
      ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      ...(workSessionSnap ? { workSession: workSessionSnap } : {}),
      ...(input.taskKey ? { taskKey: input.taskKey } : {}),
      recentMessages,
      recentRunEvents: trimmedRunEvents,
      recentDecisions,
      recentRuntimeErrors,
      ...(input.extraContext
        ? { extraContext: redactSensitiveValue(input.extraContext) as Record<string, unknown> }
        : {}),
    };

    const summaryBits: string[] = [];
    if (domain) summaryBits.push(`domain=${domain.slug}`);
    if (workSession) summaryBits.push(`session=${workSession.code}(${workSession.status})`);
    if (input.taskKey) summaryBits.push(`task=${input.taskKey}`);
    if (agentRef) summaryBits.push(`agent=${agentRef}`);
    if (recentMessages.length > 0) summaryBits.push(`msgs=${recentMessages.length}`);
    if (recentRuntimeErrors.length > 0) summaryBits.push(`errors=${recentRuntimeErrors.length}`);
    const contextSummary = summaryBits.join(' · ') || 'minimal context';

    const markdownPath = path.join(paths.issuesDir, `${id}.md`);

    const record: IssueRecord = {
      id,
      timestamp: now.toISOString(),
      source,
      category,
      severity,
      title,
      description,
      ...(expected ? { expected } : {}),
      ...(actual ? { actual } : {}),
      tags,
      ...(domain ? { domainSlug: domain.slug } : {}),
      ...(cwd ? { cwd } : {}),
      ...(input.viewMode ? { viewMode: input.viewMode } : {}),
      ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      ...(workSession ? { workSessionId: workSession.id, workSessionCode: workSession.code } : {}),
      ...(input.taskKey ? { taskKey: input.taskKey } : {}),
      ...(agentRef ? { agentRef } : {}),
      ...(model ? { model } : {}),
      markdownPath,
      relatedErrorIds,
      contextSummary,
      snapshot,
    };

    const markdown = renderIssueMarkdown(record);
    fs.writeFileSync(markdownPath, markdown, { encoding: 'utf8', mode: 0o600 });
    fs.appendFileSync(paths.issuesIndexPath, `${JSON.stringify(record)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    return record;
  }

  listIssues(options?: ListIssuesOptions): IssueRecord[] {
    const paths = this.getLogPaths();
    let entries = readJsonLines<IssueRecord>(paths.issuesIndexPath);
    if (options?.category) {
      entries = entries.filter((e) => e.category === options.category);
    }
    if (options?.severity) {
      entries = entries.filter((e) => e.severity === options.severity);
    }
    if (options?.domainSlug) {
      entries = entries.filter((e) => e.domainSlug === options.domainSlug);
    }
    if (options?.query?.trim()) {
      const q = options.query.trim();
      entries = entries.filter(
        (e) =>
          scoreWeightedFields(
            [
              { text: e.id, weight: 1.0, allowBoundaryAcronym: false },
              { text: e.title, weight: 1.0, allowBoundaryAcronym: false },
              { text: e.description, weight: 0.7, allowBoundaryAcronym: false },
              ...e.tags.map((tag) => ({ text: tag, weight: 0.85, allowBoundaryAcronym: false })),
            ],
            q,
          ) !== null,
      );
    }
    entries.reverse();
    const limit = Math.max(1, Math.min(200, options?.limit ?? 20));
    return entries.slice(0, limit);
  }

  getIssue(idOrIndex: string): { readonly record: IssueRecord; readonly markdown?: string } | undefined {
    const query = idOrIndex.trim();
    if (!query) return undefined;
    const all = this.listIssues({ limit: 200 });
    let record: IssueRecord | undefined;

    if (/^\d+$/u.test(query)) {
      const idx = Number.parseInt(query, 10) - 1;
      if (idx >= 0 && idx < all.length) {
        record = all[idx];
      }
    }
    if (!record) {
      record =
        all.find((i) => i.id === query) ??
        all.find((i) => i.id.toLowerCase().startsWith(query.toLowerCase()));
    }
    if (!record) return undefined;

    let markdown: string | undefined;
    try {
      if (fs.existsSync(record.markdownPath)) {
        markdown = fs.readFileSync(record.markdownPath, 'utf8');
      }
    } catch {
      markdown = undefined;
    }
    return { record, ...(markdown !== undefined ? { markdown } : {}) };
  }

  summarizeLogStats(options?: { readonly domainSlug?: string; readonly sinceHours?: number }): IssueLogStatsSummary {
    const sinceIso =
      options?.sinceHours !== undefined
        ? new Date(Date.now() - options.sinceHours * 3_600_000).toISOString()
        : undefined;
    let issues = this.listIssues({
      limit: 200,
      ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
    });
    if (sinceIso) {
      const sinceMs = Date.parse(sinceIso);
      issues = issues.filter((i) => Date.parse(i.timestamp) >= sinceMs);
    }
    const errors = this.listRuntimeErrors({
      limit: 200,
      ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
      ...(sinceIso ? { sinceIso } : {}),
    });

    const issuesByCategory: Record<string, number> = {};
    const issuesBySeverity: Record<string, number> = {};
    for (const iss of issues) {
      issuesByCategory[iss.category] = (issuesByCategory[iss.category] ?? 0) + 1;
      issuesBySeverity[iss.severity] = (issuesBySeverity[iss.severity] ?? 0) + 1;
    }
    const errorsBySource: Record<string, number> = {};
    for (const err of errors) {
      errorsBySource[err.source] = (errorsBySource[err.source] ?? 0) + 1;
    }

    return {
      totalIssues: issues.length,
      totalRuntimeErrors: errors.length,
      issuesByCategory,
      issuesBySeverity,
      errorsBySource,
      ...(issues[0]?.timestamp ? { latestIssueAt: issues[0].timestamp } : {}),
      ...(errors[0]?.timestamp ? { latestErrorAt: errors[0].timestamp } : {}),
    };
  }
}

export function renderIssueMarkdown(record: IssueRecord): string {
  const lines: string[] = [
    `# Issue ${record.id}: ${record.title}`,
    '',
    `- **Recorded At**: ${record.timestamp}`,
    `- **Source**: ${record.source}`,
    `- **Category**: ${record.category}`,
    `- **Severity**: ${record.severity}`,
    ...(record.tags.length > 0 ? [`- **Tags**: ${record.tags.join(', ')}`] : []),
    ...(record.domainSlug ? [`- **Domain**: ${record.domainSlug}`] : []),
    ...(record.cwd ? [`- **CWD**: \`${record.cwd}\``] : []),
    ...(record.viewMode ? [`- **View**: ${record.viewMode}`] : []),
    ...(record.workSessionCode
      ? [`- **WorkSession**: ${record.workSessionCode} (${record.workSessionId ?? ''})`]
      : []),
    ...(record.taskKey ? [`- **Task**: ${record.taskKey}`] : []),
    ...(record.agentRef ? [`- **Agent**: ${record.agentRef}`] : []),
    ...(record.model ? [`- **Model**: ${record.model}`] : []),
    '',
    '## Description',
    '',
    record.description,
    '',
  ];

  if (record.expected || record.actual) {
    lines.push('## Expected vs Actual', '');
    if (record.expected) lines.push(`- **Expected**: ${record.expected}`);
    if (record.actual) lines.push(`- **Actual**: ${record.actual}`);
    lines.push('');
  }

  const snap = record.snapshot;
  lines.push('## Runtime Snapshot', '');
  lines.push(
    `- **Runtime**: Node ${snap.environment.nodeVersion} (${snap.environment.platform}/${snap.environment.arch}, pid=${snap.environment.pid})`,
  );
  if (snap.permissionMode || snap.reasoningEffort || snap.outputMode) {
    lines.push(
      `- **Modes**: permission=${snap.permissionMode ?? '-'}, think=${snap.reasoningEffort ?? '-'}, output=${snap.outputMode ?? '-'}`,
    );
  }
  if (snap.workSession) {
    const ws = snap.workSession;
    lines.push(
      `- **WorkSession State**: ${ws.code} [${ws.status}] style=${ws.style}${ws.preset ? ` preset=${ws.preset}` : ''}${ws.branch ? ` branch=${ws.branch}` : ''} · tasks=${ws.taskCounts.done}/${ws.taskCounts.total} done (${ws.taskCounts.failed} failed, ${ws.taskCounts.inProgress} active)`,
    );
  }
  lines.push('');

  if (snap.recentRuntimeErrors.length > 0) {
    lines.push(`## Recent Runtime Errors (${snap.recentRuntimeErrors.length})`, '');
    for (const err of snap.recentRuntimeErrors) {
      lines.push(`- [${err.timestamp}] \`${err.level}/${err.source}\` (${err.id}): ${err.message}`);
    }
    lines.push('');
  }

  if (snap.recentDecisions.length > 0) {
    lines.push(`## Recent Decisions (${snap.recentDecisions.length})`, '');
    for (const d of snap.recentDecisions) {
      lines.push(
        `- [${d.createdAt}] \`${d.scenario}\` source=${d.source} conf=${d.confidence} ${d.latencyMs}ms${d.fallbackReason ? ` fallback=${d.fallbackReason}` : ''} — ${d.rationale}`,
      );
    }
    lines.push('');
  }

  if (snap.recentRunEvents.length > 0) {
    lines.push(`## Recent Run Events (${snap.recentRunEvents.length})`, '');
    for (const ev of snap.recentRunEvents) {
      lines.push(`- [${ev.createdAt}] \`${ev.type}\` (${ev.runId})${ev.summary ? `: ${ev.summary}` : ''}`);
    }
    lines.push('');
  }

  if (snap.recentMessages.length > 0) {
    lines.push(`## Recent Messages (${snap.recentMessages.length})`, '');
    for (const m of snap.recentMessages) {
      lines.push(`- [${m.createdAt}] **${m.role}**: ${m.preview}`);
    }
    lines.push('');
  }

  if (snap.extraContext && Object.keys(snap.extraContext).length > 0) {
    lines.push('## Extra Context', '', '```json', JSON.stringify(snap.extraContext, null, 2), '```', '');
  }

  return `${lines.join('\n')}\n`;
}

export type ParsedIssueCommand =
  | { readonly kind: 'overview' }
  | { readonly kind: 'help' }
  | { readonly kind: 'list'; readonly limit?: number }
  | { readonly kind: 'show'; readonly target: string }
  | { readonly kind: 'errors'; readonly limit?: number }
  | { readonly kind: 'path' }
  | {
      readonly kind: 'record';
      readonly description: string;
      readonly category?: IssueCategory;
      readonly severity?: IssueSeverity;
      readonly expected?: string;
      readonly actual?: string;
      readonly tags: readonly string[];
    };

function tokenizeQuotedArgs(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === quote) {
        cur += quote;
        i += 1;
      } else if (ch === quote) {
        quote = null;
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
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export function parseIssueCommandArgs(rawRest: string): ParsedIssueCommand {
  const trimmed = rawRest.trim();
  if (!trimmed) return { kind: 'overview' };

  const tokens = tokenizeQuotedArgs(trimmed);
  const head = (tokens[0] ?? '').toLowerCase();

  if (tokens.length === 1 && (head === 'help' || head === '--help' || head === '-h')) {
    return { kind: 'help' };
  }

  if (head === 'list' || head === 'ls') {
    const rawLimit = tokens[1];
    const limit = rawLimit && /^\d+$/u.test(rawLimit) ? Number.parseInt(rawLimit, 10) : undefined;
    return { kind: 'list', ...(limit !== undefined ? { limit } : {}) };
  }

  if (head === 'show' || head === 'view') {
    return { kind: 'show', target: tokens[1] ?? '1' };
  }

  if (head === 'errors' || head === 'errs') {
    const rawLimit = tokens[1];
    const limit = rawLimit && /^\d+$/u.test(rawLimit) ? Number.parseInt(rawLimit, 10) : undefined;
    return { kind: 'errors', ...(limit !== undefined ? { limit } : {}) };
  }

  if (head === 'path' || head === 'paths') {
    return { kind: 'path' };
  }

  // Optional flags before/mixed with description:
  // --category/-c, --severity/-s, --expected/-e, --actual/-a, --tag/-t
  let category: IssueCategory | undefined;
  let severity: IssueSeverity | undefined;
  let expected: string | undefined;
  let actual: string | undefined;
  const tags: string[] = [];
  const descParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const next = tokens[i + 1];
    if ((tok === '--category' || tok === '-c') && next) {
      category = parseIssueCategoryStrict(next);
      i += 1;
    } else if ((tok === '--severity' || tok === '-s') && next) {
      severity = parseIssueSeverityStrict(next);
      i += 1;
    } else if ((tok === '--expected' || tok === '-e') && next) {
      expected = next;
      i += 1;
    } else if ((tok === '--actual' || tok === '-a') && next) {
      actual = next;
      i += 1;
    } else if ((tok === '--tag' || tok === '-t') && next) {
      tags.push(next);
      i += 1;
    } else {
      descParts.push(tok);
    }
  }

  const description = descParts.join(' ').trim();
  if (!description) {
    throw new Error(
      'Missing issue description. Usage: $issue [--category bug|unexpected|ux|performance|improvement] [--severity low|medium|high|critical] <description>',
    );
  }

  return {
    kind: 'record',
    description,
    ...(category ? { category } : {}),
    ...(severity ? { severity } : {}),
    ...(expected ? { expected } : {}),
    ...(actual ? { actual } : {}),
    tags,
  };
}

export function formatIssueList(issues: readonly IssueRecord[]): string {
  if (issues.length === 0) {
    return '(No issues recorded yet. Use `$issue <description>` to save a snapshot.)';
  }
  return issues
    .map((iss, idx) => {
      const num = String(idx + 1).padStart(2, ' ');
      const sev = iss.severity.toUpperCase().padEnd(8);
      const cat = iss.category.padEnd(11);
      return `${num}. [${iss.id}] ${sev} ${cat} ${iss.title}\n    ${iss.timestamp} · ${iss.contextSummary}\n    ${iss.markdownPath}`;
    })
    .join('\n');
}

export function formatRuntimeErrorList(errors: readonly RuntimeErrorRecord[]): string {
  if (errors.length === 0) {
    return '(No runtime errors logged yet.)';
  }
  return errors
    .map((err, idx) => {
      const num = String(idx + 1).padStart(2, ' ');
      const ctx = [err.domainSlug, err.workSessionCode, err.agentRef].filter(Boolean).join(' · ');
      return `${num}. [${err.timestamp}] ${err.level.toUpperCase()}/${err.source} (${err.id})${ctx ? ` [${ctx}]` : ''}\n    ${err.message}`;
    })
    .join('\n');
}

export function formatIssuePathsReport(paths: IssueLogPaths, stats?: IssueLogStatsSummary): string {
  const lines = [
    `Logs Dir:        ${paths.logsDir}`,
    `Issues Index:    ${paths.issuesIndexPath}`,
    `Issues Dir:      ${paths.issuesDir}`,
    `Runtime Errors:  ${paths.runtimeErrorsPath}`,
    `Doctor Reports:  ${paths.doctorDir}`,
  ];
  if (stats) {
    lines.push(
      `Summary:         ${stats.totalIssues} issue(s), ${stats.totalRuntimeErrors} runtime error(s)`,
    );
  }
  return lines.join('\n');
}

/**
 * Installs non-intrusive process error observers (`uncaughtExceptionMonitor` + `unhandledRejection`)
 * that persist errors to `runtime-errors.jsonl` without swallowing exceptions or altering exit flow.
 */
export function installProcessErrorHooks(issueLog: IssueLogService): () => void {
  const onUncaughtMonitor = (err: Error, origin: string): void => {
    issueLog.recordRuntimeError({
      source: 'process',
      code: origin,
      error: err,
      metadata: { origin },
    });
  };
  const onUnhandledRejection = (reason: unknown): void => {
    issueLog.recordRuntimeError({
      source: 'process',
      code: 'unhandledRejection',
      error: reason,
    });
  };

  process.on('uncaughtExceptionMonitor', onUncaughtMonitor);
  process.on('unhandledRejection', onUnhandledRejection);

  return () => {
    process.off('uncaughtExceptionMonitor', onUncaughtMonitor);
    process.off('unhandledRejection', onUnhandledRejection);
  };
}
