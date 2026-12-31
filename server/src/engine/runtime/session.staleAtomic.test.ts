import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { EngineEvent, EngineMessage } from '@cosyee/shared';
import type { DriverEvent } from '../contract.js';
import { observeCards } from './sessionCardsFixture.js';
import { fixture } from './fake-adapter.js';

const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const rejectClear = `
  CREATE TRIGGER reject_clear BEFORE UPDATE OF data ON sessions
  WHEN OLD.id='s' AND json_array_length(OLD.data,'$.requests') > 0
    AND json_array_length(NEW.data,'$.requests') = 0
  BEGIN SELECT RAISE(ABORT, '拒绝清空待答快照'); END;
`;
const rejectFrame = `
  CREATE TRIGGER reject_clear BEFORE INSERT ON frames
  WHEN NEW.s='s' AND (SELECT json_array_length(data,'$.requests') FROM sessions WHERE id='s') = 0
  BEGIN SELECT RAISE(ABORT, 'SQL private-account C:/private/data.sqlite'); END;
`;
// 外键延迟到最外层 COMMIT 才检查，确保 user 已写完后仍可能回滚。
const rejectCommit = `
  CREATE TABLE parents(id INTEGER PRIMARY KEY);
  CREATE TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
  CREATE TRIGGER reject_clear AFTER INSERT ON frames
  WHEN NEW.s='s' BEGIN INSERT INTO children VALUES(1); END;
`;

async function coldQuestion(queued: string[] = []) {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const old = fixture(true, { database });
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'question', questions: [] }]);
    await s.send(msg('first'));
    for (const id of queued) await s.send(msg(id));
  } finally { await old.dispose(); }
  return database;
}

async function observe(mode: string) {
  const database = await coldQuestion();
  Error.stackTraceLimit = 24;
  const unhandled: string[] = [];
  const errors: string[] = [];
  const rejected: string[] = [];
  // 只在子进程收集真正的未处理拒绝。原驱动的 prompt 仍然 void play，不能代它等待或补发回执。
  process.on('unhandledRejection', reason => {
    unhandled.push(reason instanceof Error ? reason.stack ?? reason.message : String(reason));
  });
  const registryEvents: EngineEvent[] = [];
  const observed: EngineEvent[] = [];
  const f = fixture(true, { database, onEvent: (_, event) => registryEvents.push(event) });
  const session = await f.registry.session('s');
  const main = observeCards(session, observed, error => errors.push(String(error)));
  const db = new DatabaseSync(database);
  try {
    await nextTurn();
    const cursor = { epoch: session.stream.epoch, seq: session.stream.seq };
    const closed = (events: EngineEvent[]) => events.flatMap(e => e.kind === 'request.closed' ? [e.data] : []);
    const ids = (sql: string) => db.prepare(sql).all().map(row => String(row.id));
    const read = async () => {
      const replay: EngineEvent[] = [];
      const end = session.stream.seq;
      if (end > cursor.seq) {
        for await (const event of session.events(cursor)) {
          replay.push(event);
          if (event.seq >= end) break;
        }
      }
      const snapshots = session.events();
      const first = await snapshots.next();
      await snapshots.return(undefined);
      if (first.done || first.value.kind !== 'snapshot') throw new Error('缺少初始快照');
      const row = db.prepare("SELECT data FROM sessions WHERE id='s'").get()!;
      return structuredClone({
        state: session.state().requests, record: session.record.requests, stream: first.value.data.state.requests,
        mirror: main.state.requests, cards: main.cards.list(), disk: JSON.parse(String(row.data)).requests,
        turn: session.state().turn?.turnId ?? null, busy: session.busy,
        inflight: ids("SELECT t AS id FROM inflight WHERE s='s'"),
        turns: ids("SELECT id FROM turns WHERE s='s' ORDER BY rowid"),
        pending: ids("SELECT id FROM inputs WHERE s='s' AND item IS NOT NULL ORDER BY rowid"),
        seen: session.store.seen('s', 'new-1'),
        sent: f.requests.map(r => r.messages.map(m => m.messageId)),
        closed: { main: closed(observed), replay: closed(replay), registry: closed(registryEvents) },
        starts: replay.filter(e => e.kind === 'turn.start').map(e => e.data.turnId),
      });
    };
    const send = async (id: string) => {
      try { return await main.send(msg(id)); }
      catch (e) { rejected.push(String(e)); return { state: 'rejected' as const }; }
    };
    const before = await read();
    if (mode !== 'ok') db.exec(mode === 'abort' ? rejectClear : mode === 'frame' ? rejectFrame : rejectCommit);
    const result = await send('new-1');
    await nextTurn();
    const after = await read();
    const reported = { onError: [...errors], rejected: [...rejected], notices: observed.flatMap(e =>
      e.kind === 'notice' && e.data.level !== 'info' ? [e.data.message] : []) };
    const statuses = (events: EngineEvent[]) => events.flatMap(e =>
      e.kind === 'status' && e.data.error ? [e.data.error] : []);
    const failures = { registry: statuses(registryEvents), main: statuses(observed), state: session.state().error };
    if (mode !== 'ok') db.exec('DROP TRIGGER reject_clear');
    const second = await send('new-2');
    const repeated = await send('new-1');
    await nextTurn();
    const final = await read();
    return { before, result, after, reported, failures, second, repeated, final, unhandled };
  } finally {
    db.close();
    await main.dispose();
    await f.dispose();
    await nextTurn();
  }
}

