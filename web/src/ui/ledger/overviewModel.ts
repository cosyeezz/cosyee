// 总用量面板的纯数据推导：树节点键、选中节点的合计 / 子项构成 / 按天序列（面板与单测共用）。
import type {
  LedgerBackend,
  LedgerSummary,
  LedgerSummaryAccount,
  LedgerSummaryBackend,
  LedgerSummaryModel,
  LedgerTokens,
  LedgerUsageTotals,
} from '@cosyee/shared';
import { ledgerPolicy } from '@cosyee/shared';
import type { BrandKind } from '../icons/BrandIcon';
import { BACKEND_LABEL } from '../flow/subagentLabels';
import { formatModelName, totalTokens } from './format';

/** 树节点键：all | b|后端 | a|后端|账号 | m|后端|账号|模型 */
export type OverviewKey = string;
export const ALL_KEY: OverviewKey = 'all';
export const backendKey = (b: LedgerBackend): OverviewKey => `b|${b}`;
export const accountKey = (b: LedgerBackend, account: string): OverviewKey => `a|${b}|${account}`;
export const modelKey = (b: LedgerBackend, account: string, model: string | null): OverviewKey =>
  `m|${b}|${account}|${model ?? ''}`;

export type OverviewMetric = 'requests' | 'tokens' | 'cost';

export const BACKEND_NAME = (b: LedgerBackend): string => BACKEND_LABEL[b] ?? b;

/** 后端系列色：只用已有的图表角色变量 */
export const BACKEND_COLOR: Record<LedgerBackend, string> = {
  claude: 'var(--ctx-1)',
  codebuddy: 'var(--ctx-2)',
  agy: 'var(--ctx-3)',
  codex: 'color-mix(in srgb, var(--text) 55%, transparent)',
  dsh: 'color-mix(in srgb, var(--ctx-1) 55%, var(--ctx-3))',
  pi: 'color-mix(in srgb, var(--ctx-2) 55%, var(--ctx-3))',
  kirocli: 'var(--ctx-other)',
};

/** 子项构成条的色阶（同一后端下按序取深浅） */
const SHADES = [100, 72, 52, 36, 24];
export function shadeOf(base: string, i: number): string {
  const pct = SHADES[Math.min(i, SHADES.length - 1)]!;
  return pct === 100 ? base : `color-mix(in srgb, ${base} ${pct}%, transparent)`;
}

export function brandOf(backend: LedgerBackend, accountKind?: string): BrandKind {
  if (backend === 'kirocli') return 'kiro';
  if (backend === 'claude') {
    if (accountKind === 'kiro') return 'kiro';
    if (accountKind === 'api') return 'api';
    return 'claude';
  }
  return backend;
}

export function accountLabel(a: Pick<LedgerSummaryAccount, 'account' | 'accountName'>): string {
  if (a.accountName) return a.accountName;
  if (a.account === 'default') return '默认账号';
  return a.account.length > 10 ? `${a.account.slice(0, 8)}…` : a.account;
}

export function metricOf(t: LedgerUsageTotals | undefined, m: OverviewMetric): number {
  if (!t) return 0;
  if (m === 'requests') return t.requests;
  if (m === 'tokens') return totalTokens(t.tokens);
  return t.costUsd;
}

/** 缓存命中率：命中缓存 ÷ 全部输入（含缓存写入）；没有输入时为 null */
export function cacheHitRate(t: LedgerTokens): number | null {
  const inTotal = t.input + t.create5m + t.create1h + t.read;
  return inTotal > 0 ? t.read / inTotal : null;
}

export const EMPTY_TOKENS: LedgerTokens = { input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 };
export const EMPTY_TOTALS: LedgerUsageTotals = { requests: 0, tokens: EMPTY_TOKENS, costUsd: 0, unpricedRequests: 0 };

export interface OverviewPart {
  key: string;
  label: string;
  /** 可点进去的子节点键；token 构成等不可点的为 null */
  nodeKey: OverviewKey | null;
  color: string;
  value: number;
  totals: LedgerUsageTotals | null;
}

export interface OverviewNode {
  key: OverviewKey;
  level: 'all' | 'backend' | 'account' | 'model';
  title: string;
  /** 标题上方的路径说明，如「CodeBuddy」 */
  path: string | null;
  backend: LedgerBackend | null;
  account: LedgerSummaryAccount | null;
  model: LedgerSummaryModel | null;
  totals: LedgerUsageTotals;
  /** 构成的标题（按后端 / 按账号 / 按模型 / token 构成） */
  partsTitle: string;
  parts: OverviewPart[];
  /** 当天该节点的合计（全部节点时按后端拆开） */
  dayTotals: (day: LedgerSummary['daily'][number]) => Array<{ key: string; color: string; totals: LedgerUsageTotals }>;
}

