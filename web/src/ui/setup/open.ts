// 账号还不能运行时，从提示一键跳到补齐那一项的地方。
import { accountTarget, openManage } from '../manage/open';
import type { SetupIssue, SetupNeed } from '@cosyee/shared';
import { openNetworkPanel } from '../network/open';

export const PLACEMENT_OPEN_EVENT = 'cosyee:placement-open';

/** 账号页的定位目标 */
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
  if (need === 'vm') return openManage({ initialTab: 'vm' });
  if (need === 'network') return openNetworkPanel(accountId ? { type, accountId } : undefined);
  if (need === 'engine') return void window.dispatchEvent(new CustomEvent(PLACEMENT_OPEN_EVENT));
  openManage(accountTarget({ type, accountId, install: need === 'install' }));
}
