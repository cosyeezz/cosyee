import { Accounts } from '../accounts/index.js';
import { AccountDatabase } from '../accounts/database.js';
import type { StatementSync } from 'node:sqlite';
import { CollabDb } from '../collab/db.js';
import { SessionChanges } from './changes.js';
import { Store } from '../engine/runtime/store.js';
import { SessionMailbox } from './mailbox.js';
import { createCoordinator } from './coordinator/index.js';
import { runningPins, setTestRunning } from './sessionFixture.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { cwd, directoryFixture, epoch, mixedDirectory, question } from './directoryFixture.js';

it('真实 SQLite：1/20/100/1000 行目录和置顶的标题、互动、信箱 SELECT 不随行数增长', async () => {
  const { open, write, dots } = directoryFixture();
  const store = new Store(':memory:');
  const db = new CollabDb(':memory:');
  const box = new SessionMailbox({ store, startClosed: true, delivery: { prepare: vi.fn(), deliver: vi.fn() } });
  const coord = createCoordinator({ runners: new Map(), mailbox: () => box, recovery: {}, retry: {},
    facts: () => ({}), flow: () => ({}) } as never);
  const ids: string[] = [];
  const accountDb = new AccountDatabase({ file: ':memory:' });
  let multi = false;
  const boundAccount = (id: string) => multi && Number(id.slice(1)) % 2 ? 'second' : 'default';
  const accounts = new Accounts({ store: { accountDb } as never, boundAccount, running: vi.fn(), stop: vi.fn(), onChanged: vi.fn() });
  let limit = 1000;
  const deps = { directoryState: () => coord.directoryState(), phase: (id: string) => coord.state(id),
    hasTalk: (id: string) => db.hasLocalTurnForSession(id), accountOf: boundAccount, accountMissingOf: (id: string) => accounts.sessionAccountState(id).missing,
    pins: { list: () => ids.slice(0, limit).map(id => ({ id, cwd, kind: 'manual' as const })), isRunning: () => false } };
  const { sessions } = open({ ...deps, accountBinding: id => ({ engine: 'claude', accountId: boundAccount(id) }),
    talkSessions: list => db.localTurnSessions(list) });
  const changes = new SessionChanges((id, dir) => sessions.cachedSummary(id, dir), f => {
    if (f.dirs.length) throw Error('热目录不应降级');
    JSON.stringify(f);
  }, () => () => {});
  const hot = (count: number) => {
    for (const id of ids.slice(0, count)) changes.session(id, cwd);
    return changes.flush();
  };
  vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
  const counts: number[][] = [];
  try {
    for (const n of [1, 20, 100, 1000]) {
      while (ids.length < n) {
        const id = `s${ids.length}`;
        write(id, ids.length, [question(id)]);
        ids.push(id);
        sessions.transcripts.titles.save(id, cwd, `标题${id}`, 'manual');
        db.insertLocalTurn({ msg_id: id, session_id: id, origin: 'local', created_at: 1 });
      }
      await sessions.list(cwd);
      const sql: string[] = [];
      const { StatementSync } = process.getBuiltinModule('node:sqlite');
      const spies = (['get', 'all', 'iterate'] as const).map(method => {
        const original = StatementSync.prototype[method];
        return vi.spyOn(StatementSync.prototype, method).mockImplementation(function(this: StatementSync, ...args: unknown[]) {
          if (/SELECT/i.test(this.sourceSQL)) sql.push(this.sourceSQL);
          return Reflect.apply(original, this, args);
        });
      });
      for (multi of [false, true]) {
        const result: number[] = [];
        for (const query of [() => sessions.list(cwd), () => sessions.pins()]) {
          sql.length = 0;
          const rows = await query();
          expect(rows).toHaveLength(n);
          expect(rows.every(r => r.account === boundAccount(r.id) && r.talk && r.title === `标题${r.id}`)).toBe(true);
          for (const table of ['titles', 'local_turn', 'inputs']) expect(sql.filter(q => q.includes(table)), table).toHaveLength(table === 'inputs' ? 2 : 1);
          result.push(sql.length);
        }
        for (const size of [1, Math.min(n, 20)]) {
          sql.length = 0;
          await hot(size);
          result.push(sql.length - 4 * size);
        }
        counts.push(result);
        const extra = multi && n > 1 ? 2 : 1;
        expect(result).toEqual([5 + extra, 5 + extra, 1, extra]);
      }
      multi = false;
      spies.forEach(s => s.mockRestore());
    }
    console.log('目录、置顶总 SELECT；单行、至多 20 行账号 SELECT', counts);
    const base = process.env.COSYEE_NOTIFY_BASE;
    if (!base) return;
    const baseline = await import(/* @vite-ignore */ base + '/server/src/session/sessionFixture.ts');
    const old = baseline.testSessions(dots, deps);
    try {
      const sample = async (runs: (() => unknown)[]) => {
        const values = runs.map(() => [] as number[]);
        for (let i = 0; i < 110; i++) for (let j = 0; j < runs.length; j++) {
          const k = (i + j) % runs.length;
          const start = performance.now();
          const rows = await runs[k]!();
          if (i >= 10) values[k]!.push(performance.now() - start);
          if (Array.isArray(rows)) expect(rows).toHaveLength(limit);
        }
        return values.map(xs => { xs.sort((a,b) => a-b); return [xs[49], xs[94]]; });
      };
      console.log('目录 old/new', await sample([() => old.list(cwd), () => sessions.list(cwd)]));
      console.log('单行/20行', await sample([() => hot(1), () => hot(20)]));
      for (limit of [20, 100]) console.log('置顶', limit, await sample([() => sessions.pins()]));
    } finally { old.transcripts.titles.close(); }
  } finally { changes.dispose(); store.close(); db.close(); accountDb.close(); }
}, 240000);

