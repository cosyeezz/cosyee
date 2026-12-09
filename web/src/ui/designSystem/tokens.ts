// 设计规范 token 生成、局部预览变量、运行时试穿与 WCAG 对比度计算。
// buildVarBlocks / designCss 与 server/src/uiDesign/assets/scripts/spec.mjs 保持逐字一致。
import type { DesignData, DesignSpec } from '@cosyee/shared';
import { suspendThemePack } from '../../core/theme';

export type ThemeMode = 'dark' | 'light';

export interface SpecScale {
  var: string;
  desc?: string;
  steps: string[];
}

export interface SpecComponent {
  tier?: string;
  desc?: string;
  class?: string;
  variants?: string[];
  sizes?: string[];
  states?: string[];
  slots?: Record<string, string>;
}

export interface SpecContrastRule {
  fg: string;
  bg: string;
  min: number;
  level?: 'warn' | 'error';
}

export interface ParsedSpec {
  name?: string;
  roles: { color: Record<string, string> };
  scales: Record<string, SpecScale>;
  components: Record<string, SpecComponent>;
  themes: Record<ThemeMode, string>;
  contrast: SpecContrastRule[];
}

const MODES: readonly ThemeMode[] = ['dark', 'light'];

export const TRYON_STYLE_ID = 'cz-design-tryon';
export const CORE_TRYON_ROLES = ['bg', 'bg-elev', 'text', 'accent', 'border'] as const;

export function parseSpec(raw: DesignSpec | null | undefined): ParsedSpec {
  const s = (raw ?? {}) as Partial<ParsedSpec>;
  return {
    name: typeof s.name === 'string' ? s.name : undefined,
    roles: {
      color: (s.roles && typeof s.roles === 'object' && s.roles.color && typeof s.roles.color === 'object')
        ? s.roles.color
        : {},
    },
    scales: (s.scales && typeof s.scales === 'object') ? s.scales : {},
    components: (s.components && typeof s.components === 'object') ? s.components : {},
    themes: (s.themes && typeof s.themes === 'object')
      ? {
          dark: s.themes.dark ?? ':root,\n:root[data-theme="dark"]',
          light: s.themes.light ?? ':root[data-theme="light"]',
        }
      : {
          dark: ':root,\n:root[data-theme="dark"]',
          light: ':root[data-theme="light"]',
        },
    contrast: Array.isArray(s.contrast) ? s.contrast : [],
  };
}

function slotVarName(cls: string, size: string | null, slot: string): string {
  return `--${cls}-${size ? `${size}-` : ''}${slot}`;
}

function buildVarBlocks(spec: ParsedSpec, design: DesignData) {
  const root: string[] = [];
  for (const [k, s] of Object.entries(spec.scales)) {
    for (const step of s.steps) {
      const v = design.scales?.[k]?.[step];
      if (v !== undefined) root.push(`  --${s.var}-${step}: ${v};`);
    }
  }
  const comp: string[] = [];
  for (const [id, c] of Object.entries(spec.components)) {
    if (!c.slots || !c.class) continue;
    const sizes: (string | null)[] = c.sizes?.length ? c.sizes : [null];
    for (const size of sizes) {
      const recipeEntry = design.recipes?.[id] as Record<string, unknown> | undefined;
      const r = (size ? recipeEntry?.[size] : recipeEntry) as Record<string, string> | undefined;
      for (const [slot, scale] of Object.entries(c.slots)) {
        const step = r?.[slot];
        if (step === undefined) continue;
        const scaleDef = spec.scales[scale];
        if (!scaleDef) continue;
        comp.push(`  ${slotVarName(c.class, size, slot)}: var(--${scaleDef.var}-${step});`);
      }
    }
  }
  const pass = (obj?: Record<string, string>) =>
    Object.entries(obj || {}).map(([k, v]) => `  ${k.startsWith('--') ? k : `--${k}`}: ${v};`);
  const modes: Record<ThemeMode, string[]> = { dark: [], light: [] };
  for (const mode of MODES) {
    modes[mode] = [
      ...Object.keys(spec.roles.color)
        .filter((r) => design.palette?.[mode]?.[r] !== undefined)
        .map((r) => `  --${r}: ${design.palette![mode][r]};`),
      ...pass(design.passthrough?.[mode]),
    ];
  }
  return {
    root: [...root, ...(comp.length ? ['', ...comp] : []), ...pass(design.passthrough?.any)],
    modes,
  };
}

