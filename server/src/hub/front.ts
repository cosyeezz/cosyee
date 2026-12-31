import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { HubError, type Operation } from './contract.js';

export interface FrontRequest { id: string; text: string; at: number }
export interface FrontReply { id: string; kind: 'answer' | 'clarify'; text: string; intent?: 'new' | 'supplement' }
export type FrontResult = FrontReply | 'accepted' | 'unknown' | 'absent';
/** 本次 CAS 的效果，不推测并发写入后的最新状态。 */
export type FrontEffect = 'unchanged' | 'updated' | 'retry' | 'blocked';
export interface FrontPort {
  /** 按原号幂等受理。absent 必须证明未受理且没有在途请求。 */
  answer(request: Readonly<FrontRequest>): Promise<FrontResult>;
  inspect(request: Readonly<FrontRequest>): Promise<FrontResult>;
}
export interface FrontRecord extends FrontRequest {
  seq: number;
  state: 'pending' | 'unknown' | 'accepted' | FrontReply['kind'];
  reply?: string;
}

function valid(text: string): boolean {
  return typeof text === 'string' && !!text.trim();
}
function conflict(): never { throw new HubError(409, '操作号已用于其他请求'); }

/** 宿主先打开同一路径的 HubStore。只登记前台来信，不创建任务或会话。 */
export class FrontInbox {
  private readonly db: DatabaseSync;

