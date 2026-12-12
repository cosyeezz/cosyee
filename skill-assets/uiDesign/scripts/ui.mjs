#!/usr/bin/env node
// 通用 UI 设计与验收工具（零依赖，需要 Node >= 22）
import fs from 'node:fs';
import path from 'node:path';
import {
  diffImages,
  launchBrowser,
  navigateAndWait,
  sleep,
  stitchGrid,
  toPosixPath,
} from './lib.mjs';
import { SPEC_HELP, cmdSpec, specViewports } from './spec.mjs';

const HELP_TEXT = `用法: node ui.mjs <子命令> [参数...]

子命令:
  shot <url> <outPrefix> [选项]
    多状态、多宽度、多主题截图，默认生成带标签总览图（长边 <= 1568），可选执行页面质量检查。
    输出: <outPrefix>-[<state>-][<theme>-]<width>.png 及 <outPrefix>-sheet.png
    选项:
      --widths <列表>     逗号分隔宽度列表，默认取 design/ui-spec.json 的 viewports，没有规范时 1280,760
      --height <px>       视口高度，默认 900
      --themes <列表>     逗号分隔主题列表，例如 dark,light（不传则不切主题）
      --theme-js <js>     切主题脚本，脚本中的 THEME 会被替换为当前主题字符串
      --states <规格>     多状态列表，格式 "name=act;;name2=act2"
      --pre <act>         截图前执行的动作（支持 JS、hover:/click:/press:/wait: 或 ! 原始 CDP JSON）
      --sel <css>         按选择器自动裁到组件，默认四周留白 16px
      --clip <expr>       裁剪区域，可传裸选择器、返回 {x,y,width,height}/元素/选择器的 JS 或 null
      --pad <px>          裁剪留白像素数（--sel 默认 16，--clip 默认 0）
      --sheet[=bool]      是否拼总览图，默认开启（--sheet=false 关闭）
      --check             检查截断/溢出/重叠/低对比度/对齐偏差（左右边缘、行内居中、同类模块位置与高度、图标偏心）（--overflow 为别名）
      --full              截取完整页面高度
      --wait <ms>         页面加载后额外等待毫秒数，默认 1500
      --reduce            启用 prefers-reduced-motion: reduce（默认 no-preference）

  check <url> [选项]
    执行与 shot 相同的导航与状态切换，不出图，仅输出页面质量检查文字 JSON。
    选项: 同 shot 的 --widths/--height/--themes/--theme-js/--states/--pre/--wait/--reduce

  rec <url> <outPrefix> [选项]
    录制交互过程，默认选取 9 帧关键帧排成 3x3 网格图（标注毫秒），并输出动效曲线小结。
    输出: <outPrefix>-sheet.png（可选 <outPrefix>-ghost.png）
    选项:
      --act <act>         触发交互的动作（与 --scenario 二选一）
      --scenario <n=act>  可重复，每个场景占一行，格式 "name=act"
      --sel <css>         采样目标元素，用于关键帧选取、曲线小结及自动裁剪运动区域
      --pad <px>          --sel 自动裁剪留白，默认 16
      --frames <n>        每个场景选取的关键帧数，默认 9
      --ms <ms>           录制时长（毫秒），默认 1000
      --clip <expr>       手动裁剪区域（同 shot）
      --cols <n>          拼图列数（默认 3，多场景时默认等于帧数）
      --scale <n>         每格缩放比例，默认 0.5
      --ghost             额外生成残影叠加图 <outPrefix>-ghost.png
      --spec <规格>       校验动效指标，如 "duration=160-260,overshoot<=6,scale<=1.2,settle<=300"
      --width <px>        视口宽度，默认 1280
      --height <px>       视口高度，默认 900
      --pre <act>         录制前准备动作
      --theme <name>      指定主题名
      --theme-js <js>     切主题脚本（同 shot）
      --wait <ms>         页面加载后额外等待毫秒数，默认 1500
      --reduce            启用 prefers-reduced-motion: reduce

  compare <before.png> <after.png> <out.png> [选项]
    将两张 PNG 按原尺寸拼图（带标签）。
    选项:
      --labels <a,b>      两张图的标签，默认 before,after
      --stack <h|v>       排列方向：h 左右并排（默认），v 上下堆叠

  diff <baseDir> <curDir> <outPrefix> [选项]
    按文件名配对，在浏览器 canvas 中逐像素比对两个目录下的 PNG，列出差异超阈值的图片并拼图。
    选项:
      --threshold <n>     差异像素比例阈值，默认 0.005（0.5%）

  probe <url> --act <act> --sel <css> [选项]
    执行交互后按帧采样目标元素的样式与矩形变化。
    选项:
      --act <act>         触发交互的动作
      --sel <css>         目标元素 CSS 选择器
      --props <列表>      逗号分隔属性列表，默认 transform,opacity,rect
      --ms <ms>           采样总时长（毫秒），默认 800
      --every <ms>        采样间隔（毫秒），默认 16
      --pre <act>         采样前准备动作
      --width <px>        视口宽度，默认 1280
      --height <px>       视口高度，默认 900
      --theme <name>      指定主题名
      --theme-js <js>     切主题脚本（同 shot）
      --wait <ms>         页面加载后额外等待毫秒数，默认 1500
      --reduce            启用 prefers-reduced-motion: reduce

${SPEC_HELP}

Node 端真实输入动作（--pre / --act / --states / --scenario 均支持，可用 ; 串联）:
  hover:<sel>             滚动居中并通过 CDP 发送真实鼠标移动（可触发 CSS :hover）
  click:<sel>             滚动居中并通过 CDP 发送真实鼠标点击
  press:<key>             通过 CDP 发送真实按键（如 Enter、Escape、Tab、ArrowDown、a）
  wait:<ms>               等待指定毫秒

页面辅助函数（JS 动作中可直接使用 window.__ui）:
  __ui.$(sel)             返回匹配元素（若传入元素则原样返回）
  __ui.sleep(ms)          等待指定毫秒
  __ui.hover(selOrEl)     滚动居中并派发合成指针/鼠标事件（不触发 CSS :hover）
  __ui.click(selOrEl)     滚动居中并派发合成指针/鼠标点击事件

原始 CDP 输入:
  动作若以 ! 开头，其后为 JSON 数组 [{method, params, wait?}]，将逐条通过 CDP 发送。

环境变量:
  UI_BROWSER              指定浏览器可执行文件路径（默认自动探测 Edge/Chrome/Chromium）
`;

function parseArgs(argv, schema) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const name = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
    const def = schema[name];
    if (!def) {
      throw new Error(`未知参数: --${name}`);
    }

    if (def.type === 'boolean') {
      const boolVal = inlineVal !== undefined ? (inlineVal !== 'false' && inlineVal !== '0') : true;
      if (def.repeat) {
        if (!Array.isArray(flags[name])) flags[name] = [];
        flags[name].push(boolVal);
      } else {
        flags[name] = boolVal;
      }
      continue;
    }

    let val = inlineVal;
    if (val === undefined) {
      if (i + 1 >= argv.length) {
        throw new Error(`参数 --${name} 缺少取值`);
      }
      val = argv[++i];
    }

    let parsed;
    if (def.type === 'number') {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        throw new Error(`参数 --${name} 需要数字，收到: ${val}`);
      }
      parsed = num;
    } else {
      parsed = val;
    }

    if (def.repeat) {
      if (!Array.isArray(flags[name])) flags[name] = [];
      flags[name].push(parsed);
    } else {
      flags[name] = parsed;
    }
  }

  return { positionals, flags };
}

const UI_HELPER_SCRIPT = `(() => {
  const resolveEl = (selOrEl) => {
    if (!selOrEl) throw new Error('__ui: 目标不能为空');
    const el = typeof selOrEl === 'string' ? document.querySelector(selOrEl) : selOrEl;
    if (!el) throw new Error('__ui: 未找到元素 ' + selOrEl);
    return el;
  };
  const centerOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  window.__ui = {
    $(sel) {
      return typeof sel === 'string' ? document.querySelector(sel) : sel;
    },
    sleep(ms) {
      return new Promise((r) => setTimeout(r, ms));
    },
    hover(selOrEl) {
      const el = resolveEl(selOrEl);
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const { x, y } = centerOf(el);
      const common = { clientX: x, clientY: y, view: window, relatedTarget: document.body };
      el.dispatchEvent(new PointerEvent('pointerover', { ...common, bubbles: true, cancelable: true, pointerType: 'mouse' }));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...common, bubbles: false, cancelable: false, pointerType: 'mouse' }));
      el.dispatchEvent(new MouseEvent('mouseover', { ...common, bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...common, bubbles: false, cancelable: false }));
      el.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, view: window, bubbles: true, cancelable: true, pointerType: 'mouse' }));
      el.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, view: window, bubbles: true, cancelable: true }));
      return true;
    },
    click(selOrEl) {
      const el = resolveEl(selOrEl);
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const { x, y } = centerOf(el);
      const down = { clientX: x, clientY: y, button: 0, buttons: 1, bubbles: true, cancelable: true, view: window };
      const up = { clientX: x, clientY: y, button: 0, buttons: 0, bubbles: true, cancelable: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', { ...down, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousedown', down));
      el.dispatchEvent(new PointerEvent('pointerup', { ...up, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseup', up));
      el.dispatchEvent(new MouseEvent('click', up));
      return true;
    },
  };
})()`;

