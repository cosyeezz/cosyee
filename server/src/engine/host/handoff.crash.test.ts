// 交接：有排队、卡片、工具时照旧接受；断电以信箱里有没有交接信为准，只建一个新会话，旧消息不丢，整理回合不续跑。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DelegateNotification, HandoffPref } from '@cosyee/shared';
import { HANDOFF_INSTRUCTION } from '../../session/coordinator/handoffInstruction.js';
import { crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(async c => { if (c.task.result?.state === 'fail') console.log(JSON.stringify(f.dump(), null, 1).slice(0, 12_000)); await f.dispose(); });

const M = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
const REQ: HandoffPref = { organize: { account: 'a', model: 'sonnet', effort: 'low' }, target: { account: 'b', model: 'sonnet', effort: 'low' } };
const NOTE: DelegateNotification = { conversationId: M(7), toolUseId: M(8), resultId: M(9), status: 'error', description: '验证', result: '未完成' };
const LETTER = '交接说明：继续剩余工作';
const wrap = (text: string) => text.startsWith(HANDOFF_INSTRUCTION);
/** 命令行收到的消息，整理指令和交接说明用短名代替 */
const log = () => f.received().map(text => wrap(text) ? '整理' : text.startsWith('即将压缩') ? '压缩前补记' : text.includes(LETTER) ? '新会话' : text);
const idle = (h: Host, id = SID) => until(() => !h.dual.local.mailbox.hasOutstanding(id)
  && h.manager['runners'].get(id)?.status === 'idle', '会话没有回到空闲');
const children = () => [...new Set(f.starts().map(t => t.start!).filter(id => id !== SID))];
const intent = (h: Host) => h.dual.local.handoffs.unfinished()[0]?.state;
async function finishLetter() {
  f.release();
  await until(() => children().length === 1, '未创建交接目标');
  return children()[0]!;
}
/** 订阅会话时看到的交接状态 */
const shown = (h: Host) => h.manager['activeHandoffs'].get(SID)?.info ?? (h.manager.handoffs.lost.has(SID) ? 'lost' : null);
const start = (h: Host) => h.manager.startHandoff(SID, REQ);
async function hello() {
  const h = f.boot();
  h.send('你好', M(1), true);
  await until(() => log().length === 1);
  await idle(h);
  return h;
}
async function wrapping(h: Host) {
  await until(() => log().includes('整理'), '没有开始整理');
}
/** 交接已经做完：只有一个新会话、用对账号，原会话没有残留，能继续聊 */
async function finished(h: Host, child: string) {
  await until(() => log().includes('新会话'), '新会话没有收到交接说明');
  await until(() => !h.store.intents('handoff').length && !shown(h), '交接没有收尾');
  await idle(h, child);
  expect(children()).toEqual([child]);
  expect(f.starts().filter(t => t.start === child)).toEqual([expect.objectContaining({ account: 'claude-b', resume: false })]);
  expect(log().filter(t => t === '新会话')).toHaveLength(1);
  expect(log().filter(t => t === '整理').length).toBeLessThanOrEqual(1);
  await clean(h);
}
/** 恢复成普通会话：没有新会话，不续跑整理，提示重新发起；可以再交接一次 */
async function lost(h: Host) {
  await until(() => shown(h) === 'lost', '没有提示交接中断');
  expect(h.dual.local.handoffs.interrupted()).toContain(SID);
  expect(children()).toEqual([]);
  expect(log()).not.toContain('整理');
}
async function clean(h: Host) {
  for (const id of [SID, ...children()]) {
    expect(h.store.intents('send', id)).toEqual([]);
    expect(h.store.receipts.blocked(id)).toEqual([]);
  }
  await until(() => ![...h.store.inflight()].length, '还有没结清的回合');
  h.send('之后再聊');
  await until(() => log().at(-1) === '之后再聊', '交接后不能继续聊');
  await idle(h);
}

it('空闲会话：整理后只建一个新会话，用目标账号', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  expect(intent(h)).toBe('writing');
  expect(await h.sessionSend(LETTER)).toEqual({ ok: false, error: '交接说明由程序发送，请直接作为最后一条回复输出' });
  h.recover();
  const sessionId = await finishLetter();
  await finished(h, sessionId!);
});

