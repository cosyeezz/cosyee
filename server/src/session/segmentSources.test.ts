import { describe, expect, it, vi } from 'vitest';
import { segmentProjectionFile, segmentPurgeTargets, segmentSources, type Segment } from './segmentSources.js';
import type { ParsedHistory } from '../engine/shared/history.js';

function segment(seq: number, engine: Segment['engine'], native: string | null = `n${seq}`): Segment {
  return { sessionId: 's', seq, engine, native, firstTurn: null, requestId: `r${seq}` };
}
function fixture() {
  const root = (dir: string) => vi.fn(async (id: string) => ({ file: `${dir}/${id}.jsonl`, dir }));
  const native = root('projects');
  const runtime = root('engine-projects');
  const parsed: ParsedHistory = { active: [{ line: 4, entry: {} }, { line: 7, entry: {} }],
    realTurnOpeners: [0], turnOpeners: [0], totalTurns: 1, meta: {} };
  const parsedHistory = vi.fn(async () => ({ parsed, badLines: false, identityMatches: true }));
  const stat = vi.fn(async () => ({ size: 42, mtimeMs: 1, dev: 1, ino: 0 }));
  const adapter = (engine: Segment['engine']) => ({ history: engine === 'claude' ? 'native' as const : 'runtime' as const });
  return { native, runtime, parsedHistory, stat, adapter };
}

