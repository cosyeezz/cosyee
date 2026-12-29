import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompressionProgress } from '@cosyee/shared';
import type { CompactionSince } from '../../engine/contract.js';
import { Compaction, COMPACT_ATTEMPTS, COMPACT_LIMIT_MS, TIDY_TIMEOUT_MS, compactLine, type CompactionIO, type CompactionRecord } from './compaction.js';

const ok = { ok: true, interrupted: false, compacted: false };
const packed = { ...ok, compacted: true };
const failed = { ok: false, interrupted: false, compacted: false };
const flush = () => vi.advanceTimersByTimeAsync(0);

function history(times: number[]) {
  return async (since: CompactionSince) => {
    if (typeof since === 'number') return times.some(at => at >= since);
    let consumed = 0;
    for (const at of times) {
      if (at < since.at || (at === since.at && ++consumed <= since.consumed)) continue;
      since.onMatch?.({ at, consumed: at === since.at ? consumed : 1 });
      return true;
    }
    return false;
  };
}

function setup(saved?: CompactionRecord) {
  const box = { saved, running: false, steerable: false, suspended: false, allowed: true, completed: false, more: false };
  const progress: CompressionProgress[] = [];
  const io = {
    binding: () => ({ engine: 'pi', accountId: 'a', nativeId: 'old' }),
    snapshot: () => ({ engine: 'pi', accountId: 'a', queueMessageIds: [], backgroundTaskIds: [], delegateConversationIds: [], unreadResultIds: [] }),
    read: () => box.saved, write: (r: CompactionRecord | null) => { box.saved = r ?? undefined; },
    running: () => box.running, steerable: () => box.steerable, suspended: () => box.suspended, allowed: () => box.allowed,
    holdQueued: vi.fn(), unhold: vi.fn(),
    tidy: vi.fn(async (_id: string, _steer: boolean) => { box.running = true; }),
    compact: vi.fn(async (_focus?: string) => { box.running = true; }),
    interrupt: vi.fn(async () => {}),
    completed: vi.fn(async (_since: CompactionSince) => box.completed),
    deliver: vi.fn(async (_r: CompactionRecord) => box.more), steerContext: vi.fn(async () => {}),
    release: vi.fn(async () => box.more),
    publish: (p: CompressionProgress) => { progress.push(p); }, settled: vi.fn(), now: Date.now,
  } satisfies CompactionIO;
  const flow = new Compaction(io);
  /** 当前回合结束 */
  const end = async (info = ok) => { box.running = false; const inner = flow.turnEnd(info); await flush(); return inner; };
  /** 整理提示被读到 */
  const read = (sameTurn = false) => flow.tidyRead(flow.tidyId(box.saved!), sameTurn);
  const phases = () => progress.map(p => p.phase);
  return { box, io, flow, progress, phases, end, read };
}

beforeEach(() => { vi.useFakeTimers({ now: 1_000 }); });
afterEach(() => { vi.useRealTimers(); });

it('压缩阶段和清理均写库失败：不发命令，记录两次错误，放行并结束等待', async () => {
  const t = setup();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    t.flow.start('manual');
    await flush();
    t.read();
    t.io.write = record => { throw Error(record ? '保存失败' : '清理失败'); };
    await t.end();
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.flow.active).toBe(false);
    expect(t.progress.at(-1)).toMatchObject({ phase: 'failed' });
    expect(t.io.release).toHaveBeenCalledOnce();
    expect(t.io.settled.mock.calls).toEqual([[false]]);
    expect(warn.mock.calls.flat().join(' ')).toMatch(/保存失败.*清理失败/);
  } finally { warn.mockRestore(); }
});

