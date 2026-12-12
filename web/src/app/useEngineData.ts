import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountList, CliModel, Effort } from '@cosyee/shared';
import { api, type EngineId, type EngineInfo } from '../core/api';

const levels: Effort[] = ['low', 'medium', 'high', 'xhigh'];

export function engineModels(info?: Pick<EngineInfo, 'models'>): CliModel[] {
  return (info?.models ?? []).map(({ id, name, efforts }) => ({
    value: id,
    displayName: name,
    efforts: efforts?.length ? levels.filter((e) => efforts.includes(e)) : levels,
  }));
}

export function useEngineAccounts(engine: EngineId, version = 0) {
  const [data, setData] = useState<{ engine: EngineId; accounts: AccountList }>();
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (engine === 'claude') return;
    let alive = true;
    const request = engine === 'agy' ? api.agyAccounts() : engine === 'codex' ? api.codexAccounts() : api.piAccounts();
    request.then(({ list }) => {
      if (!alive) return;
      const entries = list.map((a) => ({
        id: a.id, label: a.label, name: a.label || a.email || ('providerName' in a ? a.providerName : a.id),
        active: a.active, disabled: a.disabled, loggedIn: !!a.loggedIn, plan: a.plan, isDefault: false,
      }));
      setData({ engine, accounts: { list: entries, login: null } });
    }).catch(() => { if (alive) setData(undefined); });
    return () => { alive = false; };
  }, [engine, version, tick]);
  return { accounts: data?.engine === engine ? data.accounts : null, refresh };
}

export function useEngineData(engine: EngineId, account: string | null, version: number) {
  const [data, setData] = useState<{ account?: string; engines: EngineInfo[] }>();
  const seq = useRef(0);
  const modelAccount = account ?? undefined;
  const load = useCallback(async (force: boolean) => {
    const request = ++seq.current;
    const engines = await api.engines(modelAccount, force);
    if (seq.current === request) setData({ account: modelAccount, engines });
  }, [modelAccount]);
  useEffect(() => {
    if (engine === 'claude') return;
    void load(false).catch(() => {});
    return () => { seq.current++; };
  }, [engine, load, version]);
  const refresh = useCallback(() => load(true), [load]);
  const info = data?.engines.find((e) => e.id === engine);
  const models = useMemo(() => engineModels(data?.account === modelAccount ? info : undefined), [data, modelAccount, info]);
  return { models, caps: info?.caps, refresh };
}
