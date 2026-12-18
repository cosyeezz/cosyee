import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineSessionInfo, ServerMsg, StopInfo } from '@cosyee/shared';
import { MAX_AUTO_RETRIES, RATE_LIMIT_BUFFER_MS, RATE_LIMIT_FALLBACK_MS } from '../../stops.js';
import { DecisionStore } from '../../claude/decisionStore.js';
import { fault } from '../contract.js';
import { createDecisionHost } from '../host/decisions.js';
import { createMockFixture } from '../testing/mock-engine.js';
import { Store } from '../runtime/store.js';
import { StopStore } from './stops.js';
import { MainSessions, stopInfo, type MainOptions } from './main.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tick(ms = 10) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor<T>(check: () => T | undefined | false, ms = 1500): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await tick(2);
  }
  throw new Error('等待超时');
}

const sessionInfo = {
  sessionId: 's1', kind: 'chat', cwd: '/work', status: 'running', model: 'm', resumable: true,
  createdAt: 1, lastActiveAt: 1, epoch: 'e', lastSeq: 0, egress: { mode: 'direct', state: 'ok' },
  account: { type: 't', machine: 'm', accountId: 'a' },
} as EngineSessionInfo;

it('stopInfo 分类额度、临时、致命错误与重试次数', () => {
  const now = 1_000_000;
  const quota = fault('QUOTA_EXCEEDED', '额度用尽', { retryAt: now + 10_000 }).error;
  const suggest = vi.fn(() => ({ account: 'b', remainPct: 90 }));
  const stop = stopInfo(quota, sessionInfo, null, suggest, now);
  expect(stop).toMatchObject({
    kind: 'rate_limit', state: 'waiting', reason: '额度用尽', attempts: 0, cwd: '/work',
    account: 'a', suggest: { account: 'b', remainPct: 90 },
  });
  expect(stop.resetsAt).toBe(Math.floor((now + 10_000) / 1000));
  expect(stop.retryAt).toBe(now + 10_000 + RATE_LIMIT_BUFFER_MS);
  expect(suggest).toHaveBeenCalledWith(sessionInfo.account);

  const transient = fault('TIMEOUT', '网络超时', { retryable: true }).error;
  const t = stopInfo(transient, sessionInfo, null, undefined, now);
  expect(t).toMatchObject({ kind: 'transient', state: 'waiting', attempts: 0 });
  expect(t.retryAt).toBeGreaterThan(now);
  expect(t.resetsAt).toBeUndefined();

  const fatal = fault('AUTH_REQUIRED', '需要登录').error;
  const fatalStop = stopInfo(fatal, sessionInfo, null, undefined, now);
  expect(fatalStop).toMatchObject({ kind: 'fatal', state: 'stopped' });
  expect(fatalStop.retryAt).toBeUndefined();

  const retrying: StopInfo = { ...t, state: 'retrying', attempts: 2 };
  const next = stopInfo(fault('TIMEOUT', '又超时', { retryable: true }).error, sessionInfo, retrying, undefined, now);
  expect(next.attempts).toBe(2);
  expect(next.state).toBe('waiting');
  const gaveUp = stopInfo(fault('TIMEOUT', '还超时', { retryable: true }).error, sessionInfo,
    { ...retrying, attempts: MAX_AUTO_RETRIES }, undefined, now);
  expect(gaveUp).toMatchObject({ state: 'gave_up', attempts: MAX_AUTO_RETRIES });

  // 无数值 retryAt 的额度错误使用兜底时间，达到上限后放弃
  const fallback = stopInfo(fault('RATE_LIMITED', '限流').error, sessionInfo, null, undefined, now);
  expect(fallback.kind).toBe('rate_limit');
  expect(fallback.retryAt).toBe(now + RATE_LIMIT_FALLBACK_MS);
  expect(stopInfo(fault('RATE_LIMITED', '限流').error, sessionInfo, retrying, undefined, now).attempts).toBe(2);
});

