import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelsDevCatalog } from '../src/adapters/catalog/models-dev-catalog.js';
import { LocalMarkdownKnowledgeAdapter } from '../src/adapters/knowledge/local-markdown-adapter.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import { FuzzyPickerModal, type PickerItem } from '../src/cli/tui/components/pickers.js';
import {
  filterByWeightedFields,
  scoreTextToken,
  scoreWeightedFields,
} from '../src/domain/fuzzy-search.js';
import {
  resolveWorkSessionQueryFromList,
  scoreWorkSessionCandidate,
  searchWorkSessionCandidates,
} from '../src/domain/work-session-search.js';
import type { WorkSession } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

class MemoryTerminal implements Terminal {
  columns = 128;
  rows = 34;
  readonly kittyProtocolActive = false;
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

function makeFakeSession(overrides: Partial<WorkSession> & { code: string; title: string }): WorkSession {
  const now = '2026-12-28T00:00:00.000Z';
  return {
    id: `wses_${overrides.code.toLowerCase()}`,
    domainId: 'dom_1',
    code: overrides.code,
    title: overrides.title,
    goal: overrides.goal ?? '',
    status: overrides.status ?? 'active',
    policy: overrides.policy ?? {
      style: 'sage',
      phaseGate: 'none',
      verificationMode: 'quick',
    },
    permissionMode: 'ask',
    autoCreated: false,
    cwd: '/tmp/work',
    originSessionId: 'ses_main',
    transcriptSessionId: `ses_${overrides.code.toLowerCase()}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('S119 — Unified high-precision search logic across pickers, sessions, autocomplete, catalog & logs', () => {
  it('reproduces and fixes Bind @oracle screenshot bug: typing "neon" shows Gemini Neon preset and rejects opencode / senv-open-design noise', () => {
    const items: PickerItem<string>[] = [
      {
        id: 'preset:agy',
        group: 'PRESET',
        label: 'agy (Antigravity · Gemini Neon (high))',
        description: 'acp:antigravity@gemini-4-neon · think:high',
        value: 'preset:agy',
      },
      {
        id: 'preset:codex',
        group: 'PRESET',
        label: 'codex (Codex · GPT-6.3-Astra (medium))',
        description: 'acp:codex@gpt-6.3-astra · think:medium',
        badge: 'active',
        value: 'preset:codex',
      },
      {
        id: 'inherit',
        group: 'DEFAULT',
        label: 'inherit (domain/global default)',
        description: 'Reset binding to inherit active domain or global default',
        value: 'inherit',
      },
      {
        id: 'acp:opencode',
        group: 'ACP',
        label: 'acp:opencode',
        description: 'OpenCode (/home/dev/.local/share/mise/shims/opencode)',
        value: 'acp:opencode',
      },
      {
        id: 'native:senv-open-design@claude-haiku-5.5',
        group: 'NATIVE',
        label: 'native:senv-open-design@claude-haiku-5.5',
        description: 'senv:open-design (openai-compatible)',
        value: 'native:senv-open-design@claude-haiku-5.5',
      },
      {
        id: 'native:senv-open-design@deepseek-v4-pro',
        group: 'NATIVE',
        label: 'native:senv-open-design@deepseek-v4-pro',
        description: 'senv:open-design (openai-compatible)',
        value: 'native:senv-open-design@deepseek-v4-pro',
      },
      {
        id: 'native:senv-open-design@deepseek-v4.1-flash',
        group: 'NATIVE',
        label: 'native:senv-open-design@deepseek-v4.1-flash',
        description: 'senv:open-design (openai-compatible)',
        badge: 'default',
        value: 'native:senv-open-design@deepseek-v4.1-flash',
      },
      {
        id: 'acp:claude-code',
        group: 'ACP',
        label: 'acp:claude-code',
        description: 'Claude Code (npx)',
        value: 'acp:claude-code',
      },
    ];

    let selected: PickerItem<string> | undefined;
    const modal = new FuzzyPickerModal(
      'Bind @oracle (Oracle · 战略顾问)',
      items,
      (picked) => {
        selected = picked;
      },
      () => {},
      () => {},
    );

    for (const ch of 'neon') modal.handleInput(ch);
    const rendered = stripAnsi(modal.render(108).join('\n'));
    expect(rendered).toContain('agy (Antigravity');
    expect(rendered).toContain('Gemini Neon');
    expect(rendered).not.toContain('acp:opencode');
    expect(rendered).not.toContain('senv-open-design');

    modal.handleInput('\r');
    expect(selected?.id).toBe('preset:agy');

    // Clear with Ctrl+C and test multi-token, compact, boundary-acronym, and group filtering
    modal.handleInput('\x03');
    for (const ch of 'acp opencode') modal.handleInput(ch);
    const acpOpenCodeRender = stripAnsi(modal.render(108).join('\n'));
    expect(acpOpenCodeRender).toContain('acp:opencode');
    expect(acpOpenCodeRender).not.toContain('senv-open-design');

    modal.handleInput('\x03');
    for (const ch of '55') modal.handleInput(ch);
    const compactRender = stripAnsi(modal.render(108).join('\n'));
    expect(compactRender).toContain('claude-haiku-5.5');
    expect(compactRender).not.toContain('acp:opencode');

    modal.handleInput('\x03');
    for (const ch of 'gn') modal.handleInput(ch);
    const acronymRender = stripAnsi(modal.render(108).join('\n'));
    expect(acronymRender).toContain('Gemini Neon');

    modal.handleInput('\x03');
    for (const ch of 'preset') modal.handleInput(ch);
    const groupRender = stripAnsi(modal.render(108).join('\n'));
    expect(groupRender).toContain('agy');
    expect(groupRender).toContain('codex');
    expect(groupRender).not.toContain('acp:opencode');
  });

  it('handles field weighting, exact/word priority over greedy matches, and Unicode-safe Backspace in FuzzyPickerModal', () => {
    const ranked = filterByWeightedFields(
      [
        { id: 'council', label: '@council (Council · 议事厅)', desc: 'master acp:codex (from oracle)' },
        { id: 'oracle', label: '@oracle (Oracle · 战略顾问)', desc: 'acp:codex' },
      ],
      'oracle',
      (item) => [
        { text: item.label, weight: 1.0, allowBoundaryAcronym: true },
        { text: item.desc, weight: 0.55, allowBoundaryAcronym: false },
      ],
    );
    expect(ranked.map((r) => r.id)).toEqual(['oracle', 'council']);

    // Exact word appearing after an earlier letter must not be penalized by greedy scanning
    const neonMatch = scoreTextToken('agy (Antigravity · Gemini Neon (high))', 'neon', {
      allowBoundaryAcronym: true,
    });
    expect(neonMatch?.tier).toBe('exact_word');

    // Scattered non-boundary subsequence is strictly rejected
    expect(scoreTextToken('native:senv-open-design@claude-haiku-5.5', 'neon', { allowBoundaryAcronym: true })).toBeNull();
    expect(scoreTextToken('OpenCode (/home/dev/.local/share/mise/shims/opencode)', 'neon', { allowBoundaryAcronym: true })).toBeNull();
    expect(scoreTextToken('antigravity-guide', 'git', { allowBoundaryAcronym: true })).toBeNull();

    // Legitimate boundary-anchored acronyms still work
    expect(scoreTextToken('Add OAuth2 token refresh middleware', 'oa2', { allowBoundaryAcronym: true })?.tier).toBe('boundary_acronym');
    expect(scoreTextToken('openspec-apply-change', 'oac', { allowBoundaryAcronym: true })?.tier).toBe('boundary_acronym');
    expect(scoreTextToken('way2fix', 'w2f', { allowBoundaryAcronym: true })?.tier).toBe('boundary_acronym');
    expect(scoreTextToken('claude-code', 'cc', { allowBoundaryAcronym: true })?.tier).toBe('boundary_acronym');
    expect(scoreTextToken('deepseek-v4.1-flash', 'dv4f', { allowBoundaryAcronym: true })?.tier).toBe('boundary_acronym');

    // Multi-word verbatim phrase in a single field outranks split-field match
    const phraseScore = scoreWeightedFields(
      [
        { text: 'agy (Antigravity · Gemini Neon (high))', weight: 1.0, allowBoundaryAcronym: true },
        { text: 'acp:antigravity@gemini-4-neon', weight: 0.55, allowBoundaryAcronym: false },
      ],
      'gemini neon',
    );
    const splitScore = scoreWeightedFields(
      [
        { text: 'gemini-3.5-flash', weight: 1.0, allowBoundaryAcronym: true },
        { text: 'neon proxy endpoint', weight: 0.55, allowBoundaryAcronym: false },
      ],
      'gemini neon',
    );
    expect(phraseScore).not.toBeNull();
    expect(splitScore).not.toBeNull();
    expect(phraseScore!).toBeGreaterThan(splitScore!);

    // Unicode-safe Backspace deletes whole surrogate pair (emoji) in one press
    const picker = new FuzzyPickerModal(
      'Unicode Test',
      [{ id: '1', group: 'G', label: 'hello', value: '1' }],
      () => {},
      () => {},
      () => {},
    );
    picker.handleInput('a🔥');
    picker.handleInput('\x7f');
    const afterBackspace = stripAnsi(picker.render(60).join('\n'));
    expect(afterBackspace).toContain('› a_');
    expect(afterBackspace).not.toContain('🔥');
  });

  it('does not silently truncate provider models beyond 12 in Bind @role picker', async () => {
    const dir = await makeTempDir('orc-s119-models-');
    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge: new FakeBridge() });
    try {
      const models = Array.from({ length: 16 }, (_, idx) => `model-${idx + 1}`);
      models.push('gemini-4-neon-tail');
      app.agents.addProvider({
        id: 'big-prov',
        name: 'Big Provider',
        kind: 'openai-compatible',
        baseUrl: 'https://fake.local/v1',
        defaultModel: 'model-1',
        models,
        apiKey: 'fake-key',
      });

      const term = new MemoryTerminal();
      const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
      let captured: FuzzyPickerModal<unknown> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) captured = comp;
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      // Open Bind @oracle directly via internal helper exercised by Role Studio
      (ctrl as unknown as { openRoleBindingPicker: (role: 'oracle') => void }).openRoleBindingPicker('oracle');
      expect(captured).toBeDefined();
      for (const ch of 'neon-tail') captured!.handleInput(ch);
      const rendered = stripAnsi(captured!.render(108).join('\n'));
      expect(rendered).toContain('native:big-prov@gemini-4-neon-tail');
      expect(rendered).not.toContain('model-1 ');

      ctrl.stop();
    } finally {
      await app.close();
    }
  });

  it('eliminates scattered subsequence false positives in WorkSession search while preserving compact code, CJK, multi-token, and acronyms', () => {
    const sessions = [
      makeFakeSession({
        code: 'S-10',
        title: 'Update user settings',
        goal: 'Refactor preferences panel and environment loading',
      }),
      makeFakeSession({
        code: 'S-42',
        title: 'Clean up dependency JSON config',
        goal: 'Remove stale lockfile entries for orc build pipeline',
      }),
      makeFakeSession({
        code: 'S-55',
        title: 'Add OAuth2 token refresh middleware',
        goal: 'Handle 401 expiry gracefully',
      }),
      makeFakeSession({
        code: 'S-60',
        title: 'orc 搜索逻辑优化',
        goal: '修复 FuzzyPickerModal 与侧边栏模糊检索',
      }),
    ];

    // Scattered noise must NEVER falsely resolve a session (prevents wrong target on `$session archive/cancel`)
    expect(resolveWorkSessionQueryFromList(sessions, 'neon')).toEqual({ kind: 'none', query: 'neon' });
    expect(resolveWorkSessionQueryFromList(sessions, 'test')).toEqual({ kind: 'none', query: 'test' });
    // Multi-token must NOT match scattered subsequence inside long goal text
    expect(searchWorkSessionCandidates(sessions, 'orc neon')).toEqual([]);

    // Legitimate queries keep working accurately
    expect(resolveWorkSessionQueryFromList(sessions, 'oa2')).toMatchObject({
      kind: 'unique',
      session: { code: 'S-55' },
    });
    expect(resolveWorkSessionQueryFromList(sessions, 's55')).toMatchObject({
      kind: 'unique',
      session: { code: 'S-55' },
    });
    expect(resolveWorkSessionQueryFromList(sessions, 'orc 模糊检索')).toMatchObject({
      kind: 'unique',
      session: { code: 'S-60' },
    });

    // Multi-token exact match across title + goal outranks acronym match in title
    const exactTitleGoal = scoreWorkSessionCandidate(
      { code: 'S-1', title: 'Deploy worker service', goal: 'Fix oa2 timeout' },
      'worker oa2',
    );
    const acronymInTitle = scoreWorkSessionCandidate(
      { code: 'S-2', title: 'Deploy worker OAuth2 flow', goal: 'general cleanup' },
      'worker oa2',
    );
    expect(exactTitleGoal).not.toBeNull();
    expect(acronymInTitle).not.toBeNull();
    expect(exactTitleGoal!.score).toBeGreaterThan(acronymInTitle!.score);
  });

  it('fixes /skill, $command, and argument autocomplete ranking & description search (舉一反三)', async () => {
    const dir = await makeTempDir('orc-s119-ac-');
    const ac = new OrcAutocompleteProvider({
      cwd: dir,
      fdPath: null,
      activeMode: 'main',
      promptTemplates: [],
      acpCommands: [],
      skills: [
        {
          name: 'antigravity-guide',
          description: 'Guide for Antigravity features and billing',
          scope: 'global',
          filePath: '/skills/antigravity-guide/SKILL.md',
          displayPath: '~/.agents/skills/antigravity-guide/SKILL.md',
          dirPath: '/skills/antigravity-guide',
        },
        {
          name: 'commit-push',
          description: '提交并推送：分析 git 变更、起草提交说明并 push',
          scope: 'global',
          filePath: '/skills/commit-push/SKILL.md',
          displayPath: '~/.agents/skills/commit-push/SKILL.md',
          dirPath: '/skills/commit-push',
        },
        {
          name: 'way2fix',
          description: '问题修复闭环与根因定位',
          scope: 'global',
          filePath: '/skills/way2fix/SKILL.md',
          displayPath: '~/.agents/skills/way2fix/SKILL.md',
          dirPath: '/skills/way2fix',
        },
        {
          name: 'openspec-apply-change',
          description: 'Implement tasks from an OpenSpec change',
          scope: 'global',
          filePath: '/skills/openspec-apply-change/SKILL.md',
          displayPath: '~/.agents/skills/openspec-apply-change/SKILL.md',
          dirPath: '/skills/openspec-apply-change',
        },
        {
          name: 'netops',
          description: 'NetOps MCP server and network operations',
          scope: 'global',
          filePath: '/skills/netops/SKILL.md',
          displayPath: '~/.agents/skills/netops/SKILL.md',
          dirPath: '/skills/netops',
        },
      ],
      agentPresets: [
        { id: 'codex-high', summary: 'Codex · GPT-6.3-Astra · acp:codex@gpt-6.3-astra · think:high' },
        { id: 'agy', summary: 'Antigravity · Gemini Neon (high) · acp:antigravity@gemini-4-neon · think:high' },
      ],
      domainSlugs: ['personal'],
      sessionCodes: ['S-1'],
      workSessions: [{ code: 'S-1', title: '磁盘清理方案', status: 'waiting', style: 'sage' }],
      pendingQuickDispositions: [
        {
          sessionCode: 'S-1',
          sessionTitle: '磁盘清理方案',
          status: 'waiting',
          actions: [{ id: '1', label: '立即执行清理', recommended: true }],
        },
      ],
      taskKeys: [],
      providerIds: ['senv-api', 'senv-open-design'],
    });
    const signal = new AbortController().signal;

    // 1. `/git` must match `commit-push` (description exact word) and NEVER `antigravity-guide`!
    const slashGit = await ac.getSuggestions(['/git'], 0, 4, { signal });
    expect(slashGit?.items.map((i) => i.value)).toEqual(['commit-push']);

    // 2. Legitimate acronyms `/w2f`, `/oac`, `/cp` work and `/cp` ranks `commit-push` above `MCP` in description
    const slashW2f = await ac.getSuggestions(['/w2f'], 0, 4, { signal });
    expect(slashW2f?.items[0]?.value).toBe('way2fix');
    const slashOac = await ac.getSuggestions(['/oac'], 0, 4, { signal });
    expect(slashOac?.items[0]?.value).toBe('openspec-apply-change');
    const slashCp = await ac.getSuggestions(['/cp'], 0, 3, { signal });
    expect(slashCp?.items[0]?.value).toBe('commit-push');

    // 3. `$agent neon`, `$preset neon`, `$role set oracle neon`, `$review --agent neon` match `agy` via description
    const agentNeon = await ac.getSuggestions(['$agent neon'], 0, '$agent neon'.length, { signal });
    expect(agentNeon?.items.map((i) => i.value)).toEqual(['agy']);

    const presetNeon = await ac.getSuggestions(['$preset neon'], 0, '$preset neon'.length, { signal });
    expect(presetNeon?.items.map((i) => i.value)).toEqual(['use agy']);

    const roleSetNeon = await ac.getSuggestions(['$role set oracle neon'], 0, '$role set oracle neon'.length, { signal });
    expect(roleSetNeon?.items.map((i) => i.value)).toEqual(['set oracle agy']);

    // Trailing space on `$role set oracle ` preserves original preset order (`codex-high` before `agy`)
    const roleSetAll = await ac.getSuggestions(['$role set oracle '], 0, '$role set oracle '.length, { signal });
    expect(roleSetAll?.items.slice(0, 2).map((i) => i.value)).toEqual([
      'set oracle codex-high',
      'set oracle agy',
    ]);

    const reviewAgentNeon = await ac.getSuggestions(['$review --agent neon'], 0, '$review --agent neon'.length, { signal });
    expect(reviewAgentNeon?.items.map((i) => i.value)).toEqual(['--agent agy']);

    // 4. `$do s1` and `$do s1 ` match `S-1 1` via compact substring, while completed `$do s1 1 ` dismisses
    const doCompact = await ac.getSuggestions(['$do s1'], 0, '$do s1'.length, { signal });
    expect(doCompact?.items[0]?.value).toBe('S-1 1');
    const doCompactSpace = await ac.getSuggestions(['$do s1 '], 0, '$do s1 '.length, { signal });
    expect(doCompactSpace?.items[0]?.value).toBe('S-1 1');
    const doCompleted = await ac.getSuggestions(['$do s1 1 '], 0, '$do s1 1 '.length, { signal });
    expect(doCompleted).toBeNull();
    const roleCompleted = await ac.getSuggestions(['$role set oracle agy '], 0, '$role set oracle agy '.length, { signal });
    expect(roleCompleted).toBeNull();

    // 5. `$session 磁盘` still falls through to WorkSession fuzzy completion without subcommand description collisions
    const sessionCjk = await ac.getSuggestions(['$session 磁盘'], 0, '$session 磁盘'.length, { signal });
    expect(sessionCjk?.items[0]?.value).toBe('use S-1');
  });

  it('improves multi-token & relevance ranking in ModelsDevCatalog, IssueLogService, and LocalMarkdownKnowledgeAdapter', async () => {
    const dir = await makeTempDir('orc-s119-aux-');

    // 1. ModelsDevCatalog: multi-token + exact id priority
    const catalog = new ModelsDevCatalog({ cachePath: path.join(dir, 'models-dev.json') });
    const openRouter = catalog.listProviders({ query: 'open router' });
    expect(openRouter.map((p) => p.id)).toEqual(['openrouter']);

    // 2. IssueLogService: multi-token across title + description
    const app = createOrcApp({ orcHome: dir, dbPath: path.join(dir, 'orc.db'), bridge: new FakeBridge() });
    try {
      app.issueLog.recordIssue({
        title: 'FuzzyPickerModal noise',
        description: 'Typing neon matched opencode instead of Gemini Neon',
        category: 'bug',
        severity: 'high',
        tags: ['picker', 'search'],
      });
      app.issueLog.recordIssue({
        title: 'Sidebar shortcut',
        description: 'Unrelated keyboard bug',
        category: 'bug',
        severity: 'low',
        tags: ['sidebar'],
      });
      const hits = app.issueLog.listIssues({ query: 'picker neon' });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.title).toBe('FuzzyPickerModal noise');
    } finally {
      await app.close();
    }

    // 3. LocalMarkdownKnowledgeAdapter: all-terms-matched doc ranks ahead of partial title-only match
    const kbDir = path.join(dir, 'kb');
    await fs.mkdir(kbDir, { recursive: true });
    await fs.writeFile(
      path.join(kbDir, 'partial.md'),
      '# Picker Architecture\n\nOverview of overlay rendering only.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(kbDir, 'both.md'),
      '# Search Notes\n\nThe picker search matched neon accurately.\n',
      'utf8',
    );
    const adapter = new LocalMarkdownKnowledgeAdapter();
    const kbRes = await adapter.search(
      { id: 'local', kind: 'local-markdown', rootDir: kbDir, visibility: 'private', enabled: true },
      { query: 'picker neon', limit: 5 },
      { cwd: dir },
    );
    expect(kbRes.hits[0]?.path).toBe('both.md');
  });
});
