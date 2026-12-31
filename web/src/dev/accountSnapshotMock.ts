// 两个独立预览页共用的内存后端。只替换 fetch，保留真实 api 的拆包、增量合并和订阅路径。
import {
  COMPONENT_GROUPS, DEFAULT_DELEGATE_MAX_RUNS, isAccountFamily, familyOfKind, isAccountKind,
  type AccountDelta, type AccountDisplayGroupRequest, type AccountFamily, type AccountKey, type AccountKind,
  type LoginFlowView, type AccountMutationResult, type AccountRow, type AccountSnapshot,
  type AccountUsage, type ApiModelMap, type ComponentList, type DelegateAccountGroup,
  type PiLoginMethod, type UsageInfo,
  classifyAgyWindow, codexWindowLabel, quotaSeverity, clampQuotaPercent,
  type AccountQuota, type UnifiedQuotaSnapshot, type UnifiedQuotaWindow, type AgyQuota, type CodexQuota,
  type KiroBalance, type DshQuota, type CodeBuddyCredits, type CodeBuddyQuotaObserved,
} from '@cosyee/shared';
import { accountStore } from '../core/accounts';
import { BROWSER_OPEN_EVENT } from '../ui/browser/links';

// 仅内存后端和测试构造器接受分族输入；快照和增量只发布统一窗口。
type Seed<T> = AccountQuota & { value?: T | null };
type Data = { claude: { kind: 'claude'; info: UsageInfo } | { kind: 'kiro'; info: KiroBalance };
  agy: AgyQuota; codex: CodexQuota; dsh: DshQuota; codebuddy: CodeBuddyQuotaObserved[]; pi: never };
export type MockRow = { [F in AccountFamily]: Extract<AccountRow, { family: F }> & { quota: Seed<Data[F]> }
  & (F extends 'codebuddy' ? { credits: Seed<CodeBuddyCredits> } : object) }[AccountFamily];

const H = 3_600_000;
const D = 24 * H;
const unavailable = { status: 'unavailable', checkedAt: null, fetchedAt: null } as const;
const unknown = { ...unavailable, status: 'unknown' } as const;
const sample = <T>(value: T, at: number) => ({ status: 'ok' as const, checkedAt: at, fetchedAt: at, value });
const apiOrigin = 'https://gateway.example.invalid';
const mockApi = {
  baseUrl: apiOrigin, authType: 'authToken' as const, keyHint: '',
  models: { alias: { opus: { id: 'glm-4.6', label: 'GLM 4.6', m1: true }, haiku: { id: 'glm-4.5-air' } }, extra: [{ id: 'kimi-k2-turbo-preview', label: 'Kimi' }] },
};
const localImport = { available: false, nickname: null, added: false };
const codePrompt = { id: 'p2', kind: 'code', message: '在浏览器完成授权后，把页面上显示的授权码粘贴到这里' } as const;
const loginUrl = (kind: string) => kind === 'kiro' ? 'https://example.invalid/mock-kiro' : `about:blank#mock-${kind}`;
const matches = (a: AccountKey, b: AccountKey) => a.family === b.family && a.id === b.id;

