import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionsChanged, SessionSummary, Workspace } from '@cosyee/shared';
import { api, isTransientDisconnectError } from '../core/api';
import { samePath } from '../ui/sidebar/sidebarUtil';

export const pathKey = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
const directory = (dir: string) => `dir:${pathKey(dir)}`;
type Patch = Partial<Omit<SessionSummary, 'id' | 'cwd'>>;
type Entry = { summary: SessionSummary; snapshot: number; listed?: number; fields?: Map<keyof Patch, number> };
type Index = { entries: Map<string, Entry>; lists: Map<string, string[]> };
export const emptyIndex = (): Index => ({ entries: new Map(), lists: new Map() });

// 接口每次反序列化都会重建嵌套的配置、来源等；内容没变就保留行对象。
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(k => Object.hasOwn(right, k) && sameData(left[k], right[k]));
}

function newer(prev: Entry | undefined, summary: SessionSummary, seq: number): Entry {
  if (!prev) return { summary, snapshot: seq };
  if (prev.snapshot >= seq) return prev;
  // 在途快照仍可补齐其他字段，只保护请求发出后局部写入的字段。
  const fields = prev.fields && new Map(prev.fields);
  if (fields) {
    summary = { ...summary };
    for (const [key, stamp] of fields) {
      if (stamp > seq) Object.assign(summary, { [key]: prev.summary[key] });
      else fields.delete(key);
    }
  }
  return { summary: sameData(prev.summary, summary) ? prev.summary : summary, listed: prev.listed, snapshot: seq, fields: fields?.size ? fields : undefined };
}

// 单条通知只更新已有行，不猜测目录、置顶或阶段列表的成员资格。
export function updateSummary(state: Index, id: string, patch: Patch, seq: number): Index {
  const prev = state.entries.get(id);
  if (!prev || prev.snapshot >= seq) return state;
  let fields: Entry['fields'];
  let summary = prev.summary;
  for (const key of Object.keys(patch) as (keyof Patch)[]) {
    if ((prev.fields?.get(key) ?? prev.snapshot) >= seq) continue;
    fields ??= new Map(prev.fields);
    fields.set(key, seq);
    if (sameData(summary[key], patch[key])) continue;
    if (summary === prev.summary) summary = { ...summary };
    Object.assign(summary, { [key]: patch[key] });
  }
  if (!fields) return state;
  return { ...state, entries: new Map(state.entries).set(id, { ...prev, summary, fields }) };
}

export function applyItems(state: Index, items: SessionSummary[], ticket: number): Index {
  let entries: Index['entries'] | undefined;
  for (const row of items) {
    const prev = state.entries.get(row.id);
    if (!prev) continue;
    entries ??= new Map(state.entries);
    entries.set(row.id, newer(prev, row, ticket));
  }
  return entries ? { ...state, entries } : state;
}

export function replaceList(state: Index, key: string, rows: SessionSummary[] | null, seq: number, buffered?: ReadonlyMap<string, Entry>): Index {
  const lists = new Map(state.lists);
  const entries = new Map(state.entries);
  const ids = new Set<string>();
  const moved = new Set<string>();
  for (const row of rows ?? []) {
    const prev = entries.get(row.id);
    const update = buffered?.get(row.id);
    const next = update && update.snapshot > seq ? newer(prev, update.summary, update.snapshot) : newer(prev, row, seq);
    if (key.startsWith('dir:') && next.snapshot > seq && directory(next.summary.cwd) !== key) continue;
    if (prev && !samePath(prev.summary.cwd, next.summary.cwd)) moved.add(directory(prev.summary.cwd));
    entries.set(row.id, key !== 'opened' && seq > (next.listed ?? 0) ? { ...next, listed: seq } : next);
    ids.add(row.id);
  }
  if (rows) lists.set(key, [...ids]);
  else lists.delete(key);
  for (const old of moved) {
    const list = lists.get(old);
    if (list) lists.set(old, list.filter(id => directory(entries.get(id)!.summary.cwd) === old));
  }
  const removed = new Set(state.lists.get(key));
  for (const id of ids) removed.delete(id);
  if (removed.size) {
    for (const list of lists.values()) for (const id of list) removed.delete(id);
    for (const id of removed) entries.delete(id);
  }
  return { entries, lists };
}

export function project(state: Index, keys: string[]) {
  const ids = new Set<string>();
  for (const key of keys) for (const id of state.lists.get(key) ?? []) ids.add(id);
  return Array.from(ids, id => state.entries.get(id)!.summary);
}

