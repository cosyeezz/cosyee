// 2FA 存储接口与公共校验辅助（TwoFaDb 与 VaultTwoFaStore 共用）
import { HttpError } from '../workspaces.js';
import type { ParsedImportEntry } from './totp.js';
import {
  TWOFA_TAG_COLORS,
  type TwoFaEntry,
  type TwoFaGroup,
  type TwoFaSnapshot,
  type TwoFaTag,
  type TwoFaTagColor,
  type TwoFaUsage,
} from './types.js';

/** 条目手动排序的默认步长 */
export const ENTRY_SORT_STEP = 1024;

/** 导入去重键：同 secret + issuer + account 视为重复（正式导入与预览共用） */
export function twoFaDedupKey(e: { secret: string; issuer: string; account: string }): string {
  return `${e.secret}\0${e.issuer}\0${e.account}`;
}

export function parseTwoFaVersion(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, '缺少或非法的 version');
  return n;
}

export function parseTwoFaTagColor(raw: unknown): TwoFaTagColor {
  if (raw === undefined || raw === null || raw === '') return 'slate';
  if (typeof raw === 'string' && (TWOFA_TAG_COLORS as readonly string[]).includes(raw)) {
    return raw as TwoFaTagColor;
  }
  throw new HttpError(400, `不支持的标签颜色：${String(raw)}`);
}

export function parseTwoFaRequiredString(raw: unknown, label: string, maxLen: number): string {
  if (typeof raw !== 'string') throw new HttpError(400, `缺少 ${label}`);
  const s = raw.trim();
  if (!s) throw new HttpError(400, `${label} 不能为空`);
  if (s.length > maxLen) throw new HttpError(400, `${label} 不能超过 ${maxLen} 个字符`);
  return s;
}

export function parseTwoFaOptionalString(raw: unknown, label: string, maxLen: number): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new HttpError(400, `${label} 必须是字符串`);
  const s = raw.trim();
  if (s.length > maxLen) throw new HttpError(400, `${label} 不能超过 ${maxLen} 个字符`);
  return s;
}

/** 2FA 持久化存储接口：旧实现为 TwoFaDb（SQLite），新实现为 VaultTwoFaStore（加密 vault） */
export interface TwoFaStore {
  listEntries(): TwoFaEntry[];
  getEntry(id: string): TwoFaEntry | null;
  listGroups(): TwoFaGroup[];
  listTags(): TwoFaTag[];
  getUsageMap(): Record<string, TwoFaUsage>;
  hasAnyData(): boolean;

  createEntry(input: Record<string, unknown>): TwoFaEntry;
  updateEntry(id: string, input: Record<string, unknown>): TwoFaEntry;
  deleteEntry(id: string, rawVersion: unknown): void;

  createGroup(input: Record<string, unknown>): TwoFaGroup;
  updateGroup(id: string, input: Record<string, unknown>): TwoFaGroup;
  deleteGroup(id: string, mode: unknown, rawVersion: unknown): void;

  createTag(input: Record<string, unknown>): TwoFaTag;
  updateTag(id: string, input: Record<string, unknown>): TwoFaTag;
  deleteTag(id: string, rawVersion: unknown): void;

  bumpUsage(entryId: string): TwoFaUsage;
  previewImport(parsedEntries: readonly ParsedImportEntry[]): Array<{ duplicate: boolean; duplicateOf?: string }>;
  importEntries(
    parsedEntries: readonly ParsedImportEntry[],
    opts?: { groupId?: string | null; tags?: unknown; exclude?: ReadonlySet<number> },
  ): { added: number; skipped: number };
  exportSnapshot(): TwoFaSnapshot;
}
