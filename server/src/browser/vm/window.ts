import type { Input } from './protocol.js';

export type WindowOp =
  | { t: 'key'; sym: string; down: boolean }
  | { t: 'move'; x: number; y: number }
  | { t: 'button'; button: number; down: boolean }
  | { t: 'type'; text: string }
  | { t: 'pause'; ms: number };

export class WindowInputError extends Error {}

type ModFamily = 'alt' | 'ctrl' | 'meta' | 'shift';

const MOD_BITS: Record<ModFamily, number> = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const MOD_SYMS: Record<ModFamily, string> = {
  alt: 'Alt_L', ctrl: 'Control_L', meta: 'Super_L', shift: 'Shift_L',
};
const MOD_ORDER: ModFamily[] = ['ctrl', 'alt', 'meta', 'shift'];

const MODIFIER_KEYS: Record<string, { family: ModFamily; sym: string }> = {
  Control: { family: 'ctrl', sym: 'Control_L' },
  ControlLeft: { family: 'ctrl', sym: 'Control_L' },
  ControlRight: { family: 'ctrl', sym: 'Control_R' },
  Ctrl: { family: 'ctrl', sym: 'Control_L' },
  Shift: { family: 'shift', sym: 'Shift_L' },
  ShiftLeft: { family: 'shift', sym: 'Shift_L' },
  ShiftRight: { family: 'shift', sym: 'Shift_R' },
  Alt: { family: 'alt', sym: 'Alt_L' },
  AltLeft: { family: 'alt', sym: 'Alt_L' },
  AltRight: { family: 'alt', sym: 'Alt_R' },
  Meta: { family: 'meta', sym: 'Super_L' },
  MetaLeft: { family: 'meta', sym: 'Super_L' },
  MetaRight: { family: 'meta', sym: 'Super_R' },
  Super: { family: 'meta', sym: 'Super_L' },
  SuperLeft: { family: 'meta', sym: 'Super_L' },
  SuperRight: { family: 'meta', sym: 'Super_R' },
  Command: { family: 'meta', sym: 'Super_L' },
  Cmd: { family: 'meta', sym: 'Super_L' },
  OS: { family: 'meta', sym: 'Super_L' },
};

const NAMED_KEYS: Record<string, string> = {
  Enter: 'Return', Return: 'Return', NumpadEnter: 'Return',
  Backspace: 'BackSpace', BackSpace: 'BackSpace',
  Escape: 'Escape', Esc: 'Escape', Tab: 'Tab', Space: 'space',
  Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
  PageUp: 'Prior', PageDown: 'Next',
  ArrowUp: 'Up', Up: 'Up', ArrowDown: 'Down', Down: 'Down',
  ArrowLeft: 'Left', Left: 'Left', ArrowRight: 'Right', Right: 'Right',
  F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6',
  F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
};

const CODE_KEYS: Record<string, string> = {
  Space: 'space', Enter: 'Return', NumpadEnter: 'Return',
  Backspace: 'BackSpace', Escape: 'Escape', Tab: 'Tab',
  Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
  PageUp: 'Prior', PageDown: 'Next',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',',
  Period: '.', Slash: '/', Backquote: '`',
  F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6',
  F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
};

const SHIFTED_SYMBOLS = '~!@#$%^&*()_+{}|:"<>?';

// Python 助手用 XK.string_to_keysym/keysym_to_keycode 映射；这里覆盖翻译器可能产出的全部键，
// 单个可打印 ASCII 字符与默认键表内命名的 keysym 才能落到真实 keycode。
const MAPPED_KEYSYMS = new Set([
  ...Object.values(NAMED_KEYS), ...Object.values(CODE_KEYS), ...Object.values(MOD_SYMS),
]);

function mappableKeysym(sym: string): boolean {
  if (!sym || sym.length > 32) return false;
  if ([...sym].length === 1) {
    const cp = sym.codePointAt(0)!;
    return cp >= 0x20 && cp <= 0x7e;
  }
  return MAPPED_KEYSYMS.has(sym);
}

function shiftedChar(char: string): boolean {
  return /^[A-Z]$/.test(char) || SHIFTED_SYMBOLS.includes(char);
}

function modifierKey(key: string, code?: string): { family: ModFamily; sym: string } | undefined {
  return MODIFIER_KEYS[key] ?? (code ? MODIFIER_KEYS[code] : undefined);
}

