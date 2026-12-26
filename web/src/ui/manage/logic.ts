// 账号管理页纯逻辑：全部基于 @cosyee/shared 常量与 AccountCapabilities，不按引擎名硬编码分支。
import {
  ACCOUNT_KIND_CONTINUITY,
  ACCOUNT_KINDS,
  type AccountCapabilities,
  type AccountKind,
  type AccountLoginMethodSpec,
  type AccountPlace,
  type LoginFlowStatus,
  type ManagedAccountView,
  type Route,
  type TopologyNode,
} from '@cosyee/shared';
import { apiHost } from '../sidebar/accountParts';

const KIND_TITLE_MAP: Readonly<Record<AccountKind, string>> = {
  claude: 'Claude 订阅',
  api: 'API',
  kiro: 'Kiro',
  agy: 'Antigravity',
  codex: 'Codex',
  pi: 'Pi',
  codebuddy: 'CodeBuddy',
  dsh: 'DeepSeek',
};

export const KINDS: readonly { kind: AccountKind; title: string }[] = ACCOUNT_KINDS.map((kind) => ({
  kind,
  title: KIND_TITLE_MAP[kind],
}));

export const kindTitle = (kind: AccountKind): string => KIND_TITLE_MAP[kind];

export function nextChoiceIndex(key: string, index: number, count: number): number | undefined {
  switch (key) {
    case 'ArrowRight': case 'ArrowDown': return (index + 1) % count;
    case 'ArrowLeft': case 'ArrowUp': return (index + count - 1) % count;
    case 'Home': return 0;
    case 'End': return count - 1;
  }
}

export const HOST_ROUTE: Route = { place: 'host' };
export const VM_DIRECT_ROUTE: Route = { place: 'vm', via: 'direct' };

export function effectiveRoute(account: Pick<ManagedAccountView, 'place' | 'route'>): Route {
  if (account.route) return account.route;
  if (account.place === 'vm') return { place: 'vm', via: 'unset' };
  return HOST_ROUTE;
}

export const nodeOf = (route: Route, nodes: readonly TopologyNode[]) =>
  route.place === 'vm' && route.via === 'node' ? nodes.find((n) => n.id === route.nodeId) : undefined;

export function routeLabel(route: Route, nodes: readonly TopologyNode[]): string {
  if (route.place === 'host') return '本机';
  if (route.via === 'direct') return '虚拟机 · 直连';
  if (route.via === 'unset') return '虚拟机 · 未选网络';
  return `虚拟机 · ${nodeOf(route, nodes)?.name ?? '节点已删除'}`;
}

export function placeLabel(place: AccountPlace): string {
  return place === 'host' ? '本机' : '虚拟机';
}

export function sameRoute(a: Route, b: Route): boolean {
  if (a.place !== b.place) return false;
  if (a.place === 'host' || b.place === 'host') return true;
  if (a.via !== b.via) return false;
  if (a.via === 'node' && b.via === 'node') return a.nodeId === b.nodeId;
  return true;
}

/** 本机和虚拟机各有各的登录；同在虚拟机里换连接方式不影响登录 */
export const needsRelogin = (from: Route, to: Route) => from.place !== to.place;

/** 换位置确认框的旧会话接续说明，严格读取 ACCOUNT_KIND_CONTINUITY */
export function relocateContinuityText(kind: AccountKind): string {
  return ACCOUNT_KIND_CONTINUITY[kind] === 'native'
    ? '要在目标处重新登录一次；旧会话会直接接着聊；完成前旧登录保留。'
    : '要在目标处重新登录一次；旧会话会用整理好的说明接着聊、细节会少；完成前旧登录保留。';
}

/** 根据能力判断某个位置下可用的登录方式 */
export function methodsForPlace(
  capabilities: AccountCapabilities | undefined,
  place: AccountPlace,
): readonly AccountLoginMethodSpec[] {
  if (!capabilities) return [];
  return capabilities.loginMethods.filter((m) => m.places.includes(place));
}

/** 本机默认账号是否被禁止迁移到其他位置，返回不可迁的原因 */
export function moveLocalDefaultBlockReason(
  account: Pick<ManagedAccountView, 'id' | 'place' | 'capabilities'>,
  targetPlace: AccountPlace,
): string | null {
  const fromPlace: AccountPlace = account.place ?? 'host';
  if (fromPlace === targetPlace) return null;
  if (account.id === 'default' && fromPlace === 'host' && !account.capabilities.canMoveLocalDefault) {
    return '本机默认账号暂不支持迁移到虚拟机，请在虚拟机里直接新增账号';
  }
  return null;
}

