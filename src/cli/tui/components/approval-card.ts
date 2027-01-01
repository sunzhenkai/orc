import { matchesKey, wrapTextWithAnsi, type Component } from '@mariozechner/pi-tui';
import type { PermissionRequest } from 'harnix';
import {
  extractSafeRemotePublishScopes,
  type RemotePublishScopeExtraction,
} from '../../../domain/permission-policy.js';
import {
  assessDangerousAction,
  parseDangerousCategoryFromKind,
  type DangerousActionAssessment,
  type DangerousActionCategory,
} from '../../../domain/types.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { hasMessageKey, t, type MessageKey } from '../../../i18n/index.js';
import {
  fitWidth,
  palette,
  renderPanel,
  sanitizeInlineText,
  sanitizeTerminalLine,
} from '../theme.js';

export type ApprovalOutcome = 'allow_once' | 'allow_kind' | 'allow_scope' | 'deny';

export interface ApprovalCardOptions {
  readonly maxHeight?: number | (() => number);
  readonly onChange?: () => void;
  readonly sourceLabel?: string;
  readonly queueStatus?: string | (() => string | undefined);
  readonly cwd?: string;
}

const DEFAULT_MAX_HEIGHT = 20;
const MAX_RAW_INPUT_CHARS = 16_000;
const MAX_WRAPPED_PREVIEW_LINES = 400;

interface ApprovalOptionSpec {
  readonly key: string;
  readonly outcome: ApprovalOutcome;
  readonly labelKey: MessageKey;
  readonly descKey: MessageKey;
}

const NORMAL_OPTIONS: readonly ApprovalOptionSpec[] = [
  { key: 'Y', outcome: 'allow_once', labelKey: 'tui.approval.optAllowOnce', descKey: 'tui.approval.optAllowOnceDesc' },
  { key: 'A', outcome: 'allow_kind', labelKey: 'tui.approval.optAllowKind', descKey: 'tui.approval.optAllowKindDesc' },
  { key: 'N', outcome: 'deny', labelKey: 'tui.approval.optDeny', descKey: 'tui.approval.optDenyDesc' },
];

const DANGER_OPTIONS: readonly ApprovalOptionSpec[] = [
  { key: 'Y', outcome: 'allow_once', labelKey: 'tui.approval.optAllowOnce', descKey: 'tui.approval.optAllowOnceDesc' },
  { key: 'N', outcome: 'deny', labelKey: 'tui.approval.optDeny', descKey: 'tui.approval.optDenyDesc' },
];

const DANGER_SCOPED_OPTIONS: readonly ApprovalOptionSpec[] = [
  { key: 'Y', outcome: 'allow_once', labelKey: 'tui.approval.optAllowOnce', descKey: 'tui.approval.optAllowOnceDesc' },
  { key: 'S', outcome: 'allow_scope', labelKey: 'tui.approval.optAllowScope', descKey: 'tui.approval.optAllowScopeDesc' },
  { key: 'N', outcome: 'deny', labelKey: 'tui.approval.optDeny', descKey: 'tui.approval.optDenyDesc' },
];

/**
 * Interactive inline-overlay security approval card replacing raw `[y/a/n]` prompts.
 * Strictly budgets input preview lines against the active overlay maxHeight so the
 * header, risk banner (for dangerous actions), action options, and frame borders are
 * never pushed off-screen.
 */
export class ApprovalCardComponent implements Component, HeightAwareOverlay {
  private selectedIndex = 0;
  private scrollOffset = 0;
  private lastPreviewViewport = 8;
  private maxHeightProvider: (() => number) | undefined;
  private readonly dangerAssessment: DangerousActionAssessment | undefined;
  private readonly dangerCategory: DangerousActionCategory | undefined;
  private readonly remotePublishScope: RemotePublishScopeExtraction | undefined;
  private readonly isDangerous: boolean;
  private readonly activeOptions: readonly ApprovalOptionSpec[];

