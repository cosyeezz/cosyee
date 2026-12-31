import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONFIG, crashFixture, SID, until } from '../../engine/host/crashFixture.js';
import { Session } from '../../engine/runtime/session.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(async () => { await f.dispose(); });

const result = 'res_87af8df185184c69b1c816477ea18192';
async function interrupted(messageId: string, internal = true) {
  const h = f.boot();
  h.send('首轮', randomUUID(), true);
  await until(() => f.received().length === 1 && h.manager['runners'].get(SID)?.status === 'idle');
  const copy = f.crashAt(h.store.receipts, 'reserve');
  if (internal) await h.manager['submitInternal'](SID, h.cwd, '委派完成', CONFIG,
    { msgId: messageId, source: 'system', external: 'notice', preserveBinding: true });
  else h.send('委派完成', messageId);
  const home = await copy;
  await h.close();
  f.clear();
  return f.boot(home, { manualMailbox: true });
}

it.each([result, randomUUID()])('旧内部未决 %s：清理旧红条，不接受人工处置，不阻塞后发用户', async key => {
  const h = await interrupted(key);
  h.stops.set(SID, { kind: 'fatal', reason: '上一条消息可能没有送达，请选择重新发送或放弃',
    state: 'stopped', at: 1, attempts: 0, undelivered: key });
  const evidence = vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  const recovery = h.manager.coordinator.recovery;
  await expect(recovery.resolveDelivery(SID, key, 'discard')).rejects.toThrow();
  await h.mainMailbox.start();
  await until(() => !recovery.busy(SID));
  expect(evidence).toHaveBeenCalledWith(SID, [key]);
  expect(h.stop).toBeNull();
  expect(f.received()).toEqual([]);
  await expect(recovery.resolveDelivery(SID, key, 'resend')).rejects.toThrow();
  h.send('继续');
  await until(() => f.received().includes('继续'));
  expect(f.received()).toEqual(['继续']);
});

it('旧 res_ 未决，重启前已排队的“继续”无需再发一次', async () => {
  const h = await interrupted(result);
  const key = randomUUID();
  h.stops.set(SID, { kind: 'fatal', reason: '上一条消息可能没有送达，请选择重新发送或放弃',
    state: 'stopped', at: 1, attempts: 0, undelivered: result });
  await h.dual.local.mailbox.accept({ sessionId: SID, messageId: key, mode: 'later', text: '继续', config: CONFIG });
  await h.state.idle();
  const home = f.crash();
  await h.close();
  const next = f.boot(home, { manualMailbox: true });
  expect(next.stop?.undelivered).toBe(result);
  expect(next.store.pending(SID).map(item => item.messageId)).toEqual([result, key]);
  vi.spyOn(next.dual.local, 'evidence').mockResolvedValue('unknown');
  await next.mainMailbox.start();
  await until(() => f.received().includes('继续'));
  expect(next.stop).toBeNull();
  expect(next.store.receipts.lifecycle.state(SID, result)).toBe('pending');
  expect(f.received()).toEqual(['继续']);
});

it.each(['before', 'during'])('EOF 强于 absent（%s）：结清预留，不再投递', async when => {
  const h = await interrupted(result);
  const { receipts } = h.store;
  if (when === 'before') receipts.lifecycle.complete(SID, result);
  const evidence = vi.spyOn(h.dual.local, 'evidence').mockImplementation(async () => {
    if (when === 'during') receipts.lifecycle.complete(SID, result);
    return 'absent';
  });
  await h.mainMailbox.start();
  await until(() => !h.manager.coordinator.recovery.busy(SID));
  expect(evidence).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  expect(receipts.lifecycle.state(SID, result)).toBe('completed');
  expect(receipts.stateOf(SID, result)).toEqual({ state: 'confirmed' });
  expect(h.dual.local.mailbox.hasBlockedDelivery(SID)).toBe(false);
  expect(f.received()).toEqual([]);
  expect(h.stop).toBeNull();
});

it.each(['before', 'during'])('用户预留已有输出（%s）：不按 absent 重发，不留人工处置', async when => {
  const key = randomUUID();
  const h = await interrupted(key, false);
  const { receipts } = h.store;
  if (when === 'before') receipts.lifecycle.observe(SID, [key]);
  const evidence = vi.spyOn(h.dual.local, 'evidence').mockImplementation(async () => {
    if (when === 'during') receipts.lifecycle.observe(SID, [key]);
    return 'absent';
  });
  await h.mainMailbox.start();
  await until(() => !h.manager.coordinator.recovery.busy(SID));
  expect(evidence).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  expect(receipts.lifecycle.state(SID, key)).toBe('completed');
  expect(receipts.stateOf(SID, key)).toEqual({ state: 'confirmed' });
  expect(h.stop).toBeNull();
  expect(f.received()).toEqual([]);
});

it('已证实未投递的通知按原编号继续，重传不另开轮', async () => {
  const h = await interrupted(result);
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('absent');
  await h.mainMailbox.start();
  await until(() => f.received().length === 1);
  await h.manager['submitInternal'](SID, h.cwd, '委派完成', CONFIG,
    { msgId: result, source: 'system', external: 'notice', preserveBinding: true });
  await h.dual.local.mailbox.whenIdle(SID);
  expect(h.store.receipts.stateOf(SID, result)).toEqual({ state: 'confirmed' });
  expect(f.received()).toEqual(['委派完成']);
  expect(h.stop).toBeNull();
});

it.each(['unknown', 'absent'] as const)('运行时连续失联（%s）不循环、不拦用户', async found => {
  const h = f.boot();
  h.send('首轮', randomUUID(), true);
  await until(() => f.received().length === 1 && h.manager['runners'].get(SID)?.status === 'idle');
  const box = h.dual.local.mailbox;
  const recovery = h.manager.coordinator.recovery;
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue(found);
  const original = Session.prototype.deliverReserved;
  let attempts = 0;
  const deliver = vi.spyOn(Session.prototype, 'deliverReserved').mockImplementation(async function (this: Session, item, claim, ...rest) {
    if (item.source !== 'system') return original.call(this, item, claim, ...rest);
    box.beginAttempt(claim.attempt);
    box.finishAttempt(SID, claim.attempt);
    if (++attempts > 2) return { status: 'deferred', error: '重复投递' };
    return { status: 'unknown', error: '失联' };
  });
  try {
    await h.manager['submitInternal'](SID, h.cwd, '委派完成', CONFIG,
      { msgId: result, source: 'system', external: 'notice', preserveBinding: true });
    await until(() => attempts > 0 && !recovery.busy(SID) && !box.hasBlockedDelivery(SID));
    h.send('继续');
    await until(() => f.received().includes('继续'));
    expect(attempts).toBe(found === 'absent' ? 2 : 1);
    expect(h.stop).toBeNull();
    expect(h.store.receipts.lifecycle.state(SID, result)).toBe('pending');
    expect(f.received()).toEqual(['首轮', '继续']);
  } finally { deliver.mockRestore(); }
});

it('相同正文、相似编号的普通用户原件仍须人工选择', async () => {
  const h = await interrupted(result, false);
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  await h.mainMailbox.start();
  await until(() => h.stop?.undelivered === result);
  await h.manager.coordinator.recovery.resolveDelivery(SID, result, 'discard');
  expect(h.store.receipts.stateOf(SID, result)?.state).toBe('discarded');
  expect(f.received()).toEqual([]);
});