describe('写库故障', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  function counts(t: ReturnType<typeof setup>, failed: number, release: number, settled: boolean[], commands: number) {
    expect(t.phases().filter(p => p === 'failed')).toHaveLength(failed);
    expect(t.io.release).toHaveBeenCalledTimes(release);
    expect(t.io.settled.mock.calls).toEqual(settled.map(ok => [ok]));
    expect(t.io.compact).toHaveBeenCalledTimes(commands);
    expect(t.flow.active).toBe(false);
  }

  it.each(['open', 'request', 'usage', 'quota', 'check', 'compact'])('%s 写失败只放弃一次，不继续推进', async point => {
    const t = setup();
    const write = t.io.write;
    t.io.write = r => {
      if (r && (point === 'check' || point === 'compact' ? r.stage === point : true)) throw Error(point);
      write(r);
    };
    if (point === 'request') t.flow.request('重点');
    else if (point === 'usage') t.flow.usage(95, 100);
    else t.flow.start(point === 'quota' ? 'quota' : 'manual');
    if (point === 'compact') {
      t.read();
      t.box.running = false;
      t.flow.turnEnd(ok);
    }
    // 失败后同一事件栈内的回合结束也不能再次推进。
    expect(t.flow.turnEnd(ok)).toBe(false);
    await flush();
    expect(t.io.tidy).toHaveBeenCalledTimes(point === 'compact' ? 1 : 0);
    expect(t.flow.turnEnd(ok)).toBe(false);
    expect(t.box.saved).toBeUndefined();
    counts(t, 1, point === 'quota' ? 0 : 1, [false], 0);
  });

  it('追加重点和 tidyRead 写失败仍以最新内存压缩', async () => {
    const t = setup();
    t.flow.start('manual', '甲');
    const write = t.io.write;
    t.io.write = r => { if (r?.stage === 'check') throw Error('追加'); write(r); };
    t.flow.start('manual', '乙');
    t.flow.request('模型');
    t.read(true);
    expect(t.box.saved).toMatchObject({ userFocus: '甲', resume: false });
    await t.end();
    await t.end(packed);
    expect(t.io.compact.mock.calls).toEqual([['模型 甲 乙']]);
    expect(t.box.saved).toMatchObject({ stage: 'inject', resume: true });
    counts(t, 0, 0, [true], 1);
  });

  it.each([false, true])('inject 写失败仍带回，重启按 callAt 核对不重压（暂停 %s）', async suspended => {
    const t = setup();
    t.flow.request('重点');
    await t.end();
    const disk = t.box.saved!;
    t.io.write = () => { throw Error('inject'); };
    t.box.suspended = suspended;
    if (!suspended) t.flow.compaction({ trigger: 'auto', phase: 'done', afterTokens: 42 }, Date.now());
    await t.end(packed);
    expect(t.flow.injecting?.stage).toBe('inject');
    if (suspended) { t.box.suspended = false; t.flow.recover(); await flush(); }
    else expect(t.flow.injecting?.after).toBe(42);
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.phases().filter(p => p === 'done')).toHaveLength(1);
    expect(t.box.saved).toBe(disk);
    expect(disk.stage).toBe('compact');
    counts(t, 0, 0, [true], 1);
    t.flow.dispose();
    const u = setup(disk);
    u.box.completed = true;
    u.flow.recover();
    await flush();
    expect(u.io.completed.mock.calls).toEqual([[{ at: disk.callAt, consumed: 0, onMatch: expect.any(Function) }]]);
    expect(u.box.saved?.stage).toBe('inject');
    expect(u.io.deliver).toHaveBeenCalledOnce();
    counts(u, 0, 0, [true], 0);
  });

  it('native 首写 inject 失败仍插话，不重复收尾', async () => {
    const t = setup();
    Object.assign(t.box, { running: true, steerable: true });
    t.io.write = () => { throw Error('native'); };
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now());
    await flush();
    expect(t.box.saved).toBeUndefined();
    expect(t.flow.injecting?.origin).toBe('native');
    expect(t.io.steerContext.mock.calls).toEqual([[t.flow.injecting]]);
    expect(t.phases()).toEqual(['done']);
    counts(t, 0, 0, [], 0);
  });

  it('native 插话失败只记日志，留给下一条消息带回，不再报一次完成', async () => {
    const t = setup();
    Object.assign(t.box, { running: true, steerable: true });
    t.io.steerContext.mockRejectedValueOnce(Error('投递不明'));
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now());
    await flush();
    expect(console.warn).toHaveBeenCalledWith('压缩后插话失败', '投递不明');
    expect(t.phases()).toEqual(['done']);
    expect(t.flow.injecting?.origin).toBe('native');
    counts(t, 0, 0, [], 0);
  });

  it.each(['publish', 'release', '同步 release', 'settled'])('收尾时 %s 抛错，其余两步照常各做一次', async point => {
    const t = setup();
    t.io.write = () => { throw Error('保存失败'); };
    const publish = t.io.publish;
    if (point === 'publish') t.io.publish = p => { publish(p); throw Error(point); };
    else if (point === 'release') t.io.release.mockRejectedValueOnce(Error(point));
    else if (point === '同步 release') t.io.release.mockImplementationOnce(() => { throw Error(point); });
    else t.io.settled.mockImplementationOnce(() => { throw Error(point); });
    t.flow.start('manual');
    await flush();
    counts(t, 1, 1, [false], 0);
    expect(vi.mocked(console.warn).mock.calls.flat()).toContain(point);
  });

  it('带回内容时投递失败：按已压完收尾并结束等待，内容留给下一条', async () => {
    const t = setup();
    t.flow.request('重点');
    await t.end();
    t.io.deliver.mockRejectedValueOnce(Error('投递失败'));
    await t.end(packed);
    expect(t.phases().at(-1)).toBe('done');
    expect(t.flow.injecting).toBeDefined();
    counts(t, 0, 0, [true], 1);
  });

  it('每次通知都抛错，仍能压完、带回并结束等待', async () => {
    const t = setup();
    const publish = t.io.publish;
    t.io.publish = p => { publish(p); throw Error('通知'); };
    t.flow.start('manual');
    await flush();
    t.read();
    await t.end();
    await t.end(packed);
    expect(t.phases()).toEqual(['waiting', 'check', 'compact', 'inject', 'done']);
    expect(t.io.deliver).toHaveBeenCalledOnce();
    counts(t, 0, 0, [true], 1);
  });

  it('引擎自己压缩时通知抛错，仍留下待带回的内容并插话', async () => {
    const t = setup();
    Object.assign(t.box, { running: true, steerable: true });
    t.io.publish = () => { throw Error('通知'); };
    expect(() => t.flow.compaction({ trigger: 'auto', phase: 'running' }, 1)).not.toThrow();
    expect(() => t.flow.compaction({ trigger: 'auto', phase: 'failed' }, 1)).not.toThrow();
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, 1);
    await flush();
    expect(t.flow.injecting?.origin).toBe('native');
    expect(t.io.steerContext).toHaveBeenCalledOnce();
  });

  it('完成通知抛错也只报一次完成，并结束等待', async () => {
    const t = setup();
    t.flow.request('重点');
    await t.end();
    const publish = t.io.publish;
    t.io.publish = p => { publish(p); if (p.phase === 'done') throw Error('通知'); };
    await t.end(packed);
    expect(t.phases().filter(p => p === 'done')).toHaveLength(1);
    counts(t, 0, 0, [true], 1);
  });

  it.each([false, true])('清除失败只重试清库，不重做；新记录覆盖 %s', async replace => {
    const t = setup();
    t.flow.request('旧');
    const old = t.box.saved;
    const write = t.io.write;
    t.io.write = () => { throw Error('清除'); };
    await t.end(failed);
    const read = vi.spyOn(t.io, 'read');
    t.flow.recover();
    expect(t.io.unhold).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(t.box.saved).toBe(old);
    counts(t, 1, 1, [false], 0);
    t.io.write = write;
    if (replace) { t.flow.request('新'); t.box.running = true; }
    t.flow.recover();
    expect(read).not.toHaveBeenCalled();
    if (replace) {
      expect(t.box.saved?.focus).toBe('新');
      await t.end();
      await t.end(packed);
      counts(t, 1, 1, [false, true], 1);
    } else {
      expect(t.box.saved).toBeUndefined();
      expect(t.io.unhold).toHaveBeenCalledTimes(2);
      counts(t, 1, 1, [false], 0);
    }
  });
});

