import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it } from 'vitest';
import { EngineSwitchJournal, nextPhase, reusableDescription } from './engineSwitchJournal.js';
import { BindingSegments } from '../bindingSegments.js';

const rows = [
  ['waiting','writing','failed','cancelled','interrupted'],
  ['writing','probing','failed','cancelled','interrupted'],
  ['probing','stopping','failed','cancelled','interrupted'],
  ['stopping','ready','failed','cancelled','interrupted'],
  ['ready','committed','failed','cancelled','interrupted'],
  ['committed','configuring','committed','committed','committed'],
  ['configuring','done','configuring','configuring','configuring'],
  ['done','done','done','done','done'],
  ['failed','failed','failed','failed','failed'],
  ['cancelled','cancelled','cancelled','cancelled','cancelled'],
  ['interrupted','interrupted','interrupted','interrupted','interrupted'],
] as const;
for (const [phase, ...answers] of rows) {
  (['success','failure','cancel','restart'] as const).forEach((event, i) => {
    it(`${phase} × ${event}`, () => expect(nextPhase(phase, event)).toBe(answers[i]));
  });
}

const from = { engine: 'claude', accountId: 'a', place: 'host', native: 'n0', model: 'm', effort: 'high' } as const;
const target = { ...from, engine: 'pi', native: 'n1', accountId: 'b' } as const;
const request = { authorizationVersion: 'fixture-v1', nativeMode: 'new' as const, sessionId: 's', requestId: 'r', from, target, epoch: 'e', seq: null, createdAt: 1 };
const proof = { engine: 'pi', accountId: 'b', place: 'host', native: 'temporary',
  identity: { source: 'engine', accountId: 'b', authorizationVersion: 'fixture-v1' },
  actual: { source: 'rpc', model: 'm', effort: 'high' } } as const;
const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const dbs: InstanceType<typeof DatabaseSync>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function setup(native: string | null = target.native, descriptionId = 'd') {
  const db = new DatabaseSync(':memory:');
  dbs.push(db);
  db.exec('CREATE TABLE turns(s TEXT,id TEXT,PRIMARY KEY(s,id)); CREATE TABLE operations(s TEXT, kind TEXT, id TEXT, step TEXT, data TEXT, at INTEGER, PRIMARY KEY(s,kind,id))');
  const journal = new EngineSwitchJournal(db);
  const segments = new BindingSegments(db);
  const waiting = journal.begin({ ...request, target: { ...target, native } }, 2);
  const writing = journal.advance(waiting, 'success', 3);
  const probing = journal.advance(writing, 'success', 4, { descriptionId, lastTurnId: 't' });
  const stopping = journal.advance(probing, 'success', 5, { proof });
  const ready = journal.advance(stopping, 'success', 6);
  return { db, journal, segments, waiting, writing, probing, ready };
}

it('并发请求互斥，重复编号读取原进度，过期版本不能推进，重启记中断并释放占用', () => {
  const { db, journal, waiting, ready } = setup();
  const other = new EngineSwitchJournal(db);
  expect(other.begin(request, 9)).toEqual(ready);
  expect(() => other.begin({ ...request, requestId: 'other' }, 9)).toThrow();
  expect(() => journal.advance(waiting, 'cancel', 10)).toThrow();
  expect(other.unfinished()).toEqual([ready]);
  const interrupted = other.advance(ready, 'restart', 11);
  expect(interrupted.phase).toBe('interrupted');
  expect(reusableDescription(interrupted, 's', null, 't')).toBe('d');
  expect(reusableDescription(interrupted, 's', null, 'later')).toBeUndefined();
  expect(reusableDescription(interrupted, 's', 1, 't')).toBeUndefined();
  expect(other.begin({ ...request, requestId: 'other' }, 12).phase).toBe('waiting');
  expect(other.begin(request, 13)).toEqual(interrupted);
});

it('同阶段未来版本不能推进', () => {
  const { journal, ready } = setup();
  expect(() => journal.advance({ ...ready, version: ready.version + 1 }, 'cancel', 7)).toThrow(/已变化/);
  expect(journal.unfinished()).toEqual([ready]);
});

it('事务提交不接受旧版只有配置回读的凭据', () => {
  const { db, journal, ready } = setup();
  db.exec(`UPDATE operations SET data=json_remove(data,'$.proof.identity') WHERE step='ready'; BEGIN`);
  try {
    expect(() => journal.commit(ready, { epoch: 'e', lastTurnId: 't', deliveries: [] }, 7)).toThrow(/账号或授权/);
  } finally { db.exec('ROLLBACK'); }
});

