import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(async () => { await f.dispose(); });
const source = '33333333-3333-4333-8333-333333333333';
const note = '交接说明原文';
const boot = (copy?: string) => f.boot(copy, { manualMailbox: true });
async function normal(h: Host) {
  h.send('等待接管', undefined, true);
  await until(() => h.store.pending(SID).length === 1);
}
async function chat(h: Host) {
  await until(() => f.received().includes('等待接管'));
  h.send('恢复后继续');
  await until(() => f.received().includes('恢复后继续') && h.manager['runners'].get(SID)?.status === 'idle');
  expect(f.received().filter(t => t !== note)).toEqual(['等待接管', '恢复后继续']);
}

it.each(['prepared', 'delivering', 'delivered', '空数组', '空文字', '来源队列', '来源目录', '记录'])('%s 损坏不阻塞其他会话，重试及三次重启不重投', async point => {
  let h = boot();
  await normal(h);
  const { handoffs, mailbox } = h.dual.local;
  const target = { ...CONFIG, engine: 'claude', account: 'a' } as const;
  const saved = handoffs.prepare(handoffs.begin(source, 'r'), note, target, 'turn')!;
  const child = saved.targetS!;
  const db = handoffs['db'];
  const broken = ['prepared', 'delivering', 'delivered', '空数组', '空文字'].includes(point);
  let raw = '{';
  if (point !== '记录') {
    await mailbox.accept({ sessionId: child, messageId: saved.messageId!, text: note, mode: 'next', config: CONFIG,
      opening: { cwd: h.cwd, machine: 'local', engine: 'claude', accountId: 'a', isNew: true } });
    if (point.startsWith('空')) {
      const original = mailbox['store'].inputState(child, saved.messageId!).item!;
      raw = JSON.stringify({ ...original, content: point === '空数组' ? [] : [{ type: 'text', text: '  ' }] });
    }
    if (broken) db.prepare('UPDATE inputs SET item=? WHERE s=?').run(raw, child);
    if (point !== 'prepared') handoffs.advance(saved, point === 'delivering' ? 'delivering' : 'delivered');
    if (point === '来源队列') db.prepare("INSERT INTO inputs VALUES(?, 'bad','{')").run(source);
  } else db.exec("UPDATE handoffs SET data='{'");
  for (let i = 0; i < 4; i++) {
    if (point !== '来源目录') h.manager['cwdOf'].set(source, h.cwd);
    else if (i) h.manager['cwdOf'].set(source, `${h.cwd}/missing`);
    const { mailbox, handoffs } = h.dual.local;
    const unread = vi.spyOn(h.dots, 'markUnread');
    const send = vi.spyOn(h.manager, 'deliverSessionMessage');
    await expect(h.mainMailbox.start()).resolves.toBeUndefined();
    await expect(h.mainMailbox.start()).resolves.toBeUndefined();
    h.manager.handoffs.recoverSaved();
    if (!i) await chat(h);
    if (broken) {
      expect(mailbox.sessionError(child)).toContain('会话数据损坏');
      expect(h.sessionStore.configOf(child)).toMatchObject(CONFIG);
      expect(h.sessionStore.originOf(child)).toEqual({ kind: 'handoff', sessionId: source });
      expect(handoffs['db'].prepare("SELECT state,json_extract(data,'$.description') AS text FROM handoffs").get()).toEqual({ state: 'done', text: note });
      expect(handoffs['db'].prepare('SELECT item FROM inputs WHERE s=?').get(child)?.item).toBe(raw);
    } else if (point === '来源队列') expect(mailbox.sessionError(source)).toContain('会话数据损坏');
    else if (point === '来源目录') expect(h.manager.handoffs.progress(source)).toBeNull();
    else expect(h.manager.handoffs.progress(source)?.state).toBe('failed');
    if (point !== '来源队列') expect(mailbox.holdReasons(source)).not.toContain('handoff');
    const id = broken ? child : source;
    if (!i || point === '来源目录' || point === '记录') expect(unread.mock.calls.filter(([s]) => s === id)).toHaveLength(i || point === '来源目录' ? 0 : 1);
    expect(send).not.toHaveBeenCalled();
    if (point === '来源目录' || point === '来源队列') await until(() => f.received().includes(note));
    expect(f.received().filter(t => t === note)).toHaveLength(point === '来源目录' || point === '来源队列' ? 1 : 0);
    if (i === 3) {
      if (point === '来源目录') {
        expect(handoffs['db'].prepare('SELECT state FROM handoffs').get()?.state).toBe('done');
        h.manager['cwdOf'].set(source, h.cwd);
        h.manager.handoffs.recoverSaved();
        await until(() => !handoffs.unfinished().length);
        expect(h.manager.handoffs.progress(source)).toBeNull();
        expect(send).not.toHaveBeenCalled();
      }
      break;
    }
    const copy = f.crash();
    await h.close();
    h = boot(copy);
  }
});

it.each(['target', 'stage', 'same', 'empty'])('继承阶段 %s：只为缺失或相同标记补指针', point => {
  const { manager, state, cwd } = boot();
  const mark = { target: 'skill:cosyee:hello', stage: 'struct' } as const;
  const current = point === 'target' ? { ...mark, target: 'skill:cosyee:other' }
    : point === 'stage' ? { ...mark, stage: 'cases' as const } : mark;
  state.setSkillOptSession(source, mark);
  if (point !== 'empty') state.setSkillOptSession(SID, current);
  const move = vi.fn();
  Object.assign(manager, { evolve: { onStageSessionContinued: move } });
  manager['inheritStageSession'](source, SID, cwd, true);
  expect.soft(state.getSkillOptSession(SID)).toEqual(current);
  expect(move).toHaveBeenCalledTimes(point === 'same' || point === 'empty' ? 1 : 0);
});

