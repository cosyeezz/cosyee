// 菜单集成测试的合成数据。复用各用例的分族样本构造器，不注册分族读取路由。
import type {
  AccountDelta, AccountEntry, AccountFamily, AccountList, AccountLogin, AccountQuota, AccountRow, AccountSnapshot,
  AgyAccountList, CodexAccountList, DshAccountList, KiroBalance, PiAccountList, UsageInfo,
} from '@cosyee/shared';
import { mockQuota } from '../../dev/accountSnapshotMock';
import { accountStore } from '../../core/accounts';

type Reply = { status?: number; body: unknown };
type Routes = Record<string, (input: unknown) => Reply>;
type Call = { method: string; url: string; body: unknown };
const empty = { value: null, fetchedAt: null, checkedAt: null, status: 'unavailable' } as const;
const sample = <T>(value: T | null | undefined, at?: number): AccountQuota<T> => value == null
  ? { ...empty, status: 'unknown' } : { status: 'ok', value, fetchedAt: at ?? 1, checkedAt: at ?? 1 };

function seed(routes: Routes, revision: number): AccountSnapshot {
  const read = <T>(name: string) => routes[name]?.(undefined).body as T | undefined;
  const claude = read<AccountList>('GET /api/accounts');
  const agy = read<AgyAccountList>('GET /api/agy-accounts');
  const codex = read<CodexAccountList>('GET /api/codex-accounts');
  const dsh = read<DshAccountList>('GET /api/dsh-accounts');
  const pi = read<PiAccountList>('GET /api/pi-accounts');
  function family(data?: { installed?: boolean; duplicates?: number; login: AccountLogin | null }) {
    const l = data?.login;
    return { installed: data?.installed ?? !!data, duplicates: data?.duplicates ?? 0,
      login: l ? { status: l.status, accountId: l.accountId, method: l.method, provider: l.provider } : null };
  }
  function common(a: Pick<AccountEntry, 'id' | 'label' | 'active' | 'plan' | 'disabled' | 'maxRuns' | 'delegateDefault' | 'showInQuota'> & {
    place?: AccountRow['place']; loggedIn: boolean | null; isDefault?: boolean; running?: number; loginExpiresAt?: number | null;
  }) {
    const status: AccountRow['login']['status'] = a.loggedIn === null ? 'unknown' : a.loggedIn ? 'loggedIn' : 'loggedOut';
    return { id: a.id, place: a.place === undefined ? 'host' as const : a.place, label: a.label, plan: a.plan, active: a.active, isDefault: !!a.isDefault, running: a.running ?? 0,
      unifiedQuota: { family: 'claude' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
      disabled: !!a.disabled, delegateDefault: !!a.delegateDefault, showInQuota: a.showInQuota !== false, maxRuns: a.maxRuns ?? 12,
      displayGroupId: null, login: { status, lastLoginAt: null, checkedAt: null, expiresAt: a.loginExpiresAt ?? null } };
  }
  const rows: AccountRow[] = [];
  for (const a of claude?.list ?? []) {
    const { api, kiro, name, subscribedAt, apiTag, resetProbe, modelMap, codebuddy } = a;
    const usage = routes[`GET /api/${kiro ? 'kiro/balance' : 'usage'}?account=${a.id}`]?.(undefined);
    const info = usage?.body as UsageInfo | undefined;
    rows.push({ family: 'claude', ...common(a), ...(kiro?.vm && { place: 'vm' as const }), name, subscribedAt, apiTag, resetProbe, modelMap, codebuddy,
      api: api && { origin: api.baseUrl ? new URL(api.baseUrl).origin : null, authType: api.authType, followsGroup: api.followsGroup, models: api.models },
      kiro: kiro && { method: kiro.method, proxy: kiro.proxy, credential: kiro.credential, models: kiro.models, modelsCustom: kiro.modelsCustom,
        kirocli: kiro.kirocli, vm: kiro.vm, kirocliDelegateDefault: kiro.kirocliDelegateDefault },
      quota: api ? empty : usage?.status && usage.status >= 400 ? { ...empty, status: 'failed' }
        : !info ? { ...empty, status: 'unknown' } : kiro ? sample({ kind: 'kiro' as const, info: usage!.body as KiroBalance })
          : sample({ kind: 'claude' as const, info }, info.at) });
  }
  for (const a of agy?.list ?? []) rows.push({ family: 'agy', ...common(a), email: a.email, resetProbe: a.resetProbe, quota: sample(a.quota, a.quota?.at) });
  for (const a of codex?.list ?? []) rows.push({ family: 'codex', ...common(a), email: a.email, authMode: a.authMode, planType: a.planType,
    resetProbe: a.resetProbe, quota: a.authMode === 'apiKey' ? empty : sample(a.quota, a.quota?.fetchedAt) });
  for (const a of dsh?.list ?? []) rows.push({ family: 'dsh', ...common(a), email: a.email, authMode: a.authMode,
    origin: a.baseUrl ? new URL(a.baseUrl).origin : null, quota: sample(a.quota, a.quota?.fetchedAt) });
  for (const a of pi?.list ?? []) rows.push({ family: 'pi', ...common(a), email: a.email, provider: a.provider, providerName: a.providerName, authType: a.authType, quota: empty });
  for (const row of rows) row.unifiedQuota = mockQuota(row);
  return { revision, rows, removed: [], displayGroups: [], delegateDefaults: {}, apiGroups: claude?.apiGroups ?? {}, families: {
    claude: { ...family(claude), duplicateKinds: claude?.duplicateKinds }, agy: family(agy), codex: family(codex), pi: family(pi), dsh: family(dsh),
    codebuddy: { ...family(), localImport: { available: false, nickname: null, added: false } },
  } };
}

/** 仅发送变化行。写操作通过 HTTP 回执，后台登录和探测通过单独推送。 */
export function fixtureDelta(routes: Routes): AccountDelta {
  const before = accountStore.getSnapshot()!;
  const after = seed(routes, before.revision + 1);
  const key = (row: AccountRow) => `${row.family}:${row.id}`;
  const old = new Map(before.rows.map(row => [key(row), row]));
  const upserts = after.rows.filter(row => {
    const prev = old.get(key(row));
    old.delete(key(row));
    return JSON.stringify(prev) !== JSON.stringify(row);
  });
  const removals = [...old.values()].map(({ family, id }) => ({ family, id }));
  const families = Object.fromEntries((Object.keys(after.families) as AccountFamily[])
    .filter(k => JSON.stringify(before.families[k]) !== JSON.stringify(after.families[k])).map(k => [k, after.families[k]]));
  return { baseRevision: before.revision, revision: after.revision, upserts, removals, families,
    removedUpserts: [...old.values()].map(row => ({ family: row.family, id: row.id, label: row.label, removedAt: Date.now(),
      kind: row.family !== 'claude' ? row.family : row.kiro ? 'kiro' : row.api ? 'api' : 'claude' })) };
}

export function menuFetch(routesOf: () => Routes, calls: Call[]) {
  accountStore.clear();
  return async (raw: string, init?: RequestInit) => {
    const routes = routesOf();
    const method = init?.method ?? 'GET';
    const url = raw.replace(/\?accountDelta=1$/, '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const key = `${method} ${url}`;
    const blocked = /^GET \/api\/(?:(?:agy-|codex-|pi-|dsh-|codebuddy-)?accounts|usage|kiro\/balance)(?:\?|$)/.test(key);
    let reply = blocked ? undefined : routes[key]?.(body);
    if (!reply && key === 'GET /api/accounts/snapshot') reply = { body: seed(routes, 1) };
    if (!reply && key.startsWith('GET /api/accounts/current-login?family=')) reply = { body: null };
    if (!reply) return new Response('{}', { status: 404 });
    if (raw !== url && (reply.status ?? 200) < 400) {
      const frame = fixtureDelta(routes);
      const changed = frame.upserts.length || frame.removals.length || Object.keys(frame.families ?? {}).length;
      const delta = changed ? frame : null;
      reply = { body: { value: reply.body, revision: delta?.revision ?? frame.baseRevision, delta } };
    }
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
}
