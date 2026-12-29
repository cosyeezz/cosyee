// 投递中途断电：按引擎自己的历史判断有没有送达，查不清才交给用户选。
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountKey } from '../runtime/common.js';
import { Store } from '../runtime/store.js';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(async c => { vi.useRealTimers(); if (c.task.result?.state === 'fail') console.log(JSON.stringify(f.dump(), null, 1)); await f.dispose(); });

const M = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
const settled = (h: Host) => until(() => !h.dual.local.mailbox.hasOutstanding(SID)
  && h.manager['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
const append = (home: string, row: object) => {
  const file = f.historyOf(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
};
const userRow = (uuid: string, text: string) => ({ type: 'user', uuid, parentUuid: null, sessionId: SID, cwd: f.cwd,
  message: { role: 'user', content: [{ type: 'text', text }] } });
const boundary = { type: 'system', subtype: 'compact_boundary', uuid: M(9), parentUuid: null, sessionId: SID };

/** 先正常跑完 before 条，再在下一条刚占位、还没写给引擎时断电 */
async function crashOnSend(before: number, more: string[] = [], system = false) {
  const h = f.boot();
  for (let n = 1; n <= before; n++) {
    h.send('第' + n, M(n), n === 1);
    await until(() => f.received().length === n);
    await settled(h);
  }
  const copy = f.crashAt(h.store.receipts, 'reserve');
  if (system) await h.manager['submitInternal'](SID, h.cwd, '断电', CONFIG,
    { msgId: M(5), source: 'system', preserveBinding: true });
  else h.send('断电', M(5), !before);
  more.forEach((text, i) => h.send(text, M(6 + i)));
  const home = await copy;
  await h.close();
  f.clear();
  return home;
}
it.each(['native', 'pending'])('无回合无状态点：断电前的 %s 证据跨真实 confirm 补建仍暂停', async evidence => {
  const home = await crashOnSend(0, ['队尾']);
  // boot 会复制断电快照。只在当前运行副本布置历史，且在证据就绪前不能自动核对回执。
  const h = f.boot(home, { manualMailbox: true });
  h.dots.clearInflight(SID);
  const head = h.store.receipts.blocked(SID)[0];
  expect(head.item.messageId).toBe(M(5));
  expect(h.store.inflightTurnId(SID)).toBeUndefined();
  expect(h.dots.getInflight(SID)).toBeNull();
  expect(h.promptStore.read(SID).prompts).toEqual([]);
  const at = head.item.at;
  append(h.home, userRow(M(5), '断电'));
  if (evidence === 'pending') h.state.state.plans[SID] = [{ promptId: 'old', status: 'pending', at }];
  else append(h.home, { type: 'assistant', uuid: M(8), parentUuid: M(5), sessionId: SID,
    timestamp: new Date(at).toISOString(), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'old', name: 'ExitPlanMode', input: {} },
    ] } });
  await until(() => Date.now() > at);
  expect(await h.dual.local.evidence(SID, [M(5)])).toBe('present');
  const recovery = h.manager.coordinator.recovery;
  await recovery.openMailbox();
  expect(h.store.legacyDecision(SID)?.decision).toBe('review');
  await recovery.startRecovery();
  await until(() => !h.store.receipts.hasPending(SID) && !h.manager['retrying'].has(SID), '原回执未结清');
  expect(h.store.receipts.stateOf(SID, M(5))).toEqual({ state: 'confirmed' });
  expect(h.store.inflightTurnId(SID)).toBe(head.attempt);
  expect(h.store.recoveryTurn(SID, head.attempt)?.startedAt).toBe(at);
  await recovery.resumeSession(SID, 'generating', 'restart');
  await h.dual.local.mailbox.whenIdle(SID);
  expect(recovery.legacy.inspect(SID).decision).toBe('review');
  expect(h.dual.local.mailbox.messageState(SID, M(6))).toBe('pending');
  expect(f.received()).toEqual([]);
});

