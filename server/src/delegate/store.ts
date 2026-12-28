import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { DamagedRecord } from '../engine/shared/persisted.js';
import {
  type DelegateJobState,
  type DelegateNotification,
  type DelegateRunFallback,
  type DelegateRunRoute,
  isDelegateAccountGroup,
  isDelegateBackendId,
  type SubagentRoute,
} from '@cosyee/shared';
import type { DelegateIdRecord, DelegateIndexEntry, PersistedJob, PersistedJobs } from './record.js';

const JOB_STATES = new Set<DelegateJobState>(['running', 'resuming', 'paused', 'done', 'error', 'stopped']);

type Snapshot = PersistedJob | DelegateIndexEntry;

export function atLeastAsNew(job: Snapshot, prev: Snapshot): boolean {
  if (!job.conversationId || !prev.conversationId) return !!job.conversationId;
  return job.startedAt > prev.startedAt ||
    (job.startedAt === prev.startedAt && (job.endedAt ?? -1) >= (prev.endedAt ?? -1));
}

export function indexEntry(j: Snapshot, route?: DelegateRunRoute): DelegateIndexEntry {
  return {
    toolUseId: j.toolUseId, conversationId: j.conversationId, description: j.description, agent: j.agent,
    background: j.background, state: j.state, startedAt: j.startedAt,
    ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
    ...(route ? { route } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(j.wasForeground ? { wasForeground: true } : {}),
  };
}

function parsePersistedRoute(v: unknown): SubagentRoute | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Partial<SubagentRoute>;
  if (!isDelegateBackendId(r.backend) || !isDelegateAccountGroup(r.group)) return undefined;
  return {
    backend: r.backend,
    group: r.group,
    model: typeof r.model === 'string' ? r.model : null,
    effort: typeof r.effort === 'string' ? r.effort : null,
  };
}

function parseStoredFallback(v: unknown): DelegateRunFallback | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const from = o.from && typeof o.from === 'object' ? (o.from as Record<string, unknown>) : null;
  if (typeof o.reason !== 'string' || (o.to !== 'default' && o.to !== 'accountDefault' && o.to !== 'chain') || !from) return undefined;
  if (!isDelegateBackendId(from.backend) || typeof from.accountId !== 'string' || !from.accountId) return undefined;
  return {
    reason: o.reason,
    to: o.to,
    ...(o.skipped === true ? { skipped: true } : {}),
    from: {
      backend: from.backend,
      accountId: from.accountId,
      ...(typeof from.model === 'string' && from.model ? { model: from.model } : {}),
    },
  };
}

export function remoteMachine(value: string): string | undefined {
  return value.trim() || undefined;
}

