// 代理内核组件（mihomo / Xray）：内置代理 kernel 模式按需自动下载，也可在「本机组件」里安装、检查、更新。
import { compareVersions } from '../browser/install.js';
import type { KernelInstall } from '../proxy/kernel/install.js';
import type { AdapterInfo, ComponentAdapter } from './common.js';

export function createProxyKernelAdapter(install: KernelInstall, opts: { busy: () => number; beforeReplace: () => Promise<void>; afterUpdate?: () => Promise<void> }): ComponentAdapter {
  const kind = install.kind;
  return {
    id: kind,
    name: kind === 'mihomo' ? '代理内核（mihomo）' : '代理内核（Xray）',
    updatedBy: 'server',
    installable: true,

    async info(): Promise<AdapterInfo> {
      const s = install.status();
      return {
        installed: s.installed,
        custom: false,
        version: s.version,
        latest: s.latest,
        updateAvailable: s.installed && !!s.latest && !!s.version && compareVersions(s.latest, s.version) > 0,
        checkedAt: s.checkedAt,
        checkError: s.checkError,
        busy: opts.busy(),
        job: s.installing ? { kind: s.installed ? 'update' : 'install', state: 'running', error: null } : s.error ? { kind: s.installed ? 'update' : 'install', state: 'failed', error: s.error } : null,
      };
    },

    check: () => install.check(),

    // 替换前停掉正在跑的内核，装好后按当前订阅重新拉起
    async update(): Promise<void> {
      await install.install(opts.beforeReplace);
      await opts.afterUpdate?.();
    },

    log: (from) => install.log(from),
  };
}
