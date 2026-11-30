// 视频理解任务列表（WS video.job 推送的快照，按 id 覆盖）。纯函数，无副作用。

import type { VideoJobView } from '@cosyee/shared';

/** 完成 / 取消的任务显示多久后淡出移除 */
export const VIDEO_DONE_LINGER_MS = 6000;
/** 最多保留的任务数（防止长时间不关页面时堆积） */
const MAX_JOBS = 20;

export const isFinished = (j: VideoJobView) => j.stage === 'done' || j.stage === 'error' || j.stage === 'cancelled';

/** 按 id 覆盖；比已有快照旧的推送丢弃（重连后补拉的快照可能比 WS 推送晚到） */
export function upsertVideoJob(list: readonly VideoJobView[], job: VideoJobView): VideoJobView[] {
  const i = list.findIndex((j) => j.id === job.id);
  if (i >= 0) {
    if (list[i]!.updatedAt > job.updatedAt) return list as VideoJobView[];
    const out = list.slice();
    out[i] = job;
    return out;
  }
  const out = [...list, job];
  return out.length > MAX_JOBS ? out.slice(out.length - MAX_JOBS) : out;
}

/** 当前会话可见的任务：会话匹配或没带会话的 */
export function visibleVideoJobs(list: readonly VideoJobView[], sessionId: string | null): VideoJobView[] {
  return list.filter((j) => j.sessionId === null || j.sessionId === sessionId);
}

/** 去掉已到期的完成 / 取消任务（出错的保留到用户关闭）；dismissed 是用户手动关掉的 id */
export function pruneVideoJobs(list: readonly VideoJobView[], now: number, dismissed: ReadonlySet<string>): VideoJobView[] {
  return list.filter((j) => {
    if (dismissed.has(j.id)) return false;
    if (j.stage === 'done' || j.stage === 'cancelled') return now - j.updatedAt < VIDEO_DONE_LINGER_MS;
    return true;
  });
}

/** 等待平台间隔的剩余毫秒（按推送时刻本地倒计时） */
export function waitRemaining(j: VideoJobView, now: number): number {
  if (j.stage !== 'waiting' || j.waitMs == null) return 0;
  return Math.max(0, j.waitMs - (now - j.updatedAt));
}
