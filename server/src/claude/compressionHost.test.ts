import { expect, it, vi } from 'vitest';
import type { CompressionProgress } from '@cosyee/shared';
import { openObservability } from '../observability/host.js';
import { CompressionHost } from './compressionHost.js';

const id = 'main';
const progress = (phase: CompressionProgress['phase'], changes: Partial<CompressionProgress> = {}): CompressionProgress =>
  ({ origin: 'manual', phase, startedAt: 1000, ...changes });

function setup() {
  const publish = vi.fn();
  return { host: new CompressionHost(publish), publish };
}

it('各阶段都推送给页面，断线后能读到最新阶段；带回内容结束前一直占用', () => {
  const { host, publish } = setup();
  for (const phase of ['waiting', 'check', 'compact', 'inject'] as const) {
    host.apply(id, progress(phase));
    expect(host.snapshot(id)?.phase).toBe(phase);
    expect(host.active.has(id)).toBe(true);
  }
  host.apply(id, progress('done', { after: 50 }));
  expect(host.active.has(id)).toBe(false);
  expect(host.snapshot(id)).toMatchObject({ phase: 'done', after: 50 });
  expect(publish).toHaveBeenCalledTimes(5);
  expect(publish).toHaveBeenCalledWith(id);
});

it('引擎自己发起的压缩只显示进度，不占用会话', () => {
  const { host } = setup();
  host.apply(id, progress('compact', { origin: 'native' }));
  expect(host.snapshot(id)?.phase).toBe('compact');
  expect(host.active.has(id)).toBe(false);
});

it('新一次压缩不沿用上一次的错误和结果', () => {
  const { host } = setup();
  host.apply(id, progress('failed', { error: '上次失败', after: 50 }));
  host.apply(id, progress('waiting', { startedAt: 2000 }));
  expect(host.snapshot(id)).toEqual(progress('waiting', { startedAt: 2000 }));
});

it('进程退出时没做完的标为失败并放开占用，已结束的保持原样', () => {
  const { host } = setup();
  host.apply(id, progress('compact'));
  host.interrupted(id);
  expect(host.active.has(id)).toBe(false);
  expect(host.snapshot(id)).toMatchObject({ phase: 'failed', error: '引擎已退出，压缩中断' });

  host.apply(id, progress('done', { startedAt: 2000 }));
  host.interrupted(id);
  expect(host.snapshot(id)?.phase).toBe('done');
});

it('只能收起已结束的进度', () => {
  const { host, publish } = setup();
  host.apply(id, progress('compact'));
  host.dismiss(id);
  expect(host.snapshot(id)?.phase).toBe('compact');

  host.finish(id, '压缩失败');
  expect(host.snapshot(id)).toMatchObject({ phase: 'failed', error: '压缩失败' });
  publish.mockClear();
  host.dismiss(id);
  expect(host.snapshot(id)).toBeUndefined();
  expect(publish).toHaveBeenCalledOnce();
});

it('删除会话和关停时清掉占用与进度', () => {
  const { host, publish } = setup();
  host.apply(id, progress('compact'));
  host.apply('other', progress('compact'));
  host.forget(id);
  expect(host.active).toEqual(new Set(['other']));
  expect(host.snapshot(id)).toBeUndefined();
  publish.mockClear();
  host.clear();
  expect(publish.mock.calls).toEqual([['other']]);
  expect(host.active.size).toBe(0);
  expect(host.snapshot('other')).toBeUndefined();
});

it('每次压缩只记一次用时，重复的结束状态不重复计', async () => {
  const app = await openObservability();
  try {
    const { host } = setup();
    host.apply(id, progress('done'));
    expect((await app.overview()).rows).toHaveLength(0);
    host.apply(id, progress('compact', { startedAt: 2000 }));
    host.apply(id, progress('done', { startedAt: 2000 }));
    host.apply(id, progress('done', { startedAt: 2000 }));
    host.apply(id, progress('waiting', { startedAt: 3000 }));
    host.finish(id, '失败');
    expect((await app.overview()).rows).toContainEqual(expect.objectContaining({ metric: 'context.compress', n: 2, p95: expect.any(Number) }));
  } finally { await app.close(); }
});
