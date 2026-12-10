// 右上角「工具箱」下拉菜单：上方托盘 = 顶栏图标（按顺序），下方 3 列格子 = 其余工具。
// 每个工具只出现在一处：拖到托盘放进顶栏，拖回格子取下；托盘内、格子内都可拖动换位置。
// 点击打开对应工具；鼠标拖动超过 4px 起拖，触屏长按 280ms 起拖；右键 / Shift+F10 菜单提供同样的移动操作。
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { TOOLBOX_MAX_TOPBAR, type ToolboxLayout, type ToolboxToolId } from '../../core/toolbox/prefs';
import { Icon, type IconName } from '../icons/Icon';
import { Menu, type MenuEntry } from '../menus/Menu';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './ToolboxMenu.css';

export interface ToolboxMenuProps {
  open: boolean;
  onClose: () => void;
  layout: ToolboxLayout;
  onLayoutChange: (next: ToolboxLayout) => void;
  onSelectTool: (id: ToolboxToolId) => void;
  /** 每日签到有今日未签的自动账号时显示 var(--warn) 提示点 */
  checkinDot?: boolean;
  /** 语音用量有云端额度已停用时显示提示点 */
  speechDot?: boolean;
  /** 某个工具当前是否已打开（用于高亮提示） */
  activeTool?: ToolboxToolId | null;
  /** 客户端标题栏模式：文件传输、跨机协同在标题栏另有入口，不能放进顶栏 */
  hasTitlebar?: boolean;
  /** 内联渲染模式（供 dev 展示页直接嵌入容器，不走 Portal） */
  inline?: boolean;
  /** 禁止点击外部自动关闭（dev 页调试用） */
  disableOutsideClose?: boolean;
}

interface ToolDef {
  id: ToolboxToolId;
  name: string;
  icon: IconName;
}

const TOOLS: ToolDef[] = [
  { id: 'twofa', name: '两步验证', icon: 'twofa' },
  { id: 'browser', name: '内置浏览器', icon: 'globe' },
  { id: 'checkin', name: '每日签到', icon: 'checkin' },
  { id: 'tailnet', name: 'Tailscale', icon: 'tailnet' },
  { id: 'speech', name: '语音用量', icon: 'waveform' },
  { id: 'files', name: '文件传输', icon: 'transfer' },
  { id: 'design', name: '设计系统', icon: 'palette' },
  { id: 'collab', name: '跨机协同', icon: 'collab-pc' },
  { id: 'android', name: '安卓模拟器', icon: 'android' },
  { id: 'mail', name: '邮件', icon: 'mail' },
  { id: 'address', name: '测试地址', icon: 'address' },
];
const TOOL_BY_ID = new Map(TOOLS.map((t) => [t.id, t]));

type Zone = 'tray' | 'grid';
const PH = '__ph' as const;

interface DragState {
  id: ToolboxToolId;
  from: Zone;
  fromIndex: number;
  x: number;
  y: number;
  /** 指针当前所在的可放区域；null = 区域外，松手复位 */
  target: Zone | null;
  index: number;
}

const reduceMotion = () => document.documentElement.dataset.motion === 'reduce';

/**
 * FLIP：容器内 [data-flip] 元素位置变化时从旧位置滑到新位置，新出现的弹入。
 * seed 放「本次应从哪里飞来」的位置（松手时拖影的位置），用于落位动画。
 */
