import {
  Editor,
  getKeybindings,
  visibleWidth,
  type AutocompleteItem,
  type AutocompleteProvider,
  type Component,
  type Focusable,
  type TUI,
} from '@mariozechner/pi-tui';
import { SKILL_INVOKE_PREFIX } from '../../../adapters/workspace/workspace-inspector.js';
import { normalizeAutoRoutedSlashCommand } from '../../../domain/orc-command.js';
import { ROLE_MENTION_NAMES } from '../../../domain/role-mentions.js';
import {
  formatTokenUsageCompact,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type SessionHandoffOutcome,
  type TokenUsageStats,
} from '../../../domain/types.js';
import {
  BUILT_IN_COMMAND_NAME_SET,
  COMMAND_INVOKE_PREFIX,
  QUICK_PROMPT_PREFIX,
  extractAtFileTriggerContext,
  extractCommandArgumentContext,
  extractCommandTriggerContext,
  extractQuickPromptTriggerContext,
  extractSkillTriggerContext,
  isCommandAutocompleteItem,
  isQuickPromptAutocompleteItem,
  isRoleAutocompleteItem,
  isSkillAutocompleteItem,
  shouldAutoSubmitAutocompleteItem,
} from '../commands.js';
import { getSpinnerFrame, TASK_SPINNER_FRAMES } from '../task-status-icons.js';
import { t } from '../../../i18n/index.js';
import {
  buildEditorTheme,
  buildEmbeddedBorderLine,
  fitWidth,
  formatDurationMs,
  formatTokenCount,
  getTrackStyle,
  palette,
  type TrackMode,
} from '../theme.js';
import { fitPrioritySegments, type StatusSegment } from './status-line.js';

