// GitHub CLI 组件：没装时可在「本机组件」里一键安装到 cosyee 目录，之后跟其它组件一样检查 / 自动更新。
// COSYEE_GH 指定的程序和系统里装的 gh 只显示，不更新。
import type { GhEngine } from '../gh/engine.js';
import { type AdapterInfo, type ComponentAdapter } from './common.js';

export function createGhAdapter(engine: GhEngine): ComponentAdapter {
  return {
    id: 'gh',
    name: 'GitHub CLI',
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
  };
}
