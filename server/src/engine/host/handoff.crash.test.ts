import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DelegateRecorder } from '../../delegate/record.js';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
let recorder: DelegateRecorder | undefined;
beforeEach(() => { f = crashFixture(); });
afterEach(async c => {
  if (c.task.result?.state === 'fail') console.log(JSON.stringify(f.dump().hosts).slice(0, 2000));
  await recorder?.close();
  recorder = undefined;
  await f.dispose();
  vi.unstubAllEnvs();
});
const target = { ...CONFIG, engine: 'claude', account: 'b' } as const;
const idle = (h: Host) => until(() => !h.dual.local.mailbox.hasOutstanding(SID) && h.manager['runners'].get(SID)?.status === 'idle');
async function hello(text = '当前任务') {
  const h = f.boot(undefined, { rebuild: true });
  h.send(text, undefined, true);
  await until(() => f.received().length === 1);
  if (text !== 'HOLD') await idle(h);
  return h;
}

// 只为换段成功路径提供固定的授权和试开回执；正式开轮、投递与恢复仍走合成 CLI。
function verifiedTrial(h: Host) {
  const runtime = h.dual.local;
  const update = runtime.updates.run.bind(runtime.updates);
  vi.spyOn(runtime.updates, 'run').mockImplementation((request, ports) =>
    update(request, { ...ports, authorizationVersion: () => 'fixture-v1' }));
  return vi.spyOn(runtime, 'trial').mockResolvedValueOnce({
    identity: { source: 'engine', accountId: 'acctb', authorizationVersion: 'fixture-v1' },
    engine: 'claude', place: 'host', native: 'fixture-probe', actual: { source: 'rpc', model: 'sonnet', effort: 'low' },
  });
}

it('Claude 临时试开没有原生编号时拒绝换段，保留原绑定', async () => {
  const h = await hello();
  const original = h.store.get(SID)!;
  expect(await h.manager.switchSessionAccount(SID, 'acctb', CONFIG)).toEqual({ ok: false, code: 409, error: '试开未返回原生编号' });
  expect(h.store.get(SID)).toMatchObject({ account: original.account, native: original.native });
  expect(h.dual.segmentDirectory(SID)).toEqual([]);
});

it.each(['到点', '手动'])('%s换号 run:true 在新段立即续跑，首轮先读原纪要且只消费一次', async mode => {
  vi.stubEnv('TEST_HOLD_RETRY', '1');
  const h = await hello();
  verifiedTrial(h);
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
  verifiedTrial(h);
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
  const trial = verifiedTrial(h);
  const pending = h.manager.switchSessionAccount(SID, 'acctb', CONFIG);
  await until(() => h.manager.coordinator.isDraining(SID));
  expect(trial).not.toHaveBeenCalled();
  f.release();
  expect(await pending).toEqual({ ok: true });
  expect(trial).toHaveBeenCalledTimes(1);
  expect(h.store.get(SID)?.account.accountId).toBe('acctb');
  expect(f.received()).toEqual(['HOLD']);
});

