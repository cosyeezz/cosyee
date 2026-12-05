// 委派子代理的浏览器会话（<身份会话>-c-<调用方>，附着同一个 Chrome、--pin-tab 绑定自己的标签页）在面板里的呈现。
// 归属判断：主会话（agent-browser）的 tab list 看不到子会话自己开的标签页，而每个子会话的 tab list 能看到整个浏览器的标签页，
// 所以「在某个子会话里是活动页、且主会话没有」的就是它绑定的标签页；子代理页面里 target=_blank 弹出的标签页，
// 主会话会接管并变成它的活动页，这类标签页用 CDP Target.getTargets 的 openerId 沿着打开链追到子代理的标签页来识别。
import { TARGET_ID } from './marks.js';

export interface RawTab {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
}

export interface ChildTab extends RawTab {
  session: string;
  caller: string;
}

export interface TargetInfo {
  targetId: string;
  url: string;
  title: string;
  openerId?: string;
}

/** tab list / Target.getTargets 里的页面（type 为 page） */
export function pagesOf(raw: unknown): RawTab[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((t) => t && t.type === 'page' && typeof t.targetId === 'string' && TARGET_ID.test(t.targetId))
    .map((t) => ({
      targetId: String(t.targetId),
      url: typeof t.url === 'string' ? t.url : '',
      title: typeof t.title === 'string' ? t.title : '',
      active: t.active === true,
    }));
}

export function targetInfosOf(raw: unknown): TargetInfo[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((t) => t && t.type === 'page' && typeof t.targetId === 'string' && TARGET_ID.test(t.targetId))
    .map((t) => ({
      targetId: String(t.targetId),
      url: typeof t.url === 'string' ? t.url : '',
      title: typeof t.title === 'string' ? t.title : '',
      ...(typeof t.openerId === 'string' && t.openerId ? { openerId: t.openerId } : {}),
    }));
}

/**
 * 归属：返回 targetId → 子会话名。owned 是上一轮的结果（粘性：标签页还在就保持归属，子会话后来切走了也不丢）。
 * mainIds = 主会话 tab list 里的标签页；lists = 各子会话 tab list；targets = 浏览器里全部页面（带 openerId）
 */
export function classifyOwned(
  prev: ReadonlyMap<string, string>,
  mainIds: ReadonlySet<string>,
  lists: ReadonlyMap<string, RawTab[]>,
  targets: readonly TargetInfo[],
): Map<string, string> {
  const alive = new Set(targets.map((t) => t.targetId));
  const out = new Map<string, string>();
  for (const [id, session] of prev) if (alive.has(id) && lists.has(session)) out.set(id, session);
  for (const [session, tabs] of lists) {
    for (const t of tabs) if (t.active && !mainIds.has(t.targetId) && !out.has(t.targetId)) out.set(t.targetId, session);
  }
  // 弹出的标签页：沿 openerId 追到已归属的标签页（可能是弹窗里再弹窗，迭代到不再增加）
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of targets) {
      if (out.has(t.targetId) || !t.openerId) continue;
      const owner = out.get(t.openerId);
      if (owner) {
        out.set(t.targetId, owner);
        grew = true;
      }
    }
  }
  return out;
}

/** 面板上显示的子代理标签：每个子会话一个（它绑定的活动页） */
export function shownChildTabs(
  owned: ReadonlyMap<string, string>,
  lists: ReadonlyMap<string, RawTab[]>,
  targets: readonly TargetInfo[],
  callerOf: (session: string) => string,
): ChildTab[] {
  const info = new Map(targets.map((t) => [t.targetId, t]));
  const out: ChildTab[] = [];
  for (const [session, tabs] of lists) {
    const t = tabs.find((x) => x.active && owned.get(x.targetId) === session);
    if (!t) continue;
    const i = info.get(t.targetId);
    out.push({ targetId: t.targetId, url: i?.url ?? t.url, title: i?.title || t.title, active: false, session, caller: callerOf(session) });
  }
  return out;
}

/** 子会话要关的全部标签页（粘性记录 + 当前列表里归它的） */
export function tabsOfSession(owned: ReadonlyMap<string, string>, session: string): string[] {
  return [...owned].filter(([, s]) => s === session).map(([id]) => id);
}