it.each(['shared', undefined])('跨引擎同编号账号的目录状态与单行一致（绑定账号：%s）', async accountId => {
  const { open, write } = directoryFixture();
  write('a', 0, [question('a')]);
  write('b', 1, [question('b')]);
  const engineOf = (id: string) => id === 'a' ? 'claude' as const : 'codex' as const;
  const { sessions } = open({
    engineOf,
    accountBinding: id => ({ engine: engineOf(id), accountId }),
    accountOf: id => accountId ?? `${engineOf(id)}-default`,
    accountMissingOf: id => engineOf(id) === 'codex',
  });
  const rows = await sessions.list(cwd);
  expect(rows).toHaveLength(2);
  for (const [id, engine] of [['a', 'claude'], ['b', 'codex']] as const) {
    const single = await sessions.get(id, cwd);
    expect(single).toMatchObject({ id, engine, account: accountId ?? `${engine}-default` });
    expect(single?.accountMissing).toBe(engine === 'codex' ? true : undefined);
    expect(rows.find(row => row.id === id)).toEqual(single);
  }
});

it('1/20/100 个执行中置顶占位只批查一次互动', async () => {
  const { open } = directoryFixture();
  const db = new CollabDb(':memory:');
  let count = 1;
  const { sessions } = open({ pins: { list: () => Array.from({ length: count }, (_, i) => ({ id: `p${i}`, cwd, kind: 'manual' as const })), isRunning: () => true },
    hasTalk: id => db.hasLocalTurnForSession(id), talkSessions: ids => db.localTurnSessions(ids) });
  vi.spyOn(sessions, 'locate').mockResolvedValue(null);
  const { StatementSync } = process.getBuiltinModule('node:sqlite');
  let selects = 0;
  const spies = (['get', 'all', 'iterate'] as const).map(method => {
    const original = StatementSync.prototype[method];
    return vi.spyOn(StatementSync.prototype, method).mockImplementation(function(this: StatementSync, ...args: unknown[]) {
      if (/SELECT/i.test(this.sourceSQL)) selects++;
      return Reflect.apply(original, this, args);
    });
  });
  try {
    for (count of [1, 20, 100]) {
      selects = 0;
      expect(await sessions.pins()).toHaveLength(count);
      expect.soft(selects).toBe(2); // 标题、互动各一次
    }
  } finally { spies.forEach(s => s.mockRestore()); db.close(); }
});

