// 委派子代理的上下文压缩。
// 宿主阈值：上下文用量涨到这里，由 Cosyee 统一走「等工具结束中断 → 交接轮 → 后端压缩 → 带交接笔记续接」（见 jobs.ts）。
// 各后端自己的自动压缩只作兜底：触发点调到模型窗口约 90%（且高于宿主阈值），宿主压缩失败时才由它接手。
export const DELEGATE_AUTO_COMPACT_TOKENS = 190_000;

/** 宿主阈值的环境变量覆盖（只用于测试 / 端到端验证，如设成 30000 用便宜模型快速触发） */
export const DELEGATE_COMPACT_TOKENS_ENV = 'COSYEE_DELEGATE_COMPACT_TOKENS';

/** 实际生效的宿主压缩阈值：环境变量是 ≥ 1000 的整数就用它，否则 DELEGATE_AUTO_COMPACT_TOKENS */
export function delegateCompactTokens(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[DELEGATE_COMPACT_TOKENS_ENV];
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1000 ? n : DELEGATE_AUTO_COMPACT_TOKENS;
}

/** 后端原生自动压缩（兜底）的触发比例：模型窗口的 90% */
export const DELEGATE_NATIVE_COMPACT_RATIO = 0.9;

/** 兜底触发点：窗口 × 90%，但不低于宿主阈值（窗口太小时退回宿主阈值，保证宿主先触发或同时触发） */
export function nativeCompactTokens(contextWindow: number): number {
  return Math.max(DELEGATE_AUTO_COMPACT_TOKENS, Math.floor(contextWindow * DELEGATE_NATIVE_COMPACT_RATIO));
}

/** 交接轮提示：宿主在压缩前发给子代理，让它把重点写成笔记（宿主保存，压缩后随续接提示带回） */
export const COMPACT_HANDOFF_PROMPT =
  '[Host notice, not a user message] Your context is about to be compacted. Write a handoff note for yourself: goal, what is done, what is in progress, next steps, key file paths and findings, pitfalls already hit. Only write the note — do not call tools or continue the task in this reply.';

/** 续接提示：压缩完成（或失败）后带上交接笔记让子代理继续原任务 */
export function compactResumePrompt(note: string, compacted: boolean): string {
  const head = compacted
    ? '[Host notice, not a user message] Context was compacted. Your handoff note from just before compaction:'
    : '[Host notice, not a user message] Context compaction did not complete. Your handoff note:';
  return `${head}\n\n${note.trim() || '(empty)'}\n\nContinue the original task from where you left off.`;
}
