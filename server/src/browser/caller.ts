// 浏览器调用方标识与信息登记：
// - 用户（主窗口 / 无标识外部调用）固定为 'main'
// - 主会话：sessionCallerOf(sessionId) = 's' + sha1 前 14 位十六进制，由 claude/manager.ts 注入 COSYEE_BROWSER_CALLER
// - 委派子代理：browserCallerOf(taskId)（任务级）或 newProcessCaller()（ACP / Codex 进程级）
// 每个非 main 调用方在 agent-browser 里走独立子会话（<身份会话>-c-<caller>），互不串页、互不作废 @eN 编号。
import crypto from 'node:crypto';

export const BROWSER_CALLER_ENV = 'COSYEE_BROWSER_CALLER';
/** 用户（主窗口）对应的调用方标识 */
export const USER_BROWSER_CALLER = 'main';
/** 子会话名 = <身份会话名>-c-<调用方>；包装脚本和面板都按这个约定找子会话 */
export const CHILD_INFIX = '-c-';

export type BrowserCallerKind = 'user' | 'session' | 'delegate';

export interface BrowserCallerInfo {
  caller: string;
  kind: BrowserCallerKind;
  sessionId?: string;
  conversationId?: string;
  parentCaller?: string;
  label: string;
}

export interface BrowserSessionLookup {
  /** 按会话 id 取当前标题（标题会变化，按需查询不缓存死） */
  titleOf: (sessionId: string) => string;
  /** 可选：列举已知主会话 id，供重启后按 caller 查主会话或按 sessionId 反查 caller */
  sessionIds?: () => Iterable<string>;
  /** 可选：列举正在运行（有活进程）的主会话 id，供面板「移交给…」列表使用，避免列出大量历史会话 */
  liveSessionIds?: () => Iterable<string>;
}

const SESSION_CALLER_RE = /^s[0-9a-f]{14}$/;

/** 主会话 id → 浏览器调用方标识：`s` + sha1 前 14 位十六进制 */
export function sessionCallerOf(sessionId: string): string {
  return `s${crypto.createHash('sha1').update(sessionId).digest('hex').slice(0, 14)}`;
}

/** 是否为主会话调用方标识 */
export function isSessionCaller(caller: string): boolean {
  return SESSION_CALLER_RE.test(caller);
}

/** 委派任务 id（conversation_id）→ 只含 [A-Za-z0-9_-]、≤24 字符的调用方标识；同一任务续聊得到同一个 */
export function browserCallerOf(taskId: string): string {
  if (/^[A-Za-z0-9_-]{1,24}$/.test(taskId)) return taskId;
  return `t${crypto.createHash('sha1').update(taskId).digest('hex').slice(0, 14)}`;
}

/** 注入到子进程环境里的变量（没有 taskId 不注入） */
export function browserCallerEnv(taskId: string | undefined): Record<string, string> {
  return taskId ? { [BROWSER_CALLER_ENV]: browserCallerOf(taskId) } : {};
}

/** 后端常驻进程（ACP / Codex）的进程级调用方标识：`p` + 10 位十六进制，满足 [A-Za-z0-9_-] 且 ≤24 字符 */
export function newProcessCaller(): string {
  return `p${crypto.randomBytes(5).toString('hex')}`;
}

interface CallerEntry {
  info: BrowserCallerInfo;
  token: symbol;
}

const callerRegistry = new Map<string, CallerEntry>();
let sessionLookup: BrowserSessionLookup | null = null;

/** server 启动时注入主会话标题与会话列表查询函数，避免标题缓存过时 */
export function setBrowserSessionLookup(lookup: BrowserSessionLookup | null): void {
  sessionLookup = lookup;
}

/** 登记调用方信息（同 caller 重复登记会覆盖并移至最新），返回本次登记的凭据供注销时核对代次 */
export function registerBrowserCaller(info: BrowserCallerInfo): symbol {
  const token = Symbol(info.caller || 'caller');
  if (!info.caller) return token;
  callerRegistry.delete(info.caller);
  callerRegistry.set(info.caller, { info: { ...info }, token });
  return token;
}

