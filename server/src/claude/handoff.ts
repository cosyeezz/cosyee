// 「整理后交给新会话」：给原会话注入的交接指令与待交接记录的有效期。
// 流程：原会话切到整理用的账号 / 模型 → 注入指令 → 原会话调 session_send（不带 session_id）新建会话时，
// 服务端消费 pendingHandoff，让新会话首轮就用指定的账号和模型。

import type { Decision } from '@cosyee/shared';

/** 待交接记录的有效期：超过后原会话再调 session_send 新建会话也不会套用交接设置 */
export const HANDOFF_PENDING_TTL_MS = 30 * 60_000;

/** 注入原会话的交接指令（原文，不要改动措辞） */
export const HANDOFF_INSTRUCTION = `本会话的剩余工作要交给一个新会话继续。请写一份交接说明，然后调用 session_send 发出，不传 session_id（会新建会话）。新会话看不到本会话的任何内容，说明要写全，不要用「上文」「刚才」指代。说明包括：
1. 目标：用户要完成什么，验收标准是什么。
2. 已完成：做过的改动（文件路径）和验证结果。
3. 未完成：剩下的步骤，按执行顺序列出。
4. 关键位置：相关文件与 file:line。
5. 决策与约束：用户已确认的选择、明确不做的事、要遵守的偏好。
发送成功后不要继续执行任务，只回复一句「已交接到新会话」。`;

/**
 * 拼装完整交接指令：在 HANDOFF_INSTRUCTION 后附上纪要整理要求与当前纪要列表；
 * 若来自发送前压缩卡的「新会话执行」，把 held 用户消息原文按顺序追加到末尾。
 */
export function buildHandoffInstruction(items: readonly Decision[], heldTexts?: readonly string[]): string {
  const decBody = items.length === 0 ? '无' : `\n${items.map((d) => `- ${d.text}`).join('\n')}`;
  let out =
    `${HANDOFF_INSTRUCTION}\n\n` +
    `发送前先对照对话整理下面的纪要，有改动就用 record_decision(all=…) 一次写回。纪要会自动带给新会话，说明里不用重复。\n\n` +
    `当前纪要：${decBody}`;
  const held = (heldTexts ?? []).map((t) => t.trim()).filter(Boolean);
  if (held.length === 1) {
    out += `\n\n新会话首先处理用户这条消息：${held[0]}`;
  } else if (held.length > 1) {
    out += `\n\n新会话首先处理用户这条消息：\n${held.join('\n\n')}`;
  }
  return out;
}
