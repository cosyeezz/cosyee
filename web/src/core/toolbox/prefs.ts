// 顶栏工具箱放置设置（按设备存 localStorage）。
// 每个工具可选「放顶栏 / 收进工具箱」；
// 默认：桌面端两步验证、浏览器和语音用量在顶栏、其余在工具箱；手机端（≤600px）默认都收进工具箱。
// 旧存档缺新工具的字段时取默认值。
import { useCallback, useEffect, useState } from 'react';
import { useMediaQuery } from '../../ui/layout/useMediaQuery';

export type ToolboxToolId = 'twofa' | 'browser' | 'checkin' | 'tailnet' | 'speech' | 'files' | 'design' | 'collab' | 'android';

const TOOL_IDS: readonly ToolboxToolId[] = ['twofa', 'browser', 'checkin', 'tailnet', 'speech', 'files', 'design', 'collab', 'android'];

export type ToolboxPlacement = Record<ToolboxToolId, boolean>;

export const TOOLBOX_STORAGE_KEY = 'cz-toolbox';
export const TOOLBOX_MOBILE_QUERY = '(max-width: 600px)';

export function defaultToolboxPlacement(mobile: boolean): ToolboxPlacement {
  if (mobile) {
    return { twofa: false, browser: false, checkin: false, tailnet: false, speech: false, files: false, design: false, collab: false, android: false };
  }
  return { twofa: true, browser: true, checkin: false, tailnet: false, speech: true, files: false, design: false, collab: false, android: false };
}

export function readSavedToolboxPlacement(): ToolboxPlacement | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(TOOLBOX_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Record<ToolboxToolId, unknown>>;
    if (!parsed || typeof parsed !== 'object') return null;
    // 最早的三项必须齐全才认这份存档；后加的工具缺字段时取桌面端默认值
    if (typeof parsed.twofa !== 'boolean' || typeof parsed.browser !== 'boolean' || typeof parsed.checkin !== 'boolean') return null;
    const base = defaultToolboxPlacement(false);
    const out = { ...base };
    for (const id of TOOL_IDS) {
      const v = parsed[id];
      if (typeof v === 'boolean') out[id] = v;
    }
    return out;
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
