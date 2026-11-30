// 管理包共用类型：依赖安装器接口。
// 包目录 root = <数据目录>/<包>（如 ~/.cosyee/offices），下设 bin/、venv/、node/、node_modules/ 及各工具目录 tools/<id>/。

export interface DepContext {
  /** 包目录 */
  root: string;
  fetchFn: typeof globalThis.fetch;
  log: (line: string) => void;
  signal: AbortSignal;
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
}

export interface DepState {
  installed: boolean;
  version: string | null;
  /** 用的是系统里已有的（PATH 上找到），不由我们托管更新 */
  system?: boolean;
}

export interface DepInstaller {
  id: string;
  /** 界面名 */
  name: string;
  /** 当前平台是否支持托管安装；不支持时 install 抛出带系统包提示的错误 */
  managed(platform: NodeJS.Platform): boolean;
  /** 读当前状态：不联网、不抛错；可以同步跑 `--version` 之类（超时 10s） */
  detect(root: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): DepState;
  /** 安装 / 更新到最新；结束才返回，失败抛错 */
  install(ctx: DepContext): Promise<void>;
  /** 查最新版本号（与 detect().version 同一口径）；不支持返回 null */
  latest?(fetchFn: typeof globalThis.fetch, platform: NodeJS.Platform, arch: string): Promise<string | null>;
  /** 运行时要加进 PATH 的目录（托管安装的位置；未安装时也返回，调用方会过滤不存在的） */
  binDirs(root: string, platform: NodeJS.Platform): string[];
  /** 为 true 时把 binDirs 拼在原 PATH 之后（避免自带的 python.exe 等通用程序遮蔽托管或系统环境） */
  pathLast?: boolean;
  /** 运行时额外环境变量（如 TESSDATA_PREFIX） */
  env?(root: string, platform: NodeJS.Platform): Record<string, string>;
}
