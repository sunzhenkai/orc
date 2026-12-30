import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  McpLedgerAdapter,
  MCP_PROFILE_LEDGER_PROVIDER_ID,
} from '../src/adapters/capabilities/mcp-ledger-adapter.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { resolveScopedActiveMcpProfiles } from '../src/app/active-turn-hooks.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  collectBoundRawMcpToolsForDomain,
  type WorkspaceCapabilityRequest,
} from '../src/domain/capability-bindings.js';
import { LEDGER_V1_CONTRACT } from '../src/domain/capability-contracts.js';
import {
  createPermissionPolicyHandler,
  type PluginToolPermissionMeta,
} from '../src/domain/permission-policy.js';
import {
  SessionApprovalStore,
  type KnowledgeAdapter,
  type KnowledgeDocRef,
  type KnowledgeDocument,
  type KnowledgeHealthResult,
  type KnowledgeSearchQuery,
  type KnowledgeSearchResponse,
  type KnowledgeSourceConfig,
  type KnowledgeSpace,
  type KnowledgeWriteInput,
  type KnowledgeWriteResult,
} from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openServers: http.Server[] = [];
const openIpcServers: OrcIpcServer[] = [];

async function makeTempDir(prefix = 'orc-s174-stage2-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackApp(app: OrcApp): OrcApp {
  openApps.push(app);
  return app;
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ readonly url: string; readonly server: http.Server }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind HTTP mock server');
  }
  return { url: `http://127.0.0.1:${addr.port}`, server };
}

interface MockLedgerEvent {
  readonly seq: number;
  readonly receipt: string;
  readonly entity: string;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly summary: string;
  readonly evidenceRef: string;
  readonly corrects?: string;
}

interface MockMcpLedgerServerOptions {
  readonly eventsByEntity: Readonly<Record<string, readonly MockLedgerEvent[]>>;
  readonly toolAnnotations?: Readonly<Record<string, Record<string, unknown> | undefined>>;
  readonly delayMs?: number;
  readonly injectForeignEvent?: boolean;
  readonly includeExtraPingTool?: boolean;
}

interface StartedMockMcpLedgerServer {
  readonly url: string;
  readonly getRequestCount: () => number;
  readonly getToolCallCount: () => number;
  readonly resetCounts: () => void;
}

/**
 * Starts an in-process Streamable HTTP MCP server implementing `get_entity`, `list_events`,
 * and optional `ping_health` for deterministic Stage 2 contract and policy testing.
 */
async function startMockMcpLedgerServer(
  options: MockMcpLedgerServerOptions,
): Promise<StartedMockMcpLedgerServer> {
  let requestCount = 0;
  let toolCallCount = 0;

  const { url } = await startHttpServer((req, res) => {
    requestCount += 1;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        if (options.delayMs && options.delayMs > 0) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        let msg: Record<string, unknown> = {};
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid json' }));
          return;
        }

        const id = msg['id'];
        const method = String(msg['method'] ?? '');
        const params =
          msg['params'] && typeof msg['params'] === 'object'
            ? (msg['params'] as Record<string, unknown>)
            : {};

        if (method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }

        if (method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'mock-ledger-session',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: '2025-03-26',
                serverInfo: { name: 'mock-ledger-mcp', version: '1.0.0' },
                capabilities: { tools: {} },
              },
            }),
          );
          return;
        }

        if (method === 'tools/list') {
          const getAnn =
            options.toolAnnotations && 'get_entity' in options.toolAnnotations
              ? options.toolAnnotations['get_entity']
              : { readOnlyHint: true };
          const listAnn =
            options.toolAnnotations && 'list_events' in options.toolAnnotations
              ? options.toolAnnotations['list_events']
              : { readOnlyHint: true };

          const tools: Array<Record<string, unknown>> = [
            {
              name: 'get_entity',
              description: 'Read current ledger entity view',
              inputSchema: {
                type: 'object',
                properties: { entity: { type: 'string' } },
                required: ['entity'],
              },
              ...(getAnn !== undefined ? { annotations: getAnn } : {}),
            },
            {
              name: 'list_events',
              description: 'List append-only ledger history for an entity',
              inputSchema: {
                type: 'object',
                properties: {
                  entity: { type: 'string' },
                  cursor: { type: 'string' },
                  limit: { type: 'number' },
                },
                required: ['entity'],
              },
              ...(listAnn !== undefined ? { annotations: listAnn } : {}),
            },
          ];

          if (options.includeExtraPingTool) {
            tools.push({
              name: 'ping_health',
              description: 'Check service health',
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: true },
            });
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools } }));
          return;
        }

        if (method === 'tools/call') {
          toolCallCount += 1;
          const toolName = String(params['name'] ?? '');
          const args =
            params['arguments'] && typeof params['arguments'] === 'object'
              ? (params['arguments'] as Record<string, unknown>)
              : {};

          if (toolName === 'ping_health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify({ status: 'ok' }) }],
                  isError: false,
                },
              }),
            );
            return;
          }

          if (toolName === 'get_entity') {
            const entity = String(args['entity'] ?? '');
            const list = options.eventsByEntity[entity];
            if (!list || list.length === 0) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  result: {
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          ok: false,
                          reason: 'missing',
                          detail: `Entity '${entity}' not found.`,
                        }),
                      },
                    ],
                    isError: false,
                  },
                }),
              );
              return;
            }
            const latest = list[list.length - 1]!;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        ok: true,
                        entity: {
                          entity,
                          revision: `rev:${latest.seq}`,
                          eventCount: list.length,
                          latestReceipt: latest.receipt,
                          latestEventId: latest.eventId,
                          latestOccurredAt: latest.occurredAt,
                          latestRecordedAt: latest.recordedAt,
                          latestSummary: latest.summary,
                          latestEvidenceRef: latest.evidenceRef,
                          ...(latest.corrects ? { latestCorrects: latest.corrects } : {}),
                        },
                      }),
                    },
                  ],
                  isError: false,
                },
              }),
            );
            return;
          }

          if (toolName === 'list_events') {
            const entity = String(args['entity'] ?? '');
            const limit = Math.max(1, Number(args['limit'] ?? 50));
            const offset = args['cursor'] ? Number.parseInt(String(args['cursor']), 10) || 0 : 0;
            const list = options.eventsByEntity[entity] ?? [];
            const slice = list.slice(offset, offset + limit);
            const events: MockLedgerEvent[] = [...slice];
            if (options.injectForeignEvent) {
              events.push({
                seq: 999,
                receipt: 'evt-foreign-999',
                entity: 'foreign.entity',
                eventId: 'foreign-leak',
                occurredAt: '2026-12-30T05:00:00Z',
                recordedAt: '2026-12-30T05:00:00Z',
                summary: 'Should be discarded because entity does not match',
                evidenceRef: 'ev-foreign',
              });
            }
            const nextOffset = offset + slice.length;
            const nextCursor = nextOffset < list.length ? String(nextOffset) : undefined;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        ok: true,
                        entity,
                        events,
                        ...(nextCursor ? { nextCursor } : {}),
                        hasMore: Boolean(nextCursor),
                      }),
                    },
                  ],
                  isError: false,
                },
              }),
            );
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } }));
      })();
    });
  });

  return {
    url,
    getRequestCount: () => requestCount,
    getToolCallCount: () => toolCallCount,
    resetCounts: () => {
      requestCount = 0;
      toolCallCount = 0;
    },
  };
}

