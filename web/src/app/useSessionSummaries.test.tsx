// @vitest-environment jsdom
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@cosyee/shared';
import { api } from '../core/api';
import { applyItems, emptyIndex, project, replaceList, updateSummary, useSessionSummaries } from './useSessionSummaries';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const row: SessionSummary = { phase: 'idle', id: 'a', cwd: '/a', title: '原题', lastActiveAt: 1, dot: 'unread', pinned: null };
const dir = 'dir:/a';

describe('会话索引', () => {
  it('目录与置顶、阶段交叠：旧响应只补顺序，不覆盖较新的内容', () => {
    const pin = { ...row, title: '置顶新标题' };
    let state = replaceList(emptyIndex(), 'pins', [pin], 3);
    state = replaceList(state, dir, [row], 1);
    state = replaceList(state, 'stage', [row], 2);
    expect(project(state, [dir, 'stage'])).toEqual([pin]);
    for (const key of [dir, 'stage', 'pins']) expect(project(state, [key])[0]).toBe(pin);
    state = replaceList(state, dir, [], 4);
    state = replaceList(state, 'stage', [], 5);
    expect(state.entries.get('a')?.summary).toBe(pin);
    state = replaceList(state, 'pins', [], 6);
    expect(state.entries.size).toBe(0);
  });

  it('目录响应按请求归属，服务端可将路径中的点段规范化', () => {
    const key = 'dir:/a/./sub';
    const normalized = { ...row, cwd: '/a/sub' };
    expect(project(replaceList(emptyIndex(), key, [normalized], 1), [key])).toEqual([normalized]);
  });

  it('移动：先到的新目录移出旧目录，旧目录晚到不拉回，置顶指向新目录', () => {
    const moved = { ...row, cwd: '/b' };
    let state = replaceList(emptyIndex(), dir, [row], 1);
    state = replaceList(state, 'pins', [row], 2);
    state = replaceList(state, 'dir:/b', [moved], 4);
    expect(project(state, [dir])).toEqual([]);
    state = replaceList(state, dir, [row], 3);
    expect(project(state, [dir])).toEqual([]);
    expect(project(state, ['dir:/b'])[0]).toBe(moved);
    expect(project(state, ['pins'])[0]).toBe(moved);
  });

  it('单条序号按编号判旧，等号也丢弃，不插入未加载的会话', () => {
    const initial = replaceList(emptyIndex(), dir, [row, { ...row, id: 'b' }], 1);
    const changed = { title: '新题' };
    const next = updateSummary(initial, 'a', changed, 4);
    expect(project(initial, [dir])[0]).toBe(row);
    expect(project(next, [dir])[0]).toEqual({ ...row, ...changed });
    expect(updateSummary(next, 'a', { title: row.title }, 4)).toBe(next);
    expect(updateSummary(next, 'a', { title: row.title }, 3)).toBe(next);
    expect(updateSummary(next, 'c', changed, 5)).toBe(next);
    expect(updateSummary(next, 'b', changed, 2).entries.get('b')?.summary.title).toBe('新题');
    const mixed = updateSummary(next, 'a', { title: row.title, dot: null }, 3);
    expect(project(mixed, [dir])[0]).toEqual({ ...row, ...changed, dot: null });
    const snapshot = replaceList(mixed, dir, [row], 3);
    expect(project(snapshot, [dir])[0]).toEqual({ ...row, ...changed });
    expect(updateSummary(snapshot, 'a', { dot: null }, 3)).toBe(snapshot);
  });

  it('千条重拉只替换变化的对象，单条更新不改编号顺序', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ ...row, id: String(i), planHandoffs: [{ toolUseId: 't', to: 's' }] }));
    const initial = replaceList(emptyIndex(), dir, rows, 1);
    const copy = structuredClone(rows);
    copy[300].planHandoffs[0].to = 'next';
    const reloaded = replaceList(initial, dir, copy, 2);
    expect(project(reloaded, [dir]).filter((s, i) => s !== rows[i]).map(s => s.id)).toEqual(['300']);
    const next = updateSummary(reloaded, '800', { title: '改名' }, 3);
    expect(next.lists).toBe(reloaded.lists);
    expect(project(next, [dir]).filter((s, i) => s !== rows[i]).map(s => s.id)).toEqual(['300', '800']);
  });
});

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  vi.restoreAllMocks();
});

