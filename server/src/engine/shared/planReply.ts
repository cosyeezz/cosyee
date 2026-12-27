import type { AskQuestion, EngineReply } from '@cosyee/shared';

export const PLAN_APPROVED_NOTE = 'The plan was approved. Permission mode is now auto: you can edit files and run commands.';

/** AskUserQuestion 的 questions 输入清洗：只留字符串 / 布尔字段，丢弃畸形项 */
export function sanitizeQuestions(raw: unknown[]): AskQuestion[] {
  const out: AskQuestion[] = [];
  for (const q of raw) {
    if (!q || typeof q !== 'object') continue;
    const o = q as Record<string, unknown>;
    if (typeof o.question !== 'string' || !Array.isArray(o.options)) continue;
    const options: AskQuestion['options'] = [];
    for (const op of o.options) {
      if (!op || typeof op !== 'object') continue;
      const opObj = op as Record<string, unknown>;
      if (typeof opObj.label !== 'string') continue;
      options.push(typeof opObj.description === 'string' ? { label: opObj.label, description: opObj.description } : { label: opObj.label });
    }
    const item: AskQuestion = { question: o.question, options };
    if (typeof o.header === 'string') item.header = o.header;
    if (typeof o.multiSelect === 'boolean') item.multiSelect = o.multiSelect;
    out.push(item);
  }
  return out;
}

export const QUESTION_SKIP_DEFAULT = 'The user chose not to answer these questions. Continue with your best judgment.';
export const PLAN_REVISE_EMPTY = 'The user did not approve the plan. Revise the plan, or ask the user what to change.';
export const PLAN_REVISE_FILES_NOTE = '\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.';

/** 复用 promptStore.sanitizeQuestions 清洗提问列表，非数组返回空数组。 */
export function cleanQuestions(raw: unknown): AskQuestion[] {
  return Array.isArray(raw) ? sanitizeQuestions(raw) : [];
}

/** 拼装计划修改意见与 @"路径" Read 指引。 */
export function formatPlanRevise(feedback: string): string {
  const fb = typeof feedback === 'string' ? feedback.trim() : '';
  if (!fb) return PLAN_REVISE_EMPTY;
  const files = fb.includes('@"') ? PLAN_REVISE_FILES_NOTE : '';
  return `The user did not approve the plan. Their feedback:\n${fb}${files}`;
}

/** 拼装问答结果。 */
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
