import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountRef, StopInfo } from '@cosyee/shared';
import { fault } from '../contract.js';
import { Store } from '../runtime/store.js';
import { ResetActions, suggestAccountFromQuota, type ResetActionsOptions, type ResetBinding, type ResetCandidate } from './resetActions.js';
import { RetryPoller } from './retryPoller.js';
import { StopStore } from './stops.js';

const from: AccountRef = { machine: 'local', type: 'unseen', accountId: 'first' };
const target = { account: 'second', model: 'two' };
const first = { model: 'one', effort: 'high' } as const;
const defaults = { model: 'default-model', effort: 'low' } as const;
const ok = { ok: true } as const;
const mapped = { ok: true, models: 'mapped' } as const;
const waiting = (patch: Partial<StopInfo> = {}): StopInfo => ({
  kind: 'rate_limit', state: 'waiting', reason: '额度已用尽', at: 30, retryAt: 100, resetsAt: 1,
  account: from.accountId, cwd: '/work', attempts: 2, suggest: { account: 'old', remainPct: 72 }, ...patch,
});
const compact = (patch: Partial<StopInfo> = {}) => waiting({ onReset: 'compact', onResetCompact: target, ...patch });
const cancelled: StopInfo = { kind: 'rate_limit', reason: '额度已用尽', attempts: 2, at: 30,
  state: 'stopped', account: 'first', cwd: '/work', resetsAt: 1, suggest: { account: 'old', remainPct: 72 } };
const failed = (reason: string): StopInfo => ({ kind: 'rate_limit', reason, attempts: 2, at: 100,
  state: 'stopped', account: 'first', cwd: '/work', resetsAt: 1 });

function candidate(id: string, ...used: (number | null)[]): ResetCandidate {
  const ref = { ...from, accountId: id };
  return { account: { ref, state: 'ready' }, isApi: false, quota: { account: { ...ref },
    windows: used.map((usedPercent, index) => ({ id: String(index), label: '窗口', usedPercent })) } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const close: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of close.splice(0)) dispose();
});

function setup(file = ':memory:') {
  const now = vi.fn(() => 100);
  const db = new Store(file);
  const stops = new StopStore(db, { now });
  const binding: ResetBinding = { instance: {}, account: { ...from }, cwd: '/work', config: { ...first }, turnId: 'previous' };
  const o = {
    stops, now,
    binding: vi.fn<ResetActionsOptions['binding']>(() => binding),
    paused: vi.fn(() => false),
    idle: vi.fn(() => true),
    isQuotaCompactActive: vi.fn(() => false),
    engineStatus: vi.fn<ResetActionsOptions['engineStatus']>(() => 'registered'),
    markUnread: vi.fn(),
    accounts: vi.fn<ResetActionsOptions['accounts']>(() => [candidate('second', 50, 20), candidate('third', 10, 70)]),
    validateCompact: vi.fn<ResetActionsOptions['validateCompact']>(() => ({ ok: true, models: [{ id: 'two' }] })),
    defaultConfig: vi.fn<ResetActionsOptions['defaultConfig']>(() => defaults),
    handoffPref: vi.fn<NonNullable<ResetActionsOptions['handoffPref']>>(() => null),
    validateChoice: vi.fn<ResetActionsOptions['validateChoice']>(() => ok),
    findCwd: vi.fn<NonNullable<ResetActionsOptions['findCwd']>>(async () => '/found'),
    handoffSession: vi.fn<ResetActionsOptions['handoffSession']>(() => ok),
    switchSessionAccount: vi.fn<ResetActionsOptions['switchSessionAccount']>(() => ok),
    compact: vi.fn<ResetActionsOptions['compact']>(() => ok),
    retryOriginal: vi.fn<ResetActionsOptions['retryOriginal']>(() => ok),
  };
  const actions = new ResetActions(o);
  const scheduler = { register: vi.fn(), unregister: vi.fn(() => true) };
  const onError = vi.fn();
  const poller = new RetryPoller({
    scheduler, now, onError, onReset: actions.onReset, executeRetry: actions.executeRetry,
    stops: {
      list: () => stops.list().map(({ sessionId, info }) => ({ sessionId, stop: info })),
      get: id => stops.get(id), set: (id, info) => stops.set(id, info),
    },
    shuttingDown: () => false, draining: () => false, holding: () => false,
    idle: () => ({ hasBackground: () => false, isCompacting: o.isQuotaCompactActive, hasRunningDelegateJobs: () => false }),
  });
  close.push(() => { actions.dispose(); poller.dispose(); db.close(); });
  return { actions, binding, db, o, onError, poller, scheduler, stops };
}

it('只有等待额度且未在压缩时可改动作，其他状态、无记录和非法动作都不落盘', async () => {
  const { actions, stops, o } = setup();
  const reject = { ok: false, code: 400, error: '只有等待额度重置的会话可以设置到点后的动作' };
  expect(await actions.setStopOnReset('s', 'switch')).toEqual(reject);
  for (const info of [waiting({ kind: 'transient' }), waiting({ state: 'stopped' }), waiting({ state: 'retrying' }),
    waiting({ state: 'compacting' }), waiting({ state: 'gave_up' })]) {
    stops.set('s', info);
    expect(await actions.setStopOnReset('s', 'handoff')).toEqual(reject);
    expect(stops.get('s')).toEqual(info);
  }
  stops.set('s', waiting());
  const changed = vi.fn();
  stops.onChange(changed);
  o.isQuotaCompactActive.mockReturnValueOnce(true);
  expect(await actions.setStopOnReset('s', 'compact', target)).toEqual(reject);
  expect(await actions.setStopOnReset('s', 'invalid' as 'retry')).toEqual({ ok: false, code: 400, error: 'action 不合法' });
  expect(changed).not.toHaveBeenCalled();
  expect(o.validateCompact).not.toHaveBeenCalled();
});

it.each(['retry', 'handoff', 'switch'] as const)('改为 %s 只清错误和过期目标，原排期不变', async action => {
  const { actions, stops } = setup();
  stops.set('s', compact({ error: '上次失败' }));
  expect(await actions.setStopOnReset('s', action)).toEqual(ok);
  expect(stops.get('s')).toStrictEqual(action === 'retry' ? waiting() : waiting({ onReset: action }));
});

