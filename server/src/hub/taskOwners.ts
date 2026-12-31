import { createRequire } from 'node:module';
import type { HubTask, JournalEntry } from './contract.js';
import type { ManagerOwnerSource } from './managerOwner.js';
import type { OwnerGrant } from './owner.js';
import type { WorkspaceAuthority } from './workspace.js';
import { issueWorkspaceCredential } from './workspaceAuthority.js';

export interface TaskOwnerOptions {
  databasePath: string;
  authority: WorkspaceAuthority;
  accountId: string;
  generation: string;
  config: OwnerGrant['config'];
  /** 宿主独立证明该 UUID 的本机 Claude 主调用、工具、委派和恢复通道均受控。 */
  current(id: string): Readonly<{ isolated: true; accountId: string; generation: string }> | 'revoked' | undefined;
  provesAbsent: ManagerOwnerSource['provesAbsent'];
}

type Registration = NonNullable<ReturnType<ManagerOwnerSource['original']>>;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const valid = (s: string) => typeof s === 'string' && !!s && s.trim() === s && !s.includes('\0');

/** 只在受信 HubStore 和树就绪后调用。登记不表示已建稿，独占预留仍由 ManagerOwnerGate 负责。 */
export function createTaskOwners(options: TaskOwnerOptions) {
  const { authority, accountId, generation } = options;
  const config = structuredClone(options.config);
  if (!valid(accountId) || !valid(generation) || !config || (config.engine !== undefined && config.engine !== 'claude')) {
    throw new TypeError('负责人授权无效');
  }
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new sqlite.DatabaseSync(options.databasePath);
  const prepared = new Map<string, Registration>();
  let closed = false;
  try {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS hub_task_owners (
        task INTEGER PRIMARY KEY, revision INTEGER NOT NULL, workspace TEXT NOT NULL,
        analyst TEXT NOT NULL UNIQUE REFERENCES hub_owners(session),
        architect TEXT NOT NULL UNIQUE REFERENCES hub_owners(session),
        account TEXT NOT NULL, generation TEXT NOT NULL, tree TEXT NOT NULL, cwd TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(task,revision) REFERENCES hub_journal(task,revision)
      )`);
  } catch (error) { db.close(); throw error; }

  function treeFor(taskId: number, workspaceId: string) {
    const tree = authority.registered(taskId);
    const grants = authority.grants().filter(g => g.id === workspaceId);
    const grant = grants[0];
    if (!tree || tree.taskId !== taskId || grants.length !== 1 || tree.workspace !== grant.identity ||
        authority.inspect(tree.path)?.identity !== tree.identity || authority.inspect(grant.path)?.identity !== grant.identity) return;
    const credential = issueWorkspaceCredential(grant, tree, generation);
    if (credential) return { tree, digest: credential.approval.digest };
  }

  function revoke(task: number) {
    db.prepare('UPDATE hub_task_owners SET revoked=1 WHERE task=? AND revoked=0').run(task);
    return 'revoked' as const;
  }

  function check(id: string) {
    const proof = options.current(id);
    if (proof === 'revoked') return proof;
    if (!proof || proof.isolated !== true || !valid(proof.accountId) || !valid(proof.generation)) return;
    return proof.accountId === accountId && proof.generation === generation ? true : 'revoked';
  }

  async function activate(task: HubTask, allowInsert: boolean): Promise<boolean> {
    if (closed) return false;
    try {
      const { id, revision, workspaceId, owners: { analyst, architect } } = task;
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(revision) || revision <= 0 ||
          !valid(workspaceId) || !uuid.test(analyst) || !uuid.test(architect) || analyst.toLowerCase() === architect.toLowerCase()) return false;
      const a = check(analyst), b = check(architect);
      const live = treeFor(id, workspaceId);
      // 不在写锁内调用宿主。首版、最新版本和独立占号表必须同时相符。
      db.exec('BEGIN IMMEDIATE');
      function persist(): ReturnType<typeof treeFor> | false {
        const row = db.prepare(`SELECT j.revision,j.entry,f.entry firstEntry FROM hub_journal j
          JOIN hub_journal f ON f.task=j.task AND f.revision=1
          JOIN hub_owners a ON a.task=j.task AND a.role='analyst' AND a.session=?
          JOIN hub_owners b ON b.task=j.task AND b.role='architect' AND b.session=?
          WHERE j.task=? ORDER BY j.revision DESC LIMIT 1`).get(analyst, architect, id);
        function matches(entry: unknown, version: number) {
          const { task: t, taskId, revision: r } = JSON.parse(String(entry)) as JournalEntry;
          return taskId === id && r === version && t.id === id && t.revision === version && t.workspaceId === workspaceId &&
            t.owners.analyst === analyst && t.owners.architect === architect;
        }
        if (!row || row.revision !== revision || !matches(row.firstEntry, 1) || !matches(row.entry, revision)) return false;
        const old = db.prepare('SELECT * FROM hub_task_owners WHERE task=?').get(id);
        if (old && (old.revoked || old.workspace !== workspaceId || old.analyst !== analyst || old.architect !== architect ||
            Number(old.revision) > revision)) return false;
        const prior = prepared.get(analyst);
        if (a === 'revoked' || b === 'revoked' || (old && (old.generation !== generation || old.account !== accountId ||
            (live && (old.tree !== live.digest || old.cwd !== live.tree.path)))) || (prior && live && prior.tree !== live.tree.identity)) {
          if (old) revoke(id);
          return false;
        }
        if (!a || !b || !live) return false;
        if (!old) {
          if (!allowInsert) return false;
          db.prepare(`INSERT INTO hub_task_owners(task,revision,workspace,analyst,architect,account,generation,tree,cwd)
            VALUES(?,?,?,?,?,?,?,?,?)`).run(id, revision, workspaceId, analyst, architect, accountId, generation, live.digest, live.tree.path);
        } else if (old.revision !== revision) {
          db.prepare('UPDATE hub_task_owners SET revision=? WHERE task=?').run(revision, id);
        }
        return live;
      }
      let confirmed;
      try {
        confirmed = persist();
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      if (!confirmed) return false;
      for (const role of ['analyst', 'architect'] as const) {
        const sessionId = role === 'analyst' ? analyst : architect;
        prepared.set(sessionId, Object.freeze({ kind: 'owner', authorizedMain: true, taskId: id, revision, workspaceId,
          role, sessionId, accountId, placement: 'local', engine: 'claude', cwd: confirmed.tree.path, tree: confirmed.tree.identity,
          treeId: confirmed.digest, generationId: generation, generation: prepared.get(sessionId)?.generation ?? Symbol() }));
      }
      return true;
    } catch { return false; }
  }

  // 任务推进不换主。只读最新版本号，双主仍须与本次激活及独立登记同时一致。
  function lookup(id: string) {
    const record = prepared.get(id);
    if (!record) return;
    const row = db.prepare(`SELECT o.revoked,j.revision,o.analyst,o.architect
      FROM hub_task_owners o JOIN hub_owners a ON a.task=o.task AND a.role='analyst' AND a.session=o.analyst
      JOIN hub_owners b ON b.task=o.task AND b.role='architect' AND b.session=o.architect
      JOIN hub_journal j ON j.task=o.task AND j.revision>=o.revision
      WHERE o.task=? AND o.workspace=? AND o.account=? AND o.generation=? AND o.tree=? AND o.cwd=?
      ORDER BY j.revision DESC LIMIT 1`).get(record.taskId, record.workspaceId, accountId, generation, record.treeId, record.cwd);
    if (!row || row[record.role] !== id || typeof row.revision !== 'number' || row.revision < record.revision ||
        prepared.get(String(row.analyst))?.taskId !== record.taskId || prepared.get(String(row.architect))?.taskId !== record.taskId) return;
    return { original: { ...record, revision: row.revision }, revoked: !!row.revoked };
  }

  const gate: ManagerOwnerSource = {
    original(id) { try { return lookup(id)?.original; } catch { return; } },
    current(id) {
      const original = prepared.get(id);
      if (!original) return;
      try {
        const proof = check(id);
        if (proof === 'revoked') return revoke(original.taskId);
        // 同一进程使用已核过指纹的树身份；registered 实时核实独占登记和授权。
        const live = authority.registered(original.taskId);
        if (live && (live.identity !== original.tree || live.path !== original.cwd || live.taskId !== original.taskId ||
            live.workspaceId !== original.workspaceId)) return revoke(original.taskId);
        const row = lookup(id);
        if (row?.revoked) return 'revoked';
        if (!live || !proof || !row) return;
        return { ...row.original, isolated: true, config: structuredClone(config) };
      } catch { return; }
    },
    provesAbsent(id, message) {
      try {
        const proof = gate.current(id);
        return !!proof && proof !== 'revoked' && options.provesAbsent(id, message) === true;
      } catch { return false; }
    },
  };
  return {
    gate,
    prepareTask: (task: HubTask) => activate(task, true),
    restoreTask: (task: HubTask) => activate(task, false),
    close() { if (!closed) { closed = true; prepared.clear(); db.close(); } },
  };
}