it('普通历史 confirm 后按补建回合重新扫描，续跑后下一轮仍可发送', async () => {
  const h = f.boot(await crashOnSend(1), { manualMailbox: true });
  const attempt = h.store.receipts.blocked(SID)[0].attempt;
  append(h.home, userRow(M(5), '断电'));
  const { legacy } = h.manager.coordinator.recovery;
  const native = legacy.native.bind(legacy);
  let rescanned = false;
  vi.spyOn(legacy, 'native').mockImplementation(id => {
    const scan = native(id);
    if (id === SID && h.store.inflightTurnId(id) === attempt && scan) rescanned = true;
    return scan;
  });
  await h.mainMailbox.start();
  await until(() => f.received().length === 1, '普通 confirm 补建后没有续跑');
  await settled(h);
  expect(rescanned).toBe(true);
  expect(h.store.receipts.stateOf(SID, M(5))).toEqual({ state: 'confirmed' });
  expect(f.received()[0]).not.toBe('断电');
  h.send('下一轮', M(6));
  await until(() => f.received().length === 2, '续跑后下一轮被旧证明阻塞');
  await settled(h);
  expect(f.received()[1]).toBe('下一轮');
  expect(h.store.legacyDecision(SID)).toBeUndefined();
});

async function recover(home: string) {
  const h = f.boot(home);
  h.manager.coordinator.recovery.startRecovery();
  return h;
}
const choose = (h: Host, action: 'resend' | 'discard', messageId = M(5)) => h.manager.coordinator.recovery.resolveDelivery(SID, messageId, action);

it.each([
  ['present', 'uncertain'], ['absent', 'uncertain'],
  ['present', 'review'], ['absent', 'review'],
  ['present', 'stable'], ['absent', 'stable'],
] as const)('受管回执 %s：旧规划扫描 %s 时只在稳定或持久暂停后结算', async (found, result) => {
  const home = await crashOnSend(1, [], true);
  const cold = new Store(f.databaseOf(home));
  const accountId = cold.get(SID)!.account.accountId;
  cold.markManagedSession(SID);
  cold.close();
  const h = f.boot(home, { manualMailbox: true });
  h.bindAccount(SID, accountId);
  const { store, mailbox } = h.dual.local;
  const recovery = h.manager.coordinator.recovery;
  const before = store.receipts.blocked(SID);
  expect(before).toHaveLength(1);
  const native = vi.spyOn(recovery.legacy, 'native');
  vi.spyOn(h.dual.local, 'evidence').mockImplementation(async () => {
    native.mockImplementationOnce(async id => {
      if (result === 'review') {
        expect(store.saveLegacyDecision(id, undefined, JSON.stringify(['session', id]), 'review', 'native:fixture')).toBe(true);
      }
      return result === 'stable';
    });
    return found;
  });
  await recovery.startRecovery();
  await recovery.ownerChecksDone();
  expect(native).toHaveBeenCalledWith(SID);
  if (result === 'uncertain') {
    expect(store.legacyDecision(SID)).toBeUndefined();
    expect(store.receipts.blocked(SID)).toEqual(before);
    expect(mailbox.messageState(SID, M(5))).toBe('unknown');
  } else {
    expect(store.receipts.blocked(SID)).toHaveLength(0);
    expect(mailbox.messageState(SID, M(5))).toBe(found === 'present' ? 'confirmed' : 'pending');
    if (result === 'review') {
      expect(store.legacyDecision(SID)?.decision).toBe('review');
      expect(recovery.legacy.inspect(SID).decision).toBe('review');
    }
  }
  expect(f.starts()).toHaveLength(0);
});

it.each(['present', 'absent', 'unknown'] as const)('受管会话冷核对 %s：只查原号，不启普通运行器', async found => {
  const home = await crashOnSend(1, [], true);
  const cold = new Store(f.databaseOf(home));
  const accountId = cold.get(SID)!.account.accountId;
  cold.markManagedSession(SID);
  cold.close();
  const h = f.boot(home, { manualMailbox: true });
  h.bindAccount(SID, accountId);
  const { mailbox } = h.dual.local;
  const recovery = h.manager.coordinator.recovery;
  const native = vi.spyOn(recovery.legacy, 'native');
  const evidence = vi.spyOn(h.dual.local, 'evidence').mockImplementation(async () => {
    native.mockClear();
    return found;
  });
  await recovery.startRecovery();
  await recovery.ownerChecksDone();
  expect(evidence).toHaveBeenCalledWith(SID, [M(5)]);
  if (found !== 'unknown') expect(native).toHaveBeenCalledWith(SID);
  expect(mailbox.isIsolated(SID)).toBe(false);
  expect(mailbox.ownerHeld(SID)).toBe(true);
  expect(f.starts()).toHaveLength(0);
  expect(mailbox.messageState(SID, M(5))).toBe(found === 'present' ? 'confirmed' : found === 'absent' ? 'pending' : 'unknown');
  const ordinary = { sessionId: SID, messageId: M(6), text: '普通投递', mode: 'next' as const };
  await expect(mailbox.accept(ordinary)).rejects.toThrow();
  if (found === 'absent') {
    expect(mailbox.takeOwner(SID, () => false)).toBe(false);
    expect(mailbox.ownerHeld(SID)).toBe(true);
    expect(mailbox.takeOwner(SID, (id, text) => id === M(5) && text === '断电')).toBe(true);
    expect(mailbox.ownerHeld(SID)).toBe(false);
    await expect(mailbox.accept(ordinary)).rejects.toThrow();
    await expect(mailbox.acceptOwner({ ...ordinary, source: 'system' })).rejects.toThrow();
    await until(() => f.received().length === 1);
    expect(f.received()).toEqual(['断电']);
  }
});