async function injectUiHelpers(cdp) {
  await cdp.evaluate(UI_HELPER_SCRIPT);
}

async function applyMedia(cdp, { reduce = false, colorScheme = null } = {}) {
  const features = [
    { name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' },
  ];
  if (colorScheme) {
    features.push({ name: 'prefers-color-scheme', value: colorScheme });
  }
  await cdp.send('Emulation.setEmulatedMedia', { features });
}

async function applyThemeJs(cdp, theme, themeJs) {
  const expr = themeJs.replace(/\bTHEME\b/g, () => JSON.stringify(theme));
  await cdp.evaluate(expr);
  await sleep(300);
}

const KEY_DEFS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
};

function resolveKeyDef(rawKey) {
  if (KEY_DEFS[rawKey]) return KEY_DEFS[rawKey];
  if (rawKey.length === 1) {
    const ch = rawKey;
    const upper = ch.toUpperCase();
    let code = '';
    if (/^[A-Z]$/.test(upper)) code = `Key${upper}`;
    else if (/^[0-9]$/.test(ch)) code = `Digit${ch}`;
    return {
      key: ch,
      code,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      text: ch,
    };
  }
  return { key: rawKey, code: rawKey };
}

async function getElementCenter(cdp, sel) {
  return cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) throw new Error('未找到目标元素: ' + ${JSON.stringify(sel)});
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

function isNodeAction(spec) {
  return typeof spec === 'string' && /^(hover|click|press|wait):/.test(spec.trim());
}

async function runAction(cdp, spec) {
  if (!spec) return undefined;
  const trimmed = spec.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('!')) {
    let cmds;
    try {
      cmds = JSON.parse(trimmed.slice(1));
    } catch (err) {
      throw new Error(`原始 CDP 命令 JSON 解析失败: ${err.message}`);
    }
    const list = Array.isArray(cmds) ? cmds : [cmds];
    const results = [];
    for (const item of list) {
      if (!item || typeof item.method !== 'string') {
        throw new Error('原始 CDP 命令每项必须包含字符串 method');
      }
      const res = await cdp.send(item.method, item.params || {});
      results.push(res);
      if (typeof item.wait === 'number' && item.wait > 0) {
        await sleep(item.wait);
      }
    }
    return results;
  }

  if (isNodeAction(trimmed)) {
    const steps = trimmed.split(';').map((s) => s.trim()).filter(Boolean);
    let lastResult;
    for (const step of steps) {
      const m = /^(hover|click|press|wait):(.*)$/.exec(step);
      if (!m) {
        lastResult = await cdp.evaluate(step);
        continue;
      }
      const [, kind, argRaw] = m;
      const arg = argRaw.trim();
      if (kind === 'hover') {
        const pt = await getElementCenter(cdp, arg);
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: pt.x,
          y: pt.y,
          button: 'none',
          clickCount: 0,
        });
        lastResult = pt;
      } else if (kind === 'click') {
        const pt = await getElementCenter(cdp, arg);
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: pt.x,
          y: pt.y,
          button: 'none',
          clickCount: 0,
        });
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: pt.x,
          y: pt.y,
          button: 'left',
          clickCount: 1,
        });
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: pt.x,
          y: pt.y,
          button: 'left',
          clickCount: 1,
        });
        lastResult = pt;
      } else if (kind === 'press') {
        const def = resolveKeyDef(arg);
        await cdp.send('Input.dispatchKeyEvent', {
          type: def.text ? 'keyDown' : 'rawKeyDown',
          key: def.key,
          code: def.code || undefined,
          windowsVirtualKeyCode: def.windowsVirtualKeyCode,
          nativeVirtualKeyCode: def.windowsVirtualKeyCode,
          text: def.text,
          unmodifiedText: def.text,
        });
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: def.key,
          code: def.code || undefined,
          windowsVirtualKeyCode: def.windowsVirtualKeyCode,
          nativeVirtualKeyCode: def.windowsVirtualKeyCode,
        });
        lastResult = def.key;
      } else if (kind === 'wait') {
        const ms = Number(arg);
        if (!Number.isFinite(ms) || ms < 0) {
          throw new Error(`wait 动作需要非负毫秒数，收到: ${arg}`);
        }
        await sleep(ms);
        lastResult = ms;
      }
    }
    return lastResult;
  }

  return cdp.evaluate(trimmed);
}

function clampRectWithPad(raw, pad = 0) {
  let x = raw.x - pad;
  let y = raw.y - pad;
  let width = raw.width + pad * 2;
  let height = raw.height + pad * 2;
  if (x < 0) {
    width += x;
    x = 0;
  }
  if (y < 0) {
    height += y;
    y = 0;
  }
  return { x, y, width, height };
}

