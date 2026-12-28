import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { SessionsChanged, SessionSummary } from '@cosyee/shared';
import { SessionChanges } from './changes.js';
import { cwd, directoryFixture, epoch, question, stop } from './directoryFixture.js';
import { Store } from '../engine/runtime/store.js';
import { SessionMailbox } from './mailbox.js';
import { createCoordinator } from './coordinator/index.js';
import { runningPins, setTestRunning } from './sessionFixture.js';

const row = (id: string, dir = cwd): SessionSummary => ({ id, cwd: dir, title: id, lastActiveAt: 123, phase: 'idle', dot: null, pinned: null });

it('首个变化起固定 150ms，去重后才读最终状态，跨发布器也共用发序者', () => {
  vi.useFakeTimers();
  try {
    const frames: SessionsChanged[] = [];
    let title = '旧';
    const read = vi.fn((id: string) => ({ read: () => ({ ...row(id), title }) }));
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

it('缺目录沿用上次，结构覆盖不准备，准备异常降级，空批不发', () => {
  const prepare = vi.fn(() => { throw Error('fail'); });
  const publish = vi.fn();
  const changes = new SessionChanges(prepare, publish);
  changes.flush();
  changes.session('a', cwd); changes.session('a');
  changes.structure('other'); changes.session('b', 'other');
  changes.flush();
  expect(prepare.mock.calls).toEqual([['a', cwd]]);
  expect(publish.mock.calls).toEqual([[expect.objectContaining({ dirs: ['other', cwd], scopes: [], items: [] })]]);
});

it('全部核验后才读事实，同目录核验失败不再开新文件', async () => {
  let title = '旧';
  const frames: SessionsChanged[] = [];
  const verify = vi.fn(async () => { title = '新'; return false; });
  const changes = new SessionChanges(id => ({ read: () => ({ ...row(id), title }), verify: id === 'hot' ? undefined : verify }), f => frames.push(f));
  changes.session('hot', cwd);
  for (let i = 0; i < 5; i++) changes.session(String(i), 'other');
  await changes.flush();
  expect(verify).toHaveBeenCalledTimes(4);
  expect(frames[0]).toMatchObject({ dirs: ['other'], items: [{ title: '新' }] });
});

it('关闭立即中断正在核验的信号', async () => {
  let signal!: AbortSignal;
  const changes = new SessionChanges(() => ({ read: () => null, verify: async s => { signal = s; return false; } }), vi.fn());
  changes.session('a', cwd);
  const run = changes.flush(); changes.dispose();
  expect(signal.aborted).toBe(true);
  await run;
});

it('20 条逐条发，21 条不拼摘要，按目录合并', () => {
  const read = vi.fn((id: string, dir: string) => ({ read: () => row(id, dir) }));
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
  const changes = new SessionChanges((id, dir) => id === 'missing' ? null : { read: () => row(id, dir) }, f => frames.push(f));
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
  const { sessions } = open({ directoryState: () => coord.directoryState(), phase: id => coord.state(id),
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
    }
    runners.set('run', { status: 'running' });
    setTestRunning(dots, 'run', true);
    dots.setAttention('prompt', true);
    dots.setStop('stop', stop('stopped'));
    const check = async () => {
      warn.mockClear();
      changes.session('bad', cwd);
      changes.flush();
      expect(frames.pop()).toMatchObject({ dirs: [cwd], items: [] });
      for (const id of ids.filter(id => id !== 'bad')) changes.session(id, cwd);
      changes.flush();
      const pushed = frames.at(-1)!.items;
      expect(warn).not.toHaveBeenCalled();
      const rows = await sessions.list(cwd);
      expect(warn).toHaveBeenCalledOnce();
      expect(rows).toHaveLength(ids.length);
      expect(pushed).toStrictEqual(ids.filter(id => id !== 'bad').map(id => rows.find(r => r.id === id)));
      expect(pushed.find(r => r.id === 'stop')?.actionableStop).toBe(true);
      return Object.fromEntries(rows.map(row => [row.id, row.phase]));
    };
    expect(await check()).toEqual(expected);
    vi.spyOn(store, 'directoryInputs').mockImplementation(() => { throw Error('unavailable'); });
    await sessions.list(cwd);
    changes.session('held', cwd);
    changes.flush();
    expect(frames.pop()?.items[0]?.phase).toBe('compacting');
  } finally { changes.dispose(); store.close(); }
});

// 手动 flush 的磁盘用例不让机器负载消耗核验预算；文件监听、I/O 和 performance.now 仍用真实时间。
function controlBudget() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
}

async function watched(count = 2) {
  controlBudget();
  const { open, write, dots } = directoryFixture();
  const { sessions } = open({ phase: id => dots.isRunning(id) ? 'running' : 'idle' });
  const file = write('a', 0, [question('a')]);
  for (let i = 1; i < count; i++) write(String(i), 0, [question(String(i))]);
  expect(await sessions.list(cwd)).toHaveLength(count);
  const read = () => sessions.cachedSummary('a', cwd);
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges(read, f => frames.push(f), undefined, sessions.cachedCwd);
  const stale = async () => {
    await vi.waitFor(() => expect(read()?.verify).toBeTypeOf('function'), { interval: 2 });
    changes.session('a', cwd);
  };
  const append = async (n: number) => {
    await fs.promises.appendFile(file, [question(String(n), epoch + n), { type: 'custom-title', customTitle: `新标题${n}` }]
      .map(e => JSON.stringify(e)).join('\n') + '\n');
    await stale();
  };
  return { file, sessions, dots, changes, frames, append, stale };
}

it.each([true, false])('核验中再次标脏，移动时不发旧行，同目录现读：移动=%s', async moved => {
  const { changes, frames, dots, append } = await watched();
  await append(1);
  changes.scope('pins');
  const first = changes.flush();
  changes.session('a', moved ? 'other' : cwd);
  setTestRunning(dots, 'a', true);
  await first;
  expect(frames[0]).toMatchObject({ items: moved ? [] : [{ id: 'a', running: true }], scopes: ['pins'] });
  await changes.flush();
  expect(frames[1]).toMatchObject(moved ? { dirs: [cwd, 'other'], items: [] } : { items: [{ id: 'a', running: true }] });
});

it('同目录后读行失败时撤回已读行', () => {
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges(id => ({ read: () => id === 'a' ? row(id, cwd) : null }), f => frames.push(f));
  changes.session('a', cwd); changes.session('b', cwd); changes.flush();
  expect(frames).toMatchObject([{ items: [], dirs: [cwd] }]);
});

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

it.each(['重列', '扫描替换', '监听关闭', '核验又写入', '仅监听扰动'])('单文件核验期间%s', async mode => {
  controlBudget();
  const { open, write } = directoryFixture();
  const { sessions } = open();
  const file = write('a', 0, [question('a')]);
  const watchers: EventEmitter[] = [];
  vi.spyOn(fs, 'watch').mockImplementation(((_dir: string, _opts: unknown, listener: (...args: unknown[]) => void) => {
    const emitter = Object.assign(new EventEmitter(), { close() {} });
    watchers.push(emitter.on('change', listener));
    return emitter;
  }) as typeof fs.watch);
  await sessions.list(cwd);
  const dirty = () => watchers.forEach(w => w.emit('change', 'change', 'a.jsonl'));
  const read = () => sessions.cachedSummary('a', cwd);
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges(id => id === 'a' ? read() : {
    read: () => row('b', 'other'),
    verify: async () => {
      // 热行准备完成后，另一行的核验让出执行权，期间扫描可能被淘汰或重新列出。
      if (mode === '重列') await sessions.list(cwd);
      else sessions.transcripts['cache'].delete(file);
      return true;
    },
  }, f => frames.push(f));
  changes.session('a', cwd);
  if (mode === '重列' || mode === '扫描替换') {
    changes.session('b', 'other');
    await changes.flush();
    expect(frames).toMatchObject([{ dirs: [cwd], items: [{ id: 'b' }] }]);
    return;
  }
  dirty();
  const scan = vi.spyOn(sessions.transcripts as any, 'scanFile');
  const stat = fs.promises.stat;
  vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async path => {
    const result = await stat(path);
    if (mode === '监听关闭') watchers.forEach(w => w.emit('close'));
    if (mode === '核验又写入') await fs.promises.appendFile(file, '\n');
    if (mode === '核验又写入' || mode === '仅监听扰动') dirty();
    return result;
  });
  await changes.flush();
  if (mode === '监听关闭') {
    expect(read()).toBeNull();
    expect(scan).not.toHaveBeenCalled();
  }
  expect(frames).toMatchObject(mode === '仅监听扰动' ? [{ dirs: [], items: [{ id: 'a' }] }] : [{ dirs: [cwd], items: [] }]);
});

it.each(['又写入', '清空'])('核验完成到读取之间%s，不发布旧内容，下一批推出新内容', async mode => {
  controlBudget();
  const { open, write } = directoryFixture();
  const { sessions } = open();
  const watchers: EventEmitter[] = [];
  vi.spyOn(fs, 'watch').mockImplementation(((_dir: string, _opts: unknown, listener: (...args: unknown[]) => void) => {
    const emitter = Object.assign(new EventEmitter(), { close() {} });
    watchers.push(emitter.on('change', listener));
    return emitter;
  }) as typeof fs.watch);
  const dirty = () => watchers.forEach(w => w.emit('change', 'change', 'a.jsonl'));
  const file = write('a', 0, [question('a')]);
  await sessions.list(cwd);
  if (mode === '清空') write('a', 0, [{ type: 'custom-title', customTitle: '空标题' }]);
  dirty();
  const frames: SessionsChanged[] = [];
  let once = true;
  const changes = new SessionChanges(() => {
    const prepared = sessions.cachedSummary('a', cwd)!;
    if (!once) return prepared;
    once = false;
    return { read: prepared.read, verify: async signal => {
      const ok = await prepared.verify!(signal);
      if (mode === '又写入') {
        await fs.promises.appendFile(file, JSON.stringify({ type: 'custom-title', customTitle: '新标题2' }) + '\n');
        dirty();
      }
      return ok;
    } };
  }, f => frames.push(f));
  changes.session('a', cwd);
  await changes.flush();
  expect(frames).toMatchObject([{ items: [], dirs: [cwd] }]);
  if (mode === '清空') return;
  changes.session('a', cwd);
  await changes.flush();
  expect(frames[1]).toMatchObject({ items: [{ title: '新标题2' }], dirs: [] });
});

it('同目录另一条缺缓存时不启动单文件核验', () => {
  const verify = vi.fn(async () => true);
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges(id => id === 'a' ? { verify, read: () => row(id) } : null, f => frames.push(f));
  changes.session('a', cwd);
  changes.session('cold', cwd);
  expect(changes.flush()).toBeUndefined();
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
    return { verify: async () => { if (title === '1') await wait; return true; }, read: () => ({ ...row(id), title }) };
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

it.each([99, 101])('核验用时 %dms：100ms 预算内发单行，超时只校正目录', async elapsed => {
  controlBudget();
  const frames: SessionsChanged[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const changes = new SessionChanges(id => ({ read: () => row(id), verify: async () => { await wait; return true; } }), f => frames.push(f));
  changes.session('a', cwd);
  const batch = changes.flush();
  await vi.advanceTimersByTimeAsync(99);
  expect(frames).toEqual([]);
  if (elapsed > 100) {
    await vi.advanceTimersByTimeAsync(1);
    expect(frames).toMatchObject([{ dirs: [cwd], items: [] }]);
    await vi.advanceTimersByTimeAsync(1);
  }
  release();
  await batch;
  expect(frames).toMatchObject([elapsed < 100 ? { dirs: [], items: [row('a')] } : { dirs: [cwd], items: [] }]);
});

it('慢文件超时只校正相关目录，跨批未完成核验不超过四个', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const frames: SessionsChanged[] = [];
  let running = 0, peak = 0;
  const changes = new SessionChanges((id, dir) => ({ read: () => row(id, dir), verify: async () => {
    peak = Math.max(peak, ++running);
    if (id !== 'fast') await wait;
    running--;
    return true;
  } }), f => frames.push(f));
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
  const results = [];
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
    results.push({ n, mode, dirs: frame.dirs, title: (list ?? frame.items).find(r => r.id === 'a')?.title });
  }
  const percentiles = (a: number[]) => { a.sort((x, y) => x - y); return [a[24], a[47]]; };
  console.log('刚写过 单行/目录 p50,p95', JSON.stringify({ ms: samples.map(percentiles), bytes: bytes.map(percentiles) }));
  for (const { n, mode, dirs, title } of results) {
    expect(dirs).toEqual(mode ? [cwd] : []);
    expect(title).toBe(`新标题${n}`);
  }
}, 60000);

it('热目录 20 条一批发布计时（包含序列化）', async () => {
  const { open, write } = directoryFixture();
  const { sessions } = open({ phase: () => 'idle' });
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

it('热发布不读文件，按发出时的标题、账号、缺失和互动取值', async () => {
  const { open, write } = directoryFixture();
  const accountOf = vi.fn(() => 'a'), hasTalk = vi.fn(() => false), accountMissingOf = vi.fn(() => false);
  const isDeleted = vi.fn(() => false), isDraft = vi.fn(() => false);
  const { sessions } = open({ pins: runningPins(cwd, 'hot'), phase: () => 'waiting-env', accountOf, hasTalk, accountMissingOf, isDeleted, isDraft, actionableStop: () => true });
  write('hot', 0, [question('hot')]);
  expect(sessions.cachedSummary('hot', cwd)).toBeNull();
  // Windows 的读操作也可能报告 change；本例固定监听版本，单独验证发布路径。
  vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
  expect(await sessions.list(cwd)).toMatchObject([{ id: 'hot' }]);
  expect(sessions.cachedCwd('hot')).toBe(cwd);
  sessions.transcripts.titles.save('hot', cwd, '手动标题', 'manual');
  accountOf.mockReturnValue('b'); hasTalk.mockReturnValue(true); accountMissingOf.mockReturnValue(true);
  const reads = [
    vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs.promises, 'stat'),
    vi.spyOn(fs.promises, 'open'), vi.spyOn(fs.promises, 'readdir'), vi.spyOn(fs.promises, 'readFile')];
  const frames: SessionsChanged[] = [];
  const changes = new SessionChanges((id, dir) => sessions.cachedSummary(id, dir), f => frames.push(f));
  changes.session('hot', cwd);
  changes.flush();
  const counts = reads.map(r => r.mock.calls.length);
  expect(counts.every(n => !n)).toBe(true);
  expect(frames).toMatchObject([{ dirs: [], items: [{ id: 'hot', title: '手动标题', phase: 'waiting-env', talk: true, account: 'b', accountMissing: true, actionableStop: true }] }]);
  vi.spyOn(sessions, 'locate').mockResolvedValueOnce(null);
  expect(await sessions.pins()).toMatchObject([{ id: 'hot', title: '', actionableStop: true, account: 'b', accountMissing: true }]);
  expect(sessions.cachedSummary('hot', 'other')).toBeNull();
  for (const hidden of [isDeleted, isDraft]) {
    hidden.mockReturnValue(true);
    changes.session('hot', cwd); changes.flush();
    expect(frames.at(-1)).toMatchObject({ dirs: [cwd], items: [] });
    hidden.mockReturnValue(false);
  }
});
