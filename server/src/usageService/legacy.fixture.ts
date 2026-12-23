// 冻结的旧表样本与冲突规则，仅用于构造迁入源和独立参考结果。无默认目录、定时器、升级或清理。
import { createRequire } from 'node:module';
import type { LedgerRequest, LedgerSnapshot } from '../ledger/sink.js';
import { requestFromRow, snapshotFromRow } from '../ledger/store.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
type Filter = { account?: string; backend?: string; session?: string; kind?: string; sinceAt?: number; untilAt?: number };
function matches(r: { account: string; backend: string; at: number; session?: string | null; kind?: string }, q: Filter) {
  return (q.account === undefined || q.account === r.account) && (!q.backend || q.backend === r.backend) &&
    (!q.session || q.session === r.session) && (!q.kind || q.kind === r.kind) &&
    r.at >= (q.sinceAt ?? -Infinity) && r.at <= (q.untilAt ?? Infinity);
}
const tokens = ['input', 'create5m', 'create1h', 'read', 'output', 'reasoning'].map(c => `${c}=CASE
  WHEN estimated<>excluded.estimated THEN iif(estimated,excluded.${c},${c})
  WHEN excluded.allocated THEN excluded.${c} WHEN allocated AND estimated THEN ${c}
  ELSE max(${c},excluded.${c}) END`).join(',');

export class LegacyFixture {
  private readonly db: import('node:sqlite').DatabaseSync;
  private readonly queue: LedgerRequest[] = [];
  constructor(private readonly opts: {path: string; now?: () => number; onCommitted?: (r: LedgerRequest) => void}) {
    this.db = new DatabaseSync(opts.path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS requests(backend TEXT,id TEXT,at INTEGER,account TEXT,account_kind TEXT,
      session TEXT,layer TEXT,agent TEXT,tool_use_id TEXT,model TEXT,effort TEXT,input INTEGER,create5m INTEGER,
      create1h INTEGER,read INTEGER,output INTEGER,reasoning INTEGER,fast INTEGER,us_geo INTEGER,estimated INTEGER,
      allocated INTEGER,credits REAL,PRIMARY KEY(backend,id));
      CREATE TABLE IF NOT EXISTS snapshots(backend TEXT,account TEXT,account_kind TEXT,kind TEXT,grp TEXT,at INTEGER,
      percent REAL,resets_at INTEGER,window_ms INTEGER,source TEXT,used REAL,"limit" REAL); PRAGMA user_version=1`);
  }
  enabled() { return this.db.isOpen; }
  record(r: LedgerRequest) { this.queue.push({ ...r }); }
  snapshot(s: LedgerSnapshot) {
    this.db.prepare('INSERT INTO snapshots VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(s.backend,s.account,s.accountKind,s.kind,
      s.group ?? null, Math.trunc(s.at), s.percent, s.resetsAt == null ? null : Math.trunc(s.resetsAt),
      s.windowMs == null ? null : Math.trunc(s.windowMs), s.source,s.used ?? null,s.limit ?? null);
  }
  flush() {
    if (!this.queue.length) return;
    const insert = this.db.prepare(`INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(backend,id) DO UPDATE SET ${tokens},estimated=min(estimated,excluded.estimated),
      allocated=max(allocated,excluded.allocated),credits=max(credits,excluded.credits),fast=excluded.fast,us_geo=excluded.us_geo,
      account=coalesce(nullif(excluded.account,''),account),account_kind=coalesce(nullif(excluded.account_kind,''),account_kind),
      layer=excluded.layer,session=coalesce(excluded.session,session),agent=coalesce(excluded.agent,agent),
      tool_use_id=coalesce(excluded.tool_use_id,tool_use_id),model=coalesce(excluded.model,model),effort=coalesce(excluded.effort,effort)`);
    this.db.exec('BEGIN');
    for (const r of this.queue) insert.run(r.backend,r.id,Math.trunc(r.at),r.account,r.accountKind,r.session ?? null,r.layer,r.agent ?? null,
      r.toolUseId ?? null,r.model ?? null,r.effort ?? null,r.input,r.create5m,r.create1h,r.read,r.output,r.reasoning,
      +!!r.fast,+!!r.usGeo,+!!r.estimated,+(!!r.estimated && !!r.allocated),r.credits ?? 0);
    this.db.exec('COMMIT');
    const pending = this.queue.splice(0);
    if (this.opts.onCommitted) {
      const get = this.db.prepare('SELECT * FROM requests WHERE backend=? AND id=?');
      for (const r of pending) {
        const committed = requestFromRow(get.get(r.backend, r.id)!);
        try { this.opts.onCommitted(committed); } catch { /* 模拟旧源：回调失败不影响已提交数据。 */ }
      }
    }
  }
  queryRequests(q: Filter = {}) {
    this.flush();
    return this.db.prepare('SELECT * FROM requests ORDER BY at').all().map(requestFromRow).filter(r => matches(r,q));
  }
  querySnapshots(q: Filter = {}) {
    return this.db.prepare('SELECT * FROM snapshots ORDER BY at').all().map(snapshotFromRow).filter(r => matches(r,q));
  }
  requestsAfter(after: Pick<LedgerRequest,'backend'|'id'|'at'>, limit: number) {
    return this.db.prepare('SELECT * FROM requests WHERE (at,backend,id)>(?,?,?) ORDER BY at,backend,id LIMIT ?')
      .all(after.at,after.backend,after.id,limit).map(requestFromRow);
  }
  close() { this.flush(); this.db.close(); }
}