export const EDITOR_BORDER_SENTINEL = '\u0000ORC_BORDER\u0000';
const BORDER_SENTINEL = EDITOR_BORDER_SENTINEL;
// eslint-disable-next-line no-control-regex
const ESCAPE_OR_CURSOR_REGEX = /\x1b_[^\x07]*\x07|\x1b\[7m([\s\S]*?)\x1b\[0m|\x1b\[[0-9;?]*[A-Za-z]/gu;
const COMMAND_TOKEN_MATCH_REGEX = /^(\s*)(\$[^\s$/()（）]+)(?=$|\s)/u;
const QUICK_PROMPT_TOKEN_MATCH_REGEX = /^(\s*)(%[A-Za-z][A-Za-z0-9_-]{0,47})(?=$|\s)/u;
const SLASH_COMMAND_TOKEN_MATCH_REGEX = /^(\s*)(\/[^\s/()（）]+)(?=$|\s)/u;
const SKILL_TOKEN_MATCH_REGEX = /(?:^|[\s(（])(\/[A-Za-z0-9][A-Za-z0-9_.:-]*)(?!\/)/gu;
const ROLE_TOKEN_MATCH_REGEX = /(?:^|[\s(（])(@[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)?)/gu;

interface CommandNameAwareProvider {
  getCommandNames?: () => ReadonlySet<string>;
  getQuickPromptNames?: () => ReadonlySet<string>;
}

export interface TokenHighlightOptions {
  readonly commandNames?: ReadonlySet<string>;
  readonly quickPromptNames?: ReadonlySet<string>;
  readonly allowCommandAtLineStart?: boolean;
}

export function resolveProviderCommandNames(
  provider?: AutocompleteProvider,
  explicitCommandNames?: ReadonlySet<string>,
): ReadonlySet<string> {
  if (explicitCommandNames) return explicitCommandNames;
  const fromProvider = (provider as CommandNameAwareProvider | undefined)?.getCommandNames?.();
  return fromProvider ?? BUILT_IN_COMMAND_NAME_SET;
}

export function resolveProviderQuickPromptNames(
  provider?: AutocompleteProvider,
  explicitQuickPromptNames?: ReadonlySet<string>,
): ReadonlySet<string> {
  if (explicitQuickPromptNames) return explicitQuickPromptNames;
  return (provider as CommandNameAwareProvider | undefined)?.getQuickPromptNames?.() ?? new Set<string>();
}

interface PiEditorInternalAccess {
  autocompleteState?: 'regular' | 'force' | null;
  autocompleteList?: { getSelectedItem?: () => AutocompleteItem | null };
  tryTriggerAutocomplete?: (explicitTab?: boolean) => void;
  cancelAutocomplete?: () => void;
  isOnFirstVisualLine?: () => boolean;
  state?: { lines: string[]; cursorLine: number; cursorCol: number };
  setCursorCol?: (col: number) => void;
}

interface ParsedRenderSegment {
  readonly text: string;
  readonly isCursor: boolean;
  readonly leadingEscapes: string;
  readonly start: number;
  readonly end: number;
}

interface HighlightRange {
  readonly start: number;
  readonly end: number;
  readonly kind: 'command' | 'quick-prompt' | 'skill' | 'role';
}

function findTokenHighlightRanges(
  plain: string,
  knownSkillNames: ReadonlySet<string>,
  options?: TokenHighlightOptions,
): HighlightRange[] {
  const ranges: HighlightRange[] = [];

  let autoRoutedCommandRange: HighlightRange | undefined;
  let matchedLineStartCommand = false;
  const allowCommand = options?.allowCommandAtLineStart ?? true;
  const knownCommandNames = options?.commandNames ?? BUILT_IN_COMMAND_NAME_SET;
  const knownQuickPromptNames = options?.quickPromptNames;
  if (allowCommand && knownCommandNames.size > 0 && plain.includes(COMMAND_INVOKE_PREFIX)) {
    const match = COMMAND_TOKEN_MATCH_REGEX.exec(plain);
    const leading = match?.[1] ?? '';
    const rawToken = match?.[2];
    if (rawToken) {
      const cmdName = rawToken.slice(COMMAND_INVOKE_PREFIX.length).toLowerCase();
      if (cmdName && knownCommandNames.has(cmdName)) {
        ranges.push({
          start: leading.length,
          end: leading.length + rawToken.length,
          kind: 'command',
        });
        matchedLineStartCommand = true;
      }
    }
  }
  if (
    !matchedLineStartCommand &&
    allowCommand &&
    knownQuickPromptNames &&
    knownQuickPromptNames.size > 0 &&
    plain.includes(QUICK_PROMPT_PREFIX)
  ) {
    const match = QUICK_PROMPT_TOKEN_MATCH_REGEX.exec(plain);
    const leading = match?.[1] ?? '';
    const rawToken = match?.[2];
    if (rawToken) {
      const qpName = rawToken.slice(QUICK_PROMPT_PREFIX.length).toLowerCase();
      if (qpName && knownQuickPromptNames.has(qpName)) {
        ranges.push({
          start: leading.length,
          end: leading.length + rawToken.length,
          kind: 'quick-prompt',
        });
        matchedLineStartCommand = true;
      }
    }
  }
  if (
    !matchedLineStartCommand &&
    allowCommand &&
    knownCommandNames.has('exit') &&
    plain.includes(SKILL_INVOKE_PREFIX)
  ) {
    const rewritten = normalizeAutoRoutedSlashCommand(plain);
    if (rewritten.startsWith(COMMAND_INVOKE_PREFIX)) {
      const cmdName = rewritten
        .slice(COMMAND_INVOKE_PREFIX.length)
        .split(/\s+/u)[0]
        ?.toLowerCase();
      const match = SLASH_COMMAND_TOKEN_MATCH_REGEX.exec(plain);
      const leading = match?.[1] ?? '';
      const rawToken = match?.[2];
      if (cmdName && rawToken && knownCommandNames.has(cmdName)) {
        autoRoutedCommandRange = {
          start: leading.length,
          end: leading.length + rawToken.length,
          kind: 'command',
        };
        ranges.push(autoRoutedCommandRange);
      }
    }
  }

  if (knownSkillNames.size > 0 && plain.includes(SKILL_INVOKE_PREFIX)) {
    SKILL_TOKEN_MATCH_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SKILL_TOKEN_MATCH_REGEX.exec(plain)) !== null) {
      const rawToken = match[1];
      if (!rawToken) continue;
      const trimmed = rawToken.replace(/[),.:;!?]+$/u, '');
      const skillName = trimmed.slice(1);
      if (!skillName || !knownSkillNames.has(skillName)) continue;
      const tokenStart = match.index + match[0].indexOf(rawToken);
      const tokenEnd = tokenStart + trimmed.length;
      if (
        autoRoutedCommandRange &&
        tokenStart < autoRoutedCommandRange.end &&
        tokenEnd > autoRoutedCommandRange.start
      ) {
        continue;
      }
      ranges.push({ start: tokenStart, end: tokenEnd, kind: 'skill' });
    }
  }

  if (plain.includes('@')) {
    ROLE_TOKEN_MATCH_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ROLE_TOKEN_MATCH_REGEX.exec(plain)) !== null) {
      const rawToken = match[1];
      if (!rawToken) continue;
      const trimmed = rawToken.replace(/[)）,.，。:;!?！？]+$/u, '');
      const body = trimmed.slice(1).toLowerCase();
      const [head, preset] = body.split(':');
      if (!head || !ROLE_MENTION_NAMES.has(head)) continue;
      if (preset && head !== 'council') continue;
      const tokenStart = match.index + match[0].indexOf(rawToken);
      ranges.push({ start: tokenStart, end: tokenStart + trimmed.length, kind: 'role' });
    }
  }

  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

function styleTokenKind(kind: 'command' | 'quick-prompt' | 'skill' | 'role', text: string): string {
  if (kind === 'command') return palette.commandToken(text);
  if (kind === 'quick-prompt') return palette.quickPromptToken(text);
  if (kind === 'skill') return palette.skillToken(text);
  return palette.roleToken(text);
}

/**
 * Highlights known `$command`, `/skill-name`, and `@role` tokens inside a plain (un-styled) text line.
 */
export function highlightSkillTokensInPlainText(
  text: string,
  knownSkillNames: ReadonlySet<string>,
  baseColor: (s: string) => string = (s) => s,
  options?: TokenHighlightOptions,
): string {
  const ranges = findTokenHighlightRanges(text, knownSkillNames, options);
  if (ranges.length === 0) return baseColor(text);

  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) continue;
    if (r.start > cursor) {
      out += baseColor(text.slice(cursor, r.start));
    }
    out += styleTokenKind(r.kind, text.slice(r.start, r.end));
    cursor = r.end;
  }
  if (cursor < text.length) {
    out += baseColor(text.slice(cursor));
  }
  return out;
}

/**
 * Highlights known `$command`, `/skill-name`, and `@role` tokens in a rendered pi-tui Editor line while preserving
 * hardware cursor markers (APC `\x1b_pi:c\x07`), reverse-video cursor cells (`\x1b[7m...\x1b[0m`),
 * and exact visible column widths across ASCII and CJK text.
 */
