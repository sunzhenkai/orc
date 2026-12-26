import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const isolatedOrcHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-vitest-home-'));
process.env['ORC_HOME'] = isolatedOrcHome;
// Prevent legacy tests that omit explicit `cwd` from provisioning Git worktrees inside the host orc repo.
// Real-git worktree tests override this via `createOrcApp({ env: {} })` in isolated temp repositories.
process.env['ORC_WORKTREE'] = 'off';

afterAll(() => {
  fs.rmSync(isolatedOrcHome, { recursive: true, force: true });
});
