import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpAgentEntry } from 'harnix';
import type { ProviderConfig } from '../../domain/types.js';
import type {
  UsageBalanceMetric,
  UsageLocalStatsMetric,
  UsageQueryStatus,
  UsageWindowMetric,
} from '../../domain/usage-command.js';

export type UsageFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface UsageExecFileOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

export interface UsageExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type UsageExecFileFn = (
  file: string,
  args: readonly string[],
  options: UsageExecFileOptions,
) => Promise<UsageExecFileResult>;

export interface UsageAdapterDeps {
  readonly fetchFn?: UsageFetchFn;
  readonly execFileFn?: UsageExecFileFn;
  readonly homeDir?: string;
  readonly now?: () => number;
  readonly httpTimeoutMs?: number;
  readonly cliTimeoutMs?: number;
}

export interface UsageAdapterResult {
  readonly adapter: string;
  readonly status: UsageQueryStatus;
  readonly plan?: string;
  readonly summary: string;
  readonly windows?: readonly UsageWindowMetric[];
  readonly balance?: UsageBalanceMetric;
  readonly localStats?: UsageLocalStatsMetric;
  readonly error?: string;
  readonly latencyMs: number;
}

export interface AcpAdapterMatch {
  readonly supported: boolean;
  readonly adapter: string;
}

export interface ProviderAdapterMatch {
  readonly supported: boolean;
  readonly adapter: string;
  readonly origin?: string;
  readonly baseUrl?: string;
  readonly host?: string;
}

const DEFAULT_HTTP_TIMEOUT_MS = 8_000;
const DEFAULT_CLI_TIMEOUT_MS = 12_000;
const MAX_CLI_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_CHARS = 240;
const NEW_API_QUOTA_PER_USD = 500_000;

const FAST_PATH_UNSUPPORTED_HOSTS = new Set<string>([
  'generativelanguage.googleapis.com',
  'ark.cn-beijing.volces.com',
  'api.openai.com',
  'api.anthropic.com',
]);

// ---- Utility helpers ----

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function timestampToIso(value: unknown, unitHint: 's' | 'ms' | 'auto' = 'auto'): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const num = Number(trimmed);
      return timestampToIso(num, unitHint);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    let ms: number;
    if (unitHint === 's') {
      ms = value > 1e12 ? value : value * 1000;
    } else if (unitHint === 'ms') {
      ms = value < 1e11 ? value * 1000 : value;
    } else {
      ms = value > 1e11 ? value : value * 1000;
    }
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
  }
  return undefined;
}

function timestampToEpochMs(value: unknown): number | undefined {
  const iso = timestampToIso(value, 'auto');
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Strips bearer tokens, JWTs, API key patterns, and any explicitly supplied secret values
 * so credentials can never leak in error strings or usage reports.
 */
export function sanitizeUsageError(
  raw: string,
  secretsToRedact?: readonly (string | undefined)[],
): string {
  let out = raw;
  if (secretsToRedact) {
    for (const secret of secretsToRedact) {
      const trimmed = secret?.trim();
      if (trimmed && trimmed.length >= 4) {
        out = out.replace(new RegExp(escapeRegExp(trimmed), 'gu'), '[REDACTED]');
      }
    }
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?\b/gu, '[REDACTED]')
    .replace(
      /\b(?:sk|pk|rk|key|token|pat|ghp|gho|xoxb|xoxp|api)[-_][A-Za-z0-9._-]{8,}\b/giu,
      '[REDACTED]',
    )
    .replace(
      /\b(authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token)\s*[:=]\s*["']?[^\s"',;}]+["']?/giu,
      '$1: [REDACTED]',
    )
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .trim();

  if (out.length <= MAX_ERROR_CHARS) {
    return out;
  }
  return `${out.slice(0, MAX_ERROR_CHARS - 3)}...`;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { readonly name?: unknown; readonly code?: unknown };
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && isAbortError(reason)) {
    return reason;
  }
  const err = new Error(
    typeof reason === 'string' && reason.trim().length > 0
      ? reason.trim()
      : 'Usage query aborted.',
  );
  err.name = 'AbortError';
  return err;
}

function formatErrorMessage(
  err: unknown,
  secretsToRedact?: readonly (string | undefined)[],
): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeUsageError(raw, secretsToRedact) || 'Unknown error';
}

function readJsonFileSafe(filePath: string): { readonly exists: boolean; readonly data?: unknown; readonly error?: string } {
  try {
    if (!fs.existsSync(filePath)) {
      return { exists: false };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    return { exists: true, data: JSON.parse(raw) as unknown };
  } catch (err) {
    return {
      exists: true,
      error: formatErrorMessage(err),
    };
  }
}

export const defaultUsageExecFile: UsageExecFileFn = (
  file: string,
  args: readonly string[],
  options: UsageExecFileOptions,
): Promise<UsageExecFileResult> => {
  return new Promise<UsageExecFileResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      const abortErr = new Error('Command aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const execOptions: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: options.timeoutMs,
      maxBuffer: MAX_CLI_BUFFER_BYTES,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.env ? { env: options.env } : {}),
    };

    const child = execFile(file, [...args], execOptions, (err, stdout, stderr) => {
      if (err) {
        if (options.signal?.aborted || isAbortError(err)) {
          reject(createAbortError(options.signal?.reason ?? err));
          return;
        }
        const stderrStr = typeof stderr === 'string' ? stderr : '';
        const e = err as Error & { readonly code?: string | number | null; readonly stderr?: string };
        const wrapped = new Error(
          stderrStr.trim()
            ? `${e.message}: ${stderrStr.trim()}`
            : e.message,
        ) as Error & { code?: string | number | null };
        if (e.code !== undefined) wrapped.code = e.code;
        reject(wrapped);
        return;
      }
      resolve({
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
      });
    });

    child.stdin?.end();
  });
};

