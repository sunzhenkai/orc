import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { extractRoleMentionNames, parseRoleInvocation } from '../src/domain/role-mentions.js';
import {
  isReadOnlyRole,
  parseRoleAssignReference,
  ROLE_IDS,
  SPECIALIST_ROLE_IDS,
} from '../src/domain/roles.js';
import { parseBindingSpec } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function initDirtyGitRepo(): Promise<string> {
  const dir = await makeTempDir('orc-reviewer-repo-');
  await git(dir, 'init', '-b', 'main');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test User');
  await fs.writeFile(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'init');
  await fs.writeFile(path.join(dir, 'app.ts'), 'export const v = 2;\n', 'utf8');
  return dir;
}

function seedProvidersAndAcp(app: ReturnType<typeof createOrcApp>) {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
  });
  app.agents.addProvider({
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'test-key',
    defaultModel: 'claude-sonnet-4',
    models: ['claude-sonnet-4', 'claude-opus-4'],
  });
  app.agents.updateHarnixSettings({
    defaultKind: 'native',
    native: { providerInstanceId: 'openai', model: 'gpt-5' },
    acp: {
      defaultAgentId: 'codex',
      agents: {
        codex: {
          id: 'codex',
          name: 'Codex',
          command: 'codex-acp',
          args: [],
          enabled: true,
          envPassthrough: ['PATH'],
          initTimeoutMs: 5000,
          idleTimeoutMs: 5000,
          permission: { allowRead: true, allowWrite: false, allowExecute: false },
        },
      },
    },
  });
}