/** 生成与 spec gen 逐字一致的 CSS token 块，用于运行时试穿 */
export function designCss(
  rawSpec: DesignSpec,
  design: DesignData,
  selectors?: Record<ThemeMode, string>,
  rootSelector = ':root',
): string {
  const spec = parseSpec(rawSpec);
  const sel = selectors ?? spec.themes;
  const { root, modes } = buildVarBlocks(spec, design);
  const out: string[] = [];
  out.push(`${rootSelector} {\n${root.join('\n')}\n}`);
  for (const mode of MODES) {
    out.push(`${sel[mode]} {\n  color-scheme: ${mode};\n${modes[mode].join('\n')}\n}`);
  }
  return out.join('\n\n');
}

/** 将 root 块与指定深浅模式块合并为内联 CSS 变量表，用于局部预览容器 */
export function designVars(
  rawSpec: DesignSpec,
  design: DesignData,
  mode: ThemeMode,
): Record<string, string> {
  const spec = parseSpec(rawSpec);
  const vars: Record<string, string> = {};

  for (const [k, s] of Object.entries(spec.scales)) {
    for (const step of s.steps) {
      const v = design.scales?.[k]?.[step];
      if (v !== undefined) vars[`--${s.var}-${step}`] = v;
    }
  }
  for (const [id, c] of Object.entries(spec.components)) {
    if (!c.slots || !c.class) continue;
    const sizes: (string | null)[] = c.sizes?.length ? c.sizes : [null];
    for (const size of sizes) {
      const recipeEntry = design.recipes?.[id] as Record<string, unknown> | undefined;
      const r = (size ? recipeEntry?.[size] : recipeEntry) as Record<string, string> | undefined;
      for (const [slot, scale] of Object.entries(c.slots)) {
        const step = r?.[slot];
        if (step === undefined) continue;
        const scaleDef = spec.scales[scale];
        if (!scaleDef) continue;
        vars[slotVarName(c.class, size, slot)] = `var(--${scaleDef.var}-${step})`;
      }
    }
  }
  for (const [k, v] of Object.entries(design.passthrough?.any ?? {})) {
    vars[k.startsWith('--') ? k : `--${k}`] = v;
  }
  for (const role of Object.keys(spec.roles.color)) {
    const val = design.palette?.[mode]?.[role];
    if (val !== undefined) vars[`--${role}`] = val;
  }
  for (const [k, v] of Object.entries(design.passthrough?.[mode] ?? {})) {
    vars[k.startsWith('--') ? k : `--${k}`] = v;
  }
  vars.colorScheme = mode;
  return vars;
}

/** 只有当设计覆盖当前应用核心角色时，才允许试穿到整个 Cosyee 界面 */
export function canTryOnDesign(design: DesignData | null | undefined): boolean {
  if (!design?.palette) return false;
  for (const mode of MODES) {
    const pal = design.palette[mode];
    if (!pal) return false;
    for (const role of CORE_TRYON_ROLES) {
      if (!pal[role] || typeof pal[role] !== 'string') return false;
    }
  }
  return true;
}

export function applyTryOn(spec: DesignSpec, design: DesignData): boolean {
  if (typeof document === 'undefined' || !canTryOnDesign(design)) return false;
  let el = document.getElementById(TRYON_STYLE_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = TRYON_STYLE_ID;
    document.head.appendChild(el);
  } else if (el.parentNode === document.head && document.head.lastElementChild !== el) {
    document.head.appendChild(el);
  }
  el.textContent = designCss(spec, design);
  suspendThemePack(true);
  return true;
}

export function clearTryOn(): void {
  if (typeof document === 'undefined') return;
  document.getElementById(TRYON_STYLE_ID)?.remove();
  suspendThemePack(false);
}

/* ───────── WCAG 对比度 ───────── */

