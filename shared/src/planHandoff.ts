// 计划模式的「执行交接」要求：会话处于计划模式时附在发给 CLI 的用户消息末尾，只给模型看。
// 让计划末尾自带一节交接，新会话只读计划就能执行，不必重新探索。
// 界面、会话记录读取时用 stripHandoff 去掉；标记与文案都不带品牌名。

export const HANDOFF_OPEN = '<plan-handoff>';
export const HANDOFF_CLOSE = '</plan-handoff>';

export const HANDOFF_REQUIREMENT =
  'When you write the final plan, end it with an "## Execution handoff" section, so that a fresh session with no access to this conversation can execute the plan without exploring again. ' +
  'Include: the files to read or modify, with line ranges; the functions, types and interfaces to use or change, with their signatures; ' +
  'rejected approaches, one line each with the reason; constraints and preferences the user stated; open risks and uncertainties; ' +
  'the order of steps and their dependencies. Write it at a level of detail where the executor only reads the listed files and never has to search. ' +
  'Keep the main body of the plan to the recommended approach.';

/** 交接要求块（含标记，不含前导空行） */
export const HANDOFF_BLOCK = `${HANDOFF_OPEN}\n${HANDOFF_REQUIREMENT}\n${HANDOFF_CLOSE}`;

/** 在消息末尾附上交接要求 */
export function appendHandoff(text: string): string {
  return `${text}\n\n${HANDOFF_BLOCK}`;
}

/** 去掉 appendHandoff 附加的部分（CLI 可能把几条消息合并成一条，所以去掉每一处） */
export function stripHandoff(text: string): string {
  if (!text.includes(HANDOFF_OPEN)) return text;
  let out = text;
  for (let i = out.indexOf(HANDOFF_OPEN); i >= 0; i = out.indexOf(HANDOFF_OPEN, i)) {
    const end = out.indexOf(HANDOFF_CLOSE, i);
    if (end < 0) break;
    let start = i;
    while (start > 0 && (out[start - 1] === '\n' || out[start - 1] === '\r')) start--;
    out = out.slice(0, start) + out.slice(end + HANDOFF_CLOSE.length);
    i = start;
  }
  return out;
}

/** 「新会话执行」的首条消息：计划全文 + 计划文件路径 + 规划会话记录路径（缺的省略对应那一行） */
export function planHandoffMessage(o: { plan: string; planFilePath?: string | null; transcript?: string | null }): string {
  const lines = ['Implement the following plan:', '', o.plan.trim(), ''];
  if (o.planFilePath) lines.push(`The plan file is at: ${o.planFilePath}`);
  lines.push(
    'Its "Execution handoff" section lists the files, signatures and decisions you need: read those files directly instead of searching the codebase again.',
  );
  if (o.transcript) {
    lines.push(
      `If you need details not in the plan (exact code snippets, error messages, or content generated earlier), read the planning session transcript at: ${o.transcript}`,
    );
  }
  return lines.join('\n');
}
