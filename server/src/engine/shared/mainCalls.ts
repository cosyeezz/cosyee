import type { DriverStart, DriverEvent } from '../contract.js';

/** 仅进程内传给本次 driver，浅复制保留，不经 JSON、事件或启动环境。 */
export const mainCalls = Symbol('mainCalls');
/** 只撤销授权，不代表驱动进程已退出。 */
export const retireCalls = Symbol('retireCalls');
export interface MainCalls {
  observe(message: unknown): void;
  run<T>(request: unknown, signal: AbortSignal, invoke: () => Promise<T>): Promise<T | undefined>;
}
export type BoundStart = DriverStart & { [retireCalls]?: () => void; [mainCalls]?: (start: Extract<DriverEvent, { kind: 'turn.start' }>['data']) => MainCalls | undefined };
