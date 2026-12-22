// 大结果截短的设置。页面只放开关和门槛，其余只在 <dataHome>/tool-results.json 里改。
import fs from 'node:fs';
import { readTextOrNull, writeTextAtomicSync } from '../notes/files.js';

export interface ToolResultSettings {
  enabled: boolean;
  /** 估算 Token 超过它才截短 */
  thresholdTokens: number;
  headTokens: number;
  tailTokens: number;
  /** 错误行和汇总行最多列几条、合计多少 Token */
  keyLines: number;
  keyTokens: number;
  /** 扫描错误行的时限，超过就只返回头尾和编号 */
  scanMs: number;
  recallTokens: number;
  recallTotalTokens: number;
  subagentRecallTokens: number;
  searchMs: number;
  retentionDays: number;
}

type NumericKey = Exclude<keyof ToolResultSettings, 'enabled'>;

/** 键 → [默认值, 下限, 上限] */
const numbers: Record<NumericKey, readonly [number, number, number]> = {
  thresholdTokens: [3_000, 2_000, 100_000],
  headTokens: [250, 50, 10_000],
  tailTokens: [750, 50, 20_000],
  keyLines: [20, 0, 200],
  keyTokens: [500, 0, 10_000],
  scanMs: [200, 10, 5_000],
  recallTokens: [1_000, 1_000, 50_000],
  recallTotalTokens: [4_000, 1_000, 200_000],
  subagentRecallTokens: [10_000, 1_000, 50_000],
  searchMs: [3_000, 100, 30_000],
  retentionDays: [30, 1, 365],
};

export const THRESHOLD_MIN = numbers.thresholdTokens[1];
export const THRESHOLD_MAX = numbers.thresholdTokens[2];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** 缺省、类型不对或越界的键取默认值 */
export function sanitizeSettings(value: unknown): ToolResultSettings {
  const raw = record(value) ?? {};
  const result = { enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true } as ToolResultSettings;
  for (const [key, [fallback, min, max]] of Object.entries(numbers) as [NumericKey, readonly [number, number, number]][]) {
    const n = raw[key];
    result[key] = typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : fallback;
  }
  return result;
}

export interface SettingsPatch { enabled?: boolean; thresholdTokens?: number }

/** 校验页面提交的修改；不合法返回 null */
export function parsePatch(value: unknown): SettingsPatch | null {
  const raw = record(value);
  if (!raw) return null;
  const patch: SettingsPatch = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return null;
    patch.enabled = raw.enabled;
  }
  if (raw.thresholdTokens !== undefined) {
    const n = raw.thresholdTokens;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < THRESHOLD_MIN || n > THRESHOLD_MAX) return null;
    patch.thresholdTokens = n;
  }
  return Object.keys(patch).length ? patch : null;
}

export class SettingsFile {
  private cached?: { stamp: string; value: ToolResultSettings };
  constructor(private readonly file: string) {}

  /** 手工改过文件后不用重启 */
  get(): ToolResultSettings {
    let stamp = '';
    try {
      const stat = fs.statSync(this.file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch { /* 没有文件就用默认值 */ }
    if (this.cached?.stamp !== stamp) this.cached = { stamp, value: sanitizeSettings(stamp ? this.read() : null) };
    return this.cached.value;
  }

  update(patch: SettingsPatch): ToolResultSettings {
    const current = this.read();
    if (!current && fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.bad`);
    writeTextAtomicSync(this.file, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`);
    this.cached = undefined;
    return this.get();
  }

  private read(): Record<string, unknown> | null {
    try {
      return record(JSON.parse((readTextOrNull(this.file) ?? '').replace(/^\uFEFF/, '')));
    } catch {
      return null;
    }
  }
}