interface HttpJsonResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly json?: unknown;
  readonly text: string;
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Readonly<Record<string, string>>,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
  request?: { readonly method?: string; readonly body?: string },
): Promise<HttpJsonResponse> {
  const fetchFn: UsageFetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const timeoutMs = deps.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = (): void => {
    controller.abort(signal?.reason);
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const res = await fetchFn(url, {
      method: request?.method ?? 'GET',
      headers,
      ...(request?.body !== undefined ? { body: request.body } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text.trim() ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, ok: res.ok, json, text };
  } catch (err) {
    if (timedOut) {
      throw new Error(`HTTP request timed out after ${timeoutMs}ms`);
    }
    if (signal?.aborted || isAbortError(err)) {
      throw createAbortError(signal?.reason ?? err);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }
}

function summarizeWindowsAndBalance(
  windows?: readonly UsageWindowMetric[],
  balance?: UsageBalanceMetric,
): string {
  const parts: string[] = [];
  if (balance) {
    if (balance.unlimited) {
      parts.push(
        balance.used !== undefined
          ? `Unlimited · used ${balance.used.toFixed(2)} ${balance.currency ?? 'USD'}`
          : 'Unlimited',
      );
    } else if (balance.remaining !== undefined && balance.total !== undefined && balance.total > 0) {
      parts.push(
        `${balance.remaining.toFixed(2)}/${balance.total.toFixed(2)} ${balance.currency ?? 'USD'} left`,
      );
    } else if (balance.remaining !== undefined) {
      parts.push(`${balance.remaining.toFixed(2)} ${balance.currency ?? 'USD'} left`);
    }
  }
  if (windows && windows.length > 0) {
    for (const w of windows.slice(0, 3)) {
      if (w.remainingPercent !== undefined) {
        parts.push(`${w.label} ${w.remainingPercent}% left`);
      } else if (w.usedPercent !== undefined) {
        parts.push(`${w.label} ${round1(100 - w.usedPercent)}% left`);
      } else if (w.usedValue !== undefined && w.limitValue !== undefined) {
        parts.push(`${w.label} ${w.usedValue}/${w.limitValue}`);
      }
    }
  }
  return parts.length > 0 ? parts.join(' · ') : 'Quota retrieved';
}

function extractHttpErrorSnippet(
  res: HttpJsonResponse,
  secretsToRedact?: readonly (string | undefined)[],
): string {
  const obj = asRecord(res.json);
  const errObj = asRecord(obj?.['error']);
  const msg =
    asNonEmptyString(errObj?.['message']) ??
    asNonEmptyString(obj?.['message']) ??
    asNonEmptyString(obj?.['msg']) ??
    asNonEmptyString(obj?.['detail']) ??
    asNonEmptyString(res.text);
  if (msg) {
    return sanitizeUsageError(`HTTP ${res.status}: ${msg}`, secretsToRedact);
  }
  return `HTTP ${res.status}`;
}

function formatSecondsWindowLabel(seconds: number | undefined, fallback: string): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return fallback;
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return fallback;
}

// ---- Shared payload parsers ----

function parseNewApiTokenUsagePayload(
  payload: unknown,
): { readonly balance: UsageBalanceMetric; readonly summary: string } | undefined {
  const root = asRecord(payload);
  if (!root) return undefined;
  const candidate = asRecord(root['data']) ?? root;
  const isTokenUsageObject = candidate['object'] === 'token_usage';
  const hasTotalGranted = typeof candidate['total_granted'] === 'number';
  const hasUnlimitedFlag = typeof candidate['unlimited_quota'] === 'boolean';

  if (!isTokenUsageObject && !hasTotalGranted && !hasUnlimitedFlag) {
    return undefined;
  }

  const unlimited = candidate['unlimited_quota'] === true;
  const rawGranted = parseFiniteNumber(candidate['total_granted']);
  const rawUsed = parseFiniteNumber(candidate['total_used']);
  const rawAvailable = parseFiniteNumber(candidate['total_available']);
  const rawExpires = parseFiniteNumber(candidate['expires_at']);

  const used = rawUsed !== undefined ? round4(rawUsed / NEW_API_QUOTA_PER_USD) : undefined;
  const total =
    !unlimited && rawGranted !== undefined
      ? round4(rawGranted / NEW_API_QUOTA_PER_USD)
      : undefined;
  const remaining =
    !unlimited
      ? rawAvailable !== undefined
        ? round4(rawAvailable / NEW_API_QUOTA_PER_USD)
        : total !== undefined && used !== undefined
          ? round4(Math.max(0, total - used))
          : undefined
      : undefined;
  const expiresAt =
    rawExpires !== undefined && rawExpires > 0
      ? timestampToIso(rawExpires, 's')
      : undefined;

  const balance: UsageBalanceMetric = {
    currency: 'USD',
    ...(unlimited ? { unlimited: true } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };

  return {
    balance,
    summary: summarizeWindowsAndBalance(undefined, balance),
  };
}

function parseKimiWindowEntry(
  raw: Record<string, unknown>,
  label: string,
  windowName?: string,
): UsageWindowMetric | undefined {
  const usedRatio = parseFiniteNumber(raw['used_ratio'] ?? raw['usedRatio']);
  const limit = parseFiniteNumber(raw['limit']);
  const used = parseFiniteNumber(raw['used']);
  const remaining = parseFiniteNumber(raw['remaining']);
  const resetAt = timestampToIso(
    raw['reset_at'] ?? raw['resetAt'] ?? raw['resetTime'] ?? raw['reset_time'],
    'auto',
  );

  let usedPercent: number | undefined;
  let remainingPercent: number | undefined;

  if (usedRatio !== undefined) {
    usedPercent = round1(clamp(usedRatio * 100, 0, 100));
    remainingPercent = round1(100 - usedPercent);
  } else if (limit !== undefined && limit > 0) {
    if (used !== undefined) {
      usedPercent = round1(clamp((used / limit) * 100, 0, 100));
      remainingPercent = round1(100 - usedPercent);
    } else if (remaining !== undefined) {
      remainingPercent = round1(clamp((remaining / limit) * 100, 0, 100));
      usedPercent = round1(100 - remainingPercent);
    }
  }

  if (usedPercent === undefined && limit === undefined && used === undefined && remaining === undefined) {
    return undefined;
  }

  const effectiveUsed =
    used !== undefined
      ? used
      : limit !== undefined && remaining !== undefined
        ? Math.max(0, limit - remaining)
        : undefined;
  const effectiveRemaining =
    remaining !== undefined
      ? remaining
      : limit !== undefined && used !== undefined
        ? Math.max(0, limit - used)
        : undefined;

  return {
    label,
    ...(windowName ? { window: windowName } : {}),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(effectiveUsed !== undefined ? { usedValue: effectiveUsed } : {}),
    ...(limit !== undefined && limit > 0 ? { limitValue: limit } : {}),
    ...(effectiveRemaining !== undefined ? { remainingValue: effectiveRemaining } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function formatKimiLimitWindowLabel(rawWindow: unknown, index: number): { label: string; window?: string } {
  const win = asRecord(rawWindow);
  if (!win) return { label: `limit-${index + 1}` };
  const duration = parseFiniteNumber(win['duration']);
  const unit = (asNonEmptyString(win['timeUnit'] ?? win['time_unit']) ?? '').toUpperCase();
  if (duration !== undefined && duration > 0) {
    if (unit.includes('MINUTE')) {
      if (duration % 60 === 0) {
        const h = `${duration / 60}h`;
        return { label: h, window: h };
      }
      return { label: `${duration}m`, window: `${duration}m` };
    }
    if (unit.includes('HOUR')) {
      const h = `${duration}h`;
      return { label: h, window: h };
    }
    if (unit.includes('DAY')) {
      const d = `${duration}d`;
      return { label: d, window: d };
    }
    if (unit.includes('WEEK')) {
      const w = duration === 1 ? '7d' : `${duration}w`;
      return { label: w, window: w };
    }
    if (unit.includes('MONTH')) {
      return { label: 'monthly', window: 'monthly' };
    }
  }
  return { label: `limit-${index + 1}` };
}

export function parseKimiCodingUsagePayload(payload: unknown): {
  readonly plan?: string;
  readonly windows: readonly UsageWindowMetric[];
  readonly balance?: UsageBalanceMetric;
  readonly summary: string;
} {
  const root = asRecord(payload);
  const windows: UsageWindowMetric[] = [];
  let plan: string | undefined;
  let balance: UsageBalanceMetric | undefined;

  if (root) {
    const userObj = asRecord(root['user']);
    const membership = asRecord(userObj?.['membership']);
    plan =
      asNonEmptyString(membership?.['level']) ??
      asNonEmptyString(root['plan']) ??
      asNonEmptyString(root['tier']);

    // Prefer structured `usages` object (`limit_5h`, `limit_month_total`, `limit_month_code`)
    const usagesObj = asRecord(root['usages']);
    if (usagesObj) {
      const orderedKeys: readonly [string, string, string][] = [
        ['limit_5h', '5h', '5h'],
        ['limit_month_total', 'monthly', 'monthly'],
        ['limit_month_code', 'monthly code', 'monthly'],
      ];
      for (const [key, label, winName] of orderedKeys) {
        const entry = asRecord(usagesObj[key]);
        if (!entry) continue;
        const metric = parseKimiWindowEntry(entry, label, winName);
        if (metric) windows.push(metric);
      }
    }

    // Fall back to `limits[]` and `usage` when `usages` yielded no windows
    if (windows.length === 0) {
      const limitsArr = Array.isArray(root['limits']) ? root['limits'] : [];
      for (let i = 0; i < limitsArr.length; i += 1) {
        const item = asRecord(limitsArr[i]);
        if (!item) continue;
        const detail = asRecord(item['detail']) ?? item;
        const { label, window: winName } = formatKimiLimitWindowLabel(item['window'], i);
        const metric = parseKimiWindowEntry(detail, label, winName);
        if (metric) windows.push(metric);
      }
      const usageObj = asRecord(root['usage']);
      if (usageObj) {
        const metric = parseKimiWindowEntry(usageObj, 'overall', 'overall');
        if (metric) windows.push(metric);
      }
    }

    // Parse booster wallet balance
    const booster = asRecord(root['booster_wallet'] ?? root['boosterWallet']);
    const combinedLeft = asRecord(booster?.['combinedMoneyLeft'] ?? booster?.['combined_money_left']);
    const cents = parseFiniteNumber(combinedLeft?.['priceInCents'] ?? combinedLeft?.['price_in_cents']);
    if (cents !== undefined) {
      const currency =
        asNonEmptyString(combinedLeft?.['currency'] ?? combinedLeft?.['currencyCode']) ?? 'USD';
      balance = {
        currency,
        remaining: round4(cents / 100),
      };
    }
  }

  return {
    ...(plan ? { plan } : {}),
    windows,
    ...(balance ? { balance } : {}),
    summary: summarizeWindowsAndBalance(windows, balance),
  };
}

// ---- ACP Agent detection & adapters ----

function getCommandBasename(command: string): string {
  return path.basename(command.trim()).toLowerCase().replace(/\.(exe|cmd|bat|sh)$/u, '');
}

export function detectAcpUsageAdapter(entry: AcpAgentEntry): AcpAdapterMatch {
  const id = entry.id.trim().toLowerCase();
  const cmdBase = getCommandBasename(entry.command);
  const argsText = entry.args.join(' ').toLowerCase();

  if (id === 'antigravity' || id === 'agy' || cmdBase === 'agy' || cmdBase === 'antigravity') {
    return { supported: true, adapter: 'antigravity' };
  }
  if (id === 'codex' || cmdBase === 'codex' || cmdBase.includes('codex') || argsText.includes('codex')) {
    return { supported: true, adapter: 'codex' };
  }
  if (
    id === 'claude-code' ||
    id === 'claude' ||
    cmdBase === 'claude' ||
    cmdBase.includes('claude') ||
    argsText.includes('claude')
  ) {
    return { supported: true, adapter: 'claude-code' };
  }
  if (id === 'kimi' || id === 'kimi-code' || cmdBase === 'kimi' || cmdBase === 'kimi-cli') {
    return { supported: true, adapter: 'kimi' };
  }
  if (id === 'opencode' || cmdBase === 'opencode') {
    return { supported: true, adapter: 'opencode' };
  }
  if (
    id === 'cursor-agent' ||
    id === 'grok' ||
    cmdBase === 'cursor-agent' ||
    cmdBase === 'grok'
  ) {
    return { supported: true, adapter: id === 'grok' || cmdBase === 'grok' ? 'grok' : 'cursor-agent' };
  }

  return { supported: false, adapter: 'unsupported' };
}

async function queryAntigravityAcp(
  entry: AcpAgentEntry,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const execFn = deps.execFileFn ?? defaultUsageExecFile;
  const timeoutMs = deps.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;

  try {
    const { stdout } = await execFn(entry.command, ['usage', '--json'], {
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const parsed = JSON.parse(stdout) as unknown;
    const root = asRecord(parsed);
    const cmdObj = asRecord(root?.['command']);
    const dataObj = asRecord(cmdObj?.['data']) ?? asRecord(root?.['data']) ?? root;

    const plan =
      asNonEmptyString(dataObj?.['plan']) ??
      asNonEmptyString(dataObj?.['tier']) ??
      asNonEmptyString(dataObj?.['plan_name']);

    const groupsRaw = Array.isArray(dataObj?.['groups']) ? dataObj['groups'] : [];
    const windows: UsageWindowMetric[] = [];

    for (let gi = 0; gi < groupsRaw.length; gi += 1) {
      const group = asRecord(groupsRaw[gi]);
      if (!group) continue;
      const groupLabel =
        asNonEmptyString(group['label']) ??
        asNonEmptyString(group['name']) ??
        asNonEmptyString(group['display_name']) ??
        asNonEmptyString(group['id']);
      const buckets = Array.isArray(group['buckets']) ? group['buckets'] : [];
      for (let bi = 0; bi < buckets.length; bi += 1) {
        const bucket = asRecord(buckets[bi]);
        if (!bucket) continue;
        const frac = parseFiniteNumber(bucket['remaining_fraction'] ?? bucket['remainingFraction']);
        if (frac === undefined) continue;
        const remainingPercent = round1(clamp(frac * 100, 0, 100));
        const usedPercent = round1(100 - remainingPercent);
        const resetAt = timestampToIso(
          bucket['reset_time'] ?? bucket['resetTime'] ?? bucket['resets_at'],
          'auto',
        );
        const bucketModels = Array.isArray(bucket['models'])
          ? bucket['models'].filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          : [];
        const bucketLabel =
          asNonEmptyString(bucket['label']) ??
          asNonEmptyString(bucket['name']) ??
          asNonEmptyString(bucket['model']) ??
          asNonEmptyString(bucket['model_id']) ??
          asNonEmptyString(bucket['id']) ??
          (bucketModels.length > 0 ? bucketModels.join(', ') : undefined);

        let label: string;
        if (groupLabel && bucketLabel && groupLabel.toLowerCase() !== bucketLabel.toLowerCase()) {
          label = buckets.length === 1 ? groupLabel : `${groupLabel} (${bucketLabel})`;
        } else {
          label = bucketLabel ?? groupLabel ?? `group-${gi + 1}`;
        }

        windows.push({
          label,
          usedPercent,
          remainingPercent,
          ...(resetAt !== undefined ? { resetAt } : {}),
        });
      }
    }

    return {
      adapter: 'antigravity',
      status: 'ok',
      ...(plan ? { plan } : {}),
      summary: summarizeWindowsAndBalance(windows),
      windows,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err);
    const isAuth = /unauthenticated|not logged in|login|auth|token expired/iu.test(msg);
    return {
      adapter: 'antigravity',
      status: isAuth ? 'auth_error' : 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryCodexAcp(
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const homeDir = deps.homeDir ?? os.homedir();
  const authPath = path.join(homeDir, '.codex', 'auth.json');
  const file = readJsonFileSafe(authPath);

  if (!file.exists) {
    return {
      adapter: 'codex',
      status: 'unsupported',
      summary: 'Codex OAuth credentials not found (~/.codex/auth.json)',
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
  if (file.error) {
    return {
      adapter: 'codex',
      status: 'auth_error',
      summary: `Failed to read ~/.codex/auth.json: ${file.error}`,
      error: file.error,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }

  const root = asRecord(file.data);
  const tokens = asRecord(root?.['tokens']);
  const accessToken = asNonEmptyString(tokens?.['access_token']);
  const accountId = asNonEmptyString(tokens?.['account_id']);

  if (!accessToken) {
    return {
      adapter: 'codex',
      status: 'unsupported',
      summary: 'No ChatGPT OAuth token in ~/.codex/auth.json',
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }

  const secretsToRedact = [accessToken];
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
    };
    const res = await fetchJsonWithTimeout(
      'https://chatgpt.com/backend-api/wham/usage',
      headers,
      deps,
      signal,
    );

    if (res.status === 401 || res.status === 403) {
      const msg = 'Codex OAuth token expired or unauthorized — re-login codex';
      return {
        adapter: 'codex',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'codex',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const body = asRecord(res.json);
    const plan = asNonEmptyString(body?.['plan_type']);
    const rateLimit = asRecord(body?.['rate_limit']);
    const windows: UsageWindowMetric[] = [];

    const parseCodexWindow = (rawWin: unknown, fallbackLabel: string): void => {
      const w = asRecord(rawWin);
      if (!w) return;
      const usedPctRaw = parseFiniteNumber(w['used_percent']);
      if (usedPctRaw === undefined) return;
      const usedPercent = round1(clamp(usedPctRaw, 0, 100));
      const remainingPercent = round1(100 - usedPercent);
      const limitSeconds = parseFiniteNumber(w['limit_window_seconds']);
      const label = formatSecondsWindowLabel(limitSeconds, fallbackLabel);
      let resetAt = timestampToIso(w['reset_at'], 's');
      if (!resetAt) {
        const resetAfter = parseFiniteNumber(w['reset_after_seconds']);
        if (resetAfter !== undefined && resetAfter > 0) {
          resetAt = new Date(nowFn() + resetAfter * 1000).toISOString();
        }
      }
      windows.push({
        label,
        window: label,
        usedPercent,
        remainingPercent,
        ...(resetAt !== undefined ? { resetAt } : {}),
      });
    };

    parseCodexWindow(rateLimit?.['primary_window'], '5h');
    parseCodexWindow(rateLimit?.['secondary_window'], '7d');

    let balance: UsageBalanceMetric | undefined;
    const credits = asRecord(body?.['credits']);
    if (credits) {
      const unlimited = credits['unlimited'] === true;
      const balNum = parseFiniteNumber(credits['balance']);
      const hasCredits = credits['has_credits'] === true;
      if (unlimited || (balNum !== undefined && (hasCredits || balNum > 0))) {
        balance = {
          currency: 'USD',
          ...(unlimited ? { unlimited: true } : {}),
          ...(balNum !== undefined ? { remaining: balNum } : {}),
        };
      }
    }

    return {
      adapter: 'codex',
      status: 'ok',
      ...(plan ? { plan } : {}),
      summary: summarizeWindowsAndBalance(windows, balance),
      windows,
      ...(balance ? { balance } : {}),
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'codex',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryClaudeCodeAcp(
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const homeDir = deps.homeDir ?? os.homedir();

  // (a) Check Claude OAuth credentials (~/.claude/.credentials.json)
  const credPath = path.join(homeDir, '.claude', '.credentials.json');
  const credFile = readJsonFileSafe(credPath);
  const credRoot = asRecord(credFile.data);
  const oauth = asRecord(credRoot?.['claudeAiOauth']);
  const oauthToken = asNonEmptyString(oauth?.['accessToken']);

  if (oauthToken) {
    const secretsToRedact = [oauthToken];
    try {
      const res = await fetchJsonWithTimeout(
        'https://api.anthropic.com/api/oauth/usage',
        {
          Authorization: `Bearer ${oauthToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          Accept: 'application/json',
        },
        deps,
        signal,
      );

      if (res.status === 401 || res.status === 403) {
        const msg = 'Claude OAuth token expired or unauthorized — re-login claude';
        return {
          adapter: 'claude-code',
          status: 'auth_error',
          summary: msg,
          error: msg,
          latencyMs: Math.max(0, nowFn() - startedAt),
        };
      }
      if (!res.ok || !res.json) {
        const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
        return {
          adapter: 'claude-code',
          status: 'error',
          summary: errMsg,
          error: errMsg,
          latencyMs: Math.max(0, nowFn() - startedAt),
        };
      }

      const body = asRecord(res.json);
      const windows: UsageWindowMetric[] = [];
      const parseClaudeWin = (key: string, label: string, windowName: string): void => {
        const w = asRecord(body?.[key]);
        if (!w) return;
        const util = parseFiniteNumber(w['utilization']);
        if (util === undefined) return;
        const usedPercent = round1(clamp(util, 0, 100));
        const remainingPercent = round1(100 - usedPercent);
        const resetAt = timestampToIso(w['resets_at'], 'auto');
        windows.push({
          label,
          window: windowName,
          usedPercent,
          remainingPercent,
          ...(resetAt !== undefined ? { resetAt } : {}),
        });
      };

      parseClaudeWin('five_hour', '5h', '5h');
      parseClaudeWin('seven_day', '7d', '7d');
      parseClaudeWin('seven_day_sonnet', '7d sonnet', '7d');
      parseClaudeWin('seven_day_opus', '7d opus', '7d');

      const plan = asNonEmptyString(oauth?.['subscriptionType']);

      return {
        adapter: 'claude-code',
        status: 'ok',
        ...(plan ? { plan } : {}),
        summary: summarizeWindowsAndBalance(windows),
        windows,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      const msg = formatErrorMessage(err, secretsToRedact);
      return {
        adapter: 'claude-code',
        status: 'error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
  }

  // (b) Fallback: check ~/.claude/settings.json for ANTHROPIC_BASE_URL + token -> probe <origin>/api/usage/token
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  const settingsFile = readJsonFileSafe(settingsPath);
  const settingsRoot = asRecord(settingsFile.data);
  const envObj = asRecord(settingsRoot?.['env']);
  const baseUrlRaw = asNonEmptyString(envObj?.['ANTHROPIC_BASE_URL']);
  const gatewayToken =
    asNonEmptyString(envObj?.['ANTHROPIC_AUTH_TOKEN']) ??
    asNonEmptyString(envObj?.['ANTHROPIC_API_KEY']);

  if (baseUrlRaw && gatewayToken) {
    let origin: string;
    try {
      const parsedUrl = new URL(baseUrlRaw);
      origin = parsedUrl.origin;
      if (FAST_PATH_UNSUPPORTED_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
        return {
          adapter: 'claude-code',
          status: 'unsupported',
          summary: 'Anthropic API key mode does not expose a public quota endpoint',
          latencyMs: Math.max(0, nowFn() - startedAt),
        };
      }
    } catch {
      return {
        adapter: 'claude-code',
        status: 'unsupported',
        summary: 'Invalid ANTHROPIC_BASE_URL in ~/.claude/settings.json',
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const secretsToRedact = [gatewayToken];
    try {
      const res = await fetchJsonWithTimeout(
        `${origin}/api/usage/token`,
        {
          Authorization: `Bearer ${gatewayToken}`,
          Accept: 'application/json',
        },
        deps,
        signal,
      );
      if (res.status === 401 || res.status === 403) {
        const msg = extractHttpErrorSnippet(res, secretsToRedact);
        return {
          adapter: 'claude-code',
          status: 'auth_error',
          summary: msg,
          error: msg,
          latencyMs: Math.max(0, nowFn() - startedAt),
        };
      }
      if (res.ok && res.json) {
        const parsed = parseNewApiTokenUsagePayload(res.json);
        if (parsed) {
          return {
            adapter: 'claude-code',
            status: 'ok',
            summary: parsed.summary,
            balance: parsed.balance,
            latencyMs: Math.max(0, nowFn() - startedAt),
          };
        }
      }
      return {
        adapter: 'claude-code',
        status: 'unsupported',
        summary: 'Configured gateway in ~/.claude/settings.json does not expose /api/usage/token',
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      const msg = formatErrorMessage(err, secretsToRedact);
      return {
        adapter: 'claude-code',
        status: 'error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
  }

  // (c) Neither OAuth nor gateway credentials found
  return {
    adapter: 'claude-code',
    status: 'unsupported',
    summary: 'No Claude OAuth credentials (~/.claude/.credentials.json) or gateway config (~/.claude/settings.json) found',
    latencyMs: Math.max(0, nowFn() - startedAt),
  };
}

const KIMI_CODE_DEFAULT_OAUTH_HOST = 'https://auth.kimi.com';
const KIMI_CODE_OAUTH_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';
const KIMI_LOCK_STALE_MS = 5_000;

type KimiRefreshOutcome =
  | { readonly ok: true; readonly accessToken: string }
  | { readonly ok: false; readonly authError: boolean; readonly message: string };

function kimiOAuthHost(): string {
  const override =
    process.env['KIMI_CODE_OAUTH_HOST']?.trim() || process.env['KIMI_OAUTH_HOST']?.trim();
  return (override || KIMI_CODE_DEFAULT_OAUTH_HOST).replace(/\/+$/u, '');
}

async function acquireKimiOAuthLock(
  lockTarget: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<() => Promise<void>> {
  const lockDir = `${lockTarget}.lock`;
  fs.mkdirSync(path.dirname(lockTarget), { recursive: true });
  try {
    const fd = fs.openSync(lockTarget, 'a');
    fs.closeSync(fd);
  } catch {
    // Touching the lock target mirrors kimi's proper-lockfile setup; lock ownership is the directory.
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    try {
      fs.mkdirSync(lockDir);
      let lastMtime = fs.statSync(lockDir).mtime;
      let released = false;
      const timer = setInterval(() => {
        if (released) return;
        try {
          const stat = fs.statSync(lockDir);
          if (stat.mtime.getTime() === lastMtime.getTime()) {
            const next = new Date();
            fs.utimesSync(lockDir, next, next);
            lastMtime = next;
          } else {
            lastMtime = stat.mtime;
          }
        } catch {
          // Lock dir disappeared or mtime mismatch; release cleanup is best-effort.
        }
      }, 2_000);
      timer.unref?.();
      return async () => {
        released = true;
        clearInterval(timer);
        try {
          fs.rmdirSync(lockDir);
        } catch {
          // Already removed or stolen after staleness.
        }
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
    }

    try {
      const stat = fs.statSync(lockDir);
      if (stat.mtime.getTime() < Date.now() - KIMI_LOCK_STALE_MS) {
        fs.rmdirSync(lockDir);
        continue;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
    }

    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for Kimi OAuth refresh lock');
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function writeKimiCredentialFile(credentialPath: string, wire: Record<string, unknown>): void {
  const dir = path.dirname(credentialPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${credentialPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const data = Buffer.from(`${JSON.stringify(wire, null, 2)}\n`, 'utf8');
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    let written = 0;
    while (written < data.length) {
      written += fs.writeSync(fd, data, written, data.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, credentialPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort cleanup.
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

async function refreshKimiOAuthToken(
  credentialPath: string,
  deps: UsageAdapterDeps,
  options?: { readonly signal?: AbortSignal; readonly rejectedAccessToken?: string },
): Promise<KimiRefreshOutcome> {
  const nowFn = deps.now ?? (() => Date.now());
  const signal = options?.signal;
  const kimiHomeDir = path.dirname(path.dirname(credentialPath));
  const lockTarget = path.join(kimiHomeDir, 'oauth', 'kimi-code');
  const lockTimeoutMs = (deps.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS) + 5_000;

  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireKimiOAuthLock(lockTarget, lockTimeoutMs, signal);

    const file = readJsonFileSafe(credentialPath);
    if (file.error) {
      return { ok: false, authError: false, message: `Failed to read Kimi credentials: ${file.error}` };
    }
    const root = asRecord(file.data);
    const currentAccess =
      asNonEmptyString(root?.['access_token']) ?? asNonEmptyString(root?.['accessToken']);
    const refreshToken = asNonEmptyString(root?.['refresh_token']);

    const currentExpMs = timestampToEpochMs(root?.['expires_at'] ?? root?.['expiresAt']);
    if (currentAccess && currentExpMs !== undefined && currentExpMs > nowFn() + 30_000) {
      const changedByPeer =
        options?.rejectedAccessToken === undefined ||
        currentAccess !== options.rejectedAccessToken;
      if (changedByPeer) {
        return { ok: true, accessToken: currentAccess };
      }
    }

    if (!refreshToken) {
      return {
        ok: false,
        authError: true,
        message: 'OAuth token expired — re-login kimi',
      };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    try {
      const deviceId = fs.readFileSync(path.join(kimiHomeDir, 'device_id'), 'utf8').trim();
      if (deviceId) headers['X-Msh-Device-Id'] = deviceId;
    } catch {
      // device_id is optional for the token endpoint.
    }

    const body = new URLSearchParams({
      client_id: KIMI_CODE_OAUTH_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }).toString();

    let res: HttpJsonResponse;
    try {
      res = await fetchJsonWithTimeout(
        `${kimiOAuthHost()}/api/oauth/token`,
        headers,
        deps,
        signal,
        { method: 'POST', body },
      );
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      return {
        ok: false,
        authError: false,
        message: `Kimi token refresh failed: ${formatErrorMessage(err, [refreshToken])}`,
      };
    }

    const json = asRecord(res.json);
    const errorCode = typeof json?.['error'] === 'string' ? json['error'] : '';
    if (
      res.status === 401 ||
      res.status === 403 ||
      errorCode === 'invalid_grant'
    ) {
      return {
        ok: false,
        authError: true,
        message: 'Kimi OAuth refresh rejected — re-login kimi',
      };
    }
    if (!res.ok || !json) {
      return {
        ok: false,
        authError: false,
        message: `Kimi token refresh failed: ${extractHttpErrorSnippet(res, [refreshToken])}`,
      };
    }

    const newAccessToken = asNonEmptyString(json['access_token']);
    const expiresIn = parseFiniteNumber(json['expires_in']);
    if (!newAccessToken || expiresIn === undefined || expiresIn <= 0) {
      return {
        ok: false,
        authError: false,
        message: 'Kimi token refresh response missing access_token or expires_in',
      };
    }

    const newRefreshToken = asNonEmptyString(json['refresh_token']) ?? refreshToken;
    const normalizedExpiresIn = Math.floor(expiresIn);
    const wire = {
      access_token: newAccessToken,
      refresh_token: newRefreshToken,
      expires_at: Math.floor(nowFn() / 1000) + normalizedExpiresIn,
      scope: asNonEmptyString(json['scope']) ?? asNonEmptyString(root?.['scope']) ?? '',
      token_type: asNonEmptyString(json['token_type']) ?? asNonEmptyString(root?.['token_type']) ?? 'Bearer',
      expires_in: normalizedExpiresIn,
    };
    writeKimiCredentialFile(credentialPath, wire);
    return { ok: true, accessToken: newAccessToken };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      return { ok: false, authError: false, message: formatErrorMessage(err) };
    }
    return { ok: false, authError: false, message: formatErrorMessage(err) };
  } finally {
    if (release) await release();
  }
}

async function queryKimiAcp(
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const homeDir = deps.homeDir ?? os.homedir();

  const primaryPath = path.join(homeDir, '.kimi-code', 'credentials', 'kimi-code.json');
  const fallbackPath = path.join(homeDir, '.kimi', 'credentials', 'kimi-code.json');

  let credentialPath = primaryPath;
  let file = readJsonFileSafe(primaryPath);
  if (!file.exists) {
    credentialPath = fallbackPath;
    file = readJsonFileSafe(fallbackPath);
  }
  if (!file.exists) {
    return {
      adapter: 'kimi',
      status: 'unsupported',
      summary: 'Kimi OAuth credentials not found (~/.kimi-code/credentials/kimi-code.json)',
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
  if (file.error) {
    return {
      adapter: 'kimi',
      status: 'auth_error',
      summary: `Failed to read Kimi credentials: ${file.error}`,
      error: file.error,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }

  const root = asRecord(file.data);
  let accessToken =
    asNonEmptyString(root?.['access_token']) ?? asNonEmptyString(root?.['accessToken']);
  if (!accessToken) {
    const msg = 'OAuth token missing — re-login kimi';
    return {
      adapter: 'kimi',
      status: 'auth_error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }

  const secretsToRedact = [accessToken];
  const expiresAtMs = timestampToEpochMs(root?.['expires_at'] ?? root?.['expiresAt']);
  if (expiresAtMs !== undefined && expiresAtMs <= nowFn()) {
    const refreshed = await refreshKimiOAuthToken(credentialPath, deps, { ...(signal ? { signal } : {}) });
    if (signal?.aborted) throw createAbortError(signal.reason);
    if (!refreshed.ok) {
      return {
        adapter: 'kimi',
        status: refreshed.authError ? 'auth_error' : 'error',
        summary: refreshed.message,
        error: refreshed.message,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    accessToken = refreshed.accessToken;
    secretsToRedact.push(accessToken);
  }

  const fetchUsage = (token: string): Promise<HttpJsonResponse> =>
    fetchJsonWithTimeout(
      'https://api.kimi.com/coding/v1/usages',
      {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );

  try {
    let res = await fetchUsage(accessToken);

    if (res.status === 401) {
      const refreshed = await refreshKimiOAuthToken(credentialPath, deps, {
        ...(signal ? { signal } : {}),
        rejectedAccessToken: accessToken,
      });
      if (signal?.aborted) throw createAbortError(signal.reason);
      if (!refreshed.ok) {
        return {
          adapter: 'kimi',
          status: refreshed.authError ? 'auth_error' : 'error',
          summary: refreshed.message,
          error: refreshed.message,
          latencyMs: Math.max(0, nowFn() - startedAt),
        };
      }
      if (refreshed.accessToken !== accessToken) {
        accessToken = refreshed.accessToken;
        secretsToRedact.push(accessToken);
      }
      res = await fetchUsage(accessToken);
      if (res.status === 401) {
        const msg = 'OAuth token expired — re-login kimi';
        return {
          adapter: 'kimi',
          status: 'auth_error',
          summary: msg,
          error: msg,
          latencyMs: Math.max(0, nowFn() - startedAt),
        };
      }
    }
    if (res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'kimi',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'kimi',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const parsed = parseKimiCodingUsagePayload(res.json);
    return {
      adapter: 'kimi',
      status: 'ok',
      ...(parsed.plan ? { plan: parsed.plan } : {}),
      summary: parsed.summary,
      windows: parsed.windows,
      ...(parsed.balance ? { balance: parsed.balance } : {}),
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'kimi',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryOpenCodeAcp(
  entry: AcpAgentEntry,
  deps: UsageAdapterDeps,
  options?: { readonly days?: number; readonly includeAllDays?: boolean; readonly signal?: AbortSignal },
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const execFn = deps.execFileFn ?? defaultUsageExecFile;
  const timeoutMs = deps.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;

  const days = options?.includeAllDays ? undefined : (options?.days ?? 7);
  const args =
    days === undefined
      ? ['stats', '--json', '--all']
      : ['stats', '--json', '--days', String(days)];

  try {
    const { stdout } = await execFn(entry.command, args, {
      timeoutMs,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const parsed = JSON.parse(stdout) as unknown;
    const root = asRecord(parsed);
    const tokensObj = asRecord(root?.['tokens']);
    const cacheObj = asRecord(tokensObj?.['cache']);

    const sessions = parseFiniteNumber(root?.['sessions']);
    const prompts = parseFiniteNumber(root?.['prompts']);
    const steps = parseFiniteNumber(root?.['steps']);
    const activeDays = parseFiniteNumber(root?.['activeDays'] ?? root?.['active_days']);
    const cost = parseFiniteNumber(root?.['cost']);

    const inputTokens = parseFiniteNumber(tokensObj?.['input']);
    const outputTokens = parseFiniteNumber(tokensObj?.['output']);
    const reasoningTokens = parseFiniteNumber(tokensObj?.['reasoning']);
    const cacheReadTokens = parseFiniteNumber(cacheObj?.['read']);
    const cacheWriteTokens = parseFiniteNumber(cacheObj?.['write']);
    const explicitTotal = parseFiniteNumber(tokensObj?.['total']);
    const computedTotal =
      explicitTotal ??
      (inputTokens !== undefined ||
      outputTokens !== undefined ||
      reasoningTokens !== undefined ||
      cacheReadTokens !== undefined ||
      cacheWriteTokens !== undefined
        ? (inputTokens ?? 0) +
          (outputTokens ?? 0) +
          (reasoningTokens ?? 0) +
          (cacheReadTokens ?? 0) +
          (cacheWriteTokens ?? 0)
        : undefined);

    const localStats: UsageLocalStatsMetric = {
      ...(days !== undefined ? { days } : {}),
      ...(sessions !== undefined ? { sessions } : {}),
      ...(prompts !== undefined ? { prompts } : {}),
      ...(steps !== undefined ? { steps } : {}),
      ...(activeDays !== undefined ? { activeDays } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(computedTotal !== undefined ? { totalTokens: computedTotal } : {}),
      ...(cost !== undefined ? { cost, currency: 'USD' } : {}),
    };

    const windowLabel = days !== undefined ? `${days}d` : 'all';
    const summaryParts: string[] = [];
    if (sessions !== undefined) summaryParts.push(`${sessions} sessions`);
    if (prompts !== undefined) summaryParts.push(`${prompts} prompts`);
    if (cost !== undefined) summaryParts.push(`$${cost.toFixed(2)}`);

    return {
      adapter: 'opencode',
      status: 'local_only',
      summary:
        summaryParts.length > 0
          ? `local (${windowLabel}): ${summaryParts.join(' · ')}`
          : `local (${windowLabel}) stats`,
      localStats,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (options?.signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err);
    return {
      adapter: 'opencode',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryCursorOrGrokAcp(
  entry: AcpAgentEntry,
  adapterName: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const execFn = deps.execFileFn ?? defaultUsageExecFile;
  const timeoutMs = deps.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;

  try {
    const { stdout } = await execFn(entry.command, ['usage', '--json'], {
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const trimmed = stdout.trim();
    if (!trimmed) {
      return {
        adapter: adapterName,
        status: 'unsupported',
        summary: `CLI '${entry.command} usage --json' returned empty output`,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return {
        adapter: adapterName,
        status: 'unsupported',
        summary: `CLI '${entry.command} usage --json' did not return JSON`,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const root = asRecord(parsed);
    if (!root) {
      return {
        adapter: adapterName,
        status: 'unsupported',
        summary: `Unexpected usage payload from '${entry.command}'`,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const rawStatus = (asNonEmptyString(root['status']) ?? '').toLowerCase();
    if (
      rawStatus === 'unauthenticated' ||
      rawStatus === 'unauthorized' ||
      rawStatus === 'auth_error'
    ) {
      const msg = `${adapterName} is not authenticated`;
      return {
        adapter: adapterName,
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const plan = asNonEmptyString(root['plan']);
    const period = asNonEmptyString(root['period']) ?? 'usage';
    const usedPctRaw = parseFiniteNumber(root['usedPercent'] ?? root['used_percent']);
    const resetsAt = timestampToIso(root['resetsAt'] ?? root['resets_at'], 'auto');

    const windows: UsageWindowMetric[] = [];
    if (usedPctRaw !== undefined) {
      const usedPercent = round1(clamp(usedPctRaw, 0, 100));
      const remainingPercent = round1(100 - usedPercent);
      windows.push({
        label: period,
        window: period,
        usedPercent,
        remainingPercent,
        ...(resetsAt !== undefined ? { resetAt: resetsAt } : {}),
      });
    }

    let balance: UsageBalanceMetric | undefined;
    const payg = asRecord(root['payAsYouGo'] ?? root['pay_as_you_go']);
    if (payg) {
      const used = parseFiniteNumber(payg['used'] ?? payg['spent']);
      const limit = parseFiniteNumber(payg['limit']);
      const remaining =
        parseFiniteNumber(payg['remaining']) ??
        (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
      const currency = asNonEmptyString(payg['currency']) ?? 'USD';
      if (used !== undefined || limit !== undefined || remaining !== undefined) {
        balance = {
          currency,
          ...(limit !== undefined ? { total: limit } : {}),
          ...(used !== undefined ? { used } : {}),
          ...(remaining !== undefined ? { remaining } : {}),
        };
      }
    }

    if (windows.length === 0 && !balance && !plan && !rawStatus) {
      return {
        adapter: adapterName,
        status: 'unsupported',
        summary: `CLI '${entry.command} usage --json' returned no recognizable quota fields`,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    return {
      adapter: adapterName,
      status: 'ok',
      ...(plan ? { plan } : {}),
      summary: summarizeWindowsAndBalance(windows, balance),
      ...(windows.length > 0 ? { windows } : {}),
      ...(balance ? { balance } : {}),
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    // Non-zero exit / unsupported subcommand / ENOENT degrades cleanly to unsupported
    return {
      adapter: adapterName,
      status: 'unsupported',
      summary: `CLI '${entry.command}' does not support 'usage --json'`,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

export async function queryAcpAgentUsage(
  entry: AcpAgentEntry,
  deps: UsageAdapterDeps = {},
  options?: { readonly days?: number; readonly includeAllDays?: boolean; readonly signal?: AbortSignal },
): Promise<UsageAdapterResult> {
  const match = detectAcpUsageAdapter(entry);
  if (!match.supported) {
    return {
      adapter: 'unsupported',
      status: 'unsupported',
      summary: `No usage adapter available for ACP agent '${entry.id}'`,
      latencyMs: 0,
    };
  }

  switch (match.adapter) {
    case 'antigravity':
      return queryAntigravityAcp(entry, deps, options?.signal);
    case 'codex':
      return queryCodexAcp(deps, options?.signal);
    case 'claude-code':
      return queryClaudeCodeAcp(deps, options?.signal);
    case 'kimi':
      return queryKimiAcp(deps, options?.signal);
    case 'opencode':
      return queryOpenCodeAcp(entry, deps, options);
    case 'cursor-agent':
    case 'grok':
      return queryCursorOrGrokAcp(entry, match.adapter, deps, options?.signal);
    default:
      return {
        adapter: 'unsupported',
        status: 'unsupported',
        summary: `No usage adapter available for ACP agent '${entry.id}'`,
        latencyMs: 0,
      };
  }
}

// ---- Provider detection & adapters ----

function isVolcesArkHost(host: string): boolean {
  return host === 'ark.cn-beijing.volces.com' || (host.startsWith('ark.') && host.endsWith('.volces.com'));
}

export function detectProviderUsageAdapter(provider: ProviderConfig): ProviderAdapterMatch {
  let parsed: URL;
  try {
    parsed = new URL(provider.baseUrl);
  } catch {
    return { supported: false, adapter: 'unsupported' };
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const origin = parsed.origin;
  const baseUrl = provider.baseUrl.replace(/\/+$/u, '');

  if (FAST_PATH_UNSUPPORTED_HOSTS.has(host) || isVolcesArkHost(host)) {
    return { supported: false, adapter: 'unsupported', host, origin, baseUrl };
  }

  if (host === 'api.kimi.com') {
    return { supported: true, adapter: 'kimi-coding', host, origin, baseUrl };
  }

  if (host === 'api.moonshot.cn' || host === 'api.moonshot.ai') {
    return { supported: true, adapter: 'moonshot', host, origin, baseUrl };
  }

  if (host === 'api.minimaxi.com' || host === 'api.minimax.io' || host === 'www.minimaxi.com') {
    return { supported: true, adapter: 'minimax-coding', host, origin, baseUrl };
  }

  if (host === 'open.bigmodel.cn' || host === 'api.z.ai') {
    return { supported: true, adapter: 'zhipu', host, origin, baseUrl };
  }

  if (host === 'api.deepseek.com') {
    return { supported: true, adapter: 'deepseek', host, origin, baseUrl };
  }

  if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
    return { supported: true, adapter: 'openrouter', host, origin, baseUrl };
  }

  if ((host === 'opencode.ai' || host.endsWith('.opencode.ai')) && pathname.includes('/inference')) {
    return { supported: true, adapter: 'opencode-inference', host, origin, baseUrl };
  }

  if (provider.kind === 'openai-compatible' || provider.kind === 'anthropic') {
    return { supported: true, adapter: 'new-api', host, origin, baseUrl };
  }

  return { supported: false, adapter: 'unsupported', host, origin, baseUrl };
}

async function queryKimiProvider(
  origin: string,
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      `${origin}/coding/v1/usages`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );
    if (res.status === 401 || res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'kimi-coding',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'kimi-coding',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    const parsed = parseKimiCodingUsagePayload(res.json);
    return {
      adapter: 'kimi-coding',
      status: 'ok',
      ...(parsed.plan ? { plan: parsed.plan } : {}),
      summary: parsed.summary,
      windows: parsed.windows,
      ...(parsed.balance ? { balance: parsed.balance } : {}),
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'kimi-coding',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryMoonshotProvider(
  origin: string,
  host: string,
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      `${origin}/v1/users/me/balance`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );
    if (res.status === 401 || res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'moonshot',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'moonshot',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    const root = asRecord(res.json);
    const data = asRecord(root?.['data']) ?? root;
    const available = parseFiniteNumber(data?.['available_balance']);
    const cash = parseFiniteNumber(data?.['cash_balance']);
    const voucher = parseFiniteNumber(data?.['voucher_balance']);
    const currency =
      asNonEmptyString(data?.['currency']) ?? (host.endsWith('.cn') ? 'CNY' : 'USD');

    const balance: UsageBalanceMetric = {
      currency,
      ...(available !== undefined ? { remaining: available } : {}),
      ...(cash !== undefined ? { toppedUp: cash } : {}),
      ...(voucher !== undefined ? { granted: voucher } : {}),
    };

    return {
      adapter: 'moonshot',
      status: 'ok',
      summary: summarizeWindowsAndBalance(undefined, balance),
      balance,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'moonshot',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

function scoreMinimaxModelOrder(modelName: string): number {
  const lower = modelName.toLowerCase();
  if (lower === 'general' || lower === 'text' || lower === 'coding') return 0;
  if (lower.includes('video') || lower.includes('hailuo') || lower.includes('music') || lower.includes('speech')) {
    return 2;
  }
  return 1;
}

async function queryMinimaxProvider(
  origin: string,
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      `${origin}/v1/api/openplatform/coding_plan/remains`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );
    if (res.status === 401 || res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'minimax-coding',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'minimax-coding',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const root = asRecord(res.json);
    const baseResp = asRecord(root?.['base_resp']);
    const statusCode = parseFiniteNumber(baseResp?.['status_code']);
    if (statusCode !== undefined && statusCode !== 0) {
      const statusMsg = sanitizeUsageError(
        asNonEmptyString(baseResp?.['status_msg']) ?? `MiniMax error code ${statusCode}`,
        secretsToRedact,
      );
      const isAuth =
        statusCode === 1004 ||
        statusCode === 2049 ||
        /auth|token|key|invalid|unauthorized/iu.test(statusMsg);
      return {
        adapter: 'minimax-coding',
        status: isAuth ? 'auth_error' : 'error',
        summary: statusMsg,
        error: statusMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const remainsRaw = Array.isArray(root?.['model_remains']) ? root['model_remains'] : [];
    const entries = remainsRaw
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .sort((a, b) => {
        const na = asNonEmptyString(a['model_name']) ?? '';
        const nb = asNonEmptyString(b['model_name']) ?? '';
        return scoreMinimaxModelOrder(na) - scoreMinimaxModelOrder(nb);
      });

    const windows: UsageWindowMetric[] = [];
    const multiModel = entries.length > 1;

    for (const item of entries) {
      const modelName = asNonEmptyString(item['model_name']) ?? '';
      const prefix = multiModel && modelName ? `${modelName} ` : '';

      // Interval (5h) window — current_interval_remaining_percent is REMAINING % (0..100)
      const intervalRemPctRaw = parseFiniteNumber(item['current_interval_remaining_percent']);
      const intervalTotal = parseFiniteNumber(item['current_interval_total_count']);
      const intervalUsage = parseFiniteNumber(item['current_interval_usage_count']);
      const endTimeMs = parseFiniteNumber(item['end_time']);
      const remainsTimeMs = parseFiniteNumber(item['remains_time']);
      const intervalResetAt =
        endTimeMs !== undefined && endTimeMs > 0
          ? timestampToIso(endTimeMs, 'ms')
          : remainsTimeMs !== undefined && remainsTimeMs > 0
            ? new Date(nowFn() + remainsTimeMs).toISOString()
            : undefined;

      if (intervalRemPctRaw !== undefined || (intervalTotal !== undefined && intervalTotal > 0)) {
        let remainingPercent: number | undefined;
        let usedPercent: number | undefined;
        if (intervalRemPctRaw !== undefined) {
          remainingPercent = round1(clamp(intervalRemPctRaw, 0, 100));
          usedPercent = round1(100 - remainingPercent);
        } else if (intervalTotal !== undefined && intervalTotal > 0 && intervalUsage !== undefined) {
          remainingPercent = round1(clamp((intervalUsage / intervalTotal) * 100, 0, 100));
          usedPercent = round1(100 - remainingPercent);
        }

        const hasPositiveCounts = intervalTotal !== undefined && intervalTotal > 0;
        let remainingValue: number | undefined;
        let usedValue: number | undefined;
        if (hasPositiveCounts && intervalUsage !== undefined) {
          const clampedUsage = Math.max(0, Math.min(intervalTotal, intervalUsage));
          const asRemainingDiff =
            remainingPercent !== undefined
              ? Math.abs((clampedUsage / intervalTotal) * 100 - remainingPercent)
              : 0;
          const asUsedDiff =
            usedPercent !== undefined
              ? Math.abs((clampedUsage / intervalTotal) * 100 - usedPercent)
              : Number.POSITIVE_INFINITY;
          if (asRemainingDiff <= asUsedDiff) {
            remainingValue = clampedUsage;
            usedValue = Math.max(0, intervalTotal - clampedUsage);
          } else {
            usedValue = clampedUsage;
            remainingValue = Math.max(0, intervalTotal - clampedUsage);
          }
        }

        windows.push({
          label: `${prefix}5h`.trim(),
          window: '5h',
          ...(usedPercent !== undefined ? { usedPercent } : {}),
          ...(remainingPercent !== undefined ? { remainingPercent } : {}),
          ...(hasPositiveCounts ? { limitValue: intervalTotal } : {}),
          ...(usedValue !== undefined ? { usedValue } : {}),
          ...(remainingValue !== undefined ? { remainingValue } : {}),
          ...(intervalResetAt !== undefined ? { resetAt: intervalResetAt } : {}),
        });
      }

      // Weekly window — current_weekly_remaining_percent is REMAINING % (0..100)
      const weeklyRemPctRaw = parseFiniteNumber(item['current_weekly_remaining_percent']);
      const weeklyTotal = parseFiniteNumber(item['current_weekly_total_count']);
      const weeklyUsage = parseFiniteNumber(item['current_weekly_usage_count']);
      const weeklyEndTimeMs = parseFiniteNumber(item['weekly_end_time']);
      const weeklyResetAt =
        weeklyEndTimeMs !== undefined && weeklyEndTimeMs > 0
          ? timestampToIso(weeklyEndTimeMs, 'ms')
          : undefined;

      if (weeklyRemPctRaw !== undefined || (weeklyTotal !== undefined && weeklyTotal > 0)) {
        let remainingPercent: number | undefined;
        let usedPercent: number | undefined;
        if (weeklyRemPctRaw !== undefined) {
          remainingPercent = round1(clamp(weeklyRemPctRaw, 0, 100));
          usedPercent = round1(100 - remainingPercent);
        } else if (weeklyTotal !== undefined && weeklyTotal > 0 && weeklyUsage !== undefined) {
          remainingPercent = round1(clamp((weeklyUsage / weeklyTotal) * 100, 0, 100));
          usedPercent = round1(100 - remainingPercent);
        }

        const hasPositiveCounts = weeklyTotal !== undefined && weeklyTotal > 0;
        let remainingValue: number | undefined;
        let usedValue: number | undefined;
        if (hasPositiveCounts && weeklyUsage !== undefined) {
          const clampedUsage = Math.max(0, Math.min(weeklyTotal, weeklyUsage));
          const asRemainingDiff =
            remainingPercent !== undefined
              ? Math.abs((clampedUsage / weeklyTotal) * 100 - remainingPercent)
              : 0;
          const asUsedDiff =
            usedPercent !== undefined
              ? Math.abs((clampedUsage / weeklyTotal) * 100 - usedPercent)
              : Number.POSITIVE_INFINITY;
          if (asRemainingDiff <= asUsedDiff) {
            remainingValue = clampedUsage;
            usedValue = Math.max(0, weeklyTotal - clampedUsage);
          } else {
            usedValue = clampedUsage;
            remainingValue = Math.max(0, weeklyTotal - clampedUsage);
          }
        }

        windows.push({
          label: `${prefix}weekly`.trim(),
          window: 'weekly',
          ...(usedPercent !== undefined ? { usedPercent } : {}),
          ...(remainingPercent !== undefined ? { remainingPercent } : {}),
          ...(hasPositiveCounts ? { limitValue: weeklyTotal } : {}),
          ...(usedValue !== undefined ? { usedValue } : {}),
          ...(remainingValue !== undefined ? { remainingValue } : {}),
          ...(weeklyResetAt !== undefined ? { resetAt: weeklyResetAt } : {}),
        });
      }
    }

    return {
      adapter: 'minimax-coding',
      status: 'ok',
      summary: summarizeWindowsAndBalance(windows),
      windows,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'minimax-coding',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryZhipuProvider(
  origin: string,
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      `${origin}/api/monitor/usage/quota/limit`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );
    if (res.status === 401 || res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'zhipu',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'zhipu',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const root = asRecord(res.json);
    if (root?.['success'] === false) {
      const code = parseFiniteNumber(root['code']);
      const msg = sanitizeUsageError(
        asNonEmptyString(root['msg']) ?? `Zhipu error (${String(code ?? 'failed')})`,
        secretsToRedact,
      );
      const isAuth = code === 401 || code === 403 || /auth|token|key|unauthorized/iu.test(msg);
      return {
        adapter: 'zhipu',
        status: isAuth ? 'auth_error' : 'error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const data = asRecord(root?.['data']) ?? root;
    const plan = asNonEmptyString(data?.['level']);
    const limitsArr = Array.isArray(data?.['limits']) ? data['limits'] : [];
    const windows: UsageWindowMetric[] = [];

    for (const rawLimit of limitsArr) {
      const item = asRecord(rawLimit);
      if (!item) continue;
      const limitType = (asNonEmptyString(item['type']) ?? '').toUpperCase();
      const unit = parseFiniteNumber(item['unit']);
      const numberVal = parseFiniteNumber(item['number']);
      const pctRaw = parseFiniteNumber(item['percentage']);
      const currentValue = parseFiniteNumber(item['currentValue']);
      const totalUsageLimit = parseFiniteNumber(item['usage']);
      const remainingVal = parseFiniteNumber(item['remaining']);
      const resetAt = timestampToIso(item['nextResetTime'], 'ms');

      let label: string;
      let windowName: string;
      if (limitType === 'TOKENS_LIMIT') {
        if (unit === 3) {
          label = numberVal !== undefined && numberVal > 0 ? `${numberVal}h` : '5h';
          windowName = label;
        } else if (unit === 6) {
          label = 'weekly';
          windowName = 'weekly';
        } else {
          label = 'tokens';
          windowName = 'tokens';
        }
      } else if (limitType === 'TIME_LIMIT') {
        if (unit === 5) {
          label = 'monthly tools';
          windowName = 'monthly';
        } else {
          label = 'tools';
          windowName = 'tools';
        }
      } else {
        label = limitType.toLowerCase() || 'quota';
        windowName = label;
      }

      // `percentage` is USED % (0..100)
      let usedPercent: number | undefined;
      let remainingPercent: number | undefined;
      if (pctRaw !== undefined) {
        usedPercent = round1(clamp(pctRaw, 0, 100));
        remainingPercent = round1(100 - usedPercent);
      } else if (
        totalUsageLimit !== undefined &&
        totalUsageLimit > 0 &&
        currentValue !== undefined
      ) {
        usedPercent = round1(clamp((currentValue / totalUsageLimit) * 100, 0, 100));
        remainingPercent = round1(100 - usedPercent);
      }

      windows.push({
        label,
        window: windowName,
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        ...(currentValue !== undefined && totalUsageLimit !== undefined && totalUsageLimit > 0
          ? { usedValue: currentValue, limitValue: totalUsageLimit }
          : {}),
        ...(remainingVal !== undefined && totalUsageLimit !== undefined && totalUsageLimit > 0
          ? { remainingValue: remainingVal }
          : {}),
        ...(resetAt !== undefined ? { resetAt } : {}),
      });
    }

    return {
      adapter: 'zhipu',
      status: 'ok',
      ...(plan ? { plan } : {}),
      summary: summarizeWindowsAndBalance(windows),
      windows,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'zhipu',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryDeepSeekProvider(
  origin: string,
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      `${origin}/user/balance`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );
    if (res.status === 401 || res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'deepseek',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'deepseek',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const root = asRecord(res.json);
    const isAvailable = root?.['is_available'];
    const infos = (Array.isArray(root?.['balance_infos']) ? root['balance_infos'] : [])
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item));

    const chosen =
      infos.find((i) => (parseFiniteNumber(i['total_balance']) ?? 0) > 0) ?? infos[0];

    const currency = asNonEmptyString(chosen?.['currency']) ?? 'CNY';
    const remaining = parseFiniteNumber(chosen?.['total_balance']);
    const granted = parseFiniteNumber(chosen?.['granted_balance']);
    const toppedUp = parseFiniteNumber(chosen?.['topped_up_balance']);

    const balance: UsageBalanceMetric = {
      currency,
      ...(remaining !== undefined ? { remaining } : {}),
      ...(granted !== undefined ? { granted } : {}),
      ...(toppedUp !== undefined ? { toppedUp } : {}),
    };

    const baseSummary = summarizeWindowsAndBalance(undefined, balance);
    const summary = isAvailable === false ? `${baseSummary} (unavailable)` : baseSummary;

    return {
      adapter: 'deepseek',
      status: 'ok',
      summary,
      balance,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'deepseek',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryOpenRouterProvider(
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      'https://openrouter.ai/api/v1/key',
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );
    if (res.status === 401 || res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'openrouter',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }
    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'openrouter',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const root = asRecord(res.json);
    const data = asRecord(root?.['data']) ?? root;
    const used = parseFiniteNumber(data?.['usage']);
    const limit = parseFiniteNumber(data?.['limit']);
    const limitRemaining = parseFiniteNumber(data?.['limit_remaining']);
    const isFreeTier = data?.['is_free_tier'] === true;

    const unlimited = limit === undefined;
    const remaining =
      limitRemaining !== undefined
        ? limitRemaining
        : limit !== undefined && used !== undefined
          ? Math.max(0, limit - used)
          : undefined;

    const balance: UsageBalanceMetric = {
      currency: 'USD',
      ...(unlimited ? { unlimited: true } : { total: limit }),
      ...(used !== undefined ? { used } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
    };

    return {
      adapter: 'openrouter',
      status: 'ok',
      plan: isFreeTier ? 'free' : 'paid',
      summary: summarizeWindowsAndBalance(undefined, balance),
      balance,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'openrouter',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryOpenCodeInferenceProvider(
  baseUrl: string,
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      `${baseUrl.replace(/\/+$/u, '')}/usage`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );

    if (res.status === 401) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'opencode-inference',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    if (res.status === 403) {
      const root = asRecord(res.json);
      const errObj = asRecord(root?.['error']);
      const errType =
        asNonEmptyString(errObj?.['type']) ??
        asNonEmptyString(errObj?.['code']) ??
        asNonEmptyString(root?.['type']) ??
        asNonEmptyString(root?.['code']) ??
        '';
      const rawMsg =
        asNonEmptyString(errObj?.['message']) ??
        asNonEmptyString(root?.['message']) ??
        asNonEmptyString(res.text) ??
        '';
      const isEntitlement =
        errType.toLowerCase().includes('entitlement') ||
        /entitlement|subscription|plan/iu.test(rawMsg);
      const cleanMsg = sanitizeUsageError(
        rawMsg || (isEntitlement ? 'subscription ended' : 'HTTP 403 Forbidden'),
        secretsToRedact,
      );
      return {
        adapter: 'opencode-inference',
        status: isEntitlement ? 'entitlement_error' : 'auth_error',
        summary: cleanMsg,
        error: cleanMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    if (res.status === 404 || res.status === 405) {
      return {
        adapter: 'opencode-inference',
        status: 'unsupported',
        summary: 'Endpoint does not expose /usage',
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    if (!res.ok || !res.json) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'opencode-inference',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const body = asRecord(res.json);
    const plan = asNonEmptyString(body?.['plan']) ?? asNonEmptyString(body?.['tier']);
    const used = parseFiniteNumber(body?.['used'] ?? body?.['usage']);
    const limit = parseFiniteNumber(body?.['limit']);
    const remaining =
      parseFiniteNumber(body?.['remaining']) ??
      (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);

    let balance: UsageBalanceMetric | undefined;
    if (used !== undefined || limit !== undefined || remaining !== undefined) {
      balance = {
        currency: asNonEmptyString(body?.['currency']) ?? 'USD',
        ...(limit !== undefined ? { total: limit } : {}),
        ...(used !== undefined ? { used } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
      };
    }

    return {
      adapter: 'opencode-inference',
      status: 'ok',
      ...(plan ? { plan } : {}),
      summary: summarizeWindowsAndBalance(undefined, balance),
      ...(balance ? { balance } : {}),
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'opencode-inference',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

async function queryGenericNewApiGateway(
  origin: string,
  apiKey: string,
  deps: UsageAdapterDeps,
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const startedAt = nowFn();
  const secretsToRedact = [apiKey];
  try {
    const res = await fetchJsonWithTimeout(
      `${origin}/api/usage/token`,
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      deps,
      signal,
    );

    if (res.status === 401 || res.status === 403) {
      const msg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'new-api',
        status: 'auth_error',
        summary: msg,
        error: msg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return {
        adapter: 'new-api',
        status: 'unsupported',
        summary: 'Gateway does not expose /api/usage/token',
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    if (!res.ok) {
      const errMsg = extractHttpErrorSnippet(res, secretsToRedact);
      return {
        adapter: 'new-api',
        status: 'error',
        summary: errMsg,
        error: errMsg,
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    if (!res.json) {
      return {
        adapter: 'new-api',
        status: 'unsupported',
        summary: 'Gateway /api/usage/token did not return JSON',
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const parsed = parseNewApiTokenUsagePayload(res.json);
    if (!parsed) {
      return {
        adapter: 'new-api',
        status: 'unsupported',
        summary: 'Gateway /api/usage/token response did not match New-API token quota schema',
        latencyMs: Math.max(0, nowFn() - startedAt),
      };
    }

    return {
      adapter: 'new-api',
      status: 'ok',
      summary: parsed.summary,
      balance: parsed.balance,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    const msg = formatErrorMessage(err, secretsToRedact);
    return {
      adapter: 'new-api',
      status: 'error',
      summary: msg,
      error: msg,
      latencyMs: Math.max(0, nowFn() - startedAt),
    };
  }
}

export async function queryProviderUsage(
  provider: ProviderConfig,
  apiKey: string,
  deps: UsageAdapterDeps = {},
  signal?: AbortSignal,
): Promise<UsageAdapterResult> {
  const match = detectProviderUsageAdapter(provider);
  if (!match.supported || !match.origin) {
    return {
      adapter: 'unsupported',
      status: 'unsupported',
      summary: 'Provider does not expose a public per-key quota endpoint',
      latencyMs: 0,
    };
  }

  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    const msg = `Missing API key for provider '${provider.id}'`;
    return {
      adapter: match.adapter,
      status: 'auth_error',
      summary: msg,
      error: msg,
      latencyMs: 0,
    };
  }

  switch (match.adapter) {
    case 'kimi-coding':
      return queryKimiProvider(match.origin, trimmedKey, deps, signal);
    case 'moonshot':
      return queryMoonshotProvider(match.origin, match.host ?? '', trimmedKey, deps, signal);
    case 'minimax-coding':
      return queryMinimaxProvider(match.origin, trimmedKey, deps, signal);
    case 'zhipu':
      return queryZhipuProvider(match.origin, trimmedKey, deps, signal);
    case 'deepseek':
      return queryDeepSeekProvider(match.origin, trimmedKey, deps, signal);
    case 'openrouter':
      return queryOpenRouterProvider(trimmedKey, deps, signal);
    case 'opencode-inference':
      return queryOpenCodeInferenceProvider(match.baseUrl ?? provider.baseUrl, trimmedKey, deps, signal);
    case 'new-api':
      return queryGenericNewApiGateway(match.origin, trimmedKey, deps, signal);
    default:
      return {
        adapter: 'unsupported',
        status: 'unsupported',
        summary: 'Provider does not expose a public per-key quota endpoint',
        latencyMs: 0,
      };
  }
}
