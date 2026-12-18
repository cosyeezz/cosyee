// 展开的长列表吸顶后，点收起时让该行停在吸顶时的位置：
// 点击时若元素正吸附在滚动区顶部（已离开原位），收起后在 layout effect 里修正最近滚动容器的 scrollTop；原位可见时不改滚动。
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

/** 判定「正吸在顶部」的容差（px） */
const STUCK_EPS = 1.5;
/** 收起后元素位置偏差小于它就不必改滚动 */
const ADJUST_EPS = 0.5;

interface Scroller {
  /** 滚动元素；null 表示页面视口（独立调试页把面板直接放在文档流里时） */
  el: HTMLElement | null;
}

/** 向上找最近的滚动容器；到顶仍没有就回退到页面视口（独立调试页把面板直接放在文档流里时） */
function findScrollParent(el: HTMLElement): Scroller | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return { el: node };
  }
  const root = document.scrollingElement;
  if (root && (root.scrollHeight > root.clientHeight || window.scrollY > 0)) {
    return { el: null };
  }
  return null;
}

function scrollerTop(scroller: Scroller): number {
  return scroller.el ? scroller.el.getBoundingClientRect().top : 0;
}

function readScrollTop(scroller: Scroller): number {
  if (scroller.el) return scroller.el.scrollTop;
  return window.scrollY || document.scrollingElement?.scrollTop || 0;
}

function writeScrollTop(scroller: Scroller, top: number): void {
  if (scroller.el) {
    scroller.el.scrollTop = Math.max(0, top);
    return;
  }
  const delta = top - readScrollTop(scroller);
  if (delta !== 0) window.scrollBy(0, delta);
}

interface AnchorState {
  scroller: Scroller;
  /** 点击时该行在视口中的 top（吸顶位置） */
  viewportTop: number;
}

/**
 * @param open 该行当前的展开状态（从 true 变 false 时才修正）
 * @param ref 展开时带吸顶样式的元素
 * @returns 在开合按钮的 click 处理里最先调用：若当前正吸顶则记下锚点
 */
export function useCollapseAnchor(open: boolean, ref: RefObject<HTMLElement | null>): () => void {
  const anchor = useRef<AnchorState | null>(null);
  const prevOpen = useRef(open);

  const capture = useCallback(() => {
    anchor.current = null;
    const el = ref.current;
    if (!open || !el) return;
    const style = getComputedStyle(el);
    if (style.position !== 'sticky') return;
    const stickyTop = Number.parseFloat(style.top);
    const scroller = findScrollParent(el);
    if (!scroller) return;
    const limit = scrollerTop(scroller) + (Number.isFinite(stickyTop) ? stickyTop : 0);
    const top = el.getBoundingClientRect().top;
    // 只有正吸在顶部才记录；原生位置可见时位置高于吸顶位置，不改滚动
    if (Math.abs(top - limit) > STUCK_EPS) return;
    anchor.current = { scroller, viewportTop: top };
  }, [open, ref]);

  useLayoutEffect(() => {
    const wasOpen = prevOpen.current;
    prevOpen.current = open;
    if (!wasOpen || open) return;
    const saved = anchor.current;
    anchor.current = null;
    if (!saved) return;
    const el = ref.current;
    if (!el) return;
    if (saved.scroller.el && !saved.scroller.el.isConnected) return;
    // 收起后元素回到正常文档流：把滚动位置移回让它的 top 与吸顶时一致
    const delta = el.getBoundingClientRect().top - saved.viewportTop;
    if (Math.abs(delta) <= ADJUST_EPS) return;
    // 新值可能超过内容收缩后的最大 scrollTop，浏览器会夹到最大值（列表是滚动区最后内容时该行落在底部附近，仍可见）
    writeScrollTop(saved.scroller, readScrollTop(saved.scroller) + delta);
  }, [open, ref]);

  return capture;
}
