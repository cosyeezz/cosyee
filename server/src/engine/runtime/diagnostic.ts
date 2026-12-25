import { AsyncLocalStorage } from 'node:async_hooks';

export interface TestingAccountRef {
  type: string;
  accountId: string;
}

const testingStore = new AsyncLocalStorage<TestingAccountRef>();

/** 仅账号连通性测试使用：在当前异步链中放行停用账号（未登录、网络、CLI 检查照旧）。 */
export function testingAccount<T>(ref: TestingAccountRef, fn: () => T): T {
  return testingStore.run({ type: ref.type, accountId: ref.accountId }, fn);
}

export function isTesting(type: string, accountId: string): boolean {
  const current = testingStore.getStore();
  return !!current && current.type === type && current.accountId === accountId;
}
