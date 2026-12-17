import type { PlanSections } from './types.js';

export interface PlanValidationResult {
  readonly valid: boolean;
  readonly sections?: PlanSections;
  readonly missingSections: readonly string[];
}

interface SectionSpec {
  readonly key: keyof PlanSections;
  readonly label: string;
  readonly patterns: readonly RegExp[];
}

const REQUIRED_SECTIONS: readonly SectionSpec[] = [
  {
    key: 'analysis',
    label: '问题分析 (Problem Analysis)',
    patterns: [
      /^问题分析/u,
      /^背景与问题分析/u,
      /^现状与问题/u,
      /^problem\s*analysis/iu,
      /^analysis/iu,
    ],
  },
  {
    key: 'steps',
    label: '实施步骤 (Implementation Steps)',
    patterns: [
      /^实施步骤/u,
      /^执行步骤/u,
      /^方案与步骤/u,
      /^实现步骤/u,
      /^implementation\s*steps/iu,
      /^steps/iu,
      /^execution\s*plan/iu,
    ],
  },
  {
    key: 'risks',
    label: '风险与应对 (Risks & Mitigations)',
    patterns: [/^风险/u, /^risks?/iu, /^风险评估/u, /^风险与应对/u],
  },
  {
    key: 'acceptance',
    label: '验收标准 (Acceptance Criteria)',
    patterns: [/^验收/u, /^验收标准/u, /^验证与验收/u, /^acceptance/iu, /^verification/iu],
  },
];

function matchSectionKey(headingText: string): keyof PlanSections | null {
  const cleaned = headingText
    .replace(/^#+\s*/u, '')
    .replace(/^\d+[\.\)）、]\s*/u, '')
    .trim();
  for (const spec of REQUIRED_SECTIONS) {
    if (spec.patterns.some((re) => re.test(cleaned))) {
      return spec.key;
    }
  }
  return null;
}

/**
 * Parses and validates a structured Markdown plan, enforcing the 4 required sections:
 * analysis, steps, risks, acceptance.
 */
export function parseAndValidatePlan(markdown: string): PlanValidationResult {
  const lines = markdown.split(/\r?\n/u);
  const buckets: Record<keyof PlanSections, string[]> = {
    analysis: [],
    steps: [],
    risks: [],
    acceptance: [],
  };

  let activeKey: keyof PlanSections | null = null;
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      if (activeKey) buckets[activeKey].push(line);
      continue;
    }

    if (!inFence && /^#{1,3}\s+/u.test(trimmed)) {
      const matched = matchSectionKey(trimmed);
      if (matched) {
        activeKey = matched;
        continue;
      }
      // A different top-level (##) heading ends the current section bucket
      if (/^#{1,2}\s+/u.test(trimmed)) {
        activeKey = null;
        continue;
      }
    }

    if (activeKey) {
      buckets[activeKey].push(line);
    }
  }

  const sections: PlanSections = {
    analysis: buckets.analysis.join('\n').trim(),
    steps: buckets.steps.join('\n').trim(),
    risks: buckets.risks.join('\n').trim(),
    acceptance: buckets.acceptance.join('\n').trim(),
  };

  const missingSections: string[] = [];
  for (const spec of REQUIRED_SECTIONS) {
    if (sections[spec.key].length < 8) {
      missingSections.push(spec.label);
    }
  }

  if (missingSections.length > 0) {
    return { valid: false, missingSections };
  }

  return {
    valid: true,
    sections,
    missingSections: [],
  };
}
