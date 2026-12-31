import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { quotaAdviceUntil, isMainEngineId, isSafeEffortValue, normalizeEffortId, normalizeEffortList, type AccountList, type AccountSnapshot, type ModelListItem } from '@cosyee/shared';
import { displayWindows, type QuotaWindow } from '../ui/sidebar/AccountQuota';
import type { AvailQuota } from '../ui/header/accountAvail';
import { claudeUsable } from '../ui/sidebar/accountParts';
import { onAccountModelsChanged } from '../core/accountModels';
import { usePiModelVersions } from '../core/piModelVersions';
import { accountLists } from '../core/accountView';
import { api, type EngineId, type EngineInfo } from '../core/api';
import { catalogLevels, followsModelEffort, usesAccountCatalog, usesDynamicCatalog } from '../core/effort';

/** 共享在途请求的消费者守卫：任一仍在等的有效消费者可让结果写入缓存。 */
export function hasLiveConsumer(accepts: Iterable<() => boolean>): boolean {
  for (const accept of accepts) {
    try {
      if (accept()) return true;
    } catch { /* 失效的调用方不影响其它有效消费者 */ }
  }
  return false;
}

/**
 * 引擎模型 → 模型菜单条目。
 * - info 缺失 / models 不是数组 = 还没加载（undefined）；models 为空数组 = 已加载但没有模型（[]）。
 * - Pi 保留服务端返回顺序与全部可选字段；efforts 缺失/空数组不补固定四档。
 * - Agy 固定四档；Codex、CodeBuddy、DeepSeek Harness 保留实际档位与 defaultEffort，Kiro 不开放档位。
 */
export function engineModels(
  info?: Pick<EngineInfo, 'models'> & { id?: string },
  engine?: EngineId,
): ModelListItem[] | undefined {
  if (!info || !Array.isArray(info.models)) return undefined;
  const id = engine ?? (isMainEngineId(info.id) ? info.id : 'agy');
  const follows = followsModelEffort(id);
  const dynamic = usesDynamicCatalog(id);
  return info.models.map((m): ModelListItem => {
    const efforts = catalogLevels(id, m.efforts);
    const displayName = m.displayName === undefined ? m.name : m.displayName || m.id;
    if (follows) {
      return {
        value: m.id,
        displayName,
        ...(efforts ? { efforts } : {}),
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        ...(m.isDefault ? { isDefault: true } : {}),
      };
    }
    if (dynamic) {
      const description = m.description || m.note;
      const out: ModelListItem = { value: m.id, displayName };
      if (description) out.description = description;
      if (efforts !== undefined) out.efforts = efforts;
      if (isSafeEffortValue(m.defaultEffort)) out.defaultEffort = normalizeEffortId(m.defaultEffort);
      if (m.effortDescriptions && typeof m.effortDescriptions === 'object') {
        const descriptions: Record<string, string> = {};
        for (const [key, value] of Object.entries(m.effortDescriptions)) {
          const id = normalizeEffortId(key);
          if (id && typeof value === 'string') descriptions[id] = value;
        }
        out.effortDescriptions = descriptions;
      }
      // 非法标识符保留在原位置展示，但不能选中或参与默认值拟合。
      const invalid = efforts?.filter(e => !isSafeEffortValue(e));
      if (Array.isArray(m.unsupportedEfforts) || invalid?.length) {
        out.unsupportedEfforts = normalizeEffortList([...(m.unsupportedEfforts ?? []), ...(invalid ?? [])]);
      }
      if (m.isDefault) out.isDefault = true;
      return out;
    }
    return {
      value: m.id,
      displayName,
      efforts,
    };
  });
}

/** 会话选择只用 ok 样本，失效的旧值留给管理页标注展示。 */
export type EngineAccountList = AccountList & {
  quotas?: Record<string, AvailQuota | null>;
  unknownLogin?: ReadonlySet<string>;
  modelKeys?: ReadonlyMap<string, string>;
};
type Lists = ReturnType<typeof accountLists>;
type NativeEngine = Exclude<EngineId, 'claude' | 'kirocli'>;

const orNull = (windows: QuotaWindow[]) => (windows.length ? windows : null);

