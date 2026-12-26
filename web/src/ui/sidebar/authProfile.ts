// AI 账号官方授权使用的浏览器身份（profile）状态、事件总线与绑定记忆。
// - startAccountAuth(profile, kind)：从保险箱条目发起授权（默认 codex），优先在当前窗口派发；无接收方时（如独立隐私窗口）经 BroadcastChannel 转给主窗口。
// - AuthProfileProvider / useAuthProfile()：由统一管理页包住当前登录流程，供 LoginLinkActions 读取/切换/记录实际打开内置浏览器授权的身份。
// - 绑定记忆（localStorage 键 cz-account-auth-profiles）：仅在点击内置浏览器授权（opened）且官方登录成功（onDone）后按 `${family}:${accountId}` 记住，取消或失败不记忆；重新登录时按该绑定预选。
import { createContext, useCallback, useContext, useState } from 'react';
import type { AccountFamily, LoginFlowEvent, LoginFlowView } from '@cosyee/shared';

export const ACCOUNT_AUTH_EVENT = 'cosyee:account-auth';
export const ACCOUNT_AUTH_CHANNEL = 'cosyee-account-auth';
export const AUTH_PROFILES_STORAGE_KEY = 'cz-account-auth-profiles';

export type AccountAuthKind = 'login' | 'agy' | 'codex' | 'codebuddy' | 'kiro' | 'pi' | 'dsh';
export const DEFAULT_ACCOUNT_AUTH_KIND: AccountAuthKind = 'codex';

const ACCOUNT_AUTH_KINDS: ReadonlySet<string> = new Set<AccountAuthKind>([
  'login', 'agy', 'codex', 'codebuddy', 'kiro', 'pi', 'dsh',
]);

export function normalizeAccountAuthKind(raw: unknown): AccountAuthKind {
  return typeof raw === 'string' && ACCOUNT_AUTH_KINDS.has(raw)
    ? (raw as AccountAuthKind)
    : DEFAULT_ACCOUNT_AUTH_KIND;
}

export interface AccountAuthDetail {
  profile: string;
  kind: AccountAuthKind;
}

export interface AuthProfileState {
  profile: string;
  select: (id: string) => void;
  opened: (id: string) => void;
}

const AuthProfileContext = createContext<AuthProfileState | null>(null);

export const AuthProfileProvider = AuthProfileContext.Provider;

export function useAuthProfile(): AuthProfileState {
  const ctx = useContext(AuthProfileContext);
  const [local, setLocal] = useState('default');
  const select = useCallback((id: string) => {
    setLocal(id.trim() || 'default');
  }, []);
  const opened = useCallback((id: string) => {
    const clean = id.trim();
    if (clean) setLocal(clean);
  }, []);
  return ctx ?? { profile: local, select, opened };
}

/** 弹窗类型对应的账号家族（Claude 订阅 / API / Kiro 共用 claude 列表） */
export function authProfileFamily(kind: AccountAuthKind | 'api'): AccountFamily {
  if (kind === 'login' || kind === 'api' || kind === 'kiro') return 'claude';
  return kind;
}

/** 从保险箱条目发起 AI 账号授权：同窗口直接派发事件，无监听方（如独立面板窗口）则经 BroadcastChannel 转给主窗口 */
export function startAccountAuth(profile: string, kind: AccountAuthKind = DEFAULT_ACCOUNT_AUTH_KIND, forward = true): void {
  const clean = profile.trim();
  if (!clean || typeof window === 'undefined') return;
  const resolvedKind = normalizeAccountAuthKind(kind);
  const ev = new CustomEvent<AccountAuthDetail>(ACCOUNT_AUTH_EVENT, {
    detail: { profile: clean, kind: resolvedKind },
    cancelable: true,
  });
  window.dispatchEvent(ev);
  if (ev.defaultPrevented || !forward) return;
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const ch = new BroadcastChannel(ACCOUNT_AUTH_CHANNEL);
    ch.postMessage({ type: 'start', profile: clean, kind: resolvedKind });
    ch.close();
  } catch {
    /* 通道不可用时忽略 */
  }
}

