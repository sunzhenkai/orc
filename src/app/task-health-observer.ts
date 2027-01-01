import type { HarnessLivenessInfo } from 'harnix';
import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { isSingleBindingRoleId, type RoleId } from '../domain/roles.js';
import type { AgentService } from './agent-service.js';
import type { DecisionService } from './decision-service.js';
import type { DomainService } from './domain-service.js';
import type { PromptService } from './prompt-service.js';
import type { RoleService } from './role-service.js';

export const ORC_HEALTH_OBSERVER_MARKER = '[orc:health-observer]';

const DEFAULT_INSPECT_TIMEOUT_MS = 15_000;
const INTERACTIVE_PROMPT_TEXT_RE =
  /\[[yY]\/[nN]\]|\([yY]\/[nN]\)|password\s*:|passphrase|confirm|press any key|continue connecting|\benter\b/iu;

export type TaskHealthVerdict = 'working' | 'waiting_input' | 'stuck';

export interface TaskStuckAssessment {
  readonly verdict: TaskHealthVerdict;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly reason: string;
  readonly suggestion: string;
  readonly source: 'llm' | 'heuristic';
  readonly inspectedAt: number;
  readonly silentMs: number;
}

export interface TaskHealthToolSnapshot {
  readonly name: string;
  readonly title?: string;
  readonly inputPreview?: string;
  readonly outputTail?: string;
  readonly status: 'running' | 'ok' | 'error';
  readonly durationMs?: number;
}

export interface TaskHealthSnapshot {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly cwd: string;
  readonly domainId: string;
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly liveness: HarnessLivenessInfo;
  readonly activeTool?: TaskHealthToolSnapshot;
  readonly recentTools: readonly TaskHealthToolSnapshot[];
  readonly partialTextTail?: string;
  readonly partialThinkingTail?: string;
}

export interface TaskHealthObserverOptions {
  readonly inspectTimeoutMs?: number;
  readonly decisions?: DecisionService;
  readonly roles?: RoleService;
  readonly prompts?: PromptService;
}

