// yt-dlp 组件：没装时可在「本机组件」里一键安装到托管目录，之后跟其它组件一样检查 / 自动更新。
// 环境变量指定的程序和系统 PATH 里装的 yt-dlp 只显示，不更新。
// 视频下载设置（时长上限、每日上限）与视频缓存清理也挂在这个组件下，在客户端「组件」页设置。
import type { ComponentSettingsView, VideoSettings } from '@cosyee/shared';
import type { YtdlpEngine } from '../video/ytdlpEngine.js';
import { type AdapterInfo, type ComponentAdapter } from './common.js';

/** VideoService 的设置与缓存入口（video 服务在组件列表之后创建，用闭包懒取） */
export interface YtdlpVideoSettings {
  settings(): VideoSettings;
  setSettings(patch: Partial<VideoSettings>): VideoSettings;
  clearCache(): Promise<void>;
  cacheBytes(): Promise<number>;
}

async function view(video: YtdlpVideoSettings, s: VideoSettings): Promise<ComponentSettingsView> {
  return {
    fields: [
      { key: 'maxMinutes', label: '时长上限', unit: '分钟', value: s.maxMinutes, min: 1, max: 180,
        hint: '超过这个时长的视频不下载' },
      { key: 'dailyLimit', label: '每日上限', unit: '个/平台', value: s.dailyLimit, min: 1, max: 100,
        hint: '每个视频平台每天最多解析的链接数' },
    ],
    cache: { bytes: await video.cacheBytes().catch(() => 0), hint: '视频缓存保留 7 天，总量超过 5 GB 时先删最久没用的' },
  };
}

export function createYtdlpAdapter(engine: YtdlpEngine, video?: YtdlpVideoSettings): ComponentAdapter {
  return {
    id: 'ytdlp',
    name: 'yt-dlp',
    updatedBy: 'server',
    installable: true,

    async info(): Promise<AdapterInfo> {
      const s = await engine.status();
      return {
        installed: s.installed,
        custom: s.custom,
        version: s.version,
        latest: s.latest,
        updateAvailable: s.updateAvailable,
        checkedAt: s.checkedAt,
        checkError: s.checkError,
        busy: 0,
        job: s.job,
      };
    },

    check: () => engine.check(),
    update: () => engine.install(),
    restore: (latest, checkedAt) => engine.restore(latest, checkedAt),
    log: (from) => engine.log(from),
    dispose: () => engine.dispose(),
    ...(video ? {
      settings: {
        get: () => view(video, video.settings()),
        set: async (patch) => view(video, video.setSettings(patch)),
        clearCache: () => video.clearCache(),
      },
    } : {}),
  };
}
