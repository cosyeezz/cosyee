// 上下文栏行的悬浮提示（portal + fixed，优先显示在面板左侧），技能、工具、子代理等行共用。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { viewportBounds } from '../layout/viewport';

/**
 * 行的悬浮提示。面板主体是滚动容器，提示用 portal + fixed 定位，
 * 优先显示在面板左侧；键盘聚焦到行内按钮时同样显示。
 * 返回要挂到 <li> 上的 ref / 事件，以及要渲染的提示节点（content 只在显示时调用）。
 */
export function useRowTip<T extends HTMLElement = HTMLLIElement>(content: () => ReactNode) {
  const [shown, setShown] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const ref = useRef<T>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const show = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setShown(true), 280);
  }, []);
  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    setShown(false);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // 量完再定位：面板左侧放得下就放左侧；放不下（手机抽屉）放在行的下方 / 上方，四边都不出可视区
  useLayoutEffect(() => {
    const el = ref.current;
    const tip = tipRef.current;
    if (!shown || !el || !tip) return;
    const m = 8;
    const vb = viewportBounds();
    const r = el.getBoundingClientRect();
    const panel = (el.closest('.cz-ctx') ?? el).getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const beside = panel.left - m - w >= vb.left + m;
    const left = beside ? panel.left - m - w : Math.max(vb.left + m, Math.min(panel.left + m, vb.right - m - w));
    let top = beside ? r.top : r.bottom + 4;
    if (!beside && top + h > vb.bottom - m) top = r.top - 4 - h;
    top = Math.max(vb.top + m, Math.min(top, vb.bottom - m - h));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  });
  // 滚动后行已经不在原处
  useEffect(() => {
    if (!shown) return;
    document.addEventListener('scroll', hide, true);
    return () => document.removeEventListener('scroll', hide, true);
  }, [shown, hide]);

  const node = shown
    ? createPortal(
        <div ref={tipRef} className='cz-ctx__tip' role='tooltip'>
          {content()}
        </div>,
        document.body,
      )
    : null;
  return { ref, node, hide, handlers: { onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide } };
}
