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
const log = () => f.received().map(text => wrap(text) ? '整理' : text.startsWith('即将压缩') ? '压缩前补记' : text.includes(LETTER) || text.includes('【直接交接】') ? '新会话' : text);
const idle = (h: Host, id = SID) => until(() => !h.dual.local.mailbox.hasOutstanding(id)
  && h.manager['runners'].get(id)?.status === 'idle', '会话没有回到空闲');
const children = () => [...new Set(f.starts().map(t => t.start!).filter(id => id !== SID))];
const intent = (h: Host) => h.dual.local.handoffs.unfinished()[0]?.state;
async function finishLetter() {
  releaseBuild();
  await until(() => children().length === 1, '未创建交接目标');
  return children()[0]!;
}
/** 订阅会话时看到的交接状态 */
const shown = (h: Host) => h.manager['activeHandoffs'].get(SID)?.info ?? (h.manager.handoffs.lost.has(SID) ? 'lost' : null);
// 用原文读取屏障替代假命令行的整理轮；重试已保存的原文时不经过屏障。
let building: Host | undefined;
let releaseBuild: () => void;
function start(h: Host, pref = REQ, fail = false) {
  const port = h.manager.handoffs['p'] as Required<typeof h.manager.handoffs['p']>;
  const build = port.buildDirectHandoff;
  let notify!: () => void;
  const entered = new Promise<void>(resolve => { notify = resolve; });
  building = undefined;
  vi.spyOn(port, 'buildDirectHandoff').mockImplementationOnce(async id => {
    building = h;
    notify();
    await new Promise<void>(resolve => { releaseBuild = resolve; });
    if (fail) throw Error('无法读取原文');
    return build(id);
  });
  const result = h.manager.startHandoff(SID, pref);
  return Promise.race([result, entered.then(() => ({ ok: true }))]);
}
async function hello() {
  const h = f.boot();
  h.send('你好', M(1), true);
  await until(() => log().length === 1, '假命令行未收到首条问候');
  await idle(h);
  return h;
}
async function wrapping(h: Host) {
  await until(() => building === h, '没有开始构造原文');
}
/** 交接已经做完：只有一个新会话、用对账号，原会话没有残留，能继续聊 */
async function finished(h: Host, child: string) {
  await until(() => log().includes('新会话'), '新会话没有收到交接说明');
  await until(() => !h.store.intents('handoff').length && !shown(h), '交接没有收尾');
  // 假命令行会把历史原话中的测试控制词也当命令；结束这个模拟阻塞，不改交接正文。
  const letter = f.received().find(text => text.includes('【直接交接】'));
  if (letter && /HOLD|ASK|TOOL/.test(letter)) h.manager['runners'].get(child)?.interrupt();
  await idle(h, child);
  expect(children()).toEqual([child]);
  expect(f.starts().filter(t => t.start === child)).toEqual([expect.objectContaining({ account: 'claude-b', resume: false })]);
  expect(log().filter(t => t === '新会话')).toHaveLength(1);
  expect(log()).not.toContain('整理');
  await clean(h);
}
/** 恢复成普通会话：没有新会话，不续跑整理，提示重新发起；可以再交接一次 */
async function lost(h: Host) {
  await until(() => shown(h) === 'lost', '没有提示交接中断');
  expect(h.dual.local.mailbox.holdReasons(SID)).not.toContain('handoff');
  if (!intent(h)) expect(h.dual.local.handoffs.interrupted()).toContainEqual(expect.objectContaining({ s: SID }));
  expect(children()).toEqual([]);
  expect(log()).not.toContain('整理');
}
async function clean(h: Host) {
  for (const id of [SID, ...children()]) {
    expect(h.store.intents('send', id)).toEqual([]);
    expect(h.store.receipts.blocked(id)).toEqual([]);
  }
  await until(() => ![...h.store.inflight()].length, '还有没结清的回合');
  expect(h.manager.hasPendingPrompt(SID)).toBe(false);
  h.send('之后再聊');
  await until(() => log().at(-1) === '之后再聊', '交接后不能继续聊');
  await idle(h);
  expect([...h.store.inflight()]).toEqual([]);
}

it('旧整理意图转为持久中断提示，空闲来源解除占用后唤醒恢复', () => {
  const h = f.boot(undefined, { manualMailbox: true });
  h.store.intent(SID, 'handoff', 'writing', { cwd: h.cwd, writer: M(1) });
  const release = vi.spyOn(h.manager.coordinator.recovery, 'releaseRecovery');
  h.manager.handoffs.recoverHandoff(SID);
  expect(h.store.intents('handoff')).toEqual([]);
  expect(h.dual.local.handoffs.interrupted()).toMatchObject([{ s: SID, notified: false }]);
  expect(shown(h)).toBe('lost');
  expect(release).toHaveBeenCalledWith(SID);
});

it('丢弃断电整理轮只结清对应整理指令的在途标记', async () => {
  const h = await hello();
  const writer = M(2);
  h.send('HOLD 旧整理轮', writer);
  await until(() => log().length === 2);
  h.dual.local.handoffs.begin(SID, 'legacy', writer);
  const turn = h.store.inflightTurnId(SID)!;
  expect(h.store.turnInput(SID, turn).map(item => item.id)).toContain(writer);
  h.manager.handoffs.dropHandoffTurn(SID, M(6));
  expect(h.store.inflightTurnId(SID)).toBe(turn);
  h.manager.handoffs.dropHandoffTurn(SID, writer);
  expect(h.store.hasAnyInflight(SID)).toBe(false);
});

