import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import {
  DomainService,
  formatDomainDetailLines,
  parseDomainDeleteSlashArgs,
} from '../src/app/domain-service.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildSageContextBrief } from '../src/app/sage-context.js';
import { buildCli } from '../src/cli/bin.js';
import {
  buildDomainPolicyPromptLines,
  formatDomainPolicySummary,
  mergeDomainPolicy,
  normalizeStoredDomainPolicy,
  resolveEffectiveDomainPolicy,
  validateDomainPolicy,
} from '../src/domain/domain-policy.js';
import { buildDeliveryWrapupProtocolLines } from '../src/domain/work-session-presets.js';
import { buildOrcConfigSnapshot } from '../src/plugins/orc-control-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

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

async function runCliJson(orcHome: string, argv: string[]): Promise<Record<string, unknown>> {
  const prevHome = process.env['ORC_HOME'];
  process.env['ORC_HOME'] = orcHome;
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cli = buildCli();
    cli.exitOverride();
    await cli.parseAsync(['node', 'orc', '-y', ...argv]);
    return JSON.parse(chunks.join('')) as Record<string, unknown>;
  } finally {
    process.stdout.write = origWrite;
    if (prevHome === undefined) {
      delete process.env['ORC_HOME'];
    } else {
      process.env['ORC_HOME'] = prevHome;
    }
  }
}