function formatDurationZh(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}分${sec}秒` : `${sec}秒`;
}

function clipInline(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Deterministic read-only fallback assessment used when no lightweight LLM provider is
 * configured or when the observer LLM call times out / fails. Never kills the task.
 */
export function assessTaskHealthHeuristic(snapshot: TaskHealthSnapshot): TaskStuckAssessment {
  const { liveness, activeTool } = snapshot;
  const silentStr = formatDurationZh(liveness.silentMs);
  const now = Date.now();

  if (!liveness.processAlive) {
    return {
      verdict: 'stuck',
      confidence: 'high',
      reason: 'ACP 子进程已退出，无响应',
      suggestion: '可取消后按 r 续跑',
      source: 'heuristic',
      inspectedAt: now,
      silentMs: liveness.silentMs,
    };
  }

  const blockedChild =
    liveness.blockedChildren?.find((c) => c.waitingForInput) ?? liveness.blockedChildren?.[0];
  const hasWaitingInputSignal = Boolean(
    liveness.waitingForInput || liveness.blockedChildren?.some((c) => c.waitingForInput),
  );
  const childIdle =
    liveness.childCpuActive !== undefined ? !liveness.childCpuActive : !liveness.cpuActive;
  const toolLabel = activeTool?.title
    ? `${activeTool.name}(${clipInline(activeTool.title, 40)})`
    : (activeTool?.name ?? liveness.activeTools?.[0] ?? '工具');

  if (hasWaitingInputSignal && childIdle && !liveness.stderrActive) {
    const childDesc = blockedChild
      ? `\`${clipInline(blockedChild.command, 56)}\` (PID ${blockedChild.pid}${blockedChild.stdinTty ? ` · ${blockedChild.stdinTty}` : ''})`
      : toolLabel;
    return {
      verdict: 'waiting_input',
      confidence: 'high',
      reason: `子进程疑似等待 PTY 交互输入：${childDesc}，已静默 ${silentStr}`,
      suggestion: '按 p 暂停并自动清理卡住子进程，再按 r 改用 --yes/-y 续跑',
      source: 'heuristic',
      inspectedAt: now,
      silentMs: liveness.silentMs,
    };
  }

  const promptInOutput = Boolean(
    (activeTool?.outputTail && INTERACTIVE_PROMPT_TEXT_RE.test(activeTool.outputTail)) ||
      (liveness.stderrTail && INTERACTIVE_PROMPT_TEXT_RE.test(liveness.stderrTail)),
  );
  if (promptInOutput && childIdle && !liveness.stderrActive) {
    const childNote = blockedChild
      ? `（子进程 ${clipInline(blockedChild.command, 44)} PID ${blockedChild.pid}）`
      : '';
    return {
      verdict: 'waiting_input',
      confidence: 'high',
      reason: `${toolLabel}${childNote} 命中交互确认提示且已静默 ${silentStr}`,
      suggestion: '按 p 暂停并自动清理卡住子进程，再按 r 改用 --yes/-y 续跑',
      source: 'heuristic',
      inspectedAt: now,
      silentMs: liveness.silentMs,
    };
  }

  if (liveness.status === 'process_active') {
    if (
      !liveness.cpuActive &&
      liveness.childCpuActive === false &&
      !liveness.stderrActive &&
      liveness.silentMs >= 240_000
    ) {
      const childDesc = blockedChild
        ? `子进程 \`${clipInline(blockedChild.command, 48)}\` (PID ${blockedChild.pid})`
        : `${liveness.childProcessCount ?? 1} 个子进程`;
      return {
        verdict: blockedChild ? 'waiting_input' : 'stuck',
        confidence: 'medium',
        reason: `${childDesc} 已静默 ${silentStr} 且无 CPU/stderr 活动，疑似阻塞`,
        suggestion: '可查看现场，确认卡住后按 p 暂停并自动清理子进程',
        source: 'heuristic',
        inspectedAt: now,
        silentMs: liveness.silentMs,
      };
    }

    const childNote =
      liveness.childProcessCount && liveness.childProcessCount > 0
        ? `仍有 ${liveness.childProcessCount} 个活跃子进程`
        : liveness.cpuActive
          ? 'CPU 仍在活跃计算'
          : 'stderr 仍有输出';
    return {
      verdict: 'working',
      confidence: 'medium',
      reason: `静默 ${silentStr}，但${childNote}`,
      suggestion: '建议继续等待',
      source: 'heuristic',
      inspectedAt: now,
      silentMs: liveness.silentMs,
    };
  }

  if (liveness.status === 'waiting_tool') {
    if (!childIdle || liveness.stderrActive) {
      return {
        verdict: 'working',
        confidence: 'medium',
        reason: `${toolLabel} 运行中（${silentStr}，进程仍在活动）`,
        suggestion: '建议继续等待',
        source: 'heuristic',
        inspectedAt: now,
        silentMs: liveness.silentMs,
      };
    }
    const waitingInput = (liveness.childProcessCount ?? 0) > 0;
    const childSuffix = blockedChild
      ? `（当前子进程：${clipInline(blockedChild.command, 44)} PID ${blockedChild.pid}）`
      : '';
    return {
      verdict: waitingInput ? 'waiting_input' : 'stuck',
      confidence: 'medium',
      reason: `${toolLabel} 已静默 ${silentStr} 且无 CPU/stderr 活动${waitingInput ? `，疑似等待交互或子进程阻塞${childSuffix}` : '，疑似挂起'}`,
      suggestion: '可查看现场，确认卡住后按 p 暂停（自动清理子进程）或 x 取消',
      source: 'heuristic',
      inspectedAt: now,
      silentMs: liveness.silentMs,
    };
  }

  const childSuffix = blockedChild
    ? `（子进程：${clipInline(blockedChild.command, 44)} PID ${blockedChild.pid}）`
    : '';
  return {
    verdict: 'stuck',
    confidence: 'medium',
    reason: `静默 ${silentStr} 且无活跃工具、子进程或 CPU 活动${childSuffix}${liveness.stderrTail ? `（stderr：${clipInline(liveness.stderrTail, 60)}）` : ''}`,
    suggestion: '建议人工确认，必要时按 p 暂停或 x 取消后按 r 续跑',
    source: 'heuristic',
    inspectedAt: now,
    silentMs: liveness.silentMs,
  };
}

