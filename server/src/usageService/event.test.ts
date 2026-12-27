import { expect, it } from 'vitest';
import type { LedgerRequest, UnknownAmount } from '../ledger/sink.js';
import { resolveDelegateRequestId } from '../ledger/collect/delegate.js';
import { LegacyFixture } from './legacy.fixture.ts';
import { aliases, factOf, toEvent, toFact, type Fact } from './event.ts';
import { valid } from './ledger.ts';
import { differences, merge, rank, same } from './merge.ts';
import { random, row } from './official.fixture.ts';
import { authority, type UsageEvent } from './v1.ts';

const parts = ['input', 'write', 'read', 'output', 'reasoning'] as const satisfies readonly UnknownAmount[];
for (const [backend, missing] of [
  ['claude', []], ['agy', []], ['codex', ['write']], ['pi', ['reasoning']],
  ['codebuddy', []], ['dsh', []], ['kirocli', parts],
] as const) {
  it(`${backend}：仅有积分的旧请求保留未知量，有实数则不标未知`, () => {
    const zero = row({ backend, input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0, credits: 1 });
    expect(toFact(zero).unknown).toEqual(missing);
    expect(toFact({ ...zero, create1h: 1, reasoning: 1 }).unknown).toEqual([]);
  });
}
it('委派请求号只给会话内编号加前缀，已有完整编号不重复加', () => {
  expect(resolveDelegateRequestId('claude', 'p', 's')).toBe('p');
  for (const backend of ['agy', 'codex', 'pi', 'codebuddy', 'dsh', 'kirocli'] as const) {
    expect(resolveDelegateRequestId(backend, 'p', 's')).toBe(`${backend}:s:p`);
    expect(resolveDelegateRequestId(backend, 'full:p', 's')).toBe('full:p');
  }
});
const fold = (...rows: LedgerRequest[]) => rows.map(toFact).reduce<Fact | undefined>(merge, undefined)!;

/** 与账本受理时的质量等级同一算法：后来的版本不得低于之前的。 */
function quality(e: UsageEvent) {
  return e.actual ? 4 : Math.max(0, ...Object.values(e.measures).map(m => ['unknown', 'estimated', 'allocated', 'derived', 'reported'].indexOf(m.quality)));
}

function sample(r: ReturnType<typeof random>, wide: boolean): LedgerRequest {
  const blank = wide && r.next() < 0.3;
  const n = () => blank ? 0 : r.pick([0, 0, 1, 7, 90, 12_345]);
  const estimated = r.next() < 0.4;
  return row({
    backend: r.pick(['claude']), layer: r.pick(['main', 'native', 'delegate']),
    agent: r.pick([null, 'reviewer', '代码 复核']), toolUseId: r.pick([null, 'tool_1']),
    model: r.pick([null, 'claude-opus-5-5', 'other']), effort: r.pick([null, 'low', 'high']),
    input: n(), create5m: n(), create1h: n(), read: n(), output: n(), reasoning: n(),
    fast: r.next() < 0.3, usGeo: r.next() < 0.3, estimated, allocated: estimated && r.next() < 0.5,
    ...(r.next() < 0.3 && { credits: r.pick([0, 0.25, 3]) }),
    ...(wide && {
      final: r.pick([undefined, false, true]),
      credits: r.pick([undefined, 0, 0.25, 3]), usd: r.pick([undefined, 0, 0.5, 2, 1e8]),
      unknown: blank || r.next() < 0.2 ? parts : parts.filter(() => r.next() < 0.3),
    }),
  });
}

it('请求与账本事件互相还原，任意上报顺序质量都不倒退、归属不变、重放不变', () => {
  const r = random(20261222);
  for (let round = 0; round < 3000; round++) {
    const accountKind = r.pick(['subscription', 'api', 'kiro'] as const);
    let fact: Fact | undefined, event: UsageEvent | undefined;
    for (let i = 0, size = 1 + r.int(5); i < size; i++) {
      const next = toFact({ ...sample(r, true), accountKind });
      const merged: Fact = merge(fact, next), current = toEvent(merged, i + 1);
      expect(valid(current)).toBe(true);
      expect(factOf(current)).toEqual(merged);
      expect(same(merge(merged, next), merged)).toBe(true);
      if (event) {
        expect(quality(current), JSON.stringify([fact, next])).toBeGreaterThanOrEqual(quality(event));
        expect(authority(current)).toBe(authority(event));
      }
      if (fact) expect(rank(merged)).toBeGreaterThanOrEqual(Math.min(rank(fact), rank(next)));
      fact = merged;
      event = current;
    }
  }
});

it('什么量都没报的后到时，名称、归类和计价口径都不改，只补空', () => {
  const blank = { input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0, unknown: parts,
    layer: 'native', fast: false, usGeo: false, model: 'other', agent: 'other', effort: 'high', toolUseId: 'tool_2' } as const;
  const kept = { layer: 'main', fast: true, usGeo: true, model: 'claude-opus-5-5', agent: 'reviewer', effort: 'low', output: 9 } as const;
  for (const final of [undefined, true]) {
    expect(fold(row({ ...kept, toolUseId: null }), row({ ...blank, final }))).toMatchObject({ ...kept, toolUseId: 'tool_2' });
  }
});

