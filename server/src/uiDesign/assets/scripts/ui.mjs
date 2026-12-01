#!/usr/bin/env node
// 通用 UI 设计与验收工具（零依赖，需要 Node >= 22）
import fs from 'node:fs';
import path from 'node:path';
import {
  launchBrowser,
  navigateAndWait,
  sleep,
  stitchGrid,
  toPosixPath,
} from './lib.mjs';

const HELP_TEXT = `用法: node ui.mjs <子命令> [参数...]

子命令:
  shot <url> <outPrefix> [选项]
    多宽度、多主题截图，并可选执行溢出与重叠检测。
    输出: <outPrefix>-<theme>-<width>.png（未传 --themes 时为 <outPrefix>-<width>.png）
    选项:
      --widths <列表>     逗号分隔宽度列表，默认 1280,760
      --height <px>       视口高度，默认 900
      --themes <列表>     逗号分隔主题列表，例如 dark,light（不传则不切主题）
      --theme-js <js>     切主题脚本，脚本中的 THEME 会被替换为当前主题字符串
      --pre <js>          截图前执行的脚本（支持 Promise 或 ! 开头的原始 CDP JSON）
      --clip <js>         裁剪区域表达式，可返回 {x,y,width,height}、DOM 元素、选择器或 null
      --overflow          检测文本裁切、超出视口右边界、同父兄弟矩形重叠（最多 50 项）
      --full              截取完整页面高度
      --wait <ms>         页面加载后额外等待毫秒数，默认 1500
      --reduce            启用 prefers-reduced-motion: reduce（默认 no-preference）

  rec <url> <outPrefix> --act <js> [选项]
    录制交互过程并拼接成带时间戳标签的网格图。
    输出: <outPrefix>-sheet.png
    选项:
      --act <js>          触发交互的脚本（或 ! 开头的原始 CDP 命令数组 JSON）
      --ms <ms>           录制时长（毫秒），默认 1000
      --clip <js>         裁剪区域表达式（同 shot）
      --cols <n>          拼图列数，默认 4
      --scale <n>         每格缩放比例，默认 0.5
      --width <px>        视口宽度，默认 1280
      --height <px>       视口高度，默认 900
      --pre <js>          录制前准备脚本
      --theme <name>      指定主题名
      --theme-js <js>     切主题脚本（同 shot）
      --wait <ms>         页面加载后额外等待毫秒数，默认 1500
      --reduce            启用 prefers-reduced-motion: reduce

  compare <before.png> <after.png> <out.png> [选项]
    将两张 PNG 按原尺寸左右并排拼图（按较大高度对齐，顶部带标签）。
    选项:
      --labels <a,b>      两张图的标签，默认 before,after

  probe <url> --act <js> --sel <css> [选项]
    执行交互后按帧采样目标元素的样式与矩形变化。
    选项:
      --act <js>          触发交互的脚本（或 ! 开头的原始 CDP 命令数组 JSON）
      --sel <css>         目标元素 CSS 选择器
      --props <列表>      逗号分隔属性列表，默认 transform,opacity,rect
      --ms <ms>           采样总时长（毫秒），默认 800
      --every <ms>        采样间隔（毫秒），默认 16
      --pre <js>          采样前准备脚本
      --width <px>        视口宽度，默认 1280
      --height <px>       视口高度，默认 900
      --theme <name>      指定主题名
      --theme-js <js>     切主题脚本（同 shot）
      --wait <ms>         页面加载后额外等待毫秒数，默认 1500
      --reduce            启用 prefers-reduced-motion: reduce

页面辅助函数（--pre / --act 中可直接使用 window.__ui）:
  __ui.$(sel)             返回匹配元素（若传入元素则原样返回）
  __ui.sleep(ms)          等待指定毫秒
  __ui.hover(selOrEl)     滚动居中并派发 pointerover/pointerenter/mouseover/mouseenter/mousemove
  __ui.click(selOrEl)     滚动居中并派发 pointerdown/mousedown/pointerup/mouseup/click

原始 CDP 输入:
  --pre / --act 若以 ! 开头，其后为 JSON 数组 [{method, params, wait?}]，将逐条通过 CDP 发送。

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
      if (inlineVal !== undefined) {
        flags[name] = inlineVal !== 'false' && inlineVal !== '0';
      } else {
        flags[name] = true;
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

    if (def.type === 'number') {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        throw new Error(`参数 --${name} 需要数字，收到: ${val}`);
      }
      flags[name] = num;
    } else {
      flags[name] = val;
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

async function runAction(cdp, spec) {
  if (!spec) return undefined;
  if (spec.startsWith('!')) {
    let cmds;
    try {
      cmds = JSON.parse(spec.slice(1));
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
  return cdp.evaluate(spec);
}

async function resolveClip(cdp, clipExpr) {
  if (!clipExpr) return null;
  const wrapped = `(async () => {
    const val = await (${clipExpr});
    if (val == null) return null;
    if (typeof val === 'string') {
      const el = document.querySelector(val);
      if (!el) throw new Error('clip 选择器未找到元素: ' + val);
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    if (val instanceof Element) {
      const r = val.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    if (typeof val === 'object' && 'width' in val && 'height' in val) {
      return { x: Number(val.x || 0), y: Number(val.y || 0), width: Number(val.width), height: Number(val.height) };
    }
    throw new Error('clip 表达式必须返回 {x,y,width,height}、DOM 元素、选择器或 null');
  })()`;
  const rect = await cdp.evaluate(wrapped);
  if (!rect) return null;
  if (rect.width <= 0 || rect.height <= 0) {
    throw new Error(`clip 区域尺寸无效: ${JSON.stringify(rect)}`);
  }
  return rect;
}

const OVERFLOW_CHECK_SCRIPT = `(() => {
  const MAX = 50;
  const vw = window.innerWidth;
  const issues = [];
  const seen = new Set();

  const round1 = (n) => Math.round(n * 10) / 10;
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
  const pushIssue = (kind, el, r, extraKey = '') => {
    if (issues.length >= MAX) return;
    const sel = shortSel(el);
    const key = kind + '|' + sel + '|' + Math.round(r.x) + ',' + Math.round(r.y) + '|' + extraKey;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({
      kind,
      selector: sel,
      rect: rectObj(r),
      text: shortText(el),
    });
  };

  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (issues.length >= MAX) break;
    if (isSvgChild(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;

    // 1. 文本/内容被裁切（scrollWidth > clientWidth 或 scrollHeight > clientHeight 且非 auto/scroll）
    if (cs.display !== 'inline' && el.clientWidth > 0 && el.clientHeight > 0) {
      const clipX = el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'auto' && cs.overflowX !== 'scroll';
      const clipY = el.scrollHeight > el.clientHeight + 1 && cs.overflowY !== 'auto' && cs.overflowY !== 'scroll';
      if (clipX || clipY) {
        pushIssue('clipped', el, r, (clipX ? 'x' : '') + (clipY ? 'y' : ''));
      }
    }

    // 2. 超出视口右边界
    if (r.right > vw + 1 && !isClippedByAncestor(el, r)) {
      pushIssue('viewport-right', el, r);
    }
  }

  // 3. 同一父元素下兄弟元素矩形重叠（忽略 position absolute/fixed 及 0 尺寸）
  const parents = [document.body, ...all];
  for (const parent of parents) {
    if (issues.length >= MAX) break;
    if (!parent || isSvgChild(parent)) continue;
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
    }
  }

  return issues;
})()`;

async function cmdShot(argv) {
  const { positionals, flags } = parseArgs(argv, {
    widths: { type: 'string' },
    height: { type: 'number' },
    themes: { type: 'string' },
    'theme-js': { type: 'string' },
    pre: { type: 'string' },
    clip: { type: 'string' },
    overflow: { type: 'boolean' },
    full: { type: 'boolean' },
    wait: { type: 'number' },
    reduce: { type: 'boolean' },
  });

  if (flags.help || positionals.length < 2) {
    throw new UsageError(flags.help ? 0 : 1, 'shot 需要参数: <url> <outPrefix>');
  }

  const [url, outPrefix] = positionals;
  const widths = (flags.widths || '1280,760')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (widths.length === 0) throw new Error('--widths 至少需要一个正整数宽度');

  const height = flags.height ?? 900;
  const themes = flags.themes
    ? flags.themes.split(',').map((s) => s.trim()).filter(Boolean)
    : [null];
  const themeJs = flags['theme-js'] || null;
  const pre = flags.pre || null;
  const clipExpr = flags.clip || null;
  const doOverflow = Boolean(flags.overflow);
  const full = Boolean(flags.full);
  const waitMs = flags.wait ?? 1500;
  const reduce = Boolean(flags.reduce);

  const session = await launchBrowser({ width: widths[0], height, reduceMotion: reduce });
  try {
    const { cdp } = session;
    const items = [];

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

        const clip = await resolveClip(cdp, clipExpr);
        let shotParams = { format: 'png' };
        let shotHeight = height;

        if (clip) {
          shotParams = {
            format: 'png',
            captureBeyondViewport: true,
            clip: {
              x: Math.max(0, clip.x),
              y: Math.max(0, clip.y),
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
        const fileName = theme ? `${outPrefix}-${theme}-${width}.png` : `${outPrefix}-${width}.png`;
        const resolved = path.resolve(fileName);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, Buffer.from(shot.data, 'base64'));

        const entry = {
          theme: theme ?? null,
          width,
          height: shotHeight,
          file: toPosixPath(resolved),
        };
        if (doOverflow) {
          entry.overflow = await cdp.evaluate(OVERFLOW_CHECK_SCRIPT);
        }
        items.push(entry);
      }
    }

    return { cmd: 'shot', url, items };
  } finally {
    await session.close();
  }
}

async function cmdRec(argv) {
  const { positionals, flags } = parseArgs(argv, {
    act: { type: 'string' },
    ms: { type: 'number' },
    clip: { type: 'string' },
    cols: { type: 'number' },
    scale: { type: 'number' },
    width: { type: 'number' },
    height: { type: 'number' },
    pre: { type: 'string' },
    theme: { type: 'string' },
    'theme-js': { type: 'string' },
    wait: { type: 'number' },
    reduce: { type: 'boolean' },
  });

  if (flags.help || positionals.length < 2 || !flags.act) {
    throw new UsageError(flags.help ? 0 : 1, 'rec 需要参数: <url> <outPrefix> --act <js>');
  }

  const [url, outPrefix] = positionals;
  const act = flags.act;
  const ms = flags.ms ?? 1000;
  const clipExpr = flags.clip || null;
  const cols = flags.cols ?? 4;
  const scale = flags.scale ?? 0.5;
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

    const clip = await resolveClip(cdp, clipExpr);
    const frames = [];
    const offFrame = cdp.on('Page.screencastFrame', (params) => {
      const ts = params?.metadata?.timestamp ?? (Date.now() / 1000);
      frames.push({ t: ts, data: params.data });
      cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    });

    await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    await sleep(300);

    const t0 = Date.now() / 1000;
    await runAction(cdp, act);
    await sleep(ms);

    await cdp.send('Page.stopScreencast');
    offFrame();

    let kept = frames.filter((f) => f.t >= t0 - 0.05);
    const rawFrameCount = kept.length;

    if (kept.length === 0) {
      // 页面完全静止未产生新帧时兜底截一帧，确保仍能输出拼图
      const fallback = await cdp.send('Page.captureScreenshot', { format: 'png' });
      kept = [{ t: t0, data: fallback.data }];
    } else if (kept.length > 48) {
      const sampled = [];
      for (let i = 0; i < 48; i++) {
        const idx = Math.round((i * (kept.length - 1)) / 47);
        sampled.push(kept[idx]);
      }
      kept = sampled;
    }

    const timesMs = kept.map((f) => Math.round((f.t - t0) * 1000));
    const gridItems = kept.map((f, i) => ({
      png: f.data,
      label: `${timesMs[i]}ms`,
    }));

    const outFile = `${outPrefix}-sheet.png`;
    const stitched = await stitchGrid(session, gridItems, {
      cols,
      scale,
      clip,
      viewportWidth: width,
      viewportHeight: height,
      mode: 'grid',
      outPath: outFile,
    });

    return {
      cmd: 'rec',
      url,
      file: stitched.file,
      width: stitched.width,
      height: stitched.height,
      frameCount: kept.length,
      rawFrameCount,
      timesMs,
    };
  } finally {
    await session.close();
  }
}

async function cmdCompare(argv) {
  const { positionals, flags } = parseArgs(argv, {
    labels: { type: 'string' },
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

  const items = [
    { png: fs.readFileSync(beforeAbs), label: labels[0] },
    { png: fs.readFileSync(afterAbs), label: labels[1] },
  ];

  const session = await launchBrowser({ width: 1280, height: 900 });
  try {
    const stitched = await stitchGrid(session, items, {
      mode: 'compare',
      outPath,
    });
    return {
      cmd: 'compare',
      before: toPosixPath(beforeAbs),
      after: toPosixPath(afterAbs),
      file: stitched.file,
      labels,
      width: stitched.width,
      height: stitched.height,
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
    throw new UsageError(flags.help ? 0 : 1, 'probe 需要参数: <url> --act <js> --sel <css>');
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

    const startSamplerExpr = `(sel, props, durationMs, everyMs) => new Promise((resolve, reject) => {
      const round1 = (n) => Math.round(n * 10) / 10;
      const toKebab = (p) => p.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
      const samples = [];
      const t0 = performance.now();
      let lastT = -Infinity;

      const sampleOnce = (now) => {
        const el = document.querySelector(sel);
        if (!el) return;
        const cs = getComputedStyle(el);
        const rec = { t: Math.round(now - t0) };
        for (const p of props) {
          if (p === 'rect') {
            const r = el.getBoundingClientRect();
            rec.rect = { x: round1(r.x), y: round1(r.y), width: round1(r.width), height: round1(r.height) };
          } else {
            const v = cs.getPropertyValue(toKebab(p));
            rec[p] = v !== '' ? v : cs[p];
          }
        }
        samples.push(rec);
        lastT = now;
      };

      sampleOnce(t0);

      const step = (now) => {
        const elapsed = now - t0;
        if (now - lastT >= everyMs - 0.5 || samples.length === 0) {
          sampleOnce(now);
        }
        if (elapsed >= durationMs) {
          if (samples.length === 0) {
            reject(new Error('未找到匹配元素: ' + sel));
            return;
          }
          resolve(samples);
          return;
        }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    })`;

    let samples;
    if (act.startsWith('!')) {
      // 原始 CDP 输入：先在页面挂起采样，再发 CDP 事件，最后取回结果
      await cdp.evaluate(`(() => {
        const run = ${startSamplerExpr};
        window.__uiProbePromise = run(${JSON.stringify(sel)}, ${JSON.stringify(props)}, ${ms}, ${every});
      })()`);
      await runAction(cdp, act);
      samples = await cdp.evaluate('window.__uiProbePromise');
    } else {
      samples = await cdp.evaluate(`(async () => {
        const run = ${startSamplerExpr};
        await (${act});
        return await run(${JSON.stringify(sel)}, ${JSON.stringify(props)}, ${ms}, ${every});
      })()`);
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
    case 'rec':
      result = await cmdRec(rest);
      break;
    case 'compare':
      result = await cmdCompare(rest);
      break;
    case 'probe':
      result = await cmdProbe(rest);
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