describe('s60: Reviewer specialist role, SQLite v14 migration & ReviewService integration', () => {
  it('registers reviewer as a read-only specialist role and parses @reviewer mentions and assignments', async () => {
    expect(ROLE_IDS).toContain('reviewer');
    expect(ROLE_IDS).toHaveLength(10);
    expect(SPECIALIST_ROLE_IDS).toContain('reviewer');
    expect(isReadOnlyRole('reviewer')).toBe(true);
    expect(parseRoleAssignReference('@reviewer')).toBe('reviewer');
    expect(parseRoleAssignReference('role:reviewer')).toBe('reviewer');

    expect(parseRoleInvocation('@reviewer 评审这个认证方案的边界风险')).toEqual({
      roleId: 'reviewer',
      prompt: '评审这个认证方案的边界风险',
      rawToken: '@reviewer',
      isInline: false,
    });
    expect(extractRoleMentionNames('@reviewer check @src/domain/roles.ts with @oracle')).toEqual([
      'reviewer',
      'oracle',
    ]);

    const dir = await makeTempDir('orc-reviewer-ro-');
    const bridge = new FakeBridge(async () => ({ text: 'Verdict: 1 P1 issue found.' }));
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      app.roles.setRoleBinding('reviewer', parseBindingSpec('acp:codex@o3'), {
        domain: app.domains.getActive(),
      });

      const views = app.roles.listRoles(app.domains.getActive());
      expect(views.map((v) => v.id)).toEqual([...ROLE_IDS]);
      const reviewerView = views.find((v) => v.id === 'reviewer');
      expect(reviewerView?.permissionPolicy).toBe('readonly');
      expect(reviewerView?.effectiveLabel).toBe('acp:codex@o3');

      const res = await app.delegations.runSpecialist('reviewer', 'Audit error handling', {
        cwd: dir,
        permissionMode: 'auto',
      });
      expect(res.delegation.roleId).toBe('reviewer');
      expect(res.delegation.status).toBe('completed');
      expect(bridge.calls[0]?.binding.permissionMode).toBe('readonly');
      expect(bridge.calls[0]?.binding.acpAgentId).toBe('codex');
      expect(bridge.calls[0]?.binding.model).toBe('o3');
      expect(bridge.calls[0]?.reasoningEffort).toBe('high');
      expect(bridge.calls[0]?.systemPrompt).toContain('Role: Reviewer');
      expect(bridge.closedSessions.some((s) => s.includes('role_reviewer_'))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('migrates a v13 database with the legacy 6-role CHECK constraint to v14 losslessly and allows reviewer delegations', async () => {
    const dir = await makeTempDir('orc-v13-to-v14-');
    const dbPath = path.join(dir, 'orc.db');

    // Create a fresh DB then downgrade role_delegations + schema_migrations back to v13 shape
    const bootstrap = createOrcApp({ dbPath, homeDir: dir, bridge: new FakeBridge() });
    const domainId = bootstrap.domains.getActive().id;
    await bootstrap.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF;');
    raw.exec(`
      DROP TABLE role_delegations;
      CREATE TABLE role_delegations (
        id TEXT PRIMARY KEY,
        domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
        parent_session_id TEXT,
        work_session_id TEXT,
        role_id TEXT NOT NULL CHECK (role_id IN ('orchestrator','explorer','oracle','council','designer','fixer')),
        mode TEXT NOT NULL CHECK (mode IN ('sync','background','direct','council')),
        prompt TEXT NOT NULL,
        binding_label TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
        result_summary TEXT,
        result_content TEXT,
        council_payload_json TEXT,
        error TEXT,
        duration_ms INTEGER,
        owner_pid INTEGER,
        owner_token TEXT,
        heartbeat_at TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO role_delegations (
        id, domain_id, role_id, mode, prompt, binding_label, status,
        started_at, created_at, updated_at
      ) VALUES (
        'dlg_legacy_1', '${domainId}', 'oracle', 'sync', 'legacy architecture check',
        'native:openai@gpt-5', 'completed',
        '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
      );
      DELETE FROM schema_migrations WHERE version >= 14;
    `);
    // Verify legacy v13 table rejects 'reviewer' before migration
    expect(() =>
      raw.exec(`
        INSERT INTO role_delegations (
          id, domain_id, role_id, mode, prompt, binding_label, status,
          started_at, created_at, updated_at
        ) VALUES (
          'dlg_should_fail', '${domainId}', 'reviewer', 'sync', 'test',
          'native:openai@gpt-5', 'completed',
          '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
        );
      `),
    ).toThrow(/CHECK constraint failed/u);
    raw.close();

    // Reopen through OrcApp -> v14 migration executes automatically
    const bridge = new FakeBridge(async () => ({ text: 'Reviewer post-migration output' }));
    const app = createOrcApp({ dbPath, homeDir: dir, bridge });
    try {
      seedProvidersAndAcp(app);
      const res = await app.delegations.runSpecialist('reviewer', 'Post-migration review', {
        cwd: dir,
      });
      expect(res.delegation.roleId).toBe('reviewer');

      const all = app.delegations.listDelegations({ domainSlug: 'default' });
      expect(all.map((d) => d.id)).toContain('dlg_legacy_1');
      expect(all.map((d) => d.roleId)).toContain('reviewer');
    } finally {
      await app.close();
    }
  });

  it('auto-uses configured reviewer binding in ReviewService while preserving activeBinding fallback and explicit --agent override', async () => {
    const repoDir = await initDirtyGitRepo();
    const orcHome = await makeTempDir('orc-reviewer-home-');
    const cleanReviewJson = [
      '```json',
      JSON.stringify({
        status: 'complete',
        message: 'builtin review: 0 finding(s) across 1 file(s)',
        comments: [],
        warnings: ['[verified] app.ts:1: simple constant bump'],
      }),
      '```',
    ].join('\n');
    const bridge = new FakeBridge(async () => ({ text: cleanReviewJson }));
    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvidersAndAcp(app);
      app.domains.update('default', { defaultCwd: repoDir });

      // 1. When reviewer role is NOT configured, activeBinding is preserved (zero regression)
      const r1 = await app.review.runReview({
        cwd: repoDir,
        mode: 'uncommitted',
        engine: 'builtin',
        activeBinding: parseBindingSpec('native:openai@gpt-5-mini'),
      });
      expect(r1.agentRef).toBe('native:openai');
      expect(r1.model).toBe('gpt-5-mini');

      // 2. Once reviewer role IS configured, ReviewService picks it automatically when --agent is omitted
      app.roles.setRoleBinding('reviewer', {
        ...parseBindingSpec('native:anthropic@claude-sonnet-4'),
        reasoningEffort: 'medium',
      });
      const r2 = await app.review.runReview({
        cwd: repoDir,
        mode: 'uncommitted',
        engine: 'builtin',
        activeBinding: parseBindingSpec('native:openai@gpt-5-mini'),
      });
      expect(r2.agentRef).toBe('native:anthropic');
      expect(r2.model).toBe('claude-sonnet-4');
      expect(r2.reasoningEffort).toBe('medium');

      // 3. Explicit agentSpec still overrides configured reviewer role
      app.roles.setRoleBinding('oracle', parseBindingSpec('acp:codex@o3'));
      const r3 = await app.review.runReview({
        cwd: repoDir,
        mode: 'uncommitted',
        engine: 'builtin',
        agentSpec: '@oracle',
        activeBinding: parseBindingSpec('native:openai@gpt-5-mini'),
      });
      expect(r3.agentRef).toBe('acp:codex');
      expect(r3.model).toBe('o3');
    } finally {
      await app.close();
    }
  });

  it('wires reviewer into orch_consult_role, orch_delegate_role, orch_run_review, and task_assign_worker', async () => {
    const repoDir = await initDirtyGitRepo();
    const orcHome = await makeTempDir('orc-reviewer-plugins-');
    const cleanReviewJson = [
      '```json',
      JSON.stringify({
        status: 'complete',
        message: 'builtin review: 0 finding(s) across 1 file(s)',
        comments: [],
        warnings: ['[verified] app.ts:1: clean'],
      }),
      '```',
    ].join('\n');
    const bridge = new FakeBridge(async (req) => {
      if (req.systemPrompt?.includes('way2cr review methodology')) {
        return { text: cleanReviewJson };
      }
      return { text: `ok from ${req.binding.model ?? req.binding.acpAgentId}` };
    });
    const app = createOrcApp({ orcHome, bridge });
    try {
      seedProvidersAndAcp(app);
      app.domains.update('default', { defaultCwd: repoDir });
      app.roles.setRoleBinding('reviewer', parseBindingSpec('native:anthropic@claude-opus-4'));
      app.roles.setRoleBinding('oracle', parseBindingSpec('native:openai@gpt-5-mini'));

      const ws = app.workSessions.createWorkSession({
        domainSlug: 'default',
        title: 'Reviewer Plugin Test',
        goal: 'Verify reviewer across MCP tools and DAG tasks',
        cwd: repoDir,
      });

      const bundle = app.plugins.resolve({
        mode: 'work_session',
        domainId: app.domains.getActive().id,
        domainSlug: 'default',
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        cwd: repoDir,
        permissionMode: 'auto',
      });
      const byName = new Map(bundle.tools.map((t) => [t.name, t]));
      const execCtx = {
        runId: 'r_reviewer',
        sessionId: ws.transcriptSessionId,
        signal: new AbortController().signal,
      };

      // orch_consult_role(reviewer)
      const consultRes = await byName.get('orch_consult_role')!.execute(
        { roleId: 'reviewer', prompt: 'Review plan tradeoffs' },
        execCtx,
      );
      expect(consultRes.isError).toBe(false);
      expect(consultRes.content).toContain('claude-opus-4');

      // orch_delegate_role(reviewer)
      const delegateRes = await byName.get('orch_delegate_role')!.execute(
        { roleId: 'reviewer', prompt: 'Audit module boundary' },
        execCtx,
      );
      expect(delegateRes.isError).toBe(false);
      expect(delegateRes.content).toContain('claude-opus-4');

      // orch_run_review inherits reviewer binding by default and honors explicit agentSpec
      const reviewDefault = await byName.get('orch_run_review')!.execute(
        { mode: 'uncommitted', engine: 'builtin' },
        execCtx,
      );
      expect(reviewDefault.isError).toBe(false);
      expect(JSON.parse(reviewDefault.content).model).toBe('claude-opus-4');

      const reviewOverride = await byName.get('orch_run_review')!.execute(
        { mode: 'uncommitted', engine: 'builtin', agentSpec: '@oracle' },
        execCtx,
      );
      expect(reviewOverride.isError).toBe(false);
      expect(JSON.parse(reviewOverride.content).model).toBe('gpt-5-mini');

      // task_assign_worker(@reviewer)
      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'T1',
        title: 'Run final review gate',
        objective: 'Review diff and report P0/P1 issues',
      });
      const assignRes = await byName.get('task_assign_worker')!.execute(
        { taskRef: 'T1', spec: '@reviewer' },
        execCtx,
      );
      expect(assignRes.isError).toBe(false);
      const assigned = JSON.parse(assignRes.content);
      expect(assigned.roleId).toBe('reviewer');
    } finally {
      await app.close();
    }
  });
});