function storedSession() {
  const f = createMockFixture();
  const db = new Store(':memory:');
  const stops = new StopStore(db);
  const onError = vi.fn();
  const sessions = new MainSessions(f.registry, () => ({ onError }), stops);
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); db.close(); });
  return { f, db, stops, sessions, onError };
}

it('没有宿主注入时手动重试也检查实时快照、卡片和正在启动的驱动', async () => {
  const { f, sessions, stops } = storedSession();
  const main = await sessions.open({ type: f.type, cwd: f.cwd });
  const waiting: StopInfo = { kind: 'transient', reason: '超时', state: 'waiting', attempts: 0, at: 1, retryAt: 2 };
  stops.set(main.id, waiting);
  const idle = main.session.state();
  const state = vi.spyOn(main.session, 'state');
  state.mockReturnValueOnce({ ...idle, requests: [{ kind: 'question', questions: [], requestId: 'q', at: 1, stale: true }] })
    .mockReturnValueOnce({ ...idle, compaction: { trigger: 'auto', phase: 'running' } })
    .mockReturnValueOnce({ ...idle, background: [{ taskId: 'task', state: 'running' }] })
    .mockReturnValueOnce({ ...idle, status: 'starting' });
  const send = vi.spyOn(main, 'send');
  for (let i = 0; i < 4; i++) expect(await main.retry()).toBe(false);
  const answer = main.cards.intent('请确认');
  expect(await main.retry(true)).toBe(false);
  main.cards.cancel();
  await answer;
  expect(send).not.toHaveBeenCalled();
  expect(stops.get(main.id)).toEqual(waiting);
  expect(await main.retry()).toBe(true);
  expect(send).toHaveBeenCalledOnce();
});

it('写 retrying 同步重入及发送已接收但尚未开轮时不重复重试，解绑后拒绝旧句柄', async () => {
  const { f, sessions, stops } = storedSession();
  const main = await sessions.open({ type: f.type, cwd: f.cwd });
  stops.set(main.id, { kind: 'transient', reason: '超时', state: 'waiting', attempts: 0, at: 1, retryAt: 2 });
  const send = vi.spyOn(main, 'send').mockResolvedValue({ state: 'started', turnId: 'pending' });
  let nested: Promise<boolean> | undefined;
  const off = stops.onChange(() => { off(); nested = main.retry(); }, main.id);
  expect(await main.retry()).toBe(true);
  expect(await nested).toBe(false);
  expect(await main.retry()).toBe(false);
  expect(send).toHaveBeenCalledOnce();
  const next = await sessions.open({ type: f.type, cwd: f.cwd });
  stops.set(next.id, main.stop!);
  await sessions.release(next.id);
  expect(await next.retry()).toBe(false);
});

it('共享 StopStore 更新活跃观察者，开轮、正常结束和回退均落盘清除，释放后取消订阅', async () => {
  const { f, stops, sessions } = storedSession();
  const id = 'main-store';
  const info: StopInfo = { kind: 'transient', state: 'waiting', attempts: 1, at: 1, reason: '断线' };
  stops.set(id, info);
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: id });
  expect(main.stop).toEqual(info);
  const frames: ServerMsg[] = [];
  main.watch((m) => frames.push(m));
  f.script([{ kind: 'gate', id: 'work' }]);
  await main.send({ messageId: 'm', content: [{ type: 'text', text: '工作' }] });
  await waitFor(() => main.state.turn);
  expect(stops.get(id)).toBeNull();
  stops.set(id, info);
  expect(main.stop).toEqual(info);
  f.release('work');
  await waitFor(() => main.state.lastTurn);
  expect(stops.get(id)).toBeNull();
  stops.set(id, info);
  vi.spyOn(main.session, 'invoke').mockResolvedValueOnce({} as never);
  await main.rewind('m');
  expect(stops.get(id)).toBeNull();
  expect(frames.filter((m) => m.t === 'stop' && !m.info)).toHaveLength(3);
  await sessions.release(id);
  stops.set(id, info);
  expect(main.stop).toBeNull();
});

