import { execFile } from 'node:child_process';
import path from 'node:path';
import {
  RepoDeliveryLockTimeoutError,
  withRepoDeliveryLocks,
  type AcquireRepoDeliveryLockOptions,
} from '../adapters/git/delivery-lock.js';
import type { SessionQuickAction, WorkSession } from '../domain/types.js';
import type { SessionHandoffService } from './session-handoff-service.js';
import type { WorkSessionService } from './work-session-service.js';

export interface LocalDeliveryCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly notFound?: boolean;
}

export type LocalDeliveryCommandRunner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs?: number },
) => Promise<LocalDeliveryCommandResult>;

export type LocalDeliveryFailureStage =
  | 'validation'
  | 'git_status'
  | 'secret_scan'
  | 'git_push'
  | 'complete_session'
  | 'auto_wrap';

export interface LocalDeliveryRepoResult {
  readonly repoPath: string;
  readonly repoName: string;
  readonly branch: string;
  readonly scanner?: 'grepom' | 'gitleaks' | 'none';
  readonly pushed: boolean;
  readonly aheadCountBeforePush: number;
}

export interface LocalDeliveryExecutionResult {
  readonly ok: boolean;
  readonly stage?: LocalDeliveryFailureStage;
  readonly error?: string;
  readonly summary: string;
  readonly repos: readonly LocalDeliveryRepoResult[];
  readonly completedSession?: WorkSession;
  readonly autoWrapTriggered?: boolean;
}

export interface ExecuteLocalDeliveryOptions {
  readonly sessionRef: string;
  readonly action: SessionQuickAction;
  readonly handoffs: SessionHandoffService;
  readonly workSessions: WorkSessionService;
  readonly fallbackRepoPaths?: readonly string[];
  readonly note?: string;
  readonly runCommand?: LocalDeliveryCommandRunner;
  readonly deliveryLockOptions?: AcquireRepoDeliveryLockOptions;
  readonly triggerAutoWrap?: (session: WorkSession) => Promise<void> | void;
}

const GIT_CHECK_TIMEOUT_MS = 10_000;
const SECRET_SCAN_TIMEOUT_MS = 60_000;
const GIT_PUSH_TIMEOUT_MS = 60_000;

export const defaultLocalDeliveryCommandRunner: LocalDeliveryCommandRunner = (
  command,
  args,
  options,
) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const errObj = err as NodeJS.ErrnoException & { code?: string | number };
        if (errObj.code === 'ENOENT') {
          resolve({
            exitCode: 127,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? err.message),
            notFound: true,
          });
          return;
        }
        const exitCode = typeof errObj.code === 'number' ? errObj.code : 1;
        resolve({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? err.message),
        });
      },
    );
  });

