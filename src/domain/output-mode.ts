export type OutputMode = 'standard' | 'minimal';

export const OUTPUT_MODES: readonly OutputMode[] = ['standard', 'minimal'] as const;
export const DEFAULT_OUTPUT_MODE: OutputMode = 'standard';

export type OutputModePromptContext = 'default' | 'council_seat' | 'council_master';

export const MINIMAL_OUTPUT_MODE_PROMPT = [
  '## Output Mode: Minimal (极简模式)',
  'You are running in **Minimal Output Mode**. Keep every reply ultra-concise and decision-oriented, matching the user language (default Simplified Chinese when the user writes Chinese).',
  'Include ONLY the applicable items below — omit any section that does not apply; no greetings, filler, background recap, step-by-step narration, or closing restatements:',
  '- **关键事实**：与当前问题直接相关的已核实事实、证据、路径或关键指标。',
  '- **结论与决策**：直接给出结论、已执行动作或明确推荐（有结论时优先置顶）。',
  '- **问题**：真实存在的阻塞、风险、不确定点或待确认问题（不得为精简而省略失败或关键风险）。',
  '- **选择**：需要用户拍板、权衡或确认下一步时，给出 2–3 个清晰互斥的选项（每项一行，标注推荐项与核心取舍）。',
  'Use compact bullets (aim for one line per point). If the user explicitly asks for exact code, diff, or JSON, return it cleanly with minimal surrounding prose.',
].join('\n');

export const MINIMAL_COUNCIL_SEAT_PROMPT = [
  '## Output Mode: Minimal (极简模式 · 席位输出)',
  'Respond strictly in compact bullet points covering only: 关键事实/依据、结论与建议、主要风险/问题、可选方案（如有取舍）。No greetings, filler, or lengthy prose.',
].join('\n');

export const MINIMAL_COUNCIL_MASTER_PROMPT = [
  '## Output Mode: Minimal (极简模式 · 主席综合)',
  'Override verbosity from the base synthesis template. Compress the Council verdict strictly into the applicable items below (cite seat names like `[alpha]` inline; omit filler and empty sections):',
  '- **关键事实与共识**：各席位已核实的事实与一致点。',
  '- **结论与决策**：直接给出最终推荐与核心理由。',
  '- **问题与分歧**：实质分歧、关键风险或失败席位。',
  '- **选择**：需要用户拍板时给出 2–3 个清晰选项（标注推荐项与核心取舍）。',
].join('\n');

export function isOutputMode(value: unknown): value is OutputMode {
  return value === 'standard' || value === 'minimal';
}

export function normalizeOutputMode(value: unknown): OutputMode {
  return isOutputMode(value) ? value : DEFAULT_OUTPUT_MODE;
}

export function parseOutputMode(raw: string): OutputMode | undefined {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  if (
    normalized === 'standard' ||
    normalized === 'std' ||
    normalized === 'normal' ||
    normalized === 'default' ||
    normalized === '标准' ||
    normalized === '标准模式'
  ) {
    return 'standard';
  }
  if (
    normalized === 'minimal' ||
    normalized === 'min' ||
    normalized === 'concise' ||
    normalized === 'brief' ||
    normalized === '极简' ||
    normalized === '极简模式'
  ) {
    return 'minimal';
  }
  return undefined;
}

export function requireOutputMode(raw: string): OutputMode {
  const parsed = parseOutputMode(raw);
  if (!parsed) {
    throw new Error(`Invalid output mode '${raw}'. Expected 'standard' or 'minimal'.`);
  }
  return parsed;
}

export function toggleOutputMode(current: OutputMode): OutputMode {
  return current === 'minimal' ? 'standard' : 'minimal';
}

export function formatOutputModeDescription(mode: OutputMode): string {
  return mode === 'minimal'
    ? 'minimal (极简模式：仅输出关键事实、结论与决策、问题与选项)'
    : 'standard (标准模式)';
}

export function buildOutputModeSystemPrompt(
  mode: OutputMode,
  options?: { readonly context?: OutputModePromptContext },
): string | undefined {
  if (mode !== 'minimal') return undefined;
  switch (options?.context) {
    case 'council_seat':
      return MINIMAL_COUNCIL_SEAT_PROMPT;
    case 'council_master':
      return MINIMAL_COUNCIL_MASTER_PROMPT;
    default:
      return MINIMAL_OUTPUT_MODE_PROMPT;
  }
}

/**
 * `@harnix/acp` omits `systemPrompt` once `conn.historyReplayed === true` (subsequent turns or
 * resumed `loadSession` connections). Emit a lightweight non-persisted per-turn directive on
 * continuing ACP sessions so mid-session `standard <-> minimal` switches take effect immediately.
 */
export function buildAcpTurnOutputModeDirective(
  mode: OutputMode,
  previousMode?: OutputMode,
): string | undefined {
  if (mode === 'minimal') {
    return [
      '[Output Mode: Minimal (极简模式)]',
      '本轮仅输出适用项：关键事实、结论与决策、问题、选择（需决策时给 2–3 个清晰选项并标推荐项）；省略客套、铺垫与过程复述。',
    ].join('\n');
  }
  if (previousMode === 'minimal') {
    return [
      '[Output Mode: Standard (标准模式)]',
      '输出模式已切回标准模式：解除此前的极简输出限制，恢复正常完整回复。',
    ].join('\n');
  }
  return undefined;
}

export function applyAcpTurnOutputModeDirective(
  input: string,
  mode: OutputMode,
  previousMode?: OutputMode,
): string {
  const directive = buildAcpTurnOutputModeDirective(mode, previousMode);
  if (!directive) return input;
  return `${directive}\n\n${input}`;
}
