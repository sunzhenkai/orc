import type { OrcApp } from '../app/orc-app.js';
import { formatDomainDetailLines } from '../app/domain-service.js';
import {
  isSingleBindingRoleId,
  mergeDomainPolicy,
  parseBindingSpec,
  parseDecisionConfidenceStrict,
  parseDecisionModeStrict,
  parseDomainDangerGuardModeStrict,
  parseDomainDeliveryModeStrict,
  parseDomainMergeStrategyStrict,
  parseMainReasoningEffortStrict,
  parsePermissionModeStrict,
  parseReasoningEffortStrict,
  parseSessionStyleStrict,
  requireLanguagePreference,
  validateDomainPolicy,
  type Domain,
  type DomainDecisionPolicyPatch,
  type DomainDeliveryPolicyPatch,
  type DomainKnowledgeRetrievalPolicyPatch,
  type DomainPolicy,
  type DomainPolicyPatch,
  type DomainPostCompletionPolicyPatch,
  type DomainReviewPolicyPatch,
  type DomainRoleOverridePatch,
  type DomainRolesPolicyPatch,
  type DomainSafetyPolicyPatch,
  type DomainSessionPolicyPatch,
  type SingleBindingRoleId,
} from '../domain/types.js';
import { requireOutputMode } from '../domain/output-mode.js';

export const DOMAIN_CONFIG_SLASH_USAGE = [
  'Usage: $domain config <slug> [options | key=value ...]',
  '  --clear | --clear-policy                  Clear all policy overrides (inherit global)',
  '  --policy-json <json>                      Replace DomainPolicy from JSON object',
  '  --delivery-mode <mode|clear>              confirm_all | auto_local_confirm_remote | auto_all | mr_required',
  '  --merge-strategy <strategy|clear>         direct_merge | mr_only | squash_mr',
  '  --protect-default-branch <on|off|clear>   Protect default branch',
  '  --release-stages <csv|clear>              Release stages',
  '  --approval-stages <csv|clear>             Approval-required stages',
  '  --permission-mode <mode|clear>            readonly | ask | auto',
  '  --danger-guard <mode|clear>               strict | standard | off',
  '  --use-worktree <on|off|clear>             Auto Git worktree isolation',
  '  --safe-readonly-scripts <csv|clear>       Domain readonly script allowlist',
  '  --review-required <on|off|clear>          Require code review before delivery',
  '  --review-engine <engine|clear>            Preferred review engine',
  '  --main-binding <spec|clear>               Main session agent binding',
  '  --main-effort <level|clear>               Main reasoning effort (off..max | inherit)',
  '  --effort <level|clear>                    Default reasoning effort (off..max)',
  '  --session-style <sage|orchestrator|clear> Default WorkSession style',
  '  --output-mode <standard|minimal|clear>    Default output mode',
  '  --language <auto|zh-CN|en-US|clear>       Preferred language',
  '  --inject-workspace-context <on|off|clear> Inject workspace context',
  '  --main-offload-steps <n|clear>            Main readonly offload step threshold',
  '  --main-offload-ms <ms|clear>              Main readonly offload elapsed ms threshold',
  '  --role-override <roleId=spec>             Override role binding (repeatable)',
  '  --clear-role-override <roleId>            Clear role override (repeatable)',
  '  --decision-enabled <on|off|clear>         Enable/disable decision engine',
  '  --decision-mode <auto|dedicated|inherit|clear>',
  '  --decision-binding <spec|clear>           Dedicated decision agent binding',
  '  --decision-min-confidence <low|medium|high|clear>',
  '  --kr-enabled <on|off|clear>               Enable/disable knowledge retrieval',
  '  --kr-timeout-ms <ms|clear>                Knowledge retrieval timeout (ms)',
  '  --kr-max-wrapup-hits <n|clear>            Max wrap-up hits',
  '  --kr-max-kb-hits <n|clear>                Max external KB hits',
  '  --guidelines <text|clear>                 Domain behavioral guidelines',
].join('\n');