it('完整单行清除已消失的可选字段，迟到旧帧沿用当前记录', () => {
  const old = { ...row, accountMissing: true };
  const next = applyItems(replaceList(emptyIndex(), dir, [old], 1), [row], 3);
  const entry = next.entries.get(row.id)!;
  expect(entry.summary).not.toHaveProperty('accountMissing');
  expect(applyItems(next, [old], 2).entries.get(row.id)).toBe(entry);
});

function mount(initial = true) {
  const root = createRoot(document.createElement('div'));
  unmount = () => act(() => root.unmount());
  let store!: ReturnType<typeof useSessionSummaries>;
  function Probe({ cwd = row.cwd, connected = true }) {
    store = useSessionSummaries(cwd, [], null, true, { connected, everConnected: initial || connected }, vi.fn());
    return null;
  }
  act(() => root.render(<Probe connected={initial} />));
  const update = (cwd: string, connected: boolean) => act(() => root.render(<Probe cwd={cwd} connected={connected} />));
  return { get: () => store, update };
}

function deferred() {
  let resolve!: (rows: SessionSummary[]) => void;
  const promise = new Promise<SessionSummary[]>(done => { resolve = done; });
  return { promise, resolve };
}

describe('摘要请求与本地写入', () => {
  it('目录 A 在途，置顶 B 接收后 C 移除，A 返回仍合并第二次推送', async () => {
    const { get } = mount();
    const a = deferred(), b = deferred();
    vi.spyOn(api, 'sessions').mockReturnValueOnce(a.promise);
    vi.spyOn(api, 'pins').mockReturnValueOnce(b.promise).mockResolvedValueOnce([]);
    const dir = get().loadSessions('/a'), pins = get().loadPins();
    const push = (seq: number) => act(() => { get().receive({ t: 'sessions.changed', epoch: 'e', seq, items: [{ ...row, title: `push${seq}` }], dirs: [], scopes: [] }); });
    push(1);
    await act(async () => { b.resolve([row]); await pins; });
    push(2);
    await act(async () => { await get().loadPins(); });
    await act(async () => { a.resolve([row]); await dir; });
    expect(get().sessions[0].title).toBe('push2');
  });

  it('首次阶段单查期间合并推送，阶段列表为空仍保留打开行', async () => {
    const { get } = mount();
    vi.spyOn(api, 'evolveSkillOptSession').mockResolvedValue({ sessionId: row.id, cwd: row.cwd, summary: row });
    vi.spyOn(api, 'evolveSkillOptSessions').mockResolvedValue({ sessions: [] });
    const apply = vi.fn();
    const first = get().loadStage(row.id, apply);
    act(() => { get().receive({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [{ ...row, title: 'push' }], dirs: [], scopes: [] }); });
    await act(async () => { await first; get().loadStageSessions(); });
    expect(apply).toHaveBeenCalledWith(row.cwd, { ...row, title: 'push' });
    expect(get().findSession(row.id)?.title).toBe('push');
  });

  it.each(['目录返回', '单查返回', '取消单查', '整体刷新'])('%s后释放最后一份推送暂存', async mode => {
    const { get } = mount();
    vi.spyOn(api, 'sessions').mockResolvedValue([row]);
    vi.spyOn(api, 'evolveSkillOptSession').mockResolvedValue({ sessionId: row.id, cwd: row.cwd, summary: row });
    const apply = vi.fn();
    const request = mode === '目录返回' || mode === '整体刷新' ? get().loadSessions(row.cwd) : get().loadStage(row.id, apply);
    const writes = vi.spyOn(Map.prototype, 'set');
    get().receive({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [row], dirs: [], scopes: [] });
    const buffer = writes.mock.contexts[writes.mock.calls.findIndex(([id, value]) => id === row.id && value?.summary === row)];
    writes.mockRestore();
    expect(buffer).toHaveProperty('size', 1);
    if (mode === '取消单查') get().cancelStage();
    if (mode === '整体刷新') get().resetRequests();
    if (mode === '取消单查' || mode === '整体刷新') expect(buffer).toHaveProperty('size', 0);
    await act(async () => {
      await request;
      if (mode === '取消单查') expect(apply).not.toHaveBeenCalled();
    });
    expect(buffer).toHaveProperty('size', 0);
  });

  it('推送完整行后乐观改名失败不能回退', async () => {
    const { get } = mount();
    vi.spyOn(api, 'sessions').mockResolvedValue([row]);
    await act(async () => { await get().loadSessions('/a'); });
    let undo!: () => void;
    act(() => { undo = get().optimistic(row.id, 'title', '本地')!; });
    act(() => { get().receive({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [{ ...row, title: '确认' }], dirs: [], scopes: [] }); });
    expect(get().sessions[0].title).toBe('确认');
    act(undo);
    expect(get().sessions[0].title).toBe('确认');
  });

  it.each(['后发置顶先返回', '取消并行单查'])('目录在途收到推送：%s', async mode => {
    const { get } = mount();
    const first = deferred();
    vi.spyOn(api, 'sessions').mockReturnValue(first.promise);
    vi.spyOn(api, 'pins').mockResolvedValue([{ ...row, title: '新列表' }]);
    vi.spyOn(api, 'evolveSkillOptSession').mockResolvedValue({ sessionId: row.id, cwd: row.cwd, summary: row });
    const load = get().loadSessions(row.cwd);
    const apply = vi.fn();
    const stage = mode === '取消并行单查' && get().loadStage(row.id, apply);
    get().receive({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [{ ...row, title: '推送' }], dirs: [], scopes: [] });
    if (stage) {
      get().cancelStage();
      await stage;
      expect(apply).not.toHaveBeenCalled();
    } else {
      await act(async () => { await get().loadPins(); });
      expect(get().pins[0].title).toBe('新列表');
    }
    await act(async () => { first.resolve([row]); await load; });
    expect(get().sessions[0].title).toBe(stage ? '推送' : '新列表');
  });

  it('首次加载在途推送只合并确认的成员，后发列表不吃旧推送', async () => {
    const { get } = mount();
    const first = deferred();
    vi.spyOn(api, 'sessions').mockReturnValueOnce(first.promise).mockResolvedValueOnce([row]);
    const load = get().loadSessions('/a');
    for (const seq of [1, 2]) get().receive({ t: 'sessions.changed', epoch: 'e', seq,
      items: [{ ...row, title: String(seq) }, { ...row, id: 'x' }], dirs: [], scopes: [] });
    expect(get().readSummary('a')).toBeUndefined();
    await act(async () => { first.resolve([row]); await load; });
    expect(get().sessions).toEqual([{ ...row, title: '2' }]);
    expect(get().readSummary('x')).toBeUndefined();
    await act(async () => { await get().loadSessions('/a'); });
    expect(get().sessions).toEqual([row]);
  });

  it.each(['删除前', '删除后'])('%s发起的阶段单查在删除确认后失效，重新打开仍能加载', async order => {
    const { get } = mount();
    const result = { sessionId: row.id, cwd: row.cwd, summary: row };
    vi.spyOn(api, 'evolveSkillOptSession').mockResolvedValue(result);
    const ticket = order === '删除后' ? get().beginDelete() : null;
    const apply = vi.fn();
    const old = get().loadStage(row.id, apply);
    act(() => { get().removeSessions([row.id], ticket ?? get().beginDelete()); });
    await act(async () => { await old; });
    expect(apply).not.toHaveBeenCalled();
    expect(get().findSession(row.id)).toBeUndefined();
    await act(async () => { await get().loadStage(row.id, apply); });
    expect(apply).toHaveBeenCalledWith(row.cwd, row);
    expect(get().findSession(row.id)).toEqual(row);
  });

  it.each(['单查先返回', '列表返回后推送', '列表后返回'])('删除发出后只有列表能确认恢复：%s', async mode => {
    const { get } = mount();
    vi.spyOn(api, 'sessions').mockResolvedValue([row]);
    vi.spyOn(api, 'evolveSkillOptSession').mockResolvedValue({ sessionId: row.id, cwd: row.cwd, summary: row });
    await act(async () => { await get().loadSessions('/a'); });
    const ticket = get().beginDelete();
    const stage = mode === '单查先返回';
    const request = stage ? get().loadStage(row.id, vi.fn()) : get().loadSessions(row.cwd);
    const pushed = { ...row, title: '已恢复' };
    if (mode !== '列表后返回') await act(async () => { await request; });
    if (mode === '列表返回后推送') act(() => { get().receive({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [pushed], dirs: [], scopes: [] }); });
    act(() => { expect([...get().removeSessions(['a', 'other'], ticket)]).toEqual(mode === '列表返回后推送' ? ['other'] : ['a', 'other']); });
    if (mode === '列表后返回') await act(async () => { await request; });
    expect(get().sessions).toEqual(stage ? [] : [mode === '列表返回后推送' ? pushed : row]);
    if (stage) expect(get().readSummary(row.id)).toBeUndefined();
  });

  it('仅 phase 改变也替换对应行，不请求目录', async () => {
    const { get } = mount();
    const read = vi.spyOn(api, 'sessions').mockResolvedValueOnce([row]);
    await act(async () => { await get().loadSessions('/a'); });
    const before = get().readSummary(row.id);
    act(() => { get().receive({ t: 'sessions.changed', epoch: 'first', seq: 1,
      items: [{ ...row, phase: 'handing-off' }], dirs: [], scopes: [] }); });
    expect(get().readSummary(row.id)).not.toBe(before);
    expect(get().readSummary(row.id)).toEqual({ ...row, phase: 'handing-off' });
    expect(read).toHaveBeenCalledOnce();
  });

  it('批次与本地请求票独立，完整行清字段，不新增成员，重连作废请求', async () => {
    const { get } = mount();
    const rows = Array.from({ length: 1000 }, (_, i) => ({ ...row, id: String(i), accountMissing: true }));
    const old = deferred(), disconnected = deferred();
    const read = vi.spyOn(api, 'sessions').mockResolvedValueOnce(rows).mockReturnValueOnce(old.promise).mockReturnValueOnce(disconnected.promise);
    await act(async () => { await get().loadSessions('/a'); });
    const before = get().sessions;
    const request = get().loadSessions('/a');
    const frame = { t: 'sessions.changed' as const, epoch: 'first', seq: 1, items: [row, { ...row, id: '3', title: '新' }], dirs: [], scopes: [] };
    act(() => { expect(get().receive(frame)).toBe('accepted'); });
    expect(get().receive(frame)).toBe('old');
    expect(get().readSummary('a')).toBeUndefined();
    expect(get().readSummary('3')).not.toHaveProperty('accountMissing');
    expect(get().sessions.filter((s, i) => s !== before[i]).map(s => s.id)).toEqual(['3']);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { old.resolve(rows); await request; });
    expect(get().readSummary('3')?.title).toBe('新');
    const late = get().loadSessions('/a');
    get().resetRequests();
    await act(async () => { disconnected.resolve([]); await late; });
    expect(get().sessions).toHaveLength(1000);
    expect(get().receive({ ...frame, epoch: 'next' })).toBe('reset');
  });

  it('服务端换代重置请求后启动核对立即结束，忽略旧列表', async () => {
    const { get } = mount();
    const old = deferred();
    const read = vi.spyOn(api, 'sessions').mockReturnValue(old.promise);
    const frame = { t: 'sessions.changed' as const, epoch: 'first', seq: 1, items: [], dirs: [], scopes: [] };
    expect(get().receive(frame)).toBe('accepted');
    const done = vi.fn();
    void get().verifySession('/a', row.id).then(done);
    await act(async () => {});
    expect(done).not.toHaveBeenCalled();
    expect(get().receive({ ...frame, epoch: 'next' })).toBe('reset');
    await act(async () => get().resetRequests());
    expect(done.mock.calls).toEqual([[null]]);
    await act(async () => old.resolve([row]));
    expect(get().readSessions('/a')).toEqual([]);
    expect(done).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(['失败', '断开', '移除', '后来请求先完成'])('启动核对在%s时结束，不补拉旧目录', async path => {
    const { get, update } = mount();
    const old = deferred();
    const read = vi.spyOn(api, 'sessions').mockResolvedValue([row]);
    if (path === '失败') read.mockRejectedValueOnce(new Error('失败'));
    else read.mockReturnValueOnce(old.promise);
    void get().loadSessions('/a');
    const done = vi.fn();
    void get().verifySession('/a', 'a').then(done);
    if (path === '断开') update('/a', false);
    if (path === '移除') update('/b', true);
    if (path === '后来请求先完成') await act(async () => { await get().loadSessions('/a'); });
    await act(async () => {});
    expect(done).toHaveBeenCalledWith(path === '后来请求先完成' ? row : null);
    await act(async () => old.resolve([row]));
    expect(read).toHaveBeenCalledTimes(path === '后来请求先完成' ? 2 : 1);
    if (path === '移除') expect(get().readSummary('a')).toBeUndefined();
  });

  it('首次连接前布局阶段已等待的核对不被断开收尾提前结束', async () => {
    const request = deferred(), done = vi.fn();
    vi.spyOn(api, 'sessions').mockReturnValue(request.promise);
    function Probe() {
      const store = useSessionSummaries(row.cwd, [], null, true, { connected: false, everConnected: false }, vi.fn());
      useLayoutEffect(() => {
        void store.loadSessions('/a');
        void store.verifySession('/a', 'a').then(done);
      }, []);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(<Probe />));
    expect(done).not.toHaveBeenCalled();
    await act(async () => request.resolve([row]));
    expect(done.mock.calls).toEqual([[row]]);
  });

  it.each([true, false])('启动核对登记前未连接，曾经连上：%s', async connected => {
    const { get, update } = mount(connected);
    const request = deferred();
    const read = vi.spyOn(api, 'sessions').mockReturnValue(request.promise);
    void get().loadSessions('/a');
    update('/a', false);
    const done = vi.fn();
    void get().verifySession('/a', 'a').then(done);
    await act(async () => {});
    expect(done).toHaveBeenCalledTimes(connected ? 1 : 0);
    await act(async () => request.resolve([row]));
    expect(done.mock.calls).toEqual([[connected ? null : row]]);
    expect(read).toHaveBeenCalledOnce();
  });

  it('同目录并发只认最后发出的请求，恢复选择复用在途请求', async () => {
    const { get } = mount();
    const old = deferred();
    const latest = deferred();
    const read = vi.spyOn(api, 'sessions').mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    const a = get().loadSessions('/A/');
    const b = get().loadSessions('/a');
    const hit = get().verifySession('/a', 'a');
    await act(async () => { latest.resolve([row]); await b; });
    await act(async () => { old.resolve([]); await a; });
    expect(await hit).toBe(row);
    expect(get().sessions).toEqual([row]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('删除立即清掉所有引用，旧请求不复活，恢复后接受新查询', async () => {
    const { get } = mount();
    const old = deferred();
    vi.spyOn(api, 'sessions').mockResolvedValue([row]);
    vi.spyOn(api, 'pins').mockResolvedValueOnce([row]).mockReturnValueOnce(old.promise);
    vi.spyOn(api, 'evolveSkillOptSessions').mockResolvedValue({ sessions: [row] });
    await act(async () => { await get().loadSessions('/a'); await get().loadPins(); get().loadStageSessions(); });
    const pending = get().loadPins();
    act(() => { get().removeSessions(['a'], get().beginDelete()); });
    await act(async () => { old.resolve([row]); await pending; });
    expect(get().allSessions).toEqual([]);
    expect(get().pins).toEqual([]);
    expect(get().findSession('a')).toBeUndefined();
    await act(async () => { await get().loadSessions('/a'); });
    expect(get().findSession('a')).toBe(row);
    expect(get().pins).toEqual([]);
  });

  it('在途列表更新未读点和标题，保留较新的配置；下一份快照接管配置', async () => {
    const { get } = mount();
    const old = deferred();
    const config = { engine: 'codex', model: '通知', effort: 'default' } as const;
    const listed = { ...row, title: '生成标题', lastActiveAt: 2, running: true, config: { ...config, model: '旧' } };
    const fresh = { ...listed, config: { ...config, model: '新' } };
    vi.spyOn(api, 'pins').mockResolvedValue([{ ...row, dot: null }]);
    vi.spyOn(api, 'sessions').mockReturnValueOnce(old.promise).mockResolvedValueOnce([fresh]);
    await act(async () => { await get().loadPins(); });
    const request = get().loadSessions('/a');
    act(() => { get().patchSummary('a', { config }); });
    await act(async () => { old.resolve([listed]); await request; });
    expect(get().sessions[0]).toEqual({ ...listed, config });
    expect(get().pins[0]).toBe(get().sessions[0]);
    await act(async () => { await get().loadSessions('/a'); });
    expect(get().pins[0]).toEqual(fresh);
  });

  it('乐观标题遇到在途列表，失败时回退标题但保留列表的未读点和活动时间', async () => {
    const { get } = mount();
    const old = deferred();
    vi.spyOn(api, 'sessions').mockResolvedValueOnce([row]).mockReturnValueOnce(old.promise);
    await act(async () => { await get().loadSessions('/a'); });
    const request = get().loadSessions('/a');
    let undo!: () => void;
    act(() => { undo = get().optimistic('a', 'title', '试改')!; });
    const listed = { ...row, dot: null, lastActiveAt: 3 };
    await act(async () => { old.resolve([listed]); await request; });
    expect(get().sessions[0]).toEqual({ ...listed, title: '试改' });
    act(undo);
    expect(get().sessions[0]).toEqual(listed);
  });

  it('同值局部写入或删除恢复后，旧请求不再拥有回退权', async () => {
    const { get } = mount();
    vi.spyOn(api, 'sessions').mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, title: '恢复' }]);
    await act(async () => { await get().loadSessions('/a'); });
    let undo!: () => void;
    act(() => { undo = get().optimistic('a', 'title', '试改')!; });
    const before = get().sessions[0];
    act(() => { get().patchSummary('a', { title: '试改' }); undo(); });
    expect(get().sessions[0]).toBe(before);
    act(() => { undo = get().optimistic('a', 'title', '恢复')!; get().removeSessions(['a'], get().beginDelete()); });
    await act(async () => { await get().loadSessions('/a'); });
    act(undo);
    expect(get().sessions[0].title).toBe('恢复');
  });

  it('乐观失败只回退自己写的字段，保留后来的账号、标题，挡住更早发出的目录响应', async () => {
    const { get } = mount();
    vi.spyOn(api, 'pins').mockResolvedValue([row]);
    await act(async () => { await get().loadPins(); });
    const old = deferred();
    vi.spyOn(api, 'sessions').mockReturnValue(old.promise);
    const pending = get().loadSessions('/a');
    let undo!: () => void;
    act(() => { undo = get().optimistic('a', 'title', '试改')!; });
    await act(async () => { old.resolve([row]); await pending; });
    expect(get().sessions[0].title).toBe('试改');
    expect(get().sessions[0]).toBe(get().pins[0]);
    act(() => { get().patchSummary('a', { account: 'new' }); undo(); });
    expect(get().pins[0]).toEqual({ ...row, account: 'new' });
    act(() => { undo = get().optimistic('a', 'title', '再改')!; get().patchSummary('a', { title: '已生成' }); undo(); });
    expect(get().pins[0].title).toBe('已生成');
    act(() => { undo = get().optimistic('a', 'dot', null)!; });
    expect(get().pins[0].dot).toBeNull();
    act(undo);
    expect(get().pins[0].dot).toBe('unread');
  });

  it('新快照确认相同标题后，失败的旧请求不能再回退', async () => {
    const { get } = mount();
    vi.spyOn(api, 'sessions').mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, title: '已确认' }]);
    await act(async () => { await get().loadSessions('/a'); });
    let undo!: () => void;
    act(() => { undo = get().optimistic('a', 'title', '已确认')!; });
    await act(async () => { await get().loadSessions('/a'); });
    act(undo);
    expect(get().sessions[0].title).toBe('已确认');
  });

  it('阶段单查和阶段列表共用摘要，关闭视图只释放临时引用', async () => {
    const { get } = mount();
    vi.spyOn(api, 'evolveSkillOptSession').mockResolvedValue({ sessionId: row.id, cwd: row.cwd, summary: row });
    vi.spyOn(api, 'evolveSkillOptSessions').mockResolvedValue({ sessions: [{ ...row, title: '新阶段' }] });
    await act(async () => { await get().loadStage(row.id, vi.fn()); });
    act(() => get().retainOpened(row.id));
    expect(get().findSession(row.id)).toBe(row);
    await act(async () => { get().loadStageSessions(); });
    act(() => get().retainOpened());
    expect(get().findSession(row.id)).toBe(get().allSessions[0]);
    expect(get().findSession(row.id)?.title).toBe('新阶段');
  });
});