it('说明复用后等待进程替换，来源回合变化必须作废而非投递旧说明', async () => {
  const h = await hello();
  const { handoffs } = h.dual.local;
  let release!: () => void;
  h.manager['replacingRunner'].set(SID, new Promise<void>(resolve => { release = resolve; }));
  const saved = handoffs.prepare(handoffs.begin(SID, 'retry'), LETTER, { ...REQ.target, engine: 'claude' }, handoffs.lastTurn(SID)!)!;
  const send = vi.spyOn(h.manager.entries, 'session');
  const retry = h.manager.handoffSession(SID, REQ);
  try {
    expect(h.manager.handoffs.active.get(SID)?.record?.id).toBe(saved.id);
    const turn = { turnId: M(5), startedBy: 'message' as const, startedAt: Date.now(), messageIds: [M(6)] };
    h.store.start(SID, turn);
    h.store.end(SID, turn, { outcome: 'ok' }, Date.now());
  } finally {
    h.manager['replacingRunner'].delete(SID);
    release();
  }
  expect(await retry).toMatchObject({ ok: false });
  expect(send).not.toHaveBeenCalled();
  expect(handoffs.begin(SID, saved.requestId).state).toBe('interrupted');
});

it('整理回执损坏时隔离来源，保留原整理编号等待修复', () => {
  const h = f.boot(undefined, { manualMailbox: true });
  const { handoffs, mailbox } = h.dual.local;
  const writing = handoffs.begin(SID, 'request', M(1));
  vi.spyOn(h.store.receipts, 'blocked').mockImplementationOnce(() => { throw new SyntaxError('回执损坏'); });
  h.manager.handoffs.recoverSaved();
  expect(mailbox.isIsolated(SID)).toBe(true);
  expect(handoffs.unfinished()).toEqual([writing]);
  expect(handoffs.interrupted()).toEqual([]);
});

it('来源已隔离时不把旧中断发布为可重试的交接失败', () => {
  const h = f.boot(undefined, { manualMailbox: true });
  const { handoffs, mailbox } = h.dual.local;
  handoffs.failWriting(handoffs.begin(SID, 'request'), 'interrupted');
  mailbox.isolate(SID);
  h.manager.handoffs.recoverSaved();
  expect(h.manager.handoffs.progress(SID)).toBeNull();
  expect(handoffs.interrupted()).toHaveLength(1);
});

/** 只有目标原件，没有首次打开记录；关闸期间单独推进补确认。 */
function delivered(withCwd = true) {
  const h = f.boot(undefined, { manualMailbox: true });
  if (!withCwd) h.manager['cwdOf'].delete(SID);
  const { handoffs, mailbox } = h.dual.local;
  const prepared = handoffs.prepare(handoffs.begin(SID, 'request'), LETTER, { ...REQ.target, engine: 'claude' }, 'turn', [NOTE])!;
  const child = prepared.targetS!, messageId = prepared.messageId!;
  const enqueue = () => h.store.enqueue(child, { messageId, content: [{ type: 'text', text: LETTER }], mode: 'queue', at: Date.now() });
  enqueue();
  const record = handoffs.advance(prepared, 'delivered')!;
  return { h, handoffs, mailbox, record, child, messageId, enqueue };
}

it.each(['登记返回', '通知落盘', '写完成前'])('%s目标转受管，来源通知不签收、不授权', async point => {
  const { h, handoffs, child } = delivered();
  const jobs = h.manager['jobsFor'](SID);
  jobs['notifications'].enqueue(NOTE, true);
  const ack = vi.spyOn(jobs, 'ackNotification');
  const grant = vi.spyOn(jobs['notifications']['persistence'], 'setHandoff');
  let managed = false;
  const check = h.store.hasManagedSession.bind(h.store);
  vi.spyOn(h.store, 'hasManagedSession').mockImplementation(id => (id === child && managed) || check(id));
  if (point === '登记返回') {
    const flow = h.manager.handoffs, register = flow['registerTarget'].bind(flow);
    vi.spyOn(flow as unknown as { registerTarget: typeof register }, 'registerTarget').mockImplementation(async (...args) => {
      const result = await register(...args); managed = true; return result;
    });
  } else if (point === '通知落盘') {
    const flush = jobs.flushPersist.bind(jobs);
    vi.spyOn(jobs, 'flushPersist').mockImplementationOnce(async () => { await flush(); managed = true; });
  } else {
    const advance = handoffs.advance.bind(handoffs);
    vi.spyOn(handoffs, 'advance').mockImplementation((...args) => {
      if (args[1] === 'done') managed = true;
      return advance(...args);
    });
  }
  h.manager.handoffs.recoverSaved();
  await until(() => !h.manager.handoffs.active.has(SID));
  expect(managed).toBe(true);
  expect(handoffs.unfinished()[0]?.state).toBe('delivered');
  expect(ack).not.toHaveBeenCalled();
  expect(grant).not.toHaveBeenCalled();
  expect(jobs.hasPendingNotification(NOTE)).toBe(true);
});

