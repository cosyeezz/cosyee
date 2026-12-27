import { randomUUID } from 'node:crypto';
import { pushCachePoint, type CachePoint } from '@cosyee/shared';
import { describe, expect, it } from 'vitest';
import { AgyUsage } from './usage.js';

const totals = (input: number, output: number, read = 0, thought = 0) => ({ inputTokens: input, outputTokens: output,
  cachedReadTokens: read, cachedWriteTokens: 0, thoughtTokens: thought, totalTokens: input + output + read });
const frame = (used: number, ...t: Parameters<typeof totals>) => ({ sessionUpdate: 'usage_update', used, size: 1000,
  _meta: { antigravity: { turnUsage: totals(...t) } } });
const response = (...t: Parameters<typeof totals>) => ({ type: 'prompt_response', usage: totals(...t) });
const turn = () => new AgyUsage({ sessionId: randomUUID(), turnId: 't' });
const brief = (points: ReturnType<AgyUsage['push']>) => points.map(p => [p.id.split(':').at(-1), p.input, p.output, p.read, !!p.estimated]);

it('累计用量相减得到每次请求的精确值，轮末合计对得上就不再产出', () => {
  const m = turn();
  expect(brief(m.push({ sessionUpdate: 'usage_update', used: 0, size: 1000 }))).toEqual([]);
  expect(brief(m.push(frame(105, 100, 5, 0, 2)))).toEqual([['1', 100, 5, 0, false]]);
  expect(brief(m.push(frame(260, 150, 15, 200, 5)))).toEqual([['2', 50, 10, 200, false]]);
  expect(brief(m.push(frame(260, 150, 15, 200, 5)))).toEqual([]);
  expect(brief(m.push(response(150, 15, 200, 5)))).toEqual([]);
});

it('累计变小按新的起点算，轮末差额只补一次', () => {
  const m = turn();
  m.push(frame(105, 100, 5));
  expect(brief(m.push(frame(45, 40, 5)))).toEqual([['2', 40, 5, 0, false]]);
  expect(brief(m.push(response(170, 12)))).toEqual([['3', 30, 2, 0, false]]);
  expect(brief(m.push(response(170, 12)))).toEqual([]);
});

it('旧帧与新帧混在一轮时，合计先扣掉精确部分，剩余归旧帧', () => {
  const m = turn();
  const old = m.push({ sessionUpdate: 'usage_update', used: 60, size: 1000 });
  expect(old[0]?.estimated).toBe(true);
  m.push(frame(105, 100, 5));
  const last = m.push(response(160, 8));
  expect(last.map(p => p.id)).toEqual([old[0].id]);
  expect(brief(last)).toEqual([['1', 60, 3, 0, false]]);
});

