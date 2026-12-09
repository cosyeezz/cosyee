/**
 * 把主界面外壳（.cz-shell）冻成一张静态副本盖在原位，返回撤掉副本的函数。
 *
 * 用途：自我优化 Skill 页右栏接上阶段会话时，主界面的 sel 要切到阶段会话（会话列整块渲染进面板），
 * 面板后面的侧栏选中、标题、会话流、上下文栏都会跟着变。面板是浮窗，背景应保持打开前的样子，
 * 所以在切换之前把外壳 DOM 克隆一份盖住（在面板遮罩 z-index 105 之下），关面板时撤掉。
 * 副本不可交互（inert + pointer-events: none），只做视觉；滚动位置、输入框内容、canvas 画面照原样拷过去。
 */
export function freezeShell(): (() => void) | null {
  const shell = document.querySelector<HTMLElement>('.cz-shell');
  if (!shell) return null;
  const clone = shell.cloneNode(true) as HTMLElement;
  clone.classList.add('cz-shell--frozen');
  clone.setAttribute('aria-hidden', 'true');
  clone.inert = true;
  const place = () => {
    const r = shell.getBoundingClientRect();
    Object.assign(clone.style, {
      position: 'fixed',
      top: `${r.top}px`,
      left: `${r.left}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
      margin: '0',
      zIndex: '104',
      pointerEvents: 'none',
    });
  };
  place();
  document.body.appendChild(clone);

  // cloneNode 不带滚动位置、表单当前值和 canvas 画面，按文档顺序逐个对应拷过去
  const src = shell.querySelectorAll<HTMLElement>('*');
  const dst = clone.querySelectorAll<HTMLElement>('*');
  if (src.length === dst.length) {
    for (let i = 0; i < src.length; i++) {
      const a = src[i]!;
      const b = dst[i]!;
      if (a.scrollTop) b.scrollTop = a.scrollTop;
      if (a.scrollLeft) b.scrollLeft = a.scrollLeft;
      if (a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement) {
        (b as HTMLTextAreaElement | HTMLInputElement).value = a.value;
      } else if (a instanceof HTMLCanvasElement && a.width && a.height) {
        try {
          (b as HTMLCanvasElement).getContext('2d')?.drawImage(a, 0, 0);
        } catch { /* 跨源或 WebGL 画布拷不了，留空 */ }
      }
    }
  }

  window.addEventListener('resize', place);
  return () => {
    window.removeEventListener('resize', place);
    clone.remove();
  };
}
