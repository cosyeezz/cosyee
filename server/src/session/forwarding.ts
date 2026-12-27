import type { DatabaseSync } from 'node:sqlite';
import type { Trigger } from './types.js';

// 只查能否打开；忙、排空、等环境仍可受理。
type Availability = 'available' | 'deleted' | 'archived' | 'unopenable';
const warnings = {
  deleted: '转交目标已删除，消息留在原会话。',
  archived: '转交目标已归档，消息留在原会话。',
  unopenable: '无法打开转交目标，消息留在原会话。',
  cycle: '转交关系成环，消息留在原会话。',
};

type Route = { sessionId: string; warning?: string };

export class ForwardingStore {
  private readonly lookup;
  private readonly toggle;
  private readonly save;

  constructor(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS forwarding (
      s TEXT PRIMARY KEY NOT NULL, target_s TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), created_at INTEGER NOT NULL
    ) WITHOUT ROWID`);
    this.lookup = db.prepare('SELECT target_s, enabled, created_at FROM forwarding WHERE s=?');
    this.toggle = db.prepare('UPDATE forwarding SET enabled=? WHERE s=? AND enabled<>?');
    this.save = db.prepare(`INSERT INTO forwarding(s,target_s,enabled,created_at) VALUES(?,?,1,?)
      ON CONFLICT(s) DO UPDATE SET target_s=excluded.target_s, enabled=1, created_at=excluded.created_at`);
  }

  establish(sessionId: string, target: string, createdAt: number) {
    this.save.run(sessionId, target, createdAt);
  }

  get(sessionId: string) {
    const row = this.lookup.get(sessionId);
    return row && { target: String(row.target_s), enabled: row.enabled === 1, createdAt: Number(row.created_at) };
  }

  setEnabled(sessionId: string, enabled: boolean) {
    this.toggle.run(Number(enabled), sessionId, Number(enabled));
  }

  // accept 在同一写事务内先按消息编号跨会话查 inputs / delivery_receipts，未受理才解析并入队。
  resolve(sessionId: string, by: Trigger['by'], availability: (id: string) => Availability): Route {
    if (by === 'user') {
      this.setEnabled(sessionId, false);
      return { sessionId };
    }
    if (by === 'system') return { sessionId };
    let link = this.get(sessionId);
    if (!link?.enabled) return { sessionId };
    const visited = new Set([sessionId]);
    let target = sessionId;
    while (link?.enabled) {
      target = link.target;
      if (visited.has(target)) return { sessionId, warning: warnings.cycle };
      visited.add(target);
      let status: Availability;
      try { status = availability(target); }
      catch { status = 'unopenable'; }
      if (status !== 'available') return { sessionId, warning: warnings[status] };
      link = this.get(target);
    }
    return { sessionId: target };
  }
}
