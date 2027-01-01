import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCli } from '../src/cli/bin.js';
import {
  createSyncStore,
  hashSyncToken,
  type MysqlPool,
  type MysqlPoolConnection,
  type MysqlResultSetHeader,
  type PgPool,
  type PgPoolClient,
  type PgQueryResult,
  type SqlParam,
} from '../src/server/storage/index.js';
import {
  createOrcSyncServer,
  type OrcSyncServerHandle,
  type OrcSyncServerOptions,
} from '../src/server/sync-server.js';
import { WEB_UI_CSS, WEB_UI_JS } from '../src/server/web-ui/assets.js';

const tempDirs: string[] = [];
const liveServers: OrcSyncServerHandle[] = [];

interface RecordedQuery {
  readonly sql: string;
  readonly params?: readonly SqlParam[];
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(
  overrides: Partial<OrcSyncServerOptions> = {},
): Promise<{ readonly server: OrcSyncServerHandle; readonly dbPath: string }> {
  const dir = await makeTempDir('orc-s230-web-ui-');
  const dbPath = path.join(dir, 'orc-sync.db');
  const server = await createOrcSyncServer({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    bootstrapToken: 's230-bootstrap-token-secret',
    ...overrides,
  });
  liveServers.push(server);
  return { server, dbPath };
}

function extractCookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  const pair = setCookieHeader!.split(';')[0]?.trim();
  expect(pair).toMatch(/^orc_ui_session=.+/);
  return pair!;
}

