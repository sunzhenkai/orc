import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  BUILTIN_QUICK_PROMPT_NAME_SET,
  QUICK_PROMPT_PREFIX,
  expandQuickPromptContent,
  isValidQuickPromptName,
  normalizeQuickPromptName,
  resolveQuickPrompts,
  type QuickPromptItem,
  type StoredQuickPrompt,
} from '../domain/quick-prompts.js';

export interface UpsertQuickPromptInput {
  readonly name: string;
  readonly content: string;
  readonly description?: string;
}

export interface RemoveQuickPromptResult {
  readonly name: string;
  readonly removed: boolean;
  readonly restoredBuiltin?: QuickPromptItem;
}

export class QuickPromptService {
  constructor(private readonly store: SqliteStore) {}

  list(): QuickPromptItem[] {
    return resolveQuickPrompts(this.store.getQuickPrompts());
  }

  get(name: string): QuickPromptItem | undefined {
    const normalized = normalizeQuickPromptName(name);
    if (!normalized) return undefined;
    return this.list().find((item) => item.name === normalized);
  }

  upsert(input: UpsertQuickPromptInput): QuickPromptItem {
    const name = normalizeQuickPromptName(input.name);
    if (!isValidQuickPromptName(name)) {
      throw new Error(
        `Invalid quick prompt name '${input.name}'. Use 1-48 chars starting with a lowercase letter [a-z], followed by [a-z0-9_-].`,
      );
    }
    const content = input.content.trim();
    if (!content) {
      throw new Error(`Quick prompt '${name}' content cannot be empty.`);
    }
    const description = input.description?.trim();
    const existing = this.store.getQuickPrompts();
    const nextEntry: StoredQuickPrompt = {
      name,
      content,
      ...(description ? { description } : {}),
    };
    const nextList = [...existing.filter((item) => item.name !== name), nextEntry];
    this.store.setQuickPrompts(nextList);

    const overridesBuiltin = BUILTIN_QUICK_PROMPT_NAME_SET.has(name);
    return {
      name,
      content,
      ...(description ? { description } : {}),
      source: 'custom',
      ...(overridesBuiltin ? { overridesBuiltin: true } : {}),
    };
  }

  remove(name: string): RemoveQuickPromptResult {
    const normalized = normalizeQuickPromptName(name);
    if (!normalized) {
      throw new Error('Quick prompt name cannot be empty.');
    }
    const existing = this.store.getQuickPrompts();
    const hadCustom = existing.some((item) => item.name === normalized);
    if (!hadCustom) {
      if (BUILTIN_QUICK_PROMPT_NAME_SET.has(normalized)) {
        throw new Error(
          `Quick prompt '${QUICK_PROMPT_PREFIX}${normalized}' is a built-in prompt and cannot be deleted. Use '$qp set ${normalized} <content>' to override it.`,
        );
      }
      throw new Error(
        `Quick prompt '${QUICK_PROMPT_PREFIX}${normalized}' not found.`,
      );
    }

    const nextList = existing.filter((item) => item.name !== normalized);
    this.store.setQuickPrompts(nextList);

    const restoredBuiltin = BUILTIN_QUICK_PROMPT_NAME_SET.has(normalized)
      ? this.get(normalized)
      : undefined;
    return {
      name: normalized,
      removed: true,
      ...(restoredBuiltin ? { restoredBuiltin } : {}),
    };
  }

  expand(name: string, argsText = ''): { readonly item: QuickPromptItem; readonly prompt: string } {
    const normalized = normalizeQuickPromptName(name);
    const item = this.get(normalized);
    if (!item) {
      throw new Error(
        `未知快捷提示词 '${QUICK_PROMPT_PREFIX}${normalized || name}'，输入 $qp list 查看可用项`,
      );
    }
    return {
      item,
      prompt: expandQuickPromptContent(item.content, argsText),
    };
  }
}
