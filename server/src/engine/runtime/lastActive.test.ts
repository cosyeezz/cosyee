import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineMessage, EngineTurn } from '@cosyee/shared';
import { fault, type DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';
import type { Session } from './session.js';
import type { Store } from './store.js';

// test-setup 为每个测试文件分配并清理独立的 COSYEE_HOME。
const database = () => join(process.env.COSYEE_HOME!, `cosyee-last-active-${randomUUID()}.sqlite`);
const message: EngineMessage = { messageId: 'first', content: [{ type: 'text', text: '开始' }] };
const turn: EngineTurn = { turnId: 't', messageIds: ['first'], startedAt: 1, startedBy: 'message' };
const hosts: ReturnType<typeof fixture>[] = [];

function raw(store: Store) { return (store as unknown as { db: DatabaseSync }).db; }

function host(file: string) {
  const f = fixture(true, { database: file });
  hosts.push(f);
  return f;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of hosts.splice(0)) await f.dispose();
});

it.each(['close', 'dispose'])('带待答的回合在 %s 时保留待答，冷重开不回退最近活动时间', async method => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1);
  const file = database();
  const f = host(file);
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ sessionId: 's', cwd: f.cwd });
  f.script([{ kind: 'question', questions: [] }]);
  await s.send(message);
  const [request] = s.state().requests;
  expect(request).toMatchObject({ kind: 'question', questions: [] });
  const { turnId } = s.state().turn!;
  now.mockReturnValue(50);
  await engine.open({ sessionId: 'other', cwd: f.cwd });
  const recent = async (h: typeof f) => (await h.registry.sessions())
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt).map(r => [r.sessionId, r.lastActiveAt]);
  expect(await recent(f)).toEqual([['other', 50], ['s', 1]]);
  let lastActiveAt: number | undefined;
  f.registry.watch(change => {
    if (change.kind === 'session' && change.info.sessionId === 's') lastActiveAt = change.info.lastActiveAt;
  });
  now.mockReturnValue(100);
  if (method === 'close') {
    await s.close();
    expect(s.state().requests).toEqual([]);
    expect(await recent(f)).toEqual([['s', 100], ['other', 50]]);
  }
  await f.dispose();
  expect(lastActiveAt).toBe(100);

  const g = host(file);
  expect(await recent(g)).toEqual([['s', 100], ['other', 50]]);
  const resumed = await g.registry.session('s');
  expect((await resumed.info()).lastActiveAt).toBe(100);
  expect((await resumed.history()).turns).toMatchObject([{ turnId, outcome: 'interrupted', endedAt: 100 }]);
  expect(resumed.state().requests).toEqual([{ ...request, stale: true }]);
  expect([...g.registry.store.inflight()]).toEqual([{ sessionId: 's', turnId, tool: false }]);
  expect(g.requests).toEqual([]);
});

it.each(['ok', 'error', 'interrupt', 'stop'])('无待答、原生引用不变的 %s 在另一连接及重开后时间一致', async method => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1);
  const file = database();
  const f = host(file);
  const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
  await s.warm();
  const native = f.registry.store.get('s')!.native;
  expect(native).toBeDefined();
  const reader = host(file);
  expect((await reader.registry.sessions())[0].lastActiveAt).toBe(1);
  if (method === 'error') f.script([{ kind: 'fail', code: 'INTERNAL' }]);
  if (method === 'interrupt' || method === 'stop') f.script([{ kind: 'gate', id: 'hold' }]);
  now.mockReturnValue(100);
  await s.send(message);
  if (method === 'interrupt') expect(await s.interrupt()).toBe(true);
  if (method === 'stop') await s.stop();
  if (method === 'interrupt' || method === 'stop') f.release('hold');
  const outcome = method === 'ok' || method === 'error' ? method : 'interrupted';
  expect(s.state().lastTurn).toMatchObject({ outcome, endedAt: 100 });
  expect((await f.registry.sessions())[0].lastActiveAt).toBe(100);
  expect((await reader.registry.sessions())[0].lastActiveAt).toBe(100);
  expect([...reader.registry.store.inflight()]).toEqual([]);
  await reader.dispose();
  await f.dispose();
  const g = host(file);
  expect((await g.registry.sessions())[0].lastActiveAt).toBe(100);
  expect(g.registry.store.get('s')!.native).toEqual(native);
});

