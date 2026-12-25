// 从别处（登录框、断网提示、账号详情）跳到「虚拟机与网络」，并定位到要选网络的账号。MainApp 收下事件后打开面板。
import { topologyMemberKey } from '@cosyee/shared';

export const NETWORK_OPEN_EVENT = 'cosyee:network-open';

/** cosyee:network-open 事件的 detail */
export interface NetworkOpenDetail {
  /** 要定位的账号（topologyMemberKey）；不传只打开面板 */
  member?: string;
}

/** 服务端说明账号没选网络的文案都带这四个字 */
export const needsNetwork = (reason: string | null | undefined): boolean => !!reason?.includes('选择网络');

export function openNetworkPanel(account?: { type: string; accountId: string }): void {
  const detail: NetworkOpenDetail = account ? { member: topologyMemberKey({ kind: 'account', ...account }) } : {};
  window.dispatchEvent(new CustomEvent<NetworkOpenDetail>(NETWORK_OPEN_EVENT, { detail }));
}
