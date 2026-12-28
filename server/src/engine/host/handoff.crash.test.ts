import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(async c => {
  if (c.task.result?.state === 'fail') console.log(JSON.stringify(f.dump().hosts).slice(0, 2000));
  await f.dispose();
  vi.unstubAllEnvs();
});
const target = { ...CONFIG, engine: 'claude', account: 'b' } as const;
const idle = (h: Host) => until(() => !h.dual.local.mailbox.hasOutstanding(SID) && h.manager['runners'].get(SID)?.status === 'idle');
async function hello(text = '当前任务') {
  const h = f.boot(undefined, { rebuild: true });
  vi.spyOn(h.manager, 'engineList').mockResolvedValue([{ id: 'claude', models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium'] }] }] as never);
  h.send(text, undefined, true);
  await until(() => f.received().length === 1);
  if (text !== 'HOLD') await idle(h);
  return h;
}

it.each(['到点', '手动'])('%s换号 run:true 在新段立即续跑，首轮先读原纪要且只消费一次', async mode => {
  vi.stubEnv('TEST_HOLD_RETRY', '1');
  const h = await hello();
  const original = h.store.get(SID)!.native!.id;
  h.stops.set(SID, { kind: 'rate_limit', reason: '额度耗尽', account: 'a', attempts: 0, at: Date.now(), cwd: h.cwd,
    state: 'waiting', retryAt: Date.now() - 1, onReset: 'switch' });
  if (mode === '到点') await h.manager.coordinator.retry.poll();
  else expect(await h.manager.switchSessionAccount(SID, 'acctb', { ...CONFIG, run: true })).toEqual({ ok: true });
  expect(h.stop).toMatchObject({ state: 'retrying', attempts: 1 });
  expect(h.manager['runners'].get(SID)?.accountId).toBe('acctb');
  await until(() => f.received().length === 2);
  expect([...h.store.inflight()]).toHaveLength(1);
  const row = h.store.get(SID)!;
  expect(row.account.accountId).toBe('acctb');
  expect(row.native!.id).not.toBe(original);
  expect(f.starts().at(-1)).toMatchObject({ start: row.native!.id, resume: false, account: 'claude-b' });
  expect(f.received()[1]).toContain('【自动重试】');
  expect(f.received()[1]).toMatch(/执行前先读完.*notes\.md/);
  f.release(row.native!.id);
  await idle(h);
  expect(h.stop).toBeNull();
  h.send('下一轮');
  await until(() => f.received().length === 3);
  expect(f.received()[2]).toBe('下一轮');
});

it('换段重试头预留后断电，未知投递重发换号仍带纪要和最新委派，确认后只消费一次', async () => {
  const h = await hello();
  h.stops.set(SID, { kind: 'rate_limit', reason: '额度耗尽', account: 'a', attempts: 0, at: Date.now(), cwd: h.cwd,
    state: 'waiting', retryAt: Date.now() - 1, onReset: 'switch' });
  const snapshot = f.crashAt(h.store.segmentHooks!, 'reserve');
  expect(await h.manager.switchSessionAccount(SID, 'acctb', { ...CONFIG, run: true })).toEqual({ ok: true });
  expect(h.dual.local.updates.journal.find(SID, h.dual.activeSegment(SID)!.requestId)?.injection?.state).toBe('consumed');
  await idle(h);
  await h.close();
  const next = f.boot(await snapshot, { rebuild: true, manualMailbox: true });
  const { receipts } = next.store;
  const [original] = receipts.blocked(SID);
  const retryHeadEpoch = next.store.bindingEpoch(SID);
  expect(original?.item).toMatchObject({ source: 'system', meta: { retryHead: true, retryHeadEpoch } });
  vi.spyOn(next.dual.local, 'evidence').mockResolvedValue('unknown');
  const resolve = vi.spyOn(receipts, 'resolve');
  const { journal, segments } = next.dual.local.updates;
  const key = segments.active(SID)!.requestId;
  const token = () => journal.find(SID, key)?.injection;
  expect(token()).toMatchObject({ state: 'reserved', messageId: original!.item.messageId });
  const resultId = 'res_' + 'a'.repeat(32);
  vi.spyOn(next.manager['jobsFor'](SID), 'sameSessionBrief').mockReturnValue({ groups: [], unreadResults: [
    { resultId, toolUseId: 'tool', conversationId: 'dlg', description: '断电后完成', totalChars: 42 },
  ] });
  const count = f.received().length;
  next.recover();
  await until(() => next.stop?.undelivered === original!.item.messageId, '等待未知投递');
  await next.manager.coordinator.recovery.resolveDelivery(SID, original!.item.messageId, 'resend');
  expect(resolve).toHaveBeenCalledWith(SID, original!.attempt, 'resend');
  const resent = resolve.mock.results[0]!.value;
  expect(resent).toMatchObject([{ source: 'system', meta: { retryHead: true, retryHeadEpoch }, messageId: expect.not.stringMatching(original!.item.messageId) }]);
  await until(() => f.received().length > count, '重发未到达');
  await idle(next);
  const text = f.received()[count]!;
  expect(text).toContain('【自动重试】');
  expect(text).toContain(next.manager['decisionStore']!.notes.filePath(SID).replaceAll('\\', '/'));
  expect(text).toContain(`result_id ${resultId}`);
  expect(token()?.state).toBe('consumed');
  next.send('确认后下一轮');
  await until(() => f.received().length > count + 1);
  expect(f.received()[count + 1]).toBe('确认后下一轮');
});

it('执行中拒绝直接换号 run:true，原段不被打断', async () => {
  const h = await hello('HOLD');
  h.stops.set(SID, { kind: 'fatal', reason: '旧停止记录', state: 'stopped', attempts: 0, at: 1 });
  let settled = false;
  const switching = h.manager.switchSessionAccount(SID, 'acctb', { ...CONFIG, run: true }).finally(() => { settled = true; });
  try {
    // 漏传 run 会错误进入普通换号的排空等待，不能靠测试超时识别。
    await until(() => settled || h.manager.coordinator.isDraining(SID));
    expect(h.manager.coordinator.isDraining(SID)).toBe(false);
    expect(await switching).toMatchObject({ ok: false });
    expect(h.dual.segmentDirectory(SID)).toEqual([]);
    expect(f.interrupts()).toBe(0);
  } finally { f.release(); await switching; }
  await idle(h);
});

it('普通换号允许等待在跑主轮安全点，未到安全点不试开', async () => {
  const h = await hello('HOLD');
  const trial = vi.spyOn(h.dual.local, 'trial');
  const pending = h.manager.switchSessionAccount(SID, 'acctb', CONFIG);
  await until(() => h.manager.coordinator.isDraining(SID));
  expect(trial).not.toHaveBeenCalled();
  f.release();
  expect(await pending).toEqual({ ok: true });
  expect(h.store.get(SID)?.account.accountId).toBe('acctb');
  expect(f.received()).toEqual(['HOLD']);
});

it('手动空闲换号不自动重跑，重启后首轮开新原生身份', async () => {
  const h = await hello();
  expect(await h.manager.switchSessionAccount(SID, 'acctb', CONFIG)).toEqual({ ok: true });
  expect(f.received()).toEqual(['当前任务']);
  expect(h.dual.local.updates.fresh(SID)).toBe(true);
  const next = f.boot(f.crash(), { rebuild: true });
  next.send('新段');
  await until(() => f.received().length === 2);
  expect(f.received()[1]).toContain('notes.md');
  expect(f.received()[1]).toContain('新段');
  expect(next.dual.segmentDirectory(SID)).toHaveLength(2);
  expect(next.dual.local.handoffs.recipient(SID)).toBe(SID);
  await idle(next);
  const native = next.store.get(SID)!.native!.id;
  await next.state.idle();
  expect(next.state.state.accounts.sessions[SID]).toBe('acctb');
  const snapshot = f.crash();
  await next.close(); // 同一进程模拟重启，旧宿主必须先释放原生写锁。
  const resumed = f.boot(snapshot, { rebuild: true });
  expect(resumed.state.state.accounts.sessions[SID]).toBe('acctb');
  resumed.send('续接');
  await until(() => f.received().length === 3);
  expect(f.starts().at(-1)).toMatchObject({ start: native, resume: true, account: 'claude-b' });
  expect(f.received()[2]).toBe('续接');
  await idle(resumed);
});

const windows = ['prepared', 'delivering', 'delivered'] as const;
it.each(windows.flatMap(phase => ['重启', '手动重试'].flatMap(retry => ['已登记', '未登记'].map(origin => ({ phase, retry, origin })))))
  ('历史 $phase $origin 确认写失败，$retry 仅补确认，绝不重复投递', async ({ phase, retry, origin }) => {
    const h = f.boot(undefined, { manualMailbox: true });
    h.bindAccount(SID, 'a');
    const { handoffs } = h.dual.local;
    let saved = handoffs.prepare(handoffs.begin(SID, 'historic'), '说明', target, 'turn')!;
    if (phase !== 'prepared') saved = handoffs.advance(saved, phase)!;
    const db = handoffs['db'];
    db.prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,?,'confirmed')").run(saved.targetS, saved.messageId);
    if (origin === '已登记') h.manager['sessionStore'].setOrigin('handoff', saved.targetS!, SID);
    db.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk'); END");
    const send = vi.spyOn(h.manager.entries, 'session');
    await h.mainMailbox.start();
    await until(() => h.manager.handoffs.progress(SID)?.state === 'failed');
    expect(handoffs.recipient(SID)).toBe(SID);
    expect(handoffs.pendingConfirmation(SID)?.messageId).toBe(saved.messageId);
    expect(send).not.toHaveBeenCalled();
    db.exec('DROP TRIGGER refuse');
    await h.state.idle();
    const next = retry === '重启' ? f.boot(f.crash(), { manualMailbox: true }) : h;
    const deliver = vi.spyOn(next.manager.entries, 'session');
    if (next === h) expect(await h.manager.startHandoff(SID, { organize: target, target })).toMatchObject({ ok: true });
    else await next.mainMailbox.start();
    await until(() => next.dual.local.handoffs.recipient(SID) === saved.targetS);
    expect(next.dual.local.handoffs.pendingConfirmation(SID)).toBeUndefined();
    expect(next.dual.hasOwner(SID)).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    expect(f.received()).toEqual([]);
  });

it.each(['prepared', 'delivering', 'delivered', 'done'] as const)('历史 %s 已受理断电，连续恢复只补确认且不唤醒来源', async phase => {
  const h = f.boot(undefined, { manualMailbox: true });
  h.bindAccount(SID, 'a');
  const { handoffs } = h.dual.local;
  let saved = handoffs.prepare(handoffs.begin(SID, 'historic'), '历史交接说明', target, 'turn')!;
  if (phase === 'delivering') saved = handoffs.advance(saved, 'delivering')!;
  handoffs['db'].prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,?,'confirmed')").run(saved.targetS, saved.messageId);
  if (phase === 'delivered' || phase === 'done') saved = handoffs.advance(saved, 'delivered')!;
  if (phase === 'done') handoffs.advance(saved, 'done', () => 'accepted');
  await h.state.idle();
  for (let i = 0; i < 2; i++) {
    const next = f.boot(f.crash(), { manualMailbox: true });
    const deliver = vi.spyOn(next.manager.entries, 'session');
    await next.mainMailbox.start();
    await until(() => next.dual.local.handoffs.unfinished().length === 0);
    expect(next.dual.local.handoffs.recipient(SID)).toBe(saved.targetS);
    expect(next.dual.hasOwner(SID)).toBe(false);
    expect(next.store.intents('handoff', SID)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect(f.received()).toEqual([]);
    await next.state.idle();
  }
});

it.each(['prepared', 'delivering'] as const)('历史 %s 无受理凭据重启不补投、不转发', async phase => {
  const h = f.boot(undefined, { manualMailbox: true });
  const { handoffs } = h.dual.local;
  const saved = handoffs.prepare(handoffs.begin(SID, 'historic'), '未投递', target, 'turn')!;
  if (phase === 'delivering') handoffs.advance(saved, 'delivering');
  const next = f.boot(f.crash(), { manualMailbox: true });
  const deliver = vi.spyOn(next.manager.entries, 'session');
  await next.mainMailbox.start();
  expect(deliver).not.toHaveBeenCalled();
  expect(next.dual.local.handoffs.recipient(SID)).toBe(SID);
  expect(next.dual.local.handoffs.pendingConfirmation(SID)).toBeUndefined();
  expect(f.starts()).toEqual([]);
});