describe('S-187 Phase 1 · DomainPolicy pure domain module', () => {
  it('validates, normalizes, merges, and resolves sparse DomainPolicy overrides', () => {
    const validated = validateDomainPolicy({
      delivery: {
        mode: 'mr_required',
        releaseStages: ['merge_mr', 'build_image', 'canary', 'full_rollout'],
        approvalRequiredStages: ['canary', 'full_rollout'],
      },
      safety: {
        permissionMode: 'ask',
        dangerGuard: 'strict',
        useWorktree: true,
      },
      review: {
        requiredBeforeDelivery: true,
        engine: 'builtin',
        saveByDefault: true,
      },
      postCompletion: {
        enabled: false,
        requireTrackerUpdate: true,
      },
      guidelines: 'Always run full smoke checks before opening MR.',
    });

    expect(validated).toEqual({
      delivery: {
        mode: 'mr_required',
        releaseStages: ['merge_mr', 'build_image', 'canary', 'full_rollout'],
        approvalRequiredStages: ['canary', 'full_rollout'],
      },
      safety: {
        permissionMode: 'ask',
        dangerGuard: 'strict',
        useWorktree: true,
      },
      review: {
        requiredBeforeDelivery: true,
        engine: 'builtin',
        saveByDefault: true,
      },
      postCompletion: {
        enabled: false,
        requireTrackerUpdate: true,
      },
      guidelines: 'Always run full smoke checks before opening MR.',
    });

    // mr_required defaults to mr_only + protectDefaultBranch=true when unset
    const effective = resolveEffectiveDomainPolicy(
      {
        deliveryMode: 'auto_local_confirm_remote',
        permissionMode: 'auto',
        dangerGuard: false,
        useWorktree: false,
        reviewEngine: 'acp',
        postCompletionEnabled: true,
      },
      validated,
    );

    expect(effective.hasOverrides).toBe(true);
    expect(effective.delivery.mode).toBe('mr_required');
    expect(effective.delivery.mergeStrategy).toBe('mr_only');
    expect(effective.delivery.protectDefaultBranch).toBe(true);
    expect(effective.delivery.releaseStages).toEqual([
      'merge_mr',
      'build_image',
      'canary',
      'full_rollout',
    ]);
    expect(effective.delivery.approvalRequiredStages).toEqual(['canary', 'full_rollout']);
    expect(effective.safety).toEqual({
      permissionMode: 'ask',
      dangerGuard: true,
      dangerGuardMode: 'strict',
      useWorktree: true,
    });
    expect(effective.review).toEqual({
      requiredBeforeDelivery: true,
      engine: 'builtin',
      saveByDefault: true,
    });
    expect(effective.postCompletion).toEqual({
      enabled: false,
      requireTrackerUpdate: true,
    });
    expect(effective.guidelines).toBe('Always run full smoke checks before opening MR.');

    // Sparse merge & null clearing
    const patched = mergeDomainPolicy(validated, {
      delivery: { mergeStrategy: 'squash_mr', approvalRequiredStages: null },
      safety: { dangerGuard: false },
      guidelines: null,
    });
    expect(patched?.delivery?.mergeStrategy).toBe('squash_mr');
    expect(patched?.delivery?.approvalRequiredStages).toBeUndefined();
    expect(patched?.safety?.dangerGuard).toBe('off');
    expect(patched?.guidelines).toBeUndefined();
    expect(mergeDomainPolicy(patched, null)).toBeUndefined();

    // Formatting & prompt lines
    expect(formatDomainPolicySummary(undefined)).toBe('(inherit)');
    expect(formatDomainPolicySummary(validated)).toContain('delivery=mr_required');
    const promptLines = buildDomainPolicyPromptLines({ slug: 'team', name: 'Team' }, effective);
    expect(promptLines.join('\n')).toContain('mr_required');
    expect(promptLines.join('\n')).toContain('canary');
    expect(promptLines.join('\n')).toContain('Always run full smoke checks');
  });

  it('rejects invalid policy fields strictly and tolerates malformed stored JSON leniently', () => {
    expect(() => validateDomainPolicy({ unknownField: true })).toThrow(/Unknown domain policy field/u);
    expect(() =>
      validateDomainPolicy({
        delivery: {
          releaseStages: ['merge_mr', 'canary'],
          approvalRequiredStages: ['prod'],
        },
      }),
    ).toThrow(/not present in delivery\.releaseStages/u);
    expect(() => validateDomainPolicy({ delivery: { mode: 'invalid_mode' } })).toThrow(
      /Invalid domain delivery mode/u,
    );
    expect(() => validateDomainPolicy({ safety: { permissionMode: 'superuser' } })).toThrow(
      /Invalid 'safety\.permissionMode'/u,
    );

    const lenient = normalizeStoredDomainPolicy({
      delivery: { mode: 'mr_required', mergeStrategy: 'bad', releaseStages: ['merge', '', 42] },
      safety: { dangerGuard: true, permissionMode: 'invalid' },
      unknown: 'ignored',
    });
    expect(lenient).toEqual({
      delivery: { mode: 'mr_required', releaseStages: ['merge'] },
      safety: { dangerGuard: 'standard' },
    });
  });

  it('renders delivery wrap-up protocol lines for mr_required and auto_all', () => {
    const mrLines = buildDeliveryWrapupProtocolLines('mr_required', {
      mergeStrategy: 'squash_mr',
      protectDefaultBranch: true,
      releaseStages: ['merge_mr', 'canary', 'full_rollout'],
      approvalRequiredStages: ['canary', 'full_rollout'],
      reviewRequiredBeforeDelivery: true,
      requireTrackerUpdate: true,
    }).join('\n');

    expect(mrLines).toContain('deliveryMode=mr_required');
    expect(mrLines).toContain('mergeStrategy=squash_mr');
    expect(mrLines).toContain('NEVER merge directly into or push directly to the default branch');
    expect(mrLines).toContain('Pre-Delivery Review Gate');
    expect(mrLines).toContain('`merge_mr` → `canary` → `full_rollout`');
    expect(mrLines).toContain('External Tracker Update Required');

    const autoAllLines = buildDeliveryWrapupProtocolLines('auto_all', {
      protectDefaultBranch: true,
    }).join('\n');
    expect(autoAllLines).toContain('deliveryMode=auto_all');
    expect(autoAllLines).toContain('Protected Default Branch');
  });
});

