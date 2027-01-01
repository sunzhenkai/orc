import { t } from '../i18n/index.js';
import { fmt } from './cli-format.js';

export interface ConfigChangeItem {
  readonly field: string;
  readonly before?: string | undefined;
  readonly after?: string | undefined;
  readonly detail?: string | undefined;
}

export interface ConfigChangePreview {
  readonly action: string;
  readonly target: string;
  readonly changes: readonly ConfigChangeItem[];
  readonly danger?: boolean;
  readonly note?: string;
}

export interface ConfigConfirmRuntime {
  readonly isTTY?: () => boolean;
  readonly prompt?: (question: string) => Promise<string>;
  readonly writeStdout?: (text: string) => void;
}

export interface ConfirmConfigChangeOptions {
  readonly yes?: boolean;
  readonly json?: boolean;
  readonly runtime?: ConfigConfirmRuntime;
}

function formatChangeLine(item: ConfigChangeItem, styled: boolean): string {
  const fieldLabel = styled ? fmt.bold(item.field) : item.field;
  if (item.before !== undefined && item.after !== undefined) {
    const beforeStr = styled ? fmt.dim(item.before) : item.before;
    const afterStr = styled ? fmt.cyan(item.after) : item.after;
    return `  - ${fieldLabel}: ${beforeStr} -> ${afterStr}`;
  }
  if (item.after !== undefined) {
    const afterStr = styled ? fmt.cyan(item.after) : item.after;
    return `  - ${fieldLabel}: ${afterStr}`;
  }
  if (item.before !== undefined) {
    const beforeStr = styled ? fmt.dim(item.before) : item.before;
    const removedStr = styled ? fmt.red('(removed)') : '(removed)';
    return `  - ${fieldLabel}: ${beforeStr} -> ${removedStr}`;
  }
  if (item.detail !== undefined) {
    return `  - ${fieldLabel}: ${item.detail}`;
  }
  return `  - ${fieldLabel}`;
}

export function formatConfigChangePreviewPlain(preview: ConfigChangePreview): string {
  const header = preview.danger
    ? t('cli.configConfirm.dangerHeader', { action: preview.action })
    : t('cli.configConfirm.header', { action: preview.action });
  const lines: string[] = [
    header,
    `  ${t('cli.configConfirm.targetLabel')}: ${preview.target}`,
    ...preview.changes.map((item) => formatChangeLine(item, false)),
  ];
  if (preview.note) {
    lines.push(`  ${preview.note}`);
  }
  return lines.join('\n');
}

export function formatConfigChangePreview(preview: ConfigChangePreview): string {
  const rawHeader = preview.danger
    ? t('cli.configConfirm.dangerHeader', { action: preview.action })
    : t('cli.configConfirm.header', { action: preview.action });
  const header = preview.danger ? fmt.red(fmt.bold(rawHeader)) : fmt.yellow(fmt.bold(rawHeader));
  const lines: string[] = [
    header,
    `  ${fmt.bold(t('cli.configConfirm.targetLabel'))}: ${preview.target}`,
    ...preview.changes.map((item) => formatChangeLine(item, true)),
  ];
  if (preview.note) {
    lines.push(`  ${fmt.dim(preview.note)}`);
  }
  return lines.join('\n');
}

export class ConfigConfirmError extends Error {
  readonly code = 'CONFIG_CONFIRM_REQUIRED';
  readonly preview: ConfigChangePreview;

  constructor(preview: ConfigChangePreview) {
    const summary = formatConfigChangePreviewPlain(preview);
    super(`${t('cli.configConfirm.requiresYes')}\n${summary}`);
    this.name = 'ConfigConfirmError';
    this.preview = preview;
  }
}

export async function confirmConfigChange(
  preview: ConfigChangePreview,
  options: ConfirmConfigChangeOptions = {},
): Promise<boolean> {
  if (options.yes) {
    return true;
  }

  const isTTY = options.runtime?.isTTY
    ? options.runtime.isTTY()
    : Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const interactive = isTTY && !options.json;

  if (!interactive) {
    throw new ConfigConfirmError(preview);
  }

  const writeStdout = options.runtime?.writeStdout ?? ((text: string) => process.stdout.write(text));
  writeStdout(`${formatConfigChangePreview(preview)}\n`);

  const rawPrompt = preview.danger
    ? t('cli.configConfirm.dangerPrompt')
    : t('cli.configConfirm.prompt');
  const styledPrompt = preview.danger ? fmt.red(rawPrompt) : fmt.yellow(rawPrompt);

  let rawAnswer: string;
  if (options.runtime?.prompt) {
    rawAnswer = await options.runtime.prompt(styledPrompt);
  } else {
    const readline = await import('node:readline/promises');
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    try {
      rawAnswer = await rl.question(styledPrompt);
    } finally {
      rl.close();
    }
  }

  const answer = rawAnswer.trim().toLowerCase();
  if (answer === 'y' || answer === 'yes') {
    return true;
  }

  writeStdout(`${fmt.dim(t('cli.configConfirm.cancelled'))}\n`);
  return false;
}
