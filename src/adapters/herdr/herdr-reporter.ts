import net from 'node:net';

export type HerdrAgentState = 'idle' | 'working' | 'blocked';

export interface HerdrSessionContext {
  readonly sessionId: string;
  readonly domainSlug?: string;
  readonly plain?: boolean;
  readonly resumed?: boolean;
}

export interface HerdrReporterOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly source?: string;
  readonly agent?: string;
  readonly idleDebounceMs?: number;
  readonly connectTimeoutMs?: number;
  readonly retryTimeoutMs?: number;
  readonly releaseTimeoutMs?: number;
}

export interface HerdrAgentReporter {
  readonly enabled: boolean;
  start(ctx: HerdrSessionContext): void;
  updateSession(ctx: HerdrSessionContext): void;
  enterWorking(): () => void;
  setWorking(active: boolean): void;
  enterBlocked(message?: string): () => void;
  release(): Promise<void>;
}

export const HERDR_ENV_KEYS = [
  'HERDR_ENV',
  'HERDR_SOCKET_PATH',
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
] as const;

const DEFAULT_SOURCE = 'custom:orc';
const DEFAULT_AGENT = 'orc';
const DEFAULT_IDLE_DEBOUNCE_MS = 150;
const DEFAULT_CONNECT_TIMEOUT_MS = 500;
const DEFAULT_RETRY_TIMEOUT_MS = 1500;
const DEFAULT_RELEASE_TIMEOUT_MS = 500;
const MAX_MESSAGE_CHARS = 120;
const MAX_RESUME_ARGV_BYTES = 512;
const MAX_RESUME_ARGV_ARGS = 16;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b_[^\x07]*\x07/gu;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]+/gu;

export function stripHerdrEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  for (const key of HERDR_ENV_KEYS) {
    delete cleaned[key];
  }
  return cleaned;
}

export function sanitizeHerdrMessage(message?: string): string | undefined {
  if (typeof message !== 'string') return undefined;
  const cleaned = message
    .replace(ANSI_ESCAPE_RE, ' ')
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_MESSAGE_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
}

function isValidResumeArg(arg: string): boolean {
  if (!arg || arg.includes("'") || CONTROL_CHAR_RE.test(arg)) {
    return false;
  }
  return true;
}

/**
 * Builds Herdr `resume_argv` for restarting this orc interactive session.
 * Enforces Herdr's validation rules (plain command name first, no apostrophes
 * or control characters, bounded argument count & byte size). Returns undefined
 * if any value violates constraints so state reports are never rejected.
 */
export function buildOrcResumeArgv(ctx: HerdrSessionContext): readonly string[] | undefined {
  const sessionId = ctx.sessionId.trim();
  if (!sessionId) return undefined;

  const argv: string[] = ['orc'];
  const domainSlug = ctx.domainSlug?.trim();
  if (domainSlug) {
    argv.push('-d', domainSlug);
  }
  argv.push('-s', sessionId);
  if (ctx.plain) {
    argv.push('--plain');
  }

  if (argv.length > MAX_RESUME_ARGV_ARGS) return undefined;
  let totalBytes = 0;
  for (const arg of argv) {
    if (!isValidResumeArg(arg)) return undefined;
    totalBytes += Buffer.byteLength(arg, 'utf8');
  }
  if (totalBytes > MAX_RESUME_ARGV_BYTES) return undefined;
  return argv;
}

function resolveSocketEndpoint(socketPath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' && !socketPath.startsWith('\\\\.\\pipe\\')) {
    return `\\\\.\\pipe\\${socketPath}`;
  }
  return socketPath;
}

function sessionKey(ctx: HerdrSessionContext): string {
  return `${ctx.domainSlug?.trim() ?? ''}\0${ctx.sessionId.trim()}\0${ctx.plain ? '1' : '0'}`;
}

export function createNoopHerdrAgentReporter(): HerdrAgentReporter {
  const noop = () => {};
  return {
    enabled: false,
    start() {},
    updateSession() {},
    enterWorking() {
      return noop;
    },
    setWorking() {},
    enterBlocked() {
      return noop;
    },
    release() {
      return Promise.resolve();
    },
  };
}

interface QueuedStateReport {
  readonly state: HerdrAgentState;
  readonly message?: string;
  readonly seq: number;
}

interface BlockedEntry {
  readonly id: number;
  readonly message?: string;
}

