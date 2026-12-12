// 设计规范工具（由 ui.mjs 的 spec 子命令调用，零依赖，Node >= 22）
// 规范：<root>/design/ui-spec.json；设计：<root>/design/designs/<id>.json；当前设计：design/active.json
// 子命令：init / extract / validate / gen / lint / baseline / codegen，结果以 JSON 返回，由 ui.mjs 打到 stdout。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.resolve(HERE, '..', 'spec');
const GEN_START = '/* @spec-gen:start */';
const GEN_END = '/* @spec-gen:end */';
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'coverage', 'target', '.turbo', '.cache']);
const DEFAULT_THEMES = { dark: ':root,\n:root[data-theme="dark"]', light: ':root[data-theme="light"]' };
const MODES = ['dark', 'light'];

export const SPEC_HELP = `spec <子命令> [选项]   设计规范：项目 design/ui-spec.json + design/designs/*.json
  init [--preset cosyee|starter] [--dir design] [--force] [--tokens <path>]   写入预设规范与设计（默认 cosyee），然后执行 gen
  extract [--src <dir>] [--write] [--force]          扫描现有 CSS/TSX，聚类出字号/圆角/控件高度阶梯、颜色候选、自造组件；--write 才落盘
  validate [--design <id>]                           校验规范与设计的完整性、对比度（失败退出码 1）
  gen [--design <id>] [--force]                      生成 tokens.css（只替换生成标记之间）、design/ui-spec.md、design/gallery.html
  lint [--baseline] [--files <f...>] [--max <n>]     扫描违规；--baseline 时任一「文件 × 规则」超出基线即退出码 1
  baseline [--force]                                 把当前违规写成基线（有任一项增加则拒绝）
  codegen <board.json> [--out <file.tsx>] [--name <组件名>] [--check]  校验画板布局 JSON 并生成 TSX 代码（--check 仅校验）
  通用：--root <dir> 指定项目根（默认从当前目录向上找 design/ui-spec.json）`;

// ---------- 参数 ----------

function parseFlags(argv, spec) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '-h' || t === '--help') { flags.help = true; continue; }
    if (!t.startsWith('--')) { pos.push(t); continue; }
    const eq = t.indexOf('=');
    const name = eq >= 0 ? t.slice(2, eq) : t.slice(2);
    const type = spec[name];
    if (!type) throw new Error(`未知参数: --${name}`);
    if (type === 'bool') { flags[name] = eq >= 0 ? !/^(false|0)$/.test(t.slice(eq + 1)) : true; continue; }
    if (type === 'list') {
      const vals = [];
      if (eq >= 0) vals.push(...t.slice(eq + 1).split(','));
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) vals.push(argv[++i]);
      flags[name] = [...(flags[name] || []), ...vals.filter(Boolean)];
      continue;
    }
    let v = eq >= 0 ? t.slice(eq + 1) : argv[++i];
    if (v === undefined) throw new Error(`参数 --${name} 缺少取值`);
    flags[name] = v;
  }
  return { flags, pos };
}

// ---------- 文件与项目 ----------

const posix = (p) => p.replace(/\\/g, '/');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const readJsonIf = (p) => (fs.existsSync(p) ? readJson(p) : null);

function writeIfChanged(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return true;
}

export function findSpecDir(start = process.cwd(), dirName = 'design') {
  let cur = path.resolve(start);
  for (;;) {
    const f = path.join(cur, dirName, 'ui-spec.json');
    if (fs.existsSync(f)) return { root: cur, designDir: path.join(cur, dirName), specPath: f };
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

function normalizeSpec(raw) {
  const spec = structuredClone(raw);
  const color = spec.roles?.color;
  spec.roles = { ...(spec.roles || {}), color: Array.isArray(color) ? Object.fromEntries(color.map((r) => [r, ''])) : color || {} };
  const scales = {};
  for (const [k, v] of Object.entries(spec.scales || {})) {
    scales[k] = Array.isArray(v) ? { var: k, steps: v.map(String) } : { var: k, ...v, steps: (v.steps || []).map(String) };
  }
  spec.scales = scales;
  spec.components ||= {};
  spec.patterns ||= {};
  spec.rules ||= [];
  spec.contrast ||= [];
  spec.themes = { ...DEFAULT_THEMES, ...(spec.themes || {}) };
  spec.scan ||= ['src/**/*.css', 'src/**/*.{tsx,jsx,vue,svelte,html}'];
  spec.ignore ||= [];
  return spec;
}

function loadProject(flags, { required = true } = {}) {
  const found = flags.root
    ? (() => {
        const root = path.resolve(flags.root);
        const designDir = path.join(root, flags.dir || 'design');
        const specPath = path.join(designDir, 'ui-spec.json');
        return fs.existsSync(specPath) ? { root, designDir, specPath } : null;
      })()
    : findSpecDir(process.cwd(), flags.dir || 'design');
  if (!found) {
    if (!required) return null;
    throw new Error('没找到 design/ui-spec.json：新项目先 `spec init`，已有项目先 `spec extract`');
  }
  const spec = normalizeSpec(readJson(found.specPath));
  return { ...found, spec };
}

function loadDesigns(proj) {
  const dir = path.join(proj.designDir, 'designs');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const file = path.join(dir, f);
      try {
        return { file, data: readJson(file), id: f.replace(/\.json$/, '') };
      } catch (e) {
        return { file, data: null, id: f.replace(/\.json$/, ''), parseError: e.message };
      }
    });
}

function activeId(proj) {
  const a = readJsonIf(path.join(proj.designDir, 'active.json'));
  return a?.id || null;
}

function pickDesign(proj, wanted) {
  const designs = loadDesigns(proj);
  const id = wanted || activeId(proj) || designs[0]?.id;
  const d = designs.find((x) => x.id === id || x.data?.id === id);
  if (!d) throw new Error(`找不到设计: ${id || '(无)'}，design/designs/ 下有: ${designs.map((x) => x.id).join(', ') || '(空)'}`);
  if (!d.data) throw new Error(`设计文件解析失败 ${d.file}: ${d.parseError}`);
  return d;
}

// ---------- glob ----------

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += '(?:' + glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')';
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

function globBase(glob) {
  const parts = glob.split('/');
  const out = [];
  for (const p of parts) {
    if (/[*?{]/.test(p)) break;
    out.push(p);
  }
  return out.join('/');
}

function scanFiles(root, globs, ignore = []) {
  const res = globs.map(globToRegExp);
  const ign = ignore.map(globToRegExp);
  const bases = [...new Set(globs.map(globBase))];
  const seen = new Set();
  const out = [];
  const walk = (dirRel) => {
    const abs = path.join(root, dirRel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(rel);
      } else if (e.isFile() && !seen.has(rel) && res.some((r) => r.test(rel)) && !ign.some((r) => r.test(rel))) {
        seen.add(rel);
        out.push(rel);
      }
    }
  };
  for (const b of bases) {
    const abs = path.join(root, b);
    if (!fs.existsSync(abs)) continue;
    if (fs.statSync(abs).isFile()) {
      if (!seen.has(b)) { seen.add(b); out.push(b); }
    } else walk(b);
  }
  return out.sort();
}

// ---------- 颜色 ----------

const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|hwb|lab|lch)\([^()]*\)/g;

export function parseColor(input) {
  const s = String(input).trim().toLowerCase();
  let m = s.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  m = s.match(/^rgba?\(([^)]*)\)$/);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const ch = (v) => (v.endsWith('%') ? (parseFloat(v) * 255) / 100 : parseFloat(v));
    const a = parts[3] === undefined ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    const c = { r: ch(parts[0]), g: ch(parts[1]), b: ch(parts[2]), a };
    return [c.r, c.g, c.b, c.a].every(Number.isFinite) ? c : null;
  }
  m = s.match(/^hsla?\(([^)]*)\)$/);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    const h = parseFloat(parts[0]) / 360;
    const sat = parseFloat(parts[1]) / 100;
    const l = parseFloat(parts[2]) / 100;
    const a = parts[3] === undefined ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    const f = (n) => {
      const k = (n + h * 12) % 12;
      return 255 * (l - sat * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
    };
    return { r: f(0), g: f(8), b: f(4), a };
  }
  return null;
}

