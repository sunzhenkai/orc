import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpKbKnowledgeAdapter } from '../src/adapters/knowledge/http-kb-adapter.js';
import {
  McpKbKnowledgeAdapter,
  type McpKbToolCallRequest,
  type McpKbToolCaller,
} from '../src/adapters/knowledge/mcp-kb-adapter.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { runCliEntrypoint } from '../src/cli/bin.js';
import { executeKbSlashCommand } from '../src/cli/kb-wrap-commands.js';
import {
  isBuiltinKnowledgeProviderKind,
  isKnowledgeProviderKind,
  KNOWLEDGE_PROVIDER_KINDS,
  parseKnowledgeProviderKindStrict,
  type KnowledgeAdapter,
  type KnowledgeProviderKind,
} from '../src/domain/knowledge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openServers: Array<http.Server | https.Server> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackApp(app: OrcApp): OrcApp {
  openApps.push(app);
  return app;
}

async function listenHttp(
  handler: http.RequestListener,
): Promise<{ readonly server: http.Server; readonly url: string; readonly port: number }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP server');
  return { server, url: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

async function generateEphemeralTlsCerts(dir: string): Promise<{
  readonly caCertPath: string;
  readonly serverKeyPem: string;
  readonly serverCertPem: string;
}> {
  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.crt');
  const srvKey = path.join(dir, 'server.key');
  const srvCsr = path.join(dir, 'server.csr');
  const srvCert = path.join(dir, 'server.crt');
  const extFile = path.join(dir, 'server.ext');

  await fs.writeFile(
    extFile,
    [
      'authorityKeyIdentifier=keyid,issuer',
      'basicConstraints=CA:FALSE',
      'keyUsage = digitalSignature, keyEncipherment',
      'subjectAltName = @alt_names',
      '[alt_names]',
      'IP.1 = 127.0.0.1',
      'DNS.1 = localhost',
    ].join('\n'),
    'utf8',
  );

  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      caKey,
      '-out',
      caCert,
      '-days',
      '1',
      '-subj',
      '/CN=Orc Test Root CA',
    ],
    { stdio: 'ignore' },
  );
  execFileSync(
    'openssl',
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      srvKey,
      '-out',
      srvCsr,
      '-subj',
      '/CN=127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      srvCsr,
      '-CA',
      caCert,
      '-CAkey',
      caKey,
      '-CAcreateserial',
      '-out',
      srvCert,
      '-days',
      '1',
      '-extfile',
      extFile,
    ],
    { stdio: 'ignore' },
  );

  return {
    caCertPath: caCert,
    serverKeyPem: await fs.readFile(srvKey, 'utf8'),
    serverCertPem: await fs.readFile(srvCert, 'utf8'),
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    await app.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  process.exitCode = 0;
  vi.restoreAllMocks();
});