function isJsClipExpr(trimmed) {
  // 以 [属性] 开头的是 CSS 属性选择器，不当数组表达式
  if (/^\[\s*[\w-]+\s*(?:[~|^$*]?=\s*[^\]]*)?\]/.test(trimmed)) return false;
  return /^(\(|{|\[|document\b|window\b|__ui\b|"|'|`)/.test(trimmed);
}

async function resolveClip(cdp, clipExpr, options = {}) {
  if (!clipExpr) return null;
  const {
    pad = 0,
    coord = 'document', // 'document' | 'viewport'
    scrollIntoView = false,
  } = options;

  const trimmed = String(clipExpr).trim();
  if (!trimmed) return null;
  const evalExpr = isJsClipExpr(trimmed) ? trimmed : JSON.stringify(trimmed);

  const wrapped = `(async () => {
    const val = await (${evalExpr});
    if (val == null) return null;
    const toRect = (el) => {
      if (${scrollIntoView ? 'true' : 'false'}) {
        const r0 = el.getBoundingClientRect();
        const padPx = ${Number(pad) || 0};
        const outOfView = r0.top - padPx < 0 || r0.bottom + padPx > window.innerHeight || r0.left - padPx < 0 || r0.right + padPx > window.innerWidth;
        if (outOfView) {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
      }
      const r = el.getBoundingClientRect();
      const sx = ${coord === 'document' ? 'window.scrollX' : '0'};
      const sy = ${coord === 'document' ? 'window.scrollY' : '0'};
      return {
        x: r.x + sx,
        y: r.y + sy,
        width: r.width,
        height: r.height,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    };
    if (typeof val === 'string') {
      const el = document.querySelector(val);
      if (!el) throw new Error('clip 选择器未找到元素: ' + val);
      return toRect(el);
    }
    if (val instanceof Element) {
      return toRect(val);
    }
    if (typeof val === 'object' && 'width' in val && 'height' in val) {
      return {
        x: Number(val.x || 0),
        y: Number(val.y || 0),
        width: Number(val.width),
        height: Number(val.height),
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    }
    throw new Error('clip 表达式必须返回 {x,y,width,height}、DOM 元素、选择器或 null');
  })()`;

  const raw = await cdp.evaluate(wrapped);
  if (!raw) return null;
  const clamped = clampRectWithPad(raw, pad);
  if (clamped.width <= 0 || clamped.height <= 0) {
    throw new Error(`clip 区域尺寸无效: ${JSON.stringify(clamped)}`);
  }
  return {
    ...clamped,
    scrollX: raw.scrollX,
    scrollY: raw.scrollY,
    viewportWidth: raw.viewportWidth,
    viewportHeight: raw.viewportHeight,
  };
}

const CHECK_SCRIPT = `(() => {
  const MAX = 200;
  const vw = window.innerWidth;
  const issues = [];
  const seen = new Set();

  const round1 = (n) => Math.round(n * 10) / 10;
  const round2 = (n) => Math.round(n * 100) / 100;
  const rectObj = (r) => ({ x: round1(r.x), y: round1(r.y), width: round1(r.width), height: round1(r.height) });
  const shortText = (el) => (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
  const shortSel = (el) => {
    const tag = el.tagName ? el.tagName.toLowerCase() : 'el';
    const id = el.id ? '#' + el.id : '';
    const cls = el.classList ? Array.from(el.classList).slice(0, 2).map((c) => '.' + c).join('') : '';
    return tag + id + cls;
  };
  const isSvgChild = (el) => {
    const svg = el.closest && el.closest('svg');
    return Boolean(svg && svg !== el);
  };
  const isClippedByAncestor = (el, r) => {
    let p = el.parentElement;
    while (p && p !== document.documentElement) {
      const pcs = getComputedStyle(p);
      if (/(hidden|clip|auto|scroll)/.test(pcs.overflowX)) {
        const pr = p.getBoundingClientRect();
        if (pr.right <= vw + 1 && r.left >= pr.right - 1) return true;
        if (pr.right <= vw + 1) return true;
      }
      p = p.parentElement;
    }
    return false;
  };
  const parseRgba = (str) => {
    if (!str || str === 'transparent') return [0, 0, 0, 0];
    const m = /rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/.exec(str);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
  };
  const blendOver = (fg, bg) => {
    const a = fg[3];
    return [
      fg[0] * a + bg[0] * (1 - a),
      fg[1] * a + bg[1] * (1 - a),
      fg[2] * a + bg[2] * (1 - a),
      1,
    ];
  };
  const resolveBg = (el) => {
    const layers = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const bg = parseRgba(getComputedStyle(cur).backgroundColor);
      if (bg && bg[3] > 0) {
        layers.push(bg);
        if (bg[3] >= 0.999) break;
      }
      cur = cur.parentElement;
    }
    let acc = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) {
      acc = blendOver(layers[i], acc);
    }
    return acc;
  };
  const relLum = (rgb) => {
    const lin = (c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  };
  const hasDirectText = (el) => {
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && node.textContent && node.textContent.trim().length > 0) {
        return true;
      }
    }
    return false;
  };

  const pushIssue = (kind, el, r, extraKey = '', extraFields = null) => {
    if (issues.length >= MAX) return;
    const sel = shortSel(el);
    const key = kind + '|' + sel + '|' + Math.round(r.x) + ',' + Math.round(r.y) + '|' + extraKey;
    if (seen.has(key)) return;
    seen.add(key);
    const item = {
      kind,
      selector: sel,
      rect: rectObj(r),
      text: shortText(el),
    };
    if (extraFields) Object.assign(item, extraFields);
    issues.push(item);
  };

  const clippedCandidates = [];
  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (issues.length >= MAX) break;
    if (isSvgChild(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;

    // 1. 文本被裁切（仅检测含直接文本节点或叶子 ellipsis 文本元素，且 overflow 非 visible/auto/scroll）
    if (
      !(el instanceof SVGElement)
      && cs.display !== 'inline'
      && el.clientWidth > 0
      && el.clientHeight > 0
    ) {
      const isTextTarget = hasDirectText(el)
        || (el.children.length === 0 && (el.textContent || '').trim().length > 0 && cs.textOverflow === 'ellipsis');
      if (isTextTarget) {
        const clipX = el.scrollWidth > el.clientWidth + 1
          && cs.overflowX !== 'visible'
          && cs.overflowX !== 'auto'
          && cs.overflowX !== 'scroll';
        const clipY = el.scrollHeight > el.clientHeight + 1
          && cs.overflowY !== 'visible'
          && cs.overflowY !== 'auto'
          && cs.overflowY !== 'scroll';
        if (clipX || clipY) {
          clippedCandidates.push({ el, r, extraKey: (clipX ? 'x' : '') + (clipY ? 'y' : '') });
        }
      }
    }

    // 2. 超出视口右边界
    if (r.right > vw + 1 && !isClippedByAncestor(el, r)) {
      pushIssue('viewport-right', el, r);
    }

    // 3. 文字对比度检查（WCAG AA: 常规 <4.5，大字 <3.0）
    if (hasDirectText(el)) {
      const fgRaw = parseRgba(cs.color);
      if (fgRaw && fgRaw[3] > 0) {
        const bg = resolveBg(el);
        const fg = fgRaw[3] < 0.999 ? blendOver(fgRaw, bg) : fgRaw;
        const l1 = relLum(fg);
        const l2 = relLum(bg);
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        const fontSize = parseFloat(cs.fontSize) || 14;
        const fontWeight = parseInt(cs.fontWeight, 10) || 400;
        const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
        const minRatio = isLarge ? 3.0 : 4.5;
        if (ratio < minRatio) {
          pushIssue('contrast', el, r, String(round2(ratio)), { ratio: round2(ratio) });
        }
      }
    }
  }

  for (const cand of clippedCandidates) {
    if (issues.length >= MAX) break;
    const hasInnerHit = clippedCandidates.some((other) => other.el !== cand.el && cand.el.contains(other.el));
    if (!hasInnerHit) {
      pushIssue('clipped', cand.el, cand.r, cand.extraKey);
    }
  }

  // 4. 同一父元素下兄弟元素矩形重叠 & 5. 左右边缘/行内居中对齐偏差
  const parents = [document.body, ...all];
  for (const parent of parents) {
    if (issues.length >= MAX) break;
    if (!parent || isSvgChild(parent)) continue;
    const parentBaseline = (getComputedStyle(parent).alignItems || '').includes('baseline');
    const children = [];
    for (const ch of parent.children) {
      if (isSvgChild(ch)) continue;
      const cs = getComputedStyle(ch);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
      if (cs.position === 'absolute' || cs.position === 'fixed') continue;
      const r = ch.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      children.push({ el: ch, r });
    }
    for (let i = 0; i < children.length && issues.length < MAX; i++) {
      for (let j = i + 1; j < children.length && issues.length < MAX; j++) {
        const a = children[i].r;
        const b = children[j].r;
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 1 && oy > 1) {
          pushIssue('overlap', children[j].el, b, shortSel(children[i].el));
        }
      }
      if (i > 0) {
        const prev = children[i - 1].r;
        const cur = children[i].r;
        const prevSel = shortSel(children[i - 1].el);
        const verticallyStacked = Math.min(prev.bottom, cur.bottom) <= Math.max(prev.top, cur.top) + 1;
        if (verticallyStacked) {
          const deltaLeft = Math.abs(cur.left - prev.left);
          if (deltaLeft >= 0.8 && deltaLeft <= 6) {
            pushIssue('misalign', children[i].el, cur, prevSel, { delta: round1(deltaLeft) });
          } else if (deltaLeft > 6) {
            const deltaRight = Math.abs(cur.right - prev.right);
            if (deltaRight >= 0.8 && deltaRight <= 6) {
              pushIssue('misalign-right', children[i].el, cur, prevSel, { delta: round1(deltaRight) });
            }
          }
        } else {
          const horizontallySeparate = Math.min(prev.right, cur.right) <= Math.max(prev.left, cur.left) + 1;
          if (!parentBaseline && horizontallySeparate && prev.height <= 64 && cur.height <= 64) {
            const prevCy = (prev.top + prev.bottom) / 2;
            const curCy = (cur.top + cur.bottom) / 2;
            const deltaCy = Math.abs(curCy - prevCy);
            if (
              deltaCy >= 0.8
              && deltaCy <= 6
              && Math.abs(cur.top - prev.top) > 0.5
              && Math.abs(cur.bottom - prev.bottom) > 0.5
            ) {
              pushIssue('misalign-center', children[i].el, cur, prevSel, { delta: round1(deltaCy) });
            }
          }
        }
      }
    }
  }

  // 6. 同类分组：高度差、同类模块内部位置偏差、图标偏心
  const STATE_CLASS_RE = /^(is-|has-)|active|selected|open|disabled|hover|focus|checked|current|expanded/;
  const elemSig = (el) => {
    const tag = el.tagName ? el.tagName.toLowerCase() : 'el';
    const cls = el.classList
      ? Array.from(el.classList).filter((c) => !STATE_CLASS_RE.test(c)).sort().join('.')
      : '';
    return cls ? tag + '.' + cls : tag;
  };
  const collectDescendants = (root) => {
    const map = new Map();
    const walk = (node, prefix, depth) => {
      if (depth > 4 || map.size >= 40) return;
      const sigCounts = new Map();
      for (const ch of node.children) {
        if (map.size >= 40) break;
        if (isSvgChild(ch)) continue;
        const cs = getComputedStyle(ch);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        const r = ch.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const sig = elemSig(ch);
        const idx = sigCounts.get(sig) || 0;
        sigCounts.set(sig, idx + 1);
        const pKey = prefix ? prefix + '/' + sig + '#' + idx : sig + '#' + idx;
        map.set(pKey, { el: ch, r });
        if (ch.tagName && ch.tagName.toLowerCase() !== 'svg' && depth < 4) {
          walk(ch, pKey, depth + 1);
        }
      }
    };
    walk(root, '', 1);
    return map;
  };
  const svgCenterOffset = (svg, r) => {
    if (!svg || !svg.tagName || svg.tagName.toLowerCase() !== 'svg') return null;
    if (isSvgChild(svg)) return null;
    if (r.width <= 0 || r.height <= 0 || r.width > 48 || r.height > 48) return null;
    let bb;
    try {
      bb = svg.getBBox();
    } catch {
      return null;
    }
    if (!bb || bb.width <= 0 || bb.height <= 0) return null;
    const vb = svg.viewBox && svg.viewBox.baseVal;
    const hasVb = vb && vb.width > 0 && vb.height > 0;
    const vbX = hasVb ? vb.x : 0;
    const vbY = hasVb ? vb.y : 0;
    const vbW = hasVb ? vb.width : r.width;
    const vbH = hasVb ? vb.height : r.height;
    const scaleX = r.width / vbW;
    const scaleY = r.height / vbH;
    return {
      x: ((bb.x + bb.width / 2) - (vbX + vbW / 2)) * scaleX,
      y: ((bb.y + bb.height / 2) - (vbY + vbH / 2)) * scaleY,
    };
  };

  const MAX_GROUPS = 60;
  const SEMANTIC_GROUP_TAGS = new Set(['li', 'tr', 'td', 'th', 'button', 'a', 'label']);
  let groupsChecked = 0;
  for (const parent of parents) {
    if (issues.length >= MAX || groupsChecked >= MAX_GROUPS) break;
    if (!parent || isSvgChild(parent)) continue;
    const groups = new Map();
    for (const ch of parent.children) {
      if (isSvgChild(ch)) continue;
      const cs = getComputedStyle(ch);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
      if (cs.position === 'absolute' || cs.position === 'fixed') continue;
      const r = ch.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      const sig = elemSig(ch);
      if (!sig.includes('.') && !SEMANTIC_GROUP_TAGS.has(sig)) continue;
      let list = groups.get(sig);
      if (!list) {
        list = [];
        groups.set(sig, list);
      }
      list.push({ el: ch, r });
    }
    for (const members of groups.values()) {
      if (members.length < 2) continue;
      if (issues.length >= MAX || groupsChecked >= MAX_GROUPS) break;
      groupsChecked++;
      const ref = members[0];
      const refSel = shortSel(ref.el);
      const refDesc = ref.el.children.length > 0 ? collectDescendants(ref.el) : null;
      const refSvgCache = new Map();
      for (let i = 1; i < members.length && issues.length < MAX; i++) {
        const m = members[i];
        const dh = Math.abs(m.r.height - ref.r.height);
        if (dh >= 0.8 && dh <= 6) {
          pushIssue('height-mismatch', m.el, m.r, refSel, { delta: round1(dh), ref: refSel });
        }
        if (refDesc && refDesc.size > 0 && m.el.children.length > 0) {
          const mDesc = collectDescendants(m.el);
          for (const [pKey, md] of mDesc) {
            if (issues.length >= MAX) break;
            const rd = refDesc.get(pKey);
            if (!rd) continue;
            const dx = Math.abs((md.r.left - m.r.left) - (rd.r.left - ref.r.left));
            if (dx >= 0.8 && dx <= 6) {
              const dxRight = Math.abs((m.r.right - md.r.right) - (ref.r.right - rd.r.right));
              const isRightAligned = dxRight < 0.8 && (md.r.left - m.r.left) > m.r.width * 0.3;
              let sameAsParentX = false;
              if (md.el.parentElement && md.el.parentElement !== m.el && rd.el.parentElement && rd.el.parentElement !== ref.el) {
                const mpr = md.el.parentElement.getBoundingClientRect();
                const rpr = rd.el.parentElement.getBoundingClientRect();
                if (Math.abs((md.r.left - mpr.left) - (rd.r.left - rpr.left)) < 0.8) sameAsParentX = true;
              }
              let samePrevGapX = false;
              const mp = md.el.previousElementSibling;
              const rp = rd.el.previousElementSibling;
              if (mp && rp) {
                const mpr = mp.getBoundingClientRect();
                const rpr = rp.getBoundingClientRect();
                const horizM = Math.min(mpr.bottom, md.r.bottom) > Math.max(mpr.top, md.r.top) + 1 && mpr.right <= md.r.left + 1;
                const horizR = Math.min(rpr.bottom, rd.r.bottom) > Math.max(rpr.top, rd.r.top) + 1 && rpr.right <= rd.r.left + 1;
                if (horizM && horizR && Math.abs((md.r.left - mpr.right) - (rd.r.left - rpr.right)) < 0.8) {
                  samePrevGapX = true;
                }
              }
              if (!isRightAligned && !sameAsParentX && !samePrevGapX) {
                pushIssue('module-offset', md.el, md.r, 'x|' + pKey, { axis: 'x', delta: round1(dx), ref: refSel });
              }
            }
            const ddh = Math.abs(md.r.height - rd.r.height);
            if (dh < 0.8 && ddh < 0.8) {
              const dy = Math.abs((md.r.top - m.r.top) - (rd.r.top - ref.r.top));
              if (dy >= 0.8 && dy <= 6) {
                let skipY = false;
                if (md.el.parentElement && md.el.parentElement !== m.el && rd.el.parentElement && rd.el.parentElement !== ref.el) {
                  const mpr = md.el.parentElement.getBoundingClientRect();
                  const rpr = rd.el.parentElement.getBoundingClientRect();
                  if (Math.abs(mpr.height - rpr.height) >= 0.8 || Math.abs((md.r.top - mpr.top) - (rd.r.top - rpr.top)) < 0.8) {
                    skipY = true;
                  }
                }
                if (!skipY) {
                  const mp = md.el.previousElementSibling;
                  const rp = rd.el.previousElementSibling;
                  if (mp && rp) {
                    const mpr = mp.getBoundingClientRect();
                    const rpr = rp.getBoundingClientRect();
                    const stackM = Math.min(mpr.bottom, md.r.bottom) <= Math.max(mpr.top, md.r.top) + 1 && mpr.bottom <= md.r.top + 1;
                    const stackR = Math.min(rpr.bottom, rd.r.bottom) <= Math.max(rpr.top, rd.r.top) + 1 && rpr.bottom <= rd.r.top + 1;
                    if (stackM && stackR && Math.abs((md.r.top - mpr.bottom) - (rd.r.top - rpr.bottom)) < 0.8) {
                      skipY = true;
                    }
                  }
                }
                if (!skipY) {
                  pushIssue('module-offset', md.el, md.r, 'y|' + pKey, { axis: 'y', delta: round1(dy), ref: refSel });
                }
              }
            }
            if (ddh >= 0.8 && ddh <= 6) {
              pushIssue('height-mismatch', md.el, md.r, pKey, { delta: round1(ddh), ref: refSel });
            }
            if (md.el.tagName && md.el.tagName.toLowerCase() === 'svg') {
              let rOff = refSvgCache.get(pKey);
              if (rOff === undefined) {
                rOff = svgCenterOffset(rd.el, rd.r);
                refSvgCache.set(pKey, rOff);
              }
              if (rOff) {
                const mOff = svgCenterOffset(md.el, md.r);
                if (mOff) {
                  const idx = Math.abs(mOff.x - rOff.x);
                  const idy = Math.abs(mOff.y - rOff.y);
                  if (idx >= 0.8 || idy >= 0.8) {
                    pushIssue('icon-offset', md.el, md.r, pKey, { dx: round1(idx), dy: round1(idy), ref: refSel });
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  return issues;
})()`;

function summarizeChecks(allIssues) {
  const counts = {};
  const byKind = new Map();
  for (const item of allIssues) {
    counts[item.kind] = (counts[item.kind] || 0) + 1;
    let bucket = byKind.get(item.kind);
    if (!bucket) {
      bucket = [];
      byKind.set(item.kind, bucket);
    }
    bucket.push(item);
  }
  const sampled = [];
  const buckets = Array.from(byKind.values());
  let idx = 0;
  while (sampled.length < 20) {
    let added = false;
    for (const bucket of buckets) {
      if (idx < bucket.length) {
        sampled.push(bucket[idx]);
        added = true;
        if (sampled.length >= 20) break;
      }
    }
    if (!added) break;
    idx++;
  }
  return {
    counts,
    total: allIssues.length,
    issues: sampled,
  };
}

function parseStates(statesStr) {
  if (!statesStr) return { hasStates: false, states: [{ name: 'default', act: null }] };
  const parts = statesStr.split(';;').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return { hasStates: false, states: [{ name: 'default', act: null }] };
  const states = parts.map((part, idx) => {
    const eq = part.indexOf('=');
    if (eq < 0) return { name: part || `state${idx + 1}`, act: null };
    const name = part.slice(0, eq).trim() || `state${idx + 1}`;
    const act = part.slice(eq + 1).trim() || null;
    return { name, act };
  });
  return { hasStates: true, states };
}

function parseWidths(raw) {
  const widths = (raw || specViewports()?.join(',') || '1280,760')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (widths.length === 0) throw new Error('--widths 至少需要一个正整数宽度');
  return widths;
}

async function cmdShot(argv) {
  const { positionals, flags } = parseArgs(argv, {
    widths: { type: 'string' },
    height: { type: 'number' },
    themes: { type: 'string' },
    'theme-js': { type: 'string' },
    states: { type: 'string' },
    pre: { type: 'string' },
    sel: { type: 'string' },
    clip: { type: 'string' },
    pad: { type: 'number' },
    sheet: { type: 'boolean' },
    check: { type: 'boolean' },
    overflow: { type: 'boolean' },
    full: { type: 'boolean' },
    wait: { type: 'number' },
    reduce: { type: 'boolean' },
  });

  if (flags.help || positionals.length < 2) {
    throw new UsageError(flags.help ? 0 : 1, 'shot 需要参数: <url> <outPrefix>');
  }

  const [url, outPrefix] = positionals;
  const widths = parseWidths(flags.widths);
  const height = flags.height ?? 900;
  const themes = flags.themes
    ? flags.themes.split(',').map((s) => s.trim()).filter(Boolean)
    : [null];
  const themeJs = flags['theme-js'] || null;
  const { hasStates, states } = parseStates(flags.states);
  const pre = flags.pre || null;
  const sel = flags.sel || null;
  const clipExpr = sel ? JSON.stringify(sel) : flags.clip || null;
  const pad = flags.pad ?? (sel ? 16 : 0);
  const doSheet = flags.sheet ?? true;
  const doCheck = Boolean(flags.check || flags.overflow);
  const full = Boolean(flags.full);
  const waitMs = flags.wait ?? 1500;
  const reduce = Boolean(flags.reduce);

  const session = await launchBrowser({ width: widths[0], height, reduceMotion: reduce });
  try {
    const { cdp } = session;
    const items = [];
    const sheetItems = [];
    const allCheckIssues = [];

    for (const state of states) {
      for (const theme of themes) {
        for (const width of widths) {
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: 1,
            mobile: false,
          });
          await applyMedia(cdp, {
            reduce,
            colorScheme: theme && !themeJs ? theme : null,
          });

          await navigateAndWait(cdp, url, waitMs);
          await injectUiHelpers(cdp);

          if (theme && themeJs) {
            await applyThemeJs(cdp, theme, themeJs);
          }
          if (pre) {
            await runAction(cdp, pre);
            await sleep(300);
          }
          if (state.act) {
            await runAction(cdp, state.act);
            await sleep(200);
          }

          let clip = await resolveClip(cdp, clipExpr, { pad, coord: 'document', scrollIntoView: true });
          let shotParams = { format: 'png', captureBeyondViewport: false };
          let shotHeight = height;

          if (clip) {
            // 若裁剪区域高于当前视口，临时拉高视口避免 captureBeyondViewport:false 截不全
            if (clip.height > height) {
              const tempH = Math.ceil(clip.height + 32);
              await cdp.send('Emulation.setDeviceMetricsOverride', {
                width,
                height: tempH,
                deviceScaleFactor: 1,
                mobile: false,
              });
              await sleep(60);
              clip = await resolveClip(cdp, clipExpr, { pad, coord: 'document', scrollIntoView: true });
            }
            shotParams = {
              format: 'png',
              captureBeyondViewport: false,
              clip: {
                x: clip.x,
                y: clip.y,
                width: clip.width,
                height: clip.height,
                scale: 1,
              },
            };
            shotHeight = Math.round(clip.height);
          } else if (full) {
            const fullH = await cdp.evaluate(
              'Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, window.innerHeight)',
            );
            shotHeight = Math.ceil(Number(fullH) || height);
            shotParams = {
              format: 'png',
              captureBeyondViewport: true,
              clip: { x: 0, y: 0, width, height: shotHeight, scale: 1 },
            };
          }

          const shot = await cdp.send('Page.captureScreenshot', shotParams);
          const pngBuf = Buffer.from(shot.data, 'base64');

          const nameParts = [outPrefix];
          if (hasStates) nameParts.push(state.name);
          if (theme) nameParts.push(theme);
          nameParts.push(String(width));
          const fileName = `${nameParts.join('-')}.png`;
          const resolved = path.resolve(fileName);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, pngBuf);

          const entry = {
            ...(hasStates ? { state: state.name } : {}),
            theme: theme ?? null,
            width,
            height: shotHeight,
            file: toPosixPath(resolved),
          };
          if (clip) {
            entry.clip = {
              x: Math.round(clip.x),
              y: Math.round(clip.y),
              width: Math.round(clip.width),
              height: Math.round(clip.height),
            };
          }

          if (doCheck) {
            const pageIssues = await cdp.evaluate(CHECK_SCRIPT);
            if (flags.overflow) {
              entry.overflow = pageIssues;
            }
            for (const iss of pageIssues) {
              allCheckIssues.push({
                ...iss,
                state: state.name,
                theme: theme ?? null,
                width,
              });
            }
          }

          items.push(entry);
          sheetItems.push({
            png: pngBuf,
            label: `${state.name}/${theme || 'default'}/${width}`,
          });
        }
      }
    }

    let sheetResult = null;
    if (doSheet && sheetItems.length > 0) {
      const cols = widths.length > 1
        ? widths.length
        : Math.min(3, sheetItems.length);
      sheetResult = await stitchGrid(session, sheetItems, {
        mode: 'sheet',
        cols,
        maxEdge: 1568,
        outPath: `${outPrefix}-sheet.png`,
      });
    }

    const output = { cmd: 'shot', url, items };
    if (sheetResult) output.sheet = sheetResult.file;
    if (doCheck) output.checks = summarizeChecks(allCheckIssues);
    return output;
  } finally {
    await session.close();
  }
}

