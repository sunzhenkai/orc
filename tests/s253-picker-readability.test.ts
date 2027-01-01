import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { visibleWidth, type Terminal } from '@mariozechner/pi-tui';
import { describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { FuzzyPickerModal, type PickerItem } from '../src/cli/tui/components/pickers.js';
import { palette } from '../src/cli/tui/theme.js';
import { FakeBridge } from './helpers/fake-bridge.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const stripAnsi = (s: string): string => s.replace(ANSI_RE, '');

function visualColumnOf(plainLine: string, needle: string): number {
  const idx = plainLine.indexOf(needle);
  if (idx < 0) return -1;
  return visibleWidth(plainLine.slice(0, idx));
}

function buildRoleLikeItems(): PickerItem<string>[] {
  return [
    {
      id: 'role:main',
      group: 'RW',
      label: '@main',
      subtitle: '主对话',
      badge: 'inherit',
      meta: 'acp:antigravity@gemini-4-neon · think:high',
      detail: 'Layer 1 前台主对话：澄清意图、直答简单问题并调度后台 WorkSession。',
      value: 'main',
    },
    {
      id: 'role:orchestrator',
      group: 'RW',
      label: '@orchestrator',
      subtitle: '主编排器',
      badge: 'custom',
      meta: 'acp:antigravity@gemini-4-neon · think:medium',
      detail: '拆解任务、派发后台专家与多模型 Council、管理子任务 DAG 并汇总交付。',
      value: 'orchestrator',
    },
    {
      id: 'role:explorer',
      group: 'RO',
      label: '@explorer',
      subtitle: '代码库侦察',
      badge: 'custom+1',
      meta: 'pi:senv-api@k3.2-flash → pi:senv-api@deepseek-v4.1-flash',
      detail: '代码库侦察、大范围搜索、入口定位与模式匹配（只读）。',
      value: 'explorer',
    },
    {
      id: 'role:plain',
      group: 'RO',
      label: '@reviewer',
      badge: 'custom',
      meta: 'pi:senv-api@k3.1-pro → pi:senv-api@glm-5.4',
      // No subtitle, no detail — tests alignment gap & detail fallback
      value: 'reviewer',
    },
    {
      id: 'action:scenarios',
      group: 'MAP',
      label: 'Scenario Target Mappings (场景目标映射表)',
      badge: '14 / 0 ovr',
      description: 'Bind each LLM scenario to a Role, Preset, or direct Model',
      detail: '配置每个内置 LLM 场景的目标路由（Role / Preset / Agent+Model）。',
      separatorBefore: true,
      kind: 'action',
      value: 'scenarios',
    },
  ];
}

describe('S253 — FuzzyPickerModal readability redesign', () => {
  it('aligns group, label, subtitle, badge, and meta vertically across ASCII and CJK rows', () => {
    const items = buildRoleLikeItems();
    const modal = new FuzzyPickerModal('Roles & Mappings', items, () => {}, () => {}, () => {});
    modal.setMaxHeightProvider(() => 18);

    const width = 128;
    const rendered = modal.render(width);
    expect(rendered.length).toBe(12); // compact: borders(2) + search(2) + 5 items + 1 separator + detail(2)
    for (const line of rendered) {
      expect(visibleWidth(line)).toBe(width);
    }

    const plain = rendered.map(stripAnsi);
    const mainRow = plain.find((l) => l.includes('@main'))!;
    const orchRow = plain.find((l) => l.includes('@orchestrator'))!;
    const expRow = plain.find((l) => l.includes('@explorer'))!;
    const revRow = plain.find((l) => l.includes('@reviewer'))!;
    const actionRow = plain.find((l) => l.includes('Scenario Target Mappings'))!;

    expect(mainRow).toBeDefined();
    expect(orchRow).toBeDefined();
    expect(expRow).toBeDefined();
    expect(revRow).toBeDefined();
    expect(actionRow).toBeDefined();

    // Group pill aligns across RW, RO, and action MAP
    expect(visualColumnOf(mainRow, 'RW')).toBe(visualColumnOf(expRow, 'RO'));
    expect(visualColumnOf(mainRow, 'RW')).toBe(visualColumnOf(actionRow, 'MAP'));

    // Label column aligns across all data rows and action row
    const labelCol = visualColumnOf(mainRow, '@main');
    expect(visualColumnOf(orchRow, '@orchestrator')).toBe(labelCol);
    expect(visualColumnOf(expRow, '@explorer')).toBe(labelCol);
    expect(visualColumnOf(revRow, '@reviewer')).toBe(labelCol);
    expect(visualColumnOf(actionRow, 'Scenario Target Mappings')).toBe(labelCol);

    // Subtitle column aligns despite different label lengths
    const subCol = visualColumnOf(mainRow, '主对话');
    expect(subCol).toBeGreaterThan(labelCol);
    expect(visualColumnOf(orchRow, '主编排器')).toBe(subCol);
    expect(visualColumnOf(expRow, '代码库侦察')).toBe(subCol);

    // Badge column aligns despite different CJK subtitle widths AND missing subtitle on @reviewer
    const badgeCol = visualColumnOf(mainRow, 'inherit');
    expect(badgeCol).toBeGreaterThan(subCol);
    expect(visualColumnOf(orchRow, 'custom')).toBe(badgeCol);
    expect(visualColumnOf(expRow, 'custom+1')).toBe(badgeCol);
    expect(visualColumnOf(revRow, 'custom')).toBe(badgeCol);

    // Meta column aligns across all data rows
    const metaCol = visualColumnOf(mainRow, 'acp:antigravity@gemini-4-neon');
    expect(metaCol).toBeGreaterThan(badgeCol);
    expect(visualColumnOf(orchRow, 'acp:antigravity@gemini-4-neon')).toBe(metaCol);
    expect(visualColumnOf(expRow, 'pi:senv-api@k3.2-flash')).toBe(metaCol);
    expect(visualColumnOf(revRow, 'pi:senv-api@k3.1-pro')).toBe(metaCol);
  });

  it('prevents kind:"action" rows from skewing data column widths while preserving full action label', () => {
    const items = buildRoleLikeItems();
    const modal = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {});
    modal.setMaxHeightProvider(() => 18);

    const plain = modal.render(128).map(stripAnsi);
    const mainRow = plain.find((l) => l.includes('@main'))!;
    const actionRow = plain.find((l) => l.includes('Scenario Target Mappings'))!;

    const labelCol = visualColumnOf(mainRow, '@main');
    const subCol = visualColumnOf(mainRow, '主对话');
    // '@orchestrator' is 13 cols + 2-col gap = 15 cols, NOT stretched to the 41-col action label!
    expect(subCol - labelCol).toBe(15);
    // Action row still shows its full label without being truncated to 13 cols
    expect(actionRow).toContain('Scenario Target Mappings (场景目标映射表)');
  });

  it('renders separatorBefore hairline divider above non-first items, omits it when first visible, and respects maxHeight', () => {
    const items = buildRoleLikeItems();
    const modal = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {});
    const maxHeight = 14;
    modal.setMaxHeightProvider(() => maxHeight);

    const initial = modal.render(100);
    const compactHeight = 12; // 5 items + 1 separator + 6 overhead (< maxHeight 14)
    expect(initial.length).toBe(compactHeight);
    const plain = initial.map(stripAnsi);

    const revIdx = plain.findIndex((l) => l.includes('@reviewer'));
    const actionIdx = plain.findIndex((l) => l.includes('Scenario Target Mappings'));
    expect(revIdx).toBeGreaterThan(0);
    expect(actionIdx).toBe(revIdx + 2);
    // Line directly between @reviewer and action row is a hairline divider
    expect(plain[revIdx + 1]).toMatch(/^│\s*─+\s*│$/u);

    // Filter down so the separatorBefore item becomes the FIRST visible row -> no leading divider, zero height jitter
    for (const ch of 'Scenario') modal.handleInput(ch);
    const filtered = modal.render(100);
    expect(filtered.length).toBe(compactHeight);
    const filteredPlain = filtered.map(stripAnsi);
    const onlyActionIdx = filteredPlain.findIndex((l) => l.includes('Scenario Target Mappings'));
    // Row 0 = top border, Row 1 = search prompt, Row 2 = search divider, Row 3 = first list row
    expect(onlyActionIdx).toBe(3);

    // Tight maxHeight scrolling across separator never exceeds maxHeight and keeps selected row visible
    const tightModal = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {});
    tightModal.setMaxHeightProvider(() => 9); // 2 borders + 2 search + 2 detail + 3 listBudget
    for (let step = 0; step < items.length; step += 1) {
      const frame = tightModal.render(100);
      expect(frame.length).toBe(9);
      const framePlain = frame.map(stripAnsi);
      expect(framePlain.some((l) => l.includes('▸'))).toBe(true);
      tightModal.handleInput('\x1b[B'); // Down
    }
  });

  it('activates fixed-height bottom detail bar only when needed and updates on up/down without height jitter', () => {
    const items = buildRoleLikeItems();
    const modal = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {});
    const maxHeight = 14;
    modal.setMaxHeightProvider(() => maxHeight);

    // Active index 0: @main detail shown in bottom strip (compact height 12 < maxHeight 14)
    const compactHeight = 12;
    const frame0 = modal.render(120);
    expect(frame0.length).toBe(compactHeight);
    expect(stripAnsi(frame0[compactHeight - 3]!)).toMatch(/^│\s*─+\s*│$/u);
    expect(stripAnsi(frame0[compactHeight - 2]!)).toContain('Layer 1 前台主对话');

    // Move down to @orchestrator
    modal.handleInput('\x1b[B');
    const frame1 = modal.render(120);
    expect(frame1.length).toBe(compactHeight);
    expect(stripAnsi(frame1[compactHeight - 2]!)).toContain('拆解任务、派发后台专家');

    // Move down to @explorer, then @reviewer (no detail -> fallback summary)
    modal.handleInput('\x1b[B');
    modal.handleInput('\x1b[B');
    const frame3 = modal.render(120);
    expect(frame3.length).toBe(compactHeight);
    expect(stripAnsi(frame3[compactHeight - 2]!)).toContain('@reviewer');
    expect(stripAnsi(frame3[compactHeight - 2]!)).toContain('pi:senv-api@k3.1-pro');

    // Plain picker without detail or showDetailBar does NOT reserve detail bar lines
    const plainItems: PickerItem<string>[] = Array.from({ length: 12 }, (_, i) => ({
      id: `p_${i + 1}`,
      group: 'OPT',
      label: `Plain Item ${i + 1}`,
      value: `v_${i + 1}`,
    }));
    const plainModal = new FuzzyPickerModal('Plain', plainItems, () => {}, () => {}, () => {});
    plainModal.setMaxHeightProvider(() => 14); // listBudget = 10
    const plainFrame = plainModal.render(80).map(stripAnsi);
    expect(plainFrame.length).toBe(14);
    expect(plainFrame.join('\n')).toContain('Plain Item 10');
    // Line maxHeight - 3 should NOT be a detail divider
    expect(plainFrame[14 - 3]).not.toMatch(/^│\s*─+\s*│$/u);

    // Explicit options.showDetailBar = true forces detail strip even without item.detail
    const forcedModal = new FuzzyPickerModal(
      'Forced Detail',
      plainItems,
      () => {},
      () => {},
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { showDetailBar: true },
    );
    forcedModal.setMaxHeightProvider(() => 14);
    const forcedFrame = forcedModal.render(80).map(stripAnsi);
    expect(forcedFrame.length).toBe(14);
    expect(forcedFrame[14 - 3]).toMatch(/^│\s*─+\s*│$/u);
    expect(forcedFrame[14 - 2]).toContain('Plain Item 1');
  });

  it('preserves palette.modalBgCode on every rendered line including separators and detail bar', () => {
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';
    try {
      const modal = new FuzzyPickerModal('Roles', buildRoleLikeItems(), () => {}, () => {}, () => {});
      modal.setMaxHeightProvider(() => 14);
      const lines = modal.render(100);
      expect(lines.length).toBe(12);
      for (const line of lines) {
        expect(line).toContain(palette.modalBgCode);
      }
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });

  it('filters across subtitle, meta, and detail fields', () => {
    const items = buildRoleLikeItems();

    // Match Chinese subtitle
    const bySubtitle = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {}, undefined, '代码库侦察');
    const subPlain = bySubtitle.render(100).map(stripAnsi).join('\n');
    expect(subPlain).toContain('@explorer');
    expect(subPlain).not.toContain('@main');

    // Match model name in meta
    const byMeta = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {}, undefined, 'deepseek-v4.1');
    const metaPlain = byMeta.render(100).map(stripAnsi).join('\n');
    expect(metaPlain).toContain('@explorer');
    expect(metaPlain).not.toContain('@orchestrator');

    // Match keyword in detail
    const byDetail = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {}, undefined, 'DAG');
    const detailPlain = byDetail.render(100).map(stripAnsi).join('\n');
    expect(detailPlain).toContain('@orchestrator');
    expect(detailPlain).not.toContain('@main');
  });

  it('handles narrow viewports without overflow and does not needlessly truncate label-only items', () => {
    const items = buildRoleLikeItems();
    const modal = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {});
    modal.setMaxHeightProvider(() => 14);

    for (const width of [48, 32, 20]) {
      const lines = modal.render(width);
      expect(lines.length).toBe(12);
      for (const line of lines) {
        expect(visibleWidth(line)).toBe(width);
      }
    }

    // Label-only item should NOT be truncated to 34% of innerWidth
    const labelOnlyItems: PickerItem<string>[] = [
      {
        id: 'long_1',
        group: 'ACT',
        label: 'A very long descriptive label that should use all available row width',
        value: 'long_1',
      },
      {
        id: 'short_2',
        group: 'ACT',
        label: 'Short',
        value: 'short_2',
      },
    ];
    const plainPicker = new FuzzyPickerModal('Actions', labelOnlyItems, () => {}, () => {}, () => {});
    plainPicker.setMaxHeightProvider(() => 10);
    const plainRendered = plainPicker.render(90).map(stripAnsi).join('\n');
    expect(plainRendered).toContain('A very long descriptive label that should use all available row width');
  });

  it('renders real openRoleStudioPicker ($role) without redundant bilingual labels, with aligned columns, separator, detail bar, and English searchText', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-s253-role-studio-'));
    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
    const term: Terminal = {
      columns: 128,
      rows: 34,
      kittyProtocolActive: false,
      start: () => {},
      stop: () => {},
      drainInput: async () => {},
      write: () => {},
      moveBy: () => {},
      hideCursor: () => {},
      showCursor: () => {},
      clearLine: () => {},
      clearFromCursor: () => {},
      clearScreen: () => {},
      setTitle: () => {},
      setProgress: () => {},
    };
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
    ctrl.tui.start();

    try {
      let capturedModal: FuzzyPickerModal<unknown> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<unknown>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      await ctrl.handleSubmit('$role');
      expect(capturedModal).toBeInstanceOf(FuzzyPickerModal);

      capturedModal!.setMaxHeightProvider(() => 22);
      const rendered = capturedModal!.render(120);
      expect(rendered.length).toBeLessThan(22);
      expect(rendered.length).toBeGreaterThanOrEqual(12);
      const plain = rendered.map(stripAnsi);
      const fullText = plain.join('\n');

      // No redundant English+Chinese parenthetical label like "@main (Main · 主对话)"
      expect(fullText).not.toContain('(Main · 主对话)');
      expect(fullText).not.toContain('(Orchestrator ·');

      // Aligned columns across roles
      const mainRow = plain.find((l) => l.includes('@main') && !l.includes('ℹ'))!;
      const orchRow = plain.find((l) => l.includes('@orchestrator') && !l.includes('ℹ'))!;
      const scenariosIdx = plain.findIndex((l) => l.includes('Scenario Target Mappings'));
      expect(mainRow).toBeDefined();
      expect(orchRow).toBeDefined();
      expect(scenariosIdx).toBeGreaterThan(2);

      expect(visualColumnOf(mainRow, '@main')).toBe(visualColumnOf(orchRow, '@orchestrator'));
      expect(visualColumnOf(mainRow, '主对话')).toBe(visualColumnOf(orchRow, '主编排器'));
      expect(visualColumnOf(mainRow, 'inherit')).toBe(visualColumnOf(orchRow, 'inherit'));

      // Hairline separator directly above Scenario Target Mappings action row
      expect(plain[scenariosIdx - 1]).toMatch(/^│\s*─+\s*│$/u);

      // Bottom detail bar renders active item's detail
      expect(plain[plain.length - 3]).toMatch(/^│\s*─+\s*│$/u);
      expect(plain[plain.length - 2]).toContain('ℹ');
      expect(plain[plain.length - 2]).toContain('@main');

      // English role name remains searchable via searchText
      for (const ch of 'Orchestrator') capturedModal!.handleInput(ch);
      const filteredText = capturedModal!.render(120).map(stripAnsi).join('\n');
      expect(filteredText).toContain('@orchestrator');
    } finally {
      ctrl.stop();
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('[F-1] openCatalogProviderPicker puts ready badge only on configured env providers and envTag in meta', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-s253-catalog-'));
    const prevDeepseek = process.env['DEEPSEEK_API_KEY'];
    const prevOpenai = process.env['OPENAI_API_KEY'];
    process.env['DEEPSEEK_API_KEY'] = 'test-deepseek-key';
    delete process.env['OPENAI_API_KEY'];

    const app = createOrcApp({ orcHome: dir, bridge: new FakeBridge() });
    const term: Terminal = {
      columns: 128,
      rows: 34,
      kittyProtocolActive: false,
      start: () => {},
      stop: () => {},
      drainInput: async () => {},
      write: () => {},
      moveBy: () => {},
      hideCursor: () => {},
      showCursor: () => {},
      clearLine: () => {},
      clearFromCursor: () => {},
      clearScreen: () => {},
      setTitle: () => {},
      setProgress: () => {},
    };
    const ctrl = new OrcTuiController(app, { cwd: dir, terminal: term });
    ctrl.tui.start();

    try {
      let capturedModal: FuzzyPickerModal<unknown> | undefined;
      const origShow = ctrl.tui.showOverlay.bind(ctrl.tui);
      ctrl.tui.showOverlay = ((comp, opts) => {
        if (comp instanceof FuzzyPickerModal) {
          capturedModal = comp as FuzzyPickerModal<unknown>;
        }
        return origShow(comp, opts);
      }) as typeof ctrl.tui.showOverlay;

      await ctrl.handleSubmit('$provider catalog');
      expect(capturedModal).toBeInstanceOf(FuzzyPickerModal);

      // Filter to deepseek -> should show badge 'ready' and env:DEEPSEEK_API_KEY ready in meta
      for (const ch of 'deepseek') capturedModal!.handleInput(ch);
      const dsPlain = capturedModal!.render(120).map(stripAnsi);
      const dsRow = dsPlain.find((l) => l.includes('deepseek') && !l.includes('ℹ') && !l.includes('›'))!;
      expect(dsRow).toBeDefined();
      expect(dsRow).toContain('ready');
      expect(dsRow).toContain('models · env:DEEPSEEK_API_KEY ready');

      // Clear filter and filter to openai -> unconfigured, should NOT have 'ready' badge, envTag in meta
      capturedModal!.handleInput('\x03'); // Ctrl+C clears query
      for (const ch of 'openai') capturedModal!.handleInput(ch);
      const oaiPlain = capturedModal!.render(120).map(stripAnsi);
      const oaiRow = oaiPlain.find((l) => l.includes('openai') && !l.includes('ℹ') && !l.includes('›'))!;
      expect(oaiRow).toBeDefined();
      expect(oaiRow).not.toContain('ready');
      expect(oaiRow).toContain('models · needs OPENAI_API_KEY');
    } finally {
      ctrl.stop();
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
      if (prevDeepseek === undefined) delete process.env['DEEPSEEK_API_KEY'];
      else process.env['DEEPSEEK_API_KEY'] = prevDeepseek;
      if (prevOpenai === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevOpenai;
    }
  });

  it('[F-2] reclaims trailing slack for long subtitles on 120-col terminals and preserves badges on 100-col terminals', () => {
    // 1. $session-like items: short label + long subtitle + short meta -> subtitle expands beyond 16 cols
    const sessionItems: PickerItem<string>[] = [
      {
        id: 'S-253',
        group: 'ACTIVE',
        label: 'S-253',
        subtitle: 'Refactor FuzzyPickerModal readability',
        badge: 'active',
        meta: 'sage · auto · Plan v1',
        value: 'S-253',
      },
      {
        id: 'S-254',
        group: 'IDLE',
        label: 'S-254',
        subtitle: 'Add OAuth2 PKCE login flow',
        meta: 'orch · ask',
        value: 'S-254',
      },
    ];
    const sessionModal = new FuzzyPickerModal('Sessions', sessionItems, () => {}, () => {}, () => {});
    sessionModal.setMaxHeightProvider(() => 12);
    const sessionPlain = sessionModal.render(120).map(stripAnsi).join('\n');
    expect(sessionPlain).toContain('Refactor FuzzyPickerModal readability');
    expect(sessionPlain).toContain('Add OAuth2 PKCE login flow');

    // 2. Dense 100-col picker with over-wide label + badge + long meta -> compresses label before dropping badge
    const denseItems: PickerItem<string>[] = [
      {
        id: 'd1',
        group: 'S-253',
        label: '1  Approve and apply all pending changes immediately',
        badge: '推荐',
        meta: 'Very long work session title that needs tail space',
        value: 'd1',
      },
      {
        id: 'd2',
        group: 'S-253',
        label: '2  Defer and keep pending for later review',
        badge: 'active',
        meta: 'Another session title',
        value: 'd2',
      },
    ];
    const denseModal = new FuzzyPickerModal('Quick Dispose', denseItems, () => {}, () => {}, () => {});
    denseModal.setMaxHeightProvider(() => 12);
    const densePlain = denseModal.render(100).map(stripAnsi);
    const d1Row = densePlain.find((l) => l.includes('1 Approve'))!;
    const d2Row = densePlain.find((l) => l.includes('2 Defer'))!;
    expect(d1Row).toBeDefined();
    expect(d2Row).toBeDefined();
    expect(d1Row).toContain('推荐');
    expect(d2Row).toContain('active');
  });

  it('[F-3] supports boundary acronym matching on subtitle field', () => {
    const items: PickerItem<string>[] = [
      {
        id: 'm1',
        group: 'MODEL',
        label: 'model-1',
        subtitle: 'Gemini Neon',
        value: 'm1',
      },
      {
        id: 'm2',
        group: 'TASK',
        label: 'T-02',
        subtitle: 'Add OAuth2 PKCE flow',
        value: 'm2',
      },
    ];
    const byGn = new FuzzyPickerModal('Models', items, () => {}, () => {}, () => {}, undefined, 'gn');
    const gnText = byGn.render(100).map(stripAnsi).join('\n');
    expect(gnText).toContain('Gemini Neon');
    expect(gnText).not.toContain('T-02');

    const byOa2 = new FuzzyPickerModal('Tasks', items, () => {}, () => {}, () => {}, undefined, 'oa2');
    const oa2Text = byOa2.render(100).map(stripAnsi).join('\n');
    expect(oa2Text).toContain('Add OAuth2 PKCE flow');
    expect(oa2Text).not.toContain('model-1');
  });

  it('[F-5] preserves selected-row background across ANSI reset emitted by truncateToWidth on truncated rows', () => {
    const prevNoColor = process.env['NO_COLOR'];
    const prevTerm = process.env['TERM'];
    delete process.env['NO_COLOR'];
    process.env['TERM'] = 'xterm-256color';
    try {
      const items: PickerItem<string>[] = [
        {
          id: 'long-row',
          group: 'RO',
          label: '@explorer',
          subtitle: '代码库侦察',
          meta: 'pi:senv-api@very-long-model-name-that-will-definitely-be-truncated-at-60-cols',
          value: 'long-row',
        },
      ];
      const modal = new FuzzyPickerModal('Roles', items, () => {}, () => {}, () => {});
      modal.setMaxHeightProvider(() => 10);
      const rendered = modal.render(60);
      const selectedLine = rendered.find((l) => stripAnsi(l).includes('▸'))!;
      expect(selectedLine).toBeDefined();
      expect(stripAnsi(selectedLine)).toContain('…');
      // After any \x1b[0m reset inside the selected row (from truncateToWidth), SELECTED_ROW_BG_CODE must be re-applied before '…'
      const ellipsisIdx = selectedLine.indexOf('…');
      const beforeEllipsis = selectedLine.slice(0, ellipsisIdx);
      const lastReset = Math.max(beforeEllipsis.lastIndexOf('\x1b[0m'), beforeEllipsis.lastIndexOf('\x1b[m'));
      if (lastReset >= 0) {
        expect(beforeEllipsis.slice(lastReset)).toContain('\x1b[48;2;43;59;87m');
      }
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
      if (prevTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = prevTerm;
    }
  });
});
