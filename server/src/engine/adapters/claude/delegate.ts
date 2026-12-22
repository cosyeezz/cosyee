import { AsyncLocalStorage } from 'node:async_hooks';
import type { EngineModel } from '@cosyee/shared';
import type { DriverProcess, DriverStart } from '../../contract.js';
import type { Json } from './resources.js';

// 仅在宿主本次调用链上传递，不把任务回调、账号租约或诊断写进会话。
export interface DelegateLaunch {
  accountId: string;
  parentSessionId?: string;
  taskId?: string;
  sessionId?: string;
  /** 原样交给命令行的模型名；空表示不传，由命令行自己选默认。 */
  model?: string;
  models?(): Promise<EngineModel[]>;
  acquire?(): { release(): void } | null;
  started?(proc: DriverProcess, spec: DriverStart): (msg: Json) => void;
  activity?(): void;
  error?: string;
  diagnostic?: string;
  rawUsage?: boolean;
}
export const delegateLaunch = new AsyncLocalStorage<DelegateLaunch>();
