import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { EngineEvent, EngineMessage } from '@cosyee/shared';
import type { DriverEvent, DriverMessage, DriverSession } from '../contract.js';
import { fixture } from './fake-adapter.js';
import type { Session } from './session.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
type DB = InstanceType<typeof DatabaseSync>;
type Emit = (event: DriverEvent) => void;
type PromptInput = Parameters<DriverSession['prompt']>[0];
type SteerInput = DriverMessage;

const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });
const database = () => join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
const failTurn = `
  CREATE TRIGGER fail_turn BEFORE INSERT ON turns WHEN NEW.s='s'
  BEGIN SELECT RAISE(ABORT,'fail'); END;
`;
const failFrames = `
  CREATE TRIGGER fail_frames BEFORE INSERT ON frames WHEN NEW.s='s'
  BEGIN SELECT RAISE(ABORT,'fail'); END;
`;
const failInputs = `
  CREATE TRIGGER fail_inputs BEFORE UPDATE OF item ON inputs WHEN OLD.s='s' AND OLD.id='m1'
  BEGIN SELECT RAISE(ABORT,'fail'); END;
`;
const failCommit = `
  CREATE TABLE parents(id INTEGER PRIMARY KEY);
  CREATE TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
  CREATE TRIGGER fail_commit AFTER INSERT ON frames WHEN NEW.s='s'
  BEGIN INSERT INTO children VALUES(1); END;
`;

async function open(opts: { ephemeral?: boolean; sessionId?: string; onEvent?: (event: EngineEvent) => void } = {}) {
  const file = database();
  const events: EngineEvent[] = [];
  const prompts: PromptInput[] = [];
  let steers = 0;
  let emit!: Emit;
  let db!: DB;
  // 退出帧由外层直接注入，不启动无关的 demo MCP 连接。
  const f = fixture(true, { database: file, mcp: [], onEvent(_, event) { events.push(event); opts.onEvent?.(event); } });
  try {
    const s = await (await f.registry.get(f.type)).open({
      sessionId: opts.sessionId ?? 's', cwd: f.cwd, ephemeral: !!opts.ephemeral,
    });
    db = new DatabaseSync(file);
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    const hooks: { prompt?: (live: DriverSession, input: PromptInput) => void | Promise<void> } = {};
    driver.start = async (spec, callback) => {
      emit = callback;
      const live = await start(spec, callback);
      return {
        ...live,
        async prompt(input: PromptInput) {
          prompts.push(input);
          if (hooks.prompt) await hooks.prompt(live, input);
          else await live.prompt(input);
        },
        async steer(input: SteerInput) {
          steers++;
          return live.steer!(input);
        },
      } as DriverSession;
    };
    return {
      f, db, file, s, events, prompts, hooks,
      emit: (event: DriverEvent) => emit(event),
      steers: () => steers,
      async dispose() {
        f.release('hold');
        await f.dispose();
        db.close();
      },
    };
  } catch (error) {
    if (db) db.close();
    await f.dispose();
    throw error;
  }
}

async function replayEvents(s: Session) {
  const out: EngineEvent[] = [];
  if (!s.stream.seq) return out;
  for await (const e of s.events({ epoch: s.stream.epoch, seq: 0 })) {
    out.push(e);
    if (e.seq === s.stream.seq) break;
  }
  return out;
}