function common(id: string, label: string, at: number) {
  return {
    id, label, place: 'host' as const, plan: null, active: false, isDefault: id === 'default', disabled: false, delegateDefault: false,
    unifiedQuota: { family: 'claude' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
    running: 0, showInQuota: true, maxRuns: DEFAULT_DELEGATE_MAX_RUNS, displayGroupId: null,
    login: { status: 'loggedIn' as const, checkedAt: at, lastLoginAt: at - 3 * D, expiresAt: null },
  };
}

function codexQuota(at: number, planType: string, short: number, week: number) {
  return sample({ fetchedAt: at, planType, groups: [{
    limitId: 'codex',
    primary: { usedPercent: short, windowMins: 300, resetsAt: at + (planType === 'pro' ? 55 * 60_000 : 2.4 * H) },
    secondary: { usedPercent: week, windowMins: 10080, resetsAt: at + (planType === 'pro' ? 2.5 : 4) * D },
  }] }, at);
}

export function withMockQuota(row: MockRow): AccountRow {
  const { value: _value, ...quota } = row.quota;
  if (quota.fetchedAt !== null && quota.fullAt === undefined) quota.fullAt = quota.fetchedAt;
  const unifiedQuota = mockQuota(row);
  if ('provider' in row) return { ...row, quota: unavailable, unifiedQuota };
  if ('credits' in row) {
    const { value: _credits, ...credits } = row.credits;
    return { ...row, quota, credits, unifiedQuota };
  }
  return { ...row, quota, unifiedQuota };
}

function mockQuota(row: MockRow): UnifiedQuotaSnapshot {
  const value = row.quota.value;
  const family = ('kiro' in row && row.kiro) || (value && 'kind' in value && value.kind === 'kiro') ? 'kiro' : row.family;
  const q: UnifiedQuotaSnapshot = { family, sampledAt: row.quota.fetchedAt, windows: [], unavailableReason: 'no_data' };
  if ('kiro' in row && row.kiro?.vm) return { ...q, sampledAt: null, unavailableReason: 'vm_unsupported' };
  if ('provider' in row) return { ...q, unavailableReason: 'unsupported' };
  function add(key: string, label: string, kind: UnifiedQuotaWindow['kind'], percent: number | null,
    resetsAt: number | null, extra: Partial<UnifiedQuotaWindow> = {}) {
    if (percent !== null && (!Number.isFinite(percent) || percent < 0 || percent > 100)) return;
    q.windows.push({ key, label, kind, usedPercent: percent, resetsAt, sampledAt: q.sampledAt, severity: quotaSeverity(percent),
      unavailableReason: null, rejected: false, ...extra });
  }
  if (value && 'kind' in value) {
    if ('limits' in value.info) {
      q.sampledAt = value.info.at;
      if (!Array.isArray(value.info.limits)) return q;
      value.info.limits.forEach((l, i) => add(`${l.kind}:${l.model ?? ''}:${i}`, l.kind === 'session' ? '5h' : l.model ?? '本周',
        l.kind === 'weekly' || l.kind === 'session' ? l.kind : 'scoped', l.percent, l.resetsAt,
        { severity: quotaSeverity(l.percent, l.rejected ? 'rejected' : l.severity), rejected: !!l.rejected }));
    } else {
      const balance = value.info;
      q.detail = { kind: 'kiro', balance };
      const { used, limit, resetsAt } = balance;
      if (Number.isFinite(used) && Number.isFinite(limit) && used >= 0 && limit > 0) {
        add('kiro', '本月', 'monthly', clampQuotaPercent(used / limit * 100), resetsAt, { value: `${used} / ${limit}` });
      }
    }
  } else if (value && 'groups' in value) {
    if ('at' in value) {
      q.sampledAt = value.at;
      for (const g of value.groups) for (const b of g.buckets) add(`${g.name}:${b.window}`, classifyAgyWindow(b.window).label,
        'scoped', b.percent, b.resetsAt, { group: g.name, severity: b.severity });
    } else for (const g of value.groups) for (const slot of ['primary', 'secondary'] as const) {
      const w = g[slot];
      if (w) add(`${g.limitId}:${slot}`, codexWindowLabel(w.windowMins, slot), slot === 'primary' ? 'session' : 'weekly', w.usedPercent, w.resetsAt);
    }
  } else if ('credits' in row) {
    const credits = row.credits.value;
    if (credits) {
      q.detail = { kind: 'codebuddy', credits };
      q.sampledAt = credits.at;
      for (const g of credits.groups) if (g.total > 0) add(`cr:${g.kind || g.name}`, g.kind.startsWith('slice') ? '今日' : g.name,
        'credit', clampQuotaPercent(g.used / g.total * 100), g.resetsAt ?? null);
      if (credits.total) add('cr:total', '积分', 'credit', clampQuotaPercent((credits.used ?? 0) / credits.total * 100), null);
    }
    for (const m of row.quota.value ?? []) add(`cb:${m.model}`, m.model, 'scoped', m.percent, m.resetAt, { sampledAt: m.at });
  } else if (value && 'wallets' in value) {
    q.detail = { kind: 'dsh', balance: value };
    for (const w of value.wallets) add(w.currency, '余额', 'balance', null, null, { amount: w.total, currency: w.currency,
      severity: value.available === false || w.total <= 0 ? 'critical' : 'normal' });
  }
  if (q.windows.length) q.unavailableReason = null;
  return q;
}

function initialSnapshot(params: URLSearchParams, now: number): AccountSnapshot {
  const ledger = params.get('dev') === 'ledger';
  const enabled = (family: AccountFamily) => !['none', 'missing'].includes(params.get(family) ?? '');
  const familyState = (family: AccountFamily) => ({ installed: params.get(family) !== 'missing', duplicates: 0 });
  const base = (id: string, label = '') => common(id, label, now);
  const loggedOut = { status: 'loggedOut' as const, checkedAt: now, lastLoginAt: null, expiresAt: null };
  const usage = (limits: UsageInfo['limits']) => sample({ kind: 'claude' as const, info: { at: now, limits } }, now);
  const rows: MockRow[] = [
    { ...base('default'), family: 'claude', name: 'cosyeey', plan: ledger ? 'Max' : 'Pro', active: true, delegateDefault: true,
      subscribedAt: now - 18 * D, login: { ...base('default').login, expiresAt: now + 22 * D }, quota: usage([
        { kind: 'session', percent: 71, severity: 'normal', resetsAt: now + 2 * H + 29 * 60_000 },
        { kind: 'weekly', percent: 37, severity: 'normal', resetsAt: now + 3 * D },
      ]) },
    { ...base('a1'), family: 'claude', name: 'cosyeex', plan: 'Pro', subscribedAt: now - 25 * D,
      login: { ...base('a1').login, expiresAt: now + 3.2 * D }, quota: usage([
        { kind: 'session', percent: 94, severity: 'critical', resetsAt: now + 49 * 60_000 },
        { kind: 'weekly', percent: 80, severity: 'warning', resetsAt: now + 5 * D },
        { kind: 'scoped', model: 'Opus', percent: 12, severity: 'normal', resetsAt: now + 5 * D },
      ]) },
    { ...base('a4', '主力'), family: 'claude', name: 'team-max', plan: 'Max', subscribedAt: now - 63 * D,
      login: { ...base('a4').login, status: 'invalid', expiresAt: now - 2 * H }, quota: usage([
        { kind: 'session', percent: 18, severity: 'normal', resetsAt: now + 4 * H + 12 * 60_000 },
        { kind: 'weekly', percent: 55, severity: 'normal', resetsAt: null },
      ]) },
    { ...base('a5', '备用'), family: 'claude', name: 'backup-acct', plan: 'Pro', disabled: true,
      quota: usage([{ kind: 'session', percent: 5, severity: 'normal', resetsAt: now + 4 * H + 50 * 60_000 }]) },
    { ...base('a3', '公司'), family: 'claude', name: 'someone-with-a-really-long-display-name', plan: 'Max', login: loggedOut, quota: unknown },
    { ...base('a2', 'RS'), family: 'claude', name: null, quota: unavailable,
      api: { origin: apiOrigin, authType: mockApi.authType, models: mockApi.models } },
    { ...base('k1', 'Kiro 个人'), family: 'claude', name: 'Kiro 个人',
      kiro: { method: 'builderId', proxy: 'ready', credential: 'ok', kirocli: true },
      modelMap: { custom: false, autoUpdates: true, source: 'kiro.rs' },
      quota: sample({ kind: 'kiro', info: { subscription: 'Kiro Pro', used: ledger ? 184.5 : 120, limit: 500, resetsAt: now + (ledger ? 4 : 6) * D } }, now) },
    ...['dev.team@example.com', 'dev.team2@example.com', 'ops@example.com'].map((email, i): MockRow => {
      const limit = i === 2 ? 1000 : 2000;
      return { ...base(`kq${i}`), family: 'claude', name: email, plan: 'Kiro',
        kiro: { method: 'idc', proxy: 'ready', credential: 'quota', email, kirocli: true },
        quota: sample({ kind: 'kiro', info: { subscription: 'KIRO PRO+', used: limit, limit, resetsAt: now + 4 * D } }, now) };
    }),
    { ...base('agy-main'), family: 'agy', email: 'alex.chen@example.com', active: true, plan: 'Pro',
      quota: sample({ at: now, groups: [{ name: 'Gemini', buckets: [{ window: '5h', percent: 32, severity: 'normal', resetsAt: now + H }] }] }, now) },
    { ...base('agy-work', '工作'), family: 'agy', email: 'alex@studio.example', running: 2, quota: { ...unknown, status: 'failed', checkedAt: now } },
    { ...base('agy-mail'), family: 'agy', email: 'a.very.long.mailbox.name@workspace.example', quota: unknown },
    { ...base('agy-2', '备用账号'), family: 'agy', login: loggedOut, quota: unknown },
    { ...base('default'), family: 'codex', email: 'dev@example.com', plan: 'plus', planType: 'plus', authMode: 'chatgpt',
      active: !ledger, delegateDefault: !ledger, quota: codexQuota(now, 'plus', 42, 18) },
    { ...base('codex-pro', '主力 Pro'), family: 'codex', email: 'pro@studio.example', plan: 'pro', planType: 'pro', authMode: 'chatgpt',
      active: ledger, delegateDefault: ledger, running: ledger ? 0 : 1, quota: codexQuota(now, 'pro', 86, 92) },
    { ...base('codex-api', 'API 备用'), family: 'codex', email: null, planType: null, authMode: 'apiKey', quota: unavailable },
    { ...base('codex-off', '过期账号'), family: 'codex', email: 'old@example.com', plan: 'free', planType: 'free', authMode: 'chatgpt',
      login: { ...loggedOut, status: 'invalid', expiresAt: now - H }, quota: unknown },
    { ...base('pi-claude'), family: 'pi', provider: 'anthropic', providerName: 'Anthropic', authType: 'oauth', plan: 'Claude Pro / Max',
      active: true, running: 1, email: 'me@studio.example', quota: unavailable },
    { ...base('pi-ds', 'DeepSeek 备用'), family: 'pi', provider: 'deepseek', providerName: 'DeepSeek', authType: 'apiKey', email: null, quota: unavailable },
    { ...base('pi-gw', '公司网关'), family: 'pi', provider: 'cosyee-custom', providerName: 'llm.example.com', authType: 'custom', email: null, quota: unavailable },
    { ...base('pi-off'), family: 'pi', provider: 'openai-codex', providerName: 'ChatGPT Plus / Pro (Codex)', authType: 'oauth', plan: 'ChatGPT Plus / Pro',
      login: { ...loggedOut, status: 'invalid' }, email: 'old@example.com', quota: unavailable },
    { ...base('dsh-main'), family: 'dsh', active: true, email: 'wallet@example.com', authMode: 'account', origin: null,
      quota: sample({ fetchedAt: now, wallets: [{ currency: 'CNY', total: 28, granted: 8, toppedUp: 20 }], available: true }, now) },
    { ...base('cb-sky'), family: 'codebuddy', nickname: 'Sky', plan: 'Pro', source: 'browser', active: true,
      quota: sample([{ model: 'hy4-flash', percent: 26, resetAt: now + D, at: now }], now),
      credits: sample({ credits: 360, total: 500, used: 140, at: now, groups: [{ kind: 'base', name: '套餐', total: 500, used: 140, remain: 360, resetsAt: now + D }] }, now) },
  ];
  if (params.get('vm') === '1') {
    const vm = (id: string, label: string, loggedIn: boolean): AccountRow => ({ ...base(id, label), place: 'vm', family: 'claude', name: label, quota: unavailable,
      ...(!loggedIn && { login: loggedOut }),
      kiro: { method: 'builderId', proxy: 'stopped', credential: 'unknown', vm: true, kirocli: loggedIn, ...(!loggedIn && { kirocliReason: '还没有登录' }) } });
    rows.push(vm('kv1', 'Kiro 虚拟机', true), vm('kv2', '名字特别长的 Kiro 虚拟机账号用来看截断', false));
  }
  const large = params.get('count') === '100' || params.get('codex') === '100';
  if (large && enabled('codex')) {
    for (let n = 5; n <= 100; n++) {
      rows.push({ ...base(`codex-${n}`, `账号 ${n}`), family: 'codex', email: `dev${n}@example.com`, plan: 'plus', planType: 'plus',
        authMode: 'chatgpt', quota: codexQuota(now, 'plus', n * 7 % 101, n * 13 % 101) });
    }
  }
  // 保留旧样例的 API / 未登录行。小样本也可用 quota=... 单独重现带旧值的异常状态。
  const status = params.get('quota');
  for (const row of rows) {
    if (row.family !== 'codex' || !row.quota.value) continue;
    const state = row.id === 'codex-pro' ? status : ({ 'codex-5': 'failed', 'codex-6': 'expired', 'codex-7': 'resetPending' } as Record<string, string>)[row.id];
    if (state !== 'failed' && state !== 'expired' && state !== 'resetPending') continue;
    const at = state === 'resetPending' ? now - 2 * 60_000 : now - H;
    const value = row.quota.value;
    value.fetchedAt = at;
    if (state === 'resetPending') value.groups[0]!.primary!.resetsAt = now - 60_000;
    row.quota = { status: state, value, fetchedAt: at, checkedAt: state === 'failed' ? now : at };
  }
  const duplicates = Number(params.get('dup'));
  return {
    revision: 1, rows: rows.filter(r => enabled(r.family)).map(withMockQuota), removed: [], displayGroups: [], apiGroups: {}, delegateDefaults: {},
    families: {
      claude: { ...familyState('claude'), duplicates: Number.isSafeInteger(duplicates) && duplicates > 0 ? duplicates : 0 },
      agy: familyState('agy'), codex: familyState('codex'), pi: familyState('pi'), dsh: familyState('dsh'),
      codebuddy: { ...familyState('codebuddy'), localImport },
    },
  };
}

export function groupOf(row: AccountRow): AccountKind {
  return row.family !== 'claude' ? row.family : row.kiro ? 'kiro' : row.api ? 'api' : 'claude';
}

function refreshed(row: AccountRow, at: number): AccountRow {
  const login = { ...row.login, checkedAt: at };
  if ('provider' in row || row.quota.status === 'unavailable') return { ...row, login };
  const q = row.unifiedQuota;
  if ('planType' in row) {
    const quota = codexQuota(at, row.planType ?? 'plus', ((q.windows[0]?.usedPercent ?? 0) + 1) % 101, q.windows[1]?.usedPercent ?? 0);
    return withMockQuota({ ...row, login, quota });
  }
  const status = { status: 'ok' as const, checkedAt: at, fetchedAt: at };
  if ('credits' in row && q.detail && 'credits' in q.detail) {
    return { ...row, login, credits: status, unifiedQuota: { ...q, sampledAt: at,
      windows: q.windows.map(w => w.kind === 'credit' ? { ...w, sampledAt: at } : w),
      detail: { ...q.detail, credits: { ...q.detail.credits, at } } } };
  }
  if (q.sampledAt === null) return { ...row, login, quota: { ...unknown, status: 'failed', checkedAt: at } };
  const detail = q.detail && 'balance' in q.detail && 'wallets' in q.detail.balance
    ? { kind: 'dsh' as const, balance: { ...q.detail.balance, fetchedAt: at } } : q.detail;
  return { ...row, login, quota: status, unifiedQuota: { ...q, sampledAt: at, detail,
    windows: q.windows.map(w => ({ ...w, sampledAt: at })) } };
}

const components: ComponentList = { list: ['kiro', 'kirocli'].map((id) => ({
  id: id === 'kiro' ? 'kiro' : 'kirocli', name: id === 'kiro' ? 'kiro.rs' : 'Kiro CLI', installed: true, custom: false,
  version: '0.9.9', latest: '0.9.9', updateAvailable: false, checkedAt: null, checkError: null, autoUpdate: true,
  busy: 0, pending: false, updatedBy: 'server', installable: true, job: null,
  ...(id === 'kiro' ? { service: { state: 'ready', error: null, enabled: true, outdated: false, port: 21395, accounts: { total: 4, usable: 1 } } } : {}),
})) };

// 只给新查询覆盖安装状态；不修改旧组件资料，也不启动安装或探测。
function kiroComponent(install: string | null): ComponentList['list'][number] {
  const engine = components.list[0];
  if (install !== 'running' && install !== 'failed' && install !== 'missing') return engine;
  return {
    ...engine, installed: false, version: null,
    job: install === 'missing' ? null : { kind: 'install', state: install, error: null },
    service: engine.service && { ...engine.service, state: 'stopped', port: null },
  };
}

type Kind = AccountFamily | 'kiro';
function newAccount(kind: Kind, flow: LoginFlowView, id: string, at: number): MockRow {
  const base = common(id, '', at);
  const method = flow.waiting?.method;
  const provider = 'anthropic';
  const email = `${id}@example.com`;
  switch (kind) {
    case 'claude': return { ...base, family: kind, name: email, quota: unknown };
    case 'kiro': return { ...base, family: 'claude', name: email, kiro: { method: method === 'apiKey' ? 'apiKey' : 'builderId', proxy: 'ready', credential: 'ok', kirocli: true }, quota: unknown };
    case 'agy': return { ...base, family: kind, email, quota: unknown };
    case 'pi': return { ...base, family: kind, provider, providerName: provider, authType: (method ?? 'oauth') as PiLoginMethod, email: null, quota: unavailable };
    case 'codebuddy': return { ...base, family: kind, source: method === 'importLocal' ? 'importLocal' : 'browser', nickname: id, quota: unknown, credits: unknown };
    case 'dsh': return { ...base, family: kind, authMode: method === 'apiKey' ? 'apiKey' : 'account', origin: null, email, quota: unknown };
    case 'codex': return method === 'apiKey'
      ? { ...base, family: kind, authMode: 'apiKey', email: null, quota: unavailable }
      : { ...base, family: kind, authMode: 'chatgpt', email, plan: 'plus', planType: 'plus', quota: codexQuota(at, 'plus', 0, 0) };
  }
}

/** GET 登录轮询完成没有写回执；只对这类后台变化模拟一次 WS 投递。 */
export function createAccountSnapshotMock(params: URLSearchParams, now = Date.now(), push?: (message: import('@cosyee/shared').AccountDeltaMessage) => void) {
  const fixture = new URLSearchParams(params);
  if (!fixture.has('dup')) fixture.set('dup', '2');
  if (!fixture.has('quota')) fixture.set('quota', 'failed');
  const state = initialSnapshot(fixture, now);
  state.removed.push({ family: 'codex', kind: 'codex', id: 'codex-removed', label: '已移除的备用账号', removedAt: now - D });
  const flows = new Map<string, LoginFlowView>();
  let seq = 0;
  const clock = () => Math.max(now + 1, Date.now());
  const get = (key: AccountKey) => {
    const row = state.rows.find(r => matches(r, key));
    if (!row) throw new Error('账号不存在');
    return row;
  };
  function commit(changes: Partial<AccountDelta> = {}): AccountMutationResult {
    if (!Object.keys(changes).length) return { revision: state.revision, delta: null };
    const delta: AccountDelta = { baseRevision: state.revision, revision: ++state.revision, upserts: [], removals: [], ...changes };
    for (const key of delta.removals) state.rows.splice(state.rows.indexOf(get(key)), 1);
    for (const row of delta.upserts) {
      const i = state.rows.findIndex(r => matches(row, r));
      state.rows[i < 0 ? state.rows.length : i] = row;
    }
    if (delta.removedUpserts) state.removed.push(...delta.removedUpserts);
    for (const key of delta.removedRemovals ?? []) state.removed = state.removed.filter(r => !matches(r, key));
    for (const group of delta.displayGroupUpserts ?? []) {
      const i = state.displayGroups.findIndex(g => g.family === group.family && g.groupId === group.groupId);
      state.displayGroups[i < 0 ? state.displayGroups.length : i] = group;
    }
    for (const key of delta.displayGroupRemovals ?? []) state.displayGroups = state.displayGroups.filter(g => g.family !== key.family || g.groupId !== key.groupId);
    Object.assign(state.families, delta.families);
    for (const [tag, value] of Object.entries(delta.apiGroups ?? {})) {
      if (value) state.apiGroups = { ...state.apiGroups, [tag]: value };
      else delete state.apiGroups[tag];
    }
    for (const group of Object.keys(delta.delegateDefaults ?? {}) as DelegateAccountGroup[]) {
      const id = delta.delegateDefaults![group];
      if (id) state.delegateDefaults[group] = id;
      else delete state.delegateDefaults[group];
    }
    return { revision: state.revision, delta };
  }

  function displayGroup(body: AccountDisplayGroupRequest): AccountMutationResult {
    const { family, op } = body;
    if (!isAccountFamily(family)) throw new Error('未知服务商');
    const group = op === 'create' ? null : state.displayGroups.find(g => g.family === family && g.groupId === body.groupId);
    if (!group && op !== 'create' && !(op === 'set' && body.groupId === null)) throw new Error('展示组不存在');
    if (op === 'set') {
      const row = get(body);
      return row.displayGroupId === body.groupId ? commit() : commit({ upserts: [{ ...row, displayGroupId: body.groupId }] });
    }
    if (op === 'delete') return commit({
      displayGroupRemovals: [{ family, groupId: body.groupId }],
      upserts: state.rows.filter(r => r.family === family && r.displayGroupId === body.groupId).map(r => ({ ...r, displayGroupId: null })),
    });
    const name = body.name.trim();
    if (!name) throw new Error('请输入展示组名称');
    if (group?.name === name) return commit();
    if (state.displayGroups.some(g => g.family === family && g.name === name)) throw new Error('展示组已存在');
    return commit({ displayGroupUpserts: [{ family, name, groupId: group?.groupId ?? `group-${++seq}` }] });
  }

  function usage(row: AccountRow): AccountUsage {
    const next = state.rows.find(r => r.family === row.family && r !== row && r.login.status === 'loggedIn' && !r.disabled);
    const delegateDefault: DelegateAccountGroup[] = row.delegateDefault ? [groupOf(row)] : [];
    if (row.family === 'claude' && row.kiro?.kirocliDelegateDefault) delegateDefault.push('kirocli');
    return { running: row.running ?? 0, boundSessions: 0, isDefault: row.active, nextDefault: next?.id ?? null, delegateDefault };
  }

  function remove(row: AccountRow): AccountMutationResult {
    const { family, id } = row;
    const { nextDefault, delegateDefault } = usage(row);
    const upserts: AccountRow[] = [];
    if (row.active && nextDefault) upserts.push({ ...get({ family, id: nextDefault }), active: true });
    if (family === 'codebuddy') {
      for (const other of state.rows) {
        if (other.family === 'claude' && other.codebuddy?.accountId === id) {
          upserts.push({ ...other, codebuddy: { accountId: id, loggedIn: false }, login: { ...other.login, status: 'invalid' } });
        }
      }
    }
    return commit({ upserts, removals: [{ family, id }], removedUpserts: [{ family, id, kind: groupOf(row), label: row.label || ('email' in row && row.email) || id, removedAt: clock() }],
      ...(delegateDefault.length ? { delegateDefaults: Object.fromEntries(delegateDefault.map(g => [g, null])) } : {}) });
  }

  function start(kind: Kind, method?: string) {
    const family = familyOfKind(kind);
    const failed = params.get('state') === 'failed';
    const flow: LoginFlowView = {
      authClass: method === 'apiKey' || method === 'custom' ? 'api' : 'oauth',
      stopping: false,
      kind, family, flowId: `${kind}-L${++seq}`, route: { place: 'host' }, mode: 'add', targetAccountId: null,
      accountId: null, status: failed ? 'failed' : 'waiting', createdAt: now, updatedAt: now,
      ...(!failed && { waiting: { input: 'none' as const, openIn: null, authCode: 'none' as const, method,
        url: loginUrl(kind), userCode: kind === 'kiro' ? 'ABCD-1234' : method === 'deviceAuth' ? 'WXYZ-9876' : null,
        prompt: kind === 'pi' ? codePrompt : null } }),
    };
    flows.set(flow.flowId, flow);
    return { ...commit(), value: flow };
  }
  const dlg = params.get('dlg');
  if ((isAccountFamily(dlg) || dlg === 'kiro') && ['waiting', 'failed'].includes(params.get('state') ?? '')) {
    start(dlg, dlg === 'codex' ? 'deviceAuth' : params.get('method') ?? undefined);
  }
  const pending = params.get('pending');
  if (!dlg && isAccountFamily(pending)) start(pending, pending === 'codex' ? 'deviceAuth' : undefined);

  function request(url: URL, method: string, body: Record<string, unknown>): unknown {
    const { pathname: path, searchParams: q } = url;
    const write = (result: AccountMutationResult, value: unknown = { ok: true }) => ({ value, ...result });
    const loginPath = '/api/manage/logins';
    if (path === loginPath || path.startsWith(loginPath + '/')) {
      if (url.search) throw new Error('无效登录查询');
      if (method === 'GET' && path === loginPath) {
        return [...flows.values()].filter(f => f.status === 'waiting').map(({ waiting, ...view }) => ({ ...view, hasWaitingPrompt: !!waiting, hasDuplicate: false, mine: true }));
      }
      if (path !== loginPath) {
        const [id, action, extra] = path.slice(loginPath.length + 1).split('/');
        const flow = flows.get(id);
        if (!flow) return new Response('{}', { status: 404 });
        const { kind } = flow;
        if (method === 'GET' && !action) {
          if (params.get('loginError') === '1') throw new Error('模拟登录查询失败');
          if (flow.status === 'waiting' && kind === 'codex' && !pending && !dlg) {
            const accountId = `${kind}-new-${++seq}`;
            const row = withMockQuota(newAccount(kind, flow, accountId, clock()));
            Object.assign(flow, { status: 'done', accountId, waiting: undefined });
            const { delta } = commit({ upserts: [row] });
            if (delta) push?.({ t: 'accounts.delta', delta });
          }
          return flow;
        }
        if (method === 'POST' && action === 'cancel' && !extra) {
          flows.delete(id);
          return write(commit(), { status: 'failed' });
        }
        throw new Error('无效登录查询');
      }
      if (method !== 'POST' || !isAccountKind(body.kind)) throw new Error('无效登录查询');
      if (body.kind !== 'api') return start(body.kind, String(body.method ?? ''));
      body = { ...body, ...body.extra as object, id: body.accountId };
    }
    if (method === 'GET') {
      switch (path) {
        case '/api/accounts/snapshot': return state;
        case '/api/vault/status': return null;
        case '/api/features': {
          const off = { saved: false, active: false, locked: false };
          return { features: { observability: off } };
        }
        case '/api/browser': return { profiles: [{ id: 'default', name: '模拟身份', running: false, display: 'closed', owner: 'ai', url: null, title: null, viewers: 0 }] };
        case '/api/components':
          if (!url.search || (q.size === 1 && COMPONENT_GROUPS.some(group => q.get('group') === group))) return components;
          if (url.search !== '?scope=kiro') throw new Error('无效组件查询');
          return { list: [kiroComponent(fixture.get('kiroInstall')), components.list[1]] } satisfies ComponentList;
      }
    }
    if (method !== 'POST') throw new Error('模拟页未开放该请求');
    const target = /^\/api\/manage\/accounts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path);
    const id = target ? decodeURIComponent(target[2]) : body.id as string;
    const action = target?.[3];
    switch (path) {
      case '/api/accounts/refresh': {
        const row = get(body as unknown as AccountKey);
        const sample = row.family === 'codebuddy' ? row.credits : row.quota;
        const at = Math.max(clock(), (row.login.checkedAt ?? 0) + 1, (sample.checkedAt ?? 0) + 1);
        const failed = (next: AccountRow): AccountMutationResult => ({ ...commit({ upserts: [next] }), refreshed: false });
        if (row.login.status !== 'loggedIn') return failed({ ...row, login: { ...row.login, checkedAt: at } });
        // 失败只推进检查时间；不覆盖成功采样及其窗口，也不把到点当作恢复。
        const fail = params.get('refresh') === 'failed';
        if (fail && row.family === 'codebuddy') {
          return failed({ ...row, credits: { ...row.credits, status: 'failed', checkedAt: at } });
        }
        if (fail && row.family !== 'pi' && row.quota.status !== 'unavailable') {
          const next = { ...row };
          next.quota = { ...row.quota, status: 'failed', checkedAt: at };
          return failed(next);
        }
        const next = refreshed(row, at);
        return fail || next.quota.status === 'failed' ? failed(next) : commit({ upserts: [next] });
      }
      case '/api/manage/groups': return displayGroup(body as unknown as AccountDisplayGroupRequest);
      case '/api/manage/api-models':
      case '/api/manage/logins': {
        const old = id ? get({ family: 'claude', id }) : undefined;
        if (old && (old.family !== 'claude' || !old.api)) throw new Error('不是 API 账号');
        if ((!old || 'baseUrl' in body) && (typeof body.baseUrl !== 'string' || !String(body.apiKey ?? '').trim())) throw new Error('新地址需要模拟密钥');
        if (path.endsWith('/api-models')) return { url: `${apiOrigin}/v1/models`, models: ['glm-4.6', 'glm-4.5-air', 'kimi-k2-turbo-preview', 'deepseek-v3.2-exp', 'qwen3-coder-plus-2025-09-23'] };
        // 地址省略和显式清空不同。永远不存请求里的地址、密钥，也不把 origin 当完整地址回填。
        const origin = 'baseUrl' in body ? (body.baseUrl ? apiOrigin : null) : old?.api?.origin ?? null;
        const models = 'models' in body ? (body.models ?? undefined) as ApiModelMap | undefined : old?.api?.models;
        const row: AccountRow = { ...(old ?? common(`api-${++seq}`, '', clock())), family: 'claude', name: null,
          label: String(body.label ?? old?.label ?? ''), apiTag: String(body.tag ?? old?.apiTag ?? '') || undefined, quota: unavailable,
          api: { ...old?.api, origin, authType: body.authType === 'apiKey' ? 'apiKey' : 'authToken', models } };
        const changed = !old || JSON.stringify(old) !== JSON.stringify(row);
        return write(changed ? commit({ upserts: [row] }) : commit(), { kind: 'api', family: 'claude', flowId: `api-L${++seq}`,
          route: { place: 'host' }, mode: old ? 'relogin' : 'add', targetAccountId: old?.id ?? null,
          status: 'done', stopping: false, accountId: row.id, createdAt: now, updatedAt: now });
      }
    }
    if (!target || !isAccountKind(target[1])) throw new Error('模拟页未开放该请求');
    const family = familyOfKind(target[1]);
    const key = { family, id };
    const busy = (includeAdd: boolean) => [...flows.values()].some(flow => flow.family === family && flow.status === 'waiting'
      && (flow.targetAccountId === id || (includeAdd && !flow.targetAccountId)));
    if (action === 'purge') {
      if (body.confirm !== 'purge' || 'force' in body || id === 'default' || busy(false)
        || !state.removed.some(r => matches(r, key) && r.kind === target[1]) || state.rows.some(r => matches(r, key))) throw new Error('请单独确认清理已移除的账号');
      return write(commit({ removedRemovals: [key] }));
    }
    const row = get(key);
    if (groupOf(row) !== target[1]) throw new Error('账号类型不符');
    switch (action) {
      case 'group': return write(displayGroup({ op: 'set', ...key, groupId: body.groupId as string | null }));
      case 'disabled':
        if (body.disabled && row.active) throw new Error('请先切换当前账号');
        return write(commit({ upserts: [{ ...row, disabled: !!body.disabled }] }));
      case 'remove': {
        if ('force' in body || row.running || row.isDefault || row.id === 'default' || busy(true)) throw new Error('账号受保护或正在使用');
        return write(remove(row));
      }
    }
    throw new Error('模拟页未开放该请求');
  }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    try {
      const req = input instanceof Request ? input : null;
      const url = new URL(req?.url ?? String(input), 'https://mock.invalid');
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const raw = init?.body ?? (req && method === 'POST' ? await req.text() : '');
      const body = raw ? JSON.parse(String(raw)) : {};
      const delay = method === 'GET' && url.pathname.startsWith('/api/manage/logins/') ? params.get('loginDelay')
        : url.pathname === '/api/accounts/refresh' ? params.get('refreshDelay') : null;
      if (Number(delay) > 0) await new Promise(resolve => setTimeout(resolve, Math.min(5000, Number(delay))));
      const result = request(url, method, body);
      return result instanceof Response ? result : Response.json(result);
    } catch (e) {
      return Response.json({ error: e instanceof SyntaxError ? '无效请求' : e instanceof Error ? e.message : '模拟请求失败' }, { status: 400 });
    }
  };
  return { fetch };
}