it.each([0, Number.MAX_SAFE_INTEGER, 1_766_172_345_678.875])('旧记录补写 %s 毫秒，只更新库中的时间与版本', async endedAt => {
  const file = database();
  const f = host(file);
  const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
  const writer = f.registry.store;
  writer.start('s', turn);
  const reader = host(file);
  const db = raw(reader.registry.store);
  // 模拟开轮后本地应用写回旧格式记录。句柄仍持有旧配置，不能用它重建整行。
  const local = {
    sessionId: 's', account: (await s.info()).account, cwd: f.cwd, createdAt: 1, kind: 'chat',
    model: 'two', effort: 'high', revision: 7, resources: { skills: { demo: 'off' } },
    native: { kind: 'fake', id: 'local', extra: { cursor: '保留' } },
    unknown: { lastActiveAt: 17, values: [null, false, '原值'] },
  };
  db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(local), 's');
  const { version } = await s.history();
  writer.end('s', turn, { outcome: 'ok' }, endedAt);
  expect(db.prepare("SELECT json_type(data,'$.lastActiveAt') AS kind FROM sessions WHERE id=?").get('s')?.kind)
    .toBe(Number.isInteger(endedAt) ? 'integer' : 'real');
  expect(reader.registry.store.get('s')).toEqual({ ...local, lastActiveAt: endedAt });
  expect((await s.history({ since: version })).version).not.toBe(version);
  await reader.dispose();
  await f.dispose();
  const g = host(file);
  expect((await g.registry.sessions())[0]).toMatchObject({ model: 'two', resources: local.resources, lastActiveAt: endedAt });
  expect(g.registry.store.get('s')).toEqual({ ...local, lastActiveAt: endedAt });
});

it('结束写入失败回滚整轮，重试提交时另一连接才同时看到时间、版本、结果与 inflight 变化', async () => {
  const file = database();
  const f = host(file);
  const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
  const writer = f.registry.store;
  const reader = host(file).registry.store;
  const db = raw(writer);
  const original = reader.get('s');
  writer.start('s', turn);
  writer.toolRunning('s', 't', true);
  writer.frame(s.record, 't', { type: 'user', uuid: 'first' }, 2);
  expect(reader.get('s')).toEqual(original);
  const before = reader.page('s', {});
  const unchanged = () => {
    expect(reader.get('s')).toEqual(original);
    expect(reader.page('s', {})).toEqual(before);
    expect([...reader.inflight()]).toEqual([{ sessionId: 's', turnId: 't', tool: true }]);
  };
  db.exec(`CREATE TEMP TRIGGER fail_end AFTER UPDATE ON sessions
    BEGIN SELECT RAISE(ABORT, 'end failure'); END`);
  const end = () => writer.end('s', turn, { outcome: 'ok' }, 100);
  expect(end).toThrow(/end failure/);
  unchanged();
  db.exec(`DROP TRIGGER fail_end;
    CREATE TEMP TABLE session_writes(id TEXT);
    CREATE TEMP TRIGGER count_writes AFTER UPDATE ON sessions
    BEGIN INSERT INTO session_writes VALUES (NEW.id); END`);
  writer.transaction(() => {
    end();
    expect(writer.get('s')?.lastActiveAt).toBe(100);
    expect(writer.hasInflight('s', 't')).toBe(false);
    unchanged();
  });
  expect(db.prepare('SELECT id FROM session_writes').all()).toEqual([{ id: 's' }]);
  expect(reader.get('s')).toEqual({ ...original, lastActiveAt: 100 });
  const after = reader.page('s', { since: before.version });
  expect(after.version).not.toBe(before.version);
  expect(after.turns).toEqual([{ ...turn, consumedSteerIds: [], outcome: 'ok', endedAt: 100 }]);
  expect(reader.hasInflight('s', 't')).toBe(false);
});

function traceSql(store: Store) {
  // 在缓存上层记录每次调用，防止同样数量的 UPDATE 偷换成重复改写 data。
  const sql = vi.spyOn(store as unknown as { sql(query: string): unknown }, 'sql');
  return () => sql.mock.calls.map(([query]) => query);
}

