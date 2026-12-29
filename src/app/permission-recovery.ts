import type { HarnessEvent } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../adapters/harnix/bridge.js';
import {
  classifyReadOnlyShellCommand,
  extractShellCommandFromRequest,
} from '../domain/readonly-shell.js';
import { detectEmptyOrInterruptedTurn } from '../domain/work-session-state-machine.js';
import type {
  DeniedPermissionRecord,
  SendMessageOptions,
  SendMessageResult,
} from './chat-service.js';
import { redactSensitiveText } from './issue-log-service.js';

export const DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES = 1;

function sanitizeSummary(text: string): string {
  const clean = redactSensitiveText(text)
    .replace(
      /((?:token|secret|password|passwd|api[_-]?key)(?:\s*[:=]\s*|\s+))(?:"[^"]*"|'[^']*'|\S+)/giu,
      '$1[REDACTED]',
    )
    .replace(/\s+/gu, ' ')
    .trim();
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
}

export function denialFingerprint(denied: readonly DeniedPermissionRecord[]): string {
  return denied
    .slice(0, 3)
    .map((d) =>
      [
        d.toolName ?? '',
        d.commandSummary ?? d.toolTitle ?? '',
        d.reason ?? '',
      ]
        .join('|')
        .toLowerCase(),
    )
    .join(';;');
}

function summarizeSingleDenial(d: DeniedPermissionRecord): string {
  return d.commandSummary || d.toolTitle || d.toolName || d.reason || 'permission_denied';
}

export function buildReadOnlyDenialRecoveryPrompt(
  denied: readonly DeniedPermissionRecord[],
  fallbackReason: string,
): string {
  const lines: string[] = [
    '上轮被拒命令或工具摘要（仅作记录，切勿重试执行）：',
    `- ${fallbackReason}`,
  ];

  const diagnosticHints: string[] = [];
  for (const d of denied.slice(0, 3)) {
    if (d.commandSummary) {
      const check = classifyReadOnlyShellCommand(d.commandSummary);
      if (!check.allowed && check.detail) {
        diagnosticHints.push(`拦截原因：${check.detail}`);
      }
    }
  }
  if (diagnosticHints.length > 0) {
    lines.push(...[...new Set(diagnosticHints)].map((h) => `- ${h}`));
  }

  lines.push(
    '保持原只读权限继续完成任务，严禁重试被拒命令。',
    '可用方式：优先使用 `read_file`；若需 shell，仅使用白名单只读命令（如 `cd <dir> && ...`、`find <dir> -type f`、`rg`/`grep`、`ls`、`git -C <dir> status/log/diff/show`、`wc`/`head`/`tail`/`sort`/`sed -n`），禁止写操作、`$()`/反引号/`$VAR`、非 `2>/dev/null` 重定向及当前目录裸通配符（通配符请加路径前缀如 `./*.ts` 或放在 `--` 之后）。',
    '若仍受限，请直接基于已有证据完整作答并说明缺口，切勿空回复结束。',
  );
  return lines.join('\n');
}

function formatFinalRecoveryFailure(
  latestReason: string,
  firstDenialSummary: string | undefined,
  denialTurns: number,
): string {
  if (denialTurns <= 1 || !firstDenialSummary) {
    return latestReason;
  }
  const clippedFirst =
    firstDenialSummary.length > 80 ? `${firstDenialSummary.slice(0, 79)}…` : firstDenialSummary;
  return `${latestReason}（自动续跑失败，共 ${denialTurns} 次权限拦截；首次：${clippedFirst}）`;
}

export interface ChatPermissionRecoveryOptions {
  readonly maxRecoveries?: number;
  readonly signal?: AbortSignal;
}

export interface ChatPermissionRecoveryResult {
  readonly result: SendMessageResult;
  readonly emptyOrInterrupted: ReturnType<typeof detectEmptyOrInterruptedTurn>;
  readonly failureReason?: string;
  readonly recoveries: number;
}

export async function runChatWithPermissionRecovery(
  sendMessage: (opts: SendMessageOptions) => Promise<SendMessageResult>,
  baseOptions: SendMessageOptions,
  options: ChatPermissionRecoveryOptions = {},
): Promise<ChatPermissionRecoveryResult> {
  const maxRecoveries = Math.max(0, options.maxRecoveries ?? DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES);
  const seenFingerprints = new Set<string>();
  let recoveries = 0;
  let firstDenialSummary: string | undefined;
  let recoveryInput: string | undefined;

  while (true) {
    const result = await sendMessage(
      recoveryInput
        ? {
            ...baseOptions,
            skipUserMessagePersist: true,
            skipEmptyAssistantMessagePersist: true,
            input: recoveryInput,
          }
        : {
            ...baseOptions,
            skipEmptyAssistantMessagePersist: true,
          },
    );

    const emptyOrInterrupted = detectEmptyOrInterruptedTurn({
      ...(result.stopReason ? { stopReason: result.stopReason } : {}),
      replyContent: result.reply.content,
      ...(result.deniedPermissions ? { deniedPermissions: result.deniedPermissions } : {}),
    });

    if (
      !emptyOrInterrupted ||
      options.signal?.aborted ||
      emptyOrInterrupted.code !== 'empty_output_after_permission_denial'
    ) {
      if (!emptyOrInterrupted) {
        return { result, emptyOrInterrupted: null, recoveries };
      }
      const failureReason =
        recoveries > 0 && emptyOrInterrupted.code !== 'interrupted'
          ? formatFinalRecoveryFailure(emptyOrInterrupted.reason, firstDenialSummary, recoveries + 1)
          : emptyOrInterrupted.reason;
      return { result, emptyOrInterrupted, failureReason, recoveries };
    }

    const denied = result.deniedPermissions ?? [];
    if (!firstDenialSummary) {
      firstDenialSummary =
        denied.length > 0 ? summarizeSingleDenial(denied[0]!) : emptyOrInterrupted.reason;
    }

    const fp = denialFingerprint(denied);
    const isRepeat = fp.length > 0 && seenFingerprints.has(fp);
    if (recoveries >= maxRecoveries || isRepeat) {
      const failureReason = formatFinalRecoveryFailure(
        emptyOrInterrupted.reason,
        firstDenialSummary,
        recoveries + 1,
      );
      return { result, emptyOrInterrupted, failureReason, recoveries };
    }

    if (fp.length > 0) seenFingerprints.add(fp);
    recoveries += 1;
    recoveryInput = buildReadOnlyDenialRecoveryPrompt(denied, emptyOrInterrupted.reason);
  }
}

