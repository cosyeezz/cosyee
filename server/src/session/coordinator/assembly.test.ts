import { mkdirSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { Session } from '../../engine/runtime/session.js';
import { DrainController } from './drain.js';
import { crashFixture, SID, until } from '../../engine/host/crashFixture.js';

let f: ReturnType<typeof crashFixture>;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  f.release();
  await f.dispose();
});

async function working(text = 'HOLD', controls?: 'normal') {
  f = crashFixture('claude', controls);
  const h = f.boot();
  h.send(text, undefined, true);
  await until(() => f.received().length && h.manager['runners'].get(SID)?.turnId);
  return { h, c: h.manager.coordinator, r: h.manager['runners'].get(SID)!, box: h.dual.local.mailbox };
}

it('跨机旧轮取消不能打断新轮；定时取消按当前轮成员中断', async () => {
  f = crashFixture('claude', 'normal');
  const h = f.boot();
  const first = h.send('第一轮', undefined, true);
  await until(() => f.received().length && h.dual.local.registry.peekLocal(SID)?.state().lastTurn?.messageIds.includes(first));
  const second = h.send('HOLD');
  await until(() => h.dual.local.registry.peekLocal(SID)?.state().turn?.messageIds.includes(second));
  const c = h.manager.coordinator;
  expect(await c.run({ type: 'stop', sessionId: SID, messageId: first }, { by: 'peer', machine: 'remote' }))
    .toEqual({ status: 'done', stopped: 'ended' });
  expect(h.dual.local.registry.peekLocal(SID)?.state().turn?.messageIds).toContain(second);
  expect(await c.run({ type: 'stop', sessionId: SID, messageId: second }, { by: 'schedule', jobId: second }))
    .toEqual({ status: 'done', stopped: 'interrupted' });
});

it('重试透传指定会话的失败，恢复只释放该会话的恢复暂扣', async () => {
  f = crashFixture();
  const c = f.boot().manager.coordinator;
  const retry = vi.spyOn(c.retry, 'now').mockResolvedValue({ ok: false, error: '停止记录已变更' });
  const release = vi.spyOn(c.recovery, 'releaseRecovery').mockImplementation(() => {});
  expect(await c.run({ type: 'retry', sessionId: SID, action: 'now' }, { by: 'user' }))
    .toEqual({ status: 'failed', code: 409, error: '停止记录已变更' });
  expect(retry).toHaveBeenCalledWith(SID);
  expect(release).not.toHaveBeenCalled();
  expect(await c.run({ type: 'resume', sessionId: SID }, { by: 'user' })).toEqual({ status: 'done' });
  expect(release).toHaveBeenCalledWith(SID);
  expect(retry).toHaveBeenCalledTimes(1);
});

