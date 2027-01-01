import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createOrcApp, OrcApp } from '../src/app/orc-app.js';
import { executeAuditDollarCommand } from '../src/cli/audit-command.js';
import { runCliEntrypoint } from '../src/cli/bin.js';
import { COMMAND_PARITY_TABLE, isKnownDollarCommand } from '../src/cli/command-parity.js';
import { classifyBusySubmission } from '../src/cli/tui/busy-submission.js';
import { ORC_SLASH_COMMANDS } from '../src/cli/tui/commands.js';
import {
  CONFIG_AUDIT_REDACTED_VALUE,
  runWithConfigAuditContext,
} from '../src/domain/config-audit.js';
import {
  isReadOnlyOrcPluginInvocation,
  isReadOnlyOrcSlashCommand,
  MAIN_ALLOWED_CONTROL_PLUGINS,
} from '../src/domain/orc-command.js';
import { createOrcControlPlugin } from '../src/plugins/orc-control-plugin.js';

async function withTempOrcHome(fn: (orcHome: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-audit-cli-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function runCli(
  orcHome: string,
  args: readonly string[],
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  let stdout = '';
  let stderr = '';
  const prevExitCode = process.exitCode;
  process.exitCode = 0;
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write);
  try {
    await runCliEntrypoint(['node', 'orc', ...args], () =>
      createOrcApp({ orcHome, dbPath: path.join(orcHome, 'orc.db') }),
    );
    return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prevExitCode;
  }
}

describe('config audit interfaces (CLI / REPL $audit / Main MCP)', () => {
  it('supports CLI orc audit list/show/diff/rollback/dry-run/conflict/prune and tags CLI writes with source=cli', async () => {
    await withTempOrcHome(async (orcHome) => {
      // 1. CLI domain create records source='cli'
      const createRes = await runCli(orcHome, [
        'domain',
        'create',
        'audit-lab',
        '--name',
        'Audit Lab',
        '--yes',
        '--json',
      ]);
      expect(createRes.exitCode).toBe(0);

      const listRes = await runCli(orcHome, [
        'audit',
        'list',
        '--entity',
        'domain',
        '--key',
        'audit-lab',
        '--source',
        'cli',
        '--json',
      ]);
      expect(listRes.exitCode).toBe(0);
      const listEntries = JSON.parse(listRes.stdout) as Array<{
        id: string;
        entityType: string;
        entityKey: string;
        action: string;
        source: string;
      }>;
      expect(listEntries).toHaveLength(1);
      expect(listEntries[0]).toMatchObject({
        entityType: 'domain',
        entityKey: 'audit-lab',
        action: 'create',
        source: 'cli',
      });

      // 2. Seed sensitive setting to test show (masked vs --raw) and diff
      const app = createOrcApp({ orcHome, dbPath: path.join(orcHome, 'orc.db') });
      let settingUpdateId: string;
      let batchId = 'cli_batch_test';
      try {
        app.store.setSetting('external_mcp_servers', {
          api_key: 'sk-first-secret',
          secret_ref: 'vault:mcp/key',
        });
        app.store.setSetting('external_mcp_servers', {
          api_key: 'sk-second-secret',
          secret_ref: 'vault:mcp/key-2',
        });
        const [upd] = app.configAudit.list({
          entityType: 'setting',
          entityKey: 'external_mcp_servers',
          action: 'update',
        });
        settingUpdateId = upd!.id;

        runWithConfigAuditContext({ source: 'cli', batchId }, () => {
          app.store.setSetting('batch_a', { step: 1 });
          app.store.setSetting('batch_b', { step: 2 });
        });
      } finally {
        await app.close();
      }

      // show (masked default)
      const showMasked = await runCli(orcHome, ['audit', 'show', settingUpdateId, '--json']);
      expect(showMasked.exitCode).toBe(0);
      const maskedObj = JSON.parse(showMasked.stdout) as {
        before: Record<string, unknown>;
        after: Record<string, unknown>;
      };
      expect(maskedObj.before['api_key']).toBe(CONFIG_AUDIT_REDACTED_VALUE);
      expect(maskedObj.after['api_key']).toBe(CONFIG_AUDIT_REDACTED_VALUE);
      expect(maskedObj.before['secret_ref']).toBe('vault:mcp/key');
      expect(maskedObj.after['secret_ref']).toBe('vault:mcp/key-2');

      // show --raw
      const showRaw = await runCli(orcHome, ['audit', 'show', settingUpdateId, '--raw', '--json']);
      expect(showRaw.exitCode).toBe(0);
      const rawObj = JSON.parse(showRaw.stdout) as {
        before: Record<string, unknown>;
        after: Record<string, unknown>;
      };
      expect(rawObj.before['api_key']).toBe('sk-first-secret');
      expect(rawObj.after['api_key']).toBe('sk-second-secret');

      // diff
      const diffRes = await runCli(orcHome, ['audit', 'diff', settingUpdateId, '--json']);
      expect(diffRes.exitCode).toBe(0);
      const diffObj = JSON.parse(diffRes.stdout) as {
        changes: Array<{ path: string; before?: unknown; after?: unknown }>;
      };
      expect(diffObj.changes.some((c) => c.path === 'secret_ref')).toBe(true);
      expect(diffRes.stdout).not.toContain('sk-first-secret');
      expect(diffRes.stdout).not.toContain('sk-second-secret');

      // rollback --dry-run
      const dryRes = await runCli(orcHome, [
        'audit',
        'rollback',
        settingUpdateId,
        '--dry-run',
        '--json',
      ]);
      expect(dryRes.exitCode).toBe(0);
      const dryObj = JSON.parse(dryRes.stdout) as { dryRun: boolean; items: unknown[] };
      expect(dryObj.dryRun).toBe(true);
      expect(dryObj.items).toHaveLength(1);

      // Drift conflict -> fails without --force, succeeds with --force
      const app2 = createOrcApp({ orcHome, dbPath: path.join(orcHome, 'orc.db') });
      try {
        app2.store.setSetting('external_mcp_servers', {
          api_key: 'sk-third-secret',
          secret_ref: 'vault:mcp/key-3',
        });
      } finally {
        await app2.close();
      }

      const conflictRes = await runCli(orcHome, [
        'audit',
        'rollback',
        settingUpdateId,
        '--yes',
        '--json',
      ]);
      expect(conflictRes.exitCode).toBe(1);
      const conflictObj = JSON.parse(conflictRes.stdout) as {
        ok: boolean;
        error: { code: string };
      };
      expect(conflictObj.ok).toBe(false);
      expect(conflictObj.error.code).toBe('CONFIG_AUDIT_DRIFT_CONFLICT');

      // RF-4: non-dry-run rollback without --yes requires confirmation
      const confirmReqRes = await runCli(orcHome, [
        'audit',
        'rollback',
        settingUpdateId,
        '--force',
        '--json',
      ]);
      expect(confirmReqRes.exitCode).toBe(1);
      const confirmReqObj = JSON.parse(confirmReqRes.stdout) as {
        ok: boolean;
        error: { code: string };
      };
      expect(confirmReqObj.error.code).toBe('CONFIG_CONFIRM_REQUIRED');

      const forceRes = await runCli(orcHome, [
        'audit',
        'rollback',
        settingUpdateId,
        '--force',
        '--yes',
        '--reason',
        'cli force restore',
        '--json',
      ]);
      expect(forceRes.exitCode).toBe(0);

      // Batch rollback via CLI --batch --yes
      const batchRbRes = await runCli(orcHome, [
        'audit',
        'rollback',
        batchId,
        '--batch',
        '--yes',
        '--json',
      ]);
      expect(batchRbRes.exitCode).toBe(0);
      const batchRbObj = JSON.parse(batchRbRes.stdout) as { items: unknown[] };
      expect(batchRbObj.items).toHaveLength(2);

      // RF-4: prune rejects non-integer --keep-count and requires --yes
      const badPrune = await runCli(orcHome, ['audit', 'prune', '--keep-count', '2abc', '--yes', '--json']);
      expect(badPrune.exitCode).toBe(1);

      const pruneNoYes = await runCli(orcHome, ['audit', 'prune', '--keep-count', '2', '--json']);
      expect(pruneNoYes.exitCode).toBe(1);
      expect(JSON.parse(pruneNoYes.stdout).error.code).toBe('CONFIG_CONFIRM_REQUIRED');

      // Prune via CLI --yes
      const pruneRes = await runCli(orcHome, [
        'audit',
        'prune',
        '--keep-count',
        '2',
        '--yes',
        '--json',
      ]);
      expect(pruneRes.exitCode).toBe(0);
      const pruneObj = JSON.parse(pruneRes.stdout) as { deleted: number; remaining: number };
      expect(pruneObj.remaining).toBe(2);
      expect(pruneObj.deleted).toBeGreaterThan(0);
    });
  });

  it('exposes $audit in slash commands, command parity table, and REPL dollar command handler', () => {
    expect(ORC_SLASH_COMMANDS.some((c) => c.name === 'audit')).toBe(true);
    expect(isKnownDollarCommand('audit')).toBe(true);
    expect(COMMAND_PARITY_TABLE.find((c) => c.name === 'audit')?.surface).toBe('tui_and_repl');

    const app = new OrcApp({ dbPath: ':memory:' });
    try {
      runWithConfigAuditContext({ source: 'repl' }, () => {
        app.store.setSetting('review_preferences', { saveByDefault: false });
        app.store.setSetting('review_preferences', { saveByDefault: true });
      });

      const listRes = executeAuditDollarCommand(app, 'list --source repl --limit 5');
      expect(listRes.ok).toBe(true);
      expect(listRes.body).toContain('review_preferences');
      expect(listRes.body).toContain('repl');

      const [updateEntry] = app.configAudit.list({
        entityType: 'setting',
        entityKey: 'review_preferences',
        action: 'update',
      });
      expect(updateEntry).toBeDefined();

      const showRes = executeAuditDollarCommand(app, `show ${updateEntry!.id}`);
      expect(showRes.ok).toBe(true);
      expect(showRes.body).toContain(updateEntry!.id);

      const diffRes = executeAuditDollarCommand(app, `diff ${updateEntry!.id}`);
      expect(diffRes.ok).toBe(true);
      expect(diffRes.body).toContain('saveByDefault');

      const dryRb = executeAuditDollarCommand(app, `rollback ${updateEntry!.id} --dry-run`);
      expect(dryRb.ok).toBe(true);
      expect(dryRb.mutated).toBe(false);
      expect(app.store.getSetting('review_preferences')).toEqual({ saveByDefault: true });

      const realRb = executeAuditDollarCommand(app, `rollback ${updateEntry!.id}`);
      expect(realRb.ok).toBe(true);
      expect(realRb.mutated).toBe(true);
      expect(app.store.getSetting('review_preferences')).toEqual({ saveByDefault: false });

      const pruneRes = executeAuditDollarCommand(app, 'prune --keep-count 1');
      expect(pruneRes.ok).toBe(true);
      expect(app.configAudit.list()).toHaveLength(1);
    } finally {
      app.close();
    }
  });

  it('injects source=mcp into orc_update_config and provides orc_audit_list / show / rollback MCP tools', async () => {
    const app = new OrcApp({ dbPath: ':memory:' });
    try {
      const plugin = createOrcControlPlugin(app);
      const stateChanges: number[] = [];
      const ctx = {
        mode: 'main' as const,
        permissionMode: 'auto' as const,
        domain: app.domains.getActive(),
        cwd: process.cwd(),
        processControl: {
          getState: () => ({ mode: 'main' }),
          onStateChanged: () => {
            stateChanges.push(Date.now());
          },
          executeCommand: async () => ({ ok: true, content: '' }),
        },
      };

      const tools = plugin.createTools(ctx);
      const byName = new Map(tools.map((t) => [t.name, t]));
      const updateConfig = byName.get('orc_update_config')!;
      const auditList = byName.get('orc_audit_list')!;
      const auditShow = byName.get('orc_audit_show')!;
      const auditRollback = byName.get('orc_audit_rollback')!;

      expect(auditList).toBeDefined();
      expect(auditShow).toBeDefined();
      expect(auditRollback).toBeDefined();

      // 1. orc_update_config records audit with source='mcp' and actor='main'
      const updRes = await updateConfig.execute({
        scope: 'global',
        reviewPreferences: { saveByDefault: true },
      });
      expect(updRes.isError).toBe(false);

      const listOut = await auditList.execute({
        entityType: 'setting',
        entityKey: 'review_preferences',
        source: 'mcp',
      });
      expect(listOut.isError).toBe(false);
      const parsedList = JSON.parse(listOut.content) as {
        ok: boolean;
        count: number;
        entries: Array<{ id: string; source: string; actor?: string }>;
      };
      expect(parsedList.ok).toBe(true);
      expect(parsedList.count).toBe(1);
      expect(parsedList.entries[0]).toMatchObject({ source: 'mcp', actor: 'main' });

      const entryId = parsedList.entries[0]!.id;

      // 2. orc_audit_show returns masked diff
      const showOut = await auditShow.execute({ id: entryId });
      expect(showOut.isError).toBe(false);
      const parsedShow = JSON.parse(showOut.content) as {
        ok: boolean;
        changes: Array<{ path: string }>;
      };
      expect(parsedShow.ok).toBe(true);
      expect(parsedShow.changes.length).toBeGreaterThan(0);

      // 3. orc_audit_rollback dryRun & real rollback
      const dryOut = await auditRollback.execute({ auditId: entryId, dryRun: true });
      expect(dryOut.isError).toBe(false);
      const parsedDry = JSON.parse(dryOut.content) as { ok: boolean; dryRun: boolean };
      expect(parsedDry.dryRun).toBe(true);

      const prevStateChanges = stateChanges.length;
      const rbOut = await auditRollback.execute({
        auditId: entryId,
        reason: 'mcp revert',
      });
      expect(rbOut.isError).toBe(false);
      const parsedRb = JSON.parse(rbOut.content) as {
        ok: boolean;
        dryRun: boolean;
        auditEntryIds: string[];
      };
      expect(parsedRb.ok).toBe(true);
      expect(parsedRb.dryRun).toBe(false);
      expect(parsedRb.auditEntryIds).toHaveLength(1);
      expect(stateChanges.length).toBe(prevStateChanges + 1);

      // 4. Readonly permission mode blocks orc_audit_rollback
      const readonlyTools = plugin.createTools({ ...ctx, permissionMode: 'readonly' });
      const roRollback = readonlyTools.find((t) => t.name === 'orc_audit_rollback')!;
      const blocked = await roRollback.execute({ auditId: entryId });
      expect(blocked.isError).toBe(true);
      expect(blocked.content).toContain('readonly');

      // 5. F-2: WorkSession mode is blocked from calling orc_audit_rollback
      const wsTools = plugin.createTools({ ...ctx, mode: 'work_session' });
      const wsRollback = wsTools.find((t) => t.name === 'orc_audit_rollback')!;
      const wsBlocked = await wsRollback.execute({ auditId: entryId });
      expect(wsBlocked.isError).toBe(true);
      expect(wsBlocked.content).toContain('Main mode');

      // 6. F-2: MAIN_ALLOWED_CONTROL_PLUGINS & isReadOnlyOrcPluginInvocation
      expect(MAIN_ALLOWED_CONTROL_PLUGINS.has('orc_audit_list')).toBe(true);
      expect(MAIN_ALLOWED_CONTROL_PLUGINS.has('orc_audit_show')).toBe(true);
      expect(MAIN_ALLOWED_CONTROL_PLUGINS.has('orc_audit_rollback')).toBe(true);
      expect(isReadOnlyOrcPluginInvocation('orc_audit_list')).toBe(true);
      expect(isReadOnlyOrcPluginInvocation('orc_audit_show', { id: 'x' })).toBe(true);
      expect(isReadOnlyOrcPluginInvocation('orc_audit_rollback', { auditId: 'x', dryRun: true })).toBe(true);
      expect(isReadOnlyOrcPluginInvocation('orc_audit_rollback', { auditId: 'x' })).toBe(false);

      // 7. F-2 & RF-2: incremental privilege-escalation check
      app.updateUiPreferences({ permissionMode: 'auto', dangerGuard: false });
      app.updateUiPreferences({ permissionMode: 'ask', dangerGuard: true });
      const [safeUpd] = app.configAudit.list({
        entityType: 'setting',
        entityKey: 'ui_preferences',
        action: 'update',
      });
      const dangerBlocked = await auditRollback.execute({ auditId: safeUpd!.id });
      expect(dangerBlocked.isError).toBe(true);
      expect(dangerBlocked.content).toContain('dangerous preference');

      // RF-2: When already in permissionMode=auto, rolling back an unrelated field (useWorktree) succeeds!
      app.updateUiPreferences({ permissionMode: 'auto', dangerGuard: true, useWorktree: true });
      app.updateUiPreferences({ useWorktree: false });
      const [wtUpd] = app.configAudit.list({
        entityType: 'setting',
        entityKey: 'ui_preferences',
        action: 'update',
      });
      const allowedNonEscalating = await auditRollback.execute({ auditId: wtUpd!.id });
      expect(allowedNonEscalating.isError).toBe(false);
      expect(app.getUiPreferences().useWorktree).toBe(true);

      // RF-1: orc_exec_command blocks $audit show --raw, $audit rollback (non-dry-run), and WorkSession mutating $audit
      const mainExec = byName.get('orc_exec_command')!;
      const wsExec = wsTools.find((t) => t.name === 'orc_exec_command')!;
      expect((await mainExec.execute({ command: `$audit show ${entryId} --raw` })).isError).toBe(true);
      expect((await wsExec.execute({ command: `$audit show ${entryId} --raw` })).isError).toBe(true);
      expect((await mainExec.execute({ command: `$audit rollback ${entryId}` })).isError).toBe(true);
      expect((await wsExec.execute({ command: `$audit rollback ${entryId}` })).isError).toBe(true);
      expect((await wsExec.execute({ command: '$audit prune --keep-count 1' })).isError).toBe(true);
      expect((await wsExec.execute({ command: '$audit list' })).isError).toBe(false);

      // 8. F-8: orc_update_config multi-field call shares one batchId
      const multiRes = await updateConfig.execute({
        reviewPreferences: { saveByDefault: false },
        preferences: { useWorktree: false },
      });
      expect(multiRes.isError).toBe(false);
      const recentMcp = app.configAudit.list({ source: 'mcp', limit: 2 });
      expect(recentMcp).toHaveLength(2);
      expect(recentMcp[0]!.batchId).toBeDefined();
      expect(recentMcp[0]!.batchId).toBe(recentMcp[1]!.batchId);
    } finally {
      app.close();
    }
  });

  it('F-8: handles busy submission classification, readonly slash checks, error catching, and cache invalidation', () => {
    const busyCtx = { hasActiveWorkSession: false, isAttachedTask: false };
    expect(classifyBusySubmission('$audit', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$audit list', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$audit rollback aud_1 --dry-run', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: false,
    });
    expect(classifyBusySubmission('$audit rollback aud_1', busyCtx)).toEqual({
      kind: 'immediate',
      affectsNextTurn: true,
    });

    expect(isReadOnlyOrcSlashCommand('$audit')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$audit list')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$audit show aud_1')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$audit show aud_1 --raw')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$audit diff aud_1')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$audit rollback aud_1 --dry-run')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$audit rollback aud_1')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$audit prune --keep-count 10')).toBe(false);

    const clearSecretCache = vi.fn();
    const app = new OrcApp({
      dbPath: ':memory:',
      secrets: {
        get: () => undefined,
        set: () => {},
        delete: () => false,
        has: () => false,
        listRefs: () => [],
        clearSecretCache,
      },
    });
    try {
      // Invalid prune args return ok: false instead of throwing
      const badDays = executeAuditDollarCommand(app, 'prune --keep-days abc');
      expect(badDays.ok).toBe(false);
      const negCount = executeAuditDollarCommand(app, 'prune --keep-count -5');
      expect(negCount.ok).toBe(false);

      // Drift conflict returns ok: false instead of throwing
      app.store.setSetting('k_err', { v: 1 });
      app.store.setSetting('k_err', { v: 2 });
      const [v2] = app.configAudit.list({ entityType: 'setting', entityKey: 'k_err', action: 'update' });
      app.store.setSetting('k_err', { v: 3 });
      const conflictDollar = executeAuditDollarCommand(app, `rollback ${v2!.id}`);
      expect(conflictDollar.ok).toBe(false);
      expect(conflictDollar.title).toContain('CONFIG_AUDIT_DRIFT_CONFLICT');

      // Successful rollback triggers secrets.clearSecretCache()
      const okDollar = executeAuditDollarCommand(app, `rollback ${v2!.id} --force`);
      expect(okDollar.ok).toBe(true);
      expect(clearSecretCache).toHaveBeenCalledTimes(1);
    } finally {
      app.close();
    }
  });
});