describe('正常流程', () => {
  it('手动：整理、压缩、带回纪要，内部回合都不外报', async () => {
    const t = setup();
    t.flow.start('manual', '重点');
    await flush();
    expect(t.io.holdQueued).toHaveBeenCalledOnce();
    expect(t.io.tidy).toHaveBeenCalledWith(expect.any(String), false);
    t.read();
    expect(await t.end()).toBe(true);
    expect(t.io.compact.mock.calls).toEqual([['重点']]);
    expect(await t.end(packed)).toBe(true);
    expect(t.io.deliver).toHaveBeenCalledWith(expect.objectContaining({ stage: 'inject', resume: false }));
    expect(t.phases()).toEqual(['waiting', 'check', 'compact', 'inject', 'done']);
    expect(t.io.settled.mock.calls).toEqual([[true]]);
    expect(t.flow.active).toBe(false);
    t.flow.delivered(t.box.saved!.id);
    expect(t.box.saved).toBeUndefined();
  });

  it('回合中能插话：提示在原回合读到就续接，且不打断长时间运行的工具', async () => {
    const t = setup();
    Object.assign(t.box, { running: true, steerable: true });
    t.flow.start('threshold');
    await flush();
    expect(t.io.tidy).toHaveBeenCalledWith(expect.any(String), true);
    t.read(true);
    await vi.advanceTimersByTimeAsync(TIDY_TIMEOUT_MS * 3);
    expect(t.io.interrupt).not.toHaveBeenCalled();
    await t.end();
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledWith(expect.objectContaining({ resume: true }));
  });

  it('提示没赶上原回合：另开一轮再压缩，不续接', async () => {
    const t = setup();
    Object.assign(t.box, { running: true, steerable: true });
    t.flow.start('threshold');
    await flush();
    expect(await t.end()).toBe(true);
    expect(t.io.compact).not.toHaveBeenCalled();
    t.box.running = true;
    t.read(false);
    await t.end();
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledWith(expect.objectContaining({ resume: false }));
  });

  it('不能插话：等回合结束再整理', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.start('manual');
    await flush();
    expect(t.io.tidy).not.toHaveBeenCalled();
    await t.end();
    expect(t.io.tidy).toHaveBeenCalledWith(expect.any(String), false);
  });

  it('模型请求：不再发整理提示，本回合结束就压缩并续接', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.request('');
    t.flow.request('接力重点');
    await t.end();
    expect(t.io.tidy).not.toHaveBeenCalled();
    expect(t.io.compact.mock.calls).toEqual([['接力重点']]);
    t.box.more = true;
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledWith(expect.objectContaining({ resume: true }));
    expect(t.io.settled).not.toHaveBeenCalled();
  });

  it('额度：跳过整理，压完停在待带回，不投递也不放行', async () => {
    const t = setup();
    t.flow.start('quota');
    await flush();
    await t.end(packed);
    expect(t.io.tidy).not.toHaveBeenCalled();
    expect(t.io.deliver).not.toHaveBeenCalled();
    expect(t.io.release).not.toHaveBeenCalled();
    expect(t.box.saved).toMatchObject({ origin: 'quota', stage: 'inject' });
  });

  it('引擎自己压缩：钩子已带回的不留记录，其余插话或留给下一条', () => {
    const t = setup();
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, 2_000, true);
    expect(t.box.saved).toBeUndefined();
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, 3_000);
    expect(t.box.saved).toMatchObject({ origin: 'native', stage: 'inject' });
    expect(t.io.steerContext).not.toHaveBeenCalled();
    Object.assign(t.box, { running: true, steerable: true });
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, 4_000);
    expect(t.io.steerContext).toHaveBeenCalledOnce();
  });

  it('整理途中引擎先压了：不再压第二次', async () => {
    const t = setup();
    t.flow.start('manual');
    await flush();
    t.read();
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now());
    await t.end();
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.deliver).toHaveBeenCalledOnce();
  });
});

