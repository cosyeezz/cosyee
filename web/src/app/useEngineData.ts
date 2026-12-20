import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeEffortId, normalizeEffortList, type AccountList, type AgyQuota, type CodexQuota, type Effort, type ModelListItem, type SessionSummary } from '@cosyee/shared';
import { agyWindows, codexWindows, type QuotaWindow } from '../ui/sidebar/AccountQuota';
import { api, type EngineId, type EngineInfo } from '../core/api';
import { codexEfforts } from '../core/effort';

const levels: Effort[] = ['low', 'medium', 'high', 'xhigh'];

/**
 * 引擎模型 → 模型菜单条目。
 * - info 缺失 / models 不是数组 = 还没加载（undefined）；models 为空数组 = 已加载但没有模型（[]）。
 * - Pi 保留服务端返回顺序与全部可选字段；efforts 缺失/空数组不补固定四档。
 * - Agy 等非 Pi 引擎维持原有固定四档过滤与缺省兜底；Codex 保留真实档位与 defaultEffort。
 */
export function engineModels(
  info?: Pick<EngineInfo, 'models'> & { id?: string },
  engine?: EngineId,
): ModelListItem[] | undefined {
  if (!info || !Array.isArray(info.models)) return undefined;
  return info.models.map((m): ModelListItem => {
    if (info?.id === 'codex' || engine === 'codex') {
      // Codex：保留模型实际返回的真实档位（按固定顺序），无能力数据时不补档
      return {
        value: m.id,
        displayName: m.name,
        ...(m.efforts !== undefined ? { efforts: codexEfforts(m.efforts) } : {}),
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
      };
    }
    if (engine === 'pi' || info?.id === 'pi') {
      const efforts = normalizeEffortList(m.efforts);
      const description = m.description || m.note;
      const out: ModelListItem = { value: m.id, displayName: m.name };
      if (description) out.description = description;
      if (efforts !== undefined) out.efforts = efforts;
      if (typeof m.defaultEffort === 'string' && m.defaultEffort) out.defaultEffort = normalizeEffortId(m.defaultEffort);
      if (m.effortDescriptions && typeof m.effortDescriptions === 'object') {
        const descriptions: Record<string, string> = {};
        for (const [key, value] of Object.entries(m.effortDescriptions)) {
          const id = normalizeEffortId(key);
          if (id && typeof value === 'string') descriptions[id] = value;
        }
        out.effortDescriptions = descriptions;
      }
      if (Array.isArray(m.unsupportedEfforts)) {
        out.unsupportedEfforts = normalizeEffortList(m.unsupportedEfforts) ?? [];
      }
      if (m.isDefault) out.isDefault = true;
      return out;
    }
    return {
      value: m.id,
      displayName: m.name,
      efforts: m.efforts?.length ? levels.filter((e) => m.efforts!.includes(e)) : levels,
    };
  });
}

/** 非 Claude 引擎的账号列表：另带各账号的额度窗口（Agy / Codex 有；Pi 没有额度信息为 null） */
export type EngineAccountList = AccountList & { quotas?: Record<string, QuotaWindow[] | null> };

async function loadEngineAccounts(engine: Exclude<EngineId, 'claude'>): Promise<EngineAccountList> {
  const { list } = await (engine === 'agy' ? api.agyAccounts() : engine === 'codex' ? api.codexAccounts() : api.piAccounts());
  const quotas: Record<string, QuotaWindow[] | null> = {};
  for (const a of list) {
    const q = 'quota' in a ? a.quota : null;
    quotas[a.id] = !q ? null : engine === 'agy' ? agyWindows(q as AgyQuota) : codexWindows(q as CodexQuota);
  }
  return {
    list: list.map((a) => ({
      id: a.id, label: a.label, name: a.label || a.email || ('providerName' in a ? a.providerName : a.id),
      active: a.active, disabled: a.disabled, loggedIn: !!a.loggedIn, plan: a.plan, isDefault: false,
    })),
    login: null,
    quotas,
  };
}

export function useEngineAccounts(engine: EngineId | null, version = 0) {
  const [data, setData] = useState<{ engine: EngineId; accounts: EngineAccountList }>();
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

export type EngineAccountLists = Partial<Record<EngineId, EngineAccountList | null>>;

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
  const [pending, setPending] = useState(false);
  const seq = useRef(0);
  const modelAccount = account ?? undefined;
  const load = useCallback(async (force: boolean) => {
    const request = ++seq.current;
    setPending(true);
    try {
      const engines = await api.engines(modelAccount, force);
      if (seq.current === request) {
        setData({ account: modelAccount, engines });
        setPending(false);
      }
    } catch (e) {
      if (seq.current === request) setPending(false);
      throw e;
    }
  }, [modelAccount]);
  useEffect(() => {
    if (engine === 'claude') return;
    void load(false).catch(() => {});
    return () => { seq.current++; };
  }, [engine, load, version]);
  const refresh = useCallback(() => load(true), [load]);
  const ready = engine !== 'claude' && !!data && data.account === modelAccount;
  const info = ready ? data!.engines.find((e) => e.id === engine) : undefined;
  const models = useMemo(
    () => (engine === 'claude' ? [] : ready ? engineModels(info, engine) : undefined),
    [ready, info, engine],
  );
  // 刷新时保留旧模型列表（loading 单独给出）；切换账号 / 首次加载还没拿到该账号列表时加载中
  const loading = engine !== 'claude' && (pending || !ready);
  return { models, caps: info?.caps, refresh, loading };
}