export function highlightSkillTokensInEditorLine(
  renderedLine: string,
  knownSkillNames: ReadonlySet<string>,
  options?: TokenHighlightOptions,
): string {
  const allowCommand = options?.allowCommandAtLineStart ?? true;
  const knownCommandNames = options?.commandNames ?? BUILT_IN_COMMAND_NAME_SET;
  const knownQuickPromptNames = options?.quickPromptNames;
  const hasCommand =
    allowCommand &&
    knownCommandNames.size > 0 &&
    (renderedLine.includes(COMMAND_INVOKE_PREFIX) ||
      (knownCommandNames.has('exit') && renderedLine.includes(SKILL_INVOKE_PREFIX)));
  const hasQuickPrompt =
    allowCommand &&
    Boolean(knownQuickPromptNames && knownQuickPromptNames.size > 0) &&
    renderedLine.includes(QUICK_PROMPT_PREFIX);
  const hasSkill = knownSkillNames.size > 0 && renderedLine.includes(SKILL_INVOKE_PREFIX);
  const hasRole = renderedLine.includes('@');
  if (!hasCommand && !hasQuickPrompt && !hasSkill && !hasRole) {
    return renderedLine;
  }

  const segments: ParsedRenderSegment[] = [];
  let plain = '';
  let pendingEscapes = '';
  let lastIndex = 0;

  ESCAPE_OR_CURSOR_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ESCAPE_OR_CURSOR_REGEX.exec(renderedLine)) !== null) {
    if (match.index > lastIndex) {
      const chunk = renderedLine.slice(lastIndex, match.index);
      const start = plain.length;
      plain += chunk;
      segments.push({
        text: chunk,
        isCursor: false,
        leadingEscapes: pendingEscapes,
        start,
        end: plain.length,
      });
      pendingEscapes = '';
    }

    const full = match[0];
    const cursorContent = match[1];
    if (cursorContent !== undefined) {
      const start = plain.length;
      plain += cursorContent;
      segments.push({
        text: cursorContent,
        isCursor: true,
        leadingEscapes: pendingEscapes,
        start,
        end: plain.length,
      });
      pendingEscapes = '';
    } else {
      pendingEscapes += full;
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < renderedLine.length) {
    const chunk = renderedLine.slice(lastIndex);
    const start = plain.length;
    plain += chunk;
    segments.push({
      text: chunk,
      isCursor: false,
      leadingEscapes: pendingEscapes,
      start,
      end: plain.length,
    });
    pendingEscapes = '';
  }

  const ranges = findTokenHighlightRanges(plain, knownSkillNames, options);
  if (ranges.length === 0) {
    return renderedLine;
  }

  let out = '';
  for (const seg of segments) {
    if (seg.isCursor) {
      const matched = ranges.find((r) => seg.start < r.end && seg.end > r.start);
      const cell = matched ? styleTokenKind(matched.kind, seg.text) : seg.text;
      out += `${seg.leadingEscapes}\x1b[7m${cell}\x1b[0m`;
      continue;
    }

    out += seg.leadingEscapes;
    let localPos = seg.start;
    for (const r of ranges) {
      if (r.end <= localPos || r.start >= seg.end) continue;
      const overlapStart = Math.max(localPos, r.start);
      const overlapEnd = Math.min(seg.end, r.end);
      if (overlapStart > localPos) {
        out += seg.text.slice(localPos - seg.start, overlapStart - seg.start);
      }
      out += styleTokenKind(r.kind, seg.text.slice(overlapStart - seg.start, overlapEnd - seg.start));
      localPos = overlapEnd;
    }
    if (localPos < seg.end) {
      out += seg.text.slice(localPos - seg.start);
    }
  }

  return out + pendingEscapes;
}

function isAutocompleteRetriggerKey(data: string): boolean {
  if (!data) return false;
  // Backspace & forward delete
  if (data === '\x7f' || data === '\b' || data === '\x1b[3~') return true;
  // Ignore escape sequences and control characters (e.g. Esc, arrows, Ctrl+*)
  if (data.startsWith('\x1b')) return false;
  const code = data.charCodeAt(0);
  if (code < 0x20) return false;
  return true;
}

export function splitEditorRenderLines(
  rawLines: readonly string[],
  sentinel = EDITOR_BORDER_SENTINEL,
): { readonly bodyLines: string[]; readonly autocompleteLines: string[] } {
  const borderIndices: number[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (rawLines[i]!.includes(sentinel)) {
      borderIndices.push(i);
    }
  }
  const topBorderIdx = borderIndices[0] ?? 0;
  const bottomBorderIdx = borderIndices[1] ?? Math.max(topBorderIdx + 1, rawLines.length - 1);
  return {
    bodyLines: rawLines.slice(topBorderIdx + 1, bottomBorderIdx),
    autocompleteLines: rawLines.slice(bottomBorderIdx + 1),
  };
}

/**
 * Shared Orc `Editor` input handler used by both `ComposerDockComponent` and `TaskInboxOverlayComponent`.
 * Preserves skill/role inline insertion, command/autoSubmit confirmation, sticky force-autocomplete
 * dismissal, chained subcommand completions, and `$`/`/`/`@file` retriggers.
 */