function assertUiSecurityHeaders(res: Response, expectedContentType: string): void {
  expect(res.headers.get('content-type')).toBe(expectedContentType);
  const csp = res.headers.get('content-security-policy');
  expect(csp).toBeTruthy();
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("style-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('cache-control')).toBe('no-store');
}

async function registerDevice(
  serverUrl: string,
  bootstrapToken: string,
  deviceId: string,
  deviceName: string,
): Promise<{ deviceId: string; token: string }> {
  const res = await fetch(`${serverUrl}/api/v1/devices/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, deviceName, bootstrapToken }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { deviceId: string; token: string };
}

afterEach(async () => {
  while (liveServers.length > 0) {
    await liveServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-230 · Static Web UI serving, CSP headers & --no-ui toggle', () => {
  it('serves /, /ui, /ui/app.css, /ui/app.js with strict security headers and valid JS syntax', async () => {
    const { server } = await startTestServer();
    expect(server.webUiEnabled).toBe(true);
    expect(server.webUiUrl).toBe(`${server.url}/ui`);
    expect(server.uiAuthMode).toBe('server_token');

    const rootRes = await fetch(`${server.url}/`);
    expect(rootRes.status).toBe(200);
    assertUiSecurityHeaders(rootRes, 'text/html; charset=utf-8');
    const html = await rootRes.text();
    expect(html).toContain('/ui/app.css');
    expect(html).toContain('/ui/app.js');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*\S/i);

    const uiRes = await fetch(`${server.url}/ui`);
    expect(uiRes.status).toBe(200);
    assertUiSecurityHeaders(uiRes, 'text/html; charset=utf-8');
    expect(await uiRes.text()).toBe(html);

    const cssRes = await fetch(`${server.url}/ui/app.css`);
    expect(cssRes.status).toBe(200);
    assertUiSecurityHeaders(cssRes, 'text/css; charset=utf-8');
    const cssBody = await cssRes.text();
    expect(cssBody).toBe(WEB_UI_CSS);
    expect(cssBody).toContain('color-scheme: light;');
    expect(cssBody).toContain('--bg-canvas: #faf7f2;');
    expect(cssBody).toContain('--bg-surface: #ffffff;');
    expect(cssBody).toContain('position: sticky;');
    expect(cssBody).toContain('margin: 0 auto;');
    expect(cssBody).not.toMatch(/https?:\/\/|@import/i);

    const jsRes = await fetch(`${server.url}/ui/app.js`);
    expect(jsRes.status).toBe(200);
    assertUiSecurityHeaders(jsRes, 'application/javascript; charset=utf-8');
    const jsBody = await jsRes.text();
    expect(jsBody).toBe(WEB_UI_JS);
    expect(jsBody).toContain('const PAGE_LIMIT = 20;');
    expect(() => new Function(jsBody)).not.toThrow();

    // Non-GET on static UI routes returns 405
    for (const staticPath of ['/', '/ui', '/ui/app.css', '/ui/app.js']) {
      const postRes = await fetch(`${server.url}${staticPath}`, { method: 'POST' });
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get('allow')).toBe('GET');
    }
  });

  it('returns 404 for all UI assets and /api/v1/ui/* endpoints when enableWebUi is false', async () => {
    const { server } = await startTestServer({ enableWebUi: false });
    expect(server.webUiEnabled).toBe(false);
    expect(server.webUiUrl).toBeNull();

    for (const uiPath of [
      '/',
      '/ui',
      '/ui/app.css',
      '/ui/app.js',
      '/api/v1/ui/overview',
      '/api/v1/ui/auth/status',
      '/api/v1/ui/entities',
      '/api/v1/ui/devices',
      '/api/v1/ui/changes',
    ]) {
      const res = await fetch(`${server.url}${uiPath}`);
      expect(res.status, `expected 404 for ${uiPath}`).toBe(404);
    }

    const healthRes = await fetch(`${server.url}/api/v1/healthz`);
    expect(healthRes.status).toBe(200);
  });
});

describe('S-230 · Web UI token auth (server_token & ui_token modes)', () => {
  it('enforces auth, rejects query-param tokens, supports cookie login/logout, and keeps device last_seen_at untouched', async () => {
    const bootstrapToken = 's230-boot-default-mode';
    const { server, dbPath } = await startTestServer({ bootstrapToken });
    const dev = await registerDevice(server.url, bootstrapToken, 'dev-auth', 'Auth Device');

    // Auth status when unauthenticated
    const statusUnauth = await fetch(`${server.url}/api/v1/ui/auth/status`);
    expect(statusUnauth.status).toBe(200);
    expect(await statusUnauth.json()).toEqual({
      authenticated: false,
      authMode: 'server_token',
    });

    // Unauthenticated data endpoints -> 401
    for (const endpoint of [
      '/api/v1/ui/overview',
      '/api/v1/ui/entities',
      '/api/v1/ui/entities/domain/alpha',
      '/api/v1/ui/devices',
      '/api/v1/ui/changes',
    ]) {
      const res = await fetch(`${server.url}${endpoint}`);
      expect(res.status, `expected 401 for ${endpoint}`).toBe(401);
    }

    // Query param ?token=... must be rejected
    const queryBootRes = await fetch(
      `${server.url}/api/v1/ui/overview?token=${encodeURIComponent(bootstrapToken)}`,
    );
    expect(queryBootRes.status).toBe(401);
    const queryDevRes = await fetch(
      `${server.url}/api/v1/ui/overview?token=${encodeURIComponent(dev.token)}`,
    );
    expect(queryDevRes.status).toBe(401);

    // Login with wrong token -> 401
    const badLogin = await fetch(`${server.url}/api/v1/ui/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' }),
    });
    expect(badLogin.status).toBe(401);

    // Login with bootstrapToken -> 200 + HttpOnly; SameSite=Strict cookie
    const loginRes = await fetch(`${server.url}/api/v1/ui/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: bootstrapToken }),
    });
    expect(loginRes.status).toBe(200);
    expect(await loginRes.json()).toEqual({
      ok: true,
      authMode: 'server_token',
      authKind: 'bootstrap_token',
    });
    const setCookie = loginRes.headers.get('set-cookie');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookie = extractCookiePair(setCookie);

    // Cookie unlocks auth/status and UI read endpoints
    const statusAuthed = await fetch(`${server.url}/api/v1/ui/auth/status`, {
      headers: { Cookie: cookie },
    });
    expect(statusAuthed.status).toBe(200);
    expect(await statusAuthed.json()).toEqual({
      authenticated: true,
      authMode: 'server_token',
      authKind: 'bootstrap_token',
    });
    expect(
      (await fetch(`${server.url}/api/v1/ui/overview`, { headers: { Cookie: cookie } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${server.url}/api/v1/ui/entities`, { headers: { Cookie: cookie } })).status,
    ).toBe(200);

    // Logout clears cookie and revokes session so old cookie returns 401
    const logoutRes = await fetch(`${server.url}/api/v1/ui/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(logoutRes.status).toBe(200);
    expect(await logoutRes.json()).toEqual({ ok: true });
    const clearCookie = logoutRes.headers.get('set-cookie');
    expect(clearCookie).toContain('HttpOnly');
    expect(clearCookie).toContain('SameSite=Strict');
    expect(clearCookie).toContain('Max-Age=0');

    expect(
      (await fetch(`${server.url}/api/v1/ui/overview`, { headers: { Cookie: cookie } })).status,
    ).toBe(401);
    const statusAfterLogout = await fetch(`${server.url}/api/v1/ui/auth/status`, {
      headers: { Cookie: cookie },
    });
    expect(await statusAfterLogout.json()).toEqual({
      authenticated: false,
      authMode: 'server_token',
    });

    // Reverse-proxy HTTPS login adds Secure cookie attribute
    const httpsLogin = await fetch(`${server.url}/api/v1/ui/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ token: bootstrapToken }),
    });
    expect(httpsLogin.status).toBe(200);
    expect(httpsLogin.headers.get('set-cookie')).toContain('; Secure');

    // Device token works via Bearer AND cookie login without mutating sync_devices.last_seen_at
    const readLastSeen = (): string => {
      const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      try {
        const row = db
          .prepare('SELECT last_seen_at FROM sync_devices WHERE id = ?')
          .get('dev-auth') as { last_seen_at: string };
        return row.last_seen_at;
      } finally {
        db.close();
      }
    };

    const initialLastSeen = readLastSeen();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const bearerRes = await fetch(`${server.url}/api/v1/ui/overview`, {
      headers: { Authorization: `Bearer ${dev.token}` },
    });
    expect(bearerRes.status).toBe(200);
    expect(readLastSeen()).toBe(initialLastSeen);

    const devLoginRes = await fetch(`${server.url}/api/v1/ui/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: dev.token }),
    });
    expect(devLoginRes.status).toBe(200);
    expect(await devLoginRes.json()).toEqual({
      ok: true,
      authMode: 'server_token',
      authKind: 'device_token',
    });
    const devCookie = extractCookiePair(devLoginRes.headers.get('set-cookie'));
    const devCookieRes = await fetch(`${server.url}/api/v1/ui/devices`, {
      headers: { Cookie: devCookie },
    });
    expect(devCookieRes.status).toBe(200);
    expect(readLastSeen()).toBe(initialLastSeen);

    // Confirm sync endpoint itself DOES still update last_seen_at
    const syncChangesRes = await fetch(`${server.url}/api/v1/sync/changes`, {
      headers: { Authorization: `Bearer ${dev.token}` },
    });
    expect(syncChangesRes.status).toBe(200);
    expect(readLastSeen()).not.toBe(initialLastSeen);
  });

  it('isolates dedicated uiToken mode from bootstrapToken and deviceToken', async () => {
    const bootstrapToken = 's230-boot-isolated';
    const uiToken = 's230-dedicated-ui-token';
    const { server } = await startTestServer({ bootstrapToken, uiToken });
    expect(server.uiAuthMode).toBe('ui_token');

    const dev = await registerDevice(server.url, bootstrapToken, 'dev-iso', 'Isolated Device');

    const statusRes = await fetch(`${server.url}/api/v1/ui/auth/status`);
    expect(await statusRes.json()).toEqual({
      authenticated: false,
      authMode: 'ui_token',
    });

    // bootstrapToken and deviceToken are rejected on UI endpoints (Bearer & login)
    for (const rejectedToken of [bootstrapToken, dev.token]) {
      const bearer = await fetch(`${server.url}/api/v1/ui/overview`, {
        headers: { Authorization: `Bearer ${rejectedToken}` },
      });
      expect(bearer.status).toBe(401);

      const login = await fetch(`${server.url}/api/v1/ui/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: rejectedToken }),
      });
      expect(login.status).toBe(401);
    }

    // Query param with uiToken is still rejected
    const queryUiRes = await fetch(
      `${server.url}/api/v1/ui/overview?token=${encodeURIComponent(uiToken)}`,
    );
    expect(queryUiRes.status).toBe(401);

    // uiToken succeeds via Bearer and login cookie
    const uiBearerRes = await fetch(`${server.url}/api/v1/ui/overview`, {
      headers: { Authorization: `Bearer ${uiToken}` },
    });
    expect(uiBearerRes.status).toBe(200);
    expect((await uiBearerRes.json()) as { authMode: string }).toMatchObject({
      authMode: 'ui_token',
    });

    const uiLoginRes = await fetch(`${server.url}/api/v1/ui/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: uiToken }),
    });
    expect(uiLoginRes.status).toBe(200);
    expect(await uiLoginRes.json()).toEqual({
      ok: true,
      authMode: 'ui_token',
      authKind: 'ui_token',
    });
    const uiCookie = extractCookiePair(uiLoginRes.headers.get('set-cookie'));
    expect(
      (await fetch(`${server.url}/api/v1/ui/devices`, { headers: { Cookie: uiCookie } })).status,
    ).toBe(200);

    // Sync endpoints continue accepting bootstrapToken / deviceToken normally
    const dev2 = await registerDevice(server.url, bootstrapToken, 'dev-iso-2', 'Isolated Device 2');
    expect(dev2.deviceId).toBe('dev-iso-2');
    const syncRes = await fetch(`${server.url}/api/v1/sync/changes`, {
      headers: { Authorization: `Bearer ${dev.token}` },
    });
    expect(syncRes.status).toBe(200);
  });

  it('rejects POST/PUT/PATCH/DELETE with 405 and Allow: GET on all read-only UI endpoints', async () => {
    const bootstrapToken = 's230-readonly-token';
    const { server } = await startTestServer({ bootstrapToken });
    const endpoints = [
      '/api/v1/ui/overview',
      '/api/v1/ui/entities',
      '/api/v1/ui/entities/domain/alpha',
      '/api/v1/ui/devices',
      '/api/v1/ui/changes',
    ];
    for (const endpoint of endpoints) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await fetch(`${server.url}${endpoint}`, {
          method,
          headers: {
            Authorization: `Bearer ${bootstrapToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ test: true }),
        });
        expect(res.status, `expected 405 for ${method} ${endpoint}`).toBe(405);
        expect(res.headers.get('allow')).toBe('GET');
      }
    }
  });
});

