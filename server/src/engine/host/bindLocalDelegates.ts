import { DELEGATE_BACKEND_IDS, ENGINE_CONTRACT_VERSION, type DelegateBackendId } from '@cosyee/shared';
import type { DelegateBackend } from '../../delegate/backend.js';
import { fault } from '../contract.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import { GenericDelegateBackend, type DelegateBackendsOptions } from './delegateBackend.js';

type Table = Partial<Record<DelegateBackendId, DelegateBackend>>;
const LABELS: Record<DelegateBackendId, string> = {
  claude: 'Claude', codex: 'Codex', pi: 'Pi', agy: 'Antigravity', codebuddy: 'CodeBuddy', dsh: 'DeepSeek', kirocli: 'Kiro CLI',
};

/** 引擎还没打开或打不开：先占住每个位置并说明原因。引擎可用后由 bindLocalDelegates 替换。 */
export function holdLocalDelegates<T extends object>(table: T & Table, reason: string) {
  const registry = { machine: 'local', async get() { throw fault('ENGINE_UNAVAILABLE', reason); } } as unknown as RuntimeRegistry;
  for (const type of DELEGATE_BACKEND_IDS) {
    (table as Table)[type] = new GenericDelegateBackend(registry, { type, label: LABELS[type], icon: '',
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
    const backend = new GenericDelegateBackend(registry, { type, label: LABELS[type], icon: '',
      machine: registry.machine, contractVersion: ENGINE_CONTRACT_VERSION, available: false,
      reason: '委派引擎账号尚未就绪', capabilities: [] }, [], options);
    current.set(type, backend);
    table[type] = backend;
  }
  const instances = new Map<string, {check(): void}>();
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
    current.get(type)!.update(descriptor, accounts);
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
