import { ENGINE_CONTRACT_VERSION } from '@cosyee/shared';
import type { DelegateBackend } from '../../delegate/backend.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import { GenericDelegateBackend } from './delegateBackend.js';

// Register both backends together before recovery. Describing all engines would
// probe unrelated default accounts and might open a VM before any user request.
export async function bindLocalDelegates(registry: RuntimeRegistry,
  table: Record<'codex' | 'pi', DelegateBackend>) {
  const types = ['codex', 'pi'] as const;
  const pending = new Map<string, number>();
  const current = new Map<string, GenericDelegateBackend>();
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
    const backend = current.get(type);
    if (backend) backend.update(descriptor, accounts);
    else current.set(type, new GenericDelegateBackend(registry, descriptor, accounts));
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
  try {
    await Promise.all(types.map(refresh));
    const codex = current.get('codex'), pi = current.get('pi');
    if (!codex || !pi) throw new Error('委派引擎登记期间账号发生变化');
    Object.assign(table, {codex, pi});
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}
