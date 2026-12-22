export type Entry = { machine: string; account: string; session?: string };
export type Filter = Entry & {
  model?: string; task?: string; days: 1 | 7 | 30 | 90 | 180 | 365 | 730;
  risk?: boolean; descendants?: boolean; engine?: string; purpose?: string;
  // Explicit opt-in; account remains the entry scope, never an authorization grant.
  allAccounts?: boolean;
};
export type Query = { filter: Filter; page: number; snapshot?: string };
export type Totals = {
  requests: number;
  // null = unavailable or incomplete coverage. Zero means observed zero.
  input: number | null; read: number | null; write: number | null; output: number | null;
  // Integer micro-USD. Reported and list price are parallel measures, never summed.
  reported: number | null; estimate: number | null; credits: number | null;
  ordinary?: number | null;
  amounts?: { kind: 'actual' | 'estimate'; currency: string; nano: string; count: number }[];
  missing: number; risks: number; reportedCount: number;
};
export type Group = { name: string; totals: Totals };
export type Task = Group & { session: string; parent?: string; models: Group[] };
export type Row = Entry & {
  id: string; time: string; task: string; model: string; status: string;
  amounts?: Totals['amounts'];
  engine: string; purpose: string; warnings: string[]; estimate: number | null; durationMs: number | null;
};
export type Basis = '实报' | '精确推导' | '分摊' | '估算' | '未知';
export type Measure = { name: string; rawKey: string; raw: number | null; value: number | null;
  unit: string; basis: Basis; rule: string };
export type Detail = Row & {
  identity: [string, string][]; measures: Measure[]; normalization: string;
  priceVersion: string | null; formula: string | null; reported: number | null;
  timing: [string, number | null][]; observation: string; speed: number | null;
  speedWindow?: { from: string; to: string; ms: number };
};
export type Page = {
  snapshot: string; updated: string | null; delayMs: number | null; backlog: number | null; archiveBacklog: number | null;
  coverage?: string; notices?: string[]; hasNext?: boolean; utcDays?: boolean;
  totals: Totals; previous: Totals; trend: { label: string; current: Totals; previous: Totals }[];
  accounts: Group[]; sessions: Group[];
  // Exact filtered count only. Never infer this from potentially truncated rankings.
  sessionlessRequests?: number;
  models: Group[]; purposes: Group[]; tasks: Task[]; children: number; own: Totals;
  rows: Row[]; detailCount: number | null; pageSize: number;
};
export interface UsagePort {
  query(query: Query, signal: AbortSignal): Promise<Page>;
  detail(query: Query, id: string, signal: AbortSignal): Promise<Detail>;
  exportPage(query: Query, signal: AbortSignal): Promise<string>;
}
export class Denied extends Error {}