it.each([0, 1])('此前 %i 轮，历史里没有这条：自动放回队列并只发一次', async before => {
  const h = await recover(await crashOnSend(before));
  await until(() => f.received().length === 1);
  await settled(h);
  expect(f.received()).toEqual(['断电']);
  expect(f.starts().at(-1)?.resume).toBe(before > 0);
  expect(h.stop).toBeNull();
  expect(h.store.receipts.pendingSessions()).toEqual([]);
});

it.each([0, 1])('此前 %i 轮，历史里已有这条：续跑中断回合，不重发原文', async before => {
  const home = await crashOnSend(before);
  append(home, userRow(M(5), '断电'));
  const h = await recover(home);
  await until(() => f.received().length === 1);
  await settled(h);
  expect(f.received()).toHaveLength(1);
  expect(f.received()[0]).not.toBe('断电');
  expect(f.received()[0]).not.toContain('原文如下');
  expect(f.starts().at(-1)?.resume).toBe(true);
  expect(h.stop).toBeNull();
});

it.each(['resend', 'discard'] as const)('历史压缩过，查不清：停下等用户选 %s，之后的消息按序发出', async action => {
  const home = await crashOnSend(1);
  append(home, boundary);
  const h = await recover(home);
  await until(() => h.stop?.undelivered);
  expect(h.stop).toMatchObject({ state: 'stopped', undelivered: M(5) });
  h.send('后来一', M(6));
  h.send('后来二', M(7));
  // 未决和后项都由信箱持有，不再从暂存区搬进空闲实例。
  await until(() => h.dual.local.mailbox.messageState(SID, M(7)) === 'pending');
  await h.dual.local.mailbox.whenIdle(SID);
  expect(h.dual.local.mailbox.messageState(SID, M(5))).toBe('unknown');
  expect(h.dual.local.mailbox.messageState(SID, M(6))).toBe('pending');
  expect(h.dual.hasOwner(SID)).toBe(false);
  expect(h.manager['runners'].has(SID)).toBe(false);
  expect(h.stop?.undelivered).toBe(M(5));
  expect(f.received()).toEqual([]);
  await expect(choose(h, action, M(6))).rejects.toThrow('已处理');
  await choose(h, action);
  await until(() => f.received().join().includes('后来二'));
  await settled(h);
  expect(f.received()).toEqual([...(action === 'resend' ? ['断电'] : []), '后来一', '后来二']);
  expect(h.stop).toBeNull();
  await expect(choose(h, action)).rejects.toThrow('已处理');
});

// 走用户受理入口；夹具的 send 直调 sendInternal，不经过取消续跑。
const userSend = (h: Host, n: number) => h.manager['send']({ send() {} } as never, {
  t: 'send', isNew: false, sessionId: SID, cwd: h.cwd, config: CONFIG, text: `后来${n}`, id: M(n), mode: 'later',
});

async function checking() {
  const h = f.boot(await crashOnSend(1));
  let finish!: (result: 'present' | 'absent' | 'unknown') => void;
  const lookup = vi.spyOn(h.dual.local, 'evidence').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await h.manager.coordinator.recovery.startRecovery();
  expect(lookup).toHaveBeenCalledOnce();
  return { h, finish };
}

