import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionsChanged, SessionSummary, Workspace } from '@cosyee/shared';
import { api, isTransientDisconnectError } from '../core/api';
import { samePath } from '../ui/sidebar/sidebarUtil';

export const pathKey = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
const directory = (dir: string) => `dir:${pathKey(dir)}`;
type Patch = Partial<Omit<SessionSummary, 'id' | 'cwd'>>;
type Entry = { summary: SessionSummary; snapshot: number; fields?: Map<keyof Patch, number> };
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
  return { summary: sameData(prev.summary, summary) ? prev.summary : summary, snapshot: seq, fields: fields?.size ? fields : undefined };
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

export function replaceList(state: Index, key: string, rows: SessionSummary[] | null, seq: number): Index {
  const lists = new Map(state.lists);
  const entries = new Map(state.entries);
  const ids = new Set<string>();
  const moved = new Set<string>();
  for (const row of rows ?? []) {
    const prev = entries.get(row.id);
    const next = newer(prev, row, seq);
    if (key.startsWith('dir:') && prev === next && directory(next.summary.cwd) !== key) continue;
    if (prev && !samePath(prev.summary.cwd, next.summary.cwd)) moved.add(directory(prev.summary.cwd));
    entries.set(row.id, next);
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
  wsLoaded: boolean, connected: boolean, flash: (message: string) => void, stageId: string | undefined) {
  const [state, setState] = useState(emptyIndex);
  // 启动恢复和连续 WS 事件会在 React 提交前读取刚写入的摘要。
  const latest = useRef(state);
  const commit = useCallback((next: Index) => {
    if (latest.current === next) return;
    latest.current = next;
    setState(next);
  }, []);
  const seq = useRef(0);
  const pending = useRef(new Map<string, number>());
  const inflight = useRef(new Map<string, Promise<void>>());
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
      pending.current.delete(key);
      inflight.current.delete(key);
      commit(replaceList(latest.current, key, null, ++seq.current));
    }
  }, [dirs, wsLoaded, commit]);

  // 单查先于阶段列表返回时，由打开的阶段视图暂时引用这一行。
  const stageRequest = useRef(0);
  useEffect(() => {
    const opened = latest.current.lists.get('opened')?.[0];
    if (opened && opened !== stageId) commit(replaceList(latest.current, 'opened', null, ++seq.current));
  }, [stageId, commit]);
  const removed = useRef(new Map<string, number>());
  const removeSessions = useCallback((ids: string[]) => {
    if (!ids.length) return;
    // 不作废无关列表的在途请求，只过滤删除之前发出的请求中的旧行。
    if (pending.current.size) for (const id of ids) removed.current.set(id, ++seq.current);
    if (stageId && ids.includes(stageId)) stageRequest.current = ++seq.current;
    const gone = new Set(ids);
    const entries = new Map(latest.current.entries);
    for (const id of gone) entries.delete(id);
    const lists = new Map(latest.current.lists);
    for (const [key, list] of lists) lists.set(key, list.filter(id => !gone.has(id)));
    commit({ entries, lists });
  }, [commit, stageId]);

  const load = useCallback(async (key: string, read: () => Promise<SessionSummary[]>, dir?: string) => {
    const ticket = ++seq.current;
    pending.current.set(key, ticket);
    try {
      const rows = await read();
      if (pending.current.get(key) !== ticket) return;
      if (dir && samePath(env.current.cwd, dir)) sessionsFor.current = dir;
      const filtered = removed.current.size ? rows.filter(r => (removed.current.get(r.id) ?? 0) < ticket) : rows;
      commit(replaceList(latest.current, key, filtered, ticket));
    } catch (e) {
      if (pending.current.get(key) !== ticket || isTransientDisconnectError(e, env.current.connected)) return;
      const error = e instanceof Error ? e.message : String(e);
      if (dir && samePath(env.current.cwd, dir)) env.current.flash(`读取会话列表失败：${error}`);
      if (key === 'pins') env.current.flash(`读取置顶失败：${error}`);
    } finally {
      if (pending.current.get(key) === ticket) {
        pending.current.delete(key);
        if (!pending.current.size) removed.current.clear();
        inflight.current.delete(key);
        if (key === 'pins') setPinsLoaded(true);
      }
    }
  }, [commit]);
  const loadSessions = useCallback((dir: string | null) => {
    if (!dir) return;
    const key = directory(dir);
    const request = load(key, () => api.sessions(dir), dir);
    inflight.current.set(key, request);
    return request;
  }, [load]);
  const loadPins = useCallback(() => load('pins', api.pins), [load]);
  const loadStageSessions = useCallback(() => { void load('stage', async () => (await api.evolveSkillOptSessions()).sessions); }, [load]);
  const cursor = useRef<{ epoch: string; seq: number } | null>(null);
  const resetRequests = useCallback(() => {
    pending.current.clear();
    inflight.current.clear();
    removed.current.clear();
    stageRequest.current = ++seq.current;
  }, []);
  const receive = useCallback((frame: SessionsChanged) => {
    const last = cursor.current;
    if (last?.epoch === frame.epoch && last.seq >= frame.seq) return 'old';
    cursor.current = { epoch: frame.epoch, seq: frame.seq };
    if (last && last.epoch !== frame.epoch) return 'reset';
    commit(applyItems(latest.current, frame.items, ++seq.current));
    return 'accepted';
  }, [commit]);
  const preloaded = useCallback((dir: string) => {
    const key = directory(dir);
    if (latest.current.lists.has(key) && samePath(env.current.cwd, dir)) sessionsFor.current = dir;
    return latest.current.lists.has(key) || inflight.current.has(key);
  }, []);
  const verifySession = useCallback(async (dir: string, id: string) => {
    const key = directory(dir);
    const hit = () => latest.current.lists.get(key)?.includes(id) ? latest.current.entries.get(id)?.summary : null;
    if (!hit()) await inflight.current.get(key);
    if (!hit()) await (inflight.current.get(key) ?? loadSessions(dir));
    return hit() ?? null;
  }, [loadSessions]);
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
  const loadStage = useCallback(async (id: string) => {
    const ticket = ++seq.current;
    stageRequest.current = ticket;
    const result = await api.evolveSkillOptSession(id);
    if (!result?.cwd || stageRequest.current !== ticket) return null;
    if (result.summary) commit(replaceList(latest.current, 'opened', [result.summary], ticket));
    const summary = readSummary(id) ?? null;
    return { cwd: summary?.cwd ?? result.cwd, summary };
  }, [commit, readSummary]);
  const findSession = useCallback((id: string) => state.entries.get(id)?.summary, [state]);
  const sessions = useMemo(() => project(state, cwd ? [directory(cwd)] : []), [state, cwd]);
  const allSessions = useMemo(() => project(state, [...dirs, 'stage']), [state, dirs]);
  const pins = useMemo(() => project(state, ['pins']), [state]);
  return { sessions, allSessions, pins, pinsLoaded, sessionsFor, preloaded, verifySession, loadSessions, loadPins,
    receive, resetRequests, loadStageSessions, loadStage, findSession, readSummary, patchSummary, optimistic, removeSessions };
}