it('置顶标题按工作空间区分同一编号', () => {
  const { sessions } = directoryFixture().open();
  const titles = sessions.transcripts.titles;
  for (const dir of [cwd, cwd + '-other']) titles.save('same', dir, dir, 'manual');
  for (const dir of [cwd, cwd + '-other']) expect(titles.pinTitles([{ id: 'same', cwd: dir }]).get('same')).toBe(dir);
});

it('目录及置顶每批只读一次信箱，坏消息只降级本行，整库失败不吞行且流程判断仍抛错', async () => {
  const { open, write } = directoryFixture();
  const store = new Store(':memory:');
  const box = new SessionMailbox({ store, startClosed: true, delivery: { prepare: vi.fn(), deliver: vi.fn() } });
  const coord = createCoordinator({ runners: new Map(), mailbox: () => box, recovery: {}, retry: {},
    facts: () => ({}), flow: () => ({}) } as never);
  const ids = ['bad', 'broken', 'ok', 'isolated', 'opening'];
  const directoryState = vi.fn(() => coord.directoryState());
  const { get, sessions } = open({ directoryState, phase: id => coord.state(id),
    // blank 正在执行但还没写出转录，置顶区用占位行。
    pins: { list: () => [...ids, 'blank'].map(id => ({ id, cwd, kind: 'manual' })), isRunning: id => id === 'blank' } });
  try {
    ids.forEach((id, i) => write(id, i, [question(id)]));
    box.isolate('isolated');
    store['db'].exec(`INSERT INTO openings VALUES('opening','cwd','claude','local','a',1,1)`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sql = vi.spyOn(store as any, 'sql');
    const titles = vi.spyOn(sessions.transcripts.titles, 'workspaceTitles');
    const lookup = vi.spyOn(sessions.transcripts.titles, 'lookup');
    const phases = async (route: string) => {
      directoryState.mockClear(); sql.mockClear(); warn.mockClear();
      const rows = await get(route) as { id: string; phase: string }[];
      expect(directoryState).toHaveBeenCalledOnce();
      return Object.fromEntries(rows.map(r => [r.id, r.phase]));
    };
    const empty = { bad: 'idle', broken: 'idle', ok: 'idle', isolated: 'running', opening: 'idle' };
    expect(await phases('sessions')).toEqual(empty);
    const selects = sql.mock.calls.length;
    expect(Object.fromEntries(ids.map(id => [id, coord.state(id)]))).toEqual(empty);
    expect(selects).toBe(3);
    expect(titles).toHaveBeenCalledOnce();
    expect(lookup).not.toHaveBeenCalled();
    store['db'].exec(`INSERT INTO inputs VALUES ('bad','1','{'),('broken','2','{'),('blank','3','{')`);
    for (let i = 0; i < 1000; i++) store.enqueue(i ? `other${i}` : 'ok', {
      messageId: 'm', at: 1, content: [], mode: 'queue', state: 'held', heldReason: 'compact',
    });
    for (const route of ['sessions', 'pins']) {
      expect(await phases(route)).toEqual({ ...empty, ok: 'compacting', ...(route === 'pins' && { blank: 'idle' }) });
      expect(sql).toHaveBeenCalledTimes(selects);
      expect(warn).toHaveBeenCalledOnce();
    }
    expect(() => coord.state('bad')).toThrow();
    sql.mockImplementation(() => { throw Error('read failed'); });
    for (const route of ['sessions', 'pins']) {
      expect(await phases(route)).toEqual({ ...empty, isolated: 'idle', ...(route === 'pins' && { blank: 'idle' }) });
      expect(warn).toHaveBeenCalledOnce();
    }
    expect(() => coord.state('ok')).toThrow('read failed');
    sql.mockRestore();
  } finally { store.close(); }
});

it('摘要保留扫描出的互动，配置覆盖推断模型，详情保留切换，未改版不重发跨机消息 id', async () => {
  const { open, write } = directoryFixture();
  const config = { model: 'configured', effort: 'medium' } as const;
  const switching = { to: 'other', since: 10 };
  const peerMsgIdsOf = vi.fn(() => ['q']);
  write('a', 0, [question('q'), { type: 'assistant', uuid: 'a', parentUuid: 'q', message: {
    role: 'assistant', model: 'synthetic', content: [{ type: 'tool_use', name: 'mcp__cosyee__AgentAppend', id: 'send', input: { session_id: 'other', message: 'hi' } }],
  } }]);
  const { sessions } = open({ configOf: () => config, accountSwitchingOf: () => switching, peerMsgIdsOf });
  expect((await open().sessions.get('a', cwd))?.lastModel).toBe('synthetic');
  const [row] = await sessions.list(cwd);
  expect(row).toMatchObject({ config, talk: true });
  expect(row).not.toHaveProperty('lastModel');
  expect((await sessions.detail('a', cwd)).accountSwitching).toEqual(switching);
  const first = await sessions.historyVersioned('a', cwd);
  expect(first.peerMsgIds).toEqual(['q']);
  peerMsgIdsOf.mockClear();
  const next = await sessions.historyVersioned('a', cwd, first.version);
  expect(peerMsgIdsOf).not.toHaveBeenCalled();
  expect(next.unchanged).toBe(true);
  expect(next).not.toHaveProperty('peerMsgIds');
});

it('a→b→a 只读两层，重复委派按 toolUseId 取本层，保留来源独有的用量', async () => {
  const { open, write } = directoryFixture();
  write('a', 0, [question('a')]);
  const forkSrcOf = vi.fn((id: string) => id === 'a' ? 'b' : 'a');
  const record = (toolUseId: string, input: number) => ({ toolUseId, agentId: String(input),
    points: [{ id: String(input), turn: 1, input, create: 0, read: 0, rate: 0 }] });
  const delegateUsages = vi.fn(async (id: string) => id === 'a' ? [record('same', 3)] : [record('same', 5), record('other', 7)]);
  const { sessions } = open({ forkSrcOf, delegateUsages });
  expect((await sessions.usage('a', cwd)).subs.total).toMatchObject({ requests: 2, input: 10 });
  expect(forkSrcOf.mock.calls).toEqual([['a'], ['b']]);
  expect(delegateUsages.mock.calls).toEqual([['a'], ['b']]);
});

it('快照带等待详情，空事件不回放，省图时剥离原本保留的工具图片', () => {
  const { sessions } = directoryFixture().open();
  const waiting = { delegates: 1, awaited: 2, queued: 3 };
  const snap = (events: unknown[], omit: boolean) => [...sessions.snapshot('a', {
    status: 'running', waiting, stop: null, handoff: null, replay: () => ({ events, status: 'running' }),
    compression: () => undefined, queue: () => [], prompts: () => [], jobs: () => [],
  }, omit)];
  expect(snap([], true).map(m => m.t)).toEqual(['status', 'waiting', 'stop', 'handoff', 'queue', 'prompts', 'delegates']);
  expect(snap([], true)[1]).toEqual({ t: 'waiting', sessionId: 'a', waiting });
  const events = [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'mcp',
    content: [{ type: 'image', source: { data: 'secret-pixels' } }, { type: 'text', text: '保留' }] }] } }];
  const replay = (omit: boolean) => JSON.stringify(snap(events, omit).find(m => m.t === 'replay'));
  expect(replay(false)).toContain('secret-pixels');
  expect(replay(true)).not.toContain('secret-pixels');
  expect(replay(true)).toContain('保留');
});