it.each(['resend', 'discard'] as const)('核对期间用户发来新消息，查不清等用户选 %s，队尾恰好各投一次', async action => {
  const { h, finish } = await checking();
  await userSend(h, 6);
  finish('unknown');
  await until(() => !h.manager['retrying'].has(SID));
  expect(h.stop?.undelivered).toBe(M(5));
  await userSend(h, 7);
  expect(h.stop?.undelivered).toBe(M(5));
  expect(f.received()).toEqual([]);
  await choose(h, action);
  await settled(h);
  expect(f.received()).toEqual([...(action === 'resend' ? ['断电'] : []), '后来6', '后来7']);
});

it.each(['present', 'absent'] as const)('核对期间连发两条，证据 %s：不自动续跑，按序投递', async result => {
  const { h, finish } = await checking();
  await userSend(h, 6);
  await userSend(h, 7);
  finish(result);
  await until(() => !h.manager['retrying'].has(SID));
  expect(h.stop).toBeNull();
  expect(h.dual.local.mailbox.hasBlockedDelivery(SID)).toBe(false);
  if (result === 'present') expect(h.store.receipts.stateOf(SID, M(5))?.state).toBe('confirmed');
  await settled(h);
  expect(f.received()).toEqual([...(result === 'absent' ? ['断电'] : []), '后来6', '后来7']);
});

it.each(['停止记录', '停止', '换号', '交接', '排空'] as const)('核对中发生%s：保留用户选择入口', async event => {
  const { h, finish } = await checking();
  const { manager } = h;
  if (event === '停止记录') h.stops.set(SID, { kind: 'interrupted', reason: '变化', state: 'stopped', attempts: 0, at: Date.now() });
  if (event === '停止') expect(manager.interruptSession(SID)).toBe(true);
  if (event === '换号') await expect(manager.switchSessionAccount(SID, 'b', { force: true })).resolves.toMatchObject({ code: 409, error: expect.stringContaining('尚未确认') });
  if (event === '交接') await expect(manager.startHandoff(SID, { organize: { ...CONFIG, account: 'a' }, target: { ...CONFIG, account: 'b' } })).resolves.toMatchObject({ code: 409, error: expect.stringContaining('尚未确认') });
  if (event === '排空') {
    manager.coordinator.setHoldForRestart(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  }
  finish(event === '停止' || event === '停止记录' ? 'absent' : 'unknown');
  if (event === '排空') {
    await vi.advanceTimersByTimeAsync(0);
    const blocked = vi.spyOn(h.store.receipts, 'blocked');
    await vi.advanceTimersByTimeAsync(3000);
    expect(blocked).not.toHaveBeenCalled();
    expect(h.dual.local.evidence).toHaveBeenCalledOnce();
    expect(h.stop).toBeNull();
    vi.mocked(h.dual.local.evidence).mockResolvedValueOnce('unknown');
    manager.coordinator.cancelDrainSessions();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.stop?.undelivered).toBe(M(5));
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.dual.local.evidence).toHaveBeenCalledTimes(2);
  } else await until(() => !manager['retrying'].has(SID));
  expect(h.stop?.undelivered).toBe(M(5));
  expect(f.received()).toEqual([]);
  expect(manager['runners'].has(SID)).toBe(false);
});

it.each(['删除', '永久删除中', '遗忘', '关停'] as const)('核对中%s：迟到的结果不改停止记录、不碰引擎', async event => {
  const { h, finish } = await checking();
  const { manager } = h;
  const acquire = vi.spyOn(manager as never, 'recoveryRunner');
  const write = vi.spyOn(h.stops, 'set');
  if (event === '删除') h.state.state.deleted[SID] = { at: Date.now() } as never;
  if (event === '永久删除中') {
    await expect(manager.preparePurge([SID])).rejects.toThrow(/无法永久删除/);
    manager['purging'].add(SID);
  }
  if (event === '遗忘') manager.coordinator.forget(SID);
  if (event === '关停') await manager.shutdown();

  finish('absent');
  await until(() => !manager['retrying'].has(SID));
  expect(acquire).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(manager.coordinator.recovery.busy(SID)).toBe(false);
});

