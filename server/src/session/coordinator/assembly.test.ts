import { afterEach, expect, it, vi } from 'vitest';
import { crashFixture, SID, until } from '../../engine/host/crashFixture.js';

let f: ReturnType<typeof crashFixture>;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  f.release();
  await f.dispose();
});

async function working(text = 'HOLD') {
  f = crashFixture();
  const h = f.boot();
  h.send(text, undefined, true);
  await until(() => f.received().length && h.manager['runners'].get(SID)?.turnId);
  return { h, c: h.manager.coordinator, r: h.manager['runners'].get(SID)!, box: h.dual.local.mailbox };
}

it('错轮回调不能结算；取消全局不放开换号，最后一次取消只投递一次', async () => {
  const { h, c, r, box } = await working();
  expect(c.state(SID)).toBe('running');
  const single = c.drainSession(SID, { reason: 'account' });
  const all = c.drainSessions();
  expect(c.state(SID)).toBe('draining');
  c.turnEnd(SID, r, true, 'previous');
  expect(c.waiting(SID)).toBe(true);
  h.send('稍后');
  await until(() => box.queue(SID).length);
  c.cancelDrainSessions();
  expect((await all).sessions[SID]).toBe('idle');
  expect(c.waiting(SID)).toBe(true);
  expect(box.holdReasons(SID)).toContain('switch');
  expect(f.received()).toEqual(['HOLD']);
  c.cancelSessionDrain(SID);
  expect(await single).toBe('idle');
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
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const first = c.serial(SID, async valid => { await pending; return valid(); });
  const next = vi.fn(async () => true);
  const second = c.serial(SID, next);
  let finish!: () => void;
  const other = new Promise<void>(resolve => { finish = resolve; });
  const independent = c.serial('independent', async valid => { await other; return valid(); });
  await Promise.resolve();
  expect(next).not.toHaveBeenCalled();
  const result = c.drainSession(SID);
  const turn = r.turnId;
  const closing = h.close();
  release();
  finish();
  expect(await independent).toBe(false);
  expect(c.state(SID)).toBe('closed');
  expect(c.waiting(SID)).toBe(false);
  const mark = vi.spyOn(h.dots, 'markInflight');
  c.turnEnd(SID, r, true, turn);
  c.waitingUser(SID, r);
  c.exit(SID, r);
  expect(mark).not.toHaveBeenCalled();
  expect(await result).toBe('idle');
  expect(await first).toBe(false);
  expect(await second).toBeUndefined();
  expect(next).not.toHaveBeenCalled();
  await closing;
});