it('受控遗留交接恢复在占用 wrap-up、活动表和 flow 前退出，不普通签收', () => {
  const { h } = delivered();
  const jobs = h.manager['jobsFor'](SID);
  vi.spyOn(jobs, 'controlled', 'get').mockReturnValue(true);
  const begin = vi.spyOn(jobs, 'beginWrapUp'), ack = vi.spyOn(jobs, 'ackNotification');
  const take = vi.spyOn(h.manager.coordinator, 'takeFlow');
  h.manager.handoffs.recoverSaved();
  expect(begin).not.toHaveBeenCalled();
  expect(h.manager.handoffs.active.has(SID)).toBe(false);
  expect(take).not.toHaveBeenCalledWith(SID, 'handoff');
  expect(ack).not.toHaveBeenCalled();
});

it('待投通知的空工具编号不能写成无法恢复的交接记录', () => {
  const h = f.boot(undefined, { manualMailbox: true });
  const { handoffs } = h.dual.local;
  const writing = handoffs.begin(SID, 'request');
  expect(() => handoffs.prepare(writing, LETTER, { ...REQ.target, engine: 'claude' }, 'turn',
    [{ ...NOTE, toolUseId: '' }])).toThrow('交接通知标识不完整');
  expect(handoffs.unfinished()).toContainEqual(writing);
  expect(handoffs.prepare(writing, LETTER, { ...REQ.target, engine: 'claude' }, 'turn', [NOTE])?.state).toBe('prepared');
});

it('补确认只转移原结果编号，不误认同一委派的后续结果', async () => {
  const { h, child, mailbox } = delivered();
  const jobs = h.manager['jobsFor'](SID);
  const other = { ...NOTE, resultId: M(6) };
  jobs['notifications'].enqueue(other, true);
  expect(jobs.hasPendingNotification(other)).toBe(true);
  const ack = vi.spyOn(jobs, 'ackNotification');
  const grant = vi.spyOn(jobs['notifications']['persistence'], 'setHandoff');
  // endHandoff 放行来源普通补投。停在来源受理前，分别观察两个签收阶段。
  const accept = mailbox.accept.bind(mailbox);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const source = vi.spyOn(mailbox, 'accept').mockImplementation(async (...args) => {
    if (args[0].sessionId === SID && args[0].messageId === other.resultId) await gate;
    return accept(...args);
  });
  try {
    h.manager.handoffs.recoverSaved();
    await until(() => source.mock.calls.length);
    expect(h.manager.handoffs.active.has(SID)).toBe(false);
    expect(source.mock.calls.map(([m]) => [m.sessionId, m.messageId])).toEqual([[SID, other.resultId]]);
    expect(ack.mock.calls).toEqual([[[], child]]);
    expect(jobs.hasPendingNotification(other)).toBe(true);
    expect(grant).not.toHaveBeenCalled();
  } finally { release(); }
  await until(() => !jobs.hasPendingNotification(other));
  expect(ack.mock.calls).toEqual([[[], child], [other]]);
  expect(mailbox.messageState(SID, other.resultId)).not.toBe('absent');
  expect(grant).not.toHaveBeenCalled();
  expect(jobs.handoffSaved(child, [NOTE])).toBe(false);
});

it('缺工作区：记录已被另一方忽略，迟到的失败写入不能再发布旧快照', () => {
  const { h, handoffs } = delivered(false);
  const fail = handoffs.confirmationFailed.bind(handoffs);
  vi.spyOn(handoffs, 'confirmationFailed').mockImplementationOnce((record, error) => {
    handoffs.dismissConfirmation(record);
    return fail(record, error);
  });
  const unread = vi.spyOn(h.dots, 'markHandoffUnread');
  h.manager.handoffs.recoverSaved();
  expect(handoffs.unfinished()[0]?.dismissed).toBe(true);
  expect(unread).not.toHaveBeenCalled();
  expect(shown(h)).toBeNull();
});

it('缺工作区：已提醒的确认失败恢复快照但不再次标未读', () => {
  const { h, handoffs, record } = delivered(false);
  handoffs.notified(handoffs.confirmationFailed(record, '工作区缺失')!);
  const unread = vi.spyOn(h.dots, 'markHandoffUnread');
  h.manager.handoffs.recoverSaved();
  expect(h.manager.handoffs.progress(SID)).toEqual({ state: 'failed', error: '工作区缺失' });
  expect(unread).not.toHaveBeenCalled();
});

it('登记时读不到目标原件，立即隔离目标；后续核对恢复也不重投', async () => {
  const { h, mailbox, child, handoffs } = delivered();
  const send = vi.spyOn(h.manager.entries, 'session');
  vi.spyOn(h.store, 'inputState').mockImplementationOnce(() => { throw new SyntaxError('原件损坏'); });
  h.manager.handoffs.recoverSaved();
  expect(mailbox.isIsolated(child)).toBe(true);
  expect(mailbox.isIsolated(SID)).toBe(false);
  await until(() => !shown(h));
  expect(handoffs.unfinished()).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});