const save = expect.stringMatching(/^INSERT INTO sessions .* SET data=excluded.data$/);
const readTurn = 'SELECT data FROM turns WHERE s=? AND id=?';
const writeTurn = 'UPDATE turns SET data=? WHERE s=? AND id=?';
const finish = 'DELETE FROM inflight WHERE s=? AND t=?';
const bump = 'UPDATE sessions SET version=? WHERE id=?';
const writeTime = expect.stringMatching(/^UPDATE sessions SET version=\?, data=json_set\(data,'\$\.lastActiveAt',/);

async function captureDriver(s: Session) {
  const { driver } = await s.registry.placement.driver(s.record.account);
  const start = driver.start;
  let emit!: (event: DriverEvent) => void;
  driver.start = async (spec, send) => { emit = send; return start(spec, send); };
  return (event: DriverEvent) => emit(event);
}

async function active(file: string, waiting = true) {
  const f = host(file);
  const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
  const emit = await captureDriver(s);
  f.script(waiting ? [{ kind: 'question', questions: [] }] : [{ kind: 'gate', id: 'hold' }]);
  expect(await s.send(message)).toMatchObject({ state: 'started' });
  return { f, s, emit };
}

it.each(['普通', '打断', '无待答关机', '带待答关机', '关机失败', '排空成功'])('%s 按实际保存结果选择收尾 SQL', async mode => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1);
  const file = database();
  const waiting = mode !== '普通' && mode !== '无待答关机';
  const { f, s, emit } = await active(file, waiting);
  const reader = host(file).registry.store;
  const { turnId } = s.state().turn!;
  const { version } = reader.page('s', {});
  const closing = mode !== '普通' && mode !== '打断';
  const keep = mode === '带待答关机' || mode === '关机失败';
  const interrupted = mode === '带待答关机' || mode === '无待答关机';
  const outcome = mode === '关机失败' ? 'error' : mode === '排空成功' || mode === '普通' ? 'ok' : 'interrupted';
  if (keep) {
    const local = { ...reader.get('s')!, model: 'two', native: { kind: 'fake', id: 'local' }, unknown: [17] };
    reader.save(local);
  }
  const original = reader.get('s')!;
  const hold = closing ? f.holdClose('s') : undefined;
  const closingSession = hold && s.close({ drain: mode === '排空成功' });
  if (hold) await hold.entered;
  const queries = traceSql(s.store);
  now.mockReturnValue(100);
  try {
    if (mode === '打断') expect(await s.interrupt()).toBe(true);
    else if (!interrupted) {
      const error = outcome === 'error' ? fault('INTERNAL', '失败').error : undefined;
      emit({ kind: 'turn.end', data: { outcome, error }, ts: 100 });
    }
  } finally {
    hold?.release();
    await closingSession;
  }
  expect(queries()).toEqual([
    ...(keep ? [] : [save]), readTurn, writeTurn, ...(interrupted ? [] : [finish]), keep ? writeTime : bump,
    ...(closing ? [] : ['SELECT 1 FROM managed_sessions WHERE s=?', expect.stringMatching(/^SELECT id,item FROM inputs WHERE s=/)]),
  ]);
  expect(reader.get('s')).toEqual({ ...original, lastActiveAt: 100, requests: keep ? original.requests : [] });
  expect(reader.hasInflight('s', turnId)).toBe(interrupted);
  const page = reader.page('s', { since: version });
  expect(page.version).not.toBe(version);
  expect(page.turns).toMatchObject([{ turnId, outcome, endedAt: 100 }]);
  expect(s.state().requests).toEqual([]);
  expect((await s.info()).lastActiveAt).toBe(100);
  await f.dispose();
  if (!waiting) f.release('hold');
  if (keep) {
    const resumed = await host(file).registry.session('s');
    expect(resumed.state().requests).toMatchObject([{ kind: 'question', questions: [], stale: true }]);
    expect((await resumed.info()).lastActiveAt).toBe(100);
  }
});

