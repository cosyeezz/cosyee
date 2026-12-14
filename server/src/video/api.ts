// 视频服务对外接口（HTTP 路由只依赖这个接口；实现见 service.ts）。

import type { VideoError, VideoErrorCode, VideoJobView, VideoSettings, VideoStatus } from '@cosyee/shared';

export type FrameMode = 'screen' | 'general';

export interface InspectOptions {
  profile?: string;
  mode?: FrameMode;
  /** false = 不做语音转写（平台字幕仍会用） */
  transcript?: boolean;
  /** 发起任务的会话 id（CLI 从 COSYEE_SESSION_ID 带上） */
  sessionId?: string | null;
}

/** 任务完成后给模型的结果（路径都是绝对路径） */
export interface VideoResult {
  key: string;
  /** 缓存目录 */
  dir: string;
  indexPath: string;
  /** 网格图路径，按时间顺序 */
  sheets: string[];
  /** 缓存里的视频文件；图文笔记 / 只出概览时没有 */
  videoPath?: string;
  /** 图文笔记的图片 */
  images?: string[];
  /** 超长只出概览、只处理了前 N 分钟等说明 */
  note?: string;
}

export interface ZoomRequest {
  key: string;
  /** 秒 */
  from: number;
  to: number;
  fps?: number;
  count?: number;
  maxEdge?: number;
}

export interface ZoomResult {
  dir: string;
  frames: Array<{ path: string; time: number }>;
}

export interface VideoApi {
  /** 提交或复用任务（同一缓存键已有完成结果时直接返回 done 的任务）；来源解析失败时返回 stage=error 的任务 */
  inspect(input: string, opts: InspectOptions): VideoJobView;
  job(id: string): VideoJobView | null;
  result(id: string): VideoResult | null;
  /** 等任务结束（done/error/cancelled）或超时，返回当前快照 */
  wait(id: string, ms: number): Promise<VideoJobView | null>;
  /** 从缓存的视频文件抽更密 / 更清晰的帧，不联网；失败抛 VideoFailure */
  frames(req: ZoomRequest): Promise<ZoomResult>;
  status(): Promise<VideoStatus>;
  cancel(id: string): boolean;
  clearCache(): Promise<void>;
  settings(): VideoSettings;
  setSettings(patch: Partial<VideoSettings>): VideoSettings;
}

/** 带错误码的失败（流水线各处抛它，任务把它转成 VideoJobView.error） */
export class VideoFailure extends Error {
  readonly code: VideoErrorCode;
  readonly hint?: string;
  constructor(code: VideoErrorCode, message: string, hint?: string) {
    super(message);
    this.name = 'VideoFailure';
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }
  toView(): VideoError {
    return { code: this.code, message: this.message, ...(this.hint ? { hint: this.hint } : {}) };
  }
}
