import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountList, CliModel, Effort, SessionSummary } from '@cosyee/shared';
import { api, type EngineId, type EngineInfo } from '../core/api';

const levels: Effort[] = ['low', 'medium', 'high', 'xhigh'];

export function engineModels(info?: Pick<EngineInfo, 'models'>): CliModel[] {
  return (info?.models ?? []).map(({ id, name, efforts }) => ({
    value: id,
    displayName: name,
    efforts: efforts?.length ? levels.filter((e) => efforts.includes(e)) : levels,
  }));
}

async function loadEngineAccounts(engine: Exclude<EngineId, 'claude'>): Promise<AccountList> {
  const { list } = await (engine === 'agy' ? api.agyAccounts() : engine === 'codex' ? api.codexAccounts() : api.piAccounts());
  return {
    list: list.map((a) => ({
      id: a.id, label: a.label, name: a.label || a.email || ('providerName' in a ? a.providerName : a.id),
      active: a.active, disabled: a.disabled, loggedIn: !!a.loggedIn, plan: a.plan, isDefault: false,
    })),
    login: null,
  };
}

export function useEngineAccounts(engine: EngineId | null, version = 0) {
  const [data, setData] = useState<{ engine: EngineId; accounts: AccountList }>();
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (!engine || engine === 'claude') return;
    let alive = true;
    loadEngineAccounts(engine).then((accounts) => {
      if (alive) setData({ engine, accounts });
    }).catch(() => { if (alive) setData(undefined); });
    return () => { alive = false; };
  }, [engine, version, tick]);
  return { accounts: data?.engine === engine ? data.accounts : null, refresh };
}

export type EngineAccountLists = Partial<Record<EngineId, AccountList | null>>;

export function useEngineAccountLists(engine: EngineId, version: number, claude: AccountList | null, sessions: SessionSummary[], pins: SessionSummary[]) {
  const needed = useMemo(() => {
    const ids = new Set<EngineId>([engine]);
    for (const rows of [sessions, pins]) {
      for (const s of rows) ids.add(s.engine ?? s.config?.engine ?? 'claude');
    }
    return ids;
  }, [engine, sessions, pins]);
  const agy = useEngineAccounts(needed.has('agy') ? 'agy' : null, version);
  const codex = useEngineAccounts(needed.has('codex') ? 'codex' : null, version);
  const pi = useEngineAccounts(needed.has('pi') ? 'pi' : null, version);
  const engineAccounts = useMemo<EngineAccountLists>(() => ({
    claude, agy: agy.accounts, codex: codex.accounts, pi: pi.accounts,
  }), [claude, agy.accounts, codex.accounts, pi.accounts]);
  const refreshByEngine = useMemo(() => ({
    agy: agy.refresh, codex: codex.refresh, pi: pi.refresh,
  }), [agy.refresh, codex.refresh, pi.refresh]);
  return { engineAccounts, refreshByEngine };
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