it('旧卡只终止中断轮，用户手动新发可启动新轮', async () => {
  f = crashFixture('claude', 'normal');
  const h = f.boot(undefined, { manualMailbox: true });
  h.bindAccount(SID, 'a');
  h.store.save({ sessionId: SID, kind: 'chat', cwd: h.cwd, model: 'sonnet', createdAt: 1,
    account: { machine: 'local', type: 'claude', accountId: 'a' } } as never);
  h.store.start(SID, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  mkdirSync(h.promptStore.dir, { recursive: true });
  writeFileSync(h.promptStore.filePath(SID), JSON.stringify({ prompts: [{ id: 'p', kind: 'plan', createdAt: 2 }] }));
  await h.mainMailbox.start();
  expect(h.store.inflightTurnId(SID)).toBeUndefined();
  expect(f.received()).toEqual([]);
  await h.manager.handle({ send: vi.fn() } as never, { t: 'send', sessionId: SID, id: '11111111-1111-4111-8111-111111111111',
    isNew: false, cwd: h.cwd, text: '新发' });
  await until(() => f.received().length);
  expect(f.received()).toEqual(['新发']);
});

it('协调器配置冷会话不启动、不移除停止记录', async () => {
  f = crashFixture();
  const h = f.boot();
  const stop = { kind: 'rate_limit' as const, reason: '额度不足', cwd: h.cwd, attempts: 0, state: 'waiting' as const, at: Date.now() };
  h.stops.set(SID, stop);
  const configure = (model: string) => h.manager.coordinator.run({ type: 'configure', sessionId: SID, config: { model } }, { by: 'user' });
  expect(await configure('opus')).toMatchObject({ status: 'done', configured: { fields: { model: { effective: 'next-start' } } } });
  expect(h.manager['runners'].has(SID)).toBe(false);
  expect(h.stop).toMatchObject(stop);
  expect(f.received()).toEqual([]);
});

it('未绑定草稿只改配置不抢占首次发送的引擎绑定', async () => {
  f = crashFixture();
  const h = f.boot();
  expect(h.sessionStore.hasEngineBinding(SID)).toBe(false);
  const bind = vi.spyOn(h.sessionStore, 'bind');
  const result = await h.manager.coordinator.run({ type: 'configure', sessionId: SID, config: { permissionMode: 'auto' } }, { by: 'user' });
  expect(result).toMatchObject({ status: 'done', configured: { fields: { permissionMode: { ok: true, actual: 'auto' } } } });
  expect(bind).not.toHaveBeenCalled();
  expect(h.sessionStore.hasEngineBinding(SID)).toBe(false);
});

it('协调器运行时配置不另开轮', async () => {
  const { h, c } = await working('HOLD', 'normal');
  const result = await c.run({ type: 'configure', sessionId: SID, config: { model: 'opus' } }, { by: 'user' });
  expect(result).toMatchObject({ status: 'done', configured: { fields: { model: { ok: true, actual: 'opus' } } } });
  expect(h.sessionStore.configOf(SID)?.model).toBe('opus');
  expect(f.received()).toEqual(['HOLD']);
});

it.each(['关闭', '换号', '删除'])('配置中途%s：不保存迟到回执，释放 pendingConfig', async reason => {
  const h = await accounts();
  const c = h.manager.coordinator;
  const r = h.manager['runners'].get(SID)!;
  const before = h.sessionStore.configOf(SID);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const apply = vi.spyOn(Session.prototype, 'configure').mockImplementationOnce(async () => {
    await wait;
    return { revision: 100, fields: { effort: { effective: 'now', actual: 'high' } } };
  });
  const task = c.run({ type: 'configure', sessionId: SID, config: { effort: 'high' } }, { by: 'user' });
  try {
    await until(() => apply.mock.calls.length);
    expect(r.configPending).toBe(true);
    if (reason === '关闭') r.shutdown();
    if (reason === '换号') h.bindAccount(SID, 'accb');
    if (reason === '删除') h.manager['purging'].add(SID);
  } finally { release(); }
  expect(await task).toMatchObject({ status: 'failed', code: 409 });
  expect(h.sessionStore.configOf(SID)).toEqual(before);
  expect(r.configPending).toBe(false);
});

it('错轮回调不能结算；取消全局不放开换号，最后一次取消只投递一次', async () => {
  const { h, c, r, box } = await working();
  expect(c.state(SID)).toBe('running');
  const single = c.drainSession(SID, { reason: 'account' });
  const all = c.drainSessions();
  expect(c.state(SID)).toBe('draining');
  expect(c['gates'].get(SID)?.reason).toBe('restart');
  c.turnEnd(SID, Object.create(r), true, r.turnId);
  expect(c.waiting(SID)).toBe(true);
  c.turnEnd(SID, r, true, 'previous');
  expect(c.waiting(SID)).toBe(true);
  h.send('稍后');
  await until(() => box.queue(SID).length);
  c.cancelDrainSessions();
  expect((await all).sessions[SID]).toBe('cancelled');
  expect(c.waiting(SID)).toBe(true);
  expect(box.holdReasons(SID)).toContain('switch');
  expect(f.received()).toEqual(['HOLD']);
  c.cancelSessionDrain(SID);
  expect(await single).toBe('cancelled');
  expect(box.holdReasons(SID)).toEqual([]);
  f.release();
  await until(() => f.received().length === 2);
  expect(f.received()).toEqual(['HOLD', '稍后']);
});

it('换号等待后台越过宽限，重复强停只暂停一次', async () => {
  const { c, r } = await working();
  vi.spyOn(r, 'awaitingBackground', 'get').mockReturnValue(true);
  const suspend = vi.spyOn(r, 'suspendTurn');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const result = c.drainSession(SID, { reason: 'account' });
  vi.advanceTimersByTime(20_001);
  expect(suspend).not.toHaveBeenCalled();
  expect(c.waiting(SID)).toBe(true);
  expect(c.drainSession(SID, { force: true })).toBe(result);
  expect(c.drainSession(SID, { force: true })).toBe(result);
  expect(suspend).toHaveBeenCalledTimes(1);
  expect(await result).toBe('forced');
});

it('生成宽限前后各一毫秒，两个排空共享一次暂停', async () => {
  const { c, r, h } = await working();
  const suspend = vi.spyOn(r, 'suspendTurn');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const all = c.drainSessions();
  const single = c.drainSession(SID);
  vi.advanceTimersByTime(19_999);
  expect(suspend).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2);
  expect(suspend).toHaveBeenCalledTimes(1);
  expect(await single).toBe('forced');
  expect(await all).toEqual({ sessions: { [SID]: 'forced' }, timedOut: false });
  expect(h.dots.getInflight(SID)?.phase).toBe('generating');
});

