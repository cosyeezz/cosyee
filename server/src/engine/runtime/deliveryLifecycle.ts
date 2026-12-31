import type { StatementSync } from 'node:sqlite';
import type { EngineQueueItem } from '@cosyee/shared';

type Sql = (query: string) => StatementSync;
type State = 'pending' | 'delivered' | 'completed' | 'cancelled';

// entries.delegate 用系统来源和服务端生成的 resultId 投递；不看正文或客户端 meta。
const resultId = /^res_[0-9a-f]{32}$/;
function result(source: unknown, id: string) {
  return source === 'system' && resultId.test(id);
}

const active = `state='pending' AND attempt IS NOT NULL`;
const epoch = `(SELECT token FROM binding_epochs WHERE s=delivery_lifecycle.s)`;

/** 入队沿用 inputs；预留后只保留模型证据所需的身份，不依赖确认后会清空的原件。 */
export class DeliveryLifecycle {
  private readonly sql: Sql;
  private readonly transaction: <T>(work: () => T) => T;

  constructor(sql: Sql, transaction: <T>(work: () => T) => T, matches: (s: string, attempt: string) => boolean) {
    this.sql = sql;
    this.transaction = transaction;
    sql(`CREATE TABLE IF NOT EXISTS delivery_lifecycle(
      s TEXT NOT NULL, id TEXT NOT NULL, attempt TEXT, binding TEXT, result INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','delivered','completed','cancelled')),
      PRIMARY KEY(s,id)
    ) WITHOUT ROWID`).run();
    sql(`CREATE INDEX IF NOT EXISTS delivery_unobserved ON delivery_lifecycle(s,attempt) WHERE ${active}`).run();
    // 改绑当次摘掉未决索引，避免旧尝试永久占用启动扫描；读写仍按代次核验。
    sql(`CREATE TRIGGER IF NOT EXISTS delivery_binding_change AFTER UPDATE OF token ON binding_epochs
      WHEN NEW.token IS NOT OLD.token BEGIN
        UPDATE delivery_lifecycle SET attempt=NULL,binding=NULL WHERE s=NEW.s AND ${active};
      END`).run();
    // 旧版本也可能在建表后写入预留。只扫预留部分索引，缺行才取来源，不覆盖已隔离或完成的记录。
    const missing = sql(`SELECT r.s,r.id,r.attempt,CASE WHEN json_valid(coalesce(o.payload,i.item))
        THEN json_extract(coalesce(o.payload,i.item),'$.source') END AS source
      FROM delivery_receipts r INDEXED BY delivery_reserved
      LEFT JOIN inputs i ON i.s=r.s AND i.id=r.id
      LEFT JOIN delivery_origins o ON o.s=r.s AND o.attempt=r.attempt AND o.head=r.id
      WHERE r.state='reserved' AND NOT EXISTS (
        SELECT 1 FROM delivery_lifecycle l WHERE l.s=r.s AND l.id=r.id)`).all();
    for (const row of missing) {
      const s = String(row.s), id = String(row.id), attempt = String(row.attempt);
      this.insert(s, id, matches(s, attempt) ? attempt : null, result(row.source, id));
    }
  }

  private insert(s: string, id: string, attempt: string | null, isResult: boolean) {
    return this.sql(`INSERT INTO delivery_lifecycle(s,id,attempt,binding,result,state)
      VALUES(?,?,?,(SELECT token FROM binding_epochs WHERE s=?),?,'pending') ON CONFLICT(s,id) DO NOTHING`)
      .run(s, id, attempt, s, Number(isResult)).changes;
  }

  reserve(s: string, attempt: string, item: EngineQueueItem) {
    return this.insert(s, item.messageId, attempt, result(item.source, item.messageId));
  }

  // 明确未受理才撤掉尝试，原 inputs 仍是 pending；不能抹去已经出现的输出或 EOF。
  release(s: string, id: string) {
    return this.sql("DELETE FROM delivery_lifecycle WHERE s=? AND id=? AND state='pending'").run(s, id).changes;
  }

  cancel(s: string, id: string) {
    // 仅传输未明的人工处置；已有模型输出时不能再按投递失败换号重发。
    return this.sql(`UPDATE delivery_lifecycle SET state='cancelled',attempt=NULL,binding=NULL
      WHERE s=? AND id=? AND state='pending'`).run(s, id).changes;
  }

