// 内置浏览器的画面区（远程与无界面主机）：canvas 显示推流帧，鼠标 / 键盘 / 触屏转发给页面；抓取模式下悬停高亮元素、点击抓取。
// 面板内容区尺寸防抖上报服务端，由服务端调整 Chrome 窗口使视口跟随面板比例；画面仍按比例缩放兜底。键盘输入走一个透明 textarea：普通按键转成 keyDown / keyUp，输入法上屏和粘贴的文字整句发 input_text。
// 触屏：点按 = 点击；单指滑动 = 滚动；按住约 0.35 秒再拖 = 拖动（滑块）；双指 = 放大和平移画面。点画面不弹键盘，键盘由外面的按钮聚焦 imeRef。
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import type { BrowserHover, BrowserPickResult } from '@cosyee/shared';
import { api } from '../../core/api';
import { buttonName, heldButton, isLocalKey, keyMsg, mouseMsg, textMsg, toPage, wheelMsg, type PageSize } from './input';
import type { BrowserStream } from './useBrowserStream';

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const DOUBLE_CLICK_MS = 400;
const LONG_PRESS_MS = 350;
const TAP_SLOP = 8;
const MAX_ZOOM = 4;
const PANEL_SIZE_DEBOUNCE_MS = 250;
const NO_MODS = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };

/** 手机上默认放大到铺满高度：缩放 = clamp(铺满, 1, 2.2) */
export function fitZoom(stage: PageSize, disp: PageSize): number {
  if (disp.height <= 0) return 1;
  return Math.min(2.2, Math.max(1, stage.height / disp.height));
}

/** 平移夹在画面边缘以内（放大后不能拖出空白） */
export function clampPan(v: { x: number; y: number }, z: number, stage: PageSize, disp: PageSize): { x: number; y: number } {
  const mx = Math.max(0, (disp.width * z - stage.width) / 2);
  const my = Math.max(0, (disp.height * z - stage.height) / 2);
  return { x: Math.min(mx, Math.max(-mx, v.x)), y: Math.min(my, Math.max(-my, v.y)) };
}

export interface BrowserViewProps {
  /** 身份 id */
  profile: string;
  canvasRef: RefObject<HTMLCanvasElement>;
  /** 隐藏输入框：外面的「键盘」按钮在手势里同步 focus 它 */
  imeRef: RefObject<HTMLTextAreaElement>;
  stream: BrowserStream;
  capture: boolean;
  /** 手机布局：默认放大到铺满高度 */
  touchFit?: boolean;
  onCancelCapture: () => void;
  onPicked: (r: BrowserPickResult) => void;
  onError: (message: string) => void;
  /** 盖在画面区上的弹层（提示框、下拉、登录框、选文件）；拿到把页面矩形换成画面区坐标的函数 */
  overlays?: (anchor: (r: { x: number; y: number; w: number; h: number }) => { left: number; top: number; width: number; height: number } | null) => ReactNode;
}

type Gesture =
  | { kind: 'pending'; id: number; x0: number; y0: number; t0: number; timer: number }
  | { kind: 'scroll'; id: number; lx: number; ly: number }
  | { kind: 'drag'; id: number }
  | { kind: 'pinch'; d0: number; z0: number; mx: number; my: number; pan0: { x: number; y: number } }
  | null;

