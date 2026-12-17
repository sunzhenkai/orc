import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp } from '../src/app/orc-app.js';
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

describe('Slice 1: reasoningEffort, workspace discovery, @path, local shell & diagnostics', () => {
  it('propagates reasoningEffort through ChatService and persists UI preferences', async () => {
    const captured: ExecuteAgentRequest[] = [];
    const bridge = new FakeBridge(async (req) => {
      captured.push(req);
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', bridge });
    try {
      app.agents.addProvider({
        id: 'openai',
        name: 'OpenAI',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKey: 'test-key-for-unit',
      });
      app.agents.setDefaultHarnessKind('native');

      const prefs = app.updateUiPreferences({ reasoningEffort: 'high', expandDetails: true });
      expect(prefs.reasoningEffort).toBe('high');
      expect(app.getUiPreferences().expandDetails).toBe(true);

      const session = app.chat.createChatSession({ domainSlug: 'personal' });
      await app.chat.sendMessage({
        sessionId: session.id,
        input: 'hello',
        reasoningEffort: 'high',
      });
      await app.chat.sendMessage({
        sessionId: session.id,
        input: 'second turn',
        reasoningEffort: 'low',
      });

      expect(captured[0]?.reasoningEffort).toBe('high');
      expect(captured[1]?.reasoningEffort).toBe('low');

      const usage = app.chat.getSessionUsageSummary(session.id);
      expect(usage.messageCount).toBe(4);
      expect(usage.inputTokens).toBe(20);
      expect(usage.outputTokens).toBe(40);
      expect(usage.totalTokens).toBe(60);
      expect(usage.turns).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('discovers context files, skills (with collision detection), prompt templates & resolves @path safely', async () => {
    const projectDir = await makeTempDir('orc-ws-proj-');
    const fakeHome = await makeTempDir('orc-ws-home-');

    await fs.writeFile(path.join(projectDir, 'AGENTS.md'), '# Project Rules\nBe concise.\n');
    await fs.mkdir(path.join(projectDir, '.agents', 'skills', 'dup-skill'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.agents', 'skills', 'dup-skill', 'SKILL.md'),
      '---\nname: dup-skill\ndescription: Project version\n---\nBody',
    );
    await fs.mkdir(path.join(fakeHome, '.agents', 'skills', 'dup-skill'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.agents', 'skills', 'dup-skill', 'SKILL.md'),
      '---\nname: dup-skill\ndescription: Global version\n---\nBody',
    );
    await fs.mkdir(path.join(fakeHome, '.agents', 'skills', 'global-only'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.agents', 'skills', 'global-only', 'SKILL.md'),
      '---\nname: global-only\ndescription: Global skill\n---\nBody',
    );

    await fs.mkdir(path.join(projectDir, '.orc', 'prompts'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.orc', 'prompts', 'review.md'),
      '# Code Review\nReview carefully: $ARGUMENTS',
    );

    await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(projectDir, 'src', 'hello.ts'), 'export const hi = 42;\n');

    const app = createOrcApp({ dbPath: ':memory:', homeDir: fakeHome, bridge: new FakeBridge() });
    try {
      const snap = await app.workspace.inspect(projectDir);
      expect(snap.contextFiles.map((f) => path.basename(f.path))).toContain('AGENTS.md');
      expect(snap.estimatedContextTokens).toBeGreaterThan(0);
      expect(snap.skills.map((s) => s.name)).toEqual(['dup-skill', 'global-only']);
      expect(snap.skills.find((s) => s.name === 'dup-skill')?.scope).toBe('project');
      expect(snap.skillCollisions).toHaveLength(1);
      expect(snap.skillCollisions[0]?.name).toBe('dup-skill');
      expect(snap.promptTemplates.map((p) => p.name)).toEqual(['review']);

      const expanded = await app.workspace.expandPromptTemplate(projectDir, 'review', 'src/hello.ts');
      expect(expanded.prompt).toContain('Review carefully: src/hello.ts');

      const refs = await app.workspace.resolveAtReferences(
        projectDir,
        'Check @src/hello.ts and email foo@bar.com and ignore @../../etc/passwd',
      );
      expect(refs.references).toHaveLength(1);
      expect(refs.references[0]?.relPath).toBe('src/hello.ts');
      expect(refs.augmentedInput).toContain('export const hi = 42;');
      expect(refs.warnings.some((w) => w.includes('escapes workspace root'))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('executes local shell commands and reports diagnostics for missing keys / broken ACP / skill collisions', async () => {
    const projectDir = await makeTempDir('orc-diag-proj-');
    const fakeHome = await makeTempDir('orc-diag-home-');

    const app = createOrcApp({ dbPath: ':memory:', homeDir: fakeHome, bridge: new FakeBridge() });
    try {
      const shellRes = await app.workspace.runLocalShell(projectDir, 'printf "hello-shell"');
      expect(shellRes.exitCode).toBe(0);
      expect(shellRes.output).toBe('hello-shell');
      expect(shellRes.cancelled).toBe(false);

      // Provider with unset env var + nonexistent ACP binary
      app.agents.addProvider({
        id: 'missing-env-prov',
        name: 'Missing Env',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'gpt-4o',
        apiKeyEnv: 'ORC_NONEXISTENT_API_KEY_999',
      });
      app.agents.upsertAcpAgent(
        {
          id: 'ghost-agent',
          name: 'Ghost',
          enabled: true,
          command: 'orc-definitely-missing-binary-xyz',
          args: [],
          envPassthrough: [],
          cwdPolicy: 'session',
          initTimeoutMs: 5000,
          promptTimeoutMs: 30000,
          idleTimeoutMs: 60000,
          permission: {
            mode: 'ask',
            allowRead: true,
            allowSearch: true,
            allowFetch: true,
            allowWrite: false,
            allowExecute: false,
          },
        },
        true,
      );

      const domain = app.domains.resolve('personal');
      const snap = await app.workspace.inspect(projectDir);
      const report = app.diagnostics.inspect({ domain, workspace: snap });

      expect(report.items.some((i) => i.category === 'provider' && i.severity === 'warn')).toBe(true);
      expect(report.items.some((i) => i.category === 'acp' && i.severity === 'warn')).toBe(true);
    } finally {
      await app.close();
    }
  });
});
