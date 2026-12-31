// DeepSeek Harness 的宿主投影：账号、定位和余额都读旧服务的本地状态，不另存一份，不触发联网刷新。
import type { DshAccountList, EngineAccountInfo } from '@cosyee/shared';
import { fault, type GuestInstall } from '../../contract.js';
import type { Account, AdapterOptions } from '../acp/adapter.js';
import type { Cli } from '../acp/rpc.js';

export interface DshHostOptions {
  machine: string;
  accounts: {
    list(opts: { probe: false }): DshAccountList;
    accountFor(id: string): { dir: string; guest?: Account['guest'] } | null;
  };
  /** 旧账号服务只有构造时的 onChanged，由宿主转成可订阅的形式 */
  watch?(cb: () => void): () => void;
  /** 沙箱安装信息；没有来源时不传 */
  install?(): Promise<GuestInstall>;
  locate(env?: NodeJS.ProcessEnv): Pick<Cli, 'command' | 'args' | 'version'> | undefined;
  env?: NodeJS.ProcessEnv;
}

export function createDshHost(o: DshHostOptions): AdapterOptions {
  return {
    machine: o.machine,
    async accounts(): Promise<Account[]> {
      return o.accounts.list({ probe: false }).list.map(a => {
        const ref = a.loggedIn === false ? null : o.accounts.accountFor(a.id);
        const home = ref?.dir;
        const state: EngineAccountInfo['state'] = a.disabled ? 'disabled'
          : a.loggedIn === null ? 'unknown'
            : a.loggedIn && home ? 'ready' : 'auth-required';
        return { id: a.id, label: a.label || a.email || a.id, home: home ?? '', ...(ref?.guest && { guest: ref.guest, api: true }), state, isDefault: a.active,
          ...(a.authMode && { group: a.authMode }), groupLabel: 'DeepSeek', icon: 'dsh' };
      });
    },
    ...(o.watch && { watchAccounts: o.watch }),
    async locate() { return o.locate(o.env); },
    async install() {
      if (!o.install) throw fault('ENGINE_UNAVAILABLE', '没有 DeepSeek Harness 的沙箱安装信息');
      return o.install();
    },
  };
}
