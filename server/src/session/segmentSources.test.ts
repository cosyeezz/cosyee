import { describe, expect, it, vi } from 'vitest';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../engine/runtime/store.js';
import { BindingSegments, planBindingChange } from './bindingSegments.js';
import { ClaudeHistory } from '../engine/adapters/claude/history.js';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { Transcripts } from './transcripts.js';
import { readPurgeIdentity, segmentProjectionFile, segmentPurgeTargets, segmentSources, type Segment } from './segmentSources.js';
import type { ParsedHistory } from '../engine/shared/history.js';

function segment(seq: number, engine: Segment['engine'], native: string | null = seq ? `n${seq}` : 's'): Segment {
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

const purge = { otherBindings: () => [], readIdentity: async (file: string) => file.startsWith('engine-') ? 's' : 'n2' };

describe('独立段文件', () => {
  it('Claude 原生分叉换绑后零段仍读原生编号，双向共享保护和自身删除沿用同一文件', async () => {
    const base = process.env.COSYEE_HOME!;
    const cwd = join(base, 'fork-project');
    const dir = join(base, 'projects', encodeCwd(cwd));
    await mkdir(dir, { recursive: true });
    const id = crypto.randomUUID(), child = crypto.randomUUID(), uuid = crypto.randomUUID();
    await writeFile(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', uuid, sessionId: id, cwd,
      message: { role: 'user', content: '分叉前正文' } }) + '\n');
    const history = new ClaudeHistory({ base } as ConstructorParameters<typeof ClaudeHistory>[0], () => ({}), path => path);
    const ref = await history.fork({ kind: 'claude', id }, cwd);
    expect(ref.id).not.toBe(child);
    expect((await history.page(ref, cwd, {})).entries).toMatchObject([{ uuid }]);
    const db = new Store(':memory:');
    try {
      const bindings = new BindingSegments(db['db']);
      const set = (type: string, native: { kind: string; id: string }) => db['db'].prepare('INSERT OR REPLACE INTO sessions VALUES(?,?,?)')
        .run(child, JSON.stringify({ sessionId: child, account: { type }, native }), '1');
      const transcripts = new Transcripts();
      const sources = (segments: Segment[]) => segmentSources(segments, cwd, {
        adapter: fixture().adapter, stat, runtime: async () => null,
        native: async name => ({ dir, file: join(dir, `${name}.jsonl`) }),
        parsedHistory: async file => ({ parsed: await transcripts.parsedHistory(file), badLines: false,
          identityMatches: await readPurgeIdentity(file) === ref.id }),
      });
      const ports = { otherBindings: bindings.otherBindings.bind(bindings), readIdentity: readPurgeIdentity };
      const other = () => segmentPurgeTargets(sources([segment(0, 'pi'), segment(1, 'claude', ref.id)]), ports);
      const shared = [{ root: 'native', id: ref.id, reason: 'shared' }];
      set('claude', ref);
      expect((await other()).skipped).toEqual(shared);
      const from = { engine: 'claude', native: ref.id, place: 'host', accountId: 'a' } as const;
      db.transaction(() => {
        bindings.apply(planBindingChange({ sessionId: child, from, target: { ...from, engine: 'codex', native: 'thread' },
          nativeMode: 'new', seq: null, epoch: 'e', requestId: 'r', createdAt: 1, at: 2 }));
        set('codex', { kind: 'thread', id: 'thread' });
      });
      const rows = sources(bindings.list([child]));
      expect(await rows[0]!.read()).toMatchObject({ status: 'ready', parsed: { active: [{ entry: { uuid } }] } });
      expect((await other()).skipped).toEqual(shared);
      expect((await segmentPurgeTargets(rows, ports)).targets).toEqual([{ root: 'native', id: ref.id }]);
      db['db'].prepare('INSERT INTO sessions VALUES(?,?,?)').run('s', JSON.stringify({ sessionId: 's', account: { type: 'claude' }, native: ref }), '1');
      expect((await segmentPurgeTargets(rows, ports)).skipped).toEqual(shared);
    } finally { db.close(); }
  });
  it('零段宿主与他会话后续原生同文件，双向保护；不同根不互挡', async () => {
    const db = new Store(':memory:');
    try {
      const bindings = new BindingSegments(db['db']);
      db['db'].exec(`INSERT INTO binding_segments VALUES
        ('s',0,'claude','a','host','s',1,2,NULL,'initial','{}'),
        ('z',0,'pi','a','host','p',1,2,NULL,'initial','{}'),
        ('z',1,'claude','a','host','s',2,NULL,NULL,'engine','{}'),
        ('s-1',0,'claude','a','host','x',1,NULL,NULL,'initial','{}')`);
      const ports = { otherBindings: bindings.otherBindings.bind(bindings), readIdentity: async () => 's' };
      const a = segmentSources([segment(0, 'claude'), segment(1, 'pi')], '', fixture());
      const b = segmentSources(bindings.list(['z']), '', fixture());
      for (const rows of [a, b]) expect((await segmentPurgeTargets(rows, ports)).skipped).toContainEqual({ root: 'native', id: 's', reason: 'shared' });
      expect((await segmentPurgeTargets(a, ports)).targets).toEqual([{ root: 'runtime', id: 's-1' }]);
      db['db'].exec("UPDATE binding_segments SET native='different' WHERE s='s' AND seq=0");
      expect((await segmentPurgeTargets(b, ports)).skipped).toContainEqual({ root: 'native', id: 's', reason: 'shared' });
    } finally { db.close(); }
  });
  it('他会话未打开新段跳过引用且不阻止删除，非法引用则两根都保留', async () => {
    const db = new Store(':memory:');
    try {
      const bindings = new BindingSegments(db['db']);
      db.transaction(() => bindings.apply(planBindingChange({ sessionId: 'other', seq: null, nativeMode: 'new',
        from: { engine: 'claude', accountId: 'a', place: 'host', native: 'old' },
        target: { engine: 'claude', accountId: 'a', place: 'host', native: null },
        epoch: 'e', requestId: 'r', createdAt: 1, at: 2 })));
      const rows = segmentSources([segment(0, 'pi'), segment(1, 'claude', 'n2')], '', fixture());
      const run = () => segmentPurgeTargets(rows, { ...purge, otherBindings: bindings.otherBindings.bind(bindings) });
      const targets = [{ root: 'runtime', id: 's' }, { root: 'native', id: 'n2' }];
      expect([...bindings.otherBindings('s')].map(r => r.native)).toEqual(['old']);
      expect(await run()).toEqual({ targets, skipped: [] });
      db.transaction(() => bindings.bindNative('other', 1, '../unsafe'));
      expect(await run()).toEqual({ targets: [], skipped: targets.map(t => ({ ...t, reason: 'unknown' })) });
    } finally { db.close(); }
  });
  it.each([null, 1, 0])('独立原生编号只在零段额外保护宿主同名文件：段号 %s', async seq => {
    const rows = segmentSources([segment(0, 'claude', 'n2')], '', fixture());
    const plan = await segmentPurgeTargets(rows, { ...purge,
      otherBindings: () => [{ sessionId: 'n2', seq, engine: 'claude', native: 'other' }] });
    const target = { root: 'native', id: 'n2' };
    expect(plan).toEqual(seq === 0 ? { targets: [], skipped: [{ ...target, reason: 'shared' }] } : { targets: [target], skipped: [] });
  });
  it('新会话无原生引用不误挡；正式绑定种类与适配器不符时两根均无法确认', async () => {
    const db = new Store(':memory:');
    try {
      const bindings = new BindingSegments(db['db']);
      const rows = segmentSources([segment(0, 'pi'), segment(1, 'claude', 'n2')], '', fixture());
      const run = () => segmentPurgeTargets(rows, { ...purge, otherBindings: bindings.otherBindings.bind(bindings) });
      const insert = (type: string, kind?: string) => db['db'].prepare('INSERT OR REPLACE INTO sessions VALUES(?,?,?)')
        .run(type, JSON.stringify({ sessionId: type, account: { type }, native: kind ? { kind, id: 'n2' } : undefined }), '1');
      insert('claude');
      insert('pi');
      expect((await run()).targets).toHaveLength(2);
      for (const [type, kind] of [['codex', 'claude'], ['pi', 'pi'], ['claude', 'thread']] as const) {
        insert(type, kind);
        const plan = await run();
        expect(plan.targets).toEqual([]);
        expect(plan.skipped.map(s => s.reason)).toEqual(['unknown', 'unknown']);
        insert(type);
      }
    } finally { db.close(); }
  });
  it('无分段正式绑定也保护两根，绑定损坏或查询失败不删除', async () => {
    const db = new Store(':memory:');
    try {
      const bindings = new BindingSegments(db['db']);
      const rows = segmentSources([segment(0, 'pi'), segment(1, 'pi'), segment(2, 'claude')], '', fixture());
      const otherBindings = vi.fn(bindings.otherBindings.bind(bindings));
      const run = () => segmentPurgeTargets(rows, { ...purge, otherBindings });
      for (const [id, type, kind] of [['old','claude','claude'], ['s-1','pi','file']] as const) {
        db['db'].prepare('INSERT INTO sessions VALUES(?,?,?)').run(id, JSON.stringify({ sessionId: id, account: { type }, native: { kind, id: 'n2' } }), '1');
      }
      expect((await run()).skipped.map(r => [r.id, r.reason])).toEqual([['s-1','shared'], ['n2','shared']]);
      expect(otherBindings).toHaveBeenCalledOnce();
      for (const data of ['{', '{}', '{"sessionId":"old","account":{"type":"claude"},"native":{}}']) {
        db['db'].prepare("INSERT OR REPLACE INTO sessions VALUES('old',?,'1')").run(data);
        expect((await run()).targets).toEqual([]);
      }
      db['db'].exec('DROP TABLE sessions');
      expect((await run()).skipped.map(r => r.reason)).toEqual(['unknown','unknown','unknown']);
    } finally { db.close(); }
  });
  it.each([
    ['BOM 后他人在前', '\ufeff{"sessionId":"other"}\r\n{"sessionId":"s"}\n', 'mismatch'],
    ['本身份在前', '{"sessionId":"s"}\n{"sessionId":"other"}\n', 'mismatch'],
    ['开头坏行', 'bad\n{}\n{"sessionId":"s"}\n', 'unknown'],
    ['中间坏行', '{"sessionId":"s"}\nbad\n{"sessionId":"s"}\n', 'unknown'],
    ['无身份', '{}\n', 'unknown'],
    ['截断末行', '{"sessionId":"s"}\n{"sessionId":"oth', null],
    ['跳过空白行', '\r\n \t\n{"sessionId":"s"}\r\n  \r\n', null],
    ['正常 BOM', '\ufeff{"sessionId":"s"}\r\n', null],
  ] as const)('删除逐行核对前缀身份：%s', async (_, text, reason) => {
    const read = vi.fn(async (buffer: Buffer) => ({ bytesRead: buffer.write(text) }));
    const close = vi.fn(async () => {});
    const rows = segmentSources([segment(0, 'claude')], '', fixture());
    const plan = await segmentPurgeTargets(rows, { ...purge,
      readIdentity: file => readPurgeIdentity(file, async () => ({ read, close })) });
    const target = { root: 'native', id: 's' };
    expect(plan).toEqual(reason ? { targets: [], skipped: [{ ...target, reason }] } : { targets: [target], skipped: [] });
    expect(read).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
  it.each([[42], [''], ['s', 42], ['', 's']])('删除身份存在无效编号即无法确认：%j（%#）', async (...ids) => {
    const text = ids.map(sessionId => JSON.stringify({ sessionId }) + '\n').join('');
    expect(await readPurgeIdentity('file', async () => ({
      read: async buffer => ({ bytesRead: buffer.write(text) }), close: async () => {},
    }))).toBeNull();
  });
  it('删除身份读取失败也关闭句柄', async () => {
    const close = vi.fn(async () => {});
    await expect(readPurgeIdentity('file', async () => ({ read: async () => { throw new Error('EIO'); }, close }))).rejects.toThrow('EIO');
    expect(close).toHaveBeenCalledOnce();
  });
  it('删除只读大文件头 64 KiB，越界身份不删除，不解析历史', async () => {
    const file = join(process.env.COSYEE_HOME!, 'purge-large.jsonl');
    const ports = fixture();
    ports.native.mockResolvedValue({ file, dir: '' });
    const rows = segmentSources([segment(0, 'claude')], '', ports);
    const line = '{"sessionId":"s"}\n';
    const large = JSON.stringify({ text: 'x'.repeat(2 ** 20) }) + '\n';
    for (const [text, expected] of [['{}\n' + line + large + 'bad\n', true], [large + line, false]] as const) {
      await writeFile(file, text);
      let bytes = 0;
      const readIdentity = (path: string) => readPurgeIdentity(path, async name => {
        const handle = await open(name, 'r');
        return { close: () => handle.close(), async read(buffer: Buffer) {
          const read = await handle.read(buffer);
          bytes += read.bytesRead;
          return read;
        } };
      });
      const plan = await segmentPurgeTargets(rows, { ...purge, readIdentity });
      expect(bytes).toBeGreaterThan(0);
      expect(bytes).toBeLessThanOrEqual(65536);
      expect(plan.targets.length).toBe(Number(expected));
      if (!expected) expect(plan.skipped[0]?.reason).toBe('unknown');
    }
    expect(ports.parsedHistory).not.toHaveBeenCalled();
  });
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
    expect(await segmentPurgeTargets(rows, purge)).toEqual({ targets: [
      { root: 'runtime', id: 's' }, { root: 'runtime', id: 's-1' }, { root: 'native', id: 'n2' },
    ], skipped: [] });
    expect((await rows[3]!.read()).status).toBe('unopened');
    expect(ports.runtime).toHaveBeenCalledTimes(2);
    expect(ports.native).toHaveBeenCalledOnce();
  });
  it('删除跳过两根错属、身份不明和共享原生，缺失不报错，身份明确可删', async () => {
    const ports = fixture();
    const rows = segmentSources([0,1,2,3,4,5,6].map(i => segment(i, i === 1 ? 'pi' : 'claude')), '', ports);
    const otherBindings = vi.fn(() => [{ ...segment(1, 'claude', 'n5'), sessionId: 'z' }]);
    const plan = await segmentPurgeTargets(rows, { otherBindings, readIdentity: async file => {
      if (file.endsWith('n3.jsonl')) throw new Error('无法读取');
      if (file.endsWith('n4.jsonl')) throw Object.assign(new Error(), { code: 'ENOENT' });
      if (file.endsWith('n2.jsonl')) return null;
      return file.endsWith('n6.jsonl') ? 'n6' : 'other';
    } });
    expect(plan.targets).toEqual([{ root: 'native', id: 'n6' }]);
    expect(plan.skipped.map(s => [s.id, s.reason])).toEqual([
      ['s', 'mismatch'], ['s-1', 'mismatch'], ['n2', 'unknown'], ['n3', 'unknown'], ['n5', 'shared'],
    ]);
    expect(otherBindings).toHaveBeenCalledWith('s');
  });
  it('定位时文件不存在，删除计划既不列目标也不列跳过项', async () => {
    const ports = fixture();
    ports.stat.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }));
    const rows = segmentSources([segment(0, 'pi')], '', ports);
    const readIdentity = vi.fn(purge.readIdentity);
    expect(await segmentPurgeTargets(rows, { ...purge, readIdentity })).toEqual({ targets: [], skipped: [] });
    expect(ports.stat).toHaveBeenCalledOnce();
    expect(readIdentity).not.toHaveBeenCalled();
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
    await expect(segmentPurgeTargets(rows, purge)).rejects.toThrow('文件编号不合法');
  });
  it('空文件、找不到和解析失败分开表示', async () => {
    const ports = fixture();
    ports.stat.mockResolvedValueOnce({ size: 0, mtimeMs: 1, dev: 1, ino: 0 })
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }));
    ports.parsedHistory.mockRejectedValueOnce(new Error('损坏'));
    const rows = segmentSources([0, 1, 2].map(i => segment(i, 'codex')), '', ports);
    for (const [i, status] of ['empty', 'missing', 'corrupt'].entries()) expect((await rows[i]!.read()).status).toBe(status);
  });
  it('并发读取同一物理文件，后完成解析的段不能抢走所有权', async () => {
    const ports = fixture();
    ports.stat.mockResolvedValue({ size: 42, mtimeMs: 1, dev: 1, ino: 123 });
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const rows = segmentSources([segment(0, 'pi'), segment(1, 'pi')], '', {
      ...ports, parsedHistory: async (_, s) => {
        if (s.seq === 0) {
          entered();
          await gate;
        }
        return ports.parsedHistory();
      },
    });
    const slow = rows[0]!.read();
    await started;
    const fast = await rows[1]!.read();
    release();
    expect(fast.status).toBe('ready');
    expect((await slow).status).toBe('duplicate');
    expect(ports.parsedHistory).toHaveBeenCalledTimes(2);
    const location = await rows[0]!.locate();
    if (location.status !== 'located') throw new Error('未定位同一物理文件');
    expect(rows.map(row => row.owns(location.key))).toEqual([false, true]);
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