  isolate(s: string): void {
    this.sql(`UPDATE delivery_lifecycle SET attempt=NULL,binding=NULL WHERE s=? AND ${active}`).run(s);
  }

  observe(s: string, ids: readonly string[]): void {
    if (!ids.length) return;
    // 单语句批量提交；走消息主键，不因历史长度或批次大小扩张预编译缓存。
    this.sql(`UPDATE delivery_lifecycle SET state=CASE WHEN result THEN 'delivered' ELSE 'completed' END,
        attempt=NULL,binding=NULL WHERE s=? AND id IN (SELECT value FROM json_each(?))
        AND ${active} AND binding IS ${epoch}`).run(s, JSON.stringify(ids));
  }

  /** 只供上层核实结果所有权和读取权限后的 EOF 使用，不要求传输或输出先到。 */
  complete(s: string, id: string, onDequeued?: () => void): void {
    if (!resultId.test(id)) return;
    const dequeued = this.transaction(() => {
      if (this.sql(`UPDATE delivery_lifecycle SET state='completed',attempt=NULL,binding=NULL
        WHERE s=? AND id=? AND result=1 AND state IN ('pending','delivered')`).run(s, id).changes) return;
      // 可从未读清单先读完仍排队的通知。保留原号墓碑，不能再投递。
      const source = this.sql(`SELECT json_extract(item,'$.source') AS source FROM inputs
        WHERE s=? AND id=? AND item IS NOT NULL AND json_valid(item)
        AND NOT EXISTS (SELECT 1 FROM delivery_receipts WHERE s=inputs.s AND id=inputs.id)`).get(s, id)?.source;
      if (result(source, id)) {
        this.sql('UPDATE inputs SET item=NULL WHERE s=? AND id=?').run(s, id);
      } else {
        // 授权 EOF 抢在通知之前：沿用 seen 的空行墓碑。只在会话仍存在且原号未占用时写入。
        if (!this.sql(`INSERT INTO inputs(s,id,item) SELECT id,?,NULL FROM sessions WHERE id=?
          AND NOT EXISTS (SELECT 1 FROM delivery_receipts WHERE s=? AND id=?)
          ON CONFLICT(s,id) DO NOTHING`).run(id, s, s, id).changes) return;
      }
      this.sql(`INSERT INTO delivery_lifecycle(s,id,result,state) VALUES(?,?,1,'completed')`).run(s, id);
      return source === 'system';
    });
    if (dequeued) onDequeued?.();
  }

  state(s: string, id: string): State | undefined {
    return this.sql(`SELECT state FROM delivery_lifecycle WHERE s=? AND id=?
      UNION ALL SELECT CASE WHEN state IN ('withdrawn','discarded','resent') THEN 'cancelled' ELSE 'pending' END
        FROM delivery_receipts WHERE s=? AND id=?
      UNION ALL SELECT 'pending' FROM inputs WHERE s=? AND id=? AND item IS NOT NULL LIMIT 1`)
      .get(s, id, s, id, s, id)?.state as State | undefined;
  }

  unobserved(): Array<{ sessionId: string; attempt: string; ids: string[] }> {
    const rows = this.sql(`SELECT l.s,l.attempt,l.id FROM delivery_lifecycle l INDEXED BY delivery_unobserved
      CROSS JOIN delivery_receipts r ON r.s=l.s AND r.id=l.id AND r.attempt=l.attempt
      WHERE l.state='pending' AND l.attempt IS NOT NULL AND r.state='confirmed'
        AND l.binding IS (SELECT token FROM binding_epochs WHERE s=l.s)
      ORDER BY l.s,l.attempt,r.position`).all();
    const groups: Array<{ sessionId: string; attempt: string; ids: string[] }> = [];
    for (const row of rows) {
      const sessionId = String(row.s), attempt = String(row.attempt);
      let group = groups.at(-1);
      if (!group || group.sessionId !== sessionId || group.attempt !== attempt) {
        group = { sessionId, attempt, ids: [] };
        groups.push(group);
      }
      group.ids.push(String(row.id));
    }
    return groups;
  }

  remove(s: string): void {
    this.sql('DELETE FROM delivery_lifecycle WHERE s=?').run(s);
  }
}
