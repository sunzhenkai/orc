import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  formatTaskPolicyCompact,
  taskStatusToCheckpointStage,
  type Subtask,
  type Task,
  type TaskCheckpoint,
  type TaskHandoffDeliveryState,
  type TaskHandoffOutcome,
  type TaskHandoffSummarySource,
  type TaskHandoffView,
  type TaskTransitionActor,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { CheckpointService } from './checkpoint-service.js';
import type { DomainService } from './domain-service.js';
import type { PlannerService } from './planner-service.js';

export const ORC_HANDOFF_SUMMARIZER_MARKER = '[orc:handoff-summarizer]';

const DEFAULT_DISTILL_TIMEOUT_MS = 25_000;
const SHORT_PLAIN_REPLY_LIMIT = 260;
const HEURISTIC_MARKDOWN_MAX_CHARS = 2400;

export interface TaskHandoffServiceOptions {
  readonly distillTimeoutMs?: number;
}

export type TaskHandoffEvent =
  | { readonly kind: 'created'; readonly handoff: TaskHandoffView }
  | { readonly kind: 'updated'; readonly domainId: string; readonly ids: readonly string[] };

export interface RecordBackgroundFinishInput {
  readonly taskId: string;
  readonly turnOutcome: 'completed' | 'failed';
  readonly originSessionId?: string;
  readonly replyText?: string;
  readonly directSummary?: string;
  readonly directArtifacts?: readonly string[];
  readonly error?: string;
  readonly durationMs: number;
  readonly deliveryState?: TaskHandoffDeliveryState;
  readonly onDistillingStart?: () => void;
}

interface StructuredSummaryResult {
  readonly headline: string;
  readonly summaryMarkdown: string;
  readonly artifacts: readonly string[];
  readonly followUpHint: string;
  readonly summarySource: TaskHandoffSummarySource;
}

