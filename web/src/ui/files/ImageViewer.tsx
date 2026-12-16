// 会话本地图片查看器（灯箱）：createPortal 到 body，z-index 130（高于 FilePreview 的 120）。
// 支持 FLIP 缩略图展开/收回、滚轮/捏合以光标或双指中点为中心缩放、拖动平移、双击切换、键盘操作、多图切换。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { pathBasename } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { useFiles } from './FileContext';
import './ImageViewer.css';

export interface ImageViewerProps {
  /** 同组全部图片路径 */
  paths: string[];
  /** 初始展示序号（0 起） */
  initialIndex: number;
  /** 与 paths 一一对应的图片地址；不给则按 rawUrl(path) 取 */
  srcs?: string[];
  /** paths 不是本地文件：隐藏下载 / 在文件管理器中显示 / 在预览中打开 */
  virtual?: boolean;
  /** 触发打开的元素：用于 FLIP 动画起止位置，以及关闭后还原焦点 */
  opener?: HTMLElement | null;
  /** 关闭完成回调；restoreFocus 表示是否应把焦点还给触发元素 */
  onClose: (restoreFocus: boolean) => void;
}

interface ViewTransform {
  tx: number;
  ty: number;
  scale: number;
}

interface ImgSize {
  diagram: boolean;
  nw: number;
  nh: number;
}

type AnimMode = 'none' | 'flip' | 'zoom';

const FLIP_MS = 260;
const ZOOM_MS = 180;
const ZOOM_STEP = 1.25;
const NARROW_W = 640;

// 图表上下各预留文件名和触屏缩放栏的高度，放大后也能拖出首尾节点。
function diagramInset(size: ImgSize, vh: number) {
  return size.diagram ? Math.min(76, vh / 4) : 0;
}

/** 适应窗口参数：桌面留白 48px、窄屏 16px，不把小图放大超过原始尺寸 */
function computeFit(size: ImgSize, vw: number, vh: number) {
  const { nw, nh } = size;
  const inset = diagramInset(size, vh);
  const pad = vw <= NARROW_W ? 16 : 48;
  const availW = Math.max(1, vw - pad * 2);
  const availH = Math.max(1, vh - Math.max(pad, inset) * 2);
  const fitScale = Math.min(availW / nw, availH / nh, 1);
  const maxScale = Math.max(fitScale * 8, 4);
  const tx = (vw - nw * fitScale) / 2;
  const ty = (vh - nh * fitScale) / 2;
  return { fitScale, maxScale, tx, ty };
}

/** 平移边界：某个方向比视口小时该方向居中；超出视口时不允许拖出空白边 */
function clampPan(tx: number, ty: number, scale: number, size: ImgSize, vw: number, vh: number) {
  const { nw, nh } = size;
  const inset = diagramInset(size, vh);
  const w = nw * scale;
  const h = nh * scale;
  return {
    tx: w <= vw ? (vw - w) / 2 : Math.min(0, Math.max(vw - w, tx)),
    ty: h <= vh - 2 * inset ? (vh - h) / 2 : Math.min(inset, Math.max(vh - inset - h, ty)),
  };
}

/** 以锚点 (cx, cy) 为中心缩放：光标/双指中点下的图片像素尽量保持原地不动 */
function zoomAround(
  cur: ViewTransform,
  nextScaleRaw: number,
  cx: number,
  cy: number,
  size: ImgSize,
  vw: number,
  vh: number,
): ViewTransform {
  const { fitScale, maxScale } = computeFit(size, vw, vh);
  const scale = Math.max(fitScale, Math.min(maxScale, nextScaleRaw));
  const ratio = cur.scale > 0 ? scale / cur.scale : 1;
  const rawTx = cx - (cx - cur.tx) * ratio;
  const rawTy = cy - (cy - cur.ty) * ratio;
  const { tx, ty } = clampPan(rawTx, rawTy, scale, size, vw, vh);
  return { tx, ty, scale };
}

function fmtTransform(v: ViewTransform): string {
  return `translate3d(${v.tx}px, ${v.ty}px, 0) scale(${v.scale})`;
}

