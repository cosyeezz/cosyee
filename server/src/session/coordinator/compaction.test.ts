import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompressionProgress } from '@cosyee/shared';
import { Compaction, nextCompactWork, COMPACT_ATTEMPTS, COMPACT_LIMIT_MS, compactLine, type CompactionIO, type CompactionRecord } from './compaction.js';

const ok = { ok: true, interrupted: false, compacted: false };
const packed = { ...ok, compacted: true };
const failed = { ok: false, interrupted: false, compacted: false };
const flush = () => vi.advanceTimersByTimeAsync(0);

function setup(saved?: CompactionRecord) {
  const box = { saved, running: false, steerable: false, suspended: false, allowed: true, completed: false, more: false };
  const progress: CompressionProgress[] = [];
  const io = {
    binding: () => ({ engine: 'pi', accountId: 'a', nativeId: 'old' }),
    snapshot: () => ({ engine: 'pi', accountId: 'a', queueMessageIds: [], backgroundTaskIds: [], delegateConversationIds: [], unreadResultIds: [] }),
    read: () => box.saved, write: (r: CompactionRecord | null) => { box.saved = r ?? undefined; },
    running: () => box.running, steerable: () => box.steerable, suspended: () => box.suspended, allowed: () => box.allowed,
    holdQueued: vi.fn(), unhold: vi.fn(),
    compact: vi.fn(async (_focus?: string) => { box.running = true; }),
    interrupt: vi.fn(async () => {}),
    completed: vi.fn(async (_since: number) => box.completed),
    deliver: vi.fn(async (_r: CompactionRecord) => box.more), steerContext: vi.fn(async () => {}),
    release: vi.fn(async () => box.more),
    publish: (p: CompressionProgress) => { progress.push(p); }, settled: vi.fn(), now: Date.now,
  } satisfies CompactionIO;
  const flow = new Compaction(io);
  /** 当前回合结束 */
  const end = async (info = ok) => { box.running = false; const inner = flow.turnEnd(info); await flush(); return inner; };
  const phases = () => progress.map(p => p.phase);
  return { box, io, flow, progress, phases, end };
}

beforeEach(() => { vi.useFakeTimers({ now: 1_000 }); });
afterEach(() => { vi.useRealTimers(); });

it.each(['manual', 'threshold', 'quota'] as const)('暂停期间 %s 不开压缩，恢复不解扣', origin => {
  const { box, io, flow } = setup();
  box.allowed = false;
  flow.start(origin);
  expect(box.saved).toBeUndefined();
  expect(io.compact).not.toHaveBeenCalled();
  box.suspended = true;
  flow.recover();
  expect(io.unhold).not.toHaveBeenCalled();
  box.suspended = false;
  box.allowed = true;
  flow.recover();
  expect(io.unhold).toHaveBeenCalledOnce();
});

describe('原压缩记录上的待办判定', () => {
  const record: CompactionRecord = { id: 'c', origin: 'request', stage: 'inject', attempt: 1, startedAt: 1, resume: true };

  it('登记后发送前断电：从原记录核对同一消息，解扣成功后不再解扣', () => {
    expect(nextCompactWork(record)).toEqual({ kind: 'prepare' });
    const saved: CompactionRecord = { ...record, work: { released: false,
      delivery: { kind: 'auto', messageId: 'm', state: 'unaccepted' } } };
    const reopen: CompactionRecord = JSON.parse(JSON.stringify(saved));
    expect(nextCompactWork(reopen)).toEqual({ kind: 'release' });
    reopen.work!.released = true;
    expect(nextCompactWork(reopen)).toEqual({ kind: 'verify', messageId: 'm' });
    reopen.work!.delivery!.state = 'unknown';
    expect(nextCompactWork(reopen)).toEqual({ kind: 'reconcile', messageId: 'm' });
    reopen.work!.delivery!.state = 'accepted';
    expect(nextCompactWork(reopen)).toEqual({ kind: 'notify' });
    reopen.terminalClaimed = true;
    expect(nextCompactWork(reopen)).toBeUndefined();
    expect(reopen.id).toBe('c');
  });

  it('旧回合未获准不改走自动续接；即使已受理，解扣失败仍不能通知', () => {
    const saved: CompactionRecord = { ...record, work: { released: false,
      delivery: { kind: 'interrupted', turnId: 'old', messageId: 'head', state: 'unaccepted' } } };
    expect(nextCompactWork(saved)).toEqual({ kind: 'verify', messageId: 'head', turnId: 'old' });
    saved.work!.delivery!.state = 'unknown';
    expect(nextCompactWork(saved)).toEqual({ kind: 'reconcile', messageId: 'head', turnId: 'old' });
    saved.work!.delivery!.state = 'accepted';
    expect(nextCompactWork(saved)).toEqual({ kind: 'release' });
    saved.work!.released = true;
    expect(nextCompactWork(saved)).toEqual({ kind: 'notify' });
  });

  it('仅剩引用、额度、自主压缩及未完成原生阶段不进入普通放行待办', () => {
    expect(nextCompactWork({ ...record, terminalClaimed: true })).toBeUndefined();
    expect(nextCompactWork({ ...record, origin: 'native' })).toBeUndefined();
    expect(nextCompactWork({ ...record, origin: 'quota' })).toBeUndefined();
    expect(nextCompactWork({ ...record, stage: 'compact' })).toBeUndefined();
    expect(nextCompactWork({ ...record, resume: false, work: { released: false } })).toEqual({ kind: 'release' });
    expect(nextCompactWork({ ...record, resume: false, work: { released: true } })).toEqual({ kind: 'notify' });
  });
});

