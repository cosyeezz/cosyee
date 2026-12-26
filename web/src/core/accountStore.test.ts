import { describe, expect, it, vi } from 'vitest';
import type { AccountDelta, AccountRow, AccountSnapshot, ServerMsg } from '@cosyee/shared';
import { createAccountStore } from './accountStore';
import { accountLists } from './accountView';

const unknown = { status: 'unknown', value: null, checkedAt: null, fetchedAt: null } as const;

function common(id: string) {
  return {
    id, label: id, plan: null, active: false, isDefault: false, delegateDefault: false,
    place: 'host' as const, unifiedQuota: { family: 'claude' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
    disabled: false, showInQuota: true, maxRuns: 12, displayGroupId: null,
    login: { status: 'unknown' as const, lastLoginAt: null, checkedAt: null, expiresAt: null },
  };
}

function claude(id: string): Extract<AccountRow, { family: 'claude' }> {
  return { ...common(id), family: 'claude', name: null, quota: unknown };
}

function snapshot(revision: number, rows: AccountRow[] = []): AccountSnapshot {
  const state = { installed: true, duplicates: 0, login: null };
  return {
    revision, rows, removed: [], displayGroups: [], apiGroups: {}, delegateDefaults: {},
    families: {
      claude: { ...state }, agy: { ...state }, codex: { ...state }, pi: { ...state }, dsh: { ...state },
      codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } },
    },
  };
}

function frame(baseRevision: number, revision: number, upserts: AccountRow[] = []): AccountDelta {
  return { baseRevision, revision, upserts, removals: [] };
}