  constructor(
    private readonly request: PermissionRequest,
    private readonly inferredKind: string,
    private readonly onDecision: (outcome: ApprovalOutcome) => void,
    private readonly options?: ApprovalCardOptions,
  ) {
    this.dangerAssessment = assessDangerousAction(
      request,
      options?.cwd ? { cwd: options.cwd } : undefined,
    );
    this.dangerCategory =
      this.dangerAssessment?.category ?? parseDangerousCategoryFromKind(inferredKind);
    this.isDangerous = this.dangerCategory !== undefined;
    this.remotePublishScope =
      this.dangerCategory === 'remote_publish'
        ? extractSafeRemotePublishScopes(request, options?.cwd)
        : undefined;
    this.activeOptions = this.isDangerous
      ? this.remotePublishScope
        ? DANGER_SCOPED_OPTIONS
        : DANGER_OPTIONS
      : NORMAL_OPTIONS;

    if (typeof options?.maxHeight === 'function') {
      this.maxHeightProvider = options.maxHeight;
    } else if (typeof options?.maxHeight === 'number') {
      const fixed = options.maxHeight;
      this.maxHeightProvider = () => fixed;
    }
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  private resolveMaxHeight(): number {
    const raw = this.maxHeightProvider ? this.maxHeightProvider() : DEFAULT_MAX_HEIGHT;
    const minMandatory = 2 + 1 + (this.isDangerous ? 1 : 0) + this.activeOptions.length;
    return Math.max(minMandatory, Math.floor(raw));
  }

  invalidate(): void {
    // Recomputed per render
  }

  handleInput(data: string): void {
    const optionCount = this.activeOptions.length;
    if (matchesKey(data, 'up') || matchesKey(data, 'left') || data === 'k') {
      this.selectedIndex = (this.selectedIndex - 1 + optionCount) % optionCount;
      this.options?.onChange?.();
      return;
    }
    if (matchesKey(data, 'down') || matchesKey(data, 'right') || data === 'j') {
      this.selectedIndex = (this.selectedIndex + 1) % optionCount;
      this.options?.onChange?.();
      return;
    }
    if (matchesKey(data, 'pageDown') || matchesKey(data, 'ctrl+d') || data === ']') {
      this.scrollOffset += Math.max(1, this.lastPreviewViewport - 1);
      this.options?.onChange?.();
      return;
    }
    if (matchesKey(data, 'pageUp') || matchesKey(data, 'ctrl+u') || data === '[') {
      this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(1, this.lastPreviewViewport - 1));
      this.options?.onChange?.();
      return;
    }
    if (matchesKey(data, 'enter')) {
      this.onDecision(this.activeOptions[this.selectedIndex]!.outcome);
      return;
    }
    if (matchesKey(data, 'escape')) {
      this.onDecision('deny');
      return;
    }
    const lower = data.toLowerCase();
    if (lower === 'y') {
      this.onDecision('allow_once');
    } else if (lower === 'a' && !this.isDangerous) {
      this.onDecision('allow_kind');
    } else if (lower === 's' && this.remotePublishScope) {
      this.onDecision('allow_scope');
    } else if (lower === 'n') {
      this.onDecision('deny');
    }
  }