async function cmdCheck(argv) {
  const { positionals, flags } = parseArgs(argv, {
    widths: { type: 'string' },
    height: { type: 'number' },
    themes: { type: 'string' },
    'theme-js': { type: 'string' },
    states: { type: 'string' },
    pre: { type: 'string' },
    wait: { type: 'number' },
    reduce: { type: 'boolean' },
  });

  if (flags.help || positionals.length < 1) {
    throw new UsageError(flags.help ? 0 : 1, 'check 需要参数: <url>');
  }

  const [url] = positionals;
  const widths = parseWidths(flags.widths);
  const height = flags.height ?? 900;
  const themes = flags.themes
    ? flags.themes.split(',').map((s) => s.trim()).filter(Boolean)
    : [null];
  const themeJs = flags['theme-js'] || null;
  const { states } = parseStates(flags.states);
  const pre = flags.pre || null;
  const waitMs = flags.wait ?? 1500;
  const reduce = Boolean(flags.reduce);

  const session = await launchBrowser({ width: widths[0], height, reduceMotion: reduce });
  try {
    const { cdp } = session;
    const runs = [];
    const allIssues = [];

    for (const state of states) {
      for (const theme of themes) {
        for (const width of widths) {
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: 1,
            mobile: false,
          });
          await applyMedia(cdp, {
            reduce,
            colorScheme: theme && !themeJs ? theme : null,
          });

          await navigateAndWait(cdp, url, waitMs);
          await injectUiHelpers(cdp);

          if (theme && themeJs) {
            await applyThemeJs(cdp, theme, themeJs);
          }
          if (pre) {
            await runAction(cdp, pre);
            await sleep(300);
          }
          if (state.act) {
            await runAction(cdp, state.act);
            await sleep(200);
          }

          const pageIssues = await cdp.evaluate(CHECK_SCRIPT);
          runs.push({
            state: state.name,
            theme: theme ?? null,
            width,
            count: pageIssues.length,
          });
          for (const iss of pageIssues) {
            allIssues.push({
              ...iss,
              state: state.name,
              theme: theme ?? null,
              width,
            });
          }
        }
      }
    }

    return {
      cmd: 'check',
      url,
      runs,
      checks: summarizeChecks(allIssues),
    };
  } finally {
    await session.close();
  }
}

