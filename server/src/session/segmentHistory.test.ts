import { appendFile, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createSessions, type SessionDeps } from './index.js';
import type { Segment } from './segmentSources.js';
import type { HistoryPageOptions } from './transcripts.js';
import type { ParsedHistory } from '../engine/shared/history.js';

const stride = 2 ** 32;
const expected = [0, 1, 2].flatMap(i => [1, 2, 3, 4].map(n => `${i}:${n}`));

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'cosyee-paging-'));
  const files = new Map<string, ParsedHistory>();
  onTestFinished(async () => {
    for (const file of files.keys()) await unlink(file);
    await rmdir(dir);
  });
  const segments: Segment[] = [];
  async function append(engine: Segment['engine']) {
    const seq = segments.length;
    const native = `n${seq}`;
    segments.push({ sessionId: 's', seq, engine, native, requestId: `r${seq}`, descriptionId: `d${seq}`, firstTurn: `t${seq}` });
    const file = join(dir, engine === 'claude' ? native : `s-${seq}`);
    const active = [1, 2, 3, 4].map(line => ({ line, entry: { uuid: `${seq}:${line}`,
      message: { id: `m${seq}:${line}`, content: [{ type: 'tool_use', id: `tool-${seq}-${line}` }] } } }));
    files.set(file, { active, realTurnOpeners: [0, 2], turnOpeners: [0, 2], totalTurns: 2, meta: {
      cache: [{ id: native, turn: 1, input: 1, create: 0, read: 0, rate: 0 }],
      compactions: [{ id: native, turn: 2, trigger: 'auto', pre: 1, post: null, durationMs: null, after: null, at: 1 }],
    } });
    await writeFile(file, JSON.stringify({ sessionId: engine === 'claude' ? native : 's' }) + '\n');
    return file;
  }
  await append('claude');
  const middle = await append('pi');
  const tail = await append('codex');
  const missing = new Set<string>();
  const locateSegment = vi.fn(async (_root: string, key: string) => missing.has(key) ? null : { dir, file: join(dir, key) });
  const parsedHistory = vi.fn(async (file: string) => files.get(file)!);
  const legacy = vi.fn(async () => ({ version: 'old', entries: [], translations: {}, replies: {} }));
  const deps = { transcripts: { locateSegment, parsedHistory, historyVersioned: legacy }, segmentDirectory: () => segments } as unknown as SessionDeps;
  const sessions = createSessions(deps);
  const read = async (opts: HistoryPageOptions = {}, since?: string) => {
    const page = await sessions.history('s', dir, since, opts);
    if (!('version' in page)) throw new Error('缺历史版本');
    return { ...page, ids: page.entries?.map(e => e.uuid) };
  };
  return { read, segments, files, middle, tail, append, missing, parsedHistory, locateSegment, legacy, dir, deps, sessions };
}

it.each([{ turns: 1 }, { turns: 3 }, { limit: 2 }, { limit: 6 }])('混合引擎数字分页不重不漏 %o', async query => {
  const { read, locateSegment } = await fixture();
  const pages = [await read(query)];
  expect(locateSegment.mock.calls.map(([root, id]) => [root, id])).toEqual([['native', 'n0'], ['runtime', 's-1'], ['runtime', 's-2']]);
  expect(pages[0]!.meta?.cache?.map(p => p.turn)).toEqual([1, 3, 5]);
  expect(pages[0]!.meta?.compactions?.map(p => p.turn)).toEqual([2, 4, 6]);
  while (pages.at(-1)!.hasMore && pages.length < 8) {
    const before = pages.at(-1)!.range!.startLine;
    expect(Number.isSafeInteger(before)).toBe(true);
    pages.push(await read({ ...query, before }));
  }
  expect(pages.at(-1)!.hasMore).toBe(false);
  expect(pages.reverse().flatMap(p => p.ids)).toEqual(expected);
  const large = 'turns' in query ? query.turns === 3 : query.limit === 6;
  expect(pages.map(p => p.range?.startTurn)).toEqual(large ? [0, 3] : [0, 1, 2, 3, 4, 5]);
  expect(pages.at(-1)!.range).toMatchObject({ endTurn: 6, totalTurns: 6, totalEntries: 12 });
});