describe('AgyUsage', () => {
  it('按 acp-trace.jsonl 实测数字验证两轮分摊、tools 归属与单次请求去 estimated', () => {
    const cache: CachePoint[] = [];

    // ── 第一轮：两次请求（used 10273、11198），合计 input 12865 / output 692 / cachedRead 7914 / cachedWrite 0 ──
    const t1 = new AgyUsage({ sessionId: 'sess_1', turnId: 't1', model: 'gemini-4-neon-high' });

    // 轮初 used: 0 跳过，但记录窗口 size
    expect(t1.push({ sessionUpdate: 'usage_update', used: 0, size: 1048576 })).toEqual([]);
    expect(t1.window()).toBe(1048576);

    // 第一次请求结束：先到 usage_update(10273)
    const r1Init = t1.push({ sessionUpdate: 'usage_update', used: 10273, size: 1048576 });
    expect(r1Init).toHaveLength(1);
    expect(r1Init[0]).toMatchObject({ input: 10273, create: 0, read: 0, output: 0, rate: 0, estimated: true, model: 'gemini-4-neon-high', turn: 0 });
    for (const p of r1Init) pushCachePoint(cache, p);

    // 紧接着两个 tool_call 归属到第一次请求
    const r1Tool1 = t1.push({ sessionUpdate: 'tool_call', toolCallId: 'call_17226190870861409422' });
    const r1Tool2 = t1.push({ sessionUpdate: 'tool_call', toolCallId: 'call_17226190870861409213' });
    expect(r1Tool1).toHaveLength(1);
    expect(r1Tool2).toHaveLength(1);
    expect(r1Tool2[0]!.id).toBe(r1Init[0]!.id);
    expect(r1Tool2[0]!.tools).toEqual(['call_17226190870861409422', 'call_17226190870861409213']);
    for (const p of [...r1Tool1, ...r1Tool2]) pushCachePoint(cache, p);

    // 第二次请求结束：usage_update(11198)
    const r2Init = t1.push({ sessionUpdate: 'usage_update', used: 11198, size: 1048576 });
    expect(r2Init).toHaveLength(1);
    expect(r2Init[0]!.id).not.toBe(r1Init[0]!.id);
    expect(r2Init[0]!.tools).toBeUndefined();
    for (const p of r2Init) pushCachePoint(cache, p);

    // PromptResponse 到达：按前缀先验分摊，整数化总和严格等于合计，保留 estimated: true
    const t1Final = t1.push({
      type: 'prompt_response',
      usage: { inputTokens: 12865, outputTokens: 692, cachedReadTokens: 7914, cachedWriteTokens: 0, thoughtTokens: 305, totalTokens: 21471 },
    });
    expect(t1Final).toHaveLength(2);
    expect(t1Final[0]!.id).toBe(r1Init[0]!.id);
    expect(t1Final[1]!.id).toBe(r2Init[0]!.id);
    expect(t1Final[0]!.estimated).toBe(true);
    expect(t1Final[1]!.estimated).toBe(true);
    expect(t1Final[0]!.tools).toEqual(['call_17226190870861409422', 'call_17226190870861409213']);
    expect(t1Final[1]!.tools).toBeUndefined();
    // 整数且各项之和严格等于本轮合计
    expect(t1Final[0]!.input + t1Final[1]!.input).toBe(12865);
    expect(t1Final[0]!.read + t1Final[1]!.read).toBe(7914);
    expect(t1Final[0]!.create + t1Final[1]!.create).toBe(0);
    expect((t1Final[0]!.output ?? 0) + (t1Final[1]!.output ?? 0)).toBe(692);
    expect(Number.isInteger(t1Final[0]!.input) && Number.isInteger(t1Final[1]!.input)).toBe(true);
    for (const p of t1Final) pushCachePoint(cache, p);

    // ── 第二轮：单次请求（used 11341），合计 input 2514 / output 68 / cachedRead 8759 / cachedWrite 0 ──
    const t2 = new AgyUsage({ sessionId: 'sess_1', turnId: 't2', model: 'gemini-4-neon-high' });
    const r3Init = t2.push({ sessionUpdate: 'usage_update', used: 11341, size: 1048576 });
    expect(r3Init).toHaveLength(1);
    expect(r3Init[0]!.estimated).toBe(true);
    for (const p of r3Init) pushCachePoint(cache, p);

    const t2Final = t2.push({
      type: 'prompt_response',
      usage: { inputTokens: 2514, outputTokens: 68, cachedReadTokens: 8759, cachedWriteTokens: 0, thoughtTokens: 16, totalTokens: 11341 },
    });
    expect(t2Final).toHaveLength(1);
    expect(t2Final[0]!.id).toBe(r3Init[0]!.id);
    expect(t2Final[0]!.estimated).toBeUndefined();
    expect(t2Final[0]).toEqual({
      id: r3Init[0]!.id,
      turn: 0,
      input: 2514,
      create: 0,
      read: 8759,
      rate: (8759 / (2514 + 8759)) * 100,
      output: 68,
      at: expect.any(Number),
      model: 'gemini-4-neon-high',
    });
    for (const p of t2Final) pushCachePoint(cache, p);

    // 通过前端 pushCachePoint 归约后一共 3 个点，第二轮的 estimated 已被清除
    expect(cache).toHaveLength(3);
    expect(cache[2]!.estimated).toBeUndefined();
    expect(cache[2]!.read).toBe(8759);
  });
});

