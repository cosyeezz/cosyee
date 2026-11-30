// FFmpeg（含 ffprobe）组件：没装时可在「本机组件」里一键安装到托管目录，之后跟其它组件一样检查 / 自动更新。
// 环境变量指定的程序和系统 PATH 里装的 ffmpeg 只显示，不更新；macOS 不提供自动下载。
import type { FfmpegEngine } from '../video/ffmpegEngine.js';
import { type AdapterInfo, type ComponentAdapter } from './common.js';

export function createFfmpegAdapter(engine: FfmpegEngine): ComponentAdapter {
  return {
    id: 'ffmpeg',
    name: 'FFmpeg',
    updatedBy: 'server',
    installable: engine.installable,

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
  };
}
