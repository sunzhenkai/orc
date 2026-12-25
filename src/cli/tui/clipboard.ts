import { spawn } from 'node:child_process';

/**
 * Maximum UTF-8 byte length sent through OSC 52 to avoid stalling terminals with smaller buffers.
 * Native clipboard fallback (when enabled) still receives the full payload.
 */
export const OSC52_MAX_BYTES = 100_000;

export interface NativeClipboardCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface ClipboardCopyOptions {
  /** Terminal write callback used to emit OSC 52 clipboard escape sequences. */
  readonly writeTerminal?: (seq: string) => void;
  /** Attempt non-blocking local OS clipboard commands alongside OSC 52 (default: false). */
  readonly enableNativeFallback?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** Injectable native clipboard spawner for deterministic tests. */
  readonly spawnNative?: (commands: readonly NativeClipboardCommand[], text: string) => boolean;
}

export interface ClipboardCopyResult {
  readonly osc52Sent: boolean;
  readonly nativeAttempted: boolean;
  readonly charCount: number;
  readonly lineCount: number;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function countVisibleChars(text: string): number {
  let count = 0;
  for (const _ of graphemeSegmenter.segment(text)) {
    count += 1;
  }
  return count;
}

/**
 * Encodes UTF-8 text into an XTerm OSC 52 system clipboard (`c`) escape sequence.
 * Works across modern local terminals and over SSH/tmux (`set-clipboard on`).
 */
export function encodeOsc52ClipboardSeq(text: string): string {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return `\x1b]52;c;${b64}\x07`;
}

/**
 * Resolves ordered local clipboard command candidates for the current platform/session.
 * Returns an empty list on headless Linux sessions without Wayland/X11/WSL display variables.
 */
export function resolveNativeClipboardCommands(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): readonly NativeClipboardCommand[] {
  if (platform === 'darwin') {
    return [{ command: 'pbcopy', args: [] }];
  }
  if (platform === 'win32') {
    return [{ command: 'clip.exe', args: [] }];
  }
  if (platform === 'linux') {
    const commands: NativeClipboardCommand[] = [];
    if (env['WAYLAND_DISPLAY']) {
      commands.push({ command: 'wl-copy', args: [] });
    }
    if (env['DISPLAY']) {
      commands.push(
        { command: 'xclip', args: ['-selection', 'clipboard'] },
        { command: 'xsel', args: ['--clipboard', '--input'] },
      );
    }
    if (env['WSL_DISTRO_NAME']) {
      commands.push({ command: 'clip.exe', args: [] });
    }
    return commands;
  }
  return [];
}

/**
 * Spawns local clipboard commands asynchronously with detached stdio so tools like `xclip`
 * and `wl-copy` (which stay alive to serve selection requests) never block the TUI or hold pipes.
 */
function spawnNativeClipboardChain(
  commands: readonly NativeClipboardCommand[],
  text: string,
): boolean {
  if (commands.length === 0) return false;

  const tryAt = (index: number): void => {
    const candidate = commands[index];
    if (!candidate) return;
    try {
      const child = spawn(candidate.command, [...candidate.args], {
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: true,
      });
      let failed = false;
      child.once('error', () => {
        if (failed) return;
        failed = true;
        tryAt(index + 1);
      });
      child.stdin?.on('error', () => {
        // Ignore EPIPE when a clipboard helper exits before draining stdin
      });
      child.stdin?.end(text, 'utf8');
      child.unref();
    } catch {
      tryAt(index + 1);
    }
  };

  tryAt(0);
  return true;
}

/**
 * Copies text to the clipboard via OSC 52 and optional non-blocking native OS clipboard fallback.
 */
export function copyTextToClipboard(
  text: string,
  options: ClipboardCopyOptions = {},
): ClipboardCopyResult {
  const charCount = countVisibleChars(text);
  const lineCount = text.length === 0 ? 0 : text.split('\n').length;
  if (!text) {
    return { osc52Sent: false, nativeAttempted: false, charCount: 0, lineCount: 0 };
  }

  let osc52Sent = false;
  if (options.writeTerminal && Buffer.byteLength(text, 'utf8') <= OSC52_MAX_BYTES) {
    try {
      options.writeTerminal(encodeOsc52ClipboardSeq(text));
      osc52Sent = true;
    } catch {
      osc52Sent = false;
    }
  }

  let nativeAttempted = false;
  if (options.enableNativeFallback) {
    const commands = resolveNativeClipboardCommands(options.platform, options.env);
    if (commands.length > 0) {
      nativeAttempted = (options.spawnNative ?? spawnNativeClipboardChain)(commands, text);
    }
  }

  return {
    osc52Sent,
    nativeAttempted,
    charCount,
    lineCount,
  };
}