it('外部追加后立即刷新标题和时间，同大小同修改时间覆盖也重扫', async () => {
  const { open, write } = directoryFixture();
  const { sessions } = open();
  const file = write('a', 0, [question('a')]);
  const list = () => sessions.list(cwd);
  expect((await list())[0]?.title).toBe('问题 a');
  await list();
  const extra = [question('b', epoch + 100), { type: 'custom-title', customTitle: '标题甲' }];
  fs.appendFileSync(file, extra.map(e => JSON.stringify(e)).join('\n') + '\n');
  expect((await list())[0]).toMatchObject({ title: '标题甲', lastActiveAt: epoch + 100 });
  write('a', 0, [question('a'), ...extra]);
  await list();
  await list();
  const before = fs.statSync(file);
  write('a', 0, [question('a'), extra[0], { type: 'custom-title', customTitle: '标题乙' }]);
  expect(fs.statSync(file)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
  expect((await list())[0]?.title).toBe('标题乙');
});

it('热查立即反映新建、重命名、跨根移动、软删除、恢复与物理删除', async () => {
  const { open, write, roots, store } = directoryFixture();
  const { sessions } = open();
  const ids = async () => (await sessions.list(cwd)).map(row => row.id);
  expect(await ids()).toEqual([]);
  const file = write('a', 0, [question('a')]);
  expect(await ids()).toEqual(['a']);
  const moved = path.join(roots[1]!, 'b.jsonl');
  fs.renameSync(file, moved);
  expect(await ids()).toEqual(['b']);
  store.state.deleted.b = { cwd, title: 'b', deletedAt: epoch };
  expect(await ids()).toEqual([]);
  delete store.state.deleted.b;
  expect(await ids()).toEqual(['b']);
  fs.unlinkSync(moved);
  expect(await ids()).toEqual([]);
});

it('目录监听创建失败时每次核验文件', async () => {
  const { open, write } = directoryFixture();
  const { sessions } = open();
  vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('ENOSPC'); });
  write('a', 0, [question('a')]);
  await sessions.list(cwd);
  write('a', 0, [question('longer')]);
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 longer');
});