const hex2 = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
const toHex = (c) => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${c.a < 1 ? hex2(c.a * 255) : ''}`;

function lum({ r, g, b }) {
  const f = (v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(fg, bg) {
  const a = parseColor(fg);
  const b = parseColor(bg);
  if (!a || !b) return null;
  const mix = a.a < 1 ? { r: a.r * a.a + b.r * (1 - a.a), g: a.g * a.a + b.g * (1 - a.a), b: a.b * a.a + b.b * (1 - a.a) } : a;
  const l1 = lum(mix);
  const l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function oklab({ r, g, b }) {
  const f = (v) => {
    v /= 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [R, G, B] = [f(r), f(g), f(b)];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
const labDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// ---------- CSS 解析 ----------

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

/** 逐条声明：{prop, value, line, selector, media} */
export function parseCss(text, lineOffset = 0) {
  const src = stripComments(text);
  const out = [];
  const stack = [];
  let buf = '';
  let bufLine = 1;
  let line = 1;
  let quote = null;
  let paren = 0;
  const flush = () => {
    const t = buf.trim();
    buf = '';
    if (!t || t.startsWith('@')) return;
    const idx = t.indexOf(':');
    if (idx <= 0) return;
    const prop = t.slice(0, idx).trim().toLowerCase();
    if (!/^(--)?[a-z-]+$/.test(prop)) return;
    const selector = [...stack].reverse().find((s) => !s.startsWith('@')) || '';
    const media = stack.filter((s) => s.startsWith('@')).join(' ');
    out.push({ prop, value: t.slice(idx + 1).replace(/!important\s*$/i, '').trim(), line: bufLine + lineOffset, selector, media });
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      buf += ch;
      if (ch === '\n') line++;
      if (ch === quote && src[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    if (paren === 0 && ch === '{') {
      stack.push(buf.trim().replace(/\s+/g, ' '));
      buf = '';
    } else if (paren === 0 && ch === '}') {
      flush();
      stack.pop();
    } else if (paren === 0 && ch === ';') {
      flush();
    } else {
      if (!buf.trim() && !/\s/.test(ch)) bufLine = line;
      buf += ch;
    }
    if (ch === '\n') line++;
  }
  return out;
}

function cssBlocksOf(file, text) {
  if (/\.(css|scss|less)$/i.test(file)) return [{ css: text, offset: 0 }];
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = re.exec(text))) {
    const offset = text.slice(0, m.index + m[0].indexOf('>') + 1).split('\n').length - 1;
    out.push({ css: m[1], offset });
  }
  return out;
}

const lineAt = (text, idx) => text.slice(0, idx).split('\n').length;

function toPx(token) {
  const m = String(token).trim().match(/^(-?\d*\.?\d+)(px|rem)$/i);
  if (!m) return null;
  return m[2].toLowerCase() === 'rem' ? parseFloat(m[1]) * 16 : parseFloat(m[1]);
}
const fmtPx = (n) => `${Math.round(n * 100) / 100}px`;

// ---------- 规则辅助 ----------

const CTL_WORDS = new Set(['btn', 'button', 'input', 'chip', 'select', 'field', 'seg', 'segment', 'toggle', 'tab', 'switch']);
const CTL_TAGS = new Set(['button', 'input', 'select', 'textarea']);
const COMP_WORDS = new Set(['btn', 'button', 'chip', 'pill', 'badge', 'card', 'tag']);

function blockOf(cls) {
  return cls.split('__')[0].replace(/--.*$/, '');
}
function lastSeg(cls) {
  const segs = blockOf(cls).split(/[-_]/).filter(Boolean);
  return segs[segs.length - 1] || '';
}
function classesIn(selector) {
  return [...selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]);
}
function lastCompound(selector) {
  const sel = selector.split(',').map((s) => s.trim());
  return sel.map((s) => {
    const parts = s.replace(/::?[\w-]+(\([^)]*\))?/g, '').split(/[\s>+~]+/).filter(Boolean);
    return parts[parts.length - 1] || '';
  });
}
function isControlSelector(selector, kitPrefix) {
  return lastCompound(selector).some((c) => {
    const tag = c.match(/^[a-z]+/)?.[0];
    if (tag && CTL_TAGS.has(tag)) return true;
    return classesIn(c).some((k) => !k.startsWith(kitPrefix) && CTL_WORDS.has(lastSeg(k)));
  });
}

function scaleValues(design, scale) {
  const vals = design?.scales?.[scale] || {};
  const out = [];
  for (const [step, v] of Object.entries(vals)) {
    const px = toPx(v);
    if (px !== null) out.push({ step, px });
  }
  return out;
}

function nearestStep(list, px, varPrefix) {
  if (!list.length) return '';
  const best = list.reduce((a, b) => (Math.abs(b.px - px) < Math.abs(a.px - px) ? b : a));
  return `var(--${varPrefix}-${best.step})（${fmtPx(best.px)}）`;
}

function nearestRole(design, colorStr) {
  const c = parseColor(colorStr);
  if (!c || !design?.palette) return '';
  const lab = oklab(c);
  let best = null;
  for (const mode of MODES) {
    for (const [role, v] of Object.entries(design.palette[mode] || {})) {
      const pc = parseColor(v);
      if (!pc) continue;
      const d = labDist(lab, oklab(pc));
      if (!best || d < best.d) best = { role, d };
    }
  }
  return best ? `var(--${best.role})` : '';
}

// ---------- lint ----------

const SIZE_PROPS = new Set(['fontSize', 'borderRadius', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'padding', 'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'paddingInline', 'paddingBlock', 'margin', 'marginLeft', 'marginRight', 'marginTop', 'marginBottom', 'marginInline', 'marginBlock', 'gap', 'rowGap', 'columnGap', 'lineHeight', 'letterSpacing']);

function balancedEnd(text, start) {
  let depth = 0;
  let q = null;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === q && text[i - 1] !== '\\') q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') q = c;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

function lintCss(ctx, file, css, offset, push) {
  const { design, kitPrefix } = ctx;
  const fs_ = scaleValues(design, 'fs');
  const rad = scaleValues(design, 'radius');
  const ctl = scaleValues(design, 'ctl');
  const varOf = (k) => ctx.spec.scales[k]?.var || k;
  const reported = new Set();
  for (const d of parseCss(css, offset)) {
    const value = d.value.replace(/url\([^)]*\)/gi, 'url()');
    const colors = value.match(COLOR_RE);
    if (colors) {
      push(file, d.line, 'no-raw-color', `${d.prop}: 写死颜色 ${colors[0]}`, `改用角色变量${nearestRole(design, colors[0]) ? '，最接近 ' + nearestRole(design, colors[0]) : ''}`);
    }
    if (d.prop.startsWith('--')) continue;
    if (d.prop === 'font-size' || d.prop === 'font') {
      const tok = d.prop === 'font' ? value.match(/(-?\d*\.?\d+(?:px|rem))(?=\s*(?:\/|\s))/i)?.[1] : value;
      const px = tok ? toPx(tok) : null;
      if (px !== null && fs_.length && !fs_.some((s) => Math.abs(s.px - px) < 0.01)) {
        push(file, d.line, 'fs-on-scale', `字号 ${fmtPx(px)} 不在阶梯内`, `改用 ${nearestStep(fs_, px, varOf('fs'))}`);
      }
    }
    if (/^border(-(top|bottom|start|end)-(left|right|start|end))?-radius$/.test(d.prop)) {
      for (const t of value.split(/[\s/]+/)) {
        const px = toPx(t);
        if (px === null || px === 0 || px >= 99) continue;
        if (rad.length && !rad.some((s) => Math.abs(s.px - px) < 0.01)) {
          push(file, d.line, 'radius-on-scale', `圆角 ${fmtPx(px)} 不在阶梯内`, `改用 ${nearestStep(rad, px, varOf('radius'))}`);
          break;
        }
      }
    }
    if ((d.prop === 'height' || d.prop === 'min-height' || d.prop === 'block-size') && isControlSelector(d.selector, kitPrefix)) {
      const px = toPx(value);
      if (px !== null && px >= 16 && ctl.length && !ctl.some((s) => Math.abs(s.px - px) < 0.01)) {
        push(file, d.line, 'ctl-on-scale', `控件高度 ${fmtPx(px)} 不在阶梯内（${d.selector}）`, `改用 ${nearestStep(ctl, px, varOf('ctl'))}`);
      }
    }
    if (d.prop === 'width' || d.prop === 'min-width' || d.prop === 'flex-basis') {
      const px = toPx(value);
      if (px !== null && px >= 200) {
        push(file, d.line, 'no-fixed-width', `${d.prop}: ${value} 写死宽度`, '改用容器自适应（flex / grid minmax / max-width / 百分比）');
      }
    }
    for (const cls of classesIn(d.selector)) {
      if (cls.startsWith(kitPrefix) || reported.has(cls)) continue;
      if (COMP_WORDS.has(lastSeg(cls))) {
        reported.add(cls);
        push(file, d.line, 'no-custom-component', `自造组件类 .${cls}`, '改用组件库里的组件；规范里没有就先补规范');
      }
    }
  }
}

function lintMarkup(ctx, file, text, push) {
  const { design } = ctx;
  let idx = 0;
  for (;;) {
    const at = text.indexOf('style={{', idx);
    if (at < 0) break;
    const end = balancedEnd(text, at + 7);
    const body = text.slice(at + 8, end);
    const propRe = /([A-Za-z]+)\s*:\s*('([^'\n]*)'|"([^"\n]*)"|(-?\d+(?:\.\d+)?)\b)/g;
    let m;
    while ((m = propRe.exec(body))) {
      const prop = m[1];
      const str = m[3] ?? m[4];
      const num = m[5];
      const line = lineAt(text, at + 8 + m.index);
      if (str !== undefined && (str.match(COLOR_RE) || []).length) {
        push(file, line, 'no-inline-style-literal', `行内样式 ${prop} 写死颜色 ${str}`, `改用 class 或 var(--角色)${nearestRole(design, str.match(COLOR_RE)[0]) ? '，最接近 ' + nearestRole(design, str.match(COLOR_RE)[0]) : ''}`);
      } else if (SIZE_PROPS.has(prop) && ((num !== undefined && Number(num) !== 0 && !(prop === 'lineHeight' && Number(num) < 4)) || (str !== undefined && /\d(px|rem)\b/.test(str)))) {
        push(file, line, 'no-inline-style-literal', `行内样式 ${prop}: ${str ?? num} 写死尺寸`, '改用 class 与阶梯变量；动态值用 CSS 变量传入');
      }
    }
    idx = end + 1;
  }
  const attrRe = /\b(fill|stroke|color|stopColor|stop-color|background)=["'](#[0-9a-fA-F]{3,8}|rgba?\([^)]*\))["']/g;
  let a;
  while ((a = attrRe.exec(text))) {
    push(file, lineAt(text, a.index), 'no-raw-color', `${a[1]}="${a[2]}" 写死颜色`, `改用 currentColor 或 var(--角色)`);
  }
  const twRe = /(?<![\w$.-])(?:[a-z0-9-]+:)*!?-?[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\[[^\]\s'"`]+\]/g;
  let t;
  while ((t = twRe.exec(text))) {
    push(file, lineAt(text, t.index), 'no-tw-arbitrary', `Tailwind 任意值 ${t[0]}`, '改用主题里的档位类');
  }
}