it('已有待答优先于强停', async () => {
  const { c, r, h } = await working('ASK');
  await until(() => r.promptItems().length);
  expect(c.state(SID)).toBe('waiting-user');
  expect(await c.drainSession(SID, { force: true })).toBe('waiting-user');
  expect(h.dots.getInflight(SID)?.phase).toBe('waiting-user');
  expect(f.interrupts()).toBe(0);
});

it('关闭作废当前操作、队首和计时器，晚到的回合、待答、退出不改记录', async () => {
  const { h, c, r } = await working();
  const ctrl = new DrainController({ manager: c });
  const global = ctrl.begin('rebuild');
  const result = c.drainSession(SID);
  const turn = r.turnId;
  const closing = h.close();
  expect(await global).toMatchObject({ cancelled: true, sessions: { [SID]: 'cancelled' } });
  expect(ctrl.state.phase).toBe('idle');
  expect(c.state(SID)).toBe('closed');
  expect(c.waiting(SID)).toBe(false);
  const mark = vi.spyOn(h.dots, 'markInflight');
  c.turnEnd(SID, r, true, turn);
  c.waitingUser(SID, r);
  c.exit(SID, r);
  expect(mark).not.toHaveBeenCalled();
  expect(await result).toBe('cancelled');
  await closing;
});

it('主会话停稳但委派还在等待时，关停取消全局重启', async () => {
  const { h, c, r } = await working();
  f.release();
  await until(() => r.status === 'idle');
  let finish!: () => void;
  const delegates = { drain: () => new Promise<void>(resolve => { finish = resolve; }), cancelDrain: vi.fn(() => finish()) };
  const ctrl = new DrainController({ manager: c, delegates });
  const pending = ctrl.begin('rebuild');
  await c.drainSessions();
  await h.close();
  expect(delegates.cancelDrain).toHaveBeenCalledOnce();
  expect(await pending).toMatchObject({ cancelled: true });
  expect(ctrl.active).toBe(false);
  expect(c['closing'].size).toBe(0);
});

it('已排空后关闭，清空索引和监听，不清磁盘记录', async () => {
  const { h, c } = await working();
  const gate = c['gates'].get(SID)!;
  const listener = vi.fn();
  gate.subscribe(listener);
  const pending = c.drainSession(SID);
  f.release();
  expect(await pending).toBe('text-done');
  expect(c['records'].size).toBe(1);
  await h.close();
  for (const key of ['gates', 'flows', 'records', 'waits', 'singles'] as const) expect(c[key].size, key).toBe(0);
  listener.mockClear();
  gate.notify();
  expect(listener).not.toHaveBeenCalled();
  expect(h.dots.getInflight(SID)?.phase).toBe('drained');
});

