import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { NativeSessionRef } from '../engine/contract.js';
import type { FixtureStore } from '../storage/contract.js';
import type { Binding, BindingHistory, Config, Confirmation, Identity, Lifecycle, Relation, Relations, Sources, Switch } from './contract.js';

interface Handoff extends Switch {
  handoffId: string;
  source: Binding;
  startedAt: number;
  endedAt: number | null;
  failure: string | null;
}

type Part = 'engine' | 'legacy' | 'mailbox' | 'delegate' | 'permissions' | 'context';
function required(...values: string[]) {
  if (values.some(v => typeof v !== 'string' || !v.trim())) throw Error('missing session field');
}
function validate(c: Config) {
  required(c.account.machine, c.account.type, c.account.accountId, c.cwd, c.model, c.effort, c.permissionMode, c.promptRef);
}

export class Sessions implements Relations {
  constructor(private readonly db: FixtureStore, private readonly sources: Sources = {}) {
    if (db.scope !== 'instance') throw Error('instance required');
    db.transaction(() => {
      for (const query of [
        `CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, identity TEXT NOT NULL, created INTEGER NOT NULL,
          updated INTEGER NOT NULL, active INTEGER NOT NULL, title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'normal' CHECK(status IN ('normal','archived','deleted')),
          version INTEGER NOT NULL DEFAULT 0, pending TEXT)`,
        `CREATE TABLE IF NOT EXISTS relations(parentId TEXT NOT NULL REFERENCES sessions(id),
          childId TEXT PRIMARY KEY REFERENCES sessions(id), kind TEXT NOT NULL CHECK(kind IN ('delegate','independent','branch','handoff','reference')),
          CHECK(parentId<>childId))`,
        'CREATE INDEX IF NOT EXISTS session_children ON relations(parentId,childId)',
        `CREATE TABLE IF NOT EXISTS config_versions(id TEXT REFERENCES sessions(id), version INTEGER, config TEXT NOT NULL,
          PRIMARY KEY(id,version))`,
        `CREATE TABLE IF NOT EXISTS bindings(id TEXT, version INTEGER, native TEXT NOT NULL, started INTEGER NOT NULL,
          ended INTEGER, PRIMARY KEY(id,version), FOREIGN KEY(id,version) REFERENCES config_versions(id,version))`,
        `CREATE TABLE IF NOT EXISTS handoffs(token TEXT PRIMARY KEY, data TEXT NOT NULL, ended INTEGER, failure TEXT)`,
      ]) db.sql(query).run();
    });
  }

  create(identity: Identity, config: Config, parent?: Pick<Relation, 'parentId' | 'kind'>) {
    const { sessionId, projectId, userId, manager } = identity;
    required(sessionId, projectId, userId, manager);
    validate(config);
    this.db.transaction(() => {
      if (parent && this.get(parent.parentId).status !== 'normal') throw Error('inactive parent');
      const now = Date.now();
      this.db.sql('INSERT INTO sessions(id,identity,created,updated,active,title) VALUES(?,?,?,?,?,?)')
        .run(sessionId, JSON.stringify({ sessionId, projectId, userId, manager }), now, now, now, identity.title ?? '');
      this.db.sql('INSERT INTO config_versions VALUES(?,1,?)').run(sessionId, JSON.stringify(config));
      if (parent) this.db.sql('INSERT INTO relations VALUES(?,?,?)').run(parent.parentId, sessionId, parent.kind);
    });
  }

  relation(childId: string) {
    return (this.db.sql('SELECT * FROM relations WHERE childId=?').get(childId) as unknown as Relation | undefined) ?? null;
  }

  children(parentId: string, after = '', limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Error('invalid page');
    return this.db.sql('SELECT * FROM relations WHERE parentId=? AND childId>? ORDER BY childId LIMIT ?')
      .all(parentId, after, limit) as unknown as Relation[];
  }

  get(id: string) {
    const row = this.db.sql(`SELECT s.*, c.config, b.native FROM sessions s
      JOIN config_versions c ON c.id=s.id AND c.version=max(1,s.version)
      LEFT JOIN bindings b ON b.id=s.id AND b.version=s.version WHERE s.id=?`).get(id);
    if (!row) throw Error('unknown session');
    const config: Config = JSON.parse(String(row.config));
    const binding: Binding | null = row.version ? { version: Number(row.version), config, native: JSON.parse(String(row.native)) } : null;
    const status = row.status as Lifecycle;
    return { ...JSON.parse(String(row.identity)) as Identity, config, binding, status, archived: status === 'archived',
      title: String(row.title), lastActiveAt: Number(row.active),
      createdAt: Number(row.created), updatedAt: Number(row.updated), pending: row.pending as string | null };
  }

  bindingHistory(id: string, after = 0, limit = 50): BindingHistory[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw Error('invalid page');
    return this.db.sql(`SELECT b.*, c.config FROM bindings b JOIN config_versions c USING(id,version)
      WHERE b.id=? AND b.version>? ORDER BY b.version LIMIT ?`).all(id, after, limit).map(row => ({
      version: Number(row.version), native: JSON.parse(String(row.native)), config: JSON.parse(String(row.config)),
      startedAt: Number(row.started), endedAt: row.ended === null ? null : Number(row.ended),
    }));
  }