export function isHex(s: string): boolean {
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(s.trim());
}

function relativeLuminance(hex: string): number {
  const m = hex.trim().replace('#', '');
  const n = m.length === 3 ? m.split('').map((c) => c + c).join('') : m;
  const [r, g, b] = [0, 2, 4]
    .map((i) => parseInt(n.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  if (!isHex(a) || !isHex(b)) return 0;
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export interface ContrastCheckItem {
  mode: ThemeMode;
  fg: string;
  bg: string;
  ratio: number;
  min: number;
  ok: boolean;
  level: 'warn' | 'error';
}

export function checkDesignContrast(
  rawSpec: DesignSpec,
  design: DesignData,
  onlyMode?: ThemeMode,
): ContrastCheckItem[] {
  const spec = parseSpec(rawSpec);
  const out: ContrastCheckItem[] = [];
  const modes: readonly ThemeMode[] = onlyMode ? [onlyMode] : MODES;
  for (const mode of modes) {
    const pal = design.palette?.[mode];
    if (!pal) continue;
    for (const rule of spec.contrast) {
      const fgVal = pal[rule.fg];
      const bgVal = pal[rule.bg];
      if (!fgVal || !bgVal || !isHex(fgVal) || !isHex(bgVal)) continue;
      const ratio = contrastRatio(fgVal, bgVal);
      out.push({
        mode,
        fg: rule.fg,
        bg: rule.bg,
        ratio,
        min: rule.min,
        ok: ratio >= rule.min,
        level: rule.level === 'warn' ? 'warn' : 'error',
      });
    }
  }
  return out;
}

/** 从角色说明中提取简短标签（取首个分隔符前的短语） */
export function shortRoleLabel(role: string, desc?: string): string {
  if (!desc) return role;
  const head = desc.split(/[（(、/，,\s]/)[0]?.trim();
  return head || role;
}

/** 按 web/src/ui/<模块>/ 归组 lint.byFile，取前 3 + 其他 */
export interface LintModuleBucket {
  key: string;
  label: string;
  count: number;
  color: string;
}

const MODULE_LABELS: Record<string, string> = {
  sidebar: '侧栏',
  context: '上下文',
  tailnet: 'Tailscale',
  flow: '会话流',
  composer: '输入框',
  browser: '浏览器',
  twofa: '两步验证',
  checkin: '签到',
  files: '文件',
  transfer: '传输',
  terminal: '终端',
  evolve: '自进化',
  prompt: '提示词',
  settings: '设置',
  speech: '语音',
  layout: '布局',
  toolbox: '工具箱',
  designSystem: '设计系统',
  android: '安卓模拟器',
};

const BUCKET_COLORS = ['var(--ctx-1)', 'var(--ctx-2)', 'var(--ctx-3)', 'var(--ctx-other)'] as const;

export function groupLintByModule(byFile: Record<string, number> | undefined): LintModuleBucket[] {
  if (!byFile) return [];
  const map = new Map<string, number>();
  for (const [file, count] of Object.entries(byFile)) {
    if (!count) continue;
    const norm = file.replace(/\\/g, '/');
    const m = norm.match(/(?:^|\/)web\/src\/ui\/([^/]+)\//);
    const mod = m ? m[1] : 'other';
    map.set(mod, (map.get(mod) ?? 0) + count);
  }
  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 3).map(([k, count], i) => ({
    key: k,
    label: MODULE_LABELS[k] ?? (k === 'other' ? '其他' : k),
    count,
    color: BUCKET_COLORS[i],
  }));
  const restCount = sorted.slice(3).reduce((acc, [, n]) => acc + n, 0);
  if (restCount > 0) {
    const existingOther = top.find((b) => b.key === 'other');
    if (existingOther) {
      existingOther.count += restCount;
    } else {
      top.push({ key: 'other', label: '其他', count: restCount, color: BUCKET_COLORS[3] });
    }
  }
  return top;
}

/** 生成安全的设计 id（仅小写字母、数字、连字符） */
export function slugifyDesignId(name: string, existingIds: readonly string[]): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = ascii || `design-${Date.now().toString(36).slice(-4)}`;
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