export function handleOrcEditorInput(
  editor: Editor,
  data: string,
  options: {
    readonly skillNames: ReadonlySet<string>;
    readonly autocompleteProvider?: AutocompleteProvider;
  },
): void {
  const internal = editor as unknown as PiEditorInternalAccess;
  const getSelectedItem = (): AutocompleteItem | null => {
    if (!editor.isShowingAutocomplete()) return null;
    return internal.autocompleteList?.getSelectedItem?.() ?? null;
  };
  const triggerAutocomplete = (): void => {
    internal.tryTriggerAutocomplete?.(false);
  };

  const wasShowingAutocomplete = editor.isShowingAutocomplete();
  if (wasShowingAutocomplete && getKeybindings().matches(data, 'tui.select.confirm')) {
    const selected = getSelectedItem();
    if (isSkillAutocompleteItem(selected) || isRoleAutocompleteItem(selected)) {
      editor.handleInput('\t');
      return;
    }
    if (
      isCommandAutocompleteItem(selected) ||
      isQuickPromptAutocompleteItem(selected) ||
      shouldAutoSubmitAutocompleteItem(selected)
    ) {
      editor.handleInput('\t');
      editor.handleInput(data);
      return;
    }
  }

  const appliedTrailingSpaceCompletion =
    wasShowingAutocomplete &&
    (getKeybindings().matches(data, 'tui.input.tab') ||
      getKeybindings().matches(data, 'tui.select.confirm')) &&
    Boolean(getSelectedItem()?.value.endsWith(' '));

  editor.handleInput(data);

  // pi-tui's `requestAutocomplete({ force: true })` returns early without closing an
  // already-open popup when `shouldTriggerFileCompletion` turns false (e.g. typing a space
  // or deleting out of a path/command context after opening via Tab). Dismiss it and clear
  // sticky force mode immediately so later edits never leak into cwd file listings.
  if (wasShowingAutocomplete && editor.isShowingAutocomplete()) {
    if (
      internal.autocompleteState === 'force' &&
      options.autocompleteProvider?.shouldTriggerFileCompletion
    ) {
      const cursor = editor.getCursor();
      const lines = editor.getLines();
      if (!options.autocompleteProvider.shouldTriggerFileCompletion(lines, cursor.line, cursor.col)) {
        internal.cancelAutocomplete?.();
        return;
      }
    }
  }

  // After accepting a subcommand completion that expects another argument (e.g. `$task use `),
  // immediately open the next-stage completion list (e.g. fuzzy task list).
  if (appliedTrailingSpaceCompletion && !editor.isShowingAutocomplete()) {
    const cursor = editor.getCursor();
    const lines = editor.getLines();
    const textBeforeCursor = (lines[cursor.line] ?? '').slice(0, cursor.col);
    if (extractCommandArgumentContext(cursor.line, textBeforeCursor) !== null) {
      triggerAutocomplete();
      return;
    }
  }

  // Enable `$` built-in command completion (name + argument) at line start, `/` skill
  // completion at line start/inline, and `@file` path continuation (e.g. after `/`),
  // since pi-tui's stock Editor only auto-triggers `/`, `@`, and `#`.
  if (!editor.isShowingAutocomplete() && isAutocompleteRetriggerKey(data)) {
    const cursor = editor.getCursor();
    const lines = editor.getLines();
    const textBeforeCursor = (lines[cursor.line] ?? '').slice(0, cursor.col);
    const cmdCtx = extractCommandTriggerContext(cursor.line, textBeforeCursor);
    const qpCtx = extractQuickPromptTriggerContext(cursor.line, textBeforeCursor);
    const cmdArgCtx = extractCommandArgumentContext(cursor.line, textBeforeCursor);
    const skillCtx = extractSkillTriggerContext(textBeforeCursor);
    const isAutoRoutedSlashAtLineStart = Boolean(
      cursor.line === 0 &&
        skillCtx &&
        textBeforeCursor.slice(0, textBeforeCursor.length - skillCtx.prefix.length).trim() === '' &&
        normalizeAutoRoutedSlashCommand(skillCtx.prefix).startsWith(COMMAND_INVOKE_PREFIX),
    );
    const atFilePrefix = extractAtFileTriggerContext(textBeforeCursor);
    if (
      (cmdCtx && cmdCtx.atLineStart) ||
      (qpCtx && qpCtx.atLineStart) ||
      cmdArgCtx !== null ||
      (skillCtx && (options.skillNames.size > 0 || isAutoRoutedSlashAtLineStart)) ||
      atFilePrefix !== null
    ) {
      triggerAutocomplete();
    }
  }
}

export interface ComposerInboxItem {
  readonly sessionCode: string;
  readonly outcome: SessionHandoffOutcome;
  readonly headline: string;
}

export interface ComposerStatus {
  readonly mode: TrackMode;
  readonly hasActiveWorkSession?: boolean;
  readonly mainRunning?: boolean;
  readonly domainSlug: string;
  readonly contextLabel: string;
  readonly activePresetLabel?: string;
  readonly agentLabel: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly permissionMode: PermissionMode;
  readonly outputMode: OutputMode;
  readonly displayCwd: string;
  readonly gitBadge?: string;
  readonly sessionTokens: number;
  readonly contextWindow?: number;
  readonly sessionTokenUsage?: TokenUsageStats;
  readonly lastDurationMs?: number;
  readonly sessionTotalDurationMs?: number;
  readonly contextInjected: boolean;
  readonly expandDetails: boolean;
  readonly busy: boolean;
  readonly busyLabel?: string;
  readonly busyStartedAt?: number;
  readonly busyWaitingApproval?: boolean;
  readonly busySuspectedStuck?: boolean;
  readonly queuedMessages?: readonly string[];
  readonly pendingInboxItems?: readonly ComposerInboxItem[];
  readonly backgroundRunningCount?: number;
  readonly pendingApprovalCount?: number;
  readonly suspectedStuckCount?: number;
  readonly activeTaskBackgroundStartedAt?: number;
  readonly activeTaskBackgroundLabel?: string;
  readonly activeTaskWaitingApproval?: boolean;
  readonly activeTaskWaitingSlot?: boolean;
  readonly activeTaskSuspectedStuck?: boolean;
  readonly activeSessionRunning?: boolean;
}

