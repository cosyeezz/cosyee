// 回查工具：按编号在全文里查找或取行，限量返回。
import type { CosyeeToolCall, CosyeeToolResult, CapabilityToolSpec } from '../engine/contract.js';
import { maskQuery } from './mask.js';
import { tokensOf } from './rows.js';
import type { SearchResult } from './search.js';
import { runSearch, SearchTimeout } from './searcher.js';
import type { ToolResultSettings } from './settings.js';
import type { Stats } from './stats.js';
import type { ParentOf, TextStore } from './store.js';

export const SEARCH_TOOL = 'tool_result_search';

export const SEARCH_TOOL_SPEC: CapabilityToolSpec = {
  name: SEARCH_TOOL,
  description: '在被截短的工具结果全文里查找。find、exclude、lines 至少给一个，可以组合；返回命中总数和带行号的原文，一次只返回一小部分，命中太多时请收窄条件。',
  category: 'other',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '截短提示里给出的结果编号' },
      find: { type: 'string', description: '正则，逐行匹配，不分大小写' },
      exclude: { type: 'string', description: '正则，去掉匹配的行' },
      lines: { type: 'string', description: '行号范围，如 120-180' },
    },
    required: ['id'],
    additionalProperties: false,
  },
};

/** 给命中数、剩余数等说明留的 Token */
const RESERVE = 110;
/** 剩余额度低于它就不再查 */
const LEAST = 300;
const PATTERN_CHARS = 2_000;
const count = (n: number) => n.toLocaleString('en-US');

export interface RecallDeps { settings(): ToolResultSettings; store: TextStore; stats: Stats; parentOf: ParentOf }

interface Query { id: string; find?: string; exclude?: string; from?: number; to?: number; lines?: string }

const say = (text: string, isError = false): CosyeeToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });

/** 参数不对时返回给模型看的说明 */
function parse(args: Record<string, unknown>): Query | string {
  const id = typeof args.id === 'string' ? args.id.trim().replace(/^id=/, '') : '';
  if (!id) return '缺少 id：填截短提示里给出的编号。';
  const query: Query = { id };
  for (const key of ['find', 'exclude'] as const) {
    const value = args[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') return `${key} 要填字符串。`;
    if (value.length > PATTERN_CHARS) return `${key} 太长，最多 ${count(PATTERN_CHARS)} 个字符。`;
    query[key] = value;
  }
  const lines = args.lines;
  if (lines !== undefined && lines !== null && lines !== '') {
    const match = /^(\d{1,9})(?:([-–~])(\d{1,9})?)?$/.exec(String(lines).replace(/[\s,，]/g, ''));
    const from = Number(match?.[1]), to = match?.[3] ? Number(match[3]) : match?.[2] ? undefined : from;
    if (!match || from < 1 || (to !== undefined && to < from)) return 'lines 写成“起-止”，如 120-180，行号从 1 起。';
    query.from = from;
    query.to = to;
    query.lines = `${from}-${to ?? ''}`;
  }
  return query.find || query.exclude || query.lines ? query : 'find、exclude、lines 至少给一个。';
}

function render(query: Query, r: SearchResult, shown: SearchResult['shown']): string {
  const end = Math.min(r.total, query.to ?? r.total);
  const scope = query.from === undefined ? `全文 ${count(r.total)} 行` : `第 ${count(query.from)}–${count(end)} 行`;
  const notes = [
    ...r.literal.map(name => `${name} 不是合法的正则，已按普通文字处理。`),
    ...(r.folded ? ['过长的行已折成多行，行号按折行后计。'] : []),
  ];
  if (query.from !== undefined && query.from > r.total) return [`行号超出范围，全文共 ${count(r.total)} 行。`, ...notes].join('\n');
  if (!r.hits) return [`没有匹配的行，已查完${scope}。`, ...notes].join('\n');
  const left = r.hits - shown.filter(row => row.hit).length;
  const head = query.find || query.exclude
    ? `已查完${scope}，匹配 ${count(r.hits)} 行。`
    : `${scope}，全文共 ${count(r.total)} 行。`;
  return [
    head, ...notes, ...shown.map(row => row.text),
    ...(left ? [`还有 ${count(left)} 行没有显示，请把 find 写得更具体、加 exclude，或用 lines 缩小范围。`] : []),
  ].join('\n');
}

/** 不抛出：出错时返回给模型看的说明 */
export async function recall(deps: RecallDeps, call: CosyeeToolCall, signal?: AbortSignal): Promise<CosyeeToolResult> {
  try {
    return await answer(deps, call, signal);
  } catch {
    return say('查找没有完成，可以再试一次。', true);
  }
}

async function answer(deps: RecallDeps, call: CosyeeToolCall, signal?: AbortSignal): Promise<CosyeeToolResult> {
  if (signal?.aborted) return say('查找已取消。', true);
  const query = parse(call.args ?? {});
  if (typeof query === 'string') return say(query, true);
  const s = deps.settings(), { stats } = deps;
  const gone = () => say(`编号 ${query.id.slice(0, 40)} 不存在或已失效（全文保留 ${s.retentionDays} 天）。仍需要内容时重跑原命令。`, true);
  const file = deps.store.locate(query.id, call.sessionId, deps.parentOf);
  if (!file) return gone();

  const main = !call.subagent && !deps.parentOf(call.sessionId);
  const allowance = () => main ? Math.min(s.recallTokens, s.recallTotalTokens - stats.usedTokens(query.id)) : s.subagentRecallTokens;
  const log = (o: { hits?: number; returned?: number; limited?: boolean; empty?: boolean }) => stats.recalled({
    id: query.id, main, find: maskQuery(query.find), exclude: maskQuery(query.exclude), lines: query.lines ?? null,
    hits: 0, returned: 0, limited: false, empty: false, ...o,
  });
  const exhausted = () => {
    log({ limited: true });
    return say(`这份结果的回查额度（约 ${count(s.recallTotalTokens)} Token）已用完。还需要更多内容时派子代理查 id=${query.id}，只带回结论和行号。`, true);
  };
  if (allowance() < Math.min(LEAST, s.recallTokens)) return exhausted();

  let found: SearchResult;
  try {
    found = await runSearch(file, { find: query.find, exclude: query.exclude, from: query.from, to: query.to, maxTokens: allowance() - RESERVE }, s.searchMs, signal);
  } catch (error) {
    if (signal?.aborted) return say('查找已取消。', true);
    if (error instanceof SearchTimeout) {
      log({});
      return say(`查找超过 ${s.searchMs / 1000} 秒已停止，没有查完。请换更简单的正则，或用 lines 缩小范围。`, true);
    }
    return deps.store.locate(query.id, call.sessionId, deps.parentOf) ? say('查找没有完成，可以再试一次。', true) : gone();
  }
  // 查找期间别的回查可能用掉了额度；从这里到记账没有等待，不会一起超出
  const budget = allowance() - RESERVE;
  const shown: SearchResult['shown'] = [];
  let used = 0;
  for (const row of found.shown) {
    if (used + row.tokens > budget) break;
    shown.push(row);
    used += row.tokens;
  }
  if (found.shown.length && !shown.some(row => row.hit)) return exhausted();
  const text = render(query, found, shown);
  log({ hits: found.hits, returned: tokensOf(text), limited: shown.filter(row => row.hit).length < found.hits, empty: !found.hits });
  return say(text);
}
