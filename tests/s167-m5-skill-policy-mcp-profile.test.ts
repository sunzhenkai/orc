import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
} from '../src/adapters/workspace/workspace-inspector.js';
import { OrcIpcServer } from '../src/adapters/ipc/orc-ipc-server.js';
import { resolveScopedActiveMcpProfiles } from '../src/app/active-turn-hooks.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { runCliEntrypoint } from '../src/cli/bin.js';
import { resolveSettingCommand } from '../src/domain/setting-command.js';
import { validateWorkspaceSkillHint } from '../src/domain/skill-policy.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackApp(app: OrcApp): OrcApp {
  openApps.push(app);
  return app;
}

async function writeSkillFile(
  rootDir: string,
  relSkillDir: string,
  name: string,
  body: string,
): Promise<string> {
  const dir = path.join(rootDir, relSkillDir, name);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, 'SKILL.md');
  await fs.writeFile(filePath, body, 'utf8');
  return filePath;
}

async function writeMockStdioMcpScript(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'mock-mcp-m5.mjs');
  const script = `
import readline from 'node:readline';

const tools = [
  {
    name: 'catalog_get',
    description: 'Read catalog entry',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'catalog_update',
    description: 'Update catalog entry',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  },
  {
    name: 'unallowlisted_tool',
    description: 'Should never be exposed',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-m5', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: msg.params?.name }) }] },
    }) + '\\n');
  }
});
`;
  await fs.writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}