function silentWatch() {
  const watchers = new Map<string, EventEmitter & { close: ReturnType<typeof vi.fn> }>();
  vi.spyOn(fs, 'watch').mockImplementation((dir: fs.PathLike, ...rest: unknown[]) => {
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    const listener = rest.at(-1);
    if (typeof listener === 'function') watcher.on('change', (...args) => listener(...args));
    watchers.set(String(dir), watcher);
    return watcher as unknown as fs.FSWatcher;
  });
  return watchers;
}

it('丢事件后按上次核验时间过期，不因连续热查延后', async () => {
  const { open, write } = directoryFixture();
  const { sessions } = open();
  silentWatch();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  write('a', 0, [question('a')]);
  await sessions.list(cwd);
  write('a', 0, [question('longer')]);
  clock.mockReturnValue(900);
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 a');
  clock.mockReturnValue(1001);
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 a');
  await vi.waitFor(() => expect(sessions.cachedTitle('a')).toBe('问题 longer'));
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 longer');
});

// 后台读完旧内容、尚未写回时暂停，确保覆盖发生在同一次读取中间。
async function pausedRecheck() {
  const { open, write, roots } = directoryFixture();
  const { sessions } = open();
  const watchers = silentWatch();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const file = write('a', 0, [question('a')]);
  await sessions.list(cwd);
  write('a', 0, [question('background')]);
  const stat = vi.spyOn(fs.promises, 'stat');
  const original = fs.promises.open;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let paused = false;
  vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...params) => {
    const handle = await original(...params);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      paused = true;
      await gate;
    };
    return handle;
  });
  clock.mockReturnValue(2000);
  await sessions.list(cwd);
  await vi.waitFor(() => expect(paused).toBe(true));
  return {
    sessions, write, watcher: watchers.get(roots[0]!)!,
    checks: () => stat.mock.calls.filter(([name]) => name === file).length,
    finish: async () => { resume(); await new Promise<void>(resolve => setImmediate(resolve)); },
  };
}

it('后台读到的旧内容不能覆盖监听通知后前台更新的扫描', async () => {
  const { sessions, write, watcher, finish } = await pausedRecheck();
  try {
    write('a', 0, [question('foreground')]);
    watcher.emit('change', 'change', 'a.jsonl');
    expect((await sessions.list(cwd))[0]?.title).toBe('问题 foreground');
  } finally { await finish(); }
  expect(sessions.cachedTitle('a')).toBe('问题 foreground');
});

