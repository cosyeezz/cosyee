import type { UnknownAmount } from '../ledger/sink.js';
import { amounts, keepUnknown, type Fact } from './event.ts';

/** 临时估算 < 整轮分摊 < 精确 < 最终 */
export function rank(r: Pick<Fact, 'estimated' | 'allocated' | 'final'>) {
  return r.estimated ? (r.allocated ? 1 : 0) : r.final ? 3 : 2;
}

/** 至少有一个量（最终值里的 0 积分也算），或有实际花费。什么都没报的上报不能顶替已有内容，否则质量会倒退。 */
function known(r: Fact, kind: Fact['accountKind']) {
  return r.unknown.length < Object.keys(amounts).length || r.credits !== undefined
    || (r.usd !== undefined && kind === 'api' && !r.estimated);
}

const tokens = ['input', 'create5m', 'create1h', 'read', 'output', 'reasoning'] as const;

/**
 * 同一请求先后两次上报合成一条。时间、账号、会话以首次为准，新账本靠它们认定归属。
 * 等级不倒退时，用量和名称的规则与旧账本的 UPSERT 相同；等级低的或什么量都没报的后到时只补空，不改计价口径。
 */
export function merge(prev: Fact | undefined, next: Fact): Fact {
  if (!prev) return next;
  const before = rank(prev), after = rank(next);
  // 同为估算或同为精确，多次上报只会越来越全；分摊值和最终值是整体结论，以后到的为准。
  const larger = before === after && (after === 0 || after === 2);
  // 报了量的优先，其次等级高的，再次后到的。账号类型以首次为准，这里也按首次的判断。
  const newer = known(next, prev.accountKind);
  const lead = known(prev, prev.accountKind) !== newer ? (newer ? next : prev) : after >= before ? next : prev;
  const other = lead === next ? prev : next;
  const out: Fact = { ...lead, at: prev.at, account: prev.account, accountKind: prev.accountKind, session: prev.session };
  for (const name of ['agent', 'toolUseId', 'model', 'effort'] as const) out[name] = lead[name] ?? other[name];
  if (larger) for (const name of tokens) out[name] = Math.max(prev[name], next[name]);
  for (const name of ['credits', 'usd'] as const) {
    const from = larger ? ((prev[name] ?? -1) > (next[name] ?? -1) ? prev : next) : lead[name] === undefined ? other : lead;
    // 估算的美元补进精确值会变成实际花费。
    if (from[name] === undefined || (name === 'usd' && from.estimated && !out.estimated)) delete out[name];
    else out[name] = from[name];
  }
  let missing: Iterable<UnknownAmount> = lead.unknown;
  // 同是引擎报的数，一方没报的量用另一方的。
  if (larger || (before > 1 && after > 1)) {
    if (!larger) for (const name of lead.unknown) {
      if (!other.unknown.includes(name)) for (const field of amounts[name]) out[field] = other[field];
    }
    missing = lead.unknown.filter(name => other.unknown.includes(name));
  }
  out.unknown = keepUnknown(out, missing);
  return out;
}

const names = ['backend', 'id', 'at', 'account', 'accountKind', 'session', 'layer', 'agent', 'toolUseId', 'model', 'effort',
  ...tokens, 'fast', 'usGeo', 'estimated', 'allocated', 'credits'] as const satisfies readonly (keyof Fact)[];

export type Compared = Pick<Fact, (typeof names)[number]>;
/** 与旧账本都有的字段逐个比较，返回不同的字段名。 */
export function differences(a: Compared, b: Compared) {
  // 投影和旧账本里没有积分都存 0。
  return names.filter(name => name === 'credits' ? (a.credits ?? 0) !== (b.credits ?? 0) : (a[name] ?? null) !== (b[name] ?? null));
}

export function same(a: Fact, b: Fact) {
  return !differences(a, b).length && a.usd === b.usd && a.final === b.final && a.unknown.join() === b.unknown.join();
}
