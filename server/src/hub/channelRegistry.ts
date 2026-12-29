import type { AppHubTools } from '../engine/host/appTools.js';
import { HubError } from './contract.js';
import type { RoleChannelDeps } from './roleChannel.js';

type Source = Pick<RoleChannelDeps, 'original' | 'current' | 'registration' | 'run'>;
type Bind = (source: Source) => AppHubTools;

// 双重核对总装签发的工厂和注册表签发的撤销回执。不能用另一通道的回执冒充本次挂接。
const attachments = new WeakMap<() => void, { bind: Bind; registry: HubChannelRegistry }>();
export function attachedRegistry(detach: () => void, bind: Bind) {
  const live = attachments.get(detach);
  return live?.bind === bind ? live.registry : undefined;
}

function deny(): never { throw new HubError(403, '管家主会话通道不可用'); }
function valid(value: string) { return typeof value === 'string' && !!value && value.trim() === value; }

/** 可信进程持有一个注册表。只管理运行实例的生命周期，业务授权仍由角色通道核验。 */
export class HubChannelRegistry {
  private attached?: { bind: Bind };
  private readonly sessions = new Map<string, () => void>();
  // Node 22 支持弱引用非全局 symbol；ES2022 类型库尚未包含该键类型。不能强留所有历史代次。
  private readonly used = new WeakSet<object>();

  attachChannel(bind: Bind, onDetach?: () => void): () => void {
    if (this.attached || typeof bind !== 'function') deny();
    const attachment = this.attached = { bind };
    const detach = () => {
      attachments.delete(detach);
      if (this.attached !== attachment) return;
      this.attached = undefined;
      this.sessions.clear();
      onDetach?.();
    };
    attachments.set(detach, { bind, registry: this });
    return detach;
  }

  register(source: Source): { tools: AppHubTools; detach(): void } {
    const attachment = this.attached;
    if (!attachment) deny();
    const original = Object.freeze({ ...source.original });
    const { sessionId, generation, accountId, role, taskId, revision, workspaceId } = original;
    if (original.kind !== 'owner' || original.authorizedMain !== true || (role !== 'analyst' && role !== 'architect')
      || !valid(sessionId) || !valid(accountId) || !valid(workspaceId) || !Number.isSafeInteger(taskId) || taskId < 1
      || !Number.isSafeInteger(revision) || revision < 1 || typeof generation !== 'symbol' || Symbol.keyFor(generation) !== undefined
      || typeof source.current !== 'function' || typeof source.registration !== 'function') deny();
    const key = generation as unknown as object;
    if (this.used.has(key)) deny();
    const previous = this.sessions.get(sessionId);
    const current = source.current.bind(source);
    const registration = source.registration.bind(source);
    let live: ReturnType<Source['current']>;
    try { live = current(); } catch { deny(); }
    if (live?.kind !== 'owner' || live.authorizedMain !== true || live.sessionId !== sessionId || live.generation !== generation
      || live.accountId !== accountId || live.role !== role || live.taskId !== taskId || live.revision !== revision
      || live.workspaceId !== workspaceId || this.attached !== attachment || this.sessions.get(sessionId) !== previous
      || this.used.has(key)) deny();

    // 先占用新代次并撤旧，再调用可能重入的宿主。绑定失败也不复活旧实例。
    this.used.add(key);
    const active = (): boolean => this.sessions.get(sessionId) === detach;
    const detach = () => { if (active()) this.sessions.delete(sessionId); };
    this.sessions.set(sessionId, detach);
    try {
      const channel = attachment.bind({ original,
        run: source.run && { instanceId: source.run.instanceId, onCommit: source.run.onCommit,
          live: () => active() && source.run!.live() && active() },
        current: () => {
          const proof = active() ? current() : undefined;
          return active() ? proof : undefined;
        },
        registration: ref => {
          const entry = active() ? registration(ref) : undefined;
          return active() ? entry : undefined;
        },
      });
      if (!active() || typeof channel?.definitions !== 'function' || typeof channel.authorize !== 'function') deny();
      const tools: AppHubTools = {
        definitions(id) {
          if (!active() || id !== sessionId) return [];
          const specs = channel.definitions(id);
          return active() ? specs : [];
        },
        authorize(ref) {
          if (!active() || ref.sessionId !== sessionId || ref.accountId !== accountId) return;
          const grant = channel.authorize(ref);
          if (!grant || !active()) return;
          return {
            authorizedMain: grant.authorizedMain, operationId: grant.operationId,
            execute(args, signal, input) {
              if (!active()) return { isError: true, content: [{ type: 'text', text: '管家主会话通道已失效' }] };
              return grant.execute(args, signal, input);
            },
          };
        },
      };
      return { tools, detach };
    } catch {
      detach();
      deny();
    }
  }
}