function deferred() {
  let resolve!: (value: AccountSnapshot) => void;
  const promise = new Promise<AccountSnapshot>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('createAccountStore', () => {
  it('意外改写的待放帧不能形成回放循环，缺失版本通过快照补齐', async () => {
    const cold = deferred();
    const latest = snapshot(2, [claude('good')]);
    const fetch = vi.fn(async () => latest).mockReturnValueOnce(cold.promise);
    const store = createAccountStore(fetch);
    const first = store.ensure();
    const pending = frame(1, 2, [claude('bad')]);
    store.apply(pending);
    pending.revision = 1;
    cold.resolve(snapshot(1));
    expect(await first).toBe(latest);
    expect(store.getSnapshot()).toBe(latest);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  const invalidVersions = [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  it.each(invalidVersions)('拒绝非法快照版本 %s，失败后允许从 0 冷读', async (revision) => {
    const fetch = vi.fn(async () => snapshot(0)).mockResolvedValueOnce(snapshot(revision));
    const store = createAccountStore(fetch);
    await expect(store.ensure()).rejects.toThrow('快照');
    expect(store.getSnapshot()).toBeNull();
    expect((await store.ensure()).revision).toBe(0);
  });

  it('非法帧不抬高目标版本，合并补取，安全整数上限仍有效', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise).mockResolvedValueOnce(snapshot(0));
    const store = createAccountStore(fetch);
    const initial = await store.ensure();
    for (const bad of invalidVersions) {
      store.apply(frame(0, bad, [claude('bad')]));
      store.apply(frame(bad, 5, [claude('bad')]));
    }
    store.apply(frame(2, 2));
    store.apply(frame(5, 4));
    expect(store.getSnapshot()).toBe(initial);
    expect(fetch).toHaveBeenCalledTimes(2);
    task.resolve(snapshot(1));
    expect(await store.ensure()).toEqual(snapshot(1));
    store.apply(frame(1, Number.MAX_SAFE_INTEGER, [claude('good')]));
    expect(store.getSnapshot()!.rows).toEqual([claude('good')]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('快照三类集合分别拒绝同键重复，重连失败不覆盖旧值', async () => {
    const row = claude('a');
    const removed = { ...row, kind: 'claude' as const, removedAt: 1 };
    const group = { family: row.family, groupId: 'a', name: 'g' };
    const fetch = vi.fn(async () => snapshot(1, [row]));
    const store = createAccountStore(fetch);
    const initial = await store.ensure();
    const listener = vi.fn();
    store.subscribe(listener);
    for (const conflict of [
      { rows: [row, { ...row }] }, { removed: [removed, { ...removed }] }, { displayGroups: [group, { ...group }] },
    ]) {
      fetch.mockResolvedValueOnce({ ...snapshot(2), ...conflict });
      store.reconnect();
      await expect(store.ensure()).rejects.toThrow('快照');
      expect(store.getSnapshot()).toBe(initial);
    }
    expect(listener).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(snapshot(2));
    expect(await store.ensure()).toEqual(snapshot(2));
  });

  it('同一集合重复增、重复删、增删交叉均整帧拒绝，合法后续帧可在补取后回放', async () => {
    const row = claude('a');
    const removed = { ...row, kind: 'claude' as const, removedAt: 1 };
    const group = { family: row.family, groupId: 'a', name: 'g' };
    const conflicts: Partial<AccountDelta>[] = [
      { upserts: [row, { ...row }] }, { removals: [row, { ...row }] }, { upserts: [row], removals: [row] },
      { removedUpserts: [removed, { ...removed }] }, { removedRemovals: [row, row] },
      { removedUpserts: [removed], removedRemovals: [row] },
      { displayGroupUpserts: [group, { ...group }] }, { displayGroupRemovals: [group, group] },
      { displayGroupUpserts: [group], displayGroupRemovals: [group] },
    ];
    for (const conflict of conflicts) {
      const task = deferred();
      const fetch = vi.fn(() => task.promise).mockResolvedValueOnce(snapshot(1, [row]));
      const store = createAccountStore(fetch);
      const initial = await store.ensure();
      const listener = vi.fn();
      store.subscribe(listener);
      const bad = { ...frame(1, 2, [claude('bad')]), apiGroups: { bad: { models: {} } }, ...conflict };
      store.apply(bad);
      store.apply(bad);
      store.apply(frame(2, 4, [claude('good')]));
      expect(store.getSnapshot()).toBe(initial);
      expect(listener).not.toHaveBeenCalled();
      task.resolve(snapshot(2));
      expect(await store.ensure()).toEqual(snapshot(4, [claude('good')]));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  });

  it('冷读时拒绝不可前进及冲突帧，不让它们进入回放队列', async () => {
    const task = deferred();
    const store = createAccountStore(() => task.promise);
    const first = store.ensure();
    store.apply(frame(1, NaN));
    store.apply(frame(NaN, NaN));
    store.apply(frame(1, 1));
    store.apply(frame(1, 3, [claude('a'), claude('a')]));
    store.apply(frame(1, 2, [claude('good')]));
    task.resolve(snapshot(1));
    expect(await first).toEqual(snapshot(2, [claude('good')]));
  });

  it('冲突恢复请求在切用户后才完成，不覆盖新快照或触发追读', async () => {
    const old = deferred();
    const fetch = vi.fn(async () => snapshot(0)).mockResolvedValueOnce(snapshot(8)).mockReturnValueOnce(old.promise);
    const store = createAccountStore(fetch);
    await store.ensure();
    store.apply(frame(8, 9, [claude('old'), claude('old')]));
    const stale = store.ensure();
    store.clear();
    const current = await store.ensure();
    old.resolve(snapshot(20, [claude('old')]));
    await expect(stale).rejects.toThrow('清空');
    expect(await store.ensure()).toBe(current);
    expect(store.getSnapshot()).toEqual(snapshot(0));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('首次使用前不拉取，冷读合并，热读和过时帧不发请求也不通知', async () => {
    const initial = snapshot(4);
    const fetch = vi.fn(async () => initial);
    const store = createAccountStore(fetch);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.reconnect();
    store.apply(frame(0, 1));
    expect(store.getSnapshot()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const first = store.ensure();
    expect(store.ensure()).toBe(first);
    expect(await first).toBe(initial);
    store.apply(frame(1, 4));
    store.apply(frame(2, 3));
    expect(await store.ensure()).toBe(initial);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.apply(frame(4, 5));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('未使用、旧服务无提示、同版、落后和非法版本不额外取数', async () => {
    const fetch = vi.fn(async () => snapshot(3));
    const store = createAccountStore(fetch);
    const listener = vi.fn();
    store.subscribe(listener);
    store.hintRevision(20);
    expect(fetch).not.toHaveBeenCalled();
    const cold = store.ensure();
    store.hintRevision(3);
    const first = await cold;
    const old: ServerMsg = { t: 'proxy.state', readiness: { state: 'off', since: 0 } };
    expect(old.accountRevision).toBeUndefined();
    const current: ServerMsg = { ...old, accountRevision: 3 };
    for (const msg of [old, current]) {
      if (msg.accountRevision !== undefined) store.hintRevision(msg.accountRevision);
    }
    for (const rev of [0, 2, ...invalidVersions]) store.hintRevision(rev);
    expect(await store.ensure()).toBe(first);
    expect(listener).toHaveBeenCalledTimes(1);
    store.clear();
    store.hintRevision(10);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('首份 GET 后才连接，提示领先时补齐期间保留当前快照，清空后旧请求失效', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise).mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(4));
    const store = createAccountStore(fetch);
    const first = await store.ensure();
    store.hintRevision(4);
    expect(store.getSnapshot()).toBe(first);
    expect(await store.ensure()).toEqual(snapshot(4));
    store.hintRevision(5);
    const old = store.ensure();
    store.clear();
    task.resolve(snapshot(5, [claude('old')]));
    await expect(old).rejects.toThrow('清空');
    expect(store.getSnapshot()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])('重连与首帧提示合并一次，提示先到 %s', async (hintFirst) => {
    const fetch = vi.fn(async () => snapshot(8)).mockResolvedValueOnce(snapshot(1));
    const store = createAccountStore(fetch);
    await store.ensure();
    if (hintFirst) store.hintRevision(7);
    store.reconnect();
    store.hintRevision(8);
    store.hintRevision(7);
    expect(await store.ensure()).toEqual(snapshot(8));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('无 WS 增量时在途 GET 落后提示只追读一次，不发布中间值', async () => {
    const task = deferred();
    const latest = snapshot(9, [claude('new')]);
    const fetch = vi.fn(async () => latest).mockReturnValueOnce(task.promise);
    const store = createAccountStore(fetch);
    const seen: (AccountSnapshot | null)[] = [];
    store.subscribe(() => seen.push(store.getSnapshot()));
    const first = store.ensure();
    store.hintRevision(7);
    store.hintRevision(9);
    store.hintRevision(5);
    expect(store.ensure()).toBe(first);
    task.resolve(snapshot(5));
    expect(await first).toBe(latest);
    expect(seen).toEqual([latest]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('在途原 GET 可由乱序帧补齐到提示版本时无需追读', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise);
    const store = createAccountStore(fetch);
    const listener = vi.fn();
    store.subscribe(listener);
    const cold = store.ensure();
    store.apply(frame(5, 9, [claude('b')]));
    store.hintRevision(8);
    store.apply(frame(2, 5, [claude('a')]));
    task.resolve(snapshot(2));
    expect(await cold).toEqual(snapshot(9, [claude('a'), claude('b')]));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('热缓存收到领先提示后只发布完整增量链，迟到响应不覆盖也不追读', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise).mockResolvedValueOnce(snapshot(1));
    const store = createAccountStore(fetch);
    const initial = await store.ensure();
    const seen: number[] = [];
    store.subscribe(() => seen.push(store.getSnapshot()!.revision));
    store.hintRevision(5);
    const loading = store.ensure();
    store.apply(frame(1, 3, [claude('a')]));
    expect(store.getSnapshot()).toBe(initial);
    store.apply(frame(3, 5, [claude('b')]));
    const complete = store.getSnapshot();
    expect(complete).toEqual(snapshot(5, [claude('a'), claude('b')]));
    task.resolve(snapshot(1));
    expect(await loading).toBe(complete);
    expect(seen).toEqual([5]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('100 行单改只替换目标整行，HTTP 与 WS 同一提交只发布一次', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ ...claude(String(i)), apiTag: 'old' }));
    const initial = snapshot(1, rows);
    const fetch = vi.fn(async () => initial);
    const store = createAccountStore(fetch);
    await store.ensure();
    const listener = vi.fn();
    store.subscribe(listener);
    const changed = claude('51');
    const message: ServerMsg = { t: 'accounts.delta', delta: frame(1, 8, [changed]) };
    store.apply(message.delta);
    const next = store.getSnapshot()!;
    store.apply(structuredClone(message.delta));
    expect(store.getSnapshot()).toBe(next);
    expect(next.rows).toHaveLength(100);
    rows.forEach((row, i) => expect(next.rows[i]).toBe(i === 51 ? changed : row));
    expect(next.rows[51]).not.toHaveProperty('apiTag');
    expect(initial.rows[51]).toHaveProperty('apiTag', 'old');
    expect(next.families).toBe(initial.families);
    expect(next.removed).toBe(initial.removed);
    expect(next.displayGroups).toBe(initial.displayGroups);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('跨族同名 default、展示组、别名、族信息和软移除在一帧发布，清理互不影响', async () => {
    const a = claude('default');
    const b = { ...common('default'), family: 'codex', quota: unknown } as const;
    const initial = snapshot(5, [a, b]);
    const group = { family: 'codex', groupId: 'g', name: '原组' } as const;
    initial.displayGroups = [group, { ...group, family: 'claude' }];
    initial.delegateDefaults = { api: 'default', codex: 'default' };
    initial.apiGroups = { old: { models: {} } };
    const store = createAccountStore(async () => initial);
    await store.ensure();
    const seen: (AccountSnapshot | null)[] = [];
    store.subscribe(() => seen.push(store.getSnapshot()));
    const removed = { family: 'claude', kind: 'api', id: a.id, label: a.label, removedAt: 123 } as const;
    const models = { alias: { opus: { id: 'test', m1: true } } };
    const codex = { installed: false, duplicates: 2, login: null };
    store.apply({
      ...frame(5, 6, [claude('new')]), removals: [a], removedUpserts: [removed],
      families: { codex }, displayGroupUpserts: [{ ...group, name: '新组' }],
      displayGroupRemovals: [{ family: 'claude', groupId: 'g' }],
      delegateDefaults: { api: null, kirocli: 'new' }, apiGroups: { old: null, ['__proto__']: { models } },
    });
    const next = store.getSnapshot()!;
    expect(seen).toEqual([next]);
    expect(next.rows).toEqual([b, claude('new')]);
    expect(next.rows[0]).toBe(b);
    expect(next.removed).toEqual([removed]);
    expect(next.displayGroups).toEqual([{ ...group, name: '新组' }]);
    expect(next.families.codex).toBe(codex);
    expect(next.families.pi).toBe(initial.families.pi);
    expect(next.delegateDefaults).toEqual({ codex: 'default', kirocli: 'new' });
    expect(Object.keys(next.apiGroups)).toEqual(['__proto__']);
    expect(accountLists(next).claude.apiGroups?.['__proto__'].models).toEqual(models);
    expect(initial.apiGroups.old).toBeDefined();
    store.apply({ ...frame(6, 7), removedUpserts: [{ ...removed, family: 'codex', kind: 'codex' }] });
    store.apply({ ...frame(7, 8), removedRemovals: [a] });
    expect(store.getSnapshot()!.removed).toEqual([{ ...removed, family: 'codex', kind: 'codex' }]);
  });

  it.for([true, false])('0 基线空跳帧只补取一次，不合成空快照（首次 GET 在途 %s）', async (cold) => {
    const task = deferred();
    const actual = snapshot(6, [claude('real')]);
    const fetch = vi.fn(async () => actual).mockReturnValueOnce(task.promise);
    const store = createAccountStore(fetch);
    const first = store.ensure();
    if (!cold) {
      task.resolve(snapshot(0));
      await first;
    }
    const seen: (AccountSnapshot | null)[] = [];
    store.subscribe(() => seen.push(store.getSnapshot()));
    store.apply(frame(0, 6));
    store.apply({ ...frame(0, 6), families: {}, removedUpserts: [], apiGroups: {}, displayGroupRemovals: [] });
    expect(seen).toEqual([]);
    const loading = store.ensure();
    if (cold) task.resolve(snapshot(0));
    expect(await loading).toBe(actual);
    expect(seen).toEqual([actual]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('恢复提示不进入 pending，后续帧基于真实补取结果回放', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise).mockResolvedValueOnce(snapshot(0));
    const store = createAccountStore(fetch);
    const initial = await store.ensure();
    store.apply(frame(0, 5));
    store.apply(frame(5, 8, [claude('new')]));
    store.hintRevision(8);
    expect(store.getSnapshot()).toBe(initial);
    task.resolve(snapshot(5, [claude('real')]));
    expect(await store.ensure()).toEqual(snapshot(8, [claude('real'), claude('new')]));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('0 到 1 的空帧、含实际变更的 0 基线跳帧和非零空跳帧仍原子应用', async () => {
    const changes: Partial<AccountDelta>[] = [
      { upserts: [claude('a')] }, { removals: [claude('a')] },
      { removedUpserts: [{ ...claude('a'), kind: 'claude', removedAt: 1 }] }, { removedRemovals: [claude('a')] },
      { displayGroupUpserts: [{ family: 'pi', groupId: 'g', name: 'g' }] },
      { displayGroupRemovals: [{ family: 'pi', groupId: 'g' }] },
      { families: { pi: { installed: false, duplicates: 0, login: null } } },
      { apiGroups: { x: null } }, { delegateDefaults: { codex: null } },
    ];
    for (const change of [null, ...changes]) {
      const fetch = vi.fn(async () => snapshot(0));
      const store = createAccountStore(fetch);
      await store.ensure();
      const revision = change ? 6 : 1;
      store.apply({ ...frame(0, revision), ...change });
      expect(store.getSnapshot()!.revision).toBe(revision);
      store.apply(frame(revision, 12));
      expect(store.getSnapshot()!.revision).toBe(12);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('冷读期间乱序到达的连续帧先重放，订阅者看不到旧版本', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise);
    const store = createAccountStore(fetch);
    const listener = vi.fn();
    store.subscribe(listener);
    const first = store.ensure();
    store.apply(frame(6, 7, [claude('b')]));
    store.apply(frame(4, 6, [claude('a')]));
    task.resolve(snapshot(4));
    expect(await first).toMatchObject({ revision: 7, rows: [claude('a'), claude('b')] });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('多个缺口只合并一次，重连和并发读取复用请求，响应落后时补放剩余帧', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise).mockResolvedValueOnce(snapshot(1));
    const store = createAccountStore(fetch);
    const before = await store.ensure();
    store.apply(frame(3, 5, [claude('a')]));
    store.apply(frame(5, 7, [claude('b')]));
    store.reconnect();
    expect(store.getSnapshot()).toBe(before);
    task.resolve(snapshot(3));
    expect(await store.ensure()).toMatchObject({ revision: 7, rows: [claude('a'), claude('b')] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('重连补齐只请求一次，在途响应不能覆盖更晚到达的增量', async () => {
    const task = deferred();
    const fetch = vi.fn(() => task.promise).mockResolvedValueOnce(snapshot(2));
    const store = createAccountStore(fetch);
    await store.ensure();
    store.reconnect();
    store.reconnect();
    const listener = vi.fn();
    store.subscribe(listener);
    store.apply(frame(2, 3, [claude('live')]));
    const current = store.getSnapshot();
    task.resolve(snapshot(2));
    expect(await store.ensure()).toBe(current);
    expect(store.getSnapshot()!.rows[0].id).toBe('live');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('响应本身仍有缺口时有界追读，不发布中间快照，失败可重试', async () => {
    const fetch = vi.fn(async () => snapshot(2)).mockResolvedValueOnce(snapshot(1));
    const store = createAccountStore(fetch);
    const initial = await store.ensure();
    store.apply(frame(5, 6));
    await expect(store.ensure()).rejects.toThrow('版本落后');
    expect(store.getSnapshot()).toBe(initial);
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockResolvedValueOnce(snapshot(8));
    expect((await store.ensure()).revision).toBe(8);
  });

  it('冷读及后台重连失败均释放请求，保留已发布值并允许重试', async () => {
    const fetch = vi.fn(async () => snapshot(3)).mockRejectedValueOnce(new Error('offline'));
    const store = createAccountStore(fetch);
    await expect(store.ensure()).rejects.toThrow('offline');
    const before = await store.ensure();
    fetch.mockRejectedValueOnce(new Error('offline'));
    store.reconnect();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    expect(store.getSnapshot()).toBe(before);
    fetch.mockResolvedValueOnce(snapshot(4));
    expect((await store.ensure()).revision).toBe(4);
  });

  it('通知中同步清空不会触发旧用户补取，也不返回旧用户的快照', async () => {
    const fetch = vi.fn(async () => snapshot(1));
    const store = createAccountStore(fetch);
    await store.ensure();
    store.subscribe(() => { if (store.getSnapshot()) store.clear(); });
    store.apply(frame(1, 2));
    expect(store.getSnapshot()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(store.ensure()).rejects.toThrow('清空');
    expect(store.getSnapshot()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('冷读期间积累过多帧时追读到最高版本，不发布残缺的快照', async () => {
    const task = deferred();
    const latest = snapshot(201, [claude('new')]);
    const fetch = vi.fn(async () => latest).mockReturnValueOnce(task.promise);
    const store = createAccountStore(fetch);
    const listener = vi.fn();
    store.subscribe(listener);
    const first = store.ensure();
    for (let i = 1; i <= 200; i++) store.apply(frame(i, i + 1));
    task.resolve(snapshot(1));
    expect(await first).toBe(latest);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('清空后丢弃旧用户在途请求和待放帧，不影响新用户冷读', async () => {
    const old = deferred();
    const fresh = deferred();
    const fetch = vi.fn(() => fresh.promise).mockResolvedValueOnce(snapshot(9)).mockReturnValueOnce(old.promise);
    const store = createAccountStore(fetch);
    await store.ensure();
    store.apply(frame(12, 13, [claude('old')]));
    const stale = store.ensure();
    store.clear();
    store.reconnect();
    expect(store.getSnapshot()).toBeNull();
    const first = store.ensure();
    old.resolve(snapshot(100));
    await expect(stale).rejects.toThrow('清空');
    expect(store.ensure()).toBe(first);
    fresh.resolve(snapshot(1));
    expect(await first).toEqual(snapshot(1));
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('账号快照本地时效', () => {
  const minute = 60_000;
  const start = 1_800_000_000_000;
  const reset = start + 5 * minute;
  const expiry = start + 15 * minute;
  const sample = { status: 'ok', fetchedAt: start, checkedAt: start + minute } as const;
  const window5h = { usedPercent: 90, windowMins: 300, resetsAt: reset };
  function codex(id: string): Extract<AccountRow, { family: 'codex' }> {
    const groups = [{ limitId: 'test', primary: null, secondary: window5h }];
    return { ...common(id), family: 'codex', quota: { ...sample, value: { groups, fetchedAt: start + minute } } };
  }

  function setup(rows: AccountRow[], cleanup: (fn: () => void) => void) {
    vi.useFakeTimers({ now: start });
    const fetch = vi.fn(async () => snapshot(4, rows));
    const store = createAccountStore(fetch);
    const listener = vi.fn();
    const off = store.subscribe(listener);
    cleanup(() => {
      off();
      store.clear();
      vi.useRealTimers();
    });
    return { store, fetch, listener, off };
  }

  it('旧 Claude 缺 limits 仍可显示并按 TTL 过期，异常外层不伪造成功，也不影响其他行', async ({ onTestFinished }) => {
    const old = { ...claude('old'), quota: { ...sample, value: { kind: 'claude' as const, info: { at: 1, limits: [] } } } };
    const broken = structuredClone({ ...old, id: 'broken' });
    Reflect.deleteProperty(old.quota.value.info, 'limits');
    Reflect.deleteProperty(broken.quota.value, 'info');
    const { store, fetch, listener } = setup([old, broken, codex('other')], onTestFinished);
    const first = await store.ensure();
    expect(accountLists(first, { forDisplay: true }).claude.list.map(row => row.id)).toEqual(['old', 'broken']);
    expect(first.rows[0]).toBe(old);
    expect(first.rows[1].quota).toEqual({ status: 'failed', fetchedAt: null, checkedAt: sample.checkedAt, value: null });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(reset - start);
    expect(store.getSnapshot()!.rows[0]).toBe(old);
    expect(store.getSnapshot()!.rows[2].quota.status).toBe('resetPending');
    vi.advanceTimersByTime(expiry - reset);
    expect(store.getSnapshot()!.rows[0].quota.status).toBe('expired');
    expect(listener).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('未带版本或同版时无额外 GET，无 WS 到期期间领先提示合并补读并重新排时', async ({ onTestFinished }) => {
    const old = codex('old');
    const { store, fetch, listener } = setup([old], onTestFinished);
    await store.ensure();
    store.hintRevision(4);
    expect(fetch).toHaveBeenCalledTimes(1);
    const task = deferred();
    fetch.mockReturnValueOnce(task.promise);
    store.hintRevision(6);
    store.hintRevision(7);
    vi.advanceTimersByTime(reset - start);
    expect(store.getSnapshot()!.rows[0].quota.status).toBe('resetPending');
    expect(store.getSnapshot()!.revision).toBe(4);
    task.resolve(snapshot(7, [claude('new')]));
    expect((await store.ensure()).revision).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(expiry - reset);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('Claude、Kiro、Agy 和 Codex 主窗口到点，Dsh 仅按 fetchedAt 过期', async ({ onTestFinished }) => {
    const limit = { kind: 'session', percent: 10, severity: 'normal', resetsAt: reset } as const;
    const rows: AccountRow[] = [
      {
        ...claude('subscription'), quota: { ...sample, value: { kind: 'claude', info: {
          at: start - 30 * minute, limits: [{ ...limit, resetsAt: null }, limit],
        } } },
      },
      {
        ...claude('kiro'), quota: { ...sample, value: { kind: 'kiro', info: {
          subscription: null, used: 1, limit: 10, resetsAt: reset,
        } } },
      },
      {
        ...common('a'), family: 'agy', quota: { ...sample, value: {
          at: start, groups: [{ name: 'group', buckets: [{ ...limit, window: '5h' }] }],
        } },
      },
      {
        ...codex('c'), quota: { ...sample, value: {
          groups: [{ limitId: 'primary', primary: window5h, secondary: null }], fetchedAt: 1,
        } },
      },
      {
        ...common('d'), family: 'dsh', origin: null,
        quota: { ...sample, value: { wallets: [], available: true, fetchedAt: 1 } },
      },
    ];
    const { store, listener, fetch } = setup(rows, onTestFinished);
    const first = await store.ensure();
    expect(first.rows).toBe(rows);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(reset - start);
    const pending = store.getSnapshot()!;
    expect(pending.rows.map(r => r.quota.status)).toEqual([
      'resetPending', 'resetPending', 'resetPending', 'resetPending', 'ok',
    ]);
    expect(pending.rows[4]).toBe(rows[4]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(expiry - reset);
    expect(store.getSnapshot()!.rows.every(r => r.quota.status === 'expired')).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('CodeBuddy 观测、积分独立计时，同点积分过期优先于重置', async ({ onTestFinished }) => {
    const observed = [{ model: 'm', percent: 90, resetAt: reset, at: start }];
    const group = { kind: 'test', name: 'g', total: 10, used: 1, remain: 9, resetsAt: reset + minute };
    const credits = { credits: 9, at: start, groups: [{ ...group, expiresAt: reset + 2 * minute }] };
    const row = {
      ...common('a'), family: 'codebuddy' as const, quota: { ...sample, value: observed },
      credits: { ...sample, fetchedAt: start + minute, value: credits },
    };
    const tie = { ...credits, groups: [{ ...group, expiresAt: group.resetsAt }] };
    const { store } = setup([row, { ...row, id: 'b', credits: { ...sample, value: tie } }], onTestFinished);
    await store.ensure();
    vi.advanceTimersByTime(reset - start);
    const pending = store.getSnapshot()!;
    expect(pending.rows[0]).toMatchObject({ quota: { status: 'resetPending' }, credits: { status: 'ok' } });
    expect(accountLists(pending).codebuddy.list[0].quota).toBeUndefined();
    expect(accountLists(pending).codebuddy.list[0].credits).toBe(credits);
    vi.advanceTimersByTime(minute);
    const due = store.getSnapshot()!;
    expect(due.rows[0].quota).toBe(pending.rows[0].quota);
    expect(due.rows[0]).toMatchObject({ credits: { status: 'resetPending' } });
    expect(due.rows[1]).toMatchObject({ credits: { status: 'expired' } });
    expect(accountLists(due).codebuddy.list[0].credits).toBeUndefined();
    vi.advanceTimersByTime(minute);
    const aged = store.getSnapshot()!;
    expect(aged.rows[0]).toMatchObject({ credits: { ...row.credits, status: 'expired' } });
    expect(aged.rows[1]).toBe(due.rows[1]);
    const display = accountLists(aged, { forDisplay: true }).codebuddy.list[0];
    expect(display.quota).toBe(observed);
    expect(display.credits).toBe(credits);
  });

  it('客户端时钟落后不恢复服务端状态，失败、未知和不可查不设到期任务', async ({ onTestFinished }) => {
    const value = { groups: [], fetchedAt: start };
    const rows: AccountRow[] = [
      { ...codex('expired'), quota: { ...sample, value, status: 'expired' } },
      { ...codex('failed'), quota: { ...sample, value, status: 'failed' } },
      { ...codex('unknown'), quota: unknown },
      { ...codex('empty'), quota: { ...unknown, status: 'failed' } },
      {
        ...common('pi'), family: 'pi', provider: 'test', providerName: 'Test', authType: 'apiKey',
        quota: { ...unknown, status: 'unavailable' },
      },
      { ...codex('pending'), quota: { ...sample, value, status: 'resetPending' } },
    ];
    const { store } = setup(rows, onTestFinished);
    expect((await store.ensure()).rows).toBe(rows);
    vi.advanceTimersByTime(expiry - start);
    const current = store.getSnapshot()!;
    expect(current.rows[5].quota.status).toBe('expired');
    rows.slice(0, 5).forEach((row, i) => expect(current.rows[i]).toBe(row));
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(start);
    expect(await store.ensure()).toBe(current);
  });

  it.for([4, 100])('%i 行仅一行到期，其他行和族复用引用，热读不重复通知', async (count, { onTestFinished }) => {
    const rows = Array.from({ length: count - 2 }, (_, i) => ({ ...codex(String(i)), quota: unknown }));
    const { store, listener, fetch } = setup([codex('due'), ...rows, claude('other')], onTestFinished);
    const initial = await store.ensure();
    const before = accountLists(initial);
    vi.advanceTimersByTime(reset - start);
    const current = store.getSnapshot()!;
    const after = accountLists(current);
    expect(current.rows[0]).not.toBe(initial.rows[0]);
    expect(after.codex.list[0]).not.toBe(before.codex.list[0]);
    for (let i = 1; i < count; i++) expect(current.rows[i]).toBe(initial.rows[i]);
    for (let i = 1; i < count - 1; i++) expect(after.codex.list[i]).toBe(before.codex.list[i]);
    expect(after.claude).toBe(before.claude);
    for (let i = 0; i < 10; i++) {
      expect(await store.ensure()).toBe(current);
      expect(store.getSnapshot()).toBe(current);
      expect(accountLists(current)).toBe(after);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('定时器延迟时同步读只更新一次，回前台通知订阅者，退订后热开及时补齐', async ({ onTestFinished }) => {
    const { store, listener, off, fetch } = setup([codex('a')], onTestFinished);
    await store.ensure();
    vi.setSystemTime(reset);
    const pending = store.getSnapshot()!;
    expect(pending.rows[0].quota.status).toBe('resetPending');
    expect(store.getSnapshot()).toBe(pending);
    expect(listener).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    off();
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(expiry);
    const again = store.subscribe(listener);
    expect((await store.ensure()).rows[0].quota.status).toBe('expired');
    expect(vi.getTimerCount()).toBe(0);
    again();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('相同版本增量不恢复旧值，跨过期点的缺口回放按当前时间发布，后续新样本可用', async ({ onTestFinished }) => {
    const row = codex('a');
    const { store, fetch, listener } = setup([row], onTestFinished);
    await store.ensure();
    const task = deferred();
    fetch.mockReturnValueOnce(task.promise);
    store.apply(frame(6, 7, [row]));
    vi.advanceTimersByTime(reset - start);
    const pending = store.getSnapshot()!;
    store.apply(frame(3, 4, [row]));
    expect(store.getSnapshot()).toBe(pending);
    expect(pending.rows[0].quota.status).toBe('resetPending');
    vi.setSystemTime(expiry);
    task.resolve(snapshot(6));
    const replayed = await store.ensure();
    expect(replayed.revision).toBe(7);
    expect(replayed.rows[0].quota.status).toBe('expired');
    expect(vi.getTimerCount()).toBe(0);
    const fresh = { ...sample, fetchedAt: expiry, value: { groups: [], fetchedAt: expiry } };
    store.apply(frame(7, 8, [{ ...row, quota: fresh }]));
    expect(store.getSnapshot()!.rows[0].quota).toBe(fresh);
    expect(vi.getTimerCount()).toBe(1);
    store.apply({ ...frame(8, 9), removals: [row] });
    expect(vi.getTimerCount()).toBe(0);
    expect(listener).toHaveBeenCalledTimes(5);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('清空取消旧用户定时器，前台恢复只更新新用户的样本', async ({ onTestFinished }) => {
    const { store, fetch, listener } = setup([codex('old')], onTestFinished);
    await store.ensure();
    expect(vi.getTimerCount()).toBe(1);
    store.clear();
    expect(vi.getTimerCount()).toBe(0);
    const fresh = { ...sample, value: { groups: [], fetchedAt: start } };
    fetch.mockResolvedValueOnce(snapshot(1, [{ ...codex('new'), quota: fresh }]));
    const current = await store.ensure();
    vi.advanceTimersByTime(reset - start);
    expect(store.getSnapshot()).toBe(current);
    expect(listener).toHaveBeenCalledTimes(3);
    vi.setSystemTime(expiry + 1);
    window.dispatchEvent(new Event('pageshow'));
    expect(listener).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot()!.rows[0]).toMatchObject({ id: 'new', quota: { status: 'expired' } });
    expect(vi.getTimerCount()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('无 WS 和写入时在重置点、TTL 边界降级（持续订阅 %s）', async (open) => {
    vi.useFakeTimers({ now: start });
    const row = codex('a');
    const fetch = vi.fn(async () => snapshot(4, [row]));
    const store = createAccountStore(fetch);
    const listener = vi.fn();
    const off = store.subscribe(listener);
    try {
      const first = await store.ensure();
      if (!open) off();
      vi.advanceTimersByTime(5 * minute - 1);
      expect(store.getSnapshot()).toBe(first);
      vi.advanceTimersByTime(1);
      if (open) expect.soft(listener).toHaveBeenCalledTimes(2);
      const pending = open ? store.getSnapshot()! : await store.ensure();
      expect.soft(pending.rows[0].quota.status).toBe('resetPending');
      expect.soft(accountLists(pending).codex.list[0].quota).toBeNull();
      vi.advanceTimersByTime(10 * minute - 1);
      expect(store.getSnapshot()).toBe(pending);
      vi.advanceTimersByTime(1);
      const expired = open ? store.getSnapshot()! : await store.ensure();
      expect.soft(expired.rows[0].quota).toEqual({ ...row.quota, status: 'expired' });
      expect.soft(accountLists(expired).codex.list[0].quota).toBeNull();
      expect(accountLists(expired, { forDisplay: true }).codex.list[0].quota).toBe(row.quota.value);
      expect(expired.revision).toBe(4);
      expect(first.rows[0].quota.status).toBe('ok');
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      off();
      store.clear();
      vi.useRealTimers();
    }
  });
});

describe('accountLists', () => {
  it('展示模式保留历史额度和独立积分，运行模式不使用旧值，无样本不伪造额度', () => {
    const row = common('same');
    const agy = { groups: [], at: 1 };
    const codex = { groups: [], fetchedAt: 2 };
    const dsh = { wallets: [], available: null, fetchedAt: 3 };
    const observed = [{ model: 'test', percent: 90, resetAt: null, at: 4 }];
    const credits = { credits: 0, groups: [], at: 5 };
    const input = snapshot(1, [
      { ...row, family: 'agy', quota: { status: 'failed', checkedAt: 8, fetchedAt: 1, value: agy } },
      { ...row, family: 'codex', quota: { status: 'expired', checkedAt: 9, fetchedAt: 2, value: codex } },
      { ...row, family: 'dsh', origin: null, quota: { status: 'resetPending', checkedAt: 10, fetchedAt: 3, value: dsh } },
      {
        ...row, family: 'codebuddy',
        quota: { status: 'resetPending', checkedAt: 11, fetchedAt: 4, value: observed },
        credits: { status: 'failed', checkedAt: 12, fetchedAt: 5, value: credits },
      },
      { ...common('empty'), family: 'agy', quota: { ...unknown, status: 'failed', checkedAt: 13 } },
      { ...common('empty'), family: 'codebuddy', quota: unknown, credits: { ...unknown, status: 'unavailable' } },
    ]);
    const before = structuredClone(input);
    const display = accountLists(input, { forDisplay: true });
    expect(display.agy.list[0].quota).toBe(agy);
    expect(display.codex.list[0].quota).toBe(codex);
    expect(display.dsh.list[0].quota).toBe(dsh);
    expect(display.codebuddy.list[0].quota).toBe(observed);
    expect(display.codebuddy.list[0].credits).toBe(credits);
    expect(display.agy.list[1].quota).toBeNull();
    expect(display.codebuddy.list[1].quota).toBeUndefined();
    expect(display.codebuddy.list[1].credits).toBeUndefined();
    const runtime = accountLists(input);
    expect(runtime.agy.list[0].quota).toBeNull();
    expect(runtime.codex.list[0].quota).toBeNull();
    expect(runtime.dsh.list[0].quota).toBeNull();
    expect(runtime.codebuddy.list[0].quota).toBeUndefined();
    expect(runtime.codebuddy.list[0].credits).toBeUndefined();
    expect(accountLists(input, { forDisplay: false })).toBe(runtime);
    expect(accountLists(input, { forDisplay: true })).toBe(display);
    expect(input).toEqual(before);
  });

  it.each([4, 100])('%i 行单改复用两种投影的未变族和行，切换委派与 active 同步更新关联行', async (count) => {
    const rows = Array.from({ length: count - 1 }, (_, i) => ({
      ...claude(String(i)), active: i === 0, delegateDefault: i === 0,
    }));
    const other = { ...common('0'), family: 'codex', quota: unknown } as const;
    const store = createAccountStore(async () => snapshot(1, [...rows, other]));
    const initial = await store.ensure();
    const modes = [false, true];
    const first = modes.map((forDisplay) => accountLists(initial, { forDisplay }));
    store.apply(frame(1, 2, [{ ...rows[2], label: '已修改' }]));
    const second = modes.map((forDisplay) => accountLists(store.getSnapshot()!, { forDisplay }));
    store.apply({
      ...frame(2, 3, [
        { ...rows[0], active: false, delegateDefault: false },
        { ...rows[1], active: true, delegateDefault: true },
      ]),
      delegateDefaults: { claude: '1' },
    });
    modes.forEach((forDisplay, mode) => {
      const prev = first[mode];
      const next = second[mode];
      expect(next.claude).not.toBe(prev.claude);
      expect(next.claude.list[2]).not.toBe(prev.claude.list[2]);
      expect(next.claude.list[2].label).toBe('已修改');
      prev.claude.list.forEach((entry, i) => {
        if (i !== 2) expect(next.claude.list[i]).toBe(entry);
      });
      for (const key of ['agy', 'codex', 'codebuddy', 'dsh', 'pi'] as const) {
        expect(next[key]).toBe(prev[key]);
        expect(next[key].list).toBe(prev[key].list);
      }
      const switched = accountLists(store.getSnapshot()!, { forDisplay });
      expect(switched.claude.list[0]).toMatchObject({ active: false, delegateDefault: false });
      expect(switched.claude.list[1]).toMatchObject({ active: true, delegateDefault: true });
      expect(switched.claude.list[2]).toBe(next.claude.list[2]);
      expect(switched.codex).toBe(next.codex);
      expect(accountLists(initial, { forDisplay })).toBe(prev);
      expect(prev.claude.list[0]).toMatchObject({ active: true, delegateDefault: true });
    });
  });

  it('元信息和 API 别名仅更新所属族，委派偏好不覆盖行上的生效标记', async () => {
    const row = { ...claude('a'), delegateDefault: true };
    const store = createAccountStore(async () => snapshot(1, [row]));
    const initial = await store.ensure();
    const before = accountLists(initial);
    store.apply({
      ...frame(1, 2), delegateDefaults: { claude: 'b' },
      apiGroups: { g: { models: { alias: { opus: { id: 'new' } } } } },
      families: { codex: { installed: false, duplicates: 1, login: null } },
    });
    const after = accountLists(store.getSnapshot()!);
    expect(after.claude).not.toBe(before.claude);
    expect(after.claude.list).toBe(before.claude.list);
    expect(after.claude.list[0].delegateDefault).toBe(true);
    expect(after.claude.apiGroups?.g.models.alias?.opus?.id).toBe('new');
    expect(after.codex.installed).toBe(false);
    expect(after.pi).toBe(before.pi);
  });

  it('六族只读展示保留模型别名和生效标记，不生成登录流程、密钥提示或未知额度', () => {
    const row = common('default');
    const active = { ...row, login: { ...row.login, status: 'loggedIn' as const, expiresAt: 33 } };
    const models = { alias: { sonnet: { id: 'test', label: '示例' } } };
    const sample = { status: 'ok', checkedAt: 22, fetchedAt: 21 } as const;
    const info = { groups: [], at: 21 };
    const input = snapshot(2, [
      { ...claude('default'), ...active, api: { origin: null, authType: 'apiKey', models }, apiTag: 'test' },
      { ...claude('k'), kiro: { method: 'builderId', proxy: 'stopped', credential: 'unknown', kirocliDelegateDefault: true } },
      { ...row, family: 'agy', quota: { ...sample, value: info }, disabled: true },
      { ...active, family: 'codex', quota: { ...sample, status: 'expired', value: { groups: [], fetchedAt: 21 } }, delegateDefault: true },
      { ...row, family: 'codebuddy', quota: unknown, credits: { ...sample, value: { ...info, credits: 0 } } },
      { ...row, family: 'dsh', origin: null, quota: unknown, login: { ...row.login, status: 'invalid' } },
      { ...row, family: 'pi', provider: 'test', providerName: 'Test', authType: 'apiKey', quota: { ...unknown, status: 'unavailable' } },
    ]);
    input.families.claude.login = { status: 'waiting', accountId: 'default' };
    input.families.claude.subagent = { claude: 'k' };
    input.removed.push({ family: 'pi', kind: 'pi', id: 'gone', label: '', removedAt: 1 });
    const before = structuredClone(input);
    const lists = accountLists(input);
    expect(input).toEqual(before);
    expect(lists.claude.login).toBeNull();
    expect(lists.claude.subagent).toEqual({ claude: 'k' });
    expect(lists.claude.list[0]).toMatchObject({
      loggedIn: true, loginExpiresAt: 33, api: { baseUrl: '', keyHint: '', models },
    });
    expect(lists.claude.list[1]).toMatchObject({ loggedIn: false, kiro: { error: null, kirocliDelegateDefault: true } });
    expect(lists.agy.list[0]).toMatchObject({ loggedIn: null, disabled: true, quota: info, running: 0 });
    expect(lists.codex.list[0]).toMatchObject({ loggedIn: true, delegateDefault: true, quota: null });
    expect(lists.codebuddy.list[0].quota).toBeUndefined();
    expect(lists.codebuddy.list[0].credits?.credits).toBe(0);
    expect(lists.codebuddy.localImport).toEqual(input.families.codebuddy.localImport);
    expect(lists.dsh.list[0]).toMatchObject({ loggedIn: false, baseUrl: null, quota: null });
    expect(lists.pi.list).toHaveLength(1);
    expect(lists.pi.list[0]).toMatchObject({ loggedIn: false, quota: null, provider: 'test' });
  });
});
