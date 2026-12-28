import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DelegateRecorder } from '../../delegate/record.js';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(async () => { await f.dispose(); });
const boot = (copy?: string) => f.boot(copy, { manualMailbox: true });
const target = { ...CONFIG, engine: 'claude', account: 'a' } as const;
const item = { messageId: 'writer', mode: 'queue', at: 1, content: [{ type: 'text', text: 'note' }] };
const intents = {
  switch: { from: 'a', target: 'b' }, fork: { from: SID, nativeId: 'n', cwd: 'work' },
  rewind: { messageId: 'm', dropTurns: 1 }, handoff: { cwd: 'work', writer: 'writer' },
};
const columns = {
  inputs: { ...item, content: {} }, turns: { messageIds: [1] }, frames: { type: 'user', content: [null] },
  stops: { state: [] }, sessions: { cwd: 'work', account: 1 }, compactions: { id: 'c', origin: 'manual', stage: 1 },
  switch: { ...intents.switch, target: {} }, fork: { ...intents.fork, from: 0 }, rewind: { ...intents.rewind, discard: {} },
  handoff: { ...intents.handoff, writer: {} }, send: { args: 1 }, handoffs: { description: 'note', writer: {} },
  payload: { ...item, messageId: {} }, original: { ...item, meta: { config: 1 } },
  jobs: { conversationId: 1 }, notices: { toolUseId: [] },
};
type Column = keyof typeof columns;
const source = '33333333-3333-4333-8333-333333333333';
async function queue(h: Host, text = 'normal') {
  h.send(text, undefined, true);
  await until(() => h.store.pending(SID).length === 1);
}
function receipt(h: Host, id: string, attempt: string, total: number) {
  h.store.enqueue(id, item as Parameters<Host['store']['enqueue']>[1]);
  h.dual.local.handoffs['db'].prepare("INSERT INTO delivery_receipts(s,id,attempt,position,total,state) VALUES(?,'writer',?,0,?,'reserved')").run(id, attempt, total);
  h.store.intent(id, 'handoff', 'pending', intents.handoff);
}

