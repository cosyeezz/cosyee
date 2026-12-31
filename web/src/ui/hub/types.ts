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
  /** 宿主快照明确标记能否补充；演示数据可省略。 */
  canReply?: boolean;
  /** 列表行的副标题：等你决定 / 4 分钟 / 排队中… */
  meta: string;
  parent?: string;
  agent?: string;
  elapsed?: string;
  report?: ItemReport;
  /** 所属工作空间名称 */
  project?: string;
  /** 多会话任务的进度数据；没有时详情按旧的交付报告显示 */
  task?: TaskDetail;
  /** 最近更新时间（毫秒），同组内倒序 */
  updatedAt?: number;
}

// 只控制真实入口的展示，写入仍由宿主按当前阶段核验。
export function canSupplement(item: HubItem): boolean {
  return item.state !== 'done' && item.canReply === true;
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
  | { kind: 'front'; key: string; text?: string; waiting?: boolean; receipts?: ReceiptData[] }
  | { kind: 'choose'; key: string; question: string; candidates: { id: number; title: string }[] }
  | { kind: 'result'; key: string; itemId: number }
  | RouteEntry
  | MatchEntry
  | IntentEntry
  | DecideEntry
  | DeliverEntry
  | { kind: 'notice'; key: string; tone: 'info' | 'ok' | 'warn'; text: string; itemId?: number };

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

/* ───────── 任务协作 ───────── */

/** 演示同步受理；真实入口等到拿到完整快照才清空草稿。 */
export type HubSubmission = void | Promise<boolean>;
export function afterAccepted(result: HubSubmission, accept: () => void): HubSubmission {
  if (result) return result.then(ok => { if (ok) accept(); return ok; }, () => false);
  accept();
}

/** 发给谁：自动匹配 / 直接回复某个任务 / 手选工作空间新建 */
export type SendTarget = { kind: 'auto' } | { kind: 'task'; itemId: number } | { kind: 'new'; workspaceId: string };

export interface Workspace {
  id: string;
  name: string;
  path: string;
  description: string;
  aliases: string[];
  disabled: boolean;
  lastUsed: string;
}

/** settled 是处理后的一行结果；有值时卡片收成一行 */
interface PanelEntry {
  key: string;
  settled?: string;
}
export type RouteTarget = Exclude<SendTarget, { kind: 'auto' }>;
export interface RouteEntry {
  kind: 'route';
  key: string;
  settled?: never; // 兼容演示卡片判别，真实路由由服务端换版或替换。
  text: string;
  signal: 'new' | 'supplement';
  workspaceIds: string[];
  taskIds: number[];
  selected?: RouteTarget;
  frozen?: boolean;
}

export function routeChoices(entry: RouteEntry, items: readonly HubItem[], workspaces: readonly Workspace[]) {
  const spaces = new Set(entry.workspaceIds);
  const tasks = new Set(entry.taskIds);
  const choices: { target: RouteTarget; label: string; selected: boolean }[] = [];
  for (const w of workspaces) {
    if (!w.disabled && spaces.has(w.id)) choices.push({ target: { kind: 'new', workspaceId: w.id },
      label: `新建任务 · ${w.name}`, selected: entry.selected?.kind === 'new' && entry.selected.workspaceId === w.id });
  }
  for (const i of items) {
    if (canSupplement(i) && tasks.has(i.id)) choices.push({ target: { kind: 'task', itemId: i.id },
      label: `补充 #${i.id} ${i.title}`, selected: entry.selected?.kind === 'task' && entry.selected.itemId === i.id });
  }
  return choices;
}

/** 匹配有把握：倒计时到自动派发 */
export interface MatchEntry extends PanelEntry {
  kind: 'match';
  text: string;
  /** 把握分 0–100 */
  confidence: number;
  seconds: number;
  /** 不填表示新建任务 */
  itemId?: number;
  workspaceId: string;
}
/** 意图确认：只讲效果和影响，倒计时到自动确认 */
export interface IntentEntry extends PanelEntry {
  kind: 'intent';
  itemId: number;
  goal: string;
  effects: string[];
  seconds: number;
}
export interface DecideOption {
  id: string;
  label: string;
  effect: string;
  danger?: boolean;
}
/** 必须由用户决定：没有倒计时，完整展示服务端选项 */
export interface DecideEntry extends PanelEntry {
  kind: 'decide';
  itemId: number;
  question: string;
  options: DecideOption[];
}
export interface DeliverEntry extends PanelEntry {
  kind: 'deliver';
  mergeAvailable?: false; // 缺省沿用可合并的交付卡。
  itemId: number;
  summary: string;
  /** 选「合并并提交」时会一起推送的其他任务 */
  alsoPushed: string[];
  unverified: string[];
  /** 执行中替用户做的选择 */
  choices: string[];
}

export type StageId = 'intent' | 'plan' | 'frame' | 'build' | 'test' | 'merge' | 'deliver';
export type BlockState = 'waiting' | 'building' | 'testing' | 'returned' | 'blocked' | 'paused' | 'queued' | 'merged';
export type MemberRole = 'analyst' | 'architect' | 'developer' | 'tester' | 'merger';
export type MemberStatus = 'working' | 'waiting' | 'stuck' | 'ended';

export interface TaskBlock {
  id: string;
  title: string;
  state: BlockState;
  /** 依赖的块 id */
  deps: string[];
  files: string[];
  /** 成员 id */
  owner?: string;
  note?: string;
  returns?: number;
  independentTest?: boolean;
}
export interface TaskMember {
  id: string;
  name: string;
  role: MemberRole;
  tier: 'A' | 'B' | 'C' | 'J';
  status: MemberStatus;
  blockId?: string;
  doing: string;
}
/** 架构图方块；x / y 是网格列、行 */
export interface ArchModule {
  id: string;
  name: string;
  x: number;
  y: number;
  change: 'none' | 'changed' | 'new';
}
export interface ArchRevision {
  version: number;
  what: string;
  why: string;
  affects: string[];
  meaningChanged: boolean;
  see: string;
}
export interface MemberMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  at: string;
}
export interface TaskDetail {
  stage: StageId;
  skipped?: StageId[];
  blocks: TaskBlock[];
  members: TaskMember[];
  modules: ArchModule[];
  edges: { from: string; to: string }[];
  revisions: ArchRevision[];
  messages: MemberMessage[];
  log: { at: string; text: string }[];
}

