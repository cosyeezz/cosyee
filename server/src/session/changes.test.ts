import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { SessionsChanged, SessionSummary } from '@cosyee/shared';
import { SessionChanges } from './changes.js';
import { cwd, directoryFixture, question } from './directoryFixture.js';

const row = (id: string, dir = cwd): SessionSummary => ({ id, cwd: dir, title: id, lastActiveAt: 123, dot: null, pinned: null });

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
