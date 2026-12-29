import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeDir, pathKey } from '../paths.js';
import type { RegisteredTree, WorkspaceAuthority } from './workspace.js';

type Grant = ReturnType<WorkspaceAuthority['grants']>[number];
interface Registry {
  readonly grants: readonly Grant[];
  readonly trees: readonly RegisteredTree[];
}

// 只给宿主在明确授权/建树登记时调用。查询回调不得按路径重新签发。
const pins = new WeakMap<Grant | RegisteredTree, string>();
function directoryKey(stat: fs.BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function fingerprint(dir: string, ancestors?: Set<string>): string | undefined {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || normalizeDir(dir) !== dir
    || path.parse(dir).root === dir || (process.platform === 'win32' && !/^[A-Z]:\\/.test(dir))) return;
  try {
    const first = fs.lstatSync(dir, { bigint: true });
    if (!first.isDirectory() || first.isSymbolicLink() || first.ino === 0n) return;
    for (let p = path.dirname(dir); p !== path.dirname(p); p = path.dirname(p)) {
      const parent = fs.lstatSync(p, { bigint: true });
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.ino === 0n) return;
      ancestors?.add(directoryKey(parent));
    }
    if (fs.realpathSync.native(dir) !== dir) return;
    const last = fs.lstatSync(dir, { bigint: true });
    if (!last.isDirectory() || last.isSymbolicLink() || first.dev !== last.dev
      || first.ino !== last.ino || first.birthtimeNs !== last.birthtimeNs) return;
    return directoryKey(last);
  } catch { return; }
}

function pin<T extends Grant | RegisteredTree>(entry: T): T {
  const key = fingerprint(entry.path);
  if (!key) throw Error('无法核实管家目录');
  pins.set(entry, key);
  return Object.freeze(entry);
}

export function pinWorkspace(id: string, dir: string): Grant {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw Error('工作空间编号无效');
  return pin({ id, path: dir, identity: Symbol() });
}

export function pinTaskTree(taskId: number, grant: Grant, dir: string): RegisteredTree {
  if (!Number.isSafeInteger(taskId) || taskId <= 0 || !live(grant)) throw Error('任务工作树登记无效');
  return pin({ taskId, workspaceId: grant.id, workspace: grant.identity, path: dir, identity: Symbol() });
}

function live(entry: Grant | RegisteredTree) {
  const key = pins.get(entry);
  return key !== undefined && fingerprint(entry.path) === key;
}

function overlaps(a: string, b: string) {
  const x = pathKey(a), y = pathKey(b);
  return x === y || x.startsWith(y + path.sep) || y.startsWith(x + path.sep);
}

export interface WorkspaceApproval {
  readonly workspaceId: string;
  readonly taskId: number;
  readonly generation: string;
  readonly workspacePath: string;
  readonly treePath: string;
  readonly digest: string;
}

function credentialDigest(encoded: string) {
  return createHash('sha256').update(encoded).digest('hex');
}

function matchesDirectories(workspace: string, tree: string, workspaceKey: string, treeKey: string) {
  const workspaceParents = new Set<string>(), treeParents = new Set<string>();
  return workspaceKey !== treeKey && !overlaps(workspace, tree)
    && fingerprint(workspace, workspaceParents) === workspaceKey && fingerprint(tree, treeParents) === treeKey
    && !workspaceParents.has(treeKey) && !treeParents.has(workspaceKey);
}

/** 仅在明确授权时编码已有登记；摘要须由独立授权源固定，不能从待恢复数据补录。 */
export function issueWorkspaceCredential(grant: Grant, tree: RegisteredTree, generation: string) {
  const workspaceKey = pins.get(grant), treeKey = pins.get(tree);
  if (!workspaceKey || !treeKey || typeof generation !== 'string' || !generation.trim()
    || tree.workspace !== grant.identity || tree.workspaceId !== grant.id
    || !matchesDirectories(grant.path, tree.path, workspaceKey, treeKey)) return;
  const binding = { workspaceId: grant.id, taskId: tree.taskId, generation, workspacePath: grant.path, treePath: tree.path };
  const encoded = JSON.stringify({ version: 1, ...binding, workspaceKey, treeKey });
  return { encoded, approval: Object.freeze({ ...binding, digest: credentialDigest(encoded) }) };
}

const generations = new WeakMap<Grant, string>();

