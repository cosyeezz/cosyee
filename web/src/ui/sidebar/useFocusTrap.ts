import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** 当前启用的陷阱，值是启用的先后次序；只有次序最大的（最上层）处理 Tab，免得底下的面板把焦点从弹窗里抢走 */
const active = new Set<number>();
let seq = 0;

/** 模态对话框：Tab / Shift+Tab 在对话框里循环，不跑到后面的页面上。叠了几层时自动让给最上层 */
export function useFocusTrap(ref: RefObject<HTMLElement>, enabled = true): void {
  // 次序在渲染时取：父组件先渲染、子组件的 effect 却先跑，在 effect 里取的话，同时挂载的父子次序是反的
  const orderRef = useRef(0);
  if (!enabled) orderRef.current = 0;
  else if (!orderRef.current) orderRef.current = ++seq;

  useEffect(() => {
    if (!enabled) return;
    const order = orderRef.current;
    active.add(order);
    const onKey = (e: KeyboardEvent) => {
      const box = ref.current;
      if (e.key !== 'Tab' || !box || order !== Math.max(...active)) return;
      const els = Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0);
      const first = els[0];
      const last = els.at(-1);
      if (!first || !last) return;
      const at = document.activeElement;
      const inside = box.contains(at);
      // 焦点在内置浏览器面板里（对话框开着时从登录链接打开的，层级在遮罩之上）：Tab 留给面板，不拽回对话框
      if (!inside && at instanceof Element && at.closest('.cz-br')) return;
      // 分段控件把入口焦点交给子选项，Shift+Tab 会跳过外层停靠点。
      const atStart = at === first || (first.matches('[role="radiogroup"]') && first.contains(at));
      if (e.shiftKey ? atStart || !inside : at === last || !inside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      active.delete(order);
      document.removeEventListener('keydown', onKey);
    };
  }, [ref, enabled]);
}