async function startSampler(cdp, sel, props = ['transform', 'opacity', 'rect'], every = 16) {
  await cdp.evaluate(`(() => {
    const sel = ${JSON.stringify(sel || null)};
    const props = ${JSON.stringify(props)};
    const everyMs = ${Number(every) || 16};
    const round1 = (n) => Math.round(n * 10) / 10;
    const toKebab = (p) => p.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());

    const state = {
      stopped: false,
      started: false,
      t0: performance.now(),
      lastSampleT: -Infinity,
      lastRafT: null,
      droppedFrames: 0,
      samples: [],
      rafId: 0,
      markStart() {
        this.t0 = performance.now();
        this.started = true;
        this.droppedFrames = 0;
        this.lastRafT = null;
        this.samples = [];
        this.lastSampleT = -Infinity;
        sampleOnce(this.t0);
      },
      stop() {
        this.stopped = true;
        if (this.rafId) cancelAnimationFrame(this.rafId);
        return {
          samples: this.samples,
          droppedFrames: this.droppedFrames,
        };
      },
    };

    const sampleOnce = (now) => {
      if (!sel) return;
      const el = document.querySelector(sel);
      if (!el) return;
      const cs = getComputedStyle(el);
      const rec = { t: Math.round(now - state.t0) };
      for (const p of props) {
        if (p === 'rect') {
          const r = el.getBoundingClientRect();
          rec.rect = { x: round1(r.x), y: round1(r.y), width: round1(r.width), height: round1(r.height) };
        } else {
          const v = cs.getPropertyValue(toKebab(p));
          rec[p] = v !== '' ? v : cs[p];
        }
      }
      state.samples.push(rec);
      state.lastSampleT = now;
    };

    sampleOnce(state.t0);

    const step = (now) => {
      if (state.stopped) return;
      if (state.lastRafT !== null && (now - state.lastRafT) > 33) {
        state.droppedFrames++;
      }
      state.lastRafT = now;
      if (now - state.lastSampleT >= everyMs - 0.5 || (sel && state.samples.length === 0)) {
        sampleOnce(now);
      }
      state.rafId = requestAnimationFrame(step);
    };
    state.rafId = requestAnimationFrame(step);
    window.__uiSampler = state;
  })()`);
}

