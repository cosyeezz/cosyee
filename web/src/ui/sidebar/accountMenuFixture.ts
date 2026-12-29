// 菜单集成测试的合成数据。复用各用例的分族样本构造器，不注册分族读取路由。
import type {
  AccountDelta, AccountEntry, AccountFamily, AccountList, AccountQuota, AccountRow, AccountSnapshot,
  AgyAccountList, AgyQuota, CodexAccountList, CodexQuota, DshAccountList, DshQuota, KiroBalance, PiAccountList, UsageInfo,
} from '@cosyee/shared';
import { withMockQuota, type MockRow } from '../../dev/accountSnapshotMock';
import { accountStore } from '../../core/accounts';

type Reply = { status?: number; body: unknown };
type Routes = Record<string, (input: unknown) => Reply>;
type Call = { method: string; url: string; body: unknown };
type SeedList<L extends { list: unknown[] }, Q> = Omit<L, 'list'> & { list: (L['list'][number] & { quota?: Q | null })[] };
const empty = { fetchedAt: null, checkedAt: null, status: 'unavailable' } as const;
const sample = <T>(value: T | null | undefined, at?: number): AccountQuota & { value?: T | null } => value == null
  ? { ...empty, status: 'unknown' } : { status: 'ok', value, fetchedAt: at ?? 1, checkedAt: at ?? 1 };

function seed(routes: Routes, revision: number): AccountSnapshot {
  const read = <T>(name: string) => routes[name]?.(undefined).body as T | undefined;
  const claude = read<AccountList>('seed:claude');
  const agy = read<SeedList<AgyAccountList, AgyQuota>>('seed:agy');
  const codex = read<SeedList<CodexAccountList, CodexQuota>>('seed:codex');
  const dsh = read<SeedList<DshAccountList, DshQuota>>('seed:dsh');
  const pi = read<PiAccountList>('seed:pi');
  function family(data?: { installed?: boolean; duplicates?: number }) {
    return { installed: data?.installed ?? !!data, duplicates: data?.duplicates ?? 0 };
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
  const rows: MockRow[] = [];
  for (const a of claude?.list ?? []) {
    const { api, kiro, name, subscribedAt, apiTag, resetProbe, modelMap, codebuddy } = a;
    const usage = routes[`seed:quota:${a.id}`]?.(undefined);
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
  return { revision, rows: rows.map(withMockQuota), removed: [], displayGroups: [], delegateDefaults: {}, apiGroups: claude?.apiGroups ?? {}, families: {
    claude: { ...family(claude), duplicateKinds: claude?.duplicateKinds }, agy: family(agy), codex: family(codex), pi: family(pi), dsh: family(dsh),
    codebuddy: { ...family(), localImport: { available: false, nickname: null, added: false } },
  } };
}

/** 仅发送变化行。写操作通过 HTTP 回执，后台登录和探测通过单独推送。 */
function fixtureDelta(routes: Routes): AccountDelta {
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
    const url = raw;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const key = `${method} ${url}`;
    let reply = routes[key]?.(body);
    if (!reply && key === 'GET /api/accounts/snapshot') reply = { body: seed(routes, 1) };
    if (!reply) return new Response('{}', { status: 404 });
    if (method === 'POST' && url.startsWith('/api/manage/') && (reply.status ?? 200) < 400) {
      const frame = fixtureDelta(routes);
      const changed = frame.upserts.length || frame.removals.length || Object.keys(frame.families ?? {}).length;
      const delta = changed ? frame : null;
      reply = { body: { value: reply.body, revision: delta?.revision ?? frame.baseRevision, delta } };
    }
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
}
