// 真机机型表：devices.json 由人工或季度定时任务（.github/workflows/android-devices.yml）维护，
// 这里负责校验、把屏幕 ppi 换成模拟器的标准密度档，并展开成「新建设备」的预设（折叠屏内外屏各一个）。
// 维护说明见 devices.md。

import type { AndroidDeviceKind, AndroidPreset } from '@cosyee/shared';
import table from './devices.json' with { type: 'json' };

export interface DeviceScreen {
  label: string;
  inches: number;
  width: number;
  height: number;
  ppi: number;
}

export interface DeviceEntry {
  id: string;
  brand: string;
  model: string;
  year: number;
  kind: AndroidDeviceKind;
  screens: DeviceScreen[];
  source: string;
}

export interface DeviceTable {
  updated: string;
  devices: DeviceEntry[];
}

/** 安卓常用的屏幕密度档（DisplayMetrics 里的 DENSITY_*），非标准值可能让系统界面缩放异常 */
export const DENSITY_BUCKETS = [120, 160, 213, 240, 260, 280, 300, 320, 340, 360, 400, 420, 440, 480, 560, 600, 640] as const;

export function densityFor(ppi: number): number {
  let best: number = DENSITY_BUCKETS[0];
  for (const d of DENSITY_BUCKETS) if (Math.abs(d - ppi) < Math.abs(best - ppi)) best = d;
  return best;
}

export const DEVICE_ID_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const SCREEN_LABELS: Record<AndroidDeviceKind, string[]> = {
  phone: ['主屏'],
  foldable: ['内屏', '外屏'],
  tablet: ['主屏'],
};

/** 返回问题列表，空数组表示通过 */
export function validateDevices(t: DeviceTable): string[] {
  const errs: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.updated ?? '')) errs.push('updated 要写成 YYYY-MM-DD');
  if (!Array.isArray(t.devices) || t.devices.length === 0) return [...errs, 'devices 为空'];
  const ids = new Set<string>();
  const thisYear = new Date().getFullYear();
  for (const d of t.devices) {
    const at = `${d.id ?? '?'}`;
    if (!DEVICE_ID_RE.test(d.id ?? '')) errs.push(`${at}：id 只能用小写字母、数字和单个下划线`);
    if (ids.has(d.id)) errs.push(`${at}：id 重复`);
    ids.add(d.id);
    if (!d.brand?.trim() || !d.model?.trim()) errs.push(`${at}：缺 brand 或 model`);
    if (!Number.isInteger(d.year) || d.year < 2015 || d.year > thisYear + 1) errs.push(`${at}：year 不合理`);
    if (!(d.kind in SCREEN_LABELS)) {
      errs.push(`${at}：kind 只能是 phone / foldable / tablet`);
      continue;
    }
    if (!/^https:\/\/\S+$/.test(d.source ?? '')) errs.push(`${at}：source 要写完整的 https 链接`);
    const labels = (d.screens ?? []).map((s) => s.label);
    if (labels.join() !== SCREEN_LABELS[d.kind].join()) {
      errs.push(`${at}：${d.kind} 的 screens 应依次为 ${SCREEN_LABELS[d.kind].join('、')}`);
      continue;
    }
    for (const s of d.screens) {
      const w = `${at} ${s.label}`;
      if (![s.width, s.height].every((n) => Number.isInteger(n) && n >= 240 && n <= 4096)) {
        errs.push(`${w}：分辨率要在 240–4096 之间的整数`);
        continue;
      }
      if (!(s.inches > 1 && s.inches < 20)) errs.push(`${w}：inches 不合理`);
      if (d.kind === 'phone' && s.width >= s.height) errs.push(`${w}：手机按竖屏写（width < height）`);
      if (d.kind === 'tablet' && s.width <= s.height) errs.push(`${w}：平板按横屏写（width > height）`);
      const calc = Math.hypot(s.width, s.height) / s.inches;
      if (!(s.ppi > 100 && s.ppi < 700)) errs.push(`${w}：ppi 不合理`);
      else if (Math.abs(calc - s.ppi) / s.ppi > 0.06) errs.push(`${w}：ppi ${s.ppi} 与尺寸、分辨率算出的 ${Math.round(calc)} 相差超过 6%`);
    }
  }
  return errs;
}

/** 界面里品牌的排列顺序；不在表里的品牌排在后面，按名字排 */
export const BRAND_ORDER = ['Google', '小米', 'Redmi', 'POCO', '华为', '荣耀', 'OPPO', '一加', 'realme', 'vivo', 'iQOO', '三星', '魅族', '努比亚', '红魔', '摩托罗拉', '联想'];

function brandRank(b: string): number {
  const i = BRAND_ORDER.indexOf(b);
  return i < 0 ? BRAND_ORDER.length : i;
}

/** 一款机型展开成预设：手机、平板一个；折叠屏内屏、外屏各一个。按品牌、年份新到旧排 */
export function presetsFrom(t: DeviceTable): AndroidPreset[] {
  const sorted = [...t.devices].sort(
    (a, b) => brandRank(a.brand) - brandRank(b.brand) || a.brand.localeCompare(b.brand, 'zh') || b.year - a.year,
  );
  const out: AndroidPreset[] = [];
  for (const d of sorted) {
    for (const s of d.screens) {
      const fold = d.kind === 'foldable';
      const id = fold ? `${d.id}_${s.label === '内屏' ? 'inner' : 'outer'}` : d.id;
      out.push({
        id,
        name: `${d.model}${fold ? ` ${s.label}` : ''}（${s.inches} 英寸）`,
        device: id,
        width: s.width,
        height: s.height,
        density: densityFor(s.ppi),
        brand: d.brand,
        model: d.model,
        kind: d.kind,
        screen: s.label,
        inches: s.inches,
        ppi: s.ppi,
        year: d.year,
      });
    }
  }
  return out;
}

export const DEVICE_TABLE = table as DeviceTable;