it('保存压缩目标要求其它账号和有效模型表，校验拒绝、同步抛错和异步拒绝均不写库', async () => {
  const { actions, stops, o } = setup();
  const previous = waiting({ onReset: 'handoff', error: '上次失败' });
  stops.set('s', previous);
  const changed = vi.fn();
  stops.onChange(changed);
  const reject = async (error: string, value?: typeof target) => {
    expect(await actions.setStopOnReset('s', 'compact', value)).toEqual({ ok: false, code: 400, error });
  };
  await reject('请选择压缩账号和模型');
  await reject('请选择压缩账号和模型', { ...target, account: ' ' });
  await reject('请选择压缩账号和模型', { ...target, model: '' });
  await reject('请选择其它账号进行压缩', { ...target, account: 'first' });
  o.binding.mockReturnValueOnce(undefined);
  await reject('原账号不可用', target);
  expect(o.validateCompact).not.toHaveBeenCalled();
  o.validateCompact.mockReturnValueOnce({ ok: false, error: '压缩账号已停用或未登录' })
    .mockImplementationOnce(() => { throw new Error('账号不存在'); })
    .mockRejectedValueOnce('配置不支持')
    .mockResolvedValueOnce({ ok: true, models: null })
    .mockReturnValueOnce({ ok: true, models: [] })
    .mockReturnValueOnce({ ok: true, models: [{ id: 'other' }] });
  for (const error of ['压缩账号已停用或未登录', '账号不存在', '配置不支持', '压缩账号模型列表不可用',
    '压缩账号模型列表不可用', '该账号不支持模型 two']) await reject(error, target);
  expect(stops.get('s')).toStrictEqual(previous);
  expect(changed).not.toHaveBeenCalled();
});

it('选压缩只保存已校验的目标副本，兼容账号模型映射，无排期不补时间', async () => {
  const { actions, stops, o, poller } = setup();
  stops.set('s', waiting({ retryAt: undefined, error: '旧失败', onReset: 'switch' }));
  const request = { ...target };
  const work = actions.setStopOnReset('s', 'compact', request);
  request.model = 'wrong';
  expect(await work).toEqual(ok);
  expect(o.validateCompact).toHaveBeenCalledWith('s', target);
  expect(stops.get('s')).toEqual(compact({ retryAt: undefined }));
  o.validateCompact.mockReturnValueOnce(mapped);
  expect(await actions.setStopOnReset('s', 'compact', request)).toEqual(ok);
  expect(stops.get('s')?.onResetCompact).toEqual(request);
  await poller.tick();
  expect(o.compact).not.toHaveBeenCalled();
});

it('取消清动作、目标、错误和排期，保留原时间、次数、建议和上下文，重复取消不广播', () => {
  const { actions, o, stops } = setup();
  const changed = vi.fn();
  actions.retryCancel('s');
  stops.set('s', compact({ error: '出错' }));
  stops.onChange(changed);
  o.isQuotaCompactActive.mockReturnValueOnce(true);
  actions.retryCancel('s');
  expect(changed).not.toHaveBeenCalled();
  actions.retryCancel('s');
  actions.retryCancel('s');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(stops.get('s')).toStrictEqual(cancelled);
  stops.set('s', waiting({ state: 'stopped', kind: 'transient', onReset: 'switch' }));
  actions.retryCancel('s');
  expect(stops.get('s')).toStrictEqual({ ...cancelled, kind: 'transient' });
});

it('缓存建议排除本人、不可用、缺失、API、非本机同引擎、错绑和额度不明的投影', () => {
  const a = candidate('a', 0);
  const b = candidate('b', 0);
  b.account.ref.type = 'other';
  b.quota!.account.type = 'other';
  const c = candidate('c', 0);
  c.account.ref.machine = 'peer';
  c.quota!.account.machine = 'peer';
  const d = candidate('d', 0);
  d.quota!.account.accountId = 'different';
  const e = candidate('e', 0);
  e.quota!.account.machine = 'peer';
  const f = candidate('f', 0);
  f.quota!.account.type = 'other';
  expect(suggestAccountFromQuota(from, [candidate('first', 0), { ...a, missing: true }, { ...a, isApi: true },
    ...(['disabled', 'auth-required', 'unknown'] as const).map(state => ({ ...a, account: { ...a.account, state } })),
    b, c, d, e, f, { ...a, quota: null }, candidate('empty'), candidate('unknown', 0, null),
    candidate('nan', NaN), candidate('used', 99.6), candidate('over', 101)])).toBeUndefined();
});

it('按最紧窗口取整和钳制，同分取首个，建议目录抛错不影响停止记录', () => {
  const { actions, o } = setup();
  expect(suggestAccountFromQuota(from, [candidate('tight', 0, 90), candidate('best', 21.5, 3), candidate('tie', 21.2)]))
    .toEqual({ account: 'best', remainPct: 79 });
  expect(suggestAccountFromQuota(from, [candidate('a', -3)])).toEqual({ account: 'a', remainPct: 100 });
  expect(actions.suggestAccount(from)).toEqual({ account: 'second', remainPct: 50 });
  o.accounts.mockImplementation(() => { throw new Error('目录繁忙'); });
  expect(actions.suggestAccount(from)).toBeUndefined();
});

it('文件 SQLite 和真实轮询分派四个分支，压缩跨轮占用，其余会话继续，结果可重读', async () => {
  const dir = process.env.COSYEE_HOME!;
  expect(basename(dir)).toMatch(/^cosyee-/);
  const file = join(dir, randomUUID() + '.sqlite');
  const { actions, o, poller, onError, scheduler, stops } = setup(file);
  const release = deferred<void>();
  const retrying = waiting({ state: 'retrying', attempts: 3, at: 100 });
  stops.set('compress', compact());
  stops.set('give', waiting({ onReset: 'handoff' }));
  stops.set('move', waiting({ onReset: 'switch' }));
  stops.set('plain', waiting());
  const events: string[] = [];
  let inFlight!: Promise<unknown>;
  const dispatch = actions.onReset.compact;
  actions.onReset.compact = (id, info) => inFlight = dispatch(id, info);
  o.compact.mockImplementation(async (id, request, current) => {
    events.push(id);
    expect(request).toEqual({ due: compact() });
    expect(current()).toBe(true);
    await release.promise;
    if (current()) stops.set(id, retrying);
    return ok;
  });
  o.handoffSession.mockImplementation((id, _request, _options, guard) => {
    events.push(id);
    expect(guard.current()).toBe(true);
    expect(stops.get(id)).toStrictEqual(cancelled);
    return ok;
  });
  o.switchSessionAccount.mockImplementation((id, _account, _options, guard) => {
    events.push(id);
    if (guard.current()) stops.set(id, retrying);
    return ok;
  });
  o.retryOriginal.mockImplementation((id, _info, _cwd, current) => {
    events.push(id);
    if (current()) stops.set(id, retrying);
    return ok;
  });
  await poller.tick();
  await poller.tick();
  expect(events).toEqual(['compress', 'give', 'move', 'plain']);
  expect(scheduler.register).toHaveBeenCalledTimes(1);
  expect(o.compact).toHaveBeenCalledTimes(1);
  expect(await actions.retryCompact('compress', target)).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
  release.resolve();
  await inFlight;
  await poller.tick();
  expect(o.retryOriginal).toHaveBeenCalledTimes(1);
  expect(o.retryOriginal).toHaveBeenCalledWith('plain', waiting(), '/work', expect.any(Function), undefined);
  expect(onError).not.toHaveBeenCalled();
  const reopened = new Store(file);
  try {
    for (const id of ['compress', 'move', 'plain']) expect(reopened.readStop(id)).toEqual(retrying);
    expect(reopened.readStop('give')).toBeUndefined();
  } finally { reopened.close(); }
});

