import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const isolatedOrcHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-vitest-home-'));
process.env['ORC_HOME'] = isolatedOrcHome;
// Prevent legacy tests that omit explicit `cwd` from provisioning Git worktrees inside the host orc repo.
// Real-git worktree tests override this via `createOrcApp({ env: {} })` in isolated temp repositories.
process.env['ORC_WORKTREE'] = 'off';
// Structural guardrail: record the host repository root so WorktreeService refuses to create
// worktrees inside the host orc repo even when a test overrides `createOrcApp({ env: {} })`.
process.env['ORC_VITEST_HOST_REPO_ROOT'] = process.cwd();

afterAll(() => {
  fs.rmSync(isolatedOrcHome, { recursive: true, force: true });
});
