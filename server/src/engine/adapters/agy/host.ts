// Antigravity 的宿主投影：账号和定位读旧服务的本地状态，不另存一份，不触发后台探测。额度由驱动自己读。
import type { AgyAccountList } from '@cosyee/shared';
import { isFile } from '../../../cli/process.js';
import { resolveAgy } from '../../../delegate/agy.js';
import { isTesting } from '../../runtime/diagnostic.js';
import type { HostOptions } from '../codex/common/host.js';
import type { Cli } from '../codex/common/rpc.js';

/** guest、placement、takeReminders、onProcReady 原样交给公共适配器；不传 placement 时不能登录 */
export interface AgyHostOptions extends Pick<HostOptions, 'guest' | 'placement' | 'takeReminders' | 'onProcReady'> {
  machine: string;
  accounts: {
    list(opts: { probe: false }): AgyAccountList;
    accountFor(id: string): { dir: string } | null;
  };
  /** 旧账号服务只有构造时的 onChanged，由宿主转成可订阅的形式 */
  watch?(cb: () => void): () => void;
  /** 旧委派会话的绑定，没有记录返回空 */
  legacy?(sessionId: string): { accountId: string; cwd: string; nativeId: string } | null | undefined;
  env?: NodeJS.ProcessEnv;
}

/** 只查文件，不起进程。COSYEE_AGY 指向的文件不存在时返回空 */
export function locateAgy(env: NodeJS.ProcessEnv = process.env): Cli | undefined {
  const bin = resolveAgy(env);
  return bin && isFile(bin) ? { command: bin } : undefined;
}

/** cli 每次读取时重新定位，返回值要原样传给 createAgyAdapter，展开后就固定成当时的结果 */
export function createAgyHost(o: AgyHostOptions): HostOptions {
  // 公共适配器固定要求探测，这里一律改成不探测。当前模式用不了的账号没有目录，不列出
  const list = () => {
    const all = o.accounts.list({ probe: false });
    return { ...all, list: all.list.filter(a => o.accounts.accountFor(a.id)) };
  };
  return {
    machine: o.machine,
    accounts: {
      list,
      accountFor(id) {
        const entry = list().list.find(a => a.id === id);
        if (entry?.disabled && (!isTesting('agy', id) || entry.loggedIn === false)) return null;
        const dir = o.accounts.accountFor(id)?.dir;
        return dir ? { dir } : null;
      },
    },
    get cli() { return locateAgy(o.env); },
    guest: o.guest,
    placement: o.placement,
    takeReminders: o.takeReminders,
    onProcReady: o.onProcReady,
    ...(o.watch && { watchAccounts: o.watch }),
    async legacy(id) {
      const row = o.legacy?.(id);
      return row ? { engine: 'agy', accountId: row.accountId, cwd: row.cwd, nativeId: row.nativeId, kind: 'delegate' } : null;
    },
  };
}
