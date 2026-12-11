// 内置浏览器（远程画面）的页签栏。
// 固定的标签页排在最前面，只显示一个字母，没有关闭按钮；浏览器重启后对应的标签页没了，就显示成灰的，点一下按最后的地址重新打开。
// 其余标签页按归属分组：用户的 → 当前会话的 → 其他代理的，组内按浏览器里的顺序；非用户组前有一个小组标签（AI 在动时带呼吸圆点）。
// × 或鼠标中键关闭，+ 新开空白页。右键菜单：收归自己 / 固定 / 移交给… / 关闭（见 TabMenu）。被你暂停的页签标题前有手形标记。
// 页签带网站图标和加载状态。标签页列表来自画面推流（useBrowserStream），固定存在服务端（每个身份一份）。
import { Fragment, useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { BrowserMarks, BrowserPin } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { groupTabs, isUserOwner, ownerShort } from './tabGroups';
import { TabList } from './TabList';
import { TabMenu, type TabMenuState } from './TabMenu';
import type { StreamTab } from './useBrowserStream';

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const BLANK = /^(about:blank|chrome:\/\/newtab\/?)$/;

/** 页签上显示的标题：没有标题用地址，空白页叫「新标签页」 */
export function tabLabel(t: { url: string; title: string }): string {
  if (t.title && !BLANK.test(t.title)) return t.title;
  if (!t.url || BLANK.test(t.url)) return '新标签页';
  return t.url.replace(/^https?:\/\//, '');
}

/** 固定页签上的字母：域名的第一个字母（去掉 www.） */
export function pinLetter(url: string, title: string): string {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch { /* 用标题 */ }
  const c = [...(host || title || '?')][0] ?? '?';
  return c.toUpperCase();
}

/** 页签栏的顺序：固定的在前（按固定的先后），其余按浏览器里的顺序 */
export function orderTabs(tabs: StreamTab[], pins: BrowserPin[]): { pinned: { pin: BrowserPin; tab: StreamTab | null }[]; rest: StreamTab[] } {
  const byId = new Map(tabs.map((t) => [t.targetId, t]));
  const pinned = pins.map((pin) => ({ pin, tab: (pin.targetId && byId.get(pin.targetId)) || null }));
  const taken = new Set(pinned.flatMap((p) => (p.tab ? [p.tab.targetId] : [])));
  return { pinned, rest: tabs.filter((t) => !taken.has(t.targetId)) };
}

/** 页签上的网站图标：加载中转圈；没有图标或加载失败用首字母 */
export function TabIcon({ url, title, favicon, loading, size = 14 }: { url: string; title: string; favicon?: string; loading?: boolean; size?: number }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (loading) return <span className="cz-brt__icon is-loading" style={{ width: size, height: size }} aria-label="正在加载" />;
  if (favicon && broken !== favicon) {
    return <img className="cz-brt__icon" src={favicon} alt="" width={size} height={size} draggable={false} onError={() => setBroken(favicon)} />;
  }
  if (!url || BLANK.test(url)) return <Icon name="globe" size={size} className="cz-brt__icon is-glyph" />;
  return (
    <span className="cz-brt__icon is-letter" style={{ width: size, height: size, fontSize: Math.round(size * 0.68) }} aria-hidden>
      {pinLetter(url, title)}
    </span>
  );
}

/** 一个身份的收藏夹和固定的标签页：换身份、窗口重新获得焦点时重新读（固定页签的地址服务端会跟着更新） */
export function useBrowserMarks(profile: string, enabled: boolean): [BrowserMarks | null, (m: BrowserMarks) => void] {
  const [marks, setMarks] = useState<BrowserMarks | null>(null);
  const seq = useRef(0);
  const load = useCallback(() => {
    const n = ++seq.current;
    api.browserMarks(profile).then(
      (m) => n === seq.current && setMarks(m),
      () => { /* 读不到：保持原样 */ },
    );
  }, [profile]);
  useEffect(() => {
    setMarks(null);
    if (!enabled) return;
    load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [enabled, load]);
  // 改动的返回值也要盖过还没回来的读取
  const set = useCallback((m: BrowserMarks) => {
    seq.current++;
    setMarks(m);
  }, []);
  return [marks, set];
}

export interface BrowserTabsProps {
  profile: string;
  tabs: StreamTab[];
  marks: BrowserMarks | null;
  onMarks: (m: BrowserMarks) => void;
  /** 面板所在会话：它的页签排在用户之后，组标签写「本会话」 */
  sessionId?: string | null;
  disabled?: boolean;
  onError: (message: string) => void;
  /** 新开了空白标签页：让地址栏获得焦点 */
  onNewBlank: () => void;
}

/** 页签的操作（切换 / 关闭 / 固定 / 移交），页签栏和窄栏列表共用 */
export function useTabActions(profile: string, onError: (message: string) => void, onMarks?: (m: BrowserMarks) => void) {
  const [busy, setBusy] = useState(false);
  const act = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await fn();
      } catch (e) {
        onError(msg(e));
      } finally {
        setBusy(false);
      }
    },
    [onError],
  );
  return {
    busy,
    act,
    switchTo: (t: StreamTab) => (t.active ? Promise.resolve() : act(() => api.browserTab(profile, 'switch', t.targetId))),
    close: (t: StreamTab) => void act(() => api.browserTab(profile, 'close', t.targetId)),
    give: (t: StreamTab, to: string) => void act(() => api.browserTabGive(profile, t.targetId, to)),
    pin: (t: StreamTab) => void act(async () => onMarks?.(await api.browserAddPin(profile, t.targetId, t.url, t.title))),
    unpin: (p: BrowserPin) => void act(async () => onMarks?.(await api.browserRemovePin(profile, p.id))),
  };
}

