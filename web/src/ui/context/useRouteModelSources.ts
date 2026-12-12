import { useCallback, useEffect, useRef, useState } from 'react';
import type { DelegateBackendId } from '@cosyee/shared';
import { useSubagents } from '../../app/useSubagents';
import { api } from '../../core/api';
import { delegateCacheKey, type ClaudeAccountModels, type DelegateModelsEntry } from './routeControls';

const noopFlash = () => {};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useRouteModelSources() {
  const { subagents } = useSubagents(noopFlash);

  const [claudeModels, setClaudeModels] = useState<Record<string, ClaudeAccountModels>>({});
  const claudeSeqs = useRef(new Map<string, number>());
  const claudeLoaded = useRef(new Set<string>());
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const loadClaudeModels = useCallback((accountId: string, refresh: boolean) => {
    if (!refresh && claudeLoaded.current.has(accountId)) return;
    const seq = (claudeSeqs.current.get(accountId) ?? 0) + 1;
    claudeSeqs.current.set(accountId, seq);
    setClaudeModels((prev) => ({
      ...prev,
      [accountId]: { list: prev[accountId]?.list ?? null, map: prev[accountId]?.map ?? null, loading: true },
    }));
    api.cliModels({ account: accountId, refresh })
      .then((r) => {
        if (!aliveRef.current || claudeSeqs.current.get(accountId) !== seq) return;
        claudeLoaded.current.add(accountId);
        setClaudeModels((prev) => ({
          ...prev,
          [accountId]: { list: r?.models ?? null, map: prev[accountId]?.map ?? null, loading: false },
        }));
      })
      .catch(() => {
        if (!aliveRef.current || claudeSeqs.current.get(accountId) !== seq) return;
        setClaudeModels((prev) => ({
          ...prev,
          [accountId]: { list: prev[accountId]?.list ?? null, map: prev[accountId]?.map ?? null, loading: false },
        }));
      });
  }, []);

  const [delegateModels, setDelegateModels] = useState<Record<string, DelegateModelsEntry>>({});
  const delegateSeqs = useRef(new Map<string, number>());
  const delegateLoaded = useRef(new Set<string>());

  const loadDelegateModels = useCallback((backend: DelegateBackendId, accountId: string, refresh: boolean) => {
    const key = delegateCacheKey(backend, accountId);
    if (!refresh && delegateLoaded.current.has(key)) return;
    const seq = (delegateSeqs.current.get(key) ?? 0) + 1;
    delegateSeqs.current.set(key, seq);
    const isCurrent = () => aliveRef.current && delegateSeqs.current.get(key) === seq;
    setDelegateModels((prev) => ({ ...prev, [key]: { list: prev[key]?.list ?? null, error: null, loading: true } }));
    api.delegateModels({ backend, account: accountId, refresh })
      .then((list) => {
        if (!isCurrent()) return;
        delegateLoaded.current.add(key);
        setDelegateModels((prev) => ({ ...prev, [key]: { list, error: null, loading: false } }));
      })
      .catch((e) => {
        if (!isCurrent()) return;
        setDelegateModels((prev) => ({ ...prev, [key]: { list: prev[key]?.list ?? null, error: errText(e), loading: false } }));
      });
  }, []);

  return {
    accounts: subagents?.accounts ?? [],
    defaultAccounts: subagents?.defaultAccounts,
    claudeModels,
    delegateModels,
    onLoadClaude: loadClaudeModels,
    onLoadDelegate: loadDelegateModels,
  };
}