/** 查找当前图片在页面上的可见缩略图矩形，作为 FLIP 动画的起点或终点 */
function getThumbRect(opener: HTMLElement | null | undefined, path: string): DOMRect | null {
  let candidate: HTMLElement | null = null;
  if (opener && opener.isConnected && opener.dataset.filePath === path && opener.classList.contains('cz-thumb')) {
    candidate = opener;
  } else {
    const thumbs = document.querySelectorAll<HTMLElement>('.cz-thumb[data-file-path]');
    for (const el of thumbs) {
      if (el.dataset.filePath === path) {
        candidate = el;
        break;
      }
    }
  }
  if (!candidate) return null;
  const target = candidate.querySelector('img') ?? candidate;
  const r = target.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return null;
  return r;
}

function rectToTransform(rect: DOMRect, nw: number, nh: number): ViewTransform {
  const scale = Math.min(rect.width / nw, rect.height / nh);
  const tx = rect.left + (rect.width - nw * scale) / 2;
  const ty = rect.top + (rect.height - nh * scale) / 2;
  return { tx, ty, scale };
}

export function ImageViewer({ paths, initialIndex, srcs, virtual = false, opener, onClose }: ImageViewerProps) {
  const ctx = useFiles();
  // 不是本地文件时，文件相关的操作（下载 / 在文件管理器中显示 / 在预览中打开）都不提供
  const files = virtual ? null : ctx;
  const safeInitial = Math.max(0, Math.min(initialIndex, Math.max(0, paths.length - 1)));
  const [index, setIndex] = useState(safeInitial);
  const currentPath = paths[index] ?? paths[0] ?? '';
  const name = pathBasename(currentPath) || currentPath;
  const src = srcs?.[index] ?? (ctx?.rawUrl ? ctx.rawUrl(currentPath) : '');

  const [vp, setVp] = useState(() => ({ vw: window.innerWidth, vh: window.innerHeight }));
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>(src ? 'loading' : 'error');
  const [size, setSize] = useState<ImgSize | null>(null);
  const [view, setView] = useState<ViewTransform>({ tx: 0, ty: 0, scale: 1 });
  const [animMode, setAnimMode] = useState<AnimMode>('none');
  const [phase, setPhase] = useState<'entering' | 'open' | 'closing'>('entering');
  const [fadeOutImg, setFadeOutImg] = useState(false);
  const [dragging, setDragging] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef<ViewTransform>(view);
  const sizeRef = useRef<ImgSize | null>(size);
  const vpRef = useRef(vp);
  const statusRef = useRef(status);
  const firstLoadedRef = useRef(false);
  const loadedPathRef = useRef<string | null>(null);
  const closingRef = useRef(false);
  const animTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const raf2Ref = useRef<number | null>(null);
  const prevSrcRef = useRef<{ path: string; src: string }>({ path: currentPath, src });

  viewRef.current = view;
  sizeRef.current = size;
  vpRef.current = vp;
  statusRef.current = status;

  // 指针与手势追踪（支持鼠标拖动 + 触屏单指平移 / 双指捏合 / 双击）
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    startedOnImg: boolean;
  } | null>(null);
  const pinchRef = useRef<{ dist: number; mx: number; my: number } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const clearAnimTimer = useCallback(() => {
    if (animTimerRef.current != null) {
      window.clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
  }, []);

  /** 应用变换；mode='none' 时同步写 DOM，避免滚轮/拖动产生一帧延迟 */
  const applyView = useCallback((next: ViewTransform, mode: AnimMode) => {
    clearAnimTimer();
    viewRef.current = next;
    const img = imgRef.current;
    if (img && mode === 'none') {
      img.classList.remove('is-anim-flip', 'is-anim-zoom');
      img.style.transform = fmtTransform(next);
    }
    setAnimMode(mode);
    setView(next);
    if (mode !== 'none') {
      const ms = mode === 'flip' ? FLIP_MS : ZOOM_MS;
      animTimerRef.current = window.setTimeout(() => {
        animTimerRef.current = null;
        if (!closingRef.current) setAnimMode('none');
      }, ms);
    }
  }, [clearAnimTimer]);

  // 卸载时清理所有定时器与 rAF
  useEffect(() => {
    return () => {
      clearAnimTimer();
      if (closeTimerRef.current != null) window.clearTimeout(closeTimerRef.current);
      if (rafRef.current != null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
        // StrictMode 模拟卸载会取消尚未触发的开场 FLIP rAF：复位标记以便重挂后继续播完
        loadedPathRef.current = null;
        firstLoadedRef.current = false;
      }
      if (raf2Ref.current != null) {
        window.cancelAnimationFrame(raf2Ref.current);
        raf2Ref.current = null;
        loadedPathRef.current = null;
        firstLoadedRef.current = false;
      }
    };
  }, [clearAnimTimer]);

  // 打开时聚焦查看器，并启动背景淡入
  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
    const id = window.requestAnimationFrame(() => {
      if (!closingRef.current) setPhase('open');
    });
    return () => window.cancelAnimationFrame(id);
  }, []);

  // 监听窗口尺寸变化，实时重新约束缩放与平移边界
  useEffect(() => {
    const onResize = () => {
      const nextVp = { vw: window.innerWidth, vh: window.innerHeight };
      vpRef.current = nextVp;
      setVp(nextVp);
      const sz = sizeRef.current;
      if (!sz || closingRef.current) return;
      const { fitScale, maxScale } = computeFit(sz, nextVp.vw, nextVp.vh);
      const cur = viewRef.current;
      const scale = Math.max(fitScale, Math.min(maxScale, cur.scale));
      const { tx, ty } = clampPan(cur.tx, cur.ty, scale, sz, nextVp.vw, nextVp.vh);
      applyView({ tx, ty, scale }, 'none');
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [applyView]);

  // 切换图片时重置加载与缩放状态（首次挂载不重置，避免打断缓存图的 FLIP 首帧）
  useEffect(() => {
    if (prevSrcRef.current.path === currentPath && prevSrcRef.current.src === src) return;
    prevSrcRef.current = { path: currentPath, src };
    loadedPathRef.current = null;
    setStatus(src ? 'loading' : 'error');
    setSize(null);
    sizeRef.current = null;
    setAnimMode('none');
  }, [currentPath, src]);

  // 图片加载完成（含缓存已完成的场景）；同一路径只处理一次，避免 complete + onLoad 重复触发打断 FLIP
  const handleImageReady = useCallback((img: HTMLImageElement) => {
    if (closingRef.current) return;
    if (loadedPathRef.current === currentPath) return;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) return;
    loadedPathRef.current = currentPath;
    const { vw, vh } = vpRef.current;
    const size = { nw, nh, diagram: img.src.startsWith('data:image/svg+xml') };
    const fit = computeFit(size, vw, vh);
    const target: ViewTransform = { tx: fit.tx, ty: fit.ty, scale: fit.fitScale };
    sizeRef.current = size;
    setSize(size);
    setStatus('ok');

    if (!firstLoadedRef.current) {
      firstLoadedRef.current = true;
      const rect = getThumbRect(opener, currentPath);
      if (rect) {
        const start = rectToTransform(rect, nw, nh);
        viewRef.current = start;
        img.classList.remove('is-anim-flip', 'is-anim-zoom');
        img.style.transform = fmtTransform(start);
        void img.offsetWidth;
        setAnimMode('none');
        setView(start);
        // 双 rAF 确保首帧先按缩略图位置绘制，再触发 260ms FLIP 过渡到视口居中
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          raf2Ref.current = window.requestAnimationFrame(() => {
            raf2Ref.current = null;
            if (closingRef.current) return;
            setPhase('open');
            applyView(target, 'flip');
          });
        });
        return;
      }
    }
    applyView(target, 'none');
  }, [opener, currentPath, applyView]);

  // 处理图片同步缓存完成的情况
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (img && loadedPathRef.current !== currentPath && img.complete && img.naturalWidth > 0) {
      handleImageReady(img);
    }
  }, [currentPath, status, handleImageReady]);

  // 请求关闭：若有可见缩略图则反向 FLIP 缩回，否则淡出
  const requestClose = useCallback((restoreFocus: boolean) => {
    if (closingRef.current) return;
    closingRef.current = true;
    clearAnimTimer();
    if (rafRef.current != null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (raf2Ref.current != null) {
      window.cancelAnimationFrame(raf2Ref.current);
      raf2Ref.current = null;
    }
    setPhase('closing');
    const sz = sizeRef.current;
    if (statusRef.current === 'ok' && sz) {
      const rect = getThumbRect(opener, currentPath);
      if (rect) {
        const end = rectToTransform(rect, sz.nw, sz.nh);
        viewRef.current = end;
        setAnimMode('flip');
        setView(end);
      } else {
        setAnimMode('flip');
        setFadeOutImg(true);
      }
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (restoreFocus && opener?.isConnected) opener.focus();
      onClose(restoreFocus);
    }, FLIP_MS);
  }, [clearAnimTimer, opener, currentPath, onClose]);

  const zoomTo = useCallback((nextScale: number, cx: number, cy: number, mode: AnimMode) => {
    const sz = sizeRef.current;
    if (!sz || statusRef.current !== 'ok' || closingRef.current) return;
    const { vw, vh } = vpRef.current;
    const next = zoomAround(viewRef.current, nextScale, cx, cy, sz, vw, vh);
    applyView(next, mode);
  }, [applyView]);

  const resetToFit = useCallback((mode: AnimMode = 'zoom') => {
    const sz = sizeRef.current;
    if (!sz || statusRef.current !== 'ok' || closingRef.current) return;
    const { vw, vh } = vpRef.current;
    const fit = computeFit(sz, vw, vh);
    applyView({ tx: fit.tx, ty: fit.ty, scale: fit.fitScale }, mode);
  }, [applyView]);

  const toggleDoubleZoom = useCallback((cx: number, cy: number) => {
    const sz = sizeRef.current;
    if (!sz || statusRef.current !== 'ok' || closingRef.current) return;
    const { vw, vh } = vpRef.current;
    const { fitScale, maxScale } = computeFit(sz, vw, vh);
    if (viewRef.current.scale <= fitScale + 0.01) {
      const targetScale = 1 > fitScale + 0.01 ? 1 : Math.min(maxScale, fitScale * 2);
      zoomTo(targetScale, cx, cy, 'zoom');
    } else {
      resetToFit('zoom');
    }
  }, [zoomTo, resetToFit]);

  const goPrev = useCallback(() => {
    setIndex((i) => (i > 0 ? i - 1 : i));
  }, []);

  const goNext = useCallback(() => {
    setIndex((i) => (i < paths.length - 1 ? i + 1 : i));
  }, [paths.length]);

  // 键盘操作（捕获阶段，避免透传给底下的 FilePreview）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (closingRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        requestClose(true);
      } else if (e.key === 'ArrowLeft' && paths.length > 1) {
        e.preventDefault();
        e.stopPropagation();
        goPrev();
      } else if (e.key === 'ArrowRight' && paths.length > 1) {
        e.preventDefault();
        e.stopPropagation();
        goNext();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        e.stopPropagation();
        zoomTo(viewRef.current.scale * ZOOM_STEP, vpRef.current.vw / 2, vpRef.current.vh / 2, 'zoom');
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        e.stopPropagation();
        zoomTo(viewRef.current.scale / ZOOM_STEP, vpRef.current.vw / 2, vpRef.current.vh / 2, 'zoom');
      } else if (e.key === '0') {
        e.preventDefault();
        e.stopPropagation();
        resetToFit('zoom');
      } else if (e.key === '1') {
        e.preventDefault();
        e.stopPropagation();
        zoomTo(1, vpRef.current.vw / 2, vpRef.current.vh / 2, 'zoom');
      }
    };
    const onBack = (e: Event) => {
      e.preventDefault();
      requestClose(true);
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('cosyee:back', onBack);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('cosyee:back', onBack);
    };
  }, [paths.length, requestClose, goPrev, goNext, zoomTo, resetToFit]);

  // 滚轮 / 触控板缩放（passive: false 以阻止底层页面滚动，无过渡延迟）
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (statusRef.current !== 'ok' || !sizeRef.current || closingRef.current) return;
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 100;
      dy = Math.max(-240, Math.min(240, dy));
      const factor = Math.exp(-dy * (e.ctrlKey ? 0.008 : 0.0022));
      zoomTo(viewRef.current.scale * factor, e.clientX, e.clientY, 'none');
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  // 指针移动与抬起监听（平移 / 双指捏合 / 点击空白关闭 / 触屏双击）
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      if (!pointersRef.current.has(e.pointerId)) return;
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const sz = sizeRef.current;
      if (!sz || statusRef.current !== 'ok' || closingRef.current) return;
      const { vw, vh } = vpRef.current;

      if (pointersRef.current.size === 2) {
        const pts = Array.from(pointersRef.current.values());
        const dist = Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y);
        const mx = (pts[0]!.x + pts[1]!.x) / 2;
        const my = (pts[0]!.y + pts[1]!.y) / 2;
        const prev = pinchRef.current;
        if (prev && prev.dist > 0 && dist > 0) {
          const factor = dist / prev.dist;
          const zoomed = zoomAround(viewRef.current, viewRef.current.scale * factor, prev.mx, prev.my, sz, vw, vh);
          const { tx, ty } = clampPan(zoomed.tx + (mx - prev.mx), zoomed.ty + (my - prev.my), zoomed.scale, sz, vw, vh);
          applyView({ tx, ty, scale: zoomed.scale }, 'none');
        }
        pinchRef.current = { dist, mx, my };
        if (dragRef.current) dragRef.current.moved = true;
        return;
      }

      const d = dragRef.current;
      if (pointersRef.current.size === 1 && d) {
        const dx = e.clientX - d.lastX;
        const dy = e.clientY - d.lastY;
        if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 4) {
          d.moved = true;
        }
        d.lastX = e.clientX;
        d.lastY = e.clientY;
        if (d.moved) {
          const cur = viewRef.current;
          const canPanNow = sz.nw * cur.scale > vw + 0.5 || sz.nh * cur.scale > vh - 2 * diagramInset(sz, vh) + 0.5;
          if (canPanNow) {
            const { tx, ty } = clampPan(cur.tx + dx, cur.ty + dy, cur.scale, sz, vw, vh);
            applyView({ tx, ty, scale: cur.scale }, 'none');
          }
        }
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!pointersRef.current.has(e.pointerId)) return;
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size < 2) pinchRef.current = null;
      if (pointersRef.current.size === 1) {
        // 从双指退回单指：重置单指基准，避免跳动
        const [rem] = Array.from(pointersRef.current.values());
        if (rem && dragRef.current) {
          dragRef.current.lastX = rem.x;
          dragRef.current.lastY = rem.y;
        }
        return;
      }
      setDragging(false);
      const d = dragRef.current;
      dragRef.current = null;
      if (e.type === 'pointerup' && d && !d.moved && !closingRef.current) {
        if (!d.startedOnImg) {
          requestClose(true);
        } else if (e.pointerType === 'touch') {
          const now = Date.now();
          const last = lastTapRef.current;
          if (last && now - last.time < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 28) {
            lastTapRef.current = null;
            toggleDoubleZoom(e.clientX, e.clientY);
          } else {
            lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
          }
        }
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [applyView, requestClose, toggleDoubleZoom]);

  const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (closingRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      pinchRef.current = {
        dist: Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y),
        mx: (pts[0]!.x + pts[1]!.x) / 2,
        my: (pts[0]!.y + pts[1]!.y) / 2,
      };
      if (dragRef.current) dragRef.current.moved = true;
      return;
    }
    const startedOnImg = e.target === imgRef.current;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
      startedOnImg,
    };
    if (canPan && startedOnImg) setDragging(true);
  };

  const fit = size ? computeFit(size, vp.vw, vp.vh) : null;
  const canPan = !!(size && status === 'ok' && (size.nw * view.scale > vp.vw + 0.5 || size.nh * view.scale > vp.vh - 2 * diagramInset(size, vp.vh) + 0.5));
  const canZoomOut = !!(fit && status === 'ok' && view.scale > fit.fitScale + 0.005);
  const canZoomIn = !!(fit && status === 'ok' && view.scale < fit.maxScale - 0.005);
  const isOneToOne = !!(status === 'ok' && Math.abs(view.scale - 1) < 0.005);
  const isPixelated = status === 'ok' && view.scale >= 3;
  const pct = status === 'ok' && size ? `${Math.round(view.scale * 100)}%` : '—';
  const multi = paths.length > 1;

  const imgCls = [
    'cz-iv__img',
    animMode === 'flip' ? 'is-anim-flip' : animMode === 'zoom' ? 'is-anim-zoom' : '',
    isPixelated ? 'is-pixelated' : '',
    status !== 'ok' || fadeOutImg ? 'is-hidden' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const openInPreview = () => {
    const targetPath = currentPath;
    const openFn = files?.open;
    const triggerEl = opener;
    requestClose(false);
    if (openFn) {
      window.setTimeout(() => openFn({ path: targetPath }, triggerEl), FLIP_MS);
    }
  };

  return createPortal(
    <div
      ref={rootRef}
      className={`cz-iv${phase === 'open' ? ' is-open' : ''}${phase === 'closing' ? ' is-closing' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={`图片查看器：${name}`}
      tabIndex={-1}
    >
      <div className="cz-iv__backdrop" aria-hidden="true" />

      <div
        className={`cz-iv__stage${canPan ? ' is-pannable' : ''}${dragging ? ' is-dragging' : ''}`}
        onPointerDown={onStagePointerDown}
      >
        {src && (
          <img
            ref={imgRef}
            key={currentPath}
            src={src}
            alt={name}
            draggable={false}
            className={imgCls}
            style={{
              ...(size ? { width: size.nw, height: size.nh } : {}),
              transform: fmtTransform(view),
            }}
            onLoad={(e) => handleImageReady(e.currentTarget)}
            onError={() => {
              if (!closingRef.current) {
                setStatus('error');
                setSize(null);
                sizeRef.current = null;
              }
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              toggleDoubleZoom(e.clientX, e.clientY);
            }}
          />
        )}
      </div>

      {status === 'loading' && (
        <div className="cz-iv__state cz-iv__pill" role="status" aria-live="polite">
          <span className="cz-iv__spinner" aria-hidden="true" />
          <span className="cz-iv__state-text">加载中…</span>
        </div>
      )}

      {status === 'error' && (
        <div className="cz-iv__state cz-iv__pill is-error" role="alert">
          <span className="cz-iv__state-text">无法加载图片</span>
          {files?.open && (
            <button type="button" className="cz-iv__fallback" onClick={openInPreview}>
              在预览中打开
            </button>
          )}
        </div>
      )}

      <div className="cz-iv__top">
        <div className="cz-iv__name cz-iv__pill" title={currentPath}>
          {name}
        </div>
        {multi && (
          <div className="cz-iv__counter cz-iv__pill" aria-live="polite">
            {index + 1} / {paths.length}
          </div>
        )}
      </div>

      {multi && (
        <>
          <button
            type="button"
            className="cz-iv__nav cz-iv__pill is-prev"
            aria-label="上一张"
            title="上一张 (←)"
            disabled={index === 0}
            onClick={goPrev}
          >
            <Icon name="chevron-left" size={20} />
          </button>
          <button
            type="button"
            className="cz-iv__nav cz-iv__pill is-next"
            aria-label="下一张"
            title="下一张 (→)"
            disabled={index >= paths.length - 1}
            onClick={goNext}
          >
            <Icon name="chevron-right" size={20} />
          </button>
        </>
      )}

      <div className="cz-iv__bar cz-iv__pill" role="toolbar" aria-label="图片操作">
        <button
          type="button"
          className="cz-iv__btn"
          aria-label="缩小"
          title="缩小 (-)"
          disabled={!canZoomOut}
          onClick={() => zoomTo(viewRef.current.scale / ZOOM_STEP, vpRef.current.vw / 2, vpRef.current.vh / 2, 'zoom')}
        >
          <Icon name="minus" size={16} />
        </button>
        <button
          type="button"
          className="cz-iv__btn cz-iv__pct"
          aria-label="适应窗口"
          title="适应窗口 (0)"
          disabled={status !== 'ok'}
          onClick={() => resetToFit('zoom')}
        >
          {pct}
        </button>
        <button
          type="button"
          className="cz-iv__btn"
          aria-label="放大"
          title="放大 (+)"
          disabled={!canZoomIn}
          onClick={() => zoomTo(viewRef.current.scale * ZOOM_STEP, vpRef.current.vw / 2, vpRef.current.vh / 2, 'zoom')}
        >
          <Icon name="plus" size={16} />
        </button>
        <button
          type="button"
          className={`cz-iv__btn cz-iv__one${isOneToOne ? ' is-active' : ''}`}
          aria-label="原始尺寸"
          title="原始尺寸 (1)"
          disabled={status !== 'ok'}
          onClick={() => zoomTo(1, vpRef.current.vw / 2, vpRef.current.vh / 2, 'zoom')}
        >
          1:1
        </button>
        {(files?.downloadUrl || files?.reveal) && <span className="cz-iv__sep" aria-hidden="true" />}
        {files?.downloadUrl && (
          <a
            className="cz-iv__btn"
            href={files.downloadUrl(currentPath)}
            download={name}
            aria-label="下载"
            title="下载"
          >
            <Icon name="download" size={16} />
          </a>
        )}
        {files?.reveal && (
          <button
            type="button"
            className="cz-iv__btn"
            aria-label="在文件管理器中显示"
            title="在文件管理器中显示"
            onClick={() => files.reveal!(currentPath)}
          >
            <Icon name="folder-reveal" size={16} />
          </button>
        )}
        <button
          type="button"
          className="cz-iv__btn"
          aria-label="关闭"
          title="关闭 (Esc)"
          onClick={() => requestClose(true)}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </div>,
    document.body,
  );
}