it('事件写入失败报告错误、保持镜像且继续跟踪下一轮，主动取消失败同步抛出', async () => {
  const { f, db, stops, sessions, onError } = storedSession();
  const main = await sessions.open({ type: f.type, cwd: f.cwd });
  const frames: ServerMsg[] = [];
  main.watch((m) => frames.push(m));
  const fail = () => { throw new Error('disk full'); };
  const write = vi.spyOn(db, 'writeStop').mockImplementationOnce(fail);
  for (const messageId of ['first', 'next']) {
    f.script([{ kind: 'fail', code: 'RATE_LIMITED' }]);
    await main.send({ messageId, content: [{ type: 'text', text: '工作' }] });
    if (messageId === 'first') {
      await waitFor(() => onError.mock.calls.length);
      expect(main.stop).toBeNull();
      expect(frames.some((m) => m.t === 'error')).toBe(true);
      expect(frames.some((m) => m.t === 'stop')).toBe(false);
    }
  }
  await waitFor(() => main.stop);
  write.mockImplementationOnce(fail);
  expect(() => main.cancelRetry()).toThrow('disk full');
  write.mockImplementationOnce(fail);
  await expect(main.retry()).rejects.toThrow('disk full');
  expect(main.stop?.state).toBe('waiting');
  expect(stops.get(main.id)).toEqual(main.stop);
  expect(await main.retry()).toBe(true);
});

it('MainSession 汇总卡片、停止记录并随事件 watch 广播', async () => {
  const f = createMockFixture();
  const saved: (StopInfo | null)[] = [];
  let hosts = {
    delegates: [{ toolUseId: 'd1' }], browser: [{ id: 'b1' }], vault: [{ id: 'v1' }],
  };
  const options: MainOptions = {
    hostCards: () => hosts as any,
    saveStop: (info) => saved.push(info),
    suggestAccount: () => ({ account: 'second', remainPct: 88 }),
    countdown: () => ({ intentSeconds: 10, planSeconds: 20 }),
    onEvent: vi.fn(),
  };
  const sessions = new MainSessions(f.registry, () => options);
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'main-1' });
  const snapshot = main.hostSnapshot();
  expect(snapshot.map((m) => m.t)).toEqual(['stop', 'prompts', 'delegates', 'browser_cards', 'vault_cards']);
  expect(snapshot.some((m) => m.t === 'decisions')).toBe(false);
  expect(snapshot.find((m) => m.t === 'delegates')).toMatchObject({ jobs: [{ toolUseId: 'd1' }] });
  const watched: ServerMsg[] = [];
  const off = main.watch((m) => watched.push(m));
  expect(main.rewind).toBeTypeOf('function');

  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 5000 }]);
  await main.send({ messageId: 'u1', content: [{ type: 'text', text: '工作' }] });
  const stop = await waitFor(() => main.stop);
  expect(stop).toMatchObject({ kind: 'rate_limit', state: 'waiting', account: 'first', cwd: f.cwd });
  expect(saved.at(-1)).toBe(stop);
  expect(watched.some((m) => m.t === 'stop' && m.info === stop)).toBe(true);
  hosts = { ...hosts, browser: [] };
  main.refreshHostCards();
  expect(watched.some((m) => m.t === 'browser_cards' && m.cards.length === 0)).toBe(true);

  main.cancelRetry();
  expect(main.stop).toMatchObject({ state: 'stopped', retryAt: undefined });
  expect(saved.at(-1)).toMatchObject({ state: 'stopped' });
  const savesAfterCancel = saved.length;
  main.cancelRetry();
  expect(saved.length).toBe(savesAfterCancel);

  // 立即重试：发送系统消息，成功后清除停止记录
  f.script([{ kind: 'text', text: '重试恢复' }, { kind: 'end' }]);
  expect(await main.retry()).toBe(true);
  await waitFor(() => main.stop === null && main.state.lastTurn?.text === '重试恢复');
  expect(saved.at(-1)).toBeNull();
  expect(watched.some((m) => m.t === 'stop' && m.info === null)).toBe(true);
  expect(await main.retry()).toBe(false);
  off();
});

