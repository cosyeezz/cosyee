import type { AccountRef } from '@cosyee/shared';
import { fault, type AccountSite, type EngineAdapter, type Placement, type SandboxHandle } from '../engine/contract.js';
import type { SandboxClient, SandboxOptions } from '../engine/runtime/sandbox.js';
import { AccountSites, type ClaudeAccounts } from '../engine/adapters/claude/accounts.js';
import { createAgyAdapter } from '../engine/adapters/agy/index.js';
import { kiroSite, spawnKiroLogin } from '../engine/adapters/kirocli/index.js';
import { NamespaceNetworks } from '../egress/network.js';
import { isIsolatedDir } from './isolated.js';
import type { ActiveLogin } from './loginTargets.js';

/** 每次协议独占沙箱，后续读取资料和多条命令复用同一个 Link，不加入会话驱动池。 */
export function loginSandbox(machine: string, sandbox: SandboxOptions | undefined, accounts: ClaudeAccounts) {
  const clients = new WeakMap<ActiveLogin, Promise<SandboxClient>>();
  const claude = new AccountSites({ machine, accounts });
  const denied = async (): Promise<never> => { throw fault('UNSUPPORTED', '登录沙箱不提供会话服务'); };

  function target(type: string, accountId: string) {
    const net = sandbox?.network;
    const login = net instanceof NamespaceNetworks && net.loginTargets.lookup({ machine, type, accountId });
    if (!login || login.route.place !== 'vm' || !login.namespaceId || !isIsolatedDir(login.dir, type))
      throw fault('ACCOUNT_UNAVAILABLE', '虚拟机登录目标不可用');
    return login;
  }

  function placement(t: ActiveLogin, adapter: EngineAdapter, site: () => Promise<AccountSite>) {
    const { type, accountId, namespaceId, lifetime } = t;
    const ref: AccountRef = { machine, type, accountId };
    const check = () => {
      if (lifetime.aborted) throw fault('CANCELLED', '登录已结束');
    };
    async function open() {
      if (!sandbox?.connect) throw fault('UNSUPPORTED', '虚拟机不可用');
      const install = await adapter.guestInstall();
      const spec = await site();
      check();
      const handle: SandboxHandle = await sandbox.host.open({ key: `${type}:${accountId}:${t.generation}:${t.attempt}`,
        type, namespaceId, site: spec, startVm: false });
      const close = () => { void handle.close().catch(() => console.error('[login-sandbox] close-failed')); };
      if (lifetime.aborted) close();
      check();
      lifetime.addEventListener('abort', close, { once: true });
      return sandbox.connect(handle.link, { callTool: denied, api: denied, call: denied }, ref, install, sandbox.vmUse);
    }
    const spawn: Placement['spawn'] = async (_, command, args, options) => {
      check();
      const signal = options?.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime;
      signal.throwIfAborted();
      let client = clients.get(t);
      if (!client) clients.set(t, client = open());
      const service = await client;
      signal.throwIfAborted();
      if (!service.spawn) throw fault('UNSUPPORTED', '虚拟机登录不可用');
      return service.spawn(command, args, { ...options, signal });
    };
    return { resolve: () => ({ mode: 'vm' as const, namespaceId }), spawn, forwardLogin: denied };
  }

  return {
    claude(adapter: EngineAdapter) {
      const at = (id: string) => {
        const t = target('claude', id);
        const site = () => claude.loginSite(id, t.dir);
        return { site, place: placement(t, adapter, site) };
      };
      return {
        async start(id: string, signal: AbortSignal) {
          const { site, place } = at(id);
          const { env, unset } = await site();
          return place.spawn({ machine, type: 'claude', accountId: id }, '/cli/bin/claude', ['auth', 'login', '--claudeai'],
            { env: { ...Object.fromEntries((unset ?? []).map(k => [k, undefined])), ...env }, signal });
        },
        async profile(id: string) { return claude.loginProfile(id, at(id).place); },
      };
    },
    async agy(adapter: EngineAdapter, id: string, signal: AbortSignal) {
      const t = target('agy', id);
      const login = createAgyAdapter({ machine, accounts: { list: () => ({ list: [] }),
        accountFor: key => key === id ? { dir: t.dir, generation: t.generation } : null } });
      return login.spawnLogin(placement(t, adapter, () => login.site(id, 'sandbox')), id, 'agy', signal);
    },
    async kiro(adapter: EngineAdapter, id: string, args: readonly string[], signal: AbortSignal) {
      const t = target('kirocli', id);
      const site = async () => kiroSite({ id, label: '', home: t.dir, state: 'ready', vm: true }, true);
      return spawnKiroLogin({ site }, placement(t, adapter, site), { machine, type: t.type, accountId: id }, args, signal);
    },
  };
}
