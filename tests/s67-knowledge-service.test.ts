import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { preflightKnowledgeWrite } from '../src/domain/knowledge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function startMockLlmWikiServer(expectedToken: string): Promise<{
  readonly url: string;
  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly space?: string;
    readonly body?: Record<string, unknown>;
  }>;
  readonly close: () => Promise<void>;
}> {
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly space?: string;
    readonly body?: Record<string, unknown>;
  }> = [];

  const docs = new Map<
    string,
    {
      id: string;
      space_id: string;
      title: string;
      relative_path: string;
      version: number;
      content: string;
      tags: string[];
    }
  >([
    [
      'doc_1',
      {
        id: 'doc_1',
        space_id: 'default',
        title: 'TLS Debugging Notes',
        relative_path: 'wiki/ops/tls-debugging.md',
        version: 2,
        content: '# TLS Debugging Notes\n\n## Symptoms\nHandshake failed.\n\n## Fix\nPass custom root CA.',
        tags: ['tls', 'ops'],
      },
    ],
  ]);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> | undefined;
      if (rawBody.trim()) {
        try {
          body = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          body = undefined;
        }
      }
      const spaceHdr =
        typeof req.headers['x-llmwiki-space'] === 'string'
          ? req.headers['x-llmwiki-space']
          : undefined;
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        ...(spaceHdr ? { space: spaceHdr } : {}),
        ...(body ? { body } : {}),
      });

      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsedUrl.pathname === '/api/v1/health') {
        send(200, { status: 'ok' });
        return;
      }

      const auth = req.headers['authorization'];
      if (auth !== `Bearer ${expectedToken}`) {
        send(401, { error: 'invalid api key' });
        return;
      }

      if (parsedUrl.pathname === '/api/v1/auth/me') {
        send(200, { id: 'usr_demo', username: 'demo-user' });
        return;
      }

      if (parsedUrl.pathname === '/api/v1/spaces') {
        send(200, {
          spaces: [
            { id: 'default', name: 'Personal', role: 'admin', description: 'Personal notes' },
            { id: 'work', name: 'Work', role: 'rw', description: 'Work notes' },
            { id: 'readonly-ref', name: 'Archive', role: 'r', description: 'Read-only reference' },
          ],
        });
        return;
      }

      if (parsedUrl.pathname === '/api/v1/search') {
        const q = (parsedUrl.searchParams.get('q') ?? '').toLowerCase();
        const spacesFilter = (parsedUrl.searchParams.get('spaces') ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const results = [...docs.values()]
          .filter(
            (d) =>
              (spacesFilter.length === 0 || spacesFilter.includes(d.space_id)) &&
              (d.title.toLowerCase().includes(q) || d.content.toLowerCase().includes(q)),
          )
          .map((d) => ({
            document_id: d.id,
            space_id: d.space_id,
            title: d.title,
            relative_path: d.relative_path,
            version: d.version,
            score: 0.87,
            match_type: 'hybrid',
            snippet: d.content.slice(0, 80),
          }));
        send(200, { effective_mode: parsedUrl.searchParams.get('mode') ?? 'hybrid', results });
        return;
      }

      if (parsedUrl.pathname === '/api/v1/documents/by-path') {
        const target = (parsedUrl.searchParams.get('path') ?? '').replace(/^\/+/u, '');
        const found = [...docs.values()].find((d) => d.relative_path === target);
        if (!found) {
          send(404, { error: 'not found' });
          return;
        }
        send(200, found);
        return;
      }

      if (parsedUrl.pathname === '/api/v1/documents' && req.method === 'POST') {
        const id = `doc_${docs.size + 1}`;
        const folder = String(body?.['path'] ?? '/wiki').replace(/^\/+|\/+$/gu, '');
        const filename = String(body?.['filename'] ?? 'note.md');
        const created = {
          id,
          space_id: spaceHdr ?? 'default',
          title: String(body?.['title'] ?? 'Untitled'),
          relative_path: `${folder}/${filename}`,
          version: 1,
          content: String(body?.['content'] ?? ''),
          tags: Array.isArray(body?.['tags']) ? body!['tags'].map(String) : [],
        };
        docs.set(id, created);
        send(201, created);
        return;
      }

      const docContentMatch = /^\/api\/v1\/documents\/([^/]+)\/content$/u.exec(parsedUrl.pathname);
      if (docContentMatch?.[1]) {
        const doc = docs.get(decodeURIComponent(docContentMatch[1]));
        if (!doc) {
          send(404, { error: 'not found' });
          return;
        }
        if (req.method === 'GET') {
          send(200, doc);
          return;
        }
        if (req.method === 'PATCH') {
          if (body?.['expected_version'] !== doc.version) {
            send(409, { error: 'version mismatch' });
            return;
          }
          const edits = Array.isArray(body?.['edits'])
            ? (body!['edits'] as Array<Record<string, unknown>>)
            : [];
          if (!body?.['dry_run']) {
            for (const e of edits) {
              if (e['op'] === 'append_section') {
                doc.content += `\n\n## ${String(e['heading'])}\n\n${String(e['text'])}`;
              } else if (e['op'] === 'append') {
                doc.content += `\n${String(e['text'])}`;
              }
            }
            doc.version += 1;
          }
          send(200, {
            id: doc.id,
            relative_path: doc.relative_path,
            version: doc.version,
            changed: true,
            applied_edits: edits.length,
          });
          return;
        }
      }

      const docMetaMatch = /^\/api\/v1\/documents\/([^/]+)$/u.exec(parsedUrl.pathname);
      if (docMetaMatch?.[1] && req.method === 'GET') {
        const doc = docs.get(decodeURIComponent(docMetaMatch[1]));
        if (!doc) {
          send(404, { error: 'not found' });
          return;
        }
        send(200, doc);
        return;
      }

      if (parsedUrl.pathname === '/api/v1/ingest/jobs/text' && req.method === 'POST') {
        send(201, {
          job: { id: 'job_42', status: 'completed' },
          document: {
            id: 'doc_ingested_42',
            relative_path: 'wiki/dev/ingested-note.md',
          },
        });
        return;
      }

      send(404, { error: `Unhandled route ${req.method} ${parsedUrl.pathname}` });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Knowledge Base Abstraction Layer (LLMWiki + Local Markdown + Isolation)', () => {
  it('supports local-markdown end-to-end search, read, write, patch, and blocks path traversal', async () => {
    const dir = await makeTempDir('orc-kb-local-');
    const kbRoot = path.join(dir, 'docs-wiki');
    await fs.mkdir(kbRoot, { recursive: true });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir });
    try {
      const added = app.knowledge.addSource({
        id: 'local-notes',
        kind: 'local-markdown',
        rootDir: kbRoot,
        visibility: 'private',
      });
      expect(added.kind).toBe('local-markdown');

      const health = await app.knowledge.healthCheck({ sourceId: 'local-notes', cwd: dir });
      expect(health[0]?.ok).toBe(true);

      const created = await app.knowledge.write({
        sourceId: 'local-notes',
        cwd: dir,
        input: {
          mode: 'create',
          path: 'guides',
          title: 'Worktree Tips',
          tags: ['git', 'workflow'],
          content: '# Worktree Tips\n\n## Cleanup\nAlways prune stale metadata.',
        },
      });
      expect(created.ok).toBe(true);
      expect(created.path).toBe('guides/worktree-tips.md');

      const searchRes = await app.knowledge.search({
        sourceId: 'local-notes',
        cwd: dir,
        query: { query: 'Worktree prune' },
      });
      expect(searchRes.hits).toHaveLength(1);
      expect(searchRes.hits[0]?.title).toBe('Worktree Tips');

      const sectionDoc = await app.knowledge.read({
        sourceId: 'local-notes',
        cwd: dir,
        ref: { path: 'guides/worktree-tips.md', heading: 'Cleanup' },
      });
      expect(sectionDoc.content).toContain('Always prune stale metadata.');

      const patched = await app.knowledge.write({
        sourceId: 'local-notes',
        cwd: dir,
        input: {
          mode: 'append',
          path: 'guides/worktree-tips.md',
          heading: 'Update',
          content: '- Verify clean status before removing.',
        },
      });
      expect(patched.ok).toBe(true);

      const fullDoc = await app.knowledge.read({
        sourceId: 'local-notes',
        cwd: dir,
        ref: { path: 'guides/worktree-tips.md' },
      });
      expect(fullDoc.content).toContain('## Update');
      expect(fullDoc.content).toContain('Verify clean status');

      await expect(
        app.knowledge.read({
          sourceId: 'local-notes',
          cwd: dir,
          ref: { path: '../outside.md' },
        }),
      ).rejects.toThrow(/escapes knowledge root/u);
    } finally {
      await app.close();
    }
  });

  it('integrates LLMWiki adapter cleanly (health, spaces, search, read, create, optimistic patch, ingest)', async () => {
    const dir = await makeTempDir('orc-kb-llmwiki-');
    const mockToken = 'demo-llmwiki-test-token-value';
    const mock = await startMockLlmWikiServer(mockToken);
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir });

    try {
      app.knowledge.addSource({
        id: 'my-wiki',
        kind: 'llmwiki',
        baseUrl: mock.url,
        apiKey: mockToken,
        defaultSpace: 'default',
        domainSpaces: { work: 'work', personal: 'default' },
        visibility: 'private',
      });

      // Config snapshot must never expose plaintext token
      const snapshot = JSON.stringify(app.knowledge.getSanitizedConfigSnapshot('personal'));
      expect(snapshot).not.toContain(mockToken);
      expect(snapshot).toContain('local-secret');

      const health = await app.knowledge.healthCheck({ sourceId: 'my-wiki', cwd: dir });
      expect(health[0]?.ok).toBe(true);
      expect(health[0]?.identity).toBe('demo-user');
      expect(health[0]?.spacesCount).toBe(3);

      const writableSpaces = await app.knowledge.listSpaces({
        sourceId: 'my-wiki',
        writableOnly: true,
        cwd: dir,
      });
      expect(writableSpaces.spaces.map((s) => s.id)).toEqual(['default', 'work']);

      const search = await app.knowledge.search({
        sourceId: 'my-wiki',
        domainSlug: 'personal',
        cwd: dir,
        query: { query: 'TLS', mode: 'hybrid' },
      });
      expect(search.hits).toHaveLength(1);
      expect(search.hits[0]?.docId).toBe('doc_1');
      expect(search.hits[0]?.url).toBe(`${mock.url}/wiki/doc_1?space=default`);

      const doc = await app.knowledge.read({
        sourceId: 'my-wiki',
        domainSlug: 'personal',
        cwd: dir,
        ref: { docId: 'doc_1', heading: 'Fix' },
      });
      expect(doc.content).toContain('Pass custom root CA.');

      const patched = await app.knowledge.write({
        sourceId: 'my-wiki',
        domainSlug: 'personal',
        cwd: dir,
        input: {
          mode: 'patch',
          docId: 'doc_1',
          heading: 'Recurrence 2026-12-27',
          content: '- Verified custom CA bundle merge.',
        },
      });
      expect(patched.ok).toBe(true);
      expect(patched.version).toBe(3);

      // Work domain routes writes automatically to `work` space via domainSpaces
      const ingested = await app.knowledge.write({
        sourceId: 'my-wiki',
        domainSlug: 'work',
        cwd: dir,
        input: {
          mode: 'ingest',
          title: 'Work Note',
          content: 'Sanitized architecture note.',
          archiveFolder: 'dev/arch',
        },
      });
      expect(ingested.ok).toBe(true);
      expect(ingested.jobId).toBe('job_42');
      expect(ingested.space).toBe('work');
      const lastReq = mock.requests[mock.requests.length - 1];
      expect(lastReq?.space).toBe('work');
    } finally {
      await app.close();
      await mock.close();
    }
  });

  it('enforces secret redaction preflight, public-write gate, domain isolation, and MCP plugin tools', async () => {
    const dir = await makeTempDir('orc-kb-guard-');
    const kbRoot = path.join(dir, 'public-kb');
    await fs.mkdir(kbRoot, { recursive: true });

    // Unit check for secret patterns
    const secretPreflight = preflightKnowledgeWrite(
      { id: 'kb1', visibility: 'private' },
      { content: 'Do not leak https://alice:supersecret123@internal.example.com/db' },
    );
    expect(secretPreflight.ok).toBe(false);
    expect(secretPreflight.errors[0]).toContain('embedded credentials');

    const pemPreflight = preflightKnowledgeWrite(
      { id: 'kb1', visibility: 'private' },
      { content: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake' },
    );
    expect(pemPreflight.ok).toBe(false);

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir });
    try {
      // No KB configured -> knowledge plugin adds no system prompt overhead
      const emptyBundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: 'dom_1',
        domainSlug: 'personal',
        sessionId: 'ses_1',
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(emptyBundle.systemPrompt ?? '').not.toContain('Knowledge Base Tools');

      app.knowledge.addSource({
        id: 'pub-docs',
        kind: 'local-markdown',
        rootDir: kbRoot,
        visibility: 'public',
        domains: ['personal'],
      });

      // Domain isolation: `work` domain cannot use personal-only source
      await expect(
        app.knowledge.search({
          sourceId: 'pub-docs',
          domainSlug: 'work',
          cwd: dir,
          query: { query: 'anything' },
        }),
      ).rejects.toThrow(/not enabled for domain 'work'/u);

      // Public source requires explicit allowPublicWrite=true
      await expect(
        app.knowledge.write({
          sourceId: 'pub-docs',
          domainSlug: 'personal',
          cwd: dir,
          input: {
            mode: 'create',
            title: 'Public Guide',
            content: 'Clean open-source documentation.',
          },
        }),
      ).rejects.toThrow(/visibility='public'/u);

      // MCP kb_write dryRun works without writing, and allowPublicWrite=true succeeds with warning
      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: 'dom_1',
        domainSlug: 'personal',
        sessionId: 'ses_1',
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(bundle.systemPrompt).toContain('Knowledge Base Tools');
      const kbWriteTool = bundle.tools.find((t) => t.name === 'kb_write')!;
      expect(kbWriteTool).toBeDefined();

      const writeRes = await kbWriteTool.execute({
        sourceId: 'pub-docs',
        mode: 'create',
        title: 'Public Guide',
        content: 'Clean open-source documentation.',
        allowPublicWrite: true,
      });
      expect(writeRes.isError).toBe(false);
      const parsed = JSON.parse(writeRes.content) as { ok: boolean; warnings?: string[] };
      expect(parsed.ok).toBe(true);
      expect(parsed.warnings?.[0]).toContain('public');
    } finally {
      await app.close();
    }
  });
});