it('手动空闲换号不自动重跑，重启后首轮开新原生身份', async () => {
  const h = await hello();
  verifiedTrial(h);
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

const notice = {
  conversationId: 'dlg_' + '7'.repeat(24), toolUseId: '80000000-0000-4000-8000-000000000000',
  resultId: '90000000-0000-4000-8000-000000000000', status: 'error' as const, description: '验证', result: '未完成',
};

// 原件仍在与已消费只剩回执是两种独立的受理凭据，不能同时造，否则撤回不可见。
function acceptedHistory(consumed = false, withNotice = false) {
  const h = f.boot(undefined, { manualMailbox: true });
  h.bindAccount(SID, 'a');
  const { handoffs, mailbox } = h.dual.local;
  const saved = handoffs.prepare(handoffs.begin(SID, 'historic'), '历史说明', target, 'turn', [notice])!;
  const child = saved.targetS!, messageId = saved.messageId!;
  const enqueue = () => h.store.enqueue(child, { messageId, content: [{ type: 'text', text: '历史说明' }], mode: 'queue', at: Date.now() });
  if (consumed) handoffs['db'].prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,?,'confirmed')").run(child, messageId);
  else enqueue();
  const record = handoffs.advance(saved, 'delivered')!;
  if (withNotice) {
    recorder = new DelegateRecorder(f.cwd);
    const { ids } = recorder.ports(SID);
    ids.createId(notice.conversationId, { backend: 'claude', agent: 'general-purpose', cwd: h.cwd, createdAt: Date.now() });
    expect(ids.owns(notice.conversationId)).toBe(true);
    Object.assign(h.manager, { delegateRecord: recorder });
  }
  const jobs = h.manager['jobsFor'](SID);
  const ack = vi.spyOn(jobs, 'ackNotification');
  const send = vi.spyOn(h.manager.entries, 'session');
  return { h, handoffs, mailbox, child, messageId, enqueue, record, jobs, ack, send };
}

it.each(['登记写失败', '委派写失败', '受理后登记回调抛错'])('历史%s：保留原编号，重启只补确认', async point => {
  const { h, handoffs, child, messageId, jobs, ack, send } = acceptedHistory(true, point === '委派写失败');
  if (point === '登记写失败') vi.spyOn(h.sessionStore, 'idle').mockRejectedValueOnce(Error('disk'));
  if (point === '委派写失败') {
    jobs['notifications'].enqueue(notice, true);
    vi.spyOn(jobs, 'flushPersist').mockRejectedValueOnce(Error('disk'));
  }
  if (point === '受理后登记回调抛错') Object.assign(h.manager, { onSessionCreated() { throw Error('created'); } });
  expect(await h.manager.handoffs.retryAccepted(SID)).toMatchObject({ ok: false });
  expect(ack.mock.calls.map(([n]) => n)).toEqual(point === '委派写失败' ? [[notice]] : []);
  expect(handoffs.pendingConfirmation(SID)).toMatchObject({ targetS: child, messageId, state: 'delivered' });
  expect(handoffs.recipient(SID)).toBe(SID);
  expect(send).not.toHaveBeenCalled();
  if (point === '委派写失败') h.sessionStore.setConfig(child, { model: 'opus', effort: 'high' });
  await h.state.idle();
  const next = f.boot(f.crash(), { manualMailbox: true });
  const deliver = vi.spyOn(next.manager.entries, 'session');
  await next.mainMailbox.start();
  await until(() => next.dual.local.handoffs.recipient(SID) === child);
  expect(next.sessionStore.originOf(child)).toEqual({ kind: 'handoff', sessionId: SID });
  expect(next.sessionStore.configOf(child)).toMatchObject(point === '委派写失败' ? { model: 'opus', effort: 'high' } : CONFIG);
  expect(next.dual.hasOwner(SID)).toBe(false);
  expect(deliver).not.toHaveBeenCalled();
  expect(f.starts()).toEqual([]);
});

it('历史确认只签收原结果，不吞同一委派的后续结果，也不补投来源', async () => {
  const { h, handoffs, child, jobs, ack } = acceptedHistory(false, true);
  const later = { ...notice, resultId: '60000000-0000-4000-8000-000000000000' };
  for (const n of [notice, later]) jobs['notifications'].enqueue(n, true);
  const delegate = vi.spyOn(h.manager.entries, 'delegate');
  expect(await h.manager.handoffs.retryAccepted(SID)).toMatchObject({ ok: true });
  expect(ack.mock.calls.map(([n]) => n)).toEqual([[notice]]);
  expect(jobs.hasPendingNotification(later)).toBe(true);
  expect(delegate).not.toHaveBeenCalled();
  expect(handoffs.recipient(SID)).toBe(child);
});

it.each(['原件撤回', '版本变化'])('历史委派落盘期间%s，不提交旧快照', async point => {
  const { h, handoffs, child, messageId, record, jobs, send } = acceptedHistory();
  const flush = jobs.flushPersist.bind(jobs);
  vi.spyOn(jobs, 'flushPersist').mockImplementationOnce(async () => {
    await flush();
    if (point === '原件撤回') h.store.reject(child, messageId);
    else handoffs.dismiss(SID);
  });
  expect(await h.manager.handoffs.retryAccepted(SID)).toMatchObject({ ok: false });
  const [saved] = handoffs.unfinished();
  expect(saved).toMatchObject({ id: record.id, messageId, description: record.description,
    ...(point === '原件撤回' ? { state: 'prepared' } : { state: 'delivered', dismissed: true }) });
  expect(saved!.version).toBeGreaterThan(record.version);
  expect(handoffs.recipient(SID)).toBe(SID);
  expect(send).not.toHaveBeenCalled();
});

it.each(['成功', '失败'])('历史原件核对后恢复：来源补投%s不等于目标确认', async outcome => {
  const { h, mailbox, handoffs, child, messageId, enqueue, jobs, ack, send } = acceptedHistory(false, true);
  jobs['notifications'].enqueue(notice, true);
  const delegate = vi.spyOn(h.manager.entries, 'delegate');
  const accept = vi.spyOn(mailbox, 'accept');
  const blocked = outcome === '失败';
  if (blocked) accept.mockRejectedValueOnce(Error('来源拒收'));
  const retry = h.manager.handoffs.retryAccepted(SID);
  // 登记等待落盘时撤回，首次核对返回未受理，done 事务内再次核对却已恢复。
  h.store.reject(child, messageId);
  const accepted = handoffs.accepted.bind(handoffs);
  vi.spyOn(handoffs, 'accepted').mockImplementationOnce(record => {
    const result = accepted(record);
    enqueue();
    return result;
  });
  expect(await retry).toMatchObject({ ok: false });
  expect(delegate).toHaveBeenCalledOnce();
  expect(await delegate.mock.results[0]!.value).toBe(!blocked);
  expect(accept.mock.calls.map(([m]) => [m.sessionId, m.messageId])).toEqual([[SID, notice.resultId]]);
  expect(ack.mock.calls).toEqual(blocked ? [] : [[notice]]);
  expect(jobs.hasPendingNotification(notice)).toBe(blocked);
  expect(mailbox.messageState(SID, notice.resultId) === 'absent').toBe(blocked);
  expect(handoffs.pendingConfirmation(SID)?.messageId).toBe(messageId);
  expect(handoffs.recipient(SID)).toBe(SID);
  expect(send).not.toHaveBeenCalled();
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
