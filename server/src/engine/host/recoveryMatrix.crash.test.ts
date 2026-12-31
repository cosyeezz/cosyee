import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InputConfigField } from '../runtime/persisted.js';
import { Session } from '../runtime/session.js';
import { HttpError } from '../../workspaces.js';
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
const notice = { conversationId: 'dlg_' + 'c'.repeat(24), taskId: 'task_' + 'a'.repeat(32), toolUseId: 'u', resultId: 'res_' + 'b'.repeat(32) };
const config = { ...CONFIG, engine: 'claude', ultracode: false, permissionMode: 'auto' } satisfies Record<InputConfigField, unknown>;
const legacy = { cwd: 'work', engine: 'claude', accountId: 'a', isNew: true, args: ['legacy', config, 'm', 'next', 'continue', 'peer', true] };
const parts = [...item.content, { type: 'file', path: 'note' }, { type: 'image', path: 'picture', data: 'AA==' }];
const input = { ...item, content: parts, state: 'held', heldReason: 'restart', meta: { holdReasons: ['restart'], config } };
const columns = {
  inputs: input, turns: { messageIds: ['writer'] }, frames: { type: 'user', content: parts },
  stops: { state: 'stopped', account: 'a', cwd: 'work' },
  sessions: { cwd: 'work', account: { type: 'claude', machine: 'local', accountId: 'a' }, requests: [{ requestId: 'q' }] },
  compactions: { id: 'c', origin: 'manual', stage: 'compact', attempt: 1, resume: true, startedAt: 1, focus: '', userFocus: '' },
  switch: { ...intents.switch, ...CONFIG }, fork: { ...intents.fork, messageId: 'm' },
  rewind: { ...intents.rewind, discard: ['m'], anchor: 'a' },
  handoff: { ...intents.handoff, notifications: [notice], msgId: 'm', toId: SID }, send: legacy,
  handoffs: { description: 'note', target, writer: 'w', error: 'e', dismissed: false, notified: false, notifications: [notice], lastTurnId: 't' },
  payload: { ...item, content: parts }, original: input,
  jobs: { conversationId: 'c', toolUseId: 'u', description: 'd', agent: 'a', background: true, state: 'done', startedAt: 1 },
  notices: { conversationId: 'c', toolUseId: 'u', status: 'done', description: 'd', result: 'r' },
};
// 每次只替换一处；数组既检查容器也检查成员。
function* corrupt(value: unknown): Generator<unknown> {
  if (Array.isArray(value)) {
    yield {};
    for (const [i, entry] of value.entries()) for (const bad of corrupt(entry)) yield value.map((v, j) => i === j ? bad : v);
  } else if (value && typeof value === 'object') {
    yield 1;
    for (const [key, entry] of Object.entries(value)) {
      for (const bad of corrupt(entry)) yield { ...value, [key]: bad };
    }
  } else yield {};
}
type Column = keyof typeof columns;
const source = '33333333-3333-4333-8333-333333333333';
async function queue(h: Host, text = 'normal') {
  h.send(text, undefined, true);
  await until(() => h.store.pending(SID).length === 1);
}
function accepted(h: Host, saved: { targetS: string | null; messageId: string | null }) {
  h.dual.local.handoffs['db'].prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,?,'confirmed')").run(saved.targetS, saved.messageId);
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
      for (let raw of new Set(['{', 'null', '[]', '{}', '0', ...Array.from(corrupt(columns[field]), v => JSON.stringify(v)),
        ...(field === 'original' ? [[], [{ type: 'text', text: '' }]].map(content => JSON.stringify({ ...item, content })) : []),
        ...(['inputs', 'payload', 'original'].includes(field) ? [JSON.stringify({ ...item, messageId: 'wrong' })] : [])])) {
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
              raw = raw.replace('"messageId":"writer"', `"messageId":"${saved.messageId}"`);
              db.prepare('INSERT INTO inputs VALUES(?,?,?)').run(child, saved.messageId, raw);
            } else {
              accepted(h, saved);
              handoffs.advance(saved, 'delivered');
              delegates.prepare('INSERT INTO sessions VALUES(?,1)').run(id);
              delegates.prepare(`INSERT INTO ${field}(owner,id,pos,data) VALUES(?,'j',1,?)`).run(id, raw);
            }
            break;
          }
          default: db.prepare("INSERT INTO operations VALUES(?,?,'m',?,?,1)").run(id, field, field === 'handoff' ? 'sending' : 'pending', raw);
        }
        // 还要核对读取边界，避免下游二次报错掩盖漏校验。
        if (raw !== '{') {
          if (field === 'turns') expect.soft(() => h.store.turnInput(id, 't'), raw).toThrow('回合记录损坏');
          if (Object.hasOwn(intents, field)) expect.soft(() => h.store.intents(field, id), raw).toThrow('操作意图损坏');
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
    for (const position of [null, -1, 99, 0.5]) {
      const id = randomUUID();
      receipt(h, id, 'a', 1);
      db.prepare('UPDATE delivery_receipts SET position=? WHERE s=?').run(position, id);
      expect.soft(() => h.store.receipts.blocked(id), `位置 ${position}`).toThrow('未决投递记录不完整');
      cases.push({ id, field: 'payload', label: `位置 ${position}` });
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
        await expect(h.manager.coordinator.recovery.openMailbox()).resolves.toBeUndefined();
        for (const { id, field, label } of cases) {
          if (field === 'handoffs') {
            const saved = db.prepare('SELECT data FROM handoffs WHERE s=?').get(id)!;
            expect.soft(JSON.parse(String(saved.data)), label).toEqual({ error: '交接整理已中断，请重新发起交接。' });
          }
        }
      }
      await expect(h.mainMailbox.start()).resolves.toBeUndefined();
      await expect(h.mainMailbox.start()).resolves.toBeUndefined();
      await until(() => f.received().includes(`normal${round}`) && h.manager['runners'].get(normal)?.status === 'idle', `正常会话 ${round}`);
      const { mailbox, handoffs } = h.dual.local;
      for (const { id, field, label, child } of cases) {
        if (field === 'handoffs') {
          expect.soft(h.manager.handoffs.progress(id)?.state, label).toBe('failed');
          const row = handoffs['db'].prepare('SELECT state,data FROM handoffs WHERE s=?').get(id)!;
          expect.soft(row.state, label).toBe('interrupted');
          expect.soft(JSON.parse(String(row.data)), label).toEqual({ error: '交接整理已中断，请重新发起交接。', notified: true });
        } else if (field === 'send') {
          expect.soft(handoffs['db'].prepare('SELECT 1 FROM inputs WHERE s=?').get(id), label).toBeUndefined();
          expect.soft(mailbox.sessionError(id), label).toContain('会话数据损坏');
          expect.soft(h.state.state.unread[id], label).toBeTruthy();
          expect.soft(handoffs['db'].prepare("SELECT 1 FROM operations WHERE s=? AND kind='send'").get(id), label).toBeTruthy();
        } else {
          expect.soft(mailbox.sessionError(child ?? id), label).toContain('会话数据损坏');
          if (label.startsWith('位置')) expect.soft(h.store.receipts.stateOf(id, 'writer')?.state).toBe('reserved');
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

it('未决扫描不依赖零号：普通与系统头、越界、空位置和缺首多成员', async () => {
  let h = boot();
  const db = h.dual.local.handoffs['db'], ids: string[] = [];
  await queue(h);
  for (const system of [false, true]) for (const position of [99, null, 1]) {
    const id = randomUUID();
    ids.push(id);
    if (system) db.prepare("INSERT INTO delivery_origins(s,attempt,origin,head,payload) VALUES(?,'a','system','writer',?)").run(id, JSON.stringify(item));
    else db.prepare("INSERT INTO inputs VALUES(?,'writer',?)").run(id, JSON.stringify(item));
    db.prepare("INSERT INTO delivery_receipts(s,id,attempt,position,total,state) VALUES(?,'writer','a',?,?,'reserved')").run(id, position, position === 1 ? 2 : 1);
    if (position === 1) {
      db.prepare("INSERT INTO inputs VALUES(?,'other',?)").run(id, JSON.stringify({ ...item, messageId: 'other' }));
      db.prepare("INSERT INTO delivery_receipts(s,id,attempt,position,total,state) VALUES(?,'other','a',2,2,'reserved')").run(id);
    }
  }
  for (let round = 0; round < 2; round++) {
    const r = h.store.receipts;
    expect.soft(r.pendingSessions().map(x => x.sessionId).sort()).toEqual(ids.sort());
    await expect(h.mainMailbox.start()).resolves.toBeUndefined();
    await expect(h.mainMailbox.start()).resolves.toBeUndefined();
    await until(() => f.received().includes('normal'));
    for (const id of ids) {
      expect.soft(h.dual.local.mailbox.sessionError(id)).toContain('会话数据损坏');
      expect.soft(r.hasPending(id, 'a', null)).toBe(true);
      expect.soft(r.turnOf(id, 'a')).toEqual({ turnId: 'a', steer: false });
      expect.soft(r.stateOf(id, 'writer')?.state).toBe('reserved');
    }
    if (!round) {
      await h.state.idle();
      const copy = f.crash();
      await h.close();
      h = boot(copy);
    }
  }
});

it('启动跳过已删除会话的残缺未决组，只隔离未删除会话', async () => {
  const h = boot(), { mailbox, handoffs } = h.dual.local;
  h.state.state.deleted[source] = { cwd: h.cwd, title: '已删除', deletedAt: 1 };
  const live = [SID, 'constructor', 'toString', 'valueOf', '__proto__'];
  for (const id of [source, ...live]) {
    handoffs['db'].prepare("INSERT INTO delivery_receipts(s,id,attempt,position,total,state) VALUES(?,'m','a',0,2,'reserved')").run(id);
  }
  await expect(h.mainMailbox.start()).resolves.toBeUndefined();
  for (const id of live) expect(mailbox.isIsolated(id), id).toBe(true);
  expect(mailbox.isIsolated(source)).toBe(false);
  expect(h.state.state.unread[source]).toBeUndefined();
  expect(h.store.receipts.stateOf(source, 'm')?.state).toBe('reserved');
});

it('重试头位置损坏不丢未决身份', () => {
  const h = boot(), db = h.dual.local.handoffs['db'];
  db.prepare("INSERT INTO delivery_origins(s,attempt,origin,head,retry_token) VALUES(?,'a','retry','writer','token')").run(source);
  db.prepare("INSERT INTO delivery_receipts(s,id,attempt,position,total,state) VALUES(?,'writer','a',99,1,'reserved')").run(source);
  expect(h.store.receipts.retryState(source, 'token')).toBe('reserved');
});

it('重复位置不结清整理回执', async () => {
  const h = boot(), db = h.dual.local.handoffs['db'];
  await queue(h);
  // 模拟旧库丢失唯一性约束，保留同名查询索引。
  db.exec("DROP INDEX delivery_reserved; CREATE INDEX delivery_reserved ON delivery_receipts(s,attempt,position) WHERE state='reserved'");
  receipt(h, source, 'a', 2);
  db.prepare("INSERT INTO inputs VALUES(?,'other',?)").run(source, JSON.stringify({ ...item, messageId: 'other' }));
  db.prepare("INSERT INTO delivery_receipts(s,id,attempt,position,total,state) VALUES(?,'other','a',0,2,'reserved')").run(source);
  expect.soft(() => h.store.receipts.blocked(source)).toThrow('未决投递记录不完整');
  await expect(h.mainMailbox.start()).resolves.toBeUndefined();
  await expect(h.mainMailbox.start()).resolves.toBeUndefined();
  await until(() => f.received().includes('normal'));
  expect(h.dual.local.mailbox.sessionError(source)).toContain('会话数据损坏');
  expect(db.prepare("SELECT count(*) n FROM delivery_receipts WHERE s=? AND state='reserved'").get(source)?.n).toBe(2);
});

it('旧发送只剩放弃回执时清除意图，不重建原件', async () => {
  const h = boot(), { mailbox, handoffs } = h.dual.local;
  h.store.intent(source, 'send', 'waiting', legacy, 'm');
  handoffs['db'].prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,'m','discarded')").run(source);
  await h.manager.coordinator.recovery.openMailbox();
  expect(h.store.inputState(source, 'm')).toMatchObject({ state: 'discarded', item: undefined });
  expect(h.store.intents('send', source)).toEqual([]);
  expect(mailbox.isIsolated(source)).toBe(false);
});

it('旧发送迁移写入后原件缺失，回滚首次打开记录并保留意图', async () => {
  const h = boot(), { mailbox, handoffs } = h.dual.local;
  h.store.intent(source, 'send', 'waiting', legacy, 'm');
  handoffs['db'].exec(`CREATE TEMP TRIGGER lose_input AFTER INSERT ON inputs WHEN NEW.s='${source}'
    BEGIN DELETE FROM inputs WHERE s=NEW.s AND id=NEW.id; END`);
  await h.manager.coordinator.recovery.openMailbox();
  expect(mailbox.isIsolated(source)).toBe(true);
  expect(h.store.intents('send', source)).toMatchObject([{ id: 'm', data: legacy }]);
  expect(mailbox.opening(source)).toBeFalsy();
});

it('旧发送损坏隔离后不重新挂回交接占用', async () => {
  const h = boot();
  h.dual.local.handoffs.begin(source, 'r');
  h.store.intent(source, 'send', 'waiting', {}, 'm');
  await h.manager.coordinator.recovery.openMailbox();
  expect(h.dual.local.mailbox.sessionError(source)).toContain('会话数据损坏');
  expect(h.manager.coordinator.pendingFlows.has(source)).toBe(false);
});

it('旧发送迁移 SQLite 故障拒绝启动，同宿主排障重试只投一次', async () => {
  let h = boot();
  await queue(h);
  h.bindAccount(source, 'a');
  h.sessionStore.setConfig(source, CONFIG);
  h.store.intent(source, 'send', 'waiting', { ...legacy, cwd: h.cwd, args: ['legacy', CONFIG, 'm', 'next'] }, 'm');
  const db = h.dual.local.handoffs['db'];
  db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON inputs WHEN NEW.s='${source}' BEGIN SELECT RAISE(ABORT,'disk'); END`);
  await expect(h.mainMailbox.start()).rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 1811 });
  expect(h.store.intents('send', source)).toHaveLength(1);
  expect(h.dual.local.mailbox.isIsolated(source)).toBe(false);
  db.exec('DROP TRIGGER refuse');
  for (let i = 0; i < 3; i++) {
    await h.mainMailbox.start();
    await h.mainMailbox.start();
    expect(h.store.intents('send', source)).toHaveLength(0);
    await until(() => f.received().includes('normal') && f.received().includes('legacy'));
    expect(f.received().filter(t => t === 'legacy')).toHaveLength(1);
    if (i === 2) break;
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    h = boot(copy);
  }
});

it.each(['登记返回', '通知落盘', '写完成前'])('%s重新核实原件与回执', async point => {
  const h = boot(), { handoffs, mailbox } = h.dual.local, flow = h.manager.handoffs;
  const db = handoffs['db'];
  const cases = ['消失', '变空', '剩回执', '仅隔离'].map(change => {
    const id = randomUUID();
    h.manager['cwdOf'].set(id, h.cwd);
    const saved = handoffs.prepare(handoffs.begin(id, 'r'), 'note', target, 't')!;
    db.prepare('INSERT INTO inputs VALUES(?,?,?)').run(saved.targetS, saved.messageId, JSON.stringify({ ...item, messageId: saved.messageId }));
    const jobs = h.manager['jobsFor'](id);
    const inject = () => {
      if (change === '仅隔离') return mailbox.isolate(saved.targetS!);
      if (change === '变空') db.prepare("UPDATE inputs SET item=json_set(item,'$.content',json('[]')) WHERE s=?").run(saved.targetS);
      else db.prepare('DELETE FROM inputs WHERE s=?').run(saved.targetS);
      if (change === '剩回执') accepted(h, saved);
    };
    if (point === '通知落盘') {
      const flush = jobs.flushPersist.bind(jobs);
      vi.spyOn(jobs, 'flushPersist').mockImplementationOnce(async () => { await flush(); inject(); });
    }
    return { id, saved, change, inject, ack: vi.spyOn(jobs, 'ackNotification') };
  });
  if (point === '登记返回') {
    const register = flow['registerTarget'].bind(flow);
    vi.spyOn(flow as unknown as { registerTarget: typeof register }, 'registerTarget').mockImplementation(async (...params) => {
      const result = await register(...params);
      if (params[0] === 'handoff') cases.find(c => c.id === params[1])!.inject();
      return result;
    });
  } else if (point === '写完成前') {
    const advance = handoffs.advance.bind(handoffs);
    vi.spyOn(handoffs, 'advance').mockImplementation((...params) => {
      if (params[1] === 'done') cases.find(c => c.saved.id === params[0].id)!.inject();
      return advance(...params);
    });
  }
  flow.recoverSaved();
  await until(() => !flow.active.size);
  for (const { id, saved, change, ack } of cases) {
    expect.soft(db.prepare("SELECT state,json_extract(data,'$.description') note FROM handoffs WHERE s=?").get(id), change)
      .toEqual({ state: change === '消失' ? 'prepared' : 'done', note: change === '剩回执' ? null : 'note' });
    expect.soft(mailbox.isIsolated(saved.targetS!), change).toBe(change === '变空' || change === '仅隔离');
    expect.soft(flow.progress(id)?.state, change).toBe(change === '消失' ? 'failed' : undefined);
    expect.soft(ack).toHaveBeenCalledTimes(change === '消失' ? 0 : 1);
  }
});

it('接管后受理证据消失，不重投也不确认', async () => {
  const h = boot(), { handoffs } = h.dual.local;
  h.manager['cwdOf'].set(source, h.cwd);
  const saved = handoffs.prepare(handoffs.begin(source, 'r'), 'note', target, 't')!;
  accepted(h, saved);
  const send = vi.spyOn(h.manager.entries, 'session');
  const take = h.manager.coordinator.takeFlow.bind(h.manager.coordinator);
  vi.spyOn(h.manager.coordinator, 'takeFlow').mockImplementationOnce((...params) => {
    handoffs['db'].prepare('DELETE FROM delivery_receipts WHERE s=?').run(saved.targetS);
    return take(...params);
  });
  await h.mainMailbox.start();
  await h.state.idle();
  expect(send).not.toHaveBeenCalled();
  expect(h.manager.handoffs.progress(source)?.error).toContain('中断');
  expect(handoffs.unfinished()[0]?.description).toBe('note');
});

it('delivered 无受理证据不占用、不确认，跨宿主只提示一次并可按原编号重试', async () => {
  let h = boot();
  await queue(h);
  const store = h.dual.local.handoffs;
  const saved = store.prepare(store.begin(source, 'r'), 'note', target, 't')!;
  store.advance(saved, 'delivered');
  for (let i = 0; i < 3; i++) {
    const { handoffs } = h.dual.local;
    h.manager['cwdOf'].set(source, h.cwd);
    const send = vi.spyOn(h.manager.entries, 'session');
    const unread = vi.spyOn(h.dots, 'markUnread');
    expect.soft(handoffs.occupied().has(source)).toBe(false);
    await h.mainMailbox.start();
    await h.mainMailbox.start();
    await until(() => f.received().includes('normal'));
    expect(h.manager.handoffs.progress(source)).toMatchObject({ state: 'failed', error: expect.stringContaining('中断') });
    expect(unread.mock.calls.filter(([s]) => s === source)).toHaveLength(i ? 0 : 1);
    expect(send).not.toHaveBeenCalled();
    expect(handoffs.unfinished()).toMatchObject([{ state: 'prepared', description: 'note' }]);
    expect(handoffs.reusable(source, 't', handoffs)).toMatchObject({ state: 'prepared', description: 'note', messageId: saved.messageId, targetS: saved.targetS });
    if (i === 2) break;
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    h = boot(copy);
  }
});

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

it.each(['登记', '确认', '创建通知', '目录'] as const)('已受理后%s故障持续可见，重复接管不再投递', async point => {
  const h = boot();
  await queue(h);
  const { handoffs } = h.dual.local, db = handoffs['db'];
  const saved = handoffs.prepare(handoffs.begin(source, 'r'), 'note', target, 't')!;
  accepted(h, saved);
  handoffs.advance(saved, 'delivered');
  h.bindAccount(source, 'a');
  h.sessionStore.setConfig(source, CONFIG);
  if (point === '目录') h.manager['cwdOf'].set(source, `${h.cwd}/missing`);
  const get = h.store.inputState.bind(h.store);
  const read = vi.spyOn(h.store, 'inputState').mockImplementation((id, key) => {
    if (point === '登记' && id === saved.targetS) db.prepare('SELECT * FROM missing_table');
    return get(id, key);
  });
  const send = vi.spyOn(h.manager.entries, 'session');
  if (point === '创建通知') vi.spyOn(h.manager.handoffs['p'], 'created').mockImplementationOnce(() => { throw Error('通知失败'); });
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
      expect(await h.manager.startHandoff(source, { target })).toMatchObject({ ok: true });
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
  expect(() => recovery.isolate(source, range, handle)).not.toThrow();
  expect(handle).toHaveBeenCalledOnce();
  expect(h.dual.local.mailbox.isIsolated(source)).toBe(false);
  const { mailbox } = h.dual.local;
  const isolate = vi.spyOn(mailbox, 'isolate');
  expect(() => recovery.isolate(source, range)).not.toThrow();
  expect(() => recovery.isolate(source, range)).not.toThrow();
  expect(isolate).toHaveBeenCalledOnce();
  expect(mailbox.isIsolated(source)).toBe(true);
  h.store.intent(SID, 'switch', 'pending', { ...intents.switch, target: 1 });
  recovery.isolate(SID, failure(() => h.store.intents('switch')), handle);
  expect(mailbox.isIsolated(SID)).toBe(true);
  expect(handle).toHaveBeenCalledOnce();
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

it.each(['prepared', 'writing', 'delivered'])('%s 提醒标记前后截断均留下未读，查看后不再提醒', async state => {
  let h = boot();
  const s = h.dual.local.handoffs, writing = s.begin(source, 'r');
  if (state !== 'writing') {
    const saved = s.prepare(writing, 'note', target, 't')!;
    if (state === 'delivered') s.advance(saved, 'delivered');
  }
  await h.state.idle();
  const copies: string[] = [], notify = s.notified.bind(s);
  vi.spyOn(s, 'notified').mockImplementation(record => {
    copies.push(f.crash());
    const result = notify(record);
    copies.push(f.crash());
    return result;
  });
  await h.mainMailbox.start();
  await h.state.idle();
  await until(() => copies.length === 2);
  await h.close();
  for (const copy of copies) {
    h = boot(copy);
    expect.soft(h.state.state.unread[source]).toBe(true);
    await h.mainMailbox.start();
    await h.mainMailbox.start();
    await h.state.idle();
    expect(h.dots.viewed(source)).toBe(true);
    await h.state.idle();
    const viewed = f.crash();
    await h.close();
    h = boot(viewed);
    await h.mainMailbox.start();
    expect(h.state.state.unread[source]).toBeUndefined();
    await h.close();
  }
});

it('未读落盘失败不记提醒，下一宿主补发', async () => {
  let h = boot();
  const s = h.dual.local.handoffs;
  s.begin(source, 'r');
  await h.state.idle();
  const flush = vi.spyOn(h.state as unknown as { flush(): Promise<void> }, 'flush').mockRejectedValue(new Error('disk'));
  await h.mainMailbox.start();
  await expect(h.state.idle()).rejects.toThrow('disk');
  expect(h.state.lastSaveError?.message).toBe('disk');
  expect.soft(s.interrupted()[0]?.notified).toBeUndefined();
  const copy = f.crash();
  flush.mockRestore();
  h.state.save();
  await h.state.idle();
  await h.close();
  h = boot(copy);
  const mark = vi.spyOn(h.dots, 'markUnread');
  await h.mainMailbox.start();
  expect(mark).toHaveBeenCalledWith(source);
});

it('未读落盘前立即发事件，迟到提醒不能覆盖取消、重选、重发和完成', async () => {
  const h = boot(), s = h.dual.local.handoffs;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(h.sessionStore, 'idle').mockReturnValue(gate);
  const event = vi.spyOn(h.manager.handoffs['p'], 'emit');
  const rows = ['取消', '重选', '重发', '完成'].map(() => s.prepare(s.begin(randomUUID(), 'r'), 'note', target, 't')!);
  h.manager.handoffs.recoverSaved();
  for (const row of rows) expect(event).toHaveBeenCalledWith(row.s, expect.objectContaining({ t: 'handoff' }));
  const expected = [s.advance(rows[0]!, 'cancelled'), s.retarget(rows[1]!, { ...target, model: 'next' }),
    s.advance(rows[2]!, 'delivering'), s.advance(s.advance(rows[3]!, 'delivered')!, 'done', () => 'accepted')];
  const notified = vi.spyOn(s, 'notified');
  release();
  await until(() => notified.mock.calls.length === rows.length);
  expect(rows.map(row => s.begin(row.s, 'r'))).toEqual(expected);
});

it('实际状态写链完成后中断提醒已记账', async () => {
  const h = boot(), s = h.dual.local.handoffs;
  s.interruptLegacy(source, false, () => {});
  h.manager.handoffs.recoverSaved();
  await h.sessionStore.idle();
  await new Promise(resolve => setImmediate(resolve));
  expect(s.interrupted()[0]?.notified).toBe(true);
});

it('查看已落盘而提醒尚未记账时断电，不重新点亮', async () => {
  let h = boot();
  const s = h.dual.local.handoffs;
  s.begin(source, 'r');
  let copy = '';
  const save = s.notified.bind(s);
  vi.spyOn(s, 'notified').mockImplementation(record => { copy = f.crash(); return save(record); });
  h.manager.handoffs.recoverSaved();
  expect(h.dots.viewed(source)).toBe(true);
  await until(() => !!copy);
  await h.close();
  h = boot(copy);
  await h.mainMailbox.start();
  expect(h.state.state.unread[source]).toBeUndefined();
  await h.sessionStore.idle();
  await new Promise(resolve => setImmediate(resolve));
  expect(h.dual.local.handoffs.interrupted()[0]?.notified).toBe(true);
});

it('历史中断只按插入先后显示最近一条，同毫秒与时钟回拨均确定', async () => {
  let h = boot();
  const s = h.dual.local.handoffs, db = s['db'];
  const cases = [true, false].flatMap(first => [1, 2, 3].map(time => {
    const id = randomUUID();
    const stop = () => s.failWriting(s.begin(id, 'stop'), 'interrupted');
    if (first) stop();
    const saved = s.prepare(s.begin(id, 'success'), 'note', target, 't')!;
    accepted(h, saved);
    if (!first) s.interruptLegacy(id, false, () => {});
    db.prepare("UPDATE handoffs SET created_at=CASE WHEN state='interrupted' THEN ? ELSE 2 END WHERE s=?").run(time, id);
    return { id, newer: first };
  }));
  for (let round = 0; round < 2; round++) {
    for (const { id } of cases) h.manager['cwdOf'].set(id, h.cwd);
    const mark = vi.spyOn(h.dots, 'markUnread');
    await h.mainMailbox.start();
    await until(() => !h.manager.handoffs.active.size);
    await h.state.idle();
    for (const { id, newer } of cases) {
      expect.soft(h.manager.handoffs.progress(id)?.state).toBe(newer ? undefined : 'failed');
      expect.soft(mark.mock.calls.filter(([s]) => s === id)).toHaveLength(newer || round ? 0 : 1);
      expect(h.dual.local.handoffs['db'].prepare('SELECT state FROM handoffs WHERE s=?').all(id)).toHaveLength(2);
    }
    if (!round) {
      const copy = f.crash();
      await h.close();
      h = boot(copy);
    }
  }
});

it.each(['知道了', '普通消息'])('历史补确认落盘期间用%s消费较新中断，不改动已送达记录', async mode => {
  let h = boot();
  const s = h.dual.local.handoffs, flow = h.manager.handoffs;
  const note = { ...columns.notices, ...notice, status: 'done' as const };
  const row = s.prepare(s.begin(source, 'r'), 'note', target, 't', [notice])!;
  accepted(h, row);
  const delivered = s.advance(row, 'delivered')!;
  const stopped = s.interruptLegacy(source, false, () => {});
  h.manager['cwdOf'].set(source, h.cwd);
  const jobs = h.manager['jobsFor'](source);
  jobs['notifications'].enqueue(note, true);
  const ack = vi.spyOn(jobs, 'ackNotification');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const flush = jobs.flushPersist.bind(jobs);
  vi.spyOn(jobs, 'flushPersist').mockImplementationOnce(async () => { await gate; await flush(); });
  const start = h.mainMailbox.start();
  try {
    await until(() => !!flow.active.get(source)?.finishing);
    expect(flow.active.get(source)?.historical).toBe(true);
    expect(flow.progress(source)?.state).toBe('failed');
    if (mode === '知道了') flow.clearLostHandoff(source, true);
    else {
      h.bindAccount(source, 'a');
      h.sessionStore.setConfig(source, CONFIG);
      await h.manager['sendInternal'](source, h.cwd, '新的普通消息', CONFIG);
    }
    expect(flow.progress(source)).toBeNull();
    expect(s.begin(source, stopped.requestId).state).toBe('cancelled');
    expect.soft(s.unfinished()).toEqual([delivered]);
  } finally { release(); }
  await start;
  await until(() => !flow.active.size);
  expect(s.unfinished()).toEqual([]);
  expect(s.begin(source, 'r').state).toBe('done');
  expect(s.accepted(delivered)).toBe(true);
  expect(ack.mock.calls).toEqual([[[note], row.targetS]]);
  expect(jobs.hasPendingNotification(note)).toBe(false);
  const copy = f.crash();
  await h.close();
  h = boot(copy);
  await h.mainMailbox.start();
  expect(h.manager.handoffs.progress(source)).toBeNull();
  expect(h.dual.local.handoffs.unfinished()).toEqual([]);
});

it.each(['SQLite', '普通异常', '挂起', '启动重试'])('提醒旁路 %s 不阻塞收件也不重复接管分支', async fault => {
  const h = boot(), s = h.dual.local.handoffs, db = s['db'], recovery = h.manager.coordinator.recovery;
  await queue(h);
  s.prepare(s.begin(source, 'r'), 'note', target, 't');
  const child = randomUUID();
  h.store.save({ sessionId: child, kind: 'chat', cwd: h.cwd, model: CONFIG.model, revision: 0, createdAt: 1, lastActiveAt: 1,
    account: { type: 'codex', machine: 'local', accountId: 'a' } });
  h.store.intent(child, 'fork', 'started', { ...intents.fork, cwd: h.cwd, messageId: 'm' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fork = vi.spyOn(h.manager['transcriptWrites'], 'fork').mockImplementation(async () => { await gate; throw Error('暂停分支'); });
  const notify = vi.spyOn(s, 'notified');
  if (fault === 'SQLite') db.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN json_extract(NEW.data,'$.notified')=1 BEGIN SELECT RAISE(ABORT,'disk'); END");
  if (fault === '普通异常') notify.mockImplementation(() => { throw Error('business'); });
  if (fault === '挂起') vi.spyOn(h.sessionStore, 'idle').mockReturnValue(gate);
  try {
    if (fault === '启动重试') {
      vi.spyOn(recovery['p'], 'quota').mockImplementationOnce(() => { db.prepare('SELECT * FROM missing_table'); });
      await expect(h.mainMailbox.start()).rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR' });
    }
    const start = h.mainMailbox.start();
    if (fault === '挂起') await until(() => f.received().includes('normal'));
    await start;
    await h.mainMailbox.start();
    await until(() => f.received().includes('normal'));
    expect(fork).toHaveBeenCalledOnce();
    if (fault !== '挂起') await until(() => notify.mock.calls.length > 0);
    if (fault !== '启动重试') expect(s.unfinished()[0]?.notified).toBeUndefined();
    recovery.dispose();
  } finally { release(); await gate; }
  if (fault === '挂起') expect(notify).not.toHaveBeenCalled();
});

it.each([400, 404])('分支恢复 %i 只在关闭前撤销登记', async status => {
  const h = boot(), m = h.manager;
  vi.spyOn(m['transcriptWrites'], 'fork').mockRejectedValue(new HttpError(status, 'missing'));
  const drop = vi.spyOn(h.dual, 'dropFork').mockImplementation(() => {});
  for (const closing of [false, true]) {
    const pending = m['recoverFork'](source, { ...intents.fork, messageId: 'm' });
    m['shuttingDown'] = closing;
    try { await pending; } finally { m['shuttingDown'] = false; }
    expect(drop).toHaveBeenCalledTimes(1);
  }
});

it('提醒旁路不推进版本，旧快照仍可推进状态', () => {
  const s = boot().dual.local.handoffs;
  const row = s.prepare(s.begin(source, 'r'), 'note', target, 't')!;
  s.notified(row);
  expect(s.unfinished()[0]).toMatchObject({ notified: true, version: row.version });
  expect(s.advance(row, 'delivering')).toMatchObject({ notified: true });
});

it('提醒旁路接管期间关闭后不再执行启动尾段', async () => {
  const h = boot(), r = h.manager.coordinator.recovery;
  const calls = [vi.spyOn(r['p'], 'quota'), vi.spyOn(r['host'], 'wake'), vi.spyOn(r['p'], 'poll')];
  vi.spyOn(r['p'], 'operations').mockImplementationOnce(() => r.dispose());
  await h.mainMailbox.start();
  for (const call of calls) expect(call).not.toHaveBeenCalled();
});

function handoffEvents(h: Host) {
  const events: string[] = [];
  h.errorsOf(source);
  h.manager['subs'].get(source)!.add({ send(msg) {
    if (msg.t === 'handoff') events.push(msg.info?.state ?? 'clear');
  } });
  return events;
}

it.each(['原地补确认', '断电重启', '确认成功', '错误变化', '普通消息', '忽略后成功'])('冷恢复前、中、后订阅同步失败快照，蓝点独立去重：%s', async mode => {
  let h = boot();
  const s = h.dual.local.handoffs;
  const row = s.prepare(s.begin(source, 'r'), 'note', target, 't')!;
  accepted(h, row);
  s.advance(row, 'delivered');
  const refuse = () => h.dual.local.handoffs['db'].exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk'); END");
  refuse();
  h.manager['cwdOf'].set(source, h.cwd);
  await h.mainMailbox.start();
  await until(() => !h.manager.handoffs.active.size);
  expect(h.dots.viewed(source)).toBe(true);
  await h.state.idle();
  await until(() => !!s.unfinished()[0]?.notified);
  if (mode === '断电重启') {
    const copy = f.crash();
    await h.close();
    h = boot(copy);
    h.manager['cwdOf'].set(source, h.cwd);
    refuse();
  } else if (mode === '确认成功' || mode === '忽略后成功') s['db'].exec('DROP TRIGGER refuse');
  else if (mode === '错误变化') {
    const changed = s.confirmationFailed(s.unfinished()[0], '此前的错误')!;
    s.notified(changed);
    h.manager.handoffs.lost.set(source, changed.error!);
  }

  const flow = h.manager.handoffs, saved = h.dual.local.handoffs.unfinished()[0];
  expect(saved.notified).toBe(true);
  const subscribe = async () => {
    const events: string[] = [];
    await h.manager['subscribe']({ send(msg) {
      if (msg.t === 'handoff') events.push(msg.info?.state ?? 'clear');
    } }, source);
    return events;
  };
  const a = await subscribe();
  expect(a.splice(0)).toEqual([mode === '断电重启' ? 'clear' : 'failed']);
  let release!: () => void, paused = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const idle = h.sessionStore.idle.bind(h.sessionStore);
  vi.spyOn(h.sessionStore, 'idle').mockImplementation(() => {
    if (!flow.active.has(source)) return idle();
    paused = true;
    return gate;
  });
  const start = mode === '断电重启' ? h.mainMailbox.start() : flow.recoverSaved();
  let b: string[];
  try {
    await until(() => paused);
    b = await subscribe();
    expect(b).toEqual(['failed']);
    expect(flow.progress(source)).toEqual({ state: 'failed', error: saved.error });
    if (mode === '普通消息' || mode === '忽略后成功') {
      if (mode === '普通消息') {
        h.bindAccount(source, 'a');
        h.sessionStore.setConfig(source, CONFIG);
        await h.manager['sendInternal'](source, h.cwd, '新的普通消息', CONFIG);
      } else flow.clearLostHandoff(source);
      expect(flow.progress(source)).toBeNull();
      expect(await subscribe()).toEqual(['clear']);
      expect(s.unfinished()[0].dismissed).toBe(true);
    }
  } finally { release(); }
  await start;
  await until(() => !flow.active.size);
  const change = mode === '确认成功' ? ['done'] : mode === '错误变化' ? ['failed']
    : mode === '普通消息' ? ['clear'] : mode === '忽略后成功' ? ['clear', 'done'] : [];
  expect(a).toEqual(mode === '断电重启' ? ['failed'] : change);
  expect(b).toEqual(['failed', ...change]);
  expect(h.state.state.unread[source]).toBe(mode === '错误变化' ? true : undefined);
  const c = await subscribe();
  expect(c).toEqual([change.includes('done') || mode === '普通消息' ? 'clear' : 'failed']);
  if (mode === '断电重启') expect([a.at(-1), b.at(-1), c.at(-1)]).toEqual(['failed', 'failed', 'failed']);
});

it('确认失败查看后记账前断电，再次失败不点亮，忽略后新失败再提醒', async () => {
  let h = boot();
  const s = h.dual.local.handoffs;
  const row = s.prepare(s.begin(source, 'r'), 'note', target, 't')!;
  accepted(h, row);
  s.advance(row, 'delivered');
  for (let i = 0; i < 3; i++) {
    h.manager['cwdOf'].set(source, h.cwd);
    const store = h.dual.local.handoffs;
    store['db'].exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk'); END");
    const events = handoffEvents(h);
    const mark = vi.spyOn(h.dots, 'markUnread');
    if (!i) vi.spyOn(store, 'notified').mockImplementation(() => { throw Error('断电'); });
    h.manager.handoffs.recoverSaved();
    expect(h.manager.handoffs.progress(source)?.state).toBe(i === 1 ? 'failed' : 'preparing');
    await until(() => !h.manager.handoffs.active.size);
    await h.state.idle();
    expect(h.manager.handoffs.progress(source)?.state).toBe('failed');
    expect.soft(events).toEqual(['failed']);
    expect.soft(mark.mock.calls.filter(([id]) => id === source)).toHaveLength(i === 1 ? 0 : 1);
    expect.soft(h.state.state.unread[source]).toBe(i === 1 ? undefined : true);
    if (i === 2) break;
    if (i === 1) h.manager.handoffs.clearLostHandoff(source);
    else expect(h.dots.viewed(source)).toBe(true);
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    h = boot(copy);
  }
});

it('永久遗忘清除交接中断快照', async () => {
  const h = boot();
  h.dual.local.handoffs.begin(source, 'r');
  await h.mainMailbox.start();
  expect(h.manager.handoffs.progress(source)?.state).toBe('failed');
  h.manager.forgetSession(source);
  expect(h.manager.handoffs.progress(source)).toBeNull();
});

it('改选逐字段判断目标，复用相同设置只清旧投递错误', () => {
  const s = boot().dual.local.handoffs;
  for (const change of [{ engine: 'codex' }, { account: 'b' }, { model: 'other' }, { effort: 'high' }] as const) {
    const row = s.prepare(s.begin(randomUUID(), 'r'), 'note', target, 't')!;
    const failed = s.advance(row, 'failed')!;
    expect(failed.error).toBeTruthy();
    const same = s.retarget(failed, target)!;
    expect(same.error).toBeUndefined();
    expect(same.reminder).toBeUndefined();
    const selected = s.retarget(same, { ...target, ...change })!;
    expect(selected.reminder).toBe(1);
    s.dismiss(selected.s);
    const dismissed = s.unfinished().find(r => r.id === selected.id)!;
    expect(s.retarget(dismissed, selected.target!)?.reminder).toBe(2);
  }
});

it.each(['delivered', 'prepared', 'delivered 记账中', 'prepared 记账中', '改选', '忽略', '已存后忽略'] as const)('正式重试 %s：查看后仅改选或忽略才再次提醒', async mode => {
  const h = boot(), s = h.dual.local.handoffs, flow = h.manager.handoffs;
  const events = handoffEvents(h), pending = mode.endsWith('记账中');
  const delivered = mode.startsWith('delivered') || mode === '忽略';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  if (pending) {
    const mark = h.dots.markHandoffUnread.bind(h.dots);
    vi.spyOn(h.dots, 'markHandoffUnread').mockImplementationOnce((id, key) => {
      const fresh = mark(id, key);
      // 只暂停紧接着的提醒记账，不阻塞首次交接登记。
      vi.spyOn(h.sessionStore, 'idle').mockReturnValueOnce(gate);
      return fresh;
    });
  }
  h.bindAccount(source, 'a');
  h.sessionStore.setConfig(source, CONFIG);
  h.manager['cwdOf'].set(source, h.cwd);
  vi.spyOn(s, 'lastTurn').mockReturnValue('t');
  const row = s.prepare(s.begin(source, 'r'), 'note', target, 't')!;
  if (delivered) {
    accepted(h, row);
    s.advance(row, 'delivered');
  }
  const deliver = vi.spyOn(flow['p'], 'deliver').mockImplementation(async () => { accepted(h, row); return 'ok' as const; });
  s['db'].exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk'); END");
  await h.mainMailbox.start();
  await until(() => !flow.active.size);
  expect(h.dots.viewed(source)).toBe(true);
  await h.state.idle();
  await new Promise(resolve => setImmediate(resolve));
  expect(!!s.unfinished()[0]?.notified).toBe(!pending);
  expect(events).toEqual(['failed']);
  events.length = 0;
  const dismiss = vi.spyOn(s, 'dismiss');
  const ignored = mode === '忽略' || mode === '已存后忽略';
  if (ignored) flow.clearLostHandoff(source);
  const next = mode === '改选' ? { ...target, effort: 'high' } : target;
  try {
    await h.manager.startHandoff(source, { target: next });
    await until(() => !flow.active.size);
    expect.soft(events).toEqual(['clear', 'preparing', 'failed']);
  } finally { release(); }
  await h.sessionStore.idle();
  await new Promise(resolve => setImmediate(resolve));
  const fresh = mode === '改选' || ignored;
  expect.soft(dismiss).toHaveBeenCalledTimes(ignored ? 1 : 0);
  expect(deliver).toHaveBeenCalledTimes(delivered ? 0 : 1);
  expect(flow.progress(source)?.state).toBe('failed');
  const failed = s.unfinished()[0]!;
  expect(failed).toMatchObject({ id: row.id, state: 'delivered', target: next, error: expect.any(String) });
  // 在途记账绑定重试前的版本，不能覆盖新版本。
  expect(!!failed.notified).toBe(!pending);
  expect(failed.version).toBeGreaterThan(row.version + 1);
  expect.soft(failed.reminder ?? 0).toBe(Number(fresh));
  expect.soft(h.state.state.unread[source]).toBe(fresh ? true : undefined);
});

it('信箱原件可省略配置但不能显式写入空值', () => {
  const h = boot(), db = h.dual.local.handoffs['db'];
  for (const [id, meta] of [[source, {}], [SID, { config: null }]] as const) {
    db.prepare("INSERT INTO inputs VALUES(?,'writer',?)").run(id, JSON.stringify({ ...item, meta }));
  }
  expect(h.store.inputState(source, 'writer').item).toMatchObject(item);
  expect(() => h.store.inputState(SID, 'writer')).toThrow('信箱原件损坏');
});

it('配置逐字段：旧发送与信箱原件同样拒绝损坏，缺省可选字段合法', async () => {
  const h = boot(), db = h.dual.local.handoffs['db'];
  const cases = [];
  for (const field of ['model', 'effort', 'engine', 'ultracode', 'permissionMode']) {
    for (const value of [undefined, null, 0, {}, 'wrong', true, 'plan', 'auto', 'claude']) {
      const data = { ...config, [field]: value };
      const valid = field === 'model' || field === 'effort' ? typeof value === 'string' : value === undefined ||
        (field === 'engine' ? value === 'claude' : field === 'ultracode' ? typeof value === 'boolean' : value === 'auto');
      const id = randomUUID(), raw = randomUUID(), label = `${field}:${JSON.stringify(value)}`;
      db.prepare("INSERT INTO inputs VALUES(?,'writer',?)").run(raw, JSON.stringify({ ...item, meta: { config: data } }));
      h.store.intent(id, 'send', 'waiting', { ...legacy, args: ['legacy', data, 'm', null, null, null, null] }, 'm');
      const read = () => h.store.inputState(raw, 'writer');
      if (valid) expect.soft(read, label).not.toThrow();
      else expect.soft(read, label).toThrow('信箱原件损坏');
      cases.push({ id, valid, label });
    }
  }
  await h.manager.coordinator.recovery.openMailbox();
  for (const { id, valid, label } of cases) {
    expect.soft(h.store.intents('send', id).length, label).toBe(valid ? 0 : 1);
    expect.soft(h.dual.local.mailbox.isIsolated(id), label).toBe(!valid);
    expect.soft(!!db.prepare('SELECT 1 FROM inputs WHERE s=?').get(id), label).toBe(valid);
  }
});

it.each([0, 1])('未决组身份反向查询 %i：真实插话丢失或错标类型不能另开轮', async reverse => {
  const h = boot(), { store, mailbox, handoffs } = h.dual.local, db = handoffs['db'];
  db.exec(`PRAGMA reverse_unordered_selects=${reverse}`);
  const ids = [];
  for (const kind of [null, 'prompt']) {
    const sessionId = randomUUID(), record = { sessionId, kind: 'chat', cwd: h.cwd, model: CONFIG.model, revision: 0,
      createdAt: 1, lastActiveAt: 1, account: { type: 'claude', machine: 'local', accountId: 'a' } } as const;
    ids.push(sessionId);
    store.save(record);
    store.start(sessionId, { turnId: 'T', messageIds: ['first'], startedAt: 1, startedBy: 'message' });
    const message: Parameters<typeof store.enqueue>[1] = { messageId: 'm', mode: 'steer', at: 1, content: [{ type: 'text', text: 'note' }] };
    store.enqueue(sessionId, message);
    const r = store.receipts;
    expect(r.reserve(sessionId, 'a', [message], 'steer', { steerOwner: 'o', steerTurnId: 'T' })).toBeTruthy();
    db.prepare('UPDATE delivery_receipts SET kind=? WHERE s=?').run(kind, sessionId);
    const adopt = () => Reflect.apply(Session.prototype['adoptDelivery'], { store, sessionId, record }, ['a', [message]]);
    expect.soft(adopt).toThrow('未决投递记录不完整');
    expect.soft(() => mailbox.settleAttempt(sessionId, 'a', 'confirm', adopt)).toThrow('未决投递记录不完整');
    expect.soft(store.hasTurn(sessionId, 'a')).toBe(false);
    expect.soft(store.turnInput(sessionId, 'T').map(row => row.id)).toEqual(['first']);
    expect.soft(r.stateOf(sessionId, 'm')?.state).toBe('reserved');
  }
  await h.mainMailbox.start();
  for (const id of ids) expect(mailbox.isIsolated(id)).toBe(true);
});

it.each([0, 1])('未决组身份反向查询 %i：混合类型或插话缺回合均隔离，不结清', async reverse => {
  const h = boot(), db = h.dual.local.handoffs['db'], r = h.store.receipts;
  await queue(h);
  db.exec(`PRAGMA reverse_unordered_selects=${reverse}`);
  const bad = [];
  for (const [first, second, origin, turn, valid] of [
    ['prompt', 'steer', 'steer', 'T'], ['prompt', 'steer', null, null], ['steer', 'steer', null, null],
    [null, 'prompt', null, null], ['steer', 'steer', 'steer', null],
    ['steer', 'steer', 'steer', ''], ['steer', 'steer', 'retry', 'T'], ['steer', 'steer', 'steer', 'T', true],
    [null, null, 'steer', 'T'], ['prompt', 'prompt', 'steer', 'T'], [null, null, 'steer', null],
    ['prompt', 'prompt', 'unknown', null], ['prompt', 'prompt', 'system', 'T'], [null, null, 'retry', 'T'],
    ['prompt', 'prompt', 'interrupted', 'T', true], [null, null, 'retry', null, true], ['prompt', 'prompt', 'system', null, true],
    [null, null, null, null, true], ['prompt', 'prompt', null, null, true],
    ['prompt', 'prompt', 'deleted', null],
  ] as const) {
    const id = randomUUID();
    if (origin) db.prepare("INSERT INTO delivery_origins(s,attempt,origin,head,turn_id) VALUES(?,'a',?,'m0',?)").run(id, origin, turn);
    for (const i of [0, 1]) {
      const key = `m${i}`;
      db.prepare('INSERT INTO inputs VALUES(?,?,?)').run(id, key, JSON.stringify({ ...item, messageId: key }));
      db.prepare("INSERT INTO delivery_receipts(s,id,attempt,kind,position,total,state) VALUES(?,?,'a',?,?,2,'reserved')").run(id, key, i ? second : first, i);
    }
    if (valid) {
      const steer = first === 'steer';
      expect(() => r.turnOf(id, 'a')).not.toThrow();
      expect(() => r.blocked(id)).not.toThrow();
      expect(r.turnOf(id, 'a')).toEqual({ turnId: steer ? 'T' : 'a', steer });
      expect(r.blocked(id)).toHaveLength(2);
      continue;
    }
    bad.push(id);
    expect.soft(() => r.turnOf(id, 'a')).toThrow('未决投递记录不完整');
    expect.soft(() => r.blocked(id)).toThrow('未决投递记录不完整');
    expect.soft(() => r.resolve(id, 'a', 'confirm')).toThrow('未决投递记录不完整');
    expect.soft(r.stateOf(id, 'm1')?.state).toBe('reserved');
  }
  await h.mainMailbox.start();
  await until(() => f.received().includes('normal'));
  for (const id of bad) expect.soft(h.dual.local.mailbox.isIsolated(id)).toBe(true);
});

it.each(['成功', '写入失败', '受理撤回', '未受理'])('历史交接%s只更新旧记录，不覆盖较新中断或再次提醒', async mode => {
  const h = boot(), s = h.dual.local.handoffs, flow = h.manager.handoffs;
  const row = s.prepare(s.begin(source, 'old'), 'note', target, 't')!;
  if (mode !== '未受理') {
    accepted(h, row);
    s.advance(row, 'delivered');
  }
  s.interruptLegacy(source, true, () => {});
  h.manager['cwdOf'].set(source, h.cwd);
  const events = handoffEvents(h), unread = vi.spyOn(h.dots, 'markHandoffUnread');
  if (mode === '写入失败') s['db'].exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk'); END");
  flow.recoverSaved();
  const latest = flow.progress(source);
  expect(latest?.state).toBe('failed');
  if (mode === '受理撤回') s['db'].prepare('DELETE FROM delivery_receipts WHERE s=?').run(row.targetS);
  await until(() => !flow.active.size);
  const old = s.begin(source, 'old');
  expect(old.state).toBe(mode === '成功' ? 'done' : mode === '写入失败' ? 'delivered' : 'prepared');
  if (mode === '写入失败') expect(old.error).toBeTruthy();
  expect(flow.progress(source)).toEqual(latest);
  expect(events).toEqual(['failed']);
  expect(unread).not.toHaveBeenCalled();
});

it('提醒记账失败后同宿主可补记，已查看的中断不再点亮', async () => {
  const h = boot(), s = h.dual.local.handoffs;
  s.interruptLegacy(source, false, () => {});
  s['db'].exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON handoffs WHEN json_extract(NEW.data,'$.notified')=1 BEGIN SELECT RAISE(ABORT,'disk'); END");
  h.manager.handoffs.recoverSaved();
  await h.sessionStore.idle();
  await new Promise(resolve => setImmediate(resolve));
  expect(s.interrupted()[0].notified).toBe(false);
  expect(h.dots.viewed(source)).toBe(true);
  s['db'].exec('DROP TRIGGER refuse');
  h.manager.handoffs.recoverSaved();
  await h.sessionStore.idle();
  await new Promise(resolve => setImmediate(resolve));
  expect(s.interrupted()[0].notified).toBe(true);
  expect(h.state.state.unread[source]).toBeUndefined();
});

it('错峰占用期间仍立即隔离缺首的未决回执，不结清原件', async () => {
  const h = boot(), recovery = h.manager.coordinator.recovery;
  await recovery.openMailbox();
  h.dual.local.handoffs['db'].prepare("INSERT INTO delivery_receipts(s,id,attempt,position,total,state) VALUES(?,'writer','a',1,2,'reserved')").run(source);
  const timer = setTimeout(() => {}, 60_000);
  recovery['pendingResume'].set(source, timer);
  try {
    expect(recovery.busy(source)).toBe(true);
    await h.mainMailbox.start();
    expect(h.dual.local.mailbox.isIsolated(source)).toBe(true);
    expect(h.store.receipts.stateOf(source, 'writer')?.state).toBe('reserved');
  } finally {
    clearTimeout(timer);
    recovery['pendingResume'].delete(source);
  }
});

it('同页旧发送迁移时后项已被替换，不投旧正文也不删除新意图', async () => {
  const h = boot(), db = h.dual.local.handoffs['db'];
  const first = { ...legacy, cwd: h.cwd, args: ['first', CONFIG, 'first', 'next'] };
  const next = { ...legacy, cwd: h.cwd, args: ['new', CONFIG, 'm', 'next'] };
  h.store.intent(source, 'send', 'waiting', first, 'first');
  h.store.intent(source, 'send', 'waiting', { ...next, args: ['old', CONFIG, 'm', 'next'] }, 'm');
  // 分页扫描已读出两项，第一项提交前改写同页第二项。
  db.exec(`CREATE TEMP TRIGGER replace_send AFTER DELETE ON operations WHEN OLD.kind='send' AND OLD.id='first' BEGIN
    UPDATE operations SET data=json_set(data,'$.args[0]','new') WHERE s=OLD.s AND kind='send' AND id='m'; END`);
  await h.manager.coordinator.recovery.openMailbox();
  expect(h.store.inputState(source, 'first').item).toBeTruthy();
  expect(h.store.seen(source, 'm')).toBe(false);
  expect(h.store.intents('send', source)).toMatchObject([{ id: 'm', data: next }]);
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
      expect.soft(emit.mock.calls.filter(([s, ev]) => s === id && ev.t === 'handoff')).toHaveLength(1);
    }
  }
});