function splitSlashTokens(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function isClearToken(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower === '' || lower === 'clear' || lower === 'null' || lower === 'reset';
}

function parseTriStateBool(raw: string, flagName: string): boolean | null {
  const cleaned = raw.trim().toLowerCase();
  if (isClearToken(cleaned)) return null;
  if (cleaned === 'on' || cleaned === 'true' || cleaned === '1' || cleaned === 'yes') return true;
  if (cleaned === 'off' || cleaned === 'false' || cleaned === '0' || cleaned === 'no') return false;
  throw new Error(`Invalid value '${raw}' for ${flagName}. Expected on, off, or clear.`);
}

function parseIntOrClear(raw: string, flagName: string): number | null {
  const trimmed = raw.trim();
  if (isClearToken(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new Error(`Invalid value '${raw}' for ${flagName}. Expected an integer or 'clear'.`);
  }
  return n;
}

function parseCsvOrClear(raw: string): readonly string[] | null {
  const trimmed = raw.trim();
  if (isClearToken(trimmed)) return null;
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseRoleOverrideArg(raw: string): {
  readonly roleId: SingleBindingRoleId;
  readonly spec: string;
} {
  const eqIdx = raw.indexOf('=');
  if (eqIdx <= 0) {
    throw new Error(
      `Invalid --role-override '${raw}'. Expected '<roleId>=<harness:target[@model]>' (e.g. fixer=native:openai@gpt-5).`,
    );
  }
  const roleId = raw.slice(0, eqIdx).trim().toLowerCase();
  const spec = raw.slice(eqIdx + 1).trim();
  if (!isSingleBindingRoleId(roleId)) {
    throw new Error(`Unknown or non-single-binding role '${roleId}' in --role-override.`);
  }
  if (!spec) {
    throw new Error(`Missing binding spec for role '${roleId}' in --role-override.`);
  }
  return { roleId, spec };
}

export interface ExecuteDomainConfigSlashResult {
  readonly kind: 'help' | 'updated';
  readonly domain?: Domain;
  readonly title: string;
  readonly body: string;
}

export function executeDomainConfigSlashCommand(
  app: OrcApp,
  rawArgs: string,
  defaultSlug: string,
): ExecuteDomainConfigSlashResult {
  const tokens = splitSlashTokens(rawArgs.trim());
  if (tokens.length === 0 || tokens[0] === 'help' || tokens[0] === '--help' || tokens[0] === '-h') {
    return {
      kind: 'help',
      title: 'Domain Policy Config',
      body: DOMAIN_CONFIG_SLASH_USAGE,
    };
  }

  let slug = defaultSlug;
  let startIdx = 0;
  if (!tokens[0]!.startsWith('-') && !tokens[0]!.includes('=')) {
    slug = tokens[0]!;
    startIdx = 1;
  }

  const existing = app.domains.resolve(slug);
  if (startIdx >= tokens.length) {
    const effective = app.domains.resolveEffectivePolicy(existing);
    const counts = app.domains.getLinkedCounts(existing.slug);
    return {
      kind: 'help',
      domain: existing,
      title: `Domain · ${existing.slug}`,
      body: `${formatDomainDetailLines(existing, effective, counts).join('\n')}\n\n${DOMAIN_CONFIG_SLASH_USAGE}`,
    };
  }

  let policyTouched = false;
  let policyBase: DomainPolicy | undefined = existing.policy;

  const deliveryPatch: Record<string, unknown> = {};
  const safetyPatch: Record<string, unknown> = {};
  const reviewPatch: Record<string, unknown> = {};
  const postCompletionPatch: Record<string, unknown> = {};
  const sessionPatch: Record<string, unknown> = {};
  const rolesPatch: Record<string, DomainRoleOverridePatch | null> = {};
  const decisionPatch: Record<string, unknown> = {};
  const krPatch: Record<string, unknown> = {};
  let guidelinesPatch: string | null | undefined;

  const applyKeyValue = (keyRaw: string, valRaw: string): void => {
    const key = keyRaw.trim();
    const val = valRaw.trim();

    if (key.startsWith('roles.')) {
      const roleId = key.slice('roles.'.length).trim().toLowerCase();
      if (!isSingleBindingRoleId(roleId)) {
        throw new Error(`Unknown role '${roleId}' in '${key}'.`);
      }
      if (isClearToken(val)) {
        rolesPatch[roleId] = null;
      } else {
        rolesPatch[roleId] = { binding: parseBindingSpec(val) };
      }
      return;
    }

    switch (key) {
      case '--delivery-mode':
      case 'delivery.mode':
      case 'deliveryMode':
        deliveryPatch['mode'] = isClearToken(val) ? null : parseDomainDeliveryModeStrict(val);
        return;
      case '--merge-strategy':
      case 'delivery.mergeStrategy':
      case 'mergeStrategy':
        deliveryPatch['mergeStrategy'] = isClearToken(val)
          ? null
          : parseDomainMergeStrategyStrict(val);
        return;
      case '--protect-default-branch':
      case 'delivery.protectDefaultBranch':
      case 'protectDefaultBranch':
        deliveryPatch['protectDefaultBranch'] = parseTriStateBool(val, key);
        return;
      case '--release-stages':
      case 'delivery.releaseStages':
      case 'releaseStages':
        deliveryPatch['releaseStages'] = parseCsvOrClear(val);
        return;
      case '--approval-stages':
      case 'delivery.approvalRequiredStages':
      case 'approvalRequiredStages':
        deliveryPatch['approvalRequiredStages'] = parseCsvOrClear(val);
        return;
      case '--permission-mode':
      case 'safety.permissionMode':
      case 'permissionMode':
        safetyPatch['permissionMode'] = isClearToken(val) ? null : parsePermissionModeStrict(val);
        return;
      case '--danger-guard':
      case 'safety.dangerGuard':
      case 'dangerGuard':
        safetyPatch['dangerGuard'] = isClearToken(val)
          ? null
          : parseDomainDangerGuardModeStrict(val);
        return;
      case '--use-worktree':
      case 'safety.useWorktree':
      case 'useWorktree':
        safetyPatch['useWorktree'] = parseTriStateBool(val, key);
        return;
      case '--safe-readonly-scripts':
      case 'safety.safeReadonlyScripts':
      case 'safeReadonlyScripts':
        safetyPatch['safeReadonlyScripts'] = parseCsvOrClear(val);
        return;
      case '--review-required':
      case 'review.requiredBeforeDelivery':
        reviewPatch['requiredBeforeDelivery'] = parseTriStateBool(val, key);
        return;
      case '--review-engine':
      case 'review.engine':
        reviewPatch['engine'] = isClearToken(val) ? null : val;
        return;
      case '--review-save':
      case 'review.saveByDefault':
        reviewPatch['saveByDefault'] = parseTriStateBool(val, key);
        return;
      case '--post-completion-enabled':
      case 'postCompletion.enabled':
        postCompletionPatch['enabled'] = parseTriStateBool(val, key);
        return;
      case '--require-tracker-update':
      case 'postCompletion.requireTrackerUpdate':
        postCompletionPatch['requireTrackerUpdate'] = parseTriStateBool(val, key);
        return;
      case '--main-binding':
      case 'session.mainBinding':
      case 'mainBinding':
        sessionPatch['mainBinding'] = isClearToken(val) ? null : parseBindingSpec(val);
        return;
      case '--main-effort':
      case 'session.mainReasoningEffort':
      case 'mainReasoningEffort':
        sessionPatch['mainReasoningEffort'] = isClearToken(val)
          ? null
          : parseMainReasoningEffortStrict(val);
        return;
      case '--effort':
      case 'session.reasoningEffort':
      case 'reasoningEffort':
        sessionPatch['reasoningEffort'] = isClearToken(val) ? null : parseReasoningEffortStrict(val);
        return;
      case '--session-style':
      case 'session.defaultSessionStyle':
      case 'defaultSessionStyle':
        sessionPatch['defaultSessionStyle'] = isClearToken(val)
          ? null
          : parseSessionStyleStrict(val);
        return;
      case '--output-mode':
      case 'session.outputMode':
      case 'outputMode':
        sessionPatch['outputMode'] = isClearToken(val) ? null : requireOutputMode(val);
        return;
      case '--language':
      case 'session.language':
      case 'language':
        sessionPatch['language'] = isClearToken(val) ? null : requireLanguagePreference(val);
        return;
      case '--inject-workspace-context':
      case 'session.injectWorkspaceContext':
      case 'injectWorkspaceContext':
        sessionPatch['injectWorkspaceContext'] = parseTriStateBool(val, key);
        return;
      case '--main-offload-steps':
      case 'session.mainOffloadMaxReadonlySteps':
      case 'mainOffloadMaxReadonlySteps':
        sessionPatch['mainOffloadMaxReadonlySteps'] = parseIntOrClear(val, key);
        return;
      case '--main-offload-ms':
      case 'session.mainOffloadMaxElapsedMs':
      case 'mainOffloadMaxElapsedMs':
        sessionPatch['mainOffloadMaxElapsedMs'] = parseIntOrClear(val, key);
        return;
      case '--role-override': {
        const { roleId, spec } = parseRoleOverrideArg(val);
        rolesPatch[roleId] = isClearToken(spec) ? null : { binding: parseBindingSpec(spec) };
        return;
      }
      case '--clear-role-override': {
        const roleId = val.toLowerCase();
        if (!isSingleBindingRoleId(roleId)) {
          throw new Error(`Unknown or non-single-binding role '${val}' for --clear-role-override.`);
        }
        rolesPatch[roleId] = null;
        return;
      }
      case '--decision-enabled':
      case 'decision.enabled':
        decisionPatch['enabled'] = parseTriStateBool(val, key);
        return;
      case '--decision-mode':
      case 'decision.mode':
        decisionPatch['mode'] = isClearToken(val) ? null : parseDecisionModeStrict(val);
        return;
      case '--decision-binding':
      case 'decision.binding':
        decisionPatch['binding'] = isClearToken(val) ? null : parseBindingSpec(val);
        return;
      case '--decision-min-confidence':
      case 'decision.minConfidence':
        decisionPatch['minConfidence'] = isClearToken(val)
          ? null
          : parseDecisionConfidenceStrict(val);
        return;
      case '--decision-effort':
      case 'decision.reasoningEffort':
        decisionPatch['reasoningEffort'] = isClearToken(val)
          ? null
          : parseReasoningEffortStrict(val);
        return;
      case '--decision-timeout-ms':
      case 'decision.timeoutMs':
        decisionPatch['timeoutMs'] = parseIntOrClear(val, key);
        return;
      case '--decision-audit':
      case 'decision.auditEnabled':
        decisionPatch['auditEnabled'] = parseTriStateBool(val, key);
        return;
      case '--kr-enabled':
      case 'knowledgeRetrieval.enabled':
        krPatch['enabled'] = parseTriStateBool(val, key);
        return;
      case '--kr-timeout-ms':
      case 'knowledgeRetrieval.timeoutMs':
        krPatch['timeoutMs'] = parseIntOrClear(val, key);
        return;
      case '--kr-max-wrapup-hits':
      case 'knowledgeRetrieval.maxWrapupHits':
        krPatch['maxWrapupHits'] = parseIntOrClear(val, key);
        return;
      case '--kr-max-kb-hits':
      case 'knowledgeRetrieval.maxKbHits':
        krPatch['maxKbHits'] = parseIntOrClear(val, key);
        return;
      case '--kr-max-context-chars':
      case 'knowledgeRetrieval.maxContextChars':
        krPatch['maxContextChars'] = parseIntOrClear(val, key);
        return;
      case '--kr-max-worker-brief-chars':
      case 'knowledgeRetrieval.maxWorkerBriefChars':
        krPatch['maxWorkerBriefChars'] = parseIntOrClear(val, key);
        return;
      case '--kr-decision-query':
      case 'knowledgeRetrieval.useDecisionQuery':
        krPatch['useDecisionQuery'] = parseTriStateBool(val, key);
        return;
      case '--kr-quick-external-kb':
      case 'knowledgeRetrieval.includeQuickExternalKb':
        krPatch['includeQuickExternalKb'] = parseTriStateBool(val, key);
        return;
      case '--guidelines':
      case 'guidelines':
        guidelinesPatch = isClearToken(val) ? null : val;
        return;
      default:
        throw new Error(`Unknown domain config option '${key}'. Run '$domain config --help' for usage.`);
    }
  };

  for (let i = startIdx; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--clear' || tok === '--clear-policy') {
      policyTouched = true;
      policyBase = undefined;
      continue;
    }
    if (tok === '--policy-json') {
      const nextVal = tokens[i + 1];
      if (nextVal === undefined) {
        throw new Error("Missing JSON value after '--policy-json'.");
      }
      i += 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(nextVal);
      } catch (err) {
        throw new Error(
          `Invalid --policy-json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      policyTouched = true;
      policyBase = validateDomainPolicy(parsed);
      continue;
    }
    if (tok.startsWith('--policy-json=')) {
      const rawJson = tok.slice('--policy-json='.length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        throw new Error(
          `Invalid --policy-json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      policyTouched = true;
      policyBase = validateDomainPolicy(parsed);
      continue;
    }
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0) {
        applyKeyValue(tok.slice(0, eqIdx), tok.slice(eqIdx + 1));
      } else {
        const nextVal = tokens[i + 1];
        if (nextVal === undefined) {
          throw new Error(`Missing value after '${tok}'.`);
        }
        i += 1;
        applyKeyValue(tok, nextVal);
      }
      continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0) {
      applyKeyValue(tok.slice(0, eqIdx), tok.slice(eqIdx + 1));
      continue;
    }
    throw new Error(`Unexpected token '${tok}'. Run '$domain config --help' for usage.`);
  }

  const hasPatch =
    Object.keys(deliveryPatch).length > 0 ||
    Object.keys(safetyPatch).length > 0 ||
    Object.keys(reviewPatch).length > 0 ||
    Object.keys(postCompletionPatch).length > 0 ||
    Object.keys(sessionPatch).length > 0 ||
    Object.keys(rolesPatch).length > 0 ||
    Object.keys(decisionPatch).length > 0 ||
    Object.keys(krPatch).length > 0 ||
    guidelinesPatch !== undefined;

  let nextPolicy: DomainPolicy | null | undefined;
  if (hasPatch) {
    policyTouched = true;
    const patch: DomainPolicyPatch = {
      ...(Object.keys(deliveryPatch).length > 0
        ? { delivery: deliveryPatch as DomainDeliveryPolicyPatch }
        : {}),
      ...(Object.keys(safetyPatch).length > 0
        ? { safety: safetyPatch as DomainSafetyPolicyPatch }
        : {}),
      ...(Object.keys(reviewPatch).length > 0
        ? { review: reviewPatch as DomainReviewPolicyPatch }
        : {}),
      ...(Object.keys(postCompletionPatch).length > 0
        ? { postCompletion: postCompletionPatch as DomainPostCompletionPolicyPatch }
        : {}),
      ...(Object.keys(sessionPatch).length > 0
        ? { session: sessionPatch as DomainSessionPolicyPatch }
        : {}),
      ...(Object.keys(rolesPatch).length > 0
        ? { roles: rolesPatch as DomainRolesPolicyPatch }
        : {}),
      ...(Object.keys(decisionPatch).length > 0
        ? { decision: decisionPatch as DomainDecisionPolicyPatch }
        : {}),
      ...(Object.keys(krPatch).length > 0
        ? { knowledgeRetrieval: krPatch as DomainKnowledgeRetrievalPolicyPatch }
        : {}),
      ...(guidelinesPatch !== undefined ? { guidelines: guidelinesPatch } : {}),
    };
    nextPolicy = mergeDomainPolicy(policyBase, patch) ?? null;
  } else if (policyTouched) {
    nextPolicy = policyBase ?? null;
  }

  const updated = app.domains.update(existing.slug, {
    ...(policyTouched ? { policy: nextPolicy ?? null } : {}),
  });
  const effective = app.domains.resolveEffectivePolicy(updated);
  const counts = app.domains.getLinkedCounts(updated.slug);
  return {
    kind: 'updated',
    domain: updated,
    title: `Updated domain policy '${updated.slug}'`,
    body: formatDomainDetailLines(updated, effective, counts).join('\n'),
  };
}
