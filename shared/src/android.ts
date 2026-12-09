// 工具箱「安卓模拟器」的接口类型。
//
// 路由（server/src/android/routes.ts）：
// 管理接口（本机与已鉴权的远程页面都可访问）：
//   GET    /api/android/state                         SDK、AVD 列表、备份、共享开关、machine
//   POST   /api/android/avd            {name,preset}  新建设备
//   POST   /api/android/avd/:name/start   {cold?,wipe?}  远程发起自动带 -no-window
//   POST   /api/android/avd/:name/stop
//   POST   /api/android/avd/:name/clone   {target}
//   POST   /api/android/avd/:name/rename       AndroidRenameRequest
//   POST   /api/android/avd/:name/backup
//   POST   /api/android/avd/:name/restore {file}    从备份恢复成名为 :name 的设备（:name 不能已存在）
//   POST   /api/android/avd/:name/phone   {number}  本机号码（null 恢复默认），下次由 Cosyee 启动时生效
//   POST   /api/android/avd/:name/carrier {mccmnc}  运营商（null 恢复默认）
//   POST   /api/android/avd/:name/proxy   {enabled,url}
//   DELETE /api/android/avd/:name
//   POST   /api/android/device/:serial/sms     {from,text}
//   POST   /api/android/device/:serial/install?name=  请求体是 APK 文件内容
//   POST   /api/android/device/:serial/open    {kind:'settings'|'play'}
//   GET    /api/android/device/:serial/screenshot     PNG
//   POST   /api/android/share     {enabled}          允许其他设备投屏本机模拟器
//   POST   /api/android/share/grant                  临时授权 2 分钟投屏（仅内存，不写盘）
// 本机接口（要求 fromLocal，桌面客户端切到远程后经 local_remote 桥发给本机 7878）：
//   GET    /api/android/remote                       tailnet 上各台 Cosyee 的共享信息
//   POST   /api/android/remote/mirror {machine,serial}
//   GET    /api/android/remote/mirror                投屏中的会话
//   DELETE /api/android/remote/mirror/:id
// tailnet 对端可访问（共享开关打开或临时授权有效、Tailscale 模式或本机回环）：
//   GET    /api/android/share                        AndroidShareInfo
//   WS     /api/android/share/tunnel?port=N          与本机 127.0.0.1:N 双向转发（N=5037 或 27183–27199）

export const ANDROID_AVD_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const ANDROID_SERIAL_RE = /^emulator-\d{4,5}$/;
export const ANDROID_ADB_PORT = 5037;
export const ANDROID_FORWARD_PORT_MIN = 27183;
export const ANDROID_FORWARD_PORT_MAX = 27199;

export type AndroidDeviceKind = 'phone' | 'foldable' | 'tablet';

export interface AndroidPreset {
  id: string;
  name: string;
  /** 写进 config.ini 的 hw.device.name */
  device: string;
  width: number;
  height: number;
  density: number;
  /** 真机机型表展开的预设才有：品牌、型号、类型，以及屏幕信息（折叠屏的内屏 / 外屏） */
  brand?: string;
  model?: string;
  kind?: AndroidDeviceKind;
  screen?: string;
  inches?: number;
  ppi?: number;
  year?: number;
}

export interface AndroidCarrier {
  mccmnc: string;
  /** 界面显示名 */
  label: string;
  /** 写进 numeric_operator.xml 的运营商名（ASCII） */
  name: string;
  /** 国家电话区号（不带 +），用于按号码推荐运营商 */
  cc: string;
}

export interface AndroidAvd {
  name: string;
  /** config.ini 的 hw.device.name（pixel_8 等） */
  device: string | null;
  api: number | null;
  abi: string | null;
  width: number | null;
  height: number | null;
  running: boolean;
  /** sys.boot_completed=1，系统已开机完成可投屏/操作 */
  booted: boolean;
  /** 运行中且 adb 能看到时的 emulator-NNNN */
  serial: string | null;
  /** Cosyee 设置的本机号码（数字，含国家区号）；null 表示用系统镜像默认值 */
  phoneNumber: string | null;
  /** Cosyee 设置的运营商 MCC+MNC；null 表示用系统镜像默认值 */
  carrier: string | null;
  proxy: { enabled: boolean; url: string };
  /** 号码 / 运营商 / 代理改过之后还没按新设置重启 */
  pendingRestart: boolean;
  /** 当前运行实例是不是 Cosyee 启动的（不是时号码、运营商设置不生效） */
  startedByCosyee: boolean;
  /** 最近一次后台操作（启动、关机、克隆、备份、恢复）的错误 */
  lastError: string | null;
}

export interface AndroidBackup {
  file: string;
  avd: string;
  at: number;
  bytes: number;
}

export interface AndroidSdkInfo {
  root: string;
  /** 模拟器套件四个包都在 */
  installed: boolean;
  adb: string | null;
  emulator: string | null;
  scrcpy: string | null;
  platformToolsVersion: string | null;
  emulatorVersion: string | null;
  /** 已装的系统镜像（sdk 相对路径，如 system-images/android-37.0/google_apis_playstore/arm64-v8a/） */
  systemImages: string[];
  /** Windows 上 emulator -accel-check 不通过时的提示；其它情况 null */
  accel: string | null;
}

export interface AndroidRenameRequest { target: string }

export interface AndroidState {
  /** 本机短名（与 AndroidShareInfo.machine 同源） */
  machine: string;
  sdk: AndroidSdkInfo;
  avds: AndroidAvd[];
  backups: AndroidBackup[];
  backupDir: string;
  share: { enabled: boolean; /** 当前服务处于 Tailscale 模式，对端可连 */ reachable: boolean };
  presets: AndroidPreset[];
  carriers: AndroidCarrier[];
  /** 正在进行的长操作（启动、关机、克隆、备份、恢复），key 为 AVD 名 */
  busy: Record<string, string>;
  /** 本机默认路由走代理软件的 TUN 网卡（全局代理），模拟器不开代理也会走它；没有为 null */
  hostTun?: { iface: string; procs: string[] } | null;
}

export interface AndroidShareDevice {
  serial: string;
  avd: string;
  api: number | null;
  booted?: boolean;
}

export type AndroidShareInfo =
  | { machine: string; disabled?: false; devices: AndroidShareDevice[]; forwardPort: number; adbVersion: string | null }
  | { machine: string; disabled: true };

export interface AndroidRemote {
  machine: string;
  /** 本机（经回环自己投自己，用于测试） */
  self: boolean;
  online: boolean;
  /** 对端没装新版 Cosyee、连不上等 */
  error: string | null;
  info: AndroidShareInfo | null;
}

export interface AndroidRemoteList {
  remotes: AndroidRemote[];
  /** 本机 adb 版本，对端版本不一致时投屏会失败 */
  adbVersion: string | null;
}

export interface AndroidMirror {
  id: string;
  machine: string;
  serial: string;
  avd: string | null;
  startedAt: number;
}

/** 服务器下拉里另一台机器的模拟器（本机服务端代那台机器读它的 /api/android/state）：GET /api/android/remote/avds?machine=<短名> */
export interface AndroidRemoteAvdItem {
  name: string;
  running: boolean;
  booted: boolean;
  serial: string | null;
  /** 那台机器上正在进行的长操作（启动、关机…）；没有为 null */
  busy: string | null;
}

export interface AndroidRemoteAvds {
  machine: string;
  avds: AndroidRemoteAvdItem[];
  /** 连不上、那台机器没装新版 Cosyee 等；有错误时 avds 为空 */
  error: string | null;
}
