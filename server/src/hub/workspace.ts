import path from 'node:path';
import { normalizeDir, pathKey } from '../paths.js';
import type { Workspaces } from '../workspaces.js';
import type { HubTask } from './contract.js';
import type { Workspace } from './view.js';

/** 宿主固定登记的规范目录及身份；同路径换目录不能复用身份。 */
interface Directory {
  readonly path: string;
  readonly identity: symbol;
}
interface Grant extends Directory { readonly id: string }
export interface RegisteredTree extends Directory {
  readonly taskId: number;
  readonly workspaceId: string;
  readonly workspace: symbol;
}

export interface WorkspaceAuthority {
  /** 当前明确授权，ID 永不改绑。 */
  grants(): readonly Grant[];
  /** 查询当前本机真实目录；链接、别名、失效或无法核实均不给身份。 */
  inspect(path: string): Directory | undefined;
  /** 只返回唯一且独占的任务工作树登记，不按路径推测。 */
  registered(taskId: number): RegisteredTree | undefined;
  /** 双向核验树与全部本机根的物理祖先；未提供此能力时禁止使用工作树。 */
  isolatedFrom?(tree: RegisteredTree, roots: readonly string[]): boolean;
  allowsLocalRoot?(dir: string): boolean;
}

function verified(host: WorkspaceAuthority, dir: Directory): boolean {
  const p = dir.path;
  if (typeof dir.identity !== 'symbol' || !path.isAbsolute(p) || normalizeDir(p) !== p
    || path.parse(p).root === p || (process.platform === 'win32' && !/^[A-Z]:\\/.test(p))) return false;
  const current = host.inspect(p);
  return current?.path === p && current.identity === dir.identity;
}

function unique<T>(entries: readonly T[], key: (entry: T) => string | symbol) {
  const index = new Map<string | symbol, T | undefined>();
  for (const entry of entries) {
    const k = key(entry);
    index.set(k, index.has(k) ? undefined : entry);
  }
  return index;
}

/** Workspaces.list() 只证明本机登记，不代表允许管家使用。每次调用重新求交集。 */
export class HubWorkspaces {
  private readonly unguard?: () => void;
  constructor(private readonly local: Pick<Workspaces, 'list'> & Partial<Pick<Workspaces, 'guardRoots'>>,
    private readonly host?: WorkspaceAuthority) {
    if (host?.allowsLocalRoot) this.unguard = local.guardRoots?.(dir => host.allowsLocalRoot!(dir));
  }

  close() { this.unguard?.(); }

  captureGrants() {
    return new Map(this.available().map(({ grant }) => [grant.id, grant.identity]));
  }

  private available(id?: string) {
    const result: { grant: Grant; name: string }[] = [];
    if (!this.host) return result;
    const local = unique(this.local.list().list, w => pathKey(w.path));
    const grants = this.host.grants();
    const ids = unique(grants, g => g.id);
    const paths = unique(grants, g => pathKey(g.path));
    const identities = unique(grants, g => g.identity);
    for (const grant of grants) {
      if (id !== undefined && id !== grant.id) continue;
      const key = pathKey(grant.path);
      const entry = local.get(key);
      if (!entry || entry.path !== grant.path || typeof grant.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(grant.id)
        || ids.get(grant.id) !== grant || paths.get(key) !== grant || identities.get(grant.identity) !== grant
        || !verified(this.host, grant)) continue;
      result.push({ grant, name: entry.name });
    }
    return result;
  }

  list = (): Workspace[] => this.available().map(({ grant, name }) => ({
    id: grant.id, name, path: grant.path, description: '', aliases: [], disabled: false, lastUsed: '',
  }));

  workspaceGrant = (id: string): symbol | false => {
    if (typeof id !== 'string') return false;
    const matches = this.available(id);
    return matches.length === 1 ? matches[0].grant.identity : false;
  };

  workspaceAllowed = (id: string): boolean => this.workspaceGrant(id) !== false;

  registeredTree(task: Pick<HubTask, 'id' | 'workspaceId'>): RegisteredTree | undefined {
    if (!this.host || !Number.isSafeInteger(task.id) || task.id <= 0 || typeof task.workspaceId !== 'string') return;
    const grant = this.available(task.workspaceId)[0]?.grant;
    if (!grant) return;
    const tree = this.host.registered(task.id);
    if (!tree || tree.taskId !== task.id || tree.workspaceId !== grant.id || tree.workspace !== grant.identity
      || tree.identity === grant.identity || !verified(this.host, tree)) return;
    const root = pathKey(tree.path);
    const roots = this.local.list().list.map(w => w.path);
    if (!roots.includes(grant.path)) return;
    for (const dir of roots) {
      const other = pathKey(dir);
      if (root === other || root.startsWith(other.endsWith(path.sep) ? other : other + path.sep)
        || other.startsWith(root + path.sep)) return;
    }
    if (this.host.isolatedFrom?.(tree, roots) !== true) return;
    return { taskId: task.id, workspaceId: grant.id, workspace: grant.identity, path: tree.path, identity: tree.identity };
  }
}