function parseStoredRunRoute(v: unknown): DelegateRunRoute | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if ((!isDelegateBackendId(o.backend) && o.backend !== 'remote') || typeof o.accountId !== 'string' || !o.accountId) return undefined;
  const accountId = o.backend === 'remote' ? remoteMachine(o.accountId) : o.accountId;
  if (!accountId) return undefined;
  const fallback = parseStoredFallback(o.fallback);
  return {
    backend: o.backend,
    accountId,
    ...(typeof o.model === 'string' && o.model ? { model: o.model } : {}),
    ...(typeof o.effort === 'string' && o.effort ? { effort: o.effort } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

export function parseIndexEntry(v: unknown): DelegateIndexEntry | null {
  if (!v || typeof v !== 'object') return null;
  const j = v as Partial<DelegateIndexEntry>;
  if (
    typeof j.toolUseId !== 'string' ||
    !j.toolUseId ||
    typeof j.conversationId !== 'string' ||
    typeof j.description !== 'string' ||
    typeof j.agent !== 'string' ||
    typeof j.background !== 'boolean' ||
    !j.state ||
    !JOB_STATES.has(j.state) ||
    typeof j.startedAt !== 'number' ||
    !Number.isFinite(j.startedAt)
  ) {
    return null;
  }
  const route = parseStoredRunRoute(j.route);
  return {
    toolUseId: j.toolUseId,
    conversationId: j.conversationId,
    description: j.description,
    agent: j.agent,
    background: j.background,
    state: j.state,
    startedAt: j.startedAt,
    ...(typeof j.endedAt === 'number' && Number.isFinite(j.endedAt) ? { endedAt: j.endedAt } : {}),
    ...(route ? { route } : {}),
    ...(typeof j.error === 'string' && j.error ? { error: j.error } : {}),
    ...(j.wasForeground === true ? { wasForeground: true } : {}),
  };
}

function validJob(j: PersistedJob) {
  return j && typeof j.conversationId === 'string' && typeof j.toolUseId === 'string'
    && typeof j.description === 'string' && typeof j.agent === 'string' && typeof j.background === 'boolean'
    && JOB_STATES.has(j.state) && typeof j.startedAt === 'number';
}

function validNotice(n: DelegateNotification) {
  return n && typeof n.conversationId === 'string' && typeof n.toolUseId === 'string'
    && (n.status === 'done' || n.status === 'error' || n.status === 'stopped')
    && typeof n.description === 'string' && typeof n.result === 'string';
}

export function parseJobsText(text: string): PersistedJobs | null {
  try {
    const raw = JSON.parse(text) as Partial<PersistedJobs> | null;
    if (!raw || !Array.isArray(raw.jobs)) return null;
    const jobs: PersistedJob[] = [];
    for (const j of raw.jobs) {
      if (!validJob(j)) continue;
      const route = parsePersistedRoute((j as Partial<PersistedJob>).route);
      const runRoute = parseStoredRunRoute(j.runRoute);
      const skills = Array.isArray((j as Partial<PersistedJob>).skills)
        ? (j as Partial<PersistedJob>).skills!.filter((s): s is string => typeof s === 'string' && s.length > 0)
        : undefined;
      const followUps: NonNullable<PersistedJob['followUps']> = [];
      if (Array.isArray(j.followUps)) {
        for (const item of j.followUps) {
          if (!item || typeof item.text !== 'string' || typeof item.steer !== 'boolean' ||
              (item.visible !== undefined && typeof item.visible !== 'boolean')) continue;
          followUps.push({ text: item.text, steer: item.steer, ...(item.visible !== undefined ? { visible: item.visible } : {}) });
        }
      }
      const rawToolCalls = (j as Partial<PersistedJob>).toolCalls;
      const toolCalls =
        typeof rawToolCalls === 'number' && Number.isFinite(rawToolCalls) && rawToolCalls >= 0
          ? Math.floor(rawToolCalls)
          : undefined;
      const wasForeground = (j as Partial<PersistedJob>).wasForeground === true ? true : undefined;
      jobs.push({
        ...(followUps.length ? { followUps } : {}),
        ...(typeof j.deliveredSteer === 'string' && j.deliveredSteer ? { deliveredSteer: j.deliveredSteer } : {}),
        conversationId: j.conversationId,
        toolUseId: j.toolUseId,
        description: j.description,
        agent: j.agent,
        background: j.background,
        state: j.state,
        startedAt: j.startedAt,
        ...(typeof j.endedAt === 'number' ? { endedAt: j.endedAt } : {}),
        ...(typeof j.error === 'string' ? { error: j.error } : {}),
        ...(typeof (j as Partial<PersistedJob>).prompt === 'string' ? { prompt: (j as Partial<PersistedJob>).prompt } : {}),
        ...(typeof (j as Partial<PersistedJob>).cwd === 'string' ? { cwd: (j as Partial<PersistedJob>).cwd } : {}),
        ...((j as Partial<PersistedJob>).cwdExplicit === true ? { cwdExplicit: true } : {}),
        ...(route !== undefined ? { route } : {}),
        ...(runRoute ? { runRoute } : {}),
        ...(typeof j.requestedAccountId === 'string' && j.requestedAccountId ? { requestedAccountId: j.requestedAccountId } : {}),
        ...(skills && skills.length ? { skills } : {}),
        ...(toolCalls !== undefined ? { toolCalls } : {}),
        ...(wasForeground ? { wasForeground } : {}),
        ...(typeof (j as Partial<PersistedJob>).compactNote === 'string' && (j as Partial<PersistedJob>).compactNote
          ? { compactNote: (j as Partial<PersistedJob>).compactNote }
          : {}),
      });
    }
    const parseNotifications = (list: unknown, requireResultId = false): DelegateNotification[] => {
      const out: DelegateNotification[] = [];
      if (!Array.isArray(list)) return out;
      for (const n of list) {
        if (!validNotice(n) || (requireResultId && (typeof n.resultId !== 'string' || !n.resultId))) {
          continue;
        }
        out.push({
          conversationId: n.conversationId,
          toolUseId: n.toolUseId,
          status: n.status,
          description: n.description,
          ...(typeof n.resultId === 'string' ? { resultId: n.resultId } : {}),
          result: n.result,
          ...(typeof n.error === 'string' ? { error: n.error } : {}),
        });
      }
      return out;
    };
    const pendingNotifications = parseNotifications(raw.pendingNotifications);
    const unreadNotifications = parseNotifications(raw.unreadNotifications, true);
    return {
      jobs,
      pendingNotifications,
      ...(unreadNotifications.length ? { unreadNotifications } : {}),
    };
  } catch {
    return null;
  }
}

export interface DelegateCommit {
  evicted?: readonly DelegateIndexEntry[];
  results?: readonly { id: string; conversationId: string; text: string }[];
}

export class DelegateStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(dir: string, private readonly now: () => number) {
    mkdirSync(dir, { recursive: true });
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
    // 工具分页按 JS UTF-16 下标计数，SQLite length() 按码点且会截断 NUL。
    this.db.function('result_chars', text => typeof text === 'string' ? text.length : null);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS sessions(owner TEXT PRIMARY KEY, stamp INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tombstones(owner TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS jobs(owner TEXT, id TEXT, pos INTEGER, data TEXT, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS notices(owner TEXT, id TEXT, pos INTEGER, pending INTEGER, data TEXT, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS results(owner TEXT, id TEXT, conversation TEXT, body TEXT, at INTEGER, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS conversations(owner TEXT, id TEXT, data TEXT, at INTEGER, PRIMARY KEY(owner,id));
      CREATE INDEX IF NOT EXISTS result_time ON results(at);
      CREATE INDEX IF NOT EXISTS conversation_id ON conversations(id,owner);
      CREATE INDEX IF NOT EXISTS conversation_backend ON conversations(json_extract(data,'$.sessionId')) WHERE json_valid(data);
      CREATE TABLE IF NOT EXISTS history(owner TEXT, id TEXT, data TEXT, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS dirs(owner TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS versions(owner TEXT PRIMARY KEY, stamp INTEGER NOT NULL);`);
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, statement = this.db.prepare(text));
    return statement;
  }

  transaction(write: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void { this.db.close(); }
  deleted(owner: string): boolean { return !!this.sql('SELECT 1 FROM tombstones WHERE owner=?').get(owner); }
  loaded(owner: string): boolean { return !!this.sql('SELECT 1 FROM sessions WHERE owner=?').get(owner); }
  sessions(): string[] { return this.sql('SELECT owner FROM sessions').all().map(r => String(r.owner)); }

  // 保留编号归属，避免删除一方后把冲突编号变成合法编号。
  deleteSession(owner: string): void {
    this.transaction(() => {
      this.sql('INSERT OR IGNORE INTO tombstones VALUES(?)').run(owner);
      for (const table of ['sessions', 'jobs', 'notices', 'history', 'versions']) {
        this.sql(`DELETE FROM ${table} WHERE owner=?`).run(owner);
      }
    });
  }

  /** 记下由新版本新建的过程目录，只有这些能随会话删除 */
  addDir(owner: string): void { this.sql('INSERT OR IGNORE INTO dirs VALUES(?)').run(owner); }
  ownsDir(owner: string): boolean { return !!this.sql('SELECT 1 FROM dirs WHERE owner=?').get(owner); }
  dropDir(owner: string): void { this.sql('DELETE FROM dirs WHERE owner=?').run(owner); }

  cleanup(cutoff: number): void {
    this.sql('DELETE FROM results WHERE at<?').run(cutoff);
  }

  saveResult(owner: string, id: string, conversation: string, text: string): void {
    if (!this.owns(owner, conversation)) throw new Error('委派归属不存在或冲突');
    this.sql('INSERT INTO results VALUES(?,?,?,?,?)').run(owner, id, conversation, text, this.now());
  }

  // 旧库可能有重复归属或仅凭快照导入的空引用，均不能作为执行凭证。
  owns(owner: string, id: string): boolean {
    return !!this.sql(`SELECT 1 FROM conversations WHERE owner=? AND id=? AND data IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM conversations WHERE id=? AND owner<>?)
      AND NOT EXISTS (SELECT 1 FROM tombstones WHERE owner=?)`).get(owner, id, id, owner, owner);
  }

  createId(owner: string, id: string, rec: DelegateIdRecord): void {
    const inserted = this.sql(`INSERT INTO conversations SELECT ?,?,?,? WHERE NOT EXISTS
      (SELECT 1 FROM conversations WHERE id=?) AND NOT EXISTS (SELECT 1 FROM tombstones WHERE owner=?)`)
      .run(owner, id, JSON.stringify(rec), this.now(), id, owner);
    if (!inserted.changes) throw new Error('无法建立委派归属');
  }

  saveId(owner: string, id: string, rec: DelegateIdRecord): void {
    this.transaction(() => {
      if (!this.owns(owner, id)) throw new Error('委派归属不存在或冲突');
      this.sql('UPDATE conversations SET data=?,at=? WHERE owner=? AND id=?').run(JSON.stringify(rec), this.now(), owner, id);
    });
  }

  readId(owner: string, id: string): string | null {
    if (!this.owns(owner, id)) return null;
    return this.sql('SELECT data FROM conversations WHERE owner=? AND id=?').get(owner, id)?.data as string ?? null;
  }

  resultChars(owner: string, id: string, conversation: string): number | undefined {
    if (!this.owns(owner, conversation)) return;
    const value = this.sql('SELECT result_chars(body) AS chars FROM results WHERE owner=? AND id=? AND conversation=?')
      .get(owner, id, conversation)?.chars;
    return typeof value === 'number' ? value : undefined;
  }

  readResult(owner: string, id: string): string | null {
    const row = this.sql('SELECT conversation,body FROM results WHERE owner=? AND id=?').get(owner, id);
    return row && typeof row.body === 'string' && this.owns(owner, String(row.conversation)) ? row.body : null;
  }

  private sessionStamp(owner: string, now: number, advance: boolean): void {
    // 只有保存任务才能建行，单独更新索引不能让旧任务被当作已加载。
    this.sql(`INSERT INTO sessions SELECT ?,? WHERE ? OR EXISTS(SELECT 1 FROM sessions WHERE owner=?)
      ON CONFLICT(owner) DO UPDATE SET stamp=max(stamp+1,excluded.stamp) WHERE ?`)
      .run(owner, now, advance ? 0 : 1, owner, advance ? 1 : 0);
  }

  save(owner: string, data: PersistedJobs, commit: DelegateCommit = {}, legacy = false): void {
    if (this.deleted(owner) || (legacy && this.loaded(owner))) return;
    this.sessionStamp(owner, this.now(), false);
    for (const r of commit.results ?? []) this.saveResult(owner, r.id, r.conversationId, r.text);
    const jobs = this.sql(`INSERT INTO jobs VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET
      pos=excluded.pos,data=excluded.data WHERE pos<>excluded.pos OR data<>excluded.data`);
    const incoming = commit.evicted?.slice() ?? [];
    const changed = new Set<string>();
    data.jobs.forEach((j, pos) => {
      const result = jobs.run(owner, j.conversationId, pos, JSON.stringify(j));
      if (!legacy && result.changes) changed.add(j.toolUseId);
    });
    // 同工具、同时间按快照顺序决胜，不能遗漏未改动的后一条。
    if (changed.size) {
      for (const j of data.jobs) if (changed.has(j.toolUseId)) incoming.push(indexEntry(j, j.runRoute));
    }
    if (!legacy && incoming.length) this.upsert(owner, incoming, data.jobs);
    this.sql('DELETE FROM jobs WHERE owner=? AND id NOT IN (SELECT value FROM json_each(?))')
      .run(owner, JSON.stringify(data.jobs.map(j => j.conversationId)));
    const notices = this.sql(`INSERT INTO notices VALUES(?,?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET
      pos=excluded.pos,pending=excluded.pending,data=excluded.data
      WHERE pos<>excluded.pos OR pending<>excluded.pending OR data<>excluded.data`);
    const ids: string[] = [];
    for (const [pending, list] of [[1, data.pendingNotifications], [0, data.unreadNotifications ?? []]] as const) {
      list.forEach((n, pos) => {
        const id = n.resultId || `legacy:${pos}`;
        ids.push(id);
        notices.run(owner, id, pos, pending, JSON.stringify(n));
      });
    }
    this.sql('DELETE FROM notices WHERE owner=? AND id NOT IN (SELECT value FROM json_each(?))').run(owner, JSON.stringify(ids));
  }

  read(owner: string): PersistedJobs | null {
    if (!this.loaded(owner)) return null;
    const jobs = this.sql('SELECT data FROM jobs WHERE owner=? ORDER BY pos').all(owner).map(r => {
      const job = JSON.parse(String(r.data));
      if (!validJob(job)) throw new DamagedRecord('委派记录损坏');
      if (job.runRoute !== undefined) job.runRoute = parseStoredRunRoute(job.runRoute);
      return job;
    });
    const data: PersistedJobs = { jobs, pendingNotifications: [] };
    for (const r of this.sql('SELECT pending,data FROM notices WHERE owner=? ORDER BY pos').all(owner)) {
      const notice = JSON.parse(String(r.data));
      if (!validNotice(notice)) throw new DamagedRecord('委派通知损坏');
      (r.pending ? data.pendingNotifications : (data.unreadNotifications ??= [])).push(notice);
    }
    return data;
  }

  stamp(owner: string, indexOnly = false): number {
    const version = this.sql('SELECT stamp FROM versions WHERE owner=?').get(owner);
    return Number(version?.stamp ?? (indexOnly ? 0 : this.sql('SELECT stamp FROM sessions WHERE owner=?').get(owner)?.stamp ?? 0));
  }

  boundDelegate(sessionId: string): boolean {
    return !!this.sql(`SELECT 1 FROM conversations WHERE json_valid(data) AND json_extract(data,'$.sessionId')=?`).get(sessionId);
  }

  ownsTool(owner: string, tool: string): boolean {
    const row = this.sql(`SELECT json_extract(data,'$.conversationId') AS id FROM history WHERE owner=? AND id=?`).get(owner, tool);
    return typeof row?.id === 'string' && this.owns(owner, row.id);
  }

  index(owner: string): DelegateIndexEntry[] {
    return this.sql('SELECT data FROM history WHERE owner=? ORDER BY rowid').all(owner).map(r => JSON.parse(String(r.data)));
  }

  repairIndex(owner: string): void {
    // 旧版本可能只提交了任务终态。从有上限的任务表查同轮，不扫历史。
    const stale = this.sql(`SELECT j.data FROM jobs j JOIN history h
      ON h.owner=j.owner AND h.id=json_extract(j.data,'$.toolUseId')
      WHERE j.owner=? AND j.id=json_extract(h.data,'$.conversationId')
      AND json_extract(j.data,'$.startedAt')=json_extract(h.data,'$.startedAt')
      AND json_extract(h.data,'$.state') IN ('running','resuming','paused')
      AND json_extract(j.data,'$.state') IN ('done','error','stopped')`).all(owner);
    if (stale.length) this.transaction(() => this.upsert(owner, stale.map(r => indexEntry(JSON.parse(String(r.data))))));
  }

  markIndexed(owner: string): void {
    this.sql('INSERT INTO versions VALUES(?,?)').run(owner, Math.max(1, this.stamp(owner) + 1, this.now()));
  }

  upsert(owner: string, incoming: readonly DelegateIndexEntry[], saved?: PersistedJob[], backfill = false): void {
    if (this.deleted(owner)) return;
    const jobs = incoming.length > 1 ? new Map(saved?.map(j => [j.conversationId, j])) : undefined;
    const history = new Map<string, DelegateIndexEntry>();
    let single: PersistedJob | undefined;
    const original = new Map<string, string>();
    // 批量跨一次 SQLite 边界；同批重复工具在下方逐条更新选择结果。
    if (jobs) {
      const rows = this.sql(`SELECT
        (SELECT group_concat(data) FROM history WHERE owner=? AND id IN (SELECT value FROM json_each(?))) AS history,
        (SELECT group_concat(data) FROM jobs WHERE owner=? AND id IN (SELECT value FROM json_each(?))) AS jobs`)
        .get(owner, JSON.stringify(incoming.map(e => e.toolUseId)), owner, saved ? '[]' : JSON.stringify(incoming.map(e => e.conversationId)))!;
      for (const entry of JSON.parse(`[${rows.history ?? ''}]`)) {
        history.set(entry.toolUseId, entry);
        original.set(entry.toolUseId, JSON.stringify(entry));
      }
      for (const job of JSON.parse(`[${rows.jobs ?? ''}]`)) jobs.set(job.conversationId, job);
    } else if (incoming.length) {
      const entry = incoming[0]!;
      const row = this.sql(`SELECT (SELECT data FROM history WHERE owner=? AND id=?) AS data,
        (SELECT data FROM jobs WHERE owner=? AND id=?) AS job`).get(owner, entry.toolUseId, owner, entry.conversationId)!;
      if (row.data) {
        original.set(entry.toolUseId, String(row.data));
        history.set(entry.toolUseId, JSON.parse(String(row.data)));
      }
      single = saved ? saved.find(j => j.conversationId === entry.conversationId) : row.job ? JSON.parse(String(row.job)) : undefined;
    }
    const selected = new Set<string>();
    let occupied: Set<string> | undefined;
    for (const entry of incoming) {
      if (!entry.toolUseId) continue;
      const old = history.get(entry.toolUseId);
      if (!entry.conversationId) {
        occupied ??= new Set(this.sql("SELECT json_extract(data,'$.toolUseId') AS tool FROM jobs WHERE owner=?").all(owner).map(r => String(r.tool)));
        if (occupied.has(entry.toolUseId)) continue;
      }
      if (backfill && old?.conversationId) {
        if (!old.route && entry.route && old.conversationId === entry.conversationId && old.startedAt === entry.startedAt) {
          history.set(old.toolUseId, { ...old, route: entry.route });
          selected.add(old.toolUseId);
        }
        continue;
      }
      const job = single ?? jobs?.get(entry.conversationId);
      const current = job?.toolUseId === entry.toolUseId && job.startedAt >= entry.startedAt ? job : undefined;
      const matches = current && current.startedAt === entry.startedAt && current.state === entry.state && current.endedAt === entry.endedAt;
      const raw = current ? indexEntry(current, matches ? entry.route : undefined) : entry;
      const same = old && old.conversationId === raw.conversationId && old.startedAt === raw.startedAt;
      if (old && !(same && current) && !atLeastAsNew(raw, old)) continue;
      const merged = same ? { ...raw, description: raw.description || old.description, agent: raw.agent || old.agent,
        route: raw.route ?? old.route, wasForeground: raw.wasForeground || old.wasForeground || undefined } : raw;
      history.set(raw.toolUseId, merged);
      selected.add(raw.toolUseId);
    }
    const write = this.sql('INSERT INTO history VALUES(?,?,?) ON CONFLICT(owner,id) DO UPDATE SET data=excluded.data');
    let changed = false;
    for (const id of selected) {
      const data = JSON.stringify(history.get(id));
      if (data === original.get(id)) continue;
      write.run(owner, id, data);
      changed = true;
    }
    if (changed && !backfill) {
      const now = this.now();
      this.sql('UPDATE versions SET stamp=max(stamp+1,?) WHERE owner=?').run(now, owner);
      this.sessionStamp(owner, now, true);
    }
  }
}
