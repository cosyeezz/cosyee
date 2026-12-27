import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { SessionsChanged, SessionSummary } from '@cosyee/shared';
import { SessionChanges } from './changes.js';
import { cwd, directoryFixture, epoch, question, stop } from './directoryFixture.js';
import { Store } from '../engine/runtime/store.js';
import { SessionMailbox } from './mailbox.js';
import { createCoordinator } from './coordinator/index.js';
import { setTestRunning } from './sessionFixture.js';

const row = (id: string, dir = cwd): SessionSummary => ({ id, cwd: dir, title: id, lastActiveAt: 123, phase: 'idle', dot: null, pinned: null });

it('首个变化起固定 150ms，去重后才读最终状态，跨发布器也共用发序者', () => {
  vi.useFakeTimers();
  try {
    const frames: SessionsChanged[] = [];
    let title = '旧';
    const read = vi.fn((id: string) => ({ ...row(id), title }));
    const changes = new SessionChanges(read, f => frames.push(f));
    changes.session('a', cwd);
    vi.advanceTimersByTime(149);
    changes.session('a', cwd);
    title = '新';
    expect(read).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(frames).toMatchObject([{ t: 'sessions.changed', items: [{ id: 'a', title }], dirs: [], scopes: [] }]);
    expect(frames[0]).not.toHaveProperty('cwd');
    new SessionChanges(read, f => frames.push(f)).scope('pins', 'pins');
    vi.advanceTimersByTime(150);
    expect(frames[1]).toMatchObject({ epoch: frames[0]!.epoch, seq: frames[0]!.seq + 1, scopes: ['pins'] });
  } finally { vi.useRealTimers(); }
});

it('20 条逐条发，21 条不拼摘要，按目录合并', () => {
  const read = vi.fn(row);
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges(read, f => frames.push(f));
  for (const size of [20, 21]) {
    for (let i = 0; i < size; i++) changes.session(String(i), i % 2 ? '/a' : '/b');
    changes.flush();
  }
  expect(frames[0]!.items).toHaveLength(20);
  expect(frames[1]).toMatchObject({ items: [], dirs: ['/b', '/a'] });
  expect(read).toHaveBeenCalledTimes(20);
});

it('移动给出两端，结构和缺失覆盖同目录摘要，不波及其他目录', () => {
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges((id, dir) => id === 'missing' ? null : row(id, dir), f => frames.push(f));
  changes.session('m', '/from'); changes.session('m', '/to');
  changes.structure('/new', '/new'); changes.scope('deleted', 'stage');
  changes.session('a', '/cold'); changes.session('missing', '/cold'); changes.session('b', '/warm');
  changes.flush();
  expect(frames).toMatchObject([{ dirs: ['/from', '/to', '/new', '/cold'], scopes: ['deleted', 'stage'], items: [row('b', '/warm')] }]);
});

it('无法定位目录且无摘要时要求整体校正', () => {
  const publish = vi.fn();
  const changes = new SessionChanges(() => null, publish);
  changes.session('unknown');
  changes.flush();
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['pins', 'stage', 'deleted', 'workspaces'] }));
});

it('发布完整行与下一次目录查询逐字段一致，损坏和隔离不吞行', async () => {
  const { open, write, dots } = directoryFixture();
  const store = new Store(':memory:');
  const box = new SessionMailbox({ store, startClosed: true, delivery: { prepare: vi.fn(), deliver: vi.fn() } });
  const runners = new Map<string, { status: string }>();
  const coord = createCoordinator({ runners, mailbox: () => box, recovery: {}, retry: {},
    facts: (id: string) => ({ prompt: dots.hasAttention(id), stop: id === 'stop' ? 'stopped' : undefined }),
    flow: (id: string) => ({ compact: id === 'compact', handoff: id === 'handoff' }) } as never);
  const { sessions } = open({ directoryState: () => coord.directoryState(), cachedPhase: id => coord.cachedState(id),
    actionableStop: id => id === 'stop' });
  const expected = { idle: 'idle', run: 'running', queue: 'running', held: 'compacting', prompt: 'waiting-user',
    stop: 'idle', compact: 'compacting', handoff: 'handing-off', isolated: 'running', bad: 'idle' };
  const ids = Object.keys(expected);
  vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges((id, dir) => sessions.cachedSummary(id, dir), f => frames.push(f));
  try {
    ids.forEach((id, i) => write(id, i, [question(id)]));
    box.isolate('isolated'); box.isolate('bad');
    store['db'].exec(`INSERT INTO inputs VALUES ('bad','1','{')`);
    await sessions.list(cwd);
    for (const id of ['queue', 'held']) {
      store.enqueue(id, { messageId: 'm', at: 1, content: [], mode: 'queue',
        ...(id === 'held' ? { state: 'held' as const, heldReason: 'compact' as const } : {}) });
      box.queue(id, (pending, holds) => coord.recordQueue(id, pending, holds));
    }
    runners.set('run', { status: 'running' });
    setTestRunning(dots, 'run', true);
    dots.setAttention('prompt', true);
    dots.setStop('stop', stop('stopped'));
    const check = async () => {
      warn.mockClear();
      for (const id of ids) changes.session(id, cwd);
      changes.flush();
      const pushed = frames.at(-1)!.items;
      expect(warn).not.toHaveBeenCalled();
      const rows = await sessions.list(cwd);
      expect(warn).toHaveBeenCalledOnce();
      expect(rows).toHaveLength(ids.length);
      expect(pushed).toStrictEqual(ids.map(id => rows.find(r => r.id === id)));
      return Object.fromEntries(pushed.map(row => [row.id, row.phase]));
    };
    expect(await check()).toEqual(expected);
    vi.spyOn(store, 'directoryInputs').mockImplementation(() => { throw Error('unavailable'); });
    await sessions.list(cwd);
    expect(await check()).toEqual({ ...expected, isolated: 'idle', queue: 'idle', held: 'idle' });
  } finally { changes.dispose(); store.close(); }
});

