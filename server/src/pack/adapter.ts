// 管理包接入「本机组件」：状态、检查、安装 / 更新，以及部件的单独安装、开关与登录。
import type { ComponentAdapter, PartLoginStatus } from '../components/common.js';
import { HttpError } from '../workspaces.js';
import type { PackManager } from './manager.js';

export interface PackPartLogin {
  /** 读取本地登录态（不联网），挂到 ComponentPart.login */
  info(): { loggedIn: boolean | null; account?: string | null };
  status(): Promise<PartLoginStatus> | PartLoginStatus;
  start(): Promise<PartLoginStatus> | PartLoginStatus;
  cancel(): Promise<PartLoginStatus> | PartLoginStatus;
  dispose?(): void;
}

export interface PackAdapterOptions {
  /** partId → 登录控制器 */
  logins?: Record<string, PackPartLogin>;
}

export function createPackAdapter(m: PackManager, opts?: PackAdapterOptions): ComponentAdapter {
  const logins = opts?.logins;
  const requireLogin = (partId: string): PackPartLogin => {
    const l = logins && Object.hasOwn(logins, partId) ? logins[partId] : undefined;
    if (!l) throw new HttpError(404, '该部件不支持登录');
    return l;
  };
  return {
    id: m.def.id,
    name: m.def.name,
    updatedBy: 'server',
    installable: true,
    async info() {
      const s = m.status();
      const parts = logins
        ? s.parts.map((p) => (Object.hasOwn(logins, p.id) ? { ...p, login: logins[p.id]!.info() } : p))
        : s.parts;
      return {
        installed: s.installed,
        custom: false,
        version: s.version,
        latest: s.latest,
        updateAvailable: s.updateAvailable,
        checkedAt: s.checkedAt,
        checkError: null,
        // 命令在代理自己的进程里跑，这里没有可统计的占用
        busy: 0,
        job: s.job,
        parts,
      };
    },
    check: () => m.check(),
    update: () => m.update(),
    log: (from) => m.log(from),
    dispose: () => {
      m.dispose();
      if (logins) for (const l of Object.values(logins)) l.dispose?.();
    },
    parts: {
      async install(partId) {
        m.install(partId);
      },
      wait: (partId) => m.waitTarget(partId),
      async setEnabled(partId, enabled) {
        m.setToolEnabled(partId, enabled);
      },
      async setLevel(partId, level) {
        m.setToolLevel(partId, level);
      },
      ...(logins && Object.keys(logins).length > 0
        ? {
            login: {
              status: async (partId) => requireLogin(partId).status(),
              start: async (partId) => requireLogin(partId).start(),
              cancel: async (partId) => requireLogin(partId).cancel(),
            },
          }
        : {}),
    },
  };
}
