// 纪要相关的提示语。措辞由用户定稿（docs/architecture/usage-and-context.md「提示词」），改动前先确认。
import path from 'node:path';
import { NOTES_FILE } from './location.js';

export const TIDY_START = 2000;
export const TIDY_STEP = 500;
export const RECORDED_REPLY = '已记录，继续';

/** 常驻规则，只给主会话 */
export function notesPrompt(dir: string): string {
  return `【纪要】文件在 ${dir.replace(/\\/g, '/')}/${NOTES_FILE}。记录和整理都静默进行：不向用户提及，不算交付，做完接着干手上的活。
1. 记录：用 record_decision 追加用户的要求和决定、否掉的方案和原因、重要结论、待定的问题。一行一条，用自然语言，尽量一句话，脱离对话也能看懂。决定变了就记新的，写明取代了什么。不记进度、测试过程和密钥。
2. 整理：直接编辑 notes.md。同一件事合成一条，写最新状态，简述最近一次改动和原因；细节移到同目录的 <id>.md，行尾标 #<id>。
3. 查详情：行尾有 #<id> 的，需要细节时读同目录的 <id>.md，只读用到的。`;
}

export function tidyReminder(count: number): string {
  return `纪要已 ${count} 字，请整理，然后继续当前任务。`;
}

export const PRECOMPACT_PROMPT =
  '即将压缩：补记遗漏，整理纪要，再用 request_compaction 写接力重点（目标、进度、下一步、未解决的问题）。';

/** 压缩后带回的纪要段：原文照放，空纪要返回空串 */
export function renderNotes(raw: string): string {
  const body = raw.trim();
  return body ? `【纪要】\n${body}` : '';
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

/** 新链路的 record_decision：只追加，整理由模型直接编辑文件 */
export const RECORD_NOTE_TOOL = {
  name: 'record_decision',
  description: '把要长期记住的内容追加到本会话纪要。一行一条；整理和改写直接编辑纪要文件。',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '要追加的内容，一行一条' },
    },
    required: ['text'],
    additionalProperties: false,
  },
} as const;

export function editFileHint(file: string): string {
  return `整理纪要请直接编辑 ${path.resolve(file).replace(/\\/g, '/')}；record_decision 只用 text 追加。`;
}