it('定位从所在轮连续补到旧游标，追加不改变已封存行号，重连按查询和目录失效', async () => {
  const { read, parsedHistory, append, files } = await fixture();
  Array.from(files.values())[0]!.active[3]!.entry.attachment = { source_uuid: 'attachment' };
  const latest = await read({ turns: 1 });
  const before = latest.range!.startLine;
  expect(before).toBe(2 * stride + 3);
  parsedHistory.mockClear();
  expect((await read({ turns: 1 }, latest.version)).unchanged).toBe(true);
  expect(parsedHistory).not.toHaveBeenCalled();
  expect((await read({ turns: 2 }, latest.version)).ids).toEqual(expected.slice(-4));
  await append('pi');
  expect((await read({ turns: 1 }, latest.version)).ids).toEqual(['3:3', '3:4']);
  expect((await read({ before, turns: 1 })).ids).toEqual(['2:1', '2:2']);
  for (const locate of ['0:4', 'm0:4', 'tool-0-4', 'attachment']) {
    expect((await read({ before, locate })).ids).toEqual(expected.slice(2, 10));
  }
  expect((await read({ before, locate: '2:3' })).ids).toEqual([]);
});

it.each(['missing', 'corrupt', 'mismatch', 'duplicate'])('异常段 %s 仅占位一次，不冒充真实轮，恢复后重新读取', async reason => {
  const { read, missing, middle, tail, parsedHistory, locateSegment, dir, files } = await fixture();
  if (reason === 'missing') missing.add('s-1');
  if (reason === 'corrupt') parsedHistory.mockImplementation(async file => {
    if (file === middle) throw new Error('private');
    return files.get(file)!;
  });
  if (reason === 'mismatch') await writeFile(middle, '{"sessionId":"other"}\n');
  if (reason === 'duplicate') locateSegment.mockImplementation(async (_, key) => ({ dir, file: key === 's-1' ? tail : join(dir, key) }));
  const latest = await read({ turns: 2 });
  const older = await read({ before: latest.range!.startLine, turns: 1 });
  expect(latest.ids).toEqual(expected.slice(-4));
  expect(older.entries).toMatchObject([{ uuid: '0:3' }, { uuid: '0:4' }, { type: 'system', subtype: 'segment_unavailable', reason }]);
  expect(older.range).toMatchObject({ startTurn: 1, endTurn: 2, totalTurns: 4 });
  expect((await read({ before: older.range!.startLine, turns: 1 })).ids).toEqual(['0:1', '0:2']);
  missing.clear();
  if (reason === 'corrupt') {
    parsedHistory.mockImplementation(async file => files.get(file)!);
    expect((await read({ turns: 2 }, latest.version)).range?.totalTurns).toBe(6);
  }
  await writeFile(middle, '{"sessionId":"s","ok":true}\n');
  locateSegment.mockImplementation(async (_, key) => ({ dir, file: join(dir, key) }));
  parsedHistory.mockImplementation(async file => files.get(file)!);
  expect((await read({ turns: 2 }, latest.version)).range?.totalTurns).toBe(6);
});

it.each(['duplicate', 'mismatch'])('非相邻段指向同一文件，跨页保留最新通过身份校验的正文：%s', async reason => {
  const { read, segments, locateSegment, dir } = await fixture();
  segments[2]!.engine = 'claude';
  if (reason === 'duplicate') segments[2]!.native = 'n0';
  locateSegment.mockImplementation(async (_, key) => ({ dir, file: join(dir, key === 'n2' ? 'n0' : key) }));
  const latest = await read({ turns: 2 });
  expect(latest.hasMore).toBe(true);
  const next = await read({ turns: 2, before: latest.range!.startLine });
  if (reason === 'duplicate') {
    expect(latest.ids).toEqual(expected.slice(0, 4));
    expect(next.ids).toEqual(expected.slice(4, 8));
    expect(next.hasMore).toBe(true);
    const oldest = await read({ turns: 2, before: next.range!.startLine });
    expect(oldest.entries).toMatchObject([{ subtype: 'segment_unavailable', seq: 0, reason }]);
    expect(oldest.hasMore).toBe(false);
  } else {
    expect(latest.ids?.slice(0, 4)).toEqual(expected.slice(4, 8));
    expect(latest.entries).toHaveLength(5);
    expect(latest.entries?.at(-1)).toMatchObject({ subtype: 'segment_unavailable', seq: 2, reason });
    expect(next.ids).toEqual(expected.slice(0, 4));
    expect(next.hasMore).toBe(false);
  }
});

it('全坏文件与缺失文件仍可翻到，只有占位的页也终止', async () => {
  const { read, missing, middle } = await fixture();
  await writeFile(middle, 'bad json\n');
  missing.add('n0');
  const latest = await read({ turns: 2 });
  expect(latest.hasMore).toBe(true);
  const older = await read({ turns: 1, before: latest.range!.startLine });
  expect(older.entries).toMatchObject([{ reason: 'missing' }, { reason: 'corrupt' }]);
  expect(older.hasMore).toBe(false);
  expect(older.range).toMatchObject({ startLine: 1, endLine: stride + 1, totalTurns: 2 });
});