function clipSnippet(raw: string, maxLen = 220): string {
  const clean = raw.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

interface VerifiedRepoPlan {
  readonly repoRoot: string;
  readonly repoName: string;
  readonly branch: string;
  readonly primaryRemote?: string;
  readonly hasUpstream: boolean;
  readonly aheadCountBeforePush: number;
}

/**
 * Deterministically executes a `local_delivery` quick action without waking any LLM:
 * 1. Verifies repo cleanliness, non-detached branch, and remote state across all target repos.
 * 2. Runs secret scan (`grepom scan -p <repo>` or `gitleaks detect --source <repo> --no-banner`
 *    if available) and fails closed on any non-zero exit / finding.
 * 3. Runs `git push` (NEVER `--force`).
 * 4. Marks handoff disposed and completes the work session.
 * 5. Optionally triggers post-completion unified wrap-up when `autoWrap` is enabled.
 */
export async function executeLocalDeliveryAction(
  options: ExecuteLocalDeliveryOptions,
): Promise<LocalDeliveryExecutionResult> {
  const run = options.runCommand ?? defaultLocalDeliveryCommandRunner;
  const dd = options.action.directDelivery;
  const doSecretScan = dd?.secretScan !== false;
  const doPush = dd?.push !== false;
  const doComplete = dd?.completeSession !== false;
  const doAutoWrap = Boolean(dd?.autoWrap ?? options.action.autoWrap);

  let workSession: WorkSession;
  try {
    workSession = options.workSessions.getWorkSession(options.sessionRef);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      stage: 'validation',
      error: `无法定位工作会话 ${options.sessionRef}：${msg}`,
      summary: `本地直执失败：${msg}`,
      repos: [],
    };
  }

  const rawRepoPaths =
    dd?.repoPaths && dd.repoPaths.length > 0
      ? dd.repoPaths
      : options.fallbackRepoPaths && options.fallbackRepoPaths.length > 0
        ? options.fallbackRepoPaths
        : workSession.cwd
          ? [workSession.cwd]
          : [];

  const uniqueRepoPaths: string[] = [];
  const seenPaths = new Set<string>();
  for (const raw of rawRepoPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seenPaths.has(resolved)) continue;
    seenPaths.add(resolved);
    uniqueRepoPaths.push(resolved);
  }

  if (uniqueRepoPaths.length === 0) {
    const error = '未指定可推送的本地仓库路径，请改用回复会话处理。';
    return {
      ok: false,
      stage: 'validation',
      error,
      summary: error,
      repos: [],
    };
  }

  // Phase 1: Verify cleanliness, branch, and remote state for ALL target repos before mutating.
  const verifiedPlans: VerifiedRepoPlan[] = [];
  for (const candidatePath of uniqueRepoPaths) {
    const topRes = await run('git', ['rev-parse', '--show-toplevel'], {
      cwd: candidatePath,
      timeoutMs: GIT_CHECK_TIMEOUT_MS,
    });
    if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
      const error = `路径 ${candidatePath} 不是有效的 Git 仓库，已中止直执；请改用回复会话处理。`;
      return { ok: false, stage: 'git_status', error, summary: error, repos: [] };
    }
    const repoRoot = path.resolve(topRes.stdout.trim());
    const repoName = path.basename(repoRoot);

    const statusRes = await run('git', ['status', '--porcelain=v1'], {
      cwd: repoRoot,
      timeoutMs: GIT_CHECK_TIMEOUT_MS,
    });
    if (statusRes.exitCode !== 0) {
      const detail = clipSnippet(statusRes.stderr || statusRes.stdout || 'git status 失败');
      const error = `无法检查仓库 ${repoName} 状态：${detail}。`;
      return { ok: false, stage: 'git_status', error, summary: error, repos: [] };
    }
    if (statusRes.stdout.trim().length > 0) {
      const error = `仓库 ${repoName} 存在未提交改动，已中止直执推送；请先处理工作区改动或改用回复会话。`;
      return { ok: false, stage: 'git_status', error, summary: error, repos: [] };
    }

    const branchRes = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoRoot,
      timeoutMs: GIT_CHECK_TIMEOUT_MS,
    });
    const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : '';
    if (!branch || branch === 'HEAD') {
      const error = `仓库 ${repoName} 处于游离 HEAD 状态，已中止直执推送；请改用回复会话处理。`;
      return { ok: false, stage: 'git_status', error, summary: error, repos: [] };
    }

    const remoteRes = await run('git', ['remote'], {
      cwd: repoRoot,
      timeoutMs: GIT_CHECK_TIMEOUT_MS,
    });
    const remotes =
      remoteRes.exitCode === 0
        ? remoteRes.stdout
            .split(/\r?\n/u)
            .map((r) => r.trim())
            .filter(Boolean)
        : [];
    const primaryRemote = remotes.includes('origin') ? 'origin' : remotes[0];
    if (doPush && !primaryRemote) {
      const error = `仓库 ${repoName} 未配置远端（remote），无法推送；请改用回复会话或选择保留本地。`;
      return { ok: false, stage: 'git_status', error, summary: error, repos: [] };
    }

    const upstreamRes = await run(
      'git',
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      { cwd: repoRoot, timeoutMs: GIT_CHECK_TIMEOUT_MS },
    );
    const hasUpstream = upstreamRes.exitCode === 0 && upstreamRes.stdout.trim().length > 0;
    let aheadCountBeforePush = 0;
    if (hasUpstream) {
      const aheadRes = await run('git', ['rev-list', '--count', '@{u}..HEAD'], {
        cwd: repoRoot,
        timeoutMs: GIT_CHECK_TIMEOUT_MS,
      });
      if (aheadRes.exitCode === 0) {
        aheadCountBeforePush = Number.parseInt(aheadRes.stdout.trim(), 10) || 0;
      }
    } else if (primaryRemote) {
      const remoteRef = `refs/remotes/${primaryRemote}/${branch}`;
      const verifyRes = await run('git', ['rev-parse', '--verify', '--quiet', remoteRef], {
        cwd: repoRoot,
        timeoutMs: GIT_CHECK_TIMEOUT_MS,
      });
      if (verifyRes.exitCode === 0) {
        const aheadRes = await run('git', ['rev-list', '--count', `${remoteRef}..HEAD`], {
          cwd: repoRoot,
          timeoutMs: GIT_CHECK_TIMEOUT_MS,
        });
        if (aheadRes.exitCode === 0) {
          aheadCountBeforePush = Number.parseInt(aheadRes.stdout.trim(), 10) || 0;
        }
      }
    }

    verifiedPlans.push({
      repoRoot,
      repoName,
      branch,
      ...(primaryRemote ? { primaryRemote } : {}),
      hasUpstream,
      aheadCountBeforePush,
    });
  }

  // Phase 2: Secret scan on ALL repos before any push (fail-closed on findings/errors).
  const scannerByRepo = new Map<string, 'grepom' | 'gitleaks' | 'none'>();
  if (doSecretScan) {
    for (const plan of verifiedPlans) {
      const grepomRes = await run('grepom', ['scan', '-p', plan.repoRoot], {
        cwd: plan.repoRoot,
        timeoutMs: SECRET_SCAN_TIMEOUT_MS,
      });
      if (!grepomRes.notFound) {
        if (grepomRes.exitCode !== 0) {
          const detail = clipSnippet(grepomRes.stderr || grepomRes.stdout || '发现疑似密钥或扫描失败');
          const error = `密钥扫描（grepom）在 ${plan.repoName} 拦截，已中止推送：${detail}。请排查后改用回复会话处理。`;
          return { ok: false, stage: 'secret_scan', error, summary: error, repos: [] };
        }
        scannerByRepo.set(plan.repoRoot, 'grepom');
        continue;
      }

      const gitleaksRes = await run(
        'gitleaks',
        ['detect', '--source', plan.repoRoot, '--no-banner'],
        {
          cwd: plan.repoRoot,
          timeoutMs: SECRET_SCAN_TIMEOUT_MS,
        },
      );
      if (!gitleaksRes.notFound) {
        if (gitleaksRes.exitCode !== 0) {
          const detail = clipSnippet(
            gitleaksRes.stderr || gitleaksRes.stdout || '发现疑似密钥或扫描失败',
          );
          const error = `密钥扫描（gitleaks）在 ${plan.repoName} 拦截，已中止推送：${detail}。请排查后改用回复会话处理。`;
          return { ok: false, stage: 'secret_scan', error, summary: error, repos: [] };
        }
        scannerByRepo.set(plan.repoRoot, 'gitleaks');
        continue;
      }

      scannerByRepo.set(plan.repoRoot, 'none');
    }
  }

  // Phase 3: Execute git push (NEVER --force) serialized by per-repo delivery lock (.git/.orc-delivery.lock).
  const repoResults: LocalDeliveryRepoResult[] = [];
  if (doPush) {
    let pushFailureResult: LocalDeliveryExecutionResult | undefined;
    try {
      await withRepoDeliveryLocks(
        verifiedPlans.map((p) => p.repoRoot),
        async () => {
          for (const plan of verifiedPlans) {
            const scanner = scannerByRepo.get(plan.repoRoot);
            const pushArgs = plan.hasUpstream
              ? ['push']
              : ['push', '-u', plan.primaryRemote!, plan.branch];
            const pushRes = await run('git', pushArgs, {
              cwd: plan.repoRoot,
              timeoutMs: GIT_PUSH_TIMEOUT_MS,
            });
            if (pushRes.exitCode !== 0) {
              const detail = clipSnippet(pushRes.stderr || pushRes.stdout || '远端拒绝推送');
              const error = `git push 在 ${plan.repoName}（${plan.branch}）失败：${detail}。可改用回复会话排查后重试。`;
              pushFailureResult = {
                ok: false,
                stage: 'git_push',
                error,
                summary: error,
                repos: repoResults,
              };
              return;
            }
            repoResults.push({
              repoPath: plan.repoRoot,
              repoName: plan.repoName,
              branch: plan.branch,
              ...(scanner ? { scanner } : {}),
              pushed: true,
              aheadCountBeforePush: plan.aheadCountBeforePush,
            });
          }
        },
        {
          owner: `session:${workSession.code}`,
          ...options.deliveryLockOptions,
        },
      );
    } catch (err) {
      const detail =
        err instanceof RepoDeliveryLockTimeoutError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      const error = `获取仓库交付锁失败，已中止推送：${detail}`;
      return {
        ok: false,
        stage: 'git_push',
        error,
        summary: error,
        repos: repoResults,
      };
    }
    if (pushFailureResult) {
      return pushFailureResult;
    }
  } else {
    for (const plan of verifiedPlans) {
      const scanner = scannerByRepo.get(plan.repoRoot);
      repoResults.push({
        repoPath: plan.repoRoot,
        repoName: plan.repoName,
        branch: plan.branch,
        ...(scanner ? { scanner } : {}),
        pushed: false,
        aheadCountBeforePush: plan.aheadCountBeforePush,
      });
    }
  }

  const pushedDesc = repoResults.map((r) => `${r.repoName}(${r.branch})`).join('、');
  const noteSuffix = options.note?.trim() ? `；备注：${options.note.trim()}` : '';
  const verificationSummary = doPush
    ? `本地直执交付完成：已完成密钥扫描并推送 ${pushedDesc}（未唤醒 LLM）${noteSuffix}`
    : `本地直执交付完成：${pushedDesc}（未唤醒 LLM）${noteSuffix}`;

  // Phase 4: Mark handoff disposed & complete work session.
  let completedSession: WorkSession = workSession;
  if (doComplete) {
    try {
      completedSession = options.handoffs.completeSessionFromMain(options.sessionRef, {
        verificationSummary,
        reason: 'Completed via zero-LLM local delivery action',
        actor: 'user',
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const error = `远端推送已成功（${pushedDesc}），但完结会话失败：${detail}`;
      return {
        ok: false,
        stage: 'complete_session',
        error,
        summary: error,
        repos: repoResults,
      };
    }
  } else {
    options.handoffs.dismissForSession(workSession.id, {
      kind: 'complete',
      label: options.action.label,
      detail: verificationSummary,
    });
  }

  // Phase 5: Optional post-completion unified wrap-up.
  let autoWrapTriggered = false;
  if (doAutoWrap && options.triggerAutoWrap) {
    try {
      await options.triggerAutoWrap(completedSession);
      autoWrapTriggered = true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const error = `推送与结单已成功（${pushedDesc}），但触发统一收尾失败：${detail}`;
      return {
        ok: false,
        stage: 'auto_wrap',
        error,
        summary: error,
        repos: repoResults,
        completedSession,
        autoWrapTriggered: false,
      };
    }
  }

  return {
    ok: true,
    summary: autoWrapTriggered ? `${verificationSummary}，已触发统一收尾` : verificationSummary,
    repos: repoResults,
    completedSession,
    autoWrapTriggered,
  };
}