// 只有同源静态资源与 Vite 工具可使用原传输。应用路径（含未知 API）从不尝试真实请求。
function localResource(method: string, url: URL) {
  return /^(GET|HEAD)$/i.test(method) && url.origin === location.origin && !url.username && !url.password
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && /^\/(?:@vite\/|@id\/|@fs\/|@react-refresh$|__open-in-editor$|src\/|node_modules\/|assets\/|icons\/|favicon\.(?:ico|svg)$)/.test(url.pathname);
}

interface Installation {
  fetch: typeof fetch;
  storage: Storage;
}
// 同页只有一套传输保护。热替换和嵌套安装只切换当前夹具，不反复包装浏览器 API。
interface TransportGuard { intact(): boolean; restore(): void }
const isolation: { layers: Installation[]; guards: TransportGuard[]; linksProtected?: boolean } =
  import.meta.hot?.data?.accountIsolation ?? { layers: [], guards: [] };
if (import.meta.hot?.data) import.meta.hot.data.accountIsolation = isolation;

function restoreTransports() {
  isolation.linksProtected = false;
  for (const guard of isolation.guards.splice(0).reverse()) {
    if (guard.intact()) guard.restore();
  }
}

function isolateTransports() {
  // 不读取原身份和桥的 getter。安装失败逆序回滚；不覆盖工具后来接管的属性。
  function replace(target: object, key: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(target, key);
    const get = key === 'localStorage' ? () => isolation.layers.at(-1)!.storage : undefined;
    Object.defineProperty(target, key, get ? { configurable: true, get } : { configurable: true, writable: true, value });
    isolation.guards.push({
      intact() {
        const current = Object.getOwnPropertyDescriptor(target, key);
        return !!current && (get ? current.get === get : 'value' in current && current.value === value);
      },
      restore() {
        if (previous) Object.defineProperty(target, key, previous);
        else Reflect.deleteProperty(target, key);
      },
    });
    if (Reflect.get(target, key) !== value) throw new Error('模拟页无法隔离请求');
  }

  const originalFetch = window.fetch;
  const guardedFetch: typeof fetch = (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? String(input), location.href);
    if (localResource(init?.method ?? request?.method ?? 'GET', url)) {
      return originalFetch.call(window, request ?? url.href, { ...init, redirect: 'error' });
    }
    return isolation.layers.at(-1)!.fetch(input, init);
  };
  function deny(): never { throw new Error('模拟页禁止真实连接'); }
  try {
    replace(window, 'fetch', guardedFetch);
    replace(window, 'localStorage', isolation.layers.at(-1)!.storage);
    const XHR = window.XMLHttpRequest;
    const xhr = XHR?.prototype;
    if (typeof xhr?.open === 'function') {
      isolation.guards.push({ intact: () => window.XMLHttpRequest === XHR && XHR.prototype === xhr, restore() {} });
      replace(xhr, 'open', new Proxy(xhr.open, {
        apply(open, self, args) {
          const url = new URL(args[1], location.href);
          if (!localResource(args[0], url)) deny();
          return Reflect.apply(open, self, [args[0], url.href, ...args.slice(2)]);
        },
      }));
    } else replace(window, 'XMLHttpRequest', deny);
    replace(window, 'WebSocket', new Proxy(window.WebSocket ?? deny, {
      apply: deny,
      construct(Socket, [input, protocol]) {
        const url = new URL(input, location.href);
        if ((protocol !== 'vite-hmr' && protocol !== 'vite-ping') || url.host !== location.host || url.username || url.password
          || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
          || url.pathname !== '/' || url.protocol !== (location.protocol === 'https:' ? 'wss:' : 'ws:')) deny();
        return new Socket(url.href, protocol);
      },
    }));
    replace(window, 'EventSource', deny);
    replace(navigator, 'sendBeacon', () => false);
    replace(window, '__cosyeeLocalRemote', undefined);
    // 不读取原生桥，也不把模拟授权地址交给面板监听器或新窗口。
    replace(window, 'cosyeeDesktop', undefined);
    replace(window, '__cosyeeOpenExternal', undefined);
    replace(window, '__cosyeeBrowserWindow', undefined);
    replace(window, 'open', () => null);
    const dispatch = window.dispatchEvent;
    replace(window, 'dispatchEvent', (event: Event) => {
      if (event.type !== BROWSER_OPEN_EVENT) return dispatch.call(window, event);
      event.preventDefault();
      return !event.defaultPrevented;
    });
    // 原生中键、右键菜单和拖放不一定经过 React 的 onClick。
    const preventNavigation = (event: Event) => {
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (link instanceof HTMLAnchorElement && (link.origin !== location.origin || link.target === '_blank')) event.preventDefault();
    };
    for (const type of ['click', 'auxclick', 'contextmenu', 'dragstart']) {
      window.addEventListener(type, preventNavigation, true);
      isolation.guards.push({ intact: () => true, restore: () => window.removeEventListener(type, preventNavigation, true) });
    }
    // 旧模块留下的传输隔离不含外链保护，热替换时不能直接复用。
    isolation.linksProtected = true;
  } catch {
    restoreTransports();
    throw new Error('模拟页无法隔离请求，已拒绝安装');
  }
}

