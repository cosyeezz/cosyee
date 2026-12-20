import type { StateStore } from '../src/workspaces.js';

/** 每个夹具显式登记自己打开的实例，包括同一文件重载出来的实例。 */
export class TestStores {
  private readonly stores: StateStore[] = [];

  track(store: StateStore): StateStore {
    this.stores.push(store);
    return store;
  }

  async close(): Promise<void> {
    const errors: unknown[] = [];
    for (const store of this.stores.splice(0)) {
      try { await store.idle(); } catch (e) { errors.push(e); }
      try { store.closeAccounts(); } catch (e) { errors.push(e); }
    }
    if (errors.length) throw new AggregateError(errors, 'StateStore 落盘或关闭失败');
  }
}