function useFlip(root: HTMLElement | null, key: string, seed: { current: Map<string, DOMRect> }, enabled: boolean) {
  const prev = useRef<Map<string, DOMRect> | null>(null);
  useLayoutEffect(() => {
    if (!root || !enabled) {
      prev.current = null;
      return;
    }
    const reduce = reduceMotion();
    const next = new Map<string, DOMRect>();
    root.querySelectorAll<HTMLElement>('[data-flip]').forEach((n) => {
      const id = n.dataset.flip!;
      const r = n.getBoundingClientRect();
      next.set(id, r);
      if (!prev.current || reduce || typeof n.animate !== 'function') return;
      const p = seed.current.get(id) ?? prev.current.get(id);
      if (p) {
        const dx = p.left + p.width / 2 - (r.left + r.width / 2);
        const dy = p.top + p.height / 2 - (r.top + r.height / 2);
        const s = r.width > 0 ? p.width / r.width : 1;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 || Math.abs(s - 1) > 0.01) {
          n.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${s})` }, { transform: 'none' }], {
            duration: 260,
            easing: 'cubic-bezier(.2, .8, .2, 1)',
          });
        }
      } else {
        n.animate([{ opacity: 0, transform: 'scale(.6)' }, { opacity: 1, transform: 'none' }], {
          duration: 220,
          easing: 'cubic-bezier(.34, 1.56, .64, 1)',
        });
      }
    });
    seed.current.clear();
    prev.current = next;
  }, [root, key, seed, enabled]);
}

export function ToolboxMenu({
  open,
  onClose,
  layout,
  onLayoutChange,
  onSelectTool,
  checkinDot = false,
  speechDot = false,
  activeTool = null,
  hasTitlebar = false,
  inline = false,
  disableOutsideClose = false,
}: ToolboxMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, menuRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [ctx, setCtx] = useState<{ id: ToolboxToolId; x: number; y: number } | null>(null);
  const [popEl, setPopEl] = useState<HTMLDivElement | null>(null);
  const seed = useRef(new Map<string, DOMRect>());
  const suppressClick = useRef(false);
  const lastPointer = useRef<{ type: string; at: number }>({ type: 'mouse', at: 0 });
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  const isFixed = (id: ToolboxToolId) => hasTitlebar && (id === 'files' || id === 'collab');
  const topbar = layout.topbar.filter((id) => !isFixed(id));
  const full = topbar.length >= TOOLBOX_MAX_TOPBAR;

  // 打开时如果网页顶栏存在触发按钮，精准锚定在其正下方；客户端标题栏触发则按默认 CSS 定位
  useLayoutEffect(() => {
    if (!open || inline) return;
    const trigger = document.querySelector<HTMLElement>('[data-toolbox-trigger]');
    if (!trigger) {
      setAnchorPos(null);
      return;
    }
    const r = trigger.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      setAnchorPos(null);
      return;
    }
    setAnchorPos({
      top: Math.round(r.bottom + 6),
      right: Math.max(12, Math.round(window.innerWidth - r.right)),
    });
  }, [open, inline]);

  // 关闭时收起右键菜单、中止拖动
  useEffect(() => {
    if (!open) {
      setCtx(null);
      setDrag(null);
    }
  }, [open]);

  // 点击外部关闭（忽略触发按钮、原生标题栏和本菜单的右键菜单）
  useEffect(() => {
    if (!open || inline || disableOutsideClose) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (target.closest('[data-toolbox-trigger]') || target.closest('cosyee-titlebar') || target.closest('.cz-menu')) return;
      onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, inline, disableOutsideClose, onClose]);

  // Escape 关闭 + 方向键在托盘与格子间移动焦点（右键菜单打开时交给菜单自己处理）
  useEffect(() => {
    if (!open || inline) return;
    const onKey = (e: KeyboardEvent) => {
      if (ctxRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const el = menuRef.current;
      if (!el) return;
      const tray = Array.from(el.querySelectorAll<HTMLElement>('[data-toolbox-slot]'));
      const grid = Array.from(el.querySelectorAll<HTMLElement>('[data-toolbox-cell]'));
      const all = [...tray, ...grid];
      if (all.length === 0) return;
      e.preventDefault();
      const cur = all.findIndex((n) => n === document.activeElement);
      if (cur < 0) {
        all[0]?.focus();
        return;
      }
      const inTray = cur < tray.length;
      let next = cur;
      if (e.key === 'ArrowRight') next = Math.min(all.length - 1, cur + 1);
      else if (e.key === 'ArrowLeft') next = Math.max(0, cur - 1);
      else if (e.key === 'ArrowDown') next = inTray ? (grid.length ? tray.length : cur) : Math.min(all.length - 1, cur + 3);
      else if (e.key === 'ArrowUp') {
        const gi = cur - tray.length;
        next = inTray ? cur : gi >= 3 ? cur - 3 : tray.length ? tray.length - 1 : cur;
      }
      all[next]?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, inline, onClose]);

  const effTarget: Zone | null = drag ? drag.target ?? drag.from : null;
  const effIndex = drag ? (drag.target ? drag.index : drag.fromIndex) : -1;

  // 托盘：去掉正在拖的；拖影停在托盘时在 index 处插入占位
  const trayIds: (ToolboxToolId | typeof PH)[] = topbar.filter((id) => id !== drag?.id);
  if (drag && effTarget === 'tray') trayIds.splice(Math.min(effIndex, trayIds.length), 0, PH);
  // 格子：按菜单顺序列出不在顶栏的；正在拖的只在拖影停在格子区时以占位出现
  const gridBase = layout.menu.filter((id) => !topbar.includes(id));
  const gridIds: (ToolboxToolId | typeof PH)[] = gridBase.filter((id) => id !== drag?.id);
  if (drag && effTarget === 'grid') {
    const at = drag.target === 'grid' ? drag.index : gridBase.indexOf(drag.id);
    gridIds.splice(Math.max(0, Math.min(at, gridIds.length)), 0, PH);
  }

  useFlip(popEl, `${trayIds.join(',')}|${gridIds.join(',')}`, seed, inline || (open && !leaving));

  const canEnterTray = (d: { id: ToolboxToolId; from: Zone }) =>
    d.from === 'tray' || (!isFixed(d.id) && layoutRef.current.topbar.filter((x) => !isFixed(x)).length < TOOLBOX_MAX_TOPBAR);

  const hitTest = (d: DragState, x: number, y: number): DragState => {
    const within = (r: DOMRect, p: number) => x >= r.left - p && x <= r.right + p && y >= r.top - p && y <= r.bottom + p;
    const pop = menuRef.current;
    const tray = trayRef.current;
    const grid = gridRef.current;
    if (!pop || !tray || !grid) return { ...d, x, y, target: null };
    // 用 offsetLeft/Top（不受 FLIP 动画 transform 影响）换算到浮层坐标，避免换位时来回抖
    const pr = pop.getBoundingClientRect();
    const px = x - pr.left - pop.clientLeft;
    const py = y - pr.top - pop.clientTop;
    const items = (root: HTMLElement, attr: string) =>
      Array.from(root.querySelectorAll<HTMLElement>(`[${attr}]`)).filter((n) => {
        const v = n.getAttribute(attr);
        return v !== d.id && v !== PH;
      });
    if (within(tray.getBoundingClientRect(), 10) && canEnterTray(d)) {
      const index = items(tray, 'data-toolbox-slot').filter((n) => n.offsetLeft + n.offsetWidth / 2 < px).length;
      return { ...d, x, y, target: 'tray', index };
    }
    if (within(grid.getBoundingClientRect(), 6)) {
      // 二维格子：整行在指针上方的，或同一行且中心在指针左侧的，都算排在前面
      const index = items(grid, 'data-toolbox-cell').filter((n) => {
        const top = n.offsetTop;
        const bottom = top + n.offsetHeight;
        if (bottom < py) return true;
        return top <= py && py <= bottom && n.offsetLeft + n.offsetWidth / 2 < px;
      }).length;
      return { ...d, x, y, target: 'grid', index };
    }
    return { ...d, x, y, target: null };
  };

  const commit = (d: DragState, ghost: DOMRect | null) => {
    const t = d.target;
    if (!t) return;
    const cur = layoutRef.current;
    const fixedPinned = cur.topbar.filter((x) => isFixed(x));
    const pins = cur.topbar.filter((x) => !isFixed(x) && x !== d.id);
    let menu = cur.menu;
    if (t === 'tray') {
      pins.splice(Math.min(d.index, pins.length), 0, d.id);
    } else {
      // 落在格子第 index 位：插到当前可见格子里第 index 个之前
      const visible = cur.menu.filter((x) => x !== d.id && !pins.includes(x));
      const before = visible[d.index];
      menu = cur.menu.filter((x) => x !== d.id);
      menu.splice(before ? menu.indexOf(before) : menu.length, 0, d.id);
    }
    const next = { topbar: [...pins, ...fixedPinned], menu };
    if (next.topbar.join() === cur.topbar.join() && next.menu.join() === cur.menu.join()) return;
    if (ghost) seed.current.set(d.id, ghost);
    onLayoutChange(next);
  };

  const onPointerDown = (e: ReactPointerEvent, id: ToolboxToolId, from: Zone) => {
    lastPointer.current = { type: e.pointerType, at: Date.now() };
    suppressClick.current = false;
    if (e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    const touch = e.pointerType !== 'mouse';
    const fromIndex = from === 'tray' ? topbar.indexOf(id) : 0;
    let state: DragState | null = null;
    let timer = 0;

    const begin = (x: number, y: number) => {
      setCtx(null);
      state = hitTest({ id, from, fromIndex, x, y, target: from, index: fromIndex }, x, y);
      setDrag(state);
      if (touch) navigator.vibrate?.(8);
    };
    const move = (ev: PointerEvent) => {
      if (!state) {
        const dist = Math.hypot(ev.clientX - sx, ev.clientY - sy);
        if (touch) {
          if (dist > 8) cleanup();
          return;
        }
        if (dist > 4) begin(ev.clientX, ev.clientY);
        return;
      }
      ev.preventDefault();
      state = hitTest(state, ev.clientX, ev.clientY);
      setDrag(state);
    };
    const up = () => {
      if (state) {
        suppressClick.current = true;
        const g = document.querySelector('.cz-tbox-ghost')?.getBoundingClientRect() ?? null;
        commit(state, g);
        setDrag(null);
      }
      cleanup();
    };
    const cancel = () => {
      if (state) setDrag(null);
      cleanup();
    };
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
    };
    if (touch) timer = window.setTimeout(() => begin(sx, sy), 280);
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };

  const select = (id: ToolboxToolId) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    onSelectTool(id);
    if (!inline) onClose();
  };

  const moveTo = (id: ToolboxToolId, zone: Zone) => {
    const cur = layoutRef.current;
    if (zone === 'grid') onLayoutChange({ topbar: cur.topbar.filter((x) => x !== id), menu: cur.menu });
    else if (!cur.topbar.includes(id) && !full) onLayoutChange({ topbar: [...cur.topbar, id], menu: cur.menu });
  };

  const openCtx = (e: ReactMouseEvent | ReactKeyboardEvent, id: ToolboxToolId) => {
    e.preventDefault();
    // 触屏长按会同时触发 contextmenu，交给拖动处理
    if (lastPointer.current.type !== 'mouse' && Date.now() - lastPointer.current.at < 1500 && 'clientX' in e) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const fromMouse = 'clientX' in e && (e.clientX !== 0 || e.clientY !== 0);
    setCtx({ id, x: fromMouse ? e.clientX : r.left + r.width / 2, y: fromMouse ? e.clientY : r.bottom });
  };

  const onItemKey = (e: ReactKeyboardEvent, id: ToolboxToolId) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) openCtx(e, id);
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelectTool(id);
      if (!inline) onClose();
    }
  };

  if (!inline && !mounted) return null;

  const dragTool = drag ? TOOL_BY_ID.get(drag.id)! : null;
  const trayBlocked = !!drag && drag.from === 'grid' && !canEnterTray(drag);
  const emptySlots = Math.max(0, TOOLBOX_MAX_TOPBAR - trayIds.length);
  const dotOf = (id: ToolboxToolId) => (id === 'checkin' && checkinDot) || (id === 'speech' && speechDot);

  const ctxItems: MenuEntry[] = ctx
    ? [
        { key: 'open', label: '打开', icon: TOOL_BY_ID.get(ctx.id)!.icon, onSelect: () => { onSelectTool(ctx.id); if (!inline) onClose(); } },
        topbar.includes(ctx.id)
          ? { key: 'out', label: '移出顶栏', onSelect: () => moveTo(ctx.id, 'grid') }
          : isFixed(ctx.id)
            ? { key: 'in', label: '放进顶栏', note: '标题栏已有入口', disabled: true }
            : { key: 'in', label: '放进顶栏', note: full ? `顶栏最多 ${TOOLBOX_MAX_TOPBAR} 个` : undefined, disabled: full, onSelect: () => moveTo(ctx.id, 'tray') },
      ]
    : [];

  const content = (
    <div
      ref={(el) => {
        menuRef.current = el;
        setPopEl(el);
      }}
      className={`cz-tbox-pop${inline ? ' is-inline' : ''}${leaving && !inline ? ' is-leaving' : ''}${drag ? ' is-dragging' : ''}`}
      role="menu"
      aria-label="工具箱"
      style={!inline && anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...(!inline ? inertLeaving(leaving) : {})}
    >
      <div
        ref={trayRef}
        className={`cz-tbox-tray${effTarget === 'tray' && drag?.from === 'grid' ? ' is-over' : ''}${trayBlocked ? ' is-blocked' : ''}`}
      >
        <span className="cz-tbox-tray__label">
          {trayBlocked ? (isFixed(dragTool!.id) ? '标题栏已有' : `最多 ${TOOLBOX_MAX_TOPBAR} 个`) : '顶栏'}
        </span>
        <div className="cz-tbox-tray__icons">
          {trayIds.map((id) => {
            if (id === PH) return <span key={PH} data-toolbox-slot={PH} className="cz-tbox-slot is-ph" aria-hidden="true" />;
            const t = TOOL_BY_ID.get(id)!;
            return (
              <button
                key={id}
                type="button"
                data-flip={id}
                data-toolbox-slot={id}
                role="menuitem"
                className={`cz-tbox-slot${activeTool === id ? ' is-active' : ''}`}
                title={`${t.name}（拖回下方取下）`}
                aria-label={`${t.name}，在顶栏`}
                onPointerDown={(e) => onPointerDown(e, id, 'tray')}
                onClick={() => select(id)}
                onContextMenu={(e) => openCtx(e, id)}
                onKeyDown={(e) => onItemKey(e, id)}
              >
                <Icon name={t.icon} size={15} />
                {dotOf(id) && <span className="cz-tbox-dot" aria-hidden="true" />}
              </button>
            );
          })}
          {Array.from({ length: emptySlots }, (_, i) => (
            <span key={`e${i}`} className="cz-tbox-slot is-empty" aria-hidden="true" />
          ))}
        </div>
      </div>

      <div className="cz-tbox-grid" ref={gridRef}>
        {gridIds.map((id) => {
          if (id === PH) {
            return (
              <div key={PH} data-toolbox-cell={PH} className="cz-tbox-cell is-ph" aria-hidden="true">
                <span className="cz-tbox-tile" />
                <span className="cz-tbox-name">&nbsp;</span>
              </div>
            );
          }
          const t = TOOL_BY_ID.get(id)!;
          const showDot = dotOf(id);
          return (
            <div
              key={id}
              data-flip={id}
              data-toolbox-cell={id}
              data-toolbox-row={id}
              role="menuitem"
              tabIndex={0}
              className={`cz-tbox-cell${activeTool === id ? ' is-active' : ''}`}
              title={isFixed(id) ? `${t.name}（标题栏已有入口）` : `${t.name}（拖到上方放进顶栏）`}
              onPointerDown={(e) => onPointerDown(e, id, 'grid')}
              onClick={() => select(id)}
              onContextMenu={(e) => openCtx(e, id)}
              onKeyDown={(e) => onItemKey(e, id)}
            >
              <span className="cz-tbox-tile">
                <Icon name={t.icon} size={18} />
                {showDot && (
                  <span className="cz-tbox-dot" aria-label={id === 'checkin' ? '今日有待签到账号' : '有云端额度已停用'} />
                )}
              </span>
              <span className="cz-tbox-name">{t.name}</span>
            </div>
          );
        })}
      </div>
      <div className="cz-tbox-foot">拖动图标：放进顶栏、取下或换位置</div>
    </div>
  );

  const overlays = (
    <>
      {drag && dragTool && createPortal(
        <div
          className={`cz-tbox-ghost${effTarget === 'tray' ? ' is-slot' : ''}${!drag.target ? ' is-out' : ''}`}
          style={{ left: drag.x, top: drag.y }}
          aria-hidden="true"
        >
          <Icon name={dragTool.icon} size={effTarget === 'tray' ? 15 : 18} />
        </div>,
        document.body,
      )}
      {ctx && <Menu anchor={null} at={{ x: ctx.x, y: ctx.y }} items={ctxItems} onClose={() => setCtx(null)} minWidth={160} />}
    </>
  );

  if (inline) return <>{content}{overlays}</>;
  return createPortal(<>{content}{overlays}</>, document.body);
}