describe('到线', () => {
  it.each(['压中', '压后'])('%s 先降后升，同毫秒的旧边界与轮末标记都不能结清新请求', async timing => {
    const t = setup();
    Object.assign(t.box, { running: true, steerable: true });
    t.flow.usage(95, 100);
    const first = t.box.saved!.id;
    t.flow.compaction({ trigger: 'auto', phase: 'running' }, Date.now());
    if (timing === '压中') t.flow.usage(0, 100);
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now(), true);
    if (timing === '压后') t.flow.usage(0, 100);
    t.flow.usage(95, 100);
    expect(t.box.saved!.id).not.toBe(first);
    expect(t.box.saved).toMatchObject({ stage: 'check', origin: 'threshold' });
    t.read(true);
    await t.end(packed);
    expect(t.io.compact).toHaveBeenCalledOnce();
    expect(t.io.deliver).not.toHaveBeenCalled();
    await t.end();
    expect(t.io.completed).toHaveBeenCalledWith(expect.objectContaining({ at: 1_000, consumed: 1 }));
    expect(t.io.compact).toHaveBeenCalledTimes(2);
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledOnce();
  });

  it.each([1, 2])('同毫秒历史有 %i 条边界：重启只跳过已消费的第一代', async count => {
    const t = setup();
    t.box.running = true;
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now(), true);
    t.flow.request('第二代');
    await t.end(packed);
    expect(t.io.compact).toHaveBeenCalledOnce();
    const u = setup(JSON.parse(JSON.stringify(t.box.saved)));
    t.flow.dispose();
    u.io.completed.mockImplementation(history(Array(count).fill(1_000)));
    u.flow.recover();
    await flush();
    expect(u.io.completed).toHaveBeenCalledWith(expect.objectContaining({ at: 1_000, consumed: 1 }));
    expect(u.io.compact).toHaveBeenCalledTimes(count === 2 ? 0 : 1);
    expect(u.io.deliver).toHaveBeenCalledTimes(count === 2 ? 1 : 0);
  });

  it('同毫秒连续从历史确认完成，每条证据只用一次', async () => {
    const t = setup();
    t.io.completed.mockImplementation(history([1_000, 1_000]));
    for (let n = 1; n <= 3; n++) {
      t.box.running = true;
      t.flow.request('整理');
      await t.end();
      await t.end();
      expect(t.io.completed).toHaveBeenLastCalledWith(expect.objectContaining({ at: 1_000, consumed: n - 1 }));
      expect(t.box.saved?.stage).toBe(n === 3 ? 'compact' : 'inject');
      if (n < 3) t.flow.delivered(t.box.saved!.id);
    }
    expect(t.io.deliver).toHaveBeenCalledTimes(2);
  });

  it('历史命中晚于命令时，下一代不能复用上一代的完成证据', async () => {
    const t = setup();
    const times = [1_000, 1_000, 1_000, 1_000];
    t.io.completed.mockImplementation(history(times));
    for (const at of times) t.flow.compaction({ trigger: 'auto', phase: 'done' }, at, true);
    t.box.running = true;
    t.flow.request('第五代');
    await t.end();
    expect(t.box.saved).toMatchObject({ callAt: 1_000, historyCursor: { at: 1_000, consumed: 4 } });
    vi.setSystemTime(1_001);
    times.push(1_001);
    await t.end();
    expect(t.box.saved).toMatchObject({ stage: 'inject', historyCursor: { at: 1_001, consumed: 1 } });
    t.flow.delivered(t.box.saved!.id);
    t.box.running = true;
    t.flow.request('第六代');
    await t.end();
    await t.end();
    expect(await t.io.completed.mock.results.at(-1)!.value).toBe(false);
    expect(t.box.saved).toMatchObject({ stage: 'compact', callAt: 1_001, attempt: 2 });
    expect(t.io.deliver).toHaveBeenCalledOnce();
    times.push(1_001);
    await t.end();
    expect(t.box.saved).toMatchObject({ stage: 'inject', historyCursor: { at: 1_001, consumed: 2 } });
    expect(t.io.deliver).toHaveBeenCalledTimes(2);
  });

  it.each([99, 0])('压缩启动前最新观测 %i 优先于触发快照 91', latest => {
    const t = setup();
    t.flow.usage(91, 100);
    t.flow.usage(latest, 100);
    t.flow.compaction({ trigger: 'auto', phase: 'running' }, Date.now());
    t.flow.usage(8, 100);
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now());
    expect(t.flow.injecting?.before).toBe(latest);
  });

  it('无宿主流程的原生 running 在中断轮末失效，下一轮降线后可再次触发', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.compaction({ trigger: 'auto', phase: 'running' }, Date.now());
    await t.end({ ok: false, interrupted: true, compacted: false });
    t.flow.usage(5, 100);
    t.flow.usage(91, 100);
    expect(t.box.saved).toMatchObject({ origin: 'threshold', before: 91 });
  });

  it.each([92, null, undefined])('压后 %s 不反复触发，新增增长可再次压缩', afterTokens => {
    const t = setup();
    t.flow.usage(95, 100);
    t.flow.compaction({ trigger: 'auto', phase: 'done', afterTokens }, Date.now());
    for (const n of [null, undefined, NaN, -1, Infinity, 92, 92, 95]) t.flow.usage(n, 100);
    expect(t.flow.active).toBe(false);
    t.flow.usage(93, 100);
    expect(t.flow.active).toBe(true);
  });

  it('钩子已经处理的原生压缩不留记录，但轮末标记也不能结清后来的模型请求', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now(), true);
    t.flow.request('第二次');
    await t.end(packed);
    expect(t.io.compact).toHaveBeenCalledWith('第二次');
    t.flow.compaction({ trigger: 'manual', phase: 'done', beforeTokens: 0 }, Date.now());
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.progress.at(-1)).toMatchObject({ phase: 'done', before: 0 });
  });

  it.each([0, 123, null, undefined, -1, NaN, Infinity])('完成实测 %s 优先，未知回退压前快照，落盘恢复一致', async beforeTokens => {
    const t = setup();
    t.flow.usage(80, 100);
    t.flow.start('quota');
    t.flow.compaction({ trigger: 'manual', phase: 'running', beforeTokens: 81 }, Date.now());
    t.flow.usage(8, 100);
    t.flow.compaction({ trigger: 'manual', phase: 'done', beforeTokens, afterTokens: 8 }, Date.now());
    await t.end(packed);
    const before = beforeTokens === 0 || beforeTokens === 123 ? beforeTokens : 81;
    expect(t.progress.at(-1)).toMatchObject({ phase: 'done', before, after: 8 });
    const u = setup(JSON.parse(JSON.stringify(t.box.saved)));
    u.flow.recover();
    expect(u.flow.injecting?.before).toBe(before);
  });

  it('流程外无压前快照时不拿压后值补零，实测零仍保留', () => {
    const t = setup();
    t.flow.compaction({ trigger: 'auto', phase: 'running' }, Date.now());
    t.flow.usage(8, 100);
    t.flow.compaction({ trigger: 'auto', phase: 'done', beforeTokens: null }, Date.now());
    expect(t.progress.at(-1)?.before).toBeUndefined();
    expect(JSON.parse(JSON.stringify(t.box.saved))).not.toHaveProperty('before');
    t.flow.compaction({ trigger: 'auto', phase: 'done', beforeTokens: 0 }, Date.now());
    expect(t.progress.at(-1)?.before).toBe(0);
    expect(t.box.saved?.before).toBe(0);
  });

  it('取窗口九成与引擎压缩线的较小者', () => {
    expect(compactLine(200)).toBe(180);
    expect(compactLine(200, 160)).toBe(152);
    expect(compactLine(200, 200)).toBe(180);
  });

  it('不允许时不触发；压完仍在线上不反复压，降下来后重新触发', async () => {
    const t = setup();
    t.box.allowed = false;
    t.flow.usage(95, 100);
    expect(t.flow.active).toBe(false);
    t.box.allowed = true;
    t.flow.usage(95, 100);
    expect(t.box.saved).toMatchObject({ origin: 'threshold', before: 95 });
    await flush();
    t.read();
    await t.end();
    await t.end(packed);
    t.flow.usage(95, 100);
    expect(t.flow.active).toBe(false);
    t.flow.usage(20, 100);
    t.flow.usage(95, 100);
    expect(t.flow.active).toBe(true);
  });
});

