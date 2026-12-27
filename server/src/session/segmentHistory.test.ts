import { describe, expect, it, vi } from 'vitest';
import { segmentHistory, type SegmentQuery } from './segmentHistory.js';
import { segmentSources, type Segment } from './segmentSources.js';
import { locateHistoryTurns, type ParsedHistory } from '../engine/shared/history.js';

function fixture() {
  const segments: Segment[] = ['a', 'b', 'c'].map((native, seq) => ({ sessionId: 's', seq, engine: 'pi',
    native, requestId: `r${seq}`, descriptionId: `d${seq}`, firstTurn: `t${seq}` }));
  const files = new Map<string, ParsedHistory>();
  for (const { seq } of segments) {
    const active = [1, 2, 3, 4].map(line => ({ line, entry: { uuid: `${seq}:${line}`,
      message: { content: [{ type: 'tool_use', id: `tool-${seq}-${line}` }] } } }));
    files.set(seq ? `s-${seq}` : 's', { active, realTurnOpeners: [0, 2], turnOpeners: [0, 2], totalTurns: 2, meta: {} });
  }
  const locate = vi.fn(async (id: string) => files.has(id) ? { dir: '', file: id } : null);
  const parsedHistory = vi.fn(async (file: string) => ({ parsed: files.get(file)!, badLines: false, identityMatches: true }));
  const stat = vi.fn(async (_file: string) => ({ size: 30, mtimeMs: 42, dev: 0, ino: 0 }));
  const read = async (query: SegmentQuery = {}) => {
    const result = await segmentHistory(segmentSources(segments, '', {
      native: locate, runtime: locate, adapter: () => ({ history: 'runtime' }), parsedHistory, stat,
    }), query, async () => { throw new Error('不应走旧路径'); });
    if (!('records' in result)) throw new Error('缺分段历史');
    return result;
  };
  return { segments, files, locate, parsedHistory, stat, read };
}
function ids(page: Awaited<ReturnType<ReturnType<typeof fixture>['read']>>) {
  return page.records.flatMap(r => r.type === 'page' ? r.entries.map(e => e.uuid) : []);
}