it('同一请求的几次上报整组重放，用量、积分和实际花费都不变', () => {
  const r = random(11);
  for (let round = 0; round < 3000; round++) {
    const kinds = ['subscription', 'api', 'kiro'] as const, same = r.pick(kinds), mixed = r.next() < 0.3;
    const group = Array.from({ length: 2 + r.int(3) }, () => toFact({ ...sample(r, true), accountKind: mixed ? r.pick(kinds) : same }));
    const once = group.reduce<Fact | undefined>(merge, undefined)!, again = group.reduce<Fact>(merge, once);
    expect(differences(again, once), JSON.stringify(group)).toEqual([]);
    expect(toEvent(again, 1).actual).toEqual(toEvent(once, 1).actual);
  }
});

it('没有最终值标志、等级不倒退时，合并结果与旧账本逐字段相同', () => {
  const r = random(7);
  const store = new LegacyFixture({ path: ':memory:' });
  const expected = new Map<string, Fact>();
  try {
    for (let i = 0; i < 1500; i++) {
      const reports = Array.from({ length: 1 + r.int(5) }, () => ({ ...sample(r, false), id: `m${i}` }))
        .sort((a, b) => rank(toFact(a)) - rank(toFact(b)));
      // 积分只在同为估算或同为精确时与旧账本一样取较大值。
      const levels = new Set(reports.map(next => rank(toFact(next))));
      if (levels.size > 1 || levels.has(1)) for (const next of reports) delete next.credits;
      for (const next of reports) {
        store.record(next);
        expected.set(next.id, merge(expected.get(next.id), toFact(next)));
      }
    }
    store.flush();
    const old = store.queryRequests();
    expect(old).toHaveLength(1500);
    for (const saved of old) expect(differences(toFact(saved), expected.get(saved.id)!), saved.id).toEqual([]);
  } finally { store.close(); }
});

it.each([
  ['临时估算之间取较大值', [{ estimated: true, input: 9, output: 1 }, { estimated: true, input: 3, output: 5 }], { input: 9, output: 5, estimated: true }],
  ['分摊替换临时估算', [{ estimated: true, input: 9 }, { estimated: true, allocated: true, input: 3 }], { input: 3, allocated: true }],
  ['后到的分摊替换先到的', [{ estimated: true, allocated: true, input: 9 }, { estimated: true, allocated: true, input: 3 }], { input: 3 }],
  ['迟到的临时估算不改分摊', [{ estimated: true, allocated: true, input: 3 }, { estimated: true, input: 9 }], { input: 3, allocated: true }],
  ['精确替换估算，可以下修', [{ estimated: true, input: 9 }, { input: 3 }], { input: 3, estimated: false }],
  ['流式中间值取较大值', [{ final: false, output: 9 }, { final: false, output: 3 }], { output: 9, final: false }],
  ['只有中间值也照常入账', [{ final: false, output: 9 }], { output: 9, final: false }],
  ['最终值可以下修', [{ final: false, output: 9 }, { final: true, output: 3 }], { output: 3, final: true }],
  ['后到的最终值覆盖先到的', [{ final: true, output: 9 }, { final: true, output: 3 }], { output: 3 }],
  ['最终值之后的中间值忽略', [{ final: true, output: 3 }, { final: false, output: 9, fast: true }], { output: 3, fast: false, final: true }],
  ['估算不能覆盖最终值', [{ final: true, output: 3 }, { estimated: true, output: 9 }], { output: 3, estimated: false }],
  ['归属和时间以首次为准', [{ account: 'a', session: 's1', at: 5000 }, { account: 'b', session: 's2', at: 6000 }], { account: 'a', session: 's1', at: 5000 }],
  ['名称后到补空', [{ agent: null, model: null }, { agent: '复核', model: 'x' }, { agent: null, model: null }], { agent: '复核', model: 'x' }],
  ['最终值的积分可以下修', [{ credits: 3 }, { final: true, credits: 2 }], { credits: 2 }],
  ['最终值的积分可以下修到 0', [{ credits: 3 }, { final: true, credits: 0 }], { credits: 0 }],
  ['最终值没报积分时保留之前的', [{ credits: 3 }, { final: true }], { credits: 3, final: true }],
  ['积分取较大值', [{ credits: 2 }, { credits: 1 }], { credits: 2 }],
  ['估算的积分不能盖过精确的', [{ credits: 1 }, { estimated: true, credits: 5 }], { credits: 1 }],
  ['精确的积分替换估算的，可以下修', [{ estimated: true, credits: 5 }, { credits: 1 }], { credits: 1 }],
  ['估算的美元不能盖过精确的', [{ accountKind: 'api', usd: 1 }, { accountKind: 'api', estimated: true, usd: 10 }], { usd: 1, estimated: false }],
  ['等级低的后到时不改归类和计价口径，只补空', [{ layer: 'main', agent: null, model: 'x' },
    { estimated: true, layer: 'native', fast: true, usGeo: true, agent: '复核', model: 'y' }],
    { layer: 'main', fast: false, usGeo: false, agent: '复核', model: 'x' }],
  ['什么都没报的上报不改归类和计价口径', [{ fast: true }, { layer: 'native', unknown: parts, input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 }],
    { layer: 'main', fast: true }],
  ['什么都没报的上报不清掉已有量', [{ output: 9 }, { final: true, unknown: parts, input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 }], { output: 9, input: 10, unknown: [] }],
  ['一方没报的量用另一方的', [{ output: 9 }, { final: true, output: 0, unknown: ['output'], input: 3 }], { output: 9, input: 3, unknown: [] }],
] as [string, Partial<LedgerRequest>[], Partial<Fact>][])('%s', (_, reports, expected) => {
  expect(fold(...reports.map(row))).toMatchObject(expected);
});

