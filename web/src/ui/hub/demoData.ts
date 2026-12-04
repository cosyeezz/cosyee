// 中枢视图的演示数据（后端「前台 / Worker」尚未接入，先用稿里的定稿数据撑起界面）。
// 接入后端时替换这里的 ITEMS 与 HubFlow 里的示例流，组件的 props 不变。
export type ItemState = 'attention' | 'running' | 'done' | 'failed';

export interface HubItem {
  id: number;
  title: string;
  machine: string;
  state: ItemState;
  meta: string;
  parent?: string;
}

export const ITEMS: HubItem[] = [
  { id: 12, title: '退款接口幂等', machine: '本机', state: 'attention', meta: '等你决定', parent: '支付重构' },
  { id: 9, title: '登录页重构', machine: 'mac-mini', state: 'attention', meta: '1 处偏差' },
  { id: 14, title: '退货单导出 CSV', machine: '本机', state: 'running', meta: '4 分钟' },
  { id: 15, title: 'iOS 构建签名', machine: 'mac-mini', state: 'running', meta: '11 分钟' },
  { id: 16, title: '升级 vite 到 8', machine: 'build-box', state: 'running', meta: '2 分钟' },
  { id: 17, title: '账本按周汇总', machine: '本机', state: 'running', meta: '排队中' },
  { id: 18, title: '对齐 tailscale 版本', machine: 'nas', state: 'running', meta: '机器离线 · 等待送达' },
  { id: 13, title: 'nightly 失败排查', machine: 'build-box', state: 'done', meta: '6 分钟前' },
  { id: 11, title: '设置页溢出修复', machine: '本机', state: 'done', meta: '1 小时前' },
  { id: 8, title: '翻译换号', machine: '本机', state: 'failed', meta: '测试 2 项失败' },
];

export function itemCounts(items: readonly HubItem[] = ITEMS) {
  const by = (s: ItemState) => items.filter((i) => i.state === s).length;
  return { attention: by('attention'), running: by('running'), done: by('done'), failed: by('failed') };
}

export const STATE_LABEL: Record<ItemState, string> = {
  attention: '等你决定',
  running: '进行中',
  done: '已完成',
  failed: '失败',
};

/** 待处理用 dot-attention（强调色在深色下是暖白，不够醒目） */
export function dotProps(s: ItemState) {
  if (s === 'attention') return { color: 'var(--dot-attention)' } as const;
  return { tone: s === 'running' ? 'ok' : s === 'failed' ? 'danger' : 'muted' } as const;
}