function codeKey(code?: string): { sym: string; shift: boolean } | undefined {
  if (!code) return undefined;
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return { sym: letter[1].toLowerCase(), shift: false };
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digit) return { sym: digit[1], shift: false };
  const sym = CODE_KEYS[code];
  return sym ? { sym, shift: false } : undefined;
}

function resolveKey(key: string, code: string | undefined, text: string | undefined): {
  sym: string;
  shift: boolean;
  fallback?: string;
} | undefined {
  if ([...key].length === 1) {
    const char = key;
    if (char.codePointAt(0)! > 0x7e) {
      if (text && [...text].length === 1) return { sym: '', shift: false, fallback: text };
      return undefined;
    }
    let shift = shiftedChar(char);
    if (text && [...text].length === 1 && char.toLowerCase() === text.toLowerCase() &&
        char !== text && text === text.toUpperCase()) shift = true;
    return { sym: char, shift };
  }
  const named = NAMED_KEYS[key];
  if (named) return { sym: named, shift: false };
  const fromCode = codeKey(code);
  if (fromCode) return fromCode;
  if (text) return { sym: '', shift: false, fallback: text };
  return undefined;
}

export interface WindowTranslatorOptions {
  now?: () => number;
}

/** 把前端的完整窗口输入翻译成可单测的低层 XTEST 动作；Python 助手只负责执行。 */
export class WindowInputTranslator {
  private readonly explicit = new Map<ModFamily, string>();
  private readonly typedKeys = new Set<string>();
  private lastX = 0;
  private lastY = 0;
  private hasPosition = false;
  private lastClick?: { time: number; x: number; y: number; button: string; count: number };
  private pendingPress?: { x: number; y: number; button: string; count: number };
  private readonly now: () => number;