it('同一目录并发查询共享一轮后台核验', async () => {
  const { sessions, checks, finish } = await pausedRecheck();
  try {
    await Promise.all(Array.from({ length: 8 }, () => sessions.list(cwd)));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(checks()).toBe(1);
  } finally { await finish(); }
  expect(sessions.cachedTitle('a')).toBe('问题 background');
});

it('flushScanCache 释放监听后禁止后台写回', async () => {
  const { sessions, finish } = await pausedRecheck();
  try { await sessions.transcripts.flushScanCache(); } finally { await finish(); }
  expect(sessions.cachedTitle('a')).toBe('问题 a');
});

it('后台核验文件失去权限时淘汰旧扫描，下一次查询可恢复', async () => {
  const { open, write } = directoryFixture();
  const { sessions } = open();
  silentWatch();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const file = write('a', 0, [question('a')]);
  await sessions.list(cwd);
  const stat = fs.promises.stat;
  const spy = vi.spyOn(fs.promises, 'stat').mockImplementation(async name => {
    if (name === file) throw new Error('EACCES');
    return stat(name);
  });
  clock.mockReturnValue(2000);
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 a');
  await vi.waitFor(() => expect(sessions.cachedTitle('a')).toBe(''));
  spy.mockRestore();
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 a');
});

it('监听事件缺文件名时核验整目录', async () => {
  const { open, write, roots } = directoryFixture();
  const { sessions } = open();
  const watchers = silentWatch();
  write('a', 0, [question('a')]);
  await sessions.list(cwd);
  write('a', 0, [question('longer')]);
  watchers.get(roots[0]!)!.emit('change', 'change', null);
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 longer');
});

it('监听中途报错释放并重新核验', async () => {
  const { open, write, roots } = directoryFixture();
  const { sessions } = open();
  const watchers = silentWatch();
  write('a', 0, [question('a')]);
  await sessions.list(cwd);
  const watcher = watchers.get(roots[0]!)!;
  watcher.emit('error', new Error('EIO'));
  expect(watcher.close).toHaveBeenCalledOnce();
  write('a', 0, [question('longer')]);
  expect((await sessions.list(cwd))[0]?.title).toBe('问题 longer');
});

it('几百个目录只保留有限监听，关闭时全部释放', async () => {
  const { open, roots } = directoryFixture();
  const { sessions } = open();
  const watchers = silentWatch();
  for (let i = 0; i < 210; i++) {
    fs.mkdirSync(`${roots[0]}${i}`);
    await sessions.list(`${cwd}${i}`);
  }
  expect(watchers.size).toBe(210);
  const live = () => [...watchers.values()].filter(w => !w.close.mock.calls.length).length;
  expect(live()).toBe(64);
  await sessions.transcripts.flushScanCache();
  expect(live()).toBe(0);
});

