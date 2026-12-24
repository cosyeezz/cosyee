import { AsyncLocalStorage } from 'node:async_hooks';

// 宿主取消可能先从 runTurn 发出 interrupt，也可能由 closeOnce 发出；只匹配本次要关闭的委派。
export const piCancelClose = new AsyncLocalStorage<string>();
