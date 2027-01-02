import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractCheckableArtifactPath,
  runDeliveryPreflightCheck,
} from '../src/domain/delivery-preflight.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'orc-s265-issue16-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-265 Issue #16: ignore prose no-local-changes lines in delivery preflight', () => {
  describe('extractCheckableArtifactPath', () => {
    it('returns null for Chinese and English no-local-changes prose lines', () => {
      const proseEntries = [
        '无本地文件修改（远程交付 origin/main: a1b2c3d..e4f5a6b）。',
        '无本地文件修改',
        '无文件变更（已推送至 origin/main）',
        '无改动，远程分支 origin/main 已同步。',
        '无新增产出 - 仅远程交付 origin/main',
        '未修改本地文件（origin/main: 1111111..2222222）。',
        'No local files modified (pushed origin/main)',
        'No local files modified (pushed origin/main).',
        'No local file changes; pushed to origin/main.',
        'No files changed (remote delivery origin/main: abc..def).',
        'No artifacts created (origin/main)',
        'No changes made (pushed origin/main)',
        'None (pushed origin/main).',
        'N/A (remote delivery only).',
        '无（已推送 origin/main）。',
      ];

      for (const entry of proseEntries) {
        expect(extractCheckableArtifactPath(entry), `expected null for: ${entry}`).toBeNull();
      }
    });

    it('returns null for non-path CJK prose sentences containing CJK punctuation/brackets and a slash', () => {
      const cjkProseWithSlash = [
        '远程交付（origin/main: a1b2c3d..e4f5a6b）。',
        '已推送至 origin/main，详见远程提交。',
        '仅同步远程分支 origin/main；未改动本地代码',
        '说明：变更已合入 origin/main',
        '已推送 origin/main（仅远程分支）',
      ];

      for (const entry of cjkProseWithSlash) {
        expect(extractCheckableArtifactPath(entry), `expected null for: ${entry}`).toBeNull();
      }
    });

    it('preserves valid relative/absolute paths, paths with spaces, trailing annotations, and markdown links', () => {
      expect(extractCheckableArtifactPath('src/foo.ts')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('src/foo.ts (updated)')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('src/foo.ts (updated).')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('src/foo.ts (modified) — fixed edge case')).toBe(
        'src/foo.ts',
      );
      expect(extractCheckableArtifactPath('src/foo.ts（已修改）')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('src/foo.ts （新增）')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('`src/foo.ts`（已修改）')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('`src/foo.ts` (updated)')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('[delivery-preflight](src/domain/delivery-preflight.ts)')).toBe(
        'src/domain/delivery-preflight.ts',
      );
      expect(extractCheckableArtifactPath('[修改文件（说明）](src/foo.ts)')).toBe('src/foo.ts');
      expect(extractCheckableArtifactPath('[foo](file:///tmp/my dir/foo.ts#L10-L20)')).toBe(
        '/tmp/my dir/foo.ts',
      );
      expect(extractCheckableArtifactPath('docs/my design doc.md')).toBe('docs/my design doc.md');
      expect(extractCheckableArtifactPath('docs/my design doc.md (updated)')).toBe(
        'docs/my design doc.md',
      );
      expect(extractCheckableArtifactPath('/tmp/my workspace/src/a.ts')).toBe(
        '/tmp/my workspace/src/a.ts',
      );
      expect(extractCheckableArtifactPath('README.md')).toBe('README.md');
    });
  });

  describe('runDeliveryPreflightCheck', () => {
    it('does not emit missing-artifact warnings for prose no-local-changes lines while still flagging real missing files', () => {
      const dir = makeTempDir();
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/existing.ts'), 'export const ok = true;\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'docs/my notes.md'), '# Notes\n', 'utf8');

      const cleanResult = runDeliveryPreflightCheck({
        cwd: dir,
        replyText: '## Summary\nPushed directly to remote.\n\n## Artifacts\n- 无本地文件修改（远程交付 origin/main: a1b2c3d..e4f5a6b）。',
        declaredArtifacts: [
          '无本地文件修改（远程交付 origin/main: a1b2c3d..e4f5a6b）。',
          'No local files modified (pushed origin/main)',
          '已推送至 origin/main，详见远程提交。',
          'src/existing.ts (modified)',
          'src/existing.ts（已修改）',
          'docs/my notes.md (updated)',
          '[existing](src/existing.ts)',
        ],
        checkFilesystem: true,
      });

      expect(cleanResult.missingArtifacts).toEqual([]);
      expect(cleanResult.warnings).toEqual([]);

      const missingResult = runDeliveryPreflightCheck({
        cwd: dir,
        replyText: '## Summary\nDone.',
        declaredArtifacts: [
          '无本地文件修改（远程交付 origin/main: a1b2c3d..e4f5a6b）。',
          'src/missing-file.ts (updated)',
          'src/missing-cjk.ts（已修改）',
        ],
        checkFilesystem: true,
      });

      expect(missingResult.missingArtifacts).toEqual([
        'src/missing-file.ts',
        'src/missing-cjk.ts',
      ]);
      expect(missingResult.warnings).toEqual([
        'Declared artifact(s) not found on disk: src/missing-file.ts, src/missing-cjk.ts',
      ]);
    });
  });
});
