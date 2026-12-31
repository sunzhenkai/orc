import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatOrcAboutText, getOrcAboutInfo } from '../src/app/about-service.js';
import { getActiveLocale, setActiveLocale } from '../src/domain/i18n.js';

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
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('s219: about-service version & release notes', () => {
  it('reads real version metadata and CHANGELOG.md from the repo root', async () => {
    const info = await getOrcAboutInfo();
    expect(info.name).toBe('orc');
    expect(info.version).toMatch(/^\d+\.\d+\.\d+/u);
    expect(info.nodeVersion).toBe(process.version);
    expect(info.releaseNotesSource).toBe('changelog');
    expect(info.releaseNotes).toContain('## [0.1.0]');

    const enText = await formatOrcAboutText('en-US');
    expect(enText).toContain(`orc v${info.version}`);
    expect(enText).toContain('Version & Runtime:');
    expect(enText).toContain(`version=${info.version}`);
    expect(enText).toContain(`node=${process.version}`);
    expect(enText).toContain('Release Notes:');
    expect(enText).toContain('## [0.1.0]');

    const zhText = await formatOrcAboutText('zh-CN');
    expect(zhText).toContain(`orc v${info.version}`);
    expect(zhText).toContain('版本与运行环境：');
    expect(zhText).toContain('更新日志：');
    expect(zhText).toContain('## [0.1.0]');
  });

  it('falls back to git log --oneline -n 15 when CHANGELOG.md is missing in a git checkout', async () => {
    const dir = await makeTempDir('orc-s219-about-git-');
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'orc',
        version: '0.1.0',
        description: 'Test orc instance',
        repository: { type: 'git', url: 'git+https://github.com/sunzhenkai/orc.git' },
      }),
    );
    await fs.mkdir(path.join(dir, '.git'));

    const calls: string[] = [];
    const info = await getOrcAboutInfo({
      appDir: dir,
      deps: {
        nodeVersion: 'v22.13.0',
        platform: 'linux x64',
        runCommand: async (cmd, args) => {
          calls.push(`${cmd} ${args.join(' ')}`);
          if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
            return { ok: true, stdout: '0123456789abcdef0123456789abcdef01234567', stderr: '', exitCode: 0 };
          }
          if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
            return { ok: true, stdout: 'main', stderr: '', exitCode: 0 };
          }
          if (args[0] === 'remote') {
            return { ok: true, stdout: 'https://github.com/sunzhenkai/orc.git', stderr: '', exitCode: 0 };
          }
          if (args[0] === 'log') {
            return {
              ok: true,
              stdout: 'abc1234 feat: first commit\ndef5678 fix: second commit',
              stderr: '',
              exitCode: 0,
            };
          }
          return { ok: false, stdout: '', stderr: 'unexpected', exitCode: 1 };
        },
      },
    });

    expect(info.version).toBe('0.1.0');
    expect(info.installMode).toBe('git-checkout');
    expect(info.shortCommit).toBe('0123456');
    expect(info.branch).toBe('main');
    expect(info.repositoryUrl).toBe('https://github.com/sunzhenkai/orc.git');
    expect(info.releaseNotesSource).toBe('git-log');
    expect(info.releaseNotes).toContain('abc1234 feat: first commit');
    expect(calls).toContain('git log --oneline -n 15');

    const zhText = await formatOrcAboutText('zh-CN', {
      appDir: dir,
      deps: {
        runCommand: async (_cmd, args) => {
          if (args[0] === 'log') {
            return { ok: true, stdout: 'abc1234 feat: first commit', stderr: '', exitCode: 0 };
          }
          return { ok: false, stdout: '', stderr: '', exitCode: 1 };
        },
      },
    });
    expect(zhText).toContain('更新日志（近期提交）：');
    expect(zhText).toContain('abc1234 feat: first commit');
  });

  it('returns graceful empty release notes fallback when neither CHANGELOG.md nor git metadata exists', async () => {
    const dir = await makeTempDir('orc-s219-about-empty-');
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'orc', version: '0.1.0' }),
    );

    const info = await getOrcAboutInfo({ appDir: dir });
    expect(info.version).toBe('0.1.0');
    expect(info.installMode).toBe('unknown');
    expect(info.releaseNotesSource).toBe('none');
    expect(info.releaseNotes).toBe('');

    const enText = await formatOrcAboutText('en-US', { appDir: dir });
    expect(enText).toContain('No release notes available.');

    const zhText = await formatOrcAboutText('zh-CN', { appDir: dir });
    expect(zhText).toContain('暂无可用的更新日志。');
  });
});
