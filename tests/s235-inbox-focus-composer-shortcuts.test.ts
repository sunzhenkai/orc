import type { AutocompleteProvider } from '@mariozechner/pi-tui';
import { describe, expect, it, vi } from 'vitest';
import { buildQuickActionsForHandoff } from '../src/app/session-handoff-service.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
} from '../src/cli/tui/components/task-inbox-overlay.js';
import { withLocale } from '../src/domain/i18n.js';
import type { SessionHandoffView, SessionQuickAction } from '../src/domain/types.js';
import { tFor } from '../src/i18n/index.js';

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
}

const MULTI_REPLIES: SessionQuickAction[] = [
  { id: '1', label: '方案一', kind: 'reply', prompt: '执行方案一', recommended: true },
  { id: '2', label: '方案二', kind: 'reply', prompt: '执行方案二' },
];

function makeHandoff(overrides: Partial<SessionHandoffView> = {}): SessionHandoffView {
  const now = '2027-01-01T06:00:00.000Z';
  const id = overrides.id ?? 'hof_s235_1';
  const workSessionId = overrides.workSessionId ?? 'wses_s235_1';
  const sessionCode = overrides.sessionCode ?? 'S-235';
  return {
    id,
    domainId: 'dom_1',
    workSessionId,
    sessionCode,
    sessionTitle: 'Fast focus composer shortcuts',
    workSessionStatus: 'waiting',
    currentSessionStatus: 'waiting',
    outcome: 'awaiting_action',
    headline: 'Awaiting quick disposition',
    summaryMarkdown: '**结论**：参见 https://example.com/report 完成核查。',
    artifacts: [],
    quickActions: buildQuickActionsForHandoff({
      workSessionStatus: 'waiting',
      outcome: 'awaiting_action',
      contextualReplies: MULTI_REPLIES,
    }),
    summarySource: 'heuristic',
    deliveryState: 'pending',
    durationMs: 2400,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeAutocompleteProvider(): {
  readonly provider: AutocompleteProvider;
  readonly getSuggestions: ReturnType<typeof vi.fn>;
} {
  const getSuggestions = vi.fn(async (lines: string[], cursorLine: number, cursorCol: number) => {
    const before = (lines[cursorLine] ?? '').slice(0, cursorCol);
    if (before.endsWith('/')) {
      return { items: [{ value: '/review', label: '/review' }], prefix: '/' };
    }
    if (before.endsWith('$')) {
      return { items: [{ value: '$status', label: '$status' }], prefix: '$' };
    }
    if (before.endsWith('@')) {
      return { items: [{ value: '@fixer', label: '@fixer' }], prefix: '@' };
    }
    return null;
  });
  const provider: AutocompleteProvider = {
    getSuggestions,
    applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
      const line = lines[cursorLine] ?? '';
      const next = `${line.slice(0, cursorCol - prefix.length)}${item.value}${line.slice(cursorCol)}`;
      const nextLines = [...lines];
      nextLines[cursorLine] = next;
      return {
        lines: nextLines,
        cursorLine,
        cursorCol: cursorCol - prefix.length + item.value.length,
      };
    },
  };
  return { provider, getSuggestions };
}

function makeOverlay(
  handoffs: SessionHandoffView[],
  options?: { readonly autocompleteProvider?: AutocompleteProvider },
): {
  readonly overlay: TaskInboxOverlayComponent;
  readonly emitted: TaskInboxAction[];
  getChangeCount: () => number;
  resetChangeCount: () => void;
} {
  const emitted: TaskInboxAction[] = [];
  let changes = 0;
  const fullReplyByWorkSessionId = new Map<string, string>();
  const contextMarkdownByWorkSessionId = new Map<string, string>();
  for (const h of handoffs) {
    fullReplyByWorkSessionId.set(
      h.workSessionId,
      `Reply for ${h.sessionCode}\nSee https://example.com/pr/235\n`,
    );
    contextMarkdownByWorkSessionId.set(h.workSessionId, `### Context ${h.sessionCode}`);
  }
  const overlay = new TaskInboxOverlayComponent(
    {
      domainSlug: 'personal',
      handoffs,
      busy: false,
      fullReplyByWorkSessionId,
      contextMarkdownByWorkSessionId,
    },
    (action) => emitted.push(action),
    () => {
      changes += 1;
    },
    options?.autocompleteProvider
      ? { autocompleteProvider: options.autocompleteProvider, skillNames: ['review'] }
      : undefined,
  );
  overlay.focused = true;
  return {
    overlay,
    emitted,
    getChangeCount: () => changes,
    resetChangeCount: () => {
      changes = 0;
    },
  };
}

describe('S235: TaskInboxOverlayComponent fast focus composer shortcuts', () => {
  describe('Ctrl+G shortcut', () => {
    it('focuses composer from actions without clearing multi-select replies', () => {
      const { overlay, getChangeCount, resetChangeCount } = makeOverlay([makeHandoff()]);
      overlay.handleInput('\x1b[Z'); // Shift+Tab -> actions
      expect(overlay.getFocusArea()).toBe('actions');
      expect(overlay.getComposerEditor().focused).toBe(false);

      // Select both replies
      overlay.handleInput('1');
      overlay.handleInput('2');
      const selectedBefore = overlay.getSelectedReplyIds();
      expect(selectedBefore.length).toBeGreaterThanOrEqual(1);

      resetChangeCount();
      overlay.handleInput('\x07'); // Ctrl+G

      expect(overlay.getFocusArea()).toBe('composer');
      expect(overlay.getComposerEditor().focused).toBe(true);
      expect(overlay.getSelectedReplyIds()).toEqual(selectedBefore);
      expect(overlay.getComposerEditor().getText()).toBe('');
      expect(getChangeCount()).toBe(1);
    });

    it('closes Ctrl+L links panel and focuses composer from both actions and composer focus', () => {
      // Case 1: opened while in actions focus (with selected replies)
      const fromActions = makeOverlay([makeHandoff()]);
      fromActions.overlay.handleInput('\x1b[Z');
      fromActions.overlay.handleInput('2');
      const selectedBefore = fromActions.overlay.getSelectedReplyIds();
      expect(selectedBefore).toContain('2');

      fromActions.overlay.handleInput('\x0c'); // Ctrl+L -> open links panel
      expect(fromActions.overlay.isLinksPanelOpen()).toBe(true);
      expect(fromActions.overlay.getComposerEditor().focused).toBe(false);

      fromActions.resetChangeCount();
      fromActions.overlay.handleInput('\x07'); // Ctrl+G
      expect(fromActions.overlay.isLinksPanelOpen()).toBe(false);
      expect(fromActions.overlay.getFocusArea()).toBe('composer');
      expect(fromActions.overlay.getComposerEditor().focused).toBe(true);
      expect(fromActions.overlay.getSelectedReplyIds()).toEqual(selectedBefore);
      expect(fromActions.getChangeCount()).toBe(1);

      // Case 2: opened while already in composer focus
      const fromComposer = makeOverlay([makeHandoff()]);
      expect(fromComposer.overlay.getFocusArea()).toBe('composer');
      fromComposer.overlay.handleInput('\x0c');
      expect(fromComposer.overlay.isLinksPanelOpen()).toBe(true);
      expect(fromComposer.overlay.getComposerEditor().focused).toBe(false);

      fromComposer.resetChangeCount();
      fromComposer.overlay.handleInput('\x07');
      expect(fromComposer.overlay.isLinksPanelOpen()).toBe(false);
      expect(fromComposer.overlay.getFocusArea()).toBe('composer');
      expect(fromComposer.overlay.getComposerEditor().focused).toBe(true);
      expect(fromComposer.getChangeCount()).toBe(1);
    });

    it('is a no-op when already focused in composer with no links panel open', () => {
      const { overlay, getChangeCount, resetChangeCount } = makeOverlay([makeHandoff()]);
      overlay.handleInput('hello');
      expect(overlay.getFocusArea()).toBe('composer');
      expect(overlay.getComposerEditor().focused).toBe(true);
      expect(overlay.getComposerEditor().getText()).toBe('hello');

      resetChangeCount();
      overlay.handleInput('\x07'); // Ctrl+G

      expect(overlay.getFocusArea()).toBe('composer');
      expect(overlay.getComposerEditor().focused).toBe(true);
      expect(overlay.getComposerEditor().getText()).toBe('hello');
      expect(getChangeCount()).toBe(0);
    });

    it('does not swallow Ctrl+G while pendingSubmitAction is active', () => {
      const { overlay, emitted } = makeOverlay([makeHandoff()]);
      overlay.handleInput('\x1b[Z');
      overlay.handleInput('\r'); // Enter -> enters pendingSubmitAction for recommended reply
      expect(overlay.getPendingSubmitConfirm()).toBeDefined();

      overlay.handleInput('\x07'); // cancels pendingSubmitAction like any non-Enter key
      expect(overlay.getPendingSubmitConfirm()).toBeUndefined();
      expect(overlay.getFocusArea()).toBe('actions');
      expect(emitted).toHaveLength(0);
    });
  });

  describe('Prefix keys from actions focus', () => {
    it.each([
      { key: '/', triggersAutocomplete: true },
      { key: '$', triggersAutocomplete: true },
      { key: '@', triggersAutocomplete: true },
      { key: '!', triggersAutocomplete: false },
    ])(
      'switches to composer, forwards "$key", triggers autocomplete=$triggersAutocomplete, clears selected replies, and persists draft',
      async ({ key, triggersAutocomplete }) => {
        const { provider, getSuggestions } = makeAutocompleteProvider();
        const h1 = makeHandoff({
          id: 'hof_1',
          workSessionId: 'wses_1',
          sessionCode: 'S-235-1',
        });
        const h2 = makeHandoff({
          id: 'hof_2',
          workSessionId: 'wses_2',
          sessionCode: 'S-235-2',
        });
        const { overlay } = makeOverlay([h1, h2], { autocompleteProvider: provider });

        overlay.handleInput('\x1b[Z'); // Shift+Tab -> actions
        expect(overlay.getFocusArea()).toBe('actions');
        expect(overlay.getSelectedReplyIds().length).toBeGreaterThan(0);

        overlay.handleInput(key);

        expect(overlay.getFocusArea()).toBe('composer');
        expect(overlay.getComposerEditor().focused).toBe(true);
        expect(overlay.getComposerEditor().getText()).toBe(key);
        expect(overlay.getSelectedReplyIds()).toEqual([]);

        if (triggersAutocomplete) {
          await vi.waitFor(
            () => {
              expect(getSuggestions).toHaveBeenCalled();
              expect(overlay.getComposerEditor().isShowingAutocomplete()).toBe(true);
            },
            { timeout: 1000 },
          );
        } else {
          expect(getSuggestions).not.toHaveBeenCalled();
        }

        // Draft persistence check: switch to second handoff and back
        overlay.handleInput('\x1b[1;5B'); // Ctrl+Down -> second handoff
        expect(overlay.getComposerEditor().getText()).toBe('');
        overlay.handleInput('\x1b[1;5A'); // Ctrl+Up -> back to first handoff
        expect(overlay.getComposerEditor().getText()).toBe(key);
      },
    );
  });

  describe('Mouse click hit zone for composer', () => {
    it('focuses composer when clicking rendered composer rows (including with action preview) and clears hit zone for links panel and empty state', () => {
      const { overlay, getChangeCount, resetChangeCount } = makeOverlay([makeHandoff()]);
      overlay.setMaxHeightProvider(() => 32);

      // Focus actions so actionPreviewLine is rendered above the composer box
      overlay.handleInput('\x1b[Z');
      expect(overlay.getFocusArea()).toBe('actions');

      const lines = overlay.render(100);
      const plainLines = lines.map(stripAnsi);
      const topRow = plainLines.findIndex((l) => l.includes('╭') && l.includes('S-235'));
      const bottomRow = plainLines.findIndex((l, idx) => idx > topRow && l.includes('╰'));
      expect(topRow).toBeGreaterThan(0);
      expect(bottomRow).toBeGreaterThan(topRow);
      const bodyRow = topRow + 1;

      // Click outside composer (on outer left frame border col 0) -> no-op
      expect(overlay.handleOverlayClick(0, bodyRow)).toBe(false);
      expect(overlay.getFocusArea()).toBe('actions');

      // Click above composer (on quick bar divider row) -> no-op
      expect(overlay.handleOverlayClick(10, topRow - 1)).toBe(false);
      expect(overlay.getFocusArea()).toBe('actions');

      // Click inside composer body -> focuses composer
      resetChangeCount();
      expect(overlay.handleOverlayClick(10, bodyRow)).toBe(true);
      expect(overlay.getFocusArea()).toBe('composer');
      expect(overlay.getComposerEditor().focused).toBe(true);
      expect(getChangeCount()).toBe(1);

      // Clicking composer again when already focused returns true without extra onChange
      resetChangeCount();
      expect(overlay.handleOverlayClick(10, bottomRow)).toBe(true);
      expect(getChangeCount()).toBe(0);

      // Re-focus actions, render, verify clicking top border also focuses composer
      overlay.handleInput('\x1b[Z');
      overlay.render(100);
      expect(overlay.handleOverlayClick(10, topRow)).toBe(true);
      expect(overlay.getFocusArea()).toBe('composer');

      // Open Ctrl+L links panel and render -> composer hit zone must be cleared
      overlay.handleInput('\x1b[Z');
      overlay.handleInput('\x0c');
      expect(overlay.isLinksPanelOpen()).toBe(true);
      overlay.render(100);
      expect(overlay.handleOverlayClick(10, bodyRow)).toBe(false);
      expect(overlay.getFocusArea()).toBe('actions');

      // Close links panel, empty handoffs, render -> hit zone cleared and click returns false
      overlay.handleInput('\x1b');
      overlay.updateData({
        domainSlug: 'personal',
        handoffs: [],
        busy: false,
      });
      overlay.render(100);
      expect(overlay.handleOverlayClick(10, bodyRow)).toBe(false);
    });
  });

  describe('EN/ZH i18n hints', () => {
    it('mentions i / Ctrl+G (and click in idle placeholder) in both locales and renders them', () => {
      for (const locale of ['en-US', 'zh-CN'] as const) {
        withLocale(locale, () => {
          const idlePlaceholder = tFor(locale, 'tui.inbox.composerPlaceholderIdle');
          const footerSingle = tFor(locale, 'tui.inbox.footerActions', { code: 'S-235' });
          const footerMulti = tFor(locale, 'tui.inbox.footerActionsMulti', { code: 'S-235' });
          const footerSelected = tFor(locale, 'tui.inbox.footerActionsSelected', {
            count: 2,
            code: 'S-235',
          });

          expect(idlePlaceholder).toContain('i');
          expect(idlePlaceholder).toContain('Ctrl+G');
          expect(idlePlaceholder.toLowerCase()).toMatch(/click|点击/);

          for (const footer of [footerSingle, footerMulti, footerSelected]) {
            expect(footer).toContain('i/Ctrl+G');
            expect(footer).toContain('Tab/Shift+Tab');
          }

          const { overlay } = makeOverlay([makeHandoff()]);
          overlay.setMaxHeightProvider(() => 32);
          overlay.handleInput('\x1b[Z');
          const renderedPlain = overlay.render(120).map(stripAnsi).join('\n');
          expect(renderedPlain).toContain('Ctrl+G');
          expect(renderedPlain).toContain(idlePlaceholder);
        });
      }
    });
  });
});