it.each(['查询前', '查询中'] as const)('%s换绑：不按新账号查历史或重发，未决原件交用户选择', async when => {
  const h = f.boot(await crashOnSend(1));
  const acquire = vi.spyOn(h.manager as never, 'recoveryRunner');
  let finish!: () => void;
  const lookup = vi.spyOn(h.dual.local, 'evidence').mockImplementation(() => new Promise(resolve => { finish = () => resolve('absent'); }));
  if (when === '查询前') h.bindAccount(SID, 'b');
  await h.manager.coordinator.recovery.startRecovery();
  if (when === '查询中') {
    h.bindAccount(SID, 'b');
    finish();
  }
  expect(lookup).toHaveBeenCalledTimes(when === '查询前' ? 0 : 1);
  await until(() => !h.manager.coordinator.recovery.busy(SID));
  expect(h.stop?.undelivered).toBe(M(5));
  expect(acquire).not.toHaveBeenCalled();
  expect(f.received()).toEqual([]);
});

it('业务账号缺失时可补齐引擎原账号，不作换绑处理', async () => {
  const h = f.boot(await crashOnSend(1));
  h.sessionStore.unbind(SID, 'account');
  let finish!: () => void;
  vi.spyOn(h.dual.local, 'evidence').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('absent'); }));
  await h.manager.coordinator.recovery.startRecovery();
  expect(h.sessionStore.binding(SID).accountId).toBeUndefined();
  expect(h.store.get(SID)?.account.accountId).toBe('a');
  h.bindAccount(SID, 'a');
  finish();
  await until(() => !h.manager.coordinator.recovery.busy(SID));
  expect(h.stop).toBeNull();
  await settled(h);
  expect(f.received()).toEqual(['断电']);
});

it('错峰到点前收到新消息，仍核对原回执', async () => {
  const h = f.boot(await crashOnSend(1));
  const receipts = h.store.receipts;
  const first = M(1);
  const row = h.store.get(SID)!;
  h.store.save({ ...row, sessionId: first, native: undefined });
  const item = { messageId: M(2), content: [{ type: 'text' as const, text: '占位' }], mode: 'queue' as const, at: 1 };
  h.store.enqueue(first, item);
  expect(receipts.reserve(first, 'first', [item])).toBeTruthy();
  expect(receipts.pendingSessions().map(r => r.sessionId)).toEqual([first, SID]);
  const lookup = vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  await h.manager.coordinator.recovery.startRecovery();
  expect(h.manager.coordinator.recovery.hasPendingResume(SID)).toBe(true);
  await userSend(h, 6);
  expect(h.manager.coordinator.recovery.hasPendingResume(SID)).toBe(true);
  await until(() => h.stop?.undelivered);
  expect(lookup).toHaveBeenCalledWith(SID, [M(5)]);
  expect(h.stop?.undelivered).toBe(M(5));
});

it.each([
  ['新消息', 'absent'],
  ['停止记录', 'absent'],
  // 已送达时留着没跑完的回合，停止记录要挡住它的续跑。
  ['停止记录', 'present'],
  ['换绑', 'absent'],
] as const)('结清最后一条的同时发生%s（证据 %s）：核对收尾后队列有人放行', async (event, evidence) => {
  const h = f.boot(await crashOnSend(1));
  if (event === '新消息') h.stops.set(SID, { kind: 'interrupted', reason: '旧记录', state: 'stopped', attempts: 0, at: Date.now() });
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue(evidence);
  const release = vi.spyOn(h.manager.coordinator.recovery, 'releaseRecovery');
  const acquire = h.manager['recoveryRunner'].bind(h.manager);
  vi.spyOn(h.manager as never, 'recoveryRunner').mockImplementation(((...args: Parameters<typeof acquire>) => {
    const runner = acquire(...args);
    const settle = runner.settleUnknown.bind(runner);
    vi.spyOn(runner, 'settleUnknown').mockImplementation(async (...choice) => {
      const result = await settle(...choice);
      if (event === '新消息') await userSend(h, 6);
      if (event === '停止记录') h.stops.set(SID, { kind: 'interrupted', reason: '用户停止', state: 'stopped', attempts: 0, at: Date.now() });
      if (event === '换绑') h.bindAccount(SID, 'b');
      release.mockClear();
      return result;
    });
    return runner;
  }) as never);
  await h.manager.coordinator.recovery.startRecovery();
  await until(() => release.mock.calls.length > 0);
  await until(() => !h.manager.coordinator.recovery.busy(SID));
  if (event === '停止记录') {
    if (evidence === 'present') expect(h.store.inflightTurnId(SID)).toBeTruthy();
    await until(() => h.manager['runners'].get(SID)?.status === 'idle');
    expect(h.stop?.reason).toBe('用户停止');
    expect(f.received()).toEqual([]);
    return;
  }
  expect(h.stop).toBeNull();
  expect(h.dual.local.mailbox.hasBlockedDelivery(SID)).toBe(false);
  // 只改业务绑定时引擎行仍是原账号，原件留在队列，等正式换号或下次发送对齐后再投。
  if (event === '换绑') return;
  await settled(h);
  expect(f.received()).toEqual(['断电', '后来6']);
});