it.each(['重建', '工具快照'])('%s先移除实例，延迟退出仍回收闸门', async mode => {
  const { h, r, c } = await working();
  f.release();
  await until(() => r.status === 'idle' && r.canReset());
  const gate = c['gates'].get(SID);
  expect(gate).toBeDefined();
  c.exit(SID, Object.create(r));
  expect(c['gates'].get(SID)).toBe(gate);
  if (mode === '重建') {
    vi.spyOn(r, 'resetPending', 'get').mockReturnValue(true);
    vi.spyOn(r, 'compactedAt', 'get').mockReturnValue(r.liveChangedAt + 1);
    expect(h.manager['maybeResetRunner'](SID, r, h.cwd, { skipRefresh: true })).toBe(true);
  } else {
    r.profileId = '旧工具快照';
    c.setHoldForRestart(true);
    await h.manager['sendInternal'](SID, h.cwd, '暂扣', r.config, { msgId: '20000000-0000-4000-8000-000000000000' });
  }
  await r.whenClosed();
  expect(c['gates'].has(SID)).toBe(false);
});

it('压缩强停只中断，不暂停原轮', async () => {
  const { h, c, r } = await working();
  h.manager['compactFlows'].add(SID);
  const interrupt = vi.spyOn(r, 'interrupt');
  const suspend = vi.spyOn(r, 'suspendTurn');
  expect(await c.drainSession(SID, { force: true })).toBe('forced');
  expect(interrupt).toHaveBeenCalledOnce();
  expect(suspend).not.toHaveBeenCalled();
});

async function accounts() {
  f = crashFixture('claude', undefined, { accounts: [
    { id: 'acca', label: 'A', placement: 'host' }, { id: 'accb', label: 'B', placement: 'host' },
  ] });
  const h = f.boot();
  h.bindAccount(SID, 'acca');
  h.send('你好', undefined, true);
  await until(() => f.received().length && h.manager['runners'].get(SID)?.status === 'idle');
  return h;
}

it('run 保留压缩抛出的 404 和换号返回的 400，不统一改成冲突', async () => {
  const h = await accounts();
  const c = h.manager.coordinator;
  const user = { by: 'user' } as const;
  vi.spyOn(c.retry['p'].sessions, 'findCwd').mockResolvedValueOnce(null);
  expect(await c.run({ type: 'compact', sessionId: 'missing' }, user)).toEqual({
    status: 'failed', code: 404, error: '会话不存在',
  });
  expect(await c.run({ type: 'switch-account', sessionId: SID, account: 'accb', run: true }, user)).toEqual({
    status: 'failed', code: 400, error: '会话没有可重试的停止记录，无法直接执行',
  });
  expect(f.received()).toEqual(['你好']);
});

it('run 三命令共用真实会话：换号取消后可交接，交接期间压缩返回原拒绝原因', async () => {
  const h = await accounts();
  const c = h.manager.coordinator;
  const user = { by: 'user' } as const;
  h.send('HOLD');
  await until(() => f.received().length === 2 && h.manager['runners'].get(SID)?.turnId);
  const switching = c.run({ type: 'switch-account', sessionId: SID, account: 'accb' }, user);
  await until(() => c.waiting(SID));
  expect(h.manager.cancelSessionSwitch(SID)).toBe(true);
  expect(await switching).toEqual({ status: 'cancelled' });
  const handoff = c.run({ type: 'handoff', sessionId: SID, choice: {
    organize: { account: 'acca', model: 'sonnet' }, target: { account: 'accb', model: 'sonnet' },
  } }, user);
  await until(() => c.state(SID) === 'handing-off');
  expect(await c.run({ type: 'compact', sessionId: SID }, user)).toEqual({
    status: 'failed', code: 409, error: '会话正在交接，暂时无法压缩',
  });
  expect(f.received()).toEqual(['你好', 'HOLD']);
  f.release();
  expect(await handoff).toEqual({ status: 'done' });
});