it('未配置 decisions 时 hostSnapshot 不生成 decisions 帧，refreshDecisions 静默', async () => {
  const f = createMockFixture();
  const sessions = new MainSessions(f.registry);
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'no-decisions-1' });
  const watched: ServerMsg[] = [];
  main.watch((m) => watched.push(m));
  expect(main.hostSnapshot().some((m) => m.t === 'decisions')).toBe(false);
  main.refreshDecisions();
  expect(watched.some((m) => m.t === 'decisions')).toBe(false);
});

it('MainSession 汇总纪要快照与刷帧，turn.end 按需请求压缩且失败只发 error 帧', async () => {
  const f = createMockFixture();
  let data = { items: [{ text: '已记录结论', at: 1 }], archived: 2 };
  const takeCompactRequest = vi.fn((): string | null => null);
  const markCompacted = vi.fn();
  const resetCycle = vi.fn();
  const decisions = { snapshot: vi.fn(() => data), takeCompactRequest, markCompacted, resetCycle };
  const sessions = new MainSessions(f.registry, () => ({ decisions }));
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'decisions-1' });
  expect(main.hostSnapshot().at(-1)).toEqual({
    t: 'decisions', sessionId: 'decisions-1', items: data.items, archived: 2,
  });
  const watched: ServerMsg[] = [];
  main.watch((m) => watched.push(m));
  main.refreshDecisions();
  expect(watched.at(-1)).toEqual({
    t: 'decisions', sessionId: 'decisions-1', items: data.items, archived: 2,
  });
  data = { items: [{ text: '更新后', at: 2 }], archived: 3 };
  main.refreshHostCards();
  expect(watched.filter((m) => m.t === 'decisions').at(-1)).toEqual({
    t: 'decisions', sessionId: 'decisions-1', items: data.items, archived: 3,
  });

  const invoke = vi.spyOn(main.session, 'invoke').mockResolvedValue({} as any);
  watched.length = 0;
  takeCompactRequest.mockReturnValueOnce('保留焦点');
  f.script([{ kind: 'text', text: '完成' }, { kind: 'end' }]);
  await main.send({ messageId: 'u1', content: [{ type: 'text', text: '开始' }] });
  await waitFor(() => invoke.mock.calls.length > 0);
  expect(invoke).toHaveBeenCalledWith('compact', 'start', { focus: '保留焦点' });
  expect(takeCompactRequest).toHaveBeenCalledWith('decisions-1');
  await tick(10);
  expect(watched.some((m) => m.t === 'error')).toBe(false);

  takeCompactRequest.mockReturnValueOnce('失败焦点');
  invoke.mockRejectedValueOnce(fault('UNSUPPORTED', '压缩暂不可用'));
  f.script([{ kind: 'text', text: '第二轮' }, { kind: 'end' }]);
  await main.send({ messageId: 'u2', content: [{ type: 'text', text: '继续' }] });
  const error = await waitFor(() => watched.find((m) => m.t === 'error'));
  expect(error).toEqual({ t: 'error', sessionId: 'decisions-1', message: '压缩暂不可用' });
  expect(invoke).toHaveBeenLastCalledWith('compact', 'start', { focus: '失败焦点' });

  f.script([{ kind: 'text', text: '第三轮' }, { kind: 'end' }]);
  await main.send({ messageId: 'u3', content: [{ type: 'text', text: '还在' }] });
  await waitFor(() => main.state.lastTurn?.text === '第三轮');
});

