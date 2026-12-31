import type { DecisionScenario } from './decision.js';
import {
  READONLY_ROLE_IDS,
  SINGLE_BINDING_ROLE_IDS,
  isSingleBindingRoleId,
  sanitizeRoleBinding,
  type RoleId,
  type SingleBindingRoleId,
} from './roles.js';
import type { AgentBinding } from './types.js';

export const LLM_SCENARIO_IDS = [
  'main_chat',
  'work_session',
  'work_session_quick',
  'main_route',
  'main_offload',
  'handoff_distill',
  'task_health',
  'danger_guard',
  'session_title',
  'knowledge_query',
  'user_message_summary',
  'diagnostics_analyze',
  'review',
  'council',
] as const;

export type LlmScenarioId = (typeof LLM_SCENARIO_IDS)[number];

// Compile-time check ensuring every DecisionScenario is covered by LLM_SCENARIO_IDS.
type _AssertAllDecisionScenariosCovered = Exclude<DecisionScenario, LlmScenarioId> extends never
  ? true
  : never;
const _ALL_DECISION_SCENARIOS_COVERED: _AssertAllDecisionScenariosCovered = true;
void _ALL_DECISION_SCENARIOS_COVERED;

export interface ScenarioSpec {
  readonly id: LlmScenarioId;
  readonly defaultRole: RoleId;
  readonly readonlyRequired: boolean;
  readonly allowOverride: boolean;
  readonly titleZh: string;
  readonly summary: string;
}

export type ScenarioTargetKind = 'default' | 'role' | 'preset' | 'binding';

export type ScenarioTargetOverride =
  | { readonly kind: 'role'; readonly roleId: SingleBindingRoleId }
  | { readonly kind: 'preset'; readonly presetId: string }
  | { readonly kind: 'binding'; readonly binding: AgentBinding };

export type ScenarioRoleOverrideValidation =
  | { readonly ok: true; readonly roleId: SingleBindingRoleId }
  | { readonly ok: false; readonly error: string };

export type ScenarioTargetOverrideValidation =
  | { readonly ok: true; readonly target: ScenarioTargetOverride }
  | { readonly ok: false; readonly error: string };

export const BUILT_IN_SCENARIO_SPECS: Readonly<Record<LlmScenarioId, ScenarioSpec>> = {
  main_chat: {
    id: 'main_chat',
    defaultRole: 'main',
    readonlyRequired: false,
    allowOverride: true,
    titleZh: '主对话',
    summary: 'Layer 1 前台主对话，负责澄清意图、直答简单问题并调度后台 WorkSession',
  },
  work_session: {
    id: 'work_session',
    defaultRole: 'orchestrator',
    readonlyRequired: false,
    allowOverride: true,
    titleZh: '工作会话编排',
    summary: 'Layer 2 后台 WorkSession 主编排器（常规与复杂预设）',
  },
  work_session_quick: {
    id: 'work_session_quick',
    defaultRole: 'helper',
    readonlyRequired: false,
    allowOverride: true,
    titleZh: '快捷工作会话',
    summary: 'Layer 2 轻量 quick 预设 WorkSession 执行入口',
  },
  main_route: {
    id: 'main_route',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '前台路由决策',
    summary: 'Main 前台路由：直答 vs 新建/追问后台 WorkSession 与预设选择',
  },
  main_offload: {
    id: 'main_offload',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '自动脱手定性',
    summary: 'Main 自动脱手定性：为步数/耗时/写拦截脱手选择 preset 与 worktree',
  },
  handoff_distill: {
    id: 'handoff_distill',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '汇报提炼',
    summary: '后台会话汇报提炼：生成结论、处置项与可执行快捷动作',
  },
  task_health: {
    id: 'task_health',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '任务健康观察',
    summary: '静默任务健康观察：判定 working / waiting_input / stuck',
  },
  danger_guard: {
    id: 'danger_guard',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '高危命令灰区判定',
    summary: '高危命令灰区判定：确定性底线之上对脚本/解释器等灰区做只增严风险升级',
  },
  session_title: {
    id: 'session_title',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '会话标题生成',
    summary: '创建后台 WorkSession 后基于意图提炼简洁标题',
  },
  knowledge_query: {
    id: 'knowledge_query',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '知识检索查询提炼',
    summary: '为后台任务首轮检索提炼 1-3 条搜索词或判定跳过',
  },
  user_message_summary: {
    id: 'user_message_summary',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '用户消息摘要',
    summary: '前台长消息折叠与标题摘要生成',
  },
  diagnostics_analyze: {
    id: 'diagnostics_analyze',
    defaultRole: 'decider',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '诊断分析',
    summary: '工作区/运行态诊断与问题归因分析（默认 decider，可覆写 oracle 等只读单绑定 Role）',
  },
  review: {
    id: 'review',
    defaultRole: 'reviewer',
    readonlyRequired: true,
    allowOverride: true,
    titleZh: '独立评审',
    summary: '代码、方案与设计独立只读评审',
  },
  council: {
    id: 'council',
    defaultRole: 'council',
    readonlyRequired: true,
    allowOverride: false,
    titleZh: '多模型共识',
    summary: '多模型并行会审与主席综合（固定走 council 多席位，不可单绑定覆写）',
  },
};