it('空段与未打开段不占预算；超界行号不串段', async () => {
  const { read, segments, files, middle } = await fixture();
  segments[2]!.native = null;
  const parsed = files.get(middle)!;
  const active = parsed.active;
  parsed.active = [];
  expect((await read({ turns: 1 })).ids).toEqual(['0:3', '0:4']);
  parsed.active = active;
  for (const before of [0, -1, 1.5, stride, 3 * stride + 1, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(read({ before })).rejects.toThrow(/游标/);
  }
  active[3]!.line = stride - 1;
  expect((await read()).range?.endLine).toBe(2 * stride - 1);
  active[3]!.line++;
  await expect(read()).rejects.toThrow(/安全范围/);
});

it.each([25, undefined])('祖先只拼截止前封存段，子段从零重新编号，截止=%s', async until => {
  const { deps, segments, sessions, dir, files, tail } = await fixture();
  const copy = join(dir, 'child');
  files.set(copy, files.get(tail)!);
  await writeFile(copy, '{"sessionId":"child"}\n');
  const parent = segments.map((s, i) => ({ ...s, endedAt: 10 * (i + 1) }));
  deps.segmentDirectory = id => id === 's' ? parent : [];
  deps.forkOf = id => id === 'child' ? { src: 's', at: until ? 35 : 26, until } : undefined;
  deps.forkHead = () => ({ ...segments[0]!, sessionId: 'child', native: 'child' });
  const page = await sessions.historyVersioned('child', dir, null, { turns: 2 });
  expect(page.range).toMatchObject({ totalTurns: 6, startTurn: 4, startLine: 2 * stride + 1 });
  const earlier = await sessions.historyVersioned('child', dir, null, { before: page.range!.startLine });
  expect(earlier.entries?.map(e => e.uuid)).toEqual(expected.slice(0, 8));
});

it.each([false, true])('跨三代同一物理文件只认领一次，子段身份不符=%s', async mismatch => {
  const { deps, segments, read, parsedHistory, locateSegment, dir } = await fixture();
  const zero = segments[0]!;
  const grand = [{ ...zero, sessionId: 'grand', endedAt: 10 }, { ...segments[1]!, sessionId: 'grand', endedAt: 21 }];
  const parent = [{ ...zero, sessionId: 'parent', endedAt: 15 }];
  deps.forkOf = id => id === 's' ? { src: 'parent', at: 25, until: 20 } : id === 'parent' ? { src: 'grand', at: 30 } : undefined;
  deps.segmentDirectory = id => id === 'grand' ? grand : id === 'parent' ? parent : mismatch ? [{ ...zero, native: 'wrong' }] : [];
  deps.forkHead = () => zero;
  locateSegment.mockImplementation(async () => ({ dir, file: join(dir, 'n0') }));
  const latest = await read({ turns: 2 });
  expect(locateSegment.mock.calls.map(([, key]) => key)).toEqual(['n0', 'n0', mismatch ? 'wrong' : 'n0']);
  expect(parsedHistory).toHaveBeenCalledTimes(1);
  expect(latest.range).toMatchObject({ startLine: (mismatch ? 1 : 2) * stride + 1, totalTurns: 2, totalEntries: 6 });
  expect(latest.ids?.slice(0, 4)).toEqual(expected.slice(0, 4));
  if (mismatch) expect(latest.entries?.at(-1)).toMatchObject({ reason: 'mismatch', seq: 2 });
  const older = await read({ turns: 1, before: latest.range!.startLine });
  expect(older.entries).toMatchObject((mismatch ? [0] : [0, 1]).map(seq => ({ subtype: 'segment_unavailable', seq, reason: 'duplicate' })));
  expect(older.hasMore).toBe(false);
  expect(parsedHistory).toHaveBeenCalledTimes(2);
});

it('封存前缀缩短使旧游标越界，重取首页不复用旧版本；单段继续按原行翻页', async () => {
  const { deps, segments, read, legacy } = await fixture();
  const parent = { ...segments[0]!, sessionId: 'parent', endedAt: 10 };
  deps.segmentDirectory = id => id === 'parent' ? [parent] : [segments[0]!];
  deps.forkOf = id => id === 's' ? { src: 'parent', at: 10 } : undefined;
  const latest = await read({ turns: 1 });
  expect(latest.range!.startLine).toBe(stride + 3);
  parent.native = 'missing';
  const changed = await read({ turns: 1 }, latest.version);
  expect(changed.version).not.toBe(latest.version);
  expect(changed.range?.startLine).toBe(latest.range!.startLine);
  parent.endedAt++;
  await expect(read({ turns: 1, before: latest.range!.startLine })).rejects.toThrow(/游标/);
  const fresh = await read({ turns: 1 }, latest.version);
  expect(fresh.version).not.toBe(latest.version);
  expect(fresh.range).toMatchObject({ startLine: 3, totalTurns: 2, totalEntries: 4 });
  expect((await read({ before: 3, turns: 1 })).ids).toEqual(expected.slice(0, 2));
  expect(legacy).not.toHaveBeenCalled();
});

function directoryOf(version: string) {
  expect(version).toMatch(/^s4\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
  return version.split('.')[1]!;
}

it('首页、翻页、定位共用目录摘要；末段文件追加只改变页面摘要', async () => {
  const { read, tail, parsedHistory } = await fixture();
  const first = await read({ turns: 1 });
  const directory = directoryOf(first.version);
  const before = first.range!.startLine;
  const versions = new Set([first.version]);
  for (const opts of [{ turns: 2 }, { turns: 1, before }, { turns: 1, locate: '0:3' }, { turns: 1, before, locate: '0:3' }]) {
    const page = await read(opts, first.version);
    expect(directoryOf(page.version)).toBe(directory);
    expect(page.unchanged).not.toBe(true);
    versions.add(page.version);
  }
  expect(versions.size).toBe(5);
  const forged = first.version.replace(directory, 'x'.repeat(43));
  expect((await read({ turns: 1 }, forged)).unchanged).not.toBe(true);
  parsedHistory.mockClear();
  expect((await read({ turns: 1 }, first.version)).unchanged).toBe(true);
  expect(parsedHistory).not.toHaveBeenCalled();
  await appendFile(tail, '{"sessionId":"s"}\n');
  const appended = await read({ turns: 1 }, first.version);
  expect(directoryOf(appended.version)).toBe(directory);
  expect(appended.version).not.toBe(first.version);
});

it('祖先前插、删除、等长换段和重排改变目录，即使原数字游标仍合法', async () => {
  const { read, deps, segments, append } = await fixture();
  const first = await read({ turns: 1 });
  const before = first.range!.startLine;
  const original = directoryOf(first.version);
  const parent = [{ ...segments[0]!, sessionId: 'parent', endedAt: 1 }];
  deps.segmentDirectory = id => id === 's' ? segments : parent;
  deps.forkOf = id => id === 's' ? { src: 'parent', at: 2 } : undefined;
  const inserted = directoryOf((await read({ before })).version);
  expect(inserted).not.toBe(original);
  parent[0]!.requestId = 'replacement';
  expect(directoryOf((await read({ before })).version)).not.toBe(inserted);
  parent.length = 0;
  expect(directoryOf((await read({ before })).version)).toBe(original);
  const [a, b] = [segments[1]!, segments[2]!];
  segments.splice(1, 2, { ...b, seq: 1 }, { ...a, seq: 2 });
  const reordered = directoryOf((await read({ before })).version);
  expect(reordered).not.toBe(original);
  await append('pi');
  expect(directoryOf((await read({ before })).version)).not.toBe(reordered);
});

it('封存段缺失、无 stat 变化的解析断点与恢复均反映在目录，异常重连核对完整版本', async () => {
  const { read, missing, segments, parsedHistory, middle, files } = await fixture();
  segments[1]!.endedAt = 10;
  const healthy = await read({ turns: 1 });
  const directory = directoryOf(healthy.version);
  missing.add('s-1');
  const absent = await read({ turns: 1 });
  expect(directoryOf(absent.version)).not.toBe(directory);
  missing.clear();
  parsedHistory.mockImplementation(async file => {
    if (file === middle) throw new Error('broken');
    return files.get(file)!;
  });
  const broken = await read({ turns: 1 });
  const fault = directoryOf(broken.version);
  expect(new Set([directory, directoryOf(absent.version), fault]).size).toBe(3);
  expect(directoryOf((await read({ before: healthy.range!.startLine, locate: '0:3' })).version)).toBe(fault);
  expect((await read({ turns: 1 }, broken.version.replace(fault, directory))).unchanged).not.toBe(true);
  expect((await read({ turns: 1 }, broken.version)).unchanged).toBe(true);
  parsedHistory.mockImplementation(async file => files.get(file)!);
  expect((await read({ turns: 1 }, broken.version)).version).toBe(healthy.version);
});

it('无段时原样转发旧查询，不定位段文件', async () => {
  const { read, segments, legacy, locateSegment, dir } = await fixture();
  segments.length = 0;
  expect((await read({ before: 4 }, 'prev')).version).toBe('old');
  expect(legacy).toHaveBeenCalledWith('s', dir, 'prev', { before: 4 }, expect.any(Function));
  expect(locateSegment).not.toHaveBeenCalled();
});
