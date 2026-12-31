import { supportsVm, type AccountRef, type MainEngineId } from '@cosyee/shared';
import { fault, type AccountSite, type EngineAdapter, type Link, type Placement } from '../engine/contract.js';
import type { SandboxClient, SandboxOptions } from '../engine/runtime/sandbox.js';
import { forwardLogin, withLoginForward } from '../engine/runtime/loginForward.js';
import { NamespaceNetworks } from '../egress/network.js';
import { guestClaudeSite } from '../engine/adapters/claude/accounts.js';
import { guestProbe } from './guestEngines.js';
import { isIsolatedDir } from './isolated.js';
import type { ActiveLogin } from './loginTargets.js';
import type { LoginSiteServices, VmLoginExecution } from './types.js';

export async function spawnVmLogin(place: Pick<Placement, 'resolve' | 'spawn' | 'forwardLogin'>, ref: AccountRef,
  execution: VmLoginExecution, site: AccountSite, input: readonly string[], signal: AbortSignal) {
  if (place.resolve(ref).mode !== 'vm') throw fault('UNSUPPORTED', '只能在虚拟机里登录');
  const env = { ...Object.fromEntries((site.unset ?? []).map(k => [k, undefined])), ...site.env };
  const spawn = () => place.spawn(ref, execution.command, execution.args(site, input), { env, signal });
  const { port } = execution;
  if (port === null) return spawn();
  if (port === 'dynamic' || !place.forwardLogin) throw fault('UNSUPPORTED', '虚拟机未授权该登录回调端口');
  return withLoginForward(() => place.forwardLogin!(ref, port), signal, spawn);
}

/** 每次协议独占沙箱，后续读取资料和多条命令复用同一个 Link，不加入会话驱动池。 */
export function loginSandbox(machine: string, single: SandboxOptions | undefined, sites: LoginSiteServices,
  adapter: (type: MainEngineId) => Promise<EngineAdapter>,
  forAccount?: (ref: AccountRef) => { sandbox?: SandboxOptions }) {
  const clients = new WeakMap<ActiveLogin, Promise<{ client: SandboxClient; link: Link; site: AccountSite }>>();
  const denied = async (): Promise<never> => { throw fault('UNSUPPORTED', '登录沙箱不提供会话服务'); };

  async function at(type: MainEngineId, accountId: string) {
    if (!supportsVm(type)) throw fault('UNSUPPORTED', '该引擎不支持虚拟机登录');
    const ref = { machine, type, accountId };
    // 临时账号还未入库，按登录目标选机，不经过正式会话的 routeOf。
    const sandbox = forAccount ? forAccount(ref).sandbox : single;
    const net = sandbox?.network;
    const t = net instanceof NamespaceNetworks && net.loginTargets.lookup(ref);
    if (!t || !t.execution || t.route.place !== 'vm' || !t.namespaceId || (t.guest ? type !== 'claude' : !isIsolatedDir(t.dir, type)))
      throw fault('ACCOUNT_UNAVAILABLE', '虚拟机登录目标不可用');
    const { execution, namespaceId, lifetime } = t;
    const check = () => {
      if (lifetime.aborted) throw fault('CANCELLED', '登录已结束');
    };
    const open = async () => {
      if (!sandbox?.connect) throw fault('UNSUPPORTED', '虚拟机不可用');
      if (forAccount && !sandbox.guestInstall) throw fault('UNSUPPORTED', '缺少登录虚拟机安装配置');
      const install = sandbox.guestInstall ? await sandbox.guestInstall(type) : await (await adapter(type)).guestInstall();
      const site = t.guest ? guestClaudeSite({ txId: t.guest.txId }, false) : await execution.site({ ...t, dir: t.dir! }, sites);
      check();
      const handle = await sandbox.host.open({ key: `${type}:${accountId}:${t.generation}:${t.attempt}`,
        type, namespaceId, site, startVm: false, updateCli: true });
      const close = () => {
        const closed = handle.close().catch(() => console.error('[login-sandbox] close-failed'));
        if (t.guest) t.guest.closed = closed;
      };
      if (lifetime.aborted) close();
      check();
      lifetime.addEventListener('abort', close, { once: true });
      const client = await sandbox.connect(handle.link, { callTool: denied, api: denied, call: denied }, ref, install, sandbox.vmUse);
      return { client, link: handle.link, site };
    };
    let pending = clients.get(t);
    if (!pending) clients.set(t, pending = open());
    const { client, link, site } = await pending;
    check();
    const place: Pick<Placement, 'resolve' | 'spawn' | 'forwardLogin'> = {
      resolve: () => ({ mode: 'vm', namespaceId }),
      async spawn(_, command, args, options) {
        check();
        const signal = options?.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime;
        signal.throwIfAborted();
        if (!client.spawn) throw fault('UNSUPPORTED', '虚拟机登录不可用');
        return client.spawn(command, args, { ...options, signal });
      },
      forwardLogin: (_, port) => forwardLogin(link, port),
    };
    return { execution, site, place, ref, lifetime, client };
  }

  return {
    async start(type: MainEngineId, id: string, signal: AbortSignal, args: readonly string[] = []) {
      signal.throwIfAborted();
      const { execution, site, place, ref, lifetime } = await at(type, id);
      return spawnVmLogin(place, ref, execution, site, args, AbortSignal.any([signal, lifetime]));
    },
    async fetch(type: MainEngineId, id: string, url: string, init: RequestInit) {
      init.signal?.throwIfAborted();
      const { client, lifetime } = await at(type, id);
      if (!client.fetch) throw fault('UNSUPPORTED', '虚拟机登录网络不可用');
      const signal = init.signal ? AbortSignal.any([init.signal, lifetime]) : lifetime;
      signal.throwIfAborted();
      return client.fetch(url, { ...init, signal });
    },
    async profile(type: MainEngineId, id: string) {
      const { execution, place, site, ref } = await at(type, id);
      if (site.guestAccount) return guestProbe('claude', 'identity', (command, args) => place.spawn(ref, command, args));
      if (!execution.profile) throw fault('UNSUPPORTED', '无法读取登录资料');
      return execution.profile(id, sites, place);
    },
  };
}