function parseObserverLlmResponse(
  rawText: string,
  silentMs: number,
): TaskStuckAssessment | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
    const rawVerdict = typeof parsed['verdict'] === 'string' ? parsed['verdict'].trim().toLowerCase() : '';
    if (rawVerdict !== 'working' && rawVerdict !== 'waiting_input' && rawVerdict !== 'stuck') {
      return null;
    }
    const rawConf = typeof parsed['confidence'] === 'string' ? parsed['confidence'].trim().toLowerCase() : 'medium';
    const confidence: 'high' | 'medium' | 'low' =
      rawConf === 'high' || rawConf === 'low' ? rawConf : 'medium';
    const reason = typeof parsed['reason'] === 'string' ? clipInline(parsed['reason'], 120) : '';
    const suggestion =
      typeof parsed['suggestion'] === 'string' && parsed['suggestion'].trim()
        ? clipInline(parsed['suggestion'], 100)
        : rawVerdict === 'working'
          ? '建议继续等待'
          : rawVerdict === 'waiting_input'
            ? '按 p 暂停清理子进程后改用 --yes/-y 续跑'
            : '建议人工查看，必要时按 p 暂停或 x 取消';
    if (!reason) return null;
    return {
      verdict: rawVerdict,
      confidence,
      reason,
      suggestion,
      source: 'llm',
      inspectedAt: Date.now(),
      silentMs,
    };
  } catch {
    return null;
  }
}

/**
 * Read-only, non-destructive Agent health observer for silent / potentially stuck background tasks.
 *
 * Inspects OS process-tree telemetry, active/recent tool calls, stderr tail, and partial output
 * using a lightweight readonly LLM call (with guaranteed deterministic fallback) and produces
 * an advisory verdict (`working` | `waiting_input` | `stuck`). It NEVER aborts or kills tasks.
 */
