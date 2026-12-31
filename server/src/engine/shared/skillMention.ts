// 句中引用「手动」的 skill（如「给按钮加动效 /interaction-motion」）：把 SKILL.md 正文附在发给 CLI 的消息末尾。
// 原因：CLI 只展开消息开头的 /名字；句中的要靠模型调 Skill 工具，而「手动」的 skill 不在模型的清单里，
// 且 CLI 判断「用户本轮是否输入过 /名字」时不看执行中的插话（queued_command 附件），会直接拒绝调用（2.1.326 / 2.1.332 实测）。
// 附加内容只给模型看：界面、排队列表用原文，读会话记录时由 stripSkillBlock 去掉。

import { needsSkillDirectory, resolveMentionSource } from './skillSource.js';

/** 标记对：第一对用于生成，其余是旧版本写进会话记录的，只用来剥离 */
const TAGS = [
  ['<skill-content>', '</skill-content>'],
  ['<cosyee-skill>', '</cosyee-skill>'],
] as const;
const [OPEN, CLOSE] = TAGS[0];
const NOTE =
  'The user invoked the skill(s) below by typing /name in the message above. The full instructions are included: follow them directly, and do not call the Skill tool for them.';
/** 委派时随任务附上的 skill 用这句说明 */
export const TASK_SKILL_NOTE =
  'The skill(s) below were provided for this task. The full instructions are included: follow them directly when relevant.';
const PARTIAL_NOTE = 'Follow only the instructions included below. Skills marked unavailable were not loaded.';
const NOTES = [NOTE, TASK_SKILL_NOTE, PARTIAL_NOTE];
/** 超限不交付正文，也不提供物理路径作为回退。 */
export const SKILL_BODY_MAX = 100_000;

export interface MentionedSkill {
  /** Opaque local version, never serialized with the prompt. */
  capabilityVersion?: string;
  name: string;
  body: string;
  dir: string;
}

// 前面不能是路径 / 网址 / 单词的一部分，后面不能还是名字字符或 /（排除 /a/b）；中文与标点可以紧挨着
const MENTION_RE = /(?<![\w./\\:~@-])\/([A-Za-z0-9][A-Za-z0-9._:@+-]*)(?![A-Za-z0-9._:@+/-])/g;

/** 消息里引用的名字（去重，按出现顺序）。以 / 开头的消息由 CLI 自己展开，返回空 */
export function skillMentions(text: string, includeLeading = false): string[] {
  if (!includeLeading && text.trimStart().startsWith('/')) return [];
  const out = new Set<string>();
  for (const m of text.matchAll(MENTION_RE)) out.add(m[1]!.replace(/[.:]+$/, '')); // 句末的英文句号 / 冒号
  return [...out];
}

/** 在消息末尾附上 skill 正文；resolve 返回 null 的名字不附。没有可附的返回原文 */
export function appendSkills(text: string, resolve: (name: string) => MentionedSkill | null): string {
  const skills = skillMentions(text)
    .map(resolve)
    .filter((s): s is MentionedSkill => s !== null);
  return skills.length ? `${text}\n\n${renderSkillBlock(skills, NOTE)}` : text;
}

/** 只有实际附上正文才生成 Skill: 行。 */
export function renderSkillBody(name: string, body: string, dir: string): string {
  const root = dir.replace(/\\/g, '/');
  const resolved = body.length > SKILL_BODY_MAX ? null : resolveMentionSource(body, root);
  if (resolved === null || resolved.length > SKILL_BODY_MAX) {
    return `Skill unavailable: ${name} (instructions too long; not loaded).`.replaceAll(CLOSE, '<\\/skill-content>');
  }
  const base = root && needsSkillDirectory(resolved) ? `\nBase directory for this skill: ${root}` : '';
  return `Skill: ${name}${base}\n\n${resolved.trim()}`.replaceAll(CLOSE, '<\\/skill-content>');
}

/** 生成 <skill-content> 段（含说明和各 skill 的正文） */
export function renderSkillBlock(skills: MentionedSkill[], note: string): string {
  const parts = skills.map(s => renderSkillBody(s.name, s.body, s.dir));
  if (parts.some(part => part.startsWith('Skill unavailable:'))) note = PARTIAL_NOTE;
  return `${OPEN}\n${note}\n\n${parts.join('\n\n---\n\n')}\n${CLOSE}`;
}

/** 去掉 appendSkills 附加的部分，还原用户的原文（CLI 可能把几条消息合并成一条，所以去掉每一处） */
export function stripSkillBlock(text: string): string {
  let out = text;
  for (const [open, close] of TAGS) {
    for (const note of NOTES) {
      const head = `\n\n${open}\n${note}`;
      for (let i = out.indexOf(head); i >= 0; i = out.indexOf(head, i)) {
        const end = out.indexOf(close, i);
        if (end < 0) break;
        out = out.slice(0, i) + out.slice(end + close.length);
      }
    }
  }
  return out;
}
