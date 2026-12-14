// 独立窗口面板注册表：新面板接入独立窗口时在这里登记一行（name → lazy 组件、标题、默认尺寸）。
// 同时记得把 `cz-popout-<name>` 登记到 client/src-tauri/src/titlebar.js 的 CARRY，切服务器时一并带走偏好。
import type { ComponentType } from 'react';
import { lazyRetry } from '../../core/lazyRetry';
import type { PanelWindowOptions } from './popout';

export interface PanelWindowOpenEvent {
  payload: unknown;
  seq: number;
}

export interface PanelWindowProps {
  /** 主窗口经 BroadcastChannel 发来 open(payload) 时递增 */
  initialSearch?: string;
  onTabChange?: (tab: string) => void;
  openEvent: PanelWindowOpenEvent | null;
  /** 放回应用内（已协调主窗口清偏好并打开内嵌面板） */
  onDock: () => void;
  /** 关闭独立窗口（不改偏好） */
  onClose: () => void;
}

export interface PanelWindowEntry {
  title: string;
  width: number;
  height: number;
  minWidth?: number;
  minHeight?: number;
  component: ComponentType<PanelWindowProps>;
}

export const PANEL_WINDOW_REGISTRY: Record<string, PanelWindowEntry> = {
  vault: {
    title: '保险箱',
    width: 1080,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    component: lazyRetry(
      () => import('../vault/hub/VaultHubWindowApp').then(m => ({ default: m.VaultHubWindowApp })),
      'vault-hub-window',
    ),
  },
  mail: {
    title: '邮件',
    width: 1100,
    height: 780,
    minWidth: 480,
    minHeight: 360,
    component: lazyRetry(
      () => import('../mail/MailWindowApp').then((m) => ({ default: m.MailWindowApp })),
      'mail-window-app',
    ),
  },
};

export function getPanelWindowEntry(name: string): PanelWindowEntry | null {
  return Object.prototype.hasOwnProperty.call(PANEL_WINDOW_REGISTRY, name) ? PANEL_WINDOW_REGISTRY[name] : null;
}

/** 从注册表取出打开窗口时的默认标题与尺寸选项，与调用方传入项合并 */
export function panelWindowDefaultOpts(name: string, extra?: PanelWindowOptions): PanelWindowOptions {
  const entry = getPanelWindowEntry(name);
  if (!entry) return extra ?? {};
  return {
    title: entry.title,
    width: entry.width,
    height: entry.height,
    minWidth: entry.minWidth,
    minHeight: entry.minHeight,
    ...extra,
  };
}