describe('ADR 0023 M2 — Open KnowledgeProviderKind, Lossless Config Preservation, http-kb & mcp-kb', () => {
  it('widens KnowledgeProviderKind to open string while preserving built-in defaults and strict validation', () => {
    expect(KNOWLEDGE_PROVIDER_KINDS).toEqual(['llmwiki', 'local-markdown', 'http-kb', 'mcp-kb']);
    expect(isBuiltinKnowledgeProviderKind('llmwiki')).toBe(true);
    expect(isBuiltinKnowledgeProviderKind('local-markdown')).toBe(true);
    expect(isBuiltinKnowledgeProviderKind('http-kb')).toBe(true);
    expect(isBuiltinKnowledgeProviderKind('mcp-kb')).toBe(true);
    expect(isBuiltinKnowledgeProviderKind('custom-graph-kb')).toBe(false);

    const customKind: KnowledgeProviderKind = 'custom-graph-kb';
    expect(isKnowledgeProviderKind(customKind)).toBe(true);
    expect(parseKnowledgeProviderKindStrict('custom-graph-kb')).toBe('custom-graph-kb');
    expect(parseKnowledgeProviderKindStrict('markdown')).toBe('local-markdown');
    expect(parseKnowledgeProviderKindStrict('http')).toBe('http-kb');
    expect(parseKnowledgeProviderKindStrict('mcp')).toBe('mcp-kb');
    expect(() => parseKnowledgeProviderKindStrict('bad kind with spaces!')).toThrow(
      /Invalid knowledge provider kind/i,
    );
  });

  it('losslessly preserves unrecognized kind entries and unknown fields across registry mutations and surfaces clear diagnostics', async () => {
    const orcHome = await makeTempDir('orc-m2-lossless-');
    const mdDir = await makeTempDir('orc-m2-md-');
    await fs.writeFile(path.join(mdDir, 'guide.md'), '# Guide\n\nLocal notes.\n', 'utf8');

    const app = trackApp(createOrcApp({ orcHome }));

    const unknownRecord = {
      id: 'vendor-graph',
      name: 'Future Graph KB',
      kind: 'custom-graph-kb',
      enabled: true,
      visibility: 'private',
      baseUrl: 'https://graph.example.invalid',
      config: {
        collection: 'ops-v2',
        nested: { depth: 3 },
      },
      vendorSpecificFlag: 'preserve-me-verbatim',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const seedRegistry = {
      defaultSourceId: 'vendor-graph',
      registryMetaVersion: 99,
      sources: [unknownRecord],
    };
    app.store.setSetting('knowledge_registry', seedRegistry);

    // Mutate unrelated sources: add local-markdown, update it, add & remove another source
    app.knowledge.addSource({
      id: 'local-notes',
      kind: 'local-markdown',
      rootDir: mdDir,
    });
    app.knowledge.updateSource('local-notes', { name: 'Local Notes Updated' });
    app.knowledge.addSource({
      id: 'temp-http',
      kind: 'http-kb',
      baseUrl: 'https://kb.example.invalid',
    });
    expect(app.knowledge.removeSource('temp-http')).toBe(true);

    // Verify unknown kind record and top-level extra metadata are preserved verbatim
    const storedRaw = app.store.getSetting<Record<string, unknown>>('knowledge_registry');
    expect(storedRaw?.['registryMetaVersion']).toBe(99);
    const storedSources = storedRaw?.['sources'] as Array<Record<string, unknown>>;
    const preservedUnknown = storedSources.find((s) => s['id'] === 'vendor-graph');
    expect(preservedUnknown).toEqual(unknownRecord);

    // healthCheck does NOT crash and returns clear diagnostic for unknown kind + ok for local-markdown
    const health = await app.knowledge.healthCheck({ cwd: mdDir });
    const unknownHealth = health.find((h) => h.sourceId === 'vendor-graph');
    const localHealth = health.find((h) => h.sourceId === 'local-notes');
    expect(unknownHealth?.ok).toBe(false);
    expect(unknownHealth?.detail).toMatch(/No adapter registered.*custom-graph-kb/i);
    expect(unknownHealth?.error).toMatch(/Unregistered knowledge provider kind/i);
    expect(localHealth?.ok).toBe(true);

    // getSanitizedConfigSnapshot surfaces adapterRegistered & status cleanly
    const snapshot = app.knowledge.getSanitizedConfigSnapshot('personal') as {
      items: Array<Record<string, unknown>>;
    };
    const snapUnknown = snapshot.items.find((i) => i['id'] === 'vendor-graph');
    expect(snapUnknown?.['adapterRegistered']).toBe(false);
    expect(snapUnknown?.['status']).toBe('adapter_missing');
    expect(String(snapUnknown?.['diagnostic'] ?? '')).toMatch(/preserved losslessly/i);

    // Search without explicit sourceId skips unavailable kind gracefully and searches working local-markdown
    const searchRes = await app.knowledge.search({
      cwd: mdDir,
      query: { query: 'Local notes' },
    });
    expect(searchRes.hits).toHaveLength(1);
    expect(searchRes.hits[0]!.sourceId).toBe('local-notes');

    // kb_list_sources plugin tool handles unknown kind gracefully without throwing
    const resolvedTools = app.plugins.resolve({
      mode: 'work_session',
      domainId: app.domains.getActive().id,
      domainSlug: app.domains.getActive().slug,
      sessionId: 'ses_test',
      cwd: mdDir,
      permissionMode: 'ask',
    }).tools;
    const listTool = resolvedTools.find((t) => t.name === 'kb_list_sources');
    expect(listTool).toBeDefined();
    const listToolOut = await listTool!.execute({});
    expect(listToolOut.isError).toBe(false);
    const parsedToolOut = JSON.parse(listToolOut.content) as {
      sources: Array<{ id: string; adapterRegistered: boolean; status: string }>;
    };
    expect(
      parsedToolOut.sources.find((s) => s.id === 'vendor-graph'),
    ).toMatchObject({
      adapterRegistered: false,
      status: 'adapter_missing',
    });

    // Registering a custom runtime adapter makes the custom kind immediately operational
    const customAdapter: KnowledgeAdapter = {
      kind: 'custom-graph-kb',
      capabilities: {
        searchModes: ['keyword'],
        read: true,
        writeModes: [],
        spaces: false,
        optimisticLocking: false,
      },
      async healthCheck(source) {
        return { ok: true, sourceId: source.id, kind: source.kind, detail: 'Custom graph ok' };
      },
      async search(source) {
        return {
          sourceId: source.id,
          hits: [{ sourceId: source.id, docId: 'g1', title: 'Graph Hit', path: 'graph/g1' }],
        };
      },
      async read(source, ref) {
        return {
          sourceId: source.id,
          docId: ref.docId ?? 'g1',
          title: 'Graph Hit',
          path: 'graph/g1',
          content: 'Graph content',
        };
      },
      async write() {
        throw new Error('readonly');
      },
    };
    app.knowledge.registerAdapter(customAdapter);
    const customHealth = await app.knowledge.healthCheck({ sourceId: 'vendor-graph', cwd: mdDir });
    expect(customHealth[0]?.ok).toBe(true);
  });

  it('http-kb enforces custom Root CA PEM merging against tls.rootCertificates and rejectUnauthorized: true', async () => {
    const certDir = await makeTempDir('orc-m2-certs-');
    const orcHome = await makeTempDir('orc-m2-https-');
    const certs = await generateEphemeralTlsCerts(certDir);

    const httpsServer = https.createServer(
      { key: certs.serverKeyPem, cert: certs.serverCertPem },
      (req, res) => {
        if (req.headers['authorization'] !== 'Bearer tls-secret-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, identity: 'tls-client' }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    openServers.push(httpsServer);
    await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpsServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTPS server');
    const httpsUrl = `https://127.0.0.1:${addr.port}`;

    const app = trackApp(createOrcApp({ orcHome }));

    // 1. Without custom CA -> MUST fail TLS verification (rejectUnauthorized: true enforced)
    app.knowledge.addSource({
      id: 'https-no-ca',
      kind: 'http-kb',
      baseUrl: httpsUrl,
      apiKey: 'tls-secret-token',
    });
    const noCaHealth = await app.knowledge.healthCheck({
      sourceId: 'https-no-ca',
      cwd: orcHome,
    });
    expect(noCaHealth[0]?.ok).toBe(false);
    expect(noCaHealth[0]?.error ?? '').toMatch(/self-signed|unable to verify|certificate/i);

    // 2. With custom Root CA PEM -> succeeds over verified TLS
    app.knowledge.addSource({
      id: 'https-with-ca',
      kind: 'http-kb',
      baseUrl: httpsUrl,
      apiKey: 'tls-secret-token',
      caCertPath: certs.caCertPath,
    });
    const withCaHealth = await app.knowledge.healthCheck({
      sourceId: 'https-with-ca',
      cwd: orcHome,
    });
    expect(withCaHealth[0]?.ok).toBe(true);
    expect(withCaHealth[0]?.identity).toBe('tls-client');
  });

  it('http-kb strips Authorization and secret headers on cross-origin redirects while preserving them same-origin, and enforces preflightKnowledgeWrite', async () => {
    const orcHome = await makeTempDir('orc-m2-http-redirect-');
    const targetHeadersSeen: http.IncomingHttpHeaders[] = [];
    const originHeadersSeen: http.IncomingHttpHeaders[] = [];
    let writeRequestsReceived = 0;

    // Cross-origin destination server (different port = different origin)
    const serverB = await listenHttp((req, res) => {
      targetHeadersSeen.push({ ...req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              docId: 'redir-1',
              title: 'Redirected Result',
              path: 'docs/redirected.md',
              snippet: 'Served safely without leaked auth',
            },
          ],
        }),
      );
    });

    // Primary server A
    const serverA = await listenHttp((req, res) => {
      originHeadersSeen.push({ ...req.headers });
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname === '/search-cross') {
        res.writeHead(302, { Location: `${serverB.url}/final-search` });
        res.end();
        return;
      }
      if (parsed.pathname === '/search-same') {
        res.writeHead(302, { Location: '/search-same-final' });
        res.end();
        return;
      }
      if (parsed.pathname === '/search-same-final') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [{ docId: 'same-1', title: 'Same Origin', path: 'same.md' }],
          }),
        );
        return;
      }
      if (parsed.pathname === '/documents' && req.method === 'POST') {
        writeRequestsReceived += 1;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'doc-new', path: 'notes/new.md', version: 1 }));
        return;
      }
      if (parsed.pathname === '/documents/doc-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'doc-1',
            title: 'Doc One',
            path: 'docs/one.md',
            content: '# Doc One\n\nBody text.',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const app = trackApp(createOrcApp({ orcHome }));
    app.knowledge.addSource({
      id: 'http-cross',
      kind: 'http-kb',
      baseUrl: serverA.url,
      apiKey: 'top-secret-bearer',
      visibility: 'public',
      config: {
        searchPath: '/search-cross',
        headers: {
          'X-Api-Key': 'custom-secret-header',
          'X-Client': 'orc-test',
        },
      },
    });

    // Cross-origin redirect: Server A sees Authorization & X-Api-Key; Server B sees NEITHER!
    const crossRes = await app.knowledge.search({
      sourceId: 'http-cross',
      cwd: orcHome,
      query: { query: 'test' },
    });
    expect(crossRes.hits).toHaveLength(1);
    expect(originHeadersSeen[0]?.['authorization']).toBe('Bearer top-secret-bearer');
    expect(originHeadersSeen[0]?.['x-api-key']).toBe('custom-secret-header');
    expect(targetHeadersSeen[0]?.['authorization']).toBeUndefined();
    expect(targetHeadersSeen[0]?.['x-api-key']).toBeUndefined();
    expect(targetHeadersSeen[0]?.['x-client']).toBe('orc-test');

    // Same-origin redirect keeps Authorization intact
    originHeadersSeen.length = 0;
    app.knowledge.updateSource('http-cross', {
      config: {
        searchPath: '/search-same',
      },
    });
    const sameRes = await app.knowledge.search({
      sourceId: 'http-cross',
      cwd: orcHome,
      query: { query: 'same' },
    });
    expect(sameRes.hits[0]?.docId).toBe('same-1');
    expect(originHeadersSeen).toHaveLength(2);
    expect(originHeadersSeen[1]?.['authorization']).toBe('Bearer top-secret-bearer');

    // Read works
    const doc = await app.knowledge.read({
      sourceId: 'http-cross',
      cwd: orcHome,
      ref: { docId: 'doc-1' },
    });
    expect(doc.title).toBe('Doc One');
    expect(doc.content).toContain('Body text.');

    // preflightKnowledgeWrite blocks secret leak AND unconfirmed public write with 0 outbound HTTP calls
    const adapter = new HttpKbKnowledgeAdapter();
    const src = app.knowledge.getSource('http-cross')!;
    await expect(
      adapter.write(
        src,
        {
          mode: 'create',
          title: 'Leak',
          content: 'Token: ghp_1234567890abcdefghijklmno',
          allowPublicWrite: true,
        },
        { cwd: orcHome, resolveSecret: async () => 'top-secret-bearer' },
      ),
    ).rejects.toThrow(/unredacted secret/i);

    await expect(
      adapter.write(
        src,
        {
          mode: 'create',
          title: 'Public without flag',
          content: 'Safe content',
        },
        { cwd: orcHome, resolveSecret: async () => 'top-secret-bearer' },
      ),
    ).rejects.toThrow(/allowPublicWrite=true/i);

    // dryRun sends 0 HTTP write calls
    const dryRes = await app.knowledge.write({
      sourceId: 'http-cross',
      cwd: orcHome,
      input: {
        mode: 'create',
        title: 'Dry Run Doc',
        content: 'Preview content',
        dryRun: true,
      },
    });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(writeRequestsReceived).toBe(0);

    // Approved public write succeeds
    const writeRes = await app.knowledge.write({
      sourceId: 'http-cross',
      cwd: orcHome,
      input: {
        mode: 'create',
        title: 'Published Doc',
        content: 'Clean public note',
        allowPublicWrite: true,
      },
    });
    expect(writeRes.ok).toBe(true);
    expect(writeRes.docId).toBe('doc-new');
    expect(writeRequestsReceived).toBe(1);
  });

  it('mcp-kb delegates search/read/write/spaces/health to pluggable McpKbToolCaller and enforces preflightKnowledgeWrite', async () => {
    const orcHome = await makeTempDir('orc-m2-mcp-kb-');
    const calls: McpKbToolCallRequest[] = [];

    const mockCaller: McpKbToolCaller = {
      async isServerAvailable(serverId) {
        return serverId === 'team-kb-mcp';
      },
      async listServerTools() {
        return ['kb_search', 'kb_read', 'kb_write', 'kb_spaces'];
      },
      async callTool(req) {
        calls.push(req);
        if (req.toolName === 'kb_spaces') {
          return {
            content: JSON.stringify({
              spaces: [{ id: 'eng', name: 'Engineering', role: 'rw' }],
            }),
          };
        }
        if (req.toolName === 'kb_search') {
          return {
            content: JSON.stringify({
              results: [
                {
                  docId: 'mcp-doc-1',
                  title: 'MCP Architecture',
                  path: 'arch/mcp.md',
                  snippet: 'Protocol microkernel notes',
                },
              ],
            }),
          };
        }
        if (req.toolName === 'kb_read') {
          return {
            content: JSON.stringify({
              docId: 'mcp-doc-1',
              title: 'MCP Architecture',
              path: 'arch/mcp.md',
              content: '# MCP Architecture\n\nDetails here.',
            }),
          };
        }
        if (req.toolName === 'kb_write') {
          return {
            content: JSON.stringify({
              docId: 'mcp-doc-2',
              path: 'arch/new.md',
              version: 1,
            }),
          };
        }
        return { isError: true, content: `Unknown tool ${req.toolName}` };
      },
    };

    const app = trackApp(createOrcApp({ orcHome }));
    app.knowledge.addSource({
      id: 'team-mcp',
      kind: 'mcp-kb',
      visibility: 'public',
      config: {
        serverId: 'team-kb-mcp',
        tools: {
          listSpaces: 'kb_spaces',
          search: 'kb_search',
          read: 'kb_read',
          write: 'kb_write',
        },
      },
    });

    // Unbound adapter returns clear MCP_CALLER_UNBOUND diagnostic
    const unboundAdapter = new McpKbKnowledgeAdapter();
    const unboundHealth = await unboundAdapter.healthCheck(
      app.knowledge.getSource('team-mcp')!,
      { cwd: orcHome, resolveSecret: async () => '' },
    );
    expect(unboundHealth.ok).toBe(false);
    expect(unboundHealth.error).toBe('MCP_CALLER_UNBOUND');

    // Default OrcApp McpClientManager reports server unavailable until configured
    const missingServerHealth = await app.knowledge.healthCheck({
      sourceId: 'team-mcp',
      cwd: orcHome,
    });
    expect(missingServerHealth[0]?.ok).toBe(false);
    expect(missingServerHealth[0]?.error).toMatch(/unavailable/i);

    // Attach pluggable caller (as M3 McpClientManager will)
    app.knowledge.setMcpToolCaller(mockCaller);

    const boundHealth = await app.knowledge.healthCheck({ sourceId: 'team-mcp', cwd: orcHome });
    expect(boundHealth[0]?.ok).toBe(true);

    const spacesRes = await app.knowledge.listSpaces({ sourceId: 'team-mcp', cwd: orcHome });
    expect(spacesRes.spaces).toEqual([
      { id: 'eng', name: 'Engineering', role: 'rw', writable: true },
    ]);

    const searchRes = await app.knowledge.search({
      sourceId: 'team-mcp',
      cwd: orcHome,
      query: { query: 'microkernel' },
    });
    expect(searchRes.hits[0]?.docId).toBe('mcp-doc-1');

    const readRes = await app.knowledge.read({
      sourceId: 'team-mcp',
      cwd: orcHome,
      ref: { docId: 'mcp-doc-1' },
    });
    expect(readRes.content).toContain('Details here.');

    // Direct adapter write enforces preflightKnowledgeWrite with 0 MCP calls on secret leak
    const callsBeforeBlocked = calls.length;
    const directAdapter = new McpKbKnowledgeAdapter(mockCaller);
    const src = app.knowledge.getSource('team-mcp')!;
    await expect(
      directAdapter.write(
        src,
        {
          mode: 'create',
          title: 'Secret Note',
          content: 'sk-ant-1234567890abcdefghijklmno',
          allowPublicWrite: true,
        },
        { cwd: orcHome, resolveSecret: async () => '' },
      ),
    ).rejects.toThrow(/unredacted secret/i);
    expect(calls.length).toBe(callsBeforeBlocked);

    // Valid write dispatches cleanly to MCP caller
    const writeRes = await app.knowledge.write({
      sourceId: 'team-mcp',
      cwd: orcHome,
      input: {
        mode: 'create',
        title: 'Clean MCP Note',
        content: 'Redacted summary only',
        allowPublicWrite: true,
      },
    });
    expect(writeRes.ok).toBe(true);
    expect(writeRes.docId).toBe('mcp-doc-2');
    expect(calls[calls.length - 1]?.toolName).toBe('kb_write');
  });

  it('supports $kb and orc kb CLI for http-kb, mcp-kb, check alias, and diagnostic listing', async () => {
    const orcHome = await makeTempDir('orc-m2-cli-');
    const server = await listenHttp((req, res) => {
      if (req.url === '/v2/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const runCli = async (
      args: readonly string[],
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
      let stdout = '';
      let stderr = '';
      const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdout += String(chunk);
        return true;
      });
      const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderr += String(chunk);
        return true;
      });
      process.exitCode = 0;
      try {
        await runCliEntrypoint(['node', 'orc', ...args], () => createOrcApp({ orcHome }));
        return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
      }
    };

    const addHttp = await runCli([
      'kb',
      'add',
      'docs-api',
      '--kind',
      'http-kb',
      '--url',
      server.url,
      '--config-json',
      '{"healthPath":"/v2/health"}',
      '--global',
      '-y',
      '--json',
    ]);
    expect(addHttp.exitCode).toBe(0);
    const addedHttp = JSON.parse(addHttp.stdout) as { id: string; kind: string; config?: Record<string, unknown> };
    expect(addedHttp.kind).toBe('http-kb');
    expect(addedHttp.config?.['healthPath']).toBe('/v2/health');

    const checkHttp = await runCli(['kb', 'check', 'docs-api', '--json']);
    expect(checkHttp.exitCode).toBe(0);
    const checkedHttp = JSON.parse(checkHttp.stdout) as Array<{ ok: boolean; sourceId: string }>;
    expect(checkedHttp[0]?.ok).toBe(true);

    const addMcp = await runCli([
      'kb',
      'add',
      'ext-mcp',
      '--kind',
      'mcp-kb',
      '--server-id',
      'wiki-mcp',
      '--global',
      '-y',
      '--json',
    ]);
    expect(addMcp.exitCode).toBe(0);
    const addedMcp = JSON.parse(addMcp.stdout) as { kind: string; config?: Record<string, unknown> };
    expect(addedMcp.kind).toBe('mcp-kb');
    expect(addedMcp.config?.['serverId']).toBe('wiki-mcp');

    // Also verify $kb slash command check & list
    const app = trackApp(createOrcApp({ orcHome }));
    const slashList = await executeKbSlashCommand(app, {
      domainSlug: 'personal',
      cwd: orcHome,
      rest: 'list',
    });
    expect(slashList.ok).toBe(true);
    expect(slashList.body).toContain('docs-api (http-kb');
    expect(slashList.body).toContain('ext-mcp (mcp-kb');
    expect(slashList.body).toContain('mcp:wiki-mcp');

    const slashCheck = await executeKbSlashCommand(app, {
      domainSlug: 'personal',
      cwd: orcHome,
      rest: 'check docs-api',
    });
    expect(slashCheck.ok).toBe(true);
  });

  it('parses upstream response space/space_id in llmwiki, http-kb, and mcp-kb read() and blocks foreign-space leaks', async () => {
    const orcHome = await makeTempDir('orc-m2-read-space-');
    const app = trackApp(createOrcApp({ orcHome }));
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: orcHome });

    // Mock server simulating both llmwiki and http-kb returning a document whose upstream space_id/space is 'private'
    // even when the caller requested space 'guides'.
    const srv = await listenHttp((req, res) => {
      const url = req.url ?? '';
      if (url.startsWith('/api/v1/documents/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'wiki-1',
            title: 'Secret Page',
            path: '/wiki/secret.md',
            space_id: 'private',
            content: 'Foreign space secret body',
          }),
        );
        return;
      }
      if (url.startsWith('/documents/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            docId: 'http-1',
            title: 'Foreign HTTP Doc',
            path: 'foreign.md',
            space: 'private',
            content: 'Foreign http body',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    app.knowledge.addSource({
      id: 'wiki-src',
      kind: 'llmwiki',
      baseUrl: srv.url,
      defaultSpace: 'guides',
    });
    app.knowledge.addSource({
      id: 'http-src',
      kind: 'http-kb',
      baseUrl: srv.url,
      defaultSpace: 'guides',
    });
    app.knowledge.addSource({
      id: 'mcp-src',
      kind: 'mcp-kb',
      defaultSpace: 'guides',
      config: { serverId: 'kb_mcp' },
    });
    app.knowledge.setMcpToolCaller({
      async callTool() {
        return {
          content: JSON.stringify({
            docId: 'mcp-1',
            title: 'Foreign MCP Doc',
            path: 'foreign.md',
            space_id: 'private',
            content: 'Foreign mcp body',
          }),
        };
      },
    });

    // 1. llmwiki read parses upstream space_id='private' and KnowledgeService discards it
    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'wiki-src',
      readSpaces: ['guides'],
      writeSpaces: [],
    });
    await expect(
      app.knowledge.read({
        domainSlug: 'team',
        cwd: orcHome,
        ref: { docId: 'wiki-1', space: 'guides' },
      }),
    ).rejects.toThrow(/foreign space 'private'/i);

    // 2. http-kb read parses upstream space='private' and KnowledgeService discards it
    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'http-src',
      readSpaces: ['guides'],
      writeSpaces: [],
    });
    await expect(
      app.knowledge.read({
        domainSlug: 'team',
        cwd: orcHome,
        ref: { docId: 'http-1', space: 'guides' },
      }),
    ).rejects.toThrow(/foreign space 'private'/i);

    // 3. mcp-kb read parses upstream space_id='private' and KnowledgeService discards it
    app.capabilities.setKnowledgeBinding('team', {
      sourceId: 'mcp-src',
      readSpaces: ['guides'],
      writeSpaces: [],
    });
    await expect(
      app.knowledge.read({
        domainSlug: 'team',
        cwd: orcHome,
        ref: { docId: 'mcp-1', space: 'guides' },
      }),
    ).rejects.toThrow(/foreign space 'private'/i);
  });
});