export function BrowserView({ profile, canvasRef, imeRef, stream, capture, touchFit, onCancelCapture, onPicked, onError, overlays }: BrowserViewProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<PageSize | null>(null);
  const [hover, setHover] = useState<BrowserHover | null>(null);
  const [picking, setPicking] = useState(false);
  const [focused, setFocused] = useState(false);
  const [zoom, setZoom] = useState<{ z: number; x: number; y: number } | null>(null);
  const { page, send, state: streamState } = stream;
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const pageRef = useRef(page);
  pageRef.current = page;

  const reportPanelSize = useCallback((width?: number, height?: number) => {
    const el = stageRef.current;
    const w = Math.round(width ?? el?.getBoundingClientRect().width ?? 0);
    const h = Math.round(height ?? el?.getBoundingClientRect().height ?? 0);
    if (w < 100 || h < 100) return;
    send({ type: 'panel_size', width: w, height: h, dpr: window.devicePixelRatio || 1 });
  }, [send]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(([e]) => {
      const r = e!.contentRect;
      setStage((s) => (s && s.width === Math.floor(r.width) && s.height === Math.floor(r.height) ? s : { width: Math.floor(r.width), height: Math.floor(r.height) }));
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      if (w >= 100 && h >= 100) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          reportPanelSize(w, h);
        }, PANEL_SIZE_DEBOUNCE_MS);
      }
    });
    ro.observe(el);
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
    };
  }, [reportPanelSize]);

  // 连接（含重连）成功、页面重新可见时补报一次当前面板尺寸
  useEffect(() => {
    if (streamState === 'open') reportPanelSize();
  }, [streamState, reportPanelSize]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') reportPanelSize();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [reportPanelSize]);

  useEffect(() => {
    if (!capture) setHover(null);
  }, [capture]);

  const scale = page && stage ? Math.min(stage.width / page.width, stage.height / page.height) : 1;
  const disp = page ? { width: Math.round(page.width * scale), height: Math.round(page.height * scale) } : null;

  // 画面或画面区尺寸变了：回到默认缩放（手机铺满高度，其他 1 倍）
  const fitKey = disp && stage ? `${disp.width}x${disp.height}@${stage.width}x${stage.height}:${touchFit ? 1 : 0}` : '';
  useEffect(() => {
    if (!disp || !stage) return setZoom(null);
    const z = touchFit ? fitZoom(stage, disp) : 1;
    setZoom({ z, ...clampPan({ x: 0, y: 0 }, z, stage, disp) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey]);
  const z = zoom?.z ?? 1;

  const pos = useCallback((e: { clientX: number; clientY: number }) => {
    const c = canvasRef.current;
    const p = pageRef.current;
    return c && p ? toPage(e.clientX, e.clientY, c.getBoundingClientRect(), p) : null;
  }, [canvasRef]);

  /** 页面矩形 → 画面区内坐标（弹层锚定用） */
  const anchor = useCallback((r: { x: number; y: number; w: number; h: number }) => {
    const c = canvasRef.current;
    const s = stageRef.current;
    const p = pageRef.current;
    if (!c || !s || !p) return null;
    const cr = c.getBoundingClientRect();
    const sr = s.getBoundingClientRect();
    const k = cr.width / p.width;
    return { left: cr.left - sr.left + r.x * k, top: cr.top - sr.top + r.y * k, width: r.w * k, height: r.h * k };
  }, [canvasRef]);

  // 悬停高亮：同一时间只有一个请求，期间的移动只保留最后一个点
  const hoverBusy = useRef(false);
  const hoverNext = useRef<{ x: number; y: number } | null>(null);
  const hoverAt = useCallback(async (p: { x: number; y: number }) => {
    hoverNext.current = p;
    if (hoverBusy.current) return;
    hoverBusy.current = true;
    try {
      while (hoverNext.current) {
        const q = hoverNext.current;
        hoverNext.current = null;
        const h = await api.browserHover(profile, q.x, q.y).catch(() => null);
        if (captureRef.current) setHover(h);
      }
    } finally {
      hoverBusy.current = false;
    }
  }, [profile]);

  const pick = useCallback(async (p: { x: number; y: number }) => {
    setPicking(true);
    try {
      onPicked(await api.browserPick(profile, p.x, p.y));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
    }
  }, [profile, onPicked, onError]);

  // 滚轮要能 preventDefault（不让外层滚动），React 的 onWheel 是被动监听，只能自己挂
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    // 每帧合并一次：触控板一秒几十上百个 wheel 事件，逐个发会刷爆连接
    let acc: { dx: number; dy: number; x: number; y: number; mods: typeof NO_MODS } | null = null;
    let frame = 0;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 600 : 1;
      const mods = { altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey };
      acc = { dx: (acc?.dx ?? 0) + e.deltaX * k, dy: (acc?.dy ?? 0) + e.deltaY * k, x: e.clientX, y: e.clientY, mods };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const a = acc;
        acc = null;
        const p = a && pos({ clientX: a.x, clientY: a.y });
        if (a && p && (a.dx || a.dy)) send(wheelMsg(p, { deltaX: a.dx, deltaY: a.dy, deltaMode: 0, ...a.mods }));
      });
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      c.removeEventListener('wheel', onWheel);
      cancelAnimationFrame(frame);
    };
  }, [canvasRef, pos, send]);

  const lastPress = useRef({ t: 0, x: 0, y: 0, n: 0 });
  const moveFrame = useRef(0);
  const moveEvent = useRef<{ clientX: number; clientY: number; buttons: number; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean } | null>(null);
  useEffect(() => () => cancelAnimationFrame(moveFrame.current), []);

  // ── 触屏 ──
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture>(null);
  const wheelAcc = useRef({ dx: 0, dy: 0, x: 0, y: 0, frame: 0 });
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const endGesture = () => {
    const g = gesture.current;
    if (g?.kind === 'pending') window.clearTimeout(g.timer);
    gesture.current = null;
  };
  useEffect(() => () => {
    endGesture();
    cancelAnimationFrame(wheelAcc.current.frame);
  }, []);

  /** 手指位移 → 页面滚动（按画面缩放换成页面像素，每帧合并一次） */
  const scrollBy = (cx: number, cy: number, dx: number, dy: number) => {
    const c = canvasRef.current;
    const p = pageRef.current;
    if (!c || !p) return;
    const k = p.width / Math.max(1, c.getBoundingClientRect().width);
    const a = wheelAcc.current;
    a.dx -= dx * k;
    a.dy -= dy * k;
    a.x = cx;
    a.y = cy;
    if (a.frame) return;
    a.frame = requestAnimationFrame(() => {
      a.frame = 0;
      const q = pos({ clientX: a.x, clientY: a.y });
      if (q && (Math.abs(a.dx) >= 1 || Math.abs(a.dy) >= 1)) send(wheelMsg(q, { deltaX: a.dx, deltaY: a.dy, deltaMode: 0, ...NO_MODS }));
      a.dx = 0;
      a.dy = 0;
    });
  };

  const touchDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    e.currentTarget.setPointerCapture(e.pointerId);
    if (touches.current.size === 2 && stage && disp) {
      // 第二根手指：改成缩放平移；正在拖动的先松开，避免按键卡住
      const g = gesture.current;
      if (g?.kind === 'drag') {
        const p = pos(e);
        if (p) send(mouseMsg('mouseReleased', p, 'left', 1, NO_MODS));
      }
      endGesture();
      const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const cur = zoomRef.current ?? { z: 1, x: 0, y: 0 };
      gesture.current = { kind: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, z0: cur.z, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, pan0: { x: cur.x, y: cur.y } };
      return;
    }
    if (touches.current.size > 1) return;
    const id = e.pointerId;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const timer = window.setTimeout(() => {
      const g = gesture.current;
      if (g?.kind !== 'pending' || g.id !== id || captureRef.current) return;
      const p = pos({ clientX: x0, clientY: y0 });
      if (!p) return;
      gesture.current = { kind: 'drag', id };
      navigator.vibrate?.(10);
      send(mouseMsg('mousePressed', p, 'left', 1, NO_MODS));
    }, LONG_PRESS_MS);
    gesture.current = { kind: 'pending', id, x0, y0, t0: e.timeStamp, timer };
  };

  const touchMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const prev = touches.current.get(e.pointerId);
    if (!prev) return;
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    if (g.kind === 'pinch') {
      if (touches.current.size < 2 || !stage || !disp) return;
      const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const nz = Math.min(MAX_ZOOM, Math.max(1, (g.z0 * Math.hypot(a.x - b.x, a.y - b.y)) / g.d0));
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      setZoom({ z: nz, ...clampPan({ x: g.pan0.x + (mx - g.mx), y: g.pan0.y + (my - g.my) }, nz, stage, disp) });
      return;
    }
    if (g.id !== e.pointerId) return;
    if (g.kind === 'pending') {
      if (Math.hypot(e.clientX - g.x0, e.clientY - g.y0) < TAP_SLOP) return;
      window.clearTimeout(g.timer);
      gesture.current = { kind: 'scroll', id: g.id, lx: g.x0, ly: g.y0 };
    }
    const cur = gesture.current;
    if (cur?.kind === 'scroll') {
      scrollBy(e.clientX, e.clientY, e.clientX - cur.lx, e.clientY - cur.ly);
      cur.lx = e.clientX;
      cur.ly = e.clientY;
    } else if (cur?.kind === 'drag') {
      const p = pos(e);
      if (p) send(mouseMsg('mouseMoved', p, 'left', 0, NO_MODS));
    }
  };

  const touchUp = (e: ReactPointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    touches.current.delete(e.pointerId);
    const g = gesture.current;
    if (!g) return;
    if (g.kind === 'pinch') {
      if (touches.current.size === 0) gesture.current = null;
      return;
    }
    if (g.id !== e.pointerId) return;
    const p = pos(e);
    if (g.kind === 'pending' && !cancelled && p) {
      if (captureRef.current) {
        if (!picking) void pick(p);
      } else {
        send(mouseMsg('mousePressed', p, 'left', 1, NO_MODS));
        send(mouseMsg('mouseReleased', p, 'left', 1, NO_MODS));
      }
    } else if (g.kind === 'drag' && p) {
      send(mouseMsg('mouseReleased', p, 'left', 1, NO_MODS));
    }
    endGesture();
  };

  // ── 鼠标 / 触控笔 ──
  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (e.pointerType === 'touch') return touchDown(e);
    imeRef.current?.focus({ preventScroll: true });
    const p = pos(e);
    if (!p) return;
    if (capture) {
      if (e.button === 0 && !picking) void pick(p);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    // pointer 事件的 detail 恒为 0，连击次数自己数
    const l = lastPress.current;
    const n = e.timeStamp - l.t < DOUBLE_CLICK_MS && Math.abs(e.clientX - l.x) < 5 && Math.abs(e.clientY - l.y) < 5 ? Math.min(l.n + 1, 3) : 1;
    lastPress.current = { t: e.timeStamp, x: e.clientX, y: e.clientY, n };
    send(mouseMsg('mousePressed', p, buttonName(e.button), n, e));
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch') return touchUp(e, false);
    if (capture) return;
    const p = pos(e);
    if (p) send(mouseMsg('mouseReleased', p, buttonName(e.button), lastPress.current.n, e));
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch') return touchMove(e);
    const { clientX, clientY, buttons, altKey, ctrlKey, metaKey, shiftKey } = e;
    moveEvent.current = { clientX, clientY, buttons, altKey, ctrlKey, metaKey, shiftKey };
    if (moveFrame.current) return;
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = 0;
      const m = moveEvent.current;
      const p = m && pos(m);
      if (!m || !p) return;
      if (captureRef.current) void hoverAt(p);
      else send(mouseMsg('mouseMoved', p, heldButton(m.buttons), 0, m));
    });
  };

  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>, type: 'keyDown' | 'keyUp') => {
    if (e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229) return; // 输入法组字中
    if (isLocalKey(e, MAC)) return;
    if (type === 'keyDown' && capture && e.key === 'Escape') {
      e.preventDefault();
      onCancelCapture();
      return;
    }
    e.preventDefault();
    send(keyMsg(type, e));
  };
  const sendText = (text: string) => {
    const m = textMsg(text);
    if (m) send(m);
  };

  const box = hover?.rect && hover.rect.width > 0 && hover.rect.height > 0 ? hover.rect : null;
  const tx = zoom ? `translate(${zoom.x}px, ${zoom.y}px) scale(${z})` : undefined;

  return (
    <div ref={stageRef} className={`cz-br__stage${capture ? ' is-capture' : ''}${focused ? ' is-focused' : ''}`}>
      <div
        className="cz-br__screen"
        style={disp ? { width: disp.width, height: disp.height, ...(zoom && (zoom.z !== 1 || zoom.x || zoom.y) ? { transform: tx } : {}) } : { visibility: 'hidden' }}
      >
        <canvas
          ref={canvasRef}
          className="cz-br__canvas"
          data-cosyee-browser-canvas=""
          aria-label="网页画面"
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerMove={onPointerMove}
          onPointerCancel={(e) => e.pointerType === 'touch' && touchUp(e, true)}
          onPointerLeave={() => setHover(null)}
          onContextMenu={(e) => e.preventDefault()}
        />
        {capture && box && (
          <div className="cz-br__hl" style={{ left: box.x * scale, top: box.y * scale, width: box.width * scale, height: box.height * scale }}>
            <span className="cz-br__hl-label">{hover!.label}</span>
          </div>
        )}
        <textarea
          ref={imeRef}
          className="cz-br__ime"
          aria-label="向网页输入"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => onKey(e, 'keyDown')}
          onKeyUp={(e) => onKey(e, 'keyUp')}
          onCompositionEnd={(e) => {
            sendText(e.data);
            e.currentTarget.value = '';
          }}
          onPaste={(e) => {
            e.preventDefault();
            sendText(e.clipboardData.getData('text/plain'));
          }}
          onInput={(e) => {
            const ne = e.nativeEvent as InputEvent;
            if (ne.isComposing) return;
            // 桌面的按键在 keydown 里已 preventDefault，不会走到这里；手机软键盘多发 keyCode 229，字和退格从 input 事件拿
            if (ne.inputType === 'insertText' && ne.data) sendText(ne.data);
            else if (ne.inputType === 'deleteContentBackward') {
              const k = { key: 'Backspace', code: 'Backspace', keyCode: 8, ...NO_MODS };
              send(keyMsg('keyDown', k));
              send(keyMsg('keyUp', k));
            } else if (ne.inputType === 'insertLineBreak') {
              const k = { key: 'Enter', code: 'Enter', keyCode: 13, ...NO_MODS };
              send(keyMsg('keyDown', k));
              send(keyMsg('keyUp', k));
            }
            e.currentTarget.value = '';
          }}
        />
      </div>
      {overlays?.(anchor)}
      {picking && <div className="cz-br__busy">正在抓取…</div>}
    </div>
  );
}
