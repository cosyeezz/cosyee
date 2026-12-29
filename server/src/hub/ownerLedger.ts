import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { HubError, type JournalEntry, type Role } from './contract.js';

/** 可信宿主提供的持久身份。不是运行实例的 symbol，也不是任务审批号。 */
export interface OwnerCredential {
  readonly taskId: number;
  readonly revision: number;
  readonly role: Role;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly accountId: string;
  readonly placement: 'local';
  readonly engine: 'claude';
  readonly generationId: string;
  readonly treeId: string;
}

/** 独立核实当前授权和实际会话。未知、撤权、在途、部分创建均返回 undefined。
 * created 必须从管理器原创建记录查得关联号，不能从账本或请求补齐。 */
export type OwnerAttestation = OwnerCredential & (
  | { readonly state: 'unused' }
  | { readonly state: 'created'; readonly reservationId: string }
);
export type OwnerReservation = Readonly<{ reservationId: string; credential: OwnerCredential }>;
export type OwnerLedgerState = 'unused' | 'reserved' | 'created' | 'revoked' | 'denied';

function valid(value: string) {
  return typeof value === 'string' && !!value && value.trim() === value && !value.includes('\0');
}

function snapshot(source: OwnerCredential): OwnerCredential {
  const { taskId, revision, role, sessionId, workspaceId, accountId, placement, engine, generationId, treeId } = source;
  if (!Number.isSafeInteger(taskId) || taskId < 1 || !Number.isSafeInteger(revision) || revision < 1
    || (role !== 'analyst' && role !== 'architect') || placement !== 'local' || engine !== 'claude'
    || ![sessionId, workspaceId, accountId, generationId, treeId].every(valid)) {
    throw new HubError(403, '负责人创建凭据无效');
  }
  return Object.freeze({ taskId, revision, role, sessionId, workspaceId, accountId, placement, engine, generationId, treeId });
}

// 创建后任务可以继续演进；每次仍须另核请求和外部证明均为当前任务版本。
function identity(c: OwnerCredential) {
  return JSON.stringify([c.taskId, c.role, c.sessionId, c.workspaceId, c.accountId, c.placement, c.engine, c.generationId, c.treeId]);
}

/** 独立连接，只记录创建事实；不签发执行权限，不调用引擎。 */
export class OwnerLedger {
  private readonly db: DatabaseSync;
  private readonly tokens = new WeakSet<OwnerReservation>();