function runLint(proj, onlyFiles) {
  const { root, spec, designDir } = proj;
  let design = null;
  try {
    design = pickDesign(proj).data;
  } catch {
    design = null;
  }
  const kitDir = spec.kitDir ? posix(spec.kitDir).replace(/\/$/, '') : null;
  const tokensOut = spec.tokensOut ? posix(spec.tokensOut) : null;
  const designRel = posix(path.relative(root, designDir));
  const kitPrefix = spec.kitPrefix || 'ui-';
  const ctx = { spec, design, kitPrefix };
  let files = scanFiles(root, spec.scan, spec.ignore);
  if (onlyFiles?.length) {
    const want = new Set(onlyFiles.map((f) => posix(path.relative(root, path.resolve(f)))));
    files = files.filter((f) => want.has(f));
  }
  files = files.filter((f) => f !== tokensOut && !(kitDir && (f === kitDir || f.startsWith(kitDir + '/'))) && !f.startsWith(designRel + '/'));
  const issues = [];
  const push = (file, line, rule, msg, fix) => issues.push({ file, line, rule, msg, fix });
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    for (const b of cssBlocksOf(f, text)) lintCss(ctx, f, b.css, b.offset, push);
    if (!/\.(css|scss|less)$/i.test(f)) lintMarkup(ctx, f, text, push);
  }
  if (!onlyFiles?.length) {
    const v = runValidate(proj);
    for (const e of v.lintable) issues.push(e);
  }
  const ruleIds = new Set(spec.rules.filter((r) => r.check === 'program').map((r) => r.id));
  const kept = ruleIds.size ? issues.filter((i) => ruleIds.has(i.rule) || i.rule === 'design-complete' || i.rule === 'contrast') : issues;
  const byRule = {};
  const byFile = {};
  const grid = {};
  for (const i of kept) {
    byRule[i.rule] = (byRule[i.rule] || 0) + 1;
    byFile[i.file] = (byFile[i.file] || 0) + 1;
    (grid[i.rule] ||= {})[i.file] = (grid[i.rule][i.file] || 0) + 1;
  }
  return { total: kept.length, files: files.length, byRule, byFile, grid, issues: kept };
}

function compareBaseline(grid, base, scopeFiles) {
  const increased = [];
  let decreased = 0;
  const inScope = (f) => !scopeFiles || scopeFiles.has(f);
  for (const [rule, files] of Object.entries(grid)) {
    for (const [file, n] of Object.entries(files)) {
      const b = base?.[rule]?.[file] || 0;
      if (n > b) increased.push({ rule, file, base: b, now: n });
    }
  }
  for (const [rule, files] of Object.entries(base || {})) {
    for (const [file, b] of Object.entries(files)) {
      if (!inScope(file)) continue;
      const n = grid[rule]?.[file] || 0;
      if (n < b) decreased += b - n;
    }
  }
  return { increased, decreased };
}

function cmdLint(argv) {
  const { flags } = parseFlags(argv, { baseline: 'bool', files: 'list', max: 'string', root: 'string', dir: 'string' });
  if (flags.help) return null;
  const proj = loadProject(flags);
  const r = runLint(proj, flags.files);
  const max = flags.max === undefined ? 200 : Number(flags.max);
  const out = { total: r.total, files: r.files, byRule: r.byRule, byFile: r.byFile, issues: r.issues.slice(0, max) };
  if (r.issues.length > max) out.truncated = r.issues.length - max;
  if (flags.baseline) {
    const basePath = path.join(proj.designDir, 'baseline.json');
    const base = readJsonIf(basePath) || {};
    const scope = flags.files?.length ? new Set(Object.keys(r.byFile).concat(flags.files.map((f) => posix(path.relative(proj.root, path.resolve(f)))))) : null;
    const cmp = compareBaseline(r.grid, base, scope);
    out.baseline = { file: posix(basePath), ok: cmp.increased.length === 0, increased: cmp.increased, decreased: cmp.decreased };
    if (cmp.increased.length) {
      const bad = new Set(cmp.increased.map((x) => `${x.rule}|${x.file}`));
      out.issues = r.issues.filter((i) => bad.has(`${i.rule}|${i.file}`)).slice(0, max);
      process.exitCode = 1;
    }
  }
  return out;
}

function cmdBaseline(argv) {
  const { flags } = parseFlags(argv, { force: 'bool', root: 'string', dir: 'string' });
  if (flags.help) return null;
  const proj = loadProject(flags);
  const r = runLint(proj);
  const basePath = path.join(proj.designDir, 'baseline.json');
  const base = readJsonIf(basePath);
  if (base && !flags.force) {
    const cmp = compareBaseline(r.grid, base, null);
    if (cmp.increased.length) {
      process.exitCode = 1;
      return { written: false, reason: '违规比基线多，拒绝写入；先修掉新增违规', increased: cmp.increased };
    }
  }
  const sorted = Object.fromEntries(Object.keys(r.grid).sort().map((k) => [k, Object.fromEntries(Object.entries(r.grid[k]).sort())]));
  const changed = writeIfChanged(basePath, JSON.stringify(sorted, null, 2) + '\n');
  return { written: changed, file: posix(basePath), total: r.total, byRule: r.byRule };
}

// ---------- validate ----------

function validateSpec(spec) {
  const errors = [];
  if (!Object.keys(spec.roles.color).length) errors.push('roles.color 为空');
  for (const [k, s] of Object.entries(spec.scales)) if (!s.steps.length) errors.push(`scales.${k} 没有档位`);
  for (const [id, c] of Object.entries(spec.components)) {
    if (!c.class) errors.push(`components.${id} 缺 class`);
    for (const [slot, scale] of Object.entries(c.slots || {})) {
      if (!spec.scales[scale]) errors.push(`components.${id}.slots.${slot} 引用了不存在的阶梯 ${scale}`);
    }
  }
  for (const p of spec.contrast) {
    for (const r of [p.fg, p.bg]) if (!(r in spec.roles.color)) errors.push(`contrast 引用了不存在的角色 ${r}`);
  }
  const model = spec.rules.filter((r) => r.check === 'model');
  if (model.length > 10) errors.push(`模型规则 ${model.length} 条，超过 10 条上限`);
  for (const r of spec.rules) if (!['program', 'model'].includes(r.check)) errors.push(`rules.${r.id} 的 check 必须是 program 或 model`);
  return errors;
}