function count(db: DB, table: string, column: string, value: string) {
  return (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column}=?`).get(value) as { n: number }).n;
}

function framesOf(db: DB, id: string) {
  return db.prepare("SELECT t FROM frames WHERE s='s' AND json_extract(data,'$.uuid')=?")
    .all(id) as { t: string }[];
}

function noticesOf(events: EngineEvent[]) {
  return events.flatMap(e => e.kind === 'notice'
    ? [{ level: e.data.level, code: e.data.code, message: e.data.message }] : []);
}

function sessionRows(db: DB, id: string) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  ).all() as { name: string }[];
  const out: Record<string, number> = {};
  for (const { name } of tables) {
    const cols = (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(c => c.name);
    const col = ['s', 'id', 'session_id'].find(c => cols.includes(c));
    if (col) {
      out[name] = (db.prepare(
        `SELECT count(*) AS n FROM "${name}" WHERE "${col}"=?`,
      ).get(id) as { n: number }).n;
    }
  }
  return out;
}

it.each([
  ['inputs 确认', failInputs, '引擎已接收消息，但无法保存交付凭据。自动投递已暂停，请修复存储后再继续。'],
  ['frames 写入', failFrames, '引擎已接收消息，但开轮保存失败。请检查存储，勿重复发送。'],
  ['COMMIT', failCommit, '引擎已接收消息，但开轮保存失败。请检查存储，勿重复发送。'],
] as const)('普通开轮在 %s 失败时回滚且只提示一次', async (_, sql, message) => {
  const x = await open();
  try {
    x.db.exec(sql);
    expect(await x.s.send(msg('m1'))).toMatchObject({ state: 'started' });
    await nextTurn();
    const isUserFrame = (e: EngineEvent) => e.kind === 'message'
      && (e.data as { type?: string }).type === 'cosyee_user';
    expect(x.events.some(e => e.kind === 'turn.start')).toBe(false);
    expect(x.events.some(isUserFrame)).toBe(false);
    const replay = await replayEvents(x.s);
    expect(replay.some(e => e.kind === 'turn.start' || isUserFrame(e))).toBe(false);
    expect(count(x.db, 'turns', 's', 's')).toBe(0);
    expect(count(x.db, 'inflight', 's', 's')).toBe(0);
    expect(count(x.db, 'frames', 's', 's')).toBe(0);
    expect(noticesOf(x.events)).toEqual([{ level: 'warn', code: 'INTERNAL', message }]);
    expect(x.prompts).toHaveLength(1);
    await nextTurn();
    expect(x.prompts).toHaveLength(1);
  } finally { await x.dispose(); }
});

it('首步写库失败抛给驱动，撤回故障后同一回执重报成功', async () => {
  const x = await open();
  try {
    x.db.exec(failTurn);
    let turnId = '';
    x.hooks.prompt = async (_live, input) => {
      turnId = input.turnId;
      const event: Extract<DriverEvent, { kind: 'turn.start' }> = {
        kind: 'turn.start',
        data: {
          turnId, messageIds: input.messages.map(m => m.messageId),
          startedBy: 'message', startedAt: 1,
        },
      };
      const seq = x.s.stream.seq;
      const state = x.s.state();
      const seen = x.events.length;
      expect(() => x.emit(event)).toThrow();
      expect(x.s.stream.seq).toBe(seq);
      expect(x.s.state()).toEqual(state);
      expect(x.events).toHaveLength(seen);
      expect(count(x.db, 'turns', 's', 's')).toBe(0);
      x.db.exec('DROP TRIGGER fail_turn');
      x.emit(event);
    };
    expect(await x.s.send(msg('m1'))).toMatchObject({ state: 'started' });
    expect(x.s.state().turn?.turnId).toBe(turnId);
    expect(count(x.db, 'turns', 's', 's')).toBe(1);
    expect(framesOf(x.db, 'm1')).toEqual([{ t: turnId }]);
    expect(x.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
    expect(x.events.filter(e => e.kind === 'message'
      && (e.data as { id?: string }).id === 'm1')).toHaveLength(1);
  } finally { await x.dispose(); }
});

it('队列首项投递失败后暂停自动投递，保留队尾，修复后显式启动继续', async () => {
  const x = await open();
  try {
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    expect(await x.s.send(msg('one'))).toMatchObject({ state: 'started' });
    x.db.exec(failFrames);
    expect(await x.s.send(msg('two'))).toEqual({ state: 'queued' });
    expect(await x.s.send(msg('three'))).toEqual({ state: 'queued' });
    x.f.release('hold');
    await nextTurn();
    await nextTurn();
    expect(x.prompts.map(p => p.messages[0].messageId)).toEqual(['one', 'two']);
    expect(x.s.state().queue.map(q => q.messageId)).toEqual(['three']);
    await nextTurn();
    expect(x.prompts.map(p => p.messages[0].messageId)).toEqual(['one', 'two']);
    x.db.exec('DROP TRIGGER fail_frames');
    await x.s.warm();
    expect(x.prompts.map(p => p.messages[0].messageId)).toEqual(['one', 'two', 'three']);
    expect(x.s.state().queue).toEqual([]);
  } finally { await x.dispose(); }
});

it('带 batch 的系统续接失败后系统项与批次项都不重投，也不留下待投提示', async () => {
  const x = await open();
  try {
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    const first = await x.s.send(msg('one'));
    const turnId = first.turnId!;
    expect(await x.s.send(msg('two'))).toEqual({ state: 'queued' });
    expect(await x.s.send(msg('three'))).toEqual({ state: 'queued' });
    await x.s.close();
    expect(x.s.store.hasInflight('s', turnId)).toBe(true);
    x.db.exec(failFrames);
    await x.s.resumeInterrupted(turnId, '续接', () => true);
    await nextTurn();
    const sent = x.prompts.map(p => p.messages.map(m => m.messageId));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(['one']);
    expect(sent[1].slice(1)).toEqual(['two', 'three']);
    expect(x.s.store.pending('s')).toEqual([]);
    expect(x.s.state().queue).toEqual([]);
    expect(x.events.flatMap(e => e.kind === 'turn.start' ? [e.data.turnId] : [])).toEqual([turnId]);
    await nextTurn();
    expect(x.prompts).toHaveLength(2);
  } finally { await x.dispose(); }
});

it('成功开轮的 turn.start 回调中另一连接已能读到提交结果', async () => {
  let reader: DB | undefined;
  const atStart: unknown[] = [];
  const x = await open({
    onEvent(event) {
      const r = reader;
      if (!r || event.kind !== 'turn.start') return;
      atStart.push([
        count(r, 'turns', 's', 's'),
        count(r, 'inflight', 's', 's'),
        (r.prepare("SELECT item FROM inputs WHERE s='s' AND id='m1'").get() as { item: unknown }).item,
      ]);
    },
  });
  try {
    reader = new DatabaseSync(x.file);
    reader.exec('PRAGMA query_only = ON');
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    expect(await x.s.send(msg('m1'))).toMatchObject({ state: 'started' });
    await nextTurn();
    expect(atStart).toEqual([[1, 1, null]]);
  } finally {
    await x.dispose();
    reader?.close();
  }
});

it('自主回合无 pending 时写库失败会抛出且状态不变，可重报', async () => {
  const x = await open();
  try {
    await x.s.warm();
    x.db.exec(failTurn);
    const before = x.s.state();
    const seq = x.s.stream.seq;
    const event: Extract<DriverEvent, { kind: 'turn.start' }> = {
      kind: 'turn.start',
      data: { turnId: 'auto-1', messageIds: [], startedBy: 'engine', startedAt: 1 },
    };
    expect(() => x.emit(event)).toThrow();
    expect(x.s.state()).toEqual(before);
    expect(x.s.stream.seq).toBe(seq);
    expect(count(x.db, 'turns', 's', 's')).toBe(0);
    expect(count(x.db, 'inflight', 's', 's')).toBe(0);
    expect(x.events.some(e => e.kind === 'turn.start')).toBe(false);
    x.db.exec('DROP TRIGGER fail_turn');
    x.emit(event);
    expect(x.s.state().turn?.turnId).toBe('auto-1');
    expect(count(x.db, 'turns', 's', 's')).toBe(1);
    expect(count(x.db, 'inflight', 's', 's')).toBe(1);
    expect(x.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
    x.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    await nextTurn();
  } finally { await x.dispose(); }
});

it('临时会话普通发送与带 ready 发送均完成且不写任何表', async () => {
  const x = await open({ ephemeral: true, sessionId: 'tmp' });
  try {
    expect(await x.s.send(msg('a'))).toMatchObject({ state: 'started' });
    expect(await x.s.send(msg('b'), () => true)).toMatchObject({ state: 'started' });
    expect(x.events.flatMap(e => e.kind === 'message'
      ? [(e.data as { id?: string }).id] : [])).toEqual(['a', 'b']);
    const rows = sessionRows(x.db, 'tmp');
    expect(Object.values(rows).every(n => n === 0)).toBe(true);
  } finally { await x.dispose(); }
});

it('临时会话的插话被消费后照常显示且不写任何表', async () => {
  const x = await open({ ephemeral: true, sessionId: 'tmp' });
  try {
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    const { turnId } = await x.s.send(msg('a'));
    expect(await x.s.send({ ...msg('steer-1'), mode: 'steer' })).toEqual({ state: 'steered', turnId });
    x.f.release('hold');
    await nextTurn();
    expect(x.events.flatMap(e => e.kind === 'message'
      ? [(e.data as { id?: string }).id] : []).filter(Boolean)).toEqual(['a', 'steer-1']);
    expect(noticesOf(x.events)).toEqual([]);
    expect(Object.values(sessionRows(x.db, 'tmp')).every(n => n === 0)).toBe(true);
  } finally { await x.dispose(); }
});

it.each(['消费前', '事务中', '消费后', '轮末后'])('插话断电重开：%s', async timing => {
  const x = await open();
  try {
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    x.hooks.prompt = async (live, input) => {
      live.steer = async () => {}; // 驱动先收下，消费确认由测试单独推进。
      await live.prompt(input);
    };
    const { turnId } = await x.s.send(msg('base'));
    await x.s.send({ ...msg('more'), mode: 'steer' });
    expect(x.steers()).toBe(1);
    if (timing === '事务中') x.db.exec(failCommit);
    if (timing !== '消费前') {
      x.emit({ kind: 'steer.consumed', data: { messageId: 'more' } });
      x.emit({ kind: 'steer.consumed', data: { messageId: 'more' } });
    }
    if (timing === '轮末后') {
      x.f.release('hold');
      await nextTurn();
    }
    // 只复制此刻已提交的库，不让正常关闭触发补存。
    const file = database();
    x.db.prepare('VACUUM INTO ?').run(file);
    const reader = fixture(true, { database: file });
    try {
      const store = reader.registry.store;
      const saved = timing === '消费后' || timing === '轮末后';
      const turn = store.turnOfMessage('s', 'base')!;
      expect(turn.consumedSteerIds ?? []).toEqual(saved ? ['more'] : []);
      expect(turn.endedAt !== undefined).toBe(timing === '轮末后');
      expect(store.turnOfMessage('s', 'more')?.turnId).toBe(saved ? turnId : undefined);
      expect(framesOf(x.db, 'more')).toHaveLength(saved ? 1 : 0);
      expect(() => store.point('s', 'more')).toThrow();
    } finally { await reader.dispose(); }
  } finally { await x.dispose(); }
});

async function heldSteer() {
  const x = await open();
  x.f.script([{ kind: 'gate', id: 'hold' }]);
  x.hooks.prompt = async (live, input) => {
    live.steer = async () => {};
    await live.prompt(input);
  };
  await x.s.send(msg('a'));
  await x.s.send({ ...msg('b'), mode: 'steer' });
  return x;
}

it.each(['损坏', '抛错', '补存'])('插话投影%s不撤销已消费事实', async mode => {
  const x = await heldSteer();
  const box = x.f.registry.mailbox;
  try {
    if (mode === '损坏') x.db.exec(`INSERT INTO inputs VALUES('s','alien','{')`);
    else vi.spyOn(box, 'projection').mockImplementationOnce(() => { throw new Error('projection'); });
    if (mode === '补存') x.db.exec(failFrames);
    x.emit({ kind: 'steer.consumed', data: { messageId: 'b' } });
    expect(box.isIsolated('s')).toBe(mode === '损坏');
    expect(x.s.state().turn?.consumedSteerIds).toEqual(['b']);
    expect(x.s.state().queue).toEqual([]);
    expect(x.events.filter(e => e.kind === 'message' && (e.data as { id?: string }).id === 'b')).toHaveLength(1);
    if (mode === '补存') x.db.exec('DROP TRIGGER fail_frames');
    else expect(x.db.prepare("SELECT item FROM inputs WHERE s='s' AND id='b'").get()?.item).toBeNull();
    if (mode === '损坏') x.db.exec("UPDATE inputs SET item=NULL WHERE id='alien'");
    else {
      await x.s.send({ ...msg('c'), mode: 'steer' });
      x.emit({ kind: 'steer.consumed', data: { messageId: 'c' } });
      expect(x.s.state().turn?.consumedSteerIds).toEqual(['b', 'c']);
    }
    x.f.release('hold');
    await nextTurn();
    expect(x.s.store.turnOfMessage('s', 'b')?.outcome).toBe('ok');
    expect(framesOf(x.db, 'b')).toHaveLength(1);
  } finally { await x.dispose(); }
});

it('轮末合并补存提交的归属，不用过期内存覆盖，也不重复追加', async () => {
  const x = await heldSteer();
  try {
    x.emit({ kind: 'steer.consumed', data: { messageId: 'b' } });
    const turn = x.s.state().turn!;
    x.s.store.end('s', { ...turn, consumedSteerIds: ['c', 'b', 'd'] }, { outcome: 'ok' }, Date.now());
    expect(x.s.store.lastTurn('s')?.consumedSteerIds).toEqual(['b', 'c', 'd']);
    x.f.release('hold');
    await nextTurn();
    expect(x.s.store.lastTurn('s')?.consumedSteerIds).toEqual(['b', 'c', 'd']);
  } finally { await x.dispose(); }
});

it('固定种子 729：插话保存、投影失败、补存、轮末与重复确认交错后重开', async () => {
  let seed = 729;
  const bit = () => Boolean((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) & 65536);
  for (let i = 0; i < 320; i++) {
    const x = await heldSteer();
    try {
      const [bad, early, repair, end, dup, projection] = Array.from({ length: 6 }, bit);
      if (bad) x.db.exec(failFrames);
      const consume = () => {
        if (projection) vi.spyOn(x.f.registry.mailbox, 'projection').mockImplementationOnce(() => { throw new Error('projection'); });
        try { x.emit({ kind: 'steer.consumed', data: { messageId: 'b' } }); }
        finally { vi.restoreAllMocks(); }
      };
      if (early) consume();
      if (bad) x.db.exec('DROP TRIGGER fail_frames');
      if (repair) await x.s.start();
      if (end) { x.f.release('hold'); await nextTurn(); }
      if (!early || dup) consume();
      const file = database();
      x.db.prepare('VACUUM INTO ?').run(file);
      const reader = fixture(true, { database: file });
      try {
        const store = reader.registry.store;
        const saved = early ? !bad || repair || end : !end;
        expect(!!store.turnOfMessage('s', 'b'), `#${i}`).toBe(saved);
        expect(store.turnOfMessage('s', 'a')?.consumedSteerIds, `#${i}`).toEqual(saved ? ['b'] : []);
      } finally { await reader.dispose(); }
    } finally { await x.dispose(); }
  }
}, 120000);