/** 流程是否仍在进行中（非终态） */
export function isFlowActive(status: LoginFlowStatus): boolean {
  return status !== 'done' && status !== 'failed';
}

export interface NameSource {
  email?: string;
  displayName?: string;
  baseUrl?: string;
  key?: string;
}

/** 邮箱 → 显示名 → 服务地址加 Key 末四位 → 类型加序号 */
export function defaultName(kind: AccountKind, from: NameSource, existing: readonly string[]): string {
  const known = from.email?.trim() || from.displayName?.trim();
  if (known) return known;
  const key = from.key?.trim();
  if (key) return `${from.baseUrl?.trim() ? apiHost(from.baseUrl.trim()) : kindTitle(kind)} · ${key.slice(-4)}`;
  let n = 1;
  while (existing.includes(`${kindTitle(kind)} ${n}`)) n += 1;
  return `${kindTitle(kind)} ${n}`;
}

export const usersOf = (accounts: readonly ManagedAccountView[], nodeId: string) =>
  accounts.filter((a) => {
    const r = effectiveRoute(a);
    return r.place === 'vm' && r.via === 'node' && r.nodeId === nodeId;
  });

export const FLOW_STATUS_TEXT: Readonly<Record<LoginFlowStatus, string>> = {
  'need-vm': '等待安装虚拟机',
  installing: '正在安装虚拟机',
  'install-failed': '虚拟机没有装好',
  restart: '等待重启电脑',
  preparing: '正在准备登录环境',
  'node-down': '节点连不上',
  waiting: '等待完成登录',
  duplicate: '发现重复账号，等待确认',
  done: '已完成',
  failed: '登录失败',
};

/** 尝试从 waiting.progress 文案中提取 0~1 的进度值 */
export function parseProgressRatio(text?: string | null): number | undefined {
  if (!text) return undefined;
  const match = /(\d{1,3})\s*%/.exec(text);
  if (!match) return undefined;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct)) return undefined;
  return Math.max(0, Math.min(1, pct / 100));
}

/* ───── 线路图布局 ───── */

export interface MapAccountItem {
  id: string;
  kind: AccountKind;
  title: string;
  route: Route;
}

export interface MapItem {
  key: string;
  y: number;
  label: string;
  ids: string[];
}

export interface MapLayout {
  height: number;
  accounts: { account: MapAccountItem; y: number }[];
  places: (MapItem & { place: AccountPlace })[];
  exits: (MapItem & { node?: TopologyNode; local: boolean; unset: boolean })[];
}

export const MAP_ROW = 34;

/** 账号按「本机 → 虚拟机直连 → 各节点 → 未选网络」排好，运行位置和出口放在各自账号的中间，线不会交叉 */
export function layoutMap(accounts: readonly MapAccountItem[], nodes: readonly TopologyNode[]): MapLayout {
  const rank = (r: Route) => {
    if (r.place === 'host') return 0;
    if (r.via === 'direct') return 1;
    if (r.via === 'unset') return 2 + nodes.length;
    const idx = nodes.findIndex((n) => n.id === r.nodeId);
    return idx >= 0 ? 2 + idx : 2 + nodes.length + 1;
  };
  const sorted = [...accounts].sort((a, b) => rank(a.route) - rank(b.route));
  const rows = sorted.map((account, i) => ({ account, y: (i + 0.5) * MAP_ROW }));
  const group = (keyOf: (a: MapAccountItem) => string) => {
    const map = new Map<string, typeof rows>();
    for (const r of rows) {
      const k = keyOf(r.account);
      map.set(k, [...(map.get(k) ?? []), r]);
    }
    return [...map].map(([key, rs]) => ({
      key,
      y: (rs[0].y + rs[rs.length - 1].y) / 2,
      ids: rs.map((r) => r.account.id),
      route: rs[0].account.route,
    }));
  };
  return {
    height: rows.length * MAP_ROW,
    accounts: rows,
    places: group((a) => a.route.place).map((g) => ({
      ...g,
      place: g.route.place,
      label: placeLabel(g.route.place),
    })),
    exits: group((a) => {
      if (a.route.place === 'host' || a.route.via === 'direct') return '';
      if (a.route.via === 'unset') return '__unset__';
      return a.route.nodeId;
    }).map((g) => {
      const local = g.key === '';
      const unset = g.key === '__unset__';
      const node = local || unset ? undefined : nodeOf(g.route, nodes);
      return {
        ...g,
        node,
        local,
        unset,
        label: local ? '本机网络' : unset ? '未选网络' : node?.name ?? '节点已删除',
      };
    }),
  };
}
