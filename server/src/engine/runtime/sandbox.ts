import { randomUUID } from 'node:crypto';
import type { AccountRef } from '@cosyee/shared';
import {
  EngineFault, fault, type DriverContext, type DriverEvent, type DriverSession, type EngineDriver, type EngineToolOutput,
  type GuestInstall, type HostServices, type Link, type NamespaceNetwork, type PathMap, type SandboxHost,
} from '../contract.js';
import { launchParent } from '../delegateSource.js';
import { buildSessionSpec } from '../spec.js';
import { currentStartSignal, StartAttempt } from './startAttempt.js';

// SandboxHandle 只公开 Link。H 组可注入自己的方法映射，避免把传输层或驱动包引入运行时。
export interface SandboxClient {
  driver: EngineDriver;
  fetch?: typeof globalThis.fetch;
  spawn?: (...args: Parameters<DriverContext['spawn']>) => Promise<ReturnType<DriverContext['spawn']>>;
}

export interface SandboxOptions {
  host: SandboxHost;
  paths: PathMap;
  network?: Pick<NamespaceNetwork, 'ensure'>;
  connect?: (link: Link, host: HostServices, ref: AccountRef, install: GuestInstall) => Promise<SandboxClient>;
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

export async function connectSandbox(link: Link, host: HostServices, ref: AccountRef, install: GuestInstall): Promise<SandboxClient> {
  const unexpose = exposeHost(link, host);
  try {
    await link.call('driver.init', { ref, install });
  } catch (e) {
    unexpose();
    throw e;
  }
  const call = <T>(method: string, ...args: unknown[]) => link.call<T>('driver.' + method, { args });
  const sessions = new Map<string, (event: DriverEvent) => void>();
  const pending = new Map<string, StartAttempt>();
  let disposed = false;
  const events = link.on('driver.event', (input) => {
    const { id, event } = input as { id: string; event: DriverEvent };
    const emit = sessions.get(id);
    try { emit?.(event); }
    finally {
      if (event.kind === 'exit') {
        sessions.delete(id);
        pending.get(id)?.cancel(event.data.error ? new EngineFault(event.data.error) : fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
      }
    }
  });
  const state = link.onState((status) => {
    if (status === 'open') return;
    for (const attempt of pending.values()) attempt.cancel(fault('TRANSPORT_LOST', '启动时沙箱连接中断'));
    if (status !== 'closed') return;
    for (const emit of sessions.values()) {
      emit({ kind: 'exit', data: { reason: 'crashed', error: fault('TRANSPORT_LOST', '沙箱连接中断').error } });
    }
    sessions.clear();
  });
  return { driver: {
    probe: () => call('probe'),
    models: (account, options) => call('models', account, options),
    quota: (account, options) => call('quota', account, options),
    inspect: (account, op) => call('inspect', account, op),
    inventory: (account, options) => call('inventory', account, options),
    release: async (accountId) => { if (link.state !== 'closed') await call('release', accountId); },
    dispose: async () => {
      disposed = true;
      for (const attempt of pending.values()) attempt.cancel();
      try { if (link.state !== 'closed') await call('dispose'); }
      finally { unexpose(); events(); state(); sessions.clear(); }
    },
    async start(spec, emit) {
      if (disposed) throw fault('SESSION_CLOSED', '沙箱驱动已释放');
      if (link.state !== 'open') throw fault('TRANSPORT_LOST', '沙箱连接中断');
      // 异步上下文不跨 Link，只给本次 RPC 的启动副本带上来源。
      const parent = launchParent(spec);
      if (parent !== spec.parent) {
        const nextSpec = spec.spec
          ? buildSessionSpec({
              engine: spec.spec.account.type,
              mode: spec.kind,
              sessionId: spec.sessionId,
              cwd: spec.spec.cwd,
              account: spec.spec.account,
              model: spec.model,
              effort: spec.effort,
              unattended: !spec.spec.policy.interactive,
              ephemeral: spec.spec.persistence === 'ephemeral',
              parent,
              role: spec.spec.origin.role,
              toolPolicy: spec.resources.tools,
              readOnly: spec.spec.policy.readOnly,
              tuning: spec.resources.tuning,
            })
          : undefined;
        spec = { ...spec, parent, ...(nextSpec ? { spec: nextSpec } : {}) };
      }
      checkStartData(spec);
      const id = randomUUID();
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
          sessions.set(id, forward);
          const { native } = await link.call<Pick<DriverSession, 'native'>>('driver.start', { id, spec }, {
            signal: attempt.signal,
          }).catch(e => {
            if (!attempt.signal.aborted) sessions.delete(id);
            throw e;
          });
          return {
            native, prompt: (turn) => send('prompt', turn), steer: (message) => send('steer', message),
            retract: (messageId) => send('retract', messageId), interrupt: () => send('interrupt'),
            configure: (patch) => send('configure', patch), reply: (requestId, reply) => send('reply', requestId, reply),
            inventory: () => send('inventory'), context: () => send('context'), rewind: (to) => send('rewind', to),
            fork: (at) => send('fork', at), compact: (o) => send('compact', o), plan: (on) => send('plan', on),
            stopBackground: (taskId) => send('stopBackground', taskId),
            async close(o) {
              if (attempt.signal.aborted) return discard();
              await send('close', o);
              sessions.delete(id);
            },
          };
        }, emit, { signal: currentStartSignal(), commit() { pending.delete(id); } });
      } catch (e) {
        pending.delete(id);
        if (sessions.delete(id)) {
          try { discard(); } catch { /* Link 发送失败并关闭时由客端统一收尾 */ }
        }
        throw e;
      }
    },
  } };
}

