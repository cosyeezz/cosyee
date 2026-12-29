import type { HubTask, Role } from './contract.js';
import { canImplement } from './rules.js';

/** 宿主为受控执行器及其精确目标分配的身份，不是工具名、路径或客户端参数。 */
export interface HubResource {
  readonly handle: symbol;
  readonly effect: 'read' | 'write' | 'test';
}

interface Binding {
  taskId: number;
  revision: number;
  ownerId: string;
  tree: symbol;
}

/** 每次从当前授权登记取；资源对象按引用匹配。普通工作空间只能提供读资源。 */
export interface HubTreeGrant extends Binding {
  workspaceId: string;
  kind: 'workspace' | 'isolated';
  resources: ReadonlySet<HubResource>;
}

export interface HubChildGrant extends Binding {
  childId: string;
  readOnly: boolean;
  resources: ReadonlySet<HubResource>;
}

export interface HubExecution extends Binding {
  sessionId: string;
  /** 引擎、工具锁、计划模式等已有检查的交集。 */
  allowed: boolean;
  readOnly: boolean;
  runner: 'owner' | 'child';
}

export type HubRequest =
  | { kind: 'read' | 'write' | 'tool'; resource: HubResource }
  | { kind: 'delegate' | 'resume'; childId: string }
  | { kind: 'shell' | 'freeWrite' };

function id(value: string) { return typeof value === 'string' && value.trim().length > 0; }
function matches(binding: Binding, run: HubExecution) {
  return binding.taskId === run.taskId && binding.revision === run.revision
    && binding.ownerId === run.ownerId && binding.tree === run.tree;
}

/** 仅判断本次操作。run 绑定原请求，task、tree 和子任务登记由宿主在执行点重新取得。 */
export function allowsHubExecution(task: HubTask | undefined, run: HubExecution, tree: HubTreeGrant | undefined,
  request: HubRequest, child?: HubChildGrant): boolean {
  if (!task || !tree || run.allowed !== true || typeof run.readOnly !== 'boolean'
    || !Number.isSafeInteger(task.id) || task.id <= 0 || !Number.isSafeInteger(task.revision) || task.revision <= 0
    || run.taskId !== task.id || run.revision !== task.revision || !matches(tree, run)
    || !id(task.workspaceId) || tree.workspaceId !== task.workspaceId || typeof tree.tree !== 'symbol'
    || (tree.kind !== 'workspace' && tree.kind !== 'isolated')
    || !['analysis', 'intent', 'design', 'review', 'build', 'acceptance', 'delivery'].includes(task.phase)) return false;

  const { analyst, architect } = task.owners;
  if (!id(analyst) || !id(architect) || analyst === architect) return false;
  const role: Role | undefined = run.ownerId === analyst ? 'analyst' : run.ownerId === architect ? 'architect' : undefined;
  if (!role) return false;
  const delegating = request.kind === 'delegate' || request.kind === 'resume';
  if (run.runner === 'owner') {
    if (run.sessionId !== run.ownerId || (!delegating && child !== undefined)) return false;
  } else if (run.runner !== 'child' || delegating) return false;

  if (delegating || run.runner === 'child') {
    if (!child || !matches(child, run) || typeof child.readOnly !== 'boolean' || !id(child.childId)
      || child.childId === analyst || child.childId === architect
      || child.childId !== (delegating ? request.childId : run.sessionId)) return false;
  }

  const writable = !run.readOnly && tree.kind === 'isolated'
    && canImplement(task, { role, sessionId: run.ownerId });
  if (child && !child.readOnly && !writable) return false;
  const { resources } = tree;
  function permitted(resource: HubResource) {
    if (!resource || typeof resource.handle !== 'symbol' || !resources.has(resource)) return false;
    return resource.effect === 'read' || (writable && !child?.readOnly
      && (resource.effect === 'write' || resource.effect === 'test'));
  }

  switch (request.kind) {
    case 'delegate':
    case 'resume':
      if (!child || !child.resources.size) return false;
      for (const resource of child.resources) if (!permitted(resource)) return false;
      return true;
    case 'read':
    case 'write':
    case 'tool':
      return permitted(request.resource) && (request.kind === 'tool' || request.kind === request.resource.effect)
        && (!child || child.resources.has(request.resource));
    default:
      return false;
  }
}
