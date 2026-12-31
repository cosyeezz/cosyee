import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { HubError, type TaskStore } from './contract.js';
import type { OwnerGate, OwnerGrant } from './owner.js';
import { createOwnerGate, type OwnerAuthority, type OwnerProof } from './ownerGate.js';
import { OwnerLedger, type OwnerAttestation, type OwnerReservation } from './ownerLedger.js';
import type { HubWorkspaces } from './workspace.js';

type Registration = OwnerProof & Readonly<{ generationId: string; treeId: string }>;
/** 独立的原登记和当前执行证明。撤权仍保留原登记；未知不冒充明确撤权。 */
export interface ManagerOwnerSource {
  original(id: string): Registration | undefined;
  current(id: string): (Registration & { isolated: true; config: OwnerGrant['config'] }) | 'revoked' | undefined;
  /** 包括历史完整性、独占写入和恢复已完成，不能只看当前队列。 */
  provesAbsent(id: string, messageId: string): boolean;
}

type Check = (grant: OwnerGrant, confirmedConflict?: () => never) => void;
export interface ManagerGate extends OwnerGate {
  openManager?(check: Check): ReturnType<typeof openManagerOwnerGate>;
  ready?(): boolean;
  letter?(grant: OwnerGrant, messageId: string): string | undefined;
  onRecovery?(resume: () => Promise<void>): void;
  bindRunners?(checks: Omit<import('./runnerBridge.js').RunnerChecks, 'letter'>): void;
}

type Spaces = Pick<HubWorkspaces, 'workspaceAllowed' | 'registeredTree'>;
function denied(): never { throw new HubError(503, '负责人归属未确认'); }

/** 独立于预留表的管理器建稿回执。只在账号和配置持久化之后写，不能凭回执补确认。 */
export function openManagerOwnerGate(file: string, store: Pick<TaskStore, 'bySession'>, spaces: Spaces,
  source: ManagerOwnerSource, check: Check) {
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db: DatabaseSync = new sqlite.DatabaseSync(file);
  function close() { try { ledger.close(); } finally { db.close(); } }
  let ledger: OwnerLedger;
  try {
    db.exec(`PRAGMA busy_timeout = 5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS hub_manager_drafts (
        session TEXT PRIMARY KEY NOT NULL REFERENCES hub_owners(session),
        reservation TEXT UNIQUE NOT NULL, generation TEXT NOT NULL, tree TEXT NOT NULL,
        account TEXT NOT NULL, cwd TEXT NOT NULL
      )`);
    ledger = new OwnerLedger(file, attest);
  } catch (error) { db.close(); throw error; }

  function revoke(id: string) {
    const task = store.bySession(id), original = source.original(id);
    return !!task && !!original && original.sessionId === id && ledger.revoke({ ...original, revision: task.revision });
  }

  function live(id: string, verifyTree = false) {
    const task = store.bySession(id), original = source.original(id);
    if (!task || !original || original.sessionId !== id || task.id !== original.taskId || task.owners[original.role] !== id) return;
    const tree = verifyTree ? spaces.registeredTree(task) : undefined;
    const now = source.current(id);
    if ((tree && (tree.identity !== original.tree || tree.path !== original.cwd)) || now === 'revoked' ||
        !original.authorizedMain || (now && (now.cwd !== original.cwd || now.accountId !== original.accountId ||
          now.tree !== original.tree || now.generation !== original.generation || now.treeId !== original.treeId ||
          now.generationId !== original.generationId || !now.authorizedMain))) {
      revoke(id);
      return;
    }
    if (verifyTree && !tree) return;
    if (original.kind !== 'owner' || !now || now.kind !== 'owner' || now.isolated !== true || now.sessionId !== id || now.taskId !== task.id ||
        now.revision !== task.revision || original.revision !== task.revision || now.role !== original.role ||
        now.workspaceId !== task.workspaceId || original.workspaceId !== task.workspaceId || now.cwd !== original.cwd ||
        now.accountId !== original.accountId || now.placement !== 'local' || now.engine !== 'claude') return;
    return now;
  }

  function attest(id: string): OwnerAttestation | undefined {
    const now = live(id);
    if (!now) return;
    const row = db.prepare('SELECT * FROM hub_manager_drafts WHERE session=?').get(id);
    if (!row) {
      try { check({ ...now, action: 'create' }); } catch { return; }
      return { ...now, state: 'unused' };
    }
    if (row.generation !== now.generationId || row.tree !== now.treeId || row.account !== now.accountId ||
        row.cwd !== now.cwd || typeof row.reservation !== 'string') {
      revoke(id);
      return;
    }
    return { ...now, state: 'created', reservationId: row.reservation };
  }

  // 令牌不进入 grant 或宿主的可序列化数据，只能由这次同步授权返回的对象消费。
  const tokens = new WeakMap<OwnerGrant, OwnerReservation>();
  let pending: OwnerReservation | undefined;
  const authority: OwnerAuthority = {
    original: id => source.original(id),
    current(id) {
      const now = live(id);
      if (!now) return;
      const state = ledger.inspect(now);
      if (state === 'created' || state === 'unused') return { ...now, state };
    },
    reserve(proof) {
      const original = source.original(proof.sessionId);
      if (!original || original.generation !== proof.generation || original.tree !== proof.tree) return false;
      pending = ledger.reserve(original);
      return !!pending;
    },
  };
  let busy = false;
  const gate: OwnerGate = {
    authorize(task, role, purpose = 'existing') {
      if (busy) return;
      busy = true;
      try {
        const id = task.owners[role];
        const current = store.bySession(id), original = source.original(id);
        if (!current || !original || current.id !== task.id || current.owners[role] !== id) return;
        const tree = spaces.registeredTree(current);
        // 未就绪不是撤权，但仍检查宿主是否已明确撤权或换代。
        if (!tree) { live(id); return; }
        if (tree.identity !== original.tree || tree.path !== original.cwd) {
          revoke(id);
          return;
        }
        const inner = createOwnerGate(store, {
          registeredTree: () => tree, workspaceAllowed: key => spaces.workspaceAllowed(key),
        }, authority);
        const grant = inner.authorize(task, role, purpose);
        // 只有内门已核对 created、原预留号、当前任务和执行证明后才允许恢复内存。
        if (grant?.action === 'resume') {
          try { check(grant, () => { revoke(id); return denied(); }); } catch { return; }
        }
        if (grant?.action === 'create') {
          if (!pending || purpose !== 'ensure') return;
          tokens.set(grant, pending);
        }
        return grant;
      } finally { pending = undefined; busy = false; }
    },
    provesAbsent: (id, msg) => source.provesAbsent(id, msg) === true,
  };
  async function create(grant: OwnerGrant, persist: () => Promise<void>) {
    const token = tokens.get(grant);
    if (!token || !tokens.delete(grant)) denied();
    await persist();
    const c = token.credential, now = live(c.sessionId, true);
    if (!now || now.revision !== c.revision || now.treeId !== c.treeId || now.generationId !== c.generationId ||
        now.accountId !== c.accountId || now.tree !== grant.tree || now.generation !== grant.generation ||
        now.cwd !== grant.cwd) denied();
    check({ ...grant, action: 'resume' });
    db.prepare(`INSERT INTO hub_manager_drafts(session,reservation,generation,tree,account,cwd)
      VALUES(?,?,?,?,?,?)`).run(c.sessionId, token.reservationId, c.generationId, c.treeId, c.accountId, grant.cwd);
    if (!ledger.confirm(token)) denied();
  }
  return { gate, create, revoke, close };
}
