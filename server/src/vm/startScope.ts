import { AsyncLocalStorage } from 'node:async_hooks';

// 普通交互会话沿用原策略。辅助任务显式建立作用域，重试、续接及下层租约只能收紧权限。
const scope = new AsyncLocalStorage<boolean>();
export const vmStartAllowed = () => scope.getStore() !== false;
export const auxiliaryStartAllowed = () => scope.getStore() === true;
export function withVmStart<T>(allow: boolean, run: () => T): T {
  return scope.run(allow && vmStartAllowed(), run);
}
