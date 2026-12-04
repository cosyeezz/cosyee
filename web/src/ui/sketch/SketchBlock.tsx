// 会话里 ```sketch 块的画布：黑白手绘草图，铺满列宽、保持比例。
// 只能做两件事：拖动元素（写回 move 行）、双击 / 长按改字（只改这一行的文字）。
// 改动按会话暂存，下次发消息时自动带上（见 sketchEdits.ts）。
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { SKETCH_FONT, applyMove, setLabel, sketchScene, type SkItem, type SketchScene } from '@cosyee/shared/sketch';
import { copyText } from '../../core/browser';
import { useFlowMeta } from '../flow/flowContext';
import { hashSrc, loadEdited, loadPending, onPendingChange, saveEdit } from './sketchEdits';
import './sketch.css';

/** 文字缩到小于这个像素就不再缩，改为横向滚动 */
const MIN_TEXT_PX = 11;
/** 最多放大到自然宽度的倍数 */
const MAX_SCALE = 1.5;
/** 鼠标移动超过这个距离（px）才算拖动 */
const DRAG_SLOP = 3;
/** 触屏长按多久（ms）进入拖动 / 改字 */
const LONG_PRESS_MS = 450;
/** 没有可见笔画、不单独响应点击的结构容器 */
const STRUCTURAL = new Set(['row', 'col', 'grid', '_']);

function safeScene(src: string): SketchScene {
  try {
    return sketchScene(src);
  } catch (e) {
    return { mode: 'layout', width: 0, height: 0, items: [], issues: [`渲染失败：${e instanceof Error ? e.message : String(e)}`], fatal: true };
  }
}

interface Drag {
  key: string;
  pointerId: number;
  touch: boolean;
  x0: number;
  y0: number;
  /** 屏幕像素 → 草图坐标 */
  ratio: number;
  /** 已越过阈值（或长按已触发） */
  live: boolean;
  dx: number;
  dy: number;
  item: SkItem;
}

interface Editing {
  item: SkItem;
  value: string;
}