it.each(['retry', 'handoff', 'switch'] as const)('注册目录确认未知后 %s 写中断并仅标未读一次', async action => {
  const { o, poller, stops } = setup();
  stops.set('s', waiting({ onReset: action }));
  o.engineStatus.mockReturnValue('unknown');
  const events: string[] = [];
  stops.onChange(() => events.push('stop'));
  o.markUnread.mockImplementation(() => events.push('unread'));
  await poller.tick();
  await poller.tick();
  expect(events).toEqual(['stop', 'unread']);
  expect(o.engineStatus).toHaveBeenCalledWith('unseen');
  expect(o.markUnread).toHaveBeenCalledWith('s');
  expect(stops.get('s')).toStrictEqual({ kind: 'interrupted', reason: '会话引擎不可用：unseen',
    state: 'stopped', attempts: 0, at: 100 });
  expect(o.retryOriginal).not.toHaveBeenCalled();
  expect(o.accounts).not.toHaveBeenCalled();
  expect(o.handoffSession).not.toHaveBeenCalled();
});

it('未知引擎仍先走压缩，缺目标原地写错误，到点不再触发，重选动作才恢复', async () => {
  const { actions, o, poller, stops } = setup();
  o.engineStatus.mockReturnValue('unknown');
  stops.set('s', compact({ onResetCompact: undefined }));
  await poller.tick();
  expect(stops.get('s')).toEqual(compact({ onResetCompact: undefined, at: 100, error: '缺少压缩账号或模型' }));
  expect(o.compact).not.toHaveBeenCalled();
  expect(await actions.setStopOnReset('s', 'compact', target)).toEqual(ok);
  o.compact.mockImplementation(() => { throw new Error('无法启动压缩'); });
  await poller.tick();
  await poller.tick();
  expect(o.engineStatus).not.toHaveBeenCalled();
  expect(o.markUnread).not.toHaveBeenCalled();
  expect(o.compact).toHaveBeenCalledTimes(1);
  expect(stops.get('s')).toStrictEqual(compact({ at: 100, error: '无法启动压缩' }));
});