it.each(['写入前', '写入后', '写入后又排空', '写入后又换号'] as const)('结清%s用户点停止：不留失效的选择入口，队尾按序放行', async when => {
  const { h, finish } = await checking();
  await userSend(h, 6);
  const { mailbox } = h.dual.local;
  const resolve = mailbox.resolve.bind(mailbox);
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  let reached = false;
  const hold = () => { reached = true; return gate; };
  vi.spyOn(mailbox, 'resolve').mockImplementationOnce(async (...args) => {
    if (when === '写入前') await hold();
    const result = await resolve(...args);
    if (when !== '写入前') await hold();
    return result;
  });
  finish('absent');
  await until(() => reached);
  if (when === '写入后又排空') h.manager.coordinator.setHoldForRestart(true);
  // 换号结束不会主动唤醒核对，只能靠核对自己等到占用结束。
  const switches = h.manager['activeAccountSwitches'];
  if (when === '写入后又换号') switches.set(SID, { committed: false } as never);
  const stop = () => h.manager.handle({ send() {} } as never, { t: 'interrupt', sessionId: SID });
  stop();
  release();
  await until(() => !h.manager['retrying'].has(SID));
  if (when === '写入后又排空') {
    // 已结清但被占用时再停一次，仍须有人等占用结束。
    stop();
    expect(f.received()).toEqual([]);
    h.manager.coordinator.cancelDrainSessions();
  }
  if (when === '写入后又换号') {
    expect(f.received()).toEqual([]);
    switches.delete(SID);
  }
  await until(() => f.received().length === 2, '队尾没有放行');
  await settled(h);
  expect(f.received()).toEqual(['断电', '后来6']);
  expect(h.stop).toBeNull();
});

it('还有另一批未决时停止：不再往下查证或重发，剩下的交用户选', async () => {
  const { h, finish } = await checking();
  await userSend(h, 6);
  const { mailbox } = h.dual.local;
  const resolve = mailbox.resolve.bind(mailbox);
  vi.spyOn(mailbox, 'resolve').mockImplementationOnce(async (...args) => {
    const result = await resolve(...args);
    const next = h.store.pending(SID, true).find(q => q.messageId === M(6))!;
    const row = h.store.get(SID)!;
    const binding = JSON.stringify([accountKey(row.account), row.cwd]);
    expect(h.store.receipts.reserve(SID, '另一批', [next], 'prompt', { binding })).toBeTruthy();
    h.manager.handle({ send() {} } as never, { t: 'interrupt', sessionId: SID });
    return result;
  });
  finish('absent');
  await until(() => !h.manager['retrying'].has(SID) && !h.manager.coordinator.recovery.busy(SID));
  expect(h.dual.local.evidence).toHaveBeenCalledOnce();
  expect(h.stop?.undelivered).toBe(M(6));
  expect(f.received()).toEqual([]);
});

it('证据查询异常不丢失选择入口', async () => {
  const h = f.boot(await crashOnSend(1));
  vi.spyOn(h.dual.local, 'evidence').mockRejectedValueOnce(new Error('历史读取失败'));
  await h.manager.coordinator.recovery.startRecovery();
  await until(() => !h.manager.coordinator.recovery.busy(SID));
  expect(h.stop?.undelivered).toBe(M(5));
  expect(h.manager['retrying'].has(SID)).toBe(false);
});