  private buildDangerBannerText(): string {
    const cat = this.dangerCategory!;
    const catKey = `danger.cat.${cat}`;
    const catLabel = hasMessageKey(catKey) ? t(catKey) : cat;
    if (this.dangerAssessment) {
      const reasonLabel = hasMessageKey(this.dangerAssessment.reasonKey)
        ? t(this.dangerAssessment.reasonKey)
        : this.dangerAssessment.reasonKey;
      return t('tui.approval.dangerBanner', {
        category: catLabel,
        reason: reasonLabel,
        matched: sanitizeInlineText(this.dangerAssessment.matched),
      });
    }
    return t('tui.approval.dangerBannerFallback', { category: catLabel });
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const padX = safeWidth >= 20 ? 1 : 0;
    const innerWidth = Math.max(4, safeWidth - 2 - padX * 2);
    const maxHeight = this.resolveMaxHeight();
    const body: string[] = [];

    const safeToolName = sanitizeInlineText(this.request.toolName);
    const safeKind = sanitizeInlineText(this.inferredKind);
    const safeTitle = this.request.title ? sanitizeInlineText(this.request.title) : '';

    body.push(
      fitWidth(
        `${palette.subtle(t('tui.approval.tool'))}${palette.bold(palette.ink(safeToolName))}  ${palette.subtle(t('tui.approval.kind'))}${
          this.isDangerous ? palette.err(safeKind) : palette.warn(safeKind)
        }${safeTitle ? `  ${palette.muted(safeTitle)}` : ''}`,
        innerWidth,
      ),
    );

    if (this.isDangerous) {
      body.push(fitWidth(palette.bold(palette.err(this.buildDangerBannerText())), innerWidth));
    }

    const wrappedPreview: string[] = [];
    let rawTruncated = false;
    if (this.request.input !== undefined) {
      let formatted =
        typeof this.request.input === 'string'
          ? this.request.input
          : JSON.stringify(this.request.input, null, 2);
      if (formatted.length > MAX_RAW_INPUT_CHARS) {
        formatted = formatted.slice(0, MAX_RAW_INPUT_CHARS);
        rawTruncated = true;
      }
      const wrapWidth = Math.max(8, innerWidth - 2);
      for (const rawLine of formatted.split(/\r?\n/u)) {
        const cleanLine = sanitizeTerminalLine(rawLine);
        for (const wrapped of wrapTextWithAnsi(palette.code(cleanLine), wrapWidth)) {
          wrappedPreview.push(`  ${wrapped}`);
          if (wrappedPreview.length >= MAX_WRAPPED_PREVIEW_LINES) {
            rawTruncated = true;
            break;
          }
        }
        if (wrappedPreview.length >= MAX_WRAPPED_PREVIEW_LINES) break;
      }
    }

    // Reserve mandatory rows: top border (1) + header (1) + danger banner (0|1) + options (2|3) + bottom border (1)
    const mandatoryRows = 2 + 1 + (this.isDangerous ? 1 : 0) + this.activeOptions.length;
    const remaining = Math.max(0, maxHeight - mandatoryRows);
    let isScrollable = false;

    if (wrappedPreview.length > 0 && remaining >= 1) {
      if (remaining >= 4) {
        const previewArea = remaining - 2; // blank above preview + blank before options
        body.push('');
        if (wrappedPreview.length <= previewArea && !rawTruncated) {
          this.scrollOffset = 0;
          this.lastPreviewViewport = previewArea;
          body.push(...wrappedPreview);
          for (let pad = wrappedPreview.length; pad < previewArea; pad += 1) {
            body.push('');
          }
        } else {
          const viewport = Math.max(1, previewArea - 1);
          this.lastPreviewViewport = viewport;
          const maxScroll = Math.max(0, wrappedPreview.length - viewport);
          if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
          const slice = wrappedPreview.slice(this.scrollOffset, this.scrollOffset + viewport);
          body.push(...slice);
          for (let pad = slice.length; pad < viewport; pad += 1) {
            body.push('');
          }
          isScrollable = maxScroll > 0;
          const totalTag = `${wrappedPreview.length}${rawTruncated ? '+' : ''}`;
          const rangeStart = this.scrollOffset + 1;
          const rangeEnd = this.scrollOffset + slice.length;
          const scrollHint = isScrollable ? t('tui.approval.scrollHint') : '';
          body.push(
            palette.subtle(
              t('tui.approval.linesRange', { start: rangeStart, end: rangeEnd, total: totalTag, scrollHint }),
            ),
          );
        }
        body.push('');
      } else if (remaining === 3) {
        if (wrappedPreview.length <= 2 && !rawTruncated) {
          this.scrollOffset = 0;
          this.lastPreviewViewport = 2;
          body.push(...wrappedPreview);
          for (let pad = wrappedPreview.length; pad < 2; pad += 1) {
            body.push('');
          }
        } else {
          this.lastPreviewViewport = 1;
          const maxScroll = Math.max(0, wrappedPreview.length - 1);
          if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
          body.push(wrappedPreview[this.scrollOffset]!);
          isScrollable = maxScroll > 0;
          const totalTag = `${wrappedPreview.length}${rawTruncated ? '+' : ''}`;
          const scrollHint = isScrollable ? ' · PgUp/PgDn' : '';
          body.push(
            palette.subtle(
              t('tui.approval.linePos', { pos: this.scrollOffset + 1, total: totalTag, scrollHint }),
            ),
          );
        }
        body.push('');
      } else if (remaining === 2) {
        this.lastPreviewViewport = 1;
        const maxScroll = Math.max(0, wrappedPreview.length - 1);
        if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
        body.push(wrappedPreview[this.scrollOffset]!);
        isScrollable = maxScroll > 0;
        body.push('');
      } else {
        this.lastPreviewViewport = 1;
        body.push(wrappedPreview[0]!);
      }
    } else if (remaining >= 1) {
      this.scrollOffset = 0;
      for (let pad = 0; pad < remaining; pad += 1) {
        body.push('');
      }
    }

    for (let i = 0; i < this.activeOptions.length; i += 1) {
      const opt = this.activeOptions[i]!;
      const active = i === this.selectedIndex;
      const badge = active
        ? this.isDangerous
          ? palette.dangerPill(` ${opt.key} `)
          : palette.amberPill(` ${opt.key} `)
        : palette.surfacePill(` ${opt.key} `);
      const labelText = t(opt.labelKey);
      const descText =
        opt.outcome === 'allow_scope' && this.remotePublishScope
          ? t(opt.descKey, { scope: sanitizeInlineText(this.remotePublishScope.displayScope) })
          : t(opt.descKey);
      const label = active ? palette.bold(palette.ink(labelText)) : palette.muted(labelText);
      const cursor = active ? (this.isDangerous ? palette.err('▸ ') : palette.task('▸ ')) : '  ';
      body.push(fitWidth(`${cursor}${badge} ${label}  ${palette.subtle(descText)}`, innerWidth));
    }

    const safeSource = this.options?.sourceLabel
      ? sanitizeInlineText(this.options.sourceLabel)
      : '';
    const rawQueue =
      typeof this.options?.queueStatus === 'function'
        ? this.options.queueStatus()
        : this.options?.queueStatus;
    const safeQueue = rawQueue ? sanitizeInlineText(rawQueue) : '';
    const leftTitle = this.isDangerous
      ? safeSource
        ? `${palette.bold(palette.err(t('tui.approval.dangerTitleSource')))} ${palette.err(safeSource)}`
        : palette.bold(palette.err(t('tui.approval.dangerTitleDefault')))
      : safeSource
        ? `${palette.bold(palette.warn(t('tui.approval.titleSource')))} ${palette.task(safeSource)}`
        : palette.bold(palette.warn(t('tui.approval.titleDefault')));
    const keyHint = this.isDangerous
      ? this.remotePublishScope
        ? 'Y / S / N'
        : 'Y / N'
      : 'Y / A / N';
    const compactKeyHint = this.isDangerous
      ? this.remotePublishScope
        ? '· Y/S/N'
        : '· Y/N'
      : '· Y/A/N';
    const rightTitle = safeQueue
      ? `${this.isDangerous ? palette.err(safeQueue) : palette.warn(safeQueue)} ${palette.subtle(compactKeyHint)}`
      : palette.subtle(`${keyHint} · ↑↓ Enter`);

    return renderPanel({
      width: safeWidth,
      lines: body,
      leftTitle,
      rightTitle,
      ...(isScrollable ? { leftFooter: palette.subtle(t('tui.approval.footerScroll')) } : {}),
      borderFn: this.isDangerous ? palette.err : palette.task,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}
