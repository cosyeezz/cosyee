import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { PI_CUSTOM_PROVIDER, type AccountRow, type DelegateBackendId } from '@cosyee/shared';
import { useSubagents } from '../../app/useSubagents';
import { accountStore } from '../../core/accounts';
import { usePiModelVersions } from '../../core/piModelVersions';
import { api } from '../../core/api';
import type { ClaudeAccountModels, DelegateModelsEntry } from './routeControls';

const noopFlash = () => {};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 只比较模型来源，不把账号备注、额度、默认标记或最近检查时间算进缓存键。 */
export function routeModelSourceKey(row: AccountRow, versions?: ReadonlyMap<string, number>) {
  if (row.disabled || row.login.status !== 'loggedIn') return undefined;
  const source = row.family === 'pi' ? [row.provider, row.provider === PI_CUSTOM_PROVIDER ? row.providerName : null, row.authType, versions?.get(row.id)]
    : row.family === 'dsh' ? [row.origin, row.authMode]
    : row.family === 'codex' ? row.authMode
    : row.family === 'codebuddy' ? row.source
    : row.family === 'claude' ? [row.api, row.kiro?.method, row.kiro?.models, row.codebuddy?.accountId] : null;
  return JSON.stringify([row.login.lastLoginAt, source]);
}

export function useRouteModelSources() {
  const { subagents } = useSubagents(noopFlash);
  // 独立窗口可能没有主界面快照；只观察已有缓存，不调用 ensure，也不建立连接。
  const snapshot = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const hadSnapshot = useRef(false);
  const versions = usePiModelVersions();
  const sources = useMemo(() => {
    const keys = new Map<string, string>();
    if (snapshot) {
      for (const row of snapshot.rows) {
        const source = routeModelSourceKey(row, versions);
        if (source === undefined) continue;
        keys.set(`${row.family}:${row.id}`, source);
        if (row.family === 'claude' && row.kiro) keys.set(`kirocli:${row.id}`, source);
      }
    } else if (!hadSnapshot.current) {
      // 主窗口已清空快照时不能再借用上一身份的委派选项。
      for (const a of subagents?.accounts ?? []) keys.set(`${a.backend}:${a.id}`, a.backend === 'pi' ? JSON.stringify([a.group, versions.get(a.id)]) : a.group);
    }
    return keys;
  }, [snapshot, subagents?.accounts, versions]);
  const requests = useRef(new Map<string, { source: string; refresh: boolean; loading: boolean; loaded: boolean }>());
  const live = useRef<typeof sources>();
  const [claudeModels, setClaudeModels] = useState<Record<string, ClaudeAccountModels>>({});
  const [delegateModels, setDelegateModels] = useState<Record<string, DelegateModelsEntry>>({});
  useLayoutEffect(() => {
    const cache = requests.current;
    return () => { live.current = undefined; cache.clear(); };
  }, []);
  useLayoutEffect(() => {
    if (snapshot) hadSnapshot.current = true;
    live.current = sources;
    const expired = new Set<string>();
    for (const [key, item] of requests.current) {
      if (item.source === sources.get(key)) continue;
      requests.current.delete(key);
      expired.add(key);
    }
    if (!expired.size) return;
    setClaudeModels(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !expired.has(`claude:${id}`))));
    setDelegateModels(prev => Object.fromEntries(Object.entries(prev).filter(([key]) => !expired.has(key))));
  }, [sources, snapshot]);

  const begin = useCallback((key: string, refresh: boolean) => {
    const source = live.current?.get(key);
    if (!source) return;
    const prev = requests.current.get(key);
    if (prev && ((!refresh && prev.loaded) || (prev.loading && (!refresh || prev.refresh)))) return;
    const item = { source, refresh, loading: true, loaded: !!prev?.loaded };
    requests.current.set(key, item);
    return (ok: boolean) => {
      if (requests.current.get(key) !== item) return false;
      item.loading = false;
      if (ok) item.loaded = true;
      return true;
    };
  }, []);
  const loadClaudeModels = useCallback((accountId: string, refresh: boolean) => {
    const finish = begin(`claude:${accountId}`, refresh);
    if (!finish) return;
    setClaudeModels(prev => ({ ...prev, [accountId]: { list: prev[accountId]?.list ?? null, map: null, loading: true } }));
    api.cliModels({ account: accountId, refresh }).then(r => {
      if (!Array.isArray(r?.models)) throw new Error('模型列表无效');
      if (finish(true)) setClaudeModels(prev => ({ ...prev, [accountId]: { list: r.models, map: null, loading: false } }));
    }).catch(() => {
      if (finish(false)) setClaudeModels(prev => ({ ...prev, [accountId]: { ...prev[accountId], loading: false } }));
    });
  }, [begin]);
  const loadDelegateModels = useCallback((backend: DelegateBackendId, accountId: string, refresh: boolean) => {
    const key = `${backend}:${accountId}`;
    const finish = begin(key, refresh);
    if (!finish) return;
    setDelegateModels(prev => ({ ...prev, [key]: { list: prev[key]?.list ?? null, error: null, loading: true } }));
    api.delegateModels({ backend, account: accountId, refresh }).then(list => {
      if (!Array.isArray(list?.models)) throw new Error('模型列表无效');
      if (finish(true)) setDelegateModels(prev => ({ ...prev, [key]: { list, error: null, loading: false } }));
    }).catch(e => {
      if (finish(false)) setDelegateModels(prev => ({ ...prev, [key]: { list: prev[key]?.list ?? null, error: errText(e), loading: false } }));
    });
  }, [begin]);

  return {
    accounts: subagents?.accounts ?? [],
    defaultAccounts: subagents?.defaultAccounts,
    claudeModels,
    delegateModels,
    onLoadClaude: loadClaudeModels,
    onLoadDelegate: loadDelegateModels,
  };
}
