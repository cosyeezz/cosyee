// 工具箱菜单改版方向稿（只做稿，不接正式组件）：
// http://127.0.0.1:5273/?dev=toolbox-draft&theme=dark|light
// 方向 B「图标格 + 顶栏托盘」：上方托盘 = 顶栏图标（按顺序），下方 3 列格子 = 其余工具。
// 每个工具只出现在一处：拖到上方固定到顶栏，拖回下方取下；托盘内拖动调整顺序。
// 点击打开工具；鼠标拖动超过 4px 起拖，触屏长按 280ms 起拖；右键 / Shift+F10 有同样的移动菜单。
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { Icon, type IconName } from '../ui/icons/Icon';
import './toolbox-draft.css';

type ToolId = 'twofa' | 'browser' | 'checkin' | 'tailnet' | 'speech' | 'files' | 'design' | 'collab' | 'android';
type Zone = 'tray' | 'grid';

interface Tool {
  id: ToolId;
  name: string;
  icon: IconName;
  /** 客户端标题栏已有入口，不能放进顶栏 */
  fixed?: boolean;
}

const TOOLS: Tool[] = [
  { id: 'twofa', name: '两步验证', icon: 'twofa' },
  { id: 'browser', name: '内置浏览器', icon: 'globe' },
  { id: 'checkin', name: '每日签到', icon: 'checkin' },
  { id: 'tailnet', name: 'Tailscale', icon: 'tailnet' },
  { id: 'speech', name: '语音用量', icon: 'waveform' },
  { id: 'files', name: '文件传输', icon: 'transfer', fixed: true },
  { id: 'design', name: '设计系统', icon: 'palette' },
  { id: 'collab', name: '跨机协同', icon: 'collab-pc', fixed: true },
  { id: 'android', name: '安卓模拟器', icon: 'android' },
];
const byId = new Map(TOOLS.map((t) => [t.id, t]));
const MAX_PINS = 5;

function useTheme() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (mq?.matches && !document.documentElement.dataset.motion) document.documentElement.dataset.motion = 'reduce';
  }, []);
}

/**
 * 简易 FLIP：容器内 [data-flip] 元素位置变化时从旧位置滑到新位置。
 * seed 里放「本次应从哪里飞来」的位置（松手时的拖影位置），用于落位动画。
 */
