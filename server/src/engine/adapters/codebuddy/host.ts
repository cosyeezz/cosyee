// CodeBuddy 的宿主投影：账号、定位和额度都读旧服务的本地状态，不另存一份，不触发联网刷新。
import type { AccountRef, CodeBuddyAccountList, EngineAccountInfo, QuotaWindow } from '@cosyee/shared';
import type { CodeBuddyQuota } from './requestUsage.js';
import { codebuddySpawnSpec, isNodeScript, resolveCodeBuddyInfo } from '../../../delegate/codebuddy.js';
import { fault, type GuestInstall } from '../../contract.js';
import type { Account, AdapterOptions } from '../acp/adapter.js';
import type { Cli } from '../acp/rpc.js';

export interface CodeBuddyHostOptions {
  machine: string;
  accounts: {
    list(opts: { probe: false }): CodeBuddyAccountList;
    accountFor(id: string): { dir: string; generation?: number } | null;
    noteQuota(id: string, quota: CodeBuddyQuota, generation: number): void;
  };
  /** 旧账号服务只有构造时的 onChanged，由宿主转成可订阅的形式 */
  watch?(cb: () => void): () => void;
  /** 沙箱安装信息；没有来源时不传 */
  install?(): Promise<GuestInstall>;
  /** 旧委派会话的绑定，没有记录返回空 */
  legacy?(sessionId: string): { accountId: string; cwd: string; nativeId: string } | null | undefined;
  /** 额度快照写入历史账本（不受当前账号代次限制，缺失代次也照记） */
  recordQuotaHistory?(accountId: string, q: CodeBuddyQuota): void;
  env?: NodeJS.ProcessEnv;
}

/** 只查文件，不起进程。.cmd 交给宿主启动时包装，脚本用 Node 直接跑 */
export function locateCodeBuddy(env: NodeJS.ProcessEnv = process.env): Cli | undefined {
  const bin = resolveCodeBuddyInfo(env)?.execPath;
  if (!bin) return;
  if (!isNodeScript(bin)) return { command: bin };
  const { command, args } = codebuddySpawnSpec(bin, []);
  return { command, args };
}

export function createCodeBuddyHost(o: CodeBuddyHostOptions): AdapterOptions {
  const list = () => o.accounts.list({ probe: false }).list;
  return {
    machine: o.machine,
    async accounts(): Promise<Account[]> {
      return list().map(a => {
        // 停用、正在登录、凭据与账号不符时旧服务都不给目录
        const home = o.accounts.accountFor(a.id)?.dir;
        const state: EngineAccountInfo['state'] = a.disabled ? 'disabled'
          : a.loggedIn === null ? 'unknown'
            : a.loggedIn && home ? 'ready' : 'auth-required';
        return { id: a.id, label: a.label || a.nickname || a.id, home: home ?? '', state,
          isDefault: a.active, groupLabel: 'CodeBuddy', icon: 'codebuddy' };
      });
    },
    ...(o.watch && { watchAccounts: o.watch }),
    async locate() { return locateCodeBuddy(o.env); },
    async install() {
      if (!o.install) throw fault('ENGINE_UNAVAILABLE', '没有 CodeBuddy 的沙箱安装信息');
      return o.install();
    },
    async legacy(id) {
      const row = o.legacy?.(id);
      return row ? { native: { kind: 'acp', id: row.nativeId }, accountId: row.accountId, cwd: row.cwd, kind: 'delegate' } : null;
    },
    async quota(ref: AccountRef): Promise<QuotaWindow[] | null> {
      const seen = list().find(a => a.id === ref.accountId)?.quota;
      if (!seen?.length) return null;
      return seen.map(q => ({ id: q.model, label: q.model, usedPercent: q.percent,
        ...(q.resetAt !== null && { resetsAt: q.resetAt }) }));
    },
    accountGeneration(ref) {
      return o.accounts.accountFor(ref.accountId)?.generation;
    },
    observeQuota(ref, window, generation) {
      if (window.usedPercent === null) return;
      const q: CodeBuddyQuota = { model: window.id, percent: window.usedPercent, resetAt: window.resetsAt ?? null };
      o.recordQuotaHistory?.(ref.accountId, q);
      // 更新“当前额度”必须带进程创建时捕获的代次；代次缺失时不写当前额度，只记历史账本。
      if (generation !== undefined) o.accounts.noteQuota(ref.accountId, q, generation);
    },
  };
}