async function stopSampler(cdp) {
  const res = await cdp.evaluate('window.__uiSampler ? window.__uiSampler.stop() : { samples: [], droppedFrames: 0 }');
  return res || { samples: [], droppedFrames: 0 };
}

function parseTransformNums(tf) {
  if (!tf || tf === 'none') return [1, 0, 0, 1, 0, 0];
  const m = /matrix(?:3d)?\(([^)]+)\)/.exec(tf);
  if (!m) return [1, 0, 0, 1, 0, 0];
  return m[1].split(',').map((s) => Number(s.trim()) || 0);
}

function extractScale(tf) {
  const nums = parseTransformNums(tf);
  if (nums.length === 16) {
    const sx = Math.hypot(nums[0], nums[1], nums[2]);
    const sy = Math.hypot(nums[4], nums[5], nums[6]);
    return Math.max(sx, sy);
  }
  const sx = Math.hypot(nums[0], nums[1]);
  const sy = Math.hypot(nums[2], nums[3]);
  return Math.max(sx, sy);
}

function sampleDistance(a, b) {
  let d = 0;
  if (a.rect && b.rect) {
    d += Math.abs(b.rect.x - a.rect.x)
      + Math.abs(b.rect.y - a.rect.y)
      + Math.abs(b.rect.width - a.rect.width)
      + Math.abs(b.rect.height - a.rect.height);
  }
  const oa = Number(a.opacity ?? 1);
  const ob = Number(b.opacity ?? 1);
  d += Math.abs(ob - oa) * 100;
  const ta = parseTransformNums(a.transform);
  const tb = parseTransformNums(b.transform);
  for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
    const weight = (i === 4 || i === 5 || i === 12 || i === 13) ? 1 : 50;
    d += Math.abs(tb[i] - ta[i]) * weight;
  }
  return d;
}

function selectKeyframes(kept, samples, t0, count) {
  if (kept.length <= count) return kept;
  if (count <= 1) return [kept[0]];

  const chosen = new Set([0, kept.length - 1]);

  // 根据同步采样寻找变化速率最大的一帧
  if (samples && samples.length >= 2 && count >= 3) {
    let bestVel = -1;
    let peakT = null;
    for (let i = 1; i < samples.length; i++) {
      const dt = Math.max(1, samples[i].t - samples[i - 1].t);
      const vel = sampleDistance(samples[i - 1], samples[i]) / dt;
      if (vel > bestVel) {
        bestVel = vel;
        peakT = samples[i].t;
      }
    }
    if (peakT !== null && bestVel > 0) {
      let bestIdx = 1;
      let bestDiff = Infinity;
      for (let i = 1; i < kept.length - 1; i++) {
        const frameMs = (kept[i].t - t0) * 1000;
        const diff = Math.abs(frameMs - peakT);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      chosen.add(bestIdx);
    }
  }

  // 其余按等间隔补齐
  for (let k = 1; chosen.size < count && k < count - 1; k++) {
    const idx = Math.round((k * (kept.length - 1)) / (count - 1));
    if (idx >= 0 && idx < kept.length) chosen.add(idx);
  }
  // 若与 peakIdx 重合导致不足 count，按剩余最大间隙补齐
  while (chosen.size < count) {
    const sorted = Array.from(chosen).sort((a, b) => a - b);
    let maxGap = -1;
    let pick = -1;
    for (let i = 0; i < sorted.length - 1; i++) {
      const gap = sorted[i + 1] - sorted[i];
      if (gap > maxGap) {
        maxGap = gap;
        pick = Math.floor((sorted[i] + sorted[i + 1]) / 2);
      }
    }
    if (pick < 0 || chosen.has(pick)) break;
    chosen.add(pick);
  }

  return Array.from(chosen)
    .sort((a, b) => a - b)
    .slice(0, count)
    .map((idx) => kept[idx]);
}

function evaluateSpec(summary, specStr) {
  const fails = [];
  const clauses = specStr.split(',').map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    let m;
    if ((m = /^duration\s*=\s*([\d.]+)\s*-\s*([\d.]+)$/.exec(clause))) {
      const lo = Number(m[1]);
      const hi = Number(m[2]);
      if (summary.durationMs < lo || summary.durationMs > hi) {
        fails.push(`duration ${summary.durationMs}ms 超出 [${lo}, ${hi}]`);
      }
    } else if ((m = /^duration\s*<=\s*([\d.]+)$/.exec(clause))) {
      const hi = Number(m[1]);
      if (summary.durationMs > hi) {
        fails.push(`duration ${summary.durationMs}ms > ${hi}`);
      }
    } else if ((m = /^duration\s*>=\s*([\d.]+)$/.exec(clause))) {
      const lo = Number(m[1]);
      if (summary.durationMs < lo) {
        fails.push(`duration ${summary.durationMs}ms < ${lo}`);
      }
    } else if ((m = /^overshoot\s*<=\s*([\d.]+)$/.exec(clause))) {
      const hi = Number(m[1]);
      if (summary.overshootPct > hi) {
        fails.push(`overshoot ${summary.overshootPct}% > ${hi}%`);
      }
    } else if ((m = /^scale\s*<=\s*([\d.]+)$/.exec(clause))) {
      const hi = Number(m[1]);
      if (summary.maxScale > hi) {
        fails.push(`scale ${summary.maxScale} > ${hi}`);
      }
    } else if ((m = /^settle\s*<=\s*([\d.]+)$/.exec(clause))) {
      const hi = Number(m[1]);
      if (summary.settleMs > hi) {
        fails.push(`settle ${summary.settleMs}ms > ${hi}ms`);
      }
    } else if ((m = /^dropped\s*<=\s*([\d.]+)$/.exec(clause))) {
      const hi = Number(m[1]);
      if (summary.droppedFrames > hi) {
        fails.push(`droppedFrames ${summary.droppedFrames} > ${hi}`);
      }
    } else {
      fails.push(`无法解析的 spec 条件: ${clause}`);
    }
  }
  return { pass: fails.length === 0, fails };
}