describe('跨段历史', () => {
  it('无段时原样传回旧接口结果，不拒绝数字游标', async () => {
    const old = { version: '6.1.2', entries: [], replies: {}, translations: {} };
    const legacy = vi.fn(async () => old);
    expect(await segmentHistory([], { before: 4 }, legacy)).toBe(old);
    expect(legacy).toHaveBeenCalledTimes(1);
  });
  it('全坏行和身份不符都显示占位，不吞掉其他段', async () => {
    const { read, parsedHistory, files } = fixture();
    const parsed = { ...files.get('s')!, active: [] };
    parsedHistory.mockResolvedValueOnce({ parsed, badLines: true, identityMatches: true })
      .mockResolvedValueOnce({ parsed, badLines: false, identityMatches: false });
    const page = await read();
    expect(page.records.filter(r => r.type === 'unavailable')).toMatchObject([
      { seq: 1, reason: 'mismatch' }, { seq: 2, reason: 'corrupt' },
    ]);
    expect(ids(page)).toHaveLength(4);
  });
  it.each([{ turns: 1 }, { turns: 3 }, { limit: 2 }, { limit: 6 }])('三段正反分页不重不漏 %o', async query => {
    const { read } = fixture();
    const pages = [await read(query)];
    while (pages.at(-1)?.before && pages.length < 10) pages.push(await read({ ...query, before: pages.at(-1)!.before }));
    const expected = [0, 1, 2].flatMap(i => [1, 2, 3, 4].map(n => `${i}:${n}`));
    expect(pages.flatMap(p => ids(p).reverse())).toEqual([...expected].reverse());
    expect(pages.at(-1)?.before).toBeUndefined();
    if ('turns' in query && query.turns === 3) expect(pages.map(p => ids(p).length)).toEqual([6, 6]);
    expect(pages.reverse().flatMap(ids)).toEqual(expected);
    expect(pages.flatMap(p => p.records.filter(r => r.type === 'switch'))).toMatchObject([
      { seq: 1, descriptionId: 'd1' }, { seq: 2, descriptionId: 'd2' },
    ]);
  });
  it('最新一轮不碰旧段；同一版本命中，换页大小不能误命中', async () => {
    const { read, locate, parsedHistory } = fixture();
    const page = await read({ turns: 1 });
    expect(locate.mock.calls.map(c => c[0])).toEqual(['s-2']);
    expect(ids(page)).toEqual(['2:3', '2:4']);
    expect((await read({ turns: 1, since: page.version })).unchanged).toBe(true);
    expect(parsedHistory).toHaveBeenCalledTimes(1);
    expect(ids(await read({ turns: 2, since: page.version }))).toHaveLength(4);
    expect(ids(await read({ turns: 1, before: page.before, since: page.version }))).toEqual(['2:1', '2:2']);
  });
  it('共享定位按消息、附件、工具和 uuid 命中，排除 before 及其后开轮', () => {
    const parsed = fixture().files.get('s')!;
    parsed.active[0]!.entry = { uuid: 'u', attachment: { source_uuid: 'a' }, message: { id: 'm', content: [null, { type: 'tool_use', id: 'tool' }] } };
    for (const id of ['u', 'a', 'm', 'tool']) {
      expect(locateHistoryTurns(parsed, id)).toBe(2);
      expect(locateHistoryTurns(parsed, id, 3)).toBe(1);
      expect(locateHistoryTurns(parsed, id, 1)).toBeUndefined();
    }
  });
  it('定位工具从所在真实轮连续补到 before，不混淆相同行号', async () => {
    const { read } = fixture();
    const { before } = await read({ turns: 1 });
    expect(ids(await read({ locate: 'tool-0-4', before }))).toEqual(['0:3', '0:4', '1:1', '1:2', '1:3', '1:4', '2:1', '2:2']);
    expect(ids(await read({ locate: '2:4', before }))).toEqual([]);
  });
  it('缺中段在原处占位，恢复时版本失效', async () => {
    const { read, files } = fixture();
    const old = files.get('s-1')!;
    files.delete('s-1');
    const page = await read({ turns: 'all' });
    expect(page.records.map(r => r.type)).toEqual(['page', 'switch', 'unavailable', 'switch', 'page']);
    expect(page.records[2]).toMatchObject({ seq: 1, reason: 'missing' });
    files.set('s-1', old);
    expect(ids(await read({ turns: 'all', since: page.version }))).toHaveLength(12);
  });
  it('连续空段只保留一次切换，未打开的尾段也显示最终目标', async () => {
    const { read, segments, files } = fixture();
    segments[2]!.native = null;
    segments[2]!.firstTurn = segments[1]!.firstTurn = null;
    files.get('s-1')!.active = [];
    const page = await read({ turns: 'all' });
    expect(page.records.map(r => r.type)).toEqual(['page', 'switch']);
    expect(page.records[1]).toMatchObject({ seq: 2, descriptionId: 'd2' });
  });
  it('未打开的活动段不占分页预算，前两段逐轮读完且游标终止', async () => {
    const { read, segments, locate } = fixture();
    segments[2]!.native = segments[2]!.firstTurn = null;
    let before: string | undefined;
    const cursors = new Set<string>();
    for (const expected of [['1:3', '1:4'], ['1:1', '1:2'], ['0:3', '0:4'], ['0:1', '0:2']]) {
      const page = await read({ turns: 1, before });
      expect(ids(page)).toEqual(expected);
      expect(page.records.some(r => r.type === 'unavailable')).toBe(false);
      before = page.before;
      if (before) cursors.add(before);
    }
    expect(before).toBeUndefined();
    expect(cursors.size).toBe(3);
    expect(locate.mock.calls.map(c => c[0])).not.toContain('s-2');
  });
  it('旧数字、破损游标及段目录变化显式失效', async () => {
    const { read, segments } = fixture();
    const { before } = await read({ turns: 1 });
    segments[0]!.native = 'changed';
    for (const cursor of [1, '1', 'x', before]) expect((await read({ before: cursor })).invalidCursor).toBe(true);
  });
  it('新段身份不符未认领文件，翻页后仍能读出同一文件的旧段正文', async () => {
    const { read, stat, parsedHistory, files } = fixture();
    stat.mockImplementation(async file => ({ size: 30, mtimeMs: 42, dev: 1, ino: file === 's-1' ? 1 : 2 }));
    parsedHistory.mockResolvedValueOnce({ parsed: files.get('s')!, badLines: false, identityMatches: false });
    const latest = await read({ turns: 2 });
    expect(latest.records).toContainEqual(expect.objectContaining({ type: 'unavailable', seq: 2, reason: 'mismatch' }));
    expect(ids(latest)).toEqual(['1:1', '1:2', '1:3', '1:4']);
    expect(latest.before).toBeDefined();
    const oldest = await read({ turns: 2, before: latest.before });
    expect(ids(oldest)).toEqual(['0:1', '0:2', '0:3', '0:4']);
    expect(oldest.records.some(r => r.type === 'unavailable')).toBe(false);
    expect(oldest.before).toBeUndefined();
  });
  it('跨页也不能把非相邻的同一文件重复拼接', async () => {
    const { read, stat } = fixture();
    stat.mockImplementation(async file => ({ size: 30, mtimeMs: 42, dev: 1, ino: file === 's-1' ? 1 : 2 }));
    const latest = await read({ turns: 2 });
    const middle = await read({ turns: 2, before: latest.before });
    const oldest = await read({ turns: 2, before: middle.before });
    expect(ids(oldest)).toEqual([]);
    expect(oldest.records[0]).toMatchObject({ type: 'unavailable', reason: 'duplicate' });
  });
  it('游标文件被改写时失效', async () => {
    const { read, stat } = fixture();
    const { before } = await read({ limit: 2 });
    stat.mockResolvedValue({ size: 15, mtimeMs: 99, dev: 0, ino: 0 });
    expect((await read({ before })).invalidCursor).toBe(true);
  });
});