it.each(['{', '{"messageIds":[1]}'])('轮末回读损坏 %s 隔离并结束运行，不向驱动抛错', async raw => {
  const x = await heldSteer();
  const original = x.db.prepare('SELECT data FROM turns').get()!.data;
  try {
    x.emit({ kind: 'steer.consumed', data: { messageId: 'b' } });
    x.db.prepare('UPDATE turns SET data=?').run(raw);
    expect(() => x.emit({ kind: 'turn.end', data: { outcome: 'ok' } })).not.toThrow();
    await nextTurn();
    expect(x.f.registry.mailbox.isIsolated('s')).toBe(true);
    expect(x.s.state().turn).toBeNull();
    expect(x.s.state().status).not.toBe('running');
  } finally {
    x.db.prepare('UPDATE turns SET data=?').run(original);
    await x.dispose();
  }
});

it('回退后再次冷开只恢复保留轮的用量', async () => {
  const x = await open();
  try {
    for (const id of ['older', 'one', 'two']) {
      await x.s.send(msg(id));
      await nextTurn();
      x.s.store.usage('s', x.s.state().lastTurn!.turnId, {
        requestId: id, scope: 'main', at: 1, input: 1, output: 2, cacheRead: null, cacheWrite: null,
      });
    }
    await x.s.invoke('rewind', 'apply', { messageId: 'two' });
    const { lastTurn, usage } = x.s.state();
    expect(usage.map(u => u.requestId)).toContain('one');
    const file = database();
    x.db.prepare('VACUUM INTO ?').run(file);
    const cold = fixture(true, { database: file });
    try { expect((await cold.registry.session('s')).state()).toMatchObject({ lastTurn, usage }); }
    finally { await cold.dispose(); }
  } finally { await x.dispose(); }
});

