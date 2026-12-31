import { useEffect, useState } from 'react';
import { isMainEngineId, type MainEngineId, type SubagentRun } from '@cosyee/shared';
import { accountCacheEpoch, api } from '../../core/api';
import { modelLabels, onAccountModelsChanged, type AccountModels } from '../../core/accountModels';
import { prettyModel } from './format';

// 一屏多张同账号卡片共享一次持久目录读取；最后一个消费者退出后释放目录。
function subscribe(key: string, backend: MainEngineId, id: string) {
  const readers = new Set<() => void>();
  let labels = new Map<string, string>();
  let active = true;
  let changed = false;
  const receive = (data: AccountModels) => {
    labels = modelLabels(data.list?.models);
    for (const [value, alias] of Object.entries(data.aliases)) if (!labels.has(value)) labels.set(value, alias || value);
    readers.forEach(read => read());
  };
  const off = onAccountModelsChanged((engine, account, data) => {
    if (engine !== backend || account !== id || key !== `${accountCacheEpoch()}:${engine}:${account}`) return;
    changed = true;
    receive(data);
  });
  void api.accountModels(backend, id).then(data => { if (active && !changed) receive(data); }).catch(() => {});
  return { readers, label: (value: string) => labels.get(value), close() { active = false; off(); } };
}
const catalogs = new Map<string, ReturnType<typeof subscribe>>();

export function useRunModel(route: SubagentRun['route'], model?: string) {
  const backend = route?.backend;
  const account = route?.accountId;
  const key = model && account && isMainEngineId(backend) ? `${accountCacheEpoch()}:${backend}:${account}` : '';
  const [selection, setSelection] = useState<{ key: string; model: string; label?: string }>();
  useEffect(() => {
    if (!key || !model || !account || !isMainEngineId(backend)) return;
    const entry = catalogs.get(key) ?? subscribe(key, backend, account);
    catalogs.set(key, entry);
    const read = () => setSelection({ key, model, label: entry.label(model) });
    entry.readers.add(read);
    read();
    return () => {
      entry.readers.delete(read);
      if (!entry.readers.size) { entry.close(); catalogs.delete(key); }
    };
  }, [key, backend, account, model]);
  if (!key) return prettyModel(model);
  return selection?.key === key && selection.model === model ? selection.label ?? model : model;
}