it('双根按活动时间交错排序，标题区分覆盖、空记录和未导入；单查和集合的可见性不同', async () => {
  const { get, sessions, write, dots, pins, open } = mixedDirectory();
  vi.spyOn(Date, 'now').mockReturnValue(epoch);
  const base = { cwd, phase: 'idle', dot: null, running: false, pinned: null };
  const claude = { ...base, phase: 'running', id: 'claude', engine: 'claude', lastActiveAt: epoch + 1100, title: '手工', lastModel: 'synthetic', dot: 'running', running: true, pinned: 'manual' };
  const agy = { ...base, id: 'agy', engine: 'agy', lastActiveAt: epoch + 2000, title: '问题 agy', accountMissing: true, dot: 'waiting', running: true, pinned: 'manual' };
  const rows = [
    { ...base, id: 'dsh', engine: 'dsh', lastActiveAt: epoch + 7000, title: '旧 dsh', origin: { kind: 'handoff', sessionId: 'claude' } },
    { ...base, id: 'codebuddy', engine: 'codebuddy', lastActiveAt: epoch + 6000, title: '旧 codebuddy', dot: 'running', running: true },
    { ...base, id: 'kirocli', engine: 'kirocli', lastActiveAt: epoch + 5000, title: '旧 kirocli', dot: 'retry' },
    { ...base, id: 'codex', engine: 'codex', lastActiveAt: epoch + 4000, title: '旧 codex', dot: 'error' },
    { ...base, id: 'pi', engine: 'pi', lastActiveAt: epoch + 3000, title: '旧 pi', account: 'paused', accountMissing: true, persistent: 2 },
    agy, claude,
  ];
  expect(await get('sessions')).toStrictEqual(rows);
  for (const row of rows) expect(await sessions.get(row.id, cwd)).toEqual(row);
  expect(await sessions.get('stage', cwd)).toEqual({ ...base, id: 'stage', engine: 'claude', lastActiveAt: epoch + 8000, title: '旧 stage', hidden: true, skillOpt: { target: 'skill:cosyee:browser', stage: 'struct' } });
  expect(await sessions.get('released', cwd)).toEqual({ ...base, id: 'released', engine: 'claude', lastActiveAt: epoch + 10000, title: '旧 released' });
  for (const id of ['removed', 'gone', 'new', 'missing']) expect(await sessions.get(id, cwd)).toBeNull();
  expect(await open({ pins: runningPins(cwd, 'removed') }).sessions.pins()).toEqual([]);
  expect(await get('deleted')).toStrictEqual([
    { id: 'gone', cwd, title: '文件已丢失', deletedAt: 3 },
    { id: 'removed', cwd, title: '删除时标题', deletedAt: 2 },
  ]);
  expect(pins.list().map(p => p.id)).toEqual(['agy', 'missing', 'claude', 'new', 'draft']);
  const placeholder = { ...base, pinned: 'auto', title: '', lastActiveAt: epoch, engine: 'claude' };
  const draft = { ...placeholder, phase: 'waiting-user', id: 'draft', draft: true, dot: 'attention' };
  expect(await get('pins')).toStrictEqual([agy, claude, { ...placeholder, phase: 'running', id: 'new', dot: 'running', running: true }, draft]);
  expect(await get('sessions/new/history')).toStrictEqual({ entries: [] });
  expect(await get('sessions/new/history?turns=20')).toStrictEqual({ entries: [] });
  await get('sessions/gone/history?turns=20', 404);
  setTestRunning(dots, 'new', false);
  pins.onStatus('new', cwd, false);
  expect(await get('pins')).toStrictEqual([agy, claude, draft]);
  write('new', 1, [question('落盘')]);
  expect(await get('pins')).toStrictEqual([agy, claude, { ...placeholder, id: 'new', title: '问题 落盘' }, draft]);
});

it('无时间和未来时间取文件时间，乱序取最大消息时间；损坏、无消息、打开失败不影响其他行', async () => {
  const { write, open } = directoryFixture();
  const { sessions } = open();
  write('future', 0, [question('future', epoch + 99999)], epoch + 3000);
  write('none', 1, [{ ...question('none'), timestamp: undefined }], epoch + 2000);
  write('max', 0, [question('one', epoch + 1000), question('two')]);
  write('empty', 1, [{ type: 'mode' }]);
  fs.writeFileSync(write('broken', 0, []), '{');
  write('blocked', 1, [question('blocked')]);
  const openFile = fs.promises.open;
  const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...params) => {
    if (path.basename(String(params[0])) === 'blocked.jsonl') throw new Error('拒绝读取');
    return openFile(...params);
  });
  expect((await sessions.list(cwd)).map(r => [r.id, r.lastActiveAt])).toEqual([
    ['future', epoch + 3000], ['none', epoch + 2000], ['max', epoch + 1000],
  ]);
  for (const id of ['empty', 'broken', 'blocked']) expect(await sessions.get(id, cwd)).toBeNull();
  spy.mockRestore();
  expect((await sessions.get('blocked', cwd))?.title).toBe('问题 blocked');
});