it.each([
  ['拒绝保存', 'BEFORE UPDATE OF data ON sessions', "ABORT, '拒绝保存'"],
  ['跳过保存', 'BEFORE INSERT ON sessions', 'IGNORE'],
  ['跳过回合', 'BEFORE UPDATE ON turns', 'IGNORE'],
  ['跳过清理', 'BEFORE DELETE ON inflight', 'IGNORE'],
  ['跳过版本', 'BEFORE UPDATE OF version ON sessions', 'IGNORE'],
  ['拒绝版本', 'BEFORE UPDATE OF version ON sessions', "ABORT, '拒绝版本'"],
  ['拒绝提交', 'AFTER UPDATE OF version ON sessions', ''],
])('%s 后回滚保存、回合和版本，不提前改变待答与时间镜像，可重新收尾', async (_, when, failure) => {
  vi.spyOn(Date, 'now').mockReturnValue(1);
  const file = database();
  const { s, emit } = await active(file);
  const reader = host(file).registry.store;
  const db = raw(s.store);
  const before = structuredClone(s.record);
  const state = s.state();
  const seq = s.stream.seq;
  const page = reader.page('s', {});
  const inflight = [...reader.inflight()];
  const end = () => emit({ kind: 'turn.end', data: { outcome: 'ok' }, ts: 100 });
  if (!failure) db.exec(`CREATE TEMP TABLE parents(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED)`);
  db.exec(`CREATE TEMP TRIGGER reject_end ${when} BEGIN
    ${failure ? `SELECT RAISE(${failure})` : 'INSERT INTO children VALUES(1)'}; END`);
  try {
    expect(end).toThrow();
    expect(reader.get('s')).toEqual(before);
    expect(reader.page('s', {})).toEqual(page);
    expect([...reader.inflight()]).toEqual(inflight);
    expect(s.record).toEqual(before);
    expect(s.state()).toEqual(state);
    expect(s.stream.seq).toBe(seq);
  } finally { db.exec('DROP TRIGGER reject_end'); }
  end();
  expect(reader.get('s')).toEqual({ ...before, requests: [], lastActiveAt: 100 });
  expect(s.state().lastTurn).toMatchObject({ outcome: 'ok', endedAt: 100 });
  expect([...reader.inflight()]).toEqual([]);
});

it('同一事务内只跳过明确已保存的这一轮，其他会话和同会话下一轮仍补时间', async () => {
  const file = database();
  const f = host(file);
  const engine = await f.registry.get(f.type);
  const a = await engine.open({ sessionId: 'a', cwd: f.cwd });
  const b = await engine.open({ sessionId: 'b', cwd: f.cwd });
  const writer = f.registry.store;
  const reader = host(file).registry.store;
  writer.start('a', turn);
  writer.start('b', turn);
  const second = { ...turn, turnId: 'second' };
  const queries = traceSql(writer);
  writer.transaction(() => {
    const saved = writer.save({ ...a.record, lastActiveAt: 10 }) === true;
    writer.end('a', turn, { outcome: 'ok' }, 10, false, saved);
    writer.end('b', turn, { outcome: 'ok' }, 20);
    writer.start('a', second);
    writer.end('a', second, { outcome: 'interrupted' }, 30, true);
    expect(reader.get('a')).toEqual(a.record);
    expect(reader.get('b')).toEqual(b.record);
  });
  expect(queries().filter(q => q.startsWith('UPDATE sessions'))).toEqual([bump, writeTime, bump, writeTime]);
  expect(reader.get('a')?.lastActiveAt).toBe(30);
  expect(reader.get('b')?.lastActiveAt).toBe(20);
  expect([...reader.inflight()]).toEqual([{ sessionId: 'a', turnId: 'second', tool: false }]);
});

it('补写时间被静默拒绝也不能完成回合，重试时不误删后来的 inflight', async () => {
  const file = database();
  const f = host(file);
  const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
  const writer = s.store;
  writer.start('s', turn);
  writer.start('s', { ...turn, turnId: 'newer' });
  const before = writer.page('s', {});
  raw(writer).exec('CREATE TEMP TRIGGER skip_time BEFORE UPDATE OF data ON sessions BEGIN SELECT RAISE(IGNORE); END');
  const end = () => writer.end('s', turn, { outcome: 'error' }, 101);
  expect(end).toThrow(/会话结束状态未写入/);
  expect(writer.page('s', {})).toEqual(before);
  raw(writer).exec('DROP TRIGGER skip_time');
  end();
  expect(writer.get('s')?.lastActiveAt).toBe(101);
  expect(writer.hasInflight('s', 'newer')).toBe(true);
});

