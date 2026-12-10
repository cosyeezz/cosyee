// 通用加密存储 vault 的前端状态：全局单例，首个订阅者挂载时拉取一次，
// 之后靠 WS { t: 'vault.changed' } 与断线重连刷新。侧栏头像、账户菜单、2FA 同步卡片共用。
import { useSyncExternalStore } from 'react';
import type { VaultStatus } from '@cosyee/shared';
import { api, socket } from '../api';

let current: VaultStatus | null = null;
const listeners = new Set<() => void>();
let offSocket: (() => void) | null = null;
let seq = 0;

function emit() {
  for (const l of listeners) l();
}

/** 用接口返回的最新状态覆盖（启用、加入、同步等操作直接回传状态） */
export function setVaultStatus(next: VaultStatus) {
  current = next;
  emit();
}

/** 重新拉取状态；失败时保留旧值（服务端没有 vault 模块时一直是 null） */
export async function refreshVault(): Promise<VaultStatus | null> {
  const my = ++seq;
  try {
    const s = await api.vaultStatus();
    if (my === seq) setVaultStatus(s);
    return s;
  } catch {
    return current;
  }
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1) {
    void refreshVault();
    const offMsg = socket.on((m) => {
      if ((m as { t?: string })?.t === 'vault.changed') void refreshVault();
    });
    const offRe = socket.onReconnect(() => void refreshVault());
    offSocket = () => {
      offMsg();
      offRe();
    };
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      offSocket?.();
      offSocket = null;
    }
  };
}

export function useVaultStatus(): VaultStatus | null {
  return useSyncExternalStore(subscribe, () => current);
}

/** 测试与预览页用：直接放入一个状态并阻止网络刷新覆盖 */
export function __setVaultStatusForTest(next: VaultStatus | null) {
  seq++;
  current = next;
  emit();
}

// 「打开保险箱对话框」的全局请求：账户菜单、告警提示、2FA 同步卡片都能打开，对话框由主界面常驻的 VaultHost 渲染
const openers = new Set<() => void>();
export function openVaultDialog() {
  for (const o of openers) o();
}
export function onOpenVaultDialog(fn: () => void): () => void {
  openers.add(fn);
  return () => openers.delete(fn);
}