it('未决停止记录重启后仍在，仍可选择', async () => {
  const home = await crashOnSend(1);
  append(home, boundary);
  const first = await recover(home);
  await until(() => first.stop?.undelivered);
  await first.state.idle(); // 停止记录是异步写盘的
  const again = f.crash();
  await first.close();
  const h = f.boot(again);
  expect(h.stop?.undelivered).toBe(M(5));
  h.manager.coordinator.recovery.startRecovery();
  await until(() => !h.manager.coordinator.recovery.hasPendingResume(SID) && h.stop?.undelivered);
  expect(f.received()).toEqual([]);
  await choose(h, 'resend');
  await until(() => f.received().length === 1);
  await settled(h);
  expect(f.received()).toEqual(['断电']);
});

it.each([
  [false, false], [true, false], [false, true], [true, true],
])('首条消息断电，引擎编号已记=%s、历史文件已有=%s：都能继续', async (native, file) => {
  const home = await crashOnSend(0);
  const store = new Store(f.databaseOf(home));
  const row = store.get(SID)!;
  expect(store.save({ ...row, native: native ? { kind: 'claude', id: SID } : undefined }, row, 'nativeStart')).toBeTruthy();
  store.close();
  if (file) append(home, userRow(M(5), '断电'));
  const h = await recover(home);
  await until(() => f.received().length === 1);
  await settled(h);
  expect(f.starts().at(-1)?.resume).toBe(file);
  expect(f.received()[0] === '断电').toBe(!file);
  expect(h.stop).toBeNull();
});

it('引擎库已确认开轮、引擎历史没落盘：续跑时补上原文', async () => {
  const h = f.boot();
  h.send('第1', M(1), true);
  await until(() => f.received().length === 1);
  await settled(h);
  h.send('断电 HOLD', M(5));
  await until(() => [...h.store.inflight()].length && f.received().length === 2);
  const home = f.crash();
  await h.close();
  f.clear();
  const file = f.historyOf(home);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter(l => l && !l.includes(M(5)) && !l.includes('断电 HOLD')).join('\n') + '\n');
  const next = await recover(home);
  await until(() => f.received().length === 1);
  expect(f.received()[0]).toContain('原文如下：\n断电 HOLD');
});

it('暂存后断电的几条按原序补发，重启后新发的排在后面', async () => {
  const h = f.boot();
  h.send('第1', M(1), true);
  await until(() => f.received().length === 1);
  await settled(h);
  const copy = f.crashAt(h.dual.local.mailbox, 'accept', { nth: 3 });
  h.send('一', M(5)); h.send('二', M(6)); h.send('三', M(7));
  const home = await copy;
  await h.close();
  f.clear();
  const next = f.boot(home);
  next.manager.coordinator.recovery.startRecovery();
  next.send('四', M(8));
  await until(() => f.received().length === 4);
  await settled(next);
  expect(f.received()).toEqual(['一', '二', '三', '四']);
});

it.each([true, false])('插话未决，历史里%s：不重复投递', async present => {
  const h = f.boot();
  h.send('HOLD', M(1), true);
  await until(() => f.received().length === 1 && h.manager['runners'].get(SID)?.status === 'running');
  const copy = f.crashAt(h.store.receipts, 'reserve');
  h.manager['sendInternal'](SID, h.cwd, '插一句', h.manager['runners'].get(SID)!.config, { msgId: M(5), mode: 'next' });
  const home = await copy;
  await h.close();
  f.clear();
  if (present) append(home, { type: 'attachment', uuid: M(8), sessionId: SID, attachment: { source_uuid: M(5), prompt: '插一句' } });
  const next = await recover(home);
  await until(() => f.received().length);
  await settled(next);
  // 没送达的插话并入续跑的这一轮。
  expect(f.received().join('\n').split('插一句')).toHaveLength(present ? 1 : 2);
  expect(f.received().join()).not.toContain('HOLD');
  expect(next.stop).toBeNull();
});

it('卡片答复后补发暂存消息', async () => {
  const h = f.boot();
  h.send('第1', M(1), true);
  await until(() => f.received().length === 1);
  await settled(h);
  const release = vi.spyOn(h.dual.local.mailbox, 'allowSession');
  const runner = h.manager['runners'].get(SID)!;
  vi.spyOn(runner, 'reply').mockReturnValue(true);
  const sent: { t: string }[] = [];
  await h.manager['promptReply']?.({ send: (m: { t: string }) => sent.push(m) } as never,
    { t: 'prompt.reply', sessionId: SID, id: 'card', reply: { kind: 'skip' } } as never);
  expect(release).toHaveBeenCalledWith(SID, 'recovery');
});
