// DeepSeek Harness 的宿主投影：账号、定位和余额都读旧服务的本地状态，不另存一份，不触发联网刷新。
import type { AccountRef, EngineAccountInfo, QuotaWindow } from '@cosyee/shared';
import type { DshAccounts } from '../../../accounts/dsh.js';
import { readDshVersion, resolveDshInfo, resolveDshNodeDetailed } from '../../../delegate/dsh.js';
import { fault, type GuestInstall } from '../../contract.js';
import type { Account, AdapterOptions } from '../acp/adapter.js';
import type { Cli } from '../acp/rpc.js';

export interface DshHostOptions {
  machine: string;
  accounts: Pick<DshAccounts, 'list' | 'accountFor' | 'quotaSnapshots'>;
  /** 旧账号服务只有构造时的 onChanged，由宿主转成可订阅的形式 */
  watch?(cb: () => void): () => void;
  /** 沙箱安装信息；没有来源时不传 */
  install?(): Promise<GuestInstall>;
  /** 旧委派会话的绑定，没有记录返回空 */
  legacy?(sessionId: string): { accountId: string; cwd: string; nativeId: string; parent?: { sessionId?: string; taskId?: string } } | null | undefined;
  env?: NodeJS.ProcessEnv;
}

/** 首次会同步探测候选 Node 的版本，之后有缓存。没有兼容的 Node 时报出版本要求 */
export function locateDsh(env: NodeJS.ProcessEnv = process.env): Cli | undefined {
  const bin = resolveDshInfo(env)?.binJs;
  if (!bin) return;
  const node = resolveDshNodeDetailed(bin, env);
  if (!node.ok) throw fault('ENGINE_UNAVAILABLE', node.error ?? 'DeepSeek Harness 需要兼容的 Node.js');
  const version = readDshVersion(bin);
  return { command: node.node, args: [bin], ...(version && { version }) };
}

export function createDshHost(o: DshHostOptions): AdapterOptions {
  return {
    machine: o.machine,
    async accounts(): Promise<Account[]> {
      return o.accounts.list({ probe: false }).list.map(a => {
        const home = o.accounts.accountFor(a.id)?.dir;
        const state: EngineAccountInfo['state'] = a.disabled ? 'disabled'
          : a.loggedIn === null ? 'unknown'
            : a.loggedIn && home ? 'ready' : 'auth-required';
        return { id: a.id, label: a.label || a.email || a.id, home: home ?? '', state, isDefault: a.active,
          ...(a.authMode && { group: a.authMode }), groupLabel: 'DeepSeek', icon: 'dsh' };
      });
    },
    ...(o.watch && { watchAccounts: o.watch }),
    async locate() { return locateDsh(o.env); },
    async install() {
      if (!o.install) throw fault('ENGINE_UNAVAILABLE', '没有 DeepSeek Harness 的沙箱安装信息');
      return o.install();
    },
    async legacy(id) {
      const row = o.legacy?.(id);
      return row ? { native: { kind: 'acp', id: row.nativeId }, accountId: row.accountId, cwd: row.cwd, kind: 'delegate',
        ...(row.parent && { parent: row.parent }) } : null;
    },
    async quota(ref: AccountRef): Promise<QuotaWindow[] | null> {
      const wallets = o.accounts.quotaSnapshots().find(a => a.id === ref.accountId)?.quota.wallets;
      if (!wallets?.length) return null;
      return wallets.map(w => ({ id: 'wallet:' + w.currency, label: w.currency, usedPercent: null,
        remaining: { unit: w.currency.toLowerCase(), value: w.total } }));
    },
  };
}
