import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EngineEvent } from '@cosyee/shared';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const crash = { reason: 'crashed', error: { code: 'ENGINE_UNAVAILABLE', message: '原进程崩溃', retryable: true } } as const;
const normal = { reason: 'closed' } as const;
const question = { kind: 'question' as const, requestId: 'q', at: 1, questions: [] };
const rejectStale = `
  CREATE TRIGGER reject_exit BEFORE UPDATE OF data ON sessions
  WHEN OLD.id='s' AND json_extract(NEW.data,'$.requests[0].stale')=1
    AND json_extract(OLD.data,'$.requests[0].stale') IS NOT 1
  BEGIN SELECT RAISE(ABORT,'reject stale'); END;
`;
const rejectEnd = `
  CREATE TRIGGER reject_exit BEFORE UPDATE OF data ON turns
  WHEN OLD.s='s' AND json_extract(NEW.data,'$.endedAt') IS NOT NULL
  BEGIN SELECT RAISE(ABORT,'reject end'); END;
`;

async function open(deferStart = false) {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const events: EngineEvent[] = [];
  // 退出帧由外层直接注入，不启动无关的 demo MCP 连接。
  const f = fixture(true, { database, mcp: [], onEvent(_, event) { events.push(event); } });
  let db!: InstanceType<typeof DatabaseSync>;
  const restore = () => db.exec('DROP TRIGGER IF EXISTS reject_exit');
  const dispose = async () => {
    if (db) { restore(); db.close(); }
    await f.dispose();
  };
  try {
    const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
    db = new DatabaseSync(database);
    const account = s.record.account;
    const { driver } = await f.registry.placement.driver(account);
    const start = driver.start;
    const calls = { starts: 0, prompts: 0, closes: 0 };
    let emit!: (event: DriverEvent) => void;
    driver.start = async (spec, callback) => {
      const live = await start(spec, callback);
      calls.starts++;
      emit = callback;
      // 只确认接收。send 返回后同步发帧，避免 void play(...) 的异步拒绝逃出断言。
      return {
        ...live,
        async prompt() { calls.prompts++; },
        async close() { calls.closes++; await live.close(); },
      };
    };
    const sent = await s.send({ messageId: 'm', content: [{ type: 'text', text: 'm' }] });
    expect(sent).toMatchObject({ state: 'started', turnId: expect.any(String) });
    const turnId = sent.turnId!;
    if (!deferStart) emit({ kind: 'turn.start', data: {
      turnId, messageIds: ['m'], startedBy: 'message', startedAt: Date.now(),
    } });
    expect(f.registry.gate.holders(account)).toHaveLength(1);
    const released = () => {
      expect(f.registry.gate.holders(account)).toEqual([]);
      expect(s.owns(account)).toBe(false);
      expect(calls).toEqual({ starts: 1, prompts: 1, closes: 0 });
      expect(s.state().queue).toEqual([]);
      expect(s.store.pending('s')).toEqual([]);
    };
    return { s, db, events, emit, turnId, calls, released, restore, dispose };
  } catch (error) { await dispose(); throw error; }
}

