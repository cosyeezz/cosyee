import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CachePoint, PriceTable } from '@cosyee/shared';
import { Store } from '../engine/runtime/store.js';
import { cachePointFromEngineUsage } from '../engine/host/oneshotRunner.js';
import { BindingSegments, planBindingChange } from './bindingSegments.js';
import { aggregatePoints, readJsonlPoints, Transcripts } from './transcripts.js';
import { segmentUsage } from './segmentUsage.js';
import { segmentSources, type Segment } from './segmentSources.js';

function point(id: string, model?: string): CachePoint {
  return { id, model, input: 1_000_000, create: 0, read: 0, turn: 0, rate: 0 };
}
function table(input: number): PriceTable {
  return { source: 'builtin', fetchedAt: null, models: [{ id: 'gpt-5', label: 'shared', input,
    write5m: 0, write1h: 0, read: 0, output: 0 }] };
}
function result(points: CachePoint[], badLines = false, identityMatches = true) {
  return { points, badLines, identityMatches, projectionRequests: new Map<string, string>() };
}
function fixture() {
  const engines: Segment['engine'][] = ['claude', 'codex', 'claude'];
  const segments: Segment[] = engines.map((engine, seq) => ({ seq, engine, sessionId: 's', native: seq ? `n${seq}` : 's',
    firstTurn: seq ? `t${seq}` : null, requestId: `r${seq}` }));
  const readJsonlPoints = vi.fn(async (file: string, opts?: { skipProjection?: boolean }) => {
    if (file === '1') return result(opts?.skipProjection ? [point('legacy', 'gpt-5')] : [point('projected', 'gpt-5')]);
    return result([point(`native-${file}`, file === '0' ? undefined : 'gpt-5')]);
  });
  const ports = {
    readJsonlPoints, aggregatePoints, pricePoints: Transcripts.prototype['pricePoints'],
    prices: (engine: Segment['engine']) => table(engine === 'codex' ? 5 : 2),
  };
  const missing = new Set<string>();
  const locate = async (id: string) => missing.has(id) ? null : { file: id === 's' ? '0' : id.slice(-1), dir: '' };
  const sources = () => segmentSources(segments, '', {
    native: locate, runtime: locate, adapter: engine => ({ history: engine === 'claude' ? 'native' : 'runtime' }),
    stat: async () => ({ size: 1, mtimeMs: 1, dev: 0, ino: 0 }),
    parsedHistory: async () => { throw new Error('用量不应解析历史'); },
  });
  const data = { turns: ['t0', 't1', 'later', 't2'], runtime: [{ turnId: 'later', point: point('db', 'gpt-5') }],
    delegates: [{ points: [point('d')] }], translations: [point('tr')], nativeSubs: [point('sub')],
    context: { seq: 0, used: 20, window: 100 } };
  return { segments, ports, data, missing, run: () => segmentUsage(sources(), () => data, ports, async () => { throw new Error('不应走旧路径'); }) };
}

function stored(engine: 'pi' | 'claude') {
  const store = new Store(':memory:');
  const bindings = new BindingSegments(store['db']);
  const from = { engine: 'codex', native: 'thread', place: 'host', accountId: 'a' } as const;
  store.transaction(() => bindings.apply(planBindingChange({ sessionId: 's', from, target: { ...from, engine, native: null },
    seq: null, nativeMode: 'new', epoch: 'e', requestId: 'r', createdAt: 1, at: 2 })));
  const start = () => store.transaction(() => {
    store.start('s', { turnId: 't1', messageIds: ['m'], startedAt: 2, startedBy: 'message' });
    bindings.firstTurn('s', 1, 't1');
  });
  const bind = () => store.transaction(() => bindings.bindNative('s', 1, 'n1'));
  const usage = (requestId: string, turnId = 't1') => store.usage('s', turnId, {
    requestId, scope: 'main', model: 'gpt-5', input: 33, output: 5, cacheRead: 0, cacheWrite: 0, at: 3,
  });
  const { segments, ports, data, run } = fixture();
  const files = [0, 1].map(i => join(process.env.COSYEE_HOME!, `${crypto.randomUUID()}-${i}.jsonl`));
  function write(i: number, ids: (string | undefined)[], projected = false) {
    writeFileSync(files[i]!, ids.map(id => JSON.stringify({ type: 'assistant', v2Line: projected ? 1 : undefined,
      message: { id, model: 'gpt-5', usage: { input_tokens: 33, output_tokens: 5 } } })).join('\n') + '\n');
  }
  write(0, []);
  write(1, []);
  ports.readJsonlPoints.mockImplementation(async (name, opts) => result(await readJsonlPoints(files[Number(name)]!, opts)));
  function query() {
    segments.splice(0, segments.length, ...bindings.list(['s']));
    data.turns = store['db'].prepare("SELECT id FROM turns WHERE s='s' ORDER BY rowid").all().map(r => String(r.id));
    data.runtime = store['db'].prepare("SELECT t,data FROM usages WHERE s='s'").all().map(r => ({
      turnId: String(r.t), point: cachePointFromEngineUsage(JSON.parse(String(r.data)))!,
    }));
    return run();
  }
  return { store, start, bind, usage, write, query, ports };
}

