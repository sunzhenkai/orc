import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  resolvePromptSlimEnabled,
  resolveToolSchemaSlimEnabled,
} from '../src/domain/efficiency-flags.js';
import {
  buildDangerousActionGuardLines,
  buildDeliveryWrapupProtocolLines,
  buildNonInteractiveCliDisciplineLines,
} from '../src/domain/work-session-presets.js';
import { AgentPluginRegistry, slimToolSchema } from '../src/plugins/registry.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

function makeTempDir(prefix = 'orc-s188-p4-d1d2-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestApp(
  dir: string,
  env: Readonly<Record<string, string | undefined>> = {},
): OrcApp {
  const app = createOrcApp({
    orcHome: dir,
    dbPath: ':memory:',
    bridge: new FakeBridge(async () => ({ text: 'ok' })),
    env,
  });
  openApps.push(app);
  return app;
}

function stripDescriptions(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(stripDescriptions);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'description') continue;
    out[k] = stripDescriptions(v);
  }
  return out;
}

function serializeToolSchemas(tools: readonly RegisteredPluginTool[]): string {
  return JSON.stringify(
    tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  );
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop()!;
    if (!app.isClosed()) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-188 Phase 4 Batch 1 (D1 prompt slim & D2 tool schema slim)', () => {
  it('resolves ORC_EXP_PROMPT_SLIM and ORC_EXP_TOOL_SCHEMA_SLIM flags with default ON and explicit 0/false rollback', () => {
    expect(resolvePromptSlimEnabled({ env: {} })).toBe(true);
    expect(resolvePromptSlimEnabled({ env: { ORC_EXP_PROMPT_SLIM: '1' } })).toBe(true);
    expect(resolvePromptSlimEnabled({ env: { ORC_EXP_PROMPT_SLIM: '0' } })).toBe(false);
    expect(resolvePromptSlimEnabled({ env: { ORC_EXP_PROMPT_SLIM: 'false' } })).toBe(false);
    expect(resolvePromptSlimEnabled({ env: { ORC_EXP_PROMPT_SLIM: 'off' } })).toBe(false);
    expect(resolvePromptSlimEnabled({ override: false })).toBe(false);

    expect(resolveToolSchemaSlimEnabled({ env: {} })).toBe(true);
    expect(resolveToolSchemaSlimEnabled({ env: { ORC_EXP_TOOL_SCHEMA_SLIM: '1' } })).toBe(true);
    expect(resolveToolSchemaSlimEnabled({ env: { ORC_EXP_TOOL_SCHEMA_SLIM: '0' } })).toBe(false);
    expect(resolveToolSchemaSlimEnabled({ env: { ORC_EXP_TOOL_SCHEMA_SLIM: 'false' } })).toBe(false);
    expect(resolveToolSchemaSlimEnabled({ env: { ORC_EXP_TOOL_SCHEMA_SLIM: 'no' } })).toBe(false);
    expect(resolveToolSchemaSlimEnabled({ override: false })).toBe(false);
  });

  it('D1 reduces combined work_session system prompt bytes by >=45% while preserving every safety, permission, role-model, retry, worktree, and delivery invariant', () => {
    const dir = makeTempDir();
    const appOff = createTestApp(dir, { ORC_EXP_PROMPT_SLIM: '0' });
    const appOn = createTestApp(dir, { ORC_EXP_PROMPT_SLIM: '1' });

    const domainOff = appOff.domains.getActive();
    const domainOn = appOn.domains.getActive();
    const wsOff = appOff.workSessions.createWorkSession({
      title: 'Fix auth regression',
      goal: 'Reproduce and fix token refresh race',
      cwd: dir,
      style: 'sage',
      preset: 'fix',
    });
    const wsOn = appOn.workSessions.createWorkSession({
      title: 'Fix auth regression',
      goal: 'Reproduce and fix token refresh race',
      cwd: dir,
      style: 'sage',
      preset: 'fix',
    });

    const ctxOff: AgentPluginContext = {
      mode: 'work_session',
      domainId: domainOff.id,
      domainSlug: domainOff.slug,
      sessionId: wsOff.transcriptSessionId,
      workSessionId: wsOff.id,
      sessionCode: wsOff.code,
      cwd: dir,
      permissionMode: 'auto',
    };
    const ctxOn: AgentPluginContext = {
      mode: 'work_session',
      domainId: domainOn.id,
      domainSlug: domainOn.slug,
      sessionId: wsOn.transcriptSessionId,
      workSessionId: wsOn.id,
      sessionCode: wsOn.code,
      cwd: dir,
      permissionMode: 'auto',
    };

    const legacyPrompt = appOff.plugins.resolve(ctxOff).systemPrompt ?? '';
    const slimPrompt = appOn.plugins.resolve(ctxOn).systemPrompt ?? '';
    const legacyBytes = Buffer.byteLength(legacyPrompt, 'utf8');
    const slimBytes = Buffer.byteLength(slimPrompt, 'utf8');
    const reductionRatio = 1 - slimBytes / legacyBytes;

    expect(legacyBytes).toBeGreaterThan(15_000);
    expect(reductionRatio).toBeGreaterThanOrEqual(0.45);

    // Every core invariant remains present in slimmed work_session prompt
    expect(slimPrompt).toContain('edit`/`write`/`delete');
    expect(slimPrompt).toContain('dangerGuard');
    expect(slimPrompt).toContain('permissionMode');
    expect(slimPrompt).toContain('explorer');
    expect(slimPrompt).toContain('oracle');
    expect(slimPrompt).toContain('reviewer');
    expect(slimPrompt).toContain('fixer');
    expect(slimPrompt).toContain('helper');
    expect(slimPrompt).toContain('2 retries');
    expect(slimPrompt).toContain('$resume');
    expect(slimPrompt).toContain('Dangerous & Irreversible Action Guard');
    expect(slimPrompt).toContain('Non-interactive CLI discipline');
    expect(slimPrompt).toContain('Delivery Wrap-up Protocol');
    expect(slimPrompt).toContain('Concurrent-session isolation');
    expect(slimPrompt).toContain('Preset Workflow Steps');
    expect(slimPrompt).toContain('Sage Style Guidelines');
    expect(slimPrompt).toContain('task_dispatch');
    expect(slimPrompt).toContain('task_wait');
    expect(slimPrompt).toContain('task_list({ view: "summary" })');
    expect(slimPrompt).toContain('global harness/provider/preset/role bindings are blocked in WorkSessions');

    // Preset helpers independently honor slim vs legacy rollback
    expect(
      Buffer.byteLength(buildDangerousActionGuardLines({ slim: true }).join('\n'), 'utf8'),
    ).toBeLessThan(
      Buffer.byteLength(buildDangerousActionGuardLines({ slim: false }).join('\n'), 'utf8'),
    );
    expect(
      Buffer.byteLength(buildNonInteractiveCliDisciplineLines({ slim: true }).join('\n'), 'utf8'),
    ).toBeLessThan(
      Buffer.byteLength(buildNonInteractiveCliDisciplineLines({ slim: false }).join('\n'), 'utf8'),
    );
    for (const mode of ['auto_local_confirm_remote', 'confirm_all', 'mr_required', 'auto_all'] as const) {
      const s = buildDeliveryWrapupProtocolLines(mode, { slim: true }).join('\n');
      const l = buildDeliveryWrapupProtocolLines(mode, { slim: false }).join('\n');
      expect(Buffer.byteLength(s, 'utf8')).toBeLessThan(Buffer.byteLength(l, 'utf8'));
      expect(s).toContain(`deliveryMode=${mode}`);
    }

    // Exact legacy restoration when ORC_EXP_PROMPT_SLIM=0
    expect(legacyPrompt).toContain('Orchestration-Only Discipline (file writes mechanically enforced)');
    expect(legacyPrompt).toContain('High-Frequency Session Tool Signatures');
    expect(legacyPrompt).toContain('High-Frequency Task Tool Signatures');
  });

  it('D2 reduces serialized tool schema bytes by >=35% (and orc_update_config by >=55%) while keeping 100% parameter structure backward-compatible', async () => {
    const dir = makeTempDir();
    const appOff = createTestApp(dir, { ORC_EXP_TOOL_SCHEMA_SLIM: '0' });
    const appOn = createTestApp(dir, { ORC_EXP_TOOL_SCHEMA_SLIM: '1' });

    const domainOff = appOff.domains.getActive();
    const domainOn = appOn.domains.getActive();
    const wsOff = appOff.workSessions.createWorkSession({
      title: 'Schema check',
      goal: 'Compare legacy vs slim schemas',
      cwd: dir,
      style: 'sage',
      preset: 'fix',
    });
    const wsOn = appOn.workSessions.createWorkSession({
      title: 'Schema check',
      goal: 'Compare legacy vs slim schemas',
      cwd: dir,
      style: 'sage',
      preset: 'fix',
    });

    const bundleOff = appOff.plugins.resolve({
      mode: 'work_session',
      domainId: domainOff.id,
      domainSlug: domainOff.slug,
      sessionId: wsOff.transcriptSessionId,
      workSessionId: wsOff.id,
      sessionCode: wsOff.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    const bundleOn = appOn.plugins.resolve({
      mode: 'work_session',
      domainId: domainOn.id,
      domainSlug: domainOn.slug,
      sessionId: wsOn.transcriptSessionId,
      workSessionId: wsOn.id,
      sessionCode: wsOn.code,
      cwd: dir,
      permissionMode: 'auto',
    });

    const bytesOff = Buffer.byteLength(serializeToolSchemas(bundleOff.tools), 'utf8');
    const bytesOn = Buffer.byteLength(serializeToolSchemas(bundleOn.tools), 'utf8');
    const schemaReduction = 1 - bytesOn / bytesOff;
    expect(bytesOff).toBeGreaterThan(30_000);
    expect(schemaReduction).toBeGreaterThanOrEqual(0.35);

    // orc_update_config sees dramatic compression while preserving all 16 parameter names & enums
    const updateOff = bundleOff.tools.find((t) => t.name === 'orc_update_config')!;
    const updateOn = bundleOn.tools.find((t) => t.name === 'orc_update_config')!;
    const updateBytesOff = Buffer.byteLength(serializeToolSchemas([updateOff]), 'utf8');
    const updateBytesOn = Buffer.byteLength(serializeToolSchemas([updateOn]), 'utf8');
    expect(1 - updateBytesOn / updateBytesOff).toBeGreaterThanOrEqual(0.55);

    // 100% structural compatibility for every tool present in both bundles
    const offByName = new Map(bundleOff.tools.map((t) => [t.name, t]));
    expect(bundleOn.tools.length).toBe(bundleOff.tools.length);
    for (const slimTool of bundleOn.tools) {
      const legacyTool = offByName.get(slimTool.name);
      expect(legacyTool, `missing legacy tool ${slimTool.name}`).toBeDefined();
      expect(slimTool.tier).toBe(legacyTool!.tier);
      expect(stripDescriptions(slimTool.parameters)).toEqual(
        stripDescriptions(legacyTool!.parameters),
      );
      expect(slimTool.description.length).toBeGreaterThan(0);
    }

    // Functional compatibility: orc_update_config still executes valid preference updates under slim schema
    const execRes = await updateOn.execute(
      { preferences: { outputMode: 'minimal' } },
      { runId: 'r1', sessionId: wsOn.transcriptSessionId, signal: new AbortController().signal },
    );
    expect(execRes.isError).toBe(false);
    expect(appOn.getEffectiveUiPreferences().outputMode).toBe('minimal');

    // Rollback ORC_EXP_TOOL_SCHEMA_SLIM=0 preserves exact legacy descriptions
    expect(updateOff.description).toContain('Update orc configuration cleanly and notify the live orc process');
    expect(updateOn.description).not.toBe(updateOff.description);
  });

  it('D2 safely filters mode-irrelevant tools in $quick, $research, and task_worker modes while restoring full legacy lists on rollback', () => {
    const dir = makeTempDir();
    const appOn = createTestApp(dir, { ORC_EXP_TOOL_SCHEMA_SLIM: '1' });
    const appOff = createTestApp(dir, { ORC_EXP_TOOL_SCHEMA_SLIM: '0' });

    const domOn = appOn.domains.getActive();
    const domOff = appOff.domains.getActive();

    // 1. $quick preset filters out Layer 3 multi-task DAG tools when slim=ON, restores on rollback
    const quickOn = appOn.workSessions.createWorkSession({
      title: 'Quick edit',
      goal: 'Small tweak',
      cwd: dir,
      preset: 'quick',
    });
    const quickOff = appOff.workSessions.createWorkSession({
      title: 'Quick edit',
      goal: 'Small tweak',
      cwd: dir,
      preset: 'quick',
    });
    const quickToolsOn = appOn.plugins
      .resolve({
        mode: 'work_session',
        domainId: domOn.id,
        domainSlug: domOn.slug,
        sessionId: quickOn.transcriptSessionId,
        workSessionId: quickOn.id,
        sessionCode: quickOn.code,
        cwd: dir,
        permissionMode: 'auto',
      })
      .tools.map((t) => t.name);
    const quickToolsOff = appOff.plugins
      .resolve({
        mode: 'work_session',
        domainId: domOff.id,
        domainSlug: domOff.slug,
        sessionId: quickOff.transcriptSessionId,
        workSessionId: quickOff.id,
        sessionCode: quickOff.code,
        cwd: dir,
        permissionMode: 'auto',
      })
      .tools.map((t) => t.name);

    expect(quickToolsOn).toContain('task_list');
    expect(quickToolsOn).toContain('task_upsert');
    expect(quickToolsOn).not.toContain('task_set_tree');
    expect(quickToolsOn).not.toContain('task_dispatch');
    expect(quickToolsOn).not.toContain('task_run');
    expect(quickToolsOff).toContain('task_set_tree');
    expect(quickToolsOff).toContain('task_dispatch');

    // 2. $research (phaseGate=readonly_only) filters out write/worktree/plan tools when slim=ON
    const resOn = appOn.workSessions.createWorkSession({
      title: 'Research module',
      goal: 'Read-only study',
      cwd: dir,
      preset: 'research',
    });
    const resToolsOn = appOn.plugins
      .resolve({
        mode: 'work_session',
        domainId: domOn.id,
        domainSlug: domOn.slug,
        sessionId: resOn.transcriptSessionId,
        workSessionId: resOn.id,
        sessionCode: resOn.code,
        cwd: dir,
        permissionMode: 'readonly',
      })
      .tools.map((t) => t.name);
    expect(resToolsOn).not.toContain('session_prepare_worktree');
    expect(resToolsOn).not.toContain('session_cleanup_worktree');
    expect(resToolsOn).not.toContain('orch_delegate_role');
    expect(resToolsOn).toContain('session_save_plan');
    expect(resToolsOn).toContain('session_approve_plan');
    expect(resToolsOn).toContain('session_complete');
    expect(resToolsOn).toContain('orch_consult_role');

    // CheckpointService.buildResumeSnapshot honors per-app ORC_EXP_PROMPT_SLIM env override
    const appSlimOff = createTestApp(makeTempDir('orc-s188-ckpt-off-'), {
      ORC_EXP_PROMPT_SLIM: '0',
    });
    const appSlimOn = createTestApp(makeTempDir('orc-s188-ckpt-on-'), {
      ORC_EXP_PROMPT_SLIM: '1',
    });
    const wsOff = appSlimOff.workSessions.createWorkSession({
      title: 'Checkpoint slim off',
      goal: 'Test resume snapshot slim flag',
      preset: 'epic',
      cwd: dir,
    });
    const wsOn = appSlimOn.workSessions.createWorkSession({
      title: 'Checkpoint slim on',
      goal: 'Test resume snapshot slim flag',
      preset: 'epic',
      cwd: dir,
    });
    const snapOff = appSlimOff.checkpoints.buildResumeSnapshot(wsOff.id);
    const snapOn = appSlimOn.checkpoints.buildResumeSnapshot(wsOn.id);
    expect(snapOn.resumePrompt.length).toBeLessThan(snapOff.resumePrompt.length);

    // 3. Registry-level task_worker mode guard filters out any orchestrator-only tool
    const customReg = new AgentPluginRegistry({ env: { ORC_EXP_TOOL_SCHEMA_SLIM: '1' } });
    customReg.register({
      id: 'mixed-test',
      name: 'Mixed Test',
      description: 'Test plugin exposing mixed tools',
      modes: ['task_worker', 'work_session'],
      createTools: () => [
        {
          pluginId: 'mixed-test',
          tier: 'readonly',
          name: 'task_list',
          description: 'List tasks with a very verbose legacy description that should be compacted nicely by slimToolSchema.',
          parameters: { type: 'object', properties: { view: { type: 'string', enum: ['summary', 'full'] } } },
          execute: () => ({ content: 'ok', isError: false }),
        },
        {
          pluginId: 'mixed-test',
          tier: 'side_effect',
          name: 'session_dispatch',
          description: 'Main-only dispatch tool',
          parameters: { type: 'object', properties: {} },
          execute: () => ({ content: 'ok', isError: false }),
        },
        {
          pluginId: 'mixed-test',
          tier: 'tracking',
          name: 'task_set_tree',
          description: 'Orchestrator-only tree tool',
          parameters: { type: 'object', properties: {} },
          execute: () => ({ content: 'ok', isError: false }),
        },
      ],
    });

    const workerResolved = customReg.resolve({
      mode: 'task_worker',
      domainId: 'd1',
      domainSlug: 'default',
      sessionId: 's1',
      cwd: dir,
      permissionMode: 'readonly',
    });
    expect(workerResolved.tools.map((t) => t.name)).toEqual(['task_list']);

    const wsResolved = customReg.resolve({
      mode: 'work_session',
      domainId: 'd1',
      domainSlug: 'default',
      sessionId: 's1',
      cwd: dir,
      permissionMode: 'auto',
    });
    expect(wsResolved.tools.map((t) => t.name)).toEqual(['task_list', 'task_set_tree']);

    // Direct slimToolSchema helper preserves types, enums, and required fields
    const sampleSlim = slimToolSchema({
      pluginId: 'p',
      tier: 'readonly',
      name: 'sample',
      description: 'First sentence. Second verbose sentence explaining redundant details.',
      parameters: {
        type: 'object',
        required: ['mode'],
        properties: {
          mode: { type: 'string', enum: ['a', 'b'], description: 'Long parameter description here.' },
        },
      },
      execute: () => ({ content: 'ok', isError: false }),
    });
    expect(sampleSlim.parameters['required']).toEqual(['mode']);
    expect(
      ((sampleSlim.parameters['properties'] as Record<string, Record<string, unknown>>)['mode'])?.['enum'],
    ).toEqual(['a', 'b']);
  });
});