function validateDesign(spec, d) {
  const errors = [];
  const warnings = [];
  const contrast = [];
  const data = d.data;
  if (!data) return { errors: [`JSON 解析失败: ${d.parseError}`], warnings, contrast };
  for (const mode of MODES) {
    const pal = data.palette?.[mode];
    if (!pal) {
      errors.push(`缺 palette.${mode}`);
      continue;
    }
    for (const role of Object.keys(spec.roles.color)) {
      if (!(role in pal)) errors.push(`palette.${mode} 缺角色 ${role}`);
      else if (!parseColor(pal[role])) errors.push(`palette.${mode}.${role} 不是可解析的颜色: ${pal[role]}`);
    }
  }
  for (const [k, s] of Object.entries(spec.scales)) {
    for (const step of s.steps) {
      const v = data.scales?.[k]?.[step];
      if (v === undefined || v === '') errors.push(`scales.${k} 缺档位 ${step}`);
    }
  }
  for (const [id, c] of Object.entries(spec.components)) {
    if (!c.slots || !Object.keys(c.slots).length) continue;
    const rec = data.recipes?.[id];
    const sizes = c.sizes?.length ? c.sizes : [null];
    for (const size of sizes) {
      const r = size ? rec?.[size] : rec;
      for (const [slot, scale] of Object.entries(c.slots)) {
        const v = r?.[slot];
        const where = `recipes.${id}${size ? '.' + size : ''}.${slot}`;
        if (v === undefined) errors.push(`${where} 未填`);
        else if (!spec.scales[scale]?.steps.includes(String(v))) errors.push(`${where} = ${v} 不在阶梯 ${scale} 里`);
      }
    }
  }
  for (const p of spec.contrast) {
    for (const mode of MODES) {
      const fg = data.palette?.[mode]?.[p.fg];
      const bg = data.palette?.[mode]?.[p.bg];
      const ratio = fg && bg ? contrastRatio(fg, bg) : null;
      if (ratio === null) continue;
      const ok = ratio + 1e-9 >= p.min;
      if (!ok) {
        const item = { fg: p.fg, bg: p.bg, mode, ratio: Math.round(ratio * 100) / 100, min: p.min };
        contrast.push(item);
        const msg = `对比度 ${p.fg} / ${p.bg}（${mode}）${item.ratio} < ${p.min}`;
        if (p.level === 'warn') warnings.push(msg);
        else errors.push(msg);
      }
    }
  }
  return { errors, warnings, contrast };
}

function runValidate(proj, only) {
  const specErrors = validateSpec(proj.spec);
  const designs = loadDesigns(proj).filter((d) => !only || d.id === only || d.data?.id === only);
  const results = [];
  const lintable = [];
  for (const d of designs) {
    const v = validateDesign(proj.spec, d);
    const rel = posix(path.relative(proj.root, d.file));
    results.push({ id: d.id, file: rel, ok: v.errors.length === 0, errors: v.errors, warnings: v.warnings, contrastFails: v.contrast });
    for (const e of v.errors) lintable.push({ file: rel, line: 1, rule: e.startsWith('对比度') ? 'contrast' : 'design-complete', msg: e, fix: e.startsWith('对比度') ? '调整取值直到达标' : '补齐取值' });
  }
  const errors = [...specErrors];
  if (!designs.length) errors.push('design/designs/ 下没有设计文件');
  const active = activeId(proj);
  if (active && !loadDesigns(proj).some((d) => d.id === active)) errors.push(`active.json 指向不存在的设计 ${active}`);
  for (const e of specErrors) lintable.push({ file: posix(path.relative(proj.root, proj.specPath)), line: 1, rule: 'design-complete', msg: e, fix: '修正规范' });
  const ok = errors.length === 0 && results.every((r) => r.ok);
  return { ok, spec: posix(proj.specPath), active, errors, designs: results, lintable };
}

function cmdValidate(argv) {
  const { flags } = parseFlags(argv, { design: 'string', root: 'string', dir: 'string' });
  if (flags.help) return null;
  const proj = loadProject(flags);
  const { lintable, ...r } = runValidate(proj, flags.design);
  if (!r.ok) process.exitCode = 1;
  return r;
}

// ---------- gen ----------

function slotVarName(cls, size, slot) {
  return `--${cls}-${size ? size + '-' : ''}${slot}`;
}

function buildVarBlocks(spec, design) {
  const root = [];
  for (const [k, s] of Object.entries(spec.scales)) {
    for (const step of s.steps) {
      const v = design.scales?.[k]?.[step];
      if (v !== undefined) root.push(`  --${s.var}-${step}: ${v};`);
    }
  }
  const comp = [];
  for (const [id, c] of Object.entries(spec.components)) {
    if (!c.slots || !c.class) continue;
    const sizes = c.sizes?.length ? c.sizes : [null];
    for (const size of sizes) {
      const r = size ? design.recipes?.[id]?.[size] : design.recipes?.[id];
      for (const [slot, scale] of Object.entries(c.slots)) {
        const step = r?.[slot];
        if (step === undefined) continue;
        comp.push(`  ${slotVarName(c.class, size, slot)}: var(--${spec.scales[scale].var}-${step});`);
      }
    }
  }
  const pass = (obj) => Object.entries(obj || {}).map(([k, v]) => `  ${k.startsWith('--') ? k : '--' + k}: ${v};`);
  const modes = {};
  for (const mode of MODES) {
    modes[mode] = [
      ...Object.keys(spec.roles.color).filter((r) => design.palette?.[mode]?.[r] !== undefined).map((r) => `  --${r}: ${design.palette[mode][r]};`),
      ...pass(design.passthrough?.[mode]),
    ];
  }
  return { root: [...root, ...(comp.length ? ['', ...comp] : []), ...pass(design.passthrough?.any)], modes };
}

export function renderTokens(spec, design, selectors = spec.themes) {
  const { root, modes } = buildVarBlocks(spec, design);
  const out = [];
  out.push(`:root {\n${root.join('\n')}\n}`);
  for (const mode of MODES) out.push(`${selectors[mode]} {\n  color-scheme: ${mode};\n${modes[mode].join('\n')}\n}`);
  return out.join('\n\n');
}

function tokensFileText(spec, design, existing, force) {
  const body = `/* 由 spec gen 按设计「${design.name || design.id}」(${design.id}) 生成：改 design/ 下的 JSON 后重新生成，不要手改本段 */\n${renderTokens(spec, design)}`;
  const eol = existing?.includes('\r\n') ? '\r\n' : '\n';
  const wrapped = `${GEN_START}\n${body}\n${GEN_END}`.replace(/\r?\n/g, eol);
  if (existing === null) return wrapped + '\n';
  const s = existing.indexOf(GEN_START);
  const e = existing.indexOf(GEN_END);
  if (s >= 0 && e > s) return existing.slice(0, s) + wrapped + existing.slice(e + GEN_END.length);
  if (force) return wrapped + '\n';
  throw new Error(`tokens 文件已存在且没有生成标记 ${GEN_START} … ${GEN_END}：在要接管的位置放入这两行标记，或加 --force 整个覆盖`);
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function renderSpecMd(spec, design, designs) {
  const L = [];
  L.push('# 界面规范（生成文件，改 design/ui-spec.json 后执行 spec gen）', '');
  L.push(`当前设计：${design.name || design.id}（${design.id}）；可选设计：${designs.map((d) => d.id).join(', ')}`, '');
  L.push('写界面只用下列角色变量、阶梯和组件；需要的东西这里没有时，先补规范再用，不在业务代码里自造。', '');
  L.push('## 颜色角色', '', '| 变量 | 用途 | 深色 | 浅色 |', '|---|---|---|---|');
  for (const [r, desc] of Object.entries(spec.roles.color)) L.push(`| \`--${r}\` | ${desc || ''} | ${design.palette?.dark?.[r] ?? ''} | ${design.palette?.light?.[r] ?? ''} |`);
  L.push('', '## 阶梯', '');
  for (const [k, s] of Object.entries(spec.scales)) {
    L.push(`- ${s.desc || k}：${s.steps.map((st) => `\`--${s.var}-${st}\`=${design.scales?.[k]?.[st] ?? '?'}`).join('、')}`);
  }
  if (spec.breakpoints) L.push(`- 断点：${Object.entries(spec.breakpoints).map(([k, v]) => `${k} ≥ ${v}px`).join('、')}`);
  if (spec.viewports) L.push(`- 预设尺寸（shot/check 默认宽度）：${spec.viewports.join(' / ')}`);
  const tiers = [['core', '必备组件'], ['optional', '按需组件'], ['layout', '布局组件']];
  for (const [tier, title] of tiers) {
    const list = Object.entries(spec.components).filter(([, c]) => (c.tier || 'core') === tier);
    if (!list.length) continue;
    L.push('', `## ${title}`, '', '| 组件 | 类 | 用途 | 变体 | 尺寸 | 状态 | 约束 |', '|---|---|---|---|---|---|---|');
    for (const [id, c] of list) {
      const cons = [c.minWidth ? `最小宽 ${c.minWidth}` : '', c.content?.wrap === false ? '不换行' : '', c.content?.maxLines ? `最多 ${c.content.maxLines} 行` : '', c.content?.truncate ? '超出省略' : '', c.container ? '容器' : ''].filter(Boolean).join('，');
      L.push(`| ${id} | \`.${c.class}\` | ${c.desc || ''} | ${(c.variants || []).join(' ')} | ${(c.sizes || []).join(' ')} | ${(c.states || []).join(' ')} | ${cons} |`);
    }
  }
  if (Object.keys(spec.patterns).length) {
    L.push('', '## 版式', '');
    for (const [id, p] of Object.entries(spec.patterns)) L.push(`- **${id}**：${typeof p === 'string' ? p : p.desc}${p.uses ? `（用 ${p.uses.join('、')}）` : ''}`);
  }
  L.push('', '## 规则', '', '程序检查（`spec lint` 硬门槛）：', '');
  for (const r of spec.rules.filter((x) => x.check === 'program')) L.push(`- \`${r.id}\` ${r.text || ''}`);
  L.push('', '【模型】检查（程序检查通过后对照总览图逐条核对）：', '');
  for (const r of spec.rules.filter((x) => x.check === 'model')) L.push(`- \`${r.id}\` ${r.text || ''}`);
  L.push('');
  return L.join('\n');
}

