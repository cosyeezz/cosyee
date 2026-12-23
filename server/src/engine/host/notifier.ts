import type { ServerMsg } from '@cosyee/shared';
import type { EngineRegistry, RegistryChange } from '../contract.js';

/** 旧版直订参数的元素类型；仅为兼容调用方保留，createGlobalNotifier 不再读取。 */
export interface AccountWatchAdapter {
  readonly type: string;
  watchAccounts?(cb: () => void): () => void;
}

export interface GlobalNotifierOptions {
  /** 只需要 machine 与 watch；RuntimeRegistry / 模拟注册中心结构上满足。 */
  registry: Pick<EngineRegistry, 'machine' | 'watch'>;
  /**
   * 已弃用：账号变化只走 registry 转发。LocalEngine 在注册适配器时已订阅 watchAccounts
   * 并同步转发为 registry 的 accounts 事件，这里不再直接订阅；保留参数只为兼容旧调用方。
   */
  adapters?: Iterable<AccountWatchAdapter>;
  broadcast: (msg: ServerMsg) => void;
  /**
   * 只接收返回 true 的变化，缺省全收。旧广播按类别逐步移除，还没移除的类别在这里挡掉，避免同一变化发两遍。
   * engineUpdated 由宿主主动调用，不经过这里。
   */
  accept?: (change: RegistryChange) => boolean;
  /** 回调/广播异常默认吞掉，不影响其他订阅；可选记录。 */
  onError?: (context: string, error: unknown) => void;
}

export interface GlobalNotifier {
  /**
   * 组件更新时由装配层调用，逐帧还原旧 ComponentUpdater.onUpdated（server.ts:1875-1901）：
   * codex/codebuddy/dsh/pi/kirocli 先发家族帧再发 subagents.changed（kirocli 追加
   * account.changed(false)）；claude/agy 与未知类型只发 subagents.changed。
   */
  engineUpdated(type: string): void;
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

/**
 * 组件更新 → 旧版全局帧（server.ts:1864-1902 ComponentUpdater.onUpdated 及其 1306-1327
 * 的 notifyXChanged；manager.ts:7459-7496 定义各帧）。未知类型只发 subagents.changed。
 */
export function engineUpdatedFrames(type: string): ServerMsg[] {
  switch (type) {
    case 'codex':
      // 旧 server.ts:1875-1879 → notifyCodexChanged
      return [{ t: 'codex.changed' }, { t: 'subagents.changed' }];
    case 'codebuddy':
      // 旧 server.ts:1881-1885 → notifyCodeBuddyChanged（checkin 副作用由宿主保留）
      return [{ t: 'codebuddy.changed' }, { t: 'subagents.changed' }];
    case 'dsh':
      // 旧 server.ts:1886-1890 → notifyDshChanged
      return [{ t: 'dsh.changed' }, { t: 'subagents.changed' }];
    case 'pi':
      // 旧 server.ts:1891-1895 → notifyPiChanged
      return [{ t: 'pi.changed' }, { t: 'subagents.changed' }];
    case 'kirocli':
      // 旧 server.ts:1896-1900 → notifyKirocliChanged：kirocli → subagents → account(false)
      return [{ t: 'kirocli.changed' }, { t: 'subagents.changed' }, { t: 'account.changed', reload: false }];
    case 'claude':
    case 'agy':
      // 旧 server.ts:1901：claude/agy 组件更新只 notifySubagents()
      return [{ t: 'subagents.changed' }];
    default:
      // 未知类型只刷新后端可用性（任务约定）
      return [{ t: 'subagents.changed' }];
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
 *
 * 账号变化只订阅 registry：RuntimeRegistry.register 构造 LocalEngine 时即同步订阅
 * adapter.watchAccounts 并转发为 registry 的 accounts 事件（HEAD runtime/engine.ts:19-25、
 * runtime/index.ts:134-141），所以不再直接订阅适配器，避免同一变化双发。
 */
export function createGlobalNotifier(options: GlobalNotifierOptions): GlobalNotifier {
  const { registry, broadcast } = options;
  const report = (context: string, error: unknown) => {
    try { options.onError?.(context, error); } catch { /* 记录失败不影响通知 */ }
  };
  const cleanups: { context: string; off: () => void }[] = [];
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
        if (options.accept && !options.accept(change)) return;
        emit(changeFrames(change));
      } catch (error) {
        report('registry', error);
      }
    });
    if (typeof off === 'function') cleanups.push({ context: 'registry', off });
  } catch (error) {
    report('registry.watch', error);
  }

  return {
    engineUpdated(type) {
      if (disposed) return;
      try { emit(engineUpdatedFrames(type)); } catch (error) { report('engineUpdated:' + type, error); }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { context, off } of cleanups.splice(0)) {
        try { off(); } catch (error) { report('dispose:' + context, error); }
      }
    },
  };
}
