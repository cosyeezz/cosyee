// 管家视图的数据形状。界面只按这些类型渲染，数据由后端（前台 / 调度 / 事项表）提供。
export type ItemState = 'attention' | 'running' | 'done' | 'failed';

/** 交付报告：Worker 按固定字段交付，有才显示 */
export interface ItemReport {
  conclusion?: string;
  decision?: { q: string; options: string[] };
  deviation?: string;
  risk?: string;
  actions?: string;
  verify?: string;
  /** 调度注入的历史，一行说明来源 */
  history?: string;
  files?: { path: string; diff?: string }[];
  /** 过程摘要，如「31 次工具调用」 */
  process?: string;
}

export interface HubItem {
  id: number;
  title: string;
  machine: string;
  state: ItemState;
  /** 列表行的副标题：等你决定 / 4 分钟 / 排队中… */
  meta: string;
  parent?: string;
  agent?: string;
  elapsed?: string;
  report?: ItemReport;
}

export interface ReceiptData {
  id?: number;
  title: string;
  machine?: string;
  how: string;
}

/** 会话流里的一条 */
export type FlowEntry =
  | { kind: 'user'; key: string; text: string }
  | { kind: 'front'; key: string; text?: string; receipts?: ReceiptData[] }
  | { kind: 'choose'; key: string; question: string; candidates: { id: number; title: string }[] }
  | { kind: 'result'; key: string; itemId: number };

export function itemCounts(items: readonly HubItem[]) {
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
