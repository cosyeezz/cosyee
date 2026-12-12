// 统一的压缩前清单文本与 focus 清洗。
// 所有压缩入口（request_compaction、手动 /compact、发送前压缩、CC PreCompact 拦截）共用同一份清单。
import { COMPACT_CHECK_PREFIX, type Decision } from '@cosyee/shared';

/** 生成压缩前清单文本 */
export function precompactChecklist(items: readonly Decision[]): string {
  const head =
    `${COMPACT_CHECK_PREFIX}压缩前先做两件事：① 对照对话整理下面的纪要：只补遗漏的决定性信息，不记实现细节，删掉被推翻的，合并零碎的，改掉脱离对话看不懂的指代；有改动就用 record_decision(all=…) 一次写回，没有就跳过。② 调用 request_compaction，focus 写目标、改过的文件、未解决的问题、在跑的委派。`;
  if (items.length === 0) return `${head}\n\n当前纪要：无`;
  const list = items.map((d) => `- ${d.text}`).join('\n');
  return `${head}\n\n当前纪要：\n${list}`;
}

/** 清洗 /compact 的 focus 参数：把连续空白（含换行）折成单个空格并去首尾空白 */
export function cleanCompactFocus(focus: string): string {
  return focus.replace(/\s+/g, ' ').trim();
}
