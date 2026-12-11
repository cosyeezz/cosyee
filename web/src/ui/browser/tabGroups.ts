// 页签按归属分组、状态文案、移交目标排序：纯函数，页签栏（BrowserTabs）和本机窄栏的页签列表（BrowserStrip）共用。
import type { BrowserPin, BrowserStateMsg, BrowserTabOwner, BrowserTransferTarget } from '@cosyee/shared';
import type { StreamTab } from './useBrowserStream';

const USER_CALLER = 'main';

/** 没有归属信息的页签算用户的 */
export function isUserOwner(o: BrowserTabOwner | null | undefined): boolean {
  return !o || o.kind === 'user';
}

/** 归属短名：超出 max 个字省略（完整名放 title） */
export function ownerShort(o: BrowserTabOwner | null | undefined, max = 10): string {
  if (isUserOwner(o)) return '你';
  const label = (o!.label || (o!.kind === 'delegate' ? '子代理' : '会话')).trim();
  const chars = [...label];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : label;
}

export interface TabGroup {
  /** 归属调用方；用户组为 main */
  key: string;
  owner: BrowserTabOwner | null;
  /** 组标签：用户组为空串（不显示），当前会话为「本会话」 */
  label: string;
  /** 完整归属名（title） */
  full: string;
  /** 当前会话的组 */
  current: boolean;
  /** 组内有页签 3 秒内有 AI 指令 */
  ai: boolean;
  tabs: StreamTab[];
}

export interface GroupedTabs {
  pinned: { pin: BrowserPin; tab: StreamTab | null }[];
  groups: TabGroup[];
}

/**
 * 页签栏顺序：固定 → 用户 → 当前会话 → 其他代理（按各自第一张页签在浏览器里的先后），组内保持浏览器顺序。
 * 固定只对用户页签：固定所指的页签已归别人时，照常留在归属组里，固定位显示为待重开。
 */
export function groupTabs(tabs: StreamTab[], pins: BrowserPin[], sessionId?: string | null): GroupedTabs {
  const byId = new Map(tabs.filter((t) => isUserOwner(t.owner)).map((t) => [t.targetId, t]));
  const pinned = pins.map((pin) => ({ pin, tab: (pin.targetId && byId.get(pin.targetId)) || null }));
  const taken = new Set(pinned.flatMap((p) => (p.tab ? [p.tab.targetId] : [])));
  const map = new Map<string, TabGroup>();
  for (const t of tabs) {
    if (taken.has(t.targetId)) continue;
    const user = isUserOwner(t.owner);
    const key = user ? USER_CALLER : t.owner!.caller;
    let g = map.get(key);
    if (!g) {
      const current = !user && !!sessionId && t.owner!.kind === 'session' && t.owner!.sessionId === sessionId;
      g = {
        key,
        owner: user ? null : t.owner!,
        label: user ? '' : current ? '本会话' : ownerShort(t.owner),
        full: user ? '你' : t.owner!.label,
        current,
        ai: false,
        tabs: [],
      };
      map.set(key, g);
    }
    g.tabs.push(t);
    if (t.ai) g.ai = true;
  }
  const all = [...map.values()];
  const rank = (g: TabGroup) => (g.key === USER_CALLER ? 0 : g.current ? 1 : 2);
  const groups = all.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i).map((x) => x.g);
  return { pinned, groups };
}

/** 状态条文案：暂停 / AI 在操作；都没有返回 null */
export function statusText(s: Pick<BrowserStateMsg, 'paused' | 'tabOwner' | 'ai'> | null | undefined): { tone: 'paused' | 'busy'; text: string } | null {
  if (!s) return null;
  if (s.paused) {
    return { tone: 'paused', text: isUserOwner(s.tabOwner) ? '你在操作这个页签' : `你在操作，${ownerShort(s.tabOwner)} 已暂停` };
  }
  if (s.ai.active) {
    const who = s.ai.label?.trim() ? ownerShort({ kind: 'session', caller: s.ai.caller ?? '', label: s.ai.label }) : isUserOwner(s.tabOwner) ? 'AI' : ownerShort(s.tabOwner);
    return { tone: 'busy', text: `${who} 正在操作` };
  }
  return null;
}

export interface TargetRow {
  target: BrowserTransferTarget;
  /** 子代理缩进在所属会话下 */
  indent: boolean;
}

/** 「移交给」列表：会话在前，各自的子代理紧跟其后缩进；排除当前归属与用户（用户走「收归自己」） */
export function transferRows(targets: BrowserTransferTarget[], exclude: string | null | undefined): TargetRow[] {
  const list = targets.filter((t) => t.kind !== 'user' && t.caller !== exclude);
  const sessions = list.filter((t) => t.kind === 'session');
  const used = new Set<string>();
  const rows: TargetRow[] = [];
  for (const s of sessions) {
    rows.push({ target: s, indent: false });
    used.add(s.caller);
    for (const d of list) {
      if (d.kind === 'delegate' && d.parentCaller === s.caller) {
        rows.push({ target: d, indent: true });
        used.add(d.caller);
      }
    }
  }
  for (const d of list) if (!used.has(d.caller)) rows.push({ target: d, indent: false });
  return rows;
}
