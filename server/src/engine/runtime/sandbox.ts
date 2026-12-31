import { randomUUID } from 'node:crypto';
import type { AccountRef, McpServerSpec } from '@cosyee/shared';
import {
  EngineFault, fault, type DriverContext, type DriverEvent, type DriverSession, type EngineDriver, type EngineToolOutput,
  type GuestInstall, type HostServices, type Link, type NamespaceNetwork, type PathMap, type SandboxHandle, type SandboxHost,
  type VmUseKind, type VmUseLease, type VmUseTracker,
} from '../contract.js';
import { guestMcpRestriction } from '../resources/external.js';
import { currentStartSignal, StartAttempt } from './startAttempt.js';

// SandboxHandle 只公开 Link。H 组可注入自己的方法映射，避免把传输层或驱动包引入运行时。
import { vmStartAllowed } from '../../vm/startScope.js';

export interface SandboxClient {
  driver: EngineDriver;
  fetch?: typeof globalThis.fetch;
  spawn?: (...args: Parameters<DriverContext['spawn']>) => Promise<ReturnType<DriverContext['spawn']>>;
  backgroundSpawn?: SandboxClient['spawn'];
}

export interface SandboxOptions {
  /** 与宿主 CLI 管理器共用本实例架构的安装描述。 */
  guestInstall?(type: string): Promise<GuestInstall>;
  host: SandboxHost;
  paths: PathMap;
  network?: Pick<NamespaceNetwork, 'ensure'>;
  vmUse: VmUseTracker;
  skillApi?: () => string;
  connect?: typeof connectSandbox;
}

/** 在独占的账号 Link 上安装反向调用。驱动只能访问已绑定账号的服务。 */
export function exposeHost(link: Link, host: HostServices) {
  const off = [
    link.handle('host.callTool', (p, ctx) => host.callTool(p as Parameters<HostServices['callTool']>[0], ctx)),
    link.handle('host.toolResult', async (p, { signal }) =>
      await host.toolResult?.(p as EngineToolOutput, { signal }) ?? null),
    link.handle('host.api', (p) => host.api((p as { sessionId: string }).sessionId)),
    link.handle('host.call', (p, { signal }) => {
      const { op, payload, sessionId } = p as { op: string; payload: unknown; sessionId?: string };
      return host.call(op, payload, { sessionId, signal });
    }),
  ];
  return () => { for (const unsubscribe of off) unsubscribe(); };
}

// JSON 会悄悄丢弃函数、把 AbortSignal 编成 {}。在交给 Link 前拒绝这些本地对象。
function checkStartData(value: unknown, seen = new Set<object>()) {
  if (typeof value === 'function') throw fault('INVALID_ARGUMENT', '驱动启动参数不能包含函数');
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const part of value) checkStartData(part, seen);
    return;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && value instanceof AbortSignal) {
    throw fault('INVALID_ARGUMENT', '驱动启动参数不能包含取消信号');
  }
  for (const key in value) checkStartData((value as Record<string, unknown>)[key], seen);
}

// vm.loopback 的宿主端只拨 127.0.0.1，不把指定网卡地址当成可达的回环。
export function skillPort(raw?: string) {
  if (!raw) return;
  const url = URL.parse(raw);
  if (url?.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password) return Number(url.port || 80) || undefined;
}

function checkGuestMcp(servers: McpServerSpec[]) {
  for (const server of servers) {
    const restriction = guestMcpRestriction(server);
    if (restriction) throw fault('UNSUPPORTED', restriction);
  }
}