function tokenParts(t: LedgerTokens, base: string): OverviewPart[] {
  const rows: Array<[string, string, number]> = [
    ['read', '命中缓存', t.read],
    ['input', '未命中输入', t.input],
    ['create', '写入缓存', t.create5m + t.create1h],
    ['output', '输出', t.output],
  ];
  return rows
    .filter(([, , v]) => v > 0)
    .map(([key, label, value], i) => ({ key, label, nodeKey: null, color: shadeOf(base, i), value, totals: null }));
}

/** 按键找到节点；找不到（如范围切换后该账号没有请求）返回 null */
export function resolveNode(s: LedgerSummary, key: OverviewKey, metric: OverviewMetric): OverviewNode | null {
  const parts = key.split('|');
  const kind = parts[0];
  if (key === ALL_KEY) {
    return {
      key,
      level: 'all',
      title: '全部',
      path: null,
      backend: null,
      account: null,
      model: null,
      totals: s.totals,
      partsTitle: '按后端',
      parts: s.tree.map((b) => ({
        key: b.backend,
        label: BACKEND_NAME(b.backend),
        nodeKey: backendKey(b.backend),
        color: BACKEND_COLOR[b.backend],
        value: metricOf(b, metric),
        totals: b,
      })),
      dayTotals: (d) =>
        s.tree.map((b) => ({ key: b.backend, color: BACKEND_COLOR[b.backend], totals: d.byBackend[b.backend] ?? EMPTY_TOTALS })),
    };
  }
  const backend = parts[1] as LedgerBackend;
  const b: LedgerSummaryBackend | undefined = s.tree.find((x) => x.backend === backend);
  if (!b) return null;
  const color = BACKEND_COLOR[backend];
  if (kind === 'b') {
    return {
      key,
      level: 'backend',
      title: BACKEND_NAME(backend),
      path: null,
      backend,
      account: null,
      model: null,
      totals: b,
      partsTitle: '按账号',
      parts: b.accounts.map((a, i) => ({
        key: a.account,
        label: accountLabel(a),
        nodeKey: accountKey(backend, a.account),
        color: shadeOf(color, i),
        value: metricOf(a, metric),
        totals: a,
      })),
      dayTotals: (d) => [{ key: backend, color, totals: d.byBackend[backend] ?? EMPTY_TOTALS }],
    };
  }
  const account = parts[2] ?? '';
  const a = b.accounts.find((x) => x.account === account);
  if (!a) return null;
  if (kind === 'a') {
    const nodeId = `${backend}|${account}`;
    return {
      key,
      level: 'account',
      title: accountLabel(a),
      path: BACKEND_NAME(backend),
      backend,
      account: a,
      model: null,
      totals: a,
      partsTitle: '按模型',
      parts: a.models.map((m, i) => ({
        key: m.model ?? '',
        label: formatModelName(m.model),
        nodeKey: modelKey(backend, account, m.model),
        color: shadeOf(color, i),
        value: metricOf(m, metric),
        totals: m,
      })),
      dayTotals: (d) => [{ key: nodeId, color, totals: d.byNode[nodeId] ?? EMPTY_TOTALS }],
    };
  }
  if (kind === 'm') {
    const modelRaw = parts.slice(3).join('|');
    const m = a.models.find((x) => (x.model ?? '') === modelRaw);
    if (!m) return null;
    const nodeId = `${backend}|${account}|${modelRaw}`;
    return {
      key,
      level: 'model',
      title: formatModelName(m.model),
      path: `${BACKEND_NAME(backend)} · ${accountLabel(a)}`,
      backend,
      account: a,
      model: m,
      totals: m,
      partsTitle: 'Token 构成',
      parts: tokenParts(m.tokens, color),
      dayTotals: (d) => [{ key: nodeId, color, totals: d.byNode[nodeId] ?? EMPTY_TOTALS }],
    };
  }
  return null;
}

/**
 * 节点的积分按口径拆开：CodeBuddy 积分（可折人民币）与其它后端的 credits（Kiro），两者单位不同不能相加。
 * 全部节点从各后端合计里分别取，其余节点随所属后端。
 */
export function creditSplit(s: LedgerSummary, node: Pick<OverviewNode, 'level' | 'backend' | 'totals'>): {
  codebuddy: number;
  other: number;
} {
  const round = (n: number) => Math.round(n * 100) / 100;
  if (node.level === 'all') {
    let codebuddy = 0;
    let other = 0;
    for (const b of s.tree) {
      const c = b.credits ?? 0;
      if (ledgerPolicy(b.backend)?.credits === 'points') codebuddy += c;
      else other += c;
    }
    return { codebuddy: round(codebuddy), other: round(other) };
  }
  const c = round(node.totals.credits ?? 0);
  return ledgerPolicy(node.backend)?.credits === 'points' ? { codebuddy: c, other: 0 } : { codebuddy: 0, other: c };
}

/** 「MM/DD」 */
export function dayLabel(day: string): string {
  const [, m, d] = day.split('-');
  return `${m}/${d}`;
}

export function formatCount(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}
