// 账号还不能运行时，从提示一键跳到补齐那一项的地方。
// 网络 / 虚拟机 →「虚拟机与网络」；登录 / 账号 / 安装 → 账号管理对应分组；引擎打不开 → 设置里的运行位置。
import type { SetupIssue, SetupNeed } from '@cosyee/shared';
import { openNetworkPanel } from '../network/open';

export const ACCOUNTS_OPEN_EVENT = 'cosyee:accounts-open';
export const PLACEMENT_OPEN_EVENT = 'cosyee:placement-open';

/** cosyee:accounts-open 事件的 detail：打开后要定位到哪里 */
export interface AccountsFocus {
  /** 引擎类型：claude / kirocli / codex … */
  type: string;
  accountId?: string;
  /** 是来装 CLI 的：分组里给出安装按钮 */
  install?: boolean;
}

export const SETUP_ACTION: Record<SetupNeed, string> = {
  engine: '查看运行位置',
  account: '管理账号',
  login: '去登录',
  network: '去选择网络',
  vm: '查看虚拟机',
  install: '去安装',
};

export function openSetup({ need, type, accountId }: SetupIssue): void {
  if (need === 'network' || need === 'vm') return openNetworkPanel(accountId ? { type, accountId } : undefined);
  if (need === 'engine') return void window.dispatchEvent(new CustomEvent(PLACEMENT_OPEN_EVENT));
  const detail: AccountsFocus = { type, ...(accountId ? { accountId } : {}), ...(need === 'install' ? { install: true } : {}) };
  window.dispatchEvent(new CustomEvent<AccountsFocus>(ACCOUNTS_OPEN_EVENT, { detail }));
}