it('压缩阶段和清理均写库失败：不发命令，记录两次错误，放行并结束等待', async () => {
  const t = setup();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    t.box.running = true;
    t.flow.start('manual');
    await flush();
    t.io.write = record => { throw Error(record ? '保存失败' : '清理失败'); };
    await t.end();
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.flow.active).toBe(false);
    expect(t.progress.at(-1)).toMatchObject({ phase: 'failed' });
    expect(t.io.release).toHaveBeenCalledOnce();
    expect(t.io.settled.mock.calls).toEqual([[false, undefined]]);
    expect(warn.mock.calls.flat().join(' ')).toMatch(/保存失败.*清理失败/);
  } finally { warn.mockRestore(); }
});

describe('写库故障', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  function counts(t: ReturnType<typeof setup>, failed: number, release: number, settled: boolean[], commands: number) {
    expect(t.phases().filter(p => p === 'failed')).toHaveLength(failed);
    expect(t.io.release).toHaveBeenCalledTimes(release);
    expect(t.io.settled.mock.calls).toEqual(settled.map(ok => [ok, ok ? t.box.saved!.origin : undefined]));
    expect(t.io.compact).toHaveBeenCalledTimes(commands);
    expect(t.flow.active).toBe(false);
  }

  it.each(['open', 'request', 'usage', 'quota', 'compact'])('%s 写失败只放弃一次，不继续推进', async point => {
    const t = setup();
    const write = t.io.write;
    t.io.write = r => {
      if (r && (point === 'compact' ? r.stage === point : true)) throw Error(point);
      write(r);
    };
    if (point === 'request') expect(t.flow.request('重点')).toBe(false);
    else if (point === 'usage') t.flow.usage(95, 100);
    else t.flow.start(point === 'quota' ? 'quota' : 'manual');
    // 失败后同一事件栈内的回合结束也不能再次推进。
    expect(t.flow.turnEnd(ok)).toBe(false);
    await flush();
    expect(t.phases()).not.toContain('check');
    expect(t.flow.turnEnd(ok)).toBe(false);
    expect(t.box.saved).toBeUndefined();
    counts(t, 1, point === 'quota' ? 0 : 1, [false], 0);
  });

  it('追加重点写失败仍以最新内存压缩', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.start('manual', '甲');
    const write = t.io.write;
    t.io.write = r => { if (r?.stage === 'waiting') throw Error('追加'); write(r); };
    t.flow.start('manual', '乙');
    t.flow.request('模型');
    expect(t.box.saved).toMatchObject({ userFocus: '甲', resume: true });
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
    expect(u.io.completed.mock.calls).toEqual([[disk.callAt]]);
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

  it.each([250, 1000, 4000])('解扣退避 %i 毫秒期间停止，立即撤销定时器并只结算一次', async delay => {
    const t = setup();
    t.io.deliver.mockRejectedValue(Error('回滚'));
    t.flow.request('重点');
    await t.end();
    await t.end(packed);
    await vi.advanceTimersByTimeAsync(delay === 250 ? 0 : delay === 1000 ? 250 : 1250);
    const attempts = t.io.deliver.mock.calls.length;
    expect(t.flow.retryPending).toBe(true);
    expect(t.flow.cancel()).toBe(true);
    expect(t.flow.cancel()).toBe(false);
    expect(t.flow.retryPending).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(t.io.deliver).toHaveBeenCalledTimes(attempts);
    expect(t.box.saved).toBeUndefined();
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'failed']);
  });

  it('首次解扣排队时取消，迟到的成功不能再认领完成', async () => {
    const t = setup();
    let resolve!: (more: boolean) => void;
    t.io.deliver.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done; }));
    t.flow.request('重点');
    await t.end();
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.flow.retryPending).toBe(false);
    expect(t.flow.cancel()).toBe(true);
    expect(t.flow.cancel()).toBe(false);
    resolve(true);
    await flush();
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'failed']);
    expect(t.box.saved).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('退避期间的原生进度和迟到完成均不覆盖原编号或结算原流程', async () => {
    const t = setup();
    t.io.deliver.mockImplementationOnce(async record => {
      record.work = { released: false, delivery: { kind: 'auto', state: 'unaccepted', messageId: 'original' } };
      throw Error('回滚');
    });
    t.flow.request('重点');
    await t.end();
    await t.end(packed);
    const pending = t.box.saved;
    for (const phase of ['running', 'failed', 'done'] as const) {
      t.flow.compaction({ trigger: 'auto', phase }, Date.now());
    }
    expect(t.flow.injecting).toBe(pending);
    expect(t.box.saved).toBe(pending);
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject']);
    await vi.advanceTimersByTimeAsync(250);
    expect(t.io.deliver.mock.calls[1]?.[0].work?.delivery?.messageId).toBe('original');
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'done']);
  });

  it('持续回滚仅退避三次，保留待办，正常恢复入口仍可接手', async () => {
    const t = setup();
    t.io.deliver.mockRejectedValue(Error('回滚'));
    t.flow.request('重点');
    await t.end();
    await t.end(packed);
    const pending = t.box.saved;
    t.flow.recover();
    await vi.advanceTimersByTimeAsync(249);
    expect(t.io.deliver).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.io.deliver).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
    expect(t.box.saved).toBe(pending);
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject']);
    counts(t, 0, 0, [], 1);
    t.io.deliver.mockResolvedValue(false);
    t.flow.recover();
    t.flow.recover();
    await flush();
    expect(t.io.deliver).toHaveBeenCalledTimes(5);
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'done']);
    counts(t, 0, 0, [true], 1);
  });

  it.each([true, false])('迟到成功遇到同号修改，旧尝试只分离一次（空带回 %s）', async empty => {
    const t = setup({ id: 'r', origin: 'request', stage: 'inject', attempt: 1, startedAt: 1, resume: true,
      completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old' } });
    const retryPaused = vi.fn();
    const flow = new Compaction({ ...t.io, retryPaused });
    let finish!: (more: boolean) => void;
    t.io.deliver.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    flow.recover();
    const original = flow.injecting!;
    const changed = t.box.saved = { ...original, resume: false };
    if (empty) flow.delivered(original.id);
    finish(true);
    await flush();
    expect(t.box.saved).toBe(changed);
    expect(flow.injecting).toBeUndefined();
    expect(retryPaused.mock.calls).toEqual([[original]]);
    expect(t.phases()).toEqual(['failed']);
  });

  it('首档退避准入事务繁忙，下一档继续核对并仅成功解扣一次', async () => {
    const t = setup({ id: 'r', origin: 'request', stage: 'inject', attempt: 1, startedAt: 1, resume: true,
      completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old' } });
    const retryPaused = vi.fn();
    const admitDelivery = vi.fn(() => true).mockImplementationOnce(() => { throw Error('SQLITE_BUSY'); });
    const deliver = vi.fn<CompactionIO['deliver']>().mockRejectedValueOnce(Error('回滚')).mockResolvedValueOnce(true);
    const flow = new Compaction({ ...t.io, retryPaused, deliver, admitDelivery });
    flow.recover();
    await flush();
    await vi.advanceTimersByTimeAsync(250);
    expect(admitDelivery).toHaveBeenCalledOnce();
    expect(flow.retryPending).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(deliver).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(admitDelivery).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(retryPaused).not.toHaveBeenCalled();
    expect(flow.retryPending).toBe(false);
    expect(t.box.saved?.terminalClaimed).toBe(true);
  });

  it('重试入链后放弃接管，只结清原尝试的延期许可', async () => {
    const t = setup({ id: 'r', origin: 'request', stage: 'inject', attempt: 1, startedAt: 1, resume: true,
      completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old' } });
    const retryPaused = vi.fn();
    const deliver = vi.fn<CompactionIO['deliver']>().mockRejectedValueOnce(Error('回滚')).mockResolvedValueOnce(undefined);
    const flow = new Compaction({ ...t.io, retryPaused, deliver });
    flow.recover();
    await flush();
    await vi.advanceTimersByTimeAsync(250);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(retryPaused.mock.calls).toEqual([[t.box.saved]]);
    expect(flow.retryPending).toBe(false);
    expect(flow.injecting).toBeUndefined();
  });

  it('清库失败后重试仍核对原件，不删除同号后来者', async () => {
    const t = setup({ id: 'r', origin: 'request', stage: 'inject', attempt: 1, startedAt: 1, resume: true,
      terminalClaimed: true, completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old' } });
    t.flow.recover();
    const write = vi.spyOn(t.io, 'write').mockImplementationOnce(() => { throw Error('清库失败'); });
    t.flow.delivered('r');
    const changed = t.box.saved = { ...t.box.saved!, resume: false };
    t.flow.recover();
    expect(write).toHaveBeenCalledOnce();
    expect(t.box.saved).toBe(changed);
    expect(t.io.unhold).toHaveBeenCalledOnce();
  });

  it('首次接管失配后脱离旧对象，再恢复只读取后来者', async () => {
    const t = setup({ id: 'r', origin: 'request', stage: 'inject', attempt: 1, startedAt: 1, resume: true,
      completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old' } });
    const deliver = vi.fn<CompactionIO['deliver']>().mockResolvedValueOnce(undefined).mockResolvedValueOnce(false);
    const flow = new Compaction({ ...t.io, deliver });
    flow.recover();
    const next = t.box.saved = { ...t.box.saved!, resume: false };
    await flush();
    expect(flow.injecting).toBeUndefined();
    expect(t.box.saved).toBe(next);
    flow.recover();
    await flush();
    expect(deliver.mock.calls[1][0]).toBe(next);
  });

  it.each(['撤权', '替换', '同号修改', '关闭', '改绑'])('退避中%s，旧回调不放行也不认领终态', async change => {
    const t = setup();
    t.io.deliver.mockRejectedValueOnce(Error('回滚'));
    t.flow.request('重点');
    await t.end();
    await t.end(packed);
    if (change === '撤权') t.box.allowed = false;
    if (change === '替换') t.box.saved = { ...t.box.saved!, id: 'other' };
    if (change === '同号修改') t.box.saved = { ...t.box.saved!, resume: !t.box.saved!.resume };
    if (change === '关闭') t.flow.dispose();
    if (change === '改绑') t.io.binding = () => ({ engine: 'pi', accountId: 'b', nativeId: 'new' });
    const pending = t.box.saved;
    await vi.advanceTimersByTimeAsync(60_000);
    if (change === '替换' || change === '同号修改' || change === '改绑') {
      expect(t.flow.injecting).toBeUndefined();
      expect(t.flow.retryPending).toBe(false);
      expect(t.flow.cancel()).toBe(false);
      expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'failed']);
      expect(t.io.settled.mock.calls).toEqual([[false, 'request']]);
    } else {
      expect(t.phases()).toEqual(['waiting', 'compact', 'inject']);
      counts(t, 0, 0, [], 1);
    }
    expect(t.io.release).not.toHaveBeenCalled();
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.box.saved).toBe(pending);
  });

  it('解扣事务首次拒绝：保留同一待办，原实例有限退避后只放行一次', async () => {
    const t = setup();
    t.flow.request('重点');
    await t.end();
    const id = t.box.saved!.id;
    t.io.deliver.mockRejectedValueOnce(Error('解扣事务回滚'));
    await t.end(packed);
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject']);
    expect(t.box.saved).toMatchObject({ id, stage: 'inject', resume: true });
    expect(t.box.saved).not.toHaveProperty('terminalClaimed');
    expect(t.io.settled).not.toHaveBeenCalled();
    expect(t.io.deliver).toHaveBeenCalledOnce();
    await vi.advanceTimersToNextTimerAsync();
    await flush();
    expect(t.io.deliver.mock.calls.map(([r]) => r.id)).toEqual([id, id]);
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'done']);
    expect(t.flow.injecting?.id).toBe(id);
    expect(t.box.saved?.terminalClaimed).toBe(true);
    counts(t, 0, 0, [true], 1);
  });

  it('每次通知都抛错，仍能压完、带回并结束等待', async () => {
    const t = setup();
    const publish = t.io.publish;
    t.io.publish = p => { publish(p); throw Error('通知'); };
    t.flow.start('manual');
    await flush();
    await t.end(packed);
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'done']);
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
    expect(read).toHaveBeenCalledOnce();
    expect(t.box.saved).toBe(old);
    counts(t, 1, 1, [false], 0);
    t.io.write = write;
    if (replace) { t.flow.request('新'); t.box.running = true; }
    t.flow.recover();
    expect(read).toHaveBeenCalledTimes(replace ? 1 : 2);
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
  it('手动：空闲直接原生压缩，不开整理轮', async () => {
    const t = setup();
    t.flow.start('manual', '重点');
    await flush();
    expect(t.io.holdQueued).toHaveBeenCalledOnce();
    expect(t.phases()).toEqual(['waiting', 'compact']);
    expect(t.io.compact.mock.calls).toEqual([['重点']]);
    expect(await t.end(packed)).toBe(true);
    expect(t.io.deliver).toHaveBeenCalledWith(expect.objectContaining({ stage: 'inject', resume: false }));
    expect(t.phases()).toEqual(['waiting', 'compact', 'inject', 'done']);
    expect(t.io.settled.mock.calls).toEqual([[true, 'manual']]);
    expect(t.flow.active).toBe(false);
    t.flow.delivered(t.box.saved!.id);
    expect(t.box.saved).toBeUndefined();
  });

  it('阈值：即使能插话也等安全点，不打断长时间运行的工具', async () => {
    const t = setup();
    Object.assign(t.box, { running: true, steerable: true });
    t.flow.start('threshold');
    await flush();
    expect(t.phases()).toEqual(['waiting']);
    await vi.advanceTimersByTimeAsync(COMPACT_LIMIT_MS * 3);
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.interrupt).not.toHaveBeenCalled();
    await t.end();
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledWith(expect.objectContaining({ resume: true }));
  });

  it('空闲到线：直接压缩，不续接', async () => {
    const t = setup();
    t.flow.usage(95, 100);
    expect(t.io.compact).toHaveBeenCalledOnce();
    await t.end(packed);
    expect(t.io.deliver).toHaveBeenCalledWith(expect.objectContaining({ resume: false }));
  });

  it('不能插话：等回合结束再压缩', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.start('manual');
    await flush();
    expect(t.io.compact).not.toHaveBeenCalled();
    await t.end();
    expect(t.io.compact).toHaveBeenCalledOnce();
  });

  it('模型请求：不再发整理提示，本回合结束就压缩并续接', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.request('');
    t.flow.request('接力重点');
    await t.end();
    expect(t.phases()).toEqual(['waiting', 'compact']);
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
    expect(t.io.compact).toHaveBeenCalledOnce();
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

  it('等待途中引擎先压了：不再压第二次', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.start('manual');
    await flush();
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now());
    await t.end();
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.deliver).toHaveBeenCalledOnce();
  });
});