function computeMotionSummary(samples, droppedFrames, specStr) {
  let durationMs = 0;
  let maxScale = 1;
  let overshootPct = 0;
  let settleMs = 0;

  if (samples && samples.length > 0) {
    const scales = samples.map((s) => extractScale(s.transform));
    maxScale = Math.round(Math.max(...scales) * 1000) / 1000;

    const first = samples[0];
    const last = samples[samples.length - 1];
    let firstMoveT = null;
    let lastChangeIdx = 0;

    for (let i = 1; i < samples.length; i++) {
      if (firstMoveT === null && sampleDistance(first, samples[i]) > 0.5) {
        firstMoveT = samples[i - 1].t;
      }
      if (sampleDistance(samples[i], last) > 0.5) {
        lastChangeIdx = i;
      }
    }

    if (firstMoveT !== null) {
      const settleIdx = Math.min(samples.length - 1, lastChangeIdx + 1);
      settleMs = Math.max(0, Math.round(samples[settleIdx].t));
      durationMs = Math.max(0, Math.round(settleMs - firstMoveT));
    }

    const seriesList = [];
    if (first.rect && last.rect) {
      seriesList.push({ vals: samples.map((s) => s.rect?.x ?? 0), minDelta: 0.5 });
      seriesList.push({ vals: samples.map((s) => s.rect?.y ?? 0), minDelta: 0.5 });
      seriesList.push({ vals: samples.map((s) => s.rect?.width ?? 0), minDelta: 0.5 });
      seriesList.push({ vals: samples.map((s) => s.rect?.height ?? 0), minDelta: 0.5 });
    }
    seriesList.push({ vals: scales, minDelta: 0.01 });
    seriesList.push({ vals: samples.map((s) => Number(s.opacity ?? 1)), minDelta: 0.01 });

    let maxOver = 0;
    for (const { vals, minDelta } of seriesList) {
      const start = vals[0];
      const end = vals[vals.length - 1];
      const delta = end - start;
      if (Math.abs(delta) < minDelta) continue;
      const sign = Math.sign(delta);
      for (const v of vals) {
        const beyond = (v - end) * sign;
        if (beyond > 0) {
          const pct = (beyond / Math.abs(delta)) * 100;
          if (pct > maxOver) maxOver = pct;
        }
      }
    }
    overshootPct = Math.round(maxOver * 10) / 10;
  }

  const summary = {
    durationMs,
    maxScale,
    overshootPct,
    settleMs,
    droppedFrames: droppedFrames || 0,
  };

  if (specStr) {
    const check = evaluateSpec(summary, specStr);
    summary.pass = check.pass;
    summary.fails = check.fails;
  }

  return summary;
}

function unionSampleRects(samples, pad = 16, viewportWidth = 1280, viewportHeight = 900) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of samples) {
    if (!s.rect || s.rect.width <= 0 || s.rect.height <= 0) continue;
    minX = Math.min(minX, s.rect.x);
    minY = Math.min(minY, s.rect.y);
    maxX = Math.max(maxX, s.rect.x + s.rect.width);
    maxY = Math.max(maxY, s.rect.y + s.rect.height);
  }
  if (!Number.isFinite(minX)) return null;
  const clamped = clampRectWithPad({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, pad);
  clamped.width = Math.min(clamped.width, Math.max(1, viewportWidth - clamped.x));
  clamped.height = Math.min(clamped.height, Math.max(1, viewportHeight - clamped.y));
  return clamped.width > 0 && clamped.height > 0 ? clamped : null;
}

function parseScenarios(rawList) {
  return rawList.map((entry, idx) => {
    const eq = entry.indexOf('=');
    if (eq < 0) return { name: `scenario${idx + 1}`, act: entry.trim() };
    return {
      name: entry.slice(0, eq).trim() || `scenario${idx + 1}`,
      act: entry.slice(eq + 1).trim(),
    };
  });
}

async function cmdRec(argv) {
  const { positionals, flags } = parseArgs(argv, {
    act: { type: 'string' },
    scenario: { type: 'string', repeat: true },
    sel: { type: 'string' },
    pad: { type: 'number' },
    frames: { type: 'number' },
    ms: { type: 'number' },
    clip: { type: 'string' },
    cols: { type: 'number' },
    scale: { type: 'number' },
    ghost: { type: 'boolean' },
    spec: { type: 'string' },
    width: { type: 'number' },
    height: { type: 'number' },
    pre: { type: 'string' },
    theme: { type: 'string' },
    'theme-js': { type: 'string' },
    wait: { type: 'number' },
    reduce: { type: 'boolean' },
  });

  const scenarioList = flags.scenario && flags.scenario.length > 0
    ? parseScenarios(flags.scenario)
    : null;

  if (flags.help || positionals.length < 2 || (!flags.act && !scenarioList)) {
    throw new UsageError(flags.help ? 0 : 1, 'rec 需要参数: <url> <outPrefix> --act <act>（或 --scenario <name=act>）');
  }

  const [url, outPrefix] = positionals;
  const scenarios = scenarioList || [{ name: null, act: flags.act }];
  const sel = flags.sel || null;
  const pad = flags.pad ?? 16;
  const targetFrames = Math.max(1, Math.round(flags.frames ?? 9));
  const ms = flags.ms ?? 1000;
  const clipExpr = flags.clip || null;
  const cols = flags.cols ?? (scenarioList ? targetFrames : 3);
  const scale = flags.scale ?? 0.5;
  const doGhost = Boolean(flags.ghost);
  const specStr = flags.spec || null;
  const width = flags.width ?? 1280;
  const height = flags.height ?? 900;
  const pre = flags.pre || null;
  const theme = flags.theme || null;
  const themeJs = flags['theme-js'] || null;
  const waitMs = flags.wait ?? 1500;
  const reduce = Boolean(flags.reduce);

  const session = await launchBrowser({ width, height, reduceMotion: reduce });
  try {
    const { cdp } = session;
    const scenarioResults = [];
    const allSamples = [];
    let resolvedClip = null;

    for (const sc of scenarios) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await applyMedia(cdp, {
        reduce,
        colorScheme: theme && !themeJs ? theme : null,
      });
      await navigateAndWait(cdp, url, waitMs);
      await injectUiHelpers(cdp);

      if (theme && themeJs) {
        await applyThemeJs(cdp, theme, themeJs);
      }
      if (pre) {
        await runAction(cdp, pre);
        await sleep(300);
      }

      if (clipExpr && !resolvedClip) {
        resolvedClip = await resolveClip(cdp, clipExpr, { pad: flags.pad ?? 0, coord: 'viewport' });
      }

      await startSampler(cdp, sel, ['transform', 'opacity', 'rect'], 16);

      const frames = [];
      const offFrame = cdp.on('Page.screencastFrame', (params) => {
        const ts = params?.metadata?.timestamp ?? (Date.now() / 1000);
        frames.push({ t: ts, data: params.data });
        cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      });

      await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
      await sleep(250);

      const t0 = Date.now() / 1000;
      await cdp.evaluate('window.__uiSampler && window.__uiSampler.markStart()');
      await runAction(cdp, sc.act);
      await sleep(ms);

      await cdp.send('Page.stopScreencast');
      offFrame();

      const sampleRes = await stopSampler(cdp);
      const samples = sampleRes.samples || [];
      allSamples.push(...samples);

      let kept = frames.filter((f) => f.t >= t0 - 0.05);
      const rawFrameCount = kept.length;

      if (kept.length === 0) {
        const fallback = await cdp.send('Page.captureScreenshot', { format: 'png' });
        kept = [{ t: t0, data: fallback.data }];
      } else {
        kept = selectKeyframes(kept, samples, t0, targetFrames);
      }

      const timesMs = kept.map((f) => Math.max(0, Math.round((f.t - t0) * 1000)));
      const gridItems = kept.map((f, i) => ({
        png: f.data,
        label: `${timesMs[i]}ms`,
      }));
      const summary = computeMotionSummary(samples, sampleRes.droppedFrames, specStr);

      scenarioResults.push({
        name: sc.name,
        gridItems,
        frameCount: kept.length,
        rawFrameCount,
        timesMs,
        summary,
      });
    }

    if (!resolvedClip && sel && allSamples.length > 0) {
      resolvedClip = unionSampleRects(allSamples, pad, width, height);
    }

    const flatGridItems = [];
    const rowLabels = scenarioList ? [] : null;
    for (const sr of scenarioResults) {
      if (rowLabels) rowLabels.push(sr.name || '');
      for (const gi of sr.gridItems) {
        flatGridItems.push(gi);
      }
      // 多场景时若某场景帧数不足 cols，补齐尾帧以保持每场景占一整行
      if (rowLabels && sr.gridItems.length < cols) {
        const last = sr.gridItems[sr.gridItems.length - 1];
        for (let k = sr.gridItems.length; k < cols; k++) {
          flatGridItems.push({ png: last.png, label: '' });
        }
      }
    }

    const outFile = `${outPrefix}-sheet.png`;
    const stitched = await stitchGrid(session, flatGridItems, {
      cols,
      scale,
      clip: resolvedClip,
      viewportWidth: width,
      viewportHeight: height,
      mode: 'grid',
      rowLabels,
      maxEdge: 1568,
      outPath: outFile,
    });

    let ghostFile = null;
    if (doGhost) {
      const ghostRes = await stitchGrid(session, scenarioResults[0].gridItems, {
        scale,
        clip: resolvedClip,
        viewportWidth: width,
        viewportHeight: height,
        ghost: true,
        maxEdge: 1568,
        outPath: `${outPrefix}-ghost.png`,
      });
      ghostFile = ghostRes.file;
    }

    const first = scenarioResults[0];
    const result = {
      cmd: 'rec',
      url,
      file: stitched.file,
      width: stitched.width,
      height: stitched.height,
      frameCount: scenarioList
        ? scenarioResults.reduce((sum, r) => sum + r.frameCount, 0)
        : first.frameCount,
      rawFrameCount: scenarioList
        ? scenarioResults.reduce((sum, r) => sum + r.rawFrameCount, 0)
        : first.rawFrameCount,
      timesMs: first.timesMs,
      summary: first.summary,
    };

    if (ghostFile) result.ghost = ghostFile;
    if (scenarioList) {
      result.scenarios = scenarioResults.map((r) => ({
        name: r.name,
        frameCount: r.frameCount,
        rawFrameCount: r.rawFrameCount,
        timesMs: r.timesMs,
        summary: r.summary,
      }));
    }

    return result;
  } finally {
    await session.close();
  }
}