async function watched(count = 2) {
  const { open, write, dots } = directoryFixture();
  const { sessions } = open({ cachedPhase: id => dots.isRunning(id) ? 'running' : 'idle' });
  const file = write('a', 0, [question('a')]);
  for (let i = 1; i < count; i++) write(String(i), 0, [question(String(i))]);
  expect(await sessions.list(cwd)).toHaveLength(count);
  const read = () => sessions.cachedSummary('a', cwd);
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges(read, f => frames.push(f));
  const stale = async () => {
    await vi.waitFor(() => expect(typeof read()).toBe('function'), { interval: 2 });
    changes.session('a', cwd);
  };
  const append = async (n: number) => {
    await fs.promises.appendFile(file, [question(String(n), epoch + n), { type: 'custom-title', customTitle: `新标题${n}` }]
      .map(e => JSON.stringify(e)).join('\n') + '\n');
    await stale();
  };
  return { file, sessions, dots, changes, frames, append, stale };
}

it('真实监听失效后只核验写过的 JSONL，发布最新标题、时间和状态', async () => {
  const { file, changes, frames, dots, append } = await watched();
  await append(1);
  setTestRunning(dots, 'a', true);
  const open = vi.spyOn(fs.promises, 'open'), stat = vi.spyOn(fs.promises, 'stat');
  const list = vi.spyOn(fs.promises, 'readdir');
  await changes.flush();
  expect(frames).toMatchObject([{ dirs: [], items: [{ title: '新标题1', lastActiveAt: epoch + 1, phase: 'running', running: true }] }]);
  expect(open.mock.calls.map(([path]) => path)).toEqual([file]);
  expect([...new Set(stat.mock.calls.map(([path]) => path))]).toEqual([file]);
  expect(list).not.toHaveBeenCalled();
});

it.each(['删除', '读取失败', '目录失效', '关闭'])('核验时%s', async mode => {
  const { file, changes, frames, append, stale } = await watched();
  if (mode === '删除') { await fs.promises.unlink(file); await stale(); }
  else await append(1);
  const open = vi.spyOn(fs.promises, 'open');
  if (mode === '读取失败') open.mockRejectedValueOnce(Error('denied'));
  if (mode === '目录失效') changes.structure(cwd);
  const batch = changes.flush();
  if (mode === '关闭') changes.dispose();
  await batch;
  if (mode === '目录失效') expect(open).not.toHaveBeenCalled();
  if (mode === '读取失败') expect(open).toHaveBeenCalledOnce();
  expect(frames).toMatchObject(mode === '关闭' ? [] : [{ items: [], dirs: [cwd] }]);
});

it('同目录另一条缺缓存时不启动单文件核验', async () => {
  const verify = vi.fn(async () => row('a'));
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges(id => id === 'a' ? verify : null, f => frames.push(f));
  changes.session('a', cwd);
  changes.session('cold', cwd);
  await changes.flush();
  expect(verify).not.toHaveBeenCalled();
  expect(frames).toMatchObject([{ items: [], dirs: [cwd] }]);
});

it('读期间再次标脏进入下一批，按实际发布顺序发序', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const frames: SessionsChanged[] = [];
  let value = 0;
  const changes = new SessionChanges(id => {
    const title = String(++value);
    return async () => { if (title === '1') await wait; return { ...row(id), title }; };
  }, f => frames.push(f));
  changes.session('a', cwd);
  const first = changes.flush();
  changes.session('a', cwd);
  const second = changes.flush();
  expect(value).toBe(1);
  expect(frames).toHaveLength(0);
  release();
  await Promise.all([first, second]);
  expect(frames.map(f => f.items[0]?.title)).toEqual(['1', '2']);
  expect(frames[1]!.seq).toBe(frames[0]!.seq + 1);
});