/** 同批冷启动可传首张任务重开的授权；每张凭据仍须独立核准，不跨代归并。 */
export function reopenWorkspaceCredential(encoded: unknown, current: () => WorkspaceApproval | undefined, shared?: Grant) {
  if (typeof encoded !== 'string' || !encoded) return;
  const approval = current();
  if (!approval || approval.digest !== credentialDigest(encoded)) return;
  let record: unknown;
  try { record = JSON.parse(encoded); } catch { return; }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return;
  const { version, workspaceId, taskId, generation, workspacePath, treePath, workspaceKey, treeKey } = record as Record<string, unknown>;
  if (version !== 1 || typeof workspaceId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(workspaceId)
    || typeof taskId !== 'number' || !Number.isSafeInteger(taskId) || taskId <= 0
    || typeof generation !== 'string' || !generation.trim() || typeof workspacePath !== 'string' || typeof treePath !== 'string'
    || typeof workspaceKey !== 'string' || typeof treeKey !== 'string'
    || workspaceId !== approval.workspaceId || taskId !== approval.taskId || generation !== approval.generation
    || workspacePath !== approval.workspacePath || treePath !== approval.treePath
    || !matchesDirectories(workspacePath, treePath, workspaceKey, treeKey)) return;

  // 原指纹是唯一基准，不能再调用 pinWorkspace / pinTaskTree 采纳检查后的新实体。
  if (shared && (generations.get(shared) !== generation || shared.id !== workspaceId
    || shared.path !== workspacePath || pins.get(shared) !== workspaceKey)) return;
  const grant: Grant = shared ?? Object.freeze({ id: workspaceId, path: workspacePath, identity: Symbol() });
  generations.set(grant, generation);
  const tree: RegisteredTree = Object.freeze({ taskId, workspaceId, workspace: grant.identity, path: treePath, identity: Symbol() });
  pins.set(grant, workspaceKey);
  pins.set(tree, treeKey);
  return { grant, tree };
}

/** 受信宿主一次返回当前完整登记；不接受客户端选择路径，不缓存可用性。 */
export class LocalWorkspaceAuthority implements WorkspaceAuthority {
  // ID 固定目录而非授权代次。撤权后原目录可重新签发，旧树仍需匹配新身份。
  private readonly bindings = new Map<string, { path: string; key: string }>();
  constructor(private readonly current: () => Registry) {}

  private snapshot() {
    const { grants: source, trees } = this.current();
    const seen = new Set<string>(), conflicts = new Set<string>();
    const candidates = source.filter(g => pins.has(g) && 'id' in g);
    const fields = (g: Grant) => [`id:${g.id}`, `path:${pathKey(g.path)}`, `dir:${pins.get(g)}`];
    for (const g of candidates) for (const field of fields(g)) {
      if (seen.has(field)) conflicts.add(field);
      seen.add(field);
    }
    const grants = candidates.filter(g => {
      if (fields(g).some(field => conflicts.has(field))) return false;
      const key = pins.get(g)!;
      const previous = this.bindings.get(g.id);
      if (previous) return previous.key === key && previous.path === g.path;
      if (!live(g)) return false;
      this.bindings.set(g.id, { path: g.path, key });
      return true;
    });
    return { grants, trees };
  }

  grants(): readonly Grant[] {
    return this.snapshot().grants.filter(live);
  }

  private tree({ grants, trees }: Registry, taskId: number) {
    const index = trees.findIndex(t => t.taskId === taskId);
    const tree = trees[index];
    if (!tree || !pins.has(tree) || !('taskId' in tree)) return;
    const grant = grants.find(g => g.id === tree.workspaceId && g.identity === tree.workspace);
    if (!grant || grants.some(g => overlaps(g.path, tree.path) || pins.get(g) === pins.get(tree))) return;
    const roots: RegisteredTree[] = [];
    for (const [i, other] of trees.entries()) {
      if (i === index) continue;
      if (!pins.has(other) || !('taskId' in other) || other.taskId === taskId) return;
      roots.push(other);
    }
    if (live(grant) && this.separate(tree, roots)) return tree;
  }

  registered(taskId: number) {
    return this.tree(this.snapshot(), taskId);
  }

  allowsLocalRoot(dir: string): boolean {
    const { trees } = this.current();
    return !trees.length || (trees.every(tree => pins.has(tree) && 'taskId' in tree) && this.separate(dir, trees));
  }

  isolatedFrom(tree: RegisteredTree, roots: readonly string[]): boolean {
    return this.separate(tree, roots) && this.registered(tree.taskId) === tree;
  }

  private separate(tree: RegisteredTree | string, roots: readonly (RegisteredTree | string)[]): boolean {
    const parents = new Set<string>();
    const dir = typeof tree === 'string' ? tree : tree.path;
    const key = fingerprint(dir, parents);
    if (!key || (typeof tree !== 'string' && key !== pins.get(tree))) return false;
    // 只比较双方端点与对方祖先，共用上级目录的兄弟目录仍可用。
    const ancestors = new Set<string>();
    for (const root of roots) {
      ancestors.clear();
      const p = typeof root === 'string' ? root : root.path;
      if (overlaps(dir, p)) return false;
      const other = fingerprint(p, ancestors);
      if (!other || (typeof root !== 'string' && other !== pins.get(root))
        || other === key || parents.has(other) || ancestors.has(key)) return false;
    }
    return true;
  }

  inspect(dir: string) {
    const snapshot = this.snapshot();
    const grant = snapshot.grants.find(g => g.path === dir);
    if (grant) return live(grant) ? grant : undefined;
    const tree = snapshot.trees.find(t => t.path === dir);
    if (tree && this.tree(snapshot, tree.taskId) === tree) return tree;
    return;
  }
}