it('冷开逐行跳过未结束尾轮，损坏 JSON 交由会话隔离', async () => {
  const x = await open();
  try {
    await x.s.send(msg('a'));
    await nextTurn();
    const insert = x.db.prepare('INSERT INTO turns VALUES(?,?,?,NULL)');
    x.db.exec('BEGIN');
    for (let i = 0; i < 5000; i++) insert.run('s', `u${i}`, JSON.stringify({
      turnId: `u${i}`, messageIds: [], startedBy: 'message', startedAt: i,
    }));
    x.db.exec('COMMIT');
    insert.run('s', 'legacy', '{"turnId":"legacy","messageIds":["missing"]}');
    const trace = vi.spyOn(x.s.store as unknown as { sql(query: string): unknown }, 'sql');
    expect(x.s.store.lastTurn('s')?.messageIds).toEqual(['a']);
    expect(trace.mock.calls.filter(([sql]) => sql.includes('FROM frames'))).toHaveLength(0);
    trace.mockRestore();
    insert.run('s', 'bad', '{"messageIds":[],"consumedSteerIds":[null]}');
    expect(() => x.s.store.lastTurn('s')).toThrow('回合记录损坏');
    insert.run('s', 'broken', '{');
    expect(() => x.s.store.lastTurn('s')).toThrow(SyntaxError);
    expect(x.s.store.lastTurn('clean')).toBeNull();
  } finally { await x.dispose(); }
});