it('MainSession 仅在正常 ok 回合触发压缩；中断/出错回合取走请求并复位清单周期', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-main-decisions-'));
  const store = new DecisionStore(dir);
  const host = createDecisionHost({ store });
  const f = createMockFixture();
  const SID = 'decisions-flow-1';
  store.append(SID, '- 结论', 1000);
  const sessions = new MainSessions(f.registry, () => ({ decisions: host }));
  cleanups.push(async () => {
    await sessions.dispose();
    await f.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: SID });
  const invoke = vi.spyOn(main.session, 'invoke').mockResolvedValue({} as any);
  const request = (focus?: string) => host.request_compaction({
    name: 'request_compaction', args: focus === undefined ? {} : { focus }, sessionId: SID,
  });
  const text = (res: { content: { type: string; text?: string }[] }) => res.content[0]?.text ?? '';
  const checklist = '完成后以一行状态结束本轮。';

  expect(text(request())).toContain(checklist);
  f.script([{ kind: 'gate', id: 'hold-1' }, { kind: 'end' }]);
  await main.send({ messageId: 'u1', content: [{ type: 'text', text: '中断' }] });
  await waitFor(() => main.state.turn?.turnId);
  expect(await main.interrupt()).toBe(true);
  await waitFor(() => main.state.lastTurn?.outcome === 'interrupted');
  expect(invoke).not.toHaveBeenCalled();

  f.script([{ kind: 'text', text: '下一轮' }, { kind: 'end' }]);
  await main.send({ messageId: 'u2', content: [{ type: 'text', text: '正常' }] });
  await waitFor(() => main.state.lastTurn?.text === '下一轮');
  expect(invoke).not.toHaveBeenCalled();
  expect(text(request())).toContain(checklist);

  f.script([{ kind: 'fail', code: 'AUTH_REQUIRED' }]);
  await main.send({ messageId: 'u3', content: [{ type: 'text', text: '出错' }] });
  await waitFor(() => main.state.lastTurn?.outcome === 'error');
  expect(invoke).not.toHaveBeenCalled();

  f.script([{ kind: 'text', text: '再下一轮' }, { kind: 'end' }]);
  await main.send({ messageId: 'u4', content: [{ type: 'text', text: '正常' }] });
  await waitFor(() => main.state.lastTurn?.text === '再下一轮');
  expect(invoke).not.toHaveBeenCalled();
  expect(text(request('保留焦点'))).toContain(checklist);

  f.script([{ kind: 'text', text: '正常回合' }, { kind: 'end' }]);
  await main.send({ messageId: 'u5', content: [{ type: 'text', text: '压缩' }] });
  await waitFor(() => invoke.mock.calls.length > 0);
  expect(invoke).toHaveBeenCalledWith('compact', 'start', { focus: '保留焦点' });
});