  constructor(options: WindowTranslatorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  translate(raw: Input): WindowOp[] {
    if (raw.type === 'input_text') {
      if (!raw.text) throw new WindowInputError('不支持的文本输入');
      return [{ t: 'type', text: raw.text }];
    }
    if (raw.type === 'input_keyboard') return this.keyboard(raw);
    if (raw.type === 'input_mouse') return this.mouse(raw);
    throw new WindowInputError('不支持的窗口输入');
  }

  private modifiers(value?: number): number {
    const mask = value ?? 0;
    if (!Number.isInteger(mask) || mask < 0 || mask > 15) {
      throw new WindowInputError('不支持的修饰键组合');
    }
    return mask;
  }

  private tempFamilies(mask: number, exclude: ModFamily[] = []): ModFamily[] {
    return MOD_ORDER.filter(f => (mask & MOD_BITS[f]) !== 0 && !this.explicit.has(f) && !exclude.includes(f));
  }

  private down(families: ModFamily[]): WindowOp[] {
    return families.map(family => ({ t: 'key', sym: MOD_SYMS[family], down: true }));
  }

  private up(families: ModFamily[]): WindowOp[] {
    return [...families].reverse().map(family => ({ t: 'key', sym: MOD_SYMS[family], down: false }));
  }

  private keyboard(input: Extract<Input, { type: 'input_keyboard' }>): WindowOp[] {
    const mask = this.modifiers(input.modifiers);
    const mod = modifierKey(input.key, input.code);
    const ops: WindowOp[] = [];
    if (mod) {
      if (!mappableKeysym(mod.sym)) throw new WindowInputError('不支持的键盘输入');
      const others = this.tempFamilies(mask, [mod.family]);
      ops.push(...this.down(others));
      if (input.eventType === 'keyDown') {
        if (!this.explicit.has(mod.family)) {
          ops.push({ t: 'key', sym: mod.sym, down: true });
          this.explicit.set(mod.family, mod.sym);
        }
      } else {
        const sym = this.explicit.get(mod.family) ?? mod.sym;
        ops.push({ t: 'key', sym, down: false });
        this.explicit.delete(mod.family);
      }
      ops.push(...this.up(others));
      return ops;
    }
    if (input.eventType === 'keyUp' && this.typedKeys.delete(input.key)) return [];
    const mapped = resolveKey(input.key, input.code, input.text);
    if (!mapped) throw new WindowInputError('不支持的键盘输入');
    const ctrlAltMeta = (mask & (MOD_BITS.alt | MOD_BITS.ctrl | MOD_BITS.meta)) !== 0;
    if (mapped.fallback) {
      if (ctrlAltMeta) throw new WindowInputError('不支持的键盘组合');
      this.typedKeys.add(input.key);
      return [{ t: 'type', text: mapped.fallback }];
    }
    if (!mappableKeysym(mapped.sym)) throw new WindowInputError('不支持的键盘输入');
    const targetMask = mask | (mapped.shift ? MOD_BITS.shift : 0);
    const temp = this.tempFamilies(targetMask);
    ops.push(...this.down(temp), { t: 'key', sym: mapped.sym, down: input.eventType === 'keyDown' }, ...this.up(temp));
    return ops;
  }

  /** 释放客户端只发过 keyDown、没发 keyUp 的显式修饰键；关闭或重建完整窗口时调用。 */
  releaseExplicit(): WindowOp[] {
    const ops: WindowOp[] = [];
    for (const family of [...MOD_ORDER].reverse()) {
      const sym = this.explicit.get(family);
      if (sym) ops.push({ t: 'key', sym, down: false });
    }
    this.explicit.clear();
    this.typedKeys.clear();
    return ops;
  }

  private move(x: number, y: number): WindowOp {
    this.lastX = x;
    this.lastY = y;
    this.hasPosition = true;
    return { t: 'move', x, y };
  }

  private needsMove(x: number, y: number): boolean {
    return !this.hasPosition || Math.abs(x - this.lastX) > 2 || Math.abs(y - this.lastY) > 2;
  }

  private mouse(input: Extract<Input, { type: 'input_mouse' }>): WindowOp[] {
    const mask = this.modifiers(input.modifiers);
    const x = input.x;
    const y = input.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new WindowInputError('无效的鼠标坐标');
    const ops: WindowOp[] = [];
    if (input.eventType === 'mouseMoved') {
      if (this.needsMove(x, y)) {
        ops.push(this.move(x, y));
        this.lastClick = undefined;
      }
      return ops;
    }
    const button = { left: 1, middle: 2, right: 3 }[input.button as 'left' | 'middle' | 'right'];
    if (input.eventType === 'mouseWheel') {
      if (this.needsMove(x, y)) {
        ops.push(this.move(x, y));
        this.lastClick = undefined;
      }
      const temp = this.tempFamilies(mask);
      ops.push(...this.down(temp));
      const wheel = (delta: number, negative: number, positive: number) => {
        const value = Math.round(delta);
        if (!value) return;
        const code = value > 0 ? positive : negative;
        const steps = Math.min(10, Math.ceil(Math.abs(value) / 100));
        for (let i = 0; i < steps; i++) {
          ops.push({ t: 'button', button: code, down: true }, { t: 'button', button: code, down: false });
        }
      };
      wheel(input.deltaY ?? 0, 4, 5);
      wheel(input.deltaX ?? 0, 6, 7);
      ops.push(...this.up(temp));
      return ops;
    }
    if (input.eventType !== 'mousePressed' && input.eventType !== 'mouseReleased') {
      throw new WindowInputError('不支持的鼠标事件');
    }
    if (input.button === 'none' || !button) {
      throw new WindowInputError('按下或松开鼠标事件必须指定按键');
    }
    const count = input.clickCount === undefined ? 1 : input.clickCount;
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      throw new WindowInputError('连击次数无效');
    }
    if (this.needsMove(x, y)) {
      ops.push(this.move(x, y));
      if (this.lastClick && (Math.abs(x - this.lastClick.x) > 2 || Math.abs(y - this.lastClick.y) > 2)) {
        this.lastClick = undefined;
      }
    }
    const temp = this.tempFamilies(mask);
    if (input.eventType === 'mousePressed') {
      const now = this.now();
      const last = this.lastClick;
      const same = !!last && last.button === input.button && now - last.time <= 450 &&
        Math.abs(x - last.x) <= 2 && Math.abs(y - last.y) <= 2;
      const have = same ? last.count : 0;
      const synthetic = count > 1 ? Math.max(0, count - 1 - have) : 0;
      ops.push(...this.down(temp));
      for (let i = 0; i < synthetic; i++) {
        ops.push({ t: 'button', button, down: true }, { t: 'button', button, down: false }, { t: 'pause', ms: 15 });
      }
      ops.push({ t: 'button', button, down: true });
      ops.push(...this.up(temp));
      this.pendingPress = { x, y, button: input.button, count };
      if (synthetic) {
        this.lastClick = { time: now, x, y, button: input.button, count: count - 1 };
      }
      return ops;
    }
    ops.push(...this.down(temp), { t: 'button', button, down: false }, ...this.up(temp));
    const pending = this.pendingPress;
    const settled = pending?.button === input.button ? pending.count : count;
    this.pendingPress = undefined;
    this.lastClick = { time: this.now(), x, y, button: input.button, count: settled };
    return ops;
  }
}

