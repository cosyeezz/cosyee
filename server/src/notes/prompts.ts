// 纪要相关的提示语。措辞由用户定稿（docs/architecture/usage-and-context.md「提示词」），改动前先确认。

export const TIDY_START = 2000;
export const TIDY_STEP = 500;
export const RECORDED_REPLY = '已记录，继续';

/** 公共工作规则不包含会话路径；保留原装配入口的目录参数。 */
export function notesPrompt(_dir: string): string {
  return `【纪要】记录静默进行，不向用户提及，不算交付，完成后继续当前任务。
1. 记录：有新信息就用 record_decision 直接追加，一行一条，脱离对话也能看懂。无需先翻旧纪要、分类或去重，不拆文件、不加编号。
2. 让接手者知道用户的要求和决定、否决的方案和原因、重要结论和依据、影响后续工作的进展、未解决的问题和下一步。决定变了就追加新决定，写明取代了什么。不记操作流水、冗长工具输出和密钥。
3. 查详情：行尾有 #<id> 的，需要细节时读同目录的 <id>.md，只读用到的。`;
}

/** 单独放在当前主会话末尾，路径不参与工具名替换。 */
export function notesLocation(file: string): string {
  return `【本会话纪要】仅在接手时先读完核心纪要，包括未整理的追加，长文件分段读完。结合最近有效对话和在办任务继续，不要重复委派进行中的工作。用户最新明确要求和决定优先于旧纪要，执行结果以核实后的状态为准。需要依据时按权限查阅同目录详情；应有的记录读不到，说明缺口并暂停依赖它的操作，不猜测、不跨任务查找。核心原件：${file}`;
}

export function tidyReminder(count: number): string {
  return `纪要已 ${count} 字，请整理，然后继续当前任务。`;
}

export const PRECOMPACT_PROMPT =
  '即将压缩：补记遗漏，整理纪要，再用 request_compaction 写接力重点（目标、进度、下一步、未解决的问题）。';

/** 压缩后带回的纪要段：原文照放，空纪要返回空串 */
export function renderNotes(raw: string): string {
  return raw.trim() ? `【纪要】\n${raw}` : '';
}

/** 按非空白字符计字数 */
export function countNoteChars(raw: string): number {
  return Array.from(raw.replace(/\s/g, '')).length;
}

/** 整理提醒的节奏：超过 2,000 字提醒一次，之后比上次多 500 字再提醒；整理变短后从新字数重新算 */
export function nextTidy(count: number, base: number): { remind: boolean; base: number } {
  if (count <= TIDY_START) return { remind: false, base: 0 };
  if (base === 0 || count >= base + TIDY_STEP) return { remind: true, base: count };
  return { remind: false, base: Math.min(base, count) };
}

export const SAVED_UNVERIFIED = '纪要追加已保存，但未能核实最新列表。不要重复追加，先核对本会话核心原件。';
export const SAVE_UNCERTAIN = '无法确认纪要是否完整保存。不要重复追加，先核对本会话核心原件。';

/** 主会话与 MCP 共用的追加声明。 */
export const RECORD_NOTE_TOOL = {
  name: 'record_decision',
  description: '向当前任务的核心纪要追加新记录，不替换旧内容。成功表示追加已保存，不表示已整理。',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '本次新增的事实，一行一条，脱离前文也能读懂。可一次追加多条，不传旧全文。' },
    },
    required: ['text'],
    additionalProperties: false,
  },
} as const;

export const APPEND_ONLY_ERROR = '仅支持用 text 追加新记录，不支持替换旧内容。';

/** 保留旧导出，但不再提供文件位置或改写建议。 */
export function editFileHint(_file: string): string {
  return APPEND_ONLY_ERROR;
}