it('启动持久字段矩阵：坏数据不阻塞同宿主正常收件，崩溃重启仍可见', async () => {
  const recorder = new DelegateRecorder(f.cwd);
  const delegates = recorder['store']['db'];
  const cases: { id: string; field: Column; label: string; child?: string }[] = [];
  let h = boot();
  try {
    const { handoffs } = h.dual.local, db = handoffs['db'];
    for (const field of Object.keys(columns) as Column[]) {
      for (const raw of ['{', 'null', '[]', '{}', '0', JSON.stringify(columns[field])]) {
        const id = randomUUID();
        let child: string | undefined;
        switch (field) {
          case 'inputs': db.prepare("INSERT INTO inputs VALUES(?,'writer',?)").run(id, raw); break;
          case 'sessions':
            db.prepare("INSERT INTO sessions VALUES(?,?,'v')").run(id, raw);
            h.store.intent(id, 'switch', 'drain', intents.switch);
            break;
          case 'turns': case 'frames':
            db.prepare("INSERT INTO turns VALUES(?,'t',?,NULL)").run(id, field === 'turns' ? raw : '{"messageIds":["writer"]}');
            db.prepare("INSERT INTO inflight(s,t) VALUES(?,'t')").run(id);
            if (field === 'frames') {
              db.prepare("INSERT INTO frames VALUES(?,'t',1,?)").run(id, raw);
              db.prepare("INSERT INTO locations VALUES(?,'writer',1)").run(id);
            }
            h.store.intent(id, 'handoff', 'pending', intents.handoff);
            break;
          case 'stops':
            h.bindAccount(id, 'a');
            h.sessionStore.setConfig(id, CONFIG);
            h.store.insertOpening(id, { cwd: h.cwd, accountId: 'a', engine: 'claude', machine: 'local', isNew: true, at: 1 });
            db.prepare('INSERT INTO stops VALUES(?,?,1)').run(id, raw);
            db.prepare("INSERT INTO inputs VALUES(?,'writer',?)").run(id, JSON.stringify({ ...item, state: 'held', heldReason: 'restart' }));
            break;
          case 'compactions':
            db.prepare('INSERT INTO compactions VALUES(?,?)').run(id, raw);
            db.prepare("INSERT INTO inputs VALUES(?,'writer',?)").run(id, JSON.stringify({ ...item, state: 'held', heldReason: 'compact' }));
            break;
          case 'payload':
            receipt(h, id, 'a', 1);
            db.prepare("INSERT INTO delivery_origins(s,attempt,origin,head,payload) VALUES(?,'a','system','writer',?)").run(id, raw);
            break;
          case 'handoffs': case 'original': case 'jobs': case 'notices': {
            const saved = handoffs.prepare(handoffs.begin(id, 'r'), 'note', target, 't')!;
            if (field === 'handoffs') db.prepare('UPDATE handoffs SET data=? WHERE s=?').run(raw, id);
            else if (field === 'original') {
              child = saved.targetS!;
              db.prepare('INSERT INTO inputs VALUES(?,?,?)').run(child, saved.messageId, raw);
            } else {
              handoffs.advance(saved, 'delivered');
              delegates.prepare('INSERT INTO sessions VALUES(?,1)').run(id);
              delegates.prepare(`INSERT INTO ${field}(owner,id,pos,data) VALUES(?,'j',1,?)`).run(id, raw);
            }
            break;
          }
          default: db.prepare("INSERT INTO operations VALUES(?,?,'m','pending',?,1)").run(id, field, raw);
        }
        cases.push({ id, field, child, label: `${field}: ${raw}` });
      }
    }
    for (const [attempt, total] of [['', 1], ['a', 2]] as const) {
      const id = randomUUID();
      receipt(h, id, attempt, total);
      expect.soft(() => h.store.receipts.blocked(id)).toThrow('未决投递记录不完整');
      cases.push({ id, field: 'payload', label: `回执 ${attempt}/${total}` });
    }
    for (let round = 0; round < 2; round++) {
      Object.assign(h.manager, { delegateRecord: recorder });
      for (const { id } of cases) h.manager['cwdOf'].set(id, h.cwd);
      const normal = randomUUID();
      h.bindAccount(normal, 'a');
      h.sessionStore.setConfig(normal, CONFIG);
      h.sendTo(normal, `normal${round}`, undefined, true);
      await until(() => h.store.pending(normal).length === 1);
      if (!round) {
        await h.manager.coordinator.recovery.openMailbox();
        for (const { id, field, label } of cases) {
          if (field === 'handoffs') {
            const saved = db.prepare('SELECT data FROM handoffs WHERE s=?').get(id)!;
            expect.soft(JSON.parse(String(saved.data)), label).toEqual({ error: '交接整理已中断，请重新发起交接。' });
          }
        }
      }
      await h.mainMailbox.start();
      await h.mainMailbox.start();
      await until(() => f.received().includes(`normal${round}`) && h.manager['runners'].get(normal)?.status === 'idle', `正常会话 ${round}`);
      const { mailbox, handoffs } = h.dual.local;
      for (const { id, field, label, child } of cases) {
        if (field === 'handoffs') {
          expect.soft(h.manager.handoffs.progress(id)?.state, label).toBe('failed');
          const row = handoffs['db'].prepare('SELECT state,data FROM handoffs WHERE s=?').get(id)!;
          expect.soft(row.state, label).toBe('interrupted');
          expect.soft(JSON.parse(String(row.data)), label).toEqual({ error: '交接整理已中断，请重新发起交接。', notified: true });
        } else if (field === 'send') {
          expect.soft(handoffs['db'].prepare("SELECT 1 FROM operations WHERE s=? AND kind='send'").get(id), label).toBeTruthy();
        } else {
          expect.soft(mailbox.sessionError(child ?? id), label).toContain('会话数据损坏');
          if (child) expect.soft(handoffs['db'].prepare("SELECT state,json_extract(data,'$.description') AS text FROM handoffs WHERE s=?").get(id), label).toEqual({ state: 'done', text: 'note' });
        }
      }
      if (!round) {
        await h.state.idle();
        const copy = f.crash();
        await h.close();
        h = boot(copy);
      }
    }
  } finally { await recorder.close(); }
}, 60000);

it.each(['switch', 'fork', 'rewind', 'handoff'] as const)('%s 接管 SQLite 故障拒绝启动，撤销占用后原宿主可重试', async kind => {
  const h = boot();
  await queue(h);
  const { handoffs, mailbox } = h.dual.local;
  const legacy = kind === 'handoff';
  h.store.intent(source, kind, legacy ? 'done' : 'pending', legacy ? { cwd: h.cwd, msgId: 'm', toId: SID } : intents[kind]);
  await h.manager.coordinator.recovery.openMailbox();
  const fail = () => { handoffs['db'].prepare('SELECT * FROM missing_table'); };
  const get = h.store.get.bind(h.store);
  const spy = legacy ? vi.spyOn(h.manager.coordinator, 'takeFlow').mockImplementationOnce(fail)
    : vi.spyOn(h.store, 'get').mockImplementation(id => { if (id === source) fail(); return get(id); });
  await expect(h.mainMailbox.start()).rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR' });
  expect(h.manager.handoffs.active.has(source)).toBe(false);
  expect(mailbox.isIsolated(source)).toBe(false);
  spy.mockRestore();
  await h.mainMailbox.start();
  await until(() => f.received().includes('normal'));
  if (legacy) expect(h.store.intents(kind, source)).toHaveLength(0);
});

