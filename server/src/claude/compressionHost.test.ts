import { describe, expect, it, vi } from 'vitest';
import { openObservability, turnObserver } from '../observability/host.js';
import { CompactAdvisor } from './compactAdvisor.js';
import { CompressionHost, type CompactFlow } from './compressionHost.js';

const ok = { ok: true, compactedInTurn: false, interrupted: false, compactRequestedInTurn: false };
const id = 'main';

function setup(policy: 'native' | 'host') {
  let time = 1000;
  const now = () => time;
  const advisor = new CompactAdvisor({ now, limits: () => ({ window: 200000, autoAt: null }) });
  const publish = vi.fn();
  const host = new CompressionHost({ advisor: () => advisor, now, decisions: () => [], publish });
  host.advisors.set(id, advisor);
  const port = host.connect(id, () => policy);
  const flow: CompactFlow = {
    origin: 'manual', stage: 'check', held: [], startedAt: time, cwd: '.', userFocus: 'user',
    config: { model: 'sonnet', effort: 'medium' },
  };
  return { host, port, advisor, flow, advance: () => { time += 3600001; } };
}

it('原生压缩只采用本轮真实起点，重复边界和缺失起点不产生时长', async () => {
  const app = await openObservability();
  try {
    const { host } = setup('native');
    const turn = turnObserver()!;
    const port = host.connect(id, () => 'native', turn);
    port.boundary();
    port.nativeStart!();
    turn.end();
    port.boundary();
    expect((await app.overview()).rows).toHaveLength(0);
    port.nativeStart!();
    port.boundary();
    port.boundary();
    host.show(id, 'native', 'compact');
    port.boundary();
    expect((await app.overview()).rows).toContainEqual(expect.objectContaining({ metric: 'context.compress', n: 2, p95: expect.any(Number) }));
  } finally { await app.close(); }
});

describe.each(['claude', 'agy', 'pi', 'codex'])('%s 宿主压缩契约', engine => {
  const policy = engine === 'agy' || engine === 'codex' ? 'host' : 'native';
  it('手动整理只发一次清单，合并重点，断线可读取最新阶段', () => {
    const { host, flow, port } = setup(policy);
    host.show(id, 'manual', 'waiting');
    expect(host.snapshot(id)?.phase).toBe('waiting');
    host.dismiss(id, true);
    expect(host.snapshot(id)).toBeUndefined();
    host.begin(id, flow);
    expect(host.checklist(id)).toContain('record_decision');
    expect(port.request('model')).not.toContain('record_decision');
    expect(host.endStage(id, flow, ok, true).command).toBe('/compact model user');
    expect(host.snapshot(id)?.phase).toBe('compact');
    port.boundary(50);
    expect(host.snapshot(id)?.phase).toBe('restore');
    expect(host.endStage(id, flow, { ...ok, compactedInTurn: true }, true).resume).toBe(false);
    expect(host.snapshot(id)).toMatchObject({ phase: 'done', after: 50 });
  });
  it('主动请求失败无边界时不续跑，下周期恢复清单', () => {
    const { host, flow, port } = setup(policy);
    expect(port.request('first')).toContain('record_decision');
    expect(port.request('second')).not.toContain('record_decision');
    flow.origin = 'request';
    flow.stage = 'compact';
    host.begin(id, flow);
    expect(host.endStage(id, flow, ok, true).resume).toBe(false);
    expect(host.snapshot(id)?.phase).toBe('failed');
    expect(port.request('retry')).toContain('record_decision');
  });
  it('达到阈值时不会在后台忙碌或原生压缩完成后重复执行', () => {
    const { host, port, advisor } = setup(policy);
    if (engine === 'claude') port.assistant({ input_tokens: 150000 });
    else port.usage(150000, 200000);
    const start = vi.fn();
    expect(advisor.reminder()).toBeTruthy();
    expect(host.startDue(id, () => false, start)).toBe(false);
    expect(host.startDue(id, () => true, start)).toBe(policy === 'host');
    port.boundary();
    expect(host.startDue(id, () => true, start)).toBe(false);
    expect(advisor.used).toBe(0);
  });
  it('发送前按重建状态或真实缓存期限判断', () => {
    const { port, advisor, advance } = setup(policy);
    port.usage(150000, 200000);
    advance();
    expect(advisor.shouldPreCompact(false)).toBe(false);
    expect(advisor.shouldPreCompact(true)).toBe(true);
    port.usage(150000, 200000, 3600000);
    advance();
    expect(advisor.shouldPreCompact(false)).toBe(true);
  });
  it('闲置压缩无续跑，清单轮原生抢先完成后不重复发命令', () => {
    const { host, flow, port } = setup(policy);
    flow.origin = 'idle';
    host.begin(id, flow);
    port.boundary();
    expect(host.endStage(id, flow, { ...ok, compactedInTurn: true }, true)).toEqual({ command: null, resume: false });
    host.forget(id);
    expect(host.snapshot(id)).toBeUndefined();
  });
});

