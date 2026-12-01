// 顶栏工具箱放置设置（按设备存 localStorage）。
// 两步验证、内置浏览器、每日签到三项每项可选「放顶栏 / 收进工具箱」；
// 默认：桌面端两步验证和浏览器在顶栏、签到在工具箱；手机端（≤600px）三项默认都收进工具箱。
import { useCallback, useEffect, useState } from 'react';
import { useMediaQuery } from '../../ui/layout/useMediaQuery';

export type ToolboxToolId = 'twofa' | 'browser' | 'checkin';

export type ToolboxPlacement = Record<ToolboxToolId, boolean>;

export const TOOLBOX_STORAGE_KEY = 'cz-toolbox';
export const TOOLBOX_MOBILE_QUERY = '(max-width: 600px)';

export function defaultToolboxPlacement(mobile: boolean): ToolboxPlacement {
  if (mobile) {
    return { twofa: false, browser: false, checkin: false };
  }
  return { twofa: true, browser: true, checkin: false };
}

export function readSavedToolboxPlacement(): ToolboxPlacement | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(TOOLBOX_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Record<ToolboxToolId, unknown>>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (
      typeof parsed.twofa === 'boolean' &&
      typeof parsed.browser === 'boolean' &&
      typeof parsed.checkin === 'boolean'
    ) {
      return {
        twofa: parsed.twofa,
        browser: parsed.browser,
        checkin: parsed.checkin,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeSavedToolboxPlacement(placement: ToolboxPlacement): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(TOOLBOX_STORAGE_KEY, JSON.stringify(placement));
  } catch {
    // 隐私模式或配额受限时静默忽略
  }
}

/** 订阅顶栏工具箱放置设置：未显式保存时随视口宽（≤600px）切换默认值，一旦切换即持久化到 localStorage */
export function useToolboxPlacement(): [
  ToolboxPlacement,
  (id: ToolboxToolId, inTopbar: boolean) => void,
] {
  const mobile = useMediaQuery(TOOLBOX_MOBILE_QUERY);
  const [saved, setSaved] = useState<ToolboxPlacement | null>(() => readSavedToolboxPlacement());

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === TOOLBOX_STORAGE_KEY) {
        setSaved(readSavedToolboxPlacement());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const placement = saved ?? defaultToolboxPlacement(mobile);

  const setToolInTopbar = useCallback(
    (id: ToolboxToolId, inTopbar: boolean) => {
      setSaved((prev) => {
        const base = prev ?? defaultToolboxPlacement(mobile);
        const next: ToolboxPlacement = { ...base, [id]: inTopbar };
        writeSavedToolboxPlacement(next);
        return next;
      });
    },
    [mobile],
  );

  return [placement, setToolInTopbar];
}
