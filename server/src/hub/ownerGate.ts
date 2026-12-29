import { isAbsolute } from 'node:path';
import type { TaskStore } from './contract.js';
import type { OwnerGate, OwnerGrant } from './owner.js';
import { classifyOwnerSession, type SessionProof } from './ownerIdentity.js';
import type { HubWorkspaces } from './workspace.js';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

/** 宿主从原授权登记和当前执行通道分别取得；不能由调用参数补齐。 */
export type OwnerProof = Extract<SessionProof, { kind: 'owner' }> & Readonly<{
  tree: symbol;
  cwd: string;
  accountId: string;
  placement: 'local';
  engine: 'claude';
}>;

export interface OwnerAuthority {
  original(sessionId: string): OwnerProof | undefined;
  /** 同步复核已选账号、授权代次、主会话/原生工具/委派/恢复执行隔离。
   * created 仅指已从独占预留核实建成的原会话；部分创建、在途及未知均不返回。 */
  current(sessionId: string): (OwnerProof & {
    isolated: true;
    state: 'unused' | 'created';
    config: OwnerGrant['config'];
  }) | undefined;
  /** 对原登记做独占条件预留，核对代次及 UUID 未使用；失败不能覆盖已有预留。 */
  reserve(original: OwnerProof): boolean;
}

export function createOwnerGate(store: Pick<TaskStore, 'bySession'>,
  workspaces: Pick<HubWorkspaces, 'workspaceAllowed' | 'registeredTree'>, host: OwnerAuthority): OwnerGate {
  // 授权全程同步，宿主回调重入不得取得第二张许可。
  let authorizing = false;
  return {
    authorize(task, role, purpose = 'existing') {
      if (authorizing || (purpose !== 'existing' && purpose !== 'ensure')) return;
      authorizing = true;
      try {
        if (role !== 'analyst' && role !== 'architect') return;
        if (!uuid.test(task.owners.analyst) || !uuid.test(task.owners.architect)
          || task.owners.analyst.toLowerCase() === task.owners.architect.toLowerCase()) return;
        const sessionId = task.owners[role];
        const live = store.bySession(sessionId);
        if (!live || live.id !== task.id || live.revision !== task.revision || live.workspaceId !== task.workspaceId
          || live.owners.analyst !== task.owners.analyst || live.owners.architect !== task.owners.architect) return;
        const tree = workspaces.registeredTree(live);
        if (!tree || tree.taskId !== live.id || tree.workspaceId !== live.workspaceId
          || typeof tree.identity !== 'symbol' || tree.identity === tree.workspace || !isAbsolute(tree.path)) return;
        const original = host.original(sessionId);
        const current = host.current(sessionId);
        if (!original || !current || original.sessionId !== sessionId || original.revision !== live.revision
          || original.taskId !== live.id || original.workspaceId !== live.workspaceId || original.role !== role
          || original.tree !== tree.identity || current.tree !== tree.identity || original.cwd !== tree.path || current.cwd !== tree.path
          || original.placement !== 'local' || current.placement !== 'local' || original.engine !== 'claude' || current.engine !== 'claude'
          || !original.accountId?.trim() || original.accountId !== current.accountId || current.isolated !== true
          || !current.config || (current.config.engine !== undefined && current.config.engine !== 'claude')) return;
        // registeredTree 已实时核过工作空间，仍按原会话身份分类复核最新任务及撤权。
        if (classifyOwnerSession(store, workspaces, original, current).kind !== 'owner') return;
        const state = current.state;
        if (state !== 'created' && (purpose !== 'ensure' || state !== 'unused')) return;
        const grant: OwnerGrant = { taskId: live.id, revision: live.revision, workspaceId: live.workspaceId,
          role, sessionId, cwd: tree.path, accountId: original.accountId, placement: 'local', engine: 'claude',
          tree: original.tree, generation: original.generation,
          config: { ...current.config }, action: state === 'created' ? 'resume' : 'create' };
        if (grant.action === 'create' && host.reserve(original) !== true) return;
        return grant;
      } catch { return; }
      finally { authorizing = false; }
    },
  };
}
