import type { ContextUsage } from './protocol.ts';

const CUSTOM_AGENTS_CAT = 'Custom agents';
const FREE_SPACE_CAT = 'Free space';

/**
 * 修正 CLI `get_context_usage` 返回的 Custom agents 统计：
 * 主会话固定只走 Cosyee 委派，原生 Agent 工具被整个禁用，Custom agents 实际不发送，目标恒为 0。
 * CLI 会把磁盘上全部自定义代理计入「Custom agents」，这里扣掉并同步恢复 Free space，
 * 按绝对目标值计算差额 `delta = current - 0`，同步更新：
 * - categories 中的 Custom agents（移除）与 Free space（含 percent）
 * - usedTokens、percent、untilAutocompact
 *
 * 原本没有 Custom agents（或计 0）时原样返回 `u`（保留 CLI 返回的取整 percent）；函数幂等，且保持 `u.agents` 不变。
 */
export function correctAgentTokens(u: ContextUsage): ContextUsage {
  const catIdx = u.categories.findIndex((c) => c.name === CUSTOM_AGENTS_CAT);
  const current = catIdx >= 0 ? Math.max(0, u.categories[catIdx]!.tokens) : 0;
  if (current === 0) return u;

  const max = u.totalTokens;
  const pct = (tokens: number): number | null => (max > 0 ? (tokens / max) * 100 : null);

  const categories: ContextUsage['categories'] = [];
  for (let i = 0; i < u.categories.length; i++) {
    const c = u.categories[i]!;
    if (i === catIdx) continue;
    if (c.name === FREE_SPACE_CAT) {
      const nextFree = Math.max(0, c.tokens + current);
      categories.push({ ...c, tokens: nextFree, percent: pct(nextFree) });
      continue;
    }
    categories.push(c);
  }

  const usedTokens = Math.max(0, u.usedTokens - current);
  const percent = max > 0 ? (usedTokens / max) * 100 : 0;
  const untilAutocompact =
    u.autoCompactThreshold != null
      ? Math.max(0, u.autoCompactThreshold - usedTokens)
      : u.untilAutocompact != null
        ? Math.max(0, u.untilAutocompact + current)
        : null;

  return {
    ...u,
    usedTokens,
    percent,
    categories,
    untilAutocompact,
  };
}