it('试开和提交均禁止复用更早封存段编号', () => {
  const { db, journal, ready } = setup();
  db.prepare(`INSERT INTO binding_segments(s,seq,engine,account_id,place,native,started_at,ended_at,reason,data)
    VALUES('s',0,'pi','b','host',?,1,2,'rebuild','{}')`).run(proof.native);
  db.exec('BEGIN');
  try {
    expect(() => journal.commit(ready, { epoch: 'e', lastTurnId: 't', deliveries: [] }, 7)).toThrow(/封存/);
  } finally { db.exec('ROLLBACK'); }
  journal.advance(ready, 'cancel', 8);
  const waiting = journal.begin({ ...request, requestId: 'next' }, 9);
  const probing = journal.advance(journal.advance(waiting, 'success', 10), 'success', 11, { lastTurnId: 't' });
  expect(() => journal.advance(probing, 'success', 12, { proof })).toThrow(/封存/);
});

it('提交重读持久凭据，旧版请求回显不能凭内存中的新凭据过关', () => {
  const { db, journal, ready } = setup();
  db.prepare(`UPDATE operations SET data=json_set(data,'$.proof',json(?)) WHERE step='ready'`)
    .run(JSON.stringify({ ...target, native: proof.native }));
  db.exec('BEGIN');
  try {
    expect(() => journal.commit(ready, { epoch: 'e', lastTurnId: 't', deliveries: [] }, 7)).toThrow(/未证实目标模型/);
    expect(journal.unfinished()[0]?.phase).toBe('ready');
  } finally { db.exec('ROLLBACK'); }
});

it('试开默认档允许未报告强度，不把默认策略填入实际档位', () => {
  const { journal, ready } = setup();
  journal.advance(ready, 'cancel', 7);
  const waiting = journal.begin({ ...request, requestId: 'new', target: { ...target, effort: 'default' } }, 8);
  const writing = journal.advance(waiting, 'success', 9);
  const probing = journal.advance(writing, 'success', 10, { descriptionId: 'd', lastTurnId: 't' });
  expect(() => journal.advance({ ...probing, target: { ...probing.target, ultracode: true } }, 'success', 11, { proof })).toThrow(/超强模式/);
  const stopping = journal.advance(probing, 'success', 12, { proof: { ...proof, actual: { ...proof.actual, effort: null } } });
  expect(stopping.proof?.actual).toMatchObject({ source: 'rpc', model: 'm' });
  expect(stopping.proof?.actual).not.toHaveProperty('effort', 'default');
  expect(journal.advance(stopping, 'success', 13).phase).toBe('ready');
});

it('没有模型说明仍可试开和提交，重启保留段与末轮锚点', () => {
  const { journal, db, ready, segments } = setup(null, '  ');
  db.exec('BEGIN IMMEDIATE');
  const result = journal.commit(ready, { epoch: 'e', lastTurnId: 't', deliveries: [] }, 7)!;
  segments.apply(result.plan);
  db.exec('COMMIT');
  expect(new EngineSwitchJournal(db).unfinished()).toMatchObject([{ phase: 'committed',
    injection: { descriptionId: 'segment:0:t', seq: 1, state: 'pending' } }]);
});

it('无来源回合、错误试开凭据、绕过提交事务均拒绝；不记驱动输出', () => {
  const { journal, writing, probing, ready, db } = setup();
  expect(() => journal.advance(writing, 'success', 4)).toThrow(/来源回合/);
  for (const patch of [{ place: 'vm' as const }, { actual: { ...proof.actual, model: 'wrong' } }, { native: target.native }, { native: from.native }]) {
    expect(() => journal.advance(probing, 'success', 5, { proof: { ...proof, ...patch } })).toThrow(/试开/);
  }
  expect(() => journal.advance(ready, 'success', 7)).toThrow(/提交/);
  const failure = journal.advance(ready, 'failure', 7, { raw: 'private' } as never);
  expect(failure.error).toBeTruthy();
  expect(db.prepare('SELECT data FROM operations').get()?.data).not.toContain('private');
});