it('MainSession 压缩 invoke 被拒绝或同步抛错时复位周期，再次 request_compaction 仍返回清单', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-main-decisions-'));
  const store = new DecisionStore(dir);
  const host = createDecisionHost({ store });
  const f = createMockFixture();
  const SID = 'decisions-invoke-1';
  store.append(SID, '- 结论', 1000);
  const sessions = new MainSessions(f.registry, () => ({ decisions: host }));
  cleanups.push(async () => {
    await sessions.dispose();
    await f.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: SID });
  const invoke = vi.spyOn(main.session, 'invoke')
    .mockRejectedValueOnce(fault('UNSUPPORTED', '压缩暂不可用'))
    .mockImplementationOnce(() => { throw fault('ENGINE_UNAVAILABLE', '压缩启动异常'); })
    .mockResolvedValue({} as any);
  const watched: ServerMsg[] = [];
  main.watch((m) => watched.push(m));
  const request = () => host.request_compaction({
    name: 'request_compaction', args: { focus: '重点' }, sessionId: SID,
  });
  const text = (res: { content: { type: string; text?: string }[] }) => res.content[0]?.text ?? '';
  const checklist = '完成后以一行状态结束本轮。';

  expect(text(request())).toContain(checklist);
  f.script([{ kind: 'text', text: '第一轮' }, { kind: 'end' }]);
  await main.send({ messageId: 'u1', content: [{ type: 'text', text: '开始' }] });
  expect(await waitFor(() => watched.find((m) => m.t === 'error'))).toEqual({
    t: 'error', sessionId: SID, message: '压缩暂不可用',
  });
  expect(text(request())).toContain(checklist);

  f.script([{ kind: 'text', text: '第二轮' }, { kind: 'end' }]);
  await main.send({ messageId: 'u2', content: [{ type: 'text', text: '再来' }] });
  await waitFor(() => watched.filter((m) => m.t === 'error').length >= 2);
  expect(watched.filter((m) => m.t === 'error')[1]).toEqual({
    t: 'error', sessionId: SID, message: '压缩启动异常',
  });
  expect(text(request())).toContain(checklist);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('MainSession 在 compaction failed 时复位清单周期，failed 之后 request_compaction 返回清单', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-main-decisions-'));
  const store = new DecisionStore(dir);
  const host = createDecisionHost({ store });
  const f = createMockFixture();
  const SID = 'compaction-failed-1';
  store.append(SID, '- 结论', 1000);
  const resetCycle = vi.spyOn(host, 'resetCycle');
  const markCompacted = vi.spyOn(host, 'markCompacted');
  const engine = await f.registry.get(f.type);
  const originalOpen = engine.open.bind(engine);
  vi.spyOn(engine, 'open').mockImplementation(async (options) => {
    const real = await originalOpen(options);
    const realEvents = real.events.bind(real);
    vi.spyOn(real, 'events').mockImplementation(((after?: any, o?: any) => (async function* () {
      if (after === undefined) {
        const base = { v: 1, sessionId: SID, epoch: 'e', ts: Date.now() } as const;
        yield { ...base, seq: 1, kind: 'compaction',
          data: { phase: 'running', trigger: 'manual' } } as EngineEvent;
        yield { ...base, seq: 2, kind: 'compaction',
          data: { phase: 'failed', trigger: 'manual', error: fault('TIMEOUT', '超时').error } } as EngineEvent;
        await new Promise<void>((resolve) => {
          if (o?.signal?.aborted) return resolve();
          o?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      yield* realEvents(after, o);
    })()) as any);
    return real;
  });
  const text = (res: { content: { type: string; text?: string }[] }) => res.content[0]?.text ?? '';
  const request = () => host.request_compaction({
    name: 'request_compaction', args: {}, sessionId: SID,
  });
  expect(text(request())).toContain('完成后以一行状态结束本轮。');
  expect(text(request())).toBe('Compaction scheduled. End your turn now with a one-line status.');
  const sessions = new MainSessions(f.registry, () => ({ decisions: host }));
  cleanups.push(async () => {
    await sessions.dispose();
    await f.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await sessions.open({ type: f.type, cwd: f.cwd, sessionId: SID });
  await waitFor(() => resetCycle.mock.calls.length > 0);
  expect(resetCycle).toHaveBeenCalledWith(SID);
  expect(markCompacted).not.toHaveBeenCalled();
  expect(text(request())).toContain('完成后以一行状态结束本轮。');
});

it('MainSession 仅在压缩完成事件通知 markCompacted，运行与失败不触发', async () => {
  const f = createMockFixture();
  const markCompacted = vi.fn();
  const resetCycle = vi.fn();
  const decisions = {
    snapshot: () => ({ items: [], archived: 0 }),
    takeCompactRequest: () => null,
    markCompacted,
    resetCycle,
  };
  const engine = await f.registry.get(f.type);
  const originalOpen = engine.open.bind(engine);
  vi.spyOn(engine, 'open').mockImplementation(async (options) => {
    const real = await originalOpen(options);
    const realEvents = real.events.bind(real);
    vi.spyOn(real, 'events').mockImplementation(((after?: any, o?: any) => (async function* () {
      if (after === undefined) {
        const base = { v: 1, sessionId: 'compaction-1', epoch: 'e', ts: Date.now() } as const;
        yield { ...base, seq: 1, kind: 'compaction',
          data: { phase: 'running', trigger: 'manual' } } as EngineEvent;
        yield { ...base, seq: 2, kind: 'compaction',
          data: { phase: 'failed', trigger: 'manual', error: fault('TIMEOUT', '超时').error } } as EngineEvent;
        yield { ...base, seq: 3, kind: 'compaction',
          data: { phase: 'done', trigger: 'manual' } } as EngineEvent;
        await new Promise<void>((resolve) => {
          if (o?.signal?.aborted) return resolve();
          o?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      yield* realEvents(after, o);
    })()) as any);
    return real;
  });
  const sessions = new MainSessions(f.registry, () => ({ decisions }));
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'compaction-1' });
  await waitFor(() => markCompacted.mock.calls.length > 0);
  await tick(20);
  expect(markCompacted).toHaveBeenCalledTimes(1);
  expect(markCompacted).toHaveBeenCalledWith('compaction-1');
  expect(resetCycle).toHaveBeenCalledTimes(1);
  expect(resetCycle).toHaveBeenCalledWith('compaction-1');
});

it('MainSession 倒计时卡片、中断、配置更新与回退', async () => {
  const f = createMockFixture();
  const sessions = new MainSessions(f.registry, () => ({
    countdown: () => ({ intentSeconds: 10, planSeconds: 20 }),
  }));
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'main-2' });
  f.script([{ kind: 'plan', plan: '# p' }, { kind: 'end' }]);
  await main.send({ messageId: 'u1', content: [{ type: 'text', text: '计划' }] });
  await waitFor(() => main.cards.list().some((p) => p.kind === 'plan'));
  expect(main.cards.list()[0]).toMatchObject({ id: expect.any(String), seconds: 20 });
  expect(main.cards.list()[0]).toMatchObject({ deadline: expect.any(Number) });
  expect(await main.interrupt()).toBe(true);
  expect(main.cards.list()).toEqual([]);
  await tick(20);
  expect(main.cards.list()).toEqual([]);

  await main.configure({ model: 'large', effort: 'high' });
  expect(main.binding.info).toMatchObject({ model: 'large', effort: 'high' });

  vi.spyOn(main.session, 'invoke').mockResolvedValueOnce({
    prefill: [{ type: 'text', text: '旧消息' }],
  } as any);
  expect(await main.rewind('u0')).toBe('旧消息');
  expect(main.session.invoke).toHaveBeenCalledWith('rewind', 'apply', { messageId: 'u0' });

  // 排队撤回返回原文
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  await main.send({ messageId: 'u2', content: [{ type: 'text', text: '占用' }] });
  await waitFor(() => main.state.turn);
  f.script([{ kind: 'end' }]);
  await main.send({ messageId: 'u3', content: [{ type: 'text', text: '待撤回' }], mode: 'queue' });
  await waitFor(() => main.state.queue.length === 1);
  expect(await main.cancelQueued('missing')).toEqual({ ok: false, text: undefined });
  expect(await main.cancelQueued('u3')).toEqual({ ok: true, text: '待撤回' });
  f.release('g');
  await waitFor(() => main.state.turn === null);
});

it('MainSession 加载停止记录并执行 onReset', async () => {
  const f = createMockFixture();
  const onReset = vi.fn(async () => {});
  const makeStop = (state: StopInfo['state'], retryAt: number): StopInfo => ({
    kind: 'rate_limit', reason: '额度', retryAt, state,
    attempts: 1, at: Date.now() - 100, account: 'first', onReset: 'switch',
  });
  const stops = new Map<string, StopInfo>([
    ['reset-due', makeStop('waiting', Date.now() - 10)],
    ['reset-future', makeStop('waiting', Date.now() + 60_000)],
    ['reset-retry', makeStop('stopped', Date.now() - 10)],
  ]);
  const sessions = new MainSessions(f.registry, (info) => ({
    onReset,
    loadStop: () => stops.get(info.sessionId) ?? null,
  }));
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const due = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'reset-due' });
  expect(await due.retry(true)).toBe(true);
  expect(onReset).toHaveBeenCalledWith('switch', stops.get('reset-due'));
  expect(due.stop).toBeNull();
  const future = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'reset-future' });
  expect(await future.retry(true)).toBe(false);
  const stopped = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'reset-retry' });
  expect(await stopped.retry(true)).toBe(false);
  // 无 onReset 时恢复动作报错，停止记录变 stopped
  const sessions2 = new MainSessions(f.registry, (info) => ({
    loadStop: () => info.sessionId === 'no-reset' ? makeStop('waiting', Date.now() - 10) : null,
  }));
  const noReset = await sessions2.open({ type: f.type, cwd: f.cwd, sessionId: 'no-reset' });
  await expect(noReset.retry(true)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(noReset.stop?.state).toBe('stopped');
  await sessions2.dispose();
});