it.each(['换号', '交接'])('%s等待安全点时关停，不迁移、不改绑定、不续跑', async mode => {
  const h = await accounts();
  const m = h.manager;
  h.send('HOLD');
  await until(() => f.received().length === 2 && m['runners'].get(SID)?.turnId);
  const migrate = vi.spyOn(h.dual, 'switchAccount');
  const action = mode === '换号' ? m.switchSessionAccount(SID, 'accb', { force: false }) : m.handoffSession(SID, {
    organize: { account: 'acca', model: 'sonnet', effort: 'low' }, target: { account: 'accb', model: 'sonnet', effort: 'low' },
  });
  await until(() => mode === '换号' ? m.coordinator.waiting(SID) : m['activeHandoffs'].get(SID)?.pausing);
  const tail = h.send('排队消息');
  await until(() => h.dual.local.mailbox.messageState(SID, tail) === 'held');
  const closing = m.shutdown();
  expect(await action).toMatchObject({ ok: false });
  await closing;
  expect(migrate).not.toHaveBeenCalled();
  expect(h.store.get(SID)?.account.accountId).toBe('acca');
  expect(h.sessionStore.boundClaudeAccount(SID)).toBe('acca');
  expect(f.received()).toEqual(['你好', 'HOLD']);
  await h.close();
  if (mode === '换号') {
    f.release();
    const next = f.boot(h.home);
    next.recover();
    await until(() => f.received().some(text => text.includes('排队消息')), '重启未送达');
    expect(f.received().filter(text => text.includes('排队消息'))).toHaveLength(1);
    expect(next.store.get(SID)?.account.accountId).toBe('acca');
    expect(next.sessionStore.boundClaudeAccount(SID)).toBe('acca');
    expect(next.store.intents('switch', SID)).toEqual([]);
    expect(next.dual.local.mailbox.holdReasons(SID)).toEqual([]);
  }
});

it.each(['关停', '取消'])('额度压缩等待换号时%s，原账号和等待记录保留，不压缩或续跑', async mode => {
  const h = await accounts();
  const m = h.manager;
  const stop = { kind: 'rate_limit' as const, reason: '额度不足', cwd: h.cwd, attempts: 0, state: 'waiting' as const, at: Date.now() };
  h.stops.set(SID, stop);
  const migrate = vi.spyOn(h.dual, 'switchAccount');
  const drain = m.coordinator.drainSession.bind(m.coordinator);
  let closing: Promise<void> | undefined;
  const waiting = vi.spyOn(m.coordinator, 'drainSession').mockImplementationOnce((id, options) => {
    const result = drain(id, options);
    if (mode === '关停') closing = m.shutdown();
    else m.interruptSession(SID);
    return result;
  });
  const result = await m['executeQuotaCompact'](SID, h.stop!, { account: 'accb', model: 'sonnet' });
  expect(waiting).toHaveBeenCalledOnce();
  await closing;
  expect(result.ok).toBe(false);
  expect(migrate).not.toHaveBeenCalled();
  expect(h.store.get(SID)?.account.accountId).toBe('acca');
  expect(h.stop?.state).toBe('waiting');
  expect(f.received()).toEqual(['你好']);
});

it('借号压缩选中原账号时向请求客户端返回拒绝原因', async () => {
  const h = await accounts();
  h.stops.set(SID, { kind: 'rate_limit', reason: '额度不足', cwd: h.cwd, attempts: 0, state: 'waiting', at: Date.now() });
  const send = vi.fn();
  const run = vi.spyOn(h.manager.coordinator, 'run');
  h.manager.handle({ send }, { t: 'retry.compact', sessionId: SID, compact: { account: 'acca', model: 'sonnet' } });
  expect(run).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: 'retry', action: 'compact', sessionId: SID }), { by: 'user' });
  // handle 已先注册回包回调；等待同一个业务 Promise，不依赖回包是否发生。
  const result = await run.mock.results[0]!.value;
  expect(result).toMatchObject({ status: 'failed', error: '请选择其它账号进行压缩' });
  expect(send.mock.calls).toEqual([[{ t: 'error', message: '请选择其它账号进行压缩' }]]);
  expect(h.stop).toMatchObject({ state: 'waiting', error: '请选择其它账号进行压缩' });
  expect(f.received()).toEqual(['你好']);
});