it('同一批转录的详情、历史、用量、活动和原生子代理响应', async () => {
  const { get } = mixedDirectory();
  vi.spyOn(Date, 'now').mockReturnValue(epoch + 60_000);
  const routes = ['detail?full=1', 'history?turns=1', 'usage', 'activity', 'subagent/tool', 'subagent-costs'];
  const results = Object.fromEntries(await Promise.all(routes.map(async route => [route, await get(`sessions/claude/${route}`)])));
  expect(results).toMatchInlineSnapshot(`
    {
      "activity": {
        "mcp": [],
        "sessionMsgs": [],
        "skillCalls": {},
        "skills": [],
        "subagents": [
          {
            "endedAt": 1735689600000,
            "startedAt": 1735689600000,
            "status": "done",
            "taskId": "a1",
            "title": "检查",
            "toolUseId": "tool",
            "turn": 0,
          },
        ],
        "toolCalls": {
          "Agent": {
            "main": 1,
            "sub": 0,
          },
        },
        "version": "5.560.1735689660000.0",
      },
      "detail?full=1": {
        "branch": null,
        "contextTokens": 11,
        "createdAt": 1735689601000,
        "firstPrompt": "问题 claude",
        "lastMessageAt": 1735689601100,
        "lastPrompt": null,
        "lastReply": "回复",
        "lastReplyFull": "回复",
        "model": "synthetic",
        "toolCalls": 1,
        "userMessages": 1,
      },
      "history?turns=1": {
        "entries": [
          {
            "message": {
              "content": "问题 claude",
              "role": "user",
            },
            "parentUuid": null,
            "timestamp": "2025-01-01T00:00:01.000Z",
            "type": "user",
            "uuid": "claude",
          },
          {
            "message": {
              "content": [
                {
                  "text": "回复",
                  "type": "text",
                },
                {
                  "id": "tool",
                  "input": {
                    "description": "检查",
                  },
                  "name": "Agent",
                  "type": "tool_use",
                },
              ],
              "id": "msg",
              "model": "synthetic",
              "role": "assistant",
              "usage": {
                "input_tokens": 11,
                "output_tokens": 5,
              },
            },
            "parentUuid": "claude",
            "timestamp": "2025-01-01T00:00:01.100Z",
            "type": "assistant",
            "uuid": "reply",
          },
        ],
        "hasMore": false,
        "meta": {
          "cache": [
            {
              "at": 1735689601100,
              "create": 0,
              "id": "msg",
              "input": 11,
              "model": "synthetic",
              "output": 5,
              "rate": 0,
              "read": 0,
              "tools": [
                "tool",
              ],
              "turn": 0,
            },
          ],
        },
        "range": {
          "endLine": 3,
          "endTurn": 1,
          "startLine": 1,
          "startTurn": 0,
          "totalEntries": 2,
          "totalTurns": 1,
        },
        "replies": {},
        "translations": {},
        "version": "6.560.1735689660000",
      },
      "subagent-costs": {
        "items": [
          {
            "agentId": "a1",
            "cost": {
              "input": 0,
              "output": 0,
              "read": 0,
              "write": 0,
            },
            "models": [],
            "points": [],
            "requests": 0,
            "source": "native",
            "toolUseId": "tool",
            "uncached": 0,
            "unpriced": 0,
          },
        ],
      },
      "subagent/tool": {
        "entries": [
          {
            "message": {
              "content": "问题 child",
              "role": "user",
            },
            "parentUuid": null,
            "timestamp": "2025-01-01T00:00:00.000Z",
            "type": "user",
            "uuid": "child",
          },
        ],
      },
      "usage": {
        "at": 1735689660000,
        "main": {
          "models": [
            {
              "create": 0,
              "input": 11,
              "model": "synthetic",
              "output": 5,
              "read": 0,
              "requests": 1,
            },
          ],
          "total": {
            "create": 0,
            "input": 11,
            "output": 5,
            "read": 0,
            "requests": 1,
          },
        },
        "subs": {
          "models": [],
          "total": {
            "create": 0,
            "input": 0,
            "output": 0,
            "read": 0,
            "requests": 0,
          },
        },
      },
    }
  `);
});
