import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import type { SecretStore } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type { RuntimeErrorLogger } from './issue-log-service.js';
import { ConcurrencySemaphore } from '../domain/concurrency.js';
import {
  DEFAULT_LIFECYCLE_HOOK_MAX_CONCURRENCY,
  DEFAULT_LIFECYCLE_HOOK_MAX_REDIRECTS,
  LIFECYCLE_HOOKS_SETTING_KEY,
  normalizeLifecycleHooksConfig,
  redactLifecycleHookPayload,
  resolveLifecycleHookRedirect,
  validateLifecycleHookInput,
  type LifecycleHookConfig,
  type LifecycleHookEventName,
  type LifecycleHookEventPayload,
  type LifecycleHookInput,
  type LifecycleHooksConfig,
} from '../domain/lifecycle-hooks.js';

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_DEDUP_REQUEST_IDS = 256;

export interface LifecycleHookDeliveryResult {
  readonly hookId: string;
  readonly transport: LifecycleHookConfig['transport'];
  readonly event: LifecycleHookEventName;
  readonly ok: boolean;
  readonly statusCode?: number;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface LifecycleHookServiceOptions {
  readonly maxConcurrency?: number;
  readonly issueLog?: RuntimeErrorLogger;
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function resolveCaBundle(hook: LifecycleHookConfig): readonly string[] | undefined {
  const fromEnv = hook.caCertEnv ? process.env[hook.caCertEnv]?.trim() : undefined;
  const candidate = fromEnv || hook.caCertPath?.trim();
  if (!candidate) return undefined;
  const resolved = path.resolve(expandHome(candidate));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Configured CA certificate file for hook '${hook.id}' not found: ${resolved}`);
  }
  const pem = fs.readFileSync(resolved, 'utf8');
  return [...tls.rootCertificates, pem];
}

function isSensitiveHeader(name: string, configuredAuthHeader: string): boolean {
  const lower = name.trim().toLowerCase();
  if (lower === configuredAuthHeader.trim().toLowerCase()) return true;
  if (
    lower === 'authorization' ||
    lower === 'proxy-authorization' ||
    lower === 'cookie' ||
    lower === 'x-api-key' ||
    lower === 'x-auth-token'
  ) {
    return true;
  }
  return /(?:auth|token|secret|api[-_]?key|cookie)/iu.test(lower);
}

function stripSensitiveHeaders(
  headers: Readonly<Record<string, string>>,
  configuredAuthHeader: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (isSensitiveHeader(k, configuredAuthHeader)) continue;
    out[k] = v;
  }
  return out;
}

function matchesHookDomain(hook: LifecycleHookConfig, domainSlug?: string): boolean {
  if (!hook.domains || hook.domains.length === 0) return true;
  if (!domainSlug?.trim()) return false;
  const target = domainSlug.trim().toLowerCase();
  return hook.domains.some((d) => d.trim().toLowerCase() === target);
}

/**
 * Zero-LLM, asynchronous declarative lifecycle hook dispatcher (Webhook & Exec).
 * Guarantees per-hook timeout isolation, bounded concurrency, redacted payloads,
 * custom Root CA PEM merging (`rejectUnauthorized: true`), and cross-origin redirect
 * secret/Authorization header stripping.
 */
export class LifecycleHookService {
  private readonly semaphore: ConcurrencySemaphore;
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly recentPermissionRequestIds = new Set<string>();
  private closed = false;
  private issueLog: RuntimeErrorLogger | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly secrets: SecretStore,
    options?: LifecycleHookServiceOptions,
  ) {
    this.issueLog = options?.issueLog;
    const cap = Math.max(
      1,
      Math.min(32, Math.floor(options?.maxConcurrency ?? DEFAULT_LIFECYCLE_HOOK_MAX_CONCURRENCY)),
    );
    this.semaphore = new ConcurrencySemaphore(cap);
  }

  setIssueLog(issueLog?: RuntimeErrorLogger): void {
    this.issueLog = issueLog;
  }

  // ---- Config CRUD (global ~/.orc/orc.db settings) ----

  getConfig(): LifecycleHooksConfig {
    const raw = this.store.getSetting<unknown>(LIFECYCLE_HOOKS_SETTING_KEY);
    return normalizeLifecycleHooksConfig(raw);
  }

  private saveConfig(config: LifecycleHooksConfig): void {
    this.store.setSetting(LIFECYCLE_HOOKS_SETTING_KEY, config);
  }

  listHooks(): readonly LifecycleHookConfig[] {
    return this.getConfig().hooks;
  }

  getHook(id: string): LifecycleHookConfig | undefined {
    const target = id.trim().toLowerCase();
    return this.getConfig().hooks.find((h) => h.id === target);
  }

  upsertHook(input: LifecycleHookInput): LifecycleHookConfig {
    const validated = validateLifecycleHookInput(input);
    const current = this.getConfig().hooks;
    const existing = current.find((h) => h.id === validated.id);
    const saved: LifecycleHookConfig = {
      ...validated,
      ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
      updatedAt: new Date().toISOString(),
    };
    const next = [...current.filter((h) => h.id !== saved.id), saved].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    this.saveConfig({ hooks: next });
    return saved;
  }

  removeHook(idRaw: string): boolean {
    const id = idRaw.trim().toLowerCase();
    if (!id) return false;
    const current = this.getConfig().hooks;
    const next = current.filter((h) => h.id !== id);
    if (next.length === current.length) return false;
    this.saveConfig({ hooks: next });
    return true;
  }

  setHookEnabled(idRaw: string, enabled: boolean): LifecycleHookConfig {
    const id = idRaw.trim().toLowerCase();
    const current = this.getConfig().hooks;
    const existing = current.find((h) => h.id === id);
    if (!existing) {
      throw new Error(`Lifecycle hook '${idRaw}' not found.`);
    }
    const updated: LifecycleHookConfig = {
      ...existing,
      enabled,
      updatedAt: new Date().toISOString(),
    };
    this.saveConfig({
      hooks: current.map((h) => (h.id === id ? updated : h)),
    });
    return updated;
  }

  // ---- Dispatching ----

  /**
   * Fire-and-forget async event emission. Never throws into or blocks callers.
   */
  emit(payload: LifecycleHookEventPayload): void {
    if (this.closed) return;
    const matching = this.getMatchingHooks(payload.event, payload.domainSlug);
    if (matching.length === 0) return;

    const redacted = redactLifecycleHookPayload(payload);
    for (const hook of matching) {
      const task = this.deliverWithIsolation(hook, redacted).catch(() => undefined);
      this.inflight.add(task);
      void task.finally(() => {
        this.inflight.delete(task);
      });
    }
  }

  /**
   * Deduplicated helper for `permission.waiting` notifications so wrapping at multiple
   * seams (ChatService, OrcIpcServer, TUI, REPL) emits each `requestId` at most once.
   */
  notifyPermissionWaiting(input: {
    readonly requestId?: string;
    readonly toolName: string;
    readonly inferredKind: string;
    readonly title?: string;
    readonly domainSlug?: string;
    readonly workSessionId?: string;
    readonly sessionCode?: string;
    readonly sessionId?: string;
  }): void {
    try {
      const reqId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
      if (reqId) {
        if (this.recentPermissionRequestIds.has(reqId)) return;
        if (this.recentPermissionRequestIds.size >= MAX_DEDUP_REQUEST_IDS) {
          const oldest = this.recentPermissionRequestIds.values().next().value;
          if (oldest !== undefined) this.recentPermissionRequestIds.delete(oldest);
        }
        this.recentPermissionRequestIds.add(reqId);
      }

      this.emit({
        event: 'permission.waiting',
        occurredAt: new Date().toISOString(),
        ...(reqId ? { requestId: reqId } : {}),
        toolName: input.toolName,
        inferredKind: input.inferredKind,
        ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
        ...(input.workSessionId ? { workSessionId: input.workSessionId } : {}),
        ...(input.sessionCode ? { sessionCode: input.sessionCode } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.title ? { summary: input.title } : {}),
      });
    } catch {
      // Hook notification failures must never disrupt interactive permission prompts
    }
  }

  /**
   * Dispatches all matching enabled hooks and resolves once all deliveries settle.
   */
  async dispatchAndWait(
    payload: LifecycleHookEventPayload,
  ): Promise<readonly LifecycleHookDeliveryResult[]> {
    if (this.closed) return [];
    const matching = this.getMatchingHooks(payload.event, payload.domainSlug);
    if (matching.length === 0) return [];
    const redacted = redactLifecycleHookPayload(payload);
    return Promise.all(matching.map((hook) => this.deliverWithIsolation(hook, redacted)));
  }

  async testHook(
    hookId: string,
    eventOverride?: LifecycleHookEventName,
  ): Promise<LifecycleHookDeliveryResult> {
    const hook = this.getHook(hookId);
    if (!hook) {
      throw new Error(`Lifecycle hook '${hookId}' not found.`);
    }
    const event = eventOverride ?? hook.events[0] ?? 'handoff.created';
    const sample = redactLifecycleHookPayload({
      event,
      occurredAt: new Date().toISOString(),
      domainSlug: hook.domains?.[0] ?? this.resolveDefaultTestDomainSlug(),
      sessionCode: 'S-0',
      headline: `Test lifecycle hook '${hook.id}' (${event})`,
      summary: 'Synthetic dry-test notification emitted by orc hook test.',
      metadata: { test: true, hookId: hook.id },
    });
    return this.deliverWithIsolation(hook, sample);
  }

  private resolveDefaultTestDomainSlug(): string {
    try {
      return this.store.getActiveDomain().slug;
    } catch {
      return 'default';
    }
  }

  async drain(): Promise<void> {
    const pending = [...this.inflight];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const ac of [...this.activeControllers]) {
      ac.abort();
    }
    await this.drain();
    this.activeControllers.clear();
  }

  private getMatchingHooks(
    event: LifecycleHookEventName,
    domainSlug?: string,
  ): readonly LifecycleHookConfig[] {
    return this.getConfig().hooks.filter(
      (h) => h.enabled && h.events.includes(event) && matchesHookDomain(h, domainSlug),
    );
  }

  private async deliverWithIsolation(
    hook: LifecycleHookConfig,
    payload: LifecycleHookEventPayload,
  ): Promise<LifecycleHookDeliveryResult> {
    const startedAt = Date.now();
    const ac = new AbortController();
    this.activeControllers.add(ac);

    let result: LifecycleHookDeliveryResult;
    try {
      result = await this.semaphore.run(async () => {
        if (this.closed || ac.signal.aborted) {
          return {
            hookId: hook.id,
            transport: hook.transport,
            event: payload.event,
            ok: false,
            latencyMs: Date.now() - startedAt,
            error: 'LifecycleHookService closed.',
          };
        }
        if (hook.transport === 'webhook') {
          return this.deliverWebhook(hook, payload, startedAt, ac.signal);
        }
        return this.deliverExec(hook, payload, startedAt, ac.signal);
      }, ac.signal);
    } catch (err) {
      result = {
        hookId: hook.id,
        transport: hook.transport,
        event: payload.event,
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.activeControllers.delete(ac);
    }

    if (!result.ok && !this.closed && !ac.signal.aborted) {
      const code = result.timedOut ? 'HOOK_TIMEOUT' : 'HOOK_FAILED';
      this.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'hook',
        code,
        message: `Lifecycle hook '${hook.id}' (${hook.transport}/${payload.event}) failed: ${result.error ?? 'unknown error'}`,
        ...(payload.domainSlug ? { domainSlug: payload.domainSlug } : {}),
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
        ...(payload.workSessionId ? { workSessionId: payload.workSessionId } : {}),
        ...(payload.sessionCode ? { workSessionCode: payload.sessionCode } : {}),
        metadata: {
          hookId: hook.id,
          transport: hook.transport,
          event: payload.event,
          ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
          ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
          ...(result.timedOut ? { timedOut: true } : {}),
          latencyMs: result.latencyMs,
        },
      });
    }

    return result;
  }

  private async deliverWebhook(
    hook: LifecycleHookConfig,
    payload: LifecycleHookEventPayload,
    startedAt: number,
    signal: AbortSignal,
  ): Promise<LifecycleHookDeliveryResult> {
    const deadlineAt = startedAt + hook.timeoutMs;
    const authHeader = hook.authHeader?.trim() || 'Authorization';
    const authScheme = hook.authScheme !== undefined ? hook.authScheme : 'Bearer';
    const maxRedirects = hook.maxRedirects ?? DEFAULT_LIFECYCLE_HOOK_MAX_REDIRECTS;

    try {
      const apiKey = await this.secrets.resolveProviderApiKeyAsync({
        ...(hook.apiKeyEnv ? { apiKeyEnv: hook.apiKeyEnv } : {}),
        ...(hook.secretRef ? { secretRef: hook.secretRef } : {}),
      });
      const ca = resolveCaBundle(hook);

      let currentUrl = new URL(hook.url!);
      let currentMethod = 'POST';
      let bodyBytes: Buffer | undefined = Buffer.from(JSON.stringify(payload), 'utf8');
      let currentHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'Content-Length': String(bodyBytes.length),
        'X-Orc-Hook-Event': payload.event,
        'X-Orc-Hook-Id': hook.id,
        ...(hook.headers ?? {}),
      };
      if (apiKey) {
        currentHeaders[authHeader] = authScheme ? `${authScheme} ${apiKey}` : apiKey;
      }

      let redirects = 0;
      while (true) {
        const remainingMs = Math.max(1, deadlineAt - Date.now());
        const res = await this.sendSingleWebhookRequest({
          method: currentMethod,
          url: currentUrl,
          headers: currentHeaders,
          ...(bodyBytes ? { bodyBytes } : {}),
          ...(ca ? { ca } : {}),
          timeoutMs: remainingMs,
          signal,
        });

        const location =
          typeof res.headers['location'] === 'string' ? res.headers['location'].trim() : '';
        if (REDIRECT_STATUS_CODES.has(res.status) && location) {
          if (redirects >= maxRedirects) {
            return {
              hookId: hook.id,
              transport: 'webhook',
              event: payload.event,
              ok: false,
              statusCode: res.status,
              latencyMs: Date.now() - startedAt,
              error: `Exceeded maximum redirects (${maxRedirects}).`,
            };
          }
          const { nextUrl, originChanged } = resolveLifecycleHookRedirect(currentUrl, location);
          if (originChanged) {
            currentHeaders = stripSensitiveHeaders(currentHeaders, authHeader);
          }
          if (
            res.status === 303 ||
            ((res.status === 301 || res.status === 302) && currentMethod === 'POST')
          ) {
            currentMethod = 'GET';
            bodyBytes = undefined;
            delete currentHeaders['Content-Type'];
            delete currentHeaders['Content-Length'];
          }
          currentUrl = nextUrl;
          redirects += 1;
          continue;
        }

        const ok = res.status >= 200 && res.status < 300;
        return {
          hookId: hook.id,
          transport: 'webhook',
          event: payload.event,
          ok,
          statusCode: res.status,
          latencyMs: Date.now() - startedAt,
          ...(!ok ? { error: `HTTP ${res.status}` } : {}),
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const timedOut = /timed out/iu.test(msg);
      return {
        hookId: hook.id,
        transport: 'webhook',
        event: payload.event,
        ok: false,
        ...(timedOut ? { timedOut: true } : {}),
        latencyMs: Date.now() - startedAt,
        error: msg,
      };
    }
  }

  private sendSingleWebhookRequest(options: {
    readonly method: string;
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly bodyBytes?: Buffer;
    readonly ca?: readonly string[];
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  }): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      if (options.signal.aborted) {
        reject(new Error('Webhook request aborted.'));
        return;
      }

      const isHttps = options.url.protocol === 'https:';
      const reqOptions: https.RequestOptions = {
        protocol: options.url.protocol,
        hostname: options.url.hostname,
        port: options.url.port || undefined,
        path: `${options.url.pathname}${options.url.search}`,
        method: options.method,
        headers: { ...options.headers },
        ...(isHttps
          ? {
              rejectUnauthorized: true,
              ...(options.ca ? { ca: [...options.ca] } : {}),
            }
          : {}),
      };

      let settled = false;
      const transport = isHttps ? https : http;
      const req = transport.request(reqOptions, (res) => {
        res.resume();
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal.removeEventListener('abort', onAbort);
          resolve({ status: res.statusCode ?? 0, headers: res.headers });
        });
      });

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy(new Error('Webhook request aborted.'));
        reject(new Error('Webhook request aborted.'));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        options.signal.removeEventListener('abort', onAbort);
        const err = new Error(`Webhook timed out after ${options.timeoutMs}ms.`);
        req.destroy(err);
        reject(err);
      }, options.timeoutMs);
      timer.unref?.();

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal.removeEventListener('abort', onAbort);
        reject(err);
      });

      if (options.bodyBytes) {
        req.write(options.bodyBytes);
      }
      req.end();
    });
  }

  private deliverExec(
    hook: LifecycleHookConfig,
    payload: LifecycleHookEventPayload,
    startedAt: number,
    signal: AbortSignal,
  ): Promise<LifecycleHookDeliveryResult> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve({
          hookId: hook.id,
          transport: 'exec',
          event: payload.event,
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: 'Exec hook aborted.',
        });
        return;
      }

      const child = spawn(hook.command!, [...(hook.args ?? [])], {
        shell: false,
        stdio: ['pipe', 'ignore', 'pipe'],
        ...(hook.cwd ? { cwd: hook.cwd } : {}),
        env: {
          ...process.env,
          ...(hook.env ?? {}),
          ORC_HOOK_ID: hook.id,
          ORC_HOOK_EVENT: payload.event,
        },
      });

      let stderrTail = '';
      let settled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-512);
      });

      const finish = (result: LifecycleHookDeliveryResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const terminateChild = (): void => {
        try {
          if (child.exitCode === null) child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 250);
        killTimer.unref?.();
      };

      const onAbort = (): void => {
        terminateChild();
        finish({
          hookId: hook.id,
          transport: 'exec',
          event: payload.event,
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: 'Exec hook aborted.',
        });
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
        finish({
          hookId: hook.id,
          transport: 'exec',
          event: payload.event,
          ok: false,
          timedOut: true,
          latencyMs: Date.now() - startedAt,
          error: `Exec hook timed out after ${hook.timeoutMs}ms.`,
        });
      }, hook.timeoutMs);
      timeoutTimer.unref?.();

      child.on('error', (err) => {
        finish({
          hookId: hook.id,
          transport: 'exec',
          event: payload.event,
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: err.message,
        });
      });

      child.on('exit', (code) => {
        const ok = !timedOut && code === 0;
        finish({
          hookId: hook.id,
          transport: 'exec',
          event: payload.event,
          ok,
          exitCode: code,
          ...(timedOut ? { timedOut: true } : {}),
          latencyMs: Date.now() - startedAt,
          ...(!ok
            ? {
                error:
                  stderrTail.trim() ||
                  (timedOut
                    ? `Exec hook timed out after ${hook.timeoutMs}ms.`
                    : `Exec hook exited with code ${String(code)}`),
              }
            : {}),
        });
      });

      try {
        child.stdin.on('error', () => {
          // Ignore EPIPE if child exits before reading stdin
        });
        child.stdin.end(`${JSON.stringify(payload)}\n`);
      } catch {
        // Ignore write error; exit/error handler will settle
      }
    });
  }
}