it.each([
  { name: '崩溃时待答保存失败', exit: crash, reject: rejectStale },
  { name: '正常退出收尾失败', exit: normal, reject: rejectEnd },
  { name: '崩溃时待答已保存但收尾失败', exit: crash, reject: rejectEnd },
  { name: '正常退出无故障', exit: normal, reject: undefined },
  { name: '崩溃退出无故障', exit: crash, reject: undefined },
])('$name，立即释放旧代，按原原因只收尾一次', async ({ exit, reject }) => {
  const x = await open();
  const { s, db, events, emit, turnId, released } = x;
  try {
    const requests = exit.reason === 'crashed' ? [question] : [];
    for (const data of requests) emit({ kind: 'request', data });
    const stale = requests.map(r => ({ ...r, stale: true }));
    const staleEvents = stale.map(data => ({ kind: 'request', data }));
    const row = db.prepare("SELECT data FROM turns WHERE s='s' AND id=?");
    const readTurn = () => JSON.parse(String(row.get(turnId)!.data));
    const saved = () => s.store.get('s')?.requests ?? [];
    expect(saved()).toEqual(requests);
    const turn = s.state().turn;
    expect(turn?.turnId).toBe(turnId);
    const stored = { ...turn, consumedSteerIds: [] };
    expect(readTurn()).toEqual(stored);
    const cursor = { epoch: s.stream.epoch, seq: s.stream.seq };
    const offset = events.length;
    const effects = () => events.slice(offset)
      .filter(e => ['request', 'request.closed', 'turn.end', 'closed'].includes(e.kind))
      .map(({ kind, data }) => ({ kind, data }));

    const trackStale = exit.reason === 'crashed' && reject === rejectEnd;
    if (trackStale) db.exec(`
      -- end 事务被拒时计数也回滚，只留下独立提交的重复保存。
      CREATE TABLE stale_writes(n INTEGER NOT NULL);
      INSERT INTO stale_writes VALUES(0);
      CREATE TRIGGER count_stale AFTER UPDATE OF data ON sessions
      WHEN OLD.id='s' AND json_extract(OLD.data,'$.requests[0].stale')=1
        AND json_extract(NEW.data,'$.requests[0].stale')=1
      BEGIN UPDATE stale_writes SET n=n+1; END;
    `);
    if (reject) db.exec(reject);
    expect.soft(() => emit({ kind: 'exit', data: structuredClone(exit) })).not.toThrow();
    released();
    const seq = s.stream.seq;
    emit({ kind: 'background', data: { tasks: [{ taskId: 'late', state: 'running' }] } });
    emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    expect(s.stream.seq).toBe(seq);

    if (reject) {
      const pending = () => {
        released();
        expect(s.state()).toMatchObject({ turn, lastTurn: null });
        expect(readTurn()).toEqual(stored);
        expect(s.store.hasInflight('s', turnId)).toBe(true);
        expect(saved()).toEqual(reject === rejectStale ? requests : stale);
        expect(s.state().requests).toEqual(saved());
        expect(effects()).toEqual(reject === rejectStale ? [] : staleEvents);
        if (trackStale) expect(db.prepare('SELECT n FROM stale_writes').get()!.n).toBe(0);
      };
      pending();
      for (let i = 0; i < 2; i++) {
        await expect(s.close()).rejects.toMatchObject({ code: 'INTERNAL' });
        pending();
      }
      if (trackStale) db.exec('DROP TRIGGER count_stale');
      x.restore();
      await s.close();
    }

    const end = exit.reason === 'crashed' ? { outcome: 'error', error: exit.error } : { outcome: 'interrupted' };
    expect(s.state()).toMatchObject({ status: 'exited', turn: null, lastTurn: { turnId, ...end }, requests: stale });
    expect(readTurn()).toEqual({ ...s.state().lastTurn, consumedSteerIds: [] });
    expect(s.store.hasInflight('s', turnId)).toBe(false);
    expect(saved()).toEqual(stale);
    const finished = [
      ...staleEvents, { kind: 'turn.end', data: end }, { kind: 'closed', data: { ...exit, resumable: true } },
    ];
    expect(effects()).toEqual(finished);
    await s.close();
    released();
    expect(effects()).toEqual(finished);
    const replay: EngineEvent[] = [];
    for await (const e of s.events(cursor)) {
      replay.push(e);
      if (e.seq === s.stream.seq) break;
    }
    expect(replay).toEqual(events.slice(offset));
  } finally { await x.dispose(); }
});

it('显式启动先补存退出，拒写时不启动，恢复后不重投', async () => {
  const x = await open();
  try {
    x.db.exec(rejectEnd);
    x.emit({ kind: 'exit', data: crash });
    await expect(x.s.warm()).rejects.toMatchObject({ code: 'INTERNAL' });
    x.released();
    x.restore();
    await x.s.warm();
    expect(x.calls).toEqual({ starts: 2, prompts: 1, closes: 0 });
    expect(x.s.state().lastTurn).toMatchObject({ turnId: x.turnId, outcome: 'error', error: crash.error });
    expect(x.events.filter(e => e.kind === 'closed' || (e.kind === 'status' && e.data.status === 'starting')))
      .toMatchObject([{ kind: 'status' }, { kind: 'closed', data: crash }, { kind: 'status' }]);
  } finally { await x.dispose(); }
});

it('已受理但退出补开轮失败仍走 failedStart，不伪造回合或 closed', async () => {
  const x = await open(true);
  try {
    x.db.exec(`CREATE TRIGGER reject_exit BEFORE INSERT ON turns WHEN NEW.s='s'
      BEGIN SELECT RAISE(ABORT,'reject start'); END;`);
    x.emit({ kind: 'exit', data: crash });
    x.released();
    x.restore();
    await x.s.close();
    x.released();
    expect(x.s.state()).toMatchObject({ status: 'exited', error: { code: 'INTERNAL' }, turn: null, lastTurn: null });
    expect(x.s.store.hasTurn('s', x.turnId)).toBe(false);
    expect(x.events.filter(e => ['turn.start', 'turn.end', 'closed'].includes(e.kind))).toEqual([]);
  } finally { await x.dispose(); }
});