  constructor(databasePath: string, private readonly port: FrontPort, private readonly notify: () => void) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new sqlite.DatabaseSync(databasePath);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS hub_front (
          seq INTEGER PRIMARY KEY, operation TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
          original TEXT NOT NULL, at INTEGER NOT NULL, version INTEGER NOT NULL UNIQUE,
          state TEXT NOT NULL CHECK(state IN ('pending','unknown','accepted','answer','clarify')),
          reply TEXT, sends INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS hub_front_open ON hub_front(seq) WHERE reply IS NULL;
        CREATE TRIGGER IF NOT EXISTS hub_front_guard BEFORE INSERT ON hub_journal
        WHEN EXISTS(SELECT 1 FROM hub_front WHERE operation=NEW.operation)
        BEGIN SELECT RAISE(ABORT, 'hub operation conflict'); END;`);
      // 旧记录无法区分首次待发与退回待发，保守地只留一次发送；新收件显式从零开始。
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('hub_front') WHERE name='sends'").get()) {
        this.db.exec('ALTER TABLE hub_front ADD COLUMN sends INTEGER NOT NULL DEFAULT 1');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private changed(): void {
    try { Promise.resolve(this.notify()).catch(() => {}); } catch { /* 已落库，通知不是受理凭据。 */ }
  }

  readonly routeAuto = (op: Operation, text: string): void => {
    if (op.actor.role !== 'user' || op.handledLetterId !== undefined) throw new HubError(403, '仅接受用户来信');
    if (typeof op.id === 'string' && op.id.startsWith('hub:merge:')) throw new HubError(403, '合并操作号仅供宿主账本使用');
    if (!valid(op.id) || !valid(op.fingerprint) || !valid(text) || !Number.isSafeInteger(op.at)) {
      throw new HubError(400, '前台来信无效');
    }
    this.db.exec('BEGIN IMMEDIATE');
    let inserted = false;
    try {
      if (this.db.prepare('SELECT 1 FROM hub_journal WHERE operation=?').get(op.id)) conflict();
      const prior = this.db.prepare('SELECT fingerprint,original FROM hub_front WHERE operation=?').get(op.id);
      // JSON 保留原文中的 NUL 和未配对代理项；重试不能覆盖首次时间。
      const original = JSON.stringify(text);
      if (prior) {
        if (prior.fingerprint !== op.fingerprint || prior.original !== original) conflict();
      } else {
        this.db.prepare(`INSERT INTO hub_front(operation,fingerprint,original,at,state,sends,version)
          VALUES(?,?,?,?,'pending',0,(SELECT coalesce(max(version),0)+1 FROM hub_front))`)
          .run(op.id, op.fingerprint, original, op.at);
        inserted = true;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 保留收件错误。 */ }
      throw error;
    }
    if (inserted) this.changed();
  };

  /** 一次读出展示数据和前台增量版本。宿主合成全局版本，不公开内部操作号。 */
  snapshot(): { revision: number; records: FrontRecord[] } {
    let revision = 0;
    const records: FrontRecord[] = [];
    for (const row of this.db.prepare('SELECT seq,operation,original,at,state,reply,version FROM hub_front ORDER BY seq').iterate()) {
      revision = Math.max(revision, Number(row.version));
      records.push({ seq: Number(row.seq), id: String(row.operation), text: JSON.parse(String(row.original)),
        at: Number(row.at), state: row.state as FrontRecord['state'],
        ...(row.reply === null ? {} : { reply: JSON.parse(String(row.reply)) }) });
    }
    return { revision, records };
  }

  /** 宿主按页恢复，下一页传末条 seq；一轮内不要反复领取未受理的原信。 */
  unsettled(after = 0): { seq: number; id: string }[] {
    return this.db.prepare('SELECT seq,operation FROM hub_front WHERE reply IS NULL AND seq>? ORDER BY seq LIMIT 64')
      .all(after).map(row => ({ seq: Number(row.seq), id: String(row.operation) }));
  }

  private update(id: string, version: number, state: FrontRecord['state'], reply?: string): number | undefined {
    const claim = state === 'unknown' ? 1 : 0;
    const updated = this.db.prepare(`UPDATE hub_front SET state=?,reply=?,sends=sends+?,version=(SELECT max(version)+1 FROM hub_front)
      WHERE operation=? AND version=? AND reply IS NULL AND sends+?<=2 RETURNING version`)
      .get(state, reply === undefined ? null : JSON.stringify(reply), claim, id, version, claim);
    return updated && Number(updated.version);
  }

  /** 每次至多一次端口调用。异常向宿主传播；发送前已记 unknown，恢复只能查原请求。 */
  reconcile(id: string): Promise<FrontEffect> { return this.advance(id, true); }

  /** 只查未结 unknown / accepted；pending 即使还有发送预算也不触碰端口。 */
  inspect(id: string): Promise<FrontEffect> { return this.advance(id, false); }

  private async advance(id: string, allowSend: boolean): Promise<FrontEffect> {
    const row = this.db.prepare('SELECT original,at,state,version,sends FROM hub_front WHERE operation=? AND reply IS NULL').get(id);
    if (!row || (row.state === 'pending' && !allowSend)) return 'unchanged';
    if (row.state === 'pending' && Number(row.sends) >= 2) return 'blocked';
    const request = Object.freeze({ id, text: JSON.parse(String(row.original)) as string, at: Number(row.at) });
    let version = Number(row.version);
    const send = row.state === 'pending';
    if (send) {
      const claimed = this.update(id, version, 'unknown');
      if (claimed === undefined) return 'unchanged';
      version = claimed;
    }
    const result = send ? await this.port.answer(request) : await this.port.inspect(request);
    if (result === 'unknown' || (result === 'accepted' && row.state === 'accepted')) return 'unchanged';
    let changed: number | undefined;
    if (result === 'absent') {
      if (row.state === 'accepted') throw new HubError(503, '前台受理记录不一致');
      changed = this.update(id, version, 'pending');
    } else if (result === 'accepted') {
      changed = this.update(id, version, 'accepted');
    } else {
      if (!result || result.id !== id || !['answer', 'clarify'].includes(result.kind) || !valid(result.text)) {
        throw new HubError(503, '无法核实前台答复');
      }
      changed = this.update(id, version, result.kind, result.text);
    }
    if (changed === undefined) return 'unchanged';
    this.changed();
    if (result !== 'absent') return 'updated';
    return Number(row.sends) + Number(send) < 2 ? 'retry' : 'blocked';
  }

  close(): void { this.db.close(); }
}