const STATE_ATTRS = {
  disabled: 'disabled aria-disabled="true"',
  'item-disabled': '',
  checked: 'aria-checked="true" data-state="checked"',
  selected: 'aria-selected="true"',
  open: 'data-state="open"',
  invalid: 'aria-invalid="true"',
  readonly: 'readonly',
};

function renderGallery(spec, design, proj) {
  const sampleFile = path.join(ASSET_DIR, 'samples.json');
  const samples = { ...(readJsonIf(sampleFile) || {}), ...(spec.gallery?.samples || {}) };
  const cssFiles = spec.gallery?.css?.length ? spec.gallery.css.map((f) => path.join(proj.root, f)) : [path.join(ASSET_DIR, 'kit.css')];
  const kitCss = cssFiles.filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const tokens = renderTokens(spec, design, { dark: '.g-theme-dark', light: '.g-theme-light' });
  // 陈列页外框用的角色：项目可在 gallery.chrome 指定，否则按常见命名猜，最后退回第一个角色
  const roleNames = Object.keys(spec.roles.color);
  const pick = (key, re, fallback) => spec.gallery?.chrome?.[key] || roleNames.find((r) => re.test(r)) || fallback;
  const chrome = {
    bg: pick('bg', /^(surface-0|bg|background|surface)$/, roleNames[0]),
    text: pick('text', /^(text-1|text|fg|foreground)$/, roleNames.find((r) => /text|fg/.test(r)) || roleNames[1]),
    muted: pick('muted', /^(text-3|text-muted|muted)$/, roleNames.find((r) => /text|fg/.test(r)) || roleNames[1]),
    line: pick('line', /^(line|border|divider)$/, roleNames.find((r) => /line|border/.test(r)) || roleNames[1]),
  };
  const sections = [];
  for (const mode of MODES) {
    const rows = [];
    for (const [id, c] of Object.entries(spec.components)) {
      const sample = samples[id]?.html;
      if (!sample) continue;
      const cells = [];
      const variants = c.variants?.length ? c.variants : [null];
      const states = ['default', ...(c.states || [])];
      const cell = (label, mods, attrs) =>
        `<div class="g-cell"><div class="g-label">${esc(label)}</div><div class="g-demo">${sample.replace('$mod', mods.join(' ')).replace('$attrs', attrs)}</div></div>`;
      for (const v of variants) {
        for (const st of states) {
          const mods = [v ? `${c.class}--${v}` : '', st !== 'default' ? `is-${st}` : ''].filter(Boolean);
          cells.push(cell(`${v || ''}${v && st !== 'default' ? ' · ' : ''}${st !== 'default' || !v ? st : ''}`, mods, STATE_ATTRS[st] || ''));
        }
      }
      for (const s of c.sizes || []) cells.push(cell(`size ${s}`, [`${c.class}--${s}`], ''));
      rows.push(`<section class="g-comp" id="c-${mode}-${id}" data-c="${id}"><h3>${esc(id)} <code>.${esc(c.class)}</code><span>${esc(c.desc || '')}</span></h3><div class="g-grid">${cells.join('')}</div></section>`);
    }
    sections.push(`<div class="g-theme g-theme-${mode}" id="theme-${mode}"><h2>${mode}</h2>${rows.join('\n')}</div>`);
  }
  const swatches = (mode) =>
    Object.keys(spec.roles.color)
      .map((r) => `<div class="g-sw"><i style="background:var(--${r})"></i><span>--${r}</span></div>`)
      .join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>组件陈列 · ${esc(design.name || design.id)}</title>
<style>
${tokens}
${kitCss}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;font-family:var(--font-sans,system-ui,sans-serif);font-size:var(--fs-sm,13px);line-height:var(--lh,1.5)}
.g-theme{background:var(--${chrome.bg});color:var(--${chrome.text});padding:var(--sp-5,24px) var(--sp-4,16px)}
.g-theme>h2{margin:0 0 var(--sp-3,12px);font-size:var(--fs-lg,16px)}
.g-comp{margin:0 0 var(--sp-5,24px)}
.g-comp h3{margin:0 0 var(--sp-2,8px);font-size:var(--fs-sm,13px);display:flex;gap:var(--sp-2,8px);align-items:baseline;flex-wrap:wrap}
.g-comp h3 code{color:var(--${chrome.muted})}
.g-comp h3 span{color:var(--${chrome.muted});font-weight:400}
.g-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:var(--sp-2,8px)}
.g-cell{border:1px dashed var(--${chrome.line});border-radius:var(--r-md,8px);padding:var(--sp-2,8px);min-width:0;overflow:hidden}
.g-label{font-size:var(--fs-xs,11px);color:var(--${chrome.muted});margin-bottom:var(--sp-2,8px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.g-demo{min-width:0}
.g-sws{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:var(--sp-2,8px);margin-bottom:var(--sp-5,24px)}
.g-sw{display:flex;align-items:center;gap:var(--sp-2,8px);font-size:var(--fs-xs,11px);color:var(--${chrome.muted})}
.g-sw i{width:22px;height:22px;border-radius:var(--r-sm,6px);border:1px solid var(--${chrome.line})}
</style>
</head>
<body>
${sections.map((s, i) => s.replace(/<h2>(\w+)<\/h2>/, `<h2>$1 · ${esc(design.name || design.id)}</h2><div class="g-sws">${swatches(MODES[i])}</div>`)).join('\n')}
</body>
</html>
`;
}

function runGen(proj, flags) {
  const d = pickDesign(proj, flags.design);
  const v = validateDesign(proj.spec, d);
  const completeness = v.errors.filter((e) => !e.startsWith('对比度'));
  if (completeness.length) {
    process.exitCode = 1;
    return { ok: false, design: d.id, errors: completeness };
  }
  const design = { ...d.data, id: d.data.id || d.id };
  const files = [];
  if (proj.spec.tokensOut) {
    const out = path.join(proj.root, proj.spec.tokensOut);
    const existing = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null;
    const text = tokensFileText(proj.spec, design, existing, flags.force);
    files.push({ path: posix(path.relative(proj.root, out)), changed: writeIfChanged(out, text) });
  }
  const md = path.join(proj.designDir, 'ui-spec.md');
  files.push({ path: posix(path.relative(proj.root, md)), changed: writeIfChanged(md, renderSpecMd(proj.spec, design, loadDesigns(proj))) });
  const gallery = path.join(proj.designDir, 'gallery.html');
  files.push({ path: posix(path.relative(proj.root, gallery)), changed: writeIfChanged(gallery, renderGallery(proj.spec, design, proj)) });
  return { ok: true, design: design.id, root: posix(proj.root), files, warnings: [...v.warnings, ...v.errors.filter((e) => e.startsWith('对比度'))] };
}

function cmdGen(argv) {
  const { flags } = parseFlags(argv, { design: 'string', force: 'bool', root: 'string', dir: 'string' });
  if (flags.help) return null;
  return runGen(loadProject(flags), flags);
}

// ---------- init ----------

function cmdInit(argv) {
  const { flags } = parseFlags(argv, { dir: 'string', force: 'bool', preset: 'string', tokens: 'string', root: 'string' });
  if (flags.help) return null;
  const root = path.resolve(flags.root || process.cwd());
  const designDir = path.join(root, flags.dir || 'design');
  const specPath = path.join(designDir, 'ui-spec.json');
  const preset = flags.preset ?? 'cosyee';
  if (!['cosyee', 'starter'].includes(preset)) throw new Error(`未知预设 ${preset}，可选值：cosyee、starter`);
  if (fs.existsSync(specPath) && !flags.force) throw new Error(`已有规范 ${posix(specPath)}（加 --force 覆盖）`);
  const presetDir = preset === 'starter' ? path.join(ASSET_DIR, 'starter') : path.join(ASSET_DIR, 'presets', preset);
  const spec = readJson(path.join(presetDir, 'ui-spec.json'));
  if (preset === 'cosyee') {
    const starter = readJson(path.join(ASSET_DIR, 'starter', 'ui-spec.json'));
    for (const key of ['tokensOut', 'scan', 'ignore', 'kitDir']) spec[key] = starter[key];
    delete spec.gallery;
  }
  if (flags.tokens) spec.tokensOut = posix(flags.tokens);
  const written = [];
  const put = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    written.push(posix(path.relative(root, file)));
  };
  put(specPath, spec);
  const presetDesigns = path.join(presetDir, 'designs');
  for (const f of fs.readdirSync(presetDesigns).filter((x) => x.endsWith('.json'))) {
    put(path.join(designDir, 'designs', f), readJson(path.join(presetDesigns, f)));
  }
  put(path.join(designDir, 'active.json'), preset === 'starter' ? { id: 'default' } : readJson(path.join(presetDir, 'active.json')));
  const proj = { root, designDir, specPath, spec: normalizeSpec(spec) };
  const gen = runGen(proj, { force: flags.force });
  return { root: posix(root), preset, written, gen };
}

// ---------- extract ----------

function cluster(values, tol) {
  const sorted = [...values.entries()].sort((a, b) => a[0] - b[0]);
  const groups = [];
  for (const [v, n] of sorted) {
    const g = groups[groups.length - 1];
    if (g && v - g.min <= tol) {
      g.members.push([v, n]);
      g.count += n;
    } else groups.push({ min: v, members: [[v, n]], count: n });
  }
  return groups.map((g) => {
    const rep = g.members.reduce((a, b) => (b[1] > a[1] ? b : a))[0];
    return { value: rep, count: g.count, members: g.members.map(([v, n]) => ({ value: fmtPx(v), count: n })) };
  });
}

function nameSteps(groups) {
  if (!groups.length) return [];
  const center = groups.reduce((bi, g, i) => (g.count > groups[bi].count ? i : bi), 0);
  const below = ['sm', 'xs', '2xs', '3xs', '4xs', '5xs'];
  const above = ['lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl'];
  return groups.map((g, i) => ({ step: i === center ? 'md' : i < center ? below[center - i - 1] || `s${i}` : above[i - center - 1] || `l${i}`, ...g }));
}

function cmdExtract(argv) {
  const { flags } = parseFlags(argv, { src: 'list', write: 'bool', force: 'bool', root: 'string', dir: 'string', min: 'string' });
  if (flags.help) return null;
  const proj = loadProject(flags, { required: false });
  const root = proj?.root || path.resolve(flags.root || process.cwd());
  let globs;
  let srcDirs;
  if (flags.src?.length) {
    srcDirs = flags.src.map((s) => posix(path.relative(root, path.resolve(s))) || '.');
  } else if (proj) {
    srcDirs = null;
  } else {
    srcDirs = ['src', 'web/src', 'app', 'client/src'].filter((d) => fs.existsSync(path.join(root, d)));
    if (!srcDirs.length) srcDirs = ['.'];
  }
  globs = srcDirs ? srcDirs.map((d) => `${d === '.' ? '' : d + '/'}**/*.{css,scss,less,tsx,jsx,vue,svelte,html}`) : proj.spec.scan;
  const files = scanFiles(root, globs, proj?.spec.ignore || ['**/node_modules/**', '**/dist/**']);
  const minCount = Number(flags.min ?? 2);

  // 第一遍：自定义属性定义（用于解析 var()）
  const defs = new Map();
  const allDecls = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    for (const b of cssBlocksOf(f, text)) {
      for (const d of parseCss(b.css, b.offset)) {
        allDecls.push({ file: f, ...d });
        if (d.prop.startsWith('--')) {
          if (!defs.has(d.prop)) defs.set(d.prop, []);
          defs.get(d.prop).push({ value: d.value, selector: d.selector, file: f });
        }
      }
    }
    if (!/\.(css|scss|less)$/i.test(f)) {
      const fsRe = /fontSize\s*:\s*(\d+(?:\.\d+)?)\b/g;
      let m;
      while ((m = fsRe.exec(text))) allDecls.push({ file: f, prop: 'font-size', value: `${m[1]}px`, selector: '', line: lineAt(text, m.index), inline: true });
      const rRe = /borderRadius\s*:\s*(\d+(?:\.\d+)?)\b/g;
      while ((m = rRe.exec(text))) allDecls.push({ file: f, prop: 'border-radius', value: `${m[1]}px`, selector: '', line: lineAt(text, m.index), inline: true });
    }
  }
  const resolve = (value, depth = 0) => {
    const m = value.match(/^var\((--[\w-]+)\s*(?:,\s*([^)]*))?\)$/);
    if (!m || depth > 5) return value;
    const d = defs.get(m[1]);
    if (d?.length) return resolve(d[0].value, depth + 1);
    return m[2] ? resolve(m[2].trim(), depth + 1) : value;
  };

  const fsVals = new Map();
  const rVals = new Map();
  const hVals = new Map();
  const colors = new Map();
  const comps = new Map();
  let pill = 0;
  const bump = (map, k, n = 1) => map.set(k, (map.get(k) || 0) + n);
  for (const d of allDecls) {
    const value = d.value.replace(/url\([^)]*\)/gi, 'url()');
    for (const c of value.match(COLOR_RE) || []) {
      const pc = parseColor(c);
      if (pc) bump(colors, toHex(pc));
    }
    if (d.prop.startsWith('--')) continue;
    if (d.prop === 'font-size') {
      const px = toPx(resolve(value));
      if (px !== null) bump(fsVals, px);
    }
    if (/radius$/.test(d.prop)) {
      for (const t of resolve(value).split(/[\s/]+/)) {
        if (/%$/.test(t)) { pill++; continue; }
        const px = toPx(t);
        if (px === null || px === 0) continue;
        if (px >= 99) pill++;
        else bump(rVals, px);
      }
    }
    if ((d.prop === 'height' || d.prop === 'min-height') && d.selector && isControlSelector(d.selector, 'ui-')) {
      const px = toPx(resolve(value));
      if (px !== null && px >= 16 && px <= 64) bump(hVals, px);
    }
    for (const cls of classesIn(d.selector || '')) {
      const kind = lastSeg(cls);
      if (!COMP_WORDS.has(kind)) continue;
      const block = blockOf(cls);
      const key = `${kind}|${block}`;
      if (!comps.has(key)) comps.set(key, { kind, class: block, files: new Set(), decls: 0, props: {} });
      const c = comps.get(key);
      c.files.add(d.file);
      c.decls++;
      if (cls === block && /^(height|min-height|border-radius|padding|font-size|background|border)$/.test(d.prop) && !c.props[d.prop]) c.props[d.prop] = d.value;
    }
  }
  // 自造组件在标记里被引用的次数
  const markupFiles = files.filter((f) => !/\.(css|scss|less)$/i.test(f));
  const markup = markupFiles.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const byKind = {};
  for (const c of comps.values()) {
    const uses = (markup.match(new RegExp(`(?<![\\w-])${c.class.replace(/[-]/g, '\\-')}(?![\\w-])`, 'g')) || []).length;
    (byKind[c.kind] ||= []).push({ class: c.class, uses, decls: c.decls, files: [...c.files].slice(0, 5), props: c.props });
  }
  for (const k of Object.keys(byKind)) byKind[k].sort((a, b) => b.uses - a.uses || b.decls - a.decls);
  const components = Object.fromEntries(
    Object.entries(byKind).map(([k, list]) => [k, { count: list.length, candidate: list[0]?.class, classes: list.slice(0, 30) }]),
  );

  const steps = (map, tol) => nameSteps(cluster(map, tol).filter((g) => g.count >= minCount));
  const fsSteps = steps(fsVals, 0.5);
  const rSteps = steps(rVals, 1);
  const hSteps = steps(hVals, 2);
  const mapping = (map, list) => {
    const out = {};
    for (const v of [...map.keys()].sort((a, b) => a - b)) {
      if (!list.length) break;
      const best = list.reduce((a, b) => (Math.abs(b.value - v) < Math.abs(a.value - v) ? b : a));
      out[fmtPx(v)] = best.step;
    }
    return out;
  };

  // 颜色聚类（OKLab 距离 < 0.03 视为同一色）
  const colorList = [...colors.entries()].sort((a, b) => b[1] - a[1]);
  const cgroups = [];
  for (const [hex, n] of colorList) {
    const pc = parseColor(hex);
    const lab = oklab(pc);
    const g = cgroups.find((x) => x.alpha === (pc.a < 1) && labDist(x.lab, lab) < 0.03);
    if (g) {
      g.count += n;
      g.members.push(hex);
    } else cgroups.push({ hex, lab, alpha: pc.a < 1, count: n, members: [hex] });
  }
  const colorVars = {};
  for (const [name, list] of defs) {
    const vals = list.map((x) => x.value).filter((v) => parseColor(v));
    if (vals.length) colorVars[name] = [...new Set(vals)];
  }

  const starter = readJson(path.join(ASSET_DIR, 'starter', 'ui-spec.json'));
  const tokenFile = [...files]
    .filter((f) => /\.css$/.test(f))
    .map((f) => ({ f, n: [...defs.values()].flat().filter((x) => x.file === f).length }))
    .sort((a, b) => b.n - a.n)[0]?.f;
  const draftSpec = {
    ...starter,
    name: path.basename(root),
    scales: {
      ...starter.scales,
      fs: { ...starter.scales.fs, steps: fsSteps.map((s) => s.step) },
      radius: { ...starter.scales.radius, steps: [...rSteps.map((s) => s.step), ...(pill ? ['pill'] : [])] },
      ctl: { ...starter.scales.ctl, steps: hSteps.map((s) => s.step) },
    },
    tokensOut: tokenFile || starter.tokensOut,
    scan: srcDirs ? srcDirs.flatMap((d) => [`${d === '.' ? '' : d + '/'}**/*.css`, `${d === '.' ? '' : d + '/'}**/*.{tsx,jsx,vue,svelte,html}`]) : proj.spec.scan,
    kitDir: `${srcDirs?.[0] && srcDirs[0] !== '.' ? srcDirs[0] + '/' : ''}ui/kit`,
  };
  const pick = (list) => Object.fromEntries(list.map((s) => [s.step, fmtPx(s.value)]));
  const draftDesign = {
    id: 'extracted',
    name: '现状提取',
    palette: { dark: Object.fromEntries(Object.keys(starter.roles.color).map((r) => [r, ''])), light: Object.fromEntries(Object.keys(starter.roles.color).map((r) => [r, ''])) },
    scales: { fs: pick(fsSteps), radius: { ...pick(rSteps), ...(pill ? { pill: '999px' } : {}) }, space: readJson(path.join(ASSET_DIR, 'starter', 'designs', 'default.json')).scales.space, ctl: pick(hSteps) },
    recipes: {},
  };
  const result = {
    root: posix(root),
    files: files.length,
    scales: {
      fs: { steps: fsSteps.map(({ step, value, count, members }) => ({ step, value: fmtPx(value), count, members })), mapping: mapping(fsVals, fsSteps) },
      radius: { steps: rSteps.map(({ step, value, count, members }) => ({ step, value: fmtPx(value), count, members })), pill, mapping: mapping(rVals, rSteps) },
      ctl: { steps: hSteps.map(({ step, value, count, members }) => ({ step, value: fmtPx(value), count, members })), mapping: mapping(hVals, hSteps) },
    },
    colors: { distinct: colors.size, clusters: cgroups.slice(0, 40).map(({ hex, count, members, alpha }) => ({ hex, count, alpha, members: members.slice(0, 8) })) },
    colorVars,
    components,
    tokensFile: tokenFile || null,
    next: '模型给颜色候选命名角色、填 palette 与 recipes，和用户确认阶梯归并后 --write 落盘，再 validate → gen',
  };
  if (flags.write) {
    const designDir = path.join(root, flags.dir || 'design');
    const specPath = path.join(designDir, 'ui-spec.json');
    const written = [];
    const put = (file, data, guard) => {
      if (guard && fs.existsSync(file) && !flags.force) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
      written.push(posix(path.relative(root, file)));
    };
    put(specPath, draftSpec, true);
    put(path.join(designDir, 'designs', 'extracted.json'), draftDesign, true);
    put(path.join(designDir, 'extract-report.json'), result, false);
    result.written = written;
  } else {
    result.draft = { spec: { scales: draftSpec.scales, tokensOut: draftSpec.tokensOut, scan: draftSpec.scan, kitDir: draftSpec.kitDir }, design: draftDesign };
  }
  return result;
}

// ---------- codegen ----------

function toPascal(key) {
  return String(key)
    .split(/[-_]+/)
    .filter(Boolean)
    .map((s) => s[0].toUpperCase() + s.slice(1))
    .join('');
}

function deriveComponentName(nameFlag, raw, boardFile) {
  if (nameFlag) {
    const clean = nameFlag.trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) return clean;
  }
  const cand = (typeof raw?.id === 'string' && raw.id) || path.basename(boardFile, path.extname(boardFile));
  const pascal = cand
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => s[0].toUpperCase() + s.slice(1))
    .join('');
  return /^[A-Z][A-Za-z0-9_$]*$/.test(pascal) ? pascal : 'BoardView';
}

function escapeJsxText(s) {
  return String(s).replace(/[{<>}]/g, (c) => ({ '{': "{'{'}", '}': "{'}'}", '<': '&lt;', '>': '&gt;' })[c]);
}

function isBoardItemLike(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v) && typeof v.type === 'string');
}

function lintCodeString(proj, file, code) {
  let design = null;
  try {
    design = pickDesign(proj).data;
  } catch {
    design = null;
  }
  const ctx = { spec: proj.spec, design, kitPrefix: proj.spec.kitPrefix || 'ui-' };
  const issues = [];
  const push = (f, line, rule, msg) => issues.push({ file: f, line, rule, message: msg });
  for (const b of cssBlocksOf(file, code)) lintCss(ctx, file, b.css, b.offset, push);
  if (!/\.(css|scss|less)$/i.test(file)) lintMarkup(ctx, file, code, push);
  const ruleIds = new Set(proj.spec.rules.filter((r) => r.check === 'program').map((r) => r.id));
  const kept = ruleIds.size ? issues.filter((i) => ruleIds.has(i.rule)) : issues;
  return { total: kept.length, issues: kept };
}

function cmdCodegen(argv) {
  const { flags, pos } = parseFlags(argv, { out: 'string', name: 'string', check: 'bool', root: 'string', dir: 'string' });
  if (flags.help) return null;
  if (!pos.length) throw new Error('codegen 需要画板文件: spec codegen <board.json>');
  const proj = loadProject(flags);
  const boardPath = path.resolve(pos[0]);
  const raw = readJson(boardPath);
  const isBoardFile = Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && 'data' in raw && raw.data && typeof raw.data === 'object');
  const boardData = isBoardFile ? raw.data : raw;

  const compByType = new Map();
  for (const [key, def] of Object.entries(proj.spec.components)) {
    compByType.set(toPascal(key), { key, def });
  }
  const spaceSteps = proj.spec.scales?.space?.steps || [];

  const errors = [];
  const usedComponents = new Set();
  const seenIds = new Set();

  const validateItem = (item, itemPath, isRoot) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push({ path: itemPath, message: '节点必须是对象' });
      return;
    }
    const props = item.props && typeof item.props === 'object' && !Array.isArray(item.props) ? item.props : {};
    const id = typeof props.id === 'string' && props.id ? props.id : undefined;
    const pushErr = (message) => errors.push(id ? { path: itemPath, id, message } : { path: itemPath, message });

    if (id) {
      if (seenIds.has(id)) pushErr(`节点 id 重复: ${id}`);
      else seenIds.add(id);
    }

    if (typeof item.type !== 'string' || !item.type) {
      pushErr('节点缺少有效的 type');
      return;
    }
    const entry = compByType.get(item.type);
    if (!entry) {
      pushErr(`未知组件: ${item.type}`);
      return;
    }
    usedComponents.add(item.type);
    const { def } = entry;
    const tier = def.tier || 'core';
    if (isRoot && tier !== 'layout') {
      pushErr(`根层只允许布局组件（tier = layout），${item.type} 为 ${tier}`);
    }

    const propDefs = def.props || {};
    const hasSlotDef = Object.values(propDefs).some((t) => t === 'slot');

    for (const [k, v] of Object.entries(props)) {
      if (k === 'id' || v === undefined) continue;
      if (!(k in propDefs)) {
        const looksLikeSlot = Array.isArray(v) && (v.length === 0 || isBoardItemLike(v[0]));
        if (!hasSlotDef && !def.container && (looksLikeSlot || k === 'items' || k === 'aside')) {
          pushErr(`非容器组件 ${item.type} 不允许包含插槽 ${k}`);
        } else {
          pushErr(`组件 ${item.type} 存在未知属性: ${k}`);
        }
        continue;
      }
      const pType = propDefs[k];
      if (pType === 'slot') {
        if (!Array.isArray(v)) {
          pushErr(`插槽 ${k} 必须是节点数组`);
        } else {
          v.forEach((child, idx) => validateItem(child, `${itemPath}.${k}[${idx}]`, false));
        }
        continue;
      }
      if (v === null) continue;
      if (Array.isArray(pType)) {
        if (typeof v !== 'string' || (v !== '' && !pType.includes(v))) {
          pushErr(`属性 ${k} 取值非法: ${JSON.stringify(v)}（允许: ${pType.join(', ')}）`);
        }
      } else if (pType === 'variant') {
        const allowed = def.variants || [];
        if (typeof v !== 'string' || (v !== '' && allowed.length && !allowed.includes(v))) {
          pushErr(`属性 ${k} 取值非法: ${JSON.stringify(v)}${allowed.length ? `（允许: ${allowed.join(', ')}）` : ''}`);
        }
      } else if (pType === 'size') {
        const allowed = def.sizes || [];
        if (typeof v !== 'string' || (v !== '' && allowed.length && !allowed.includes(v))) {
          pushErr(`属性 ${k} 取值非法: ${JSON.stringify(v)}${allowed.length ? `（允许: ${allowed.join(', ')}）` : ''}`);
        }
      } else if (pType === 'space') {
        if (typeof v !== 'string' || (v !== '' && spaceSteps.length && !spaceSteps.includes(v))) {
          pushErr(`属性 ${k} 取值非法: ${JSON.stringify(v)}${spaceSteps.length ? `（允许: ${spaceSteps.join(', ')}）` : ''}`);
        }
      } else if (pType === 'bool') {
        if (typeof v !== 'boolean') pushErr(`属性 ${k} 必须是布尔值`);
      } else if (pType === 'number') {
        if (typeof v !== 'number' || !Number.isFinite(v)) pushErr(`属性 ${k} 必须是数字`);
      } else if (pType === 'text' || pType === 'icon') {
        if (typeof v !== 'string') pushErr(`属性 ${k} 必须是字符串`);
      } else if (pType === 'list') {
        if (!Array.isArray(v)) pushErr(`属性 ${k} 必须是数组`);
      }
    }
  };

  if (!boardData || typeof boardData !== 'object' || !Array.isArray(boardData.content)) {
    errors.push({ path: 'content', message: '缺少有效的 content 数组' });
  } else {
    boardData.content.forEach((item, idx) => validateItem(item, `content[${idx}]`, true));
  }

  const components = [...usedComponents].sort();

  if (flags.check) {
    if (errors.length) process.exitCode = 1;
    return { code: '', components, errors, lint: { total: 0, issues: [] } };
  }

  const pad = (n) => '  '.repeat(n);
  const renderAttrValue = (k, v) => {
    if (v === undefined || v === null || v === false || v === '') return null;
    if (v === true) return k;
    if (typeof v === 'number') return `${k}={${v}}`;
    if (typeof v === 'string') {
      if (!v.includes('"') && !v.includes('\n')) return `${k}="${v}"`;
      return `${k}={${JSON.stringify(v)}}`;
    }
    if (Array.isArray(v)) {
      if (v.length === 0) return null;
      return `${k}={${JSON.stringify(v)}}`;
    }
    return `${k}={${JSON.stringify(v)}}`;
  };

  const renderNode = (item, depth) => {
    if (!item || typeof item !== 'object' || typeof item.type !== 'string' || !item.type) return '';
    const entry = compByType.get(item.type);
    const propDefs = entry?.def?.props || {};
    const props = item.props && typeof item.props === 'object' && !Array.isArray(item.props) ? item.props : {};

    const inlineAttrs = [];
    const slotAttrs = [];
    let labelText = '';
    let childItems = [];

    for (const [k, v] of Object.entries(props)) {
      if (k === 'id' || v === undefined) continue;
      const pType = propDefs[k];
      if (pType === 'slot') {
        if (k === 'items') {
          if (Array.isArray(v)) childItems = v;
        } else if (Array.isArray(v) && v.length > 0) {
          slotAttrs.push([k, v]);
        }
        continue;
      }
      if (k === 'label' && (pType === 'text' || (!entry && typeof v === 'string'))) {
        if (typeof v === 'string' && v !== '') labelText = escapeJsxText(v);
        continue;
      }
      const attr = renderAttrValue(k, v);
      if (attr) inlineAttrs.push(attr);
    }

    const renderedChildren = childItems.map((ch) => renderNode(ch, depth + 1)).filter(Boolean);
    const openAttrsInline = inlineAttrs.length ? ' ' + inlineAttrs.join(' ') : '';

    if (slotAttrs.length === 0) {
      if (renderedChildren.length > 0) {
        return `${pad(depth)}<${item.type}${openAttrsInline}>\n${renderedChildren.join('\n')}\n${pad(depth)}</${item.type}>`;
      }
      if (labelText) {
        return `${pad(depth)}<${item.type}${openAttrsInline}>${labelText}</${item.type}>`;
      }
      return `${pad(depth)}<${item.type}${openAttrsInline} />`;
    }

    const attrLines = [];
    for (const a of inlineAttrs) attrLines.push(`${pad(depth + 1)}${a}`);
    for (const [slotName, slotItems] of slotAttrs) {
      const inner = slotItems.map((ch) => renderNode(ch, depth + 3)).filter(Boolean);
      attrLines.push(
        `${pad(depth + 1)}${slotName}={\n${pad(depth + 2)}<>\n${inner.join('\n')}\n${pad(depth + 2)}</>\n${pad(depth + 1)}}`,
      );
    }
    if (renderedChildren.length > 0) {
      return `${pad(depth)}<${item.type}\n${attrLines.join('\n')}\n${pad(depth)}>\n${renderedChildren.join('\n')}\n${pad(depth)}</${item.type}>`;
    }
    if (labelText) {
      return `${pad(depth)}<${item.type}\n${attrLines.join('\n')}\n${pad(depth)}>\n${pad(depth + 1)}${labelText}\n${pad(depth)}</${item.type}>`;
    }
    return `${pad(depth)}<${item.type}\n${attrLines.join('\n')}\n${pad(depth)}/>`;
  };

  const compName = deriveComponentName(flags.name, raw, boardPath);
  const kitAbs = path.resolve(proj.root, proj.spec.kitDir || 'src/ui/kit');
  const fromDir = flags.out ? path.dirname(path.resolve(flags.out)) : proj.root;
  let kitRel = posix(path.relative(fromDir, kitAbs)).replace(/\/$/, '');
  if (!kitRel.startsWith('.')) kitRel = `./${kitRel}`;

  const content = Array.isArray(boardData?.content) ? boardData.content : [];
  let body;
  if (content.length === 0) {
    body = `export default function ${compName}() {\n  return null;\n}\n`;
  } else if (content.length === 1) {
    const rendered = renderNode(content[0], 2);
    body = `export default function ${compName}() {\n  return (\n${rendered}\n  );\n}\n`;
  } else {
    const rendered = content.map((n) => renderNode(n, 3)).filter(Boolean).join('\n');
    body = `export default function ${compName}() {\n  return (\n    <>\n${rendered}\n    </>\n  );\n}\n`;
  }

  const importLine = components.length ? `import { ${components.join(', ')} } from '${kitRel}';\n\n` : '';
  const code = importLine + body;

  const lintFile = flags.out ? posix(path.relative(proj.root, path.resolve(flags.out))) : '<codegen>.tsx';
  const lint = lintCodeString(proj, lintFile, code);

  if (flags.out) {
    const outAbs = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, code, 'utf8');
  }
  if (errors.length) process.exitCode = 1;
  return { code, components, errors, lint };
}

// ---------- 入口 ----------

export function specViewports(start = process.cwd()) {
  const found = findSpecDir(start);
  if (!found) return null;
  try {
    const vp = readJson(found.specPath).viewports;
    return Array.isArray(vp) && vp.length ? vp.map(Number).filter((n) => n > 0) : null;
  } catch {
    return null;
  }
}

export async function cmdSpec(argv) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '-h' || sub === '--help') return null;
  switch (sub) {
    case 'init':
      return cmdInit(rest);
    case 'extract':
      return cmdExtract(rest);
    case 'validate':
      return cmdValidate(rest);
    case 'gen':
      return cmdGen(rest);
    case 'lint':
      return cmdLint(rest);
    case 'baseline':
      return cmdBaseline(rest);
    case 'codegen':
      return cmdCodegen(rest);
    default:
      throw new Error(`未知 spec 子命令: ${sub}`);
  }
}