it('提交事务包含意图和段，未决或过期拒绝；重启从绑定、配置收敛，空队列等待，确认后不再携带', () => {
  const { journal, ready, db, segments } = setup();
  const check = { epoch: 'e', lastTurnId: 't', deliveries: [] };
  expect(() => journal.commit(ready, check, 7)).toThrow('切换必须在提交事务内');
  db.exec('BEGIN');
  expect(() => journal.commit(ready, { ...check, deliveries: ['unknown'] }, 7)).toThrow();
  expect(() => journal.commit(ready, { ...check, deliveries: ['delivering'] }, 7)).toThrow();
  expect(() => journal.commit(ready, { ...check, epoch: 'stale' }, 7)).toThrow();
  expect(() => journal.commit(ready, { ...check, lastTurnId: 'later' }, 7)).toThrow();
  segments.apply(journal.commit(ready, check, 7)!.plan);
  db.exec('ROLLBACK');
  expect(journal.unfinished()).toEqual([ready]);
  expect(segments.active('s')).toBeNull();
  db.exec('BEGIN');
  const result = journal.commit(ready, check, 8)!;
  expect(result.intent.phase).toBe('committed');
  segments.apply(result.plan);
  expect(journal.commit(ready, { ...check, epoch: 'new' }, 9)).toBeNull();
  db.exec('COMMIT');
  const recovered = new EngineSwitchJournal(db);
  const committed = recovered.advance(recovered.unfinished()[0], 'restart', 9);
  expect(committed.phase).toBe('committed');
  const configuring = recovered.advance(committed, 'success', 10);
  expect(recovered.advance(configuring, 'cancel', 11).phase).toBe('configuring');
  const done = recovered.advance(recovered.unfinished()[0], 'success', 12);
  expect(recovered.unfinished()).toEqual([]);
  expect(done.injection).toMatchObject({ state: 'pending', seq: 1 });
  const reserve = { kind: 'reserve', messageId: 'm', seq: 1, epoch: 'new' } as const;
  db.exec('BEGIN');
  const current = { sessionId: 's', seq: 1, epoch: 'new' };
  expect(recovered.inject({ ...current, seq: 2 }, reserve, 13)).toBeUndefined();
  expect(recovered.inject({ ...current, epoch: 'later' }, reserve, 13)).toBeUndefined();
  expect(recovered.inject(current, reserve, 13)).toBe('d');
  expect(recovered.inject(current, reserve, 14)).toBeUndefined();
  db.exec('COMMIT');
  db.exec('BEGIN');
  expect(journal.inject(current, { ...reserve, kind: 'unsent' }, 14)).toBeUndefined();
  expect(journal.inject(current, reserve, 14)).toBe('d');
  expect(journal.inject(current, { ...reserve, kind: 'unknown' }, 14)).toBeUndefined();
  expect(journal.inject(current, { ...reserve, kind: 'confirm' }, 15)).toBeUndefined();
  db.exec('COMMIT');
  db.exec('BEGIN');
  expect(new EngineSwitchJournal(db).inject(current, reserve, 16)).toBeUndefined();
  db.exec('COMMIT');
});

it('试开不提供正式编号：提交后重启等待正式打开，补号后再重启能收尾并仅预留一次', () => {
  const { db, segments, journal, ready, probing } = setup(null);
  expect(() => journal.advance(probing, 'success', 5, { proof: { ...proof, native: from.native } })).toThrow(/试开/);
  db.exec('BEGIN');
  const result = journal.commit(ready, { epoch: 'e', lastTurnId: 't', deliveries: [] }, 7)!;
  segments.apply(result.plan);
  db.exec('COMMIT');
  const recovered = new EngineSwitchJournal(db);
  const committed = recovered.advance(recovered.unfinished()[0], 'restart', 8);
  expect(committed).toMatchObject({ nativeMode: 'new', phase: 'committed', target: { native: null } });
  expect(segments.active('s')).toMatchObject({ native: null, seq: 1 });
  const configuring = recovered.advance(committed, 'success', 9);
  expect(() => recovered.advance(configuring, 'success', 10)).toThrow(/正式/);
  const current = { sessionId: 's', seq: 1, epoch: 'new' };
  const reserve = { kind: 'reserve', messageId: 'm', seq: 1, epoch: 'new' } as const;
  db.exec('BEGIN');
  expect(recovered.inject(current, reserve, 11)).toBeUndefined();
  expect(() => segments.bindNative('s', 1, proof.native)).toThrow(/试开/);
  expect(segments.active('s')?.native).toBeNull();
  expect(segments.bindNative('s', 1, 'assigned')).toBe(true);
  db.exec('COMMIT');
  const reopened = new EngineSwitchJournal(db);
  const pending = reopened.advance(reopened.unfinished()[0], 'restart', 12);
  expect(pending.phase).toBe('configuring');
  expect(segments.active('s')?.native).toBe('assigned');
  const done = reopened.advance(pending, 'success', 13);
  expect(done).toMatchObject({ phase: 'done', target: { native: 'assigned' } });
  db.exec('BEGIN');
  expect(reopened.inject(current, reserve, 14)).toBe('d');
  expect(reopened.inject(current, reserve, 15)).toBeUndefined();
  db.exec('COMMIT');
});