export function isLlmScenarioId(value: unknown): value is LlmScenarioId {
  return (
    typeof value === 'string' && (LLM_SCENARIO_IDS as readonly string[]).includes(value)
  );
}

export function parseLlmScenarioIdStrict(raw: string): LlmScenarioId {
  const cleaned = raw.trim().toLowerCase().replace(/-/gu, '_');
  if (!isLlmScenarioId(cleaned)) {
    throw new Error(
      `Invalid LLM scenario '${raw}'. Expected one of: ${LLM_SCENARIO_IDS.join(', ')}.`,
    );
  }
  return cleaned;
}

export function validateScenarioRoleOverride(
  scenarioId: LlmScenarioId,
  roleId: string,
): ScenarioRoleOverrideValidation {
  const spec = BUILT_IN_SCENARIO_SPECS[scenarioId];
  if (!spec.allowOverride) {
    return {
      ok: false,
      error: `Scenario '${scenarioId}' uses multi-seat role '${spec.defaultRole}' and does not allow single-binding role overrides.`,
    };
  }

  const cleaned = roleId.trim().toLowerCase().replace(/^@/u, '');
  if (cleaned === 'council') {
    return {
      ok: false,
      error: `Role 'council' cannot be used as a single-binding override for scenario '${scenarioId}'.`,
    };
  }

  if (!isSingleBindingRoleId(cleaned)) {
    return {
      ok: false,
      error: `Unknown or non-single-binding role '${roleId}' for scenario '${scenarioId}'. Valid roles: ${SINGLE_BINDING_ROLE_IDS.join(', ')}.`,
    };
  }

  if (spec.readonlyRequired && !READONLY_ROLE_IDS.has(cleaned)) {
    const allowed = SINGLE_BINDING_ROLE_IDS.filter((id) => READONLY_ROLE_IDS.has(id));
    return {
      ok: false,
      error: `Scenario '${scenarioId}' requires a readonly single-binding role; '${cleaned}' is not readonly. Valid roles: ${allowed.join(', ')}.`,
    };
  }

  return { ok: true, roleId: cleaned };
}