describe('S-187 Phase 1 · SQLite v20 migration, local_domain_overrides & deleteDomain', () => {
  it('seeds ONLY default domain on empty DB and synchronizes local_domain_overrides', () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(20);
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const domains = store.listDomains();
      expect(domains).toHaveLength(1);
      expect(domains[0]?.slug).toBe('default');
      expect(domains[0]?.name).toBe('Default');
      expect(domains[0]?.isActive).toBe(true);

      const ov = store.getLocalDomainOverride('default');
      expect(ov).toMatchObject({ domainSlug: 'default', isActive: true });
      expect(ov?.defaultCwd).toBeUndefined();

      const created = store.createDomain({
        slug: 'eng',
        name: 'Engineering',
        defaultCwd: '/tmp/eng',
        envPassthrough: ['NODE_ENV'],
        policy: { delivery: { mode: 'mr_required' } },
      });
      expect(created.policy).toEqual({ delivery: { mode: 'mr_required' } });
      expect(created.envPassthrough).toEqual(['NODE_ENV']);
      expect(store.getLocalDomainOverride('eng')).toMatchObject({
        domainSlug: 'eng',
        defaultCwd: '/tmp/eng',
        isActive: false,
      });

      const active = store.setActiveDomain('eng');
      expect(active.isActive).toBe(true);
      expect(store.getLocalDomainOverride('eng')?.isActive).toBe(true);
      expect(store.getLocalDomainOverride('default')?.isActive).toBe(false);

      // Clearing defaultCwd to null keeps local_domain_overrides and domains synchronized
      const cleared = store.updateDomain('eng', { defaultCwd: null });
      expect(cleared.defaultCwd).toBeUndefined();
      expect(store.getLocalDomainOverride('eng')?.defaultCwd).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('upgrades a legacy v19 database with personal/work domains without data loss and backfills local_domain_overrides', async () => {
    const dir = await makeTempDir('orc-s187-v19-upgrade-');
    const dbPath = path.join(dir, 'orc.db');

    // Create schema, then roll back v20 artifacts to simulate a live v19 DB
    const seedStore = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    seedStore.db.exec('DROP TABLE local_domain_overrides;');
    seedStore.db.exec('DELETE FROM domains;');
    seedStore.db.exec(`
      INSERT INTO domains (id, slug, name, description, default_cwd, is_active, created_at, updated_at)
      VALUES
        ('dom_legacy_p', 'personal', 'Personal', 'Legacy personal', '/tmp/legacy-p', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('dom_legacy_w', 'work', 'Work', 'Legacy work', '/tmp/legacy-w', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    seedStore.createSession({
      domainId: 'dom_legacy_w',
      kind: 'main',
      title: 'Legacy Work Main',
      cwd: '/tmp/legacy-w',
    });
    seedStore.db.exec('DELETE FROM schema_migrations WHERE version >= 20;');
    seedStore.close();

    // Reopen to trigger v20 migration
    const upgraded = new SqliteStore({ dbPath, skipAutoMaintenance: true });
    try {
      const domains = upgraded.listDomains();
      expect(domains.map((d) => d.slug)).toEqual(['work', 'personal']);
      expect(upgraded.getActiveDomain().slug).toBe('work');
      expect(upgraded.getActiveDomain().defaultCwd).toBe('/tmp/legacy-w');

      expect(upgraded.getLocalDomainOverride('work')).toMatchObject({
        domainSlug: 'work',
        defaultCwd: '/tmp/legacy-w',
        isActive: true,
      });
      expect(upgraded.getLocalDomainOverride('personal')).toMatchObject({
        domainSlug: 'personal',
        defaultCwd: '/tmp/legacy-p',
        isActive: false,
      });

      // Local override takes precedence over domains.default_cwd if domains row changes (sync prep)
      upgraded.db
        .prepare("UPDATE domains SET default_cwd = '/remote/path' WHERE slug = 'work'")
        .run();
      expect(upgraded.getDomainBySlug('work')?.defaultCwd).toBe('/tmp/legacy-w');
      expect(upgraded.listSessions('dom_legacy_w')).toHaveLength(1);
    } finally {
      upgraded.close();
    }
  });

  it('enforces deleteDomain guards and supports transactional reassignTo and force cascade', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const domains = new DomainService(store);
    try {
      const defaultDom = domains.getActive();
      // Cannot delete last domain
      expect(() => domains.delete('default')).toThrow(/last remaining domain/u);

      const team = domains.create({ slug: 'team', name: 'Team' });
      // Cannot delete active domain
      expect(() => domains.delete('default')).toThrow(/Cannot delete active domain/u);

      // Attach main session, work session, wrapup, handoff, delegation, decision log
      const mainSes = store.createSession({
        domainId: team.id,
        kind: 'main',
        title: 'Team Main',
        cwd: '/tmp',
      });
      const ws = store.createWorkSession({
        domainId: team.id,
        title: 'Ship API',
        goal: 'Implement feature',
        cwd: '/tmp',
        status: 'active',
      });
      store.upsertSessionWrapup({
        workSessionId: ws.id,
        domainId: team.id,
        deliverySummary: 'Done',
      });
      store.createDecisionLog({
        domainId: team.id,
        workSessionId: ws.id,
        scenario: 'main_route',
        source: 'fast_path',
        confidence: 'high',
        decision: { action: 'direct_reply' },
        rationale: 'test',
        latencyMs: 1,
      });

      // Linked sessions guard
      expect(() => domains.delete('team')).toThrow(/still has 1 work session\(s\) and 2 session\(s\)/u);
      expect(() => domains.delete('team', { reassignTo: 'team' })).toThrow(/to itself/u);
      expect(() => domains.delete('team', { reassignTo: 'nonexistent' })).toThrow(/not found/u);

      // Reassign transaction moves all linked records cleanly
      const reassigned = domains.delete('team', { reassignTo: 'default' });
      expect(reassigned).toMatchObject({
        deletedSlug: 'team',
        reassignedToSlug: 'default',
        reassignedWorkSessions: 1,
        reassignedSessions: 2,
      });
      expect(domains.get('team')).toBeUndefined();
      expect(store.getLocalDomainOverride('team')).toBeUndefined();
      expect(store.getSession(mainSes.id)?.domainId).toBe(defaultDom.id);
      expect(store.getWorkSessionById(ws.id)?.domainId).toBe(defaultDom.id);
      expect(store.getSessionWrapup(ws.id)?.domainId).toBe(defaultDom.id);
      expect(store.listDecisionLogs({ domainId: defaultDom.id })).toHaveLength(1);

      // Force cascade deletes linked sessions and session_tasks cleanly
      const ephemeral = domains.create({ slug: 'ephemeral', name: 'Ephemeral' });
      const eSes = store.createSession({
        domainId: ephemeral.id,
        kind: 'main',
        title: 'Ephemeral Main',
        cwd: '/tmp',
      });
      store.createSessionTask({
        scopeType: 'main',
        scopeId: eSes.id,
        title: 'Temp Task',
      });
      const forced = domains.delete('ephemeral', { force: true });
      expect(forced.deletedSlug).toBe('ephemeral');
      expect(store.getSession(eSes.id)).toBeUndefined();
      expect(store.listSessionTasks('main', eSes.id)).toHaveLength(0);
      expect(store.getLocalDomainOverride('ephemeral')).toBeUndefined();

      // Empty inactive domain deletes without --force
      domains.create({ slug: 'empty-dom', name: 'Empty' });
      expect(domains.delete('empty-dom').deletedSlug).toBe('empty-dom');
    } finally {
      store.close();
    }
  });
});

describe('S-187 Phase 1 · Runtime policy enforcement, hooks, CLI & MCP control', () => {
  it('applies per-domain policy to WorkSession creation, prompts, Sage context, delivery gate, and lifecycle hooks', async () => {
    const orcHome = await makeTempDir('orc-s187-runtime-home-');
    const repoDir = await makeTempDir('orc-s187-runtime-repo-');

    // Initialize a real git repo with a dirty file to exercise session_complete delivery gate
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# changed\n', 'utf8');

    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      const team = app.domains.create({
        slug: 'team-prod',
        name: 'Team Prod',
        defaultCwd: repoDir,
        policy: {
          delivery: {
            mode: 'mr_required',
            mergeStrategy: 'squash_mr',
            protectDefaultBranch: true,
            releaseStages: ['merge_mr', 'build_image', 'canary', 'full_rollout'],
            approvalRequiredStages: ['canary', 'full_rollout'],
          },
          safety: {
            permissionMode: 'readonly',
            dangerGuard: 'strict',
            useWorktree: false,
          },
          review: {
            requiredBeforeDelivery: true,
            engine: 'acp',
          },
          postCompletion: {
            enabled: false,
            requireTrackerUpdate: true,
          },
          guidelines: 'Never bypass staging verification.',
        },
      });
      app.domains.use(team.slug);

      // WorkSession inherits domain permissionMode & useWorktree=false
      const ws = app.workSessions.createWorkSession({
        domainSlug: team.slug,
        title: 'Release hotfix',
        goal: 'Fix bug safely',
        cwd: repoDir,
      });
      expect(ws.permissionMode).toBe('readonly');
      expect(ws.policy.noWorktree).toBe(true);
      expect(app.worktrees.isAutoWorktreeEnabled(team)).toBe(false);

      // Sage context brief includes domain policy & review overrides
      const brief = buildSageContextBrief(app, {
        domainId: team.id,
        domainSlug: team.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        mode: 'work_session',
        cwd: repoDir,
      });
      expect(brief).toContain('Domain Policy (`team-prod`)');
      expect(brief).toContain('mr_required');
      expect(brief).toContain('Never bypass staging verification.');
      expect(brief).toContain('requiredBeforeDelivery=yes');

      // WorkSession plugin prompt includes mr_required delivery protocol & guidelines
      const resolvedPlugins = app.plugins.resolve({
        domainId: team.id,
        domainSlug: team.slug,
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        mode: 'work_session',
        cwd: repoDir,
      });
      const promptText = resolvedPlugins.systemPrompt ?? '';
      expect(promptText).toContain('deliveryMode=mr_required');
      expect(promptText).toContain('mergeStrategy=squash_mr');
      expect(promptText).toContain('Never bypass staging verification.');

      // Record a touched repo file artifact on a session task so delivery gate inspects repoDir
      const task = app.store.createSessionTask({
        scopeType: 'work_session',
        scopeId: ws.id,
        key: 'T1',
        title: 'Update README',
      });
      app.store.updateSessionTask(task.id, {
        status: 'done',
        artifacts: [path.join(repoDir, 'README.md')],
      });

      // session_complete delivery gate blocks premature completion under mr_required
      const completeTool = resolvedPlugins.tools.find((t) => t.name === 'session_complete');
      expect(completeTool).toBeDefined();
      const gateRaw = await completeTool!.execute({
        verificationSummary: 'Unit tests passed',
      });
      const gateRes = JSON.parse(gateRaw.content) as Record<string, unknown>;
      expect(gateRes['ok']).toBe(false);
      expect(gateRes['gated']).toBe(true);
      expect(gateRes['deliveryMode']).toBe('mr_required');
      expect(String(gateRes['guidance'])).toContain('Do NOT merge directly');

      // LifecycleHookService testHook uses active domain slug ('team-prod'), NOT hardcoded 'personal'
      const outPath = path.join(orcHome, 'hook-payload.json');
      app.lifecycleHooks.upsertHook({
        id: 'capture-test',
        transport: 'exec',
        events: ['handoff.created'],
        command: process.execPath,
        args: [
          '-e',
          `const fs=require('fs');const d=fs.readFileSync(0,'utf8');fs.writeFileSync(${JSON.stringify(outPath)},d);`,
        ],
      });
      const delivery = await app.lifecycleHooks.testHook('capture-test');
      expect(delivery.ok).toBe(true);
      const emitted = JSON.parse(await fs.readFile(outPath, 'utf8')) as { domainSlug?: string };
      expect(emitted.domainSlug).toBe('team-prod');

      // orc_get_config exposes policy, effectivePolicy & envPassthrough
      const snapshot = await buildOrcConfigSnapshot(app, repoDir, 'domains');
      const snapDomains = snapshot['domains'] as Array<Record<string, unknown>>;
      const prodSnap = snapDomains.find((d) => d['slug'] === 'team-prod');
      expect(prodSnap).toBeDefined();
      expect((prodSnap?.['policy'] as Record<string, unknown>)?.['guidelines']).toBe(
        'Never bypass staging verification.',
      );
      expect(
        ((prodSnap?.['effectivePolicy'] as Record<string, unknown>)?.['delivery'] as Record<
          string,
          unknown
        >)?.['mode'],
      ).toBe('mr_required');
    } finally {
      app.close();
    }
  });

  it('supports CLI domain show/config/delete flags and shared slash helpers', async () => {
    const orcHome = await makeTempDir('orc-s187-cli-home-');

    const created = await runCliJson(orcHome, [
      'domain',
      'create',
      'ops',
      '--name',
      'Operations',
      '--env-passthrough',
      'AWS_PROFILE,KUBECONFIG',
      '--json',
    ]);
    expect(created['slug']).toBe('ops');
    expect(created['envPassthrough']).toEqual(['AWS_PROFILE', 'KUBECONFIG']);

    const configured = await runCliJson(orcHome, [
      'domain',
      'config',
      'ops',
      '--delivery-mode',
      'mr_required',
      '--merge-strategy',
      'squash_mr',
      '--protect-default-branch',
      'on',
      '--release-stages',
      'merge_mr,canary,full_rollout',
      '--approval-stages',
      'canary,full_rollout',
      '--permission-mode',
      'ask',
      '--danger-guard',
      'strict',
      '--use-worktree',
      'on',
      '--review-required',
      'on',
      '--review-engine',
      'builtin',
      '--guidelines',
      'Verify canary metrics before full rollout.',
      '--json',
    ]);
    expect((configured['policy'] as Record<string, unknown>)?.['guidelines']).toBe(
      'Verify canary metrics before full rollout.',
    );

    const shown = await runCliJson(orcHome, ['domain', 'show', 'ops', '--json']);
    expect(
      ((shown['effectivePolicy'] as Record<string, unknown>)?.['delivery'] as Record<
        string,
        unknown
      >)?.['mode'],
    ).toBe('mr_required');

    const cleared = await runCliJson(orcHome, ['domain', 'config', 'ops', '--clear-policy', '--json']);
    expect(cleared['policy']).toBeUndefined();

    const deleted = await runCliJson(orcHome, ['domain', 'delete', 'ops', '--json']);
    expect(deleted['deletedSlug']).toBe('ops');

    // Shared slash helpers
    expect(parseDomainDeleteSlashArgs(['ops', '--reassign-to', 'default', '--force'])).toEqual({
      slug: 'ops',
      reassignTo: 'default',
      force: true,
    });
    expect(parseDomainDeleteSlashArgs(['ops', '--reassign-to=default'])).toEqual({
      slug: 'ops',
      reassignTo: 'default',
      force: false,
    });

    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      const def = app.domains.getActive();
      const lines = formatDomainDetailLines(
        def,
        app.domains.resolveEffectivePolicy(def),
        app.domains.getLinkedCounts(def.slug),
      );
      expect(lines.join('\n')).toContain('Domain: Default (default) [ACTIVE]');
      expect(lines.join('\n')).toContain('Effective Policy:');
    } finally {
      app.close();
    }
  });
});
