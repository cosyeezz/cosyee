// 页签右键菜单：收归自己 / 固定 / 移交给… / 关闭。页签栏和本机窄栏的页签列表共用。
// 打开时才读移交目标（运行中的会话和它们的子代理），读取中留一行占位，高度不跳。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BrowserPin, BrowserTransferTarget } from '@cosyee/shared';
import { api } from '../../core/api';
import { useDismiss } from '../sidebar/useDismiss';
import { isUserOwner, ownerShort, transferRows } from './tabGroups';
import type { StreamTab } from './useBrowserStream';

export interface TabMenuState {
  x: number;
  y: number;
  /** 页签；固定位对应的页签已不在时为 null */
  tab: StreamTab | null;
  pin: BrowserPin | null;
}

export interface TabMenuProps {
  menu: TabMenuState;
  /** 能否固定（只有页签栏有收藏数据；窄栏不传） */
  canPin: boolean;
  /** 面板所在会话：不移交给它自己 */
  sessionId?: string | null;
  onClose: () => void;
  onPin: (t: StreamTab) => void;
  onUnpin: (p: BrowserPin) => void;
  onGive: (t: StreamTab, to: string) => void;
  onCloseTab: (t: StreamTab) => void;
}

const HTTP = /^https?:\/\//i;

export function TabMenu({ menu, canPin, sessionId, onClose, onPin, onUnpin, onGive, onCloseTab }: TabMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });
  const [targets, setTargets] = useState<BrowserTransferTarget[] | null>(null);
  const tab = menu.tab;
  useDismiss(true, ref, onClose);

  useEffect(() => {
    if (!tab) return;
    let alive = true;
    api.browserTargets().then(
      (r) => alive && setTargets(r.targets),
      () => alive && setTargets([]),
    );
    return () => {
      alive = false;
    };
  }, [tab]);

  // 贴着窗口边缘时往里收；目标读回来后菜单变高，再收一次
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 4)), top: Math.max(4, Math.min(menu.y, window.innerHeight - r.height - 4)) });
  }, [menu.x, menu.y, targets]);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, []);

  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    next?.focus();
  };

  const user = !tab || isUserOwner(tab.owner);
  const rows = tab && targets
    ? transferRows(targets, user ? null : tab.owner!.caller).filter((r) => !(sessionId && r.target.kind === 'session' && r.target.sessionId === sessionId))
    : [];
  const pin = menu.pin;
  const hasTop = !!tab && (!user || !!pin || (canPin && HTTP.test(tab.url)));

  return (
    <div ref={ref} className="ui-menu is-open cz-brm" role="menu" style={pos} onKeyDown={onKeyDown}>
      {tab && !user && (
        <button type="button" role="menuitem" className="ui-menu__item" onClick={run(() => onGive(tab, 'user'))}>
          <span className="ui-menu__label">收归自己</span>
        </button>
      )}
      {pin && (
        <button type="button" role="menuitem" className="ui-menu__item" onClick={run(() => onUnpin(pin))}>
          <span className="ui-menu__label">取消固定</span>
        </button>
      )}
      {tab && !pin && user && canPin && HTTP.test(tab.url) && (
        <button type="button" role="menuitem" className="ui-menu__item" onClick={run(() => onPin(tab))}>
          <span className="ui-menu__label">固定</span>
        </button>
      )}
      {tab && (targets === null || rows.length > 0) && (
        <>
          {hasTop && <div className="ui-menu__sep" role="separator" />}
          <div className="cz-brm__head" aria-hidden="true">移交给</div>
          <div className="cz-brm__targets" role="group" aria-label="移交给">
            {targets === null ? (
              <div className="ui-menu__item is-item-disabled cz-brm__wait" aria-disabled="true">
                <span className="ui-menu__label">正在读取…</span>
              </div>
            ) : (
              rows.map(({ target, indent }) => (
                <button
                  key={target.caller}
                  type="button"
                  role="menuitem"
                  className={`ui-menu__item${indent ? ' cz-brm__sub' : ''}`}
                  title={target.label}
                  onClick={run(() => onGive(tab, target.caller))}
                >
                  <span className="ui-menu__label">{target.label || (target.kind === 'delegate' ? '子代理' : '会话')}</span>
                </button>
              ))
            )}
          </div>
        </>
      )}
      {tab && (
        <>
          <div className="ui-menu__sep" role="separator" />
          <button type="button" role="menuitem" className="ui-menu__item cz-brm__danger" onClick={run(() => onCloseTab(tab))}>
            <span className="ui-menu__label">{user ? '关闭' : `关闭（会打断 ${ownerShort(tab.owner)}）`}</span>
          </button>
        </>
      )}
    </div>
  );
}