export function useSessionSummaries(cwd: string | null, workspaces: Workspace[], collabDir: string | null,
  wsLoaded: boolean, connection: boolean | null, flash: (message: string) => void) {
  // 首次连接尚未建立时仍允许 HTTP 启动恢复。
  const connected = connection ?? true;
  const [state, setState] = useState(emptyIndex);
  // 启动恢复和连续 WS 事件会在 React 提交前读取刚写入的摘要。
  const latest = useRef(state);
  const commit = useCallback((next: Index) => {
    if (latest.current === next) return;
    latest.current = next;
    setState(next);
  }, []);
  const seq = useRef(0);
  type Request = { ticket: number; removed?: Set<string>; waiters?: ((disconnected: boolean) => void)[] };
  const pending = useRef(new Map<string, Request>());
  const everConnected = useRef(connection === true);
  const buffered = useRef(new Map<string, Entry>());
  const beginDelete = useCallback(() => ++seq.current, []);
  useEffect(() => {
    if (connection === true) everConnected.current = true;
    else if (everConnected.current) for (const request of pending.current.values()) {
      request.waiters?.forEach(done => done(true));
      delete request.waiters;
    }
  }, [connection]);
  const [pinsLoaded, setPinsLoaded] = useState(false);
  const sessionsFor = useRef<string | null>(null);
  const env = useRef({ cwd, connected, flash });
  env.current = { cwd, connected, flash };
  const dirs = useMemo(() => {
    const keys = new Set(workspaces.map(w => directory(w.path)));
    if (cwd) keys.add(directory(cwd));
    if (collabDir) keys.add(directory(collabDir));
    return keys;
  }, [workspaces, cwd, collabDir]);
  useEffect(() => {
    if (!wsLoaded) return;
    const keys = new Set([...latest.current.lists.keys(), ...pending.current.keys()]);
    for (const key of keys) {
      if (!key.startsWith('dir:') || dirs.has(key)) continue;
      pending.current.get(key)?.waiters?.forEach(done => done(false));
      pending.current.delete(key);
      if (!pending.current.size) buffered.current.clear();
      commit(replaceList(latest.current, key, null, ++seq.current));
    }
  }, [dirs, wsLoaded, commit]);

  // 单查先于阶段列表返回时，由打开的阶段视图暂时引用这一行。
  const retainOpened = useCallback((stageId?: string) => {
    const opened = latest.current.lists.get('opened')?.[0];
    if (opened && opened !== stageId) commit(replaceList(latest.current, 'opened', null, ++seq.current));
  }, [commit]);
  const removeSessions = useCallback((ids: string[], ticket: number) => {
    // 只有删除后发起的列表确认了成员资格，才说明这条会话已恢复。
    const gone = new Set(ids.filter(id => (latest.current.entries.get(id)?.listed ?? 0) < ticket));
    if (!gone.size) return gone;
    // 单查不能确认成员资格，删除应答前发出的单查都要过滤。
    for (const [key, request] of pending.current) {
      if (key !== 'opened' && request.ticket >= ticket) continue;
      request.removed ??= new Set();
      for (const id of gone) request.removed.add(id);
    }
    const entries = new Map(latest.current.entries);
    for (const id of gone) entries.delete(id);
    const lists = new Map(latest.current.lists);
    for (const [key, list] of lists) lists.set(key, list.filter(id => !gone.has(id)));
    commit({ entries, lists });
    return gone;
  }, [commit]);

  const load = useCallback(async (key: string, read: () => Promise<SessionSummary[]>, dir?: string) => {
    const ticket = ++seq.current;
    // 旧请求可能永远不返回，核对者跟随该目录最新的一次读取。
    const request: Request = { ticket, waiters: pending.current.get(key)?.waiters };
    pending.current.set(key, request);
    try {
      const rows = await read();
      if (pending.current.get(key) !== request) return;
      if (dir && samePath(env.current.cwd, dir)) sessionsFor.current = dir;
      const filtered = request.removed ? rows.filter(r => !request.removed!.has(r.id)) : rows;
      commit(replaceList(latest.current, key, filtered, ticket, buffered.current));
    } catch (e) {
      if (pending.current.get(key) !== request || isTransientDisconnectError(e, env.current.connected)) return;
      const error = e instanceof Error ? e.message : String(e);
      if (dir && samePath(env.current.cwd, dir)) env.current.flash(`读取会话列表失败：${error}`);
      if (key === 'pins') env.current.flash(`读取置顶失败：${error}`);
    } finally {
      if (pending.current.get(key) === request) {
        pending.current.delete(key);
        if (!pending.current.size) buffered.current.clear();
        request.waiters?.forEach(done => done(false));
        if (key === 'pins') setPinsLoaded(true);
      }
    }
  }, [commit]);
  const loadSessions = useCallback((dir: string | null) => {
    if (!dir) return;
    const key = directory(dir);
    return load(key, () => api.sessions(dir), dir);
  }, [load]);
  const loadPins = useCallback(() => load('pins', api.pins), [load]);
  const loadStageSessions = useCallback(() => { void load('stage', async () => (await api.evolveSkillOptSessions()).sessions); }, [load]);
  const cursor = useRef<{ epoch: string; seq: number } | null>(null);
  const cancelStage = useCallback(() => {
    pending.current.delete('opened');
    if (!pending.current.size) buffered.current.clear();
  }, []);
  const resetRequests = useCallback(() => {
    for (const request of pending.current.values()) request.waiters?.forEach(done => done(false));
    pending.current.clear();
    cancelStage();
  }, [cancelStage]);
  const receive = useCallback((frame: SessionsChanged) => {
    const last = cursor.current;
    if (last?.epoch === frame.epoch && last.seq >= frame.seq) return 'old';
    cursor.current = { epoch: frame.epoch, seq: frame.seq };
    if (last && last.epoch !== frame.epoch) return 'reset';
    const ticket = ++seq.current;
    // 仅在列表请求在途时暂存；列表响应确认成员后才能挂入索引。
    if (pending.current.size) for (const row of frame.items) {
      buffered.current.set(row.id, { summary: row, snapshot: ticket });
    }
    commit(applyItems(latest.current, frame.items, ticket));
    return 'accepted';
  }, [commit]);
  const preloaded = useCallback((dir: string) => {
    const key = directory(dir);
    if (latest.current.lists.has(key) && samePath(env.current.cwd, dir)) sessionsFor.current = dir;
    return latest.current.lists.has(key) || pending.current.has(key);
  }, []);
  const verifySession = useCallback(async (dir: string, id: string) => {
    const key = directory(dir);
    const hit = () => latest.current.lists.get(key)?.includes(id) ? latest.current.entries.get(id)?.summary : null;
    if (everConnected.current && !env.current.connected) return hit() ?? null;
    if (!pending.current.has(key) && !hit()) void loadSessions(dir);
    for (let request = pending.current.get(key); request; request = pending.current.get(key)) {
      const disconnected = await new Promise<boolean>(done => (request.waiters ??= []).push(done));
      if (disconnected) break;
    }
    return hit() ?? null;
  }, [loadSessions]);
  // 用于异步操作落地时选下一项；与渲染投影共用索引，包含本批刚写入的顺序和成员。
  const readPins = useCallback(() => project(latest.current, ['pins']), []);
  const readSessions = useCallback((dir: string | null) => dir ? project(latest.current, [directory(dir)]) : [], []);
  const readSummary = useCallback((id: string) => latest.current.entries.get(id)?.summary, []);
  const patchSummary = useCallback((id: string, patch: Patch) => {
    const ticket = ++seq.current;
    commit(updateSummary(latest.current, id, patch, ticket));
    return ticket;
  }, [commit]);
  const optimistic = useCallback(<K extends 'dot' | 'title'>(id: string, key: K, value: SessionSummary[K]) => {
    const entry = latest.current.entries.get(id);
    if (!entry || entry.summary[key] === value) return;
    const previous = entry.summary[key];
    const ticket = patchSummary(id, { [key]: value });
    return () => {
      if (latest.current.entries.get(id)?.fields?.get(key) === ticket) patchSummary(id, { [key]: previous });
    };
  }, [patchSummary]);
  const loadStage = useCallback(async (id: string, apply: (cwd: string, summary: SessionSummary | null) => void) => {
    const ticket = ++seq.current;
    const request: { ticket: number; removed?: Set<string> } = { ticket };
    pending.current.set('opened', request);
    try {
      const result = await api.evolveSkillOptSession(id);
      if (!result?.cwd || pending.current.get('opened') !== request || request.removed?.has(id)) return;
      if (result.summary) commit(replaceList(latest.current, 'opened', [result.summary], ticket, buffered.current));
      const summary = readSummary(id) ?? null;
      const cwd = summary?.cwd ?? result.cwd;
      // 核验和落地之间不能再让出微任务，否则删除确认会插入两者之间。
      apply(cwd, summary);
    } catch (e) {
      if (pending.current.get('opened') !== request || request.removed?.has(id)) return;
      throw e;
    } finally {
      if (pending.current.get('opened') === request) cancelStage();
    }
  }, [commit, readSummary, cancelStage]);
  const findSession = useCallback((id: string) => state.entries.get(id)?.summary, [state]);
  const sessions = useMemo(() => project(state, cwd ? [directory(cwd)] : []), [state, cwd]);
  const allSessions = useMemo(() => project(state, [...dirs, 'stage']), [state, dirs]);
  const pins = useMemo(() => project(state, ['pins']), [state]);
  return { sessions, allSessions, pins, pinsLoaded, sessionsFor, preloaded, verifySession, loadSessions, loadPins,
    receive, resetRequests, loadStageSessions, loadStage, cancelStage, retainOpened, findSession, readSummary, readPins, readSessions,
    patchSummary, optimistic, beginDelete, removeSessions };
}
