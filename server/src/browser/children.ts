// 浏览器页签的 CDP 原始数据解析（pagesOf / targetInfosOf）。
// 页签归属已迁至 ownership.ts（TabOwnership）；本文件仅保留类型定义与 CDP Target 解析辅助函数。
import { TARGET_ID } from './marks.js';

export interface RawTab {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
}

export interface ChildTab extends RawTab {
  session: string;
  caller: string;
}

export interface TargetInfo {
  targetId: string;
  url: string;
  title: string;
  openerId?: string;
}

/** tab list / Target.getTargets 里的页面（type 为 page） */
export function pagesOf(raw: unknown): RawTab[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((t) => t && t.type === 'page' && typeof t.targetId === 'string' && TARGET_ID.test(t.targetId))
    .map((t) => ({
      targetId: String(t.targetId),
      url: typeof t.url === 'string' ? t.url : '',
      title: typeof t.title === 'string' ? t.title : '',
      active: t.active === true,
    }));
}

export function targetInfosOf(raw: unknown): TargetInfo[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((t) => t && t.type === 'page' && typeof t.targetId === 'string' && TARGET_ID.test(t.targetId))
    .map((t) => ({
      targetId: String(t.targetId),
      url: typeof t.url === 'string' ? t.url : '',
      title: typeof t.title === 'string' ? t.title : '',
      ...(typeof t.openerId === 'string' && t.openerId ? { openerId: t.openerId } : {}),
    }));
}
