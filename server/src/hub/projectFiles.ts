import { lstatSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, parse, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HubError, type HubTask } from './contract.js';
import type { FileAuthority } from './fileTools.js';
import { canImplement } from './rules.js';
import type { RegisteredTree } from './workspace.js';

interface Options {
  tree(id: number): RegisteredTree | undefined;
  task(id: number): HubTask | undefined;
  current(id: string): boolean;
  paths(id: number): readonly string[];
  root: string;
}

function deny(): never { throw new HubError(403, '工作树文件授权已失效'); }
function pin(path: string, directory: boolean) {
  const s = lstatSync(path, { bigint: true });
  if (!s.ino || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n)
    || realpathSync.native(path) !== path) deny();
  return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
}
function same(a: RegisteredTree, b?: RegisteredTree) {
  return b && a.taskId === b.taskId && a.workspaceId === b.workspaceId && a.path === b.path
    && a.identity === b.identity && a.workspace === b.workspace;
}

export function createProjectFiles(options: Options) {
  const { root } = options;
  if (!isAbsolute(root) || parse(root).root === root) deny();
  const rootId = pin(root, true);
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  let closed = false;
  const leases = new Map<number, { tree: RegisteredTree; treeId: string; lock: string; lockId: string; db: DatabaseSync }>();

  function inside(tree: RegisteredTree) {
    const child = relative(root, tree.path);
    return !closed && Number.isSafeInteger(tree.taskId) && tree.taskId > 0 && tree.identity !== tree.workspace
      && child !== '' && !isAbsolute(child) && child.split(sep)[0] !== '..'
      && pin(root, true) === rootId;
  }

  function registered(tree: RegisteredTree) {
    return !closed && same(tree, options.tree(tree.taskId)) && inside(tree);
  }

  function exclusive(tree: RegisteredTree): boolean {
    try {
      const lease = leases.get(tree.taskId);
      return !!lease && !!same(tree, lease.tree) && !!registered(tree) && pin(tree.path, true) === lease.treeId
        && pin(lease.lock, false) === lease.lockId && leases.get(tree.taskId) === lease;
    } catch { return false; }
  }

  // Each connection owns exactly one transaction. Closing rolls it back; process exit releases OS locks.
  function acquire(input: RegisteredTree) {
    const tree = { ...input }, id = tree.taskId;
    let db: DatabaseSync | undefined;
    try {
      if (!registered(tree) || leases.has(id)) deny();
      const treeId = pin(tree.path, true);
      const lock = join(root, `task-${id}.files.sqlite`);
      const previous = lstatSync(lock, { throwIfNoEntry: false }) && pin(lock, false);
      db = new DatabaseSync(lock);
      db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      const lockId = pin(lock, false);
      if (previous && previous !== lockId) deny();
      const lease = { tree, treeId, lock, lockId, db };
      leases.set(id, lease);
      return () => {
        if (leases.get(id) !== lease) return;
        leases.delete(id);
        lease.db.close();
      };
    } catch (error) {
      db?.close();
      if (error instanceof HubError) throw error;
      throw new HubError(409, '无法独占任务工作树');
    }
  }

  const authority = { acquire, exclusive,
    scope(task: HubTask, session: string) {
      if (closed || !session) return [];
      const live = options.task(task.id);
      if (!live || live.id !== task.id || live.workspaceId !== task.workspaceId || live.revision !== task.revision
        || !Number.isSafeInteger(live.revision) || live.revision <= 0 || live.phase !== task.phase
        || !['analysis', 'intent', 'design', 'review', 'build', 'acceptance', 'delivery'].includes(live.phase)) return [];
      const { analyst, architect } = live.owners;
      if (!analyst || !architect || analyst === architect || analyst !== task.owners.analyst || architect !== task.owners.architect
        || (session !== analyst && session !== architect) || options.current(session) !== true) return [];
      const tree = options.tree(task.id);
      if (!tree || tree.taskId !== live.id || tree.workspaceId !== live.workspaceId) return [];
      try { if (!inside(tree)) return []; } catch { return []; }
      const writable = session === architect && canImplement(live, { role: 'architect', sessionId: session });
      const paths = new Set(options.paths(live.id));
      return closed ? [] : Array.from(paths, path => ({ path, writable }));
    },
  } satisfies FileAuthority;
  // In-flight callers retain the lock until their finally block, but can no longer pass exclusive().
  return { authority, close() { closed = true; } };
}
