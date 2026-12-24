import { useEffect, useRef, type RefObject } from 'react';

type Refs = RefObject<HTMLElement | null> | RefObject<HTMLElement | null>[];

type Layer = { inside: (t: Node) => boolean; modal: boolean };

/** 正开着的弹层，后开的在上面（例如：账号菜单 → 移除确认气泡） */
const layers: Layer[] = [];

/**
 * 按下鼠标那一刻的层栈。Radix 菜单在 pointerdown 时就关掉并出栈，等 mousedown 到来时它已经不在 layers 里了；
 * 同一次按下的 mousedown 按这份快照判断，下层才知道这次点击是冲着上面那个菜单去的。
 */
let downSnap: { target: EventTarget | null; stack: Layer[] } | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', (e) => {
    const snap = { target: e.target, stack: layers.slice() };
    downSnap = snap;
    setTimeout(() => { if (downSnap === snap) downSnap = null; }, 0);
  }, true);
}

/** 按键那一刻的最上层。Radix 弹层在捕获阶段就处理 Esc 并出栈，同一次按键不能接着关它下面那层。 */
let keySnap: { event: Event; top: Layer | undefined } | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (e) => {
    keySnap = { event: e, top: layers.at(-1) };
  }, true);
}

/**
 * 弹层打开时：点击 ref 之外的区域或按 Esc 触发 onDismiss。
 * 弹层可以叠放：Esc 只关最上面那层；点在上层弹层里（可能 portal 到了别处）不算点在下层的外面。
 * modal：这一层是 modal 的 Radix 菜单这类会把 body 设成 pointer-events:none 的弹层——它开着时点哪里目标都是 <html>，
 * 下层分不清点在不在自己里面，所以 modal 层压着时下层一概不响应点击，只由它自己关掉。
 * escOnly：只由本层处理 Esc（忽略 defaultPrevented 和输入法组合中的 Esc，处理后阻止默认和冒泡），
 * inside 恒为 true，外点由调用方自己在遮罩上判断；下层不会被误关，Radix 下拉 portal 的点击也不会误关本层。
 */
export function useDismiss(
  open: boolean,
  ref: Refs,
  onDismiss: () => void,
  opts?: { modal?: boolean; ignore?: string; escOnly?: boolean },
): void {
  // 放在 ref 里：调用方每次渲染传新函数也不会重新入栈、打乱层序
  const latest = useRef({ ref, onDismiss });
  useEffect(() => {
    latest.current = { ref, onDismiss };
  });
  const modal = !!opts?.modal;
  const ignore = opts?.ignore;
  const escOnly = !!opts?.escOnly;
  useEffect(() => {
    if (!open) return;
    const refs = () => (Array.isArray(latest.current.ref) ? latest.current.ref : [latest.current.ref]);
    const layer: Layer = {
      inside: escOnly ? () => true : (t: Node) => refs().some((r) => r.current?.contains(t)),
      modal,
    };
    layers.push(layer);
    const onDown = (e: MouseEvent) => {
      const stack = downSnap && downSnap.target === e.target ? downSnap.stack : layers;
      const i = stack.indexOf(layer);
      if (i < 0) return; // 就是这次按下打开的
      const upper = stack.slice(i);
      if (upper.slice(1).some((l) => l.modal)) return;
      if (upper.some((l) => l.inside(e.target as Node))) return;
      // ignore：自己的开关按钮（如客户端标题栏、工具箱入口）——按下时不先关，交给按钮的 click 去切换
      if (ignore && e.target instanceof Element && e.target.closest(ignore)) return;
      latest.current.onDismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      const top = keySnap?.event === e ? keySnap.top : layers.at(-1);
      if (e.key !== 'Escape' || handled.has(e) || top !== layer) return;
      if (escOnly) {
        if (e.defaultPrevented || e.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
      }
      handled.add(e); // 同步卸载后下一层会变成最上层，同一次按键不能接着关它
      latest.current.onDismiss();
    };
    if (!escOnly) document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!escOnly) document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, modal, ignore, escOnly]);
}

const handled = new WeakSet<Event>();

const noRef = { current: null };
const noop = () => {};

/**
 * 放在 Radix 弹层（菜单、弹出框、对话框）的 Content 里，把它登记成一层。
 * 弹层挂在 body 上，不登记的话点它会被外层面板当成点在外面，面板先关掉、操作不生效。
 * 只挡住下层；弹层自己的外点和 Esc 仍由 Radix 处理。
 */
export function RadixLayer(): null {
  useDismiss(true, noRef, noop, { modal: true });
  return null;
}

/** 有弹层正开着：悬停类浮层据此不再打开，免得压住菜单、抢走它的 Esc */
export function hasOpenLayer(): boolean {
  return layers.length > 0;
}
