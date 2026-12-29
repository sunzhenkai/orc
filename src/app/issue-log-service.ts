import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveOrcHome } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { scoreWeightedFields } from '../domain/fuzzy-search.js';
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

export type RuntimeErrorSource =
  | 'chat'
  | 'main_runner'
  | 'work_session'
  | 'session_task'
  | 'decision'
  | 'acp'
  | 'process'
  | 'cli'
  | 'tui'
  | 'other';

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
}

const DEFAULT_MAX_RUNTIME_LOG_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_RUNTIME_LOG_BACKUPS = 3;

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

  // Key-value / JSON secret fields
  out = out.replace(
    /((?:["'])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|authorization)(?:["'])?\s*[:=]\s*)(["']?)([^"'\s,;}\]]{6,})(\2)/giu,
    (_m, prefix: string, quote: string, val: string) => {
      if (val.startsWith('[REDACTED') || val === 'undefined' || val === 'null') {
        return `${prefix}${quote}${val}${quote}`;
      }
      return `${prefix}${quote}[REDACTED]${quote}`;
    },
  );

  return out;
}

export function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message),
      ...(value.stack ? { stack: redactSensitiveText(value.stack) } : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactSensitiveValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        /^(?:api[_-]?key|secret|password|passwd|token|authorization|private[_-]?key|access[_-]?token|refresh[_-]?token)$/iu.test(
          k,
        ) &&
        typeof v === 'string' &&
        v.trim().length > 0
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveValue(v, depth + 1);
      }
    }
    return out;
  }
  return redactSensitiveText(String(value));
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

export class IssueLogService {
  private readonly orcHomeOverride?: string;
  private readonly maxRuntimeLogBytes: number;
  private readonly maxRuntimeLogBackups: number;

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
   * Fail-safe: swallows all filesystem errors so runtime flows are never disrupted.
   */
  recordRuntimeError(input: RecordRuntimeErrorInput): RuntimeErrorRecord | undefined {
    try {
      const paths = this.ensureDirs();
      const now = new Date();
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

      const record: RuntimeErrorRecord = {
        id: `err_${compactTimestampForFile(now)}_${crypto.randomBytes(3).toString('hex')}`,
        timestamp: now.toISOString(),
        level: input.level ?? 'error',
        source: input.source,
        ...(rawCode ? { code: redactSensitiveText(rawCode) } : {}),
        message: clipText(redactSensitiveText(rawMessage), 1000),
        ...(rawStack ? { stack: clipText(redactSensitiveText(rawStack), 3000) } : {}),
        ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.workSessionId ? { workSessionId: input.workSessionId } : {}),
        ...(input.workSessionCode ? { workSessionCode: input.workSessionCode } : {}),
        ...(input.taskKey ? { taskKey: input.taskKey } : {}),
        ...(input.agentRef ? { agentRef: input.agentRef } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.metadata
          ? { metadata: redactSensitiveValue(input.metadata) as Record<string, unknown> }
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