it('自主轮只撤真实待答，提交前另一连接、时间镜像与事件流仍保留旧状态', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1);
  const file = database();
  const old = await active(file);
  await old.f.dispose();
  const f = host(file);
  const s = await f.registry.session('s');
  const emit = await captureDriver(s);
  await s.warm();
  const [stale] = s.state().requests;
  expect(stale).toMatchObject({ stale: true, kind: 'question' });
  emit({ kind: 'turn.start', data: { turnId: 'auto', messageIds: [], startedBy: 'engine', startedAt: 2 } });
  emit({ kind: 'request', data: { kind: 'question', requestId: 'live', questions: [], at: 3 } });
  const reader = host(file).registry.store;
  const before = reader.get('s')!;
  const state = s.state();
  const seq = s.stream.seq;
  const db = raw(s.store);
  const exec = db.exec.bind(db);
  const pending: unknown[] = [];
  const spy = vi.spyOn(db, 'exec').mockImplementation(sql => {
    if (sql === 'COMMIT') pending.push({
      writer: s.store.get('s'), reader: reader.get('s'), record: structuredClone(s.record),
      state: s.state(), seq: s.stream.seq,
    });
    exec(sql);
  });
  now.mockReturnValue(90);
  try { emit({ kind: 'turn.end', data: { outcome: 'ok' }, ts: 100 }); }
  finally { spy.mockRestore(); }
  const after = { ...before, requests: [stale], lastActiveAt: 100 };
  expect(pending).toEqual([{ writer: after, reader: before, record: before, state, seq }]);
  expect(s.record).toEqual(after);
  expect(reader.get('s')).toEqual(after);
  expect(s.state().requests).toEqual([stale]);
  expect(s.stream.seq).toBe(seq + 2);
});

it('临时会话未写库也可收尾，不进入持久会话的保存校验', async () => {
  const f = host(database());
  const s = await (await f.registry.get(f.type)).open({ sessionId: 'tmp', cwd: f.cwd, ephemeral: true });
  f.script([{ kind: 'question', questions: [] }]);
  await s.send(message);
  const queries = traceSql(s.store);
  expect(await s.interrupt()).toBe(true);
  expect(queries()).toEqual([]);
  expect(s.state().lastTurn?.outcome).toBe('interrupted');
  expect(s.state().requests).toEqual([]);
  expect(s.store.get('tmp')).toBeUndefined();
});

it('排空时自然结束写入失败，随后宿主中断仍保留原待答与 inflight', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1);
  const file = database();
  const { f, s, emit } = await active(file);
  const reader = host(file).registry.store;
  const before = reader.get('s')!;
  const { turnId } = s.state().turn!;
  const hold = f.holdClose('s');
  const closing = s.close({ drain: true });
  await hold.entered;
  const db = raw(s.store);
  db.exec("CREATE TEMP TRIGGER reject_drain BEFORE UPDATE OF version ON sessions BEGIN SELECT RAISE(ABORT, 'drain'); END");
  try {
    expect(() => emit({ kind: 'turn.end', data: { outcome: 'ok' }, ts: 90 })).toThrow(/drain/);
    expect(s.record).toEqual(before);
    expect(s.state().requests).toEqual(before.requests);
  } finally {
    db.exec('DROP TRIGGER reject_drain');
    now.mockReturnValue(100);
    hold.release();
    await closing;
  }
  expect(reader.get('s')).toEqual({ ...before, lastActiveAt: 100 });
  expect(reader.hasInflight('s', turnId)).toBe(true);
  expect(reader.page('s', {}).turns).toMatchObject([{ turnId, outcome: 'interrupted', endedAt: 100 }]);
});

it('普通 send 完整受理只保存一次会话，不重新解析会话 JSON', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1);
  const file = database();
  const f = host(file);
  const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
  await s.warm();
  const reader = host(file).registry.store;
  const queries = traceSql(s.store);
  const parse = vi.spyOn(JSON, 'parse');
  now.mockReturnValue(100);
  try {
    const accepted = await s.send(message);
    expect(accepted).toMatchObject({ state: 'started' });
    expect(s.state().lastTurn).toMatchObject({ outcome: 'ok', endedAt: 100 });
    expect(queries().slice(-7)).toEqual([save, readTurn, writeTurn, finish, bump,
      'SELECT 1 FROM managed_sessions WHERE s=?', expect.stringMatching(/^SELECT id,item FROM inputs WHERE s=/)]);
    expect(queries().filter(q => q.startsWith('INSERT INTO sessions'))).toEqual([save]);
    expect(queries().some(q => q.includes('json_set'))).toBe(false);
    expect(parse.mock.calls.some(([json]) => json.includes('"lastActiveAt"'))).toBe(false);
  } finally { parse.mockRestore(); }
  expect(reader.get('s')?.lastActiveAt).toBe(100);
});
