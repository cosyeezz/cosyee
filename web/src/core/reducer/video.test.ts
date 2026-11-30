import type { VideoJobView } from '@cosyee/shared';
import { describe, expect, it } from 'vitest';
import { pruneVideoJobs, upsertVideoJob, VIDEO_DONE_LINGER_MS, visibleVideoJobs, waitRemaining } from './video';

const job = (p: Partial<VideoJobView>): VideoJobView => ({
  id: 'j1', key: 'youtube:abc', source: 'https://youtu.be/abc', platform: 'youtube', sessionId: 's1',
  stage: 'queued', createdAt: 0, updatedAt: 0, ...p,
});

describe('视频任务列表', () => {
  it('按 id 覆盖，旧快照丢弃', () => {
    let l = upsertVideoJob([], job({ updatedAt: 10, stage: 'downloading', pct: 10 }));
    l = upsertVideoJob(l, job({ updatedAt: 20, stage: 'downloading', pct: 50 }));
    expect(l).toHaveLength(1);
    expect(l[0]!.pct).toBe(50);
    l = upsertVideoJob(l, job({ updatedAt: 15, stage: 'downloading', pct: 30 }));
    expect(l[0]!.pct).toBe(50);
    l = upsertVideoJob(l, job({ id: 'j2', updatedAt: 1 }));
    expect(l.map((j) => j.id)).toEqual(['j1', 'j2']);
  });

  it('按会话过滤：本会话与无会话的可见', () => {
    const l = [job({ id: 'a', sessionId: 's1' }), job({ id: 'b', sessionId: 's2' }), job({ id: 'c', sessionId: null })];
    expect(visibleVideoJobs(l, 's1').map((j) => j.id)).toEqual(['a', 'c']);
    expect(visibleVideoJobs(l, null).map((j) => j.id)).toEqual(['c']);
  });

  it('完成 / 取消的过一会儿移除，出错的保留到用户关闭', () => {
    const l = [
      job({ id: 'done', stage: 'done', updatedAt: 0 }),
      job({ id: 'cancel', stage: 'cancelled', updatedAt: 0 }),
      job({ id: 'err', stage: 'error', updatedAt: 0, error: { code: 'NETWORK', message: 'x' } }),
      job({ id: 'run', stage: 'frames', updatedAt: 0 }),
    ];
    expect(pruneVideoJobs(l, 1000, new Set()).map((j) => j.id)).toEqual(['done', 'cancel', 'err', 'run']);
    expect(pruneVideoJobs(l, VIDEO_DONE_LINGER_MS, new Set()).map((j) => j.id)).toEqual(['err', 'run']);
    expect(pruneVideoJobs(l, VIDEO_DONE_LINGER_MS, new Set(['err'])).map((j) => j.id)).toEqual(['run']);
  });

  it('等待倒计时', () => {
    const j = job({ stage: 'waiting', waitMs: 20_000, updatedAt: 1000 });
    expect(waitRemaining(j, 6000)).toBe(15_000);
    expect(waitRemaining(j, 60_000)).toBe(0);
    expect(waitRemaining(job({ stage: 'frames' }), 0)).toBe(0);
  });
});
