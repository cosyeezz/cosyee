// DeepSeek Harness 的宿主投影：账号、定位和余额都读旧服务的本地状态，不另存一份，不触发联网刷新。
import type { AccountRef, DshAccountList, DshQuota, EngineAccountInfo, QuotaWindow } from '@cosyee/shared';
import { fault, type GuestInstall } from '../../contract.js';
import type { Account, AdapterOptions } from '../acp/adapter.js';
import type { Cli } from '../acp/rpc.js';

export interface DshHostOptions {
  machine: string;
  accounts: {
    list(opts: { probe: false }): DshAccountList;
    accountFor(id: string): { dir: string } | null;
    quotaSnapshots(): { id: string; quota: DshQuota }[];
  };
  /** 旧账号服务只有构造时的 onChanged，由宿主转成可订阅的形式 */
  watch?(cb: () => void): () => void;
  /** 沙箱安装信息；没有来源时不传 */
  install?(): Promise<GuestInstall>;
  /** 旧委派会话的绑定，没有记录返回空 */
  legacy?(sessionId: string): { accountId: string; cwd: string; nativeId: string; parent?: { sessionId?: string; taskId?: string } } | null | undefined;
  locate(env?: NodeJS.ProcessEnv): Pick<Cli, 'command' | 'args' | 'version'> | undefined;
  env?: NodeJS.ProcessEnv;
}

export function createDshHost(o: DshHostOptions): AdapterOptions {
  return {
    machine: o.machine,
    async accounts(): Promise<Account[]> {
      return o.accounts.list({ probe: false }).list.map(a => {
        const home = a.loggedIn === false ? '' : o.accounts.accountFor(a.id)?.dir;
        const state: EngineAccountInfo['state'] = a.disabled ? 'disabled'
          : a.loggedIn === null ? 'unknown'
            : a.loggedIn && home ? 'ready' : 'auth-required';
        return { id: a.id, label: a.label || a.email || a.id, home: home ?? '', state, isDefault: a.active,
          ...(a.authMode && { group: a.authMode }), groupLabel: 'DeepSeek', icon: 'dsh' };
      });
    },
    ...(o.watch && { watchAccounts: o.watch }),
    async locate() { return o.locate(o.env); },
    async install() {
      if (!o.install) throw fault('ENGINE_UNAVAILABLE', '没有 DeepSeek Harness 的沙箱安装信息');
      return o.install();
    },
    async legacy(id) {
      const row = o.legacy?.(id);
      return row ? { native: { kind: 'acp', id: row.nativeId }, accountId: row.accountId, cwd: row.cwd, parent: row.parent, kind: 'delegate' } : null;
    },
    async quota(ref: AccountRef): Promise<QuotaWindow[] | null> {
      const wallets = o.accounts.quotaSnapshots().find(a => a.id === ref.accountId)?.quota.wallets;
      if (!wallets?.length) return null;
      return wallets.map(w => ({ id: 'wallet:' + w.currency, label: w.currency, usedPercent: null,
        remaining: { unit: w.currency.toLowerCase(), value: w.total } }));
    },
  };
}