export async function connectSandbox(
  link: Link,
  host: HostServices,
  ref: AccountRef,
  install: GuestInstall,
  vmUse: VmUseTracker,
  grant?: SandboxHandle['grantSkillPort'],
): Promise<SandboxClient> {
  const skills = new Map<string, { id: string; release?: () => void; ready?: Promise<unknown> }>();
  const sessions = new Map<string, (event: DriverEvent) => void>();
  const unexpose = exposeHost(link, { ...host, async api(sessionId) {
    const entry = skills.get(sessionId);
    if (!entry) throw fault('UNSUPPORTED', '会话未启用技能接口');
    const access = await host.api(sessionId);
    if (skills.get(sessionId) !== entry) throw fault('UNSUPPORTED', '会话已关闭');
    const port = skillPort(access.url);
    try {
      if (!port || !grant || !access.token) throw fault('UNSUPPORTED', '技能接口不可用');
      entry.release ??= grant(port);
      await (entry.ready ??= link.call('vm.skillListener', true));
    } catch {
      entry.release?.();
      const message = !port ? '应用未监听本机回环地址，虚拟机会话无法使用技能接口' : '虚拟机会话无法开启技能接口转发';
      sessions.get(entry.id)?.({ kind: 'notice', data: { level: 'warn', code: 'SKILL_API_UNAVAILABLE', message } });
      throw fault('UNSUPPORTED', message);
    }
    if (skills.get(sessionId) !== entry) throw fault('UNSUPPORTED', '会话已关闭');
    return { url: `http://127.0.0.1:${port}`, token: access.token };
  } });
  try {
    await link.call('driver.init', { ref, install });
  } catch (e) {
    unexpose();
    throw e;
  }
  const call = <T>(method: string, ...args: unknown[]) => link.call<T>('driver.' + method, { args });
  const pending = new Map<string, StartAttempt>();
  const leases = new Map<string, { lease: VmUseLease; sessionId: string }>();
  const releaseLease = (id: string) => {
    const held = leases.get(id);
    if (!held) return;
    leases.delete(id);
    const entry = skills.get(held.sessionId);
    if (entry?.id === id) {
      skills.delete(held.sessionId);
      entry.release?.();
    }
    held.lease.release();
  };
  const releaseAllLeases = () => {
    for (const id of leases.keys()) releaseLease(id);
  };
  let disposed = false;
  const events = link.on('driver.event', (input) => {
    const { id, event } = input as { id: string; event: DriverEvent };
    const emit = sessions.get(id);
    try { emit?.(event); }
    finally {
      if (event.kind === 'exit') {
        sessions.delete(id);
        releaseLease(id);
        pending.get(id)?.cancel(event.data.error ? new EngineFault(event.data.error) : fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
      }
    }
  });
  const state = link.onState((status) => {
    if (status === 'open') return;
    for (const attempt of pending.values()) attempt.cancel(fault('TRANSPORT_LOST', '启动时沙箱连接中断'));
    if (status !== 'closed') return;
    releaseAllLeases();
    for (const emit of sessions.values()) {
      emit({ kind: 'exit', data: { reason: 'crashed', error: fault('TRANSPORT_LOST', '沙箱连接中断').error } });
    }
    sessions.clear();
  });
  return { driver: {
    probe: () => call('probe'),
    models: (account, options) => call('models', account, options),
    quota: (account, options) => link.call('driver.quota', { args: [account] }, { signal: options?.signal }),
    inspect: (account, op, signal) => link.call('driver.inspect', { args: [account, op] }, { signal }),
    inventory: (account, { cwd, resources }) => call('inventory', account, { cwd, resources: { ...resources, mcp: [] } }),
    release: async (accountId) => { if (link.state !== 'closed') await call('release', accountId); },
    dispose: async () => {
      disposed = true;
      for (const attempt of pending.values()) attempt.cancel();
      try { if (link.state !== 'closed') await call('dispose'); }
      finally { unexpose(); events(); state(); sessions.clear(); releaseAllLeases(); }
    },
    async start(spec, emit) {
      if (disposed) throw fault('SESSION_CLOSED', '沙箱驱动已释放');
      if (link.state !== 'open') throw fault('TRANSPORT_LOST', '沙箱连接中断');
      checkStartData(spec);
      const id = randomUUID();
      const useKind: VmUseKind = spec.parent ? 'delegate' : 'session';
      const attempt = new StartAttempt();
      pending.set(id, attempt);
      const send = <T>(method: string, ...args: unknown[]) => link.call<T>('session.' + method, { id, args });
      // 对端可能已绑定并发出结果，此时 Link 的 cancel 已找不到对应的 handler。
      // 每次启动独占一个 UUID。用可重放的事件，避免断线时补偿 RPC 超时被撤回。
      let discarded = false;
      const discard = () => {
        if (discarded || disposed || link.state === 'closed') return;
        discarded = true;
        link.emit('driver.discardStart', { id });
      };
      try {
        return await attempt.run(async (forward): Promise<DriverSession> => {
          const lease = await vmUse.acquire({ kind: useKind, id: `${useKind}:${id}` }, { start: vmStartAllowed(), signal: attempt.signal });
          if (attempt.signal.aborted || disposed || link.state !== 'open') {
            lease.release();
            throw attempt.signal.aborted ? fault('CANCELLED', '引擎启动已取消')
              : disposed ? fault('CANCELLED', '沙箱驱动已释放')
              : fault('TRANSPORT_LOST', '沙箱连接中断');
          }
          leases.set(id, { lease, sessionId: spec.sessionId });
          checkGuestMcp(spec.resources.mcp);
          sessions.set(id, forward);
          if (spec.spec.persistence === 'durable' && spec.resources.skills.length) {
            if (skills.has(spec.sessionId)) throw fault('CONFLICT', '技能会话已启动');
            skills.set(spec.sessionId, { id });
          }
          const { native } = await link.call<Pick<DriverSession, 'native'>>('driver.start', { id, spec }, {
            signal: attempt.signal,
          }).catch(e => {
            if (!attempt.signal.aborted) sessions.delete(id);
            throw e;
          });
          return {
            native, prompt: (turn) => send('prompt', turn), steer: (message) => send('steer', message),
            retract: (messageId) => send('retract', messageId), interrupt: (o) => send('interrupt', o),
            async configure(patch) {
              if (patch.resources) checkGuestMcp(patch.resources.mcp);
              return send('configure', patch);
            },
            reply: (requestId, reply) => send('reply', requestId, reply),
            inventory: () => send('inventory'), context: () => send('context'), rewind: (to) => send('rewind', to),
            fork: (at) => send('fork', at), compact: (o) => send('compact', o),
            stopBackground: (taskId) => send('stopBackground', taskId),
            async close(o) {
              if (attempt.signal.aborted) {
                releaseLease(id);
                return discard();
              }
              try {
                await send('close', o);
              } catch (e) {
                // 关闭失败时进程可能仍在运行，保留会话登记与虚拟机占用以便重试，或待 exit/链路关闭/驱动释放收敛。
                console.warn('[sandbox] 关闭会话失败，保留虚拟机占用等待重试或进程退出', e);
                throw e;
              }
              sessions.delete(id);
              releaseLease(id);
            },
          };
        }, emit, { signal: currentStartSignal(), commit() { pending.delete(id); } });
      } catch (e) {
        pending.delete(id);
        releaseLease(id);
        if (sessions.delete(id)) {
          try { discard(); } catch { /* Link 发送失败并关闭时由客端统一收尾 */ }
        }
        throw e;
      }
    },
  } };
}