function stripMarkdownNoise(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/^\s*[-*•]\s+/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function clipText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function prepareStructuredMarkdownBody(raw: string, maxChars = HEURISTIC_MARKDOWN_MAX_CHARS): string {
  // Remove standalone ARTIFACTS/FILES/OUTPUTS metadata lines (already extracted to artifacts)
  const withoutArtifacts = raw
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !/^\s*(?:[-*]\s*)?(?:ARTIFACTS?|FILES?|OUTPUTS?|产物|变更文件)\s*[:：]\s*.+$/iu.test(line),
    )
    .join('\n');

  // Collapse oversized fenced code blocks while keeping short snippets intact
  const compactBlocks = withoutArtifacts.replace(
    /```([^\n]*)\n([\s\S]*?)```/gu,
    (_full, lang: string, body: string) => {
      const codeLines = body.replace(/\n$/u, '').split('\n');
      if (codeLines.length <= 12) {
        return `\`\`\`${lang}\n${codeLines.join('\n')}\n\`\`\``;
      }
      return `\`\`\`${lang}\n${codeLines.slice(0, 8).join('\n')}\n…（代码已折叠 ${codeLines.length - 8} 行，按 e 展开完整回复）\n\`\`\``;
    },
  );

  const normalized = compactBlocks
    .replace(/\r\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  if (normalized.length <= maxChars) return normalized;

  const slice = normalized.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf('\n');
  const cutAt = lastNewline >= Math.floor(maxChars * 0.65) ? lastNewline : maxChars;
  return `${slice.slice(0, cutAt).trimEnd()}\n\n…（内容较长已节选，按 e 查看完整回复）`;
}

function extractArtifactsFromText(text?: string): string[] {
  if (!text) return [];
  const artifacts = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\s*(?:[-*]\s*)?(?:ARTIFACTS?|FILES?|OUTPUTS?|产物|变更文件)\s*[:：]\s*(.+)$/iu.exec(
      line,
    );
    if (m?.[1]) {
      for (const piece of m[1].split(/[,;，；]/u)) {
        const cleaned = piece.replace(/[`'"]/gu, '').trim();
        if (cleaned && !/^(?:none|\(none\)|n\/a|null|无|-)$/iu.test(cleaned)) {
          artifacts.add(cleaned);
        }
      }
    }
  }
  return [...artifacts];
}

function extractSummarySection(text?: string): string | undefined {
  if (!text) return undefined;
  const m =
    /(?:^|\n)##?\s*(?:总结|摘要|结论|Summary|Result|Conclusion)\s*\n+([\s\S]{8,2200}?)(?:\n##?\s|$)/iu.exec(
      text,
    );
  return m?.[1]?.trim() || undefined;
}

function classifyHandoffOutcome(
  task: Task,
  turnOutcome: 'completed' | 'failed',
): TaskHandoffOutcome {
  if (turnOutcome === 'failed' || task.status === 'failed') return 'failed';
  if (task.status === 'blocked') return 'blocked';
  if (task.status === 'completed') return 'completed';
  return 'awaiting_action';
}

function defaultFollowUpHint(task: Task, outcome: TaskHandoffOutcome): string {
  if (outcome === 'failed') {
    return '执行失败：可在收件箱按 r 重试续跑、f 补充追问，或 c 交主会话排障。';
  }
  if (outcome === 'blocked') {
    return '任务受阻待拍板：可按 c 交主会话讨论，或 f 直接回复补充信息。';
  }
  if (outcome === 'completed') {
    return '任务已完成：可按 c 汇入主会话收口，或 m 标已读。';
  }
  if (task.status === 'plan_ready') {
    return '方案已就绪（任务未结束）：可按 v 查看/审批方案，或 c 交主会话对齐。';
  }
  return '本轮对话已结束（任务尚未完结）：可按 d 验收完成、f 原地追问、或 c 交主会话消化。';
}

export function formatOutcomeLabelZh(outcome: TaskHandoffOutcome, taskStatus: Task['status']): string {
  switch (outcome) {
    case 'completed':
      return '已完成';
    case 'failed':
      return '执行失败';
    case 'blocked':
      return '已阻塞';
    default:
      if (taskStatus === 'plan_ready') return '方案待审';
      if (taskStatus === 'paused') return '本轮暂停·待续';
      return '本轮结束·待处置';
  }
}

function formatStructuredMarkdown(parts: {
  readonly conclusion: string;
  readonly outputs?: readonly string[];
  readonly nextStep?: string;
}): string {
  const conclusion = parts.conclusion.trim();
  const blocks: string[] = [
    conclusion.includes('\n') ? `**结论**：\n\n${conclusion}` : `**结论**：${conclusion}`,
  ];
  const outputs = (parts.outputs ?? []).map((o) => o.trim()).filter(Boolean);
  if (outputs.length > 0) {
    if (outputs.length === 1) {
      blocks.push(`**关键产出**：${outputs[0]}`);
    } else {
      blocks.push(['**关键产出**：', ...outputs.slice(0, 10).map((o) => `- ${o}`)].join('\n'));
    }
  }
  if (parts.nextStep?.trim()) {
    blocks.push(`**需关注与下一步**：${parts.nextStep.trim()}`);
  }
  return blocks.join('\n\n');
}

function shouldUseLlmDistillation(
  outcome: TaskHandoffOutcome,
  rawText: string,
  subtasks: readonly Subtask[],
): boolean {
  if (subtasks.length >= 2) return true;
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (outcome === 'failed' && trimmed.length <= SHORT_PLAIN_REPLY_LIMIT) return false;
  if (trimmed.length > SHORT_PLAIN_REPLY_LIMIT) return true;
  if (/```/u.test(trimmed)) return true;
  if (/\n\|[^\n]+\|/u.test(trimmed)) return true;
  const headings = trimmed.match(/^#{1,4}\s+/gmu);
  if (headings && headings.length >= 2) return true;
  return false;
}

function parseLlmDistillationResponse(
  rawText: string,
): {
  readonly headline: string;
  readonly conclusion: string;
  readonly outputs?: readonly string[];
  readonly nextStep?: string;
} | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
      const headline = typeof parsed['headline'] === 'string' ? parsed['headline'].trim() : '';
      const conclusion =
        typeof parsed['conclusion'] === 'string' ? parsed['conclusion'].trim() : '';
      const outputs = Array.isArray(parsed['outputs'])
        ? parsed['outputs']
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
        : typeof parsed['outputs'] === 'string' && parsed['outputs'].trim()
          ? [parsed['outputs'].trim()]
          : [];
      const nextStep =
        typeof parsed['nextStep'] === 'string' && parsed['nextStep'].trim()
          ? parsed['nextStep'].trim()
          : undefined;
      if (headline && conclusion) {
        return {
          headline: clipText(headline, 110),
          conclusion: clipText(conclusion, 800),
          ...(outputs.length > 0 ? { outputs: outputs.slice(0, 10) } : {}),
          ...(nextStep ? { nextStep: clipText(nextStep, 500) } : {}),
        };
      }
    } catch {
      // Fall through to structured markdown check below
    }
  }

  // Accept clean non-JSON 3-section Chinese markdown if model followed prose form
  if (trimmed.includes('结论') && trimmed.length <= 2400 && !trimmed.includes('```')) {
    const firstLine = stripMarkdownNoise(trimmed.split(/\r?\n/u)[0] ?? trimmed).replace(
      /^结论[:：]\s*/u,
      '',
    );
    if (firstLine.length >= 4) {
      return {
        headline: clipText(firstLine, 110),
        conclusion: prepareStructuredMarkdownBody(trimmed, 1600),
      };
    }
  }

  return null;
}

/**
 * Owns the post-turn / post-run human-readable summary generation, persistent Task Inbox
 * (`task_handoffs`), non-blocking main-session digest packet building, and in-place quick
 * disposition helpers shared across TUI, REPL, CLI, and Orchestrator plugin tools.
 */
export class TaskHandoffService {
  private readonly listeners = new Set<(event: TaskHandoffEvent) => void>();
  private readonly distillTimeoutMs: number;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    private readonly planner: PlannerService,
    private readonly checkpoints: CheckpointService,
    options: TaskHandoffServiceOptions = {},
  ) {
    this.distillTimeoutMs = options.distillTimeoutMs ?? DEFAULT_DISTILL_TIMEOUT_MS;
  }

  subscribe(listener: (event: TaskHandoffEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: TaskHandoffEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt handoff persistence
      }
    }
  }

  private buildHeuristicSummary(
    task: Task,
    outcome: TaskHandoffOutcome,
    input: RecordBackgroundFinishInput,
    subtasks: readonly Subtask[],
    checkpoint: TaskCheckpoint | undefined,
  ): StructuredSummaryResult {
    const artifacts = new Set<string>([
      ...(input.directArtifacts ?? []),
      ...extractArtifactsFromText(input.replyText),
      ...extractArtifactsFromText(input.directSummary),
    ]);
    for (const sub of subtasks) {
      for (const a of sub.artifacts) {
        if (a.trim()) artifacts.add(a.trim());
      }
    }
    const artifactList = [...artifacts].slice(0, 12);
    const followUpHint = defaultFollowUpHint(task, outcome);

    if (outcome === 'failed') {
      const errMsg = clipText(input.error?.trim() || '后台执行发生未知错误', 220);
      const failedSubs = subtasks.filter((s) => s.status === 'failed');
      const outputs =
        failedSubs.length > 0
          ? failedSubs.map((s) => `[${s.key}] ${s.title}：${clipText(s.error ?? '失败', 100)}`)
          : undefined;
      return {
        headline: clipText(`执行失败：${errMsg}`, 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: `${task.code}（${task.title}）执行失败：${errMsg}`,
          ...(outputs ? { outputs } : {}),
          nextStep: followUpHint,
        }),
        artifacts: artifactList,
        followUpHint,
        summarySource: 'heuristic',
      };
    }

    if (outcome === 'blocked') {
      const blocker =
        checkpoint?.blockers[0] ||
        stripMarkdownNoise(input.replyText ?? '') ||
        '需要外部决策或补充信息后继续';
      return {
        headline: clipText(`受阻待确认：${blocker}`, 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: `${task.code}（${task.title}）当前受阻：${clipText(blocker, 220)}`,
          ...(artifactList.length > 0 ? { outputs: [`产物：${artifactList.join(', ')}`] } : {}),
          nextStep: checkpoint?.nextAction ? clipText(checkpoint.nextAction, 180) : followUpHint,
        }),
        artifacts: artifactList,
        followUpHint,
        summarySource: 'heuristic',
      };
    }

    // Completed or awaiting_action
    const outputs: string[] = [];
    if (subtasks.length > 0) {
      const doneCount = subtasks.filter(
        (s) => s.status === 'completed' || s.status === 'skipped',
      ).length;
      for (const sub of subtasks.slice(0, 10)) {
        const subDesc = sub.summary
          ? clipText(stripMarkdownNoise(sub.summary), 240)
          : sub.error
            ? `失败：${clipText(sub.error, 160)}`
            : sub.status;
        outputs.push(`[${sub.key}] ${sub.title} (${sub.status})：${subDesc}`);
      }
      if (artifactList.length > 0) {
        outputs.push(`涉及文件：${artifactList.slice(0, 10).join(', ')}`);
      }
      const conclusion =
        input.directSummary?.trim() ||
        task.verificationSummary?.trim() ||
        `已完成 ${doneCount}/${subtasks.length} 个子任务（当前状态：${task.status}）。`;
      const cleanConclusion = prepareStructuredMarkdownBody(conclusion, 1200);
      const nextStep =
        outcome === 'awaiting_action'
          ? followUpHint
          : checkpoint?.nextAction && outcome !== 'completed'
            ? clipText(checkpoint.nextAction, 320)
            : undefined;
      return {
        headline: clipText(stripMarkdownNoise(conclusion), 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: cleanConclusion,
          outputs,
          ...(nextStep ? { nextStep } : {}),
        }),
        artifacts: artifactList,
        followUpHint,
        summarySource: 'heuristic',
      };
    }

    const rawSource =
      extractSummarySection(input.replyText) ||
      input.directSummary?.trim() ||
      input.replyText?.trim() ||
      task.verificationSummary?.trim() ||
      checkpoint?.contextSummary?.trim() ||
      `${task.code} 本轮执行已完成。`;

    const structuredConclusion = prepareStructuredMarkdownBody(rawSource, HEURISTIC_MARKDOWN_MAX_CHARS);
    const headlineBase = stripMarkdownNoise(rawSource) || `${task.code} 本轮执行已完成。`;
    if (artifactList.length > 0) {
      outputs.push(`涉及文件/产物：${artifactList.slice(0, 10).join(', ')}`);
    }

    return {
      headline: clipText(headlineBase, 110),
      summaryMarkdown: formatStructuredMarkdown({
        conclusion: structuredConclusion,
        ...(outputs.length > 0 ? { outputs } : {}),
        ...(outcome === 'awaiting_action' ? { nextStep: followUpHint } : {}),
      }),
      artifacts: artifactList,
      followUpHint,
      summarySource: 'heuristic',
    };
  }

  private async tryDistillWithLlm(
    task: Task,
    outcome: TaskHandoffOutcome,
    input: RecordBackgroundFinishInput,
    subtasks: readonly Subtask[],
    checkpoint: TaskCheckpoint | undefined,
    heuristic: StructuredSummaryResult,
  ): Promise<StructuredSummaryResult | null> {
    const domain = this.store.getDomainById(task.domainId) ?? this.domains.resolve();
    const activeProvider = this.agents.getActiveProvider();

    let resolved: ReturnType<AgentService['resolveBinding']>;
    try {
      if (activeProvider && activeProvider.enabled) {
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
      } else {
        const session = this.store.getSession(task.orchestratorSessionId);
        resolved = this.agents.resolveBinding({
          domain,
          ...(session?.binding ? { sessionBinding: session.binding } : {}),
          permissionModeOverride: 'readonly',
        });
      }
    } catch {
      return null;
    }

    const ephemeralSessionId = `handoff_sum_${task.id}_${Date.now()}`;
    const sourceBlocks: string[] = [
      `任务：${task.code} — ${task.title}`,
      `原始目标：${clipText(task.problem, 400)}`,
      `当前状态：${task.status}（结局分类：${formatOutcomeLabelZh(outcome, task.status)}）`,
    ];
    if (input.error?.trim()) {
      sourceBlocks.push(`报错信息：${clipText(input.error.trim(), 500)}`);
    }
    if (subtasks.length > 0) {
      sourceBlocks.push(
        '子任务结果：',
        ...subtasks.slice(0, 8).map((s) => {
          const detail = s.summary
            ? clipText(s.summary, 240)
            : s.error
              ? `错误：${clipText(s.error, 160)}`
              : s.status;
          return `- [${s.key}] (${s.status}) ${s.title}: ${detail}`;
        }),
      );
    }
    const rawReply = input.replyText?.trim() || input.directSummary?.trim();
    if (rawReply) {
      sourceBlocks.push(`原始输出节选：\n${rawReply.slice(0, 4500)}`);
    }
    if (checkpoint?.blockers.length) {
      sourceBlocks.push(`阻塞项：${checkpoint.blockers.join('；')}`);
    }
    if (heuristic.artifacts.length > 0) {
      sourceBlocks.push(`已识别产物：${heuristic.artifacts.join(', ')}`);
    }

    const systemPrompt = [
      ORC_HANDOFF_SUMMARIZER_MARKER,
      '你是 orc 任务结果的人话简报提炼器。将后台任务的原始输出整理成面向主会话用户的清晰、完整、准确简体中文汇报。',
      '严格要求：',
      '1. 只输出一个 JSON 对象，格式为：{"headline":"一句不超过50字的人话结论","conclusion":"核心结论，说清做完了什么/卡在哪与关键量化结果","outputs":["具体方案档位、改动明细、关键数字或文件路径，尽量保留关键选项，无则空数组"],"nextStep":"需要用户关注的风险、待确认选项或建议下一步，无则空字符串"}。',
      '2. 禁止贴大段代码或工具调用流水账；禁止编造原文没有的事实；如果任务只是单轮对话结束（状态非 completed），必须如实体现“待确认/待继续”而非宣称已彻底完结。',
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, this.distillTimeoutMs));
    timer.unref?.();

    try {
      const response = await this.bridge.execute({
        sessionId: ephemeralSessionId,
        cwd: task.cwd,
        input: sourceBlocks.join('\n\n'),
        systemPrompt,
        history: [],
        binding: {
          ...resolved.binding,
          permissionMode: 'readonly',
        },
        settings: resolved.settings,
        ...(resolved.provider ? { provider: resolved.provider } : {}),
        reasoningEffort: 'low',
        signal: controller.signal,
      });

      const parsed = parseLlmDistillationResponse(response.result.text);
      if (!parsed) return null;

      const outputs =
        parsed.outputs && parsed.outputs.length > 0
          ? parsed.outputs
          : heuristic.artifacts.length > 0
            ? [`涉及文件/产物：${heuristic.artifacts.slice(0, 8).join(', ')}`]
            : undefined;
      const nextStep =
        parsed.nextStep || (outcome === 'awaiting_action' || outcome === 'failed' || outcome === 'blocked'
          ? heuristic.followUpHint
          : undefined);

      return {
        headline: parsed.headline,
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: parsed.conclusion,
          ...(outputs ? { outputs } : {}),
          ...(nextStep ? { nextStep } : {}),
        }),
        artifacts: heuristic.artifacts,
        followUpHint: nextStep ?? heuristic.followUpHint,
        summarySource: 'llm',
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (resolved.binding.harnessKind === 'acp') {
        await this.bridge.closeSession(ephemeralSessionId).catch(() => {});
      }
    }
  }

  /**
   * Generates a structured human-readable handoff report for a finished background task turn/run
   * (lightweight LLM distillation for rich/multi-subtask outputs with guaranteed deterministic
   * fallback) and persists it into SQLite `task_handoffs`.
   */
  async recordFromBackgroundFinish(
    input: RecordBackgroundFinishInput,
  ): Promise<TaskHandoffView | undefined> {
    const task = this.store.getTaskById(input.taskId);
    if (!task) return undefined;

    const outcome = classifyHandoffOutcome(task, input.turnOutcome);
    const subtasks = this.store.listSubtasks(task.id);
    const checkpoint = this.store.getLatestTaskCheckpoint(task.id);
    const heuristic = this.buildHeuristicSummary(task, outcome, input, subtasks, checkpoint);

    const rawText = input.replyText?.trim() || input.directSummary?.trim() || '';
    let chosen = heuristic;
    if (shouldUseLlmDistillation(outcome, rawText, subtasks)) {
      input.onDistillingStart?.();
      const distilled = await this.tryDistillWithLlm(
        task,
        outcome,
        input,
        subtasks,
        checkpoint,
        heuristic,
      );
      if (distilled) {
        chosen = distilled;
      }
    }

    // Re-check task still exists (could have been aborted/deleted while summarizing)
    const freshTask = this.store.getTaskById(task.id);
    if (!freshTask) return undefined;

    const created = this.store.createTaskHandoff({
      domainId: freshTask.domainId,
      taskId: freshTask.id,
      ...(input.originSessionId ?? freshTask.originSessionId
        ? { originSessionId: input.originSessionId ?? freshTask.originSessionId }
        : {}),
      taskStatus: freshTask.status,
      outcome,
      headline: chosen.headline,
      summaryMarkdown: chosen.summaryMarkdown,
      artifacts: chosen.artifacts,
      followUpHint: chosen.followUpHint,
      summarySource: chosen.summarySource,
      deliveryState: input.deliveryState ?? 'pending',
      durationMs: input.durationMs,
    });

    this.emit({ kind: 'created', handoff: created });
    return created;
  }

  listPending(domainSlug?: string, limit = 30): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listTaskHandoffs({
      domainId: domain.id,
      deliveryState: 'pending',
      limit,
    });
  }

  listUnsummarizedPending(domainSlug?: string, limit = 30): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store
      .listTaskHandoffs({
        domainId: domain.id,
        deliveryState: 'pending',
        limit: Math.max(limit * 2, 60),
      })
      .filter((h) => !h.digestedSessionId)
      .slice(0, limit);
  }

  listRecent(domainSlug?: string, limit = 30): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listTaskHandoffs({
      domainId: domain.id,
      limit,
    });
  }

  getLatestForTask(taskRef: string): TaskHandoffView | undefined {
    const task = this.planner.getTask(taskRef);
    return this.store.getLatestTaskHandoff(task.id);
  }

  /**
   * Resolves target handoffs for `$digest` / `$task ack` / Inbox actions.
   * - `refs` omitted or `['all']`: returns all pending handoffs in the domain.
   * - Specific refs: matches handoff IDs, exact/fuzzy task codes, or falls back to a task's latest handoff.
   */
  resolveHandoffsForAction(
    domainSlug?: string,
    refs?: readonly string[],
    options?: { readonly includeNonPendingForExplicitRef?: boolean },
  ): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    const cleaned = (refs ?? []).map((r) => r.trim()).filter(Boolean);
    if (cleaned.length === 0 || cleaned.some((r) => r.toLowerCase() === 'all')) {
      return this.store.listTaskHandoffs({
        domainId: domain.id,
        deliveryState: 'pending',
        limit: 50,
      });
    }

    const found: TaskHandoffView[] = [];
    const seen = new Set<string>();
    for (const ref of cleaned) {
      const byId = this.store.getTaskHandoffById(ref);
      if (byId && !seen.has(byId.id)) {
        seen.add(byId.id);
        found.push(byId);
        continue;
      }
      const task = this.planner.resolveTaskOrThrow(ref, { domainSlug: domain.slug });
      const pendingForTask = this.store.listTaskHandoffs({
        taskId: task.id,
        deliveryState: 'pending',
        limit: 1,
      })[0];
      const target =
        pendingForTask ??
        (options?.includeNonPendingForExplicitRef
          ? this.store.getLatestTaskHandoff(task.id)
          : undefined);
      if (target && !seen.has(target.id)) {
        seen.add(target.id);
        found.push(target);
      }
    }
    return found;
  }

  markDigested(
    ids: readonly string[],
    meta: { readonly sessionId: string; readonly messageId?: string },
    domainSlug?: string,
  ): number {
    const updated = this.store.updateTaskHandoffState(ids, 'digested', {
      digestedSessionId: meta.sessionId,
      ...(meta.messageId ? { digestedMessageId: meta.messageId } : {}),
    });
    if (updated > 0) {
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  /**
   * Records that pending handoffs have been automatically summarized in the Main Session
   * while intentionally keeping `deliveryState === 'pending'` so they remain available in
   * the `Ctrl+N` Task Inbox until the user explicitly disposes of them (`d`/`f`/`r`/`m`/`x`).
   */
  markAutoSummarized(
    ids: readonly string[],
    meta: { readonly sessionId: string; readonly messageId?: string },
    domainSlug?: string,
  ): number {
    const updated = this.store.markTaskHandoffsSummarized(ids, {
      digestedSessionId: meta.sessionId,
      ...(meta.messageId ? { digestedMessageId: meta.messageId } : {}),
    });
    if (updated > 0) {
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  markDismissed(ids: readonly string[], domainSlug?: string): number {
    const updated = this.store.updateTaskHandoffState(ids, 'dismissed');
    if (updated > 0) {
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  dismissForTask(taskId: string): number {
    const task = this.store.getTaskById(taskId);
    const updated = this.store.dismissPendingHandoffsForTask(taskId);
    if (updated > 0 && task) {
      this.emit({ kind: 'updated', domainId: task.domainId, ids: [] });
    }
    return updated;
  }

  /**
   * Completes a task directly from Main Session / Inbox / Sidebar, automatically populating
   * `verificationSummary` from the latest handoff headline when omitted, and clears its
   * pending inbox handoffs.
   */
  completeTaskFromMain(
    taskRef: string,
    options?: {
      readonly verificationSummary?: string;
      readonly reason?: string;
      readonly actor?: TaskTransitionActor;
    },
  ): Task {
    const task = this.planner.getTask(taskRef);
    const latestHandoff = this.store.getLatestTaskHandoff(task.id);
    const latestCheckpoint = this.store.getLatestTaskCheckpoint(task.id);
    const effectiveSummary =
      options?.verificationSummary?.trim() ||
      task.verificationSummary?.trim() ||
      latestHandoff?.headline ||
      latestCheckpoint?.contextSummary ||
      `Confirmed completion of ${task.code}: ${task.title}`;

    const completed =
      task.status === 'completed'
        ? task
        : this.planner.completeTask(task.id, {
            verificationSummary: effectiveSummary,
            reason: options?.reason ?? 'Completed after reviewing task handoff',
            actor: options?.actor ?? 'user',
          });

    this.checkpoints.saveCheckpoint(completed.id, {
      stage: taskStatusToCheckpointStage(completed.status),
      ...(latestCheckpoint?.confirmedIntent
        ? { confirmedIntent: latestCheckpoint.confirmedIntent }
        : {}),
      ...(latestCheckpoint?.criterion ? { criterion: latestCheckpoint.criterion } : {}),
      decisions: latestCheckpoint?.decisions ?? [],
      blockers: [],
      nextAction: 'Task completed.',
      contextSummary: effectiveSummary,
    });

    this.dismissForTask(completed.id);
    return completed;
  }

  /**
   * Builds a concise, human-readable digest prompt fed into the main Orchestrator session
   * when the user triggers `$digest` / `Ctrl+N` digest / Sidebar `c`, or when finished
   * background tasks are auto-summarized in Main Session.
   */
  buildMainSessionDigestPrompt(
    handoffs: readonly TaskHandoffView[],
    options?: { readonly userNote?: string; readonly autoSummary?: boolean },
  ): { readonly input: string; readonly displayInput: string } {
    const codes = handoffs.map((h) => h.taskCode);
    const prefix = options?.autoSummary ? '自动总结后台任务汇报' : '消化后台任务汇报';
    const batchPrefix = options?.autoSummary ? '自动合并总结' : '合并消化';
    const displayBase =
      codes.length === 1
        ? `${prefix}：${codes[0]} (${handoffs[0]!.taskTitle})`
        : `${batchPrefix} ${codes.length} 条后台任务汇报：${codes.join(', ')}`;
    const displayInput = options?.userNote?.trim()
      ? `${displayBase} — ${options.userNote.trim()}`
      : displayBase;

    const blocks = handoffs.map((h) => {
      const outcomeZh = formatOutcomeLabelZh(h.outcome, h.currentTaskStatus);
      const lines = [
        `### ${h.taskCode}: ${h.taskTitle}`,
        options?.autoSummary
          ? `- 当前状态：${h.currentTaskStatus}（${outcomeZh}）`
          : `- 当前状态：${h.currentTaskStatus}（${outcomeZh}） | 摘要来源：${h.summarySource}`,
        h.summaryMarkdown,
      ];
      if (!options?.autoSummary && h.artifacts.length > 0) {
        lines.push(`- 产物：${h.artifacts.join(', ')}`);
      }
      return lines.join('\n');
    });

    const instructionLines = options?.autoSummary
      ? [
          '以下是后台任务传回主会话的结构化人话简报（注意：单次对话结束进入 verifying/plan_ready 不代表任务已完结，仅 completed 代表完结）：',
          '',
          ...blocks,
          '',
          '请作为主会话 Orchestrator 给用户一条极简简体中文播报，只说两件事：',
          '1. 什么情况：一句话说明当前结果、进展或卡点/失败原因；',
          '2. 需要用户干嘛：一句话说明需要用户确认或决定什么（无需额外决策时简说可验收/已读），让用户自行打开处置弹窗（Ctrl+N）处理。',
          '严格要求：',
          '- 仅基于上方简报作答，禁止调用任何工具（不要调用 `orch_get_task_result`、不要跑 git/shell 命令、不要读文件或顺带展开未列出的其他任务）；',
          '- 单任务控制在 2-3 行内，多任务按任务编号各用 1-2 行列出；',
          '- 不要列文件路径、file:// 链接、commit 列表、代码改动明细、长篇方案选项或处置弹窗快捷键说明。',
        ]
      : [
          '以下是后台任务传回主会话的结构化人话简报（注意：任务单次对话结束进入 verifying/plan_ready 等状态并不代表任务已完结，除非状态已明确为 completed）：',
          '',
          ...blocks,
          '',
          '请作为主会话 Orchestrator 用简洁的简体中文向用户汇报两件事：',
          '1. 什么情况：每个任务当前结果/状态或卡点；',
          '2. 需要用户干嘛：需要确认、决策或处理的事项（可打开处置弹窗 Ctrl+N 处理，无需展开快捷键教程）。',
          '保持精简，避免堆砌文件路径、代码细节和冗长选项；仅在简报信息不足或用户附加要求明确需要时，再调用 `orch_get_task_result` 按需拉取，不要臆测未核实内容。',
        ];
    if (options?.userNote?.trim()) {
      instructionLines.push('', `用户附加要求：${options.userNote.trim()}`);
    }

    return {
      input: instructionLines.join('\n'),
      displayInput,
    };
  }

  /**
   * Builds a lightweight non-intrusive system context block injected into the main
   * Orchestrator session when the user sends a regular message while pending handoffs exist.
   */
  buildAmbientPendingContext(handoffs: readonly TaskHandoffView[]): string | undefined {
    if (handoffs.length === 0) return undefined;
    const lines = [
      '## Pending Background Task Reports (Auto-injected into Main Session)',
      '以下后台任务刚产出了人话简报并等待主会话感知（单次对话结束进入 verifying 不代表任务已完成）。若用户本轮消息涉及这些任务，请直接结合简报回答或协助调用 `orch_complete_task` / `orch_dispatch_task` / `orch_get_task_result` 处置；若用户本轮聊无关事项，简短响应用户主问题即可，无需强行展开：',
    ];
    for (const h of handoffs.slice(0, 6)) {
      lines.push(
        '',
        `- **${h.taskCode}** (${h.taskTitle}) [${h.currentTaskStatus} · ${formatOutcomeLabelZh(h.outcome, h.currentTaskStatus)}]`,
        `  ${h.summaryMarkdown.replace(/\n/gu, '\n  ')}`,
      );
    }
    return lines.join('\n');
  }

  /**
   * Returns a structured, context-budgeted task result packet for `orch_get_task_result`.
   */
  buildTaskResultPacket(
    taskRef: string,
    options?: {
      readonly includeTranscript?: boolean;
      readonly maxMessages?: number;
      readonly maxChars?: number;
    },
  ): Record<string, unknown> {
    const task = this.planner.getTask(taskRef);
    const latestHandoff = this.store.getLatestTaskHandoff(task.id);
    const checkpoint = this.store.getLatestTaskCheckpoint(task.id);
    const subtasks = this.store.listSubtasks(task.id);
    const messages = this.store.listMessages(task.orchestratorSessionId);

    const packet: Record<string, unknown> = {
      task: {
        code: task.code,
        title: task.title,
        status: task.status,
        tier: task.tier,
        policy: formatTaskPolicyCompact(task.policy),
        problem: task.problem,
        ...(task.verificationSummary ? { verificationSummary: task.verificationSummary } : {}),
      },
      latestHandoff: latestHandoff
        ? {
            id: latestHandoff.id,
            outcome: latestHandoff.outcome,
            deliveryState: latestHandoff.deliveryState,
            headline: latestHandoff.headline,
            summaryMarkdown: latestHandoff.summaryMarkdown,
            artifacts: latestHandoff.artifacts,
            summarySource: latestHandoff.summarySource,
            createdAt: latestHandoff.createdAt,
          }
        : null,
      latestCheckpoint: checkpoint
        ? {
            version: checkpoint.version,
            stage: checkpoint.stage,
            contextSummary: checkpoint.contextSummary,
            blockers: checkpoint.blockers,
            nextAction: checkpoint.nextAction,
          }
        : null,
      subtasks: subtasks.map((s) => ({
        key: s.key,
        title: s.title,
        status: s.status,
        ...(s.summary ? { summary: s.summary } : {}),
        ...(s.artifacts.length > 0 ? { artifacts: s.artifacts } : {}),
        ...(s.error ? { error: s.error } : {}),
      })),
      transcriptMessageCount: messages.length,
    };

    if (options?.includeTranscript) {
      const maxMessages = Math.max(1, Math.min(20, options.maxMessages ?? 8));
      const maxChars = Math.max(500, Math.min(16_000, options.maxChars ?? 6_000));
      const slice = messages.slice(-maxMessages);
      let used = 0;
      const transcript: Array<{ role: string; content: string; createdAt: string }> = [];
      for (const m of slice) {
        const remaining = maxChars - used;
        if (remaining <= 0) break;
        const content =
          m.content.length <= remaining
            ? m.content
            : `${m.content.slice(0, Math.max(1, remaining - 1))}…`;
        used += content.length;
        transcript.push({ role: m.role, content, createdAt: m.createdAt });
      }
      packet['transcript'] = transcript;
    }

    return packet;
  }
}
