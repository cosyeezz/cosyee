// 界面主题：跟随系统 / 白天 / 黑夜，加上主题包（设计系统里的 design/designs/<id>.json）。
// 选择存在 localStorage，<html data-theme> 只会是 light 或 dark。
// 主题包的 CSS 由设计系统面板生成后缓存在 localStorage，首帧前直接注入，不用加载设计数据。
// 页面首帧之前就要设好（main.tsx 在渲染前调用 installTheme），否则会先闪一下深色。
export type ThemePref = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

const KEY = 'cz-theme';
const listeners = new Set<(p: ThemePref) => void>();

function read(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch { /* 隐私模式等读不到就跟随系统 */ }
  return 'system';
}

const systemLight = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches;

export function resolveTheme(p: ThemePref): Theme {
  return p === 'system' ? (systemLight() ? 'light' : 'dark') : p;
}

let pref: ThemePref = 'system';

/** 切换那一刻所有颜色一起过渡，避免各层先后变色 */
function fade(change: () => void) {
  const root = document.documentElement;
  root.classList.add('cz-theme-fade');
  change();
  window.setTimeout(() => root.classList.remove('cz-theme-fade'), 320);
}

function apply() {
  const root = document.documentElement;
  const next = resolveTheme(pref);
  if (root.dataset.theme === next) return;
  fade(() => { root.dataset.theme = next; });
}

export function getThemePref(): ThemePref {
  return pref;
}

export function setThemePref(p: ThemePref) {
  pref = p;
  try { localStorage.setItem(KEY, p); } catch { /* 存不下就只在本次生效 */ }
  apply();
  for (const l of listeners) l(p);
}

export function onThemePref(fn: (p: ThemePref) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** 读出保存的选择并立即应用；跟随系统时监听系统深浅变化 */
export function installTheme() {
  pref = read();
  document.documentElement.dataset.theme = resolveTheme(pref);
  const saved = readPack();
  packId = saved.id;
  writePackStyle(saved.css);
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => { if (pref === 'system') apply(); });
  }
}

/* ───────── 主题包 ───────── */

const PACK_KEY = 'cz-theme-pack';
const PACK_CSS_KEY = 'cz-theme-pack-css';
export const PACK_STYLE_ID = 'cz-theme-pack';

let packId: string | null = null;
let packSuspended = false;
const packListeners = new Set<(id: string | null) => void>();

function readPack(): { id: string | null; css: string | null } {
  try {
    const id = localStorage.getItem(PACK_KEY);
    const css = localStorage.getItem(PACK_CSS_KEY);
    if (id && css) return { id, css };
  } catch { /* 读不到就用默认主题包 */ }
  return { id: null, css: null };
}

function writePackStyle(css: string | null) {
  let el = document.getElementById(PACK_STYLE_ID) as HTMLStyleElement | null;
  if (!css) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = PACK_STYLE_ID;
    document.head.appendChild(el);
  }
  el.textContent = css;
  el.media = packSuspended ? 'not all' : '';
}

/** 当前主题包 id；null 表示用打包进 tokens.css 的默认主题包 */
export function getThemePackId(): string | null {
  return packId;
}

/** 保存并应用主题包；id 或 css 为 null 时回到默认主题包 */
export function setThemePack(id: string | null, css: string | null) {
  const next = id && css ? id : null;
  try {
    if (next) {
      localStorage.setItem(PACK_KEY, next);
      localStorage.setItem(PACK_CSS_KEY, css!);
    } else {
      localStorage.removeItem(PACK_KEY);
      localStorage.removeItem(PACK_CSS_KEY);
    }
  } catch { /* 存不下就只在本次生效 */ }
  const changed = next !== packId;
  packId = next;
  if (changed) fade(() => writePackStyle(next ? css : null));
  else writePackStyle(next ? css : null);
  if (changed) for (const l of packListeners) l(next);
}

export function onThemePack(fn: (id: string | null) => void): () => void {
  packListeners.add(fn);
  return () => { packListeners.delete(fn); };
}

/** 设计系统试穿期间暂停主题包，让试穿的设计完整显示；结束试穿后恢复 */
export function suspendThemePack(on: boolean) {
  packSuspended = on;
  const el = document.getElementById(PACK_STYLE_ID) as HTMLStyleElement | null;
  if (el) el.media = on ? 'not all' : '';
}