describe('独立段文件', () => {
  it('零段沿用宿主名，后续段共用文件名和定位编号', () => {
    expect(segmentProjectionFile('s', 0)).toEqual({ id: 's', name: 's.jsonl' });
    expect(segmentProjectionFile('s', 12)).toEqual({ id: 's-12', name: 's-12.jsonl' });
  });
  it('Claude → Codex → Claude：原文件、按段投影、新原生文件互不覆盖', async () => {
    const ports = fixture();
    const sources = segmentSources([segment(0, 'claude'), segment(1, 'codex'), segment(2, 'claude')], 'cwd', ports);
    expect(ports.stat).not.toHaveBeenCalled();
    const rows = await Promise.all(sources.map(s => s.read()));
    expect(rows.map(r => r.file)).toEqual(['projects/s.jsonl', 'engine-projects/s-1.jsonl', 'projects/n2.jsonl']);
    expect(rows[0]).toMatchObject({ status: 'ready', range: { startLine: 4, endLine: 7 } });
    expect(new Set(rows.map(r => r.version)).size).toBe(3);
  });
  it('Codex → Pi → Agy：同编号两根都有时只用投影，不拿原生路径作文件名', async () => {
    const ports = fixture();
    const rows = segmentSources([segment(0, 'codex'), segment(1, 'pi', '/a/p.jsonl'), segment(2, 'agy')], '', ports);
    expect((await Promise.all(rows.map(s => s.read()))).map(r => r.file)).toEqual(
      ['engine-projects/s.jsonl', 'engine-projects/s-1.jsonl', 'engine-projects/s-2.jsonl']);
    expect(ports.native).not.toHaveBeenCalled();
  });
  it.each(['claude', 'agy'] as const)('永久删除只列出已打开段的文件身份，跳过未打开的 %s', async engine => {
    const ports = fixture();
    const rows = segmentSources([segment(0, 'codex'), segment(1, 'pi'), segment(2, 'claude'), segment(3, engine, null)], '', ports);
    expect(await segmentPurgeTargets(rows, { sharedNative: () => false })).toEqual({ targets: [
      { root: 'runtime', id: 's' }, { root: 'runtime', id: 's-1' }, { root: 'native', id: 'n2' },
    ], skipped: [] });
    expect((await rows[3]!.read()).status).toBe('unopened');
    expect(ports.runtime).toHaveBeenCalledTimes(2);
    expect(ports.native).toHaveBeenCalledOnce();
  });
  it('删除跳过两根错属、身份不明和共享原生，缺失不报错，坏行有身份证明可删', async () => {
    const ports = fixture();
    const rows = segmentSources([0,1,2,3,4,5,6].map(i => segment(i, i === 1 ? 'pi' : 'claude')), '', {
      ...ports, parsedHistory: async (file, s) => {
        if (s.seq === 3) throw new Error('无法读取');
        if (s.seq === 4) throw Object.assign(new Error(), { code: 'ENOENT' });
        return { ...await ports.parsedHistory(), identityMatches: s.seq === 2 ? null : s.seq > 2, badLines: true };
      },
    });
    const sharedNative = vi.fn((_session: string, native: string) => native === 'n5');
    const plan = await segmentPurgeTargets(rows, { sharedNative });
    expect(plan.targets).toEqual([{ root: 'native', id: 'n6' }]);
    expect(plan.skipped.map(s => [s.id, s.reason])).toEqual([
      ['s', 'mismatch'], ['s-1', 'mismatch'], ['n2', 'unknown'], ['n3', 'unknown'], ['n5', 'shared'],
    ]);
    expect(sharedNative).toHaveBeenCalledWith('s', 'n5');
  });
  it('身份不符不抢占同一文件', async () => {
    const ports = fixture();
    ports.stat.mockResolvedValue({ size: 42, mtimeMs: 1, dev: 1, ino: 123 });
    ports.parsedHistory.mockResolvedValueOnce({ ...await ports.parsedHistory(), identityMatches: false });
    const rows = segmentSources([0, 1].map(i => segment(i, 'pi')), '', ports);
    expect((await rows[1]!.read()).status).toBe('mismatch');
    expect((await rows[0]!.read()).status).toBe('ready');
  });
  it('删除计划遇到非法原生文件身份时整体拒绝', async () => {
    const rows = segmentSources([segment(0, 'pi'), segment(1, 'claude', '../other')], '', fixture());
    await expect(segmentPurgeTargets(rows, { sharedNative: () => false })).rejects.toThrow('文件编号不合法');
  });
  it('空文件、找不到和解析失败分开表示', async () => {
    const ports = fixture();
    ports.stat.mockResolvedValueOnce({ size: 0, mtimeMs: 1, dev: 1, ino: 0 })
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }));
    ports.parsedHistory.mockRejectedValueOnce(new Error('损坏'));
    const rows = segmentSources([0, 1, 2].map(i => segment(i, 'codex')), '', ports);
    for (const [i, status] of ['empty', 'missing', 'corrupt'].entries()) expect((await rows[i]!.read()).status).toBe(status);
  });
  it('不同文件名指向同一物理文件不能拼两次', async () => {
    const ports = fixture();
    ports.stat.mockResolvedValue({ size: 42, mtimeMs: 1, dev: 1, ino: 123 });
    const rows = segmentSources([0, 1].map(i => segment(i, 'pi')), '', ports);
    expect((await rows[1]!.read()).status).toBe('ready');
    expect((await rows[0]!.read()).status).toBe('duplicate');
    expect(ports.parsedHistory).toHaveBeenCalledTimes(1);
  });
  it.each([
    { kind: '有缺口', first: 0, second: 2 },
    { kind: '乱序', first: 1, second: 0 },
    { kind: '重复', first: 0, second: 0 },
  ])('段号$kind（$first、$second）在定位文件前报错', ({ first, second }) => {
    const ports = fixture();
    const segments = [segment(first, 'claude', 'a'), segment(second, 'codex', 'b')];
    expect(() => segmentSources(segments, 'cwd', ports)).toThrow(/^分段目录不连续$/);
    expect(ports.native).not.toHaveBeenCalled();
    expect(ports.runtime).not.toHaveBeenCalled();
    expect(ports.stat).not.toHaveBeenCalled();
  });
  it('没有段不做额外定位', () => {
    const ports = fixture();
    expect(segmentSources([], '', ports)).toEqual([]);
    expect(ports.stat).not.toHaveBeenCalled();
  });
});
