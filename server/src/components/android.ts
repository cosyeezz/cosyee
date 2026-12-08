// 安卓模拟器组件：SDK 套件（platform-tools / emulator / platform / Google Play 系统镜像）走腾讯镜像安装和更新，
// 部件 scrcpy（远程投屏用）和 Android Studio（可选）单独安装。系统里已装的只显示，不管理。
// 有模拟器或投屏在运行时 busy > 0，调度器不会自动更新。
import type { AndroidService } from '../android/service.js';
import { HttpError } from '../workspaces.js';
import { type AdapterInfo, type ComponentAdapter } from './common.js';

export function createAndroidAdapter(android: AndroidService): ComponentAdapter {
  const inst = android.installer;
  return {
    id: 'android',
    name: '安卓模拟器',
    updatedBy: 'server',
    installable: true,

    async info(): Promise<AdapterInfo> {
      const s = inst.status();
      const busy = await android.busyCount().catch(() => 0);
      return {
        installed: s.installed,
        custom: false,
        version: s.version,
        latest: s.latest,
        updateAvailable: s.updateAvailable,
        checkedAt: s.checkedAt,
        checkError: s.checkError,
        busy,
        job: s.job,
        parts: inst.partStatus(),
      };
    },

    check: () => inst.check(),
    update: () => inst.install(),
    restore: (latest, checkedAt) => inst.restore(latest, checkedAt),
    log: (from) => inst.log(from),
    // installer 随 AndroidService.dispose() 一起停

    parts: {
      async install(partId) {
        inst.installPart(partId);
      },
      wait: (partId) => inst.waitPart(partId),
      async setEnabled() {
        throw new HttpError(404, '这个部件没有开关');
      },
    },
  };
}