it('接管占用失败回滚委派收尾，保留待确认记录', () => {
  const { h, mailbox, handoffs, record } = delivered();
  const jobs = h.manager['jobsFor'](SID);
  vi.spyOn(h.manager.coordinator, 'takeFlow').mockImplementationOnce(() => { throw new SyntaxError('来源队列损坏'); });
  h.manager.handoffs.recoverSaved();
  expect(mailbox.isIsolated(SID)).toBe(true);
  expect(jobs.wrapping).toBe(false);
  expect(h.manager.handoffs.active.has(SID)).toBe(false);
  expect(handoffs.unfinished()).toEqual([record]);
});

it('已隔离来源只补登记，接管和收尾都不重算其队列暂扣', async () => {
  const { h, mailbox, handoffs, child } = delivered();
  mailbox.isolate(SID);
  const take = vi.spyOn(h.manager.coordinator, 'takeFlow');
  const sync = vi.spyOn(h.manager.coordinator, 'syncFlowHolds');
  h.manager.handoffs.recoverSaved();
  await until(() => !shown(h));
  expect(handoffs.unfinished()).toEqual([]);
  expect(h.sessionStore.originOf(child)).toEqual({ kind: 'handoff', sessionId: SID });
  expect(take).not.toHaveBeenCalledWith(SID, 'handoff');
  expect(sync).not.toHaveBeenCalledWith(SID);
});

it.each(['受理恢复', '受理恢复且来源补投成功', '原件撤回', '版本变化'])('补确认期间%s，不能误报交接完成', async point => {
  const { h, handoffs, mailbox, child, messageId, record, enqueue } = delivered();
  const delegate = vi.spyOn(h.manager.entries, 'delegate');
  const accept = vi.spyOn(mailbox, 'accept');
  if (point === '受理恢复') accept.mockRejectedValueOnce(new Error('来源受理失败'));
  const jobs = h.manager['jobsFor'](SID);
  const transfer = vi.spyOn(jobs['notifications']['persistence'], 'setHandoff');
  jobs['notifications'].enqueue(NOTE, true);
  const ack = vi.spyOn(jobs, 'ackNotification');
  h.manager.handoffs.recoverSaved();
  const active = h.manager.handoffs.active.get(SID)!;
  // 登记等待落盘期间撤回；第一次核对后恢复原件，事务内再次核对时已重新受理。
  if (point === '受理恢复' || point === '受理恢复且来源补投成功') {
    h.store.reject(child, messageId);
    const accepted = handoffs.accepted.bind(handoffs);
    vi.spyOn(handoffs, 'accepted').mockImplementationOnce(saved => {
      const result = accepted(saved);
      enqueue();
      return result;
    });
  } else {
    const flush = jobs.flushPersist.bind(jobs);
    vi.spyOn(jobs, 'flushPersist').mockImplementationOnce(async () => {
      await flush();
      if (point === '原件撤回') h.store.reject(child, messageId);
      else handoffs.dismissConfirmation(record);
    });
  }
  await until(() => !h.manager.handoffs.active.has(SID));
  expect(active.info.state).toBe('failed');
  const saved = handoffs.unfinished()[0]!;
  expect(saved).toMatchObject({ state: point === '原件撤回' ? 'prepared' : 'delivered', description: LETTER });
  if (point === '原件撤回') expect(active.record).toMatchObject({ id: saved.id, version: saved.version, state: 'prepared' });
  else if (point === '版本变化') expect(saved.dismissed).toBe(true);
  else {
    const blocked = point === '受理恢复';
    // 结单失败不消费来源通知；后续由来源显式补投，不能给目标授权。
    expect(ack).not.toHaveBeenCalled();
    expect(jobs.hasPendingNotification(NOTE)).toBe(true);
    await h.manager['flushPending'](SID, { allowSpawn: true });
    await until(() => delegate.mock.calls.length);
    expect(await delegate.mock.results[0]!.value).toBe(!blocked);
    expect(delegate).toHaveBeenCalledOnce();
    expect(transfer).not.toHaveBeenCalled();
    expect(accept.mock.calls.map(([m]) => [m.sessionId, m.messageId])).toEqual([[SID, NOTE.resultId]]);
    if (blocked) {
      expect(ack).not.toHaveBeenCalled();
      expect(jobs.hasPendingNotification(NOTE)).toBe(true);
      expect(mailbox.messageState(SID, NOTE.resultId!)).toBe('absent');
    } else {
      expect(ack.mock.calls).toEqual([[NOTE]]);
      expect(jobs.hasPendingNotification(NOTE)).toBe(false);
      expect(mailbox.messageState(SID, NOTE.resultId!)).not.toBe('absent');
    }
    expect(handoffs.accepted(saved)).toBe(true);
    expect(h.store.inputState(child, messageId).item?.content).toEqual([{ type: 'text', text: LETTER }]);
  }
});

it('空闲会话：直接交接只建一个新会话，用目标账号', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  expect(intent(h)).toBe('writing');
  expect(log()).toEqual(['你好']);
  h.recover();
  const sessionId = await finishLetter();
  await finished(h, sessionId!);
});

