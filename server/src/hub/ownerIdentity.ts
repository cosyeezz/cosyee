import type { Role, TaskStore } from './contract.js';
import type { RoleContextBinding } from './roleContext.js';
import type { HubWorkspaces } from './workspace.js';

/** 仅管理器提供。原请求留存不可变快照；当前证明须从实际调用实例重新取得。
 * generation 是不可复用的运行代次，普通会话也须明确证明，不包括管家子代理。 */
export type SessionProof = Readonly<{ sessionId: string; generation: symbol } & (
  | { kind: 'ordinary' }
  | ({ kind: 'owner'; role: Role } & RoleContextBinding)
)>;

export type OwnerIdentity =
  | { kind: 'ordinary' }
  | { kind: 'denied' }
  | { kind: 'owner'; role: Role; binding: Readonly<RoleContextBinding> };

const denied = Object.freeze({ kind: 'denied' } as const);
function valid(id: string) { return typeof id === 'string' && !!id && id.trim() === id; }

/** 只做身份分类，不签发工具、写入或委派许可。库未就绪传 undefined，不得以空库代替。 */
export function classifyOwnerSession(
  store: Pick<TaskStore, 'bySession'> | undefined,
  workspaces: Pick<HubWorkspaces, 'workspaceAllowed'> | undefined,
  original: SessionProof | undefined,
  current: SessionProof | undefined,
): OwnerIdentity {
  try {
    if (!store || !original || !current || !valid(original.sessionId) || original.sessionId !== current.sessionId
      || typeof original.generation !== 'symbol' || original.generation !== current.generation) return denied;
    const { sessionId } = original;
    const task = store.bySession(sessionId);
    if (task === undefined && original.kind === 'ordinary' && current.kind === 'ordinary') return { kind: 'ordinary' };
    if (!task || original.kind !== 'owner' || current.kind !== 'owner'
      || original.authorizedMain !== true || current.authorizedMain !== true) return denied;

    const { taskId, revision, workspaceId, role } = original;
    if (!Number.isSafeInteger(taskId) || taskId <= 0 || taskId !== current.taskId || taskId !== task.id
      || !Number.isSafeInteger(revision) || revision <= 0 || revision !== current.revision || revision !== task.revision
      || !valid(workspaceId) || workspaceId !== current.workspaceId || workspaceId !== task.workspaceId
      || !['analysis', 'intent', 'design', 'review', 'build', 'acceptance', 'delivery'].includes(task.phase)) return denied;
    const { analyst, architect } = task.owners;
    if (!valid(analyst) || !valid(architect) || analyst === architect || (role !== 'analyst' && role !== 'architect')
      || role !== current.role || task.owners[role] !== sessionId || workspaces?.workspaceAllowed(workspaceId) !== true) return denied;
    return { kind: 'owner', role, binding: Object.freeze({ sessionId, taskId, revision, workspaceId, authorizedMain: true }) };
  } catch { return denied; }
}
