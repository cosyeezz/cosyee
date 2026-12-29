import { randomUUID } from 'node:crypto';
import type { AppHubTools } from '../engine/host/appTools.js';
import type { HubChannelRegistry } from './channelRegistry.js';
import { HubError } from './contract.js';
import type { RoleChannelDeps } from './roleChannel.js';

type Attempt = Readonly<{ runner: object; session: object; driverGeneration: number }>;
export interface RuntimeLeaseDeps extends Attempt, Pick<RoleChannelDeps, 'original' | 'registration'> {
  registry: HubChannelRegistry;
  /** 本次 StartAttempt.signal，不是一次工具请求的取消信号。 */
  signal: AbortSignal;
  /** 独立读取仍在册的 runner、Session、启动代次、Session.live 和实时主授权。 */
  current(): (Attempt & { driver?: object; owner: ReturnType<RoleChannelDeps['current']> }) | undefined;
}

// Session.generation 单调递增；即使重签了主证明，也不能重新登记同一启动尝试。
const latest = new WeakMap<object, number>();
function instance(value: unknown): value is object { return !!value && typeof value === 'object'; }
function deny(): never { throw new HubError(403, '无法核实管家运行实例'); }

/** 在 resolveResources 前创建；仅宿主持有 commit/close，资源端只拿 tools。 */
export function createRuntimeLease(deps: RuntimeLeaseDeps) {
  const instanceId = randomUUID();
  let resume: (() => void) | undefined;
  const { runner, session, driverGeneration, signal, registry } = deps;
  if (!instance(runner) || !instance(session) || !Number.isSafeInteger(driverGeneration) || driverGeneration < 1
    || driverGeneration <= (latest.get(session) ?? 0) || !signal || signal.aborted
    || typeof deps.current !== 'function' || typeof deps.registration !== 'function') deny();
  const original = Object.freeze({ ...deps.original });
  if (original.kind !== 'owner' || original.authorizedMain !== true) deny();
  const read = deps.current.bind(deps);
  const registration = deps.registration.bind(deps);
  let channel: ReturnType<HubChannelRegistry['register']> | undefined;
  let driver: object | undefined;
  let committing: object | undefined;
  let closed = false;
  function close() {
    closed = true;
    signal.removeEventListener('abort', close);
    channel?.detach();
  }
  function current() {
    if (closed) return;
    try {
      const live = read();
      const proof = live?.owner;
      if (!closed && !signal.aborted && live?.runner === runner && live.session === session
        && live.driverGeneration === driverGeneration && live.driver === (driver ?? committing)
        && proof?.kind === 'owner' && proof.authorizedMain === true && proof.generation === original.generation
        && proof.sessionId === original.sessionId && proof.accountId === original.accountId && proof.role === original.role
        && proof.taskId === original.taskId && proof.revision === original.revision && proof.workspaceId === original.workspaceId
        && (latest.get(session) ?? 0) <= driverGeneration) return proof;
    } catch { /* 不能核实即永久撤销。 */ }
    close();
  }
  if (!current() || driverGeneration <= (latest.get(session) ?? 0)) deny();
  latest.set(session, driverGeneration);
  signal.addEventListener('abort', close, { once: true });
  try {
    channel = registry.register({ original, run: {
      instanceId, live: () => !!current(), onCommit: callback => { resume = callback; },
    }, current: () => current(),
      registration: ref => driver && current() ? registration(ref) : undefined });
    if (!current()) deny();
  } catch { close(); deny(); }
  const bound = channel.tools;
  const tools: AppHubTools = {
    definitions(id) { return current() ? bound.definitions(id) : []; },
    authorize(ref) {
      if (!current() || !driver) return;
      const grant = bound.authorize(ref);
      if (!grant || !current()) return;
      return {
        authorizedMain: grant.authorizedMain, operationId: grant.operationId,
        execute(args, signal, input) {
          if (!current()) return { isError: true, content: [{ type: 'text', text: '管家运行实例已失效' }] };
          return grant.execute(args, signal, input);
        },
      };
    },
  };
  function commit(live: object): boolean {
    if (closed || driver || committing) return false;
    // 复核注册仍有效时允许读取新 live，但不能重入授权。
    committing = live;
    try {
      if (instance(live) && current() && bound.definitions(original.sessionId).length && current()) {
        driver = live;
        resume?.();
        resume = undefined;
        return !!current();
      }
    } catch { /* 启动失败不得降级。 */ } finally { committing = undefined; }
    close();
    return false;
  }
  return { instanceId, tools, commit, close };
}
