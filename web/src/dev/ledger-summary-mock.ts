// 总用量调试数据：按固定种子生成 30 天、多后端多账号多模型的请求聚合，供 ?dev=ledger&scene=overview 截图与交互。
import type {
  LedgerBackend,
  LedgerSummary,
  LedgerSummaryDay,
  LedgerSummaryRange,
  LedgerTokens,
  LedgerUsageTotals,
} from '@cosyee/shared';

interface Spec {
  backend: LedgerBackend;
  account: string;
  name: string | null;
  kind: 'subscription' | 'api' | 'kiro';
  models: Array<{ model: string | null; perDay: number; tokPerReq: number; usdPerMTok: number | null }>;
}

const SPECS: Spec[] = [
  { backend: 'claude', account: 'default', name: 'cosyeey', kind: 'subscription', models: [
    { model: 'claude-opus-4-5', perDay: 120, tokPerReq: 52_000, usdPerMTok: 2.1 },
    { model: 'claude-sonnet-4-5', perDay: 60, tokPerReq: 30_000, usdPerMTok: 0.9 },
    { model: 'claude-haiku-4-5', perDay: 40, tokPerReq: 6_000, usdPerMTok: 0.2 },
  ] },
  { backend: 'claude', account: 'dda92c1e', name: '备用 Max', kind: 'subscription', models: [
    { model: 'claude-opus-4-5', perDay: 70, tokPerReq: 48_000, usdPerMTok: 2.1 },
  ] },
  { backend: 'codebuddy', account: 'cb-sky', name: 'Sky', kind: 'subscription', models: [
    { model: 'deepseek-v4.1-flash', perDay: 70, tokPerReq: 40_000, usdPerMTok: 0.12 },
    { model: 'hy4std', perDay: 20, tokPerReq: 28_000, usdPerMTok: null },
  ] },
  { backend: 'codebuddy', account: '5925e0aa', name: null, kind: 'subscription', models: [
    { model: 'deepseek-v4.1-flash', perDay: 14, tokPerReq: 35_000, usdPerMTok: 0.12 },
  ] },
  { backend: 'agy', account: 'c7383f', name: 'alex.chen@example.com', kind: 'subscription', models: [
    { model: 'gemini-4-neon-medium', perDay: 55, tokPerReq: 44_000, usdPerMTok: 0.6 },
    { model: 'gemini-4-neon-high', perDay: 18, tokPerReq: 61_000, usdPerMTok: 0.6 },
  ] },
  { backend: 'codex', account: 'codex-pro', name: '主力 Pro', kind: 'subscription', models: [
    { model: 'gpt-5.2-codex', perDay: 26, tokPerReq: 38_000, usdPerMTok: 1.1 },
  ] },
  { backend: 'kirocli', account: 'k1', name: 'Kiro 个人', kind: 'kiro', models: [
    { model: 'claude-sonnet-4-5', perDay: 6, tokPerReq: 0, usdPerMTok: null },
  ] },
];

function rand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const zeroTokens = (): LedgerTokens => ({ input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 });
const zeroTotals = (): LedgerUsageTotals => ({ requests: 0, tokens: zeroTokens(), costUsd: 0, unpricedRequests: 0 });

function add(into: LedgerUsageTotals, t: LedgerUsageTotals): void {
  into.requests += t.requests;
  into.costUsd += t.costUsd;
  into.unpricedRequests += t.unpricedRequests;
  if (t.credits) into.credits = (into.credits ?? 0) + t.credits;
  for (const k of Object.keys(into.tokens) as (keyof LedgerTokens)[]) into.tokens[k] += t.tokens[k];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 生成固定数据；empty = 账本在工作但区间内没有请求 */
export function mockLedgerSummary(range: LedgerSummaryRange, now: number, empty = false): LedgerSummary {
  const days = range === '1d' ? 1 : range === '7d' ? 7 : 30;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const sinceAt = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1)).getTime();
  const daily: LedgerSummaryDay[] = [];
  const totals = zeroTotals();
  const tree = new Map<string, { backend: LedgerBackend; t: LedgerUsageTotals; accounts: Map<string, { spec: Spec; t: LedgerUsageTotals; models: Map<string, LedgerUsageTotals> }> }>();

  for (let i = 0; i < days; i++) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1 - i));
    const day: LedgerSummaryDay = {
      day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      start: d.getTime(),
      byBackend: {},
      byNode: {},
    };
    if (!empty) {
      const r = rand(d.getTime() / 86_400_000);
      const weekend = d.getDay() === 0 || d.getDay() === 6 ? 0.45 : 1;
      const partial = i === days - 1 ? 0.62 : 1;
      for (const spec of SPECS) {
        for (const m of spec.models) {
          const n = Math.round(m.perDay * weekend * partial * (0.55 + r() * 0.9));
          if (n <= 0) continue;
          const tok = n * m.tokPerReq;
          const t: LedgerUsageTotals = {
            requests: n,
            tokens: {
              input: Math.round(tok * 0.06),
              create5m: Math.round(tok * 0.08),
              create1h: Math.round(tok * 0.02),
              read: Math.round(tok * 0.78),
              output: Math.round(tok * 0.06),
              reasoning: 0,
            },
            costUsd: m.usdPerMTok === null ? 0 : (tok / 1_000_000) * m.usdPerMTok,
            unpricedRequests: m.usdPerMTok === null ? n : 0,
            ...(spec.backend === 'kirocli' ? { credits: n * 0.42 } : {}),
          };
          add(totals, t);
          const bb = (day.byBackend[spec.backend] ??= zeroTotals());
          add(bb, t);
          add((day.byNode[`${spec.backend}|${spec.account}`] ??= zeroTotals()), t);
          add((day.byNode[`${spec.backend}|${spec.account}|${m.model ?? ''}`] ??= zeroTotals()), t);
          let b = tree.get(spec.backend);
          if (!b) tree.set(spec.backend, (b = { backend: spec.backend, t: zeroTotals(), accounts: new Map() }));
          add(b.t, t);
          let a = b.accounts.get(spec.account);
          if (!a) b.accounts.set(spec.account, (a = { spec, t: zeroTotals(), models: new Map() }));
          add(a.t, t);
          const mk = m.model ?? '';
          const mt = a.models.get(mk) ?? zeroTotals();
          add(mt, t);
          a.models.set(mk, mt);
        }
      }
    }
    daily.push(day);
  }

  const byReq = <T extends { requests: number }>(x: T[]) => x.sort((p, q) => q.requests - p.requests);
  return {
    enabled: true,
    range,
    sinceAt,
    untilAt: now,
    totals,
    daily,
    tree: byReq(
      [...tree.values()].map((b) => ({
        backend: b.backend,
        ...b.t,
        accounts: byReq(
          [...b.accounts.values()].map((a) => ({
            account: a.spec.account,
            accountName: a.spec.name,
            accountKind: a.spec.kind,
            ...a.t,
            models: byReq([...a.models.entries()].map(([model, t]) => ({ model: model || null, ...t }))),
          })),
        ),
      })),
    ),
  };
}