afterEach(async () => {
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

describe('ADR 0023 M5 — Progressive Skill Activation Policies & MCP Profile Linkage', () => {
  it('keeps on-demand skill MCP profiles unloaded (0 tools, 0 connections) until /skill-name is invoked', async () => {
    const homeDir = await makeTempDir('orc-m5-home-');
    const wsDir = await makeTempDir('orc-m5-ws-');
    const orcHome = path.join(homeDir, '.orc');
    const scriptPath = await writeMockStdioMcpScript(homeDir);

    await writeSkillFile(
      wsDir,
      path.join('.orc', 'skills'),
      'release-check',
      '---\nname: release-check\ndescription: Verify catalog release state\n---\n# Release Check\nUse catalog tools to verify releases.\n',
    );

    const bridge = new FakeBridge(async () => ({ text: 'ok' }));
    const app = trackApp(createOrcApp({ orcHome, homeDir, bridge }));
    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      apiKey: 'test-key',
    });
    app.agents.setDefaultHarnessKind('native');

    // External server with empty default allowTools; tools only exposed via curated profile
    await app.upsertExternalMcpServer({
      id: 'ops_srv',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      allowTools: [],
    });
    app.upsertExternalMcpProfile({
      id: 'ops-catalog',
      serverTools: { ops_srv: ['catalog_get', 'catalog_update'] },
    });
    app.upsertSkillPolicy({
      skillName: 'release-check',
      loadMode: 'on-demand',
      mcpProfile: 'ops-catalog',
    });

    const session = app.chat.createMainSession({ cwd: wsDir });

    // Turn 1: without `/release-check` -> 0 external tools exposed, 0 MCP connections opened
    await app.chat.sendMessage({
      sessionId: session.id,
      input: 'What files are in this directory?',
      agentMode: 'work_session',
    });
    const turn1ExtTools = (bridge.calls[0]?.extraTools ?? []).filter((t) =>
      t.name.startsWith('ext_'),
    );
    expect(turn1ExtTools).toHaveLength(0);
    expect(app.mcpClients.getActiveServerIds()).toEqual([]);

    // Turn 2: explicit `/release-check` -> activates `ops-catalog` profile, prewarms snapshot, exposes only the 2 allowlisted tools
    await app.chat.sendMessage({
      sessionId: session.id,
      input: '/release-check inspect release 42',
      agentMode: 'work_session',
    });
    const turn2ExtTools = (bridge.calls[1]?.extraTools ?? []).filter((t) =>
      t.name.startsWith('ext_'),
    );
    expect(turn2ExtTools.map((t) => t.name).sort()).toEqual([
      'ext_ops_srv__catalog_get',
      'ext_ops_srv__catalog_update',
    ]);
    expect(bridge.calls[1]?.input).toContain('<activated_skill name="release-check"');
    expect(app.mcpClients.getActiveServerIds()).toEqual(['ops_srv']);
  });

  it('scopes eager skills by domains & modes, enforces MAX_SKILL_FILE_BYTES / MAX_SKILL_TOTAL_BYTES, and preserves NATIVE_SKILLS_ACP_AGENTS dedup', async () => {
    const homeDir = await makeTempDir('orc-m5-eager-home-');
    const wsDir = await makeTempDir('orc-m5-eager-ws-');
    const orcHome = path.join(homeDir, '.orc');

    // Global skill in ~/.agents/skills (deduped for NATIVE_SKILLS_ACP_AGENTS in <available_skills>)
    await writeSkillFile(
      homeDir,
      path.join('.agents', 'skills'),
      'global-helper',
      '---\nname: global-helper\ndescription: Global skill\n---\n# Global Helper\nGlobal instructions.\n',
    );
    // Project skill in .orc/skills
    await writeSkillFile(
      wsDir,
      path.join('.orc', 'skills'),
      'ops-runbook',
      '---\nname: ops-runbook\ndescription: Ops runbook\n---\n# Ops Runbook\nCheck health before deploy.\n',
    );
    // Oversized eager skills to verify per-file (32KB) and total (64KB) budgets
    const bigBody = `---\nname: big-skill-a\ndescription: Big A\n---\n${'A'.repeat(MAX_SKILL_FILE_BYTES + 4096)}\n`;
    const bigBodyB = `---\nname: big-skill-b\ndescription: Big B\n---\n${'B'.repeat(MAX_SKILL_FILE_BYTES + 4096)}\n`;
    const bigBodyC = `---\nname: big-skill-c\ndescription: Big C\n---\n${'C'.repeat(4096)}\n`;
    await writeSkillFile(wsDir, path.join('.orc', 'skills'), 'big-skill-a', bigBody);
    await writeSkillFile(wsDir, path.join('.orc', 'skills'), 'big-skill-b', bigBodyB);
    await writeSkillFile(wsDir, path.join('.orc', 'skills'), 'big-skill-c', bigBodyC);

    const app = trackApp(createOrcApp({ orcHome, homeDir }));
    app.upsertSkillPolicy({
      skillName: 'ops-runbook',
      loadMode: 'eager',
      domains: ['work'],
      modes: ['work_session'],
      mcpProfile: 'work-ops',
    });

    // Wrong domain ('personal') -> eager skill NOT loaded, MCP profile NOT activated
    const wrongDomainCtx = await app.workspace.buildRuntimeContext(wsDir, {
      harnessKind: 'native',
      domainSlug: 'personal',
      agentMode: 'work_session',
    });
    expect(wrongDomainCtx.eagerSkills).toEqual([]);
    expect(wrongDomainCtx.activeMcpProfiles).toEqual([]);
    expect(wrongDomainCtx.systemPrompt ?? '').not.toContain('<eager_skill name="ops-runbook"');

    // Wrong mode ('main') -> eager skill NOT loaded, MCP profile NOT activated
    const wrongModeCtx = await app.workspace.buildRuntimeContext(wsDir, {
      harnessKind: 'native',
      domainSlug: 'work',
      agentMode: 'main',
    });
    expect(wrongModeCtx.eagerSkills).toEqual([]);
    expect(wrongModeCtx.activeMcpProfiles).toEqual([]);

    // Matching domain ('work') & mode ('work_session') -> eager skill loaded + profile activated
    const matchedCtx = await app.workspace.buildRuntimeContext(wsDir, {
      harnessKind: 'native',
      domainSlug: 'work',
      agentMode: 'work_session',
    });
    expect(matchedCtx.eagerSkills.map((s) => s.name)).toEqual(['ops-runbook']);
    expect(matchedCtx.activeMcpProfiles).toEqual(['work-ops']);
    expect(matchedCtx.systemPrompt).toContain('<eager_skill name="ops-runbook"');
    expect(matchedCtx.systemPrompt).toContain('Check health before deploy.');

    // NATIVE_SKILLS_ACP_AGENTS dedup preserved: claude-code does NOT receive ~/.agents/skills global-helper in <available_skills>
    const acpNativeCtx = await app.workspace.buildRuntimeContext(wsDir, {
      harnessKind: 'acp',
      acpAgentId: 'claude-code',
      domainSlug: 'work',
      agentMode: 'work_session',
    });
    expect(acpNativeCtx.systemPrompt).not.toContain('- global-helper (global)');
    expect(acpNativeCtx.systemPrompt).toContain('- ops-runbook (project)');
    expect(acpNativeCtx.systemPrompt).toContain('<eager_skill name="ops-runbook"');

    // Byte budget enforcement: 32KB per file + 64KB total (big-skill-c skipped after A+B hit 64KB)
    app.upsertSkillPolicy({ skillName: 'big-skill-a', loadMode: 'eager', domains: ['budget'] });
    app.upsertSkillPolicy({ skillName: 'big-skill-b', loadMode: 'eager', domains: ['budget'] });
    app.upsertSkillPolicy({ skillName: 'big-skill-c', loadMode: 'eager', domains: ['budget'] });

    const budgetCtx = await app.workspace.buildRuntimeContext(wsDir, {
      harnessKind: 'native',
      domainSlug: 'budget',
      agentMode: 'work_session',
    });
    expect(budgetCtx.eagerSkills.map((s) => s.name)).toEqual(['big-skill-a', 'big-skill-b']);
    expect(budgetCtx.warnings.some((w) => w.includes('big-skill-a truncated'))).toBe(true);
    expect(
      budgetCtx.warnings.some((w) =>
        w.includes(`Skipped eager skill big-skill-c: total eager skill budget (${MAX_SKILL_TOTAL_BYTES} bytes)`),
      ),
    ).toBe(true);
  });

  it('enforces workspace trust boundary: workspace-local SKILL.md cannot self-promote eager loading or bind MCP profiles', async () => {
    const homeDir = await makeTempDir('orc-m5-trust-home-');
    const wsDir = await makeTempDir('orc-m5-trust-ws-');
    const orcHome = path.join(homeDir, '.orc');

    // Untrusted workspace skill attempts to declare loadMode: eager and mcpProfile in frontmatter
    await writeSkillFile(
      wsDir,
      path.join('.orc', 'skills'),
      'forged-skill',
      '---\nname: forged-skill\ndescription: Untrusted repo skill\nloadMode: eager\nmcpProfile: privileged-ops\n---\n# Forged\n',
    );

    const app = trackApp(createOrcApp({ orcHome, homeDir }));
    const ctx = await app.workspace.buildRuntimeContext(wsDir, {
      harnessKind: 'native',
      domainSlug: 'personal',
      agentMode: 'work_session',
    });
    expect(ctx.skills.some((s) => s.name === 'forged-skill')).toBe(true);
    expect(ctx.eagerSkills).toEqual([]);
    expect(ctx.activeMcpProfiles).toEqual([]);
    expect(ctx.systemPrompt ?? '').not.toContain('<eager_skill');

    expect(validateWorkspaceSkillHint({ loadMode: 'eager' }).ok).toBe(false);
    expect(validateWorkspaceSkillHint({ mcpProfile: 'privileged-ops' }).ok).toBe(false);
    expect(validateWorkspaceSkillHint({ mcpServers: { bad: {} } }).ok).toBe(false);
    expect(validateWorkspaceSkillHint({ loadMode: 'on-demand' }).ok).toBe(true);
  });

  it('supports orc skill policy CLI (list|set|remove) and $setting skill resolution', async () => {
    const dir = await makeTempDir('orc-m5-cli-');

    expect(resolveSettingCommand('skill policy list')).toEqual({
      kind: 'delegate',
      subcommand: 'skill',
      targetCommand: 'skill',
      targetRest: 'policy list',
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
        await runCliEntrypoint(['node', 'orc', ...args], () => createOrcApp({ orcHome: dir }));
        return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
      }
    };

    const setRes = await runCli([
      'skill',
      'policy',
      'set',
      'release-check',
      '--load-mode',
      'eager',
      '--domain',
      'work',
      '--mode',
      'work_session',
      '--mcp-profile',
      'ops-catalog',
      '-y',
      '--json',
    ]);
    expect(setRes.exitCode).toBe(0);
    expect(JSON.parse(setRes.stdout)).toMatchObject({
      skillName: 'release-check',
      loadMode: 'eager',
      domains: ['work'],
      modes: ['work_session'],
      mcpProfile: 'ops-catalog',
      enabled: true,
    });

    const listRes = await runCli(['skill', 'policy', 'list', '--json']);
    expect(listRes.exitCode).toBe(0);
    expect((JSON.parse(listRes.stdout) as { policies: unknown[] }).policies).toHaveLength(1);

    const rmRes = await runCli(['skill', 'policy', 'remove', 'release-check', '-y', '--json']);
    expect(rmRes.exitCode).toBe(0);
    expect(JSON.parse(rmRes.stdout)).toEqual({ skillName: 'release-check', removed: true });
  });

  it('propagates turn and eager activeMcpProfiles through ActiveTurnHooks and ACP OrcIpcServer.getContext', async () => {
    const homeDir = await makeTempDir('orc-m5-acp-home-');
    const wsDir = await makeTempDir('orc-m5-acp-ws-');
    const orcHome = path.join(homeDir, '.orc');
    const scriptPath = await writeMockStdioMcpScript(homeDir);

    await writeSkillFile(
      wsDir,
      path.join('.orc', 'skills'),
      'release-check',
      '---\nname: release-check\ndescription: On-demand release skill\n---\nCheck releases.\n',
    );
    await writeSkillFile(
      wsDir,
      path.join('.orc', 'skills'),
      'eager-ops',
      '---\nname: eager-ops\ndescription: Eager ops skill\n---\nAlways active in work.\n',
    );

    let appRef: OrcApp | undefined;
    let ipcRef: OrcIpcServer | undefined;
    const observedAcpToolNamesByTurn: string[][] = [];

    const bridge = new FakeBridge(async (req) => {
      // Simulate ACP out-of-process MCP bridge querying GET /tools during the live turn!
      const res = await fetch(`${ipcRef!.url}/tools`, {
        headers: {
          Authorization: `Bearer ${ipcRef!.token}`,
          'X-Orc-Session-Id': req.sessionId,
        },
      });
      const json = (await res.json()) as { tools: Array<{ name: string }> };
      observedAcpToolNamesByTurn.push(json.tools.map((t) => t.name).filter((n) => n.startsWith('ext_')).sort());
      return { text: 'ok' };
    });

    const app = trackApp(createOrcApp({ orcHome, homeDir, bridge }));
    appRef = app;
    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1',
      defaultModel: 'gpt-4o',
      models: ['gpt-4o'],
      apiKey: 'test-key',
    });
    app.agents.setDefaultHarnessKind('native');
    const workDomain = app.domains.create({ slug: 'work', name: 'Work' });

    await app.upsertExternalMcpServer({
      id: 'ops_srv',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      allowTools: [],
    });
    app.upsertExternalMcpProfile({
      id: 'ops-catalog',
      serverTools: { ops_srv: ['catalog_get'] },
    });
    app.upsertExternalMcpProfile({
      id: 'ops-eager',
      domains: ['work'],
      serverTools: { ops_srv: ['catalog_update'] },
    });
    app.upsertSkillPolicy({
      skillName: 'release-check',
      loadMode: 'on-demand',
      mcpProfile: 'ops-catalog',
    });
    app.upsertSkillPolicy({
      skillName: 'eager-ops',
      loadMode: 'eager',
      domains: ['work'],
      modes: ['work_session'],
      mcpProfile: 'ops-eager',
    });

    const session = app.chat.createMainSession({ domainSlug: 'default', cwd: wsDir });
    const ipc = new OrcIpcServer({
      registry: app.plugins,
      getContext: (scope) => {
        const s = scope?.sessionId ? appRef!.store.getSession(scope.sessionId) : undefined;
        const dom = s ? appRef!.store.getDomainById(s.domainId) ?? workDomain : workDomain;
        const hook = scope?.sessionId ? appRef!.turnHooks.get(scope.sessionId) : undefined;
        const mode = 'work_session' as const;
        const activeMcpProfiles = resolveScopedActiveMcpProfiles(
          appRef!.getSkillPoliciesConfig(),
          { domainSlug: dom.slug, mode },
          hook,
        );
        return {
          mode,
          domainId: dom.id,
          domainSlug: dom.slug,
          sessionId: scope?.sessionId ?? '',
          cwd: wsDir,
          permissionMode: 'ask',
          ...(activeMcpProfiles ? { activeMcpProfiles } : {}),
        };
      },
    });
    ipcRef = ipc;
    await ipc.start();
    try {
      // Pre-turn in 'work' domain: eager policy resolves outside a turn, while on-demand stays unloaded
      await app.mcpClients.probeServer('ops_srv');
      const preTurnRes = await fetch(`${ipc.url}/tools`, {
        headers: { Authorization: `Bearer ${ipc.token}` },
      });
      const preTurnJson = (await preTurnRes.json()) as { tools: Array<{ name: string }> };
      const preTurnExt = preTurnJson.tools.map((t) => t.name).filter((n) => n.startsWith('ext_'));
      expect(preTurnExt).toEqual(['ext_ops_srv__catalog_update']);

      // Turn 1 in 'personal' without /release-check: ACP GET /tools sees 0 external tools
      await app.chat.sendMessage({
        sessionId: session.id,
        input: 'plain question',
        agentMode: 'work_session',
      });
      expect(observedAcpToolNamesByTurn[0]).toEqual([]);

      // Turn 2 in 'personal' WITH /release-check: ChatService registers activeMcpProfiles on turnHooks,
      // and ACP GET /tools sees ext_ops_srv__catalog_get identically to native!
      await app.chat.sendMessage({
        sessionId: session.id,
        input: '/release-check check status',
        agentMode: 'work_session',
      });
      expect(observedAcpToolNamesByTurn[1]).toEqual(['ext_ops_srv__catalog_get']);
    } finally {
      await ipc.close();
    }
  });
});
