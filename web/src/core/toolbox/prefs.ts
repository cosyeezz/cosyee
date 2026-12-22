// 顶栏工具箱布局（按设备存 localStorage）。
// topbar：放在顶栏的工具，按显示顺序；menu：工具箱格子里的顺序（含全部工具，渲染时跳过已在顶栏的）。
// 每个工具只出现在一处：拖到工具箱上方托盘 = 放进顶栏，拖回格子 = 取下。
// 默认：桌面端保险箱、浏览器和语音用量在顶栏；手机端（≤600px）默认都收进工具箱。
// 旧存档（cz-toolbox，每个工具一个布尔值）读到时按默认顺序迁移。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMediaQuery } from '../../ui/layout/useMediaQuery';

type LegacyToolId = 'twofa' | 'mail' | 'login';
type CurrentToolId = 'vault' | 'browser' | 'checkin' | 'tailnet' | 'speech' | 'files' | 'design' | 'collab' | 'android' | 'address' | 'tasks' | 'chromeext';

// MainApp 的旧面板仍使用这些 ID，工具箱只登记当前入口。
export type OptionalTool = 'usage' | 'health';
export type ToolboxToolId = CurrentToolId | LegacyToolId | OptionalTool;

export const TOOLBOX_TOOL_IDS: readonly CurrentToolId[] = ['vault', 'browser', 'checkin', 'tailnet', 'speech', 'files', 'design', 'collab', 'android', 'address', 'tasks', 'chromeext'];

/** 顶栏最多放几个工具（旧存档超出时保留，只是不能再加） */
export const TOOLBOX_MAX_TOPBAR = 5;

export type ToolboxPlacement = Record<CurrentToolId, boolean> & Partial<Record<LegacyToolId | OptionalTool, boolean>>;

export interface ToolboxLayout {
  topbar: ToolboxToolId[];
  menu: ToolboxToolId[];
}

/** 旧版存档键：每个工具一个布尔值 */
export const TOOLBOX_STORAGE_KEY = 'cz-toolbox';
export const TOOLBOX_LAYOUT_KEY = 'cz-toolbox-layout';
export const TOOLBOX_MOBILE_QUERY = '(max-width: 600px)';

const isToolId = (v: unknown): v is ToolboxToolId => v === 'usage' || v === 'health' || (typeof v === 'string' && (TOOLBOX_TOOL_IDS as readonly string[]).includes(v));

export function defaultToolboxLayout(mobile: boolean): ToolboxLayout {
  return { topbar: mobile ? [] : ['vault', 'browser', 'speech'], menu: [...TOOLBOX_TOOL_IDS] };
}

export function placementOf(layout: ToolboxLayout): ToolboxPlacement {
  const out = Object.fromEntries(TOOLBOX_TOOL_IDS.map((id) => [id, false])) as ToolboxPlacement;
  for (const id of layout.topbar) out[id] = true;
  return out;
}

/** 去重、去掉未知 id、补齐缺失的工具（新加的工具排到格子末尾） */
export function normalizeToolboxLayout(raw: { topbar?: unknown; menu?: unknown }): ToolboxLayout {
  const uniq = (list: unknown): ToolboxToolId[] => {
    const out: ToolboxToolId[] = [];
    if (Array.isArray(list)) for (const v of list) {
      const id = v === 'twofa' || v === 'mail' || v === 'login' ? 'vault' : v;
      if (isToolId(id) && !out.includes(id)) out.push(id);
    }
    return out;
  };
  const topbar = uniq(raw.topbar);
  const menu = uniq(raw.menu);
  for (const id of TOOLBOX_TOOL_IDS) if (!menu.includes(id)) menu.push(id);
  return { topbar, menu };
}

export function readSavedToolboxLayout(): ToolboxLayout | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(TOOLBOX_LAYOUT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { topbar?: unknown; menu?: unknown } | null;
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.topbar)) return normalizeToolboxLayout(parsed);
    }
    // 迁移旧存档：顶栏顺序按工具默认顺序
    const old = localStorage.getItem(TOOLBOX_STORAGE_KEY);
    if (!old) return null;
    const p = JSON.parse(old) as Partial<Record<ToolboxToolId, unknown>> | null;
    if (!p || typeof p !== 'object') return null;
    const flags = [p.vault, p.twofa, p.mail, p.login];
    if (!flags.some((flag) => typeof flag === 'boolean')) return null;
    p.vault = flags.includes(true);
    const desktop = placementOf(defaultToolboxLayout(false));
    const topbar = TOOLBOX_TOOL_IDS.filter((id) => (typeof p[id] === 'boolean' ? p[id] : desktop[id]));
    return { topbar, menu: [...TOOLBOX_TOOL_IDS] };
  } catch {
    return null;
  }
}

export function writeSavedToolboxLayout(layout: ToolboxLayout): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(TOOLBOX_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // 隐私模式或配额受限时静默忽略
  }
}

/** 订阅工具箱布局：未显式保存时随视口宽（≤600px）切换默认值，一旦调整即持久化到 localStorage */
export function useToolboxLayout(usage = false, health = false): {
  layout: ToolboxLayout;
  placement: ToolboxPlacement;
  setLayout: (next: ToolboxLayout) => void;
} {
  const mobile = useMediaQuery(TOOLBOX_MOBILE_QUERY);
  const [saved, setSaved] = useState<ToolboxLayout | null>(() => readSavedToolboxLayout());

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === TOOLBOX_LAYOUT_KEY || e.key === TOOLBOX_STORAGE_KEY) setSaved(readSavedToolboxLayout());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const layout = useMemo(() => {
    const raw = saved ?? defaultToolboxLayout(mobile);
    const visible = (id: ToolboxToolId) => id === 'usage' ? usage : id === 'health' ? health : true;
    const menu = raw.menu.filter(visible);
    for (const id of ['usage', 'health'] as const) if (visible(id) && !menu.includes(id)) menu.push(id);
    return { menu, topbar: raw.topbar.filter(visible) };
  }, [saved, mobile, usage, health]);
  const placement = useMemo(() => placementOf(layout), [layout]);

  const setLayout = useCallback((next: ToolboxLayout) => {
    const n = normalizeToolboxLayout(next);
    // 临时关闭的工具不占格子，但调整其他工具时保留它的存档位置。
    for (const zone of ['menu', 'topbar'] as const) {
      saved?.[zone].forEach((id, index) => {
        if (!layout.menu.includes(id) && !n[zone].includes(id)) n[zone].splice(index, 0, id);
      });
    }
    writeSavedToolboxLayout(n);
    setSaved(n);
  }, [layout, saved]);

  return { layout, placement, setLayout };
}