describe('AgyUsage 多次请求按前缀缓存规律拆分', () => {
  const final = (a: AgyUsage, usage: Record<string, number>) => a.push({ type: 'prompt_response', usage });
  const sum = (ps: CachePoint[], k: 'input' | 'read' | 'create' | 'output') => ps.reduce((s, p) => s + (p[k] ?? 0), 0);

  it('会话首轮：缓存读落在后续请求上，首次请求不命中（不再按 used 平摊成同一命中率）', () => {
    const a = new AgyUsage({ sessionId: 'prefix_1', turnId: 't1', prevTurnLastUsed: null });
    a.push({ sessionUpdate: 'usage_update', used: 10273, size: 1048576 });
    a.push({ sessionUpdate: 'usage_update', used: 11198, size: 1048576 });
    const ps = final(a, { inputTokens: 12865, outputTokens: 692, cachedReadTokens: 7914, cachedWriteTokens: 0, thoughtTokens: 305, totalTokens: 21471 });
    expect(ps).toHaveLength(2);
    expect(ps[0]!.read).toBe(0);
    expect(ps[1]!.read).toBe(7914);
    expect(ps[0]!.output).toBe(346);
    expect(ps[1]!.output).toBe(346);
    // 各点总量与 usage_update 一致
    expect(ps[0]!.input + ps[0]!.read + ps[0]!.output!).toBe(10273);
    expect(ps[1]!.input + ps[1]!.read + ps[1]!.output!).toBe(11198);
    expect(sum(ps, 'input')).toBe(12865);
    expect(ps.every((p) => p.estimated === true && p.allocated === true)).toBe(true);
  });

  it('轮内临时点（PromptResponse 前）按前缀先验给缓存读，不再一律 0% 命中', () => {
    const a = new AgyUsage({ sessionId: 'prefix_live', turnId: 't2', prevTurnLastUsed: 17000 });
    const [p1] = a.push({ sessionUpdate: 'usage_update', used: 17300 });
    const [p2] = a.push({ sessionUpdate: 'usage_update', used: 17600 });
    expect(p1).toMatchObject({ input: 300, read: 17000, estimated: true });
    expect(p2).toMatchObject({ input: 300, read: 17300, estimated: true });
    expect(p2!.rate).toBeGreaterThan(95);
    const b = new AgyUsage({ sessionId: 'prefix_live2', turnId: 't1', prevTurnLastUsed: null });
    const [q1] = b.push({ sessionUpdate: 'usage_update', used: 10273 });
    const [q2] = b.push({ sessionUpdate: 'usage_update', used: 11198 });
    expect(q1).toMatchObject({ input: 10273, read: 0 });
    expect(q2).toMatchObject({ input: 925, read: 10273 });
  });

  it('续轮：首次请求以上一轮最后一次总量为先验命中', () => {
    const a = new AgyUsage({ sessionId: 'prefix_2', turnId: 't2', prevTurnLastUsed: 17000 });
    a.push({ sessionUpdate: 'usage_update', used: 17300 });
    a.push({ sessionUpdate: 'usage_update', used: 17600 });
    const ps = final(a, { inputTokens: 3900, outputTokens: 200, cachedReadTokens: 30800, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 34900 });
    expect(ps[0]!.read + ps[1]!.read).toBe(30800);
    expect(ps[0]!.read).toBeGreaterThan(15000);
    expect(ps[1]!.read).toBeGreaterThan(15000);
    expect(sum(ps, 'input')).toBe(3900);
    expect(sum(ps, 'output')).toBe(200);
  });

  it('合计读超过先验（系统提示词跨会话命中）时多出的部分按剩余容量补给，各项和严格等于合计', () => {
    const a = new AgyUsage({ sessionId: 'prefix_3', turnId: 't1', prevTurnLastUsed: null });
    a.push({ sessionUpdate: 'usage_update', used: 17144 });
    a.push({ sessionUpdate: 'usage_update', used: 17262 });
    const ps = final(a, { inputTokens: 4214, outputTokens: 100, cachedReadTokens: 30092, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 34406 });
    expect(ps[0]!.read).toBeGreaterThan(12000);
    expect(ps[1]!.read).toBeGreaterThan(ps[0]!.read);
    expect(sum(ps, 'read')).toBe(30092);
    expect(sum(ps, 'input')).toBe(4214);
    expect(ps.every((p) => p.input >= 0 && p.read >= 0)).toBe(true);
  });

  it('三次请求合计读少于先验时按先验缩放，首次请求仍不命中', () => {
    const a = new AgyUsage({ sessionId: 'prefix_4', turnId: 't1', prevTurnLastUsed: null });
    for (const used of [16726, 17719, 18273]) a.push({ sessionUpdate: 'usage_update', used });
    const ps = final(a, { inputTokens: 37000, outputTokens: 900, cachedReadTokens: 14818, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 52718 });
    expect(ps[0]!.read).toBe(0);
    expect(sum(ps, 'read')).toBe(14818);
    expect(sum(ps, 'input')).toBe(37000);
    expect(sum(ps, 'output')).toBe(900);
  });
});