function formatEffort(effort: ReasoningEffort): string {
  switch (effort) {
    case 'max':
      return palette.thought('think:max');
    case 'xhigh':
      return palette.thought('think:xhigh');
    case 'high':
      return palette.thought('think:high');
    case 'medium':
      return palette.info('think:med');
    case 'low':
      return palette.muted('think:low');
    case 'minimal':
      return palette.muted('think:min');
    default:
      return palette.subtle('think:off');
  }
}

function formatPermission(mode: PermissionMode): string {
  switch (mode) {
    case 'auto':
      return palette.warn('permission:auto');
    case 'readonly':
      return palette.info('permission:readonly');
    default:
      return palette.ok('permission:ask');
  }
}

function formatOutputMode(mode: OutputMode): string {
  return mode === 'minimal' ? palette.warn('out:min') : palette.subtle('out:std');
}

function compactAgentLabel(label: string): string {
  return label.replace(/^(?:acp|native|pi):/u, '');
}

export interface ComposerFrameColors {
  readonly accent: (s: string) => string;
  readonly border: (s: string) => string;
  readonly context: (s: string) => string;
}

/**
 * Resolves composer frame colors so Main sessions stay in their cool track palette
 * (sage violet / chat cyan) while non-Main WorkSessions always use the unmistakable
 * Task Inbox signal amber (`palette.task`, #f59e0b) — and attached subtask workers
 * keep distinct emerald (`palette.subtask`, #34d399) — preventing accidental input
 * into a non-Main session while believing you are in Main.
 */
export function resolveComposerFrameColors(
  status: Pick<ComposerStatus, 'mode' | 'hasActiveWorkSession'>,
): ComposerFrameColors {
  if (status.hasActiveWorkSession) {
    if (status.mode === 'subtask') {
      return {
        accent: palette.subtask,
        border: palette.subtask,
        context: (s) => palette.bold(palette.subtask(s)),
      };
    }
    return {
      accent: palette.task,
      border: palette.task,
      context: (s) => palette.bold(palette.task(s)),
    };
  }
  const track = getTrackStyle(status.mode);
  return {
    accent: track.accent,
    border: track.border,
    context: track.accent,
  };
}

/**
 * Framed Mission Composer Dock: embeds mode/agent/effort/permission into the
 * rounded top border and cwd/git/token/telemetry into the bottom border,
 * wrapping pi-tui's Editor (multiline, bracketed paste, IME cursor, $ cmds, / skills, @ files).
 */
export class ComposerDockComponent implements Component, Focusable {
  readonly editor: Editor;
  private autocompleteProvider?: AutocompleteProvider;
  private status: ComposerStatus;
  private spinnerTick = 0;
  private skillNames = new Set<string>();
  private commandNames?: Set<string>;
  private quickPromptNames?: Set<string>;

  constructor(tui: TUI, initialStatus: ComposerStatus) {
    this.status = initialStatus;
    this.editor = new Editor(
      tui,
      buildEditorTheme((s) => `${BORDER_SENTINEL}${s}`),
      { paddingX: 0, autocompleteMaxVisible: 8 },
    );
  }

  get focused(): boolean {
    return this.editor.focused;
  }

