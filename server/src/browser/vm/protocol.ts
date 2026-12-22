export interface Page {
  targetId: string;
  openerId?: string;
}

export interface Picture {
  data: string;
  metadata: { deviceWidth: number; deviceHeight: number };
}

export type Input =
  | { type: 'input_text'; text: string }
  | { type: 'input_keyboard'; eventType: 'keyDown' | 'keyUp'; key: string; code?: string;
      text?: string; modifiers?: number; windowsVirtualKeyCode?: number }
  | { type: 'input_mouse'; eventType: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
      x: number; y: number; button: 'left' | 'middle' | 'right' | 'none';
      clickCount?: number; deltaX?: number; deltaY?: number; modifiers?: number };

export type Action =
  | { type: 'new'; context?: string }
  | { type: 'close' | 'activate'; targetId: string }
  | { type: 'navigate'; targetId: string; url: string }
  | { type: 'frame'; targetId: string; window: boolean }
  | { type: 'input'; targetId: string; window: boolean; input: Input }
  | { type: 'release' };

function invalid(): never {
  throw new Error('无效的浏览器输入');
}

// 只转发前端协议允许的字段；不让调用者提供 CDP 方法、会话或命令列表。
export function sanitize(m: Input): Input {
  const small = (n?: number) => n === undefined || Number.isFinite(n) && Math.abs(n) <= 65536;
  if (m.type === 'input_text' && typeof m.text === 'string' && m.text.length > 0 &&
      m.text.length <= 32000 && [...m.text].length <= 16000) {
    return { type: m.type, text: m.text };
  }
  if (m.type === 'input_keyboard') {
    const { type, eventType, key, code, text, modifiers, windowsVirtualKeyCode } = m;
    const control = typeof key === 'string' && [...key].some(char => {
      const cp = char.codePointAt(0)!;
      return cp < 0x20 || cp === 0x7f;
    });
    if ((eventType !== 'keyDown' && eventType !== 'keyUp') || typeof key !== 'string' || key.length > 64 ||
        control ||
        (code !== undefined && (typeof code !== 'string' || code.length > 64)) ||
        (text !== undefined && (typeof text !== 'string' || text.length > 16)) ||
        !small(modifiers) || !small(windowsVirtualKeyCode)) invalid();
    return { type, eventType, key, code, text, modifiers, windowsVirtualKeyCode };
  }
  if (m.type === 'input_mouse') {
    const { type, eventType, button, x, y, clickCount, deltaX, deltaY, modifiers } = m;
    if (!['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'].includes(eventType) ||
        !['left', 'middle', 'right', 'none'].includes(button) ||
        !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 8192 || y > 8192 ||
        ![clickCount, deltaX, deltaY, modifiers].every(small)) invalid();
    return { type, eventType, button, x, y, clickCount, deltaX, deltaY, modifiers };
  }
  invalid();
}
