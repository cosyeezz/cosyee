import { mkdirSync } from 'node:fs';
import { isSafeId } from '../engine/shared/pathIds.js';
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

function parseStoredRunRoute(v: unknown): DelegateRunRoute | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if ((!isDelegateBackendId(o.backend) && o.backend !== 'remote') || typeof o.accountId !== 'string' || !o.accountId) return undefined;
  const fallback = parseStoredFallback(o.fallback);
  return {
    backend: o.backend,
    accountId: o.accountId,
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

// 仅在一次核验的同步收尾阶段使用，不随快照持久化。
export interface ArchiveProof {
  refs: readonly import('./notifications.js').NoticeRef[];
  current(): boolean;
  valid(): boolean;
  covers(owner: string, id: string, conversation: string): boolean;
}

export interface DelegateCommit {
  results?: readonly { id: string; conversationId: string; text: string }[];
  handoff?: { target: string; notices: PersistedJobs['pendingNotifications']; proof?: ArchiveProof };
  /** 普通保存仅保护尚未签收的待投项，不携带交接权限。 */
  preservePending?: {
    refs: readonly import('./notifications.js').NoticeRef[];
    before: readonly number[]; // 与本次待投快照逐项对齐的前置保护项数
  };
}

export class DelegateStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(dir: string, private readonly now: () => number, private readonly managed?: (id: string) => boolean) {
    mkdirSync(dir, { recursive: true });
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS controlled_owners(owner TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS sessions(owner TEXT PRIMARY KEY, stamp INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tombstones(owner TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS delegate_transfers(target TEXT PRIMARY KEY, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(owner TEXT, id TEXT, pos INTEGER, data TEXT, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS notices(owner TEXT, id TEXT, pos INTEGER, pending INTEGER, data TEXT, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS results(owner TEXT, id TEXT, conversation TEXT, body TEXT, at INTEGER, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS conversations(owner TEXT, id TEXT, data TEXT, at INTEGER, PRIMARY KEY(owner,id));
      CREATE INDEX IF NOT EXISTS result_time ON results(at);
      CREATE INDEX IF NOT EXISTS conversation_time ON conversations(at);
      CREATE TABLE IF NOT EXISTS grants(target TEXT, source TEXT, id TEXT, kind TEXT, PRIMARY KEY(target,kind,id));
      CREATE INDEX IF NOT EXISTS grant_source ON grants(source,kind,id);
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

  // 结果和委派会话留到过期清理：分支会话和交接目标还要读。
  deleteSession(owner: string): void {
    this.transaction(() => {
      this.sql('INSERT OR IGNORE INTO tombstones VALUES(?)').run(owner);
      for (const table of ['sessions', 'controlled_owners', 'jobs', 'notices', 'history', 'versions']) {
        this.sql(`DELETE FROM ${table} WHERE owner=?`).run(owner);
      }
      this.sql('DELETE FROM grants WHERE target=?').run(owner);
      this.sql('DELETE FROM delegate_transfers WHERE target=?').run(owner);
    });
  }

  /** 记下由新版本新建的过程目录，只有这些能随会话删除 */
  addDir(owner: string): void { this.sql('INSERT OR IGNORE INTO dirs VALUES(?)').run(owner); }
  ownsDir(owner: string): boolean { return !!this.sql('SELECT 1 FROM dirs WHERE owner=?').get(owner); }
  dropDir(owner: string): void { this.sql('DELETE FROM dirs WHERE owner=?').run(owner); }

  cleanup(cutoff: number): void {
    this.transaction(() => {
      for (const table of ['results', 'conversations']) {
        this.sql(`DELETE FROM grants WHERE kind=? AND (source,id) IN (SELECT owner,id FROM ${table} WHERE at<?)`).run(table, cutoff);
        this.sql(`DELETE FROM ${table} WHERE at<?`).run(cutoff);
      }
    });
  }

  saveResult(owner: string, id: string, conversation: string, text: string): void {
    this.sql('INSERT INTO results VALUES(?,?,?,?,?)').run(owner, id, conversation, text, this.now());
  }

  saveId(owner: string, id: string, rec: DelegateIdRecord): void {
    this.sql('INSERT OR REPLACE INTO conversations VALUES(?,?,?,?)').run(owner, id, JSON.stringify(rec), this.now());
  }

  // NULL 是有旧归属证据的引用；查无此行时不能回退到全局文件。
  lookup(kind: 'results' | 'conversations', owner: string, id: string): string | null | undefined {
    const column = kind === 'results' ? 'body' : 'data';
    const own = this.sql(`SELECT ${column} AS value FROM ${kind} WHERE owner=? AND id=?`).get(owner, id);
    if (own) return own.value as string | null;
    const row = this.sql(`SELECT ${column} AS value FROM ${kind} JOIN grants ON owner=source AND ${kind}.id=grants.id
      WHERE target=? AND kind=? AND grants.id=? LIMIT 1`).get(owner, kind, id);
    if (row && this.blockedTarget(owner)) return undefined;
    return row?.value as string | null | undefined;
  }

  blockedTarget(id: string) {
    return this.managed?.(id) || !!this.sql('SELECT 1 FROM controlled_owners WHERE owner=?').get(id);
  }

  resultSource(owner: string, id: string, conversation: string) {
    if (!isSafeId(id)) return undefined;
    const row = this.sql('SELECT body IS NOT NULL AS stored FROM results WHERE owner=? AND id=? AND conversation=?')
      .get(owner, id, conversation);
    return !row ? undefined : row.stored ? 'sqlite' : 'archive';
  }

  snapshotStamp(owner: string) {
    return this.sql('SELECT stamp FROM sessions WHERE owner=?').get(owner)?.stamp;
  }

  hasResult(owner: string, id: string, conversation: string, proof?: ArchiveProof) {
    const source = this.resultSource(owner, id, conversation);
    return source === 'sqlite' || (source === 'archive' && proof?.covers(owner, id, conversation) === true);
  }

  transferred(owner: string, target: string, notices: readonly Pick<DelegateNotification, 'resultId' | 'conversationId' | 'toolUseId'>[], proof?: ArchiveProof) {
    if (!this.loaded(owner) || this.blockedTarget(target) || !notices.length) return false;
    const grant = this.sql('SELECT 1 FROM grants WHERE source=? AND target=? AND id=? AND kind=?');
    return notices.every(n => grant.get(owner, target, n.conversationId, 'conversations') &&
      (n.resultId ? grant.get(owner, target, n.resultId, 'results') && this.hasResult(owner, n.resultId, n.conversationId, proof)
        : grant.get(owner, target, JSON.stringify([n.conversationId, n.toolUseId]), 'legacy-notice')));
  }

  receivedFrom(target: string, source: string): boolean {
    return this.sql('SELECT source FROM delegate_transfers WHERE target=?').get(target)?.source === source;
  }

  /** 只移动本次快照的控制权。结果正文留在原位，逐项授权，避免搬运大正文或开放整个来源。 */
  transfer(source: string, target: string, data: PersistedJobs): boolean {
    if (!isSafeId(source) || !isSafeId(target) || source === target || data.controlled ||
        this.deleted(source) || this.deleted(target) || this.blockedTarget(source) || this.blockedTarget(target)) {
      throw new Error('委派交接归属无效');
    }
    if (this.receivedFrom(target, source)) return false;
    this.transaction(() => {
      if (this.sql('SELECT 1 FROM jobs WHERE owner=? UNION ALL SELECT 1 FROM notices WHERE owner=? LIMIT 1').get(target, target)) {
        throw new Error('委派交接目标已占用');
      }
      this.sql('INSERT INTO delegate_transfers VALUES(?,?)').run(target, source);
      const ids = new Set(data.jobs.map(j => j.conversationId));
      const grant = this.sql(`INSERT INTO grants(target,source,id,kind)
        SELECT ?,owner,id,'results' FROM results WHERE owner=? AND id=? AND conversation=?`);
      for (const n of [...data.pendingNotifications, ...data.unreadNotifications ?? []]) {
        ids.add(n.conversationId);
        if (!n.resultId) continue;
        const origin = this.resultSource(source, n.resultId, n.conversationId) ? source :
          this.sql("SELECT source FROM grants WHERE target=? AND kind='results' AND id=?").get(source, n.resultId)?.source;
        if (typeof origin !== 'string' || !grant.run(target, origin, n.resultId, n.conversationId).changes) {
          throw new Error('委派结果归属无效');
        }
      }
      const keys = JSON.stringify([...ids]);
      this.sql('UPDATE conversations SET owner=? WHERE owner=? AND id IN (SELECT value FROM json_each(?))').run(target, source, keys);
      this.sql("UPDATE grants SET target=? WHERE target=? AND kind='conversations' AND id IN (SELECT value FROM json_each(?))")
        .run(target, source, keys);
      this.save(target, data);
      this.save(source, { jobs: [], pendingNotifications: [] });
    });
    return true;
  }

  save(owner: string, data: PersistedJobs, commit: DelegateCommit = {}, legacy = false): void {
    const proof = commit.handoff?.proof;
    if (this.deleted(owner) || (legacy && this.loaded(owner))) return;
    const now = this.now();
    // 同一毫秒内的两次保存也必须使等待中的旧归档核验失效。
    this.sql('INSERT INTO sessions VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET stamp=max(stamp+1,excluded.stamp)').run(owner, now);
    if (data.controlled) {
      this.sql('INSERT OR IGNORE INTO controlled_owners VALUES(?)').run(owner);
      this.sql('DELETE FROM grants WHERE target=?').run(owner);
    }
    for (const r of commit.results ?? []) this.saveResult(owner, r.id, r.conversationId, r.text);
    const jobs = this.sql(`INSERT INTO jobs VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET
      pos=excluded.pos,data=excluded.data WHERE pos<>excluded.pos OR data<>excluded.data`);
    data.jobs.forEach((j, pos) => {
      jobs.run(owner, j.conversationId, pos, JSON.stringify(j));
      if (legacy) this.sql('INSERT OR IGNORE INTO conversations VALUES(?,?,NULL,NULL)').run(owner, j.conversationId);
    });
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
        if (legacy && n.resultId) this.sql('INSERT OR IGNORE INTO results VALUES(?,?,?,NULL,NULL)').run(owner, id, n.conversationId);
        notices.run(owner, id, pos, pending, JSON.stringify(n));
      });
    }
    this.sql('DELETE FROM notices WHERE owner=? AND id NOT IN (SELECT value FROM json_each(?))').run(owner, JSON.stringify(ids));
    const handoff = commit.handoff;
    if (handoff && !this.deleted(handoff.target) && !this.blockedTarget(handoff.target) && !this.sql('SELECT 1 FROM controlled_owners WHERE owner=?').get(owner)) {
      const grant = this.sql('INSERT OR REPLACE INTO grants VALUES(?,?,?,?)');
      for (const n of handoff.notices) {
        if (n.resultId) {
          // 同批新结果已写入；拒写后重试也必须重新检查，不能将消失的占位行当成普通正文。
          if (!this.hasResult(owner, n.resultId, n.conversationId, proof)) throw new Error('旧委派结果不可读或归属已变更');
          grant.run(handoff.target, owner, n.resultId, 'results');
        } else {
          // 会话授权可能来自另一条通知。旧通知另存精确签收凭证，不授予结果读取权限。
          grant.run(handoff.target, owner, JSON.stringify([n.conversationId, n.toolUseId]), 'legacy-notice');
        }
        grant.run(handoff.target, owner, n.conversationId, 'conversations');
      }
    } else if (proof) throw new Error('旧委派授权已阻断');
  }

  read(owner: string): PersistedJobs | null {
    if (!this.loaded(owner)) return null;
    const jobs = this.sql('SELECT data FROM jobs WHERE owner=? ORDER BY pos').all(owner).map(r => {
      const job = JSON.parse(String(r.data));
      if (!validJob(job)) throw new DamagedRecord('委派记录损坏');
      return job;
    });
    const data: PersistedJobs = { jobs, pendingNotifications: [] };
    if (this.sql('SELECT 1 FROM controlled_owners WHERE owner=?').get(owner)) data.controlled = true;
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

  index(owner: string): DelegateIndexEntry[] {
    return this.sql('SELECT data FROM history WHERE owner=? ORDER BY rowid').all(owner).map(r => JSON.parse(String(r.data)));
  }

  upsert(owner: string, incoming: readonly DelegateIndexEntry[]): void {
    if (this.deleted(owner)) return;
    let changed = false;
    for (const raw of incoming) {
      if (!raw.toolUseId) continue;
      const row = this.sql('SELECT data FROM history WHERE owner=? AND id=?').get(owner, raw.toolUseId);
      const old: DelegateIndexEntry | undefined = row && JSON.parse(String(row.data));
      const data = JSON.stringify({ ...raw, conversationId: raw.conversationId || old?.conversationId || '',
        description: raw.description || old?.description || '', agent: raw.agent || old?.agent || '',
        startedAt: raw.startedAt > 0 ? raw.startedAt : old?.startedAt ?? raw.startedAt,
        route: raw.route ?? old?.route, wasForeground: raw.wasForeground || old?.wasForeground || undefined });
      if (row?.data === data) continue;
      this.sql('INSERT INTO history VALUES(?,?,?) ON CONFLICT(owner,id) DO UPDATE SET data=excluded.data').run(owner, raw.toolUseId, data);
      changed = true;
    }
    if (changed) this.sql('INSERT INTO versions VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET stamp=max(stamp+1,excluded.stamp)').run(owner, this.now());
  }
}