it('自动压缩被拦后超过五分钟不中断，重复拦截保留请求且不干扰宿主压缩', () => {
  vi.useFakeTimers();
  try {
    const interrupt = vi.fn();
    const advisor = new CompactAdvisor({ limits: () => null });
    const host = new CompressionHost({ now: Date.now, advisor: () => advisor, decisions: () => [], publish: vi.fn(), interrupt });
    host.advisors.set(id, advisor);
    const port = host.connect(id, () => 'native');
    port.checklist();
    for (const origin of ['threshold', 'request']) {
      if (origin === 'request') port.request('private-focus');
      host.show(id, 'native', 'compact');
      host.blocked(id);
      expect(host.snapshot(id)).toMatchObject({ phase: 'check', origin });
      vi.advanceTimersByTime(360_000);
      expect(interrupt).not.toHaveBeenCalled();
    }
    expect(advisor.requested).toBe(true);
    host.begin(id, { ...setup('native').flow, origin: 'request', stage: 'compact' });
    host.blocked(id);
    expect(host.snapshot(id)?.phase).toBe('compact');
    host.clear();
  } finally {
    vi.useRealTimers();
  }
});

it('边界收尾：超时中断后的迟到边界不提前放行', () => {
  vi.useFakeTimers();
  try {
    const { advisor, flow } = setup('native');
    const settled = vi.fn();
    const host = new CompressionHost({ now: Date.now, advisor: () => advisor, decisions: () => [], publish: vi.fn(), settled });
    const port = host.connect(id, () => 'native');
    host.begin(id, flow);
    host.show(id, 'manual', 'compact');
    vi.advanceTimersByTime(300000);
    port.boundary();
    expect(settled).not.toHaveBeenCalled();
    host.finish(id);
    host.begin(id, flow);
    port.boundary();
    expect(settled).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledWith(id, flow);
  } finally { vi.useRealTimers(); }
});

it('压缩长期没有完成边界时中断回合并保留超时原因', () => {
  vi.useFakeTimers();
  try {
    const advisor = new CompactAdvisor({ now: () => 1000, limits: () => ({ window: 200000, autoAt: null }) });
    const interrupt = vi.fn();
    const publish = vi.fn();
    const host = new CompressionHost({
      now: () => 1000,
      advisor: () => advisor,
      decisions: () => [],
      publish,
      interrupt,
      compactTimeoutMs: 100,
    });
    host.advisors.set(id, advisor);
    const flow: CompactFlow = {
      origin: 'request', stage: 'compact', held: [], startedAt: 1000, cwd: '.',
      config: { model: 'sonnet', effort: 'medium' },
    };

    host.begin(id, flow);
    vi.advanceTimersByTime(99);
    expect(interrupt).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(interrupt).toHaveBeenCalledWith(id);
    expect(host.snapshot(id)).toMatchObject({ phase: 'compact', error: '压缩超时' });

    const outcome = host.endStage(id, flow, { ...ok, interrupted: true }, true);
    expect(outcome).toEqual({ command: null, resume: false });
    expect(host.snapshot(id)).toMatchObject({ phase: 'failed', error: '压缩超时' });
  } finally {
    vi.useRealTimers();
  }
});
