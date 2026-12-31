import { DELEGATE_BACKEND_IDS, DELEGATE_LABELS, ENGINE_CONTRACT_VERSION, type DelegateBackendId } from '@cosyee/shared';
import type { DelegateBackend } from '../../delegate/backend.js';
import { fault } from '../contract.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import { GenericDelegateBackend, type DelegateBackendsOptions } from './delegateBackend.js';

type Table = Partial<Record<DelegateBackendId, DelegateBackend>>;

/** 引擎还没打开或打不开：先占住每个位置并说明原因。引擎可用后由 bindLocalDelegates 替换。 */
export function holdLocalDelegates<T extends object>(table: T & Table, reason: string) {
  const registry = { machine: 'local', async get() { throw fault('ENGINE_UNAVAILABLE', reason); } } as unknown as RuntimeRegistry;
  for (const type of DELEGATE_BACKEND_IDS) {
    (table as Table)[type] = new GenericDelegateBackend(registry, { type, label: DELEGATE_LABELS[type], icon: '',
      machine: 'local', contractVersion: ENGINE_CONTRACT_VERSION, available: false, reason, capabilities: [] });
  }
  return table as T & Record<DelegateBackendId, GenericDelegateBackend>;
}

// 固定后端实例，探测失败时不回落到另一套会话和账号目录。
export async function bindLocalDelegates(registry: RuntimeRegistry, table: Table, options: DelegateBackendsOptions = {}) {
  const types = DELEGATE_BACKEND_IDS;
  const pending = new Map<string, number>();
  const current = new Map<string, GenericDelegateBackend>();
  for (const type of types) {
    const backend = new GenericDelegateBackend(registry, { type, label: DELEGATE_LABELS[type], icon: '',
      machine: registry.machine, contractVersion: ENGINE_CONTRACT_VERSION, available: false,
      reason: '委派引擎账号尚未就绪', capabilities: [] }, [], options);
    current.set(type, backend);
    table[type] = backend;
  }
  const instances = new Map<string, {check(): void}>();
  const ready = new Map<string, Map<string, number | undefined>>();
  let closed = false;

  async function refresh(type: typeof types[number]) {
    const generation = (pending.get(type) ?? 0) + 1;
    pending.set(type, generation);
    current.get(type)?.markGone();
    const engine = await registry.get(type);
    const accounts = await engine.accounts();
    if (closed || pending.get(type) !== generation) return;
    engine.check();
    instances.set(type, engine);
    const { label, icon, capabilities } = engine.adapter;
    const descriptor = { type, label, icon, capabilities: [...capabilities],
      machine: registry.machine, contractVersion: ENGINE_CONTRACT_VERSION, available: true };
    const backend = current.get(type)!;
    backend.update(descriptor, accounts);
    const previous = ready.get(type);
    if (!options.catalog) return;
    const ids = new Map<string, number | undefined>();
    for (const { state, ref } of accounts) {
      if (state === 'ready') ids.set(ref.accountId, options.catalog.generation(type, ref.accountId));
    }
    ready.set(type, ids);
    // 旧账号按需初始化；首次就绪或配置换代后只在账号自己的位置探测一次。
    if (previous) for (const [accountId, version] of ids) {
      if (version === undefined || previous.get(accountId) === version) continue;
      void backend.models({ cwd: process.cwd(), accountId }).catch(e => {
        if (!closed) console.warn('[账号模型] 目录初始化失败', type, accountId, e instanceof Error ? e.message : '账号不可用');
      });
    }
  }

  const unwatch = registry.watch(change => {
    if (change.machine !== registry.machine) return;
    for (const type of types) {
      if (change.kind === 'engines') {
        // Registry membership changes name no engine. Preserve unaffected live instances.
        const existing = instances.get(type);
        if (existing) {
          try { existing.check(); continue; }
          catch { instances.delete(type); }
        }
      } else if (change.kind !== 'accounts' || change.type !== type) continue;
      void refresh(type).catch(() => {}); // unavailable until the next valid account snapshot
    }
  });
  function stop() {
    closed = true;
    unwatch();
    for (const backend of current.values()) backend.markGone();
  }
  await Promise.allSettled(types.map(refresh));
  return stop;
}
