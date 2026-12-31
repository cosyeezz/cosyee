import path from 'node:path';
import type { SessionConfig } from '@cosyee/shared';
import { HubError, type HubTask, type Role, type TaskStore } from './contract.js';
import type { OwnerPort } from './dispatch.js';

/** 只由宿主在运行时闸门已覆盖主会话、原生工具和委派后签发。每次同步重查登记和真实目录。 */
export interface OwnerGrant {
  taskId: number;
  revision: number;
  workspaceId: string;
  sessionId: string;
  role: Role;
  cwd: string;
  accountId: string;
  placement: 'local';
  engine: 'claude';
  config: SessionConfig;
  /** 仅内部宿主核验；旧离线夹具可同时省略，生产闸门必须成对签发。 */
  readonly tree?: symbol;
  readonly generation?: symbol;
  /** create 仅限已预留且尚未使用的 UUID，resume 必须有原会话归属证明。 */
  action: 'create' | 'resume';
}
export interface OwnerGate {
  authorize(task: HubTask, role: Role, purpose?: 'ensure' | 'existing'): OwnerGrant | undefined;
  /** 仅在信箱历史完整、独占写入且无其他在途请求时证明未受理。 */
  provesAbsent?(sessionId: string, id: string): boolean;
}
export interface ProjectOwnerGate {
  authorize(task: HubTask, role: Role, purpose?: 'ensure' | 'existing'): (Omit<OwnerGrant, 'engine'> & { engine: 'text' }) | undefined;
  provesAbsent?: OwnerGate['provesAbsent'];
}
interface OwnerHost {
  ensure(grant: OwnerGrant): void | Promise<void>;
  submit(grant: OwnerGrant, id: string, text: string): Promise<unknown>;
  state(sessionId: string, id: string): string;
}

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
function denied(): never { throw new HubError(503, '管家负责人会话尚未通过宿主核验'); }

export function createOwnerPort(store: Pick<TaskStore, 'bySession'>, host: OwnerHost, gate?: OwnerGate): OwnerPort {
  const sending = new Set<string>();
  const ensuring = new Set<string>();
  function owner(sessionId: string, expected?: { task: HubTask; role: Role }) {
    const task = gate && uuid.test(sessionId) && store.bySession(sessionId);
    if (!task || !Number.isSafeInteger(task.id) || task.id <= 0 || !Number.isSafeInteger(task.revision) || task.revision <= 0 ||
        !task.workspaceId?.trim() || !uuid.test(task.owners.analyst) || !uuid.test(task.owners.architect) ||
        task.owners.analyst.toLowerCase() === task.owners.architect.toLowerCase()) denied();
    const role = task.owners.analyst === sessionId ? 'analyst' : task.owners.architect === sessionId ? 'architect' : denied();
    if (expected && (role !== expected.role || task.id !== expected.task.id || task.revision !== expected.task.revision ||
        task.workspaceId !== expected.task.workspaceId || task.owners.analyst !== expected.task.owners.analyst ||
        task.owners.architect !== expected.task.owners.architect)) denied();
    const grant = gate?.authorize(task, role, expected ? 'ensure' : 'existing');
    if (!grant || grant.role !== role || grant.sessionId !== sessionId || grant.taskId !== task.id ||
        grant.revision !== task.revision || grant.workspaceId !== task.workspaceId || grant.placement !== 'local' ||
        grant.engine !== 'claude' || (grant.action !== 'resume' && (!expected || grant.action !== 'create')) || !grant.accountId?.trim() ||
        ((grant.tree !== undefined || grant.generation !== undefined) &&
          (typeof grant.tree !== 'symbol' || typeof grant.generation !== 'symbol')) ||
        !grant.config || (grant.config.engine !== undefined && grant.config.engine !== 'claude') || !path.isAbsolute(grant.cwd)) denied();
    return grant;
  }

  function receipt(sessionId: string, id: string) {
    switch (host.state(sessionId, id)) {
      case 'confirmed': case 'pending': case 'held': case 'delivering': return 'accepted';
      case 'withdrawn': case 'discarded': return 'cancelled';
      case 'absent': return !sending.has(id) && gate?.provesAbsent?.(sessionId, id) === true ? 'absent' : 'unknown';
      default: return 'unknown';
    }
  }

  return {
    async ensureOwner(task, role) {
      if (role !== 'analyst' && role !== 'architect') denied();
      const sessionId = task.owners[role];
      if (ensuring.has(sessionId)) denied();
      ensuring.add(sessionId);
      try { await host.ensure(owner(sessionId, { task, role })); }
      finally { ensuring.delete(sessionId); }
    },
    async inspectLetter(sessionId, id) {
      try {
        if (!uuid.test(id) || ensuring.has(sessionId)) return 'unknown';
        owner(sessionId);
        return receipt(sessionId, id);
      } catch { return 'unknown'; }
    },
    async deliverLetter({ sessionId, id, text, taskId, to, state }) {
      if (!uuid.test(id) || state !== 'unknown' || sending.has(id) || ensuring.has(sessionId)) return 'unknown';
      sending.add(id);
      try {
        const grant = owner(sessionId);
        if (grant.action !== 'resume' || grant.taskId !== taskId || grant.role !== to) return 'unknown';
        try { await host.submit(grant, id, text); } catch { /* 可能已入箱，仍按原号核对。 */ }
        const result = receipt(sessionId, id);
        return result === 'absent' ? 'unknown' : result;
      } catch { return 'unknown'; }
      finally { sending.delete(id); }
    },
  };
}
