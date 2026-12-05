// 内置浏览器的页签栏和收藏栏。
// 页签栏：固定的标签页排在最前面，只显示一个字母，没有关闭按钮；浏览器重启后对应的标签页没了，就显示成灰的，点一下按最后的地址重新打开。
// 其余标签页（包括 agent 开的）按浏览器里的顺序排在后面；× 或鼠标中键关闭，+ 新开空白页。右键菜单里固定 / 取消固定 / 关闭。
// 收藏栏：有收藏时显示在工具条下面；点一下在当前标签页打开，⌘ / Ctrl 点击或中键在新标签页打开，右键删除。
// 标签页列表来自画面推流（useBrowserStream），收藏和固定存在服务端（每个身份一份）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { BrowserBookmark, BrowserMarks, BrowserPin } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { useDismiss } from '../sidebar/useDismiss';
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

type MenuTarget =
  | { kind: 'tab'; tab: StreamTab; pin: BrowserPin | null }
  | { kind: 'pin'; pin: BrowserPin }
  | { kind: 'bookmark'; bookmark: BrowserBookmark };
type Menu = MenuTarget & { x: number; y: number };
interface MenuItem {
  label: string;
  danger?: boolean;
  run: () => void;
}

function ContextMenu({ menu, onClose, items }: { menu: { x: number; y: number }; onClose: () => void; items: MenuItem[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });
  useDismiss(true, ref, onClose);
  // 贴着窗口边缘时往里收
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 4)), top: Math.max(4, Math.min(menu.y, window.innerHeight - r.height - 4)) });
    el.querySelector('button')?.focus();
  }, [menu.x, menu.y]);
  return (
    <div ref={ref} className="cz-brt__menu" role="menu" style={pos}>
      {items.map((it) => (
        <button
          key={it.label}
          type="button"
          role="menuitem"
          className={it.danger ? 'is-danger' : undefined}
          onClick={() => {
            onClose();
            it.run();
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

export interface BrowserTabsProps {
  profile: string;
  tabs: StreamTab[];
  marks: BrowserMarks | null;
  onMarks: (m: BrowserMarks) => void;
  disabled?: boolean;
  onError: (message: string) => void;
  /** 新开了空白标签页：让地址栏获得焦点 */
  onNewBlank: () => void;
}

/** 页签栏 */
export function BrowserTabs({ profile, tabs, marks, onMarks, disabled, onError, onNewBlank }: BrowserTabsProps) {
  const [menu, setMenu] = useState<Menu | null>(null);
  const [busy, setBusy] = useState(false);
  const stripRef = useRef<HTMLDivElement>(null);
  const pins = marks?.pins ?? [];
  const { pinned, rest } = orderTabs(tabs, pins);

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
  const switchTo = (t: StreamTab) => {
    if (!t.active) void act(() => api.browserTab(profile, 'switch', t.targetId));
  };
  const close = (t: StreamTab) => void act(() => api.browserTab(profile, 'close', t.targetId));
  const openPin = (p: BrowserPin, t: StreamTab | null) => {
    if (t) switchTo(t);
    else void act(async () => onMarks(await api.browserOpenPin(profile, p.id)));
  };
  const pin = (t: StreamTab) => void act(async () => onMarks(await api.browserAddPin(profile, t.targetId, t.url, t.title)));
  const unpin = (p: BrowserPin) => void act(async () => onMarks(await api.browserRemovePin(profile, p.id)));
  const newTab = () =>
    void act(async () => {
      await api.browserTabNew(profile);
      onNewBlank();
    });

  // 活动页签滚到看得见的地方
  const activeId = tabs.find((t) => t.active)?.targetId;
  useEffect(() => {
    stripRef.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId]);

  const onCtx = (e: ReactMouseEvent, m: MenuTarget) => {
    e.preventDefault();
    setMenu({ ...m, x: e.clientX, y: e.clientY });
  };
  const menuItems = (m: Menu): MenuItem[] => {
    if (m.kind === 'pin') return [{ label: '取消固定', run: () => unpin(m.pin) }];
    if (m.kind === 'bookmark') return [];
    if (m.tab.child) return []; // 子代理的标签页：委派结束后自动关闭
    const items: MenuItem[] = [];
    const p = m.pin;
    if (p) items.push({ label: '取消固定', run: () => unpin(p) });
    else if (/^https?:\/\//i.test(m.tab.url)) items.push({ label: '固定', run: () => pin(m.tab) });
    items.push({ label: '关闭', danger: true, run: () => close(m.tab) });
    return items;
  };

  return (
    <div className={`cz-brt${busy ? ' is-busy' : ''}`}>
      <div className="cz-brt__strip" ref={stripRef} role="tablist" aria-label="标签页">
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
            onContextMenu={(e) => (t ? onCtx(e, { kind: 'tab', tab: t, pin: p }) : onCtx(e, { kind: 'pin', pin: p }))}
          >
            {pinLetter(t?.url || p.url, t?.title || p.title)}
          </button>
        ))}
        {rest.map((t) => (
          <div
            key={t.targetId}
            role="tab"
            tabIndex={disabled ? -1 : 0}
            aria-selected={t.active}
            className={`cz-brt__tab${t.active ? ' is-active' : ''}`}
            title={t.child ? `子代理的标签页：${tabLabel(t)}` : tabLabel(t)}
            onClick={() => !disabled && switchTo(t)}
            onKeyDown={(e) => {
              if (disabled || (e.key !== 'Enter' && e.key !== ' ')) return;
              e.preventDefault();
              switchTo(t);
            }}
            // 中键关闭；按下时就拦住，免得触发自动滚动
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onAuxClick={(e) => {
              if (e.button !== 1 || disabled || t.child) return;
              e.preventDefault();
              close(t);
            }}
            onContextMenu={(e) => (t.child ? e.preventDefault() : onCtx(e, { kind: 'tab', tab: t, pin: null }))}
          >
            {t.child && <span className="cz-brt__badge">子代理</span>}
            <span className="cz-brt__title">{tabLabel(t)}</span>
            {!t.child && <button
              type="button"
              className="cz-brt__x"
              aria-label={`关闭 ${tabLabel(t)}`}
              tabIndex={-1}
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                close(t);
              }}
            >
              <Icon name="close" size={11} />
            </button>}
          </div>
        ))}
      </div>
      <button type="button" className="cz-brt__new" title="新标签页" aria-label="新标签页" disabled={disabled} onClick={newTab}>
        <Icon name="plus" size={13} />
      </button>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} items={menuItems(menu)} />}
    </div>
  );
}