  rename(id: string, title: string) {
    if (!this.db.sql("UPDATE sessions SET title=?, updated=? WHERE id=? AND status='normal'")
      .run(title, Date.now(), id).changes) throw Error('rename conflict');
  }

  touch(id: string) {
    const now = Date.now();
    if (!this.db.sql("UPDATE sessions SET active=max(active,?), updated=? WHERE id=? AND status='normal'")
      .run(now, now, id).changes) throw Error('activity conflict');
  }

  archive(id: string) {
    if (!this.db.sql("UPDATE sessions SET status='archived', updated=? WHERE id=? AND pending IS NULL AND status='normal'")
      .run(Date.now(), id).changes) throw Error('archive conflict');
  }

  delete(id: string) {
    if (!this.db.sql("UPDATE sessions SET status='deleted', updated=? WHERE id=? AND pending IS NULL AND status<>'deleted'")
      .run(Date.now(), id).changes) throw Error('delete conflict');
  }

  bind(id: string, native: NativeSessionRef) {
    required(native.kind, native.id);
    this.db.transaction(() => {
      const now = Date.now();
      if (!this.db.sql("UPDATE sessions SET version=1, updated=?, active=? WHERE id=? AND version=0 AND status='normal'")
        .run(now, now, id).changes) throw Error('binding conflict');
      this.db.sql('INSERT INTO bindings VALUES(?,1,?,?,NULL)').run(id, JSON.stringify(native), now);
    });
  }

  begin(change: Switch): string {
    validate(change.target);
    required(change.reason, change.native.kind, change.native.id);
    return this.db.transaction(() => {
      const { binding, status, pending } = this.get(change.sessionId);
      if (change.safe !== true || !binding || status !== 'normal' || pending || binding.version !== change.expected) throw Error('unsafe or stale');
      const handoffId = randomUUID(), startedAt = Date.now();
      this.db.sql('INSERT INTO handoffs VALUES(?,?,NULL,NULL)')
        .run(handoffId, JSON.stringify({ ...change, source: binding, handoffId, startedAt }));
      this.db.sql('UPDATE sessions SET pending=?, updated=? WHERE id=?').run(handoffId, startedAt, change.sessionId);
      return handoffId;
    });
  }

  handoff(token: string): Handoff {
    const row = this.db.sql('SELECT * FROM handoffs WHERE token=?').get(token);
    if (!row) throw Error('unknown handoff');
    return { ...JSON.parse(String(row.data)), endedAt: row.ended, failure: row.failure };
  }

  fail(token: string, reason: string) {
    required(reason);
    this.db.transaction(() => {
      const h = this.handoff(token), now = Date.now();
      if (h.endedAt !== null || !this.db.sql("UPDATE sessions SET pending=NULL, updated=? WHERE id=? AND pending=? AND status='normal'")
        .run(now, h.sessionId, token).changes) throw Error('stale handoff');
      this.db.sql('UPDATE handoffs SET ended=?, failure=? WHERE token=?').run(now, reason, token);
    });
  }

  confirm(ack: Confirmation) {
    this.db.transaction(() => {
      const h = this.handoff(ack.handoffId), id = h.sessionId, now = Date.now();
      if (ack.safe !== true || h.endedAt !== null || ack.sessionId !== id || ack.expected !== h.expected
        || !isDeepStrictEqual(ack.target, h.target) || !isDeepStrictEqual(ack.native, h.native)) throw Error('invalid confirmation');
      const next = h.expected + 1;
      if (!this.db.sql(`UPDATE sessions SET pending=NULL, version=?, updated=?
        WHERE id=? AND status='normal' AND version=? AND pending=?`).run(next, now, id, h.expected, ack.handoffId).changes) {
        throw Error('stale handoff');
      }
      this.db.sql('INSERT INTO config_versions VALUES(?,?,?)').run(id, next, JSON.stringify(h.target));
      this.db.sql('UPDATE bindings SET ended=? WHERE id=? AND version=?').run(now, id, h.expected);
      this.db.sql('INSERT INTO bindings VALUES(?,?,?,?,NULL)').run(id, next, JSON.stringify(h.native), now);
      this.db.sql('UPDATE handoffs SET ended=? WHERE token=?').run(now, h.handoffId);
    });
  }

  async summary(id: string, parts: readonly Part[] = ['engine']) {
    const current = this.get(id), { registry, legacy } = this.sources;
    const result: Partial<Record<Part, unknown>> = {};
    for (const part of new Set(parts)) {
      if (part === 'legacy') result.legacy = legacy?.has(id) ? legacy.get(id) : null;
      else if (part === 'engine') {
        result.engine = null;
        if (current.status === 'normal' && current.binding && registry) {
          const account = current.config.account;
          const session = await registry.session(id, account.machine);
          const info = await session.info();
          if (info.sessionId !== id || !isDeepStrictEqual(info.account, account)
            || info.cwd !== current.config.cwd || info.model !== current.config.model) throw Error('engine mismatch');
          result.engine = session.state();
        }
      } else result[part] = await this.sources[part]?.(id) ?? null;
    }
    const latest = this.get(id);
    if (latest.status !== current.status || latest.pending !== current.pending
      || latest.binding?.version !== current.binding?.version) throw Error('binding changed');
    return { ...current, ...result };
  }
}
