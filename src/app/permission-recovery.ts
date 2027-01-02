import { inferToolKind, type HarnessEvent } from 'harnix';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../adapters/harnix/bridge.js';
import {
  classifyReadOnlyShellCommand,
  extractShellCommandFromRequest,
} from '../domain/readonly-shell.js';
import { extractCollapsedToolErrorLine } from '../domain/tool-error-summary.js';
import { redactPermissionSummary } from '../domain/types.js';
import {
  detectEmptyOrInterruptedTurn,
  isBenignReadOnlyShellDenial,
  isOnlyBenignReadOnlyShellDenials,
} from '../domain/work-session-state-machine.js';
import {
  computeRedactedReadOnlyDenyDetail,
  isReadOnlyGateDenialReason,
  type DeniedPermissionRecord,
  type SendMessageOptions,
  type SendMessageResult,
} from './chat-service.js';
import {
  buildToolErrorDedupeKey,
  classifyPermissionDenialCode,
  isExemptPermissionDenialReason,
  redactSensitiveText,
  type RuntimeErrorLogger,
} from './issue-log-service.js';

export const DEFAULT_MAX_PERMISSION_DENIAL_RECOVERIES = 3;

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
    if (d.denyDetail?.trim()) {
      diagnosticHints.push(`拦截原因：${d.denyDetail.trim()}`);
      continue;
    }
    if (
      d.commandSummary &&
      !d.commandSummary.endsWith('…') &&
      isReadOnlyGateDenialReason(d.reason)
    ) {
      const check = classifyReadOnlyShellCommand(d.commandSummary);
      if (!check.allowed && check.detail) {
        const redacted = redactPermissionSummary(check.detail);
        if (redacted) {
          diagnosticHints.push(`拦截原因：${redacted}`);
        }
      }
    }
  }
  if (diagnosticHints.length > 0) {
    lines.push(...[...new Set(diagnosticHints)].map((h) => `- ${h}`));
  }

  lines.push(
    '保持原只读权限继续完成任务，严禁重试被拒命令。',
    '可用方式：优先使用 `read_file` / `code_outline` / `read_symbol`；若需 shell，仅使用白名单只读命令（如 `cd <dir> && ...`、`find <dir> -type f`、`rg`/`grep`、`ls`、`git -C <dir> status/log/diff/show`、`wc`/`head`/`tail`/`sort`/`sed -n`）。搜索以 `-` 开头的模式请使用 `rg -- \'<pattern>\'` 或 `rg -e \'<pattern>\'`；禁止写操作、`$()`/反引号/`$VAR`、非 `2>/dev/null` 重定向及当前目录裸通配符（通配符请加路径前缀如 `./*.ts` 或放在 `--` 之后）。',
    '若仍受限，请直接基于已有证据完整作答并说明缺口，切勿空回复结束。',
  );
  return lines.join('\n');
}

function extractLatestDenyDetail(denied: readonly DeniedPermissionRecord[]): string | undefined {
  for (let i = denied.length - 1; i >= 0; i -= 1) {
    const detail = denied[i]?.denyDetail?.trim();
    if (detail) return detail;
  }
  return undefined;
}

function formatFinalRecoveryFailure(
  latestReason: string,
  firstDenialSummary: string | undefined,
  denialTurns: number,
  latestDenyDetail?: string,
): string {
  const detail = latestDenyDetail?.trim();
  const hasMultiTurnSuffix = denialTurns > 1 && Boolean(firstDenialSummary);
  if (!hasMultiTurnSuffix) {
    return detail ? `${latestReason}（拦截原因：${detail}）` : latestReason;
  }
  const clippedFirst =
    firstDenialSummary!.length > 80
      ? `${firstDenialSummary!.slice(0, 79)}…`
      : firstDenialSummary!;
  if (detail) {
    return `${latestReason}（拦截原因：${detail}；自动续跑失败，共 ${denialTurns} 次权限拦截；首次：${clippedFirst}）`;
  }
  return `${latestReason}（自动续跑失败，共 ${denialTurns} 次权限拦截；首次：${clippedFirst}）`;
}