describe('段用量', () => {
  it('Pi 已登记首轮，补号前后主用量、计价和完整状态一致，补号后投影不重计', async () => {
    const f = stored('pi');
    try {
      f.start();
      f.usage('pi:req');
      f.write(1, ['pi:req'], true);
      const before = await f.query();
      expect(before.main.total).toMatchObject({ requests: 1, input: 33, output: 5 });
      expect(before.segments[1]).toMatchObject({ status: 'complete', usage: { total: { input: 33 } } });
      expect(before.segments[1]!.cost.input).toBeCloseTo(0.000066, 8);
      expect(f.ports.readJsonlPoints.mock.calls.map(c => c[0])).toEqual(['0']);
      f.bind();
      expect(await f.query()).toEqual(before);
    } finally { f.store.close(); }
  });
  it('Claude 补号前有首轮即缺失，不拿运行库补算，补号后读原生正文', async () => {
    const f = stored('claude');
    try {
      f.start();
      expect((await f.query()).segments[1]?.status).toBe('missing');
      f.usage('db');
      expect((await f.query()).segments[1]).toMatchObject({ status: 'missing', usage: { total: { requests: 0 } } });
      f.write(1, ['native']);
      f.bind();
      expect((await f.query()).segments[1]).toMatchObject({ status: 'complete', usage: { total: { requests: 1 } } });
    } finally { f.store.close(); }
  });
  it('未补号无首轮无主用量是真空段，其他段有迟到点也不降级或读文件', async () => {
    const f = stored('pi');
    try {
      f.usage('late', 'removed');
      const value = await f.query();
      expect(value.segments[1]).toMatchObject({ status: 'complete', usage: { total: { requests: 0 } }, cost: { input: 0 } });
      expect(value.unassigned.total.input).toBe(33);
      expect(f.ports.readJsonlPoints.mock.calls.map(c => c[0])).toEqual(['0']);
    } finally { f.store.close(); }
  });
  it.each([['t1', 'gone'], ['gone', 't1'], ['t1', 't2']])('同号库点只计一次且优先归段：%s → %s', async (first, second) => {
    const { segments, data, ports, run } = fixture();
    segments[2]!.engine = 'pi';
    data.runtime = [first, second].map(turnId => ({ turnId, point: point('same') }));
    ports.readJsonlPoints.mockResolvedValue(result([]));
    const value = await run();
    expect(value.main.total.requests).toBe(1);
    expect(value.unassigned.total.requests).toBe(0);
    expect(value.segments.map(r => r.usage.total.requests)).toEqual([0, 1, 0]);
  });
  it('原生零段无首轮且未补号，已有所属库点则缺失而不补算', async () => {
    const { segments, data, run } = fixture();
    segments.splice(1);
    segments[0]!.native = null;
    data.runtime = [{ turnId: 't0', point: point('native') }];
    const value = await run();
    expect(value.segments[0]?.status).toBe('missing');
    expect(value.main.total.requests).toBe(0);
  });
  it('运行段未补号已开始，有未归段点时为部分', async () => {
    const f = stored('pi');
    try {
      f.start();
      f.usage('current');
      f.usage('late', 'removed');
      const value = await f.query();
      expect(value.segments[1]?.status).toBe('partial');
      expect(value.unassigned.total.requests).toBe(1);
    } finally { f.store.close(); }
  });
  it('原生正文忽略投影映射，按自身编号与库点去重', async () => {
    const { ports, run } = fixture();
    ports.readJsonlPoints.mockImplementation(async file => ({ ...result(file === '0' ? [point('db')] : []),
      projectionRequests: new Map([['db', 'other']]) }));
    expect((await run()).main.total.requests).toBe(1);
  });
  it('无段只调旧查询', async () => {
    const { data, ports } = fixture();
    const old = {};
    const load = vi.fn(() => data);
    expect(await segmentUsage([], load, ports, async () => old)).toBe(old);
    expect(load).not.toHaveBeenCalled();
    expect(ports.readJsonlPoints).not.toHaveBeenCalled();
  });
  it('坏行仅计可读点，身份不符仅计库记录，全坏不作零用量', async () => {
    const { run, ports } = fixture();
    ports.readJsonlPoints.mockResolvedValueOnce(result([], true))
      .mockResolvedValueOnce(result([point('wrong')], false, false)).mockResolvedValueOnce(result([point('ok')], true));
    const rows = (await run()).segments;
    expect(rows.map(r => r.status)).toEqual(['partial', 'partial', 'missing']);
    expect(rows.map(r => r.usage.total.requests)).toEqual([1, 1, 0]);
  });
  it('缺文件但有库记录标部分，读失败无记录标缺失', async () => {
    const { run, missing, ports } = fixture();
    missing.add('s-1');
    ports.readJsonlPoints.mockRejectedValueOnce(new Error());
    expect((await run()).segments.map(r => r.status)).toEqual(['complete', 'partial', 'missing']);
  });
  it('切回原引擎仍按回合保留中段费用，同名模型用各自价格表，旧段无模型不套新模型', async () => {
    const { run, ports } = fixture();
    const result = await run();
    expect(result.segments.map(s => s.cost.input)).toEqual([0, 10, 2]);
    expect(result.segments[0]?.unpriced).toBe(1);
    expect(result.segments[0]?.usage.models[0]?.model).toBe('unknown');
    expect(result.main.total.requests).toBe(4);
    expect(ports.readJsonlPoints).toHaveBeenCalledWith('1', { skipSidechain: true, skipProjection: true }, expect.objectContaining({ seq: 1 }));
  });
  it('三种引擎各自按实际模型计价，投影丢失仍有库用量', async () => {
    const { run, ports, segments, data, missing } = fixture();
    missing.add('s-1');
    segments[0]!.engine = 'codex';
    segments[1]!.engine = 'pi';
    segments[2]!.engine = 'agy';
    ports.prices = engine => {
      const price = table(engine === 'codex' ? 5 : engine === 'pi' ? 7 : 9);
      price.models[0]!.id = engine === 'codex' ? 'gpt-5' : engine === 'pi' ? 'gpt-5.1' : 'gpt-5.2';
      return price;
    };
    ports.readJsonlPoints.mockResolvedValueOnce(result([point('c', 'gpt-5.2')]))
      .mockResolvedValueOnce(result([point('a', 'gpt-5')]));
    data.runtime = [{ turnId: 'later', point: point('b', 'gpt-5.1') }];
    expect((await run()).segments.map(s => s.cost.input)).toEqual([5, 7, 9]);
  });
  it('回退后只剩迟到主用量时总数与 Transcripts.mainUsage 一致', async () => {
    const { segments, ports, data, run } = fixture();
    segments.splice(1);
    segments[0]!.engine = 'codex';
    data.turns = [];
    const file = join(process.env.COSYEE_HOME!, 'late-main.jsonl');
    writeFileSync(file, '{"type":"user","uuid":"m"}\n');
    const old = await new Transcripts().mainUsage(file, () => ({ points: data.runtime.map(r => r.point) }));
    ports.readJsonlPoints.mockResolvedValue(result([]));
    const usage = await run();
    expect(usage.main.total).toEqual(old.total);
    expect(usage.unassigned.total).toEqual(old.total);
    expect(usage.segments[0]?.status).toBe('missing');
  });
  it.each(['removed', 't0', 't1'])('Claude 原生文件与运行库同号只计一次，不遗留未归段或降级：%s', async turnId => {
    const { data, segments, run, ports } = fixture();
    segments.splice(2);
    const file = join(process.env.COSYEE_HOME!, `native-${turnId}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: 'assistant', sessionId: 's',
      message: { id: 'same', model: 'm', usage: { input_tokens: 33, output_tokens: 5 } } }) + '\n');
    data.runtime = [{ turnId, point: { ...point('same'), input: 33, output: 5 } }];
    ports.readJsonlPoints.mockImplementation(async (name, opts) => result(name === '0' ? await readJsonlPoints(file, opts) : []));
    const usage = await run();
    expect(usage.main.total).toMatchObject({ requests: 1, input: 33, output: 5 });
    expect(usage.unassigned.total.requests).toBe(0);
    expect(usage.segments.map(r => r.status)).toEqual(['complete', 'complete']);
  });
  it('跨文件相同主请求只计一次，不同编号即使数值相同也分别计入', async () => {
    const { run, data, ports } = fixture();
    data.runtime = [];
    ports.readJsonlPoints.mockImplementation(async name => result([point('same'), point(`request-${name}`)]));
    expect((await run()).main.total.requests).toBe(4);
  });
  it.each(['claude', 'pi'] as const)('显式 #42 与运行库同号只计一次：%s', async engine => {
    const f = stored(engine);
    try {
      f.start();
      f.bind();
      f.usage('#42', engine === 'claude' ? 'removed' : 't1');
      f.write(1, ['#42']);
      const value = await f.query();
      expect(value.main.total).toMatchObject({ requests: 1, input: 33 });
      expect(value.unassigned.total.requests).toBe(0);
      expect(value.segments[1]?.status).toBe('complete');
    } finally { f.store.close(); }
  });
  it('不同文件的无编号记录分别计入，同文件显式 #0 不与匿名占位合并，缓存命中仍保留区别', async () => {
    const f = stored('claude');
    try {
      f.start();
      f.bind();
      f.write(0, [undefined, '#0']);
      f.write(1, ['#0', undefined]);
      for (let i = 0; i < 2; i++) {
        const value = await f.query();
        expect(value.segments.map(r => r.usage.total.requests)).toEqual([1, 2]);
        expect(value.main.total.requests).toBe(3);
      }
    } finally { f.store.close(); }
  });
  it('跨文件显式同号归最新匹配段，只按该段价表计费', async () => {
    const f = stored('claude');
    try {
      f.start();
      f.bind();
      f.write(0, ['#42']);
      f.write(1, ['#42']);
      const value = await f.query();
      expect(value.segments.map(r => r.usage.total.requests)).toEqual([0, 1]);
      expect(value.segments[0]?.cost.input).toBe(0);
      expect(value.segments[1]!.cost.input).toBeCloseTo(0.000066, 8);
    } finally { f.store.close(); }
  });
  it('独立投影 110、运行库 10 与未归段 3 共存，同请求只计一次', async () => {
    const { run, data, segments, ports } = fixture();
    segments[0]!.engine = segments[2]!.engine = 'codex';
    data.runtime = [{ turnId: 'later', point: { ...point('db'), input: 10 } }, { turnId: 'removed', point: { ...point('late'), input: 3 } }];
    const files = ['legacy', 'db', 'late'].map((id, i) => {
      const path = join(process.env.COSYEE_HOME!, `projection-${i}.jsonl`);
      writeFileSync(path, JSON.stringify({ type: 'assistant', v2Line: 1, sessionId: 's',
        message: { id, model: 'm', usage: { input_tokens: [110, 10, 3][i], output_tokens: 0 } } }) + '\n');
      return path;
    });
    ports.readJsonlPoints.mockImplementation(async (file, opts) => result(await readJsonlPoints(files[Number(file)]!, opts)));
    const usage = await run();
    expect(usage.main.total.input).toBe(123);
    expect(usage.unassigned.total.input).toBe(3);
    expect(usage.segments.map(r => r.status)).toEqual(['partial','partial','missing']);
  });
  it('投影随机消息号与迟到请求号不同，按请求证据排除副本，保留同回合其他请求', async () => {
    const { run, data, segments, ports } = fixture();
    segments.splice(1);
    segments[0]!.engine = 'codex';
    const db = new Store(':memory:');
    try {
      const record = { sessionId: 's', cwd: '' } as Parameters<Store['frame']>[0];
      // 接线方必须在写帧时保留对应关系，不能仅凭同回合或同 token 数认领。
      const projectionRequests = new Map<string, string>();
      for (const [i, request] of ['codex:thread:turn:9','codex:thread:turn:10'].entries()) {
        const id = `msg_${i + 1}`;
        db.frame(record, 'removed', { type: 'assistant', uuid: `frame${i}`, message: { id } }, 1);
        projectionRequests.set(id, request);
      }
      expect(db.turnFrames('s', 'removed')).toHaveLength(2);
      data.runtime = [{ turnId: 'removed', point: point('codex:thread:turn:10') }];
      ports.readJsonlPoints.mockImplementation(async (_, opts) => ({ ...result(opts?.skipProjection ? [] : [point('msg_1'), point('msg_2')]), projectionRequests }));
      const usage = await run();
      expect(usage.main.total.requests).toBe(2);
      expect(usage.segments[0]?.usage.total.requests).toBe(1);
    } finally { db.close(); }
  });
  it('迟到主用量计入合计并单列，运行段按剩余点降级', async () => {
    const { run, data, segments, ports } = fixture();
    segments[2]!.engine = 'pi';
    data.runtime.push({ turnId: 'removed', point: point('late') });
    ports.readJsonlPoints.mockImplementation(async file => result(file === '0' ? [point('native')] : []));
    const usage = await run();
    expect(usage.main.total).toEqual(aggregatePoints([point('native'), point('db'), point('late')]).total);
    expect(usage.unassigned.total.requests).toBe(1);
    expect(usage.segments.map(r => r.status)).toEqual(['complete', 'partial', 'missing']);
    expect(ports.readJsonlPoints).toHaveBeenCalledWith('2', { skipSidechain: true, skipProjection: false }, expect.anything());
  });
  it('重复文件与历史一致归最新匹配段，错属新段不抢占', async () => {
    const { run, segments, ports } = fixture();
    segments[2]!.native = 's';
    const rows = (await run()).segments;
    expect(rows[0]).toMatchObject({ status: 'missing', usage: { total: { requests: 0 } } });
    expect(rows[2]?.status).toBe('complete');
    expect(ports.readJsonlPoints).toHaveBeenCalledTimes(2);
    ports.readJsonlPoints.mockResolvedValueOnce(result([], false, false));
    expect((await run()).segments.map(r => r.status)).toEqual(['complete', 'complete', 'missing']);
  });
  it('原生段只读原始用量，投影段相同请求以库为准', async () => {
    const { run, data } = fixture();
    data.runtime.push({ turnId: 't0', point: point('native-copy') }, { turnId: 't1', point: point('legacy', 'gpt-5') });
    expect((await run()).main.total.requests).toBe(4);
  });
  it('委派、翻译、原生子代理在会话层合并一次', async () => {
    expect((await fixture().run()).subs.total.requests).toBe(3);
  });
  it('无引擎库记录保留投影，积分不算未知价，查不到价格保持未知', async () => {
    const { run, ports, data } = fixture();
    data.runtime = [];
    ports.readJsonlPoints.mockResolvedValueOnce(result([{ ...point('cr'), input: 0, credits: 3 }, point('x', 'no-price')]));
    const usage = await run();
    expect(usage.segments[2]).toMatchObject({ credits: 3, unpriced: 1 });
    expect(ports.readJsonlPoints).toHaveBeenCalledWith('1', { skipSidechain: true, skipProjection: false }, expect.objectContaining({ seq: 1 }));
  });
  it('未打开的活动段不读文件、不计费、不继承旧段上下文', async () => {
    const { segments, run, ports, data } = fixture();
    segments[2]!.native = segments[2]!.firstTurn = null;
    data.turns.pop();
    data.context.seq = 1;
    const result = await run();
    expect(result.segments[2]).toMatchObject({ usage: { total: { requests: 0, input: 0 } }, cost: { input: 0 }, credits: 0 });
    expect(result.main.total.requests).toBe(3);
    expect(result.context).toBeUndefined();
    expect(ports.readJsonlPoints.mock.calls.map(c => c[0])).toEqual(['1', '0']);
    data.context.seq = 2;
    expect((await run()).context).toBeUndefined();
  });
  it('同引擎也不能复用旧段上下文', async () => {
    const { segments, run, data } = fixture();
    expect((await run()).context).toBeUndefined();
    data.context.seq = 2;
    expect((await run()).context?.used).toBe(20);
    segments[2]!.native = null;
    expect((await run()).context).toBeUndefined();
  });
});