describe('AgyUsage 新一轮开头重复上报过滤', () => {
  const update = (used: number) => ({ sessionUpdate: 'usage_update', used, size: 1048576 });
  const adapter = (sessionId: string, turnId: string, prevTurnLastUsed?: number | null) =>
    new AgyUsage({ sessionId, turnId, ...(prevTurnLastUsed !== undefined ? { prevTurnLastUsed } : {}) });

  it('丢弃与上一轮末值相同的首个 usage_update（中间的 used: 0 不影响），只丢一次、只认同一会话', () => {
    const t1 = adapter('sess_dup', 't1');
    t1.push(update(100));
    t1.push(update(200));

    expect(adapter('sess_other', 'o1').push(update(200))).toHaveLength(1);

    const t2 = adapter('sess_dup', 't2');
    expect(t2.push(update(0))).toEqual([]);
    expect(t2.push(update(200))).toEqual([]);
    expect(t2.push(update(200))).toHaveLength(1);
    // 重放被丢弃后，本轮合计只分给真正属于本轮的点
    const final = t2.push({ type: 'prompt_response', usage: { inputTokens: 150, outputTokens: 10, cachedReadTokens: 40 } });
    expect(final).toHaveLength(1);
    expect(final[0]).toMatchObject({ input: 150, read: 40, output: 10 });
  });

  it('首个值不同则之后出现旧值照常计入；整轮只有被丢的一条时仍按合计补发精确点', () => {
    adapter('sess_dup2', 't1').push(update(300));
    const t2 = adapter('sess_dup2', 't2');
    expect(t2.push(update(310))).toHaveLength(1);
    expect(t2.push(update(300))).toHaveLength(1);

    const t3 = adapter('sess_dup2', 't3');
    expect(t3.push(update(300))).toEqual([]);
    const final = t3.push({ type: 'prompt_response', usage: { inputTokens: 250, outputTokens: 50 } });
    expect(final).toHaveLength(1);
    expect(final[0]).toMatchObject({ input: 250, output: 50 });
    expect(final[0]!.estimated).toBeUndefined();
  });

  it('显式 prevTurnLastUsed 优先于按会话记录的值，传 null 关闭过滤', () => {
    adapter('sess_dup3', 't1').push(update(500));
    expect(adapter('sess_dup3', 't2', null).push(update(500))).toHaveLength(1);
    expect(adapter('sess_dup3', 't3', 700).push(update(700))).toEqual([]);
  });
});