describe('S-230 · Read-only UI data endpoints', () => {
  it('serves overview stats, filtered entities, entity detail+history, redacted devices, and paginated changes', async () => {
    const bootstrapToken = 's230-data-bootstrap';
    const uiToken = 's230-data-ui-token';
    const { server } = await startTestServer({ bootstrapToken, uiToken });

    const devA = await registerDevice(server.url, bootstrapToken, 'dev-a', 'Workstation A');
    const devB = await registerDevice(server.url, bootstrapToken, 'dev-b', 'Laptop B');
    const uiHeaders = { Authorization: `Bearer ${uiToken}` };

    // Push initial entities across all 4 entity types
    const push1 = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${devA.token}`,
      },
      body: JSON.stringify({
        deviceId: 'dev-a',
        changes: [
          {
            entityType: 'domain',
            entityId: 'alpha',
            baseVersion: 0,
            op: 'upsert',
            payload: { slug: 'alpha', name: 'Alpha Team', description: 'Primary team 100%_match' },
          },
          {
            entityType: 'domain',
            entityId: 'legacy',
            baseVersion: 0,
            op: 'upsert',
            payload: { slug: 'legacy', name: 'Legacy Domain', description: 'To be deleted' },
          },
          {
            entityType: 'provider',
            entityId: 'openai',
            baseVersion: 0,
            op: 'upsert',
            payload: {
              id: 'openai',
              name: 'OpenAI',
              kind: 'openai-compatible',
              baseUrl: 'https://api.openai.com/v1',
              apiKeyEnv: 'OPENAI_API_KEY',
              defaultModel: 'gpt-4.1',
              models: ['gpt-4.1'],
              enabled: true,
            },
          },
          {
            entityType: 'setting',
            entityId: 'review_preferences',
            baseVersion: 0,
            op: 'upsert',
            payload: { key: 'review_preferences', value: { defaultEngine: 'builtin' } },
          },
          {
            entityType: 'work_session',
            entityId: 'ws-alpha-1',
            baseVersion: 0,
            op: 'upsert',
            payload: {
              schemaVersion: 1,
              id: 'ws-alpha-1',
              code: 'S-1',
              domainSlug: 'alpha',
              title: 'Add read-only UI',
              goal: 'Ship S-230',
              status: 'active',
              policy: {},
              autoCreated: false,
              activePlanVersion: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              tasks: [],
              plans: [],
              checkpoints: [],
              handoffs: [],
              wrapup: null,
            },
          },
        ],
      }),
    });
    expect(push1.status).toBe(200);
    expect(((await push1.json()) as { conflicts: unknown[] }).conflicts).toHaveLength(0);

    // Update alpha (v2) and soft-delete legacy (v2) from Device B
    const push2 = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${devB.token}`,
      },
      body: JSON.stringify({
        deviceId: 'dev-b',
        changes: [
          {
            entityType: 'domain',
            entityId: 'alpha',
            baseVersion: 1,
            op: 'upsert',
            payload: { slug: 'alpha', name: 'Alpha Team v2', description: 'Updated 100%_match' },
          },
          {
            entityType: 'domain',
            entityId: 'legacy',
            baseVersion: 1,
            op: 'delete',
          },
        ],
      }),
    });
    expect(push2.status).toBe(200);
    expect(((await push2.json()) as { latestSeq: number }).latestSeq).toBe(7);

    // 1. GET /api/v1/ui/overview
    const overviewRes = await fetch(`${server.url}/api/v1/ui/overview`, { headers: uiHeaders });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      service: string;
      dialect: string;
      latestSeq: number;
      authMode: string;
      stats: {
        latestSeq: number;
        deviceCount: number;
        changelogCount: number;
        entityCounts: Record<string, { active: number; deleted: number }>;
        domains: string[];
      };
    };
    expect(overview).toMatchObject({
      service: 'orc-sync',
      dialect: 'sqlite',
      latestSeq: 7,
      authMode: 'ui_token',
    });
    expect(overview.stats).toEqual({
      latestSeq: 7,
      deviceCount: 2,
      changelogCount: 7,
      entityCounts: {
        domain: { active: 1, deleted: 1 },
        provider: { active: 1, deleted: 0 },
        setting: { active: 1, deleted: 0 },
        work_session: { active: 1, deleted: 0 },
      },
      domains: ['alpha', 'legacy'],
    });

    // 2. GET /api/v1/ui/entities filtering
    const activeEntities = (await (
      await fetch(`${server.url}/api/v1/ui/entities`, { headers: uiHeaders })
    ).json()) as { items: Array<{ entityType: string; entityId: string }>; total: number };
    expect(activeEntities.total).toBe(4);
    expect(activeEntities.items.some((e) => e.entityId === 'legacy')).toBe(false);

    const allEntities = (await (
      await fetch(`${server.url}/api/v1/ui/entities?includeDeleted=true`, { headers: uiHeaders })
    ).json()) as { items: Array<{ entityId: string; deletedAt?: string }>; total: number };
    expect(allEntities.total).toBe(5);
    expect(allEntities.items.find((e) => e.entityId === 'legacy')?.deletedAt).toBeTruthy();

    const byType = (await (
      await fetch(`${server.url}/api/v1/ui/entities?type=work_session`, { headers: uiHeaders })
    ).json()) as { items: Array<{ entityType: string; entityId: string }>; total: number };
    expect(byType.total).toBe(1);
    expect(byType.items[0]).toMatchObject({ entityType: 'work_session', entityId: 'ws-alpha-1' });

    const byDomain = (await (
      await fetch(`${server.url}/api/v1/ui/entities?domain=alpha`, { headers: uiHeaders })
    ).json()) as { items: Array<{ entityId: string }>; total: number };
    expect(byDomain.total).toBe(2);
    expect(byDomain.items.map((e) => e.entityId).sort()).toEqual(['alpha', 'ws-alpha-1']);

    // Case-insensitive search + escaped LIKE wildcards
    const bySearch = (await (
      await fetch(`${server.url}/api/v1/ui/entities?q=${encodeURIComponent('100%_MATCH')}`, {
        headers: uiHeaders,
      })
    ).json()) as { items: Array<{ entityId: string }>; total: number };
    expect(bySearch.total).toBe(1);
    expect(bySearch.items[0]?.entityId).toBe('alpha');

    const byNoWildcardLeak = (await (
      await fetch(`${server.url}/api/v1/ui/entities?q=${encodeURIComponent('%%%')}`, {
        headers: uiHeaders,
      })
    ).json()) as { total: number };
    expect(byNoWildcardLeak.total).toBe(0);

    // limit & offset pagination
    const page1 = (await (
      await fetch(`${server.url}/api/v1/ui/entities?limit=2&offset=0`, { headers: uiHeaders })
    ).json()) as { items: Array<{ entityId: string }>; total: number; limit: number; offset: number };
    const page2 = (await (
      await fetch(`${server.url}/api/v1/ui/entities?limit=2&offset=2`, { headers: uiHeaders })
    ).json()) as { items: Array<{ entityId: string }>; total: number; limit: number; offset: number };
    expect(page1.total).toBe(4);
    expect(page1.limit).toBe(2);
    expect(page1.offset).toBe(0);
    expect(page1.items).toHaveLength(2);
    expect(page2.items).toHaveLength(2);
    const seenIds = new Set([
      ...page1.items.map((i) => i.entityId),
      ...page2.items.map((i) => i.entityId),
    ]);
    expect(seenIds.size).toBe(4);

    // Invalid query parameters -> 400
    expect(
      (await fetch(`${server.url}/api/v1/ui/entities?type=invalid`, { headers: uiHeaders })).status,
    ).toBe(400);
    expect(
      (await fetch(`${server.url}/api/v1/ui/entities?offset=-1`, { headers: uiHeaders })).status,
    ).toBe(400);

    // 3. GET /api/v1/ui/entities/:entityType/:entityId
    const detailRes = await fetch(`${server.url}/api/v1/ui/entities/domain/alpha`, {
      headers: uiHeaders,
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      entity: { entityId: string; version: number; payloadJson: string; payload: { name: string } };
      history: Array<{ seq: number; version: number; deviceId: string; op: string }>;
    };
    expect(detail.entity.entityId).toBe('alpha');
    expect(detail.entity.version).toBe(2);
    expect(detail.entity.payload.name).toBe('Alpha Team v2');
    expect(JSON.parse(detail.entity.payloadJson)).toEqual(detail.entity.payload);
    expect(detail.history.map((h) => [h.version, h.deviceId, h.op])).toEqual([
      [2, 'dev-b', 'upsert'],
      [1, 'dev-a', 'upsert'],
    ]);

    const deletedDetailRes = await fetch(`${server.url}/api/v1/ui/entities/domain/legacy`, {
      headers: uiHeaders,
    });
    expect(deletedDetailRes.status).toBe(200);
    const deletedDetail = (await deletedDetailRes.json()) as {
      entity: { deletedAt?: string; payload: null; payloadJson: null };
      history: Array<{ op: string; version: number }>;
    };
    expect(deletedDetail.entity.deletedAt).toBeTruthy();
    expect(deletedDetail.entity.payload).toBeNull();
    expect(deletedDetail.entity.payloadJson).toBeNull();
    expect(deletedDetail.history.map((h) => h.op)).toEqual(['delete', 'upsert']);

    const missingDetail = await fetch(`${server.url}/api/v1/ui/entities/domain/does-not-exist`, {
      headers: uiHeaders,
    });
    expect(missingDetail.status).toBe(404);
    const badTypeDetail = await fetch(`${server.url}/api/v1/ui/entities/unknown/foo`, {
      headers: uiHeaders,
    });
    expect(badTypeDetail.status).toBe(400);

    // 4. GET /api/v1/ui/devices — must NOT expose tokenHash / token_hash / raw token
    const devicesRes = await fetch(`${server.url}/api/v1/ui/devices`, { headers: uiHeaders });
    expect(devicesRes.status).toBe(200);
    const devicesBody = (await devicesRes.json()) as { items: Array<Record<string, unknown>> };
    expect(devicesBody.items).toHaveLength(2);
    for (const dev of devicesBody.items) {
      expect(Object.keys(dev).sort()).toEqual(['createdAt', 'id', 'lastSeenAt', 'name']);
      expect('tokenHash' in dev).toBe(false);
      expect('token_hash' in dev).toBe(false);
      expect('token' in dev).toBe(false);
    }
    const rawDevicesJson = JSON.stringify(devicesBody);
    expect(rawDevicesJson).not.toContain(devA.token);
    expect(rawDevicesJson).not.toContain(hashSyncToken(devA.token));

    // 5. GET /api/v1/ui/changes — latest-first, filters, and beforeSeq pagination
    const cPage1 = (await (
      await fetch(`${server.url}/api/v1/ui/changes?limit=3`, { headers: uiHeaders })
    ).json()) as {
      items: Array<{ seq: number }>;
      hasMore: boolean;
      nextBeforeSeq: number | null;
    };
    expect(cPage1.items.map((c) => c.seq)).toEqual([7, 6, 5]);
    expect(cPage1.hasMore).toBe(true);
    expect(cPage1.nextBeforeSeq).toBe(5);

    const cPage2 = (await (
      await fetch(`${server.url}/api/v1/ui/changes?limit=3&beforeSeq=${cPage1.nextBeforeSeq}`, {
        headers: uiHeaders,
      })
    ).json()) as {
      items: Array<{ seq: number }>;
      hasMore: boolean;
      nextBeforeSeq: number | null;
    };
    expect(cPage2.items.map((c) => c.seq)).toEqual([4, 3, 2]);
    expect(cPage2.hasMore).toBe(true);
    expect(cPage2.nextBeforeSeq).toBe(2);

    const cPage3 = (await (
      await fetch(`${server.url}/api/v1/ui/changes?limit=3&beforeSeq=${cPage2.nextBeforeSeq}`, {
        headers: uiHeaders,
      })
    ).json()) as {
      items: Array<{ seq: number }>;
      hasMore: boolean;
      nextBeforeSeq: number | null;
    };
    expect(cPage3.items.map((c) => c.seq)).toEqual([1]);
    expect(cPage3.hasMore).toBe(false);
    expect(cPage3.nextBeforeSeq).toBeNull();

    const filteredChanges = (await (
      await fetch(
        `${server.url}/api/v1/ui/changes?type=domain&domain=alpha&deviceId=dev-b&entityId=alpha`,
        { headers: uiHeaders },
      )
    ).json()) as { items: Array<{ seq: number; entityId: string; deviceId: string }>; hasMore: boolean };
    expect(filteredChanges.hasMore).toBe(false);
    expect(filteredChanges.items.map((c) => c.seq)).toEqual([6]);
  });

  it('defaults /api/v1/ui/entities and /api/v1/ui/changes pagination to 20 items per page', async () => {
    const bootstrapToken = 's230-page-limit-bootstrap';
    const { server } = await startTestServer({ bootstrapToken });
    const dev = await registerDevice(server.url, bootstrapToken, 'dev-page', 'Paging Device');
    const uiHeaders = { Authorization: `Bearer ${bootstrapToken}` };

    const changes = Array.from({ length: 25 }, (_, i) => ({
      entityType: 'domain' as const,
      entityId: `dom-${String(i + 1).padStart(2, '0')}`,
      baseVersion: 0,
      op: 'upsert' as const,
      payload: {
        slug: `dom-${String(i + 1).padStart(2, '0')}`,
        name: `Domain ${i + 1}`,
        description: `Record ${i + 1}`,
      },
    }));
    const pushRes = await fetch(`${server.url}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${dev.token}`,
      },
      body: JSON.stringify({ deviceId: 'dev-page', changes }),
    });
    expect(pushRes.status).toBe(200);

    const defaultEntities = (await (
      await fetch(`${server.url}/api/v1/ui/entities`, { headers: uiHeaders })
    ).json()) as { items: unknown[]; total: number; limit: number; offset: number };
    expect(defaultEntities.total).toBe(25);
    expect(defaultEntities.limit).toBe(20);
    expect(defaultEntities.offset).toBe(0);
    expect(defaultEntities.items).toHaveLength(20);

    const defaultChanges = (await (
      await fetch(`${server.url}/api/v1/ui/changes`, { headers: uiHeaders })
    ).json()) as { items: Array<{ seq: number }>; hasMore: boolean; nextBeforeSeq: number | null };
    expect(defaultChanges.items).toHaveLength(20);
    expect(defaultChanges.hasMore).toBe(true);
    expect(defaultChanges.nextBeforeSeq).toBe(6);
  });
});

