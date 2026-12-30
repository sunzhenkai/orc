import { spawn, type SpawnOptions } from 'node:child_process';

export interface OpenUrlResult {
  readonly ok: boolean;
  readonly url: string;
  readonly command?: string;
  readonly reason?: 'invalid_url' | 'unsupported_protocol' | 'headless' | 'unsupported_platform' | 'spawn_failed';
}

export interface OpenUrlOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawnProcess?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => { unref(): void; once(event: 'error', listener: (err: Error) => void): unknown };
}

/**
 * Validates that a URL is strictly an http(s) URL free of control characters.
 */
export function validateExternalHttpUrl(
  rawUrl: string,
): { readonly valid: true; readonly url: string } | { readonly valid: false; readonly reason: 'invalid_url' | 'unsupported_protocol' } {
  const trimmed = rawUrl.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\x00-\x1f\x7f]/u.test(trimmed)) {
    return { valid: false, reason: 'invalid_url' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'unsupported_protocol' };
  }
  return { valid: true, url: parsed.toString() };
}

/**
 * Resolves the safe, shell-free OS browser launcher for an already validated http(s) URL.
 */
export function resolveBrowserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly command: string; readonly args: readonly string[] } | { readonly ok: false; readonly reason: 'headless' | 'unsupported_platform' } {
  if (platform === 'darwin') {
    return { ok: true, command: 'open', args: [url] };
  }
  if (platform === 'win32') {
    // Use rundll32 directly instead of cmd.exe /c start to avoid shell metacharacter interpretation
    return { ok: true, command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  }
  if (platform === 'linux') {
    if (env['WSL_DISTRO_NAME']) {
      return { ok: true, command: 'wslview', args: [url] };
    }
    if (!env['DISPLAY'] && !env['WAYLAND_DISPLAY']) {
      return { ok: false, reason: 'headless' };
    }
    return { ok: true, command: 'xdg-open', args: [url] };
  }
  return { ok: false, reason: 'unsupported_platform' };
}

/**
 * Opens an http(s) URL in the user's default browser using a non-blocking, detached, shell-free
 * child process so it never blocks the TUI event loop or permits shell injection.
 */
export function openUrlInBrowser(
  rawUrl: string,
  options: OpenUrlOptions = {},
): OpenUrlResult {
  const checked = validateExternalHttpUrl(rawUrl);
  if (!checked.valid) {
    return { ok: false, url: rawUrl, reason: checked.reason };
  }

  const resolved = resolveBrowserOpenCommand(
    checked.url,
    options.platform ?? process.platform,
    options.env ?? process.env,
  );
  if (!resolved.ok) {
    return { ok: false, url: checked.url, reason: resolved.reason };
  }

  try {
    const spawner = options.spawnProcess ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
    const child = spawner(resolved.command, resolved.args, {
      stdio: 'ignore',
      detached: true,
      shell: false,
    });
    child.once('error', () => {
      // Swallow asynchronous ENOENT/EACCES from detached launcher so TUI never crashes
    });
    child.unref();
    return { ok: true, url: checked.url, command: resolved.command };
  } catch {
    return { ok: false, url: checked.url, command: resolved.command, reason: 'spawn_failed' };
  }
}
