import { randomUUID } from 'node:crypto';
import type { AccountRef } from '@cosyee/shared';
import {
  fault, type DriverContext, type DriverEvent, type DriverSession, type EngineDriver,
  type GuestInstall, type HostServices, type Link, type NamespaceNetwork, type PathMap, type SandboxHost,
} from '../contract.js';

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
    link.handle('host.api', (p) => host.api((p as { sessionId: string }).sessionId)),
    link.handle('host.call', (p, { signal }) => {
      const { op, payload, sessionId } = p as { op: string; payload: unknown; sessionId?: string };
      return host.call(op, payload, { sessionId, signal });
    }),
  ];
  return () => { for (const unsubscribe of off) unsubscribe(); };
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
  const events = link.on('driver.event', (input) => {
    const { id, event } = input as { id: string; event: DriverEvent };
    sessions.get(id)?.(event);
    if (event.kind === 'exit') sessions.delete(id);
  });
  const state = link.onState((status) => {
    if (status !== 'closed') return;
    for (const emit of sessions.values()) {
      emit({ kind: 'exit', data: { reason: 'crashed', error: fault('TRANSPORT_LOST', '沙箱连接中断').error } });
    }
    sessions.clear();
  });
  return { driver: {
    probe: () => call('probe'),
    models: (account) => call('models', account),
    quota: (account) => call('quota', account),
    inventory: (account, options) => call('inventory', account, options),
    release: async (accountId) => { if (link.state !== 'closed') await call('release', accountId); },
    dispose: async () => {
      try { if (link.state !== 'closed') await call('dispose'); }
      finally { unexpose(); events(); state(); sessions.clear(); }
    },
    async start(spec, emit) {
      const id = randomUUID();
      sessions.set(id, emit);
      const send = <T>(method: string, ...args: unknown[]) => link.call<T>('session.' + method, { id, args });
      try {
        const { native } = await link.call<Pick<DriverSession, 'native'>>('driver.start', { id, spec });
        return {
          native, prompt: (turn) => send('prompt', turn), steer: (message) => send('steer', message),
          retract: (messageId) => send('retract', messageId), interrupt: () => send('interrupt'),
          configure: (patch) => send('configure', patch), reply: (requestId, reply) => send('reply', requestId, reply),
          inventory: () => send('inventory'), context: () => send('context'), rewind: (to) => send('rewind', to),
          fork: (at) => send('fork', at), compact: (o) => send('compact', o), plan: (on) => send('plan', on),
          stopBackground: (taskId) => send('stopBackground', taskId),
          async close(o) { await send('close', o); sessions.delete(id); },
        };
      } catch (e) {
        sessions.delete(id);
        throw e;
      }
    },
  } };
}

