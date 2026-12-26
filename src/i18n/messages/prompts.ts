export const PROMPTS_EN = {
  'prompt.langRule':
    '- **Clear & concise**: Use plain, direct language matching the user (default English when the user language is unspecified). Lead with conclusions and choices; never dump internal tool names, database IDs, or ceremony jargon.',
  'prompt.output.minimalDirective':
    '[Output Mode: Minimal]\nRespond with applicable sections only: Key Facts, Conclusion & Decision, Questions/Risks, Choices (2-3 clear options with recommended item when decision is needed). Omit greetings, filler, and step-by-step recaps.',
  'prompt.output.standardDirective':
    '[Output Mode: Standard]\nOutput mode switched back to standard: lift prior minimal verbosity limits and resume normal complete responses.',
  'prompt.gate.unlocked':
    'Phase write gate unlocked: workspace edits, transition to active, and execution are now permitted per session policy.',
  'prompt.gate.intentConfirm':
    'Currently in intent alignment phase: workspace writes and mutating/complex shell commands are locked (read-only file tools and simple read-only commands allowed; avoid $()/redirections). Unlock via `session_update_policy(phaseGate="none")` once the user confirms.',
  'prompt.gate.planApproval':
    'Currently awaiting formal plan approval: workspace writes and mutating/complex shell commands are locked. Save a validated 4-section plan (`session_save_plan`) and wait for approval.',
  'prompt.gate.readonlyOnly':
    'Pure read-only research session: workspace writes and mutating/complex shell commands remain locked. Gather firsthand evidence and report findings only.',
} as const;

export type PromptsMessageKey = keyof typeof PROMPTS_EN;

export const PROMPTS_ZH: Record<PromptsMessageKey, string> = {
  'prompt.langRule':
    '- **Clear & concise**: Use plain, direct language matching the user (default Simplified Chinese if user writes Chinese or language is unspecified). Lead with conclusions and choices; never dump internal tool names, database IDs, or ceremony jargon.',
  'prompt.output.minimalDirective':
    '[Output Mode: Minimal (极简模式)]\n本轮仅输出适用项：关键事实、结论与决策、问题、选择（需决策时给 2–3 个清晰选项并标推荐项）；省略客套、铺垫与过程复述。',
  'prompt.output.standardDirective':
    '[Output Mode: Standard (标准模式)]\n输出模式已切回标准模式：解除此前的极简输出限制，恢复正常完整回复。',
  'prompt.gate.unlocked':
    '阶段写门禁已解除：现在允许按会话策略执行工作区修改、进入 active 状态或推进后续实施。',
  'prompt.gate.intentConfirm':
    '当前处于意图与方案对齐阶段，工作区写操作及复杂/变更类 shell 命令被系统锁定（仅放行只读文件工具与简单只读查询命令，避免 `$()`/重定向）；如需开始实施，须待用户确认后调用 `session_update_policy(phaseGate="none")` 解锁。',
  'prompt.gate.planApproval':
    '当前处于正式方案审批前阶段，工作区写操作及复杂/变更类 shell 命令被系统锁定（仅放行只读文件工具与简单只读查询命令，避免 `$()`/重定向）；请先完成 4 段方案（`session_save_plan`）并等待用户批准。',
  'prompt.gate.readonlyOnly':
    '当前为纯只读调研会话，工作区写操作及复杂/变更类 shell 命令被系统锁定（仅放行只读文件工具与简单只读查询命令，避免 `$()`/重定向），仅做一手查证与结论回报。',
};
