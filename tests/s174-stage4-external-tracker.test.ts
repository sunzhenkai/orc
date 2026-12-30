import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FakeTrackerAdapter,
  MCP_PROFILE_TRACKER_PROVIDER_ID,
} from '../src/adapters/capabilities/mcp-tracker-adapter.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { TRACKER_V1_CONTRACT } from '../src/domain/capability-contracts.js';
import {
  TRACKER_ALLOWED_INBOUND_FIELDS,
  validateTrackerAdapterDescriptor,
  type TrackerAdapter,
} from '../src/domain/capability-tracker.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openServers: http.Server[] = [];

async function makeTempDir(prefix = 'orc-s174-stage4-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackApp(app: OrcApp): OrcApp {
  openApps.push(app);
  return app;
}

interface MockMcpTrackerState {
  readonly issues: Map<
    string,
    {
      ref: string;
      project: string;
      title: string;
      status: string;
      revisionNum: number;
      evidenceRef?: string;
      notes: string[];
      privateComments?: string;
      internalSecret?: string;
    }
  >;
  readonly capturedOutboundArgs: Array<{ tool: string; args: Record<string, unknown> }>;
}

async function startMockMcpTrackerServer(): Promise<{
  readonly url: string;
  readonly state: MockMcpTrackerState;
}> {
  const state: MockMcpTrackerState = {
    issues: new Map(),
    capturedOutboundArgs: [],
  };
  let nextSeq = 1;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      let msg: Record<string, unknown> = {};
      try {
        const rawBody = Buffer.concat(chunks).toString('utf8').trim();
        msg = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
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
          'Mcp-Session-Id': 'mock-tracker-session',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'mock-tracker-mcp', version: '1.0.0' },
              capabilities: { tools: {} },
            },
          }),
        );
        return;
      }

      if (method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'lookup_issue',
                  description: 'Look up an external issue by opaque ref',
                  inputSchema: {
                    type: 'object',
                    properties: { ref: { type: 'string' } },
                    required: ['ref'],
                  },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: 'open_issue',
                  description: 'Create a follow-up issue in a project',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      project: { type: 'string' },
                      title: { type: 'string' },
                      evidenceRef: { type: 'string' },
                    },
                    required: ['project', 'title', 'evidenceRef'],
                  },
                },
                {
                  name: 'update_issue',
                  description: 'Conditionally update an external issue with expectedRevision',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      ref: { type: 'string' },
                      expectedRevision: { type: 'string' },
                      note: { type: 'string' },
                    },
                    required: ['ref', 'expectedRevision', 'note'],
                  },
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'tools/call') {
        const toolName = String(params['name'] ?? '');
        const args =
          params['arguments'] && typeof params['arguments'] === 'object'
            ? (params['arguments'] as Record<string, unknown>)
            : {};
        state.capturedOutboundArgs.push({ tool: toolName, args });

        if (toolName === 'lookup_issue') {
          const ref = String(args['ref'] ?? '');
          const found = state.issues.get(ref);
          const payload = found
            ? {
                ok: true,
                issue: {
                  ref: found.ref,
                  project: found.project,
                  title: found.title,
                  status: found.status,
                  revision: `rev:${found.revisionNum}`,
                  updatedAt: new Date().toISOString(),
                  ...(found.evidenceRef ? { evidenceRef: found.evidenceRef } : {}),
                  // Private upstream fields that MUST be filtered out by orc!
                  privateComments: found.privateComments ?? 'CONFIDENTIAL_INTERNAL_COMMENT',
                  internalSecret: found.internalSecret ?? 'DO_NOT_LEAK',
                  customerEmail: 'customer@example.invalid',
                },
              }
            : { ok: false, reason: 'missing', detail: `Issue '${ref}' not found.` };

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(payload) }],
                isError: false,
              },
            }),
          );
          return;
        }

        if (toolName === 'open_issue') {
          const project = String(args['project'] ?? '').toLowerCase();
          const title = String(args['title'] ?? '');
          const evidenceRef = String(args['evidenceRef'] ?? '');
          const ref = `${project.toUpperCase()}-${nextSeq++}`;
          state.issues.set(ref, {
            ref,
            project,
            title,
            status: 'open',
            revisionNum: 1,
            evidenceRef,
            notes: [],
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ state: 'applied', ref, revision: 'rev:1' }),
                  },
                ],
                isError: false,
              },
            }),
          );
          return;
        }

        if (toolName === 'update_issue') {
          const ref = String(args['ref'] ?? '');
          const expectedRevision = String(args['expectedRevision'] ?? '');
          const note = String(args['note'] ?? '');
          const found = state.issues.get(ref);
          if (!found) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify({ detail: 'Not found' }) }],
                  isError: true,
                },
              }),
            );
            return;
          }
          const currentRevision = `rev:${found.revisionNum}`;
          if (expectedRevision !== currentRevision) {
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
                        state: 'conflict',
                        currentRevision,
                        detail: `Stale expectedRevision '${expectedRevision}' != '${currentRevision}'`,
                      }),
                    },
                  ],
                  isError: false,
                },
              }),
            );
            return;
          }
          found.notes.push(note);
          found.revisionNum += 1;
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
                      state: 'applied',
                      receipt: found.ref,
                      revision: `rev:${found.revisionNum}`,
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
      res.end(JSON.stringify({ error: 'unknown method' }));
    });
  });

  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  return { url: `http://127.0.0.1:${addr.port}`, state };
}