it('cancelRetry 对已 stopped 且无 retryAt 的记录不落盘不广播', async () => {
  const f = createMockFixture();
  const stop: StopInfo = {
    kind: 'rate_limit', reason: '额度', state: 'stopped', attempts: 1, at: 1, cwd: f.cwd,
  };
  const saved: (StopInfo | null)[] = [];
  const sessions = new MainSessions(f.registry, () => ({
    loadStop: () => stop,
    saveStop: (info) => saved.push(info),
  }));
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'cancel-stopped' });
  const watched: ServerMsg[] = [];
  main.watch((m) => watched.push(m));
  main.cancelRetry();
  main.cancelRetry();
  expect(main.stop).toBe(stop);
  expect(saved).toEqual([]);
  expect(watched.filter((m) => m.t === 'stop')).toEqual([]);
});

it('MainSessions open/resume/observe/deliver/release 生命周期', async () => {
  const f = createMockFixture();
  const sessions = new MainSessions(f.registry);
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'life-1' });
  expect(await sessions.observe('life-1')).toBe(main);
  expect(await sessions.resume('life-1')).toBe(main);
  f.script([{ kind: 'text', text: '发送' }, { kind: 'end' }]);
  const sent = await sessions.deliver('life-1', { messageId: 'm1', content: [{ type: 'text', text: 'x' }] });
  expect(sent.state).toBe('started');
  await waitFor(() => main.state.lastTurn?.text === '发送');

  f.script([{ kind: 'text', text: '新会话' }, { kind: 'end' }]);
  const created = await sessions.deliver('life-2', { messageId: 'm2', content: [{ type: 'text', text: 'y' }] },
    { type: f.type, cwd: f.cwd });
  expect(created.state).toBe('started');
  const main2 = await sessions.observe('life-2');
  expect(main2.id).toBe('life-2');

  // 已存在会话的绑定不一致时不发送
  await expect(sessions.deliver('life-1', { messageId: 'm3', content: [{ type: 'text', text: 'z' }] },
    { type: f.type, cwd: f.cwd, accountId: 'second' })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(sessions.resume('missing')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });

  // updated 更新绑定但不创建观察者
  const info = await main.binding.session.info();
  sessions.updated({ ...info, model: 'large' });
  expect(main.binding.info.model).toBe('large');
  const freshInfo = { ...info, sessionId: 'cold-only' };
  sessions.updated(freshInfo);
  await expect(sessions.resume('cold-only')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });

  // release 清理监听和 active，之后 observe 创建新观察者
  const frames: ServerMsg[] = [];
  main.watch((m) => frames.push(m));
  await sessions.release('life-1');
  const before = frames.length;
  f.script([{ kind: 'text', text: '释放后' }, { kind: 'end' }]);
  await main.binding.session.send({ messageId: 'm4', content: [{ type: 'text', text: 'after' }] });
  await tick(30);
  expect(frames.length).toBe(before);
  const reopened = await sessions.observe('life-1');
  expect(reopened).not.toBe(main);
  await sessions.release('life-1');
  await sessions.release('life-2');
  await sessions.dispose();
});

it('MainSessions.attach 已有 current 时复用当前句柄，不关闭新句柄', async () => {
  const f = createMockFixture();
  const sessions = new MainSessions(f.registry);
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'handle-1' });
  const real = main.session;
  const info = await real.info();
  const close = vi.fn(async () => {});
  const wrapper = new Proxy(real, {
    get(target, prop) {
      if (prop === 'close') return close;
      if (prop === 'info') return async () => ({ ...info, model: 'wrapped' });
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  vi.spyOn(f.registry, 'session').mockResolvedValueOnce(wrapper as any);
  const attached = await sessions.resume('handle-1');
  expect(attached).toBe(main);
  expect(attached.session).toBe(real);
  expect(attached.binding.info.model).toBe('wrapped');
  expect(close).not.toHaveBeenCalled();
});
