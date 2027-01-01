import { describe, expect, it } from 'vitest';
import { evaluateWorkerOutcome } from '../src/domain/task-outcome-evaluator.js';

describe('S-231 Issue #12: JSON-wrapped tool output & git push rejection clearing', () => {
  it('unwraps JSON-encoded compound push success output (literal \\n) and avoids false git_push_rejected', () => {
    const jsonWrappedCompoundOk = JSON.stringify({
      exit_code: 128,
      output:
        'Command exited with code 128.\n\nCommand output:\nTo github.com:org/repo.git\n   068cda1..abcdef1  main -> main\n=== WORKTREE STATUS ===\nfatal: Unable to read current working directory: No such file or directory\n',
    });

    const outcome = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-COMPOUND',
      taskTitle: 'Push main and check status',
      replyText: '## Summary\nPushed `068cda1..abcdef1` to `origin/main`.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git -C /repo push origin main && git status -sb',
          started: true,
          completed: true,
          exitCode: 128,
          output: jsonWrappedCompoundOk,
        },
      ],
    });

    expect(outcome.outcome).toBe('done');
    expect(outcome.errorCategory).not.toBe('git_push_rejected');
  });

  it('unwraps JSON-encoded output/stdout/stderr/text for push rejections and keeps unresolved rejection failed', () => {
    const stderrRejection = JSON.stringify({
      stdout: '',
      stderr:
        'To github.com:org/repo.git\n ! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs to \'github.com:org/repo.git\'\n',
    });

    const failed = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-STDERR-REJ',
      taskTitle: 'Push main',
      replyText: '## Summary\nPush rejected.',
      toolExecutions: [
        {
          toolName: 'run_command',
          title: 'Push commit to remote',
          started: true,
          completed: true,
          exitCode: 1,
          output: stderrRejection,
        },
      ],
    });

    expect(failed.outcome).toBe('failed');
    expect(failed.errorCategory).toBe('git_push_rejected');
    expect(failed.reason).toContain('[rejected] main -> main');
    expect(failed.reason).not.toContain('{"stdout"');
  });

  it('clears unresolvedPushRejection on subsequent successful push even when exec.command is missing and exec.title is a summary', () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly followUpOutput: string;
      readonly followUpTitle: string;
    }> = [
      {
        name: 'sha range update in JSON output field',
        followUpTitle: '推送修复提交到 origin/main',
        followUpOutput: JSON.stringify({
          output:
            'Command exited with code 0.\n\nCommand output:\nTo github.com:org/repo.git\n   068cda1..abcdef1  main -> main\n',
        }),
      },
      {
        name: 'Everything up-to-date in JSON stdout field',
        followUpTitle: 'Sync remote branch',
        followUpOutput: JSON.stringify({
          stdout: 'Everything up-to-date\n',
        }),
      },
      {
        name: 'new branch in plain text output',
        followUpTitle: 'Publish feature branch',
        followUpOutput:
          'To github.com:org/repo.git\n * [new branch]      feat/fix-12 -> feat/fix-12\n',
      },
      {
        name: 'new tag in JSON text field',
        followUpTitle: 'Push release tag',
        followUpOutput: JSON.stringify({
          text: 'To github.com:org/repo.git\n * [new tag]         v1.2.3 -> v1.2.3\n',
        }),
      },
    ];

    for (const c of cases) {
      const outcome = evaluateWorkerOutcome({
        taskKey: 'ISSUE-12-CLEAR',
        taskTitle: 'Push after rebase',
        replyText: '## Summary\nRebased and pushed successfully.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: 'git push origin main',
            started: true,
            completed: true,
            exitCode: 1,
            output: JSON.stringify({
              output:
                'Command exited with code 1.\n\nTo github.com:org/repo.git\n ! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs\n',
            }),
          },
          {
            toolName: 'run_command',
            title: c.followUpTitle,
            started: true,
            completed: true,
            exitCode: 0,
            output: c.followUpOutput,
          },
        ],
      });

      expect(outcome.outcome, c.name).toBe('done');
      expect(outcome.errorCategory, c.name).not.toBe('git_push_rejected');
    }
  });

  it('does not clear unresolvedPushRejection on pure git fetch output or non-command tool output or malformed JSON', () => {
    const fetchAfterRejection = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-FETCH',
      taskTitle: 'Push main',
      replyText: '## Summary\nFetched origin after rejection.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git push origin main',
          started: true,
          completed: true,
          exitCode: 1,
          output:
            'To github.com:org/repo.git\n ! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs\n',
        },
        {
          toolName: 'run_command',
          title: 'Update remote refs',
          started: true,
          completed: true,
          exitCode: 0,
          output:
            'From github.com:org/repo\n   068cda1..abcdef1  main -> origin/main\n',
        },
      ],
    });
    expect(fetchAfterRejection.outcome).toBe('failed');
    expect(fetchAfterRejection.errorCategory).toBe('git_push_rejected');

    const readFileAfterRejection = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-READ',
      taskTitle: 'Push main',
      replyText: '## Summary\nRead evaluator source.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git push origin main',
          started: true,
          completed: true,
          exitCode: 1,
          output:
            'To github.com:org/repo.git\n ! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs\n',
        },
        {
          toolName: 'read_file',
          title: 'Read test fixture',
          started: true,
          completed: true,
          output: 'Everything up-to-date\n   068cda1..abcdef1  main -> main\n',
        },
      ],
    });
    expect(readFileAfterRejection.outcome).toBe('failed');
    expect(readFileAfterRejection.errorCategory).toBe('git_push_rejected');

    const malformedJsonFallback = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-BADJSON',
      taskTitle: 'Push main',
      replyText: '## Summary\nPush failed.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git push origin main',
          started: true,
          completed: true,
          exitCode: 1,
          output: '{"output": "truncated ! [rejected] main -> main (non-fast-forward)',
        },
      ],
    });
    expect(malformedJsonFallback.outcome).toBe('failed');
    expect(malformedJsonFallback.errorCategory).toBe('git_push_rejected');
  });

  it('ignores push rejection text returned by non-command tools like read_file', () => {
    const sampleRejection =
      '! [re' +
      'jected] main -> main (non-fast-forward)\n' +
      'error: failed to push ' +
      'some refs to origin';
    const decision = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-READFILE',
      taskTitle: 'Inspect push evaluator source',
      replyText: '## Summary\nRead source file without running git push.',
      toolExecutions: [
        {
          toolName: 'read_file',
          started: true,
          completed: true,
          isError: false,
          output: sampleRejection,
        },
      ],
    });
    expect(decision.outcome).toBe('done');
    expect(decision.errorCategory).not.toBe('git_push_rejected');
    expect(decision.hasExternalSideEffect).toBe(false);
  });

  it('ignores non-command allowlist misses (read_symbol, code_outline, call_mcp_tool, orc_*) and explicit non-push commands', () => {
    const sampleRejection =
      '! [re' +
      'jected] main -> main (non-fast-forward)\n' +
      'error: failed to push ' +
      'some refs to origin';

    // Non-command tools outside old blacklist
    for (const toolName of ['read_symbol', 'code_outline', 'call_mcp_tool', 'orc_task_list', 'task_get_output']) {
      const outcome = evaluateWorkerOutcome({
        taskKey: `ISSUE-12-NONCMD-${toolName}`,
        taskTitle: 'Inspect repository',
        replyText: '## Summary\nInspected data.',
        toolExecutions: [
          {
            toolName,
            title: 'Inspect git push code',
            started: true,
            completed: true,
            exitCode: 0,
            output: sampleRejection,
          },
        ],
      });
      expect(outcome.outcome, toolName).toBe('done');
      expect(outcome.errorCategory, toolName).not.toBe('git_push_rejected');
      expect(outcome.hasExternalSideEffect, toolName).toBe(false);
    }

    // Explicit non-push shell commands (exit 0 or exit 1) must not raise git_push_rejected
    for (const [cmd, exitCode] of [
      ['git diff HEAD', 0],
      ['tail -n 20 tests/s231.test.ts', 0],
      ['cat docs/push-notes.md', 0],
      ['npx vitest run tests/s231.test.ts', 1],
    ] as const) {
      const outcome = evaluateWorkerOutcome({
        taskKey: 'ISSUE-12-NONPUSH',
        taskTitle: 'Run non-push command',
        replyText: '## Summary\nRan inspection command.',
        toolExecutions: [
          {
            toolName: 'run_command',
            command: cmd,
            started: true,
            completed: true,
            exitCode,
            output: sampleRejection,
          },
        ],
      });
      expect(outcome.outcome, cmd).toBe('done');
      expect(outcome.errorCategory, cmd).not.toBe('git_push_rejected');
      expect(outcome.hasExternalSideEffect, cmd).toBe(false);
    }

    // Command tool with missing exec.command and exitCode 0 must not trigger git_push_rejected
    const missingCmdOk = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-NOCMD-OK',
      taskTitle: 'Inspect log',
      replyText: '## Summary\nReviewed log text.',
      toolExecutions: [
        {
          toolName: 'run_command',
          title: 'Show output',
          started: true,
          completed: true,
          exitCode: 0,
          output: sampleRejection,
        },
      ],
    });
    expect(missingCmdOk.outcome).toBe('done');
    expect(missingCmdOk.errorCategory).not.toBe('git_push_rejected');

    // Explicit non-push command with push-success-like text must NOT clear unresolvedPushRejection
    const catAfterRejection = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-CAT-AFTER-REJ',
      taskTitle: 'Push main',
      replyText: '## Summary\nRead log after failed push.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git push origin main',
          started: true,
          completed: true,
          exitCode: 1,
          output: sampleRejection,
        },
        {
          toolName: 'run_command',
          command: 'cat /tmp/old-push.log',
          started: true,
          completed: true,
          exitCode: 0,
          output: 'To github.com:org/repo.git\n   068cda1..abcdef1  main -> main\nEverything up-to-date\n',
        },
      ],
    });
    expect(catAfterRejection.outcome).toBe('failed');
    expect(catAfterRejection.errorCategory).toBe('git_push_rejected');
  });

  it('unwraps truncated JSON (>4000 chars, missing closing quote/brace) and preserves line-start headers', () => {
    const padding = 'x'.repeat(4100);
    const truncatedSuccess =
      '{"output":"Command exited with code 128.\\n\\nTo github.com:org/repo.git\\n   068cda1..abcdef1  main -> main\\n=== \\"STATUS\\" ===\\npath\\\\dir\\n' +
      padding;

    const compoundSuccess = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-TRUNC-OK',
      taskTitle: 'Push main and verify',
      replyText: '## Summary\nPushed cleanly before trailing status failure.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git push origin main && git status -sb',
          started: true,
          completed: true,
          exitCode: 128,
          output: truncatedSuccess,
        },
      ],
    });
    expect(compoundSuccess.outcome).toBe('done');
    expect(compoundSuccess.errorCategory).not.toBe('git_push_rejected');

    const truncatedFetch =
      '{"stdout":"From github.com:org/repo\\n   068cda1..abcdef1  main -> origin/main\\n' +
      padding;
    const rejText =
      '! [re' +
      'jected] main -> main (non-fast-forward)\n' +
      'error: failed to push ' +
      'some refs';
    const fetchDoesNotClear = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-TRUNC-FETCH',
      taskTitle: 'Push main',
      replyText: '## Summary\nFetched after rejection.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git push origin main',
          started: true,
          completed: true,
          exitCode: 1,
          output: rejText,
        },
        {
          toolName: 'run_command',
          title: 'Sync refs',
          started: true,
          completed: true,
          exitCode: 0,
          output: truncatedFetch,
        },
      ],
    });
    expect(fetchDoesNotClear.outcome).toBe('failed');
    expect(fetchDoesNotClear.errorCategory).toBe('git_push_rejected');

    // Truncated JSON stderr with escaped rejection still reports clean unwrapped text
    const truncatedStderrRej =
      '{"stderr":"To github.com:org/repo.git\\n ' +
      '! [re' +
      'jected] main -> main (non-fast-forward)\\n' +
      'error: failed to push ' +
      'some refs\\n' +
      padding;
    const stderrUnwrapped = evaluateWorkerOutcome({
      taskKey: 'ISSUE-12-TRUNC-STDERR',
      taskTitle: 'Push main',
      replyText: '## Summary\nPush failed.',
      toolExecutions: [
        {
          toolName: 'run_command',
          command: 'git push origin main',
          started: true,
          completed: true,
          exitCode: 1,
          output: truncatedStderrRej,
        },
      ],
    });
    expect(stderrUnwrapped.outcome).toBe('failed');
    expect(stderrUnwrapped.errorCategory).toBe('git_push_rejected');
    expect(stderrUnwrapped.reason).not.toContain('{"stderr"');
    expect(stderrUnwrapped.reason).toContain('\n');
  });
});