describe('失败', () => {
  it('整理回合出错或发不出去：跳过整理照样压缩', async () => {
    const t = setup();
    t.flow.start('manual');
    await flush();
    t.read();
    await t.end(failed);
    expect(t.io.compact).toHaveBeenCalledOnce();
    const u = setup();
    u.io.tidy.mockRejectedValue(new Error('没有整理提示'));
    u.flow.start('manual');
    await flush();
    expect(u.io.compact).toHaveBeenCalledOnce();
  });

  it('整理回合超时：中断后压缩', async () => {
    const t = setup();
    t.flow.start('manual');
    await flush();
    t.read();
    await vi.advanceTimersByTimeAsync(TIDY_TIMEOUT_MS);
    expect(t.io.interrupt).toHaveBeenCalledOnce();
    await t.end({ ...failed, interrupted: true });
    expect(t.io.compact).toHaveBeenCalledOnce();
  });

  it('用户的回合出错：放弃压缩，错误照常外报', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.start('threshold');
    await flush();
    expect(await t.end(failed)).toBe(false);
    expect(t.phases().at(-1)).toBe('failed');
    expect(t.io.release).toHaveBeenCalledOnce();
  });

  it('每次重试前先查证据，三次都没成才放弃并放行', async () => {
    const u = setup();
    u.flow.request('x');
    await u.end();
    for (let i = 1; i <= COMPACT_ATTEMPTS; i++) {
      expect(u.io.compact).toHaveBeenCalledTimes(i);
      await u.end(failed);
      expect(u.io.completed).toHaveBeenCalledTimes(i);
    }
    expect(u.io.compact).toHaveBeenCalledTimes(COMPACT_ATTEMPTS);
    expect(u.phases().at(-1)).toBe('failed');
    expect(u.io.release).toHaveBeenCalledOnce();
    expect(u.io.settled.mock.calls).toEqual([[false]]);
    expect(u.box.saved).toBeUndefined();
  });

  it('没收到完成信号但历史里已压完：不重压', async () => {
    const t = setup();
    t.flow.request('x');
    await t.end();
    t.box.completed = true;
    await t.end(failed);
    expect(t.io.compact).toHaveBeenCalledOnce();
    expect(t.io.deliver).toHaveBeenCalledOnce();
  });

  it('证据读不出来：放弃，不冒险重压', async () => {
    const t = setup();
    t.flow.request('x');
    await t.end();
    t.io.completed.mockRejectedValue(new Error('读不到历史'));
    await t.end(failed);
    expect(t.io.compact).toHaveBeenCalledOnce();
    expect(t.progress.at(-1)).toMatchObject({ phase: 'failed', error: '读不到历史' });
  });

  it('额度、限流、登录错误直接放弃', async () => {
    for (const code of ['QUOTA_EXCEEDED', 'RATE_LIMITED', 'AUTH_REQUIRED'] as const) {
      const t = setup();
      t.flow.request('x');
      await t.end();
      await t.end({ ...failed, code } as never);
      expect(t.io.compact).toHaveBeenCalledOnce();
      expect(t.phases().at(-1)).toBe('failed');
    }
  });

  it('压缩超时先中断；停不下来就放弃，不会压两次', async () => {
    const t = setup();
    t.flow.request('x');
    await t.end();
    await vi.advanceTimersByTimeAsync(COMPACT_LIMIT_MS);
    expect(t.io.interrupt).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.io.compact).toHaveBeenCalledOnce();
    expect(t.progress.at(-1)).toMatchObject({ phase: 'failed', error: expect.stringContaining('超时') });
  });

  it('用户取消：删记录并报已取消', async () => {
    const t = setup();
    t.flow.start('manual');
    await flush();
    expect(t.flow.cancel()).toBe(true);
    expect(t.box.saved).toBeUndefined();
    expect(t.progress.at(-1)).toMatchObject({ phase: 'failed', error: '已取消' });
    expect(t.flow.cancel()).toBe(false);
  });
});

