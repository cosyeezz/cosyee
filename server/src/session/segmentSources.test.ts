import { describe, expect, it, vi } from 'vitest';
import { segmentSources, type Segment } from './segmentSources.js';
import type { ParsedHistory } from '../transcript.js';

function segment(seq: number, engine: Segment['engine'], native: string | null = `n${seq}`): Segment {
  return { sessionId: 's', seq, engine, native, firstTurn: null, requestId: `r${seq}` };
}
function fixture() {
  const root = (dir: string) => vi.fn(async (id: string) => ({ file: `${dir}/${id}.jsonl`, dir }));
  const native = root('projects');
  const runtime = root('engine-projects');
  const parsed: ParsedHistory = { active: [{ line: 4, entry: {} }, { line: 7, entry: {} }],
    realTurnOpeners: [0], turnOpeners: [0], totalTurns: 1, meta: {} };
  const parsedHistory = vi.fn(async () => parsed);
  const stat = vi.fn(async () => ({ size: 42, mtimeMs: 1, dev: 1, ino: 0 }));
  const adapter = (engine: Segment['engine']) => ({ history: engine === 'claude' ? 'native' as const : 'runtime' as const });
  return { native, runtime, parsedHistory, stat, adapter };
}

describe('独立段文件', () => {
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
  it('连续未正式打开不查文件', async () => {
    const ports = fixture();
    const rows = segmentSources([segment(0, 'pi', null), segment(1, 'agy', null)], '', ports);
    expect((await Promise.all(rows.map(s => s.read()))).map(r => r.status)).toEqual(['unopened', 'unopened']);
    expect(ports.runtime).not.toHaveBeenCalled();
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
  it('没有段不做额外定位', () => {
    const ports = fixture();
    expect(segmentSources([], '', ports)).toEqual([]);
    expect(ports.stat).not.toHaveBeenCalled();
  });
});