export interface ChatPermissionRecoveryOptions {
  readonly maxRecoveries?: number;
  readonly signal?: AbortSignal;
  readonly issueLog?: RuntimeErrorLogger;
  readonly domainSlug?: string;
  /** Optional predicate to gate whether an empty turn after permission denials is eligible for auto-recovery. */
  readonly canRecover?: (denied: readonly DeniedPermissionRecord[]) => boolean;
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
  const preservedNonBenignDenials: DeniedPermissionRecord[] = [];
  const preservedDenialKeys = new Set<string>();
  let recoveries = 0;
  let firstDenialSummary: string | undefined;
  let recoveryInput: string | undefined;

  const recordNonBenignDenials = (denials?: readonly DeniedPermissionRecord[]): void => {
    if (!denials || denials.length === 0) return;
    for (const d of denials) {
      if (isBenignReadOnlyShellDenial(d)) continue;
      const key = `${d.toolName ?? ''}|${d.commandSummary ?? ''}|${d.toolTitle ?? ''}|${d.reason ?? ''}`;
      if (preservedDenialKeys.has(key)) continue;
      preservedDenialKeys.add(key);
      preservedNonBenignDenials.push(d);
    }
  };

  const withPreservedDenials = (res: SendMessageResult): SendMessageResult => {
    if (preservedNonBenignDenials.length === 0) return res;
    const current = res.deniedPermissions ?? [];
    const merged: DeniedPermissionRecord[] = [...preservedNonBenignDenials];
    const seen = new Set(preservedDenialKeys);
    for (const d of current) {
      const key = `${d.toolName ?? ''}|${d.commandSummary ?? ''}|${d.toolTitle ?? ''}|${d.reason ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(d);
    }
    return { ...res, deniedPermissions: merged };
  };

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

    recordNonBenignDenials(result.deniedPermissions);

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
      const finalResult = withPreservedDenials(result);
      if (!emptyOrInterrupted) {
        return { result: finalResult, emptyOrInterrupted: null, recoveries };
      }
      const denied = finalResult.deniedPermissions ?? [];
      const latestDenyDetail = extractLatestDenyDetail(denied);
      const failureReason =
        (recoveries > 0 && emptyOrInterrupted.code !== 'interrupted') ||
        emptyOrInterrupted.code === 'empty_output_after_permission_denial'
          ? formatFinalRecoveryFailure(
              emptyOrInterrupted.reason,
              firstDenialSummary,
              recoveries + 1,
              latestDenyDetail,
            )
          : emptyOrInterrupted.reason;
      return { result: finalResult, emptyOrInterrupted, failureReason, recoveries };
    }

    const denied = result.deniedPermissions ?? [];
    if (!firstDenialSummary) {
      firstDenialSummary =
        denied.length > 0 ? summarizeSingleDenial(denied[0]!) : emptyOrInterrupted.reason;
    }

    const recoveryAllowed = options.canRecover
      ? options.canRecover(denied)
      : isOnlyBenignReadOnlyShellDenials(denied);
    const fp = denialFingerprint(denied);
    const isRepeat = fp.length > 0 && seenFingerprints.has(fp);
    if (!recoveryAllowed || recoveries >= maxRecoveries || isRepeat) {
      const finalResult = withPreservedDenials(result);
      const failureReason = formatFinalRecoveryFailure(
        emptyOrInterrupted.reason,
        firstDenialSummary,
        recoveries + 1,
        extractLatestDenyDetail(finalResult.deniedPermissions ?? denied),
      );
      options.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'permission',
        code: 'PERMISSION_RECOVERY_EXHAUSTED',
        message: failureReason,
        ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
        sessionId: baseOptions.sessionId,
        ...(baseOptions.workSessionId ? { workSessionId: baseOptions.workSessionId } : {}),
        ...(baseOptions.sessionCode ? { workSessionCode: baseOptions.sessionCode } : {}),
        ...(baseOptions.taskKey ? { taskKey: baseOptions.taskKey } : {}),
        metadata: {
          recoveries,
          isRepeat,
          deniedCount: (finalResult.deniedPermissions ?? denied).length,
          ...(firstDenialSummary ? { firstDenialSummary } : {}),
        },
      });
      return { result: finalResult, emptyOrInterrupted, failureReason, recoveries };
    }

    if (fp.length > 0) seenFingerprints.add(fp);
    recoveries += 1;
    recoveryInput = buildReadOnlyDenialRecoveryPrompt(denied, emptyOrInterrupted.reason);
  }
}

export interface BridgePermissionRecoveryOptions {
  readonly maxRecoveries?: number;
  readonly issueLog?: RuntimeErrorLogger;
  readonly domainSlug?: string;
  readonly workSessionId?: string;
  readonly workSessionCode?: string;
  readonly taskKey?: string;
  readonly agentRef?: string;
  /** Optional predicate to gate whether an empty turn after permission denials is eligible for auto-recovery. */
  readonly canRecover?: (denied: readonly DeniedPermissionRecord[]) => boolean;
}

function isBridgeShellLikeTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (
    lower === 'run_command' ||
    lower === 'bash' ||
    lower === 'sh' ||
    lower === 'shell' ||
    lower === 'exec' ||
    lower === 'execute' ||
    lower === 'terminal'
  ) {
    return true;
  }
  return inferToolKind(toolName) === 'execute';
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
    const deniedToolCallIds = new Set<string>();

    const wrappedOnEvent = async (event: HarnessEvent): Promise<void> => {
      if (event.type === 'agent.session_bound' && event.remoteSessionId) {
        liveAcpSessionId = event.remoteSessionId;
      } else if (event.type === 'tool.started') {
        const rawCmd =
          event.input !== undefined
            ? extractShellCommandFromRequest({ input: event.input })
            : undefined;
        const existing = toolMetaById.get(event.toolCallId);
        toolMetaById.set(event.toolCallId, {
          ...(existing ?? { requestId: event.toolCallId }),
          toolName: event.toolName,
          ...(event.title ? { toolTitle: sanitizeSummary(event.title) } : {}),
          ...(rawCmd ? { commandSummary: sanitizeSummary(rawCmd) } : {}),
        });
      } else if (event.type === 'tool.completed') {
        if (event.isError && !deniedToolCallIds.has(event.toolCallId)) {
          const meta = toolMetaById.get(event.toolCallId);
          const toolName =
            meta?.toolName ??
            ('toolName' in event && typeof event.toolName === 'string'
              ? event.toolName
              : 'unknown');
          const rawContent = typeof event.content === 'string' ? event.content : '';
          const redactedContent = redactSensitiveText(rawContent);
          const summaryLine =
            extractCollapsedToolErrorLine(redactedContent, 240) ||
            redactedContent.trim().slice(0, 240);
          const isOffload = /main_session_offload_triggered/iu.test(rawContent);
          const isAbortedTool =
            Boolean(baseRequest.signal?.aborted) &&
            /\b(?:abort(?:ed)?|cancel(?:led|ed)?)\b/iu.test(summaryLine);
          if (!isOffload && !isAbortedTool) {
            const commandSummary = meta?.commandSummary;
            const isReadOnlyShellMsg = /Blocked non-readonly command in readonly mode/iu.test(
              rawContent,
            );
            if (isReadOnlyShellMsg) {
              const detailMatch = /Blocked non-readonly command in readonly mode:\s*(.+)$/iu.exec(
                redactedContent.trim(),
              );
              const extractedDetail = detailMatch?.[1]?.trim();
              deniedPermissions.push({
                requestId: event.toolCallId,
                toolName,
                ...(meta?.toolTitle ? { toolTitle: meta.toolTitle } : {}),
                ...(commandSummary ? { commandSummary } : {}),
                ...(extractedDetail
                  ? { denyDetail: redactPermissionSummary(extractedDetail) }
                  : {}),
                reason: 'readonly_shell_denied',
              });
              options.issueLog?.recordRuntimeError({
                level: 'warn',
                source: 'permission',
                code: 'READONLY_SHELL_BLOCKED',
                message: summaryLine || `Read-only shell blocked tool '${toolName}'`,
                ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
                sessionId: baseRequest.sessionId,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                ...(options.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
                ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                ...(options.agentRef ? { agentRef: options.agentRef } : {}),
                ...(baseRequest.binding.model ? { model: baseRequest.binding.model } : {}),
                dedupeKey: buildToolErrorDedupeKey(
                  baseRequest.sessionId,
                  toolName,
                  commandSummary || summaryLine,
                ),
                metadata: {
                  toolCallId: event.toolCallId,
                  toolName,
                  ...(commandSummary ? { command: commandSummary } : {}),
                  ...(summaryLine ? { errorSummary: summaryLine } : {}),
                },
              });
            } else if (isBridgeShellLikeTool(toolName)) {
              const timedOut = /\btimed?\s*out\b/iu.test(rawContent);
              options.issueLog?.recordRuntimeError({
                level: 'error',
                source: 'command',
                code: timedOut ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED',
                message: commandSummary
                  ? `${summaryLine || 'Command failed'} (${commandSummary})`
                  : summaryLine || `Command tool '${toolName}' failed`,
                ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
                sessionId: baseRequest.sessionId,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                ...(options.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
                ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                ...(options.agentRef ? { agentRef: options.agentRef } : {}),
                ...(baseRequest.binding.model ? { model: baseRequest.binding.model } : {}),
                dedupeKey: buildToolErrorDedupeKey(
                  baseRequest.sessionId,
                  toolName,
                  commandSummary || summaryLine,
                ),
                metadata: {
                  toolCallId: event.toolCallId,
                  toolName,
                  ...(commandSummary ? { command: commandSummary } : {}),
                  ...(summaryLine ? { errorSummary: summaryLine } : {}),
                },
              });
            } else {
              options.issueLog?.recordRuntimeError({
                level: 'error',
                source: 'tool',
                code: 'TOOL_FAILED',
                message: `Tool '${toolName}' failed: ${summaryLine || 'tool returned error'}`,
                ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
                sessionId: baseRequest.sessionId,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                ...(options.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
                ...(options.taskKey ? { taskKey: options.taskKey } : {}),
                ...(options.agentRef ? { agentRef: options.agentRef } : {}),
                ...(baseRequest.binding.model ? { model: baseRequest.binding.model } : {}),
                dedupeKey: buildToolErrorDedupeKey(
                  baseRequest.sessionId,
                  toolName,
                  summaryLine || toolName,
                ),
                metadata: {
                  toolCallId: event.toolCallId,
                  toolName,
                  ...(meta?.toolTitle ? { toolTitle: meta.toolTitle } : {}),
                  ...(summaryLine ? { errorSummary: summaryLine } : {}),
                },
              });
            }
          }
        }
      } else if (event.type === 'permission.requested') {
        const { request } = event;
        const command = extractShellCommandFromRequest(request);
        const denyDetail = computeRedactedReadOnlyDenyDetail(request);
        toolMetaById.set(request.requestId, {
          requestId: request.requestId,
          toolName: request.toolName,
          ...(request.title ? { toolTitle: sanitizeSummary(request.title) } : {}),
          ...(command ? { commandSummary: sanitizeSummary(command) } : {}),
          ...(denyDetail ? { denyDetail } : {}),
        });
      } else if (event.type === 'permission.resolved' && event.decision.outcome === 'deny') {
        const meta = toolMetaById.get(event.requestId);
        const reason = event.decision.reason;
        const { denyDetail, ...baseMeta } = meta ?? { requestId: event.requestId };
        const effectiveDenyDetail = isReadOnlyGateDenialReason(reason) ? denyDetail : undefined;
        deniedPermissions.push({
          ...baseMeta,
          ...(effectiveDenyDetail ? { denyDetail: effectiveDenyDetail } : {}),
          ...(reason ? { reason } : {}),
        });
        deniedToolCallIds.add(event.requestId);
        if (!isExemptPermissionDenialReason(reason)) {
          const code = classifyPermissionDenialCode(reason);
          const target =
            baseMeta.commandSummary || baseMeta.toolTitle || baseMeta.toolName || 'tool';
          options.issueLog?.recordRuntimeError({
            level: 'warn',
            source: 'permission',
            code,
            message: `Permission denied for '${target}' (${reason ?? 'denied'})${effectiveDenyDetail ? `: ${effectiveDenyDetail}` : ''}`,
            ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
            sessionId: baseRequest.sessionId,
            ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
            ...(options.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
            ...(options.taskKey ? { taskKey: options.taskKey } : {}),
            ...(options.agentRef ? { agentRef: options.agentRef } : {}),
            ...(baseRequest.binding.model ? { model: baseRequest.binding.model } : {}),
            dedupeKey: `perm:${baseRequest.sessionId}:${event.requestId}:${code}`,
            metadata: {
              requestId: event.requestId,
              ...(baseMeta.toolName ? { toolName: baseMeta.toolName } : {}),
              ...(baseMeta.toolTitle ? { toolTitle: baseMeta.toolTitle } : {}),
              ...(baseMeta.commandSummary ? { command: baseMeta.commandSummary } : {}),
              ...(reason ? { reason } : {}),
              ...(effectiveDenyDetail ? { denyDetail: effectiveDenyDetail } : {}),
            },
          });
        }
      }
      if (baseRequest.onEvent) {
        await baseRequest.onEvent(event);
      }
    };

    const req: ExecuteAgentRequest = {
      ...baseRequest,
      ...(liveAcpSessionId ? { acpSessionId: liveAcpSessionId } : {}),
      ...(recoveryInput ? { input: recoveryInput } : {}),
      ...(options.issueLog && !baseRequest.issueLog
        ? {
            issueLog: options.issueLog,
            logContext: {
              ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
              sessionId: baseRequest.sessionId,
              ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
              ...(options.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
              ...(options.taskKey ? { taskKey: options.taskKey } : {}),
              ...(options.agentRef ? { agentRef: options.agentRef } : {}),
              ...(baseRequest.binding.model ? { model: baseRequest.binding.model } : {}),
            },
          }
        : {}),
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
        const err = new Error(
          formatFinalRecoveryFailure(
            emptyOrInterrupted.reason,
            firstDenialSummary,
            recoveries + 1,
            extractLatestDenyDetail(deniedPermissions),
          ),
        );
        options.issueLog?.recordRuntimeError({
          level: 'warn',
          source: 'permission',
          code: 'PERMISSION_RECOVERY_EXHAUSTED',
          error: err,
          message: err.message,
          ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
          sessionId: baseRequest.sessionId,
          ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
          ...(options.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
          ...(options.taskKey ? { taskKey: options.taskKey } : {}),
          ...(options.agentRef ? { agentRef: options.agentRef } : {}),
          ...(baseRequest.binding.model ? { model: baseRequest.binding.model } : {}),
          metadata: {
            recoveries,
            deniedCount: deniedPermissions.length,
          },
        });
        throw err;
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

    const isReadOnlyRequest = baseRequest.binding.permissionMode === 'readonly';
    const recoveryAllowed = options.canRecover
      ? options.canRecover(deniedPermissions)
      : isReadOnlyRequest && isOnlyBenignReadOnlyShellDenials(deniedPermissions);
    const fp = denialFingerprint(deniedPermissions);
    const isRepeat = fp.length > 0 && seenFingerprints.has(fp);
    if (!recoveryAllowed || recoveries >= maxRecoveries || isRepeat) {
      const err = new Error(
        formatFinalRecoveryFailure(
          emptyOrInterrupted.reason,
          firstDenialSummary,
          recoveries + 1,
          extractLatestDenyDetail(deniedPermissions),
        ),
      );
      options.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'permission',
        code: 'PERMISSION_RECOVERY_EXHAUSTED',
        error: err,
        message: err.message,
        ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
        sessionId: baseRequest.sessionId,
        ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
        ...(options.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
        ...(options.taskKey ? { taskKey: options.taskKey } : {}),
        ...(options.agentRef ? { agentRef: options.agentRef } : {}),
        ...(baseRequest.binding.model ? { model: baseRequest.binding.model } : {}),
        metadata: {
          recoveries,
          isRepeat,
          deniedCount: deniedPermissions.length,
          ...(firstDenialSummary ? { firstDenialSummary } : {}),
        },
      });
      throw err;
    }

    if (fp.length > 0) seenFingerprints.add(fp);
    recoveries += 1;
    recoveryInput = buildReadOnlyDenialRecoveryPrompt(deniedPermissions, emptyOrInterrupted.reason);
  }
}
