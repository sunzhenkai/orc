import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const UI_SESSION_COOKIE_NAME = 'orc_ui_session';
export const DEFAULT_UI_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_UI_MAX_SESSIONS = 256;

export type UiAuthMode = 'ui_token' | 'server_token';
export type UiAuthKind = 'ui_token' | 'bootstrap_token' | 'device_token';

export interface UiAuthManagerOptions {
  readonly uiToken?: string;
  readonly bootstrapToken: string;
  readonly verifyDeviceTokenReadOnly: (token: string) => Promise<boolean>;
  readonly sessionTtlMs?: number;
  readonly maxSessions?: number;
}

export interface UiSessionRecord {
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly authKind: UiAuthKind;
}

export type UiTokenVerifyResult =
  | { readonly ok: true; readonly authKind: UiAuthKind }
  | { readonly ok: false };

export type UiRequestAuthResult =
  | {
      readonly authenticated: true;
      readonly authKind: UiAuthKind;
      readonly source: 'bearer' | 'cookie';
    }
  | { readonly authenticated: false };

function timingSafeSha256Equal(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers['authorization'];
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const match = /^\s*Bearer\s+(.+?)\s*$/iu.exec(raw);
  return match?.[1];
}

export function extractUiSessionIdFromRequest(req: IncomingMessage): string | undefined {
  const header = req.headers['cookie'];
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (!raw) return undefined;

  const prefix = `${UI_SESSION_COOKIE_NAME}=`;
  const parts = raw.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const rawValue = trimmed.slice(prefix.length).trim();
    if (!rawValue) return undefined;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isSecureRequest(req: IncomingMessage): boolean {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  if (typeof rawProto === 'string') {
    const first = rawProto.split(',')[0]?.trim().toLowerCase();
    if (first === 'https') return true;
  }
  const socket = req.socket as { readonly encrypted?: boolean } | undefined;
  return socket?.encrypted === true;
}

/**
 * Manages token authentication and bounded in-memory sessions for the read-only Web UI.
 * Never reads tokens from URL query parameters.
 */
export class UiAuthManager {
  readonly authMode: UiAuthMode;

  private readonly uiToken: string | undefined;
  private readonly bootstrapToken: string;
  private readonly verifyDeviceTokenReadOnly: (token: string) => Promise<boolean>;
  private readonly sessionTtlMs: number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, UiSessionRecord>();

  constructor(options: UiAuthManagerOptions) {
    const trimmedUiToken = options.uiToken?.trim();
    this.uiToken = trimmedUiToken && trimmedUiToken.length > 0 ? trimmedUiToken : undefined;
    this.authMode = this.uiToken !== undefined ? 'ui_token' : 'server_token';
    this.bootstrapToken = options.bootstrapToken.trim();
    this.verifyDeviceTokenReadOnly = options.verifyDeviceTokenReadOnly;
    this.sessionTtlMs =
      options.sessionTtlMs !== undefined &&
      Number.isFinite(options.sessionTtlMs) &&
      options.sessionTtlMs > 0
        ? Math.floor(options.sessionTtlMs)
        : DEFAULT_UI_SESSION_TTL_MS;
    this.maxSessions =
      options.maxSessions !== undefined &&
      Number.isFinite(options.maxSessions) &&
      options.maxSessions >= 1
        ? Math.floor(options.maxSessions)
        : DEFAULT_UI_MAX_SESSIONS;
  }

  private pruneExpired(now: number): void {
    for (const [id, record] of this.sessions) {
      if (now >= record.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }

  async verifyToken(token: string): Promise<UiTokenVerifyResult> {
    const trimmed = token.trim();
    if (!trimmed) return { ok: false };

    if (this.uiToken !== undefined) {
      if (timingSafeSha256Equal(trimmed, this.uiToken)) {
        return { ok: true, authKind: 'ui_token' };
      }
      return { ok: false };
    }

    if (timingSafeSha256Equal(trimmed, this.bootstrapToken)) {
      return { ok: true, authKind: 'bootstrap_token' };
    }

    const isValidDevice = await this.verifyDeviceTokenReadOnly(trimmed);
    if (isValidDevice) {
      return { ok: true, authKind: 'device_token' };
    }

    return { ok: false };
  }

  createSession(authKind: UiAuthKind): { readonly sessionId: string; readonly record: UiSessionRecord } {
    const now = Date.now();
    this.pruneExpired(now);

    while (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.sessions.delete(oldestKey);
    }

    const sessionId = crypto.randomBytes(32).toString('hex');
    const record: UiSessionRecord = {
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
      authKind,
    };
    this.sessions.set(sessionId, record);
    return { sessionId, record };
  }

  getSession(sessionId: string): UiSessionRecord | undefined {
    if (!sessionId) return undefined;
    const record = this.sessions.get(sessionId);
    if (!record) return undefined;
    if (Date.now() >= record.expiresAt) {
      this.sessions.delete(sessionId);
      return undefined;
    }
    return record;
  }

  revokeSession(sessionId: string): boolean {
    if (!sessionId) return false;
    return this.sessions.delete(sessionId);
  }

  async authenticateRequest(req: IncomingMessage): Promise<UiRequestAuthResult> {
    const bearer = extractBearerToken(req);
    if (bearer !== undefined) {
      const verified = await this.verifyToken(bearer);
      if (verified.ok) {
        return { authenticated: true, authKind: verified.authKind, source: 'bearer' };
      }
      return { authenticated: false };
    }

    const sessionId = extractUiSessionIdFromRequest(req);
    if (sessionId !== undefined) {
      const session = this.getSession(sessionId);
      if (session) {
        return { authenticated: true, authKind: session.authKind, source: 'cookie' };
      }
    }

    return { authenticated: false };
  }

  buildSessionCookie(sessionId: string, req: IncomingMessage): string {
    const maxAgeSec = Math.max(0, Math.floor(this.sessionTtlMs / 1000));
    const secureAttr = isSecureRequest(req) ? '; Secure' : '';
    return `${UI_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureAttr}`;
  }

  buildClearSessionCookie(req: IncomingMessage): string {
    const secureAttr = isSecureRequest(req) ? '; Secure' : '';
    return `${UI_SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`;
  }
}