function useFlip(ref: RefObject<HTMLElement | null>, key: string, seed: { current: Map<string, DOMRect> }) {
  const prev = useRef<Map<string, DOMRect> | null>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const reduce = document.documentElement.dataset.motion === 'reduce';
    const next = new Map<string, DOMRect>();
    root.querySelectorAll<HTMLElement>('[data-flip]').forEach((n) => {
      const id = n.dataset.flip!;
      const r = n.getBoundingClientRect();
      next.set(id, r);
      if (!prev.current || reduce) return;
      const p = seed.current.get(id) ?? prev.current.get(id);
      if (p) {
        const dx = p.left + p.width / 2 - (r.left + r.width / 2);
        const dy = p.top + p.height / 2 - (r.top + r.height / 2);
        const s = p.width / r.width;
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
  }, [ref, key, seed]);
}

interface DragState {
  id: ToolId;
  from: Zone;
  fromIndex: number;
  x: number;
  y: number;
  /** 指针当前所在的可放区域；null = 区域外，松手复位 */
  target: Zone | null;
  index: number;
}

/* ───── 模拟标题栏：顶栏工具图标 + GitHub + 工具箱按钮 ───── */
function Topbar({ pins, dot }: { pins: ToolId[]; dot?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const seed = useRef(new Map<string, DOMRect>());
  useFlip(ref, pins.join(','), seed);
  return (
    <div className="tb-bar">
      <span className="tb-bar__title">Cosyee</span>
      <div className="tb-bar__icons" ref={ref}>
        {pins.map((id) => (
          <span key={id} data-flip={id} className="tb-bar__btn" title={byId.get(id)!.name}>
            <Icon name={byId.get(id)!.icon} size={16} />
            {id === 'checkin' && dot && <span className="tb-dot" />}
          </span>
        ))}
        <span data-flip="__gh" className="tb-bar__btn">
          <Icon name="github" size={16} />
        </span>
        <span data-flip="__box" className="tb-bar__btn is-open" title="工具箱">
          <Icon name="toolbox" size={16} />
          {dot && !pins.includes('checkin') && <span className="tb-dot" />}
        </span>
      </div>
    </div>
  );
}

function ToolboxB() {
  const [pins, setPins] = useState<ToolId[]>(['browser', 'speech']);
  /** 下方格子的顺序（含顶栏里的，渲染时跳过） */
  const [order, setOrder] = useState<ToolId[]>(() => TOOLS.map((t) => t.id));
  const [drag, setDrag] = useState<DragState | null>(null);
  const [menu, setMenu] = useState<{ id: ToolId; x: number; y: number } | null>(null);
  const [opened, setOpened] = useState<ToolId | null>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const seed = useRef(new Map<string, DOMRect>());
  const suppressClick = useRef(false);
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const full = pins.length >= MAX_PINS;

  const effTarget: Zone | null = drag ? drag.target ?? drag.from : null;
  const effIndex = drag ? (drag.target ? drag.index : drag.fromIndex) : -1;

  // 托盘：去掉正在拖的，若拖影停在托盘则在 index 处插入占位
  const trayIds: (ToolId | '__ph')[] = pins.filter((id) => id !== drag?.id);
  if (drag && effTarget === 'tray') trayIds.splice(Math.min(effIndex, trayIds.length), 0, '__ph');
  // 格子：按固定顺序列出不在顶栏的；正在拖的只在拖影停在格子区时以占位出现
  const gridIds: (ToolId | '__ph')[] = order.filter((id) => id !== drag?.id && !pins.includes(id));
  if (drag && effTarget === 'grid') {
    const at = drag.target === 'grid' ? drag.index : order.filter((id) => !pins.includes(id)).indexOf(drag.id);
    gridIds.splice(Math.max(0, Math.min(at, gridIds.length)), 0, '__ph');
  }

  useFlip(popRef, `${trayIds.join(',')}|${gridIds.join(',')}`, seed);

  const canEnterTray = (d: { id: ToolId; from: Zone }) =>
    d.from === 'tray' || (!byId.get(d.id)!.fixed && pinsRef.current.length < MAX_PINS);

  const hitTest = (d: DragState, x: number, y: number): DragState => {
    const inflate = (r: DOMRect, p: number) => x >= r.left - p && x <= r.right + p && y >= r.top - p && y <= r.bottom + p;
    const tr = trayRef.current?.getBoundingClientRect();
    const gr = gridRef.current?.getBoundingClientRect();
    // 用 offsetLeft/Top（不受 FLIP 动画 transform 影响）换算到浮层坐标，避免换位时来回抖
    const pop = popRef.current!;
    const pr = pop.getBoundingClientRect();
    const px = x - pr.left - pop.clientLeft;
    const py = y - pr.top - pop.clientTop;
    const items = (root: HTMLElement, attr: string) =>
      Array.from(root.querySelectorAll<HTMLElement>(`[${attr}]`)).filter((n) => {
        const v = n.getAttribute(attr);
        return v !== d.id && v !== '__ph';
      });
    if (tr && inflate(tr, 10) && canEnterTray(d)) {
      const index = items(trayRef.current!, 'data-slot').filter((n) => n.offsetLeft + n.offsetWidth / 2 < px).length;
      return { ...d, x, y, target: 'tray', index };
    }
    if (gr && inflate(gr, 6)) {
      // 二维格子：整行在指针上方的，或同一行且中心在指针左侧的，都算排在前面
      const index = items(gridRef.current!, 'data-cell').filter((n) => {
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
    if (ghost) seed.current.set(d.id, ghost);
    const curPins = pinsRef.current;
    const nextPins = curPins.filter((x) => x !== d.id);
    if (t === 'tray') {
      nextPins.splice(Math.min(d.index, nextPins.length), 0, d.id);
    } else {
      // 落在格子第 index 位：插到当前可见格子里第 index 个之前
      setOrder((o) => {
        const visible = o.filter((x) => x !== d.id && !nextPins.includes(x));
        const before = visible[d.index];
        const rest = o.filter((x) => x !== d.id);
        const at = before ? rest.indexOf(before) : rest.length;
        rest.splice(at, 0, d.id);
        return rest;
      });
    }
    setPins(nextPins);
  };

  const onPointerDown = (e: ReactPointerEvent, id: ToolId, from: Zone) => {
    if (e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    const touch = e.pointerType !== 'mouse';
    const fromIndex = from === 'tray' ? pinsRef.current.indexOf(id) : 0;
    let state: DragState | null = null;
    let timer = 0;

    const begin = (x: number, y: number) => {
      setMenu(null);
      state = hitTest({ id, from, fromIndex, x, y, target: from, index: fromIndex }, x, y);
      setDrag(state);
      navigator.vibrate?.(8);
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
        const g = document.querySelector('.tb-ghost')?.getBoundingClientRect() ?? null;
        commit(state, g);
        setDrag(null);
      }
      cleanup();
    };
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    if (touch) timer = window.setTimeout(() => begin(sx, sy), 280);
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const open = (id: ToolId) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    setOpened(id);
  };

  const moveTo = (id: ToolId, zone: Zone) => {
    setMenu(null);
    setPins((p) => (zone === 'grid' ? p.filter((x) => x !== id) : p.includes(id) || p.length >= MAX_PINS ? p : [...p, id]));
  };

  const openMenu = (e: ReactMouseEvent | ReactKeyboardEvent, id: ToolId) => {
    e.preventDefault();
    const pop = popRef.current!.getBoundingClientRect();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = 'clientX' in e && e.clientX ? e.clientX : r.left + r.width / 2;
    const y = 'clientY' in e && e.clientY ? e.clientY : r.bottom;
    setMenu({ id, x: x - pop.left, y: y - pop.top });
  };
  const keyMenu = (e: ReactKeyboardEvent, id: ToolId) => {
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) openMenu(e, id);
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setOpened(id);
    }
  };

  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (!(e.target as HTMLElement).closest('.tb-ctx')) setMenu(null);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null);
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [menu]);

  const dragTool = drag ? byId.get(drag.id)! : null;
  const trayBlocked = !!drag && drag.from === 'grid' && !canEnterTray(drag);
  const emptySlots = Math.max(0, MAX_PINS - trayIds.length);

  return (
    <div className="tb-stage">
      <Topbar pins={pins} dot />
      <div className={`tb-pop tb-b${drag ? ' is-dragging' : ''}`} role="menu" aria-label="工具箱" ref={popRef}>
        <div
          ref={trayRef}
          className={`tb-b-tray${effTarget === 'tray' && drag?.from === 'grid' ? ' is-over' : ''}${trayBlocked ? ' is-blocked' : ''}`}
        >
          <span className="tb-b-tray__label">{trayBlocked ? (dragTool!.fixed ? '标题栏已有' : `最多 ${MAX_PINS} 个`) : '顶栏'}</span>
          <div className="tb-b-tray__icons">
            {trayIds.map((id) =>
              id === '__ph' ? (
                <span key="__ph" data-slot="__ph" className="tb-b-slot is-ph" aria-hidden="true" />
              ) : (
                <button
                  key={id}
                  type="button"
                  data-flip={id}
                  data-slot={id}
                  role="menuitem"
                  className={`tb-b-slot${opened === id ? ' is-active' : ''}`}
                  title={`${byId.get(id)!.name}（拖回下方取下）`}
                  aria-label={`${byId.get(id)!.name}，在顶栏`}
                  onPointerDown={(e) => onPointerDown(e, id, 'tray')}
                  onClick={() => open(id)}
                  onContextMenu={(e) => openMenu(e, id)}
                  onKeyDown={(e) => keyMenu(e, id)}
                >
                  <Icon name={byId.get(id)!.icon} size={15} />
                  {id === 'checkin' && <span className="tb-dot" />}
                </button>
              ),
            )}
            {Array.from({ length: emptySlots }, (_, i) => (
              <span key={`e${i}`} className="tb-b-slot is-empty" aria-hidden="true" />
            ))}
          </div>
        </div>

        <div className="tb-b-grid" ref={gridRef}>
          {gridIds.map((id) => {
            if (id === '__ph') {
              return (
                <div key="__ph" data-cell="__ph" className="tb-b-cell is-ph" aria-hidden="true">
                  <span className="tb-b-tile" />
                  <span className="tb-b-name">&nbsp;</span>
                </div>
              );
            }
            const t = byId.get(id)!;
            return (
              <div
                key={id}
                data-flip={id}
                data-cell={id}
                role="menuitem"
                tabIndex={0}
                className={`tb-b-cell${opened === id ? ' is-active' : ''}`}
                title={t.fixed ? `${t.name}（标题栏已有入口）` : `${t.name}（拖到上方放进顶栏）`}
                onPointerDown={(e) => onPointerDown(e, id, 'grid')}
                onClick={() => open(id)}
                onContextMenu={(e) => !t.fixed && openMenu(e, id)}
                onKeyDown={(e) => keyMenu(e, id)}
              >
                <span className="tb-b-tile">
                  <Icon name={t.icon} size={18} />
                  {t.id === 'checkin' && <span className="tb-dot" />}
                </span>
                <span className="tb-b-name">{t.name}</span>
              </div>
            );
          })}
        </div>

        {menu && (
          <div className="tb-ctx" role="menu" style={{ left: menu.x, top: menu.y }}>
            <button type="button" role="menuitem" onClick={() => { setOpened(menu.id); setMenu(null); }}>
              打开
            </button>
            {pins.includes(menu.id) ? (
              <button type="button" role="menuitem" onClick={() => moveTo(menu.id, 'grid')}>
                移出顶栏
              </button>
            ) : (
              <button type="button" role="menuitem" disabled={full} onClick={() => moveTo(menu.id, 'tray')}>
                {full ? `顶栏已满（${MAX_PINS} 个）` : '放进顶栏'}
              </button>
            )}
          </div>
        )}
      </div>

      {drag && dragTool && (
        <div
          className={`tb-ghost${effTarget === 'tray' ? ' is-slot' : ''}${!drag.target ? ' is-out' : ''}`}
          style={{ left: drag.x, top: drag.y }}
          aria-hidden="true"
        >
          <Icon name={dragTool.icon} size={effTarget === 'tray' ? 15 : 18} />
        </div>
      )}

      <div className="tb-status">{opened ? `已打开：${byId.get(opened)!.name}` : '点击打开 · 拖到上方放进顶栏 · 拖回下方取下'}</div>
    </div>
  );
}

export default function ToolboxDraft() {
  useTheme();
  const theme = typeof document !== 'undefined' ? document.documentElement.dataset.theme ?? 'dark' : 'dark';
  return (
    <div className="tb-page">
      <div className="tb-drafts">
        <section className="tb-col" data-draft="b">
          <h3 className="tb-col__title">B · 图标格 + 顶栏托盘（拖动移动）</h3>
          <ToolboxB />
        </section>
      </div>
      <a className="tb-theme" href={`?dev=toolbox-draft&theme=${theme === 'dark' ? 'light' : 'dark'}`}>
        {theme === 'dark' ? '浅色' : '深色'}
      </a>
    </div>
  );
}
