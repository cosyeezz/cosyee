import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WindowInputError, WindowInputTranslator, windowHelper } from './window.js';

const PYTHON = ['python', 'python3'].find(exe => {
  const r = spawnSync(exe, ['--version'], { windowsHide: true });
  return r.status === 0;
});

describe('完整窗口输入翻译', () => {
  it('显式修饰键按下/松开会进入显式状态，键事件带修饰位时自动加临时修饰键', () => {
    const t = new WindowInputTranslator({ now: () => 1000 });
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'Shift', code: 'ShiftLeft', modifiers: 8,
    })).toEqual([{ t: 'key', sym: 'Shift_L', down: true }]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'A', code: 'KeyA', modifiers: 8, text: 'A',
    })).toEqual([{ t: 'key', sym: 'A', down: true }]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyUp', key: 'A', code: 'KeyA', modifiers: 8,
    })).toEqual([{ t: 'key', sym: 'A', down: false }]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyUp', key: 'Shift', code: 'ShiftLeft', modifiers: 0,
    })).toEqual([{ t: 'key', sym: 'Shift_L', down: false }]);

    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2,
    })).toEqual([
      { t: 'key', sym: 'Control_L', down: true },
      { t: 'key', sym: 'a', down: true },
      { t: 'key', sym: 'Control_L', down: false },
    ]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2,
    })).toEqual([
      { t: 'key', sym: 'Control_L', down: true },
      { t: 'key', sym: 'a', down: false },
      { t: 'key', sym: 'Control_L', down: false },
    ]);
  });

  it('大写和符号需要 Shift；显式按住的修饰键不会重复按下；未知键明确拒绝', () => {
    const t = new WindowInputTranslator();
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'A', code: 'KeyA', text: 'A',
    })).toEqual([
      { t: 'key', sym: 'Shift_L', down: true },
      { t: 'key', sym: 'A', down: true },
      { t: 'key', sym: 'Shift_L', down: false },
    ]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: '!', code: 'Digit1', modifiers: 8,
    })).toEqual([
      { t: 'key', sym: 'Shift_L', down: true },
      { t: 'key', sym: '!', down: true },
      { t: 'key', sym: 'Shift_L', down: false },
    ]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'Enter', code: 'Enter',
    })).toEqual([{ t: 'key', sym: 'Return', down: true }]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2 | 8,
    })).toEqual([
      { t: 'key', sym: 'Control_L', down: true },
      { t: 'key', sym: 'Shift_L', down: true },
      { t: 'key', sym: 'a', down: true },
      { t: 'key', sym: 'Shift_L', down: false },
      { t: 'key', sym: 'Control_L', down: false },
    ]);

    const explicit = new WindowInputTranslator();
    explicit.translate({ type: 'input_keyboard', eventType: 'keyDown', key: 'Control', code: 'ControlLeft', modifiers: 2 });
    expect(explicit.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2,
    })).toEqual([{ t: 'key', sym: 'a', down: true }]);

    expect(() => t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'NoSuchKey', code: 'NoSuchCode',
    })).toThrow(WindowInputError);
    expect(() => t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'a', modifiers: 16,
    })).toThrow('不支持的修饰键组合');
    expect(() => t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'a', modifiers: 2 | 4 | 8 + 16,
    })).toThrow('不支持的修饰键组合');
  });

  it('不可映射键在翻译阶段直接拒绝，不生成任何修饰键动作', () => {
    const t = new WindowInputTranslator();
    expect(() => t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: '\u0001', code: '', modifiers: 2,
    })).toThrow(WindowInputError);
    expect(() => t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: '\u0000', code: '', modifiers: 8,
    })).toThrow('不支持的键盘输入');
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'g', code: 'KeyG',
    })).toEqual([{ t: 'key', sym: 'g', down: true }]);
  });

  it('releaseExplicit 释放只发过 keyDown 的显式修饰键并清空状态', () => {
    const t = new WindowInputTranslator();
    t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'ControlLeft', code: 'ControlLeft', modifiers: 2,
    });
    t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'ShiftLeft', code: 'ShiftLeft', modifiers: 8,
    });
    expect(t.releaseExplicit()).toEqual([
      { t: 'key', sym: 'Shift_L', down: false },
      { t: 'key', sym: 'Control_L', down: false },
    ]);
    expect(t.releaseExplicit()).toEqual([]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2,
    })).toEqual([
      { t: 'key', sym: 'Control_L', down: true },
      { t: 'key', sym: 'a', down: true },
      { t: 'key', sym: 'Control_L', down: false },
    ]);
  });

  it('支持文本输入、文本回退与未知组合拒绝', () => {
    const t = new WindowInputTranslator();
    expect(t.translate({ type: 'input_text', text: '你好' })).toEqual([{ t: 'type', text: '你好' }]);
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'Unidentified', code: '', text: '中',
    })).toEqual([{ t: 'type', text: '中' }]);
    expect(() => t.translate({
      type: 'input_keyboard', eventType: 'keyDown', key: 'Unidentified', code: '', text: '中', modifiers: 2,
    })).toThrow('不支持的键盘组合');
    expect(t.translate({
      type: 'input_keyboard', eventType: 'keyUp', key: 'Unidentified', code: '',
    })).toEqual([]);
    expect(() => t.translate({ type: 'input_text', text: '' })).toThrow(WindowInputError);
  });

  it('鼠标 clickCount 缺省合成前序点击，正常连续点击不重复合成；修饰键会临时按下', () => {
    const t = new WindowInputTranslator({ now: () => 1000 });
    const press = t.translate({
      type: 'input_mouse', eventType: 'mousePressed', x: 10, y: 20, button: 'left',
      clickCount: 2, modifiers: 2,
    });
    expect(press).toEqual([
      { t: 'move', x: 10, y: 20 },
      { t: 'key', sym: 'Control_L', down: true },
      { t: 'button', button: 1, down: true },
      { t: 'button', button: 1, down: false },
      { t: 'pause', ms: 15 },
      { t: 'button', button: 1, down: true },
      { t: 'key', sym: 'Control_L', down: false },
    ]);
    expect(t.translate({
      type: 'input_mouse', eventType: 'mouseReleased', x: 10, y: 20, button: 'left', clickCount: 2,
    })).toEqual([{ t: 'button', button: 1, down: false }]);
    // 同一位置已完成的 clickCount=2 不应重复合成；下一对 clickCount=1 正常按下。
    expect(t.translate({
      type: 'input_mouse', eventType: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1,
    })).toEqual([{ t: 'button', button: 1, down: true }]);
    expect(t.translate({
      type: 'input_mouse', eventType: 'mouseReleased', x: 10, y: 20, button: 'left', clickCount: 1,
    })).toEqual([{ t: 'button', button: 1, down: false }]);

    const normal = new WindowInputTranslator({ now: () => 2000 });
    const seq = [
      { eventType: 'mousePressed' as const, clickCount: 1 },
      { eventType: 'mouseReleased' as const, clickCount: 1 },
      { eventType: 'mousePressed' as const, clickCount: 2 },
      { eventType: 'mouseReleased' as const, clickCount: 2 },
    ].flatMap(input => normal.translate({
      type: 'input_mouse', x: 30, y: 40, button: 'left', ...input,
    }));
    expect(seq.filter(op => op.t === 'button' && op.down)).toHaveLength(2);
    expect(seq.filter(op => op.t === 'button' && !op.down)).toHaveLength(2);
    expect(seq.filter(op => op.t === 'move')).toHaveLength(1);
  });

  it('鼠标按下/松开不能是 none；滚轮接受 none 并映射方向；非法坐标/连击拒绝', () => {
    const t = new WindowInputTranslator();
    expect(() => t.translate({
      type: 'input_mouse', eventType: 'mousePressed', x: 1, y: 2, button: 'none',
    })).toThrow('按下或松开鼠标事件必须指定按键');
    expect(() => t.translate({
      type: 'input_mouse', eventType: 'mouseReleased', x: 1, y: 2, button: 'none',
    })).toThrow(WindowInputError);
    expect(t.translate({
      type: 'input_mouse', eventType: 'mouseWheel', x: 1, y: 2, button: 'none', deltaY: 100,
    })).toEqual([
      { t: 'move', x: 1, y: 2 },
      { t: 'button', button: 5, down: true },
      { t: 'button', button: 5, down: false },
    ]);
    expect(t.translate({
      type: 'input_mouse', eventType: 'mouseWheel', x: 1, y: 2, button: 'none', deltaX: -250, deltaY: -30,
    })).toEqual([
      { t: 'button', button: 4, down: true },
      { t: 'button', button: 4, down: false },
      { t: 'button', button: 6, down: true },
      { t: 'button', button: 6, down: false },
      { t: 'button', button: 6, down: true },
      { t: 'button', button: 6, down: false },
      { t: 'button', button: 6, down: true },
      { t: 'button', button: 6, down: false },
    ]);
    expect(() => t.translate({
      type: 'input_mouse', eventType: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 0,
    })).toThrow('连击次数无效');
    expect(() => t.translate({
      type: 'input_mouse', eventType: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1.5,
    })).toThrow('连击次数无效');
    expect(() => t.translate({
      type: 'input_mouse', eventType: 'mouseMoved', x: Number.NaN, y: 2, button: 'none',
    })).toThrow('无效的鼠标坐标');
  });

  it('移动会清除连续点击状态；同位置重复移动不发送多余 MotionNotify', () => {
    const times = [1000, 1001, 1002, 1003];
    const t = new WindowInputTranslator({ now: () => times.shift() ?? 1000 });
    t.translate({ type: 'input_mouse', eventType: 'mousePressed', x: 100, y: 100, button: 'left', clickCount: 1 });
    expect(t.translate({
      type: 'input_mouse', eventType: 'mouseReleased', x: 100, y: 100, button: 'left', clickCount: 1,
    })).toEqual([{ t: 'button', button: 1, down: false }]);
    expect(t.translate({
      type: 'input_mouse', eventType: 'mouseMoved', x: 200, y: 200, button: 'none',
    })).toEqual([{ t: 'move', x: 200, y: 200 }]);
    expect(t.translate({
      type: 'input_mouse', eventType: 'mouseMoved', x: 200, y: 200, button: 'none',
    })).toEqual([]);
    const press = t.translate({
      type: 'input_mouse', eventType: 'mousePressed', x: 200, y: 200, button: 'left', clickCount: 2,
    });
    expect(press.filter(op => op.t === 'button' && op.down)).toHaveLength(2);
  });

  function runHelper(params: unknown[]): {
    reply: Record<string, unknown>;
    events: { type: string; code: number }[];
  } {
    const dir = mkdtempSync(join(tmpdir(), 'window-helper-'));
    try {
      const stubs = join(dir, 'stubs');
      mkdirSync(join(stubs, 'PIL'), { recursive: true });
      mkdirSync(join(stubs, 'Xlib', 'ext'), { recursive: true });
      writeFileSync(join(stubs, 'PIL', '__init__.py'), '');
      writeFileSync(join(stubs, 'PIL', 'Image.py'), 'class Image: pass\n');
      writeFileSync(join(stubs, 'Xlib', '__init__.py'), '');
      writeFileSync(join(stubs, 'Xlib', 'X.py'), [
        'ZPixmap = 2',
        'KeyPress = 2',
        'KeyRelease = 3',
        'ButtonPress = 4',
        'ButtonRelease = 5',
        'MotionNotify = 6',
        '',
      ].join('\n'));
      writeFileSync(join(stubs, 'Xlib', 'XK.py'), [
        'def string_to_keysym(name):',
        "    return {'Control_L': 0xffe3, 'Shift_L': 0xffe1, 'Return': 0xff0d}.get(name, 0)",
        '',
      ].join('\n'));
      writeFileSync(join(stubs, 'Xlib', 'display.py'), [
        'class _Geometry:',
        '    width = 10',
        '    height = 10',
        'class _Root:',
        '    def get_geometry(self):',
        '        return _Geometry()',
        'class _Screen:',
        '    root = _Root()',
        'class Display:',
        '    def __init__(self):',
        "        self._codes = {0xffe3: 37, 0xffe1: 50, ord('a'): 38, ord('g'): 42}",
        '    def screen(self):',
        '        return _Screen()',
        '    def keysym_to_keycode(self, sym):',
        '        return self._codes.get(sym, 0)',
        '    def sync(self):',
        '        pass',
        '',
      ].join('\n'));
      writeFileSync(join(stubs, 'Xlib', 'ext', '__init__.py'), '');
      writeFileSync(join(stubs, 'Xlib', 'ext', 'xtest.py'), [
        'import json, os',
        'from Xlib import X',
        'def fake_input(display_obj, event_type, detail=0, **kwargs):',
        '    if event_type in (X.KeyPress, X.KeyRelease):',
        "        with open(os.environ['WINDOW_TEST_LOG'], 'a', encoding='utf-8') as f:",
        "            f.write(json.dumps({'type': 'down' if event_type == X.KeyPress else 'up', 'code': detail}) + '\\n')",
        '',
      ].join('\n'));
      const helper = join(dir, 'helper.py');
      writeFileSync(helper, windowHelper);
      const log = join(dir, 'log.txt');
      const input = JSON.stringify({
        id: 1,
        method: 'input',
        params,
      }) + '\0';
      const r = spawnSync(PYTHON!, ['-u', helper], {
        input,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
        env: { ...process.env, PYTHONPATH: stubs, WINDOW_TEST_LOG: log },
      });
      expect(r.status).toBe(0);
      const reply = JSON.parse(r.stdout.split('\0')[0]) as Record<string, unknown>;
      const text = readFileSync(log, 'utf8').trim();
      const events = text
        ? text.split(/\r?\n/).map(line => JSON.parse(line) as { type: string; code: number })
        : [];
      return { reply, events };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(!PYTHON)('Python execute 批次中途失败时释放本批已按下的键', () => {
    const { reply, events } = runHelper([
      { t: 'key', sym: 'Control_L', down: true },
      { t: 'key', sym: '\u0001', down: true },
    ]);
    expect(reply).toMatchObject({ id: 1, error: true, code: 'INVALID_ARGUMENT' });
    expect(events).toEqual([
      { type: 'down', code: 37 },
      { type: 'up', code: 37 },
    ]);
  });

  it.skipIf(!PYTHON)('Python execute 批次中途失败时逆序释放多个已按下的键', () => {
    const { reply, events } = runHelper([
      { t: 'key', sym: 'Control_L', down: true },
      { t: 'key', sym: 'Shift_L', down: true },
      { t: 'key', sym: '\u0001', down: true },
    ]);
    expect(reply).toMatchObject({ id: 1, error: true, code: 'INVALID_ARGUMENT' });
    expect(events).toEqual([
      { type: 'down', code: 37 },
      { type: 'down', code: 50 },
      { type: 'up', code: 50 },
      { type: 'up', code: 37 },
    ]);
  });
});