/** 页签栏 */
export function BrowserTabs({ profile, tabs, marks, onMarks, sessionId, disabled, onError, onNewBlank }: BrowserTabsProps) {
  const [menu, setMenu] = useState<TabMenuState | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const ops = useTabActions(profile, onError, onMarks);
  const { act, busy } = ops;
  const pins = marks?.pins ?? [];
  const { pinned, groups } = groupTabs(tabs, pins, sessionId);

  const switchTo = (t: StreamTab) => void ops.switchTo(t);
  const openPin = (p: BrowserPin, t: StreamTab | null) => {
    if (t) switchTo(t);
    else void act(async () => onMarks(await api.browserOpenPin(profile, p.id)));
  };
  const newTab = () =>
    void act(async () => {
      await api.browserTabNew(profile);
      onNewBlank();
    });

  // 放不下时页签栏右侧多一个「全部页签」下拉，被挤出去的（多半是代理的）页签从这里找
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const check = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs.length, pins.length]);

  // 活动页签滚到看得见的地方
  const activeId = tabs.find((t) => t.active)?.targetId;
  useEffect(() => {
    stripRef.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId]);

  const onCtx = (e: ReactMouseEvent, tab: StreamTab | null, pin: BrowserPin | null) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, tab, pin });
  };
  // 触屏长按出菜单
  const press = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPress = (tab: StreamTab) => ({
    onTouchStart: (e: React.TouchEvent) => {
      const p = e.touches[0];
      if (!p) return;
      const { clientX: x, clientY: y } = p;
      press.current = setTimeout(() => setMenu({ x, y, tab, pin: null }), 500);
    },
    onTouchEnd: () => press.current && clearTimeout(press.current),
    onTouchMove: () => press.current && clearTimeout(press.current),
  });

  return (
    <div className={`cz-brt${busy ? ' is-busy' : ''}`}>
      <div className={`cz-brt__strip${overflow ? ' is-overflow' : ''}`} ref={stripRef} role="tablist" aria-label="标签页">
        {pinned.map(({ pin: p, tab: t }) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={!!t?.active}
            className={`cz-brt__pin${t?.active ? ' is-active' : ''}${t ? '' : ' is-dormant'}`}
            title={`${t ? tabLabel(t) : p.title}${t ? '' : '（点击重新打开）'}`}
            disabled={disabled}
            onClick={() => openPin(p, t)}
            onContextMenu={(e) => onCtx(e, t, p)}
          >
            {pinLetter(t?.url || p.url, t?.title || p.title)}
          </button>
        ))}
        {groups.map((g, gi) => (
          <Fragment key={g.key}>
            {g.label && (
              <span className={`cz-brt__group${gi > 0 || pinned.length ? ' is-gap' : ''}`} title={g.current ? `本会话：${g.full}` : g.full}>
                {g.ai && <span className="cz-brt__dot" role="img" aria-label="AI 正在操作" />}
                {g.label}
              </span>
            )}
            {g.tabs.map((t) => {
              const who = isUserOwner(t.owner) ? '' : ownerShort(t.owner);
              return (
                <div
                  key={t.targetId}
                  role="tab"
                  tabIndex={disabled ? -1 : 0}
                  aria-selected={t.active}
                  className={`cz-brt__tab${t.active ? ' is-active' : ''}${!g.label && gi > 0 ? ' is-gap' : ''}`}
                  title={`${tabLabel(t)}${who ? ` · ${g.full}` : ''}${t.paused ? '（你已暂停这个页签）' : ''}`}
                  onClick={() => !disabled && switchTo(t)}
                  onKeyDown={(e) => {
                    if (disabled || (e.key !== 'Enter' && e.key !== ' ')) return;
                    e.preventDefault();
                    switchTo(t);
                  }}
                  // 中键关闭；按下时就拦住，免得触发自动滚动
                  onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                  onAuxClick={(e) => {
                    if (e.button !== 1 || disabled) return;
                    e.preventDefault();
                    ops.close(t);
                  }}
                  onContextMenu={(e) => onCtx(e, t, null)}
                  {...longPress(t)}
                >
                  <TabIcon url={t.url} title={t.title} favicon={t.favicon} loading={t.loading} />
                  {t.paused && <Icon name="hand" size={12} className="cz-brt__hand" title="你已暂停这个页签" />}
                  <span className="cz-brt__title">{tabLabel(t)}</span>
                  <button
                    type="button"
                    className="cz-brt__x"
                    aria-label={`关闭 ${tabLabel(t)}${who ? `（会打断 ${who}）` : ''}`}
                    tabIndex={-1}
                    disabled={disabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      ops.close(t);
                    }}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              );
            })}
          </Fragment>
        ))}
      </div>
      {overflow && <TabList profile={profile} tabs={tabs} sessionId={sessionId} onError={onError} className="cz-brt__new cz-brt__all" align="end" />}
      <button type="button" className="cz-brt__new" title="新标签页" aria-label="新标签页" disabled={disabled} onClick={newTab}>
        <Icon name="plus" size={13} />
      </button>
      {menu && (
        <TabMenu
          menu={menu}
          canPin
          sessionId={sessionId}
          onClose={() => setMenu(null)}
          onPin={ops.pin}
          onUnpin={ops.unpin}
          onGive={ops.give}
          onCloseTab={ops.close}
        />
      )}
    </div>
  );
}
