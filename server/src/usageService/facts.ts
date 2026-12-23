import type { LedgerSnapshot } from '../ledger/sink.js';
import type { Step } from '../storage/v1/index.ts';
import { hash } from 'node:crypto';
import type { Fact } from './event.ts';

/**
 * 逐笔投影与额度快照。列名与旧账本的 requests、snapshots 相同，读取端可沿用同一套换算。
 * 窗口和总用量要逐笔数据，直接解析明细 JSON 太慢。
 */
export const factSchema = [
  `CREATE TABLE IF NOT EXISTS facts(k TEXT PRIMARY KEY, v INTEGER NOT NULL, backend TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL,
    account TEXT NOT NULL, account_kind TEXT NOT NULL, session TEXT, layer TEXT NOT NULL, agent TEXT, tool_use_id TEXT, model TEXT, effort TEXT,
    input INTEGER NOT NULL, create5m INTEGER NOT NULL, create1h INTEGER NOT NULL, read INTEGER NOT NULL, output INTEGER NOT NULL,
    reasoning INTEGER NOT NULL, fast INTEGER NOT NULL, us_geo INTEGER NOT NULL, estimated INTEGER NOT NULL, allocated INTEGER NOT NULL,
    credits REAL NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS facts_lookup ON facts(backend,account,at)',
  'CREATE INDEX IF NOT EXISTS facts_session ON facts(session,at)',
  'CREATE INDEX IF NOT EXISTS facts_at ON facts(at)',
  // 投影晚于汇总加入：已有汇总的库要从明细重建一次。
  'CREATE TABLE IF NOT EXISTS facts_state(one INTEGER PRIMARY KEY CHECK(one=1), cursor TEXT NOT NULL, done INTEGER NOT NULL)',
  'INSERT OR IGNORE INTO facts_state SELECT 1,\'\',NOT EXISTS(SELECT 1 FROM applied)',
  `CREATE TABLE IF NOT EXISTS quota(k TEXT PRIMARY KEY, backend TEXT NOT NULL, account TEXT NOT NULL, account_kind TEXT NOT NULL,
    kind TEXT NOT NULL, grp TEXT, at INTEGER NOT NULL, percent REAL NOT NULL, resets_at INTEGER, window_ms INTEGER, source TEXT NOT NULL,
    used REAL, "limit" REAL)`,
  'CREATE INDEX IF NOT EXISTS quota_lookup ON quota(backend,account,kind,grp,at)',
  'CREATE INDEX IF NOT EXISTS quota_at ON quota(at)',
  // 账本里只存摘要的标识，原文只留在这里。
  'CREATE TABLE IF NOT EXISTS alias(k TEXT PRIMARY KEY, raw TEXT NOT NULL)',
];

const items = (n: number) => Array.from({ length: n }, (_, i) => `value->>${i}`).join(',');
const factColumns = 24;
const factSql = `INSERT INTO facts SELECT ${items(factColumns)} FROM json_each(?) WHERE true ON CONFLICT(k) DO UPDATE SET
  v=excluded.v,at=excluded.at,account=excluded.account,account_kind=excluded.account_kind,session=excluded.session,layer=excluded.layer,
  agent=excluded.agent,tool_use_id=excluded.tool_use_id,model=excluded.model,effort=excluded.effort,input=excluded.input,
  create5m=excluded.create5m,create1h=excluded.create1h,read=excluded.read,output=excluded.output,reasoning=excluded.reasoning,
  fast=excluded.fast,us_geo=excluded.us_geo,estimated=excluded.estimated,allocated=excluded.allocated,credits=excluded.credits
  WHERE facts.v<excluded.v`;

export function factStep(rows: readonly { k: string; v: number; fact: Fact }[]): Step {
  return { sql: factSql, params: [JSON.stringify(rows.map(({ k, v, fact: r }) => [
    k, v, r.backend, r.id, r.at, r.account, r.accountKind, r.session, r.layer, r.agent, r.toolUseId, r.model, r.effort,
    r.input, r.create5m, r.create1h, r.read, r.output, r.reasoning, +r.fast, +r.usGeo, +r.estimated, +r.allocated, r.credits ?? 0,
  ]))] };
}

export function aliasStep(pairs: readonly (readonly [string, string])[]): Step {
  return { sql: `INSERT OR IGNORE INTO alias SELECT ${items(2)} FROM json_each(?)`, params: [JSON.stringify(pairs)] };
}

const finite = (n: number | null | undefined) => typeof n === 'number' && Number.isFinite(n) ? n : null;
const integer = (n: number | null | undefined) => { const value = finite(n); return value === null ? null : Math.trunc(value); };

function quotaRow(s: LedgerSnapshot) {
  const row = [s.backend, s.account, s.accountKind, s.kind, s.group ?? null, Math.trunc(s.at), finite(s.percent) ?? 0,
    integer(s.resetsAt), integer(s.windowMs), s.source, finite(s.used), finite(s.limit)];
  return [hash('sha256', JSON.stringify(row), 'hex'), ...row];
}
export const quotaKey = (s: LedgerSnapshot) => quotaRow(s)[0] as string;

/** 内容相同的快照只留一条，重放和重跑迁移都不会重复。 */
export function quotaStep(list: readonly LedgerSnapshot[]): Step {
  return { sql: `INSERT OR IGNORE INTO quota SELECT ${items(13)} FROM json_each(?)`, params: [JSON.stringify(list.map(quotaRow))] };
}