  set focused(value: boolean) {
    this.editor.focused = value;
  }

  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.autocompleteProvider = provider;
    this.editor.setAutocompleteProvider(provider);
  }

  setSkillNames(names: Iterable<string>): void {
    this.skillNames = new Set(names);
  }

  setCommandNames(names: Iterable<string>): void {
    this.commandNames = new Set(Array.from(names, (name) => name.toLowerCase()));
  }

  setQuickPromptNames(names: Iterable<string>): void {
    this.quickPromptNames = new Set(Array.from(names, (name) => name.toLowerCase()));
  }

  setStatus(next: ComposerStatus): void {
    this.status = next;
  }

  updateStatus(patch: Partial<ComposerStatus>): void {
    this.status = { ...this.status, ...patch };
  }

  tickSpinner(): void {
    this.spinnerTick = (this.spinnerTick + 1) % TASK_SPINNER_FRAMES.length;
  }

  invalidate(): void {
    this.editor.invalidate();
  }

  isCursorOnFirstVisualLine(): boolean {
    const internal = this.editor as unknown as PiEditorInternalAccess;
    if (typeof internal.isOnFirstVisualLine === 'function') {
      return internal.isOnFirstVisualLine();
    }
    return this.editor.getCursor().line === 0;
  }

  /**
   * Restores a recalled queued message into the composer editor without losing any in-progress draft.
   * When the editor is empty (or whitespace-only), replaces it directly with cursor at end.
   * When the editor already has a draft, prepends the recalled message above the draft
   * (`${recalled}\n${draft}`) and positions the cursor at the end of the recalled block so the
   * user can edit it immediately (and press ↑ again to recall earlier queued items).
   */
  restoreRecalledQueuedMessage(recalled: string): { readonly mergedWithDraft: boolean } {
    const current = this.editor.getText();
    if (current.trim().length === 0) {
      this.editor.setText(recalled);
      return { mergedWithDraft: false };
    }

    const combined = `${recalled}\n${current}`;
    this.editor.setText(combined);

    const normalizedRecalled = recalled.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');
    const recalledLineCount = normalizedRecalled.split('\n').length;
    const lines = this.editor.getLines();
    const targetLine = Math.max(0, Math.min(recalledLineCount - 1, lines.length - 1));
    const targetCol = lines[targetLine]?.length ?? 0;
    const internal = this.editor as unknown as PiEditorInternalAccess;
    if (internal.state && typeof internal.setCursorCol === 'function') {
      internal.state.cursorLine = targetLine;
      internal.setCursorCol(targetCol);
    }
    return { mergedWithDraft: true };
  }

  handleInput(data: string): void {
    handleOrcEditorInput(this.editor, data, {
      skillNames: this.skillNames,
      ...(this.autocompleteProvider ? { autocompleteProvider: this.autocompleteProvider } : {}),
    });
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const innerWidth = Math.max(6, safeWidth - 4); // '│ ' + body + ' │'
    const contentAvail = Math.max(4, innerWidth - 2); // reserve 2 cols for '› '
    const frameColors = resolveComposerFrameColors(this.status);

    const rawLines = this.editor.render(contentAvail);
    const { bodyLines, autocompleteLines } = splitEditorRenderLines(rawLines, BORDER_SENTINEL);

    // Top embedded header: mode pill + domain/task context | agent + effort + permission
    const leftTop = `${frameColors.accent('◆')} ${palette.bold(palette.ink(this.status.domainSlug))} ${palette.subtle('·')} ${frameColors.context(this.status.contextLabel)}`;
    // Border overhead: '╭─' (2) + ' left ' (+2) + '─' (1) + ' right ' (+2) + '╮' (1) = 8 cols
    const rightTopBudget = Math.max(12, safeWidth - 8 - visibleWidth(leftTop));
    const spinnerFrame = getSpinnerFrame(this.spinnerTick);
    const rightTop = this.status.busy
      ? this.status.busyWaitingApproval
        ? `${palette.bold(palette.stuck('▲'))} ${palette.bold(palette.stuck(this.status.busyLabel ?? t('tui.composer.waitingApproval')))}${
            this.status.busyStartedAt
              ? palette.subtle(` ${formatDurationMs(Date.now() - this.status.busyStartedAt)}`)
              : ''
          }`
        : this.status.busySuspectedStuck
          ? `${palette.bold(palette.stuck(spinnerFrame))} ${palette.bold(palette.stuck(`⚠ ${this.status.busyLabel ?? t('tui.composer.running')} ${t('tui.composer.stuckSuffix')}`))}${
              this.status.busyStartedAt
                ? palette.subtle(` ${formatDurationMs(Date.now() - this.status.busyStartedAt)}`)
                : ''
            } ${palette.subtle(t('tui.composer.escCancel'))}`
          : `${palette.running(spinnerFrame)} ${palette.running(this.status.busyLabel ?? t('tui.composer.running'))}${
              this.status.busyStartedAt
                ? palette.subtle(` ${formatDurationMs(Date.now() - this.status.busyStartedAt)}`)
                : ''
            } ${palette.subtle(t('tui.composer.escCancel'))}`
      : this.status.activeTaskBackgroundStartedAt !== undefined
        ? (() => {
            const escHint = this.status.activeSessionRunning
              ? t('tui.composer.escCancel')
              : t('tui.composer.escPause');
            return this.status.activeTaskWaitingApproval
              ? `${palette.bold(palette.stuck('▲'))} ${palette.bold(palette.stuck(this.status.activeTaskBackgroundLabel ?? t('tui.composer.waitingApproval')))}${palette.subtle(` ${formatDurationMs(Date.now() - this.status.activeTaskBackgroundStartedAt)}`)}${this.status.activeSessionRunning ? '' : ` ${palette.subtle(escHint)}`}`
              : this.status.activeTaskSuspectedStuck
                ? `${palette.bold(palette.stuck(spinnerFrame))} ${palette.bold(palette.stuck(this.status.activeTaskBackgroundLabel ?? `⚠ ${t('tui.composer.stuckSuffix')}`))}${palette.subtle(` ${formatDurationMs(Date.now() - this.status.activeTaskBackgroundStartedAt)}`)} ${palette.subtle(escHint)}`
                : this.status.activeTaskWaitingSlot
                  ? `${palette.info('⋯')} ${palette.info(this.status.activeTaskBackgroundLabel ?? t('tui.composer.queued'))}${palette.subtle(` ${formatDurationMs(Date.now() - this.status.activeTaskBackgroundStartedAt)}`)} ${palette.subtle(escHint)}`
                  : `${palette.running(spinnerFrame)} ${palette.running(this.status.activeTaskBackgroundLabel ?? t('tui.composer.background'))}${palette.subtle(` ${formatDurationMs(Date.now() - this.status.activeTaskBackgroundStartedAt)}`)} ${palette.subtle(escHint)}`;
          })()
        : (() => {
            const sep = ` ${palette.subtle('·')} `;
            const bgCount = this.status.backgroundRunningCount ?? 0;
            const approvalCount = this.status.pendingApprovalCount ?? 0;
            const stuckCount = this.status.suspectedStuckCount ?? 0;
            const compactAgent = compactAgentLabel(this.status.agentLabel);
            const segs: StatusSegment[] = [
              ...(approvalCount > 0
                ? [{ id: 'approval', priority: 0, full: palette.bold(palette.stuck(`▲${approvalCount}`)) }]
                : []),
              ...(stuckCount > 0
                ? [{ id: 'suspected_stuck', priority: 0, full: palette.bold(palette.stuck(`⚠${stuckCount}`)) }]
                : []),
              ...(bgCount > 0
                ? [
                    {
                      id: 'bg',
                      priority: 0,
                      full:
                        stuckCount >= bgCount
                          ? palette.stuck(`bg:${bgCount}`)
                          : palette.running(`bg:${bgCount}`),
                    },
                  ]
                : []),
              ...(this.status.activePresetLabel
                ? [{ id: 'preset', priority: 1, full: palette.task(`★${this.status.activePresetLabel}`) }]
                : []),
              {
                id: 'agent',
                priority: 1,
                full: palette.ink(this.status.agentLabel),
                ...(compactAgent !== this.status.agentLabel ? { compact: palette.ink(compactAgent) } : {}),
              },
              { id: 'effort', priority: 2, full: formatEffort(this.status.reasoningEffort) },
              { id: 'permission', priority: 0, full: formatPermission(this.status.permissionMode) },
              {
                id: 'out',
                priority: this.status.outputMode === 'minimal' ? 1 : 3,
                full: formatOutputMode(this.status.outputMode),
              },
            ];
            return fitPrioritySegments(segs, rightTopBudget, sep).text;
          })();

    const out: string[] = [];

    // Non-intrusive Task Inbox strip above the composer when finished background tasks await disposition
    const inboxItems = this.status.pendingInboxItems ?? [];
    if (inboxItems.length > 0) {
      const hasAlert = inboxItems.some((i) => i.outcome === 'failed' || i.outcome === 'blocked');
      const badge = hasAlert
        ? palette.bold(palette.stuck(t('tui.composer.pendingBadge', { count: inboxItems.length })))
        : palette.bold(palette.task(t('tui.composer.pendingBadge', { count: inboxItems.length })));
      const hint = palette.subtle(t('tui.composer.pendingHint'));
      const hintWidth = visibleWidth(hint);
      const innerAvail = Math.max(12, safeWidth - 2);
      const showHint = innerAvail - hintWidth - 2 >= 24;
      const leftBudget = showHint ? innerAvail - hintWidth - 2 : innerAvail;
      const previews = inboxItems.slice(0, 2).map((item) => {
        const icon =
          item.outcome === 'done'
            ? palette.ok('✓')
            : item.outcome === 'failed'
              ? palette.err('✗')
              : item.outcome === 'blocked'
                ? palette.stuck('!')
                : palette.chat('◎');
        const shortHead = item.headline.replace(/\s+/gu, ' ').trim().slice(0, 22);
        return `${icon} ${palette.bold(palette.ink(item.sessionCode))} ${palette.muted(shortHead)}`;
      });
      const extra =
        inboxItems.length > 2 ? palette.subtle(` +${inboxItems.length - 2}`) : '';
      const leftPart = fitWidth(
        `${badge} ${palette.subtle('·')} ${previews.join(palette.subtle(' · '))}${extra}`,
        leftBudget,
      );
      const barLine = showHint
        ? `  ${leftPart}${' '.repeat(Math.max(1, innerAvail - visibleWidth(leftPart) - hintWidth))}${hint}`
        : `  ${leftPart}`;
      out.push(fitWidth(barLine, safeWidth));
    }

    // Queued follow-up messages sit cleanly above the composer dock
    const activeCommandNames = resolveProviderCommandNames(
      this.autocompleteProvider,
      this.commandNames,
    );
    const activeQuickPromptNames = resolveProviderQuickPromptNames(
      this.autocompleteProvider,
      this.quickPromptNames,
    );
    const queued = this.status.queuedMessages ?? [];
    if (queued.length > 0) {
      const maxShown = 3;
      out.push(
        buildEmbeddedBorderLine({
          width: safeWidth,
          leftCorner: '╭',
          rightCorner: '╮',
          leftLabel: `${palette.info('⇢')} ${palette.bold(palette.ink(t('tui.composer.queuedHeader', { count: queued.length })))} ${palette.subtle(t('tui.composer.queuedSub'))}`,
          rightLabel: palette.subtle(t('tui.composer.queuedRecall')),
          borderFn: palette.border,
        }),
      );
      const shown = queued.slice(0, maxShown);
      for (let i = 0; i < shown.length; i += 1) {
        const preview = shown[i]!.replace(/\s+/gu, ' ').trim();
        const styledPreview = highlightSkillTokensInPlainText(preview, this.skillNames, palette.ink, {
          commandNames: activeCommandNames,
          quickPromptNames: activeQuickPromptNames,
          allowCommandAtLineStart: true,
        });
        const row = `${palette.subtle(`${i + 1}.`)} ${styledPreview}`;
        out.push(`${palette.border('│')} ${fitWidth(row, innerWidth)} ${palette.border('│')}`);
      }
      if (queued.length > maxShown) {
        const extra = palette.subtle(t('tui.composer.queuedMore', { count: queued.length - maxShown }));
        out.push(`${palette.border('│')} ${fitWidth(extra, innerWidth)} ${palette.border('│')}`);
      }
      out.push(
        buildEmbeddedBorderLine({
          width: safeWidth,
          leftCorner: '╰',
          rightCorner: '╯',
          borderFn: palette.border,
        }),
      );
    }

    out.push(
      buildEmbeddedBorderLine({
        width: safeWidth,
        leftCorner: '╭',
        rightCorner: '╮',
        leftLabel: leftTop,
        rightLabel: rightTop,
        borderFn: frameColors.border,
      }),
    );

    const isEmpty = this.editor.getText().length === 0;
    const promptPrefix = frameColors.accent('› ');
    const contPrefix = palette.faint('· ');

    if (bodyLines.length === 0) {
      out.push(`${frameColors.border('│')} ${promptPrefix}${fitWidth('', contentAvail)} ${frameColors.border('│')}`);
    } else {
      for (let i = 0; i < bodyLines.length; i += 1) {
        const prefix = i === 0 ? promptPrefix : contPrefix;
        let content = bodyLines[i]!;
        if (isEmpty && i === 0) {
          // Keep the cursor segment from Editor intact and show subtle hint right after it
          const hint = palette.faint(
            this.status.mainRunning
              ? t('tui.composer.placeholderMainRunning')
              : this.status.busy
                ? t('tui.composer.placeholderBusy')
                : this.status.activeSessionRunning ||
                    this.status.activeTaskBackgroundStartedAt !== undefined
                  ? t('tui.composer.placeholderTaskBg')
                  : this.status.hasActiveWorkSession
                    ? t('tui.composer.placeholderTask')
                    : inboxItems.length > 0
                      ? t('tui.composer.placeholderInbox')
                      : t('tui.composer.placeholderDefault'),
          );
          content = fitWidth(`${content.trimEnd()} ${hint}`, contentAvail);
        } else {
          content = highlightSkillTokensInEditorLine(content, this.skillNames, {
            commandNames: activeCommandNames,
            quickPromptNames: activeQuickPromptNames,
            allowCommandAtLineStart: i === 0,
          });
          content = fitWidth(content, contentAvail);
        }
        out.push(`${frameColors.border('│')} ${prefix}${content} ${frameColors.border('│')}`);
      }
    }

    // Bottom embedded telemetry footer
    const gitPart = this.status.gitBadge ? ` ${this.status.gitBadge}` : '';
    const leftBottom = `${palette.muted(this.status.displayCwd)}${gitPart}`;
    const tokPart = (() => {
      const used = formatTokenCount(this.status.sessionTokens);
      if (this.status.contextWindow && this.status.contextWindow > 0) {
        const pct = Math.min(100, (this.status.sessionTokens / this.status.contextWindow) * 100);
        const raw = `${used}/${formatTokenCount(this.status.contextWindow)} (${pct.toFixed(pct < 10 ? 1 : 0)}%)`;
        if (pct >= 90) return palette.err(raw);
        if (pct >= 75) return palette.warn(raw);
        return palette.muted(raw);
      }
      return palette.muted(`${used} tok`);
    })();
    const durPart = this.status.hasActiveWorkSession
      ? this.status.sessionTotalDurationMs !== undefined && this.status.sessionTotalDurationMs > 0
        ? ` ${palette.subtle('·')} ${palette.muted(t('tui.composer.totalDuration', { dur: formatDurationMs(this.status.sessionTotalDurationMs) }))}`
        : ''
      : this.status.lastDurationMs !== undefined
        ? ` ${palette.subtle('·')} ${palette.muted(formatDurationMs(this.status.lastDurationMs))}`
        : '';
    const ctxTag = this.status.contextInjected ? palette.ok('ctx') : palette.subtle('ctx:off');
    const expTag = this.status.expandDetails ? palette.info('full') : palette.subtle('compact');
    const buildRightBottom = (cumTokPart: string): string =>
      `${tokPart}${cumTokPart}${durPart} ${palette.subtle('·')} ${ctxTag} ${palette.subtle('·')} ${expTag}`;
    const minLeftReserve = Math.min(visibleWidth(leftBottom), 18);
    const rightBottomBudget = Math.max(12, safeWidth - 8 - minLeftReserve);
    let rightBottom = buildRightBottom('');
    const cumUsage = this.status.sessionTokenUsage;
    if (cumUsage && cumUsage.totalTokens > 0) {
      const fullStr = formatTokenUsageCompact(cumUsage, { includeTotal: true });
      const ultraStr = formatTokenUsageCompact(cumUsage, { ultraCompact: true });
      const shortTotalStr = formatTokenUsageCompact(cumUsage, {
        ultraCompact: true,
        includeTotal: false,
      });
      const shortStr = shortTotalStr ? `Σ${shortTotalStr}` : '';
      const candidates = [fullStr, ultraStr, shortStr].filter(
        (val, idx, arr) => Boolean(val) && arr.indexOf(val) === idx,
      );
      for (const candidate of candidates) {
        const composed = buildRightBottom(
          ` ${palette.subtle('·')} ${palette.muted(candidate)}`,
        );
        if (visibleWidth(composed) <= rightBottomBudget) {
          rightBottom = composed;
          break;
        }
      }
    }

    out.push(
      buildEmbeddedBorderLine({
        width: safeWidth,
        leftCorner: '╰',
        rightCorner: '╯',
        leftLabel: leftBottom,
        rightLabel: rightBottom,
        borderFn: frameColors.border,
      }),
    );

    // Autocomplete popup sits cleanly beneath the composer dock
    if (autocompleteLines.length > 0) {
      out.push(
        buildEmbeddedBorderLine({
          width: safeWidth,
          leftCorner: '╭',
          rightCorner: '╮',
          leftLabel: palette.subtle(t('tui.composer.completionsHeader')),
          borderFn: palette.border,
        }),
      );
      for (const acLine of autocompleteLines) {
        out.push(`${palette.border('│')} ${fitWidth(acLine, innerWidth)} ${palette.border('│')}`);
      }
      out.push(
        buildEmbeddedBorderLine({
          width: safeWidth,
          leftCorner: '╰',
          rightCorner: '╯',
          borderFn: palette.border,
        }),
      );
    }

    return out;
  }
}