async function cmdCompare(argv) {
  const { positionals, flags } = parseArgs(argv, {
    labels: { type: 'string' },
    stack: { type: 'string' },
  });

  if (flags.help || positionals.length < 3) {
    throw new UsageError(flags.help ? 0 : 1, 'compare 需要参数: <before.png> <after.png> <out.png>');
  }

  const [beforePath, afterPath, outPath] = positionals;
  const beforeAbs = path.resolve(beforePath);
  const afterAbs = path.resolve(afterPath);
  if (!fs.existsSync(beforeAbs)) throw new Error(`找不到对比图: ${toPosixPath(beforeAbs)}`);
  if (!fs.existsSync(afterAbs)) throw new Error(`找不到对比图: ${toPosixPath(afterAbs)}`);

  const labelParts = (flags.labels || 'before,after').split(',').map((s) => s.trim());
  const labels = [labelParts[0] || 'before', labelParts[1] || 'after'];
  const stack = (flags.stack || 'h').trim().toLowerCase();
  if (stack !== 'h' && stack !== 'v') {
    throw new Error(`--stack 仅支持 h 或 v，收到: ${flags.stack}`);
  }

  const items = [
    { png: fs.readFileSync(beforeAbs), label: labels[0] },
    { png: fs.readFileSync(afterAbs), label: labels[1] },
  ];

  const session = await launchBrowser({ width: 1280, height: 900 });
  try {
    const stitched = await stitchGrid(session, items, {
      mode: 'compare',
      stack,
      outPath,
    });
    return {
      cmd: 'compare',
      before: toPosixPath(beforeAbs),
      after: toPosixPath(afterAbs),
      file: stitched.file,
      labels,
      stack,
      width: stitched.width,
      height: stitched.height,
    };
  } finally {
    await session.close();
  }
}

async function cmdDiff(argv) {
  const { positionals, flags } = parseArgs(argv, {
    threshold: { type: 'number' },
  });

  if (flags.help || positionals.length < 3) {
    throw new UsageError(flags.help ? 0 : 1, 'diff 需要参数: <baseDir> <curDir> <outPrefix>');
  }

  const [baseDirRaw, curDirRaw, outPrefix] = positionals;
  const baseDir = path.resolve(baseDirRaw);
  const curDir = path.resolve(curDirRaw);
  if (!fs.existsSync(baseDir)) throw new Error(`找不到基线目录: ${toPosixPath(baseDir)}`);
  if (!fs.existsSync(curDir)) throw new Error(`找不到当前目录: ${toPosixPath(curDir)}`);

  const threshold = flags.threshold ?? 0.005;

  const baseFiles = new Set(
    fs.readdirSync(baseDir).filter((f) => f.toLowerCase().endsWith('.png')),
  );
  const curFiles = fs.readdirSync(curDir)
    .filter((f) => f.toLowerCase().endsWith('.png') && baseFiles.has(f))
    .sort();

  if (curFiles.length === 0) {
    return {
      cmd: 'diff',
      baseDir: toPosixPath(baseDir),
      curDir: toPosixPath(curDir),
      threshold,
      total: 0,
      changed: [],
      sheet: null,
    };
  }

  const pairs = curFiles.map((file) => ({
    file,
    basePng: fs.readFileSync(path.join(baseDir, file)),
    curPng: fs.readFileSync(path.join(curDir, file)),
  }));

  const session = await launchBrowser({ width: 1280, height: 900 });
  try {
    const results = await diffImages(session, pairs, { threshold });
    const changed = results.filter((r) => r.ratio > threshold);

    let sheetFile = null;
    if (changed.length > 0) {
      const sheetItems = [];
      for (const c of changed) {
        const pair = pairs.find((p) => p.file === c.file);
        const pct = (c.ratio * 100).toFixed(2) + '%';
        sheetItems.push({ png: pair.basePng, label: `${c.file} (base)` });
        sheetItems.push({ png: pair.curPng, label: `${c.file} (cur)` });
        sheetItems.push({ png: c.diffPng, label: `diff ${pct}` });
      }
      const stitched = await stitchGrid(session, sheetItems, {
        mode: 'sheet',
        cols: 3,
        maxEdge: 1568,
        outPath: `${outPrefix}-sheet.png`,
      });
      sheetFile = stitched.file;
    }

    return {
      cmd: 'diff',
      baseDir: toPosixPath(baseDir),
      curDir: toPosixPath(curDir),
      threshold,
      total: pairs.length,
      changed: changed.map((c) => ({ file: c.file, ratio: c.ratio })),
      sheet: sheetFile,
    };
  } finally {
    await session.close();
  }
}

async function cmdProbe(argv) {
  const { positionals, flags } = parseArgs(argv, {
    act: { type: 'string' },
    sel: { type: 'string' },
    props: { type: 'string' },
    ms: { type: 'number' },
    every: { type: 'number' },
    pre: { type: 'string' },
    width: { type: 'number' },
    height: { type: 'number' },
    theme: { type: 'string' },
    'theme-js': { type: 'string' },
    wait: { type: 'number' },
    reduce: { type: 'boolean' },
  });

  if (flags.help || positionals.length < 1 || !flags.act || !flags.sel) {
    throw new UsageError(flags.help ? 0 : 1, 'probe 需要参数: <url> --act <act> --sel <css>');
  }

  const [url] = positionals;
  const act = flags.act;
  const sel = flags.sel;
  const props = (flags.props || 'transform,opacity,rect')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (props.length === 0) throw new Error('--props 至少需要一个属性');

  const ms = flags.ms ?? 800;
  const every = flags.every ?? 16;
  const pre = flags.pre || null;
  const width = flags.width ?? 1280;
  const height = flags.height ?? 900;
  const theme = flags.theme || null;
  const themeJs = flags['theme-js'] || null;
  const waitMs = flags.wait ?? 1500;
  const reduce = Boolean(flags.reduce);

  const session = await launchBrowser({ width, height, reduceMotion: reduce });
  try {
    const { cdp } = session;
    await applyMedia(cdp, {
      reduce,
      colorScheme: theme && !themeJs ? theme : null,
    });
    await navigateAndWait(cdp, url, waitMs);
    await injectUiHelpers(cdp);

    if (theme && themeJs) {
      await applyThemeJs(cdp, theme, themeJs);
    }
    if (pre) {
      await runAction(cdp, pre);
      await sleep(300);
    }

    await startSampler(cdp, sel, props, every);
    await cdp.evaluate('window.__uiSampler && window.__uiSampler.markStart()');
    await runAction(cdp, act);
    await sleep(ms);
    const { samples } = await stopSampler(cdp);

    if (!samples || samples.length === 0) {
      throw new Error(`未找到匹配元素: ${sel}`);
    }

    return { sel, props, samples };
  } finally {
    await session.close();
  }
}

class UsageError extends Error {
  constructor(exitCode, message) {
    super(message);
    this.exitCode = exitCode;
  }
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  let result;
  switch (sub) {
    case 'shot':
      result = await cmdShot(rest);
      break;
    case 'check':
      result = await cmdCheck(rest);
      break;
    case 'rec':
      result = await cmdRec(rest);
      break;
    case 'compare':
      result = await cmdCompare(rest);
      break;
    case 'diff':
      result = await cmdDiff(rest);
      break;
    case 'probe':
      result = await cmdProbe(rest);
      break;
    case 'spec':
      result = await cmdSpec(rest);
      if (result === null) {
        process.stdout.write(`${SPEC_HELP}\n`);
        process.exit(0);
      }
      break;
    default:
      throw new UsageError(1, `未知子命令: ${sub}`);
  }

  process.stdout.write(JSON.stringify(result) + '\n');
}

main().catch((err) => {
  if (err instanceof UsageError) {
    if (err.exitCode === 0) {
      process.stdout.write(HELP_TEXT);
      process.exit(0);
    }
    if (err.message) process.stderr.write(`错误: ${err.message}\n\n`);
    process.stderr.write(HELP_TEXT);
    process.exit(err.exitCode);
  }
  process.stderr.write(`错误: ${err?.message || String(err)}\n`);
  process.exit(1);
});
