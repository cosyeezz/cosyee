import type { ContextUsage } from './protocol.ts';

const CUSTOM_AGENTS_CAT = 'Custom agents';
const FREE_SPACE_CAT = 'Free space';
const AUTOCOMPACT_BUFFER_CAT = 'Autocompact buffer';

export interface CorrectAgentTokensOptions {
  /** 是否处于委派模式（委派模式下 Agent 工具被整个禁用，Custom agents 实际不发送） */
  delegate: boolean;
  /** 当前模式下被关闭的智能体名 */
  disabledAgents: readonly string[];
}

/**
 * 修正 CLI `get_context_usage` 返回的 Custom agents 统计：
 * CLI 会把磁盘上全部自定义代理计入「Custom agents」，即使通过 permissions.deny 关闭了部分代理或委派模式下禁用了整个 Agent 工具。
 *
 * 按绝对目标值计算差额 `delta = current - target`，同步更新：
 * - categories 中的 Custom agents（目标为 0 时移除；原本不存在但目标 > 0 时插回）与 Free space（含 percent）
 * - usedTokens、percent、untilAutocompact
 *
 * `delta === 0` 时原样返回 `u`（保留 CLI 返回的取整 percent）；函数幂等，且保持 `u.agents` 不变。
 */
export function correctAgentTokens(u: ContextUsage, o: CorrectAgentTokensOptions): ContextUsage {
  const catIdx = u.categories.findIndex((c) => c.name === CUSTOM_AGENTS_CAT);
  const current = catIdx >= 0 ? Math.max(0, u.categories[catIdx]!.tokens) : 0;

  let target: number;
  if (o.delegate) {
    target = 0;
  } else {
    const disabled = new Set(o.disabledAgents);
    let agentsSum = 0;
    let enabledSum = 0;
    for (const a of u.agents) {
      const tok = Number.isFinite(a.tokens) ? Math.max(0, a.tokens) : 0;
      agentsSum += tok;
      if (!disabled.has(a.name)) enabledSum += tok;
    }
    target = agentsSum === 0 ? current : enabledSum;
  }

  const delta = current - target;
  if (delta === 0) return u;

  const max = u.totalTokens;
  const pct = (tokens: number): number | null => (max > 0 ? (tokens / max) * 100 : null);

  const categories: ContextUsage['categories'] = [];
  for (let i = 0; i < u.categories.length; i++) {
    const c = u.categories[i]!;
    if (i === catIdx) {
      if (target > 0) {
        categories.push({ ...c, tokens: target, percent: pct(target) });
      }
      continue;
    }
    if (c.name === FREE_SPACE_CAT) {
      const nextFree = Math.max(0, c.tokens + delta);
      categories.push({ ...c, tokens: nextFree, percent: pct(nextFree) });
      continue;
    }
    categories.push(c);
  }

  if (catIdx < 0 && target > 0) {
    const entry: ContextUsage['categories'][number] = {
      name: CUSTOM_AGENTS_CAT,
      tokens: target,
      percent: pct(target),
    };
    const tailIdx = categories.findIndex((c) => c.name === AUTOCOMPACT_BUFFER_CAT || c.name === FREE_SPACE_CAT);
    if (tailIdx >= 0) categories.splice(tailIdx, 0, entry);
    else categories.push(entry);
  }

  const usedTokens = Math.max(0, u.usedTokens - delta);
  const percent = max > 0 ? (usedTokens / max) * 100 : 0;
  const untilAutocompact =
    u.autoCompactThreshold != null
      ? Math.max(0, u.autoCompactThreshold - usedTokens)
      : u.untilAutocompact != null
        ? Math.max(0, u.untilAutocompact + delta)
        : null;

  return {
    ...u,
    usedTokens,
    percent,
    categories,
    untilAutocompact,
  };
}