/** 在沙箱的私有 Xvfb 里抓完整窗口和控制键鼠；执行器只接受 guest 翻译后的低层动作。 */
export const windowHelper = String.raw`import base64
import io
import json
import subprocess
import sys
import time

from PIL import Image
from Xlib import X, XK, display
from Xlib.ext import xtest

display_obj = display.Display()
root = display_obj.screen().root
geometry = root.get_geometry()


class Invalid(Exception):
    pass


def frame():
    raw = root.get_image(0, 0, geometry.width, geometry.height, X.ZPixmap, 0xffffffff)
    image = Image.frombytes("RGB", (geometry.width, geometry.height), raw.data, "raw", "BGRX")
    out = io.BytesIO()
    image.save(out, "JPEG", quality=70)
    return {
        "data": base64.b64encode(out.getvalue()).decode(),
        "metadata": {"deviceWidth": geometry.width, "deviceHeight": geometry.height},
    }


def keycode(sym_name):
    if not isinstance(sym_name, str) or not sym_name or len(sym_name) > 32:
        raise Invalid("不支持的键盘输入")
    sym = ord(sym_name) if len(sym_name) == 1 else XK.string_to_keysym(sym_name)
    if not sym:
        raise Invalid("不支持的键盘输入")
    code = display_obj.keysym_to_keycode(sym)
    if not code:
        raise Invalid("不支持的键盘输入")
    return code


def execute(ops):
    if not isinstance(ops, list) or len(ops) > 256:
        raise Invalid("不支持的窗口输入")
    pressed = []
    try:
        for op in ops:
            if not isinstance(op, dict):
                raise Invalid("不支持的窗口输入")
            kind = op.get("t")
            if kind == "pause":
                display_obj.sync()
                time.sleep(max(0, min(100, float(op.get("ms", 0)))) / 1000.0)
            elif kind == "move":
                xtest.fake_input(display_obj, X.MotionNotify, x=round(float(op["x"])), y=round(float(op["y"])))
                display_obj.sync()
            elif kind == "button":
                button = int(op["button"])
                if button < 1 or button > 7:
                    raise Invalid("不支持的鼠标输入")
                xtest.fake_input(display_obj, X.ButtonPress if op.get("down") else X.ButtonRelease, button)
                display_obj.sync()
            elif kind == "key":
                code = keycode(op["sym"])
                if op.get("down"):
                    xtest.fake_input(display_obj, X.KeyPress, code)
                    display_obj.sync()
                    pressed.append(code)
                else:
                    xtest.fake_input(display_obj, X.KeyRelease, code)
                    display_obj.sync()
                    if code in pressed:
                        pressed.remove(code)
            elif kind == "type":
                text = op.get("text")
                if not isinstance(text, str) or not text or len(text) > 32000:
                    raise Invalid("不支持的文本输入")
                subprocess.run(
                    ["/usr/bin/xdotool", "type", "--clearmodifiers", "--delay", "0", "--file", "-"],
                    input=text.encode(),
                    check=True,
                    timeout=5,
                )
            else:
                raise Invalid("不支持的窗口输入")
        display_obj.sync()
    except Exception:
        for code in reversed(pressed):
            try:
                xtest.fake_input(display_obj, X.KeyRelease, code)
                display_obj.sync()
            except Exception:
                pass
        raise


buffer = b""
while chunk := sys.stdin.buffer.read1(65536):
    buffer += chunk
    while b"\0" in buffer:
        data, buffer = buffer.split(b"\0", 1)
        msg = json.loads(data)
        try:
            if msg["method"] == "frame":
                result = frame()
            elif msg["method"] == "input":
                result = execute(msg["params"])
            else:
                raise Invalid("不支持的窗口操作")
            reply = {"id": msg["id"], "result": result}
        except Invalid as error:
            reply = {"id": msg["id"], "error": True, "code": "INVALID_ARGUMENT", "reason": str(error)}
        except Exception:
            reply = {"id": msg["id"], "error": True, "reason": "窗口操作失败"}
        print(json.dumps(reply), end="\0", flush=True)
`;
