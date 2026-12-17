// 自定义域名邮箱转发的状态管理：加载 / 刷新 overview，保存 Token、断连、域名默认转发与别名增删改。
// 写操作后用服务端返回值局部更新（不重拉整个 overview），只有断开 Token 后重新拉取。
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  MailAliasInput,
  MailAliasPatch,
  MailRoutingAlias,
  MailRoutingDomain,
  MailRoutingOverview,
} from '@cosyee/shared';
import type { MailClient } from '../mailClient';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface MailRoutingApi {
  overview: MailRoutingOverview | null;
  loading: boolean;
  refreshing: boolean;
  /** overview 加载 / 刷新失败的错误信息 */
  error: string | null;
  /** 正在进行的写操作 key：token / clear / default:<zoneId> / create:<zoneId> / update:<ruleId> / delete:<ruleId> */
  busy: string | null;
  refresh: () => Promise<void>;
  load: () => Promise<void>;
  saveToken: (token: string) => Promise<MailRoutingOverview>;
  clearToken: () => Promise<void>;
  setDomainDefault: (zoneId: string, email: string) => Promise<void>;
  createAlias: (zoneId: string, input: MailAliasInput) => Promise<MailRoutingAlias>;
  updateAlias: (zoneId: string, ruleId: string, patch: MailAliasPatch) => Promise<MailRoutingAlias>;
  deleteAlias: (zoneId: string, ruleId: string) => Promise<void>;
}

export function useMailRouting(client: MailClient): MailRoutingApi {
  const [overview, setOverview] = useState<MailRoutingOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  const seq = useRef(0);
  const busyRef = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      seq.current++;
      busyRef.current++;
    };
  }, []);

  const load = useCallback(async (quiet = false) => {
    const s = ++seq.current;
    if (quiet) setRefreshing(true);
    else setLoading(true);
    try {
      const next = await client.routingOverview();
      if (!alive.current || s !== seq.current) return;
      setOverview(next);
      setError(null);
    } catch (e) {
      if (!alive.current || s !== seq.current) return;
      setError(errText(e));
    } finally {
      if (alive.current && s === seq.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(() => load(true), [load]);

  const mutate = useCallback(async <T,>(key: string, fn: () => Promise<T>): Promise<T> => {
    const b = ++busyRef.current;
    setBusy(key);
    try {
      return await fn();
    } finally {
      if (alive.current && b === busyRef.current) setBusy(null);
    }
  }, []);

  const patchDomain = useCallback((zoneId: string, fn: (d: MailRoutingDomain) => MailRoutingDomain) => {
    setOverview((prev) => prev ? {
      ...prev,
      domains: prev.domains.map((d) => (d.zoneId === zoneId ? fn(d) : d)),
    } : prev);
  }, []);

  const saveToken = useCallback(async (token: string) => {
    const trimmed = token.trim();
    if (!trimmed) throw new Error('请填写 Cloudflare API Token');
    const next = await mutate('token', () => client.routingSaveToken(trimmed));
    if (alive.current) {
      setOverview(next);
      setError(null);
    }
    return next;
  }, [client, mutate]);

  const clearToken = useCallback(async () => {
    await mutate('clear', async () => {
      await client.routingClearToken();
      await load();
    });
  }, [client, load, mutate]);

  const setDomainDefault = useCallback(async (zoneId: string, email: string) => {
    const trimmed = email.trim();
    if (!trimmed) throw new Error('请填写转发邮箱');
    await mutate(`default:${zoneId}`, async () => {
      await client.routingSetDomainDefault(zoneId, trimmed);
      if (alive.current) patchDomain(zoneId, (d) => ({ ...d, defaultTo: trimmed }));
    });
  }, [client, mutate, patchDomain]);

  const createAlias = useCallback(async (zoneId: string, input: MailAliasInput) => {
    const alias = await mutate(`create:${zoneId}`, () => client.routingCreateAlias(zoneId, input));
    if (alive.current) {
      patchDomain(zoneId, (d) => ({
        ...d,
        // 服务端在域名无默认转发时会把本次目的邮箱记为默认
        defaultTo: d.defaultTo || alias.to[0] || input.to,
        aliases: [...d.aliases.filter((a) => a.id !== alias.id), alias],
      }));
    }
    return alias;
  }, [client, mutate, patchDomain]);

  const updateAlias = useCallback(async (zoneId: string, ruleId: string, patch: MailAliasPatch) => {
    const alias = await mutate(`update:${ruleId}`, () => client.routingUpdateAlias(zoneId, ruleId, patch));
    if (alive.current) {
      patchDomain(zoneId, (d) => ({
        ...d,
        aliases: d.aliases.map((a) => (a.id === alias.id ? alias : a)),
      }));
    }
    return alias;
  }, [client, mutate, patchDomain]);

  const deleteAlias = useCallback(async (zoneId: string, ruleId: string) => {
    await mutate(`delete:${ruleId}`, async () => {
      await client.routingDeleteAlias(zoneId, ruleId);
      if (alive.current) patchDomain(zoneId, (d) => ({ ...d, aliases: d.aliases.filter((a) => a.id !== ruleId) }));
    });
  }, [client, mutate, patchDomain]);

  return {
    overview, loading, refreshing, error, busy,
    refresh, load: () => load(), saveToken, clearToken,
    setDomainDefault, createAlias, updateAlias, deleteAlias,
  };
}

/** 域名路由状态：ready/enabled → 已生效；misconfigured → 配置异常；未开启可能仍带 CF errors。 */
export function domainHealth(d: MailRoutingDomain): { ok: boolean; label: string; errors: string[] } {
  const errors = (d.errors ?? []).filter((e) => typeof e === 'string' && e.trim());
  if (d.status === 'misconfigured') return { ok: false, label: '配置异常', errors };
  if (d.enabled && (d.status === 'ready' || d.status === 'enabled' || !d.status)) return { ok: true, label: '已生效', errors };
  return { ok: false, label: '未开启', errors };
}