export class TaskHealthObserver {
  private readonly inspectTimeoutMs: number;
  private readonly decisions: DecisionService | undefined;
  private readonly roles: RoleService | undefined;
  private readonly prompts: PromptService | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    options: TaskHealthObserverOptions = {},
  ) {
    this.inspectTimeoutMs = options.inspectTimeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS;
    this.decisions = options.decisions;
    this.roles = options.roles;
    this.prompts = options.prompts;
  }

  async inspect(snapshot: TaskHealthSnapshot, signal?: AbortSignal): Promise<TaskStuckAssessment> {
    const heuristic = assessTaskHealthHeuristic(snapshot);
    const lines: string[] = [
      `工作会话：${snapshot.sessionCode} — ${clipInline(snapshot.sessionTitle, 140)}`,
      `总运行时间：${formatDurationZh(snapshot.elapsedMs)} | 静默时长：${formatDurationZh(snapshot.liveness.silentMs)}`,
      `探活状态：${snapshot.liveness.status} | processAlive=${snapshot.liveness.processAlive} | childProcesses=${snapshot.liveness.childProcessCount ?? 'unknown'} | cpuActive=${Boolean(snapshot.liveness.cpuActive)} | childCpuActive=${snapshot.liveness.childCpuActive ?? 'unknown'} | stderrActive=${Boolean(snapshot.liveness.stderrActive)} | waitingForInput=${Boolean(snapshot.liveness.waitingForInput)}`,
    ];
    if (snapshot.liveness.blockedChildren && snapshot.liveness.blockedChildren.length > 0) {
      lines.push(
        '叶子/阻塞子进程：',
        ...snapshot.liveness.blockedChildren.map(
          (c) =>
            `- PID ${c.pid} [${c.state ?? '?'}${c.wchan ? `/${c.wchan}` : ''}${c.stdinTty ? ` tty=${c.stdinTty}` : ''}${c.waitingForInput ? ' WAITING_INPUT' : ''}]: ${clipInline(c.command, 120)}`,
        ),
      );
    }
    if (snapshot.activeTool) {
      lines.push(
        `当前运行中工具：${snapshot.activeTool.name}${snapshot.activeTool.title ? ` (${clipInline(snapshot.activeTool.title, 140)})` : ''}${snapshot.activeTool.inputPreview ? ` | 参数：${clipInline(snapshot.activeTool.inputPreview, 180)}` : ''}`,
      );
      if (snapshot.activeTool.outputTail?.trim()) {
        lines.push(`运行中工具输出尾部：\n${snapshot.activeTool.outputTail.trim().slice(-400)}`);
      }
    }
    if (snapshot.recentTools.length > 0) {
      lines.push(
        '最近工具轨迹：',
        ...snapshot.recentTools.slice(-8).map((t) => {
          const dur = t.durationMs !== undefined ? ` ${formatDurationZh(t.durationMs)}` : '';
          return `- [${t.status}] ${t.name}${t.title ? `: ${clipInline(t.title, 80)}` : ''}${dur}`;
        }),
      );
    }
    if (snapshot.liveness.stderrTail) {
      lines.push(`stderr 尾部：\n${snapshot.liveness.stderrTail.slice(-400)}`);
    }
    if (snapshot.partialTextTail?.trim()) {
      lines.push(`输出尾部：\n${snapshot.partialTextTail.trim().slice(-400)}`);
    } else if (snapshot.partialThinkingTail?.trim()) {
      lines.push(`思考尾部：\n${snapshot.partialThinkingTail.trim().slice(-400)}`);
    }

    if (this.decisions) {
      const ws = this.store.getWorkSessionById(snapshot.workSessionId);
      const transcript = ws ? this.store.getSession(ws.transcriptSessionId) : undefined;
      const outcome = await this.decisions.decideTaskHealth(
        {
          promptBody: lines.join('\n'),
          systemMarker: ORC_HEALTH_OBSERVER_MARKER,
          processAlive: snapshot.liveness.processAlive,
          heuristicFallback: {
            verdict: heuristic.verdict,
            confidence: heuristic.confidence,
            reason: heuristic.reason,
            suggestion: heuristic.suggestion,
          },
        },
        {
          domainId: snapshot.domainId,
          workSessionId: snapshot.workSessionId,
          ...(transcript ? { sessionId: transcript.id } : {}),
          ...(transcript?.binding ? { sessionBinding: transcript.binding } : {}),
          cwd: snapshot.cwd,
          timeoutMsOverride: this.inspectTimeoutMs,
          ...(signal ? { signal } : {}),
        },
      );
      const isLlm = outcome.source === 'decision_llm' || outcome.source === 'inherited_agent';
      return {
        verdict: outcome.result.verdict,
        confidence: outcome.result.confidence,
        reason: clipInline(outcome.result.reason, 120),
        suggestion: clipInline(outcome.result.suggestion, 100),
        source: isLlm ? 'llm' : 'heuristic',
        inspectedAt: Date.now(),
        silentMs: snapshot.liveness.silentMs,
      };
    }

    const domain = this.store.getDomainById(snapshot.domainId) ?? this.domains.resolve();
    let resolved: ReturnType<AgentService['resolveBinding']> | undefined;
    let effectiveReasoningEffort: NonNullable<ReturnType<AgentService['resolveBinding']>['binding']['reasoningEffort']> = 'low';
    let effectiveRoleId: RoleId = 'decider';
    try {
      if (this.roles) {
        const scenarioExec = this.roles.resolveScenarioExecution('task_health', {
          domain,
          callerPermissionMode: 'readonly',
          callerReasoningEffort: 'low',
        });
        if (scenarioExec.roleId !== 'council') {
          effectiveRoleId = scenarioExec.roleId;
        }
        if (!scenarioExec.inherited) {
          resolved = scenarioExec;
          effectiveReasoningEffort = scenarioExec.effectiveReasoningEffort;
        }
      }
      if (!resolved) {
        const activeProvider = this.agents.getActiveProvider();
        if (!activeProvider || !activeProvider.enabled) {
          return heuristic;
        }
        resolved = this.agents.resolveBinding({
          domain,
          overrideBinding: {
            harnessKind: 'native',
            providerId: activeProvider.id,
            model: activeProvider.defaultModel,
            permissionMode: 'readonly',
          },
          permissionModeOverride: 'readonly',
        });
      }
    } catch {
      return heuristic;
    }

    const baseSystemPrompt = [
      ORC_HEALTH_OBSERVER_MARKER,
      '你是 orc 的只读任务健康观察员。根据后台任务的实时探活遥测与最近工具轨迹，判断它是否真的卡住，仅给出供人工参考的结论（系统不会自动强杀任务）。',
      '只输出一个 JSON 对象：{"verdict":"working"|"waiting_input"|"stuck","confidence":"high"|"medium"|"low","reason":"不超过60字简体中文诊断原因","suggestion":"不超过40字建议操作"}',
      '判断原则：',
      '- 若 OS 探活已标出 waitingForInput=true 且 childCpuActive=false（叶子子进程在 PTY 读输入阻塞），应判 "waiting_input" 并在 reason 中明确指出具体阻塞子进程名与 PID；',
      '- 若正在跑大测试/构建/网络下载且子进程或 CPU 活跃，或刚启动耗时命令不久且无 PTY 阻塞，判 "working"；',
      '- 若命令疑似等待交互输入（如 [y/N]、确认提示、密码、pager）或工具长时间静默无子进程 CPU/stderr，判 "waiting_input" 或 "stuck"；',
      '- 若静默且无活跃工具、无子进程、无 CPU/stderr 活动，判 "stuck"。',
    ].join('\n');

    const legacyRoleOverride =
      this.roles && isSingleBindingRoleId(effectiveRoleId)
        ? this.roles.getConfig().roles[effectiveRoleId]?.systemPromptOverride?.trim()
        : undefined;
    const systemPrompt = this.prompts
      ? (() => {
          const afterRole = this.prompts.resolvePrompt({
            target: `role:${effectiveRoleId}`,
            domain,
            basePrompt: baseSystemPrompt,
            heading: '## Custom Role Guidance',
            ...(legacyRoleOverride ? { legacyRoleOverride } : {}),
          });
          const afterScenario = this.prompts.resolvePrompt({
            target: 'scenario:task_health',
            domain,
            basePrompt: afterRole.prompt,
          });
          const usedReplace =
            afterRole.globalOverride?.mode === 'replace' ||
            afterRole.domainOverride?.mode === 'replace' ||
            afterScenario.globalOverride?.mode === 'replace' ||
            afterScenario.domainOverride?.mode === 'replace';
          if (!usedReplace) return afterScenario.prompt;
          const safetyTail = [
            ORC_HEALTH_OBSERVER_MARKER,
            'Strict read-only & JSON contract: 只输出一个 JSON 对象：{"verdict":"working"|"waiting_input"|"stuck","confidence":"high"|"medium"|"low","reason":"不超过60字简体中文诊断原因","suggestion":"不超过40字建议操作"}',
          ].join('\n');
          return `${afterScenario.prompt}\n\n${safetyTail}`;
        })()
      : legacyRoleOverride
        ? `${baseSystemPrompt}\n\n## Custom Role Guidance\n${legacyRoleOverride}`
        : baseSystemPrompt;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(500, this.inspectTimeoutMs));
    timer.unref?.();
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const response = await this.bridge.execute({
        sessionId: `health_obs_${snapshot.workSessionId}_${Date.now()}`,
        cwd: snapshot.cwd,
        input: lines.join('\n'),
        systemPrompt,
        history: [],
        binding: {
          ...resolved.binding,
          permissionMode: 'readonly',
        },
        settings: resolved.settings,
        ...(resolved.provider ? { provider: resolved.provider } : {}),
        reasoningEffort: effectiveReasoningEffort,
        signal: controller.signal,
      });

      return parseObserverLlmResponse(response.result.text, snapshot.liveness.silentMs) ?? heuristic;
    } catch {
      return heuristic;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }
}