function selectable(row: AccountSnapshot['rows'][number]) {
  const q = row.unifiedQuota;
  const adviceUntil = 'credits' in row ? quotaAdviceUntil(row.credits, true) : quotaAdviceUntil(row.quota);
  const ws: QuotaWindow[] = [];
  for (const w of displayWindows(q)) {
    if (adviceUntil !== null && !w.unavailableReason) ws.push({ ...w, adviceUntil });
  }
  if (!q.windows.some(w => w.kind === 'credit')) return orNull(ws);
  const brief = ws.find(w => w.key.startsWith('cr:') && w.label === '今日') ?? ws.find(w => w.key === 'cr:total');
  return orNull([...(brief ? [brief] : []), ...ws.filter(w => w.key.startsWith('cb:'))]);
}

/** 只有从未指定账号时才取 active。失效的绑定必须由用户显式改绑。 */
export function selectedAccount(data: EngineAccountList | null, id?: string | null, missing = false) {
  if (missing) return undefined;
  const entry = data?.list.find(a => id == null ? a.active : a.id === id);
  return entry && !entry.disabled && !data?.unknownLogin?.has(entry.id) && claudeUsable(entry, Date.now()) ? entry : undefined;
}

function engineList<K extends NativeEngine>(
  engine: K, snapshot: AccountSnapshot | null, data: Lists[K] | undefined,
  versions?: ReadonlyMap<string, number>,
): EngineAccountList | null {
  if (!data || !snapshot) return null;
  const list: readonly Lists[K]['list'][number][] = data.list;
  const modelKeys = new Map<string, string>();
  const unknownLogin = new Set<string>();
  const quotas: NonNullable<EngineAccountList['quotas']> = Object.create(null);
  for (const row of snapshot.rows) {
    if (row.family !== engine) continue;
    quotas[row.id] = selectable(row);
    if (row.login.status === 'unknown') unknownLogin.add(row.id);
    if (!row.disabled && row.login.status === 'loggedIn') {
      modelKeys.set(row.id, JSON.stringify([row.login.lastLoginAt, row.family === 'pi' ? [row.provider, versions?.get(row.id)] : null]));
    }
  }
  return {
    list: list.map((a) => ({
      id: a.id, label: a.label, name: a.label || ('email' in a ? a.email : null) || ('nickname' in a ? a.nickname : null) || ('providerName' in a ? a.providerName : a.id),
      active: a.active, disabled: a.disabled, loggedIn: !!a.loggedIn, plan: a.plan, isDefault: false,
    })),
    quotas,
    unknownLogin, modelKeys,
  };
}

function claudeList(snapshot: AccountSnapshot, lists: Lists): EngineAccountList {
  const quotas: NonNullable<EngineAccountList['quotas']> = Object.create(null);
  const unified = new Map(snapshot.rows.flatMap(r => 'credits' in r ? [[r.id, r] as const] : []));
  const unknownLogin = new Set<string>();
  for (const row of snapshot.rows) {
    if (row.family !== 'claude') continue;
    if (row.login.status === 'unknown') unknownLogin.add(row.id);
    if (row.login.status !== 'loggedIn') continue;
    if (row.codebuddy) {
      const q = unified.get(row.codebuddy.accountId);
      quotas[row.id] = q ? selectable(q) : null;
    } else quotas[row.id] = selectable(row);
  }
  // 虚拟机里登录的 Kiro 账号只能用官方命令行，不能给 Claude 会话用
  const list = lists.claude.list.filter(a => !a.kiro?.vm);
  return { ...lists.claude, list, quotas, unknownLogin };
}

/** Kiro 账号和 Claude 账号同族，单独取出能不能用官方命令行。没指定账号时用第一个可用的，与服务端一致。 */
function kiroList(snapshot: AccountSnapshot): EngineAccountList {
  const quotas: NonNullable<EngineAccountList['quotas']> = Object.create(null);
  const unknownLogin = new Set<string>();
  const modelKeys = new Map<string, string>();
  const rows = snapshot.rows.flatMap(row => row.family === 'claude' && row.kiro ? [{ row, kiro: row.kiro }] : []);
  const usable = rows.filter(({ row }) => !row.disabled);
  const active = usable.find(({ kiro }) => kiro.kirocli === true) ?? usable.find(({ kiro }) => kiro.kirocli === undefined);
  const list = rows.map(({ row, kiro }) => {
    if (kiro.kirocli === undefined) unknownLogin.add(row.id);
    if (!row.disabled && kiro.kirocli) modelKeys.set(row.id, JSON.stringify([row.login.lastLoginAt]));
    quotas[row.id] = selectable(row);
    return {
      id: row.id, label: row.label, name: row.label || kiro.email || row.name || row.id, plan: row.plan,
      active: row === active?.row, disabled: row.disabled, loggedIn: kiro.kirocli === true, isDefault: false,
    };
  });
  return { list, quotas, unknownLogin, modelKeys };
}