describe('重启恢复', () => {
  const record = (patch: Partial<CompactionRecord>): CompactionRecord =>
    ({ id: 'r', origin: 'manual', stage: 'check', attempt: 0, resume: false, startedAt: 1, ...patch });

  const saved = { engine: 'pi', accountId: 'a', nativeId: 'old', queueMessageIds: [], backgroundTaskIds: [],
    delegateConversationIds: [], unreadResultIds: [] } satisfies NonNullable<CompactionRecord['snapshot']>;

  it.each(['compact', 'inject'] as const)('%s 重启绑定变化：不跨会话查证、重压或注入，原样放行', async stage => {
    for (const change of [{ engine: 'codex' as const }, { accountId: 'b' }, { nativeId: 'other' }]) {
      const t = setup(record({ stage, attempt: 1, callAt: 5, snapshot: { ...saved, ...change },
        completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old', ...change } }));
      t.io.snapshot = () => saved;
      t.flow.recover();
      await flush();
      expect(t.io.completed).not.toHaveBeenCalled();
      expect(t.io.compact).not.toHaveBeenCalled();
      expect(t.io.deliver).not.toHaveBeenCalled();
      expect(t.io.release).toHaveBeenCalledOnce();
      expect(t.progress.at(-1)).toMatchObject({ phase: 'failed', error: expect.stringContaining('会话绑定') });
      expect(t.box.saved).toBeUndefined();
    }
  });

  it.each(['轮换时当前编号缺失', '注入无快照且完成编号不符', '借号快照账号为空'])('恢复身份不完整：%s，不重压、不注入并清记录放行', async mode => {
    const quota = mode === '借号快照账号为空';
    const injecting = mode === '注入无快照且完成编号不符';
    const t = setup(record({ origin: quota ? 'quota' : 'manual', attempt: 1, callAt: 5,
      ...(injecting ? { stage: 'inject', completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'other' } }
        : { stage: 'compact', snapshot: { ...saved, accountId: quota ? '' : saved.accountId } }),
    }));
    // 即使有已压完的证据，缺借号身份也不能落成待注入。
    if (quota) t.box.completed = true;
    const flow = quota || injecting ? t.flow : new Compaction({ ...t.io,
      binding: () => ({ engine: 'pi', accountId: 'a' }), rotation: { current: () => undefined, completed: () => false } });
    flow.recover();
    await flush();
    expect(t.box.saved).toBeUndefined();
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.deliver).not.toHaveBeenCalled();
    expect(quota ? t.io.unhold : t.io.release).toHaveBeenCalledOnce();
    expect(t.progress.at(-1)).toMatchObject({ phase: 'failed', error: expect.stringContaining('会话绑定') });
  });

  it('切回原账号后容许借号快照的账号差异，但不能跨引擎查证', async () => {
    for (const engine of ['pi', 'codex'] as const) {
      const t = setup(record({ origin: 'quota', stage: 'compact', attempt: 1, callAt: 5,
        snapshot: { ...saved, engine, accountId: 'borrowed' } }));
      t.box.completed = true;
      t.flow.recover();
      await flush();
      expect(t.io.completed).toHaveBeenCalledTimes(engine === 'pi' ? 1 : 0);
      expect(t.box.saved?.stage).toBe(engine === 'pi' ? 'inject' : undefined);
      expect(t.io.unhold).toHaveBeenCalledOnce();
      expect(t.io.compact).not.toHaveBeenCalled();
      expect(t.io.deliver).not.toHaveBeenCalled();
    }
  });

  it('恢复读取快照失败时放行，不把读错当作未压缩', async () => {
    const t = setup(record({ stage: 'compact', snapshot: saved, attempt: 1, callAt: 5 }));
    t.io.binding = () => { throw Error('读失败'); };
    t.flow.recover();
    await flush();
    expect(t.io.release).toHaveBeenCalledOnce();
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.phases()).toEqual(['failed']);
  });

  it('轮换记录缺旧编号时用快照编号核对，已完成不再重压', async () => {
    const t = setup(record({ stage: 'compact', snapshot: saved, attempt: 1, callAt: 5 }));
    const completed = vi.fn(() => true);
    const flow = new Compaction({ ...t.io, binding: () => ({ ...saved, nativeId: 'new' }), rotation: { current: () => 'new', completed } });
    flow.recover();
    await flush();
    expect(completed).toHaveBeenCalledWith('old');
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.io.compact).not.toHaveBeenCalled();
  });

  it('没有记录：解除遗留的暂存', () => {
    const t = setup();
    t.flow.recover();
    expect(t.io.unhold).toHaveBeenCalledOnce();
  });

  it.each(['waiting', 'check'] as const)('停在 %s：直接压缩', async stage => {
    const t = setup(record({ stage }));
    t.flow.recover();
    await flush();
    expect(t.io.compact).toHaveBeenCalledOnce();
  });

  it('停在压缩：查到已压完只带回，没压完接着重试', async () => {
    const t = setup(record({ stage: 'compact', attempt: 1, callAt: 5 }));
    t.box.completed = true;
    t.flow.recover();
    await flush();
    expect(t.io.completed).toHaveBeenCalledWith(expect.objectContaining({ at: 5, consumed: 0 }));
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.deliver).toHaveBeenCalledOnce();
    const u = setup(record({ stage: 'compact', attempt: 1, callAt: 5 }));
    u.flow.recover();
    await flush();
    expect(u.box.saved).toMatchObject({ attempt: 2 });
  });

  it('停在带回：只补带回', async () => {
    const t = setup(record({ stage: 'inject', attempt: 1, completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old' } }));
    t.flow.recover();
    await flush();
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.deliver).toHaveBeenCalledOnce();
  });

  it('额度压缩切回原账号后只核对，不重压、不主动投递', async () => {
    const t = setup(record({ origin: 'quota', stage: 'compact', attempt: 1, callAt: 5 }));
    t.flow.recover();
    await flush();
    expect(t.box.saved).toBeUndefined();
    expect(t.io.unhold).toHaveBeenCalledOnce();
    const u = setup(record({ origin: 'quota', stage: 'compact', attempt: 1, callAt: 5 }));
    u.box.completed = true;
    u.flow.recover();
    await flush();
    expect(u.box.saved).toMatchObject({ stage: 'inject' });
    for (const x of [t, u]) {
      expect(x.io.compact).not.toHaveBeenCalled();
      expect(x.io.deliver).not.toHaveBeenCalled();
    }
  });

  it('等待重启：回合照常外报、阶段不动，解除后接着做', async () => {
    const t = setup();
    t.flow.start('manual');
    await flush();
    t.read();
    t.box.suspended = true;
    expect(await t.end()).toBe(false);
    expect(t.box.saved).toMatchObject({ stage: 'check' });
    expect(t.io.compact).not.toHaveBeenCalled();
    t.box.suspended = false;
    t.flow.recover();
    await flush();
    expect(t.io.compact).toHaveBeenCalledOnce();
  });

  it('回合中途短暂等待重启：不丢已读到的整理', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.request('x');
    t.flow.recover();
    await t.end();
    expect(t.io.compact).toHaveBeenCalledOnce();
  });
});