it('有排队消息时接受：停下当前回合，直接交接在前，旧消息留到交接后由原会话发', async () => {
  const h = await hello();
  h.send('HOLD 进行中', M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  h.send('排队乙', M(4));
  await start(h);
  await wrapping(h);
  expect(log()).toEqual(['你好', 'HOLD 进行中']);
  h.send('交接中再发', M(5));
  h.recover();
  expect(log().filter(t => t !== '新会话')).toEqual(['你好', 'HOLD 进行中']);
  const sessionId = await finishLetter();
  await until(() => log().includes('交接中再发'));
  expect(log().filter(t => t !== '新会话')).toEqual(['你好', 'HOLD 进行中', '排队甲', '排队乙', '交接中再发']);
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

it('有待答复卡片：撤掉卡片后直接交接', async () => {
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

it('正在压缩：等压完再直接交接，压缩期间排队的消息也留到交接后', async () => {
  const h = await hello();
  h.send('/compact', M(2));
  await until(() => log().includes('/compact'), '假命令行未收到压缩命令');
  h.send('排队甲', M(3));
  expect(await start(h)).toMatchObject({ ok: true });
  await new Promise(r => setTimeout(r, 300));
  expect(f.interrupts()).toBe(0);
  expect(log()).toEqual(['你好', '/compact']);
  f.release();
  await wrapping(h);
  expect(log()).toEqual(['你好', '/compact']);
  expect(h.store.inputState(SID, M(3)).item?.content).toEqual([{ type: 'text', text: '排队甲' }]);
  h.recover();
  const sessionId = await finishLetter();
  await until(() => f.inputs().some(t => t.uuid === M(3)), '交接后未收到排队甲的原消息编号');
  await finished(h, sessionId!);
  expect(f.inputs().filter(t => t.uuid === M(3) || t.user?.includes('排队甲'))).toMatchObject([
    { uuid: M(3), user: '排队甲' },
  ]);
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
  expect(next.store.get(SID)?.requests).toHaveLength(1);
  const sessionId = await finishLetter();
  await finished(next, sessionId!);
  expect(next.store.get(SID)?.requests).toEqual([]);
});

it('构造原文失败，放行旧消息', async () => {
  const h = await hello();
  h.send('HOLD 进行中', M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  await start(h, REQ, true);
  await wrapping(h);
  releaseBuild();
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
  const writer = M(2);
  h.dual.local.handoffs.begin(SID, 'legacy', writer);
  if (copy) h.store.receipts.reserve(SID, M(3), [{ messageId: writer, source: 'system', at: 1, mode: 'queue', content: [{ type: 'text', text: HANDOFF_INSTRUCTION }] }], 'prompt', { origin: { kind: 'system' } });
  if (!copy) h.store.intent(SID, 'send', 'pending', { engine: 'claude', accountId: 'a', isNew: false, cwd: h.cwd,
    args: [HANDOFF_INSTRUCTION, h.sessionStore.configOf(SID), writer, 'next', null, 'system'] }, writer);
  const home = copy ? await copy : f.crash();
  await h.close();
  f.clear();
  const next = f.boot(home, { manualMailbox: true });
  if (copy) {
    expect(next.store.receipts.blocked(SID)[0]?.item.messageId).toBe(writer);
    // 开闸时就要作废整理预留，不能等交接接管时再次清理才消失。
    await next.manager.coordinator.recovery.openMailbox();
    expect(next.dual.local.handoffs.unfinished()).toMatchObject([{ state: 'writing', writer }]);
    expect(next.store.receipts.blocked(SID)).toEqual([]);
  } else expect(next.store.intents('send', SID)).toHaveLength(1);
  await next.mainMailbox.start();
  await next.dual.local.mailbox.whenIdle(SID);
  await lost(next);
  expect(next.store.intents('send', SID)).toEqual([]);
  expect(next.store.pending(SID).map(item => item.messageId)).not.toContain(writer);
  expect(next.store.receipts.blocked(SID)).toEqual([]);
  expect(log()).not.toContain('整理');
});

it.each([
  ['意图刚记下', async (h: Host) => { const at = f.crashAt(h.dual.local.handoffs, 'begin'); void start(h); return at; }],
  ['构造原文中', async (h: Host) => { await start(h); await wrapping(h); return f.crash(); }],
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
  await until(() => log().some(t => t.endsWith('排队甲')), '旧消息没有发出');
  await idle(next);
  expect(log().join().match(/排队甲/g)).toHaveLength(1);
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
  ['新会话首条消息刚暂存', (h: Host) => f.crashAt(h.manager as never, 'inheritStageSession' as never, { before: true })],
  ['信箱已受理、委派尚未转移', (h: Host) => f.crashAt(h.manager['jobsFor'](SID), 'transferDelegates', { before: true })],
] as const)('%s时断电：只有一个新会话，旧消息由原会话接着发', async (_name, at) => {
  const h = await hello();
  h.send('HOLD 进行中', M(2));
  await until(() => log().length === 2);
  h.send('排队甲', M(3));
  await start(h);
  await wrapping(h);
  const copy = at(h);
  h.mailbox.start();
  releaseBuild();
  const home = await copy;

  await h.close();
  f.clear();
  const next = f.boot(home);
  const saved = next.dual.local.handoffs;
  const sessionId = (saved.unfinished()[0] ?? saved.pendingTransfers()[0])!.targetS;
  const jobs = next.manager['jobsFor'](SID);
  const transfer = vi.spyOn(jobs, 'transferDelegates');
  next.recover();
  await finished(next, sessionId!);
  expect(transfer).toHaveBeenCalledOnce();
  expect(log()).not.toContain('整理');
  expect(log().filter(t => t === '排队甲')).toHaveLength(1);
});

it.each(['origin', 'sentTail', 'delivered', 'ackTail', 'done', 'edited', 'writeFail'])('%s 受理后断电：登记落盘才完成，两次重启不重投', async point => {
  // 默认夹具的单字母账号在重新加载状态时会被清洗。
  await f.dispose();
  f = crashFixture('claude', undefined, { accounts: [{ id: 'aaaa', placement: 'host' }, { id: 'bbbb', placement: 'host' }] });
  const h = await hello();
  h.state.setSkillOptSession(SID, { target: 'skill:cosyee:hello', stage: 'struct' });
  await h.state.idle();
  await start(h, { organize: { ...REQ.organize, account: 'aaaa' }, target: { ...REQ.target, account: 'bbbb' } });
  await wrapping(h);
  const active = h.manager.handoffs.active.get(SID)!;
  const store = h.dual.local.handoffs;
  const tail = point.endsWith('Tail');
  if (tail) h.send('尾条');
  let snapshot: string;
  if (point === 'writeFail' || point === 'edited') {
    // 让目标消费完原件再断电：这时没有 opening 帮忙恢复绑定，也没有原件可读配置。
    await h.state.idle();
    const blocked = point === 'writeFail' ? vi.spyOn(h.state, 'save').mockImplementation(() => {}) : undefined;
    const barrier = vi.spyOn(h.sessionStore, 'idle');
    barrier.mockRejectedValueOnce(Error('disk'));
    releaseBuild();
    await until(() => shown(h) === 'lost');
    expect(h.manager.handoffs.progress(SID)?.state).toBe('failed');
    expect(active.info.state).toBe('failed');
    expect(h.dual.local.mailbox.holdReasons(SID)).not.toContain('handoff');
    const child = store.unfinished()[0]!.targetS!;
    await idle(h, child);
    if (point === 'edited') h.sessionStore.setConfig(child, { model: 'opus', effort: 'high' });
    await h.state.idle();
    snapshot = f.crash();
    blocked?.mockRestore();
  } else {
    const copy = point === 'origin' ? f.crashAt(h.sessionStore, 'setOrigin', { before: true })
      : point === 'ackTail' ? f.crashAt(store, 'advance', { nth: 3, before: true })
      : f.crashAt(store, 'advance', { nth: point === 'done' ? 3 : 2, before: point === 'sentTail' });
    releaseBuild();
    snapshot = await copy;
  }
  const child = active.toId!;
  await h.close();
  if (point !== 'edited' && point !== 'writeFail') f.clear();
  for (let i = 0; i < 2; i++) {
    const next = f.boot(snapshot, { manualMailbox: true });
    const send = vi.spyOn(next.manager.entries, 'session');
    const first = vi.fn(), created = vi.fn();
    Object.assign(next.manager, { autoTitle: { first, stop() {} }, onSessionCreated: created });
    await next.mainMailbox.start();
    await until(() => !intent(next) && !shown(next));
    if (!i && point !== 'done') {
      expect(first).toHaveBeenCalledWith(child, next.cwd, expect.stringContaining('【直接交接】'));
      expect(created).toHaveBeenCalledWith(child, next.cwd);
    } else {
      expect(first).not.toHaveBeenCalled();
      expect(created).not.toHaveBeenCalled();
    }
    expect(send).not.toHaveBeenCalled();
    expect(next.dual.local.mailbox.holdReasons(SID)).not.toContain('handoff');
    expect.soft(next.sessionStore.originOf(child)).toEqual({ kind: 'handoff', sessionId: SID });
    expect.soft(next.sessionStore.configOf(child)).toMatchObject(point === 'edited'
      ? { model: 'opus', effort: 'high' } : { model: 'sonnet', effort: 'low' });
    expect.soft(next.sessionStore.boundClaudeAccount(child)).toBe('bbbb');
    expect.soft(next.state.getSkillOptSession(child)).toEqual(next.state.getSkillOptSession(SID));
    if (!i && point !== 'edited' && point !== 'writeFail') {
      await until(() => log().includes('新会话'));
      await idle(next, child);
      if (tail) { await until(() => log().includes('尾条')); await idle(next); }
    }
    await next.dual.local.mailbox.whenIdle(child);
    expect(log().filter(t => t === '新会话')).toHaveLength(1);
    if (tail) expect(log().filter(t => t === '尾条')).toHaveLength(1);
    snapshot = f.crash();
    await next.close();
  }
});

it('旧整理意图中断时清除对应的待发送指令', () => {
  const h = f.boot(undefined, { manualMailbox: true });
  const writer = M(1);
  h.store.intent(SID, 'send', 'pending', { engine: 'claude', accountId: 'a', isNew: false, cwd: h.cwd,
    args: [HANDOFF_INSTRUCTION, h.sessionStore.configOf(SID), writer, 'next', null, 'system'] }, writer);
  h.store.intent(SID, 'handoff', 'writing', { cwd: h.cwd, writer });
  expect(h.store.intents('send', SID)).toHaveLength(1);
  h.manager.handoffs.recoverHandoff(SID);
  expect(h.store.intents('send', SID)).toEqual([]);
  expect(shown(h)).toBe('lost');
});

it('旧交接忽略其他编号的失败，新建目标后按原编号收尾', async () => {
  const h = f.boot(undefined, { manualMailbox: true });
  const toId = M(2), msgId = M(3);
  h.store.intent(SID, 'handoff', 'sending', { cwd: h.cwd, msgId, toId });
  h.manager.handoffs.mail = id => id === msgId ? 'pending' : undefined;
  h.manager.handoffs.recoverHandoff(SID);
  const active = h.manager.handoffs.active.get(SID)!;
  await h.manager.handoffs.handoffDelivery(SID, M(4), toId, '其他信件失败');
  expect(h.manager.handoffs.active.get(SID)).toBe(active);
  expect(h.store.intents('handoff', SID)).toHaveLength(1);
  await h.manager.entries.session({ toId, msgId, text: LETTER, mode: 'next', source: 'peer',
    createCwd: h.cwd, handoffFrom: SID, handoff: REQ.target });
  expect(active.info).toMatchObject({ state: 'done', newSessionId: toId });
  expect(h.store.intents('handoff', SID)).toEqual([]);
  expect(shown(h)).toBeNull();
});

it('补确认先等目标登记落盘，失去接管权后不确认委派结果', async () => {
  const { h, handoffs, record } = delivered();
  const jobs = h.manager['jobsFor'](SID);
  jobs['notifications'].enqueue(NOTE, true);
  const ack = vi.spyOn(jobs, 'ackNotification');
  const idle = vi.spyOn(h.sessionStore, 'idle');
  h.manager.handoffs.recoverSaved();
  expect(idle).toHaveBeenCalledOnce();
  h.manager.handoffs.endHandoff(SID, h.manager.handoffs.active.get(SID)!);
  expect(h.manager.handoffs.active.has(SID)).toBe(false);
  await idle.mock.results[0]!.value;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(ack).not.toHaveBeenCalled();
  expect(jobs.hasPendingNotification(NOTE)).toBe(true);
  expect(handoffs.unfinished()).toEqual([record]);
});

it.each(['原账号', '另绑账号'])('补登记目标已绑定%s时只给原账号恢复原件配置', async mode => {
  const { h, child, messageId, handoffs } = delivered();
  const config = { engine: 'claude', model: 'opus', effort: 'high' } as const;
  h.store.reject(child, messageId);
  h.store.enqueue(child, { messageId, content: [{ type: 'text', text: LETTER }], mode: 'queue', at: Date.now(), meta: { config } });
  const accountId = mode === '原账号' ? REQ.target.account : 'a';
  h.sessionStore.bind(child, { engine: 'claude', accountId });
  expect(h.sessionStore.configOf(child)).toBeFalsy();
  h.manager.handoffs.recoverSaved();
  await until(() => !shown(h));
  expect(handoffs.unfinished()).toEqual([]);
  expect(h.sessionStore.boundClaudeAccount(child)).toBe(accountId);
  if (mode === '原账号') expect(h.sessionStore.configOf(child)).toMatchObject({ model: config.model, effort: config.effort });
  else expect(h.sessionStore.configOf(child)).toBeFalsy();
});

it('新会话受理后抛错，断电重启只补确认', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  const send = h.manager.entries.session.bind(h.manager.entries);
  vi.spyOn(h.manager.entries, 'session').mockImplementationOnce(async input => {
    await send(input);
    throw new Error('受理后异常');
  });
  releaseBuild();
  await until(() => !shown(h));
  const saved = h.dual.local.handoffs.unfinished()[0]!;
  const copy = f.crash();
  await h.close();
  f.clear();
  const next = f.boot(copy);
  const delivery = vi.spyOn(next.manager.entries, 'session');
  next.recover();
  await finished(next, saved.targetS!);
  expect(delivery).not.toHaveBeenCalled();
});

it.each(['diskLow', 'readFail', 'prepared', 'attempt', 'attemptTail'])('%s 未受理：两次重启只提示，清除后不复现，重试核对原编号', async point => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  const store = h.dual.local.handoffs;
  const active = h.manager.handoffs.active.get(SID)!;
  const tail = point === 'attemptTail';
  if (tail) h.send('尾条');
  let snapshot: string;
  if (point === 'diskLow' || point === 'readFail') {
    store['db'].exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN OLD.state!='writing' BEGIN SELECT RAISE(ABORT,'disk'); END");
    if (point === 'readFail') vi.spyOn(store, 'accepted').mockImplementation(() => { throw Error('read'); });
    const send = vi.spyOn(h.manager.entries, 'session');
    releaseBuild();
    await until(() => !shown(h));
    expect(active.info.state).toBe('failed');
    expect(send).not.toHaveBeenCalled();
    expect(intent(h)).toBe('prepared');
    snapshot = f.crash();
  } else {
    const copy = point === 'prepared' ? f.crashAt(store, 'prepare') : f.crashAt(h.manager.entries, 'session', { before: true });
    releaseBuild();
    snapshot = await copy;
  }
  await h.close();
  f.clear();
  for (let boot = 0; boot < 3; boot++) {
    const next = f.boot(snapshot, { manualMailbox: true });
    const saved = next.dual.local.handoffs.unfinished()[0]!;
    const send = vi.spyOn(next.manager.entries, 'session');
    const unread = vi.spyOn(next.dots, 'markUnread');
    expect.soft(next.dual.local.handoffs.occupied().has(SID)).toBe(false);
    await next.mainMailbox.start();
    expect(send).not.toHaveBeenCalled();
    expect(next.dual.local.mailbox.holdReasons(SID)).not.toContain('handoff');
    expect(next.manager.coordinator.occupants(SID)).not.toContain('handoff');
    if (!boot) expect(unread).toHaveBeenCalledWith(SID);
    if (tail && !boot) { await until(() => log().includes('尾条')); await idle(next); }
    if (boot === 2) {
      expect(shown(next)).toBeNull();
      expect(await start(next)).toMatchObject({ ok: true });
      if (tail) {
        await wrapping(next);
        expect(next.dual.local.handoffs.unfinished()[0]!.id).not.toBe(saved.id);
        expect(log().filter(t => t === '尾条')).toHaveLength(1);
        releaseBuild();
      }
      await until(() => send.mock.calls.length > 0);
      const target = send.mock.calls[0]![0];
      if (!tail) expect(target).toMatchObject({ toId: saved.targetS, msgId: saved.messageId });
      await finished(next, target.toId);
      expect(log()).not.toContain('整理');
      return;
    }
    await lost(next);
    const receive = vi.fn();
    await next.manager['subscribe']({ send: receive }, SID);
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ t: 'handoff', info: { state: 'failed', error: expect.stringContaining('交接已中断，请重新发起') } }));
    if (boot) next.manager.handoffs.clearLostHandoff(SID);
    snapshot = f.crash();
    await next.close();
  }
});

it('投递尝试已提交、信箱还没收时断电：等用户重试原编号', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  const copy = f.crashAt(h.manager.entries, 'session', { before: true });
  releaseBuild();
  const snapshot = await copy;
  await h.close();
  f.clear();
  const next = f.boot(snapshot);
  const saved = next.dual.local.handoffs.unfinished()[0]!;
  const send = vi.spyOn(next.manager.entries, 'session');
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
  const delivery = vi.spyOn(h.manager.entries, 'session').mockImplementationOnce(async () => {
    db.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs BEGIN SELECT RAISE(ABORT,'disk'); END");
    throw new Error('未受理');
  });
  releaseBuild();
  await until(() => !shown(h));
  expect(active.info.state).toBe('failed');
  expect(h.dual.local.mailbox.holdReasons(SID)).not.toContain('handoff');
  const saved = h.dual.local.handoffs.unfinished()[0]!;
  const copy = f.crash();
  const warn = vi.spyOn(console, 'warn');
  h.manager.handoffs.recoverSaved();
  await until(() => warn.mock.calls.some(([message]) => message === '交接提醒标记未保存，下次启动重试'));
  warn.mockRestore();
  expect.soft(delivery).toHaveBeenCalledOnce();
  await h.close();
  f.clear();
  const next = f.boot(copy);
  const send = vi.spyOn(next.manager.entries, 'session');
  next.recover();
  await next.manager.coordinator.recovery.startRecovery();
  expect(send).not.toHaveBeenCalled();
  await lost(next);
  expect(await start(next)).toMatchObject({ ok: true });
  await finished(next, saved.targetS!);
  expect(log()).not.toContain('整理');
});