/** 主窗口订阅跨窗口的账号授权请求（独立隐私窗口发来时转发给本窗口） */
export function listenAccountAuthChannel(
  onAuth: (profile: string, kind: AccountAuthKind) => void,
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  let ch: BroadcastChannel;
  try {
    ch = new BroadcastChannel(ACCOUNT_AUTH_CHANNEL);
  } catch {
    return () => {};
  }
  const onMessage = (e: MessageEvent) => {
    const d = e.data as { type?: unknown; profile?: unknown; kind?: unknown } | null;
    if (d?.type !== 'start' || typeof d.profile !== 'string') return;
    const clean = d.profile.trim();
    if (clean) onAuth(clean, normalizeAccountAuthKind(d.kind));
  };
  ch.addEventListener('message', onMessage);
  return () => {
    ch.removeEventListener('message', onMessage);
    ch.close();
  };
}

function bindingKey(family: AccountFamily, accountId: string): string {
  return `${family}:${accountId}`;
}

function readBindings(): Record<string, string> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(AUTH_PROFILES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function writeBindings(map: Record<string, string>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(AUTH_PROFILES_STORAGE_KEY);
    else localStorage.setItem(AUTH_PROFILES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* 隐私模式或存储不可用时忽略 */
  }
}

export function getAccountAuthProfile(family: AccountFamily, accountId: string): string | null {
  const id = accountId.trim();
  if (!id) return null;
  return readBindings()[bindingKey(family, id)] ?? null;
}

export function saveAccountAuthProfile(family: AccountFamily, accountId: string, profile: string): void {
  const id = accountId.trim();
  const clean = profile.trim();
  if (!id || !clean) return;
  const map = readBindings();
  map[bindingKey(family, id)] = clean;
  writeBindings(map);
}

// 登录可在关窗后完成；只暂存实际打开过的流程，不把地址、身份候选或未完成绑定写入存储。
const openedProfiles = new Map<string, { profile: string }>();
export function markProfileOpened(flowId: string, profile: string) {
  openedProfiles.set(flowId, { profile });
  if (openedProfiles.size > 64) openedProfiles.delete(openedProfiles.keys().next().value!);
}

// 列表不含终态。仅对曾打开过浏览器的流程补读详情，分批限制重连并发。
export async function recoverProfileBindings(getLogin: (id: string) => Promise<LoginFlowView | null>) {
  const ids = [...openedProfiles];
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(ids.slice(i, i + 4).map(async ([id, pending]) => {
      if (openedProfiles.get(id) !== pending) return;
      try {
        const flow = await getLogin(id);
        if (openedProfiles.get(id) !== pending) return;
        if (!flow) discardProfileBinding(id);
        else if (flow.flowId === id) finishProfileBinding(flow);
      } catch { /* 暂时不可达时保留，等待广播或下次重连。 */ }
    }));
  }
}

export function clearPendingProfiles() {
  openedProfiles.clear();
}

export function discardProfileBinding(flowId: string) {
  openedProfiles.delete(flowId);
}

export function finishProfileBinding(flow: Pick<LoginFlowEvent, 'flowId' | 'status' | 'family' | 'accountId' | 'route'>) {
  const profile = openedProfiles.get(flow.flowId)?.profile;
  if (!profile || (flow.status !== 'done' && flow.status !== 'failed')) return;
  openedProfiles.delete(flow.flowId);
  if (flow.status === 'done' && flow.accountId && flow.route.place === 'host') {
    saveAccountAuthProfile(flow.family, flow.accountId, profile);
  }
}

export function clearAccountAuthProfile(family: AccountFamily, accountId: string): void {
  const id = accountId.trim();
  if (!id) return;
  const map = readBindings();
  const k = bindingKey(family, id);
  if (!(k in map)) return;
  delete map[k];
  writeBindings(map);
}