export function validateScenarioTargetOverride(
  scenarioId: LlmScenarioId,
  target: unknown,
): ScenarioTargetOverrideValidation {
  const spec = BUILT_IN_SCENARIO_SPECS[scenarioId];
  if (!spec.allowOverride) {
    return {
      ok: false,
      error: `Scenario '${scenarioId}' uses multi-seat role '${spec.defaultRole}' and does not allow target overrides.`,
    };
  }

  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    return {
      ok: false,
      error: `Invalid target override for scenario '${scenarioId}': expected an object with kind 'role', 'preset', or 'binding'.`,
    };
  }

  const record = target as Record<string, unknown>;
  const kind = record['kind'];

  if (kind === 'role') {
    if (typeof record['roleId'] !== 'string') {
      return {
        ok: false,
        error: `Invalid role target override for scenario '${scenarioId}': roleId must be a string.`,
      };
    }
    const validation = validateScenarioRoleOverride(scenarioId, record['roleId']);
    if (!validation.ok) {
      return validation;
    }
    return {
      ok: true,
      target: { kind: 'role', roleId: validation.roleId },
    };
  }

  if (kind === 'preset') {
    const rawPresetId = record['presetId'];
    if (typeof rawPresetId !== 'string' || !rawPresetId.trim()) {
      return {
        ok: false,
        error: `Invalid preset target override for scenario '${scenarioId}': presetId must be a non-empty string.`,
      };
    }
    return {
      ok: true,
      target: { kind: 'preset', presetId: rawPresetId.trim().toLowerCase() },
    };
  }

  if (kind === 'binding') {
    const sanitized = sanitizeRoleBinding(record['binding']);
    if (!sanitized) {
      return {
        ok: false,
        error: `Invalid binding target override for scenario '${scenarioId}': expected a valid AgentBinding.`,
      };
    }
    let normalizedBinding: AgentBinding;
    if (sanitized.harnessKind === 'acp') {
      if (!sanitized.acpAgentId) {
        return {
          ok: false,
          error: `Invalid ACP binding target override for scenario '${scenarioId}': acpAgentId is required.`,
        };
      }
      normalizedBinding = {
        harnessKind: 'acp',
        acpAgentId: sanitized.acpAgentId,
        ...(sanitized.model ? { model: sanitized.model } : {}),
        ...(sanitized.reasoningEffort ? { reasoningEffort: sanitized.reasoningEffort } : {}),
        ...(!spec.readonlyRequired && sanitized.permissionMode
          ? { permissionMode: sanitized.permissionMode }
          : {}),
      };
    } else {
      if (!sanitized.providerId) {
        return {
          ok: false,
          error: `Invalid '${sanitized.harnessKind}' binding target override for scenario '${scenarioId}': providerId is required.`,
        };
      }
      normalizedBinding = {
        harnessKind: sanitized.harnessKind,
        providerId: sanitized.providerId,
        ...(sanitized.model ? { model: sanitized.model } : {}),
        ...(sanitized.reasoningEffort ? { reasoningEffort: sanitized.reasoningEffort } : {}),
        ...(!spec.readonlyRequired && sanitized.permissionMode
          ? { permissionMode: sanitized.permissionMode }
          : {}),
      };
    }
    return {
      ok: true,
      target: { kind: 'binding', binding: normalizedBinding },
    };
  }

  return {
    ok: false,
    error: `Invalid target kind '${String(kind)}' for scenario '${scenarioId}'. Expected 'role', 'preset', or 'binding'.`,
  };
}

export function normalizeScenarioRoles(
  raw: unknown,
): Partial<Record<LlmScenarioId, SingleBindingRoleId>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const input = raw as Record<string, unknown>;
  const out: Partial<Record<LlmScenarioId, SingleBindingRoleId>> = {};
  for (const scenarioId of LLM_SCENARIO_IDS) {
    const value = input[scenarioId];
    if (typeof value !== 'string') continue;
    const validation = validateScenarioRoleOverride(scenarioId, value);
    if (!validation.ok) continue;
    out[scenarioId] = validation.roleId;
  }
  return out;
}

export function normalizeScenarioTargets(
  rawTargets: unknown,
  legacyScenarioRoles?: unknown,
): Partial<Record<LlmScenarioId, ScenarioTargetOverride>> {
  const targetsInput =
    rawTargets && typeof rawTargets === 'object' && !Array.isArray(rawTargets)
      ? (rawTargets as Record<string, unknown>)
      : {};
  const legacyInput =
    legacyScenarioRoles && typeof legacyScenarioRoles === 'object' && !Array.isArray(legacyScenarioRoles)
      ? (legacyScenarioRoles as Record<string, unknown>)
      : {};
  const out: Partial<Record<LlmScenarioId, ScenarioTargetOverride>> = {};

  for (const scenarioId of LLM_SCENARIO_IDS) {
    const hasExplicitTarget =
      Object.prototype.hasOwnProperty.call(targetsInput, scenarioId) &&
      targetsInput[scenarioId] !== undefined &&
      targetsInput[scenarioId] !== null;
    if (hasExplicitTarget) {
      const validation = validateScenarioTargetOverride(scenarioId, targetsInput[scenarioId]);
      if (validation.ok) {
        out[scenarioId] = validation.target;
      }
      continue;
    }

    const legacyRole = legacyInput[scenarioId];
    if (typeof legacyRole !== 'string') continue;
    const validation = validateScenarioRoleOverride(scenarioId, legacyRole);
    if (validation.ok) {
      out[scenarioId] = { kind: 'role', roleId: validation.roleId };
    }
  }
  return out;
}