describe('到线', () => {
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
    expect(t.io.compact).toHaveBeenCalledOnce();
    await t.end(packed);
    t.flow.usage(95, 100);
    expect(t.flow.active).toBe(false);
    t.flow.usage(20, 100);
    t.flow.usage(95, 100);
    expect(t.flow.active).toBe(true);
  });
});

describe('失败', () => {
  it.each(['manual', 'threshold'] as const)('%s 等待期间中断：不额外开轮或压缩', async origin => {
    const t = setup();
    t.box.running = true;
    t.flow.start(origin);
    expect(await t.end({ ...failed, interrupted: true })).toBe(false);
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.release).toHaveBeenCalledOnce();
    expect(t.phases()).toEqual(['waiting', 'failed']);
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
    expect(u.io.settled.mock.calls).toEqual([[false, undefined]]);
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
    expect(t.phases()).toEqual(['waiting', 'compact']);
    expect(t.io.compact).toHaveBeenCalledOnce();
  });

  it('停在压缩：查到已压完只带回，没压完接着重试', async () => {
    const t = setup(record({ stage: 'compact', attempt: 1, callAt: 5 }));
    t.box.completed = true;
    t.flow.recover();
    await flush();
    expect(t.io.completed).toHaveBeenCalledWith(5);
    expect(t.io.compact).not.toHaveBeenCalled();
    expect(t.io.deliver).toHaveBeenCalledOnce();
    const u = setup(record({ stage: 'compact', attempt: 1, callAt: 5 }));
    u.flow.recover();
    await flush();
    expect(u.box.saved).toMatchObject({ attempt: 2 });
  });

  it.each([false, true])('未消费 inject：投递中解扣、终态重入、重载均不重复收尾（有队尾 %s）', async more => {
    const t = setup(record({ stage: 'inject', resume: true, completedBinding: { engine: 'pi', accountId: 'a', nativeId: 'old' } }));
    const publish = t.io.publish;
    t.io.publish = p => { publish(p); if (p.phase === 'done' && t.progress.length === 1) t.flow.recover(); };
    let finish!: (value: boolean) => void;
    t.io.deliver.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    t.flow.recover();
    t.box.suspended = true;
    t.flow.recover();
    t.box.suspended = false;
    t.flow.recover();
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.phases()).toEqual([]);
    finish(more);
    await flush();
    t.flow.recover();
    await flush();
    expect(t.phases()).toEqual(['done']);
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.io.settled.mock.calls).toEqual(more ? [] : [[true, 'manual']]);
    expect(t.flow.injecting?.id).toBe('r');
    t.flow.dispose();
    const u = setup(t.box.saved);
    u.flow.recover();
    u.flow.recover();
    await flush();
    expect(u.io.unhold).toHaveBeenCalledOnce();
    expect(u.io.compact).not.toHaveBeenCalled();
    expect(u.io.deliver).not.toHaveBeenCalled();
    expect(u.io.settled).not.toHaveBeenCalled();
    expect(u.phases()).toEqual([]);
    expect(u.flow.injecting?.id).toBe('r');
    u.flow.delivered('r');
    expect(u.box.saved).toBeUndefined();
  });

  it('排空期间压完：首次解扣仍需收尾，后续解扣只保留引用', async () => {
    const t = setup();
    t.flow.start('manual');
    t.box.suspended = true;
    expect(await t.end(packed)).toBe(false);
    expect(t.io.deliver).not.toHaveBeenCalled();
    t.box.suspended = false;
    t.flow.recover();
    await flush();
    t.flow.recover();
    await flush();
    expect(t.phases()).toEqual(['waiting', 'compact', 'done']);
    expect(t.io.deliver).toHaveBeenCalledOnce();
    expect(t.io.settled.mock.calls).toEqual([[true, 'manual']]);
    expect(t.flow.injecting).toBeDefined();
  });

  it('原生自压缩已报完成，解扣和重载都不补报或主动续接', async () => {
    const t = setup();
    t.flow.compaction({ trigger: 'auto', phase: 'done' }, Date.now());
    t.flow.recover();
    await flush();
    expect(t.phases()).toEqual(['done']);
    t.flow.dispose();
    const u = setup(t.box.saved);
    u.flow.recover();
    await flush();
    expect(u.phases()).toEqual([]);
    for (const x of [t, u]) {
      expect(x.io.settled).not.toHaveBeenCalled();
      expect(x.io.deliver).not.toHaveBeenCalled();
      expect(x.flow.injecting?.origin).toBe('native');
    }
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
    t.box.running = true;
    t.flow.start('manual');
    await flush();
    t.box.suspended = true;
    expect(await t.end()).toBe(false);
    expect(t.box.saved).toMatchObject({ stage: 'waiting' });
    expect(t.io.compact).not.toHaveBeenCalled();
    t.box.suspended = false;
    t.flow.recover();
    await flush();
    expect(t.io.compact).toHaveBeenCalledOnce();
  });

  it('回合中途短暂等待重启：不丢压缩请求', async () => {
    const t = setup();
    t.box.running = true;
    t.flow.request('x');
    t.flow.recover();
    await t.end();
    expect(t.io.compact).toHaveBeenCalledOnce();
  });
});
