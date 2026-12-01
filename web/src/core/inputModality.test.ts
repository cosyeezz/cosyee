import { afterEach, describe, expect, it } from 'vitest';
import { installInputModality } from './inputModality';

describe('installInputModality', () => {
  let off: (() => void) | undefined;
  afterEach(() => { off?.(); document.body.innerHTML = ''; });

  const key = (key: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));

  it('默认 pointer；Tab 切到 keyboard，指针按下切回 pointer', () => {
    off = installInputModality();
    const root = document.documentElement;
    expect(root.dataset.input).toBe('pointer');
    key('Tab');
    expect(root.dataset.input).toBe('keyboard');
    window.dispatchEvent(new Event('pointerdown'));
    expect(root.dataset.input).toBe('pointer');
  });

  it('输入框里打字、回车、方向键不算键盘导航，Tab 算', () => {
    off = installInputModality();
    const ta = document.createElement('textarea');
    document.body.append(ta);
    for (const k of ['a', 'Enter', 'ArrowLeft', ' ']) key(k, ta);
    expect(document.documentElement.dataset.input).toBe('pointer');
    key('Tab', ta);
    expect(document.documentElement.dataset.input).toBe('keyboard');
  });

  it('带修饰键的快捷键不切换', () => {
    off = installInputModality();
    key('Tab', document.body, { ctrlKey: true });
    expect(document.documentElement.dataset.input).toBe('pointer');
  });
});