export function isBrowserCallerRegistration(caller: string, token?: symbol): boolean {
  return token !== undefined && callerRegistry.get(caller)?.token === token;
}

/** 注销调用方信息；传入 token 时只注销对应那次登记，避免旧一代误清新一代 */
export function unregisterBrowserCaller(caller: string | undefined, token?: symbol): boolean {
  if (!caller) return false;
  if (token !== undefined) {
    if (!isBrowserCallerRegistration(caller, token)) return false;
  }
  return callerRegistry.delete(caller);
}

/** 仅测试清理用：清空所有已登记的调用方信息 */
export function clearBrowserCallers(): void {
  callerRegistry.clear();
}

function resolveSessionTitle(sessionId: string, fallbackLabel?: string): string {
  try {
    const live = sessionLookup?.titleOf(sessionId)?.trim();
    if (live) return live;
  } catch { /* ignore */ }
  const fb = fallbackLabel?.trim();
  return fb || sessionId.slice(0, 8);
}

/** 查询调用方信息：'main' 恒返回用户；主会话动态取最新标题；未登记的主会话可按注入的会话列表按需反查 */
export function browserCallerInfo(caller: string): BrowserCallerInfo | null {
  if (!caller) return null;
  if (caller === USER_BROWSER_CALLER) {
    return { caller: USER_BROWSER_CALLER, kind: 'user', label: '用户' };
  }
  const entry = callerRegistry.get(caller);
  if (entry) {
    const reg = entry.info;
    if (reg.kind === 'session' && reg.sessionId) {
      return { ...reg, label: resolveSessionTitle(reg.sessionId, reg.label) };
    }
    return { ...reg };
  }
  if (isSessionCaller(caller) && sessionLookup?.sessionIds) {
    try {
      for (const sid of sessionLookup.sessionIds()) {
        if (sid && sessionCallerOf(sid) === caller) {
          return {
            caller,
            kind: 'session',
            sessionId: sid,
            label: resolveSessionTitle(sid),
          };
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

/** 反查：由主会话 sessionId 或委派 conversation_id 找到当前对应的 caller（供移交命令用） */
export function findBrowserCaller(id: string): string | null {
  if (!id) return null;
  // 1. 委派 conversationId 匹配：同一任务有进程级 caller 覆盖登记时，取最新登记的那个
  let convMatch: string | null = null;
  let sessionMatch: string | null = null;
  for (const { info } of callerRegistry.values()) {
    if (info.conversationId === id) convMatch = info.caller;
    if (info.kind === 'session' && info.sessionId === id) sessionMatch = info.caller;
  }
  if (convMatch) return convMatch;
  if (sessionMatch) return sessionMatch;
  // 2. 未显式登记的主会话：通过注入的会话查询确认存在后派生 caller
  if (sessionLookup) {
    try {
      if (sessionLookup.sessionIds) {
        for (const sid of sessionLookup.sessionIds()) {
          if (sid === id) return sessionCallerOf(id);
        }
      }
      if (sessionLookup.titleOf(id)?.trim()) {
        return sessionCallerOf(id);
      }
    } catch { /* ignore */ }
  }
  return null;
}

/** 列出当前已知的全部调用方（含注入查询里尚未显式登记的主会话） */
export function listBrowserCallers(): BrowserCallerInfo[] {
  const out = new Map<string, BrowserCallerInfo>();
  for (const [caller, { info }] of callerRegistry) {
    if (info.kind === 'session' && info.sessionId) {
      out.set(caller, { ...info, label: resolveSessionTitle(info.sessionId, info.label) });
    } else {
      out.set(caller, { ...info });
    }
  }
  if (sessionLookup?.sessionIds) {
    try {
      for (const sid of sessionLookup.sessionIds()) {
        if (!sid) continue;
        const caller = sessionCallerOf(sid);
        if (!out.has(caller)) {
          out.set(caller, {
            caller,
            kind: 'session',
            sessionId: sid,
            label: resolveSessionTitle(sid),
          });
        }
      }
    } catch { /* ignore */ }
  }
  return [...out.values()];
}

/** 列出面板可移交目标：用户 + 正在运行的主会话 + 活跃委派子代理（不列历史会话） */
export function listTransferTargets(): BrowserCallerInfo[] {
  const out = new Map<string, BrowserCallerInfo>();
  out.set(USER_BROWSER_CALLER, { caller: USER_BROWSER_CALLER, kind: 'user', label: '用户' });

  const liveSessions = sessionLookup?.liveSessionIds ? new Set<string>(sessionLookup.liveSessionIds()) : null;
  if (liveSessions) {
    for (const sid of liveSessions) {
      if (!sid) continue;
      const caller = sessionCallerOf(sid);
      const reg = callerRegistry.get(caller)?.info;
      out.set(caller, {
        caller,
        kind: 'session',
        sessionId: sid,
        label: resolveSessionTitle(sid, reg?.label),
      });
    }
  }

  // 活跃委派按 conversationId 去重（同一委派同时登记任务级和进程级 caller 时保留最新登记的那个）
  const delegatesByConv = new Map<string, BrowserCallerInfo>();
  const delegatesNoConv: BrowserCallerInfo[] = [];

  for (const [caller, { info }] of callerRegistry) {
    if (info.kind === 'session') {
      if (liveSessions && info.sessionId && !liveSessions.has(info.sessionId)) continue;
      if (!out.has(caller)) {
        out.set(caller, {
          ...info,
          label: info.sessionId ? resolveSessionTitle(info.sessionId, info.label) : info.label,
        });
      }
    } else if (info.kind === 'delegate') {
      if (info.conversationId) {
        delegatesByConv.set(info.conversationId, { ...info });
      } else {
        delegatesNoConv.push({ ...info });
      }
    }
  }

  for (const d of delegatesByConv.values()) out.set(d.caller, d);
  for (const d of delegatesNoConv) out.set(d.caller, d);
  return [...out.values()];
}

/** 把命令或面板里的目标参数解析为 caller（支持 user/main、parent、sessionId、conversationId、原始 caller） */
export function resolveTransferTarget(rawTarget: string, actorCaller?: string): string | null {
  const t = rawTarget.trim();
  if (!t) return null;
  if (t === 'user' || t === USER_BROWSER_CALLER) return USER_BROWSER_CALLER;
  if (t === 'parent') {
    if (!actorCaller) return null;
    const actor = browserCallerInfo(actorCaller);
    return actor?.parentCaller ?? null;
  }
  const byId = findBrowserCaller(t);
  if (byId) return byId;
  if (browserCallerInfo(t)) return t;
  return null;
}

let releaser: ((caller: string) => void | Promise<void>) | null = null;

/** server 启动时接上浏览器管理器；委派任务一轮运行结束时据此关掉该调用方的标签页和会话 */
export function setBrowserCallerReleaser(fn: ((caller: string) => void | Promise<void>) | null): void {
  releaser = fn;
}

/** 释放一个调用方的浏览器会话（尽力而为，永不抛错；若 releaser 异步则返回 Promise，便于调用方在释放后再注销登记） */
export function releaseBrowserCaller(taskId: string | undefined): Promise<void> | void {
  if (!taskId || !releaser) return;
  try {
    const res = releaser(browserCallerOf(taskId));
    if (res && typeof (res as PromiseLike<void>).then === 'function') {
      return Promise.resolve(res).catch(() => { /* 清理失败：空闲 1 小时后自己退出 */ });
    }
  } catch { /* ignore */ }
}

/** 释放一个已经是调用方标识的会话（进程级 caller：不再做 taskId 清洗；永不抛错） */
export function releaseBrowserCallerId(caller: string | undefined): Promise<void> | void {
  if (!caller || !releaser) return;
  try {
    const res = releaser(caller);
    if (res && typeof (res as PromiseLike<void>).then === 'function') {
      return Promise.resolve(res).catch(() => { /* 清理失败：空闲 1 小时后自己退出 */ });
    }
  } catch { /* ignore */ }
}