it('投递失败已告知后重启不自动投递，新回合后重新构造原文', async () => {
  const h = await hello();
  await start(h);
  await wrapping(h);
  vi.spyOn(h.manager.entries, 'session').mockRejectedValueOnce(new Error('未能新建'));
  releaseBuild();
  await until(() => !shown(h) && intent(h) === 'prepared');
  const saved = h.dual.local.handoffs.unfinished()[0]!;
  expect(saved.error).toBeTruthy();
  const copy = f.crash();
  await h.close();
  f.clear();
  const next = f.boot(copy);
  const deliver = vi.spyOn(next.manager.entries, 'session');
  next.recover();
  await next.manager.coordinator.recovery.startRecovery();
  await until(() => !!next.dual.local.handoffs.unfinished()[0]?.notified);
  expect(next.dual.local.handoffs.unfinished()).toEqual([{ ...saved, notified: true }]);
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

it.each(['整理中', '说明未受理', '旧交接意图'])('空队列开闸到接管之间的交接暂扣：%s', async point => {
  const h = f.boot(undefined, { manualMailbox: true });
  const { handoffs, mailbox } = h.dual.local;
  if (point === '旧交接意图') h.store.intent(SID, 'handoff', 'preparing', { cwd: h.cwd });
  else {
    const record = handoffs.begin(SID, M(1));
    if (point === '说明未受理') handoffs.prepare(record, '交接说明', { ...REQ.target, engine: 'claude' }, M(2));
  }
  const c = h.manager.coordinator;
  await c.recovery.openMailbox();
  const held = point !== '说明未受理';
  expect(mailbox.holdReasons(SID)).toEqual(held ? ['handoff'] : []);
  expect(c.occupants(SID)).toEqual(held ? ['handoff'] : []);
  expect(c.admit(SID, 'delete').action).toBe(held ? 'reject' : 'allow');
});
