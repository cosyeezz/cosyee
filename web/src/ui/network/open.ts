import { accountTarget, openManage } from '../manage/open';

/** 服务端说明账号没选网络的文案都带这四个字 */
export const needsNetwork = (reason: string | null | undefined): boolean => !!reason?.includes('选择网络');

export function openNetworkPanel(account?: { type: string; accountId: string }): void {
  openManage(account ? accountTarget(account) : { initialTab: 'nodes' });
}