const STEER_NOTICE = '插话已发送，但保存失败，稍后将补存。';
it.each(['回合结束', '下次启动', '关闭', '退出后关闭'] as const)('插话落库失败后 %s 时补存到原回合', async timing => {
  const x = await open();
  try {
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    const base = await x.s.send(msg('base'));
    const turnId = base.turnId!;
    x.db.exec(failFrames);
    const steer = { ...msg('steer-1'), mode: 'steer' as const };
    expect(await x.s.send(steer)).toEqual({ state: 'steered', turnId });
    const shown = () => x.events.filter(e => e.kind === 'message'
      && (e.data as { type?: string; id?: string }).type === 'cosyee_user'
      && (e.data as { id?: string }).id === 'steer-1');
    expect(shown()).toHaveLength(1);
    expect(x.s.state().queue.some(q => q.messageId === 'steer-1')).toBe(false);
    expect(noticesOf(x.events)).toEqual([{ level: 'warn', code: 'INTERNAL', message: STEER_NOTICE }]);
    expect(await x.s.send(steer)).toEqual({ state: 'duplicate' });
    expect(x.steers()).toBe(1);
    expect(framesOf(x.db, 'steer-1')).toEqual([]);
    expect(framesOf(x.db, 'base')).toEqual([{ t: turnId }]);
    if (timing === '回合结束') {
      x.db.exec('DROP TRIGGER fail_frames');
      x.f.release('hold');
      await nextTurn();
    } else if (timing === '下次启动') {
      x.db.exec('DROP TRIGGER fail_frames');
      await x.s.start();
    } else if (timing === '退出后关闭') {
      x.f.release('hold');
      await nextTurn();
      x.emit({ kind: 'exit', data: { reason: 'crashed' } });
      expect(framesOf(x.db, 'steer-1')).toEqual([]);
      x.db.exec('DROP TRIGGER fail_frames');
      await x.s.close();
    } else {
      x.f.release('hold');
      await nextTurn();
      expect(framesOf(x.db, 'steer-1')).toEqual([]);
      x.db.exec('DROP TRIGGER fail_frames');
      await x.s.close();
    }
    expect(shown()).toHaveLength(1);
    expect(framesOf(x.db, 'steer-1')).toEqual([{ t: turnId }]);
    const row = x.db.prepare('SELECT data FROM turns WHERE id=?').get(turnId)!;
    expect(JSON.parse(String(row.data)).consumedSteerIds).toEqual(['steer-1']);
    expect((x.db.prepare("SELECT item FROM inputs WHERE s='s' AND id='steer-1'")
      .get() as { item: unknown }).item).toBeNull();
  } finally { await x.dispose(); }
});