export interface BookmarksBarProps {
  profile: string;
  bookmarks: BrowserBookmark[];
  onMarks: (m: BrowserMarks) => void;
  disabled?: boolean;
  onOpen: (url: string) => void;
  onError: (message: string) => void;
}

/** 收藏栏（没有收藏时不显示） */
export function BookmarksBar({ profile, bookmarks, onMarks, disabled, onOpen, onError }: BookmarksBarProps) {
  const [menu, setMenu] = useState<Extract<Menu, { kind: 'bookmark' }> | null>(null);
  const newTab = (b: BrowserBookmark) => api.browserTabNew(profile, b.url).catch((e: unknown) => onError(msg(e)));
  const remove = (b: BrowserBookmark) =>
    api.browserRemoveBookmark(profile, b.id).then(onMarks, (e: unknown) => onError(msg(e)));
  if (!bookmarks.length) return null;
  return (
    <nav className="cz-brb" aria-label="收藏栏">
      {bookmarks.map((b) => (
        <button
          key={b.id}
          type="button"
          className="cz-brb__item"
          title={`${b.title}\n${b.url}`}
          disabled={disabled}
          onClick={(e) => (e.metaKey || e.ctrlKey ? void newTab(b) : onOpen(b.url))}
          onMouseDown={(e) => e.button === 1 && e.preventDefault()}
          onAuxClick={(e) => {
            if (e.button !== 1) return;
            e.preventDefault();
            void newTab(b);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ kind: 'bookmark', x: e.clientX, y: e.clientY, bookmark: b });
          }}
        >
          <Icon name="star-on" size={11} />
          <span>{b.title || b.url}</span>
        </button>
      ))}
      {menu && (
        <ContextMenu
          menu={menu}
          onClose={() => setMenu(null)}
          items={[
            { label: '在新标签页打开', run: () => void newTab(menu.bookmark) },
            { label: '删除收藏', danger: true, run: () => void remove(menu.bookmark) },
          ]}
        />
      )}
    </nav>
  );
}