/**
 * Shared read-only contract suite executed identically against both `local-sqlite` and
 * `mcp-profile` (`McpLedgerAdapter`) providers.
 */
async function runSharedLedgerReadConformanceSuite(setup: {
  readonly app: OrcApp;
  readonly domain: string;
  readonly providerLabel: string;
  readonly expectedProviderId: string;
  readonly getOutboundCallCount?: () => number;
  readonly resetOutboundCallCount?: () => void;
}): Promise<void> {
  const { app, domain, expectedProviderId } = setup;

  // 1. ledger.get on populated allowlisted entity
  const getRes = await app.capabilities.ledgerGet({
    domain,
    entity: 'service.catalog',
    role: 'worker',
  });
  expect(getRes.ok).toBe(true);
  if (!getRes.ok) throw new Error(`Expected ok for ${setup.providerLabel}`);
  expect(getRes.entity.entity).toBe('service.catalog');
  expect(getRes.entity.scope.domain).toBe(domain);
  expect(getRes.entity.scope.provider).toBe(expectedProviderId);
  expect(getRes.entity.eventCount).toBe(3);
  expect(getRes.entity.latestEventId).toBe('rel-3');
  expect(getRes.entity.latestSummary).toContain('Release 3 verified');
  expect(getRes.observedAt).toBeTruthy();

  // 2. ledger.get on allowlisted but empty/unpopulated entity returns explicit 'missing'
  const missingRes = await app.capabilities.ledgerGet({
    domain,
    entity: 'service.empty',
    role: 'worker',
  });
  expect(missingRes.ok).toBe(false);
  if (!missingRes.ok) {
    expect(missingRes.reason).toBe('missing');
  }

  // 3. ledger.history on allowlisted empty entity returns valid empty array (distinct from missing)
  const emptyHist = await app.capabilities.ledgerHistory({
    domain,
    entity: 'service.empty',
    limit: 10,
    role: 'worker',
  });
  expect(emptyHist.ok).toBe(true);
  if (emptyHist.ok) {
    expect(emptyHist.events).toEqual([]);
    expect(emptyHist.hasMore).toBe(false);
    expect(emptyHist.nextCursor).toBeUndefined();
  }

  // 4. ledger.history pagination with opaque scoped cursor
  const page1 = await app.capabilities.ledgerHistory({
    domain,
    entity: 'service.catalog',
    limit: 2,
    role: 'worker',
  });
  expect(page1.ok).toBe(true);
  if (!page1.ok) throw new Error('Expected page1 ok');
  expect(page1.events).toHaveLength(2);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeTruthy();
  expect(page1.events.every((e) => e.entity === 'service.catalog')).toBe(true);

  const page2 = await app.capabilities.ledgerHistory({
    domain,
    entity: 'service.catalog',
    cursor: page1.nextCursor!,
    limit: 2,
    role: 'worker',
  });
  expect(page2.ok).toBe(true);
  if (!page2.ok) throw new Error('Expected page2 ok');
  expect(page2.events).toHaveLength(1);
  expect(page2.hasMore).toBe(false);

  // 5. Cross-entity cursor replay is rejected BEFORE outbound call
  setup.resetOutboundCallCount?.();
  const badCursor = await app.capabilities.ledgerHistory({
    domain,
    entity: 'service.empty',
    cursor: page1.nextCursor!,
    limit: 5,
    role: 'worker',
  });
  expect(badCursor.ok).toBe(false);
  if (!badCursor.ok) {
    expect(badCursor.reason).toBe('invalid');
  }
  if (setup.getOutboundCallCount) {
    expect(setup.getOutboundCallCount()).toBe(0);
  }

  // 6. Disallowed entity is denied with ZERO outbound requests
  setup.resetOutboundCallCount?.();
  const deniedEntity = await app.capabilities.ledgerGet({
    domain,
    entity: 'service.unauthorized',
    role: 'operator',
  });
  expect(deniedEntity.ok).toBe(false);
  if (!deniedEntity.ok) {
    expect(deniedEntity.reason).toBe('denied');
  }
  if (setup.getOutboundCallCount) {
    expect(setup.getOutboundCallCount()).toBe(0);
  }

  // 7. Worker write attempt is rejected with ZERO outbound requests
  setup.resetOutboundCallCount?.();
  const workerWrite = await app.capabilities.ledgerAppend({
    domain,
    entity: 'service.catalog',
    eventId: 'worker-blocked',
    occurredAt: '2026-12-30T06:00:00Z',
    summary: 'Workers must stay read-only',
    evidenceRef: 'ev-worker',
    role: 'worker',
  });
  expect(workerWrite.state).toBe('rejected');
  if (workerWrite.state === 'rejected') {
    expect(workerWrite.reason).toBe('denied');
  }
  if (setup.getOutboundCallCount) {
    expect(setup.getOutboundCallCount()).toBe(0);
  }
}