afterEach(async () => {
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

describe('S-174 ADR 0024 Stage 4: External task tracker contracts, links & cross-machine resume', () => {
  it('supports cross-machine resume via opaque scoped ref, links many execution attempts to one external ref, and keeps local completion strictly independent', async () => {
    const sharedBackend = new FakeTrackerAdapter({
      providerId: 'shared-tracker',
      supportsConditionalUpdate: true,
    });

    // Machine A
    const homeA = await makeTempDir('orc-stage4-machine-a-');
    const appA = trackApp(createOrcApp({ orcHome: homeA }));
    appA.capabilities.registerTrackerAdapter(sharedBackend);
    appA.domains.create({ slug: 'team', name: 'Team', defaultCwd: homeA });
    appA.capabilities.setTrackerBinding('team', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'shared-tracker',
      projects: ['catalog'],
      operations: ['tracker.get', 'tracker.create', 'tracker.update'],
      supportsConditionalUpdate: true,
    });

    const wsA = appA.workSessions.createWorkSession({
      domainSlug: 'team',
      title: 'Verify catalog rollout',
      goal: 'Create follow-up and track across machines',
      cwd: homeA,
    });

    // Create follow-up on Machine A with separate operator approval
    const created = await appA.postCompletion.createApprovedExternalFollowUp({
      sessionRef: wsA.id,
      title: 'Follow up on catalog indexing latency',
      evidenceRef: 'evidence-42',
      operationId: 'op-followup-42',
      attemptId: 'attempt-a-1',
      machineId: 'machine-a',
      authorization: {
        approverKind: 'operator',
        approvedBy: 'operator:alice',
        authorizationRef: 'auth-followup-42',
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.detail);
    expect(created.ref).toBe('CATALOG-1');
    expect(created.scopedRef).toMatch(/^trk1_/u);
    expect(created.link?.workSessionId).toBe(wsA.id);
    expect(created.link?.machineId).toBe('machine-a');

    // Machine B (completely independent orc.db and capability-ledger.db, only trusted binding + scopedRef!)
    const homeB = await makeTempDir('orc-stage4-machine-b-');
    const appB = trackApp(createOrcApp({ orcHome: homeB }));
    appB.capabilities.registerTrackerAdapter(sharedBackend);
    appB.domains.create({ slug: 'team', name: 'Team', defaultCwd: homeB });
    appB.capabilities.setTrackerBinding('team', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'shared-tracker',
      projects: ['catalog'],
      operations: ['tracker.get', 'tracker.create', 'tracker.update'],
      supportsConditionalUpdate: true,
    });

    const wsB = appB.workSessions.createWorkSession({
      domainSlug: 'team',
      title: 'Resume catalog follow-up on Machine B',
      goal: 'Continue work using portable scoped reference',
      cwd: homeB,
    });

    // Resume on Machine B with attempt 1 and attempt 2 -> many attempts linked to ONE external ref!
    const resumed1 = await appB.capabilities.resumeFromScopedTrackerRef({
      scopedRef: created.scopedRef,
      workSessionId: wsB.id,
      sessionCode: wsB.code,
      attemptId: 'attempt-b-1',
      machineId: 'machine-b',
    });
    expect(resumed1.ok).toBe(true);
    if (!resumed1.ok) throw new Error(resumed1.detail);
    expect(resumed1.issue.ref).toBe('CATALOG-1');
    expect(resumed1.issue.project).toBe('catalog');
    expect(resumed1.localSessionAutoCompleted).toBe(false);

    const resumed2 = await appB.capabilities.resumeFromScopedTrackerRef({
      scopedRef: created.scopedRef,
      workSessionId: wsB.id,
      sessionCode: wsB.code,
      attemptId: 'attempt-b-2',
      machineId: 'machine-b',
    });
    expect(resumed2.ok).toBe(true);

    const linksOnB = appB.capabilities.listTrackerLinks({ scopedRef: created.scopedRef });
    expect(linksOnB).toHaveLength(2);
    expect(linksOnB.map((l) => l.attemptId).sort()).toEqual(['attempt-b-1', 'attempt-b-2']);

    // Independent local completion: resolve the external issue remotely and sync -> local WorkSession MUST NOT auto-complete!
    sharedBackend.setIssueStatusExternally('CATALOG-1', 'resolved');
    const syncRes = await appB.capabilities.syncExternalTrackerStatus({
      scopedRef: created.scopedRef,
    });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.issue?.status).toBe('resolved');
    expect(syncRes.localSessionAutoCompleted).toBe(false);
    expect(syncRes.links.every((l) => l.lastKnownStatus === 'resolved')).toBe(true);

    const liveWsB = appB.store.getWorkSessionById(wsB.id);
    expect(liveWsB?.status).not.toBe('done');
    expect(liveWsB?.status).toBe(wsB.status);

    // Cross-domain scopedRef reuse is denied!
    appB.domains.create({ slug: 'other', name: 'Other', defaultCwd: homeB });
    const crossDomain = await appB.capabilities.trackerGet({
      domain: 'other',
      scopedRef: created.scopedRef,
    });
    expect(crossDomain.ok).toBe(false);
    if (!crossDomain.ok) {
      expect(crossDomain.reason).toBe('denied');
    }
  });

  it('enforces conditional update gating and rejects stale revisions cleanly', async () => {
    // 1. Descriptor validation rejects backend advertising tracker.update without supportsConditionalUpdate=true
    const badDescriptorCheck = validateTrackerAdapterDescriptor({
      providerId: 'bad-tracker',
      contract: TRACKER_V1_CONTRACT,
      supportedOperations: ['tracker.get', 'tracker.update'],
      supportsConditionalUpdate: false,
      supportsIdempotency: false,
      supportsOperationLookup: false,
    });
    expect(badDescriptorCheck.ok).toBe(false);

    const dir = await makeTempDir('orc-stage4-cond-update-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'nocond', name: 'NoCond', defaultCwd: dir });
    app.domains.create({ slug: 'cond', name: 'Cond', defaultCwd: dir });

    // Registering a malformed adapter throws immediately
    const badAdapter: TrackerAdapter = {
      descriptor: {
        providerId: 'illegal-tracker',
        contract: TRACKER_V1_CONTRACT,
        supportedOperations: ['tracker.get', 'tracker.update'],
        supportsConditionalUpdate: false,
        supportsIdempotency: false,
        supportsOperationLookup: false,
      },
      async get() {
        throw new Error('unused');
      },
      async create() {
        throw new Error('unused');
      },
    };
    expect(() => app.capabilities.registerTrackerAdapter(badAdapter)).toThrow(
      /supportsConditionalUpdate/i,
    );

    // 2. Provider WITHOUT conditional update support blocks tracker.update with 0 outbound update calls
    const noCondAdapter = new FakeTrackerAdapter({
      providerId: 'basic-tracker',
      supportsConditionalUpdate: false,
    });
    noCondAdapter.seedIssue({ ref: 'BASIC-1', project: 'catalog', title: 'Basic issue' });
    app.capabilities.registerTrackerAdapter(noCondAdapter);
    app.capabilities.setTrackerBinding('nocond', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'basic-tracker',
      projects: ['catalog'],
      operations: ['tracker.get', 'tracker.create', 'tracker.update'],
    });
    const blockedUpdate = await app.capabilities.trackerUpdate({
      domain: 'nocond',
      ref: 'BASIC-1',
      expectedRevision: 'rev:1',
      note: 'Should be unsupported',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(blockedUpdate.ok).toBe(false);
    if (!blockedUpdate.ok) {
      expect(blockedUpdate.reason).toBe('unsupported');
    }
    expect(noCondAdapter.updateCalls).toBe(0);

    // 3. Capable provider accepts matching revision and rejects stale revision with conflict + currentRevision
    const condAdapter = new FakeTrackerAdapter({
      providerId: 'capable-tracker',
      supportsConditionalUpdate: true,
    });
    condAdapter.seedIssue({ ref: 'CAP-1', project: 'catalog', title: 'Capable issue' });
    app.capabilities.registerTrackerAdapter(condAdapter);
    app.capabilities.setTrackerBinding('cond', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'capable-tracker',
      projects: ['catalog'],
      operations: ['tracker.get', 'tracker.create', 'tracker.update'],
      supportsConditionalUpdate: true,
    });

    const okUpdate = await app.capabilities.trackerUpdate({
      domain: 'cond',
      ref: 'CAP-1',
      expectedRevision: 'rev:1',
      note: 'Verified step 1',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(okUpdate.ok).toBe(true);
    if (okUpdate.ok) {
      expect(okUpdate.revision).toBe('rev:2');
    }

    const staleUpdate = await app.capabilities.trackerUpdate({
      domain: 'cond',
      ref: 'CAP-1',
      expectedRevision: 'rev:1', // Stale! Current is rev:2
      note: 'Should reject stale revision',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(staleUpdate.ok).toBe(false);
    if (!staleUpdate.ok) {
      expect(staleUpdate.reason).toBe('conflict');
      expect(staleUpdate.currentRevision).toBe('rev:2');
    }
  });

  it('prevents duplicate creation, enforces unambiguous project resolution, blocks Skill/worker approval, and filters private fields inbound & outbound', async () => {
    const dir = await makeTempDir('orc-stage4-dedup-privacy-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    const adapter = new FakeTrackerAdapter({
      providerId: 'privacy-tracker',
      supportsConditionalUpdate: true,
    });
    adapter.seedIssue({
      ref: 'CATALOG-99',
      project: 'catalog',
      title: 'Existing catalog alert for /home/alice/private/secret.txt',
      privateFields: {
        internalNotes: 'TOP_SECRET_INTERNAL_NOTE',
        customerEmail: 'pii@example.invalid',
        rawTranscript: 'Full conversation dump',
      },
    });
    app.capabilities.registerTrackerAdapter(adapter);
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });
    app.capabilities.setTrackerBinding('team', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'privacy-tracker',
      projects: ['catalog', 'billing'],
      operations: ['tracker.get', 'tracker.create', 'tracker.update'],
      supportsConditionalUpdate: true,
    });

    const ws = app.workSessions.createWorkSession({
      domainSlug: 'team',
      title: 'Privacy & dedup check',
      goal: 'Verify stage 4 guardrails',
      cwd: dir,
    });

    // 1. Multi-project binding MUST NOT infer project from title text
    const ambiguousProposal = await app.postCompletion.proposeExternalFollowUp({
      sessionRef: ws.id,
      title: 'Fix billing retry timeout',
      evidenceRef: 'ev-bill-1',
    });
    expect(ambiguousProposal.ok).toBe(false);
    expect(ambiguousProposal.detail).toMatch(/multiple projects/i);

    // 2. Explicit project detects duplicate via findDuplicates
    const dupProposal = await app.postCompletion.proposeExternalFollowUp({
      sessionRef: ws.id,
      project: 'catalog',
      title: 'Existing catalog alert',
      evidenceRef: 'ev-cat-99',
    });
    expect(dupProposal.ok).toBe(true);
    expect(dupProposal.dedupeStatus).toBe('duplicate_found');
    expect(dupProposal.existingMatches.map((m) => m.ref)).toEqual(['CATALOG-99']);

    // 3. Inbound private field filtering strips all non-allowlisted fields & redacts local paths
    const fetched = await app.capabilities.trackerGet({
      domain: 'team',
      ref: 'CATALOG-99',
      role: 'worker',
    });
    expect(fetched.ok).toBe(true);
    if (fetched.ok) {
      expect(fetched.issue.title).not.toContain('/home/alice/private/secret.txt');
      expect(fetched.issue.title).toContain('<local-path>');
      const rawObj = fetched.issue as unknown as Record<string, unknown>;
      expect(rawObj['internalNotes']).toBeUndefined();
      expect(rawObj['customerEmail']).toBeUndefined();
      expect(rawObj['rawTranscript']).toBeUndefined();
      for (const k of Object.keys(rawObj)) {
        expect(
          TRACKER_ALLOWED_INBOUND_FIELDS.has(k) ||
            k === 'scopedRef' ||
            k === 'scope' ||
            k === 'observedAt',
        ).toBe(true);
      }
    }

    // 4. Outbound secret rejection & Skill/worker approval rejection (0 outbound creates)
    const secretCreate = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Leak sk-1234567890abcdefghijklmnop',
      evidenceRef: 'ev-sec',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(secretCreate.ok).toBe(false);
    expect(adapter.createCalls).toBe(0);

    const skillCreate = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Skill trying to self-approve',
      evidenceRef: 'ev-skill',
      authorization: { approverKind: 'skill', approvedBy: 'release-skill' },
    });
    expect(skillCreate.ok).toBe(false);
    expect(adapter.createCalls).toBe(0);

    const workerCreate = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Worker trying to write',
      evidenceRef: 'ev-worker',
      role: 'worker',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(workerCreate.ok).toBe(false);
    expect(adapter.createCalls).toBe(0);

    // 5. Outbound local path filtering + operationId duplicate prevention + changed payload rejection
    const c1 = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Investigate failure in /home/dev/work/service.ts',
      evidenceRef: 'ev-dedup-1',
      operationId: 'op-trk-dedup-1',
      workSessionId: ws.id,
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(c1.ok).toBe(true);
    if (!c1.ok) throw new Error(c1.detail);
    expect(c1.deduplicated).toBe(false);
    expect(adapter.createCalls).toBe(1);
    expect(adapter.issues.get(c1.ref)?.title).not.toContain('/home/dev/work/service.ts');
    expect(adapter.issues.get(c1.ref)?.title).toContain('<local-path>');

    // Identical retry deduplicates with 0 extra create calls
    const c2 = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Investigate failure in /home/dev/work/service.ts',
      evidenceRef: 'ev-dedup-1',
      operationId: 'op-trk-dedup-1',
      workSessionId: ws.id,
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(c2.ok).toBe(true);
    if (c2.ok) {
      expect(c2.deduplicated).toBe(true);
      expect(c2.ref).toBe(c1.ref);
    }
    expect(adapter.createCalls).toBe(1);

    // Changed payload with same operationId is rejected with conflict
    const cConflict = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Different title reusing same operationId',
      evidenceRef: 'ev-dedup-1',
      operationId: 'op-trk-dedup-1',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(cConflict.ok).toBe(false);
    if (!cConflict.ok) {
      expect(cConflict.reason).toBe('conflict');
    }
    expect(adapter.createCalls).toBe(1);
  });

  it('wires MCP tracker adapter end-to-end with read-only cap_tracker_get, raw alias suppression, private field filtering, and stale revision conflict', async () => {
    const dir = await makeTempDir('orc-stage4-mcp-tracker-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    const teamDomain = app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    const mockMcp = await startMockMcpTrackerServer();

    await app.upsertExternalMcpServer({
      id: 'issues_mcp',
      transport: 'http',
      url: mockMcp.url,
      allowTools: ['lookup_issue', 'open_issue', 'update_issue'],
    });
    app.upsertExternalMcpProfile({
      id: 'issues',
      domains: ['team'],
      serverTools: {
        issues_mcp: ['lookup_issue', 'open_issue', 'update_issue'],
      },
    });
    app.capabilities.setTrackerBinding('team', {
      contract: TRACKER_V1_CONTRACT,
      profileId: 'issues',
      projects: ['catalog'],
      tools: {
        'tracker.get': 'lookup_issue',
        'tracker.create': 'open_issue',
        'tracker.update': 'update_issue',
      },
      supportsConditionalUpdate: true,
    });

    await app.mcpClients.probeServer('issues_mcp');

    // 1. Plugin exposes read-only cap_tracker_get ONLY and suppresses raw ext_issues_mcp__* aliases!
    const bundle = app.plugins.resolve({
      mode: 'task_worker',
      domainId: teamDomain.id,
      domainSlug: 'team',
      sessionId: 'ses_trk_mcp',
      cwd: dir,
      permissionMode: 'ask',
      activeMcpProfiles: ['issues'],
    });
    const names = bundle.tools.map((t) => t.name);
    expect(names).toContain('cap_tracker_get');
    expect(names).not.toContain('cap_tracker_create');
    expect(names).not.toContain('cap_tracker_update');
    expect(names).not.toContain('ext_issues_mcp__lookup_issue');
    expect(names).not.toContain('ext_issues_mcp__open_issue');
    expect(names).not.toContain('ext_issues_mcp__update_issue');

    const getTool = bundle.tools.find((t) => t.name === 'cap_tracker_get')!;
    expect(getTool.tier).toBe('readonly');
    expect(getTool.externalServerId).toBe('issues_mcp');

    // 2. Create -> Read via cap_tracker_get (verifying private fields stripped) -> Update -> Stale revision conflict
    const created = await app.capabilities.trackerCreate({
      domain: 'team',
      title: 'Verify MCP tracker path /home/user/repo/file.ts',
      evidenceRef: 'ev-mcp-1',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.detail);
    expect(created.ref).toBe('CATALOG-1');

    // Verify outbound args were filtered before reaching MCP server
    const createCall = mockMcp.state.capturedOutboundArgs.find((c) => c.tool === 'open_issue');
    expect(String(createCall?.args['title'])).not.toContain('/home/user/repo/file.ts');
    expect(String(createCall?.args['title'])).toContain('<local-path>');

    // Execute cap_tracker_get as task_worker -> private upstream fields MUST be stripped!
    const toolRes = await getTool.execute(
      { scopedRef: created.scopedRef },
      { runId: 'run_1', sessionId: 'ses_trk_mcp', signal: new AbortController().signal },
    );
    expect(toolRes.isError).toBe(false);
    expect(toolRes.content).not.toContain('CONFIDENTIAL_INTERNAL_COMMENT');
    expect(toolRes.content).not.toContain('DO_NOT_LEAK');
    expect(toolRes.content).not.toContain('customer@example.invalid');
    const parsedGet = JSON.parse(toolRes.content) as {
      ok: boolean;
      issue: { ref: string; revision: string; scope: { provider: string } };
    };
    expect(parsedGet.ok).toBe(true);
    expect(parsedGet.issue.ref).toBe('CATALOG-1');
    expect(parsedGet.issue.scope.provider).toBe(MCP_PROFILE_TRACKER_PROVIDER_ID);

    // Conditional update succeeds on rev:1 -> rev:2, then fails with conflict on stale rev:1
    const upd1 = await app.capabilities.trackerUpdate({
      scopedRef: created.scopedRef,
      expectedRevision: 'rev:1',
      note: 'Progress note 1',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(upd1.ok).toBe(true);
    if (upd1.ok) {
      expect(upd1.revision).toBe('rev:2');
    }

    const updStale = await app.capabilities.trackerUpdate({
      scopedRef: created.scopedRef,
      expectedRevision: 'rev:1',
      note: 'Stale note',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(updStale.ok).toBe(false);
    if (!updStale.ok) {
      expect(updStale.reason).toBe('conflict');
      expect(updStale.currentRevision).toBe('rev:2');
    }
  });

  it('reconciles tracker.create intents safely (no knowledge.write misrouting, binding-change guard, and no non-idempotent duplicate create)', async () => {
    const dir = await makeTempDir('orc-stage4-reconcile-');
    const app = trackApp(createOrcApp({ orcHome: dir }));
    app.domains.create({ slug: 'team', name: 'Team', defaultCwd: dir });

    // Non-idempotent tracker returning 'unknown' on first create (simulating lost ack / timeout)
    let createCalls = 0;
    const nonIdempotentTracker: TrackerAdapter = {
      descriptor: {
        providerId: 'flaky-tracker',
        contract: TRACKER_V1_CONTRACT,
        supportedOperations: ['tracker.get', 'tracker.create'],
        supportsConditionalUpdate: false,
        supportsIdempotency: false,
        supportsOperationLookup: false,
      },
      async get(call) {
        return { ok: false, reason: 'missing', ref: call.ref, observedAt: new Date().toISOString() };
      },
      async create(_call, ctx) {
        createCalls += 1;
        if (createCalls === 1) {
          return {
            state: 'unknown',
            correlationId: ctx.requestId,
            detail: 'Timeout after sending create request',
          };
        }
        return { state: 'applied', receipt: `CATALOG-${createCalls}`, revision: 'rev:1' };
      },
    };
    app.capabilities.registerTrackerAdapter(nonIdempotentTracker);
    const binding = app.capabilities.setTrackerBinding('team', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'flaky-tracker',
      projects: ['catalog'],
      operations: ['tracker.get', 'tracker.create'],
    });

    // 1. First trackerCreate returns 'unknown' -> leaves intent in 'dispatched'
    const first = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Follow up flaky timeout',
      evidenceRef: 'ev-flaky-1',
      operationId: 'op-flaky-1',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.reason).toBe('unknown');
    }
    expect(createCalls).toBe(1);

    // 2. Retrying trackerCreate with same operationId on non-idempotent provider MUST NOT blindly re-create!
    const retryDirect = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Follow up flaky timeout',
      evidenceRef: 'ev-flaky-1',
      operationId: 'op-flaky-1',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(retryDirect.ok).toBe(false);
    if (!retryDirect.ok) {
      expect(retryDirect.reason).toBe('unknown');
      expect(retryDirect.detail).toMatch(/refusing non-idempotent duplicate create/i);
    }
    expect(createCalls).toBe(1);

    // 3. reconcilePendingIntents on dispatched non-idempotent tracker.create marks it 'unresolved' (0 duplicate creates, no knowledge.write misrouting)
    const recNonIdem = await app.capabilities.reconcilePendingIntents({
      domain: 'team',
      nowMs: Date.now() + 60_000,
    });
    expect(recNonIdem.checked).toBe(1);
    expect(recNonIdem.results[0]?.finalStatus).toBe('unresolved');
    expect(recNonIdem.results[0]?.action).toBe('marked_unresolved');
    expect(recNonIdem.results[0]?.detail).toMatch(/tracker\.create/i);
    expect(createCalls).toBe(1);

    // 4. Approved tracker.create intent dispatches through TrackerAdapter.create (NEVER knowledge.write) and creates tracker_link
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'team',
      title: 'Reconcile tracker create',
      goal: 'Verify Stage 3 reconciliation for tracker.create intents',
      cwd: dir,
    });
    const store = app.capabilities.getLedgerStore();
    const approvedPayload = {
      op: 'tracker.create',
      project: 'catalog',
      title: 'Dispatched via Stage 3 reconciliation',
      evidenceRef: 'ev-rec-approved',
    };
    const seededApproved = store.createOrReuseWriteIntent({
      domain: 'team',
      bindingKey: binding.bindingKey,
      bindingVersion: binding.bindingVersion,
      contract: TRACKER_V1_CONTRACT,
      providerId: 'flaky-tracker',
      targetKind: 'tracker.create',
      operationId: 'op-approved-1',
      payloadDigest: 'sha256:approved-tracker-digest',
      payloadJson: JSON.stringify(approvedPayload),
      redactedPreview: '[catalog] Dispatched via Stage 3 reconciliation',
      destination: `${binding.bindingKey}/catalog`,
      requiredPermission: 'capability:flaky-tracker:tracker.create',
      requiredForCloseout: false,
      workSessionId: ws.id,
    });
    expect(seededApproved.ok).toBe(true);
    if (!seededApproved.ok) throw new Error('expected intent');
    store.approveWriteIntent(seededApproved.intent.intentId, {
      authorizationRef: 'auth_op_1',
      approvedBy: 'op',
    });

    const recApproved = await app.capabilities.reconcilePendingIntents({
      intentId: seededApproved.intent.intentId,
    });
    expect(recApproved.results[0]?.finalStatus).toBe('applied');
    expect(recApproved.results[0]?.intent.receipt).toBe('CATALOG-2');
    expect(createCalls).toBe(2);
    expect(
      app.capabilities.listTrackerLinks({ workSessionId: ws.id }).some((l) => l.externalRef === 'CATALOG-2'),
    ).toBe(true);

    // 5. Pending tracker.create intent marks unresolved instead of misrouting to knowledgeService.getJobStatus
    const seededPending = store.createOrReuseWriteIntent({
      domain: 'team',
      bindingKey: binding.bindingKey,
      bindingVersion: binding.bindingVersion,
      contract: TRACKER_V1_CONTRACT,
      providerId: 'flaky-tracker',
      targetKind: 'tracker.create',
      operationId: 'op-pending-1',
      payloadDigest: 'sha256:pending-tracker-digest',
      payloadJson: JSON.stringify(approvedPayload),
      redactedPreview: '[catalog] Pending tracker create',
      destination: `${binding.bindingKey}/catalog`,
      requiredPermission: 'capability:flaky-tracker:tracker.create',
      requiredForCloseout: false,
    });
    expect(seededPending.ok).toBe(true);
    if (!seededPending.ok) throw new Error('expected intent');
    store.approveWriteIntent(seededPending.intent.intentId, {
      authorizationRef: 'auth_op_2',
      approvedBy: 'op',
    });
    store.claimWriteIntentAtomically(seededPending.intent.intentId, 'w1', 1000, Date.now() - 5000);
    store.recordWriteIntentOutcome(seededPending.intent.intentId, 'w1', {
      status: 'pending',
      jobRef: 'trk_job_99',
    });

    const recPending = await app.capabilities.reconcilePendingIntents({
      intentId: seededPending.intent.intentId,
      nowMs: Date.now() + 60_000,
    });
    expect(recPending.results[0]?.finalStatus).toBe('unresolved');
    expect(recPending.results[0]?.detail).toMatch(/Tracker provider 'flaky-tracker'/i);

    // 6. Changing tracker binding version blocks in-flight approved tracker.create (verifyIntentBindingUnchanged)
    const seededChanged = store.createOrReuseWriteIntent({
      domain: 'team',
      bindingKey: binding.bindingKey,
      bindingVersion: binding.bindingVersion,
      contract: TRACKER_V1_CONTRACT,
      providerId: 'flaky-tracker',
      targetKind: 'tracker.create',
      operationId: 'op-changed-1',
      payloadDigest: 'sha256:changed-tracker-digest',
      payloadJson: JSON.stringify(approvedPayload),
      redactedPreview: '[catalog] Binding changed guard',
      destination: `${binding.bindingKey}/catalog`,
      requiredPermission: 'capability:flaky-tracker:tracker.create',
      requiredForCloseout: false,
    });
    expect(seededChanged.ok).toBe(true);
    if (!seededChanged.ok) throw new Error('expected intent');
    store.approveWriteIntent(seededChanged.intent.intentId, {
      authorizationRef: 'auth_op_3',
      approvedBy: 'op',
    });

    // Mutate tracker binding (add another project -> new bindingVersion tv1:...)
    app.capabilities.setTrackerBinding('team', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'flaky-tracker',
      projects: ['catalog', 'infra'],
      operations: ['tracker.get', 'tracker.create'],
    });
    const prevCalls = createCalls;
    const recChanged = await app.capabilities.reconcilePendingIntents({
      intentId: seededChanged.intent.intentId,
    });
    expect(recChanged.results[0]?.finalStatus).toBe('unresolved');
    expect(recChanged.results[0]?.detail).toMatch(/Tracker binding for domain 'team' changed/i);
    expect(createCalls).toBe(prevCalls);

    // 7. Dispatched tracker.create with operation lookup reconciles applied issue with 0 duplicate creates
    const lookupTracker = new FakeTrackerAdapter({
      providerId: 'lookup-tracker',
      supportsIdempotency: false,
      supportsOperationLookup: true,
    });
    app.capabilities.registerTrackerAdapter(lookupTracker);
    const lookupBinding = app.capabilities.setTrackerBinding('team', {
      contract: TRACKER_V1_CONTRACT,
      provider: 'lookup-tracker',
      projects: ['catalog'],
      operations: ['tracker.get', 'tracker.create'],
    });

    // Pre-apply remotely (simulating crash after remote create succeeded before local outcome persisted)
    const remoteRes = await lookupTracker.create(
      { op: 'tracker.create', project: 'catalog', title: 'Lost ack issue', evidenceRef: 'ev-lost-1' },
      {
        domain: 'team',
        bindingKey: lookupBinding.bindingKey,
        bindingVersion: lookupBinding.bindingVersion,
        contract: TRACKER_V1_CONTRACT,
        provider: 'lookup-tracker',
        role: 'operator',
        requestId: 'req_1',
        deadlineAt: new Date(Date.now() + 10_000).toISOString(),
        operationId: 'op-lost-ack',
      },
    );
    expect(remoteRes.state).toBe('applied');
    expect(lookupTracker.createCalls).toBe(1);

    // Persist matching intent as 'dispatched' and verify retry via trackerCreate reconciles cleanly without a second create!
    const lostAckDigest = (await import('../src/domain/capability-tracker.js')).computeTrackerPayloadDigest({
      op: 'tracker.create',
      project: 'catalog',
      title: 'Lost ack issue',
      evidenceRef: 'ev-lost-1',
    });
    const seededLost = store.createOrReuseWriteIntent({
      domain: 'team',
      bindingKey: lookupBinding.bindingKey,
      bindingVersion: lookupBinding.bindingVersion,
      contract: TRACKER_V1_CONTRACT,
      providerId: 'lookup-tracker',
      targetKind: 'tracker.create',
      operationId: 'op-lost-ack',
      payloadDigest: lostAckDigest,
      payloadJson: JSON.stringify({
        op: 'tracker.create',
        project: 'catalog',
        title: 'Lost ack issue',
        evidenceRef: 'ev-lost-1',
      }),
      redactedPreview: '[catalog] Lost ack issue',
      destination: `${lookupBinding.bindingKey}/catalog`,
      requiredPermission: 'capability:lookup-tracker:tracker.create',
      requiredForCloseout: false,
    });
    expect(seededLost.ok).toBe(true);
    if (!seededLost.ok) throw new Error('expected intent');
    store.approveWriteIntent(seededLost.intent.intentId, {
      authorizationRef: 'auth_lost',
      approvedBy: 'op',
    });
    store.claimWriteIntentAtomically(seededLost.intent.intentId, 'w_old', 1000, Date.now() - 5000);
    store.markWriteIntentDispatched(seededLost.intent.intentId, 'w_old', 'corr_lost');

    const retried = await app.capabilities.trackerCreate({
      domain: 'team',
      project: 'catalog',
      title: 'Lost ack issue',
      evidenceRef: 'ev-lost-1',
      operationId: 'op-lost-ack',
      authorization: { approverKind: 'operator', approvedBy: 'op' },
    });
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      expect(retried.deduplicated).toBe(true);
      expect(retried.ref).toBe('CATALOG-1');
    }
    expect(lookupTracker.createCalls).toBe(1);
  });
});
