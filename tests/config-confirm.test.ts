import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli, runCliEntrypoint } from '../src/cli/bin.js';
import {
  ConfigConfirmError,
  confirmConfigChange,
  formatConfigChangePreviewPlain,
  type ConfigConfirmRuntime,
} from '../src/cli/config-confirm.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const originalLocale = getActiveLocale();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setActiveLocale(originalLocale);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function runCliCapture(
  orcHome: string,
  argv: readonly string[],
  confirmRuntime?: ConfigConfirmRuntime,
): Promise<{ stdout: string; stderr: string; error?: unknown }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  try {
    const cli = buildCli(
      () => createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} }),
      confirmRuntime ? { confirmRuntime } : undefined,
    );
    await cli.parseAsync(['node', 'orc', ...argv]);
    return { stdout, stderr };
  } catch (error) {
    return { stdout, stderr, error };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe('CLI config change confirmation (strict mode)', () => {
  describe('confirmConfigChange unit behavior', () => {
    it('returns true immediately when yes=true without prompting or printing', async () => {
      const output: string[] = [];
      let prompted = false;
      const ok = await confirmConfigChange(
        {
          action: 'lang',
          target: 'ui language',
          changes: [{ field: 'language', before: 'auto', after: 'zh-CN' }],
        },
        {
          yes: true,
          runtime: {
            isTTY: () => false,
            writeStdout: (text) => output.push(text),
            prompt: async () => {
              prompted = true;
              return 'n';
            },
          },
        },
      );
      expect(ok).toBe(true);
      expect(prompted).toBe(false);
      expect(output).toEqual([]);
    });

    it('throws ConfigConfirmError with preview and --yes hint in non-TTY mode', async () => {
      await expect(
        confirmConfigChange(
          {
            action: 'provider remove',
            target: 'openai',
            danger: true,
            changes: [{ field: 'provider', before: 'openai-compatible (gpt-4o)', after: '(removed)' }],
          },
          {
            runtime: { isTTY: () => false },
          },
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ConfigConfirmError);
        const confirmErr = err as ConfigConfirmError;
        expect(confirmErr.code).toBe('CONFIG_CONFIRM_REQUIRED');
        expect(confirmErr.message).toContain('--yes');
        expect(confirmErr.message).toContain('provider remove');
        expect(confirmErr.message).toContain('openai');
        expect(confirmErr.message).toContain('gpt-4o');
        return true;
      });
    });

    it('throws ConfigConfirmError in --json mode even when TTY is true', async () => {
      let prompted = false;
      await expect(
        confirmConfigChange(
          {
            action: 'main think',
            target: 'main session',
            changes: [{ field: 'mainReasoningEffort', before: 'inherit', after: 'high' }],
          },
          {
            json: true,
            runtime: {
              isTTY: () => true,
              prompt: async () => {
                prompted = true;
                return 'y';
              },
            },
          },
        ),
      ).rejects.toBeInstanceOf(ConfigConfirmError);
      expect(prompted).toBe(false);
    });

    it('prompts [y/N] in TTY mode and only accepts y/yes (default N on empty Enter)', async () => {
      const preview = {
        action: 'worktree mode',
        target: 'auto-worktree',
        changes: [{ field: 'useWorktree', before: 'on', after: 'off' }],
      };

      for (const answer of ['y', 'Y', 'yes', ' YES ']) {
        const output: string[] = [];
        const questions: string[] = [];
        const ok = await confirmConfigChange(preview, {
          runtime: {
            isTTY: () => true,
            writeStdout: (text) => output.push(text),
            prompt: async (q) => {
              questions.push(q);
              return answer;
            },
          },
        });
        expect(ok).toBe(true);
        expect(output.join('')).toContain('worktree mode');
        expect(output.join('')).toContain('on');
        expect(output.join('')).toContain('off');
        expect(questions[0]).toContain('[y/N]');
      }

      for (const answer of ['', 'n', 'N', 'no', 'maybe']) {
        const output: string[] = [];
        const ok = await confirmConfigChange(preview, {
          runtime: {
            isTTY: () => true,
            writeStdout: (text) => output.push(text),
            prompt: async () => answer,
          },
        });
        expect(ok).toBe(false);
        expect(output.join('')).toContain('cancelled');
      }
    });

    it('formats danger preview cleanly in plain text', () => {
      setActiveLocale('en-US');
      const plain = formatConfigChangePreviewPlain({
        action: 'domain delete',
        target: 'staging',
        danger: true,
        changes: [{ field: 'domain', before: 'staging', after: '(deleted)' }],
      });
      expect(plain).toContain('Destructive Config Change');
      expect(plain).toContain('domain delete');
      expect(plain).toContain('Target: staging');
      expect(plain).toContain('staging -> (deleted)');
    });
  });

  describe('CLI integration: prefix/postfix -y, TTY confirm/cancel, non-TTY reject & read-only exemption', () => {
    it('rejects config writes in non-TTY without -y and leaves persisted state untouched', async () => {
      const orcHome = await makeTempDir('orc-confirm-nontty-');

      const langRes = await runCliCapture(orcHome, ['lang', 'zh-CN']);
      expect(langRes.error).toBeInstanceOf(ConfigConfirmError);
      expect((langRes.error as ConfigConfirmError).message).toContain('auto -> zh-CN');

      const wtRes = await runCliCapture(orcHome, ['worktree', 'mode', 'off']);
      expect(wtRes.error).toBeInstanceOf(ConfigConfirmError);

      const mainRes = await runCliCapture(orcHome, ['main', 'think', 'high']);
      expect(mainRes.error).toBeInstanceOf(ConfigConfirmError);

      const decRes = await runCliCapture(orcHome, ['decision', 'off']);
      expect(decRes.error).toBeInstanceOf(ConfigConfirmError);

      const domRes = await runCliCapture(orcHome, ['domain', 'create', 'lab', '--name', 'Lab']);
      expect(domRes.error).toBeInstanceOf(ConfigConfirmError);

      const provRes = await runCliCapture(orcHome, [
        'provider',
        'add',
        'p1',
        '-k',
        'openai-compatible',
        '-u',
        'https://api.example.com/v1',
        '-m',
        'gpt-4o',
      ]);
      expect(provRes.error).toBeInstanceOf(ConfigConfirmError);

      const promptRes = await runCliCapture(orcHome, [
        'prompt',
        'set',
        'plan',
        '--content',
        'Custom plan guidance',
      ]);
      expect(promptRes.error).toBeInstanceOf(ConfigConfirmError);

      // Verify none of the writes took effect
      const app = createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} });
      try {
        expect(app.getUiPreferences().language ?? 'auto').toBe('auto');
        expect(app.worktrees.getPreferenceEnabled()).toBe(true);
        expect(app.getUiPreferences().mainReasoningEffort).not.toBe('high');
        expect(app.decisions.getConfig().enabled).toBe(true);
        expect(app.domains.list().some((d) => d.slug === 'lab')).toBe(false);
        expect(app.agents.listProviders()).toHaveLength(0);
        expect(app.prompts.listOverrides()).toHaveLength(0);
      } finally {
        await app.close();
      }
    });

    it('supports both prefix (orc -y <cmd>) and postfix (orc <cmd> -y / --yes) flags', async () => {
      const orcHome = await makeTempDir('orc-confirm-flags-');

      // Prefix: orc -y lang zh-CN
      const prefixRes = await runCliCapture(orcHome, ['-y', 'lang', 'zh-CN', '--json']);
      expect(prefixRes.error).toBeUndefined();
      expect(JSON.parse(prefixRes.stdout)).toMatchObject({ preference: 'zh-CN' });

      // Postfix: orc worktree mode off -y
      const postfixShort = await runCliCapture(orcHome, ['worktree', 'mode', 'off', '-y', '--json']);
      expect(postfixShort.error).toBeUndefined();
      expect(JSON.parse(postfixShort.stdout)).toMatchObject({ useWorktree: false });

      // Postfix long: orc main think high --yes
      const postfixLong = await runCliCapture(orcHome, ['main', 'think', 'high', '--yes', '--json']);
      expect(postfixLong.error).toBeUndefined();
      expect(JSON.parse(postfixLong.stdout)).toMatchObject({ mainReasoningEffort: 'high' });

      // Prefix with nested subcommand: orc -y review prefs set --engine acp --save on
      const nestedPrefix = await runCliCapture(orcHome, [
        '-y',
        'review',
        'prefs',
        'set',
        '--engine',
        'acp',
        '--save',
        'on',
        '--json',
      ]);
      expect(nestedPrefix.error).toBeUndefined();
      expect(JSON.parse(nestedPrefix.stdout)).toMatchObject({
        defaultEngine: 'acp',
        saveByDefault: true,
        scope: 'domain:default',
      });

      // Postfix with nested subcommand: orc review prefs reset --yes
      const nestedPostfix = await runCliCapture(orcHome, ['review', 'prefs', 'reset', '--yes', '--json']);
      expect(nestedPostfix.error).toBeUndefined();
      expect(JSON.parse(nestedPostfix.stdout)).toMatchObject({
        saveByDefault: false,
        scope: 'domain:default',
      });
    });

    it('handles interactive TTY confirmation (y applies, Enter/n cancels without writing)', async () => {
      const orcHome = await makeTempDir('orc-confirm-tty-');
      setActiveLocale('en-US');

      // 1. Cancel on empty Enter
      const cancelOut: string[] = [];
      const cancelRes = await runCliCapture(orcHome, ['main', 'think', 'max'], {
        isTTY: () => true,
        writeStdout: (s) => cancelOut.push(s),
        prompt: async () => '',
      });
      expect(cancelRes.error).toBeUndefined();
      expect(cancelOut.join('')).toContain('main think');
      expect(cancelOut.join('')).toContain('max');
      expect(cancelOut.join('')).toContain('cancelled');

      const appAfterCancel = createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} });
      try {
        expect(appAfterCancel.getUiPreferences().mainReasoningEffort).not.toBe('max');
      } finally {
        await appAfterCancel.close();
      }

      // 2. Confirm with 'y'
      const confirmOut: string[] = [];
      const confirmRes = await runCliCapture(orcHome, ['main', 'think', 'max'], {
        isTTY: () => true,
        writeStdout: (s) => confirmOut.push(s),
        prompt: async () => 'y',
      });
      expect(confirmRes.error).toBeUndefined();
      expect(confirmOut.join('')).toContain('main think');
      expect(confirmRes.stdout).toContain('max');

      const appAfterConfirm = createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} });
      try {
        expect(appAfterConfirm.getEffectiveUiPreferences().mainReasoningEffort).toBe('max');
      } finally {
        await appAfterConfirm.close();
      }
    });

    it('outputs structured CONFIG_CONFIRM_REQUIRED JSON error via runCliEntrypoint when --json lacks -y', async () => {
      const orcHome = await makeTempDir('orc-confirm-json-err-');
      let stdout = '';
      const origOut = process.stdout.write.bind(process.stdout);
      const prevExitCode = process.exitCode;
      process.exitCode = 0;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      try {
        await runCliEntrypoint(
          ['node', 'orc', 'lang', 'zh-CN', '--json'],
          () => createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} }),
        );
        expect(process.exitCode).toBe(1);
        const payload = JSON.parse(stdout) as {
          ok: boolean;
          error: { code: string; message: string };
        };
        expect(payload.ok).toBe(false);
        expect(payload.error.code).toBe('CONFIG_CONFIRM_REQUIRED');
        expect(payload.error.message).toContain('--yes');
        expect(payload.error.message).toContain('zh-CN');
      } finally {
        process.stdout.write = origOut;
        process.exitCode = prevExitCode;
      }
    });

    it('does NOT require confirmation for read-only calls (lang, worktree mode, session policy without flags, sync config without flags)', async () => {
      const orcHome = await makeTempDir('orc-confirm-readonly-');

      // Seed a session so `session policy S-1` can be tested both read-only and write
      const seedApp = createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} });
      const ws = seedApp.workSessions.createWorkSession({
        title: 'Readonly Policy Check',
        goal: 'Check read-only session policy exemption',
        cwd: orcHome,
      });
      await seedApp.close();

      // 1. lang (no arg)
      const langRead = await runCliCapture(orcHome, ['lang', '--json']);
      expect(langRead.error).toBeUndefined();
      expect(JSON.parse(langRead.stdout)).toHaveProperty('locale');

      // 2. worktree mode (no arg)
      const wtRead = await runCliCapture(orcHome, ['worktree', 'mode', '--json']);
      expect(wtRead.error).toBeUndefined();
      expect(JSON.parse(wtRead.stdout)).toHaveProperty('useWorktree');

      // 3. session policy <ref> with no modification flags -> no confirmation
      const policyRead = await runCliCapture(orcHome, ['session', 'policy', ws.code, '--json']);
      expect(policyRead.error).toBeUndefined();
      expect(JSON.parse(policyRead.stdout)).toHaveProperty('session');

      // 4. session policy <ref> WITH modification flag -> requires confirmation
      const policyWriteDenied = await runCliCapture(orcHome, [
        'session',
        'policy',
        ws.code,
        '--style',
        'orchestrator',
        '--json',
      ]);
      expect(policyWriteDenied.error).toBeInstanceOf(ConfigConfirmError);

      // 5. sync config (no flags) -> throws "not configured", NOT ConfigConfirmError
      const syncRead = await runCliCapture(orcHome, ['sync', 'config', '--json']);
      expect(syncRead.error).toBeInstanceOf(Error);
      expect(syncRead.error).not.toBeInstanceOf(ConfigConfirmError);
      expect((syncRead.error as Error).message).toContain('Sync is not configured');
    });

    it('remains compatible with session archive, session rm, and init with both prefix and postfix -y', async () => {
      const orcHome = await makeTempDir('orc-confirm-compat-');
      const wsDir = await makeTempDir('orc-confirm-init-ws-');

      const seedApp = createOrcApp({ orcHome, bridge: new FakeBridge(), env: {} });
      const ws = seedApp.workSessions.createWorkSession({
        title: 'Compat Archive/Rm Session',
        goal: 'Check -y compatibility with session archive and rm',
        cwd: wsDir,
      });
      await seedApp.close();

      // Prefix -y with session archive
      const archRes = await runCliCapture(orcHome, ['-y', 'session', 'archive', ws.code, '--json']);
      expect(archRes.error).toBeUndefined();
      expect(JSON.parse(archRes.stdout)).toMatchObject({ code: ws.code });

      // Prefix -y with session rm
      const rmRes = await runCliCapture(orcHome, ['-y', 'session', 'rm', ws.code, '--json']);
      expect(rmRes.error).toBeUndefined();
      expect(JSON.parse(rmRes.stdout)).toMatchObject({ session: { code: ws.code } });

      // Prefix -y with init --dry-run
      const initRes = await runCliCapture(orcHome, ['-y', 'init', '--cwd', wsDir, '--dry-run', '--json']);
      expect(initRes.error).toBeUndefined();
      expect(JSON.parse(initRes.stdout)).toMatchObject({ cwd: wsDir, dryRun: true });

      // Postfix -y with init --dry-run
      const initPostRes = await runCliCapture(orcHome, ['init', '--cwd', wsDir, '--dry-run', '-y', '--json']);
      expect(initPostRes.error).toBeUndefined();
      expect(JSON.parse(initPostRes.stdout)).toMatchObject({ cwd: wsDir, dryRun: true });
    });
  });
});