export interface BridgePermissionRecoveryOptions {
  readonly maxRecoveries?: number;
}

/**
 * Executes a direct `bridge.execute(...)` call (used by DelegationService, Council, and ReviewService)
 * with automatic empty-turn permission-denial detection and bounded same-session recovery.
 * Throws a clear Error if the turn remains empty after permission denial instead of silently
 * returning empty text as a successful result.
 */
export async function executeBridgeWithPermissionRecovery(
  bridge: AgentExecutionPort,
  baseRequest: ExecuteAgentRequest,
  options: BridgePermissionRecoveryOptions = {},
): Promise<ExecuteAgentResponse> {
  const maxRecoveries = Math.max(0, options.maxRecoveries ?? DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES);
  const seenFingerprints = new Set<string>();
  const aggregatedWarnings: string[] = [];
  let recoveries = 0;
  let firstDenialSummary: string | undefined;
  let recoveryInput: string | undefined;
  let liveAcpSessionId = baseRequest.acpSessionId;

  while (true) {
    const toolMetaById = new Map<string, DeniedPermissionRecord>();
    const deniedPermissions: DeniedPermissionRecord[] = [];

    const wrappedOnEvent = async (event: HarnessEvent): Promise<void> => {
      if (event.type === 'agent.session_bound' && event.remoteSessionId) {
        liveAcpSessionId = event.remoteSessionId;
      } else if (event.type === 'tool.started') {
        if (!toolMetaById.has(event.toolCallId)) {
          toolMetaById.set(event.toolCallId, {
            requestId: event.toolCallId,
            toolName: event.toolName,
            ...(event.title ? { toolTitle: sanitizeSummary(event.title) } : {}),
          });
        }
      } else if (event.type === 'permission.requested') {
        const { request } = event;
        const command = extractShellCommandFromRequest(request);
        toolMetaById.set(request.requestId, {
          requestId: request.requestId,
          toolName: request.toolName,
          ...(request.title ? { toolTitle: sanitizeSummary(request.title) } : {}),
          ...(command ? { commandSummary: sanitizeSummary(command) } : {}),
        });
      } else if (event.type === 'permission.resolved' && event.decision.outcome === 'deny') {
        const meta = toolMetaById.get(event.requestId);
        deniedPermissions.push({
          ...(meta ?? { requestId: event.requestId }),
          ...(event.decision.reason ? { reason: event.decision.reason } : {}),
        });
      }
      if (baseRequest.onEvent) {
        await baseRequest.onEvent(event);
      }
    };

    const req: ExecuteAgentRequest = {
      ...baseRequest,
      ...(liveAcpSessionId ? { acpSessionId: liveAcpSessionId } : {}),
      ...(recoveryInput ? { input: recoveryInput } : {}),
      onEvent: wrappedOnEvent,
    };

    const response = await bridge.execute(req);
    if (response.remoteAcpSessionId) {
      liveAcpSessionId = response.remoteAcpSessionId;
    }
    for (const w of response.warnings) {
      if (!aggregatedWarnings.includes(w)) aggregatedWarnings.push(w);
    }

    const emptyOrInterrupted = detectEmptyOrInterruptedTurn({
      ...(response.result.stopReason ? { stopReason: response.result.stopReason } : {}),
      replyContent: response.result.text,
      ...(deniedPermissions.length > 0 ? { deniedPermissions } : {}),
    });

    if (!emptyOrInterrupted || emptyOrInterrupted.code !== 'empty_output_after_permission_denial') {
      // Preserve non-denial empty-text behavior for existing mock/unit tests that return { text: '' } without denials
      if (emptyOrInterrupted && deniedPermissions.length > 0 && !baseRequest.signal?.aborted) {
        throw new Error(
          formatFinalRecoveryFailure(emptyOrInterrupted.reason, firstDenialSummary, recoveries + 1),
        );
      }
      return {
        ...response,
        warnings: aggregatedWarnings,
      };
    }

    if (baseRequest.signal?.aborted) {
      return {
        ...response,
        warnings: aggregatedWarnings,
      };
    }

    if (!firstDenialSummary) {
      firstDenialSummary =
        deniedPermissions.length > 0
          ? summarizeSingleDenial(deniedPermissions[0]!)
          : emptyOrInterrupted.reason;
    }

    const fp = denialFingerprint(deniedPermissions);
    const isRepeat = fp.length > 0 && seenFingerprints.has(fp);
    if (recoveries >= maxRecoveries || isRepeat) {
      throw new Error(
        formatFinalRecoveryFailure(emptyOrInterrupted.reason, firstDenialSummary, recoveries + 1),
      );
    }

    if (fp.length > 0) seenFingerprints.add(fp);
    recoveries += 1;
    recoveryInput = buildReadOnlyDenialRecoveryPrompt(deniedPermissions, emptyOrInterrupted.reason);
  }
}
