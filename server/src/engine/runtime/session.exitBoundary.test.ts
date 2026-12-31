import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { EngineEvent } from '@cosyee/shared';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const question = { kind: 'question' as const, requestId: 'q', at: 1, questions: [] };
const normal = { reason: 'closed' } as const;
const crash = { reason: 'crashed', error: { code: 'ENGINE_UNAVAILABLE', message: '进程退出', retryable: true } } as const;

async function open(ephemeral = false) {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  let observe: ((event: EngineEvent) => void) | undefined;
  // 退出帧由外层直接注入，不启动无关的 demo MCP 连接。
  const f = fixture(true, { database, mcp: [], onEvent(_, event) { observe?.(event); } });
  let db!: InstanceType<typeof DatabaseSync>;
  const calls = { closes: 0, releases: 0, rejectClose: false };
  const restore = () => db.exec('DROP TRIGGER IF EXISTS reject_exit');
  const dispose = async () => {
    observe = undefined;
    calls.rejectClose = false;
    if (db) { restore(); db.close(); }
    await f.dispose();
  };
  try {
    const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd, ephemeral });
    db = new DatabaseSync(database);
    const version = () => db.prepare('PRAGMA data_version').get()!.data_version;
    const account = s.record.account;
    const gate = f.registry.gate;
    const enter = gate.enter.bind(gate);
    gate.enter = async (ref, holder) => {
      const leave = await enter(ref, holder);
      if (holder.sessionId !== s.sessionId) return leave;
      return () => { calls.releases++; return leave(); };
    };
    const { driver } = await f.registry.placement.driver(account);
    const start = driver.start;
    let emit!: (event: DriverEvent) => void;
    driver.start = async (spec, callback) => {
      const live = await start(spec, callback);
      emit = callback;
      return {
        ...live,
        async prompt() {}, // 由用例在 send 确认后发回执，不启动模拟播放。
        async close() {
          calls.closes++;
          if (calls.rejectClose) throw new Error('close rejected');
          await live.close();
        },
      };
    };
    await s.warm();
    const begin = async () => {
      const sent = await s.send({ messageId: 'm', content: [{ type: 'text', text: 'm' }] });
      expect(sent).toMatchObject({ state: 'started', turnId: expect.any(String) });
      const turnId = sent.turnId!;
      emit({ kind: 'turn.start', data: { turnId, messageIds: ['m'], startedBy: 'message', startedAt: Date.now() } });
      return turnId;
    };
    const ownership = () => ({ owns: s.owns(account), holders: gate.holders(account).length, releases: calls.releases });
    expect(ownership()).toEqual({ owns: true, holders: 1, releases: 0 });
    const notify = vi.spyOn(f.registry, 'notify');
    const watch = (reenter = false) => {
      notify.mockClear();
      const changes = () => notify.mock.calls.filter(([event]) => event.kind === 'session').length;
      const events: EngineEvent[] = [];
      const snapshots: { owned: boolean; changes: number; version: ReturnType<typeof version> }[] = [];
      const old = emit;
      const late = () => {
        old({ kind: 'request', data: { ...question, requestId: 'late' } });
        old({ kind: 'turn.end', data: { outcome: 'ok' } });
        old({ kind: 'exit', data: crash });
      };
      // 监听器异常会被运行时隔离，断言留到派发返回后执行。
      observe = event => {
        events.push(event);
        snapshots.push({ owned: s.owns(account), changes: changes(), version: version() });
        if (reenter && events.length === 1) late();
      };
      const seq = s.stream.seq;
      const silent = () => {
        expect(s.stream.seq).toBe(seq);
        expect(events).toEqual([]);
        expect(changes()).toBe(0);
      };
      const finished = (expected: { kind: string; data: unknown }[]) => {
        const end = s.stream.seq;
        late();
        expect(s.stream.seq).toBe(end);
        expect(events.map(({ kind, data }) => ({ kind, data }))).toEqual(expected);
        expect(events.map(e => e.seq)).toEqual(expected.map((_, i) => seq + i + 1));
        expect(snapshots.map(v => [v.owned, v.changes])).toEqual(expected.map(() => [false, 0]));
        expect(changes()).toBe(ephemeral ? 0 : 1);
        expect(ownership()).toEqual({ owns: false, holders: 0, releases: 1 });
      };
      return { snapshots, silent, finished, late };
    };
    return { s, db, emit, begin, watch, calls, ownership, version, restore, dispose };
  } catch (error) { await dispose(); throw error; }
}

