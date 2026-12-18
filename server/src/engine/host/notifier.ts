import type { ServerMsg } from '@cosyee/shared';
import type { EngineRegistry, RegistryChange } from '../contract.js';

/** 只需 type 与 watchAccounts；EngineAdapter 结构上满足。 */
export interface AccountWatchAdapter {
  readonly type: string;
  watchAccounts?(cb: () => void): () => void;
}

export interface GlobalNotifierOptions {
  /** 只需要 machine 与 watch；RuntimeRegistry / 模拟注册中心结构上满足。 */
  registry: Pick<EngineRegistry, 'machine' | 'watch'>;
  /** 本机适配器；其 watchAccounts 直接映射为账号变化帧。 */
  adapters?: Iterable<AccountWatchAdapter>;
  broadcast: (msg: ServerMsg) => void;
  /** 回调/广播异常默认吞掉，不影响其他订阅；可选记录。 */
  onError?: (context: string, error: unknown) => void;
}

export interface GlobalNotifier {
  dispose(): void;
}

/**
 * 账号变化 → 旧版全局帧（顺序与旧 server.ts 的 notifyXChanged / accounts.onChanged 一致）。
 * 旧版未知家族没有 watcher 分支，不发帧。
 */
export function accountFrames(type: string): ServerMsg[] {
  switch (type) {
    case 'claude':
      // 旧 server.ts:1462-1463：refresh → account.changed(false) + subagents.changed
      return [{ t: 'account.changed', reload: false }, { t: 'subagents.changed' }];
    case 'agy':
      // 旧 server.ts:1527-1529
      return [{ t: 'agy.changed' }, { t: 'subagents.changed' }];
    case 'codex':
      // 旧 server.ts:1306-1309
      return [{ t: 'codex.changed' }, { t: 'subagents.changed' }];
    case 'codebuddy':
      // 旧 server.ts:1310-1314（checkin.onAccountsChanged 为非广播副作用，由宿主保留）
      return [{ t: 'codebuddy.changed' }, { t: 'subagents.changed' }];
    case 'dsh':
      // 旧 server.ts:1315-1318
      return [{ t: 'dsh.changed' }, { t: 'subagents.changed' }];
    case 'pi':
      // 旧 server.ts:1319-1322
      return [{ t: 'pi.changed' }, { t: 'subagents.changed' }];
    case 'kirocli':
      // 旧 server.ts:1323-1327
      return [{ t: 'kirocli.changed' }, { t: 'subagents.changed' }, { t: 'account.changed', reload: false }];
    default:
      return [];
  }
}

/** RegistryChange → 旧版全局帧；逐字段与旧 Manager.broadcast 一致，无额外字段。 */
export function changeFrames(change: RegistryChange): ServerMsg[] {
  switch (change.kind) {
    case 'session':
      // 旧 manager.ts:1634-1636 changed(cwd)
      return [{ t: 'sessions.changed', cwd: change.info.cwd }];
    case 'session.removed':
      // 旧 manager.ts:5969 forgetSession → notifySidebar
      return [{ t: 'sidebar.changed' }];
    case 'engines':
      // 旧 server.ts:1900-1901 组件装上/卸载只刷新后端可用性（subagents.changed）
      return [{ t: 'subagents.changed' }];
    case 'accounts':
      return accountFrames(change.type);
  }
}

/**
 * 把新引擎层的全局变化映射成旧前端全局帧。
 * 旧版逐事件同步广播、没有去抖；这里同样立即广播。帧形状与旧版一致。
 */
export function createGlobalNotifier(options: GlobalNotifierOptions): GlobalNotifier {
  const { registry, broadcast } = options;
  const report = (context: string, error: unknown) => {
    try { options.onError?.(context, error); } catch { /* 记录失败不影响通知 */ }
  };
  const cleanups: { context: string; off: () => void }[] = [];
  // 已直接订阅 watchAccounts 的本机类型：RuntimeRegistry 的 LocalEngine 会把同一次变化
  // 再转发成 registry.watch 的 accounts 事件，这里跳过该转发以免重复发帧。
  // 远端机器或没有直接订阅适配器的类型仍走 registry accounts 映射。
  const directTypes = new Set<string>();
  let disposed = false;

  const emit = (frames: ServerMsg[]) => {
    for (const frame of frames) {
      if (disposed) return;
      try { broadcast(frame); } catch (error) { report('broadcast', error); }
    }
  };

  try {
    const off = registry.watch((change) => {
      if (disposed) return;
      try {
        if (change.kind === 'accounts' && change.machine === registry.machine && directTypes.has(change.type)) return;
        emit(changeFrames(change));
      } catch (error) {
        report('registry', error);
      }
    });
    if (typeof off === 'function') cleanups.push({ context: 'registry', off });
  } catch (error) {
    report('registry.watch', error);
  }

  for (const adapter of options.adapters ?? []) {
    if (!adapter || typeof adapter.type !== 'string' || typeof adapter.watchAccounts !== 'function') continue;
    if (directTypes.has(adapter.type)) continue;
    directTypes.add(adapter.type);
    try {
      const off = adapter.watchAccounts(() => {
        if (disposed) return;
        try { emit(accountFrames(adapter.type)); } catch (error) { report('account:' + adapter.type, error); }
      });
      if (typeof off === 'function') cleanups.push({ context: 'accounts:' + adapter.type, off });
    } catch (error) {
      directTypes.delete(adapter.type);
      report('watchAccounts:' + adapter.type, error);
    }
  }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { context, off } of cleanups.splice(0)) {
        try { off(); } catch (error) { report('dispose:' + context, error); }
      }
      directTypes.clear();
    },
  };
}
