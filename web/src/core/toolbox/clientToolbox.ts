// 桌面客户端外壳工具箱注册桥接（window.__cosyeeToolbox）：
// 当客户端标题栏提供 version >= 1 的 __cosyeeToolbox 接口时，网页一次性登记全部工具并同步打开态与提示点，
// 不再挂载网页版 ToolboxMenu，也不再派发旧版 cosyee:toolbox-state。
import { createElement, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Icon, type IconName } from '../../ui/icons/Icon';
import { defaultToolboxLayout, normalizeToolboxLayout, type ToolboxLayout, type ToolboxPlacement, type ToolboxToolId } from './prefs';
import { TOOL_DEFS, OPTIONAL_TOOLS } from './registry';

const DEFAULT_DESKTOP_TOPBAR: ReadonlySet<ToolboxToolId> = new Set(defaultToolboxLayout(false).topbar);
const iconHtmlCache = new Map<IconName, string>();

export function getClientToolbox(
  win: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): CosyeeToolboxBridge | null {
  const tb = win?.__cosyeeToolbox;
  if (!tb || typeof tb.version !== 'number' || tb.version < 1) return null;
  if (typeof tb.register !== 'function' || typeof tb.setState !== 'function') return null;
  return tb;
}

export function hasClientToolbox(win?: Window): boolean {
  return getClientToolbox(win) !== null;
}

/** 通过 createRoot + flushSync 将 <Icon size={16}/> 渲染到游离 div 提取 <svg> 外层 HTML，结果按图标名缓存 */
export function renderToolIconSvg(name: IconName): string {
  const cached = iconHtmlCache.get(name);
  if (cached !== undefined) return cached;
  if (typeof document === 'undefined') return '';
  const div = document.createElement('div');
  const root = createRoot(div);
  try {
    flushSync(() => {
      root.render(createElement(Icon, { name, size: 16 }));
    });
    const svg = div.querySelector('svg');
    const html = svg ? svg.outerHTML : '';
    if (html) iconHtmlCache.set(name, html);
    return html;
  } finally {
    root.unmount();
  }
}

export function buildClientToolDescs(onSelect: (id: ToolboxToolId) => void, menu: ToolboxToolId[] = []): CosyeeToolboxToolDesc[] {
  return [...TOOL_DEFS, ...OPTIONAL_TOOLS.filter(t => menu.includes(t.id))].map((t) => ({
    id: t.id,
    label: t.name,
    icon: renderToolIconSvg(t.iconName),
    onSelect: () => onSelect(t.id),
    defaultTopbar: DEFAULT_DESKTOP_TOPBAR.has(t.id),
  }));
}

export interface ClientToolboxSyncOptions {
  initialLayout: ToolboxLayout;
  onSelectTool: (id: ToolboxToolId) => void;
  active: ToolboxPlacement;
  checkinDot: boolean;
  speechDot: boolean;
}

/**
 * 检测客户端工具箱模式；启用时自动登记全部工具并同步各工具的打开态和提示点。
 * 返回是否处于客户端工具箱模式。
 */
export function useClientToolbox(opts: ClientToolboxSyncOptions): boolean {
  const [enabled] = useState(() => hasClientToolbox());
  const [registered, setRegistered] = useState<CosyeeToolboxToolDesc[]>([]);
  const usage = opts.initialLayout.menu.includes('usage');
  const health = opts.initialLayout.menu.includes('health');
  const onSelectRef = useRef(opts.onSelectTool);
  onSelectRef.current = opts.onSelectTool;
  const initialLayoutRef = useRef(opts.initialLayout);
  initialLayoutRef.current = opts.initialLayout;
  const prevStateRef = useRef<Partial<Record<ToolboxToolId, { active: boolean; dot: 'warn' | 'info' | null }>>>({});

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const tb = getClientToolbox();
      if (!tb) return;
      const init = initialLayoutRef.current;
      const tools = buildClientToolDescs((id) => onSelectRef.current(id), init.menu);
      tb.register(tools, { initialLayout: normalizeToolboxLayout(init) });
      prevStateRef.current = {};
      setRegistered(tools);
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, usage, health]);

  const { active, checkinDot, speechDot } = opts;
  useEffect(() => {
    if (!enabled || !registered.length) return;
    const tb = getClientToolbox();
    if (!tb) return;
    for (const t of registered) {
      const id = t.id as ToolboxToolId;
      const isActive = id === 'vault' ? !!(active.vault || active.twofa || active.mail || active.login) : !!active[id];
      const dot: 'warn' | 'info' | null =
        id === 'checkin'
          ? (checkinDot ? 'warn' : null)
          : id === 'speech'
            ? (speechDot ? 'warn' : null)
            : null;
      const prev = prevStateRef.current[id];
      const changed = prev ? (prev.active !== isActive || prev.dot !== dot) : (isActive || dot !== null);
      prevStateRef.current[id] = { active: isActive, dot };
      if (!changed) continue;
      if (id === 'checkin' || id === 'speech') {
        tb.setState(id, { active: isActive, dot });
      } else {
        tb.setState(id, { active: isActive });
      }
    }
  }, [
    enabled,
    registered,
    active.twofa,
    active.vault,
    active.browser,
    active.checkin,
    active.tailnet,
    active.speech,
    active.files,
    active.design,
    active.collab,
    active.android,
    active.mail,
    active.address,
    active.tasks,
    active.login,
    active.chromeext,
    active.usage,
    active.health,
    checkinDot,
    speechDot,
  ]);

  return enabled;
}