export function createHerdrAgentReporter(options: HerdrReporterOptions = {}): HerdrAgentReporter {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  // Never emit to the developer's live Herdr pane during automated Vitest runs
  // unless a test explicitly supplies `options.env`.
  if (
    env['ORC_DISABLE_HERDR'] === '1' ||
    (options.env === undefined && env['VITEST'] === 'true')
  ) {
    return createNoopHerdrAgentReporter();
  }
  const herdrEnv = env['HERDR_ENV'];
  const rawSocketPath = env['HERDR_SOCKET_PATH']?.trim() ?? '';
  const paneId = env['HERDR_PANE_ID']?.trim() ?? '';

  if (herdrEnv !== '1' || !rawSocketPath || !paneId) {
    return createNoopHerdrAgentReporter();
  }

  const socketEndpoint = resolveSocketEndpoint(rawSocketPath, platform);
  const source = options.source?.trim() || DEFAULT_SOURCE;
  const agent = options.agent?.trim() || DEFAULT_AGENT;
  const idleDebounceMs = Math.max(0, options.idleDebounceMs ?? DEFAULT_IDLE_DEBOUNCE_MS);
  const connectTimeoutMs = Math.max(50, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
  const retryTimeoutMs = Math.max(50, options.retryTimeoutMs ?? DEFAULT_RETRY_TIMEOUT_MS);
  const releaseTimeoutMs = Math.max(50, options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS);

  let reportSeq = Date.now() * 1000;
  let started = false;
  let paneClaimed = false;
  let released = false;
  let releasePromise: Promise<void> | undefined;

  let currentCtx: HerdrSessionContext | undefined;
  let lastSessionKey: string | undefined;

  let workingFlag = false;
  let workingCount = 0;
  let nextBlockedId = 1;
  const blockedStack: BlockedEntry[] = [];

  let lastPublishedState: HerdrAgentState | undefined;
  let lastPublishedMessage: string | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  let draining = false;
  let drainPromise: Promise<void> = Promise.resolve();
  let pendingState: QueuedStateReport | undefined;
  let pendingSession: { readonly ctx: HerdrSessionContext; readonly seq: number } | undefined;

  function nextSeq(): number {
    reportSeq += 1;
    return reportSeq;
  }

  function makeRequestId(kind: string): string {
    const suffix = Math.floor(Math.random() * 1_000_000)
      .toString()
      .padStart(6, '0');
    return `${source}:${kind}:${Date.now()}:${suffix}`;
  }

  function sendOnce(payload: Record<string, unknown>, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let socket: net.Socket | undefined;

      const finish = (delivered: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (socket) {
          socket.removeAllListeners();
          socket.destroy();
        }
        resolve(delivered);
      };

      try {
        socket = net.createConnection(socketEndpoint);
      } catch {
        finish(false);
        return;
      }

      socket.on('error', () => finish(false));
      socket.on('connect', () => {
        try {
          socket?.write(`${JSON.stringify(payload)}\n`);
        } catch {
          finish(false);
        }
      });
      socket.on('data', () => finish(true));
      socket.on('end', () => finish(false));
      socket.on('close', () => finish(false));

      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
    });
  }

  async function sendWithRetry(payload: Record<string, unknown>): Promise<boolean> {
    if (await sendOnce(payload, connectTimeoutMs)) {
      return true;
    }
    if (released) {
      return false;
    }
    return sendOnce(payload, retryTimeoutMs);
  }

  function buildSessionFields(ctx: HerdrSessionContext | undefined): Record<string, unknown> {
    if (!ctx) return {};
    const fields: Record<string, unknown> = {};
    const sid = ctx.sessionId.trim();
    if (sid) {
      fields['agent_session_id'] = sid;
    }
    const resumeArgv = buildOrcResumeArgv(ctx);
    if (resumeArgv) {
      fields['resume_argv'] = resumeArgv;
    }
    return fields;
  }

  async function sendStateReport(item: QueuedStateReport): Promise<void> {
    const params: Record<string, unknown> = {
      pane_id: paneId,
      source,
      agent,
      state: item.state,
      seq: item.seq,
      ...buildSessionFields(currentCtx),
    };
    if (item.message) {
      params['message'] = item.message;
    }
    await sendWithRetry({
      id: makeRequestId('state'),
      method: 'pane.report_agent',
      params,
    });
    paneClaimed = true;
  }

  async function sendSessionReport(
    ctx: HerdrSessionContext,
    seq: number,
  ): Promise<void> {
    const sessionFields = buildSessionFields(ctx);
    if (!sessionFields['agent_session_id']) return;
    const params: Record<string, unknown> = {
      pane_id: paneId,
      source,
      agent,
      seq,
      session_start_source: 'select',
      ...sessionFields,
    };
    await sendWithRetry({
      id: makeRequestId('session'),
      method: 'pane.report_agent_session',
      params,
    });
  }

  function kickDrain(): void {
    if (draining || released) return;
    draining = true;
    drainPromise = (async () => {
      try {
        while (!released && (pendingState || pendingSession)) {
          // Always send an initial pane.report_agent before pane.report_agent_session
          // so Herdr recognizes this source as holding the pane for resume_argv.
          if (pendingState && (!paneClaimed || !pendingSession)) {
            const next = pendingState;
            pendingState = undefined;
            await sendStateReport(next);
            continue;
          }
          if (pendingSession) {
            const next = pendingSession;
            pendingSession = undefined;
            await sendSessionReport(next.ctx, next.seq);
            continue;
          }
          if (pendingState) {
            const next = pendingState;
            pendingState = undefined;
            await sendStateReport(next);
          }
        }
      } finally {
        draining = false;
        if (!released && (pendingState || pendingSession)) {
          kickDrain();
        }
      }
    })();
  }

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function desiredState(): { readonly state: HerdrAgentState; readonly message?: string } {
    if (blockedStack.length > 0) {
      let message: string | undefined;
      for (let i = blockedStack.length - 1; i >= 0; i -= 1) {
        if (blockedStack[i]?.message) {
          message = blockedStack[i]!.message;
          break;
        }
      }
      return { state: 'blocked', ...(message ? { message } : {}) };
    }
    if (workingFlag || workingCount > 0) {
      return { state: 'working' };
    }
    return { state: 'idle' };
  }

  function enqueueStateNow(state: HerdrAgentState, message?: string): void {
    lastPublishedState = state;
    lastPublishedMessage = message;
    pendingState = {
      state,
      ...(message ? { message } : {}),
      seq: nextSeq(),
    };
    kickDrain();
  }

  function syncState(force = false): void {
    if (!started || released) return;
    const next = desiredState();

    if (next.state === 'idle' && !force && lastPublishedState !== undefined && idleDebounceMs > 0) {
      if (lastPublishedState === 'idle' && lastPublishedMessage === undefined) {
        clearIdleTimer();
        return;
      }
      if (!idleTimer) {
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          if (!started || released) return;
          const settled = desiredState();
          if (
            settled.state === 'idle' &&
            (lastPublishedState !== 'idle' || lastPublishedMessage !== undefined)
          ) {
            enqueueStateNow('idle');
          }
        }, idleDebounceMs);
        idleTimer.unref?.();
      }
      return;
    }

    clearIdleTimer();
    if (!force && next.state === lastPublishedState && next.message === lastPublishedMessage) {
      return;
    }
    enqueueStateNow(next.state, next.message);
  }

  return {
    enabled: true,

    start(ctx: HerdrSessionContext): void {
      if (released) return;
      currentCtx = ctx;
      lastSessionKey = sessionKey(ctx);
      if (started) {
        syncState(true);
        return;
      }
      started = true;
      syncState(true);
    },

    updateSession(ctx: HerdrSessionContext): void {
      if (released) return;
      const nextKey = sessionKey(ctx);
      currentCtx = ctx;
      if (nextKey === lastSessionKey) return;
      lastSessionKey = nextKey;
      if (!started) return;
      pendingSession = { ctx, seq: nextSeq() };
      kickDrain();
    },

    enterWorking(): () => void {
      workingCount += 1;
      syncState();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        workingCount = Math.max(0, workingCount - 1);
        syncState();
      };
    },

    setWorking(active: boolean): void {
      if (workingFlag === active) return;
      workingFlag = active;
      syncState();
    },

    enterBlocked(message?: string): () => void {
      const id = nextBlockedId++;
      const cleanMessage = sanitizeHerdrMessage(message);
      blockedStack.push({ id, ...(cleanMessage ? { message: cleanMessage } : {}) });
      syncState();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const idx = blockedStack.findIndex((entry) => entry.id === id);
        if (idx >= 0) {
          blockedStack.splice(idx, 1);
        }
        syncState();
      };
    },

    release(): Promise<void> {
      if (releasePromise) return releasePromise;
      released = true;
      clearIdleTimer();
      pendingState = undefined;
      pendingSession = undefined;

      if (!started) {
        releasePromise = Promise.resolve();
        return releasePromise;
      }

      const payload: Record<string, unknown> = {
        id: makeRequestId('release'),
        method: 'pane.release_agent',
        params: {
          pane_id: paneId,
          source,
          agent,
          seq: nextSeq(),
        },
      };

      releasePromise = (async () => {
        // Bound waiting on any in-flight report so shutdown never hangs.
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          drainPromise.catch(() => {}),
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, Math.min(200, releaseTimeoutMs));
            waitTimer.unref?.();
          }),
        ]);
        if (waitTimer) clearTimeout(waitTimer);
        await sendOnce(payload, releaseTimeoutMs);
      })();
      return releasePromise;
    },
  };
}