it('有排队消息时接受：停下当前回合，整理在前，旧消息留到交接后由原会话发', async () => {
  const h = await hello();
  h.send('HOLD 进行中', M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  h.send('排队乙', M(4));
  await start(h);
  await wrapping(h);
  expect(log()).toEqual(['你好', 'HOLD 进行中', '整理']);
  h.send('交接中再发', M(5));
  h.recover();
  expect(log().filter(t => t !== '新会话')).toEqual(['你好', 'HOLD 进行中', '整理']);
  const sessionId = await finishLetter();
  await until(() => log().includes('交接中再发'));
  expect(log().filter(t => t !== '新会话')).toEqual(['你好', 'HOLD 进行中', '整理', '排队甲', '排队乙', '交接中再发']);
  await finished(h, sessionId!);
});

it('有工具在执行：等工具做完才停，不打断工具', async () => {
  const h = await hello();
  h.send('TOOL 进行中', M(2));
  await until(() => h.manager['runners'].get(SID)?.phaseToolUseId);
  await start(h);
  await new Promise(r => setTimeout(r, 300));
  expect(f.interrupts()).toBe(0);
  f.release();
  await wrapping(h);
  expect(f.interrupts()).toBe(1);
  h.recover();
  const sessionId = await finishLetter();
  await finished(h, sessionId!);
});

it('有待答复卡片：撤掉卡片后整理', async () => {
  const h = await hello();
  h.send('ASK 选一个', M(2));
  await until(() => h.manager['runners'].get(SID)?.promptItems().length);
  h.send('排队甲', M(3));
  await start(h);
  await wrapping(h);
  expect(h.manager['runners'].get(SID)?.promptItems()).toEqual([]);
  h.recover();
  const sessionId = await finishLetter();
  await until(() => log().includes('排队甲'));
  await finished(h, sessionId!);
});

it('正在压缩：等压完再整理，压缩期间排队的消息也留到交接后', async () => {
  const h = await hello();
  h.send('/compact', M(2));
  await until(() => log().includes('/compact'));
  h.send('排队甲', M(3));
  expect(await start(h)).toMatchObject({ ok: true });
  await new Promise(r => setTimeout(r, 300));
  expect(f.interrupts()).toBe(0);
  expect(log()).toEqual(['你好', '压缩前补记', '/compact']);
  f.release();
  await wrapping(h);
  expect(log()).toEqual(['你好', '压缩前补记', '/compact', '整理']);
  h.recover();
  const sessionId = await finishLetter();
  await until(() => log().includes('排队甲'));
  await finished(h, sessionId!);
});

it('重启后卡片还没答：可以直接交接', async () => {
  const h = await hello();
  h.send('ASK 选一个', M(2));
  await until(() => h.manager['runners'].get(SID)?.promptItems().length);
  const home = f.crash();
  await h.close();
  const next = f.boot(home);
  next.recover();
  await start(next);
  await wrapping(next);
  const sessionId = await finishLetter();
  await finished(next, sessionId!);
});

it('整理回合没发说明就结束：失败并放行旧消息', async () => {
  const h = await hello();
  h.send('HOLD 进行中', M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  await start(h);
  await wrapping(h);
  f.release();
  await until(() => log().at(-1) === '排队甲');
  await idle(h);
  expect(h.store.intents('handoff')).toEqual([]);
  await clean(h);
});

it('等工具做完时断电：恢复成普通会话，旧消息照常发，可以重新交接', async () => {
  const h = await hello();
  h.send('TOOL 进行中', M(2));
  await until(() => h.manager['runners'].get(SID)?.phaseToolUseId);
  h.send('排队甲', M(3));
  await start(h);
  await until(() => intent(h) === 'writing');
  const home = f.crash();
  await h.close();
  f.clear();
  const next = f.boot(home);
  next.recover();
  await lost(next);
  // 工具被中断的回合照常续跑，旧消息跟着续跑提示一起发，或紧接着发。
  await until(() => log().some(t => t.endsWith('排队甲')), '旧消息没有发出');
  await idle(next);
  expect(log()[0]).toMatch(/^服务已重启/);
  expect(log().join().match(/排队甲/g)).toHaveLength(1);
  await start(next);
  await wrapping(next);
  const sessionId = await finishLetter();
  await finished(next, sessionId!);
});

it.each(['旧发送意图', '已预留'])('整理指令%s时断电，恢复时一并清掉，不重新整理', async kind => {
  const h = await hello();
  const copy = kind === '已预留' ? f.crashAt(h.store.receipts, 'reserve') : undefined;
  await start(h);
  const writer = h.manager['activeHandoffs'].get(SID)!.writerMessageId!;
  if (!copy) h.store.intent(SID, 'send', 'pending', { engine: 'claude', accountId: 'a', isNew: false, cwd: h.cwd,
    args: [HANDOFF_INSTRUCTION, h.sessionStore.configOf(SID), writer, 'next', null, 'system'] }, writer);
  const home = copy ? await copy : f.crash();
  await h.close();
  f.clear();
  const next = f.boot(home, { manualMailbox: true });
  if (copy) expect(next.store.receipts.blocked(SID)[0]?.item.messageId).toBe(writer);
  else expect(next.store.intents('send', SID)).toHaveLength(1);
  await next.mainMailbox.start();
  await next.dual.local.mailbox.whenIdle(SID);
  await lost(next);
  expect(next.store.intents('send', SID)).toEqual([]);
  expect(next.store.pending(SID).map(item => item.messageId)).not.toContain(writer);
  expect(next.store.receipts.blocked(SID)).toEqual([]);
  expect(log()).not.toContain('整理');
});

it.each([
  ['整理指令刚记下、还没发出', async (h: Host) => { const at = f.crashAt(h.manager.handoffs, 'beginWriting'); void start(h); return at; }],
  ['整理到一半', async (h: Host) => { await start(h); await wrapping(h); return f.crash(); }],
] as const)('%s时断电：没有新会话，不续跑整理，用户发消息后提示消失', async (_name, at) => {
  const h = await hello();
  h.send('HOLD 进行中', M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  const home = await at(h);
  await h.close();
  f.clear();
  const next = f.boot(home);
  next.recover();
  await lost(next);
  await until(() => log().includes('排队甲'), '旧消息没有发出');
  await idle(next);
  expect(log().filter(t => t === '排队甲')).toHaveLength(1);
  // 提示一直留到用户发消息，再重启一次也不丢。
  const again = f.crash();
  await next.close();
  const last = f.boot(again);
  last.recover();
  await lost(last);
  await clean(last);
  expect(shown(last)).toBe(null);
  expect(last.store.intents('handoff')).toEqual([]);
});

it.each([
  ['说明已存、尚未准备目标', (h: Host) => f.crashAt(h.dual.local.handoffs, 'prepare')],
  ['尚未提交投递尝试', (h: Host) => f.crashAt(h.dual.local.handoffs, 'attempt', { before: true })],
  ['新会话首条消息刚暂存', (h: Host) => f.crashAt(h.manager as never, 'inheritStageSession' as never, { before: true })],
  ['已确认送达、委派结果还没确认', (h: Host) => f.crashAt(h.manager['jobsFor'](SID), 'ackNotification', { before: true })],
] as const)('%s时断电：只有一个新会话，旧消息由原会话接着发', async (_name, at) => {
  const h = await hello();
  h.send('HOLD 进行中', M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  await start(h);
  await wrapping(h);
  h.manager['activeHandoffs'].get(SID)!.notifications = [NOTE];
  const copy = at(h);
  h.mailbox.start();
  f.release();
  const home = await copy;

  await h.close();
  f.clear();
  const next = f.boot(home);
  const sessionId = next.dual.local.handoffs.unfinished()[0]!.targetS;
  const jobs = next.manager['jobsFor'](SID);
  jobs['notifications'].enqueue(NOTE, true);
  const ack = vi.spyOn(jobs, 'ackNotification');
  next.recover();
  await finished(next, sessionId!);
  expect(ack.mock.calls).toEqual([[[NOTE], sessionId]]);
  expect(jobs.hasPendingNotification(NOTE)).toBe(false);
  expect(log()).not.toContain('整理');
  expect(log().filter(t => t === '排队甲')).toHaveLength(1);
});

it('新会话受理后抛错，断电重启只补确认', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  const send = h.manager.deliverSessionMessage.bind(h.manager);
  vi.spyOn(h.manager, 'deliverSessionMessage').mockImplementationOnce(async input => {
    await send(input);
    throw new Error('受理后异常');
  });
  f.release();
  await until(() => !shown(h));
  const saved = h.dual.local.handoffs.unfinished()[0]!;
  const copy = f.crash();
  await h.close();
  f.clear();
  const next = f.boot(copy);
  const delivery = vi.spyOn(next.manager, 'deliverSessionMessage');
  next.recover();
  await finished(next, saved.targetS!);
  expect(delivery).not.toHaveBeenCalled();
});

it('投递尝试已提交、信箱还没收时断电：等用户重试原编号', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  const copy = f.crashAt(h.manager, 'deliverSessionMessage', { before: true });
  f.release();
  const snapshot = await copy;
  await h.close();
  f.clear();
  const next = f.boot(snapshot);
  const saved = next.dual.local.handoffs.unfinished()[0]!;
  const send = vi.spyOn(next.manager, 'deliverSessionMessage');
  next.recover();
  await next.manager.coordinator.recovery.startRecovery();
  expect(send).not.toHaveBeenCalled();
  expect(await start(next)).toMatchObject({ ok: true });
  await finished(next, saved.targetS!);
});

it('首次投递被拒且写库持续失败，恢复扫描和重启都不续投', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  const active = h.manager.handoffs.active.get(SID)!;
  const db = h.dual.local.handoffs['db'];
  const delivery = vi.spyOn(h.manager, 'deliverSessionMessage').mockImplementationOnce(async () => {
    db.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs BEGIN SELECT RAISE(ABORT,'disk'); END");
    throw new Error('未受理');
  });
  f.release();
  await until(() => !shown(h));
  expect(active.info.state).toBe('failed');
  expect(h.dual.local.mailbox.holdReasons(SID)).not.toContain('handoff');
  const saved = h.dual.local.handoffs.unfinished()[0]!;
  const copy = f.crash();
  h.manager.handoffs.recoverSaved();
  expect.soft(delivery).toHaveBeenCalledOnce();
  await h.close();
  f.clear();
  const next = f.boot(copy);
  const send = vi.spyOn(next.manager, 'deliverSessionMessage');
  next.recover();
  await next.manager.coordinator.recovery.startRecovery();
  expect(send).not.toHaveBeenCalled();
  expect(shown(next)).toBeNull();
  expect(await start(next)).toMatchObject({ ok: true });
  await finished(next, saved.targetS!);
  expect(log()).not.toContain('整理');
});

it('投递失败已告知后重启不自动投递，新回合后重新整理', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  vi.spyOn(h.manager, 'deliverSessionMessage').mockRejectedValueOnce(new Error('未能新建'));
  f.release();
  await until(() => !shown(h) && intent(h) === 'prepared');
  const saved = h.dual.local.handoffs.unfinished()[0]!;
  expect(saved.error).toBeTruthy();
  const copy = f.crash();
  await h.close();
  f.clear();
  const next = f.boot(copy);
  const deliver = vi.spyOn(next.manager, 'deliverSessionMessage');
  next.recover();
  await next.manager.coordinator.recovery.startRecovery();
  expect(next.dual.local.handoffs.unfinished()).toEqual([saved]);
  expect(deliver).not.toHaveBeenCalled();
  await clean(next);
  await start(next);
  await wrapping(next);
  expect(next.dual.local.handoffs.unfinished()[0]!.id).not.toBe(saved.id);
  expect(deliver).not.toHaveBeenCalled();
});

it('交接完成后重启：不再建会话，也不再确认', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  h.recover();
  const sessionId = await finishLetter();
  await finished(h, sessionId!);
  const home = f.crash();
  await h.close();
  f.clear();
  const next = f.boot(home);
  next.recover();
  await clean(next);
  expect(children()).toEqual([]);
  expect(shown(next)).toBe(null);
});
