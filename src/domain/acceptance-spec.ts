import type {
  AcceptanceCheckSpec,
  AcceptanceCheckTemplateId,
  SessionTask,
  SpecialistRoleId,
  TaskAcceptanceKind,
  TaskAcceptanceSpec,
} from './types.js';
import { isReadOnlyRole } from './roles.js';

export const MAX_ACCEPTANCE_CHECKS_PER_TASK = 16;
export const MAX_REVIEW_FINDINGS_PER_REVIEW = 64;
export const MAX_TARGETS_PER_FINDING = 32;

export const VALID_ACCEPTANCE_KINDS: ReadonlySet<TaskAcceptanceKind> = new Set([
  'design_review',
  'implementation',
  'remediation',
  'review',
  'verification',
  'general',
]);

export const VALID_ACCEPTANCE_CHECK_TEMPLATES: ReadonlySet<AcceptanceCheckTemplateId> = new Set([
  'tsc_noemit',
  'vitest_run',
  'git_readonly_inspect',
  'eslint_readonly',
  'go_test_vet',
  'node_check_syntax',
]);

const CHECK_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/u;
const SHELL_META_RE = /[;&|`$<>\\\r\n\0]/u;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;

export type ValidateAcceptanceSpecResult =
  | { readonly ok: true; readonly spec: TaskAcceptanceSpec }
  | {
      readonly ok: false;
      readonly code: 'invalid_acceptance_spec' | 'missing_check_spec';
      readonly reason: string;
    };

function isUnsafePathSegment(raw: string): boolean {
  const norm = raw.trim().replace(/\\/gu, '/');
  if (!norm || SHELL_META_RE.test(norm) || CONTROL_CHAR_RE.test(norm)) return true;
  if (norm.startsWith('/') || /^[A-Za-z]:/u.test(norm)) return true;
  return norm.split('/').some((seg) => seg === '..');
}

function isUnsafeWorkspaceCwd(raw: string): boolean {
  const norm = raw.trim().replace(/\\/gu, '/');
  if (!norm || SHELL_META_RE.test(norm) || CONTROL_CHAR_RE.test(norm)) return true;
  return norm.split('/').some((seg) => seg === '..');
}

/**
 * Validates and normalizes an incoming `TaskAcceptanceSpec`.
 * Rejects the entire batch on any invalid template, duplicate/invalid check ID,
 * unsafe path/argument, or limit overflow (`>16` checks/task, `>32` targets).
 */
export function validateAcceptanceSpec(raw: unknown): ValidateAcceptanceSpecResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'invalid_acceptance_spec',
      reason: 'acceptanceSpec must be an object with version=1 and kind.',
    };
  }
  const obj = raw as Record<string, unknown>;
  if (obj['version'] !== 1) {
    return {
      ok: false,
      code: 'invalid_acceptance_spec',
      reason: `Unsupported acceptanceSpec.version '${String(obj['version'])}'; expected 1.`,
    };
  }
  const kind = obj['kind'];
  if (typeof kind !== 'string' || !VALID_ACCEPTANCE_KINDS.has(kind as TaskAcceptanceKind)) {
    return {
      ok: false,
      code: 'invalid_acceptance_spec',
      reason: `Invalid acceptanceSpec.kind '${String(kind)}'.`,
    };
  }

  let cwd: string | undefined;
  if (obj['cwd'] !== undefined) {
    if (typeof obj['cwd'] !== 'string' || isUnsafeWorkspaceCwd(obj['cwd'])) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: `Unsafe or invalid acceptanceSpec.cwd '${String(obj['cwd'])}'.`,
      };
    }
    cwd = obj['cwd'].trim();
  }

  let designReviewKey: string | undefined;
  if (obj['designReviewKey'] !== undefined) {
    if (typeof obj['designReviewKey'] !== 'string' || !obj['designReviewKey'].trim()) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: 'acceptanceSpec.designReviewKey must be a non-empty string.',
      };
    }
    designReviewKey = obj['designReviewKey'].trim().toUpperCase();
  }

  let caseIds: string[] | undefined;
  if (obj['caseIds'] !== undefined) {
    if (!Array.isArray(obj['caseIds'])) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: 'acceptanceSpec.caseIds must be an array of strings.',
      };
    }
    if (obj['caseIds'].length > MAX_TARGETS_PER_FINDING) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: `acceptanceSpec.caseIds (${obj['caseIds'].length}) exceeds limit (${MAX_TARGETS_PER_FINDING}).`,
      };
    }
    caseIds = [];
    for (const c of obj['caseIds']) {
      if (typeof c !== 'string' || !c.trim() || CONTROL_CHAR_RE.test(c)) {
        return {
          ok: false,
          code: 'invalid_acceptance_spec',
          reason: `Invalid caseId '${String(c)}' in acceptanceSpec.caseIds.`,
        };
      }
      caseIds.push(c.trim());
    }
  }

  let targetKeys: string[] | undefined;
  if (obj['targetKeys'] !== undefined) {
    if (!Array.isArray(obj['targetKeys'])) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: 'acceptanceSpec.targetKeys must be an array of strings.',
      };
    }
    if (obj['targetKeys'].length > MAX_TARGETS_PER_FINDING) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: `acceptanceSpec.targetKeys (${obj['targetKeys'].length}) exceeds limit (${MAX_TARGETS_PER_FINDING}).`,
      };
    }
    targetKeys = [];
    for (const k of obj['targetKeys']) {
      if (typeof k !== 'string' || !k.trim() || CONTROL_CHAR_RE.test(k)) {
        return {
          ok: false,
          code: 'invalid_acceptance_spec',
          reason: `Invalid targetKey '${String(k)}' in acceptanceSpec.targetKeys.`,
        };
      }
      targetKeys.push(k.trim().toUpperCase());
    }
  }

  const parseIdList = (
    fieldName: string,
    rawVal: unknown,
  ):
    | { readonly ok: true; readonly values?: readonly string[] }
    | { readonly ok: false; readonly reason: string } => {
    if (rawVal === undefined) return { ok: true };
    if (!Array.isArray(rawVal)) {
      return { ok: false, reason: `acceptanceSpec.${fieldName} must be an array of strings.` };
    }
    if (rawVal.length > MAX_TARGETS_PER_FINDING) {
      return {
        ok: false,
        reason: `acceptanceSpec.${fieldName} (${rawVal.length}) exceeds limit (${MAX_TARGETS_PER_FINDING}).`,
      };
    }
    const out: string[] = [];
    for (const item of rawVal) {
      if (typeof item !== 'string' || !item.trim() || CONTROL_CHAR_RE.test(item)) {
        return { ok: false, reason: `Invalid entry '${String(item)}' in acceptanceSpec.${fieldName}.` };
      }
      out.push(item.trim());
    }
    return { ok: true, values: out };
  };

  const remIdsRes = parseIdList('remediationForFindingIds', obj['remediationForFindingIds']);
  if (!remIdsRes.ok) {
    return { ok: false, code: 'invalid_acceptance_spec', reason: remIdsRes.reason };
  }
  const verIdsRes = parseIdList('verifiesFindingIds', obj['verifiesFindingIds']);
  if (!verIdsRes.ok) {
    return { ok: false, code: 'invalid_acceptance_spec', reason: verIdsRes.reason };
  }

  let checks: AcceptanceCheckSpec[] | undefined;
  if (obj['checks'] !== undefined) {
    if (!Array.isArray(obj['checks'])) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: 'acceptanceSpec.checks must be an array.',
      };
    }
    if (obj['checks'].length > MAX_ACCEPTANCE_CHECKS_PER_TASK) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: `acceptanceSpec.checks (${obj['checks'].length}) exceeds per-task limit (${MAX_ACCEPTANCE_CHECKS_PER_TASK}); split into batches.`,
      };
    }
    const seenIds = new Set<string>();
    checks = [];
    for (const rawCheck of obj['checks']) {
      if (!rawCheck || typeof rawCheck !== 'object' || Array.isArray(rawCheck)) {
        return {
          ok: false,
          code: 'invalid_acceptance_spec',
          reason: 'Each entry in acceptanceSpec.checks must be an object.',
        };
      }
      const c = rawCheck as Record<string, unknown>;
      const id = typeof c['id'] === 'string' ? c['id'].trim() : '';
      if (!id || !CHECK_ID_RE.test(id)) {
        return {
          ok: false,
          code: 'invalid_acceptance_spec',
          reason: `Invalid check id '${String(c['id'])}' in acceptanceSpec.checks.`,
        };
      }
      if (seenIds.has(id)) {
        return {
          ok: false,
          code: 'invalid_acceptance_spec',
          reason: `Duplicate check id '${id}' in acceptanceSpec.checks.`,
        };
      }
      seenIds.add(id);

      const templateId = c['templateId'];
      if (
        typeof templateId !== 'string' ||
        !VALID_ACCEPTANCE_CHECK_TEMPLATES.has(templateId as AcceptanceCheckTemplateId)
      ) {
        return {
          ok: false,
          code: 'invalid_acceptance_spec',
          reason: `Unsupported check templateId '${String(templateId)}' for check '${id}'.`,
        };
      }

      let args: string[] | undefined;
      if (c['args'] !== undefined) {
        if (!Array.isArray(c['args'])) {
          return {
            ok: false,
            code: 'invalid_acceptance_spec',
            reason: `Check '${id}' args must be an array of strings.`,
          };
        }
        args = [];
        for (const a of c['args']) {
          if (typeof a !== 'string' || !a.trim() || SHELL_META_RE.test(a) || CONTROL_CHAR_RE.test(a)) {
            return {
              ok: false,
              code: 'invalid_acceptance_spec',
              reason: `Unsafe or invalid argument '${String(a)}' in check '${id}'.`,
            };
          }
          if (!a.startsWith('-') && a.includes('..')) {
            return {
              ok: false,
              code: 'invalid_acceptance_spec',
              reason: `Path traversal argument '${a}' forbidden in check '${id}'.`,
            };
          }
          args.push(a.trim());
        }
      }

      let relativeCwd: string | undefined;
      if (c['relativeCwd'] !== undefined) {
        if (typeof c['relativeCwd'] !== 'string' || (c['relativeCwd'].trim() !== '.' && isUnsafePathSegment(c['relativeCwd']))) {
          return {
            ok: false,
            code: 'invalid_acceptance_spec',
            reason: `Unsafe relativeCwd '${String(c['relativeCwd'])}' in check '${id}'.`,
          };
        }
        relativeCwd = c['relativeCwd'].trim();
      }

      let inputFiles: string[] | undefined;
      if (c['inputFiles'] !== undefined) {
        if (!Array.isArray(c['inputFiles'])) {
          return {
            ok: false,
            code: 'invalid_acceptance_spec',
            reason: `Check '${id}' inputFiles must be an array of relative paths.`,
          };
        }
        inputFiles = [];
        for (const f of c['inputFiles']) {
          if (typeof f !== 'string' || isUnsafePathSegment(f)) {
            return {
              ok: false,
              code: 'invalid_acceptance_spec',
              reason: `Unsafe inputFile '${String(f)}' in check '${id}'.`,
            };
          }
          inputFiles.push(f.trim());
        }
      }

      const timeoutMs =
        typeof c['timeoutMs'] === 'number' && Number.isFinite(c['timeoutMs']) && c['timeoutMs'] > 0
          ? Math.floor(c['timeoutMs'])
          : undefined;
      const maxOutputBytes =
        typeof c['maxOutputBytes'] === 'number' &&
        Number.isFinite(c['maxOutputBytes']) &&
        c['maxOutputBytes'] > 0
          ? Math.floor(c['maxOutputBytes'])
          : undefined;

      checks.push({
        id,
        templateId: templateId as AcceptanceCheckTemplateId,
        ...(args ? { args } : {}),
        ...(relativeCwd ? { relativeCwd } : {}),
        ...(inputFiles ? { inputFiles } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
        ...(c['forceFullVerify'] === true ? { forceFullVerify: true } : {}),
        ...(c['isFinalVerification'] === true ? { isFinalVerification: true } : {}),
      });
    }
  }

  let nonAutomatedReview: TaskAcceptanceSpec['nonAutomatedReview'];
  if (obj['nonAutomatedReview'] !== undefined) {
    if (!obj['nonAutomatedReview'] || typeof obj['nonAutomatedReview'] !== 'object' || Array.isArray(obj['nonAutomatedReview'])) {
      return {
        ok: false,
        code: 'invalid_acceptance_spec',
        reason: 'acceptanceSpec.nonAutomatedReview must be an object.',
      };
    }
    const nar = obj['nonAutomatedReview'] as Record<string, unknown>;
    const reviewerRoleId =
      typeof nar['reviewerRoleId'] === 'string' && nar['reviewerRoleId'].trim()
        ? (nar['reviewerRoleId'].trim() as SpecialistRoleId)
        : undefined;
    const rationale =
      typeof nar['rationale'] === 'string' && nar['rationale'].trim()
        ? nar['rationale'].trim()
        : undefined;
    const artifacts = Array.isArray(nar['artifacts'])
      ? nar['artifacts']
          .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          .map((a) => a.trim())
      : undefined;
    nonAutomatedReview = {
      ...(reviewerRoleId ? { reviewerRoleId } : {}),
      ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
      ...(rationale ? { rationale } : {}),
    };
  }

  const specVersion =
    typeof obj['specVersion'] === 'number' && Number.isFinite(obj['specVersion']) && obj['specVersion'] >= 1
      ? Math.floor(obj['specVersion'])
      : 1;
  const enforced = obj['enforced'] === true;

  if (
    enforced &&
    (kind === 'implementation' || kind === 'remediation' || kind === 'verification') &&
    (!checks || checks.length === 0) &&
    !nonAutomatedReview
  ) {
    return {
      ok: false,
      code: 'missing_check_spec',
      reason: `Managed ${kind} task requires at least one structured check in acceptanceSpec.checks (or explicit nonAutomatedReview).`,
    };
  }

  return {
    ok: true,
    spec: {
      version: 1,
      specVersion,
      kind: kind as TaskAcceptanceKind,
      ...(cwd ? { cwd } : {}),
      ...(designReviewKey ? { designReviewKey } : {}),
      ...(caseIds && caseIds.length > 0 ? { caseIds } : {}),
      ...(targetKeys && targetKeys.length > 0 ? { targetKeys } : {}),
      ...(remIdsRes.values && remIdsRes.values.length > 0
        ? { remediationForFindingIds: remIdsRes.values }
        : {}),
      ...(verIdsRes.values && verIdsRes.values.length > 0
        ? { verifiesFindingIds: verIdsRes.values }
        : {}),
      ...(checks ? { checks } : {}),
      ...(nonAutomatedReview ? { nonAutomatedReview } : {}),
      ...(enforced ? { enforced: true } : {}),
    },
  };
}

export type RequiredCheckFamily = 'typecheck' | 'test' | 'lint' | 'build' | 'syntax' | 'git';

export interface InferredTextCheckRequirement {
  readonly id: string;
  readonly family: RequiredCheckFamily;
  readonly description: string;
}

export interface TaskAcceptanceRequirements {
  readonly hasMachineCheckRequirement: boolean;
  readonly structuredChecks: readonly AcceptanceCheckSpec[];
  readonly textCheckRequirements: readonly InferredTextCheckRequirement[];
  readonly missingCheckSpecReason?: string;
  readonly unprovableTextRequirements: readonly string[];
}

const TEXT_TYPECHECK_RE =
  /(?:\bpnpm\s+(?:run\s+)?typecheck\b|\btsc\b(?:\s+--noemit)?|\bnpm\s+run\s+typecheck\b|类型检查)/giu;
const TEXT_TEST_RE =
  /(?:\bvitest\b|\bpnpm\s+(?:run\s+)?test\b|\bnpm\s+(?:run\s+)?test\b|\bpytest\b|\bgo\s+test\b|\bjest\b|回归测试|单元测试|测试(?:通过|全部通过|套件))/giu;
const TEXT_LINT_RE = /(?:\beslint\b|\bpnpm\s+(?:run\s+)?lint\b|\bgo\s+vet\b)/giu;
const TEXT_BUILD_RE = /(?:\bpnpm\s+(?:run\s+)?build\b|\bnpm\s+run\s+build\b)/giu;
const UNSUPPORTED_TOOL_CHECK_RE =
  /\b(?:playwright|cypress|k6|locust|jmeter|selenium|detox)\b/giu;
const UNSUPPORTED_PHRASE_CHECK_RE =
  /(?:压测(?:报告|通过)|人工点击验证|手工冒烟)/giu;

const CLAUSE_SPLIT_RE = /[。；;\n，,]+/u;
const REVERSAL_BOUNDARY_RE =
  /.*(?:但(?:是|要|需|必须)?|不过|然而|且需|并需|并执行|并运行|并跑|后执行|后运行|后跑|后验证|后通过|\bbut\b|\bhowever\b|\bexcept\b|\bthen\b)/iu;
const NEGATION_PREFIX_ZH_RE =
  /(?:无需|无须|不需要|不需|不要求|不必|不用|不得|不应|不要|不再|禁止|跳过|省略|暂不|不跑|不运行|不执行|不补充|不新增|不添加|不写|不涉及|未要求|免除|免于|免测|免写|免跑)/u;
const NEGATION_PREFIX_EN_RE =
  /\b(?:no\s+need(?:\s+(?:to|for))?|not\s+required|unnecessary|don't|do\s+not|doesn't|does\s+not|without|skip(?:ping)?|omit|exclude|excluding|never)\b/iu;
const NEGATION_NO_NOUN_EN_RE =
  /\bno\s+(?:unit\s+|e2e\s+|integration\s+|automated\s+|regression\s+)?(?:tests?|typecheck|lint|build|playwright|cypress|vitest|jest|pytest|k6|locust|jmeter|selenium|detox)\b(?!\s+(?:failures?|errors?|warnings?|issues?|regressions?|failed))/iu;
const NEGATION_SUFFIX_RE =
  /^\s*(?:(?:is|are)\s+)?(?:not\s+required|not\s+needed|unnecessary|optional|skipped?|exempt|out\s+of\s+scope|excluded|n\/a\b|并非必需|非必需|非必须|可选|跳过|忽略|不在范围|暂不执行|暂不需要|无需执行|不需要|不必|已废弃|废弃|已移除|已清理|已删除)/iu;
const NON_CHECK_PREFIX_RE =
  /(?:清理|删除|移除|废弃|废除|下线|卸载|归档|替换|整理|补充说明|更新说明|编写说明|记录|说明|注释|文档|clean\s*up|cleanup|remove|delete|deprecat(?:e|ed|ion)|legacy|unused|obsolete|drop|uninstall|archive|replace|document(?:ation)?|readme|comment|config\s+doc)/iu;
const NON_CHECK_SUFFIX_RE =
  /^\s*(?:(?:的)?(?:配置说明|配置文档|配置文件|配置|说明文档|说明|文档|注释|依赖|残留|遗留|脚本说明|指南|手册|示例|历史|迁移说明|已废弃|已移除|已删除|已清理|已下线)|config(?:uration)?\s*(?:docs?|notes?|guide|file)?\b|docs?\b|documentation\b|readme\b|comments?\b|references?\b|deps?\b|dependencies\b|legacy\b|deprecated\b|unused\b|notes?\b)/iu;

function getLocalBeforeSlice(clause: string, matchStart: number): string {
  const windowStart = Math.max(0, matchStart - 28);
  const rawBefore = clause.slice(windowStart, matchStart);
  const reversal = REVERSAL_BOUNDARY_RE.exec(rawBefore);
  return reversal ? rawBefore.slice(reversal[0].length) : rawBefore;
}

function isNegatedOrNonCheckMatch(
  clause: string,
  matchStart: number,
  matchEnd: number,
  isUnsupportedTool: boolean,
): boolean {
  const before = getLocalBeforeSlice(clause, matchStart);
  const after = clause.slice(matchEnd, Math.min(clause.length, matchEnd + 24));
  const around = `${before}${clause.slice(matchStart, matchEnd)}${after}`;

  if (
    NEGATION_PREFIX_ZH_RE.test(before) ||
    NEGATION_PREFIX_EN_RE.test(before) ||
    NEGATION_NO_NOUN_EN_RE.test(around) ||
    NEGATION_SUFFIX_RE.test(after)
  ) {
    return true;
  }

  if (
    isUnsupportedTool &&
    (NON_CHECK_PREFIX_RE.test(before) || NON_CHECK_SUFFIX_RE.test(after))
  ) {
    return true;
  }

  return false;
}

function findFirstPositiveMatch(
  clauses: readonly string[],
  pattern: RegExp,
  options?: { readonly isUnsupportedTool?: boolean },
): string | undefined {
  const isUnsupportedTool = options?.isUnsupportedTool === true;
  for (const clause of clauses) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    for (let m = re.exec(clause); m !== null; m = re.exec(clause)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!isNegatedOrNonCheckMatch(clause, start, end, isUnsupportedTool)) {
        return m[0];
      }
      if (m[0].length === 0) break;
    }
  }
  return undefined;
}

/**
 * Resolves the effective machine-verifiable check requirements for a task.
 * - Read-only roles (`explorer`/`oracle`/`reviewer`/`council`) are never forced into code checks.
 * - Explicit `acceptanceSpec.checks` are authoritative.
 * - Otherwise, explicit verification clauses in `task.acceptance` (e.g. `pnpm typecheck`, `vitest run`)
 *   are mapped to required check families so text-only "已通过" replies with zero tool calls cannot pass.
 */
export function resolveTaskAcceptanceRequirements(input: {
  readonly task: Pick<
    SessionTask,
    'title' | 'objective' | 'acceptance' | 'acceptanceSpec' | 'roleId' | 'stepId'
  > & { readonly taskKind?: SessionTask['taskKind'] };
  readonly replyText?: string;
}): TaskAcceptanceRequirements {
  const { task } = input;
  const spec = task.acceptanceSpec;

  if (
    ((task.roleId && isReadOnlyRole(task.roleId)) || task.taskKind === 'design_review') &&
    (!spec?.checks || spec.checks.length === 0)
  ) {
    return {
      hasMachineCheckRequirement: false,
      structuredChecks: [],
      textCheckRequirements: [],
      unprovableTextRequirements: [],
    };
  }

  if (spec) {
    const checks = spec.checks ?? [];
    if (
      spec.enforced &&
      (spec.kind === 'implementation' || spec.kind === 'remediation' || spec.kind === 'verification') &&
      checks.length === 0 &&
      !spec.nonAutomatedReview
    ) {
      return {
        hasMachineCheckRequirement: true,
        structuredChecks: [],
        textCheckRequirements: [],
        missingCheckSpecReason: `missing_check_spec: enforced ${spec.kind} task has no structured checks and no explicit nonAutomatedReview.`,
        unprovableTextRequirements: [],
      };
    }
    if (checks.length > 0) {
      return {
        hasMachineCheckRequirement: true,
        structuredChecks: checks,
        textCheckRequirements: [],
        unprovableTextRequirements: [],
      };
    }
  }

  const acceptanceText = (task.acceptance ?? '').trim();
  if (!acceptanceText) {
    return {
      hasMachineCheckRequirement: false,
      structuredChecks: [],
      textCheckRequirements: [],
      unprovableTextRequirements: [],
    };
  }

  const clauses = acceptanceText
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);

  const textReqs: InferredTextCheckRequirement[] = [];
  if (findFirstPositiveMatch(clauses, TEXT_TYPECHECK_RE)) {
    textReqs.push({
      id: 'acceptance:typecheck',
      family: 'typecheck',
      description: 'TypeScript typecheck (tsc --noEmit / pnpm typecheck)',
    });
  }
  if (findFirstPositiveMatch(clauses, TEXT_TEST_RE)) {
    textReqs.push({
      id: 'acceptance:test',
      family: 'test',
      description: 'Automated test suite execution (vitest / test runner)',
    });
  }
  if (findFirstPositiveMatch(clauses, TEXT_LINT_RE)) {
    textReqs.push({
      id: 'acceptance:lint',
      family: 'lint',
      description: 'Static lint check (eslint / go vet)',
    });
  }
  if (findFirstPositiveMatch(clauses, TEXT_BUILD_RE)) {
    textReqs.push({
      id: 'acceptance:build',
      family: 'build',
      description: 'Project build verification',
    });
  }

  const unprovable: string[] = [];
  const unsupportedTool = findFirstPositiveMatch(clauses, UNSUPPORTED_TOOL_CHECK_RE, {
    isUnsupportedTool: true,
  });
  const unsupportedPhrase = findFirstPositiveMatch(clauses, UNSUPPORTED_PHRASE_CHECK_RE);
  const unsupportedMatch = unsupportedTool ?? unsupportedPhrase;
  if (unsupportedMatch) {
    unprovable.push(`unsupported_check_requirement:${unsupportedMatch}`);
  }

  const missingCheckSpecReason =
    unprovable.length > 0 && textReqs.length === 0
      ? `missing_check_spec: acceptance declares unsupported requirement (${unprovable.join(', ')}) without structured acceptanceSpec.checks.`
      : undefined;

  return {
    hasMachineCheckRequirement: textReqs.length > 0 || unprovable.length > 0,
    structuredChecks: [],
    textCheckRequirements: textReqs,
    ...(missingCheckSpecReason ? { missingCheckSpecReason } : {}),
    unprovableTextRequirements: unprovable,
  };
}
