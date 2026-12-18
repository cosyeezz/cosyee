import { describe, expect, it } from 'vitest';
import { sanitize } from './protocol.js';

describe('协议输入过滤', () => {
  it('input_text 按字符数和码点限制，只保留文本', () => {
    expect(sanitize({ type: 'input_text', text: '你好', extra: 1 } as never)).toEqual({ type: 'input_text', text: '你好' });
    expect(() => sanitize({ type: 'input_text', text: '' })).toThrow('无效的浏览器输入');
    expect(() => sanitize({ type: 'input_text', text: 'a'.repeat(32001) })).toThrow();
    expect(() => sanitize({ type: 'input_text', text: 'a'.repeat(16001) })).toThrow();
    expect(sanitize({ type: 'input_text', text: '😀'.repeat(16000) })).toEqual({
      type: 'input_text', text: '😀'.repeat(16000),
    });
  });

  it('input_keyboard 校验事件、键名和数值上限并丢弃多余字段', () => {
    expect(sanitize({
      type: 'input_keyboard', eventType: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
      modifiers: 2, windowsVirtualKeyCode: 13, method: 'Runtime.evaluate',
    } as never)).toEqual({
      type: 'input_keyboard', eventType: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
      modifiers: 2, windowsVirtualKeyCode: 13,
    });
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'press', key: 'a' } as never)).toThrow();
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'keyUp', key: 'a'.repeat(65) })).toThrow();
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'keyUp', key: 'a', code: 'x'.repeat(65) })).toThrow();
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'keyUp', key: 'a', text: 'x'.repeat(17) })).toThrow();
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'keyUp', key: 'a', modifiers: 65537 })).toThrow();
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'keyUp', key: 'a', modifiers: Number.NaN })).toThrow();
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'keyDown', key: '\u0001', code: '' }))
      .toThrow('无效的浏览器输入');
    expect(() => sanitize({ type: 'input_keyboard', eventType: 'keyDown', key: '\u007f' })).toThrow();
  });

  it('input_mouse 校验事件、按键和坐标范围并丢弃多余字段', () => {
    expect(sanitize({
      type: 'input_mouse', eventType: 'mousePressed', x: 10, y: 20, button: 'left',
      clickCount: 1, modifiers: 0, extra: true,
    } as never)).toEqual({
      type: 'input_mouse', eventType: 'mousePressed', x: 10, y: 20, button: 'left',
      clickCount: 1, deltaX: undefined, deltaY: undefined, modifiers: 0,
    });
    expect(sanitize({ type: 'input_mouse', eventType: 'mouseWheel', x: 0, y: 8192, button: 'none', deltaY: -120 }))
      .toMatchObject({ type: 'input_mouse', eventType: 'mouseWheel', x: 0, y: 8192, deltaY: -120 });
    expect(() => sanitize({ type: 'input_mouse', eventType: 'mousePressed', x: -1, y: 0, button: 'left' })).toThrow();
    expect(() => sanitize({ type: 'input_mouse', eventType: 'mousePressed', x: 0, y: 8193, button: 'left' })).toThrow();
    expect(() => sanitize({ type: 'input_mouse', eventType: 'mousePressed', x: 0, y: 0, button: 'back' } as never)).toThrow();
    expect(() => sanitize({ type: 'input_mouse', eventType: 'tap', x: 0, y: 0, button: 'left' } as never)).toThrow();
    expect(() => sanitize({ type: 'input_mouse', eventType: 'mousePressed', x: Number.NaN, y: 0, button: 'left' }))
      .toThrow();
    expect(() => sanitize({ type: 'input_mouse', eventType: 'mousePressed', x: 0, y: 0, button: 'left', clickCount: 70000 }))
      .toThrow();
    expect(() => sanitize({ type: 'unknown' } as never)).toThrow();
  });
});
