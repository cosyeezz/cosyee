import type { DelegateModelList, MainEngineId } from '@cosyee/shared';

export interface AccountModels {
  list: DelegateModelList | null;
  aliases: Record<string, string>;
}
export type ModelEdit = { op: 'refresh' } | { op: 'alias'; modelId: string; alias: string };

/** 只按原生 ID 索引；重名时把来源与 ID 留在可见文本里。 */
export function modelLabels(items?: readonly { value: string; displayName: string }[] | null) {
  const labels = new Map<string, string>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items ?? []) {
    const name = item.displayName || item.value;
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
    labels.set(item.value, name);
  }
  for (const [id, name] of labels) if (duplicates.has(name) && name !== id) labels.set(id, `${name} · ${id}`);
  return labels;
}

type Listener = (backend: MainEngineId, account: string, data: AccountModels) => void;
const listeners = new Set<Listener>();
export function onAccountModelsChanged(fn: Listener) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function accountModelsChanged(...args: Parameters<Listener>) {
  for (const fn of listeners) fn(...args);
}
