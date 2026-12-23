import type { AskQuestion, EngineReply } from '@cosyee/shared';
import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import { sanitizeQuestions } from '../../claude/promptStore.js';

export { PLAN_APPROVED_NOTE };

export const QUESTION_SKIP_DEFAULT = 'The user chose not to answer these questions. Continue with your best judgment.';
export const PLAN_REVISE_EMPTY = 'The user did not approve the plan. Revise the plan, or ask the user what to change.';
export const PLAN_REVISE_FILES_NOTE = '\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.';

/** 复用 promptStore.sanitizeQuestions 清洗提问列表，非数组返回空数组。 */
export function cleanQuestions(raw: unknown): AskQuestion[] {
  return Array.isArray(raw) ? sanitizeQuestions(raw) : [];
}

/** 按 main（kit/core.ts）逐字一致的格式拼装计划修改意见与 @"路径" Read 指引。 */
export function formatPlanRevise(feedback: string): string {
  const fb = typeof feedback === 'string' ? feedback.trim() : '';
  if (!fb) return PLAN_REVISE_EMPTY;
  const files = fb.includes('@"') ? PLAN_REVISE_FILES_NOTE : '';
  return `The user did not approve the plan. Their feedback:\n${fb}${files}`;
}

/** 按 main（kit/tools.ts）逐字一致的格式拼装问答结果。 */
export function formatQuestionAnswers(answers: Record<string, string>): string {
  const pairs = Object.entries(answers).map(([q, a]) => `"${q}"="${a}"`).join(', ');
  return `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`;
}

/** 将用户对计划/提问卡片的回应格式化为回传给模型的文本（与 main 逐字一致）。 */
export function formatCardReply(reply: EngineReply): string {
  switch (reply.kind) {
    case 'approve':
      return PLAN_APPROVED_NOTE;
    case 'revise':
      return formatPlanRevise(reply.feedback);
    case 'skip':
      return typeof reply.message === 'string' && reply.message.trim() ? reply.message : QUESTION_SKIP_DEFAULT;
    case 'answer':
      return formatQuestionAnswers(reply.answers ?? {});
  }
}
