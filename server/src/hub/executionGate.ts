import { HubError, type TaskStore } from './contract.js';
import { allowsHubExecution, type HubChildGrant, type HubExecution, type HubRequest, type HubResource,
  type HubTreeGrant } from './policy.js';
import type { HubWorkspaces, RegisteredTree } from './workspace.js';

type ControlledRequest = Exclude<HubRequest, { kind: 'shell' | 'freeWrite' }>;

/** 宿主原始登记，句柄不可改绑。无执行器、无许可位；异步准备不能更新此记录。 */
export interface HubInvocation extends Readonly<Omit<HubExecution, 'allowed' | 'readOnly'>> {
  readonly request: Readonly<ControlledRequest>;
  /** 子任务及委派必须绑定原范围登记身份；改范围须换身份。 */
  readonly scope?: symbol;
}

export interface ExecutionHost {
  original(key: symbol): HubInvocation | undefined;
  /** 管理器在实际调用栈认证执行者，重新求主、子会话现有权限交集。 */
  current(key: symbol): HubExecution | undefined;
  grant(key: symbol, tree: RegisteredTree): HubTreeGrant | undefined;
  child(key: symbol, childId: string): (HubChildGrant & { scope: symbol }) | undefined;
  /** 按真实目标核实资源，不能回显原请求；目标或执行器变化必须更换资源对象。 */
  resource(tree: RegisteredTree, handle: symbol): HubResource | undefined;
  /** 只绑定已核实的目标，同步完成受控操作或登记，不能排队后沿用本次许可。 */
  perform(key: symbol, tree: RegisteredTree, request: Readonly<ControlledRequest>, child?: HubChildGrant): string | null;
}

function denied(): never { throw new HubError(403, '当前任务无权执行该操作'); }

/** 仅供宿主调用。异步准备、等待和重试之后，用原句柄重新进入 execute。 */
export class HubExecutionGate {
  constructor(private readonly store: Pick<TaskStore, 'get'>,
    private readonly workspaces: Pick<HubWorkspaces, 'registeredTree'>, private readonly host: ExecutionHost) {}

  execute(key: symbol): string | null {
    return this.checked(key, (tree, request, child) => {
      const result = this.host.perform(key, tree, request, child);
      if (result !== null && typeof result !== 'string') throw new HubError(503, '无法核实操作结果');
      return result;
    });
  }

  /** 仅同步核验委派登记，不调用普通执行器，不导出可缓存的授权票据。 */
  assignment(key: symbol, expected: { taskId: number; revision: number; ownerId: string; conversationId: string;
    readOnly: boolean; cwd: string; kind: 'delegate' | 'resume'; resources: ReadonlySet<HubResource> }): void {
    this.checked(key, (tree, request, child) => {
      if (!child || request.kind !== expected.kind || child.childId !== expected.conversationId
        || child.ownerId !== expected.ownerId || child.taskId !== expected.taskId || child.revision !== expected.revision
        || child.readOnly !== expected.readOnly || tree.path !== expected.cwd
        || child.resources.size !== expected.resources.size) denied();
      for (const resource of child.resources) if (!expected.resources.has(resource)) denied();
    });
  }

  private checked<T>(key: symbol, perform: (tree: RegisteredTree, request: Readonly<ControlledRequest>, child?: HubChildGrant) => T): T {
    if (typeof key !== 'symbol') return denied();
    const original = this.host.original(key);
    const run = this.host.current(key);
    if (!original || !run || original.taskId !== run.taskId || original.revision !== run.revision
      || original.ownerId !== run.ownerId || original.tree !== run.tree || original.runner !== run.runner
      || original.sessionId !== run.sessionId) return denied();

    const task = this.store.get(original.taskId);
    if (!task || task.id !== original.taskId || task.revision !== original.revision) return denied();
    const tree = this.workspaces.registeredTree(task);
    if (!tree || tree.taskId !== task.id || tree.workspaceId !== task.workspaceId
      || tree.identity !== original.tree || tree.workspace === tree.identity) return denied();
    const grant = this.host.grant(key, tree);
    if (grant?.kind !== 'isolated') return denied();

    const request = original.request;
    if (!request || !['read', 'write', 'tool', 'delegate', 'resume'].includes(request.kind)) return denied();
    const delegating = request.kind === 'delegate' || request.kind === 'resume';
    const childId = delegating ? request.childId : run.runner === 'child' ? run.sessionId : undefined;
    const child = childId === undefined ? undefined : this.host.child(key, childId);
    if (childId !== undefined && (!child || typeof original.scope !== 'symbol' || child.scope !== original.scope)) return denied();
    if (childId === undefined && original.scope !== undefined) return denied();

    const live = (resource: HubResource) => typeof resource?.handle === 'symbol'
      && this.host.resource(tree, resource.handle) === resource;
    if (delegating) {
      if (!child) return denied();
      for (const resource of child.resources) if (!live(resource)) return denied();
    } else if (!('resource' in request) || !live(request.resource)) return denied();

    if (!allowsHubExecution(task, run, grant, request, child)) return denied();
    return perform(tree, request, child);
  }
}