describe('S-230 · Multi-dialect SQL contract for UI read queries', () => {
  it('supports getStats, listEntities, listRecentChanges, and touchLastSeen=false on SQLite', async () => {
    const store = await createSyncStore({ dbUrl: 'sqlite://:memory:' });
    try {
      const dev = await store.registerDevice({ deviceId: 'dev-sq', deviceName: 'SQLite Dev' });
      await store.pushChanges('dev-sq', [
        {
          entityType: 'domain',
          entityId: 'core',
          baseVersion: 0,
          op: 'upsert',
          payload: { slug: 'core', name: 'Core', description: 'main' },
        },
        {
          entityType: 'domain',
          entityId: 'temp',
          baseVersion: 0,
          op: 'upsert',
          payload: { slug: 'temp', name: 'Temp', description: 'gone' },
        },
      ]);
      await store.pushChanges('dev-sq', [
        { entityType: 'domain', entityId: 'temp', baseVersion: 1, op: 'delete' },
      ]);

      const stats = await store.getStats();
      expect(stats).toEqual({
        latestSeq: 3,
        deviceCount: 1,
        changelogCount: 3,
        entityCounts: {
          domain: { active: 1, deleted: 1 },
          provider: { active: 0, deleted: 0 },
          setting: { active: 0, deleted: 0 },
          work_session: { active: 0, deleted: 0 },
        },
        domains: ['core', 'temp'],
      });

      const entities = await store.listEntities({ entityType: 'domain', includeDeleted: false });
      expect(entities.total).toBe(1);
      expect(entities.items[0]?.entityId).toBe('core');

      const recent = await store.listRecentChanges({ beforeSeq: 3, limit: 1 });
      expect(recent.hasMore).toBe(true);
      expect(recent.items.map((c) => c.seq)).toEqual([2]);

      const beforeCheck = await store.getDevice('dev-sq');
      await new Promise((resolve) => setTimeout(resolve, 20));
      const verified = await store.verifyDeviceToken(dev.token, { touchLastSeen: false });
      expect(verified?.lastSeenAt).toBe(beforeCheck?.lastSeenAt);
      expect((await store.getDevice('dev-sq'))?.lastSeenAt).toBe(beforeCheck?.lastSeenAt);
    } finally {
      await store.close();
    }
  });

  it('rewrites placeholders to $1..$n on mock Postgres driver and avoids UPDATE when touchLastSeen=false', async () => {
    const queries: RecordedQuery[] = [];
    const token = 'orc_sync_pg_readonly_token';
    const tokenHash = hashSyncToken(token);

    const pool: PgPool = {
      async query<Row = Record<string, unknown>>(
        text: string,
        values?: readonly SqlParam[],
      ): Promise<PgQueryResult<Row>> {
        queries.push({ sql: text, ...(values ? { params: values } : {}) });
        if (text.includes('SELECT COALESCE(MAX(seq), 0) AS latest_seq')) {
          return { rows: [{ latest_seq: '10' } as Row], rowCount: 1 };
        }
        if (text.includes('FROM sync_devices WHERE token_hash = $1')) {
          return {
            rows: [
              {
                id: 'dev-pg',
                name: 'PG Dev',
                token_hash: tokenHash,
                created_at: '2026-01-01T00:00:00.000Z',
                last_seen_at: '2026-01-01T00:00:00.000Z',
              } as Row,
            ],
            rowCount: 1,
          };
        }
        if (text.includes('COUNT(*) AS cnt FROM sync_devices')) {
          return { rows: [{ cnt: '3' } as Row], rowCount: 1 };
        }
        if (text.includes('COUNT(*) AS cnt FROM sync_changelog')) {
          return { rows: [{ cnt: '10' } as Row], rowCount: 1 };
        }
        if (text.includes('GROUP BY entity_type')) {
          return {
            rows: [
              { entity_type: 'domain', active_count: '2', deleted_count: '1' } as Row,
              { entity_type: 'provider', active_count: '1', deleted_count: '0' } as Row,
            ],
            rowCount: 2,
          };
        }
        if (text.includes('SELECT DISTINCT domain_slug')) {
          return {
            rows: [{ domain_slug: 'alpha' } as Row, { domain_slug: 'beta' } as Row],
            rowCount: 2,
          };
        }
        if (text.includes('COUNT(*) AS total FROM sync_entities')) {
          return { rows: [{ total: '1' } as Row], rowCount: 1 };
        }
        if (text.includes('FROM sync_entities')) {
          return {
            rows: [
              {
                entity_type: 'domain',
                entity_id: 'alpha',
                domain_slug: 'alpha',
                version: '2',
                payload_json: JSON.stringify({ slug: 'alpha', name: 'Alpha' }),
                deleted_at: null,
                updated_at: '2026-01-02T00:00:00.000Z',
                updated_by_device_id: 'dev-pg',
              } as Row,
            ],
            rowCount: 1,
          };
        }
        if (text.includes('FROM sync_changelog')) {
          return {
            rows: [
              {
                seq: '9',
                entity_type: 'domain',
                entity_id: 'alpha',
                domain_slug: 'alpha',
                version: '2',
                op: 'upsert',
                payload_json: JSON.stringify({ slug: 'alpha', name: 'Alpha' }),
                device_id: 'dev-pg',
                created_at: '2026-01-02T00:00:00.000Z',
              } as Row,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      async connect(): Promise<PgPoolClient> {
        throw new Error('not used');
      },
      async end(): Promise<void> {},
    };

    const store = await createSyncStore({
      dbUrl: 'postgres://user:pass@pg.local:5432/orc_sync',
      pgPoolFactory: () => pool,
    });
    try {
      queries.length = 0;

      const stats = await store.getStats();
      expect(stats).toEqual({
        latestSeq: 10,
        deviceCount: 3,
        changelogCount: 10,
        entityCounts: {
          domain: { active: 2, deleted: 1 },
          provider: { active: 1, deleted: 0 },
          setting: { active: 0, deleted: 0 },
          work_session: { active: 0, deleted: 0 },
        },
        domains: ['alpha', 'beta'],
      });

      const entities = await store.listEntities({
        entityType: 'domain',
        domainSlug: 'Alpha',
        includeDeleted: false,
        search: '50%_x',
        limit: 10,
        offset: 5,
      });
      expect(entities.total).toBe(1);
      expect(entities.items[0]?.entityId).toBe('alpha');
      const entitySelect = queries.find((q) => q.sql.includes('ORDER BY updated_at DESC'));
      expect(entitySelect?.sql).toContain('$1');
      expect(entitySelect?.sql).toContain('LIMIT $6 OFFSET $7');
      expect(entitySelect?.sql).not.toContain('?');
      expect(entitySelect?.params).toEqual([
        'domain',
        'alpha',
        '%50!%!_x%',
        '%50!%!_x%',
        '%50!%!_x%',
        10,
        5,
      ]);

      const recent = await store.listRecentChanges({
        beforeSeq: 10,
        entityType: 'domain',
        entityId: 'alpha',
        domainSlug: 'Alpha',
        deviceId: 'dev-pg',
        limit: 5,
      });
      expect(recent.hasMore).toBe(false);
      expect(recent.items[0]?.seq).toBe(9);
      const changeSelect = queries.find((q) => q.sql.includes('ORDER BY seq DESC'));
      expect(changeSelect?.sql).toContain('LIMIT $6');
      expect(changeSelect?.sql).not.toContain('?');
      expect(changeSelect?.params).toEqual([10, 'domain', 'alpha', 'alpha', 'dev-pg', 6]);

      queries.length = 0;
      const verified = await store.verifyDeviceToken(token, { touchLastSeen: false });
      expect(verified?.id).toBe('dev-pg');
      expect(queries.some((q) => q.sql.toUpperCase().includes('UPDATE SYNC_DEVICES'))).toBe(false);
    } finally {
      await store.close();
    }
  });

  it('executes getStats, listEntities, listRecentChanges, and touchLastSeen=false on mock MySQL driver', async () => {
    const queries: RecordedQuery[] = [];
    const token = 'orc_sync_my_readonly_token';
    const tokenHash = hashSyncToken(token);

    const pool: MysqlPool = {
      async query<T = unknown>(sql: string, values?: readonly SqlParam[]): Promise<[T, unknown]> {
        queries.push({ sql, ...(values ? { params: values } : {}) });
        if (sql.includes('SELECT COALESCE(MAX(seq), 0) AS latest_seq')) {
          return [[{ latest_seq: 4 }] as T, undefined];
        }
        if (sql.includes('FROM sync_devices WHERE token_hash = ?')) {
          return [
            [
              {
                id: 'dev-my',
                name: 'MySQL Dev',
                token_hash: tokenHash,
                created_at: '2026-01-01T00:00:00.000Z',
                last_seen_at: '2026-01-01T00:00:00.000Z',
              },
            ] as T,
            undefined,
          ];
        }
        if (sql.includes('COUNT(*) AS cnt FROM sync_devices')) {
          return [[{ cnt: 1 }] as T, undefined];
        }
        if (sql.includes('COUNT(*) AS cnt FROM sync_changelog')) {
          return [[{ cnt: 4 }] as T, undefined];
        }
        if (sql.includes('GROUP BY entity_type')) {
          return [
            [{ entity_type: 'setting', active_count: 2, deleted_count: 0 }] as T,
            undefined,
          ];
        }
        if (sql.includes('SELECT DISTINCT domain_slug')) {
          return [[{ domain_slug: 'team' }] as T, undefined];
        }
        if (sql.includes('COUNT(*) AS total FROM sync_entities')) {
          return [[{ total: 1 }] as T, undefined];
        }
        if (sql.includes('FROM sync_entities')) {
          return [
            [
              {
                entity_type: 'setting',
                entity_id: 'review_preferences',
                domain_slug: null,
                version: 1,
                payload_json: JSON.stringify({ key: 'review_preferences', value: {} }),
                deleted_at: null,
                updated_at: '2026-01-02T00:00:00.000Z',
                updated_by_device_id: 'dev-my',
              },
            ] as T,
            undefined,
          ];
        }
        if (sql.includes('FROM sync_changelog')) {
          return [
            [
              {
                seq: 4,
                entity_type: 'setting',
                entity_id: 'review_preferences',
                domain_slug: null,
                version: 1,
                op: 'upsert',
                payload_json: JSON.stringify({ key: 'review_preferences', value: {} }),
                device_id: 'dev-my',
                created_at: '2026-01-02T00:00:00.000Z',
              },
            ] as T,
            undefined,
          ];
        }
        return [{ affectedRows: 0 } satisfies MysqlResultSetHeader as T, undefined];
      },
      async getConnection(): Promise<MysqlPoolConnection> {
        throw new Error('not used');
      },
      async end(): Promise<void> {},
    };

    const store = await createSyncStore({
      dbUrl: 'mysql://user:pass@mysql.local:3306/orc_sync',
      mysqlPoolFactory: () => pool,
    });
    try {
      queries.length = 0;

      const stats = await store.getStats();
      expect(stats.entityCounts.setting).toEqual({ active: 2, deleted: 0 });
      expect(stats.domains).toEqual(['team']);

      const entities = await store.listEntities({
        entityType: 'setting',
        search: 'review',
        limit: 20,
        offset: 0,
      });
      expect(entities.total).toBe(1);
      expect(entities.items[0]?.entityId).toBe('review_preferences');
      const entitySelect = queries.find((q) => q.sql.includes('ORDER BY updated_at DESC'));
      expect(entitySelect?.sql).toContain('LIMIT ? OFFSET ?');
      expect(entitySelect?.params).toEqual([
        'setting',
        '%review%',
        '%review%',
        '%review%',
        20,
        0,
      ]);

      const recent = await store.listRecentChanges({ beforeSeq: 5, limit: 10 });
      expect(recent.hasMore).toBe(false);
      expect(recent.items[0]?.seq).toBe(4);

      queries.length = 0;
      const verified = await store.verifyDeviceToken(token, { touchLastSeen: false });
      expect(verified?.id).toBe('dev-my');
      expect(queries.some((q) => q.sql.toUpperCase().includes('UPDATE SYNC_DEVICES'))).toBe(false);
    } finally {
      await store.close();
    }
  });
});

describe('S-230 · CLI orc serve Web UI option parsing', () => {
  it('registers --ui-token, --ui-token-env (default ORC_SYNC_UI_TOKEN), and --no-ui options', () => {
    const cli = buildCli();
    const serveCmd = cli.commands.find((c) => c.name() === 'serve');
    expect(serveCmd).toBeDefined();

    const flags = serveCmd!.options.map((o) => o.long);
    expect(flags).toEqual(
      expect.arrayContaining(['--ui-token', '--ui-token-env', '--no-ui']),
    );

    const uiTokenEnvOpt = serveCmd!.options.find((o) => o.long === '--ui-token-env');
    expect(uiTokenEnvOpt?.defaultValue).toBe('ORC_SYNC_UI_TOKEN');

    // Parse options without triggering action handler
    serveCmd!.parseOptions(['--ui-token', 'my-ui-secret', '--ui-token-env', 'CUSTOM_UI_TOKEN', '--no-ui']);
    const parsed = serveCmd!.opts() as {
      uiToken?: string;
      uiTokenEnv?: string;
      ui?: boolean;
    };
    expect(parsed.uiToken).toBe('my-ui-secret');
    expect(parsed.uiTokenEnv).toBe('CUSTOM_UI_TOKEN');
    expect(parsed.ui).toBe(false);
  });

  it('defaults ui option to true when --no-ui is omitted', () => {
    const cli = buildCli();
    const serveCmd = cli.commands.find((c) => c.name() === 'serve')!;
    serveCmd.parseOptions([]);
    const parsed = serveCmd.opts() as { ui?: boolean; uiTokenEnv?: string };
    expect(parsed.ui).toBe(true);
    expect(parsed.uiTokenEnv).toBe('ORC_SYNC_UI_TOKEN');
  });
});