export type DeliverOp = 'merge' | 'merge-push' | 'revise' | 'abandon';
export type HubAction =
  | { type: 'route'; key: string; op: 'pick'; target: RouteTarget }
  | { type: 'route'; key: string; op: 'confirm' }
  /** pick 的 itemId 为 null 表示新建 */
  | { type: 'match'; key: string; op: 'confirm' | 'pick'; itemId?: number | null }
  | { type: 'intent'; key: string; op: 'confirm' | 'correct'; text?: string }
  | { type: 'decide'; key: string; optionId: string }
  | { type: 'deliver'; key: string; op: DeliverOp; text?: string }
  | { type: 'workspace'; id: string; patch: Partial<Workspace> };

/** 任务详情的页签 */
export type TaskTab = 'progress' | 'arch' | 'members';

export const STAGES: { id: StageId; label: string }[] = [
  { id: 'intent', label: '意图' },
  { id: 'plan', label: '方案' },
  { id: 'frame', label: '框架' },
  { id: 'build', label: '开发' },
  { id: 'test', label: '测试' },
  { id: 'merge', label: '合入' },
  { id: 'deliver', label: '交付' },
];
export const BLOCK_LABEL: Record<BlockState, string> = {
  waiting: '等待前面完成',
  building: '开发中',
  testing: '测试中',
  returned: '测试退回，修改中',
  blocked: '等架构调整',
  paused: '已停下，同步主干',
  queued: '排队合入',
  merged: '已合入',
};
export const ROLE_LABEL: Record<MemberRole, string> = {
  analyst: '分析',
  architect: '架构',
  developer: '开发',
  tester: '测试',
  merger: '合并代理',
};
export const MEMBER_LABEL: Record<MemberStatus, string> = {
  working: '工作中',
  waiting: '等待',
  stuck: '卡住了',
  ended: '已结束',
};

const ORDER: Record<ItemState, number> = { attention: 0, failed: 0, running: 1, done: 2 };
/** 等你回复 > 进行中 > 最近完成，组内按最近更新倒序 */
export function sortItems(items: readonly HubItem[]): HubItem[] {
  return [...items].sort((a, b) => ORDER[a.state] - ORDER[b.state] || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}