export type EngineAccountLists = Partial<Record<EngineId, EngineAccountList | null>>;

export function useEngineAccountLists(snapshot: AccountSnapshot | null): EngineAccountLists {
  const lists = snapshot ? accountLists(snapshot) : null;
  // accountLists 按族保留引用；Claude 额外依赖关联 CodeBuddy 行的积分和观测窗口。
  const claude = useMemo(() => snapshot && lists ? claudeList(snapshot, lists) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lists?.claude, lists?.codebuddy]);
  const agy = useMemo(() => engineList('agy', snapshot, lists?.agy), [lists?.agy]);
  const codex = useMemo(() => engineList('codex', snapshot, lists?.codex), [lists?.codex]);
  const versions = usePiModelVersions();
  const pi = useMemo(() => engineList('pi', snapshot, lists?.pi, versions), [lists?.pi, versions]);
  const codebuddy = useMemo(() => engineList('codebuddy', snapshot, lists?.codebuddy), [lists?.codebuddy]);
  const dsh = useMemo(() => engineList('dsh', snapshot, lists?.dsh), [lists?.dsh]);
  // Kiro 行在 Claude 族里，跟着 Claude 列表一起更新
  const kirocli = useMemo(() => snapshot && kiroList(snapshot), [lists?.claude]);
  return useMemo(() => ({ claude, agy, codex, pi, codebuddy, dsh, kirocli }), [claude, agy, codex, pi, codebuddy, dsh, kirocli]);
}

/** 切换账号只切换视图；只有明确刷新才要求引擎重新探测。 */
export function useEngineData(engine: EngineId, account: string | null, modelKey: string, identity?: unknown) {
  const target = `${engine}:${account ?? ''}`;
  const [lists, setLists] = useState(() => new Map<string, { modelKey: string; info: EngineInfo }>());
  const pending = useRef<{ target: string; modelKey: string; force: boolean; request: Promise<void> }>();
  const identityRef = useRef(identity);
  const [status, setStatus] = useState<'idle' | 'loading' | 'failed'>('idle');
  useLayoutEffect(() => {
    const identityChanged = identityRef.current !== identity;
    identityRef.current = identity;
    setStatus('idle');
    if (!account || identityChanged) setLists(prev => prev.size ? new Map() : prev);
    return () => { pending.current = undefined; };
  }, [account, target, modelKey, identity]);
  const cached = lists.get(target);
  const info = cached?.modelKey === modelKey && identityRef.current === identity ? cached.info : undefined;
  const refresh = useCallback(async (force = true, reread = false) => {
    if (!account || usesAccountCatalog(engine) || (!force && !reread && info)) return;
    const prev = pending.current;
    if (prev?.target === target && prev.modelKey === modelKey && (!force || prev.force)) return prev.request;
    setStatus('loading');
    const request = api.engines(account, force, engine).then(items => {
      if (pending.current?.request !== request) return;
      const next = items.find(item => item.id === engine);
      if (!next || !Array.isArray(next.models)) {
        setStatus('failed');
        return;
      }
      setStatus('idle');
      setLists(current => {
        const updated = new Map(current);
        updated.delete(target);
        updated.set(target, { modelKey, info: next });
        if (updated.size > 16) updated.delete(updated.keys().next().value!);
        return updated;
      });
    }).catch(() => {
      if (pending.current?.request === request) setStatus('failed');
    }).finally(() => {
      if (pending.current?.request === request) pending.current = undefined;
    });
    pending.current = { target, modelKey, force, request };
    return request;
  }, [account, engine, target, modelKey, info]);
  useLayoutEffect(() => onAccountModelsChanged((backend, id) => {
    const key = `${backend}:${id}`;
    if (usesAccountCatalog(backend)) return;
    if (key === target) {
      pending.current = undefined;
      void refresh(false, true);
      return;
    }
    setLists(prev => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }), [target, refresh]);
  const models = useMemo(() => info ? engineModels(info, engine) : undefined, [info, engine]);
  return { models, caps: info?.caps, refresh, loading: status === 'loading', error: status === 'failed' };
}
