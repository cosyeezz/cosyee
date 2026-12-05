// 委派子代理使用内置浏览器时的「调用方」标识：每个委派任务一个独立的 agent-browser 会话（附着同一个 Chrome、--pin-tab 绑定自己的标签页），
// 避免并行子代理共用一个活动标签页和一份 @eN ref 表。包装脚本读环境变量 COSYEE_BROWSER_CALLER，没有（主会话）就走共享会话。
import crypto from 'node:crypto';

export const BROWSER_CALLER_ENV = 'COSYEE_BROWSER_CALLER';
/** 子会话名 = <身份会话名>-c-<调用方>；包装脚本和面板都按这个约定找子会话 */
export const CHILD_INFIX = '-c-';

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

let releaser: ((caller: string) => void | Promise<void>) | null = null;

/** server 启动时接上浏览器管理器；委派任务一轮运行结束时据此关掉该调用方的标签页和会话 */
export function setBrowserCallerReleaser(fn: ((caller: string) => void | Promise<void>) | null): void {
  releaser = fn;
}

/** 释放一个调用方的浏览器会话（尽力而为，永不抛错） */
export function releaseBrowserCaller(taskId: string | undefined): void {
  if (!taskId || !releaser) return;
  try {
    void Promise.resolve(releaser(browserCallerOf(taskId))).catch(() => { /* 清理失败：空闲 1 小时后自己退出 */ });
  } catch { /* ignore */ }
}

/** 释放一个已经是调用方标识的会话（进程级 caller：不再做 taskId 清洗；永不抛错） */
export function releaseBrowserCallerId(caller: string | undefined): void {
  if (!caller || !releaser) return;
  try {
    void Promise.resolve(releaser(caller)).catch(() => { /* 清理失败：空闲 1 小时后自己退出 */ });
  } catch { /* ignore */ }
}
