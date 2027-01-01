import {
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@mariozechner/pi-tui';
import type { DecisionMode } from '../../../domain/decision.js';
import type { LanguagePreference, Locale } from '../../../domain/i18n.js';
import type { ReviewEngine } from '../../../domain/review.js';
import type {
  DeliveryMode,
  DomainDeliveryMode,
  MainReasoningEffort,
  OutputMode,
  PermissionMode,
  SessionStyle,
} from '../../../domain/types.js';
import { t, type MessageKey } from '../../../i18n/index.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { MOUSE_WHEEL_SCROLL_LINES, parseMouseInput } from '../mouse.js';
import { fitWidth, palette, renderPanel, sanitizeInlineText } from '../theme.js';

export type SettingsTabId = 'preferences' | 'agents' | 'workflows' | 'extensions' | 'overview' | 'about';

type SettingsListTabId = Exclude<SettingsTabId, 'overview' | 'about'>;
type SettingsTextTabId = 'overview' | 'about';

function isTextTab(tab: SettingsTabId): tab is SettingsTextTabId {
  return tab === 'overview' || tab === 'about';
}

export type SettingsItemId =
  // Preferences
  | 'lang'
  | 'output'
  | 'permission'
  | 'dangerGuard'
  | 'delivery'
  | 'context'
  | 'worktree'
  // Agents
  | 'main_binding'
  | 'main_think'
  | 'main_style'
  | 'role'
  | 'preset'
  | 'provider'
  | 'scenarios'
  // Workflows
  | 'review_engine'
  | 'review_save'
  | 'decision_enabled'
  | 'decision_mode'
  | 'wrap_quick'
  | 'wrap_repo'
  | 'kb'
  // Extensions
  | 'mcp'
  | 'hook'
  | 'skill';

export interface SettingsOverlayData {
  readonly domainSlug: string;
  // Preferences
  readonly locale: Locale;
  readonly languagePreference: LanguagePreference;
  readonly languageOverrideSource?: 'cli' | 'env';
  readonly outputMode: OutputMode;
  readonly permissionMode: PermissionMode;
  readonly dangerGuard: boolean;
  readonly deliveryMode: DeliveryMode | DomainDeliveryMode;
  readonly injectWorkspaceContext: boolean;
  readonly autoWorktree: boolean;
  readonly worktreeEnvOverride?: boolean;
  readonly worktreeDomainOverride?: boolean;
  // Agents
  readonly mainBindingLabel?: string;
  readonly mainReasoningEffort: MainReasoningEffort;
  readonly defaultSessionStyle: SessionStyle;
  readonly roleTotalCount: number;
  readonly roleCustomCount: number;
  readonly roleFallbackCount?: number;
  readonly scenarioTotalCount?: number;
  readonly scenarioOverrideCount?: number;
  readonly scenarioMissingCount?: number;
  readonly presetCount: number;
  readonly activePresetId?: string;
  readonly providerCount: number;
  readonly activeProviderId?: string;
  // Workflows
  readonly reviewDefaultEngine?: ReviewEngine;
  readonly reviewSaveByDefault: boolean;
  readonly decisionEnabled: boolean;
  readonly decisionMode: DecisionMode;
  readonly decisionBindingLabel?: string;
  readonly wrapShowDoneQuickActions: boolean;
  readonly wrapIssueRepo?: string | null;
  readonly wrapHookCount: number;
  readonly kbSourceCount: number;
  readonly kbDefaultSourceId?: string;
  // Extensions
  readonly mcpServerCount: number;
  readonly mcpProfileCount: number;
  readonly hookTotalCount: number;
  readonly hookEnabledCount: number;
  readonly skillPolicyCount: number;
  // Overview
  readonly overviewText?: string;
  readonly overviewLoading?: boolean;
  // About
  readonly aboutText?: string;
  readonly aboutLoading?: boolean;
}

export type SettingsOverlayAction =
  | { readonly type: 'close' }
  | { readonly type: 'tab_changed'; readonly tab: SettingsTabId }
  | { readonly type: 'activate_item'; readonly itemId: SettingsItemId; readonly tab: SettingsTabId }
  | { readonly type: 'refresh_overview' }
  | { readonly type: 'refresh_about' };

interface SettingsTabDef {
  readonly id: SettingsTabId;
  readonly key: string;
  readonly labelKey: MessageKey;
}

export const SETTINGS_TABS: readonly SettingsTabDef[] = [
  { id: 'preferences', key: '1', labelKey: 'tui.settings.tab.preferences' },
  { id: 'agents', key: '2', labelKey: 'tui.settings.tab.agents' },
  { id: 'workflows', key: '3', labelKey: 'tui.settings.tab.workflows' },
  { id: 'extensions', key: '4', labelKey: 'tui.settings.tab.extensions' },
  { id: 'overview', key: '5', labelKey: 'tui.settings.tab.overview' },
  { id: 'about', key: '6', labelKey: 'tui.settings.tab.about' },
];

type SettingsRowKind = 'toggle' | 'cycle' | 'picker' | 'prefill';

interface SettingsRowSpec {
  readonly id: SettingsItemId;
  readonly kind: SettingsRowKind;
  readonly label: string;
  readonly valueDisplay: string;
  readonly secondaryDetail?: string;
  readonly description: string;
  readonly optionsHint: string;
  readonly cliHint: string;
}

function joinLeftRight(left: string, right: string, innerWidth: number): string {
  if (!right) return fitWidth(left, innerWidth);
  const rightVis = visibleWidth(right);
  if (rightVis + 4 >= innerWidth) {
    return fitWidth(left, innerWidth);
  }
  const leftBudget = innerWidth - rightVis - 2;
  const fittedLeft =
    visibleWidth(left) > leftBudget ? truncateToWidth(left, leftBudget, '…', false) : left;
  const gap = Math.max(1, innerWidth - visibleWidth(fittedLeft) - rightVis);
  return fitWidth(`${fittedLeft}${' '.repeat(gap)}${right}`, innerWidth);
}

function formatToggleValue(enabled: boolean): string {
  return enabled
    ? palette.ok(`● ${t('tui.settings.on')}`)
    : palette.muted(`○ ${t('tui.settings.off')}`);
}

function formatCycleValue(value: string): string {
  return palette.chat(`↻ ${sanitizeInlineText(value)}`);
}

// eslint-disable-next-line no-control-regex
const OVERVIEW_ANSI_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/gu;
// eslint-disable-next-line no-control-regex
const OVERVIEW_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu;
const OVERVIEW_HEADER_SECTION_RE = /^\s*\[.*\]\s*$/u;
const OVERVIEW_HEADER_LABEL_RE = /^[\p{L}\p{N} _&/()-]+[:：]\s*$/u;
const OVERVIEW_TOKEN_RE =
  /(missing:|(?<=^|\s)->(?=$|\s)|(?<=^|[\s([,])(?:[A-Za-z][A-Za-z0-9._-]*=)|(?<=^|[\s=(])(?:on|off)(?=$|[\s,)\]])|[✓✗])/gu;

/**
 * Strips ANSI/control characters from an overview line while preserving
 * leading indentation and column-separator spacing.
 */
function sanitizeOverviewLine(line: string): string {
  if (!line) return '';
  return line
    .replace(OVERVIEW_ANSI_RE, '')
    .replace(/\r\n|\r|\n/gu, ' ')
    .replace(/\t/gu, '  ')
    .replace(OVERVIEW_CTRL_RE, '');
}

function styleOverviewBody(body: string): string {
  let out = '';
  let last = 0;
  for (const match of body.matchAll(OVERVIEW_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) {
      out += palette.ink(body.slice(last, idx));
    }
    const tok = match[0];
    if (tok === 'missing:' || tok === '✗') {
      out += palette.warn(tok);
    } else if (tok === 'on' || tok === '✓') {
      out += palette.ok(tok);
    } else if (tok === 'off' || tok === '->' || tok.endsWith('=')) {
      out += palette.subtle(tok);
    } else {
      out += palette.ink(tok);
    }
    last = idx + tok.length;
  }
  if (last < body.length) {
    out += palette.ink(body.slice(last));
  }
  return out;
}

function formatOverviewVisualLines(rawText: string | undefined, innerWidth: number): string[] {
  if (!rawText) return [];
  const rawLines = rawText.split(/\r?\n/u);
  if (innerWidth <= 0) {
    return rawLines.map(() => '');
  }
  const visualLines: string[] = [];
  for (const rawLine of rawLines) {
    const clean = sanitizeOverviewLine(rawLine);
    if (clean.trim().length === 0) {
      visualLines.push('');
      continue;
    }
    const isHeader =
      OVERVIEW_HEADER_SECTION_RE.test(clean) || OVERVIEW_HEADER_LABEL_RE.test(clean);
    const indentMatch = clean.match(/^( +)/u);
    const leadingIndent = indentMatch ? indentMatch[1]! : '';
    const useIndent =
      leadingIndent.length > 0 && innerWidth - leadingIndent.length >= 4 ? leadingIndent : '';
    const body = useIndent.length > 0 ? clean.slice(useIndent.length) : clean.trimStart();
    const styledBody = isHeader ? palette.bold(palette.info(body)) : styleOverviewBody(body);
    const wrapWidth = Math.max(1, innerWidth - useIndent.length);
    const wrapped = wrapTextWithAnsi(styledBody, wrapWidth);
    if (wrapped.length === 0) {
      visualLines.push('');
      continue;
    }
    for (const part of wrapped) {
      visualLines.push(useIndent + part);
    }
  }
  return visualLines;
}

/**
 * Fixed-size 6-tab Settings modal (`$setting`):
 * - Tab 1: Preferences (lang, output, permission, dangerGuard, delivery, context, worktree)
 * - Tab 2: Agents (main binding/think/style, role studio, presets, providers)
 * - Tab 3: Workflows (review engine/save, decision enabled/mode, wrap quick/repo, kb)
 * - Tab 4: Extensions (mcp, hook, skill)
 * - Tab 5: Overview (scrollable live configuration snapshot)
 * - Tab 6: About (scrollable version, runtime metadata, and release notes)
 */
export class SettingsOverlayComponent implements Component, HeightAwareOverlay {
  private activeTab: SettingsTabId;
  private selectedByTab: Record<SettingsListTabId, number> = {
    preferences: 0,
    agents: 0,
    workflows: 0,
    extensions: 0,
  };
  private windowStartByTab: Record<SettingsListTabId, number> = {
    preferences: 0,
    agents: 0,
    workflows: 0,
    extensions: 0,
  };
  private textScrollOffset: Record<SettingsTextTabId, number> = {
    overview: 0,
    about: 0,
  };
  private lastTextWidth: Record<SettingsTextTabId, number> = {
    overview: 80,
    about: 80,
  };
  private lastTextViewportHeight: Record<SettingsTextTabId, number> = {
    overview: 10,
    about: 10,
  };
  private lastTextLineCount: Record<SettingsTextTabId, number> = {
    overview: 0,
    about: 0,
  };
  private data: SettingsOverlayData;
  private maxHeightProvider: (() => number) | undefined;
  private savedFeedback: string | undefined;
  private savedTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    initialData: SettingsOverlayData,
    private readonly onAction: (action: SettingsOverlayAction) => void,
    private readonly onChange: () => void,
    initialTab: SettingsTabId = 'preferences',
    initialSelectedIndex?: number,
  ) {
    this.data = initialData;
    this.activeTab = initialTab;
    if (initialSelectedIndex !== undefined && !isTextTab(initialTab)) {
      this.selectedByTab[initialTab] = initialSelectedIndex;
      this.clampAllSelections();
    }
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  getActiveTab(): SettingsTabId {
    return this.activeTab;
  }

  getSelectedIndex(tab: SettingsListTabId = isTextTab(this.activeTab) ? 'preferences' : this.activeTab): number {
    return this.selectedByTab[tab];
  }

  getSelectedItemId(): SettingsItemId | undefined {
    if (isTextTab(this.activeTab)) return undefined;
    const rows = this.buildRowsForTab(this.activeTab);
    return rows[this.selectedByTab[this.activeTab]]?.id;
  }

  getOverviewScrollOffset(): number {
    return this.textScrollOffset.overview;
  }

  getAboutScrollOffset(): number {
    return this.textScrollOffset.about;
  }

  getSavedFeedback(): string | undefined {
    return this.savedFeedback;
  }

  updateData(next: SettingsOverlayData): void {
    this.data = next;
    this.clampAllSelections();
    this.clampTextScroll('overview');
    this.clampTextScroll('about');
    this.onChange();
  }

  showSavedFeedback(detail?: string, durationMs = 3000): void {
    if (this.savedTimer) {
      clearTimeout(this.savedTimer);
      this.savedTimer = undefined;
    }
    this.savedFeedback = detail
      ? t('tui.settings.savedDetail', { detail: sanitizeInlineText(detail) })
      : t('tui.settings.saved');
    if (durationMs > 0) {
      this.savedTimer = setTimeout(() => {
        this.savedTimer = undefined;
        this.savedFeedback = undefined;
        this.onChange();
      }, durationMs);
      this.savedTimer.unref?.();
    }
    this.onChange();
  }

  dispose(): void {
    if (this.savedTimer) {
      clearTimeout(this.savedTimer);
      this.savedTimer = undefined;
    }
  }

  invalidate(): void {
    // All text is rendered dynamically via t() from current locale & data snapshot.
  }

  private switchTab(tab: SettingsTabId): void {
    if (this.activeTab === tab) return;
    this.activeTab = tab;
    this.clampAllSelections();
    if (isTextTab(tab)) {
      this.clampTextScroll(tab);
    }
    this.onAction({ type: 'tab_changed', tab });
    this.onChange();
  }

  private clampAllSelections(): void {
    for (const tab of ['preferences', 'agents', 'workflows', 'extensions'] as const) {
      const count = this.buildRowsForTab(tab).length;
      if (count === 0) {
        this.selectedByTab[tab] = 0;
      } else {
        this.selectedByTab[tab] = Math.max(0, Math.min(this.selectedByTab[tab], count - 1));
      }
    }
  }

  private textVisualLines(tab: SettingsTextTabId, innerWidth = this.lastTextWidth[tab]): string[] {
    const raw = tab === 'about' ? this.data.aboutText : this.data.overviewText;
    return formatOverviewVisualLines(raw, innerWidth);
  }

  private clampTextScroll(tab: SettingsTextTabId, knownTotal?: number): void {
    const total = knownTotal ?? this.textVisualLines(tab).length;
    this.lastTextLineCount[tab] = total;
    const maxOffset = Math.max(0, total - Math.max(1, this.lastTextViewportHeight[tab]));
    this.textScrollOffset[tab] = Math.max(0, Math.min(this.textScrollOffset[tab], maxOffset));
  }

  private scrollTextTab(tab: SettingsTextTabId, delta: number): void {
    const total = this.textVisualLines(tab).length;
    this.lastTextLineCount[tab] = total;
    const maxOffset = Math.max(0, total - Math.max(1, this.lastTextViewportHeight[tab]));
    const next = Math.max(0, Math.min(this.textScrollOffset[tab] + delta, maxOffset));
    if (next === this.textScrollOffset[tab]) return;
    this.textScrollOffset[tab] = next;
    this.onChange();
  }

  private buildRowsForTab(tab: SettingsListTabId): SettingsRowSpec[] {
    const d = this.data;
    const toggleOptionsHint = `${t('tui.settings.on')} | ${t('tui.settings.off')}`;
    if (tab === 'preferences') {
      const langDisplay =
        d.languagePreference === 'auto'
          ? `${t('tui.settings.auto')} (${d.locale})`
          : d.languagePreference;
      const langOverrideNote =
        d.languageOverrideSource === 'cli'
          ? t('tui.settings.item.lang.cliOverride', { effective: d.locale })
          : d.languageOverrideSource === 'env'
            ? t('tui.settings.item.lang.envOverride', { effective: d.locale })
            : undefined;
      const langBaseOptions = `${t('tui.settings.auto')} | zh-CN | en-US`;
      const wtOverrideNote =
        d.worktreeEnvOverride !== undefined
          ? t('tui.settings.item.worktree.envOverride', {
              effective: d.worktreeEnvOverride ? t('tui.settings.on') : t('tui.settings.off'),
            })
          : d.worktreeDomainOverride !== undefined
            ? t('tui.settings.item.worktree.domainOverride', {
                effective: d.worktreeDomainOverride ? t('tui.settings.on') : t('tui.settings.off'),
              })
            : undefined;
      return [
        {
          id: 'lang',
          kind: 'cycle',
          label: t('tui.settings.item.lang.label'),
          valueDisplay: formatCycleValue(langDisplay),
          ...(langOverrideNote ? { secondaryDetail: palette.warn(langOverrideNote) } : {}),
          description: t('tui.settings.item.lang.desc'),
          optionsHint: langOverrideNote
            ? `${langBaseOptions} (${langOverrideNote})`
            : langBaseOptions,
          cliHint: '$setting lang <auto|zh|en>',
        },
        {
          id: 'output',
          kind: 'cycle',
          label: t('tui.settings.item.output.label'),
          valueDisplay: formatCycleValue(d.outputMode),
          description: t('tui.settings.item.output.desc'),
          optionsHint: 'standard | minimal',
          cliHint: '$setting output <standard|minimal>',
        },
        {
          id: 'permission',
          kind: 'cycle',
          label: t('tui.settings.item.permission.label'),
          valueDisplay: formatCycleValue(d.permissionMode),
          description: t('tui.settings.item.permission.desc'),
          optionsHint: 'readonly | ask | auto',
          cliHint: '$setting permission <readonly|ask|auto>',
        },
        {
          id: 'dangerGuard',
          kind: 'toggle',
          label: t('tui.settings.item.dangerGuard.label'),
          valueDisplay: formatToggleValue(d.dangerGuard),
          description: t('tui.settings.item.dangerGuard.desc'),
          optionsHint: toggleOptionsHint,
          cliHint: '$setting permission guard <on|off>',
        },
        {
          id: 'delivery',
          kind: 'cycle',
          label: t('tui.settings.item.delivery.label'),
          valueDisplay: formatCycleValue(d.deliveryMode),
          description: t('tui.settings.item.delivery.desc'),
          optionsHint: 'auto_local_confirm_remote | confirm_all',
          cliHint: '$setting delivery <auto_local_confirm_remote|confirm_all>',
        },
        {
          id: 'context',
          kind: 'toggle',
          label: t('tui.settings.item.context.label'),
          valueDisplay: formatToggleValue(d.injectWorkspaceContext),
          description: t('tui.settings.item.context.desc'),
          optionsHint: toggleOptionsHint,
          cliHint: '$setting context <on|off|list>',
        },
        {
          id: 'worktree',
          kind: 'toggle',
          label: t('tui.settings.item.worktree.label'),
          valueDisplay: formatToggleValue(d.autoWorktree),
          ...(wtOverrideNote ? { secondaryDetail: palette.warn(wtOverrideNote) } : {}),
          description: t('tui.settings.item.worktree.desc'),
          optionsHint: wtOverrideNote
            ? `${toggleOptionsHint} (${wtOverrideNote})`
            : toggleOptionsHint,
          cliHint: '$setting worktree <on|off|status>',
        },
      ];
    }

    if (tab === 'agents') {
      const mainLabel = d.mainBindingLabel
        ? sanitizeInlineText(d.mainBindingLabel)
        : t('tui.settings.inherit');
      const presetSummary = d.activePresetId
        ? t('tui.settings.item.preset.summary', {
            count: d.presetCount,
            active: sanitizeInlineText(d.activePresetId),
          })
        : t('tui.settings.item.preset.summaryNone', { count: d.presetCount });
      const providerSummary = t('tui.settings.item.provider.summary', {
        count: d.providerCount,
        active: d.activeProviderId
          ? sanitizeInlineText(d.activeProviderId)
          : t('tui.settings.none'),
      });
      const baseRoleSummary = t('tui.settings.item.role.summary', {
        total: d.roleTotalCount,
        custom: d.roleCustomCount,
      });
      const roleSummary =
        (d.roleFallbackCount ?? 0) > 0
          ? `${baseRoleSummary} · +${d.roleFallbackCount} fallback`
          : baseRoleSummary;

      return [
        {
          id: 'main_binding',
          kind: 'prefill',
          label: t('tui.settings.item.mainBinding.label'),
          valueDisplay: palette.ink(mainLabel),
          secondaryDetail: palette.subtle(t('tui.settings.actionPrefill')),
          description: t('tui.settings.item.mainBinding.desc'),
          optionsHint: t('tui.settings.item.mainBinding.options'),
          cliHint: '$setting main agent <spec|inherit>',
        },
        {
          id: 'main_think',
          kind: 'cycle',
          label: t('tui.settings.item.mainThink.label'),
          valueDisplay: formatCycleValue(d.mainReasoningEffort),
          description: t('tui.settings.item.mainThink.desc'),
          optionsHint: 'off | minimal | low | medium | high | xhigh | max | inherit',
          cliHint: '$setting main think <level|inherit>',
        },
        {
          id: 'main_style',
          kind: 'cycle',
          label: t('tui.settings.item.mainStyle.label'),
          valueDisplay: formatCycleValue(d.defaultSessionStyle),
          description: t('tui.settings.item.mainStyle.desc'),
          optionsHint: 'sage | orchestrator',
          cliHint: '$setting main style <sage|orchestrator>',
        },
        {
          id: 'role',
          kind: 'picker',
          label: t('tui.settings.item.role.label'),
          valueDisplay: palette.muted(roleSummary),
          secondaryDetail: palette.info(t('tui.settings.actionOpen')),
          description: t('tui.settings.item.role.desc'),
          optionsHint: roleSummary,
          cliHint: '$setting role [list|set|fallback|scenarios|reset|council ...]',
        },
        {
          id: 'preset',
          kind: 'picker',
          label: t('tui.settings.item.preset.label'),
          valueDisplay: palette.muted(presetSummary),
          secondaryDetail: palette.info(t('tui.settings.actionOpen')),
          description: t('tui.settings.item.preset.desc'),
          optionsHint: presetSummary,
          cliHint: '$setting preset [list|use|save|remove]',
        },
        {
          id: 'provider',
          kind: 'picker',
          label: t('tui.settings.item.provider.label'),
          valueDisplay: palette.muted(providerSummary),
          secondaryDetail: palette.info(t('tui.settings.actionOpen')),
          description: t('tui.settings.item.provider.desc'),
          optionsHint: providerSummary,
          cliHint: '$setting provider [list|use|catalog|senv]',
        },
        ...(d.scenarioTotalCount !== undefined
          ? [
              {
                id: 'scenarios' as const,
                kind: 'picker' as const,
                label: t('tui.settings.item.scenarios.label'),
                valueDisplay:
                  (d.scenarioMissingCount ?? 0) > 0
                    ? palette.warn(
                        `${t('tui.settings.item.scenarios.summary', {
                          total: d.scenarioTotalCount,
                          overrides: d.scenarioOverrideCount ?? 0,
                        })} · ${d.scenarioMissingCount} missing`,
                      )
                    : palette.muted(
                        t('tui.settings.item.scenarios.summary', {
                          total: d.scenarioTotalCount,
                          overrides: d.scenarioOverrideCount ?? 0,
                        }),
                      ),
                secondaryDetail: palette.info(t('tui.settings.actionOpen')),
                description: t('tui.settings.item.scenarios.desc'),
                optionsHint: t('tui.settings.item.scenarios.summary', {
                  total: d.scenarioTotalCount,
                  overrides: d.scenarioOverrideCount ?? 0,
                }),
                cliHint: '$role scenario [list|set <scenario> <role|preset:id|harness:id[@model]>|reset <scenario|all>]',
              } satisfies SettingsRowSpec,
            ]
          : []),
      ];
    }

    if (tab === 'workflows') {
      const reviewEngineVal = d.reviewDefaultEngine ?? t('tui.settings.auto');
      const decisionBinding = d.decisionBindingLabel
        ? sanitizeInlineText(d.decisionBindingLabel)
        : undefined;
      const decisionModeOptions = decisionBinding
        ? t('tui.settings.item.decisionMode.optionsWithBinding', { binding: decisionBinding })
        : t('tui.settings.item.decisionMode.optionsNoBinding');
      const wrapRepoVal = d.wrapIssueRepo ? sanitizeInlineText(d.wrapIssueRepo) : t('tui.settings.off');
      const wrapRepoSummary = t('tui.settings.item.wrapRepo.summary', {
        repo: wrapRepoVal,
        hooks: d.wrapHookCount,
      });
      const kbSummary =
        d.kbSourceCount > 0
          ? t('tui.settings.item.kb.summary', {
              count: d.kbSourceCount,
              defaultSource: d.kbDefaultSourceId
                ? sanitizeInlineText(d.kbDefaultSourceId)
                : t('tui.settings.none'),
            })
          : t('tui.settings.item.kb.summaryEmpty');

      return [
        {
          id: 'review_engine',
          kind: 'cycle',
          label: t('tui.settings.item.reviewEngine.label'),
          valueDisplay: formatCycleValue(reviewEngineVal),
          description: t('tui.settings.item.reviewEngine.desc'),
          optionsHint: `${t('tui.settings.auto')} | builtin | acp`,
          cliHint: '$setting review engine <builtin|acp|clear>',
        },
        {
          id: 'review_save',
          kind: 'toggle',
          label: t('tui.settings.item.reviewSave.label'),
          valueDisplay: formatToggleValue(d.reviewSaveByDefault),
          description: t('tui.settings.item.reviewSave.desc'),
          optionsHint: toggleOptionsHint,
          cliHint: '$setting review save <on|off>',
        },
        {
          id: 'decision_enabled',
          kind: 'toggle',
          label: t('tui.settings.item.decisionEnabled.label'),
          valueDisplay: formatToggleValue(d.decisionEnabled),
          description: t('tui.settings.item.decisionEnabled.desc'),
          optionsHint: toggleOptionsHint,
          cliHint: '$setting decision <on|off|show>',
        },
        {
          id: 'decision_mode',
          kind: 'cycle',
          label: t('tui.settings.item.decisionMode.label'),
          valueDisplay: formatCycleValue(d.decisionMode),
          ...(d.decisionMode === 'dedicated' && decisionBinding
            ? { secondaryDetail: palette.muted(decisionBinding) }
            : {}),
          description: t('tui.settings.item.decisionMode.desc'),
          optionsHint: decisionModeOptions,
          cliHint: '$setting decision agent <auto|inherit|spec>',
        },
        {
          id: 'wrap_quick',
          kind: 'toggle',
          label: t('tui.settings.item.wrapQuick.label'),
          valueDisplay: formatToggleValue(d.wrapShowDoneQuickActions),
          description: t('tui.settings.item.wrapQuick.desc'),
          optionsHint: toggleOptionsHint,
          cliHint: '$setting wrap quick <on|off>',
        },
        {
          id: 'wrap_repo',
          kind: 'prefill',
          label: t('tui.settings.item.wrapRepo.label'),
          valueDisplay: palette.muted(wrapRepoSummary),
          secondaryDetail: palette.subtle(t('tui.settings.actionPrefill')),
          description: t('tui.settings.item.wrapRepo.desc'),
          optionsHint: t('tui.settings.item.wrapRepo.options'),
          cliHint: '$setting wrap repo <owner/repo|none>',
        },
        {
          id: 'kb',
          kind: 'prefill',
          label: t('tui.settings.item.kb.label'),
          valueDisplay: palette.muted(kbSummary),
          secondaryDetail: palette.subtle(t('tui.settings.actionPrefill')),
          description: t('tui.settings.item.kb.desc'),
          optionsHint: kbSummary,
          cliHint: '$setting kb [list|add|default|search]',
        },
      ];
    }

    // extensions
    const mcpSummary = t('tui.settings.item.mcp.summary', {
      servers: d.mcpServerCount,
      profiles: d.mcpProfileCount,
    });
    const hookSummary = t('tui.settings.item.hook.summary', {
      total: d.hookTotalCount,
      enabled: d.hookEnabledCount,
    });
    const skillSummary = t('tui.settings.item.skill.summary', {
      count: d.skillPolicyCount,
    });
    return [
      {
        id: 'mcp',
        kind: 'prefill',
        label: t('tui.settings.item.mcp.label'),
        valueDisplay: palette.muted(mcpSummary),
        secondaryDetail: palette.subtle(t('tui.settings.actionPrefill')),
        description: t('tui.settings.item.mcp.desc'),
        optionsHint: mcpSummary,
        cliHint: '$setting mcp [list|probe|tools|profile]',
      },
      {
        id: 'hook',
        kind: 'prefill',
        label: t('tui.settings.item.hook.label'),
        valueDisplay: palette.muted(hookSummary),
        secondaryDetail: palette.subtle(t('tui.settings.actionPrefill')),
        description: t('tui.settings.item.hook.desc'),
        optionsHint: hookSummary,
        cliHint: '$setting hook [list|enable|disable|test]',
      },
      {
        id: 'skill',
        kind: 'prefill',
        label: t('tui.settings.item.skill.label'),
        valueDisplay: palette.muted(skillSummary),
        secondaryDetail: palette.subtle(t('tui.settings.actionPrefill')),
        description: t('tui.settings.item.skill.desc'),
        optionsHint: skillSummary,
        cliHint: '$setting skill [policy list|set|remove]',
      },
    ];
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    const mouse = parseMouseInput(data);
    if (mouse) {
      if (isTextTab(this.activeTab)) {
        if (mouse.kind === 'wheel_up') this.scrollTextTab(this.activeTab, -MOUSE_WHEEL_SCROLL_LINES);
        else if (mouse.kind === 'wheel_down') this.scrollTextTab(this.activeTab, MOUSE_WHEEL_SCROLL_LINES);
      } else {
        const rows = this.buildRowsForTab(this.activeTab);
        if (rows.length > 0) {
          const cur = this.selectedByTab[this.activeTab];
          if (mouse.kind === 'wheel_up') {
            this.selectedByTab[this.activeTab] = Math.max(0, cur - 1);
            this.onChange();
          } else if (mouse.kind === 'wheel_down') {
            this.selectedByTab[this.activeTab] = Math.min(rows.length - 1, cur + 1);
            this.onChange();
          }
        }
      }
      return;
    }

    if (matchesKey(data, 'escape') || data === 'q') {
      if (isKeyRepeat(data)) return;
      this.dispose();
      this.onAction({ type: 'close' });
      return;
    }

    // Direct numeric tab jumps derived from SETTINGS_TABS
    const directTab = SETTINGS_TABS.find((tb) => tb.key === data);
    if (directTab) return this.switchTab(directTab.id);

    // Tab / Shift+Tab and Left / Right (h / l) tab switching
    if (matchesKey(data, 'shift+tab') || matchesKey(data, 'left') || data === 'h') {
      const idx = SETTINGS_TABS.findIndex((tb) => tb.id === this.activeTab);
      return this.switchTab(SETTINGS_TABS[(idx - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length]!.id);
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'right') || data === 'l') {
      const idx = SETTINGS_TABS.findIndex((tb) => tb.id === this.activeTab);
      return this.switchTab(SETTINGS_TABS[(idx + 1) % SETTINGS_TABS.length]!.id);
    }

    // Scrollable text tabs (Overview & About) scrolling & refresh
    if (isTextTab(this.activeTab)) {
      const tab = this.activeTab;
      if (matchesKey(data, 'down') || data === 'j') {
        this.scrollTextTab(tab, 1);
        return;
      }
      if (matchesKey(data, 'up') || data === 'k') {
        this.scrollTextTab(tab, -1);
        return;
      }
      if (matchesKey(data, 'pageDown')) {
        this.scrollTextTab(tab, Math.max(1, this.lastTextViewportHeight[tab] - 2));
        return;
      }
      if (matchesKey(data, 'pageUp')) {
        this.scrollTextTab(tab, -Math.max(1, this.lastTextViewportHeight[tab] - 2));
        return;
      }
      if (data === 'g') {
        this.scrollTextTab(tab, -Math.max(1, this.lastTextLineCount[tab]));
        return;
      }
      if (data === 'G') {
        this.scrollTextTab(tab, Math.max(1, this.lastTextLineCount[tab]));
        return;
      }
      if (data === 'r' || data === 'R') {
        this.onAction({ type: tab === 'about' ? 'refresh_about' : 'refresh_overview' });
        return;
      }
      return;
    }

    // List tabs navigation & activation
    const rows = this.buildRowsForTab(this.activeTab);
    if (rows.length === 0) return;

    if (matchesKey(data, 'down') || data === 'j') {
      this.selectedByTab[this.activeTab] = (this.selectedByTab[this.activeTab] + 1) % rows.length;
      this.onChange();
      return;
    }
    if (matchesKey(data, 'up') || data === 'k') {
      this.selectedByTab[this.activeTab] =
        (this.selectedByTab[this.activeTab] - 1 + rows.length) % rows.length;
      this.onChange();
      return;
    }
    if (data === 'g') {
      this.selectedByTab[this.activeTab] = 0;
      this.onChange();
      return;
    }
    if (data === 'G') {
      this.selectedByTab[this.activeTab] = rows.length - 1;
      this.onChange();
      return;
    }
    if (matchesKey(data, 'enter') || data === ' ') {
      if (isKeyRepeat(data)) return;
      const focused = rows[this.selectedByTab[this.activeTab]];
      if (focused) {
        this.onAction({
          type: 'activate_item',
          itemId: focused.id,
          tab: this.activeTab,
        });
      }
    }
  }

  private renderTabBar(innerWidth: number): string {
    const fullTabs = SETTINGS_TABS.map((tb) => {
      const label = `${tb.key} ${t(tb.labelKey)}`;
      return tb.id === this.activeTab
        ? palette.activePill(` ${label} `)
        : palette.subtle(` ${label} `);
    }).join(' ');
    if (visibleWidth(fullTabs) <= innerWidth) {
      return fitWidth(fullTabs, innerWidth);
    }
    const compactTabs = SETTINGS_TABS.map((tb) => {
      const label = `${tb.key}:${t(tb.labelKey)}`;
      return tb.id === this.activeTab
        ? palette.activePill(label)
        : palette.subtle(label);
    }).join(' ');
    if (visibleWidth(compactTabs) <= innerWidth) {
      return fitWidth(compactTabs, innerWidth);
    }
    const microTabs = SETTINGS_TABS.map((tb) =>
      tb.id === this.activeTab
        ? palette.activePill(`${tb.key}:${t(tb.labelKey)}`)
        : palette.subtle(tb.key),
    ).join(' ');
    return fitWidth(microTabs, innerWidth);
  }

  render(width: number): string[] {
    const safeWidth = Math.max(4, Math.floor(width));
    const padX = safeWidth >= 32 ? 1 : 0;
    const innerWidth = Math.max(0, safeWidth - 2 - padX * 2);

    // Fixed total height (including top & bottom borders from renderPanel), respecting short terminals down to floor 6
    const maxTotalHeight = this.maxHeightProvider
      ? Math.max(6, Math.floor(this.maxHeightProvider()))
      : 24;
    const targetInnerHeight = Math.max(4, maxTotalHeight - 2);
    const showHeaderDivider = targetInnerHeight >= 5;
    const headerHeight = showHeaderDivider ? 2 : 1;
    const showInspectorDivider = targetInnerHeight >= 6;
    const inspectorContentLines =
      targetInnerHeight >= 14
        ? 3
        : targetInnerHeight >= 10
          ? 2
          : targetInnerHeight >= 5
            ? 1
            : 0;
    const inspectorHeight =
      inspectorContentLines > 0
        ? (showInspectorDivider ? 1 : 0) + inspectorContentLines
        : 0;
    const bodyHeight = Math.max(1, targetInnerHeight - headerHeight - inspectorHeight);

    const tabBarLine = this.renderTabBar(innerWidth);
    const dividerLine = palette.border('─'.repeat(innerWidth));

    const bodyLines: string[] = [];
    const inspectorLines: string[] = [];
    let rightTitleText = palette.subtle('$setting');

    if (isTextTab(this.activeTab)) {
      const tab = this.activeTab;
      const isAbout = tab === 'about';
      const isLoading = isAbout ? this.data.aboutLoading : this.data.overviewLoading;
      this.lastTextWidth[tab] = innerWidth;
      this.lastTextViewportHeight[tab] = bodyHeight;
      const lines = this.textVisualLines(tab, innerWidth);
      this.clampTextScroll(tab, lines.length);

      if (isLoading && lines.length === 0) {
        bodyLines.push(
          fitWidth(
            `  ${palette.muted(t(isAbout ? 'tui.settings.loadingAbout' : 'tui.settings.loadingOverview'))}`,
            innerWidth,
          ),
        );
      } else if (lines.length === 0) {
        bodyLines.push(
          fitWidth(
            `  ${palette.subtle(t(isAbout ? 'tui.settings.emptyAbout' : 'tui.settings.emptyOverview'))}`,
            innerWidth,
          ),
        );
      } else {
        const start = this.textScrollOffset[tab];
        const slice = lines.slice(start, start + bodyHeight);
        for (const styledLine of slice) {
          bodyLines.push(fitWidth(styledLine, innerWidth));
        }
        const rangeLabel = t(isAbout ? 'tui.settings.aboutLines' : 'tui.settings.overviewLines', {
          start: start + 1,
          end: Math.min(lines.length, start + slice.length),
          total: lines.length,
        });
        rightTitleText = palette.subtle(rangeLabel);
      }

      // Inspector strip for scrollable text tab
      if (inspectorContentLines >= 1) {
        const hintKey = isAbout
          ? 'tui.settings.inspectorAboutHint'
          : 'tui.settings.inspectorOverviewHint';
        const cliCmd = isAbout ? '$setting about' : '$setting show [section]';
        const line1 = joinLeftRight(
          palette.muted(t(hintKey)),
          this.savedFeedback ? palette.ok(this.savedFeedback) : '',
          innerWidth,
        );
        inspectorLines.push(line1);
        if (inspectorContentLines >= 3) {
          inspectorLines.push(
            fitWidth(
              `${palette.subtle(`${t('tui.settings.inspectorCommand')}:`)} ${palette.code(cliCmd)}`,
              innerWidth,
            ),
          );
          inspectorLines.push(fitWidth('', innerWidth));
        } else if (inspectorContentLines === 2) {
          inspectorLines.push(
            fitWidth(
              `${palette.subtle(`${t('tui.settings.inspectorCommand')}:`)} ${palette.code(cliCmd)}`,
              innerWidth,
            ),
          );
        }
      }
    } else {
      const rows = this.buildRowsForTab(this.activeTab);
      const sel = Math.max(0, Math.min(this.selectedByTab[this.activeTab], Math.max(0, rows.length - 1)));
      this.selectedByTab[this.activeTab] = sel;

      // Resolve scroll window for list tab (for very short terminals)
      let start = this.windowStartByTab[this.activeTab];
      if (sel < start) start = sel;
      if (sel >= start + bodyHeight) start = sel - bodyHeight + 1;
      start = Math.max(0, Math.min(start, Math.max(0, rows.length - bodyHeight)));
      this.windowStartByTab[this.activeTab] = start;

      const labelColWidth =
        innerWidth >= 14
          ? Math.min(24, Math.max(6, Math.floor(innerWidth * 0.34)))
          : Math.max(1, Math.floor(innerWidth * 0.4));
      const slice = rows.slice(start, start + bodyHeight);
      slice.forEach((row, i) => {
        const idx = start + i;
        const isSelected = idx === sel;
        const marker = isSelected ? palette.chat('▸') : ' ';
        const cleanLabel = sanitizeInlineText(row.label);
        const clippedLabel =
          visibleWidth(cleanLabel) > labelColWidth
            ? truncateToWidth(cleanLabel, labelColWidth, '…', false)
            : cleanLabel;
        const paddedLabel = clippedLabel + ' '.repeat(Math.max(0, labelColWidth - visibleWidth(clippedLabel)));
        const styledLabel = isSelected ? palette.bold(palette.brightInk(paddedLabel)) : palette.ink(paddedLabel);
        const leftPart = `${marker} ${styledLabel}  ${row.valueDisplay}`;
        const rightPart = row.secondaryDetail ? row.secondaryDetail : '';
        const composed = rightPart
          ? joinLeftRight(leftPart, rightPart, innerWidth)
          : fitWidth(leftPart, innerWidth);
        bodyLines.push(isSelected ? palette.selectedRow(composed) : composed);
      });

      if (this.savedFeedback) {
        rightTitleText = palette.ok(this.savedFeedback);
      } else if (rows.length > bodyHeight) {
        rightTitleText = palette.subtle(`${start + 1}-${Math.min(rows.length, start + slice.length)}/${rows.length}`);
      }

      // Inspector strip for focused row
      const focused = rows[sel];
      if (focused && inspectorContentLines >= 1) {
        const titleAndDesc = `${palette.bold(palette.brightInk(focused.label))} ${palette.subtle('—')} ${palette.muted(focused.description)}`;
        const cliLine = `${palette.subtle(`${t('tui.settings.inspectorCommand')}:`)} ${palette.code(focused.cliHint)}`;
        if (inspectorContentLines === 1) {
          inspectorLines.push(
            joinLeftRight(titleAndDesc, this.savedFeedback ? palette.ok(this.savedFeedback) : '', innerWidth),
          );
        } else {
          inspectorLines.push(fitWidth(titleAndDesc, innerWidth));
          if (inspectorContentLines >= 3) {
            inspectorLines.push(
              fitWidth(
                `${palette.subtle(`${t('tui.settings.inspectorOptions')}:`)} ${palette.ink(focused.optionsHint)}`,
                innerWidth,
              ),
            );
          }
          inspectorLines.push(
            joinLeftRight(cliLine, this.savedFeedback ? palette.ok(this.savedFeedback) : '', innerWidth),
          );
        }
      }
    }

    // Enforce exact fixed body height (never jump when switching tabs or editing!)
    while (bodyLines.length < bodyHeight) {
      bodyLines.push(fitWidth('', innerWidth));
    }
    const fixedBodyLines = bodyLines.slice(0, bodyHeight);

    const panelLines: string[] = [tabBarLine];
    if (showHeaderDivider) {
      panelLines.push(dividerLine);
    }
    panelLines.push(...fixedBodyLines);

    if (inspectorContentLines > 0) {
      while (inspectorLines.length < inspectorContentLines) {
        inspectorLines.push(fitWidth('', innerWidth));
      }
      const fixedInspectorLines = inspectorLines.slice(0, inspectorContentLines);
      if (showInspectorDivider) {
        panelLines.push(dividerLine);
      }
      panelLines.push(...fixedInspectorLines);
    }

    const footerRaw = isTextTab(this.activeTab)
      ? safeWidth >= 66
        ? t('tui.settings.footer.overview')
        : t('tui.settings.footer.overviewCompact')
      : safeWidth >= 66
        ? t('tui.settings.footer.list')
        : t('tui.settings.footer.listCompact');

    return renderPanel({
      width: safeWidth,
      lines: panelLines,
      leftTitle: `${palette.bold(palette.chat(`⚙ ${t('tui.settings.title')}`))} ${palette.subtle(`[${this.data.domainSlug}]`)}`,
      rightTitle: rightTitleText,
      leftFooter: palette.subtle(footerRaw),
      borderFn: palette.chat,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}