it('引擎不报的量记为未知，不写成 0；报了数就不是未知', () => {
  const none = { input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 };
  const measures = (patch: Partial<LedgerRequest>) => toEvent(toFact(row(patch)), 1).measures;
  expect(measures({ backend: 'codex', create5m: 0, create1h: 0 })).toMatchObject({
    write: { value: null, quality: 'unknown' }, write5m: { value: null }, write1h: { value: null }, input: { value: 50 },
  });
  expect(measures({ backend: 'codex' }).write).toEqual({ value: 50, quality: 'reported' });
  expect(measures({ backend: 'pi', reasoning: 0 }).reasoning).toEqual({ value: null, quality: 'unknown' });
  const kiro = measures({ backend: 'kirocli', ...none, credits: 0.125 });
  expect(kiro.credits).toEqual({ value: 0.125, quality: 'reported' });
  expect(Object.entries(kiro).filter(([name]) => name !== 'credits').every(([, m]) => m!.value === null)).toBe(true);
  expect(measures({ unknown: ['output', 'read'], output: 0 })).toMatchObject({ output: { value: null }, read: { value: 40 } });
  expect(measures(none).output).toEqual({ value: 0, quality: 'reported' });
});

it('只有 API 账号的精确美元算实际花费，订阅和估算只作参考', () => {
  const event = (patch: Partial<LedgerRequest>) => toEvent(toFact(row({ usd: 0.5, ...patch })), 1);
  expect(event({ accountKind: 'api' }).actual).toEqual({ amount: '0.500000000', currency: 'USD' });
  expect(event({}).actual).toBeUndefined();
  expect(event({}).raw.usd).toBe(0.5);
  expect(event({ accountKind: 'api', estimated: true }).actual).toBeUndefined();
  // 估算来的美元不能随后补成实际花费。
  const fact = fold(row({ accountKind: 'api', estimated: true, usd: 9 }), row({ accountKind: 'api' }));
  expect(fact.usd).toBeUndefined();
  expect(toEvent(fact, 2).actual).toBeUndefined();
  // 放不下的数不算，也不挡住后面正常的。
  expect(event({ accountKind: 'api', usd: 1e8 })).toMatchObject({ raw: {} });
  expect(fold(row({ accountKind: 'api', usd: 1e8 }), row({ accountKind: 'api', usd: 2 })).usd).toBe(2);
});

it('不合规的标识存摘要且互不相同，中文子代理名原样保留', () => {
  const raw = row({ id: 'a b', account: 'x@y z', session: '会话', agent: '代码 复核', toolUseId: 'sk-secret', model: '中文模型', effort: 'very high' });
  const fact = toFact(raw);
  expect(fact.agent).toBe('代码 复核');
  // 像密钥的不留原文。
  expect(aliases(raw, fact)).toEqual([[fact.id, 'a b'], [fact.account, 'x@y z'], [fact.session, '会话'], [fact.toolUseId, null],
    [fact.model, '中文模型'], [fact.effort, 'very high']]);
  expect(aliases(row(), toFact(row()))).toEqual([]);
  for (const text of ['key sk-abc', 'Bearer x', 'x'.repeat(2000)]) expect(aliases(row({ session: text }), toFact(row({ session: text })))[0][1]).toBeNull();
  expect(aliases(row({ session: 'task-1 号' }), toFact(row({ session: 'task-1 号' })))[0][1]).toBe('task-1 号');
  expect(valid(toEvent(fact, 1))).toBe(true);
  for (const value of [fact.id, fact.account, fact.session, fact.toolUseId, fact.model, fact.effort]) expect(value).toMatch(/^hashed:[a-f0-9]{64}$/);
  expect(toFact(row({ id: fact.id })).id).not.toBe(fact.id);
  expect(toFact(row({ account: '' })).account).toBe('');
  expect(factOf(toEvent(toFact(row({ account: '' })), 1))!.account).toBe('');
});