if (process.argv[2] === '--stale-probe') {
  process.stdout.write(JSON.stringify(await observe(process.argv[3])));
} else {
  const { it, expect, vi } = await import('vitest');
  it.each(['ok', 'abort', 'frame', 'commit'])('旧提问被新消息取代时，写入 %s 与开轮、撤卡和重放一致', mode => {
    const output = execFileSync(process.execPath, [
      '--import', 'tsx', fileURLToPath(import.meta.url), '--stale-probe', mode,
    ], { encoding: 'utf8', windowsHide: true });
    const report: Awaited<ReturnType<typeof observe>> = JSON.parse(output);
    const { before, result, after, reported, failures, second, repeated, final, unhandled } = report;
    expect(before.cards).toMatchObject([{ stale: true, kind: 'question', questions: [] }]);
    expect(before.turns).toHaveLength(1);
    expect(before.inflight).toEqual(before.turns);
    expect(before.disk).toEqual(before.record);
    expect(before.state).toMatchObject([{ requestId: before.cards[0].id, stale: true }]);
    expect(before.mirror).toEqual(before.state);
    expect(before.stream).toEqual(before.state);
    expect(after.sent).toEqual([['new-1']]);
    expect.soft(after.seen, '驱动已收到 new-1，必须保留去重凭据').toBe(true);
    const cancelled = [{ requestId: before.cards[0].id, reason: 'cancelled' }];
    const closure = { main: cancelled, registry: cancelled, replay: cancelled };
    if (mode === 'ok') {
      expect(result.state).toBe('started');
      expect(reported).toEqual({ onError: [], rejected: [], notices: [] });
      expect(result).toMatchObject({ turnId: after.starts[0] });
      expect(after).toMatchObject({
        record: [], state: [], mirror: [], cards: [], stream: [], disk: [], inflight: [], pending: [],
        closed: closure, turns: [...before.turns, ...after.starts], starts: [expect.any(String)],
      });
    } else {
      expect.soft(after.busy).toBe(false);
      expect.soft(after.pending).toEqual([]);
      expect.soft(after.disk).toEqual(before.disk);
      expect.soft(after.turns).toEqual(before.turns);
      expect.soft(after.inflight).toEqual(before.inflight);
      expect.soft(after.turn).toBeNull();
      expect.soft(after.starts).toEqual([]);
      expect.soft(after.closed).toEqual({ main: [], registry: [], replay: [] });
      for (const key of ['record', 'state', 'mirror', 'cards', 'stream'] as const) {
        expect.soft(after[key], key).toEqual(before[key]);
      }
      expect.soft(Object.values(reported).flat().length, '发送方或观察者能看到持久化失败').toBeGreaterThan(0);
      expect.soft(failures.state).toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('已接收') });
      expect.soft(failures.registry).toEqual([failures.state]);
      expect.soft(failures.main).toEqual(failures.registry);
      expect.soft(reported.notices).toEqual([failures.state?.message]);
      expect.soft(JSON.stringify({ failures, reported })).not.toMatch(/SQL|private|new-1|拒绝清空|FOREIGN KEY/i);
    }
    expect.soft(second.state).toBe('started');
    expect.soft(unhandled).toEqual([]);
    expect.soft(repeated).toEqual({ state: 'duplicate' });
    expect.soft(final.sent).toEqual([['new-1'], ['new-2']]);
    expect.soft(final.closed).toEqual(closure);
    expect.soft(final.pending).toEqual([]);
    expect.soft(final.busy).toBe(false);
    expect.soft(final.disk).toEqual([]);
    expect.soft(final.inflight).toEqual([]);
    expect.soft(final.turn).toBeNull();
    expect.soft(final.starts).toEqual(final.turns.slice(before.turns.length));
  });

  it('排队交付在 COMMIT 后才改流和 record，重入通知排在完整批次之后', async () => {
    const database = await coldQuestion(['q1']);
    const db = new DatabaseSync(database);
    const events: string[] = [];
    let reenter: () => void = () => {};
    const f = fixture(true, { database, onEvent(_, e) {
      events.push(e.kind);
      if (e.kind === 'request.closed') reenter();
    } });
    try {
      const s = await f.registry.session('s');
      const record = s.record;
      const before = s.state().requests;
      const during: unknown[] = [];
      const user = s.store.user.bind(s.store);
      vi.spyOn(s.store, 'user').mockImplementation((...params) => {
        during.push(structuredClone([s.record.requests, s.current.requests, s.current.turn, s.current.queue.length]));
        user(...params);
      });
      const atClose: unknown[] = [];
      const publish = s.stream.publish.bind(s.stream);
      s.stream.publish = (...params) => {
        if (params[0] === 'request.closed') {
          // 第二个连接在真正提交前只可能读到旧值。
          atClose.push(s.record.requests, db.prepare(`SELECT
            json_array_length(data,'$.requests') AS requests,
            (SELECT COUNT(*) FROM inputs WHERE item IS NOT NULL) AS pending,
            (SELECT COUNT(*) FROM frames WHERE json_extract(data,'$.uuid')='q1') AS frames
            FROM sessions WHERE id='s'`).get());
        }
        return publish(...params);
      };
      const reentered: unknown[] = [];
      reenter = () => {
        reentered.push(s.current.turn?.messageIds, s.current.queue, s.store.pending('s'));
        s.egress(s.current.egress);
      };
      const disk = structuredClone(record.requests);
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.warm();
      expect(during).toEqual([[disk, before, null, 1]]);
      expect(atClose).toEqual([[], { requests: 0, pending: 0, frames: 1 }]);
      expect(s.record).toBe(record);
      expect(reentered).toEqual([['q1'], [], []]);
      expect(events.slice(events.indexOf('request.closed'))).toEqual([
        'request.closed', 'turn.start', 'queue', 'message', 'egress',
      ]);
    } finally { db.close(); await f.dispose(); f.release('hold'); }
  });

  it.each(['回执', '已接受退出'])('保存失败隔离%s和迟到帧，驱动只接收一次，下一轮可继续', async path => {
    const database = await coldQuestion();
    const db = new DatabaseSync(database);
    const events: EngineEvent[] = [];
    // 退出帧由外层直接注入，不启动无关的 demo MCP 连接。
    const f = fixture(true, { database, mcp: [], onEvent: (_, e) => events.push(e) });
    try {
      const s = await f.registry.session('s');
      const { driver } = await f.registry.placement.driver(s.record.account);
      const start = driver.start;
      let oldEmit: ((e: DriverEvent) => void) | undefined;
      const received: string[] = [];
      const interrupted = vi.fn();
      driver.start = async (spec, emit) => {
        const live = await start(spec, emit);
        if (oldEmit) return live;
        oldEmit = emit;
        return { ...live, async prompt(turn) {
          received.push(...turn.messages.map(m => m.messageId));
          // 先形成 lastTurn。孤儿回合的 usage 不能回退归到旧轮。
          emit({ kind: 'turn.start', data: { startedBy: 'engine', turnId: 'auto', startedAt: 1, messageIds: [] } });
          emit({ kind: 'turn.end', data: { outcome: 'ok' } });
          db.exec(rejectClear);
          if (path === '回执') {
            await live.prompt(turn);
            throw new Error('回执后才到的传输失败');
          }
        }, async interrupt() { interrupted(); await live.interrupt(); } };
      };
      if (path === '回执') f.script([{ kind: 'text', text: '孤儿输出' }, { kind: 'question', questions: [] }]);
      const result = await s.send(msg('new-1'));
      if (path === '已接受退出') {
        oldEmit!({ kind: 'background', data: { tasks: [{ taskId: 'old', state: 'running' }] } });
        oldEmit!({ kind: 'exit', data: { reason: 'crashed' } });
      }
      await nextTurn();
      expect(result.state).toBe('started');
      expect(s.owns(s.record.account)).toBe(path === '回执');
      expect(s.current.background).toEqual([]);
      expect(s.busy).toBe(false);
      expect(s.current.error).toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('已接收') });
      expect(events.filter(e => e.kind === 'notice')).toHaveLength(1);
      expect(events.filter(e => e.kind === 'status' && e.data.error)).not.toHaveLength(0);
      expect(events.filter(e => ['request.closed', 'message', 'request', 'usage'].includes(e.kind))).toEqual([]);
      expect(interrupted).toHaveBeenCalledTimes(path === '回执' ? 1 : 0);
      expect(s.store.pending('s')).toEqual([]);
      expect(s.store.seen('s', 'new-1')).toBe(true);
      expect(s.store.hasTurn('s', result.turnId!)).toBe(false);
      expect(s.record.requests).toEqual(s.store.get('s')?.requests);
      expect(s.current.requests).toMatchObject([{ kind: 'question', stale: true }]);
      const late = () => {
        const seq = s.stream.seq;
        oldEmit!({ kind: 'usage', data: { requestId: 'late', turnId: result.turnId, at: 1, scope: 'main',
          input: 3, output: 2, cacheRead: null, cacheWrite: null } });
        oldEmit!({ kind: 'message', data: { type: 'assistant', message: { content: '迟到' } } });
        oldEmit!({ kind: 'request', data: { kind: 'question', questions: [], requestId: 'late', at: 2 } });
        oldEmit!({ kind: 'request.closed', data: { requestId: s.current.requests[0]?.requestId ?? 'late', reason: 'cancelled' } });
        oldEmit!({ kind: 'turn.end', data: { outcome: 'ok' } });
        expect(s.stream.seq).toBe(seq);
      };
      late();
      expect(s.current.lastTurn?.turnId).toBe('auto');
      expect(db.prepare("SELECT t FROM usages WHERE id='late'").all()).toEqual([]);
      db.exec('DROP TRIGGER reject_clear');
      f.script([{ kind: 'gate', id: 'second' }]);
      const second = await s.send(msg('new-2'));
      late();
      expect(s.current.turn?.turnId).toBe(second.turnId);
      expect(s.current.requests).toEqual([]);
      expect(s.store.hasInflight('s', second.turnId!)).toBe(true);
      expect(await s.send(msg('new-1'))).toEqual({ state: 'duplicate' });
      expect(received).toEqual(['new-1']);
      expect(f.requests.at(-1)?.messages.map(m => m.messageId)).toEqual(['new-2']);
    } finally { db.close(); await f.dispose(); f.release('second'); }
  });

  it('持续不能写确认时阻断自动和显式续投，修复后先确认旧输入再交付队尾', async () => {
    const database = await coldQuestion(['q1', 'q2']);
    const db = new DatabaseSync(database);
    const f = fixture(true, { database });
    try {
      const s = await f.registry.session('s');
      db.exec(`CREATE TRIGGER no_ack BEFORE UPDATE OF item ON inputs WHEN OLD.id='q1'
        BEGIN SELECT RAISE(ABORT, 'private SQL'); END;`);
      await s.warm();
      expect(s.current.error).toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('自动投递已暂停') });
      expect(s.current.queue.map(q => q.messageId)).toEqual(['q2']);
      expect(s.store.pending('s').map(q => q.messageId)).toEqual(['q1', 'q2']);
      expect(await s.unqueue('q1')).toBe(false);
      await expect(s.sendNow('q1')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(await s.send(msg('q1'))).toEqual({ state: 'duplicate' });
      await expect(s.send(msg('auto'), () => true)).resolves.toBeUndefined();
      await s.registry.mailbox.wakeHead('s');
      await expect(s.send(msg('new-2'))).rejects.toMatchObject({
        code: 'INTERNAL', message: expect.stringContaining('修复存储'),
      });
      expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['q1']);
      expect(s.store.seen('s', 'new-2')).toBe(false);
      db.exec('DROP TRIGGER no_ack');
      await s.warm();
      expect(s.store.pending('s')).toEqual([]);
      expect(s.current.queue).toEqual([]);
      expect(await s.send(msg('new-2'))).toMatchObject({ state: 'started' });
      expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['q1', 'q2', 'new-2']);
    } finally { db.close(); await f.dispose(); }
  });

  it.each(['成功', '写帧失败', '确认失败'])('同句柄续接批次%s，只处理已接收的系统提示和 q1、q2', async mode => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const f = fixture(true, { database });
    const db = new DatabaseSync(database);
    try {
      const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
      f.script([{ kind: 'question', questions: [] }]);
      const { turnId } = await s.send(msg('first'));
      for (const id of ['q1', 'q2']) await s.send(msg(id));
      await s.close();
      expect(s.current.requests).toEqual([]);
      expect(s.record.requests).toMatchObject([{ kind: 'question' }]);
      const { driver } = await f.registry.placement.driver(s.record.account);
      const start = driver.start;
      let deliver!: () => Promise<void>;
      driver.start = async (spec, emit) => {
        const live = await start(spec, emit);
        return { ...live, async prompt(turn) { deliver = () => live.prompt(turn); } };
      };
      if (mode === '写帧失败') db.exec(rejectFrame);
      if (mode === '确认失败') db.exec(`CREATE TRIGGER reject_clear BEFORE UPDATE OF item ON inputs
        WHEN OLD.id='q1' BEGIN SELECT RAISE(ABORT,'拒绝确认'); END;`);
      await s.resumeInterrupted(turnId!, '续接', () => true);
      expect(await s.send(msg('tail'))).toEqual({ state: 'queued' });
      f.script([{ kind: 'gate', id: 'batch' }]);
      await deliver();
      await nextTurn();
      const system = f.requests[1].messages[0].messageId;
      expect(f.requests[1].messages.map(m => m.messageId)).toEqual([system, 'q1', 'q2']);
      expect(s.current.queue.map(q => q.messageId)).toEqual(['tail']);
      if (mode === '成功') {
        expect(s.store.get('s')?.requests).toEqual([]);
        expect((await s.history({ turns: 'all' })).entries).toMatchObject([
          { uuid: 'first' }, { uuid: system }, { uuid: 'q1' }, { uuid: 'q2' },
        ]);
      } else {
        expect(s.busy).toBe(false);
        expect(s.store.hasInflight('s', turnId!)).toBe(true);
        expect(s.store.get('s')?.requests).toMatchObject([{ kind: 'question' }]);
        expect((await s.history({ turns: 'all' })).entries).toMatchObject([{ uuid: 'first' }]);
        const waiting = mode === '确认失败' ? ['q1', 'tail'] : ['tail'];
        expect(s.store.pending('s').map(q => q.messageId)).toEqual(waiting);
        expect(s.store.seen('s', system)).toBe(true);
        db.exec('DROP TRIGGER reject_clear');
        await s.resumeInterrupted(turnId!, '禁止重复续接', () => true);
        expect(s.busy).toBe(false);
        await s.close();
      }
      for (const id of [system, 'q1', 'q2']) expect(s.store.seen('s', id)).toBe(true);
      expect(s.store.pending('s').map(q => q.messageId)).toEqual(['tail']);
      expect(f.requests).toHaveLength(2);
    } finally { db.close(); await f.dispose(); f.release('batch'); }
  });

  it.each(['真实待答', '后台任务'])('故障不丢真实待答，%s 未收尾前不能重开，不中断已结束的回合', async last => {
    const database = await coldQuestion();
    const db = new DatabaseSync(database);
    const f = fixture(true, { database });
    try {
      const s = await f.registry.session('s');
      const { driver } = await f.registry.placement.driver(s.record.account);
      const start = driver.start;
      const interrupted = vi.fn();
      let receive!: (e: DriverEvent) => void;
      driver.start = async (spec, emit) => {
        const live = await start(spec, emit);
        receive = emit;
        emit({ kind: 'background', data: { tasks: [{ taskId: 'old', state: 'running' }] } });
        emit({ kind: 'request', data: { kind: 'question', requestId: 'live', at: 1, questions: [] } });
        return { ...live, interrupt: interrupted };
      };
      db.exec(rejectCommit);
      await s.send(msg('new-1'));
      await nextTurn();
      expect(interrupted).not.toHaveBeenCalled();
      receive({ kind: 'request.closed', data: { requestId: 'live', reason: 'cancelled' } });
      receive({ kind: 'background', data: { tasks: [
        { taskId: 'old', state: 'running' }, { taskId: 'orphan', state: 'running' },
      ] } });
      expect(s.current.background.map(t => t.taskId)).toEqual(['old']);
      expect(s.current.requests).toMatchObject([{ kind: 'question' }, { requestId: 'live' }]);
      expect(s.store.get('s')?.requests).toEqual(s.current.requests);
      db.exec('DROP TRIGGER reject_clear');
      await expect(s.send(msg('new-2'))).rejects.toMatchObject({ code: 'CONFLICT' });
      const finish = () => receive({ kind: 'background', data: { tasks: [] } });
      const answer = () => expect(s.reply('live', { kind: 'answer', answers: {} })).resolves.toEqual({ ok: true });
      if (last === '真实待答') finish();
      else await answer();
      await expect(s.send(msg('new-2'))).rejects.toMatchObject({ code: 'CONFLICT' });
      if (last === '真实待答') await answer();
      else finish();
      expect(s.store.get('s')?.requests).toMatchObject([{ kind: 'question' }]);
      driver.start = start;
      expect(await s.send(msg('new-2'))).toMatchObject({ state: 'started' });
      expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', 'new-2']);
    } finally { db.close(); await f.dispose(); }
  });

  it('空批次系统提示写入失败仍记得实际接收，关库前可补确认', async () => {
    const database = await coldQuestion();
    const db = new DatabaseSync(database);
    const f = fixture(true, { database });
    try {
      const s = await f.registry.session('s');
      db.exec(`CREATE TRIGGER reject_system BEFORE UPDATE OF state ON delivery_receipts
        WHEN NEW.id='retry' AND NEW.state='confirmed'
        BEGIN SELECT RAISE(ABORT, '拒绝登记'); END;`);
      await expect(s.send(msg('retry'), () => true)).resolves.toMatchObject({ state: 'started' });
      expect(s.store.seen('s', 'retry')).toBe(false);
      await expect(s.send(msg('retry'))).resolves.toEqual({ state: 'duplicate' });
      expect(s.current.error).toMatchObject({ message: expect.stringContaining('自动投递已暂停') });
      db.exec('DROP TRIGGER reject_system');
      await s.close();
      expect(s.store.seen('s', 'retry')).toBe(true);
      expect(db.prepare("SELECT id FROM inputs WHERE s='s' AND id='retry'").get()).toBeUndefined();
      expect(s.store.pending('s')).toEqual([]);
      expect(f.requests).toHaveLength(1);
    } finally { db.close(); await f.dispose(); }
  });

  it('队尾入队通知重入开轮，失败后自动 pump 不抢送队尾', async () => {
    const database = await coldQuestion();
    let deliver: (() => Promise<void>) | undefined;
    const f = fixture(true, { database, onEvent(_, event) {
      if (event.kind === 'queue' && deliver) {
        const run = deliver;
        deliver = undefined;
        void run();
      }
    } });
    const db = new DatabaseSync(database);
    try {
      const s = await f.registry.session('s');
      const { driver } = await f.registry.placement.driver(s.record.account);
      const start = driver.start;
      driver.start = async (spec, emit) => {
        const live = await start(spec, emit);
        return { ...live, async prompt(turn) { deliver = () => live.prompt(turn); } };
      };
      db.exec(rejectClear);
      await s.send(msg('new-1'));
      expect(await s.send(msg('tail'))).toEqual({ state: 'queued' });
      await nextTurn();
      expect(f.requests).toHaveLength(1);
      expect(deliver).toBeUndefined();
      expect(s.busy).toBe(false);
      expect(s.store.pending('s').map(q => q.messageId)).toEqual(['tail']);
      expect(s.current.queue).toEqual(s.store.pending('s'));
    } finally { db.close(); await f.dispose(); }
  });
}