function configuringSwitch(native: string | null) {
  const { db, journal, segments, ready } = setup(native);
  db.exec('BEGIN');
  const result = journal.commit(ready, { epoch: 'e', lastTurnId: 't', deliveries: [] }, 7)!;
  segments.apply(result.plan);
  db.exec('COMMIT');
  const configuring = journal.advance(result.intent, 'success', 8);
  return { db, journal, segments, configuring };
}

it('正式打开未完成时再次切换在登记前给出明确错误', () => {
  const { journal, segments, configuring } = configuringSwitch(null);
  const current = segments.active('s')!;
  expect(() => journal.begin({ ...request, requestId: 'again', seq: current.seq,
    from: { ...target, native: current.native }, target: { ...from, native: null } }, 9))
    .toThrow(/^当前引擎还没打开完成$/);
  expect(journal.unfinished()).toEqual([configuring]);
});

it('补写的正式编号与试开编号相同时拒绝收尾', () => {
  const { db, journal, segments, configuring } = configuringSwitch(null);
  db.exec('BEGIN');
  db.prepare('UPDATE binding_segments SET native=? WHERE s=? AND seq=1').run(proof.native, 's');
  db.exec('COMMIT');
  expect(() => journal.advance(configuring, 'success', 9)).toThrow(/正式/);
  expect(journal.unfinished()).toEqual([configuring]);
});

it('活动段编号偏离意图中已知的目标正式编号时拒绝收尾', () => {
  const { db, journal, configuring } = configuringSwitch(target.native);
  db.exec(`UPDATE binding_segments SET native='unexpected' WHERE s='s' AND seq=1`);
  expect(() => journal.advance(configuring, 'success', 9)).toThrow(/正式/);
  expect(journal.unfinished()).toEqual([configuring]);
});

it('同阶段旧版本不能收尾，保留新版本错误、时间和说明状态', () => {
  const { db, journal, configuring } = configuringSwitch(target.native);
  const retry = journal.advance(configuring, 'failure', 9);
  expect(retry.phase).toBe('configuring');
  expect(retry.version).toBeGreaterThan(configuring.version);
  const read = () => db.prepare(`SELECT * FROM operations WHERE s='s' AND kind='switch-engine'`).get();
  const saved = read();
  expect(() => journal.advance(configuring, 'success', 10)).toThrow(/意图已变化/);
  expect(read()).toEqual(saved);
  expect(journal.advance(retry, 'success', 11).phase).toBe('done');
});

it('两个 SQLite 连接同时争用同一会话，仅一条切换意图能落库', async () => {
  const path = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const db = new DatabaseSync(path);
  dbs.push(db);
  db.exec(`PRAGMA busy_timeout=2000;
    CREATE TABLE operations(s TEXT, kind TEXT, id TEXT, step TEXT, data TEXT, at INTEGER, PRIMARY KEY(s,kind,id))`);
  const journal = new EngineSwitchJournal(db);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData: { path, gate } } = require('node:worker_threads');
    const db = new (require('node:sqlite').DatabaseSync)(path);
    try {
      db.exec('PRAGMA busy_timeout=2000');
      parentPort.postMessage('ready');
      Atomics.wait(gate, 0, 0, 3000);
      const result = db.prepare(\`INSERT OR IGNORE INTO operations VALUES ('s','switch-engine','other','waiting','{"version":0}',2)\`).run();
      parentPort.postMessage(result.changes);
    } finally { db.close(); }
  `, { eval: true, execArgv: [], workerData: { path, gate } });
  const receive = () => new Promise<unknown>((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', resolve);
  });
  try {
    expect(await receive()).toBe('ready');
    const pending = receive();
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    let won = false;
    try { won = journal.begin(request, 2).requestId === 'r'; }
    catch (e) { expect(String(e)).toContain('正在切换'); }
    expect(await pending).toBe(won ? 0 : 1);
    expect(journal.unfinished()).toHaveLength(1);
  } finally { await worker.terminate(); }
});
