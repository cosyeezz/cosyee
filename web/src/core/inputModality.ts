// 记录最近一次的输入方式，写到 <html data-input>：键盘导航 → keyboard，指针按下 → pointer。
// 焦点光晕只在 keyboard 下显示（见 tokens.css），鼠标点选或点击后由代码转移焦点时一律不画框。
// 在输入框里打字、回车、方向键属于编辑而不是导航，只有 Tab 才切到 keyboard。
const NAV_KEYS = new Set([
  'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Enter', ' ', 'Escape', 'F6',
]);

function isEditable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  if (t instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(t.type);
  return false;
}

export function installInputModality(root: HTMLElement = document.documentElement): () => void {
  const set = (m: 'keyboard' | 'pointer') => { if (root.dataset.input !== m) root.dataset.input = m; };
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!NAV_KEYS.has(e.key)) return;
    if (e.key !== 'Tab' && isEditable(e.target)) return;
    set('keyboard');
  };
  const onPointer = () => set('pointer');
  set('pointer');
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('pointerdown', onPointer, true);
  return () => {
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pointerdown', onPointer, true);
  };
}
