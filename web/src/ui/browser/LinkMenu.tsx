// 外链右键菜单：http(s) 链接上右键（触屏长按）弹出「在内置浏览器打开 / 用系统浏览器打开 / 复制链接」，顶上淡色显示域名。
// 左键行为不变（openInBrowserPanel：普通左键进内置面板，修饰键 / 中键走系统浏览器）。
// useLinkMenu 给任意 <a> 用；ExternalLink 是带好全部属性的 <a>。菜单复用 menus/Menu（跟随指针、靠边翻转、Esc / 点外面关闭）。
import { useCallback, useEffect, useMemo, useRef, useState, type AnchorHTMLAttributes, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { Menu, type MenuEntry } from '../menus/Menu';
import { openExternal, openInBrowserPanel, openInPanel } from './links';
import './LinkMenu.css';

export const LINK_TITLE = '点击在内置浏览器打开，右键更多';

const WEB_HREF = /^https?:\/\//i;
/** 触屏长按多久弹菜单（ms） */
const LONG_PRESS_MS = 500;
/** 长按期间手指移动超过这么多 px 视为滚动，取消 */
const MOVE_TOLERANCE = 10;
/** 「已复制」停留多久后关菜单（ms） */
const COPIED_CLOSE_MS = 900;
const HOST_MAX = 36;

/** 菜单顶上显示的域名：去掉 www.，过长截断 */
export function linkHost(href: string): string {
  let host = href;
  try {
    host = new URL(href).host;
  } catch {
    // 解析不了就显示原文
  }
  host = host.replace(/^www\./i, '');
  return host.length > HOST_MAX ? `${host.slice(0, HOST_MAX - 1)}…` : host;
}

interface LinkHandlers {
  onClick: (e: MouseEvent<HTMLElement>) => void;
  onAuxClick: (e: MouseEvent<HTMLElement>) => void;
  onContextMenu?: (e: MouseEvent<HTMLElement>) => void;
  onPointerDown?: (e: PointerEvent<HTMLElement>) => void;
  onPointerMove?: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp?: () => void;
  onPointerCancel?: () => void;
}

/** 给一个链接挂上左键 / 中键 / 右键 / 长按处理；menu 需要渲染出来（portal 到 body，放在哪都行） */
export function useLinkMenu(href: string | undefined): { handlers: LinkHandlers; menu: ReactNode; isWeb: boolean } {
  const isWeb = !!href && WEB_HREF.test(href);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const press = useRef<{ id: number; x: number; y: number; timer: number } | null>(null);
  const suppressClick = useRef(false);
  const closeTimer = useRef<number | undefined>(undefined);

  const cancelPress = useCallback(() => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  }, []);
  useEffect(() => () => {
    cancelPress();
    window.clearTimeout(closeTimer.current);
  }, [cancelPress]);

  const open = useCallback((x: number, y: number) => {
    window.clearTimeout(closeTimer.current);
    setCopied(false);
    setAt({ x, y });
  }, []);
  const close = useCallback(() => {
    window.clearTimeout(closeTimer.current);
    setAt(null);
    setCopied(false);
  }, []);

  const handlers = useMemo<LinkHandlers>(() => {
    const click = (e: MouseEvent<HTMLElement>) => {
      // 长按弹出菜单后手指抬起的那次点击不算打开
      if (suppressClick.current) {
        suppressClick.current = false;
        e.preventDefault();
        return;
      }
      openInBrowserPanel(e, href);
    };
    const aux = (e: MouseEvent<HTMLElement>) => openInBrowserPanel(e, href);
    if (!isWeb) return { onClick: click, onAuxClick: aux };
    return {
      onClick: click,
      onAuxClick: aux,
      onContextMenu: (e) => {
        e.preventDefault();
        cancelPress();
        open(e.clientX, e.clientY);
      },
      onPointerDown: (e) => {
        suppressClick.current = false;
        if (e.pointerType === 'mouse') return;
        cancelPress();
        const { clientX: x, clientY: y, pointerId: id } = e;
        const timer = window.setTimeout(() => {
          press.current = null;
          suppressClick.current = true;
          open(x, y);
        }, LONG_PRESS_MS);
        press.current = { id, x, y, timer };
      },
      onPointerMove: (e) => {
        const p = press.current;
        if (p && p.id === e.pointerId && Math.hypot(e.clientX - p.x, e.clientY - p.y) > MOVE_TOLERANCE) cancelPress();
      },
      onPointerUp: cancelPress,
      onPointerCancel: cancelPress,
    };
  }, [href, isWeb, open, cancelPress]);

  const items = useMemo<MenuEntry[]>(() => {
    if (!href || !isWeb) return [];
    return [
      { kind: 'text', key: 'host', text: linkHost(href) },
      {
        key: 'panel',
        label: <><Icon name="globe" size={14} className="cz-linkmenu__icon" />在内置浏览器打开</>,
        onSelect: () => {
          if (!openInPanel(href)) void openExternal(href);
        },
      },
      {
        key: 'external',
        label: <><Icon name="open-external" size={14} className="cz-linkmenu__icon" />用系统浏览器打开</>,
        onSelect: () => void openExternal(href),
      },
      {
        key: 'copy',
        keepOpen: true,
        label: copied
          ? <span className="cz-linkmenu__done"><Icon name="check" size={14} className="cz-linkmenu__icon" />已复制</span>
          : <><Icon name="copy" size={14} className="cz-linkmenu__icon" />复制链接</>,
        onSelect: () => {
          void copyText(href).then((ok) => {
            if (!ok) return;
            setCopied(true);
            window.clearTimeout(closeTimer.current);
            closeTimer.current = window.setTimeout(close, COPIED_CLOSE_MS);
          });
        },
      },
    ];
  }, [href, isWeb, copied, close]);

  const menu = at && isWeb ? <Menu anchor={null} at={at} items={items} onClose={close} placement="bottom" minWidth={188} /> : null;
  return { handlers, menu, isWeb };
}

type ExternalLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick' | 'onAuxClick' | 'onContextMenu'> & {
  href: string | undefined;
  children?: ReactNode;
};

/** 外部链接：左键进内置浏览器面板，修饰键 / 中键走系统浏览器，右键 / 长按弹菜单 */
export function ExternalLink({ href, children, className, title, ...rest }: ExternalLinkProps) {
  const { handlers, menu, isWeb } = useLinkMenu(href);
  return (
    <>
      <a
        target="_blank"
        rel="noreferrer noopener"
        {...rest}
        href={href}
        className={isWeb ? (className ? `${className} cz-extlink` : 'cz-extlink') : className}
        title={title ?? (isWeb ? LINK_TITLE : undefined)}
        {...handlers}
      >
        {children}
      </a>
      {menu}
    </>
  );
}
