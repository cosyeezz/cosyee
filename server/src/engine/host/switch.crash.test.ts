// 换号：断电后绑定以引擎会话行为准，被打断的回合续跑一次，排队消息不丢、不重、不乱序。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffPref } from '@cosyee/shared';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

const A = 'acca';
const B = 'accb';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => {
  f = crashFixture('claude', undefined, {
    accounts: [
      { id: A, label: 'A', placement: 'host' },
      { id: B, label: 'B', placement: 'host' },
    ],
  });
});
afterEach(async c => { if (c.task.result?.state === 'fail') console.log(JSON.stringify(f.dump(), null, 1).slice(0, 12_000)); await f.dispose(); });

const M = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
const log = () => f.received().map(text => text.replace(/^.*从中断处继续。(?:\s*)/s, '续跑'));
const idle = (h: Host) => until(() => !h.dual.local.mailbox.hasOutstanding(SID)
  && h.manager['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
const account = (h: Host) => h.store.get(SID)!.account.accountId;
const bound = (h: Host) => h.manager['accounts']!.boundAccount!(SID) ?? A;
const swap = (h: Host, to = B, force = true) => h.manager.switchSessionAccount(SID, to, { force });
async function hello() {
  const h = f.boot();
  h.send('你好', M(1), true);
  await until(() => log().length === 1);
  await idle(h);
  return h;
}
/** 正在跑一轮，后面排着两条 */
async function busy(text = 'HOLD 进行中') {
  const h = await hello();
  h.send(text, M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  h.send('排队乙', M(4));
  await until(() => h.dual.local.mailbox.queue(SID).length === 2);
  return h;
}
async function settled(h: Host, to: string, first = 'HOLD 进行中') {
  await until(() => !h.store.intents('switch').length, '意图没有结清');
  await until(() => log().at(-1)!.includes('排队乙'), '排队消息没有发出');
  await idle(h);
  // 续跑说明和排队消息可以并成一条，也可以分开发
  expect(log().slice(0, 2)).toEqual(['你好', first]);
  expect(log().slice(2).join('').replace(/\s/g, '')).toBe('续跑排队甲排队乙');
  expect([account(h), bound(h)]).toEqual([to, to]);
  expect(h.stop).toBeNull();
  h.send('之后再聊');
  await until(() => log().at(-1) === '之后再聊');
  await idle(h);
  expect(log().slice(2).join('').replace(/\s/g, '')).toBe('续跑排队甲排队乙之后再聊');
  expect(f.starts().at(-1)).toMatchObject({ account: to === B ? `claude-${B}` : 'claude', resume: true });
}

it('额度重置自动换号拿不到原账号租约时不排空也不改绑', async () => {
  const h = await hello();
  h.sessionStore.bind(SID, { engine: 'claude', accountId: A });
  h.stops.set(SID, { kind: 'rate_limit', reason: '额度不足', attempts: 0, state: 'waiting', at: Date.now(), onReset: 'switch' });
  const release = vi.fn();
  Object.assign(h.manager, { useAccount: ({ id }: { id: string }) => id === B ? { release } : null });
  const drain = vi.spyOn(h.manager.coordinator, 'drainSession');
  const result = await h.manager.switchSessionAccount(SID, B, { run: true });
  expect(drain).not.toHaveBeenCalled();
  expect(result).toMatchObject({ ok: false, code: 409, error: '会话账号不可用，请重新选择账号' });
  expect(release).toHaveBeenCalledOnce();
  expect([account(h), bound(h)]).toEqual([A, A]);
});

it('换号排空期间出现未确认投递时保留原件并拒绝迁移', async () => {
  const h = await hello();
  const coordinator = h.manager.coordinator;
  const drain = coordinator.drainSession.bind(coordinator);
  const item = { messageId: M(2), content: [{ type: 'text' as const, text: '待确认' }], mode: 'queue' as const, at: Date.now() };
  vi.spyOn(coordinator, 'drainSession').mockImplementationOnce(async (...params) => {
    const outcome = await drain(...params);
    h.store.enqueue(SID, item);
    h.store.receipts.reserve(SID, 'attempt', [item]);
    h.stops.set(SID, { kind: 'fatal', reason: '未确认', attempts: 0, state: 'stopped', at: Date.now(), undelivered: item.messageId });
    return outcome;
  });
  expect(await swap(h, B, false)).toMatchObject({ ok: false, code: 409, error: '上次投递尚未确认，暂时无法切换账号' });
  expect(h.dual.local.mailbox.entries(SID)).toMatchObject([{ id: item.messageId, state: 'unknown' }]);
  expect([account(h), bound(h)]).toEqual([A, A]);
  expect(h.store.intents('switch', SID)).toEqual([]);
});

it('排空完成后等待原生压缩时取消换号返回已取消而非迁移失败', async () => {
  const h = await hello();
  const m = h.manager;
  m['compression'].apply(SID, { phase: 'compact', origin: 'native', startedAt: Date.now() });
  const result = swap(h, B, false);
  await until(() => !!m['activeAccountSwitches'].get(SID)?.wakeCompact);
  expect(m.cancelSessionSwitch(SID)).toBe(true);
  expect(await result).toMatchObject({ ok: false, code: 409, error: '已取消切换' });
  expect([account(h), bound(h)]).toEqual([A, A]);
  expect(h.store.intents('switch', SID)).toEqual([]);
  expect(m.coordinator.isDraining(SID)).toBe(false);
});

it('真实排空后账号复验失败，立即断电重启也没有残留换号意图', async () => {
  const h = await hello();
  const accounts = h.manager['accounts']!;
  const validate = accounts.validateTarget!.bind(accounts);
  accounts.validateTarget = target => h.store.intents('switch', SID)[0]?.step === 'drain'
    ? { ok: false, code: 404, error: '账号不存在' } : validate(target);
  expect(await swap(h, B, false)).toMatchObject({ ok: false, code: 410 });
  const copy = f.crash();
  await h.close();
  const next = f.boot(copy);
  expect(next.store.intents('switch')).toEqual([]);
  await next.manager.coordinator.recovery.startRecovery();
  expect([account(next), bound(next)]).toEqual([A, A]);
  expect(next.manager.coordinator.occupants(SID)).not.toContain('switch-account');
});

it.each(['stopAccounts', 'resetAll'] as const)('原生压缩等待中 %s 清除进度，换号收尾并放行新消息', async action => {
  const h = await hello();
  const m = h.manager;
  m['compression'].apply(SID, { phase: 'compact', origin: 'native', startedAt: Date.now() });
  const result = swap(h, B, false);
  await until(() => !!m['activeAccountSwitches'].get(SID)?.wakeCompact);
  h.send('下一条', M(2));
  if (action === 'resetAll') await m.resetAll(3000);
  else await m.stopAccounts(() => true, 3000);
  await until(() => !m['activeAccountSwitches'].has(SID), '清除压缩后换号仍未结束');
  expect(await result).toHaveProperty('ok');
  expect(h.dual.local.mailbox.holdReasons(SID)).toEqual([]);
  await until(() => log().includes('下一条'));
});

it('额度压缩切出和切回时只占用额度压缩，不重复占用手动换号', async () => {
  const h = await hello();
  h.stops.set(SID, { kind: 'rate_limit', reason: '额度不足', cwd: h.cwd, attempts: 0, state: 'waiting', at: Date.now() });
  const moves: { to: string; held: ReturnType<typeof h.manager.coordinator.occupants> }[] = [];
  const move = h.dual.switchAccount.bind(h.dual);
  vi.spyOn(h.dual, 'switchAccount').mockImplementation((id, from, to, recorded) => {
    moves.push({ to, held: h.manager.coordinator.occupants(id) });
    return move(id, from, to, recorded);
  });
  const task = h.manager['executeQuotaCompact'](SID, h.stop!, { account: B, model: 'sonnet' });
  await until(() => f.received().includes('/compact'));
  // 临时账号上的强度已变化，切回时应只写一次完整原配置。
  h.sessionStore.setConfig(SID, { ...CONFIG, effort: 'high' });
  const writes = vi.spyOn(h.sessionStore, 'setConfig');
  f.release();
  expect(await task).toEqual({ ok: true });
  expect(moves).toEqual([{ to: B, held: ['quota-compact'] }, { to: A, held: ['quota-compact'] }]);
  expect(writes.mock.calls.filter(([id]) => id === SID)).toEqual([[SID, CONFIG]]);
});

it('目标绑定写入后，等待落盘完成才清除迁移意图', async () => {
  const h = await hello();
  const flush = h.state.idle.bind(h.state);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  const pause = vi.spyOn(h.state, 'idle').mockImplementation(async () => {
    if (bound(h) === B) {
      reached();
      await gate;
    }
    await flush();
  });
  const result = swap(h, B, false);
  try {
    expect(await Promise.race([waiting.then(() => '写盘中'), result.then(() => '已结束')])).toBe('写盘中');
    expect(h.store.intents('switch', SID)[0]?.step).toBe('migrate');
    expect(h.manager.cancelSessionSwitch(SID)).toBe(false);
    const recovery = h.manager.coordinator.recovery;
    recovery.answeredPrompts.set(SID, 'answered-during-switch');
    recovery.releaseRecovery(SID);
    expect(recovery.answeredPrompts.has(SID)).toBe(true);
  } finally {
    pause.mockRestore();
    release();
    await result;
  }
  expect(await result).toEqual({ ok: true });
  expect(h.manager.coordinator.recovery.answeredPrompts.has(SID)).toBe(false);
  expect(h.store.intents('switch', SID)).toEqual([]);
});

it('空闲会话：换完用新账号接着聊', async () => {
  const h = await hello();
  expect(await swap(h, B, false)).toEqual({ ok: true });
  expect([account(h), bound(h)]).toEqual([B, B]);
  expect(h.store.intents('switch')).toEqual([]);
  h.send('继续', M(2));
  await until(() => log().length === 2);
  await idle(h);
  expect(f.starts().map(t => t.account)).toEqual(['claude', `claude-${B}`]);
});

it('换号意图恢复按引擎行绑定，只有目标已提交才回填模型和强度', async () => {
  const h = await hello();
  h.store.intent(SID, 'switch', 'migrate', { from: B, target: A, model: 'opus', effort: 'high' });
  const copy = f.crash();
  await h.close();
  const next = f.boot(copy);
  next.sessionStore.bind(SID, { engine: 'claude', accountId: B });
  await next.manager.coordinator.recovery.startRecovery();
  await until(() => !next.store.intents('switch').length);
  expect(bound(next)).toBe(A);
  expect(next.sessionStore.configOf(SID)).toMatchObject({ model: 'opus', effort: 'high' });
  expect(next.manager).not.toHaveProperty('finishSwitchIntent');
});

it('有回合在跑、有排队：停下换号，续跑后按原序发排队消息', async () => {
  const h = await busy();
  expect(await swap(h)).toEqual({ ok: true });
  await settled(h, B);
});

async function snapshot(copy: Promise<string>, result: ReturnType<typeof swap>) {
  const dir = await Promise.race([copy, result.then(() => null)]);
  expect(dir, '换号结束前未到达断电点').not.toBeNull();
  return dir!;
}

it.each([
  ['换号暂扣已落库、意图还未记下', 'intent', 1, true, A],
  ['意图刚记下', 'intent', 1, false, A],
  ['已停下、还没迁移', 'intent', 2, true, A],
  ['迁移刚开始', 'intent', 2, false, A],
  ['会话行已换、绑定没写', 'bind', 1, true, B],
  ['绑定已写、意图没销', 'finishIntent', 1, true, B],
  ['意图已销、还没续跑', 'resume', 1, true, B],
] as const)('%s时断电：重启后两边绑定一致，续跑一次，排队消息按原序发出', async (_name, at, nth, before, to) => {
  const h = await busy();
  const copy = at === 'bind' ? f.crashAt(h.sessionStore, 'bind', { before, nth })
    : at === 'resume' ? f.crashAt(h.manager.coordinator.recovery, 'resumeSession', { before, nth }) : f.crashAt(h.store, at, { before, nth });
  const home = await snapshot(copy, swap(h));
  await h.close();
  f.keep(2);
  const next = f.boot(home);
  if (at === 'intent' && nth === 2 && !before) expect(next.store.intents('switch', SID)[0]?.step).toBe('migrate');
  next.recover();
  await settled(next, to);
});

it('换号失败要退回时断电：重启后仍在原账号，续跑一次', async () => {
  const h = await busy();
  const bind = h.sessionStore.bind.bind(h.sessionStore);
  h.sessionStore.bind = (id, input) => { if (input.accountId === B) throw new Error('写不进去'); bind(id, input); };
  const copy = f.crashAt(h.store, 'intent', { nth: 3 });
  const result = swap(h);
  const home = await snapshot(copy, result);
  expect(await result).toMatchObject({ ok: false, code: 409 });
  expect([account(h), bound(h)]).toEqual([A, A]);
  await h.close();
  f.keep(2);
  const next = f.boot(home);
  expect(next.store.intents('switch', SID)[0]!.step).toBe('rollback');
  next.recover();
  await settled(next, account(next));
});

it.each(['引擎行', '会话绑定'])('排空已解除后销意图失败，%s回滚又失败，仍暂扣会话等待核对', async failed => {
  const h = await hello();
  h.sessionStore.bind(SID, { engine: 'claude', accountId: A });
  const coordinator = h.manager.coordinator;
  let released = false;
  vi.spyOn(h.store, 'finishIntent').mockImplementationOnce(() => {
    released = !coordinator.isDraining(SID);
    throw new Error('销意图失败');
  });
  if (failed === '引擎行') {
    const move = h.dual.switchAccount.bind(h.dual);
    vi.spyOn(h.dual, 'switchAccount').mockImplementation((id, from, to, recorded) => {
      if (to === A) throw new Error('引擎行还原失败');
      return move(id, from, to, recorded);
    });
  } else {
    const bind = h.sessionStore.bind.bind(h.sessionStore);
    h.sessionStore.bind = (id, input) => {
      if (input.accountId === A) throw new Error('绑定还原失败');
      bind(id, input);
    };
  }
  expect(await swap(h)).toMatchObject({ ok: false, code: 409, error: expect.stringContaining('已暂停会话') });
  expect(released).toBe(true);
  expect([account(h), bound(h)]).toEqual([failed === '引擎行' ? B : A, B]);
  expect(h.store.intents('switch', SID)[0]?.step).toBe('rollback');
  expect(h.dual.local.mailbox.holdReasons(SID)).toContain('switch');
  expect(coordinator.isDraining(SID)).toBe(true);
});

it('换号失败：留在原账号，停下的回合不续跑，排队消息照常发出', async () => {
  const h = await busy();
  const bind = h.sessionStore.bind.bind(h.sessionStore);
  h.sessionStore.bind = (id, input) => { if (input.accountId === B) throw new Error('写不进去'); bind(id, input); };
  expect(await swap(h)).toMatchObject({ ok: false, code: 409 });
  await until(() => log().at(-1)!.includes('排队乙'));
  await idle(h);
  expect(log().join('').replace(/\s/g, '')).toBe('你好HOLD进行中排队甲排队乙');
  expect([account(h), bound(h)]).toEqual([A, A]);
  await until(() => !h.store.intents('switch').length, '意图没有结清');
  expect([...h.store.inflight()]).toEqual([]);
});

/** 界面正在查上下文用量，暂扣排队的命令排在它后面，会话关闭前来不及执行 */
const querying = (h: Host) => { void h.manager['runners'].get(SID)!.request('get_context_usage').catch(() => {}); };

it('暂扣还没执行会话就关闭，换号又失败：排队消息照常发出', async () => {
  const h = await busy();
  const bind = h.sessionStore.bind.bind(h.sessionStore);
  h.sessionStore.bind = (id, input) => { if (input.accountId === B) throw new Error('写不进去'); bind(id, input); };
  querying(h);
  expect(await swap(h)).toMatchObject({ ok: false, code: 409 });
  await until(() => log().at(-1)!.includes('排队乙'), '排队消息没有发出');
  await idle(h);
  expect(log().join('').replace(/\s/g, '')).toBe('你好HOLD进行中排队甲排队乙');
  expect([account(h), bound(h)]).toEqual([A, A]);
  expect([...h.store.inflight()]).toEqual([]);
});

it('暂扣还没执行会话就关闭，换号成功：续跑一次，排队消息按原序发出', async () => {
  const h = await busy();
  querying(h);
  expect(await swap(h)).toEqual({ ok: true });
  await settled(h, B);
});

it.each(['取消', '强制'])('等待工具时重复换号再%s：同一个结果且只有一个终态', async mode => {
  const h = await busy('TOOL 进行中');
  await until(() => h.manager['runners'].get(SID)?.phaseToolUseId);
  const events = vi.spyOn(h.manager, 'emitAccountSwitch');
  const start = performance.now();
  const first = swap(h, B, false);
  expect(events.mock.calls[0]?.[0].state).toBe('waiting');
  expect(performance.now() - start).toBeLessThan(100);
  const second = swap(h, B, false);
  expect(second).toBe(first);
  if (mode === '取消') expect(h.manager.cancelSessionSwitch(SID)).toBe(true);
  else expect(h.manager.forceSessionSwitch(SID)).toBe(true);
  expect(await first).toMatchObject({ ok: mode === '强制' });
  expect(events.mock.calls.map(([e]) => e.state)).toEqual(['waiting', mode === '取消' ? 'cancelled' : 'done']);
  f.release();
});

it('已受理的换号请求重叠：异目标拒绝，同目标合并并升级为强制', async () => {
  const h = await hello();
  const events = vi.spyOn(h.manager, 'emitAccountSwitch');
  const accepted = (account: string, force = false) => h.manager.coordinator.run(
    { type: 'switch-account', sessionId: SID, account, force }, { by: 'user' }, { accepted: true });
  const first = accepted(B);
  const other = accepted(A);
  const joined = accepted(B, true);
  expect(joined).toBe(first);
  expect(await other).toMatchObject({ ok: false, code: 409 });
  expect(await first).toEqual({ ok: true });
  expect(events.mock.calls.map(([event]) => event)).toMatchObject([
    { state: 'waiting', to: B }, { state: 'done', to: B, forced: true },
  ]);
});

it('排空前未取得账号租约，只发一次失败', async () => {
  const h = await hello();
  const events = vi.spyOn(h.manager, 'emitAccountSwitch');
  Object.assign(h.manager, { useAccount: () => null });
  expect(await swap(h)).toMatchObject({ ok: false, code: 409 });
  expect(events.mock.calls.map(([e]) => e.state)).toEqual(['waiting', 'failed']);
  expect(h.manager.pendingAccountSwitch(SID)).toBeNull();
});

it('有工具在执行：等工具做完才停，换完续跑', async () => {
  const h = await busy('TOOL 进行中');
  await until(() => h.manager['runners'].get(SID)?.phaseToolUseId);
  const result = swap(h, B, false);
  await new Promise(r => setTimeout(r, 300));
  expect([f.interrupts(), h.manager['activeAccountSwitches'].get(SID)?.stage]).toEqual([0, 'waiting']);
  f.release();
  expect(await result).toEqual({ ok: true });
  await settled(h, B, 'TOOL 进行中');
});

it('等工具时取消：回合照常跑完，排队消息用原账号发', async () => {
  const h = await busy('TOOL 进行中');
  await until(() => h.manager['runners'].get(SID)?.phaseToolUseId);
  const result = swap(h, B, false);
  await until(() => h.manager['activeAccountSwitches'].get(SID)?.stage === 'waiting' && h.manager.coordinator.isDraining(SID));
  expect(h.manager.cancelSessionSwitch(SID)).toBe(true);
  expect(await result).toMatchObject({ ok: false, error: '已取消切换' });
  f.release();
  await new Promise(r => setTimeout(r, 200));
  expect(f.interrupts()).toBe(0);
  f.release();
  await until(() => log().at(-1)!.includes('排队乙'));
  await idle(h);
  expect(log().join('').replace(/\s/g, '')).toBe('你好TOOL进行中排队甲排队乙');
  expect([account(h), bound(h)]).toEqual([A, A]);
  await until(() => !h.store.intents('switch').length, '意图没有结清');
});

it('有卡片没答复：换号后卡片还在，答复后用新账号继续', async () => {
  const h = await hello();
  h.send('ASK 进行中', M(2));
  await until(() => h.manager['hasPendingPrompt'](SID));
  h.send('排队甲', M(3));
  await until(() => h.dual.local.mailbox.queue(SID).length === 1);
  expect(await swap(h, B, false)).toEqual({ ok: true });
  expect([account(h), bound(h)]).toEqual([B, B]);
  expect(h.store.get(SID)!.requests).toHaveLength(1);
  expect(log()).toEqual(['你好', 'ASK 进行中']);
  h.send('不选了，继续', M(5));
  await until(() => log().at(-1)!.includes('不选了'));
  expect(f.starts().at(-1)).toMatchObject({ account: `claude-${B}`, resume: true });
  expect(log().slice(2).join('').replace(/\s/g, '')).toBe('排队甲不选了，继续');
});

it('重启前强行停下的回合：重启后续跑一次，排队消息跟在后面', async () => {
  const h = await busy();
  await h.manager.coordinator.drainSessions({ timeoutMs: 50 });
  await h.close();
  const home = f.crash();
  const next = f.boot(home);
  next.recover();
  await settled(next, A);
});

it('放弃重启：强行停下的回合不续跑，排队消息照常发出', async () => {
  const h = await busy();
  await h.manager.coordinator.drainSessions({ timeoutMs: 50 });
  h.manager.coordinator.cancelDrainSessions();
  await until(() => log().at(-1)!.includes('排队乙'));
  await idle(h);
  expect(log().join('').replace(/\s/g, '')).toBe('你好HOLD进行中排队甲排队乙');
  expect([...h.store.inflight()]).toEqual([]);
});

describe('互斥', () => {
  const PREF: HandoffPref = { target: { account: B, model: 'sonnet', effort: 'low' } };
  const refused = async (work: () => unknown) => {
    try { const result = await work() as { ok?: boolean } | undefined; return result?.ok === false; } catch { return true; }
  };
  const actions = (h: Host): Record<string, () => unknown> => ({
    换号: () => swap(h, B),
    回退: () => h.manager.rewindSession(SID, f.cwd, M(1), CONFIG),
    永久删除: () => h.manager.preparePurge([SID]),
  });
  /** Claude 的分支只复制本地记录，任何时候都放行，且不能碰原会话。 */
  const branch = async (h: Host) => {
    const before = [account(h), bound(h), f.received().length];
    const { sessionId } = await h.manager.fork(SID, f.cwd);
    expect(sessionId).not.toBe(SID);
    expect([account(h), bound(h), f.received().length]).toEqual(before);
  };

  it('换号期间：拒绝回退、永久删除和换到别的账号，分支照常', async () => {
    const h = await busy('TOOL 进行中');
    const first = swap(h, B, false);
    await until(() => h.manager['activeAccountSwitches'].get(SID)?.stage === 'waiting');
    const { 回退, 永久删除 } = actions(h);
    for (const work of [回退!, 永久删除!, () => swap(h, A)]) expect(await refused(work)).toBe(true);
    await branch(h);
    expect(f.rewinds()).toEqual([]);
    f.release();
    expect(await first).toEqual({ ok: true });
    await settled(h, B, 'TOOL 进行中');
  });

  it('交接到另一账号时只占用交接，不换原会话账号', async () => {
    const h = await hello();
    const move = vi.spyOn(h.dual, 'switchAccount');
    const format = h.manager.handoffs.format!;
    const held: ReturnType<typeof h.manager.coordinator.occupants>[] = [];
    h.manager.handoffs.format = (...params) => {
      held.push(h.manager.coordinator.occupants(SID));
      return format(...params);
    };
    await h.manager.startHandoff(SID, PREF);
    await until(() => f.received()[1]?.startsWith('【直接交接】'));
    expect(held).toEqual([['handoff']]);
    expect(move).not.toHaveBeenCalled();
    expect([account(h), bound(h)]).toEqual([A, A]);
    const target = f.starts()[1]!.start!;
    expect(target).not.toBe(SID);
    expect(h.store.get(target)!.account.accountId).toBe(B);
  });

  it('交接期间：拒绝换号、回退、永久删除，分支照常', async () => {
    const h = await hello();
    h.send('TOOL 进行中', M(2));
    await until(() => h.manager['runners'].get(SID)?.phaseToolUseId);
    await h.manager.startHandoff(SID, PREF);
    expect(h.manager.coordinator.occupants(SID)).toContain('handoff');
    for (const work of Object.values(actions(h))) expect(await refused(work)).toBe(true);
    await branch(h);
    expect(f.rewinds()).toEqual([]);
    expect(f.received()).toEqual(['你好', 'TOOL 进行中']);
    expect([account(h), bound(h)]).toEqual([A, A]);
    h.manager.cancelHandoff(SID);
    f.release();
  });

  it('压缩期间：拒绝换号、永久删除，分支照常，压完可以换', async () => {
    const h = await hello();
    h.send('/compact', M(2));
    await until(() => f.received().includes('/compact'));
    const { 换号, 永久删除 } = actions(h);
    for (const work of [换号!, 永久删除!]) expect(await refused(work)).toBe(true);
    await branch(h);
    f.release();
    await until(() => !h.manager['compactFlows'].has(SID));
    await idle(h);
    expect(await 换号!()).toEqual({ ok: true });
    expect([account(h), bound(h)]).toEqual([B, B]);
  });
});

it('空队列开闸先暂扣换号，接管绑定落盘后清除迁移意图', async () => {
  const h = await hello();
  h.store.intent(SID, 'switch', 'migrate', { from: B, target: A });
  const copy = f.crash();
  await h.close();
  const next = f.boot(copy, { manualMailbox: true });
  next.sessionStore.bind(SID, { engine: 'claude', accountId: B });
  const c = next.manager.coordinator;
  await c.recovery.openMailbox();
  expect(next.dual.local.mailbox.holdReasons(SID)).toEqual(['switch']);
  expect(c.occupants(SID)).toEqual(['switch-account']);
  expect(next.store.intents('switch', SID)).toHaveLength(1);
  await next.mainMailbox.start();
  await next.sessionStore.idle();
  expect(bound(next)).toBe(A);
  expect(next.store.intents('switch', SID)).toEqual([]);
  expect(next.dual.local.mailbox.holdReasons(SID)).toEqual([]);
});