it('插话补存时原回合已不存在则只确认输入且不再重试', async () => {
  const x = await open();
  try {
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    const base = await x.s.send(msg('base'));
    const turnId = base.turnId!;
    x.db.exec(failFrames);
    expect(await x.s.send({ ...msg('steer-1'), mode: 'steer' })).toEqual({ state: 'steered', turnId });
    x.f.release('hold');
    await nextTurn();
    x.db.prepare("DELETE FROM turns WHERE s='s' AND id=?").run(turnId);
    x.db.exec('DROP TRIGGER fail_frames');
    await x.s.start();
    expect((x.db.prepare("SELECT item FROM inputs WHERE s='s' AND id='steer-1'")
      .get() as { item: unknown }).item).toBeNull();
    expect(framesOf(x.db, 'steer-1')).toEqual([]);
    expect(framesOf(x.db, 'base')).toEqual([{ t: turnId }]);
    x.db.exec(`
      CREATE TABLE retry_log(n INTEGER);
      CREATE TRIGGER mark_steer_retry AFTER UPDATE OF item ON inputs
      WHEN NEW.s='s' AND NEW.id='steer-1' BEGIN INSERT INTO retry_log VALUES(1); END;
    `);
    await x.s.start();
    expect((x.db.prepare('SELECT count(*) AS n FROM retry_log').get() as { n: number }).n).toBe(0);
  } finally { await x.dispose(); }
});

