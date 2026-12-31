import { describe, expect, it } from 'vitest';
import {
  isSafeLocalBuildOrTestCommand,
  isSafeReadOnlyHttpGetCommand,
} from '../src/domain/danger-fastpath.js';
import { assessDangerousAction } from '../src/domain/dangerous-actions.js';
import {
  classifyReadOnlyShellCommand,
  isSafeReadOnlyShellCommand,
} from '../src/domain/readonly-shell.js';

describe('S-377 Phase 3: shell guard slimming & fail-closed security baseline', () => {
  it('fails closed on sqlite3 and kubectl exec instead of static SQL/Cobra parsing', () => {
    expect(
      classifyReadOnlyShellCommand('sqlite3 -readonly app.db "SELECT count(*) FROM tasks"'),
    ).toMatchObject({ allowed: false, reasonCode: 'command_not_allowed' });

    expect(
      classifyReadOnlyShellCommand('kubectl -n prod exec web-0 -- cat /etc/hosts'),
    ).toMatchObject({ allowed: false, reasonCode: 'command_not_allowed' });

    expect(
      isSafeReadOnlyHttpGetCommand('kubectl -n prod exec web-0 -- curl -sS https://api.internal/health', [
        'api.internal',
      ]),
    ).toBe(false);
  });

  it('preserves standard local read-only, build/test fast-path, and high-risk danger blocks', () => {
    expect(isSafeReadOnlyShellCommand('git status -sb && rg -n "foo" src/')).toBe(true);
    expect(isSafeLocalBuildOrTestCommand('pnpm typecheck && npx vitest run tests/a.test.ts')).toBe(
      true,
    );

    expect(
      assessDangerousAction({
        toolName: 'run_command',
        input: { command: 'git push --force origin main' },
      }),
    ).toBeDefined();
    expect(
      assessDangerousAction({
        toolName: 'run_command',
        input: { command: 'rm -rf /tmp/some-real-dir' },
      }),
    ).toBeDefined();
  });
});