it('注册源不明确、目录暂缺、登录与探测失败保留排期，恢复后仍能分派自定义引擎', async () => {
  const { o, poller, onError, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  stops.set('s', info);
  o.engineStatus.mockReturnValueOnce('unavailable').mockImplementationOnce(() => { throw new Error('注册源暂不可读'); });
  await poller.tick();
  await poller.tick();
  expect(o.accounts).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('s', expect.objectContaining({ message: '注册源暂不可读' }));
  o.accounts.mockReturnValueOnce(null);
  await poller.tick();
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  for (const code of ['AUTH_REQUIRED', 'ENGINE_UNAVAILABLE', 'ACCOUNT_UNAVAILABLE'] as const) {
    o.switchSessionAccount.mockRejectedValueOnce(fault(code, '稍后再试'));
    await poller.tick();
    expect(stops.get('s')).toStrictEqual(info);
  }
  expect(o.markUnread).not.toHaveBeenCalled();
  await poller.tick();
  expect(o.switchSessionAccount).toHaveBeenCalledTimes(4);
  expect(stops.get('s')).toStrictEqual(failed('切换账号失败：会话当前无法立即执行'));
});

it('普通重试原样转交受保护发送，拒绝时保留 d1 写入的 stopped', async () => {
  const { actions, o, stops, onError, poller } = setup();
  const info = waiting({ kind: 'transient', onReset: 'switch' });
  stops.set('s', info);
  await actions.executeRetry('s', info, '/other');
  expect(o.retryOriginal).not.toHaveBeenCalled();
  const stopped = { ...info, state: 'stopped', reason: '恢复执行失败' } as const;
  o.retryOriginal.mockImplementation(async (id, _expected, _cwd, current) => {
    if (current()) stops.set(id, stopped);
    throw new Error('驱动拒绝');
  });
  await poller.tick();
  expect(o.retryOriginal).toHaveBeenCalledWith('s', info, '/work', expect.any(Function), undefined);
  expect(stops.get('s')).toStrictEqual(stopped);
  expect(onError).toHaveBeenCalledWith('s', expect.objectContaining({ message: '驱动拒绝' }));
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
});

it('立即压缩拒绝无记录、非额度、非等待和非空闲，缺目标保留排期并报原文', async () => {
  const { actions, o, stops } = setup();
  expect(await actions.retryCompact('s', target)).toEqual({ ok: false, error: '该会话没有停止记录' });
  for (const info of [waiting({ kind: 'fatal' }), waiting({ state: 'stopped' })]) {
    stops.set('s', info);
    expect(await actions.retryCompact('s', target)).toEqual({ ok: false, error: '只有等待额度重置的会话可以压缩后继续执行' });
  }
  stops.set('s', waiting());
  o.idle.mockReturnValueOnce(false);
  expect(await actions.retryCompact('s', target)).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
  expect(stops.get('s')).toStrictEqual(waiting());
  expect(await actions.retryCompact('s', { ...target, model: '' })).toEqual({ ok: false, error: '请选择压缩账号和模型' });
  expect(stops.get('s')).toStrictEqual(waiting({ error: '请选择压缩账号和模型', at: 100 }));
  expect(o.compact).not.toHaveBeenCalled();
});

it('提前立即压缩异步失败保留未来排期，到点仍用已保存目标，忙和记录变更不污染错误', async () => {
  const { actions, o, stops, poller } = setup();
  const info = compact({ retryAt: 200 });
  stops.set('s', info);
  for (const error of ['会话正在执行中，无法压缩', '停止记录已变更']) {
    o.compact.mockReturnValueOnce({ ok: false, error });
    expect(await actions.retryCompact('s', target)).toEqual({ ok: false, error });
    expect(stops.get('s')).toStrictEqual(info);
  }
  const other = { ...target, model: 'different' };
  o.compact.mockRejectedValueOnce('压缩中断');
  expect(await actions.retryCompact('s', other)).toEqual({ ok: false, error: '压缩中断' });
  expect(o.compact).toHaveBeenLastCalledWith('s', { target: other }, expect.any(Function));
  expect(stops.get('s')).toStrictEqual({ ...info, at: 100, error: '压缩中断' });
  o.now.mockReturnValue(200);
  o.compact.mockReturnValueOnce({ ok: false, error: '切回原账号失败：不可用' });
  await poller.tick();
  await poller.tick();
  expect(o.compact).toHaveBeenLastCalledWith('s', { due: { ...info, at: 100, error: '压缩中断' } }, expect.any(Function));
  expect(o.compact).toHaveBeenCalledTimes(4);
  expect(stops.get('s')).toStrictEqual({ ...info, at: 200, error: '切回原账号失败：不可用' });
});

it('交接按来源查记忆，整理同引擎、目标可跨引擎，先撤排期再交接，成功清除且不记设置', async () => {
  const { o, stops, poller, onError } = setup();
  const request = {
    organize: { ...target, engine: 'unseen', effort: 'high' as const },
    target: { account: 'next', engine: 'cross', model: 'three' },
  };
  o.handoffPref.mockReturnValue(request);
  stops.set('s', waiting({ onReset: 'handoff' }));
  const events: (StopInfo | string | null)[] = [];
  stops.onChange((_id, info) => events.push(info));
  o.handoffSession.mockImplementation((_id, _req, _opts, guard) => {
    if (guard.current()) events.push('send');
    return ok;
  });
  await poller.tick();
  expect(o.handoffPref).toHaveBeenCalledWith(from);
  expect(o.validateChoice).toHaveBeenCalledWith('s', 'unseen', request.organize);
  expect(o.validateChoice).toHaveBeenCalledWith('s', 'cross', request.target);
  expect(o.handoffSession).toHaveBeenCalledWith('s', request, { record: false, cwd: '/work' }, expect.any(Object));
  expect(o.handoffSession.mock.calls[0][1].target).not.toBe(request.target);
  expect(events).toStrictEqual([cancelled, 'send', null]);
  expect(o.retryOriginal).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it('交接只回退失效组，整理不能跨引擎，目标缺省引擎沿用原引擎，目录可异步找回', async () => {
  const { binding, o, stops, poller } = setup();
  binding.cwd = undefined;
  const organize = { ...target, engine: 'cross' };
  const next = { ...target, model: 'next' };
  o.handoffPref.mockReturnValueOnce({ organize, target: next }).mockReturnValueOnce({ organize: target, target: next });
  stops.set('s', waiting({ onReset: 'handoff', cwd: undefined, account: undefined }));
  await poller.tick();
  expect(o.findCwd).toHaveBeenCalledWith('s');
  expect(o.validateChoice).not.toHaveBeenCalledWith('s', 'cross', organize);
  expect(o.validateChoice).toHaveBeenCalledWith('s', 'unseen', next);
  expect(o.handoffSession).toHaveBeenCalledWith('s', { organize: { account: 'first', ...first }, target: next },
    { record: false, cwd: '/found' }, expect.any(Object));
  o.validateChoice.mockImplementation((_id, _engine, choice) => choice.model === 'next' ? { ok: false, error: '模型不可用' } : ok);
  stops.set('s', waiting({ onReset: 'handoff' }));
  await poller.tick();
  expect(o.findCwd).toHaveBeenCalledTimes(1);
  expect(o.handoffSession).toHaveBeenLastCalledWith('s', { organize: target, target: { account: 'first', ...defaults } },
    { record: false, cwd: '/work' }, expect.any(Object));
});

it('交接记忆账号失效则整理用当前配置，默认目标也要通过校验，拒绝时不提前取消', async () => {
  const { o, stops, poller } = setup();
  stops.set('s', waiting({ onReset: 'handoff' }));
  o.handoffPref.mockReturnValue({ organize: target, target });
  o.validateChoice.mockImplementation((_id, _type, choice) => choice.model === first.model ? ok : { ok: false, error: '账号不存在' });
  const changes = vi.fn();
  stops.onChange(changes);
  await poller.tick();
  expect(o.validateChoice).toHaveBeenCalledWith('s', 'unseen', { account: 'first', ...first });
  expect(o.validateChoice).toHaveBeenCalledWith('s', 'unseen', { account: 'first', ...defaults });
  expect(o.handoffSession).not.toHaveBeenCalled();
  expect(changes).toHaveBeenCalledTimes(1);
  expect(stops.get('s')).toStrictEqual(failed('交接失败：账号不存在'));
});

it('交接缺目录转 stopped，目录异常给原文，登录不可用恢复原排期', async () => {
  const { binding, o, stops, poller } = setup();
  const info = waiting({ onReset: 'handoff', cwd: undefined });
  binding.cwd = undefined;
  o.findCwd.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('目录错误'));
  for (const message of ['会话不存在', '目录错误']) {
    stops.set('s', info);
    await poller.tick();
    expect(stops.get('s')).toEqual({ ...failed('交接失败：' + message), cwd: undefined });
  }
  expect(o.handoffSession).not.toHaveBeenCalled();
  stops.set('s', info);
  o.handoffSession.mockRejectedValueOnce(fault('AUTH_REQUIRED', '登录过期'));
  await poller.tick();
  expect(stops.get('s')).toEqual(info);
  await poller.tick();
  expect(stops.get('s')).toBeNull();
});

it.each(['handoff', 'switch'] as const)('%s 返回失败、同步异常和异步拒绝都精确保留旧字段并防再触发', async action => {
  const { o, onError, stops, poller } = setup();
  const run = action === 'handoff' ? o.handoffSession : o.switchSessionAccount;
  const prefix = action === 'handoff' ? '交接失败：' : '切换账号失败：';
  run.mockReturnValueOnce({ ok: false, error: '拒绝' });
  run.mockImplementationOnce(() => { throw new Error('同步错误'); });
  run.mockRejectedValueOnce('异步错误');
  for (const reason of ['拒绝', '同步错误', '异步错误']) {
    stops.set('s', waiting({ onReset: action, error: '上次未到期' }));
    await poller.tick();
    await poller.tick();
    expect(stops.get('s')).toStrictEqual(failed(prefix + reason));
  }
  expect(run).toHaveBeenCalledTimes(3);
  expect(o.markUnread).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it('换号到点重新选取目录和默认配置，成功但原排期未执行、无候选和配置错误都停止', async () => {
  const { o, stops, poller } = setup();
  const info = waiting({ onReset: 'switch' });
  stops.set('s', info);
  o.accounts.mockReturnValueOnce([]);
  await poller.tick();
  expect(o.defaultConfig).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(failed('切换账号失败：没有其它可用账号'));
  stops.set('s', info);
  o.defaultConfig.mockImplementationOnce(() => { throw new Error('配置错误'); });
  await poller.tick();
  expect(stops.get('s')).toStrictEqual(failed('切换账号失败：配置错误'));
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  stops.set('s', info);
  await poller.tick();
  expect(o.accounts).toHaveBeenCalledWith(from);
  expect(o.defaultConfig).toHaveBeenCalledWith('s', 'second');
  expect(o.switchSessionAccount).toHaveBeenCalledWith('s', 'second', { ...defaults, run: true }, expect.any(Object));
  expect(o.handoffPref).not.toHaveBeenCalled();
  expect(o.retryOriginal).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(failed('切换账号失败：会话当前无法立即执行'));
});

it('直接调用到点入口也拒绝未排期、未来、已失败、类型不符、过期快照、关闭或忙态', async () => {
  const { actions, binding, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  for (const patch of [{ retryAt: undefined }, { retryAt: 101 }, { error: '失败', at: 100 },
    { kind: 'transient' }, { state: 'retrying' }, { onReset: 'handoff' }] as const) {
    stops.set('s', { ...info, ...patch });
    await actions.onReset.switch('s', stops.get('s')!);
  }
  stops.set('s', info);
  await actions.onReset.switch('s', { ...info, suggest: { account: 'old', remainPct: 71 } });
  await actions.executeRetry('s', info, '/work');
  o.idle.mockReturnValueOnce(false);
  await actions.onReset.switch('s', info);
  o.isQuotaCompactActive.mockReturnValueOnce(true);
  await actions.onReset.switch('s', info);
  o.paused.mockReturnValueOnce(true);
  await actions.onReset.switch('s', info);
  o.binding.mockReturnValueOnce(undefined);
  await actions.onReset.switch('s', info);
  binding.account.accountId = 'another';
  await actions.onReset.switch('s', info);
  expect(await actions.setStopOnReset('s', 'compact', target)).toEqual({ ok: false, code: 400, error: '停止记录已变更' });
  expect(o.engineStatus).not.toHaveBeenCalled();
  expect(o.retryOriginal).not.toHaveBeenCalled();
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(info);
});

it('模型校验先占用，不能被轮询抢跑，后选压缩优先，旧校验完成不能释放后选占用', async () => {
  const { actions, o, stops, poller } = setup();
  const a = deferred<typeof mapped>();
  const b = deferred<typeof mapped>();
  stops.set('s', waiting({ onReset: 'switch' }));
  o.validateCompact.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const old = actions.setStopOnReset('s', 'compact', target);
  await poller.tick();
  const latest = actions.setStopOnReset('s', 'compact', { ...target, model: 'next' });
  a.resolve(mapped);
  expect(await old).toEqual({ ok: false, code: 400, error: '停止记录已变更' });
  await poller.tick();
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  b.resolve(mapped);
  expect(await latest).toEqual(ok);
  expect(stops.get('s')).toStrictEqual(compact({ onResetCompact: { ...target, model: 'next' } }));
  await poller.tick();
  expect(o.compact).toHaveBeenCalledTimes(1);
});

it('异步模型校验期间切选、取消或压缩激活，晚到校验不回填', async () => {
  const { actions, o, stops } = setup();
  for (const event of ['reselect', 'cancel', 'active']) {
    stops.set('s', waiting());
    const gate = deferred<typeof mapped>();
    o.validateCompact.mockReturnValueOnce(gate.promise);
    const work = actions.setStopOnReset('s', 'compact', target);
    if (event === 'cancel') actions.retryCancel('s');
    if (event === 'reselect') await actions.setStopOnReset('s', 'handoff');
    if (event === 'active') o.isQuotaCompactActive.mockReturnValue(true);
    const before = stops.get('s');
    gate.resolve(mapped);
    expect(await work).toEqual({ ok: false, code: 400, error: '停止记录已变更' });
    expect(stops.get('s')).toStrictEqual(before);
  }
});

it('查目录前占用，重复进入和取消后晚到错误不能交接或改写，解除后能处理下一次', async () => {
  const { actions, binding, o, stops } = setup();
  const gate = deferred<string>();
  binding.cwd = undefined;
  stops.set('s', waiting({ cwd: undefined, onReset: 'handoff' }));
  const info = stops.get('s')!;
  o.findCwd.mockReturnValue(gate.promise);
  const pending = actions.onReset.handoff('s', info);
  const duplicate = actions.onReset.handoff('s', info);
  expect(o.findCwd).toHaveBeenCalledTimes(1);
  actions.retryCancel('s');
  gate.reject('晚到目录错误');
  await Promise.all([pending, duplicate]);
  expect(o.handoffSession).not.toHaveBeenCalled();
  expect(stops.get('s')).toEqual({ ...cancelled, cwd: undefined });
  const next = waiting({ onReset: 'handoff' });
  stops.set('s', next);
  await actions.onReset.handoff('s', next);
  expect(o.handoffSession).toHaveBeenCalledTimes(1);
});

it('交接预撤排期后用户再次取消，异步发送守卫失效且不再广播', async () => {
  const { actions, o, stops } = setup();
  const gate = deferred<void>();
  const info = waiting({ onReset: 'handoff' });
  stops.set('s', info);
  const changes = vi.fn();
  const send = vi.fn();
  stops.onChange(changes);
  o.handoffSession.mockImplementation(async (_id, _req, _opts, guard) => {
    await gate.promise;
    if (guard.current()) send();
    return ok;
  });
  const work = actions.onReset.handoff('s', info);
  expect(o.handoffSession).toHaveBeenCalledTimes(1);
  actions.retryCancel('s');
  gate.resolve();
  await work;
  expect(send).not.toHaveBeenCalled();
  expect(changes).toHaveBeenCalledTimes(1);
  expect(stops.get('s')).toStrictEqual(cancelled);
});

it('交接撤排期通知中同步写入新记录时不能再发送，发送中生成的新额度也不能清掉', async () => {
  const { actions, o, stops } = setup();
  const info = waiting({ onReset: 'handoff' });
  const next = waiting({ reason: '又到限额' });
  stops.set('s', info);
  const off = stops.onChange((id, record) => { if (record?.state === 'stopped') stops.set(id, next); });
  await actions.onReset.handoff('s', info);
  expect(o.handoffSession).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(next);
  off();
  stops.set('s', info);
  o.handoffSession.mockImplementationOnce(id => { stops.set(id, next); return ok; });
  await actions.onReset.handoff('s', info);
  expect(o.handoffSession).toHaveBeenCalledTimes(1);
  expect(stops.get('s')).toStrictEqual(next);
});

it('换号只允许同步确认本次目标，确认后的发送仍须复核，离开回调后守卫失效', async () => {
  const { actions, binding, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  stops.set('s', info);
  const checks: boolean[] = [];
  o.switchSessionAccount.mockImplementation((id, account, _opts, guard) => {
    checks.push(guard.current());
    binding.account.accountId = 'unexpected';
    checks.push(guard.rebound());
    binding.account.accountId = account;
    checks.push(guard.current(), guard.rebound(), guard.current());
    if (guard.current()) stops.set(id, waiting({ state: 'retrying', account }));
    return ok;
  });
  await actions.onReset.switch('s', info);
  expect(checks).toEqual([true, false, false, true, true]);
  expect(stops.get('s')).toStrictEqual(waiting({ state: 'retrying', account: 'second' }));
  expect(o.switchSessionAccount.mock.calls[0][3].current()).toBe(false);
});

it.each(['cancel', 'reschedule', 'rewrite', 'detail', 'account', 'type', 'machine', 'turn', 'cwd',
  'recreate', 'removed', 'busy', 'active', 'paused', 'dispose'])('换号准备中发生 %s，阻止投递和失败回写', async event => {
  const { actions, binding, db, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  stops.set('s', info);
  const send = vi.fn();
  const gate = deferred<void>();
  o.switchSessionAccount.mockImplementation(async (_id, _account, _opts, guard) => {
    await gate.promise;
    if (guard.current()) send();
    throw new Error('迟到失败');
  });
  const pending = actions.onReset.switch('s', info);
  expect(o.switchSessionAccount).toHaveBeenCalledTimes(1);
  switch (event) {
    case 'cancel': actions.retryCancel('s'); break;
    case 'reschedule': stops.set('s', { ...info, retryAt: 101 }); break;
    case 'rewrite': stops.set('s', info); break;
    case 'detail': db.writeStop('s', { ...info, suggest: { account: 'old', remainPct: 64 } }, 100); break;
    case 'account': binding.account.accountId = 'changed'; break;
    case 'type': binding.account.type = 'other'; break;
    case 'machine': binding.account.machine = 'peer'; break;
    case 'turn': binding.turnId = 'new'; break;
    case 'cwd': binding.cwd = '/other'; break;
    case 'recreate': db.remove('s'); db.writeStop('s', info, 100); binding.instance = {}; break;
    case 'removed': db.remove('s'); o.binding.mockReturnValue(undefined); break;
    case 'busy': o.idle.mockReturnValue(false); break;
    case 'active': o.isQuotaCompactActive.mockReturnValue(true); break;
    case 'paused': o.paused.mockReturnValue(true); break;
    case 'dispose': actions.dispose(); break;
  }
  const before = stops.get('s');
  const changed = vi.fn();
  stops.onChange(changed);
  gate.resolve();
  await pending;
  expect(send).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(before);
});

it('复核晚到目录成功和同步校验期间的重写，均不撤掉新排期', async () => {
  const { actions, binding, o, stops } = setup();
  binding.cwd = undefined;
  stops.set('s', waiting({ onReset: 'handoff', cwd: undefined }));
  const info = stops.get('s')!;
  const gate = deferred<string>();
  o.findCwd.mockReturnValueOnce(gate.promise);
  const work = actions.onReset.handoff('s', info);
  const next = { ...info, retryAt: 500 };
  stops.set('s', next);
  gate.resolve('/found');
  await work;
  expect(o.validateChoice).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(next);
  stops.set('s', info);
  o.validateChoice.mockImplementationOnce(() => { stops.set('s', next); return ok; });
  await actions.onReset.handoff('s', info);
  // 同值写回后旧快照已过期，只有当前快照能进入校验。
  expect(o.validateChoice).not.toHaveBeenCalled();
  expect(o.handoffSession).not.toHaveBeenCalled();
  const current = stops.get('s')!;
  expect(current).toStrictEqual({ ...next, retryAt: 100 });
  const rewrite = vi.spyOn(stops, 'set');
  await actions.onReset.handoff('s', current);
  expect(o.validateChoice.mock.results[0]?.value).toBe(ok);
  expect(rewrite).toHaveBeenCalledTimes(1);
  expect(rewrite.mock.calls[0]).toStrictEqual(['s', next]);
  expect(o.handoffSession).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(next);
});

it('异步压缩结束只认原快照，切回失败不能盖过压缩方已有错误或新一轮限额', async () => {
  const { actions, o, stops } = setup();
  for (const next of [compact({ error: '切回原账号失败：迁移失败', at: 100 }), waiting({ reason: '新限额' })]) {
    stops.set('s', compact());
    const gate = deferred<typeof ok>();
    o.compact.mockReturnValueOnce(gate.promise);
    const work = actions.retryCompact('s', target);
    const current = o.compact.mock.lastCall![2];
    expect(current()).toBe(true);
    stops.set('s', next);
    expect(current()).toBe(false);
    gate.reject(new Error('压缩超时'));
    expect(await work).toEqual({ ok: false, error: '压缩超时' });
    expect(stops.get('s')).toStrictEqual(next);
  }
  expect(o.retryOriginal).not.toHaveBeenCalled();
});

it('压缩中的取消交给活动源拦截，普通错误与空异常均留在卡片且不重复续跑', async () => {
  const { actions, o, stops } = setup();
  stops.set('s', compact());
  const gate = deferred<typeof ok>();
  o.compact.mockReturnValueOnce(gate.promise);
  const pending = actions.retryCompact('s', target);
  o.isQuotaCompactActive.mockReturnValue(true);
  actions.retryCancel('s');
  expect(stops.get('s')).toStrictEqual(compact());
  o.isQuotaCompactActive.mockReturnValue(false);
  gate.reject(new Error(''));
  expect(await pending).toEqual({ ok: false, error: '压缩失败' });
  expect(stops.get('s')).toStrictEqual(compact({ at: 100, error: '压缩失败' }));
  expect(o.retryOriginal).not.toHaveBeenCalled();
});

it('原账号发送只在守卫有效时执行，旧回调晚退或复用均不可发送', async () => {
  const { actions, binding, o, stops } = setup();
  const info = waiting();
  stops.set('s', info);
  const gate = deferred<void>();
  const send = vi.fn();
  o.retryOriginal.mockImplementationOnce(async (_id, expected, _cwd, current) => {
    expected.suggest!.account = 'mutated';
    await gate.promise;
    if (current()) send();
    return ok;
  });
  const work = actions.executeRetry('s', info, '/work');
  const current = o.retryOriginal.mock.calls[0][3];
  expect(current()).toBe(true);
  binding.account.accountId = 'other';
  gate.resolve();
  await work;
  binding.account.accountId = 'first';
  expect(current()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(waiting());
});

it('未知引擎写入前后都复核实例与记录，不能把替换会话标未读', async () => {
  const { actions, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  const next = waiting({ reason: '新排期' });
  stops.set('s', info);
  o.engineStatus.mockImplementationOnce(() => { stops.set('s', next); return 'unknown'; });
  await actions.onReset.switch('s', info);
  expect(stops.get('s')).toStrictEqual(next);
  stops.set('s', info);
  stops.onChange((id, record) => { if (record?.kind === 'interrupted') stops.set(id, next); });
  o.engineStatus.mockReturnValue('unknown');
  await actions.onReset.switch('s', info);
  expect(stops.get('s')).toStrictEqual(next);
  expect(o.markUnread).not.toHaveBeenCalled();
});

it('落盘错误交给轮询上报，不能二次改写业务失败，释放后下次可重入', async () => {
  const { db, o, onError, poller, stops } = setup();
  const info = waiting({ onReset: 'handoff' });
  stops.set('s', info);
  o.validateChoice.mockReturnValueOnce({ ok: false, error: '账号不存在' });
  const disk = new Error('disk full');
  const write = vi.spyOn(db, 'writeStop').mockImplementationOnce(() => { throw disk; });
  await poller.tick();
  expect(write).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith('s', disk);
  expect(stops.get('s')).toStrictEqual(info);
  expect(o.handoffSession).not.toHaveBeenCalled();
  await poller.tick();
  expect(o.handoffSession).toHaveBeenCalledTimes(1);
  expect(stops.get('s')).toBeNull();
});

it('关闭立即解除在途校验与投递的订阅，旧入口不再读库', async () => {
  const { actions, db, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  stops.set('s', info);
  stops.set('v', waiting());
  const unsubscribe = vi.fn();
  const subscribe = stops.onChange.bind(stops);
  vi.spyOn(stops, 'onChange').mockImplementation((fn, id) => {
    const off = subscribe(fn, id);
    return () => { unsubscribe(); off(); };
  });
  const send = deferred<typeof ok>();
  const check = deferred<typeof mapped>();
  o.switchSessionAccount.mockReturnValueOnce(send.promise);
  o.validateCompact.mockReturnValueOnce(check.promise);
  const pending = actions.onReset.switch('s', info);
  const validating = actions.setStopOnReset('v', 'compact', target);
  actions.dispose();
  actions.dispose();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  const read = vi.spyOn(db, 'readStop');
  check.resolve(mapped);
  send.resolve(ok);
  await pending;
  expect((await validating).ok).toBe(false);
  await actions.onReset.switch('s', info);
  actions.retryCancel('s');
  expect((await actions.retryCompact('s', target)).ok).toBe(false);
  expect((await actions.setStopOnReset('s', 'retry')).ok).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
});

it.each(['all', 'session'])('取消的同步通知 %s 中开启新排期和新校验，旧取消不能释放新操作', async scope => {
  const { actions, o, stops } = setup();
  stops.set('s', waiting());
  const gate = deferred<typeof mapped>();
  o.validateCompact.mockReturnValue(gate.promise);
  let work!: ReturnType<ResetActions['setStopOnReset']>;
  const off = stops.onChange((id, info) => {
    if (info?.state !== 'stopped') return;
    stops.set(id, waiting({ retryAt: 500 }));
    work = actions.setStopOnReset(id, 'compact', target);
  }, scope === 'session' ? 's' : undefined);
  actions.retryCancel('s');
  off();
  gate.resolve(mapped);
  expect(await work).toEqual(ok);
  expect(stops.get('s')).toStrictEqual(compact({ retryAt: 500 }));
});

it('交接目标两次都按目标引擎校验，整理缺配置沿用旧兜底，临时不可用不消耗排期', async () => {
  const { actions, binding, o, stops } = setup();
  binding.config = undefined;
  const next = { ...target, engine: 'another' };
  const info = waiting({ onReset: 'handoff' });
  stops.set('s', info);
  o.handoffPref.mockImplementationOnce(() => { throw fault('ENGINE_UNAVAILABLE', '探测失败'); });
  await actions.onReset.handoff('s', info);
  expect(stops.get('s')).toStrictEqual(info);
  o.validateChoice.mockImplementationOnce(() => { throw fault('AUTH_REQUIRED', '登录失效'); });
  await actions.onReset.handoff('s', info);
  expect(stops.get('s')).toStrictEqual(info);
  expect(o.handoffSession).not.toHaveBeenCalled();
  o.validateChoice.mockClear();
  o.handoffPref.mockReturnValueOnce({ organize: { ...target, engine: 'wrong' }, target: next });
  await actions.onReset.handoff('s', info);
  expect(o.validateChoice.mock.calls).toEqual([
    ['s', 'another', next], ['s', 'unseen', { account: 'first', model: 'sonnet', effort: 'medium' }], ['s', 'another', next],
  ]);
  expect(stops.get('s')).toBeNull();
});

it('交接临时不可用晚退后原地改过的停止记录不可恢复成旧排期', async () => {
  const { actions, o, stops } = setup();
  const info = waiting({ onReset: 'handoff' });
  stops.set('s', info);
  const gate = deferred<typeof ok>();
  o.handoffSession.mockReturnValueOnce(gate.promise);
  const work = actions.onReset.handoff('s', info);
  const replacement = waiting({ onReset: 'switch', reason: '新请求' });
  stops.set('s', replacement);
  gate.reject(fault('ACCOUNT_UNAVAILABLE', '账号暂时不可用'));
  await work;
  expect(stops.get('s')).toStrictEqual(replacement);
});

it('换号选取默认配置时发生改期，不下发切换，收到新等待记录也不补写失败', async () => {
  const { actions, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  const next = { ...info, retryAt: 200 };
  stops.set('s', info);
  o.defaultConfig.mockImplementationOnce(id => { stops.set(id, next); return defaults; });
  await actions.onReset.switch('s', info);
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(next);
  stops.set('s', info);
  o.switchSessionAccount.mockImplementationOnce(id => { stops.set(id, next); return ok; });
  await actions.onReset.switch('s', info);
  expect(stops.get('s')).toStrictEqual(next);
});

it('换号前的嵌套快照和原绑定不符时都不能进入切换', async () => {
  const { actions, binding, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  stops.set('s', info);
  await actions.onReset.switch('s', { ...info, suggest: { account: 'old', remainPct: 70 } });
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  binding.account.accountId = 'another';
  await actions.onReset.switch('s', info);
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(info);
});

it('压缩前复核绑定解析中的写入，空失败结果按旧文案显示', async () => {
  const { actions, binding, o, stops } = setup();
  const next = waiting({ retryAt: 500 });
  stops.set('s', compact());
  o.binding.mockImplementationOnce(id => { stops.set(id, next); return binding; });
  expect(await actions.retryCompact('s', target)).toEqual({ ok: false, error: '停止记录已变更' });
  expect(o.compact).not.toHaveBeenCalled();
  o.compact.mockReturnValueOnce({ ok: false, error: '' });
  expect(await actions.retryCompact('s', target)).toEqual({ ok: false, error: '压缩失败' });
  expect(stops.get('s')).toStrictEqual({ ...next, error: '压缩失败', at: 100 });
});

it('清计划在交给 StopStore 之前就移除旧压缩目标，不能依赖存储过滤误写', async () => {
  const { actions, stops } = setup();
  const write = vi.spyOn(stops, 'setIfCurrent');
  for (const action of ['retry', 'handoff', 'switch', 'cancel'] as const) {
    stops.set('s', compact({ error: '旧失败' }));
    write.mockClear();
    const previous = stops.get('s');
    if (action === 'cancel') actions.retryCancel('s');
    else expect(await actions.setStopOnReset('s', action)).toEqual(ok);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]).toStrictEqual(['s', stops.get('s'), expect.any(Function), undefined, previous]);
    // 本次写入已结束，旧校验函数不能继续授权。
    expect(write.mock.calls[0][2]?.()).toBe(false);
    expect(write.mock.results[0].type).toBe('return');
    expect(write.mock.results[0].value).toBe(true);
    expect(write.mock.calls[0][1]).not.toHaveProperty('onResetCompact');
    expect(write.mock.calls[0][1]).toStrictEqual(stops.get('s'));
  }
});

it('入口查不到本机会话时不借用随后出现的同名实例，也不碰引擎和停止记录', async () => {
  const { actions, o, stops } = setup();
  const info = waiting({ onReset: 'switch' });
  stops.set('s', info);
  o.binding.mockReturnValueOnce(undefined);
  await actions.onReset.switch('s', info);
  expect(o.engineStatus).not.toHaveBeenCalled();
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(info);
  o.binding.mockReturnValueOnce(undefined);
  expect(await actions.retryCompact('s', target)).toEqual({ ok: false, error: '会话不存在' });
  expect(o.compact).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(info);
});

it('普通限额重试只作废校验中换号的这一轮，下一轮按新账号复核一次并只发一次', async () => {
  const dir = process.env.COSYEE_HOME!;
  expect(basename(dir)).toMatch(/^cosyee-/);
  const { binding, o, stops, poller, onError } = setup(join(dir, randomUUID() + '.sqlite'));
  const info = waiting();
  stops.set('s', info);
  const checked: string[] = [];
  const sent: string[] = [];
  const gate = deferred<void>();
  o.retryOriginal.mockImplementation(async (id, expected, _cwd, beforeRetrying) => {
    const account = binding.account.accountId;
    checked.push(account);
    await gate.promise;
    if (!beforeRetrying()) return { ok: false, error: '停止记录已变更' };
    stops.set(id, { ...expected, state: 'retrying', attempts: expected.attempts + 1, at: 100 });
    sent.push(account);
    return ok;
  });
  const firstTick = poller.tick();
  expect(checked).toEqual(['first']);
  binding.account = { ...from, accountId: 'second' };
  gate.resolve();
  await firstTick;
  expect(sent).toEqual([]);
  expect(stops.get('s')).toStrictEqual(info);
  await poller.tick();
  await poller.tick();
  expect(checked).toEqual(['first', 'second']);
  expect(sent).toEqual(['second']);
  expect(stops.get('s')).toStrictEqual({ ...info, state: 'retrying', attempts: 3, at: 100 });
  expect(onError).not.toHaveBeenCalled();
});

it('普通重试沿用查目录前的实例检查，旧检查失效不调用引擎，重查后独立交给串行发送', async () => {
  const { actions, binding, o, stops } = setup();
  const info = waiting({ onReset: 'retry', cwd: undefined });
  stops.set('s', info);
  const original = binding.instance;
  const initial = () => binding.instance === original;
  const cwd = deferred<string>();
  const firstPoll = cwd.promise.then(path => actions.executeRetry('s', stops.get('s')!, path, initial));
  binding.instance = {};
  cwd.resolve('/work');
  await firstPoll;
  expect(o.engineStatus).not.toHaveBeenCalled();
  expect(o.retryOriginal).not.toHaveBeenCalled();
  const replacement = binding.instance;
  const next = () => binding.instance === replacement;
  const checks: boolean[] = [];
  let bound: (() => boolean) | undefined;
  o.retryOriginal.mockImplementation((id, expected, _cwd, beforeRetrying, captured) => {
    bound = captured;
    checks.push(beforeRetrying());
    stops.set(id, { ...expected, state: 'retrying', attempts: 3, at: 100 });
    checks.push(beforeRetrying(), captured?.() === true);
    return ok;
  });
  await actions.executeRetry('s', stops.get('s')!, '/work', next);
  expect(bound).toBe(next);
  expect(checks).toEqual([true, false, true]);
  expect(o.retryOriginal).toHaveBeenCalledTimes(1);
});

it.each(['capture', 'stop'] as const)('普通重试等待账号校验时 %s 失效，完整复核阻止写入和投递', async change => {
  const { actions, db, o, stops } = setup();
  const info = waiting();
  stops.set('s', info);
  let valid = true;
  const initial = () => valid;
  const gate = deferred<void>();
  const send = vi.fn();
  o.retryOriginal.mockImplementation(async (_id, _expected, _cwd, beforeRetrying) => {
    await gate.promise;
    if (beforeRetrying()) send();
    return ok;
  });
  const pending = actions.executeRetry('s', info, '/work', initial);
  expect(o.retryOriginal).toHaveBeenCalledTimes(1);
  if (change === 'capture') valid = false;
  else db.writeStop('s', { ...info, suggest: { account: 'old', remainPct: 71 } }, 100);
  const latest = stops.get('s');
  gate.resolve();
  await pending;
  expect(send).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(latest);
});

it('普通重试更换账号后仍须完整匹配停止记录，暂不可用保留排期，只有当前未知引擎标未读', async () => {
  const { actions, binding, o, stops } = setup();
  const info = waiting();
  stops.set('s', info);
  binding.account = { ...from, accountId: 'second' };
  let valid = true;
  const initial = () => valid;
  const retry = (expected = info) => actions.executeRetry('s', expected, '/work', initial);
  await retry({ ...info, suggest: { account: 'old', remainPct: 73 } });
  expect(o.engineStatus).not.toHaveBeenCalled();
  o.engineStatus.mockReturnValueOnce('unavailable');
  await retry();
  expect(o.engineStatus).toHaveBeenCalledOnce();
  expect(stops.get('s')).toStrictEqual(info);
  o.engineStatus.mockImplementationOnce(() => { valid = false; return 'unknown'; });
  await retry();
  expect(stops.get('s')).toStrictEqual(info);
  expect(o.markUnread).not.toHaveBeenCalled();
  valid = true;
  o.engineStatus.mockReturnValue('unknown');
  await retry();
  expect(stops.get('s')).toStrictEqual({
    kind: 'interrupted', state: 'stopped', at: 100, attempts: 0, reason: '会话引擎不可用：unseen',
  });
  expect(o.markUnread).toHaveBeenCalledOnce();
  expect(o.retryOriginal).not.toHaveBeenCalled();
});

it('特殊动作和立即借号继续要求原账号，普通入口不能绕过动作选择', async () => {
  const { actions, binding, o, stops } = setup();
  binding.account = { ...from, accountId: 'second' };
  const other = { ...target, account: 'third' };
  const changed = { ok: false, error: '停止记录已变更' };
  for (const action of ['compact', 'handoff', 'switch'] as const) {
    const info = action === 'compact' ? compact({ onResetCompact: other }) : waiting({ onReset: action });
    stops.set('s', info);
    await actions.onReset[action]('s', info);
    await actions.executeRetry('s', info, '/work', () => true);
    expect(stops.get('s')).toStrictEqual(info);
  }
  expect(await actions.retryCompact('s', other)).toEqual(changed);
  expect(await actions.setStopOnReset('s', 'compact', other)).toEqual({ ...changed, code: 400 });
  expect(o.engineStatus).not.toHaveBeenCalled();
  expect(o.retryOriginal).not.toHaveBeenCalled();
  expect(o.switchSessionAccount).not.toHaveBeenCalled();
  expect(o.handoffSession).not.toHaveBeenCalled();
  expect(o.compact).not.toHaveBeenCalled();
});

it('普通重试注册查询中更换绑定或缺少目录时不委托，写中断后捕获失效不标记新实例', async () => {
  const { actions, binding, o, stops } = setup();
  const info = waiting();
  stops.set('s', info);
  let current = true;
  const initial = () => current;
  o.engineStatus.mockImplementationOnce(() => { current = false; return 'registered'; });
  await actions.executeRetry('s', info, '/work', initial);
  expect(o.retryOriginal).not.toHaveBeenCalled();
  current = true;
  binding.cwd = undefined;
  await actions.executeRetry('s', info, '', initial);
  expect(o.retryOriginal).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(info);
  o.engineStatus.mockReturnValueOnce('unknown');
  stops.onChange(() => { current = false; }, 's');
  await actions.executeRetry('s', info, '/work', initial);
  expect(stops.get('s')?.kind).toBe('interrupted');
  expect(o.markUnread).not.toHaveBeenCalled();
});
