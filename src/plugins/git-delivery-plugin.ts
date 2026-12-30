import {
  buildExactGitPushCommand,
  executeScopedGitPush,
  verifyGitPushPreExecution,
} from '../adapters/git/git-delivery-inspector.js';
import {
  selectMatchingGitPushScopeForToolArgs,
  type GitPushToolFilterArgs,
} from '../domain/git-delivery-scope.js';
import type { OrcApp } from '../app/orc-app.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

/**
 * Dedicated managed `git_push` plugin:
 * Executes authorized exact-SHA fast-forward pushes directly via Orc's `executeScopedGitPush`
 * (pre-check + `execFile('git', ['push', '--', remote, '<sha>:<fullRef>'])` + remote readback),
 * eliminating error-prone shell string assembly by `@helper` / workers.
 */
export function createGitDeliveryPlugin(app: OrcApp): AgentPlugin {
  return {
    id: 'git-delivery',
    name: 'Managed Git Delivery',
    description: 'Dedicated scope-bound git_push tool with pre-execution and remote readback verification',
    modes: ['work_session', 'task_worker'],

    createTools(ctx: AgentPluginContext): readonly RegisteredPluginTool[] {
      // Never expose write/publish tools to readonly workers or readonly permission contexts
      if (ctx.permissionMode === 'readonly') {
        return [];
      }

      const hasActivePushScope = Boolean(
        ctx.workSessionId &&
          app.turnDangerGrants.getActiveGitPushScopes(ctx.workSessionId).length > 0,
      );

      const gitPushTool: RegisteredPluginTool = {
        pluginId: 'git-delivery',
        tier: 'side_effect',
        exposureTier: ctx.mode === 'work_session' && !hasActivePushScope ? 'deferred' : 'core',
        name: 'git_push',
        description:
          'Execute an authorized exact-SHA fast-forward git push using the turn-bound delivery scope (runs pre-check, executes git push without shell chaining, and verifies remote readback).',
        parameters: {
          type: 'object',
          properties: {
            repo: {
              type: 'string',
              description: 'Optional repo name or path to disambiguate when multiple repos are authorized.',
            },
            repoRoot: {
              type: 'string',
              description: 'Optional absolute repository root path.',
            },
            sha: {
              type: 'string',
              description: 'Optional expected commit SHA (full or prefix) to verify against authorized scope.',
            },
            remote: {
              type: 'string',
              description: 'Optional expected remote name (e.g. origin).',
            },
            branch: {
              type: 'string',
              description: 'Optional expected target branch name (e.g. main).',
            },
            targetRef: {
              type: 'string',
              description: 'Optional explicit full target ref (e.g. refs/heads/main).',
            },
            dryRun: {
              type: 'boolean',
              description: 'When true, run pre-execution verification only without pushing.',
            },
          },
        },
        async execute(args) {
          const workSessionId = ctx.workSessionId;
          if (!workSessionId) {
            return {
              content: JSON.stringify({
                ok: false,
                error: 'git_push requires an active WorkSession context.',
              }),
              isError: true,
            };
          }

          const turnBlock = app.turnDangerGrants.getRemotePublishBlock(workSessionId);
          if (turnBlock) {
            return {
              content: JSON.stringify({
                ok: false,
                code: 'git_push_scope_violation',
                error: `${turnBlock.code}: ${turnBlock.reason}`,
              }),
              isError: true,
            };
          }

          const scopeError = app.turnDangerGrants.getGitPushScopeError(workSessionId);
          const scopes = app.turnDangerGrants.getTurnBoundGitPushScopes(workSessionId);
          if (scopes.length === 0) {
            return {
              content: JSON.stringify({
                ok: false,
                code: 'git_push_scope_unresolved',
                error:
                  scopeError ??
                  '当前回合没有已授权的推送范围（gitPushScope）。请先经用户明确确认推送目标。',
              }),
              isError: true,
            };
          }

          const repo = stringArg(args, 'repo');
          const repoRoot = stringArg(args, 'repoRoot');
          const sha = stringArg(args, 'sha');
          const remote = stringArg(args, 'remote');
          const branch = stringArg(args, 'branch');
          const targetRef = stringArg(args, 'targetRef');
          const filterArgs: GitPushToolFilterArgs = {
            ...(repo ? { repo } : {}),
            ...(repoRoot ? { repoRoot } : {}),
            ...(sha ? { sha } : {}),
            ...(remote ? { remote } : {}),
            ...(branch ? { branch } : {}),
            ...(targetRef ? { targetRef } : {}),
          };

          const selected = selectMatchingGitPushScopeForToolArgs(scopes, filterArgs);
          if (!selected.ok) {
            return {
              content: JSON.stringify({
                ok: false,
                code: 'push_scope_mismatch',
                error: selected.reason,
              }),
              isError: true,
            };
          }

          const scope = selected.scope;
          const command = buildExactGitPushCommand(scope);

          if (args['dryRun'] === true) {
            const preCheck = await verifyGitPushPreExecution(scope, {
              commandText: command,
              cwd: scope.repoRoot,
            });
            return {
              content: JSON.stringify({
                ok: preCheck.ok,
                dryRun: true,
                repoRoot: scope.repoRoot,
                repoName: scope.repoName,
                remoteName: scope.remoteName,
                targetFullRef: scope.targetFullRef,
                candidateSha: scope.candidateSha,
                expectedRemoteOldSha: scope.expectedRemoteOldSha,
                command,
                preCheck,
              }),
              isError: !preCheck.ok,
            };
          }

          const result = await executeScopedGitPush(scope, { commandText: command });
          return {
            content: JSON.stringify({
              ok: result.ok,
              pushed: result.pushed,
              readbackVerified: result.readbackVerified,
              repoRoot: scope.repoRoot,
              repoName: scope.repoName,
              remoteName: scope.remoteName,
              targetFullRef: scope.targetFullRef,
              candidateSha: scope.candidateSha,
              verifiedRemoteSha: result.postReadback?.ok
                ? result.postReadback.verifiedRemoteSha
                : undefined,
              command: result.command,
              preCheck: result.preCheck,
              ...(result.postReadback ? { postReadback: result.postReadback } : {}),
              ...(result.error ? { error: result.error } : {}),
            }),
            isError: !result.ok,
          };
        },
      };

      return [gitPushTool];
    },
  };
}