it('慢文件超时只校正相关目录，跨批未完成核验不超过四个', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const frames: SessionsChanged[] = [];
  let running = 0, peak = 0;
  const changes = new SessionChanges((id, dir) => async () => {
    peak = Math.max(peak, ++running);
    if (id !== 'fast') await wait;
    running--;
    return row(id, dir);
  }, f => frames.push(f));
  for (const id of ['1', '2', '3', 'fast', '4', '5']) changes.session(id, id === 'fast' ? '1' : id);
  await changes.flush();
  changes.session('6', '6');
  await changes.flush();
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(peak).toBe(4);
  expect(frames).toMatchObject([{ items: [{ id: 'fast' }], dirs: ['1', '2', '3', '4', '5'] }, { items: [], dirs: ['6'] }]);
});

it('1000 行目录刚写过：交替测单行发布和目录查询，含 JSON 序列化', async () => {
  const { sessions, changes, frames, append } = await watched(1000);
  const samples = [[], []] as [number[], number[]];
  const bytes = [[], []] as [number[], number[]];
  for (let n = 1; n <= 100; n++) {
    await append(n);
    const mode = n % 2 as 0 | 1;
    if (mode) changes.structure(cwd);
    const start = performance.now();
    await changes.flush();
    const frame = frames.pop()!;
    const list = mode ? await sessions.list(cwd) : undefined;
    const size = Buffer.byteLength(JSON.stringify(frame)) + (list ? Buffer.byteLength(JSON.stringify(list)) : 0);
    samples[mode].push(performance.now() - start);
    bytes[mode].push(size);
    expect(frame.dirs).toEqual(mode ? [cwd] : []);
    expect((list ?? frame.items).find(r => r.id === 'a')?.title).toBe(`新标题${n}`);
  }
  const percentiles = (a: number[]) => { a.sort((x, y) => x - y); return [a[24], a[47]]; };
  console.log('刚写过 单行/目录 p50,p95', JSON.stringify({ ms: samples.map(percentiles), bytes: bytes.map(percentiles) }));
}, 60000);

it('热目录 20 条一批发布计时（包含序列化）', async () => {
  const { open, write } = directoryFixture();
  const { sessions } = open({ cachedPhase: () => 'idle' });
  vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
  for (let i = 0; i < 20; i++) write(String(i), 0, [question(String(i))]);
  await sessions.list(cwd);
  let count = 0;
  const changes = new SessionChanges((id, dir) => sessions.cachedSummary(id, dir), f => {
    count += f.items.length;
    JSON.stringify(f);
  }, () => () => {});
  const start = performance.now();
  for (let n = 0; n < 500; n++) {
    for (let i = 0; i < 20; i++) changes.session(String(i), cwd);
    changes.flush();
  }
  console.log('20 items ms/batch', (performance.now() - start) / 500);
  expect(count).toBe(10000);
});

it('热目录发布不读文件、标题库、账号或协作库；标题写入后无需等转录镜像', async () => {
  const { open, write } = directoryFixture();
  const accountOf = vi.fn(() => 'default'), hasTalk = vi.fn(() => true);
  const { sessions } = open({ cachedPhase: () => 'waiting-env', accountOf, hasTalk });
  write('hot', 0, [question('hot')]);
  expect(sessions.cachedSummary('hot', cwd)).toBeNull();
  // Windows 的读操作也可能报告 change；本例固定监听版本，单独验证发布路径。
  vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
  expect(await sessions.list(cwd)).toMatchObject([{ id: 'hot' }]);
  expect(sessions.cachedCwd('hot')).toBe(cwd);
  sessions.transcripts.titles.save('hot', cwd, '手动标题', 'manual');
  const reads = [accountOf.mockClear(), hasTalk.mockClear(), vi.spyOn(sessions.transcripts.titles, 'lookup'),
    vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs.promises, 'stat'),
    vi.spyOn(fs.promises, 'open'), vi.spyOn(fs.promises, 'readdir'), vi.spyOn(fs.promises, 'readFile')];
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges((id, dir) => sessions.cachedSummary(id, dir), f => frames.push(f));
  changes.session('hot', cwd);
  changes.flush();
  const counts = reads.map(r => r.mock.calls.length);
  expect(counts.every(n => !n)).toBe(true);
  expect(frames).toMatchObject([{ dirs: [], items: [{ id: 'hot', title: '手动标题', phase: 'waiting-env', talk: true, account: 'default' }] }]);
});