  constructor(databasePath: string, private readonly attest: (sessionId: string) => OwnerAttestation | undefined) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new sqlite.DatabaseSync(databasePath);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      this.db.prepare('SELECT session FROM hub_owners JOIN hub_journal USING(task) LIMIT 0').all();
      this.db.exec(`CREATE TABLE IF NOT EXISTS hub_owner_ledger (
        session TEXT PRIMARY KEY NOT NULL REFERENCES hub_owners(session),
        task INTEGER NOT NULL, role TEXT NOT NULL, revision INTEGER NOT NULL,
        binding TEXT NOT NULL, reservation TEXT UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('reserved','created','revoked')),
        CHECK(state='revoked' OR reservation IS NOT NULL), UNIQUE(task,role),
        FOREIGN KEY(task,revision) REFERENCES hub_journal(task,revision)
      )`);
    } catch (error) { this.close(); throw error; }
  }

  close() { this.db.close(); }

  private transaction<T>(readOnly: boolean, run: () => T): T {
    this.db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 保留原错误 */ }
      throw error;
    }
  }

  private current(c: OwnerCredential, revoking = false) {
    const row = this.db.prepare(`SELECT j.entry,j.revision,a.session analyst,b.session architect
      FROM hub_journal j JOIN hub_owners a ON a.task=j.task AND a.role='analyst'
      JOIN hub_owners b ON b.task=j.task AND b.role='architect'
      WHERE j.task=? ORDER BY j.revision DESC LIMIT 1`).get(c.taskId);
    if (!row || row[c.role] !== c.sessionId || row.revision !== c.revision) return false;
    const { task, taskId, revision } = JSON.parse(String(row.entry)) as JournalEntry;
    return taskId === c.taskId && revision === c.revision && task.id === c.taskId && task.revision === c.revision && task.workspaceId === c.workspaceId
      && task.owners.analyst === row.analyst && task.owners.architect === row.architect
      && (revoking || ['analysis', 'intent', 'design', 'review', 'build', 'acceptance', 'delivery'].includes(task.phase));
  }

  // 宿主只同步读取可信快照，不在 SQLite 写锁内调用外部代码。
  private proof(c: OwnerCredential) {
    const actual = this.attest(c.sessionId);
    if (!actual || actual.revision !== c.revision || identity(snapshot(actual)) !== identity(c)) return;
    if (actual.state === 'unused') return { state: 'unused' } as const;
    if (actual.state === 'created' && valid(actual.reservationId)) {
      return { state: 'created', reservationId: actual.reservationId } as const;
    }
  }

  inspect(expected: OwnerCredential): OwnerLedgerState {
    const c = snapshot(expected);
    const proof = this.proof(c);
    return this.transaction<OwnerLedgerState>(true, () => {
      if (!this.current(c)) return 'denied';
      const row = this.db.prepare('SELECT binding,state,reservation FROM hub_owner_ledger WHERE session=?').get(c.sessionId);
      if (!row) return proof?.state === 'unused' ? 'unused' : 'denied';
      if (row.state === 'revoked') return 'revoked';
      if (row.binding !== identity(c)) return 'denied';
      if (row.state === 'reserved') return 'reserved';
      return row.state === 'created' && proof?.state === 'created' && proof.reservationId === row.reservation ? 'created' : 'denied';
    });
  }

  reserve(expected: OwnerCredential): OwnerReservation | undefined {
    const c = snapshot(expected);
    if (this.proof(c)?.state !== 'unused') return;
    const token = Object.freeze({ reservationId: randomUUID(), credential: c });
    const won = this.transaction(false, () => this.current(c) && this.db.prepare(`INSERT INTO hub_owner_ledger
      (session,task,role,revision,binding,reservation,state) VALUES(?,?,?,?,?,?,'reserved') ON CONFLICT DO NOTHING`)
      .run(c.sessionId, c.taskId, c.role, c.revision, identity(c), token.reservationId).changes === 1);
    if (!won) return;
    this.tokens.add(token);
    return token;
  }

  /** 原令牌仅尝试一次。丢失、重开或确认失败均保留占号，不从关联号重建令牌。 */
  confirm(token: OwnerReservation): boolean {
    if (!this.tokens.delete(token)) return false;
    const c = token.credential;
    const proof = this.proof(c);
    if (proof?.state !== 'created' || proof.reservationId !== token.reservationId) return false;
    return this.transaction(false, () => this.current(c) && this.db.prepare(`UPDATE hub_owner_ledger SET state='created'
      WHERE session=? AND binding=? AND revision=? AND reservation=? AND state='reserved'`)
      .run(c.sessionId, identity(c), c.revision, token.reservationId).changes === 1);
  }

  /** 仅可信宿主调用。按当前任务版本和原负责人会话永久撤销，可先于预留。
   * 更换授权代次、账号或任务树不影响撤销；已有行只改状态，保留原创建凭据。 */
  revoke(expected: OwnerCredential): boolean {
    const c = snapshot(expected);
    return this.transaction(false, () => this.current(c, true) && this.db.prepare(`INSERT INTO hub_owner_ledger
      (session,task,role,revision,binding,state) VALUES(?,?,?,?,?,'revoked')
      ON CONFLICT(session) DO UPDATE SET state='revoked'`)
      .run(c.sessionId, c.taskId, c.role, c.revision, identity(c)).changes === 1);
  }
}