export function installAccountSnapshotMock(params: URLSearchParams, now?: number, hot?: ImportMeta['hot']) {
  const { layers } = isolation;
  const mock = createAccountSnapshotMock(params, now, message => {
    if (layers.at(-1) === layer) accountStore.apply(message.delta);
  });
  // 授权身份的读写（包括移除时解绑）只进当前页内存。
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() { return data.size; }, key: i => [...data.keys()][i] ?? null,
    getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: k => { data.delete(k); }, clear: () => data.clear(),
  };
  const layer = { fetch: mock.fetch, storage };
  function uninstall() {
    const index = layers.indexOf(layer);
    if (index < 0) return;
    if (index !== layers.length - 1) { layers.splice(index, 1); return; }
    // 保持保护直到所有旧回执失效；乱序卸载不清理其他夹具的缓存。
    try { accountStore.clear(); }
    finally {
      layers.splice(index, 1);
      if (!layers.length) restoreTransports();
    }
  }
  layers.push(layer);
  try {
    if (layers.length === 1) isolateTransports();
    else if (!isolation.linksProtected || !isolation.guards.every(guard => guard.intact())) throw new Error('模拟请求隔离已失效，已拒绝安装');
    accountStore.clear();
  } catch (error) {
    layers.pop();
    if (!layers.length) restoreTransports();
    throw error;
  }
  // 热替换完成后再释放旧层，不在加载新模块的间隙暴露原传输。
  if (hot?.data) {
    hot.data.uninstallAccountMock?.();
    hot.data.uninstallAccountMock = uninstall;
    hot.prune(uninstall);
  }
  return { ...mock, uninstall };
}