export default function SketchBlock({ src: original }: { src: string }) {
  const session = useFlowMeta().sessionId ?? null;
  const hash = useMemo(() => hashSrc(original), [original]);
  const [src, setSrc] = useState(() => loadEdited(session, hash) ?? original);
  const scene = useMemo(() => safeScene(src), [src]);
  const [view, setView] = useState<'canvas' | 'source'>('canvas');
  const [showIssues, setShowIssues] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  const svgRef = useRef<SVGSVGElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 画布比列宽时横向滚动（全局隐藏了滚动条），记下两侧是否还有内容，用于渐隐提示
  const [more, setMore] = useState({ left: false, right: false });
  const pressTimer = useRef<number | null>(null);

  // 这块是否还在待带回列表里（发消息后清空）
  const [pending, setPending] = useState(() => !!session && loadPending(session).some((p) => p.hash === hash));
  useEffect(
    () =>
      onPendingChange((s) => {
        if (s === session) setPending(loadPending(s).some((p) => p.hash === hash));
      }),
    [session, hash],
  );

  const commit = useCallback(
    (next: string, op: string | null) => {
      if (next === src) return;
      setSrc(next);
      saveEdit(session, hash, original, next, op);
      if (!session) setPending(next !== original);
    },
    [src, session, hash, original],
  );

  // 拖动中所有 chain 含被拖元素的项一起平移（拖容器带子元素）
  const moving = useMemo(() => {
    if (!drag?.live) return null;
    return new Set(scene.items.filter((it) => it.chain.includes(drag.key)).map((it) => it.key));
  }, [drag?.live, drag?.key, scene.items]);

  // 触屏拖动时拦住页面滚动（touchmove 必须是非 passive 监听）
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const block = (e: TouchEvent) => {
      if (dragRef.current?.live) e.preventDefault();
    };
    el.addEventListener('touchmove', block, { passive: false });
    return () => el.removeEventListener('touchmove', block);
  }, [view, scene.fatal]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', update);
      ro?.disconnect();
    };
  }, [view, scene.fatal]);

  const clearPress = () => {
    if (pressTimer.current != null) window.clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };

  const startEdit = (item: SkItem) => {
    if (!item.edit || item.line < 0) return;
    setEditing({ item, value: item.label });
  };

  const onItemDown = (e: ReactPointerEvent, item: SkItem) => {
    if (e.button !== 0 || editing) return;
    const svg = svgRef.current;
    if (!svg) return;
    const ratio = scene.width / svg.getBoundingClientRect().width;
    const touch = e.pointerType !== 'mouse';
    const d: Drag = { key: item.key, pointerId: e.pointerId, touch, x0: e.clientX, y0: e.clientY, ratio, live: false, dx: 0, dy: 0, item };
    setDrag(d);
    if (touch) {
      clearPress();
      pressTimer.current = window.setTimeout(() => {
        pressTimer.current = null;
        const cur = dragRef.current;
        // 长按到点：可拖的进入拖动，松手没动再改字（见 onUp）
        if (cur && cur.pointerId === d.pointerId) setDrag({ ...cur, live: item.drag });
      }, LONG_PRESS_MS);
    } else if (item.drag) {
      svg.setPointerCapture?.(e.pointerId);
    }
  };

  const onMove = (e: ReactPointerEvent) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    const mx = e.clientX - d.x0;
    const my = e.clientY - d.y0;
    if (!d.live) {
      if (d.touch) {
        // 长按之前手指动了：交给页面滚动
        if (Math.hypot(mx, my) > 8) {
          clearPress();
          setDrag(null);
        }
        return;
      }
      if (!d.item.drag || Math.hypot(mx, my) < DRAG_SLOP) return;
    }
    setDrag({ ...d, live: true, dx: mx * d.ratio, dy: my * d.ratio });
  };

  const onUp = (e: ReactPointerEvent) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    const longPressed = d.touch && pressTimer.current == null;
    clearPress();
    setDrag(null);
    if (d.live && (Math.round(d.dx) || Math.round(d.dy))) {
      commit(applyMove(src, d.key, d.dx, d.dy).src, 'move');
    } else if (longPressed && d.item.edit) {
      startEdit(d.item);
    }
  };

  const onCancel = () => {
    clearPress();
    setDrag(null);
  };

  const finishEdit = (save: boolean) => {
    const ed = editing;
    setEditing(null);
    if (!save || !ed) return;
    const value = ed.value.replace(/\s+/g, ' ').trim();
    if (value === ed.item.label.trim()) return;
    commit(setLabel(src, ed.item.line, value), 'label');
  };

  const onCopy = async () => {
    if (await copyText(src)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    }
  };

  const minText = useMemo(() => {
    let m = Infinity;
    for (const it of scene.items) for (const t of it.texts) m = Math.min(m, t.size);
    return Number.isFinite(m) ? m : 14;
  }, [scene.items]);

  const edited = src !== original;
  const canvas = view === 'canvas' && !scene.fatal;
  const W = scene.width;
  const H = scene.height;

  return (
    <div className={`cz-flow__code cz-sketch${drag?.live ? ' is-dragging' : ''}`}>
      <div className="cz-flow__code-head">
        <span className="cz-flow__code-lang">
          草图{edited && pending && <span className="cz-sketch__note"> · 已改动，随下条消息带上</span>}
        </span>
        <span className="cz-flow__code-actions">
          {scene.issues.length > 0 && (
            <button
              type="button"
              className={`cz-flow__code-copy cz-sketch__issues${showIssues ? ' is-on' : ''}`}
              aria-expanded={showIssues}
              onClick={() => setShowIssues((v) => !v)}
              title="排版自检发现的问题"
            >
              {scene.issues.length} 个问题
            </button>
          )}
          {edited && (
            <button type="button" className="cz-flow__code-copy" onClick={() => commit(original, null)} title="撤销画布上的所有改动">
              还原
            </button>
          )}
          {!scene.fatal && (
            <button type="button" className="cz-flow__code-copy" onClick={() => setView(canvas ? 'source' : 'canvas')}>
              {canvas ? '源码' : '画布'}
            </button>
          )}
          <button type="button" className="cz-flow__code-copy" onClick={onCopy}>
            {copied ? '已复制' : '复制'}
          </button>
        </span>
      </div>
      {showIssues && scene.issues.length > 0 && (
        <ul className="cz-sketch__issue-list">
          {scene.issues.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ul>
      )}
      {canvas ? (
        <div
          ref={scrollRef}
          className={`cz-sketch__scroll${more.left ? ' has-left' : ''}${more.right ? ' has-right' : ''}`}
        >
          <div
            className="cz-sketch__stage"
            style={{ maxWidth: W * MAX_SCALE, minWidth: Math.min(W, Math.ceil((W * MIN_TEXT_PX) / minText)) }}
          >
            <svg
              ref={svgRef}
              className="cz-sketch__svg"
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label="手绘草图"
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onCancel}
              onContextMenu={(e) => drag && e.preventDefault()}
            >
              {scene.items.map((it) => {
                const hit = (it.drag || it.edit) && !STRUCTURAL.has(it.kind) && (it.paths.length > 0 || it.texts.length > 0);
                const off = moving?.has(it.key) ? `translate(${drag!.dx} ${drag!.dy})` : undefined;
                return (
                  <g
                    key={it.key}
                    transform={off}
                    className={hit ? `cz-sketch__item${it.drag ? ' is-drag' : ''}` : undefined}
                    onPointerDown={hit ? (e) => onItemDown(e, it) : undefined}
                    onDoubleClick={hit && it.edit ? () => startEdit(it) : undefined}
                  >
                    {hit && <rect x={it.box.x} y={it.box.y} width={it.box.w} height={it.box.h} fill="transparent" />}
                    {it.paths.map((p, i) => (
                      <path
                        key={i}
                        d={p.d}
                        stroke={p.stroke}
                        strokeWidth={p.width}
                        fill={p.fill ?? 'none'}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeDasharray={p.dash}
                      />
                    ))}
                    {it.texts.map((t, i) => (
                      <text
                        key={`t${i}`}
                        x={t.x}
                        y={t.y}
                        fontSize={t.size}
                        fontFamily={SKETCH_FONT}
                        textAnchor={t.anchor}
                        dominantBaseline="middle"
                        fontWeight={t.weight}
                        fill={t.color}
                      >
                        {t.s}
                      </text>
                    ))}
                  </g>
                );
              })}
            </svg>
            {editing && (
              <input
                className="cz-sketch__input"
                autoFocus
                value={editing.value}
                aria-label="改文字"
                style={{
                  left: `${(editing.item.box.x / W) * 100}%`,
                  top: `${((editing.item.box.y + editing.item.box.h / 2) / H) * 100}%`,
                  width: `${(Math.max(editing.item.box.w, 80) / W) * 100}%`,
                }}
                onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                onBlur={() => finishEdit(true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') finishEdit(true);
                  else if (e.key === 'Escape') finishEdit(false);
                }}
              />
            )}
          </div>
        </div>
      ) : (
        <pre className="cz-flow__code-pre">
          <code>{src}</code>
        </pre>
      )}
    </div>
  );
}