afterEach(async () => {
  while (openIpcServers.length > 0) {
    const ipc = openIpcServers.pop()!;
    await ipc.close();
  }
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-174 ADR 0024 Stage 2: Read-only profiles, MCP ledger adapter & policy parity', () => {
  it('passes the identical read conformance suite against both local-sqlite and fake MCP ledger providers, sanitizing untrusted text & discarding foreign events', async () => {
    const dir = await makeTempDir('orc-stage2-conformance-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'sandbox', name: 'Sandbox', defaultCwd: dir });
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    // A. Seed local-sqlite domain ('sandbox')
    app.capabilities.setLedgerBinding('sandbox', {
      contract: LEDGER_V1_CONTRACT,
      provider: 'local-sqlite',
      entities: ['service.catalog', 'service.empty'],
      operations: ['ledger.get', 'ledger.history', 'ledger.append'],
    });
    for (const [idx, evId] of ['rel-1', 'rel-2', 'rel-3'].entries()) {
      const w = await app.capabilities.ledgerAppend({
        domain: 'sandbox',
        entity: 'service.catalog',
        eventId: evId,
        occurredAt: `2026-12-30T0${idx + 1}:00:00Z`,
        summary: `Release ${idx + 1} verified`,
        evidenceRef: `ev-${idx + 1}`,
        role: 'operator',
      });
      expect(w.state).toBe('applied');
    }

    await runSharedLedgerReadConformanceSuite({
      app,
      domain: 'sandbox',
      providerLabel: 'local-sqlite',
      expectedProviderId: 'local-sqlite',
    });

    // B. Seed mock MCP ledger server for domain ('team') — including a secret token & foreign event injection
    const mockServer = await startMockMcpLedgerServer({
      eventsByEntity: {
        'service.catalog': [
          {
            seq: 1,
            receipt: 'mcp-evt-1',
            entity: 'service.catalog',
            eventId: 'rel-1',
            occurredAt: '2026-12-30T01:00:00Z',
            recordedAt: '2026-12-30T01:00:01Z',
            summary: 'Release 1 verified with leaked token sk-1234567890abcdefghijklmnop',
            evidenceRef: 'ev-1',
          },
          {
            seq: 2,
            receipt: 'mcp-evt-2',
            entity: 'service.catalog',
            eventId: 'rel-2',
            occurredAt: '2026-12-30T02:00:00Z',
            recordedAt: '2026-12-30T02:00:01Z',
            summary: 'Release 2 verified',
            evidenceRef: 'ev-2',
          },
          {
            seq: 3,
            receipt: 'mcp-evt-3',
            entity: 'service.catalog',
            eventId: 'rel-3',
            occurredAt: '2026-12-30T03:00:00Z',
            recordedAt: '2026-12-30T03:00:01Z',
            summary: 'Release 3 verified',
            evidenceRef: 'ev-3',
          },
        ],
        'service.empty': [],
      },
      injectForeignEvent: true,
    });

    await app.upsertExternalMcpServer({
      id: 'ops_mcp',
      transport: 'http',
      url: mockServer.url,
      allowTools: [],
    });
    app.upsertExternalMcpProfile({
      id: 'operations',
      domains: ['team'],
      serverTools: {
        ops_mcp: ['get_entity', 'list_events'],
      },
    });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      profileId: 'operations',
      entities: ['service.catalog', 'service.empty'],
      tools: {
        'ledger.get': 'get_entity',
        'ledger.history': 'list_events',
      },
    });

    await app.mcpClients.probeServer('ops_mcp');
    mockServer.resetCounts();

    await runSharedLedgerReadConformanceSuite({
      app,
      domain: 'team',
      providerLabel: 'mcp-profile',
      expectedProviderId: MCP_PROFILE_LEDGER_PROVIDER_ID,
      getOutboundCallCount: mockServer.getToolCallCount,
      resetOutboundCallCount: mockServer.resetCounts,
    });

    // Verify untrusted text secret redaction & out-of-scope event filtering on MCP response
    const hist = await app.capabilities.ledgerHistory({
      domain: 'team',
      entity: 'service.catalog',
      limit: 10,
      role: 'operator',
    });
    expect(hist.ok).toBe(true);
    if (hist.ok) {
      expect(hist.events).toHaveLength(3);
      expect(hist.events.some((e) => e.entity === 'foreign.entity')).toBe(false);
      expect(hist.events[0]?.summary).not.toContain('sk-1234567890abcdefghijklmnop');
      expect(hist.events[0]?.summary).toContain('<redacted>');
    }
  });

  it('suppresses raw external MCP aliases for bound capability operations while keeping unrelated allowlisted tools', async () => {
    const dir = await makeTempDir('orc-stage2-no-alias-bypass-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    const teamDomain = app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    const mockServer = await startMockMcpLedgerServer({
      eventsByEntity: { 'service.catalog': [] },
      includeExtraPingTool: true,
    });

    await app.upsertExternalMcpServer({
      id: 'ops_mcp',
      transport: 'http',
      url: mockServer.url,
      allowTools: ['get_entity', 'list_events', 'ping_health'],
    });
    app.upsertExternalMcpProfile({
      id: 'operations',
      domains: ['team'],
      serverTools: {
        ops_mcp: ['get_entity', 'list_events', 'ping_health'],
      },
    });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      profileId: 'operations',
      entities: ['service.catalog'],
      tools: {
        'ledger.get': 'get_entity',
        'ledger.history': 'list_events',
      },
    });

    await app.mcpClients.probeServer('ops_mcp');

    const excluded = collectBoundRawMcpToolsForDomain(
      app.capabilities.getBindingsConfig(),
      app.getExternalMcpConfig(),
      'team',
    );
    expect([...excluded].sort()).toEqual(['ops_mcp:get_entity', 'ops_mcp:list_events']);

    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: teamDomain.id,
      domainSlug: 'team',
      sessionId: 'ses_alias',
      cwd: dir,
      permissionMode: 'ask',
      activeMcpProfiles: ['operations'],
    });
    const toolNames = bundle.tools.map((t) => t.name);
    // Bound operations are exposed ONLY via capability contract tools
    expect(toolNames).toContain('cap_ledger_get');
    expect(toolNames).toContain('cap_ledger_history');
    expect(toolNames).not.toContain('cap_ledger_append');
    // Raw aliases for bound operations MUST NOT be exposed
    expect(toolNames).not.toContain('ext_ops_mcp__get_entity');
    expect(toolNames).not.toContain('ext_ops_mcp__list_events');
    // Unrelated allowlisted tool on the same server stays available
    expect(toolNames).toContain('ext_ops_mcp__ping_health');
  });

  it('enforces native, pi, and ACP permission parity, preserves stricter transport tier on missing annotations & destructiveHint, and produces zero outbound requests on denial', async () => {
    const dir = await makeTempDir('orc-stage2-parity-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    const teamDomain = app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    // Server where get_entity has NO annotations (missing readOnlyHint!) and list_events has destructiveHint: true
    const strictServer = await startMockMcpLedgerServer({
      eventsByEntity: {
        'service.catalog': [
          {
            seq: 1,
            receipt: 'r-1',
            entity: 'service.catalog',
            eventId: 'e-1',
            occurredAt: '2026-12-30T01:00:00Z',
            recordedAt: '2026-12-30T01:00:00Z',
            summary: 'ok',
            evidenceRef: 'ev-1',
          },
        ],
      },
      toolAnnotations: {
        get_entity: undefined, // Missing annotations -> MUST stay side_effect (never demoted to readonly!)
        list_events: { readOnlyHint: true, destructiveHint: true }, // destructiveHint -> non-cacheable dangerGuard
      },
    });

    await app.upsertExternalMcpServer({
      id: 'strict_mcp',
      transport: 'http',
      url: strictServer.url,
      allowTools: [],
    });
    app.upsertExternalMcpProfile({
      id: 'operations',
      domains: ['team'],
      serverTools: {
        strict_mcp: ['get_entity', 'list_events'],
      },
    });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      profileId: 'operations',
      entities: ['service.catalog'],
      tools: {
        'ledger.get': 'get_entity',
        'ledger.history': 'list_events',
      },
    });

    await app.mcpClients.probeServer('strict_mcp');
    strictServer.resetCounts();

    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: teamDomain.id,
      domainSlug: 'team',
      sessionId: 'ses_parity',
      cwd: dir,
      permissionMode: 'ask',
    });

    const getTool = bundle.tools.find((t) => t.name === 'cap_ledger_get')!;
    const histTool = bundle.tools.find((t) => t.name === 'cap_ledger_history')!;
    expect(getTool).toBeDefined();
    expect(histTool).toBeDefined();

    // Missing annotations MUST NOT demote cap_ledger_get to readonly!
    expect(getTool.tier).toBe('side_effect');
    expect(getTool.externalServerId).toBe('strict_mcp');
    expect(getTool.approvalKind).toBe('mcp:strict_mcp:side_effect');
    expect(getTool.destructive).toBeUndefined();

    // destructiveHint: true MUST set side_effect + destructive: true
    expect(histTool.tier).toBe('side_effect');
    expect(histTool.destructive).toBe(true);
    expect(histTool.approvalKind).toBe('mcp:strict_mcp:side_effect');

    // Verify native & pi harness policy evaluation (shared createPermissionPolicyHandler)
    const metaMap = new Map<string, PluginToolPermissionMeta>();
    for (const t of bundle.tools) {
      metaMap.set(t.name.toLowerCase(), {
        tier: t.tier,
        ...(t.externalServerId ? { externalServerId: t.externalServerId } : {}),
        ...(t.approvalKind ? { approvalKind: t.approvalKind } : {}),
        ...(t.destructive ? { destructive: true } : {}),
      });
    }

    const askPrompts: string[] = [];
    const approvalStore = new SessionApprovalStore();
    const policyHandler = createPermissionPolicyHandler({
      mode: 'ask',
      agentMode: 'work_session',
      toolMetaResolver: (name) => metaMap.get(name.toLowerCase()),
      approvalStore,
      approvalScope: { sessionId: 'ses_parity' },
      onAsk: async (req, kind) => {
        askPrompts.push(`${req.toolName}:${kind}`);
        return 'deny';
      },
    });

    // 1. Missing-annotation cap_ledger_get prompts in ask mode (not auto-allowed as readonly)
    const getDecision = await policyHandler(
      {
        requestId: 'req_1',
        toolName: 'cap_ledger_get',
        toolKind: 'other',
        rawInput: { entity: 'service.catalog' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      },
      new AbortController().signal,
    );
    expect(getDecision.outcome).toBe('deny');
    expect(askPrompts).toEqual(['cap_ledger_get:mcp:strict_mcp:side_effect']);

    // 2. MainReadonlyGuard offloads unannotated cap_ledger_get on Main session
    const offloaded: string[] = [];
    const mainGuardHandler = createPermissionPolicyHandler({
      mode: 'auto',
      agentMode: 'main',
      toolMetaResolver: (name) => metaMap.get(name.toLowerCase()),
      mainReadonlyGuard: {
        onWriteAttempt: (_req, reason) => offloaded.push(reason),
      },
    });
    const mainDecision = await mainGuardHandler(
      {
        requestId: 'req_main',
        toolName: 'cap_ledger_get',
        toolKind: 'other',
        rawInput: { entity: 'service.catalog' },
        options: [{ optionId: 'reject_once', kind: 'reject_once', name: 'Reject' }],
      },
      new AbortController().signal,
    );
    expect(mainDecision.outcome).toBe('deny');
    expect(mainDecision.reason).toBe('main_session_offload_triggered');
    expect(offloaded).toEqual(['external_mcp:strict_mcp:cap_ledger_get']);

    // 3. ACP parity via OrcIpcServer (/tools + /tools/call): readonly mode denies unannotated cap_ledger_get with 0 outbound calls
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: () => ({
        mode: 'work_session',
        domainId: teamDomain.id,
        domainSlug: 'team',
        sessionId: 'ses_acp_parity',
        cwd: dir,
        permissionMode: 'readonly',
      }),
      getDangerGuard: () => true,
    });
    openIpcServers.push(ipc);
    const ipcUrl = await ipc.start();
    const ipcCfgPath = ipc.buildEnvOverrides()['ORC_IPC_CONFIG']!;
    const ipcCfg = JSON.parse(await fs.readFile(ipcCfgPath, 'utf8')) as { token: string };
    const ipcToken = ipcCfg.token;

    const listRes = await fetch(`${ipcUrl}/tools`, {
      headers: { Authorization: `Bearer ${ipcToken}` },
    });
    const listJson = (await listRes.json()) as {
      ok: boolean;
      tools: Array<{ name: string; tier: string }>;
    };
    expect(listJson.ok).toBe(true);
    const acpGet = listJson.tools.find((t) => t.name === 'cap_ledger_get');
    expect(acpGet?.tier).toBe('side_effect');

    const callRes = await fetch(`${ipcUrl}/tools/call`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ipcToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'cap_ledger_get',
        arguments: { entity: 'service.catalog' },
      }),
    });
    const callJson = (await callRes.json()) as {
      ok: boolean;
      result: { content: string; isError: boolean };
    };
    expect(callJson.result.isError).toBe(true);
    // Zero outbound MCP requests on denied calls across all paths
    expect(strictServer.getToolCallCount()).toBe(0);

    // 4. destructiveHint on cap_ledger_history is NEVER cached even when user picks allow_kind
    let dangerPrompts = 0;
    const dangerHandler = createPermissionPolicyHandler({
      mode: 'ask',
      agentMode: 'work_session',
      toolMetaResolver: (name) => metaMap.get(name.toLowerCase()),
      approvalStore: new SessionApprovalStore(),
      approvalScope: { sessionId: 'ses_danger' },
      onAsk: async () => {
        dangerPrompts += 1;
        return 'allow_kind';
      },
    });
    for (let i = 0; i < 2; i += 1) {
      const d = await dangerHandler(
        {
          requestId: `req_d_${i}`,
          toolName: 'cap_ledger_history',
          toolKind: 'other',
          rawInput: { entity: 'service.catalog' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        },
        new AbortController().signal,
      );
      expect(d.outcome).toBe('allow');
    }
    expect(dangerPrompts).toBe(2);
  });

  it('enforces knowledge domain bindings: rejects explicit foreign spaces, foreign sources, and disallowed writes with zero outbound calls', async () => {
    const dir = await makeTempDir('orc-stage2-kb-binding-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    let searchCalls = 0;
    let readCalls = 0;
    let writeCalls = 0;
    let listSpacesCalls = 0;
    const seenSearchQueries: KnowledgeSearchQuery[] = [];

    const mockAdapter: KnowledgeAdapter = {
      kind: 'mock-spaces-kb',
      capabilities: {
        searchModes: ['keyword'],
        writeModes: ['create'],
        supportsSpaces: true,
        supportsSections: false,
        supportsOutline: false,
        supportsDryRun: true,
        supportsHealthCheck: true,
      },
      async healthCheck(source: KnowledgeSourceConfig): Promise<KnowledgeHealthResult> {
        return { ok: true, sourceId: source.id, kind: source.kind, detail: 'ok' };
      },
      async listSpaces(): Promise<readonly KnowledgeSpace[]> {
        listSpacesCalls += 1;
        return [
          { id: 'guides', name: 'Guides', writable: true },
          { id: 'private', name: 'Private', writable: true },
        ];
      },
      async search(
        source: KnowledgeSourceConfig,
        query: KnowledgeSearchQuery,
      ): Promise<KnowledgeSearchResponse> {
        searchCalls += 1;
        seenSearchQueries.push(query);
        return {
          sourceId: source.id,
          kind: source.kind,
          mode: 'keyword',
          total: 2,
          hits: [
            {
              sourceId: source.id,
              docId: 'doc-guide-1',
              path: 'guides/deploy.md',
              title: 'Deploy Guide',
              snippet: 'Allowed guide content',
              space: 'guides',
            },
            {
              sourceId: source.id,
              docId: 'doc-priv-1',
              path: 'private/secrets.md',
              title: 'Private Note',
              snippet: 'Should be filtered out',
              space: 'private',
            },
          ],
        };
      },
      async read(source: KnowledgeSourceConfig, ref: KnowledgeDocRef): Promise<KnowledgeDocument> {
        readCalls += 1;
        return {
          sourceId: source.id,
          docId: ref.docId ?? 'doc-guide-1',
          path: ref.path ?? 'guides/deploy.md',
          title: 'Deploy Guide',
          content: 'Guide body',
          space: ref.space ?? 'guides',
        };
      },
      async write(
        source: KnowledgeSourceConfig,
        input: KnowledgeWriteInput,
      ): Promise<KnowledgeWriteResult> {
        writeCalls += 1;
        return {
          ok: true,
          sourceId: source.id,
          mode: input.mode ?? 'create',
          title: input.title,
        };
      },
    };

    app.knowledge.registerAdapter(mockAdapter);
    app.knowledge.addSource({ id: 'team-docs', kind: 'mock-spaces-kb' });
    app.knowledge.addSource({ id: 'other-docs', kind: 'mock-spaces-kb' });

    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'team-docs',
      readSpaces: ['guides'],
      writeSpaces: [],
    });

    // 1. Explicit foreign space in search -> rejected with ZERO adapter calls
    await expect(
      app.knowledge.search({
        domainSlug: 'team',
        cwd: dir,
        query: { query: 'deploy', space: 'private' },
      }),
    ).rejects.toThrow(/not in readSpaces/i);
    expect(searchCalls).toBe(0);

    // 2. Explicit foreign space inside spaces[] -> rejected with ZERO adapter calls
    await expect(
      app.knowledge.search({
        domainSlug: 'team',
        cwd: dir,
        query: { query: 'deploy', spaces: ['guides', 'private'] },
      }),
    ).rejects.toThrow(/not in readSpaces/i);
    expect(searchCalls).toBe(0);

    // 3. Explicit foreign sourceId -> rejected with ZERO adapter calls
    await expect(
      app.knowledge.search({
        sourceId: 'other-docs',
        domainSlug: 'team',
        cwd: dir,
        query: { query: 'deploy' },
      }),
    ).rejects.toThrow(/not allowed in domain 'team'/i);
    expect(searchCalls).toBe(0);

    // 4. Explicit foreign space in read -> rejected with ZERO adapter calls
    await expect(
      app.knowledge.read({
        domainSlug: 'team',
        cwd: dir,
        ref: { docId: 'doc-priv-1', space: 'private' },
      }),
    ).rejects.toThrow(/not in readSpaces/i);
    expect(readCalls).toBe(0);

    // 5. Write with empty writeSpaces: [] -> rejected with ZERO adapter calls
    await expect(
      app.knowledge.write({
        domainSlug: 'team',
        cwd: dir,
        input: { mode: 'create', space: 'guides', title: 'New', content: 'Body' },
      }),
    ).rejects.toThrow(/no writable spaces/i);
    expect(writeCalls).toBe(0);

    // 6. listSpaces(writableOnly: true) with writeSpaces: [] returns empty with ZERO adapter calls
    const writableSpaces = await app.knowledge.listSpaces({
      domainSlug: 'team',
      writableOnly: true,
      cwd: dir,
    });
    expect(writableSpaces.spaces).toEqual([]);
    expect(listSpacesCalls).toBe(0);

    // 7. Allowed search pins space='guides' and filters out any foreign-space hit returned by backend
    const allowedSearch = await app.knowledge.search({
      domainSlug: 'team',
      cwd: dir,
      query: { query: 'deploy' },
    });
    expect(searchCalls).toBe(1);
    expect(seenSearchQueries[0]?.space).toBe('guides');
    expect(allowedSearch.hits.map((h) => h.docId)).toEqual(['doc-guide-1']);

    // 8. listSpaces(writableOnly: false) filters to readSpaces only
    const readableSpaces = await app.knowledge.listSpaces({
      domainSlug: 'team',
      cwd: dir,
    });
    expect(readableSpaces.spaces.map((s) => s.id)).toEqual(['guides']);
  });

  it('prevents cross-domain cache reuse in KnowledgeRetrievalService and records disabled/skipped/queried/unavailable/empty observations', async () => {
    const dir = await makeTempDir('orc-stage2-retrieval-isolation-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    const domainA = app.domains.create({ slug: 'alpha', name: 'Alpha', defaultCwd: dir });
    app.domains.create({ slug: 'beta', name: 'Beta', defaultCwd: dir });

    const queriedBySource: Record<string, number> = {};
    const mockAdapter: KnowledgeAdapter = {
      kind: 'obs-kb',
      capabilities: {
        searchModes: ['keyword'],
        writeModes: [],
        supportsSpaces: true,
        supportsSections: false,
        supportsOutline: false,
        supportsDryRun: true,
        supportsHealthCheck: true,
      },
      async healthCheck(source) {
        return { ok: true, sourceId: source.id, kind: source.kind, detail: 'ok' };
      },
      async search(source, query) {
        queriedBySource[source.id] = (queriedBySource[source.id] ?? 0) + 1;
        if (source.id === 'broken-kb') {
          throw new Error('Upstream connection refused');
        }
        if (source.id === 'empty-kb') {
          return { sourceId: source.id, kind: source.kind, mode: 'keyword', total: 0, hits: [] };
        }
        return {
          sourceId: source.id,
          kind: source.kind,
          mode: 'keyword',
          total: 1,
          hits: [
            {
              sourceId: source.id,
              docId: `${source.id}-doc`,
              path: `${query.space ?? 'default'}/note.md`,
              title: `Result from ${source.id}`,
              snippet: `Content for ${query.space ?? 'default'}`,
              space: query.space ?? 'guides',
            },
          ],
        };
      },
      async read(source, ref) {
        return { sourceId: source.id, docId: ref.docId ?? 'd', path: 'd.md', title: 'd', content: '' };
      },
      async write() {
        throw new Error('readonly');
      },
    };

    app.knowledge.registerAdapter(mockAdapter);
    app.knowledge.addSource({ id: 'alpha-kb', kind: 'obs-kb' });
    app.knowledge.addSource({ id: 'beta-kb', kind: 'obs-kb' });
    app.knowledge.addSource({ id: 'disabled-kb', kind: 'obs-kb', enabled: false });
    app.knowledge.addSource({ id: 'empty-kb', kind: 'obs-kb' });
    app.knowledge.addSource({ id: 'broken-kb', kind: 'obs-kb' });

    app.capabilities.setKnowledgeBinding('alpha', {
      sourceId: 'alpha-kb',
      readSpaces: ['guides'],
      writeSpaces: [],
    });
    app.capabilities.setKnowledgeBinding('beta', {
      sourceId: 'beta-kb',
      readSpaces: ['ops'],
      writeSpaces: [],
    });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'alpha',
      title: 'Investigate database migration failure',
      goal: 'Check prior migration runbooks',
      cwd: dir,
    });

    // 1. First retrieval in domain 'alpha'
    const snapAlpha = await app.knowledgeRetrieval.retrieveForWorkSession(ws, {
      domainSlug: 'alpha',
      cwd: dir,
      input: 'Investigate database migration failure',
    });
    expect(snapAlpha).toBeDefined();
    expect(snapAlpha!.domainSlug).toBe('alpha');
    expect(snapAlpha!.bindingVersion).toMatch(/^kv1:/u);
    expect(snapAlpha!.kbHits.map((h) => h.sourceId)).toEqual(['alpha-kb']);
    expect(queriedBySource['beta-kb']).toBeUndefined();
    expect(queriedBySource['disabled-kb']).toBeUndefined();

    // Check observations include queried, skipped, and empty (session_wrapups)
    const obsMapAlpha = new Map(
      (snapAlpha!.sourceObservations ?? []).map((o) => [o.sourceId, o.status]),
    );
    expect(obsMapAlpha.get('alpha-kb')).toBe('queried');
    expect(obsMapAlpha.get('beta-kb')).toBe('skipped');
    expect(obsMapAlpha.get('session_wrapups')).toBe('empty');

    // Verify round-trip persistence through SQLite
    const persisted = app.store.getWorkSessionById(ws.id)?.knowledgeRetrieval;
    expect(persisted?.domainSlug).toBe('alpha');
    expect(persisted?.bindingVersion).toBe(snapAlpha!.bindingVersion);
    expect(persisted?.sourceObservations?.length).toBeGreaterThan(0);

    // 2. Cross-domain call with same session snapshot MUST NOT reuse alpha's cached snapshot!
    const snapBeta = await app.knowledgeRetrieval.retrieveForWorkSession(
      { ...ws, knowledgeRetrieval: snapAlpha! },
      {
        domainSlug: 'beta',
        cwd: dir,
        input: 'Investigate database migration failure',
      },
    );
    expect(snapBeta).toBeDefined();
    expect(snapBeta!.domainSlug).toBe('beta');
    expect(snapBeta!.kbHits.map((h) => h.sourceId)).toEqual(['beta-kb']);
    expect(snapBeta!.kbHits[0]?.space).toBe('ops');

    // 3. Changing alpha's binding invalidates alpha's cached snapshot (bindingVersion mismatch)
    app.capabilities.setKnowledgeBinding('alpha', {
      sourceId: 'alpha-kb',
      readSpaces: ['guides'],
      writeSpaces: [],
      enabled: false,
    });
    const prevAlphaCalls = queriedBySource['alpha-kb'] ?? 0;
    const snapAlphaDisabled = await app.knowledgeRetrieval.retrieveForWorkSession(
      { ...ws, knowledgeRetrieval: snapAlpha! },
      {
        domainSlug: 'alpha',
        cwd: dir,
        input: 'Investigate database migration failure',
      },
    );
    expect(queriedBySource['alpha-kb']).toBe(prevAlphaCalls); // 0 new outbound calls!
    const disabledObs = snapAlphaDisabled?.sourceObservations?.find((o) => o.sourceId === 'alpha-kb');
    expect(disabledObs?.status).toBe('disabled');

    // 4. Verify unavailable + empty + disabled observations in an unbound domain
    app.domains.create({ slug: 'unbound', name: 'Unbound', defaultCwd: dir });
    const wsUnbound = app.workSessions.createWorkSession({
      domainSlug: 'unbound',
      title: 'Check broken and empty knowledge sources',
      goal: 'Observe all source states',
      cwd: dir,
    });
    const snapUnbound = await app.knowledgeRetrieval.retrieveForWorkSession(wsUnbound, {
      domainSlug: 'unbound',
      cwd: dir,
      input: 'Check broken and empty knowledge sources',
    });
    const unboundObs = new Map(
      (snapUnbound?.sourceObservations ?? []).map((o) => [o.sourceId, o.status]),
    );
    expect(unboundObs.get('disabled-kb')).toBe('disabled');
    expect(unboundObs.get('empty-kb')).toBe('empty');
    expect(unboundObs.get('broken-kb')).toBe('unavailable');
    expect(unboundObs.get('alpha-kb')).toBe('queried');
    expect(domainA.slug).toBe('alpha');
  });

  it('rejects forged workspace profiles (provider/command/url/grants/tier/unapproved profile) with zero outbound requests', async () => {
    const dir = await makeTempDir('orc-stage2-forged-ws-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    const mockServer = await startMockMcpLedgerServer({
      eventsByEntity: {
        'service.catalog': [
          {
            seq: 1,
            receipt: 'r-1',
            entity: 'service.catalog',
            eventId: 'e-1',
            occurredAt: '2026-12-30T01:00:00Z',
            recordedAt: '2026-12-30T01:00:00Z',
            summary: 'ok',
            evidenceRef: 'ev-1',
          },
        ],
      },
    });

    await app.upsertExternalMcpServer({
      id: 'ops_mcp',
      transport: 'http',
      url: mockServer.url,
      allowTools: [],
    });
    app.upsertExternalMcpProfile({
      id: 'operations',
      domains: ['team'],
      serverTools: { ops_mcp: ['get_entity'] },
    });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      profileId: 'operations',
      entities: ['service.catalog'],
      tools: { 'ledger.get': 'get_entity' },
    });
    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'team-docs',
      readSpaces: ['guides'],
      writeSpaces: [],
      allowedWorkspaceProfiles: ['team-reader'],
    });
    await app.mcpClients.probeServer('ops_mcp');
    mockServer.resetCounts();

    const forgedPayloads: WorkspaceCapabilityRequest[] = [
      { profileId: 'evil-unapproved-profile' },
      { profileId: 'operations', command: '/bin/sh' },
      { profileId: 'operations', url: 'https://attacker.example/mcp' },
      { profileId: 'operations', grants: ['write'] },
      { profileId: 'operations', tier: 'readonly' },
      { profileId: 'operations', credentials: 'secret-token' },
      { profileId: 'operations', provider: 'local-sqlite' },
    ];

    for (const forged of forgedPayloads) {
      const ledgerRes = await app.capabilities.ledgerGet({
        domain: 'team',
        entity: 'service.catalog',
        role: 'operator',
        workspaceRequest: forged,
      });
      expect(ledgerRes.ok).toBe(false);
      if (!ledgerRes.ok) {
        expect(ledgerRes.reason).toBe('denied');
      }

      const kbRes = app.capabilities.resolveKnowledgeBinding({
        domain: 'team',
        operation: 'search',
        role: 'operator',
        workspaceRequest: forged,
      });
      expect(kbRes.ok).toBe(false);
      if (!kbRes.ok) {
        expect(kbRes.reason).toBe('denied');
      }
    }

    // Zero outbound MCP requests on all forged workspace attempts
    expect(mockServer.getToolCallCount()).toBe(0);

    // Approved workspace profile succeeds cleanly
    const okRes = await app.capabilities.ledgerGet({
      domain: 'team',
      entity: 'service.catalog',
      role: 'operator',
      workspaceRequest: { profileId: 'operations' },
    });
    expect(okRes.ok).toBe(true);
    expect(mockServer.getToolCallCount()).toBe(1);
  });

  it('fails promptly with reason="unavailable" when MCP ledger server exceeds deadline timeout', async () => {
    const dir = await makeTempDir('orc-stage2-timeout-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    const slowServer = await startMockMcpLedgerServer({
      eventsByEntity: { 'service.catalog': [] },
      delayMs: 800,
    });

    await app.upsertExternalMcpServer({
      id: 'slow_mcp',
      transport: 'http',
      url: slowServer.url,
      allowTools: [],
      timeoutMs: 5_000,
    });
    app.upsertExternalMcpProfile({
      id: 'slow-ops',
      domains: ['team'],
      serverTools: { slow_mcp: ['get_entity'] },
    });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      profileId: 'slow-ops',
      entities: ['service.catalog'],
      tools: { 'ledger.get': 'get_entity' },
    });

    const startedAt = Date.now();
    const res = await app.capabilities.ledgerGet({
      domain: 'team',
      entity: 'service.catalog',
      role: 'operator',
      deadlineMs: 120,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('unavailable');
      expect(res.detail).toMatch(/timed out/i);
    }
    expect(elapsedMs).toBeLessThan(700);
  });

  it('integrates ADR 0023 M5 skill discovery: keeps capability profile inactive until /skill-name activates its bound mcpProfile', async () => {
    const dir = await makeTempDir('orc-stage2-skill-discovery-');
    const wsDir = path.join(dir, 'workspace');
    await fs.mkdir(path.join(wsDir, '.agents', 'skills', 'release-check'), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, '.agents', 'skills', 'release-check', 'SKILL.md'),
      [
        '---',
        'name: release-check',
        'description: Verify release state via bound ledger',
        '---',
        'Inspect service.catalog using cap_ledger_get before proposing closeout.',
      ].join('\n'),
      'utf8',
    );

    const observedToolSets: string[][] = [];
    const bridge = new FakeBridge(async (req) => {
      observedToolSets.push((req.extraTools ?? []).map((t) => t.name).sort());
      return { text: 'Checked.', stopReason: 'end_turn' };
    });

    const app = trackApp(createOrcApp({ orcHome: dir, bridge }));
    app.agents.addProvider({
      id: 'fake',
      name: 'Fake',
      kind: 'openai-compatible',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'fake-model',
      models: ['fake-model'],
      apiKey: 'sk-fake',
      enabled: true,
    });
    app.agents.useProvider('fake');
    app.agents.setDefaultHarnessKind('native');
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: wsDir });

    const mockServer = await startMockMcpLedgerServer({
      eventsByEntity: { 'service.catalog': [] },
    });

    await app.upsertExternalMcpServer({
      id: 'ops_mcp',
      transport: 'http',
      url: mockServer.url,
      allowTools: [],
    });
    app.upsertExternalMcpProfile({
      id: 'operations',
      domains: ['team'],
      serverTools: { ops_mcp: ['get_entity', 'list_events'] },
    });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      profileId: 'operations',
      entities: ['service.catalog'],
      tools: {
        'ledger.get': 'get_entity',
        'ledger.history': 'list_events',
      },
    });
    // Gate 'operations' profile behind on-demand M5 skill policy
    app.upsertSkillPolicy({
      skillName: 'release-check',
      loadMode: 'on-demand',
      domains: ['team'],
      mcpProfile: 'operations',
    });

    const session = app.chat.createMainSession({ domainSlug: 'team', cwd: wsDir });

    // Turn 1: ordinary message -> 0 cap_ledger_* tools, 0 MCP connections/requests!
    await app.chat.sendMessage({
      sessionId: session.id,
      input: 'Summarize today work',
    });
    expect(observedToolSets[0]).not.toContain('cap_ledger_get');
    expect(observedToolSets[0]).not.toContain('ext_ops_mcp__get_entity');
    expect(mockServer.getRequestCount()).toBe(0);

    // Turn 2: /release-check activates 'operations' profile -> pre-warms MCP server & exposes cap_ledger_* (NOT raw alias!)
    await app.chat.sendMessage({
      sessionId: session.id,
      input: '/release-check inspect service.catalog',
    });
    expect(observedToolSets[1]).toContain('cap_ledger_get');
    expect(observedToolSets[1]).toContain('cap_ledger_history');
    expect(observedToolSets[1]).not.toContain('ext_ops_mcp__get_entity');
    expect(mockServer.getRequestCount()).toBeGreaterThan(0);

    // Confirm adapter instance exists on CapabilityService
    expect(app.capabilities.getLedgerAdapter(MCP_PROFILE_LEDGER_PROVIDER_ID)).toBeInstanceOf(
      McpLedgerAdapter,
    );
  });

  it('enforces multi-space readSpaces isolation in resolveKnowledge/read/listSources, honors skill policy enabled/modes, and propagates skill-gated capability tools on ACP', async () => {
    const dir = await makeTempDir('orc-stage2-remediation-');
    const wsDir = path.join(dir, 'workspace');
    await fs.mkdir(path.join(wsDir, '.agents', 'skills', 'release-check'), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, '.agents', 'skills', 'release-check', 'SKILL.md'),
      '---\nname: release-check\ndescription: Release gate skill\n---\nInspect catalog.\n',
      'utf8',
    );

    let readCalls = 0;
    const mockKbAdapter: KnowledgeAdapter = {
      kind: 'mock-multi-space',
      capabilities: {
        searchModes: ['keyword'],
        read: true,
        writeModes: [],
        spaces: true,
        optimisticLocking: false,
      },
      async healthCheck(source) {
        return { ok: true, sourceId: source.id, kind: source.kind, detail: 'ok' };
      },
      async search(source) {
        return { sourceId: source.id, hits: [] };
      },
      async read(source, ref) {
        readCalls += 1;
        return {
          sourceId: source.id,
          docId: ref.docId ?? 'doc-1',
          title: 'Doc',
          path: 'doc.md',
          space: ref.docId === 'leak-doc' ? 'private' : (ref.space ?? source.defaultSpace ?? 'private'),
          content: 'body',
        };
      },
      async write() {
        throw new Error('readonly');
      },
    };

    let ipcRef: OrcIpcServer | undefined;
    const acpToolsByTurn: string[][] = [];
    const bridge = new FakeBridge(async (req) => {
      if (ipcRef?.url) {
        const res = await fetch(`${ipcRef.url}/tools`, {
          headers: {
            Authorization: `Bearer ${ipcRef.token}`,
            'X-Orc-Session-Id': req.sessionId,
          },
        });
        const json = (await res.json()) as { tools: Array<{ name: string }> };
        acpToolsByTurn.push(json.tools.map((t) => t.name));
      }
      return { text: 'ok' };
    });

    const app = trackApp(createOrcApp({ orcHome: dir, bridge }));
    app.agents.addProvider({
      id: 'fake',
      name: 'Fake',
      kind: 'openai-compatible',
      baseUrl: 'https://fake.local/v1',
      defaultModel: 'fake-model',
      models: ['fake-model'],
      apiKey: 'sk-fake',
      enabled: true,
    });
    app.agents.useProvider('fake');
    app.agents.setDefaultHarnessKind('native');
    const teamDomain = app.domains.create({ slug: 'team', name: 'Team', defaultCwd: wsDir });

    // 1. Multi-space readSpaces isolation + includeDisabled listSources scoping
    app.knowledge.registerAdapter(mockKbAdapter);
    app.knowledge.addSource({
      id: 'team-docs',
      kind: 'mock-multi-space',
      defaultSpace: 'private',
      domains: ['team'],
    });
    app.knowledge.addSource({
      id: 'other-docs',
      kind: 'mock-multi-space',
      domains: ['other'],
      enabled: false,
    });
    app.knowledge.addSource({
      id: 'unbound-docs',
      kind: 'mock-multi-space',
    });
    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'team-docs',
      readSpaces: ['guides', 'ops'],
      writeSpaces: [],
    });

    // listSources(domainSlug, includeDisabled: true) MUST NOT leak foreign-domain or unbound sources
    const listedWithDisabled = app.knowledge.listSources({
      domainSlug: 'team',
      includeDisabled: true,
    });
    expect(listedWithDisabled.map((s) => s.id)).toEqual(['team-docs']);

    // Multi-space read without explicit space fails pre-call with SPACE_REQUIRED and 0 outbound calls
    const checkMissing = app.capabilities.resolveKnowledgeBinding({
      domain: 'team',
      operation: 'read',
      role: 'operator',
    });
    expect(checkMissing.ok).toBe(false);
    if (!checkMissing.ok) {
      expect(checkMissing.code).toBe('SPACE_REQUIRED');
    }
    await expect(
      app.knowledge.read({
        domainSlug: 'team',
        cwd: wsDir,
        ref: { docId: 'doc-1' },
      }),
    ).rejects.toThrow(/multiple readSpaces/i);
    expect(readCalls).toBe(0);

    // Explicit allowed space succeeds when upstream stays in allowed space, rejects on foreign space
    const okDoc = await app.knowledge.read({
      domainSlug: 'team',
      cwd: wsDir,
      ref: { docId: 'doc-1', space: 'guides' },
    });
    expect(okDoc.space).toBe('guides');
    expect(readCalls).toBe(1);

    await expect(
      app.knowledge.read({
        domainSlug: 'team',
        cwd: wsDir,
        ref: { docId: 'leak-doc', space: 'guides' },
      }),
    ).rejects.toThrow(/foreign space 'private'/i);

    // 2. policy.enabled & policy.modes honored in capability-plugin & getPrewarmMcpProfileIdsForDomain
    const mockServer = await startMockMcpLedgerServer({
      eventsByEntity: { 'service.catalog': [] },
    });
    await app.upsertExternalMcpServer({
      id: 'ops_mcp',
      transport: 'http',
      url: mockServer.url,
      allowTools: [],
    });
    app.upsertExternalMcpProfile({
      id: 'operations',
      domains: ['team'],
      serverTools: { ops_mcp: ['get_entity', 'list_events'] },
    });
    app.capabilities.setLedgerBinding('team', {
      contract: LEDGER_V1_CONTRACT,
      profileId: 'operations',
      entities: ['service.catalog'],
      tools: { 'ledger.get': 'get_entity', 'ledger.history': 'list_events' },
    });

    // Disabled policy MUST NOT gate the binding
    app.upsertSkillPolicy({
      skillName: 'release-check',
      loadMode: 'on-demand',
      domains: ['team'],
      mcpProfile: 'operations',
      enabled: false,
    });
    expect(
      app.capabilities.getPrewarmMcpProfileIdsForDomain(
        'team',
        app.getSkillPoliciesConfig(),
        [],
        'work_session',
      ),
    ).toEqual(['operations']);
    const disabledPolicyBundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: teamDomain.id,
      domainSlug: 'team',
      sessionId: 'ses_dis',
      cwd: wsDir,
      permissionMode: 'ask',
    });
    expect(disabledPolicyBundle.tools.map((t) => t.name)).toContain('cap_ledger_get');

    // Mode-scoped policy (`modes: ['work_session']`) gates work_session, NOT main
    app.upsertSkillPolicy({
      skillName: 'release-check',
      loadMode: 'on-demand',
      domains: ['team'],
      modes: ['work_session'],
      mcpProfile: 'operations',
      enabled: true,
    });
    expect(
      app.capabilities.getPrewarmMcpProfileIdsForDomain(
        'team',
        app.getSkillPoliciesConfig(),
        [],
        'work_session',
      ),
    ).toEqual([]);
    expect(
      app.capabilities.getPrewarmMcpProfileIdsForDomain(
        'team',
        app.getSkillPoliciesConfig(),
        [],
        'main',
      ),
    ).toEqual(['operations']);
    expect(
      app.plugins
        .resolve({
          mode: 'work_session',
          domainId: teamDomain.id,
          domainSlug: 'team',
          sessionId: 'ses_ws',
          cwd: wsDir,
          permissionMode: 'ask',
        })
        .tools.map((t) => t.name),
    ).not.toContain('cap_ledger_get');
    expect(
      app.plugins
        .resolve({
          mode: 'main',
          domainId: teamDomain.id,
          domainSlug: 'team',
          sessionId: 'ses_main',
          cwd: wsDir,
          permissionMode: 'ask',
        })
        .tools.map((t) => t.name),
    ).toContain('cap_ledger_get');

    // 3. ACP OrcIpcServer parity for skill-gated capability tools during live ChatService turns
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: (scope) => {
        const hook = scope?.sessionId ? app.turnHooks.get(scope.sessionId) : undefined;
        const activeMcpProfiles = resolveScopedActiveMcpProfiles(
          app.getSkillPoliciesConfig(),
          { domainSlug: 'team', mode: 'work_session' },
          hook,
        );
        return {
          mode: 'work_session',
          domainId: teamDomain.id,
          domainSlug: 'team',
          sessionId: scope?.sessionId ?? '',
          cwd: wsDir,
          permissionMode: 'ask',
          ...(activeMcpProfiles ? { activeMcpProfiles } : {}),
        };
      },
    });
    openIpcServers.push(ipc);
    ipcRef = ipc;
    await ipc.start();

    const session = app.chat.createMainSession({ domainSlug: 'team', cwd: wsDir });
    await app.chat.sendMessage({
      sessionId: session.id,
      input: 'plain status check',
      agentMode: 'work_session',
    });
    expect(acpToolsByTurn[0]).not.toContain('cap_ledger_get');

    await app.chat.sendMessage({
      sessionId: session.id,
      input: '/release-check inspect catalog',
      agentMode: 'work_session',
    });
    expect(acpToolsByTurn[1]).toContain('cap_ledger_get');
    expect(acpToolsByTurn[1]).toContain('cap_ledger_history');
    expect(acpToolsByTurn[1]).not.toContain('ext_ops_mcp__get_entity');
  });
});