it('无回合的真实待答：正常退出拒写不撤卡、不通知，补存后只关闭一次', async () => {
  const x = await open();
  const { s, emit } = x;
  try {
    emit({ kind: 'request', data: question });
    expect(s.state()).toMatchObject({ turn: null, requests: [question] });
    expect(s.state().requests[0].stale).toBeFalsy();
    x.db.exec(`CREATE TRIGGER reject_exit BEFORE UPDATE OF data ON sessions
      WHEN OLD.id='s' AND json_array_length(NEW.data,'$.requests')=0
      BEGIN SELECT RAISE(ABORT,'reject close'); END;`);
    const w = x.watch(true);
    emit({ kind: 'exit', data: normal });
    const pending = () => {
      w.late();
      w.silent();
      expect(x.ownership()).toEqual({ owns: false, holders: 0, releases: 1 });
      expect(s.state().requests).toEqual([question]);
      expect(s.store.get('s')?.requests).toEqual([question]);
    };
    pending();
    await expect(s.close()).rejects.toMatchObject({ code: 'INTERNAL' });
    pending();
    x.restore();
    const before = x.version();
    await s.close();
    expect(s.store.get('s')?.requests).toEqual([]);
    expect(s.state()).toMatchObject({ status: 'exited', requests: [], turn: null, lastTurn: null });
    expect(w.snapshots[0].version).not.toBe(before);
    await s.close();
    expect(x.calls.closes).toBe(0);
    w.finished([
      { kind: 'request.closed', data: { requestId: 'q', reason: 'closed' } },
      { kind: 'closed', data: { ...normal, resumable: true } },
    ]);
  } finally { await x.dispose(); }
});

it('宿主关闭中断后收尾拒写：重试仍保留磁盘旧卡和 inflight，只撤本实例的卡', async () => {
  const x = await open();
  const { s } = x;
  try {
    const turnId = await x.begin();
    x.emit({ kind: 'request', data: question });
    x.db.exec(`CREATE TRIGGER reject_exit BEFORE UPDATE OF data ON turns WHEN OLD.s='s'
      BEGIN SELECT RAISE(ABORT,'reject end'); END;`);
    const w = x.watch();
    await expect(s.close()).rejects.toMatchObject({ code: 'INTERNAL' });
    w.silent();
    expect(s.state()).toMatchObject({ turn: { turnId }, requests: [question] });
    expect(s.store.hasInflight('s', turnId)).toBe(true);
    x.restore();
    // 用 warm 补存会重新启动；这里仅通过同句柄再次关闭收尾。
    await s.close();
    expect(x.calls.closes).toBe(1);
    expect(s.state()).toMatchObject({ turn: null, lastTurn: { turnId, outcome: 'interrupted' }, requests: [] });
    expect(s.store.get('s')?.requests).toEqual([question]);
    expect(s.store.hasInflight('s', turnId)).toBe(true);
    w.finished([
      { kind: 'request.closed', data: { requestId: 'q', reason: 'interrupted' } },
      { kind: 'turn.end', data: { outcome: 'interrupted' } },
      { kind: 'closed', data: { ...normal, resumable: true } },
    ]);
  } finally { await x.dispose(); }
});

it.each([normal, crash])('临时会话 $reason 退出不写库，重入旧帧不打乱通知', async exit => {
  const x = await open(true);
  const { s, emit } = x;
  try {
    const before = x.version();
    const turnId = await x.begin();
    emit({ kind: 'request', data: question });
    emit({ kind: 'background', data: { tasks: [{ taskId: 'bg', state: 'running' }] } });
    const w = x.watch(true);
    emit({ kind: 'exit', data: exit });
    const failed = exit.reason === 'crashed';
    const stale = { ...question, stale: true };
    const end = failed ? { outcome: 'error', error: crash.error } : { outcome: 'interrupted' };
    w.finished([
      failed ? { kind: 'request', data: stale } : { kind: 'request.closed', data: { requestId: 'q', reason: 'interrupted' } },
      { kind: 'turn.end', data: end },
      { kind: 'background', data: { tasks: [] } },
      { kind: 'closed', data: { ...exit, resumable: false } },
    ]);
    expect(s.state()).toMatchObject({ status: 'exited', turn: null, lastTurn: { turnId, ...end },
      requests: failed ? [stale] : [], background: [] });
    expect(s.store.get('s')).toBeUndefined();
    expect(s.store.hasTurn('s', turnId)).toBe(false);
    expect(s.store.hasInflight('s', turnId)).toBe(false);
    expect(x.version()).toBe(before);
  } finally { await x.dispose(); }
});

it('live.close 拒绝不释放；真实崩溃先释放再通知，重复退出不能释放新一代', async () => {
  const x = await open();
  const { s, emit } = x;
  try {
    const turnId = await x.begin();
    emit({ kind: 'request', data: question });
    const w = x.watch(true);
    x.calls.rejectClose = true;
    await expect(s.close()).rejects.toThrow();
    expect(x.calls.closes).toBe(1);
    w.silent();
    expect(x.ownership()).toEqual({ owns: true, holders: 1, releases: 0 });
    expect(s.state()).toMatchObject({ turn: { turnId }, requests: [question] });
    expect(s.store.hasInflight('s', turnId)).toBe(true);
    emit({ kind: 'exit', data: crash });
    const stale = { ...question, stale: true };
    w.finished([
      { kind: 'request', data: stale },
      { kind: 'turn.end', data: { outcome: 'error', error: crash.error } },
      { kind: 'closed', data: { ...crash, resumable: true } },
    ]);
    expect(s.store.get('s')?.requests).toEqual([stale]);
    expect(s.store.hasInflight('s', turnId)).toBe(false);
    x.calls.rejectClose = false;
    await s.warm();
    const seq = s.stream.seq;
    w.late();
    expect(s.stream.seq).toBe(seq);
    expect(x.ownership()).toEqual({ owns: true, holders: 1, releases: 1 });
  } finally { await x.dispose(); }
});