it('插话落库成功时，message 回调中另一连接已能读到对应 frame', async () => {
  let reader: DB | undefined;
  const atMessage: unknown[] = [];
  const x = await open({
    onEvent(event) {
      const r = reader;
      if (!r || event.kind !== 'message') return;
      if ((event.data as { id?: string }).id !== 'steer-1') return;
      const rows = r.prepare("SELECT t FROM frames WHERE s='s' AND json_extract(data,'$.uuid')='steer-1'")
        .all() as { t: string }[];
      atMessage.push({
        frames: rows.map(row => row.t),
        item: (r.prepare("SELECT item FROM inputs WHERE s='s' AND id='steer-1'")
          .get() as { item: unknown }).item,
      });
    },
  });
  try {
    x.f.script([{ kind: 'gate', id: 'hold' }]);
    const base = await x.s.send(msg('base'));
    reader = new DatabaseSync(x.file);
    reader.exec('PRAGMA query_only = ON');
    expect(await x.s.send({ ...msg('steer-1'), mode: 'steer' })).toMatchObject({ state: 'steered' });
    expect(atMessage).toEqual([{ frames: [base.turnId], item: null }]);
    expect(framesOf(x.db, 'steer-1')).toEqual([{ t: base.turnId! }]);
  } finally {
    await x.dispose();
    reader?.close();
  }
});

it('已受理但未发 turn.start 就退出且首步写库失败，释放占用且不重投', async () => {
  const x = await open();
  try {
    x.hooks.prompt = async () => {};
    expect(await x.s.send(msg('m1'))).toMatchObject({ state: 'started' });
    expect(x.s.owns(x.s.record.account)).toBe(true);
    x.db.exec(failTurn);
    expect(() => x.emit({ kind: 'exit', data: { reason: 'crashed' } })).not.toThrow();
    await nextTurn();
    expect(x.s.owns(x.s.record.account)).toBe(false);
    expect(x.s.state().status).toBe('exited');
    expect(x.prompts).toHaveLength(1);
    expect(x.s.state().queue).toEqual([]);
    expect(x.s.store.pending('s')).toEqual([]);
    expect(count(x.db, 'turns', 's', 's')).toBe(0);
    await nextTurn();
    expect(x.prompts).toHaveLength(1);
    x.db.exec('DROP TRIGGER fail_turn');
    await x.s.start();
    expect(x.s.owns(x.s.record.account)).toBe(true);
    expect(x.prompts).toHaveLength(1);
  } finally { await x.dispose(); }
});

it('普通开轮含一次交付凭证确认和一次启动记录清理，共 10 条 SQL', async () => {
  const x = await open();
  const queries: string[] = [];
  try {
    x.hooks.prompt = async (_live, input) => {
      const trace = vi.spyOn(x.s.store as unknown as { sql(query: string): unknown }, 'sql');
      try {
        x.emit({ kind: 'turn.start', data: {
          turnId: input.turnId, messageIds: input.messages.map(m => m.messageId),
          startedBy: 'message', startedAt: Date.now(), anchor: input.turnId,
        } });
      } finally {
        queries.push(...trace.mock.calls.map(([query]) => query));
        trace.mockRestore();
      }
    };
    expect(await x.s.send(msg('one'))).toMatchObject({ state: 'started' });
    expect(queries.filter(q => q.startsWith('SELECT'))).toHaveLength(1);
    expect(queries.filter(q => q.startsWith('INSERT INTO sessions'))).toHaveLength(0);
    // 只统计 turn.start 同步段：预留在窗口外，确认凭证仍会执行原 UPDATE inputs。
    const confirmations = queries.filter(q => q.startsWith("UPDATE delivery_receipts SET state='confirmed'"));
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toMatch(/\bAND state='reserved'\s+RETURNING\b/);
    expect(queries.filter(q => q === 'DELETE FROM openings WHERE s=?')).toHaveLength(1);
    expect(queries).toHaveLength(10);
    expect(x.s.state().requests).toEqual([]);
  } finally { await x.dispose(); }
});