it('交接确认落库失败，受理核对期间的回执写入随确认一起回滚', () => {
  const { handoffs } = boot().dual.local;
  const saved = handoffs.prepare(handoffs.begin(source, 'r'), note, { ...CONFIG, engine: 'claude', account: 'a' }, 'turn')!;
  const delivered = handoffs.advance(saved, 'delivered')!;
  const db = handoffs['db'];
  db.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs BEGIN SELECT RAISE(ABORT,'disk'); END");
  expect(() => handoffs.advance(delivered, 'done', () => {
    db.prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,?,'confirmed')").run(delivered.targetS, delivered.messageId);
    return 'accepted';
  })).toThrow('disk');
  expect(handoffs.accepted(delivered)).toBe(false);
  expect(handoffs.unfinished()).toEqual([delivered]);
});

it('仅有回执时所有状态均算受理，与信箱旧判断和启动占用一致', () => {
  const { handoffs, mailbox } = boot().dual.local;
  const saved = handoffs.prepare(handoffs.begin(source, 'r'), note, { ...CONFIG, engine: 'claude', account: 'a' }, 'turn')!;
  expect(handoffs.accepted(saved)).toBe(false);
  for (const state of ['reserved', 'confirmed', 'discarded', 'resent', 'withdrawn']) {
    handoffs['db'].prepare('INSERT OR REPLACE INTO delivery_receipts(s,id,state) VALUES(?,?,?)').run(saved.targetS, saved.messageId, state);
    expect(mailbox.messageState(saved.targetS!, saved.messageId!)).not.toBe('absent');
    expect(handoffs.accepted(saved)).toBe(true);
    expect(handoffs.occupied().has(source)).toBe(true);
  }
});

it('空队列开闸仍暂扣遗留整理，隔离后清除待接管占用并跳过放行', async () => {
  const h = boot();
  const { handoffs, mailbox } = h.dual.local;
  const { coordinator } = h.manager;
  const { recovery } = coordinator;
  handoffs.begin(source, 'r');
  await recovery.openMailbox();
  expect(mailbox.holdReasons(source)).toContain('handoff');
  recovery.externalRecovery.add(source);
  recovery.isolate(source, new SyntaxError());
  expect(mailbox.isIsolated(source)).toBe(true);
  expect(coordinator.pendingFlows.has(source)).toBe(false);
  const release = vi.spyOn(recovery, 'releaseRecovery');
  await h.mainMailbox.start();
  expect(release.mock.calls.map(([id]) => id)).not.toContain(source);
});

it.each(['switch', 'fork', 'rewind', 'handoff'])('%s 意图损坏只隔离本会话', async kind => {
  const h = boot();
  await normal(h);
  h.store.intent(source, kind, 'pending', {});
  h.dual.local.handoffs['db'].exec("UPDATE operations SET data='{' WHERE kind!='send'");
  const unread = vi.spyOn(h.dots, 'markUnread');
  await h.mainMailbox.start();
  await chat(h);
  expect(h.dual.local.mailbox.sessionError(source)).toContain('会话数据损坏');
  expect(unread.mock.calls.filter(([id]) => id === source)).toHaveLength(1);
});

it.each(['放行', '中断', '整理'] as const)('开闸后%s读到损坏数据，只隔离当前会话', async point => {
  const h = boot();
  await normal(h);
  const recovery = h.manager.coordinator.recovery;
  await recovery.openMailbox();
  if (point === '放行') recovery.externalRecovery.add(source);
  if (point === '中断') vi.spyOn(h.dots, 'takeInflight').mockReturnValue([{ id: source, phase: 'generating', cwd: h.cwd, at: 1 }]);
  if (point === '整理') {
    h.dual.local.handoffs.begin(source, 'r', 'writer');
    vi.spyOn(h.manager.handoffs, 'dropHandoffTurn').mockImplementation(() => { throw new SyntaxError(); });
  } else {
    const get = h.store.get.bind(h.store);
    vi.spyOn(h.store, 'get').mockImplementation(id => { if (id === source) throw new SyntaxError(); return get(id); });
  }
  await expect(h.mainMailbox.start()).resolves.toBeUndefined();
  expect(h.dual.local.mailbox.isIsolated(source)).toBe(true);
  expect(h.dual.local.mailbox.sessionError(source)).toContain('会话数据损坏');
  await chat(h);
});

it('开闸后放行读库失败仍抛出，不误隔离，同宿主重试成功', async () => {
  const h = boot();
  await normal(h);
  const recovery = h.manager.coordinator.recovery;
  await recovery.openMailbox();
  recovery.externalRecovery.add(source);
  const get = h.store.get.bind(h.store);
  const read = vi.spyOn(h.store, 'get').mockImplementation(id => { if (id === source) h.dual.local.handoffs['db'].prepare('SELECT * FROM missing_table'); return get(id); });
  await expect(h.mainMailbox.start()).rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR' });
  expect(h.dual.local.mailbox.isIsolated(source)).toBe(false);
  read.mockRestore();
  await h.mainMailbox.start();
  await chat(h);
});

it('开闸后交接更新失败仍抛出，同宿主重试放行', async () => {
  const h = boot();
  await normal(h);
  const { handoffs } = h.dual.local;
  handoffs.begin(source, 'r');
  handoffs['db'].exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs BEGIN SELECT RAISE(ABORT,'disk'); END");
  await expect(h.mainMailbox.start()).rejects.toThrow('disk');
  handoffs['db'].exec('DROP TRIGGER refuse');
  await h.mainMailbox.start();
  await chat(h);
  expect(h.manager.handoffs.progress(source)?.state).toBe('failed');
});