it.each(['登记', '确认', '目录'] as const)('已受理后%s故障持续可见，重复接管不再投递', async point => {
  const h = boot();
  await queue(h);
  const { handoffs } = h.dual.local, db = handoffs['db'];
  const saved = handoffs.prepare(handoffs.begin(source, 'r'), 'note', target, 't')!;
  handoffs.advance(saved, 'delivered');
  h.bindAccount(source, 'a');
  h.sessionStore.setConfig(source, CONFIG);
  if (point === '目录') h.manager['cwdOf'].set(source, `${h.cwd}/missing`);
  const get = h.store.inputState.bind(h.store);
  const read = vi.spyOn(h.store, 'inputState').mockImplementation((id, key) => {
    if (point === '登记' && id === saved.targetS) db.prepare('SELECT * FROM missing_table');
    return get(id, key);
  });
  const send = vi.spyOn(h.manager, 'deliverSessionMessage');
  if (point === '确认') db.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk'); END");
  await h.mainMailbox.start();
  await until(() => f.received().includes('normal'));
  if (point !== '目录') {
    expect(h.manager.handoffs.progress(source)?.state).toBe('failed');
    expect(h.state.state.unread[source]).toBeTruthy();
    expect(handoffs.unfinished()[0]).toMatchObject({ state: 'delivered', description: 'note', error: expect.any(String) });
    expect(h.manager.handoffs.active.has(source)).toBe(false);
    read.mockRestore();
    db.exec('DROP TRIGGER IF EXISTS refuse');
    if (point === '登记') {
      expect(await h.manager.startHandoff(source, { organize: target, target })).toMatchObject({ ok: true });
    } else h.manager.handoffs.recoverSaved();
    await until(() => !handoffs.unfinished().length);
  }
  expect(handoffs.unfinished()).toHaveLength(0);
  expect(h.manager.handoffs.progress(source)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('文件系统错误上抛，参数绑定失败保留业务处理，无处理则隔离', () => {
  const h = boot(), recovery = h.manager.coordinator.recovery;
  const db = h.dual.local.handoffs['db'];
  const handle = vi.fn();
  const failure = (run: () => void) => {
    try { run(); } catch (error) { return error; }
    throw new Error('未触发预期错误');
  };
  const missing = failure(() => readFileSync(`${h.cwd}/missing-${randomUUID()}`));
  expect(() => recovery.isolate(source, missing, handle)).toThrow(missing as Error);
  const range = failure(() => db.prepare('SELECT ?').get(1, 2));
  expect(range).toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 25 });
  recovery.isolate(source, range, handle);
  expect(handle).toHaveBeenCalledOnce();
  expect(h.dual.local.mailbox.isIsolated(source)).toBe(false);
  recovery.isolate(source, range);
  expect(h.dual.local.mailbox.isIsolated(source)).toBe(true);
});

it('未决收尾晚到异常也释放检查占用', async () => {
  const h = boot();
  const { mailbox } = h.dual.local, recovery = h.manager.coordinator.recovery;
  receipt(h, source, 'a', 1);
  h.store.finishIntent(source, 'handoff');
  await queue(h);
  const blocked = mailbox.hasBlockedDelivery.bind(mailbox);
  vi.spyOn(mailbox, 'hasBlockedDelivery').mockImplementation(id => {
    if (id === source && recovery['checks'].has(id)) throw new SyntaxError();
    return blocked(id);
  });
  vi.spyOn(recovery as never as { settleDelivery(): Promise<boolean> }, 'settleDelivery').mockResolvedValue(false);
  await h.mainMailbox.start();
  await until(() => f.received().includes('normal') && mailbox.isIsolated(source));
  expect(recovery.busy(source)).toBe(false);
});

it('扫描后截断和未受理交接跨重启各只提醒一次', async () => {
  let h = boot();
  const { handoffs } = h.dual.local;
  handoffs.begin(source, 'bad');
  handoffs['db'].exec("UPDATE handoffs SET data='{'");
  handoffs.prepare(handoffs.begin(SID, 'r'), 'note', target, 't');
  await h.manager.coordinator.recovery.openMailbox();
  for (let i = 0; i < 2; i++) {
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    h = boot(copy);
    const unread = vi.spyOn(h.dots, 'markUnread');
    const emit = vi.spyOn(h.manager as never as { emit(id: string, ev: { t: string }): void }, 'emit');
    await h.mainMailbox.start();
    for (const id of [source, SID]) {
      expect(h.manager.handoffs.progress(id)?.state).toBe('failed');
      expect.soft(unread.mock.calls.filter(([s]) => s === id)).toHaveLength(1 - i);
      expect.soft(emit.mock.calls.filter(([s, ev]) => s === id && ev.t === 'handoff')).toHaveLength(1 - i);
    }
  }
});
