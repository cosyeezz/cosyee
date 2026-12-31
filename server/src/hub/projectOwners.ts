import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import type { JournalEntry } from './contract.js';
import { HubStore } from './store.js';
import type { TaskOwnerOptions } from './taskOwners.js';
import type { RegisteredTree } from './workspace.js';

interface Options {
  databasePath: string;
  workspaceId: string;
  accountId: string;
  generation: string;
  tree(id: number): RegisteredTree | undefined;
  live(): boolean;
}

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const active = new Set(['analysis', 'intent', 'design', 'review', 'build', 'acceptance', 'delivery']);

export function createProjectOwners(options: Options): Pick<TaskOwnerOptions, 'current' | 'provesAbsent'> & { close(): void } {
  const { databasePath, workspaceId, accountId, generation } = options;
  if (!isAbsolute(databasePath) || ![workspaceId, accountId, generation].every(s =>
    typeof s === 'string' && s && s.trim() === s && !s.includes('\0'))) throw new TypeError('项目负责人授权无效');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const store = new HubStore(databasePath);
  let registry: import('node:sqlite').DatabaseSync;
  try { registry = new DatabaseSync(databasePath, { readOnly: true }); }
  catch (error) { store.close(); throw error; }
  let closed = false;

  return {
    current(id) {
      try {
        if (closed || typeof id !== 'string' || !uuid.test(id) || options.live() !== true) return;
        const task = store.bySession(id);
        if (!task || task.workspaceId !== workspaceId || !active.has(task.phase)) return;
        const { analyst, architect } = task.owners;
        if (!uuid.test(analyst) || !uuid.test(architect) || analyst.toLowerCase() === architect.toLowerCase()
          || (id !== analyst && id !== architect)) return;
        const taskId = task.id;
        const tree = options.tree(taskId);
        if (!tree || tree.taskId !== task.id || tree.workspaceId !== workspaceId || !isAbsolute(tree.path)
          || typeof tree.identity !== 'symbol' || typeof tree.workspace !== 'symbol' || tree.identity === tree.workspace
          || options.live() !== true || closed) return;

        // 宿主回调后在同一快照核对首版、最新日志及两个角色的精确占号。首次 prepare 尚未写入授权表。
        const row = registry.prepare(`SELECT f.entry initial,j.entry latest,j.revision,a.session analyst,b.session architect
          FROM hub_journal f JOIN hub_journal j ON j.task=f.task
          JOIN hub_owners a ON a.task=f.task AND a.role='analyst'
          JOIN hub_owners b ON b.task=f.task AND b.role='architect'
          WHERE f.task=? AND f.revision=1 ORDER BY j.revision DESC LIMIT 1`).get(task.id);
        if (!row || row.revision !== task.revision || row.analyst !== analyst || row.architect !== architect) return;
        function matches(entry: JournalEntry, revision: number) {
          const t = entry.task;
          return entry.taskId === taskId && entry.revision === revision && t.id === entry.taskId && t.revision === revision
            && t.workspaceId === workspaceId && t.owners.analyst === analyst && t.owners.architect === architect;
        }
        const initial: JournalEntry = JSON.parse(String(row.initial)), latest: JournalEntry = JSON.parse(String(row.latest));
        const creation = initial.event as { type: string; workspaceId: string; text: string };
        if (!matches(initial, 1) || !matches(latest, task.revision) || initial.operation.actor.role !== 'user'
          || creation.type !== 'create' || creation.workspaceId !== workspaceId || creation.text !== initial.task.original
          || initial.task.original !== latest.task.original || !active.has(latest.task.phase)) return;
        // taskOwners 负责首次登记和重开时的物理树摘要复核；此处不能用当前账号覆盖已有绑定。
        if (registry.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_task_owners'").get()) {
          const old = registry.prepare('SELECT * FROM hub_task_owners WHERE task=?').get(task.id);
          if (old && (old.revoked !== 0 || old.workspace !== workspaceId || old.account !== accountId
            || old.generation !== generation || old.analyst !== analyst || old.architect !== architect
            || old.cwd !== tree.path || Number(old.revision) > task.revision)) return 'revoked';
        }
        return { isolated: true, accountId, generation };
      } catch { return; }
    },
    // 任务日志无法证明引擎历史完整且无在途请求。
    provesAbsent: () => false,
    close() {
      if (closed) return;
      closed = true;
      try { registry.close(); } finally { store.close(); }
    },
  };
}
