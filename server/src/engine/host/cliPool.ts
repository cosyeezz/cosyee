import type { DelegateBackendId } from '@cosyee/shared';
import type { CliPool } from '../../delegate/cliCommon.js';
import type { LocalDualRuntime } from './localTypes.js';

/** CLI 管理（安装、升级、重启）看到的常驻进程。引擎还没打开时没有进程，也没有要停的。 */
export function engineCliPool(runtime: () => LocalDualRuntime | undefined, type: DelegateBackendId): CliPool {
  return {
    stats: () => ({ processes: runtime()?.running(type) ?? 0 }),
    runningCount: id => runtime()?.busy(type, id) ?? 0,
    retireAll: () => { runtime()?.retire(type); },
    stopAll: force => runtime()?.stopAll(type, force) ?? { stopped: true, running: 0 },
  };
}
