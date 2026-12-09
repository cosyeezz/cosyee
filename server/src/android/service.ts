// 工具箱「安卓模拟器」的服务端：本机 AVD 管理 + 跨机共享 / 投屏。
// 设置存 <cosyeeHome>/android.json；影子系统镜像目录在 <cosyeeHome>/android/sysimg/<avd>；启动日志在 <cosyeeHome>/android/logs。

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AndroidAvd,
  AndroidMirror,
  AndroidRemote,
  AndroidRemoteList,
  AndroidRemoteAvds,
  AndroidSdkInfo,
  AndroidShareInfo,
  AndroidState,
  CollabPeer,
} from '@cosyee/shared';
import { runProcess } from '../video/proc.js';
import { AndroidInstaller } from './install.js';
import { HttpError } from '../workspaces.js';
import {
  PRESETS,
  apiOf,
  assertAvdName,
  backupAvd,
  cloneAvd,
  setIniKeys,
  createAvd,
  getAvd,
  listAvds,
  listBackups,
  removeAvd,
  restoreAvd,
  type AvdRecord,
} from './avd.js';
import {
  accelProblem,
  adbVersion,
  assertSerial,
  installApk,
  isBooted,
  openPage,
  runningAvds,
  runningAvdStates,
  screenshot,
  sendSms,
  startEmulator,
  stopDevice,
  type AdbCtx,
} from './device.js';
import type { Runner } from './download.js';
import {
  adbPath,
  avdHome,
  defaultSdkEnv,
  emulatorPath,
  exeName,
  findOnPath,
  installedSystemImages,
  packageDir,
  readPackageRevision,
  sdkRoot,
  type SdkEnv,
} from './sdk.js';
import { WebSocket } from 'ws';
import { freeForwardPort, openLocalForward, type LocalForward } from './share.js';
import { CARRIERS, buildShadowSysdir, normalizePhone } from './sim.js';
import { defaultRouteIface, hostTunFrom, proxyReachable, readSystemProxy } from './sysproxy.js';
import { detectProxyProcs } from '../tailnet/paths.js';

interface AvdSettings {
  proxy?: { enabled: boolean; url: string };
  phone?: string | null;
  carrier?: string | null;
}

interface SettingsFile {
  avds: Record<string, AvdSettings>;
  share: boolean;
  /** Cosyee 启动的实例：AVD 名 → 启动时的设置指纹（服务端重启后还能判断「是否需要重启」） */
  launched: Record<string, string>;
}

export interface PeerSource {
  list(): CollabPeer[];
  refresh(force?: boolean): Promise<CollabPeer[]>;
  selfName(): string;
  selfPeer(): CollabPeer;
}

export interface AndroidServiceOpts {
  /** cosyeeHome() */
  home: string;
  /** 'tailscale' / '127.0.0.1' / … */
  bindHost: string;
  sdkEnv?: SdkEnv;
  runner?: Runner;
  spawn?: typeof spawn;
  fetch?: typeof fetch;
  peers?: PeerSource;
  /** 备份目录，默认 ~/AvdBackups（沿用 avd-tool） */
  backupDir?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 读系统代理（测试注入），默认按平台读注册表 / scutil / gsettings */
  systemProxy?: () => Promise<string | null>;
  /** 试连代理端口（测试注入） */
  proxyReachable?: (url: string) => Promise<boolean>;
  /** 检测本机全局代理 TUN（测试注入） */
  hostTun?: () => Promise<AndroidState['hostTun']>;
}

const BOOT_WAIT_MS = 4 * 60_000;
const MIRROR_BOOT_WAIT_MS = 60_000;
const MIRROR_BOOT_POLL_MS = 2_000;
const SHARE_PORT_HOLD_MS = 60_000;
const SHARE_GRANT_MS = 2 * 60_000;
/** 系统代理读一次缓存多久 */
const SYS_PROXY_TTL_MS = 30_000;

/** 默认代理：先取环境变量 HTTP(S)_PROXY，再取系统代理；都没有返回 null */
export function defaultProxyUrl(env: NodeJS.ProcessEnv, system: string | null = null): string | null {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && u.port) return `http://${u.hostname}:${u.port}`;
  } catch { /* 用系统代理 */ }
  return system;
}

/** 代理地址：http://[user:pass@]host:port 或 host:port；返回规范化后的写法，不合法抛错 */
export function normalizeProxy(raw: string): string {
  const s = raw.trim();
  const withScheme = /^[a-z]+:\/\//i.test(s) ? s : `http://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error('代理地址不合法，格式如 http://127.0.0.1:7890');
  }
  if (u.protocol !== 'http:' || !u.hostname || !u.port || (u.pathname && u.pathname !== '/') || u.search || u.hash) {
    throw new Error('代理地址只支持 http://主机:端口');
  }
  const auth = u.username ? `${u.username}${u.password ? `:${u.password}` : ''}@` : '';
  return `http://${auth}${u.hostname}:${u.port}`;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface MirrorEntry {
  info: AndroidMirror;
  child: ChildProcess;
  control: WebSocket;
  forwards: LocalForward[];
}

export class AndroidService {
  private readonly o: AndroidServiceOpts;
  private readonly env: SdkEnv;
  private readonly runner: Runner;
  private readonly spawnFn: typeof spawn;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly settingsFile: string;
  private readonly busy = new Map<string, string>();
  private readonly errors = new Map<string, string>();
  private readonly mirrorsById = new Map<string, MirrorEntry>();
  /** 分给对端的转发端口，一分钟内不重复分配（scrcpy 还没来得及占上） */
  private readonly heldPorts = new Map<number, number>();
  /** 临时投屏授权截止时间（仅内存，不写盘） */
  private grantUntil = 0;
  private accelCache: { emulator: string; text: string | null } | null = null;
  private sysProxyCache: { at: number; url: string | null } | null = null;
  private hostTunCache: { at: number; value: AndroidState['hostTun'] } | null = null;
  /** 组件「安卓模拟器」的安装 / 更新（SDK 套件、scrcpy、Android Studio） */
  readonly installer: AndroidInstaller;

  constructor(o: AndroidServiceOpts) {
    this.o = o;
    this.env = o.sdkEnv ?? defaultSdkEnv();
    this.runner = o.runner ?? runProcess;
    this.spawnFn = o.spawn ?? spawn;
    this.fetchFn = o.fetch ?? fetch;
    this.nowFn = o.now ?? Date.now;
    this.sleepFn = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.settingsFile = path.join(o.home, 'android.json');
    this.installer = new AndroidInstaller({
      home: o.home,
      env: this.env,
      root: () => this.root(),
      busy: () => this.busyCount(),
      runner: this.runner,
      fetch: this.fetchFn,
    });
  }

  /** 默认代理：环境变量 → 系统代理（缓存 30 秒）；都没有为 null */
  private async proxyDefault(): Promise<string | null> {
    const now = this.nowFn();
    if (!this.sysProxyCache || now - this.sysProxyCache.at > SYS_PROXY_TTL_MS) {
      const read = this.o.systemProxy ?? (() => readSystemProxy(this.env.platform));
      const url = await read().catch(() => null);
      this.sysProxyCache = { at: now, url };
    }
    return defaultProxyUrl(this.env.env, this.sysProxyCache.url);
  }

  /** 本机全局代理（TUN），缓存 30 秒；读失败当作没有 */
  private async hostTun(): Promise<AndroidState['hostTun']> {
    const now = this.nowFn();
    if (!this.hostTunCache || now - this.hostTunCache.at > SYS_PROXY_TTL_MS) {
      const read =
        this.o.hostTun ??
        (async () => {
          const [iface, procs] = await Promise.all([defaultRouteIface(this.env.platform), detectProxyProcs(this.env.platform)]);
          return hostTunFrom(iface, procs, os.networkInterfaces());
        });
      this.hostTunCache = { at: now, value: await read().catch(() => null) };
    }
    return this.hostTunCache.value;
  }

  /** 正在运行的模拟器 + 本机发起的投屏数（组件面板的「使用中」、安装前检查） */
  async busyCount(): Promise<number> {
    return (await this.running()).size + this.mirrorsById.size;
  }

  // ---------- 路径 ----------

  root(): string {
    return sdkRoot(this.env);
  }

  avdHome(): string {
    return avdHome(this.env);
  }

  backupDir(): string {
    return this.o.backupDir ?? path.join(this.env.home, 'AvdBackups');
  }

  private dataDir(...rest: string[]): string {
    return path.join(this.o.home, 'android', ...rest);
  }

  private file(p: string): string | null {
    try {
      return fs.statSync(p).isFile() ? p : null;
    } catch {
      return null;
    }
  }

  adb(): string | null {
    return this.file(adbPath(this.root(), this.env.platform));
  }

  emulator(): string | null {
    return this.file(emulatorPath(this.root(), this.env.platform));
  }

  /** Cosyee 自己装的 scrcpy（~/.cosyee/scrcpy）优先，其次 PATH */
  scrcpy(): string | null {
    return this.file(path.join(this.o.home, 'scrcpy', exeName('scrcpy', this.env.platform))) ?? findOnPath('scrcpy', this.env);
  }

  private adbCtx(): AdbCtx {
    const adb = this.adb();
    if (!adb) throw new Error('还没装 platform-tools（adb），先安装安卓模拟器组件');
    return { adb, runner: this.runner };
  }

  // ---------- 设置 ----------

  private readSettings(): SettingsFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')) as Partial<SettingsFile>;
      return {
        avds: raw.avds && typeof raw.avds === 'object' ? raw.avds : {},
        share: raw.share === true,
        launched: raw.launched && typeof raw.launched === 'object' ? raw.launched : {},
      };
    } catch {
      return { avds: {}, share: false, launched: {} };
    }
  }

  private writeSettings(s: SettingsFile): void {
    fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
    const tmp = `${this.settingsFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
    fs.renameSync(tmp, this.settingsFile);
  }

  private updateAvdSettings(name: string, fn: (a: AvdSettings) => void): void {
    const s = this.readSettings();
    const a = s.avds[name] ?? {};
    fn(a);
    s.avds[name] = a;
    this.writeSettings(s);
  }

  /** 影响启动参数的设置指纹 */
  private launchKey(a: AvdSettings | undefined): string {
    return JSON.stringify({
      proxy: a?.proxy?.enabled ? a.proxy.url : null,
      phone: a?.phone ?? null,
      carrier: a?.carrier ?? null,
    });
  }

  shareEnabled(): boolean {
    return this.readSettings().share;
  }

  /** 临时授权 2 分钟投屏（仅内存，不写盘） */
  grantShare(): void {
    this.grantUntil = this.nowFn() + SHARE_GRANT_MS;
  }

  /** 是否允许对端投屏：持久共享开关打开，或临时授权未过期 */
  shareAllowed(): boolean {
    return this.shareEnabled() || this.nowFn() < this.grantUntil;
  }

  /** tunnel 接入成功时续期临时授权 2 分钟 */
  renewShareGrant(): void {
    if (this.nowFn() < this.grantUntil) this.grantUntil = this.nowFn() + SHARE_GRANT_MS;
  }

  setShare(enabled: boolean): void {
    const s = this.readSettings();
    s.share = enabled;
    this.writeSettings(s);
  }

  machineName(): string {
    return this.o.peers?.selfName() ?? (os.hostname().split('.')[0]?.toLowerCase() || 'local');
  }

  // ---------- 状态 ----------

  private sdkInfo(): AndroidSdkInfo {
    const root = this.root();
    const adb = this.adb();
    const emulator = this.emulator();
    const systemImages = installedSystemImages(root);
    const accel = this.env.platform === 'win32' && emulator && this.accelCache?.emulator === emulator ? this.accelCache.text : null;
    return {
      root,
      installed: Boolean(adb && emulator && systemImages.length > 0),
      adb,
      emulator,
      scrcpy: this.scrcpy(),
      platformToolsVersion: readPackageRevision(packageDir(root, 'platform-tools')),
      emulatorVersion: readPackageRevision(packageDir(root, 'emulator')),
      systemImages,
      accel,
    };
  }

  /** Windows：检测一次硬件加速（结果缓存，按 emulator 路径失效） */
  async refreshAccel(): Promise<string | null> {
    const emulator = this.emulator();
    if (this.env.platform !== 'win32' || !emulator) return null;
    if (this.accelCache?.emulator === emulator) return this.accelCache.text;
    const text = await accelProblem(emulator, this.runner);
    this.accelCache = { emulator, text };
    return text;
  }

  private async running(): Promise<Map<string, string>> {
    const adb = this.adb();
    if (!adb) return new Map();
    try {
      return await runningAvds({ adb, runner: this.runner });
    } catch {
      return new Map();
    }
  }

  private async runningStates(): Promise<Map<string, { serial: string; state: string }>> {
    const adb = this.adb();
    if (!adb) return new Map();
    try {
      return await runningAvdStates({ adb, runner: this.runner });
    } catch {
      return new Map();
    }
  }

  async state(): Promise<AndroidState> {
    if (this.env.platform === 'win32') await this.refreshAccel().catch(() => null);
    const sdk = this.sdkInfo();
    const running = await this.running();
    const bootedSerials = new Set<string>();
    if (sdk.adb && running.size > 0) {
      const ctx: AdbCtx = { adb: sdk.adb, runner: this.runner };
      await Promise.all(
        [...running.values()].map(async (serial) => {
          if (await isBooted(ctx, serial)) bootedSerials.add(serial);
        }),
      );
    }
    const settings = this.readSettings();
    // 已经不在运行的，清掉「由 Cosyee 启动」记录
    let dirty = false;
    for (const name of Object.keys(settings.launched)) {
      if (!running.has(name) && !this.busy.has(name)) {
        delete settings.launched[name];
        dirty = true;
      }
    }
    if (dirty) this.writeSettings(settings);
    const proxyDefault = (await this.proxyDefault()) ?? '';
    const avds: AndroidAvd[] = listAvds(this.avdHome()).map((r) => {
      const a = settings.avds[r.name];
      const serial = running.get(r.name) ?? null;
      const launched = settings.launched[r.name];
      const startedByCosyee = serial !== null && launched !== undefined;
      const custom = Boolean(a?.phone || a?.carrier || a?.proxy?.enabled);
      const num = (k: string) => {
        const n = Number(r.config.get(k));
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      return {
        name: r.name,
        device: r.config.get('hw.device.name') ?? null,
        api: apiOf(r.config),
        abi: r.config.get('abi.type') ?? null,
        width: num('hw.lcd.width'),
        height: num('hw.lcd.height'),
        running: serial !== null,
        booted: serial !== null && bootedSerials.has(serial),
        serial,
        phoneNumber: a?.phone ?? null,
        carrier: a?.carrier ?? null,
        proxy: { enabled: a?.proxy?.enabled === true, url: a?.proxy?.url || proxyDefault },
        pendingRestart: serial !== null && (startedByCosyee ? launched !== this.launchKey(a) : custom),
        startedByCosyee,
        lastError: this.errors.get(r.name) ?? null,
      };
    });
    return {
      machine: this.machineName(),
      sdk,
      avds,
      backups: listBackups(this.backupDir()),
      backupDir: this.backupDir(),
      share: { enabled: settings.share, reachable: this.o.bindHost === 'tailscale' },
      presets: PRESETS,
      carriers: CARRIERS,
      busy: Object.fromEntries(this.busy),
      hostTun: await this.hostTun(),
    };
  }

  // ---------- 后台长操作 ----------

  private requireAvd(name: string): AvdRecord {
    assertAvdName(name);
    const rec = getAvd(this.avdHome(), name);
    if (!rec) throw new Error(`没有名为 ${name} 的设备`);
    return rec;
  }

  private assertIdle(...names: string[]): void {
    for (const n of names) {
      const b = this.busy.get(n);
      if (b) throw new Error(`${n} 正在${b}，请稍候`);
    }
  }

  /** 在后台跑，busy 期间界面显示状态；失败的消息挂到 lastError */
  private background(names: string[], label: string, fn: () => Promise<void>): Promise<void> {
    this.assertIdle(...names);
    for (const n of names) {
      this.busy.set(n, label);
      this.errors.delete(n);
    }
    const done = fn()
      .catch((e) => {
        for (const n of names) this.errors.set(n, `${label}失败：${errText(e)}`);
      })
      .finally(() => {
        for (const n of names) this.busy.delete(n);
      });
    return done;
  }

  /** 运行中就先安全关机 */
  private async ensureStopped(name: string): Promise<void> {
    const serial = (await this.running()).get(name);
    if (serial) await stopDevice(this.adbCtx(), serial);
  }

  create(name: string, presetId: string): void {
    assertAvdName(name);
    this.assertIdle(name);
    const preset = PRESETS.find((p) => p.id === presetId);
    if (!preset) throw new Error('机型不存在');
    const sysdir = installedSystemImages(this.root())[0];
    if (!sysdir) throw new Error('还没装系统镜像，先安装安卓模拟器组件');
    fs.mkdirSync(this.avdHome(), { recursive: true });
    createAvd(this.avdHome(), { name, preset, sysdir });
  }

  /** 启动（后台等到开机完成）；返回的 Promise 在后台任务结束时完成，路由不用等 */
  async start(name: string, o: { cold?: boolean; wipe?: boolean; headless?: boolean } = {}): Promise<{ done: Promise<void> }> {
    const rec = this.requireAvd(name);
    const emulator = this.emulator();
    if (!emulator) throw new Error('还没装模拟器，先安装安卓模拟器组件');
    if (this.installer.suiteBusy()) throw new HttpError(409, '安卓模拟器组件正在安装 / 更新，结束后再启动');
    if ((await this.running()).has(name)) throw new Error(`${name} 已经在运行`);
    if (this.env.platform === 'win32') {
      const accel = await this.refreshAccel();
      if (accel) throw new Error(accel);
    }
    const settings = this.readSettings();
    const a = settings.avds[name];
    if (a?.proxy?.enabled && a.proxy.url) {
      const reachable = this.o.proxyReachable ?? ((u: string) => proxyReachable(u));
      if (!(await reachable(a.proxy.url))) {
        const sys = await this.proxyDefault();
        const hint = sys && sys !== a.proxy.url ? `；当前系统代理是 ${sys}，清空地址保存即可改用` : '；检查代理软件是否在运行，或关掉代理';
        throw new Error(`代理 ${a.proxy.url} 连不上，模拟器会上不了网${hint}`);
      }
    }
    let sysdir: string | null = null;
    if (a?.phone || a?.carrier) {
      const rel = rec.config.get('image.sysdir.1');
      if (!rel) throw new Error('设备配置里没有系统镜像路径');
      const base = path.join(this.root(), ...rel.split(/[\\/]/).filter(Boolean));
      sysdir = buildShadowSysdir(base, this.dataDir('sysimg', name), { phone: a.phone ?? null, mccmnc: a.carrier ?? null }, this.env.platform);
    }
    const logDir = this.dataDir('logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, `${name}.log`);
    const label = o.wipe ? '清除数据并启动' : o.cold ? '冷启动' : '启动';
    this.requireAvd(name);
    const done = this.background([name], label, async () => {
      startEmulator(
        {
          emulator,
          sdkRoot: this.root(),
          name,
          cold: o.cold,
          wipe: o.wipe,
          headless: o.headless,
          proxy: a?.proxy?.enabled ? a.proxy.url : null,
          sysdir,
          logFile,
          env: this.env.env,
        },
        this.spawnFn,
      );
      const s = this.readSettings();
      s.launched[name] = this.launchKey(a);
      this.writeSettings(s);
      const end = Date.now() + BOOT_WAIT_MS;
      let serial: string | undefined;
      while (Date.now() < end) {
        serial = (await this.running()).get(name);
        if (serial) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (!serial) throw new Error(`没有等到模拟器出现，${this.logTail(logFile)}`);
    });
    return { done };
  }

  private logTail(file: string): string {
    try {
      const lines = fs
        .readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter((l) => /ERROR|FATAL|error|fail/i.test(l));
      const tail = lines.slice(-3).join(' ').trim();
      return tail ? `日志：${tail.slice(0, 300)}` : `详见 ${file}`;
    } catch {
      return '没有启动日志';
    }
  }

  async stop(name: string): Promise<{ done: Promise<void> }> {
    this.requireAvd(name);
    const serial = (await this.running()).get(name);
    if (!serial) throw new Error(`${name} 没在运行`);
    const ctx = this.adbCtx();
    return { done: this.background([name], '关机', async () => void (await stopDevice(ctx, serial))) };
  }

  async rename(src: string, dst: string): Promise<void> {
    const rec = this.requireAvd(src);
    assertAvdName(dst);
    if (getAvd(this.avdHome(), dst)) throw new Error(`已有名为 ${dst} 的设备`);
    this.assertIdle(src, dst);
    this.busy.set(src, '改名');
    this.busy.set(dst, '改名');
    const undo: (() => void)[] = [];
    const move = (from: string, to: string) => {
      if (fs.existsSync(to)) throw new Error(`已有同名文件或设备：${to}`);
      fs.renameSync(from, to);
      undo.push(() => fs.renameSync(to, from));
    };
    const update = (file: string, keys: Record<string, string>) => {
      const original = fs.readFileSync(file, 'utf8');
      undo.push(() => fs.writeFileSync(file, original));
      fs.writeFileSync(file, setIniKeys(original, keys));
    };
    try {
      if ((await this.running()).has(src) || avdLockHeld(rec.dir))
        throw new Error('请先关机再改名');
      const home = this.avdHome();
      const dir = path.join(home, `${dst}.avd`);
      move(rec.dir, dir);
      const ini = path.join(home, `${dst}.ini`);
      move(path.join(home, `${src}.ini`), ini);
      update(ini, { path: dir, 'path.rel': `avd/${dst}.avd` });
      update(path.join(dir, 'config.ini'), { 'avd.ini.displayname': dst, 'avd.id': dst, 'avd.name': dst });
      for (const [from, to] of [
        [this.dataDir('sysimg', src), this.dataDir('sysimg', dst)],
        [this.dataDir('logs', src + '.log'), this.dataDir('logs', dst + '.log')],
      ] as const) if (fs.existsSync(from)) move(from, to);
      for (const b of listBackups(this.backupDir()).filter(b => b.avd === src)) {
        const from = path.join(this.backupDir(), b.file);
        const to = path.join(this.backupDir(), dst + b.file.slice(src.length));
        move(from, to);
        if (fs.existsSync(from + '.cosyee.json')) move(from + '.cosyee.json', to + '.cosyee.json');
        if (fs.existsSync(from + '.sha256')) {
          move(from + '.sha256', to + '.sha256');
          const checksum = fs.readFileSync(to + '.sha256', 'utf8');
          undo.push(() => fs.writeFileSync(to + '.sha256', checksum));
          fs.writeFileSync(to + '.sha256', checksum.replace(b.file, path.basename(to)));
        }
      }
      const settings = this.readSettings();
      for (const table of [settings.avds, settings.launched]) {
        if (Object.hasOwn(table, src)) {
          Object.defineProperty(table, dst, Object.getOwnPropertyDescriptor(table, src)!);
        }
        delete table[src];
      }
      this.writeSettings(settings);
      this.errors.delete(src);
    } catch (error) {
      for (const revert of undo.reverse()) revert();
      throw error;
    } finally {
      this.busy.delete(src);
      this.busy.delete(dst);
    }
  }

  async clone(src: string, dst: string): Promise<{ done: Promise<void> }> {
    this.requireAvd(src);
    assertAvdName(dst);
    if (getAvd(this.avdHome(), dst)) throw new Error(`已有名为 ${dst} 的设备`);
    return {
      done: this.background([src, dst], '克隆', async () => {
        await this.ensureStopped(src);
        await cloneAvd(this.avdHome(), src, dst);
        const s = this.readSettings();
        const from = s.avds[src];
        if (from) {
          s.avds[dst] = JSON.parse(JSON.stringify(from)) as AvdSettings;
          this.writeSettings(s);
        }
      }),
    };
  }

  async backup(name: string): Promise<{ done: Promise<void> }> {
    this.requireAvd(name);
    return {
      done: this.background([name], '备份', async () => {
        await this.ensureStopped(name);
        const b = await backupAvd(this.avdHome(), name, this.backupDir(), { runner: this.runner, env: this.env.env, platform: this.env.platform });
        // 号码、运营商、代理存在 android.json，不在 AVD 目录里；旁边另存一份，恢复时带回
        const a = this.readSettings().avds[name];
        if (a) fs.writeFileSync(path.join(this.backupDir(), `${b.file}.cosyee.json`), JSON.stringify(a, null, 2));
      }),
    };
  }

  async restore(target: string, file: string): Promise<{ done: Promise<void> }> {
    assertAvdName(target);
    if (getAvd(this.avdHome(), target)) throw new Error(`已有名为 ${target} 的设备，先删除或换个名字`);
    return {
      done: this.background([target], '恢复', async () => {
        await restoreAvd(this.avdHome(), this.backupDir(), file, target, { runner: this.runner, env: this.env.env, platform: this.env.platform });
        let saved: AvdSettings | null = null;
        try {
          saved = JSON.parse(fs.readFileSync(path.join(this.backupDir(), `${path.basename(file)}.cosyee.json`), 'utf8')) as AvdSettings;
        } catch {
          // 老备份（avd-tool 做的）没有这份设置
        }
        if (saved && typeof saved === 'object') {
          const s = this.readSettings();
          s.avds[target] = saved;
          this.writeSettings(s);
        }
      }),
    };
  }

  async remove(name: string): Promise<void> {
    this.requireAvd(name);
    this.assertIdle(name);
    if ((await this.running()).has(name)) throw new Error(`${name} 正在运行，先关机再删除`);
    this.assertIdle(name);
    removeAvd(this.avdHome(), name);
    fs.rmSync(this.dataDir('sysimg', name), { recursive: true, force: true });
    fs.rmSync(this.dataDir('logs', `${name}.log`), { force: true });
    const s = this.readSettings();
    delete s.avds[name];
    delete s.launched[name];
    this.writeSettings(s);
    this.errors.delete(name);
  }

  setPhone(name: string, raw: string | null): void {
    this.requireAvd(name);
    const phone = raw === null || raw.trim() === '' ? null : normalizePhone(raw);
    if (raw !== null && raw.trim() !== '' && !phone) throw new Error('号码不合法：填带国家区号的 4–15 位数字，如 +52 834 131 3765');
    this.updateAvdSettings(name, (a) => {
      a.phone = phone;
    });
  }

  setCarrier(name: string, mccmnc: string | null): void {
    this.requireAvd(name);
    if (mccmnc !== null && !/^\d{5,6}$/.test(mccmnc)) throw new Error('运营商代码应为 5 或 6 位数字');
    this.updateAvdSettings(name, (a) => {
      a.carrier = mccmnc;
    });
  }

  async setProxy(name: string, p: { enabled: boolean; url: string }): Promise<void> {
    this.requireAvd(name);
    const url = p.url.trim() ? normalizeProxy(p.url) : ((await this.proxyDefault()) ?? '');
    this.requireAvd(name);
    if (p.enabled && !url) throw new Error('没读到系统代理，请填写代理地址，如 http://127.0.0.1:7890');
    this.updateAvdSettings(name, (a) => {
      a.proxy = { enabled: p.enabled, url };
    });
  }

  // ---------- 运行中设备 ----------

  sms(serial: string, from: string, text: string): Promise<void> {
    return sendSms(this.adbCtx(), serial, from, text);
  }

  screenshot(serial: string): Promise<Buffer> {
    return screenshot(this.adbCtx(), serial);
  }

  installApk(serial: string, file: string): Promise<void> {
    return installApk(this.adbCtx(), serial, file);
  }

  open(serial: string, kind: 'settings' | 'play'): Promise<void> {
    return openPage(this.adbCtx(), serial, kind);
  }

  /** 上传的 APK 暂存目录 */
  uploadDir(): string {
    return this.dataDir('uploads');
  }

  // ---------- 共享（被投屏端） ----------

  async shareInfo(reservePort = true): Promise<AndroidShareInfo> {
    const machine = this.machineName();
    if (!this.shareAllowed()) return { machine, disabled: true };
    const now = this.nowFn();
    for (const [p, at] of this.heldPorts) if (now - at > SHARE_PORT_HOLD_MS) this.heldPorts.delete(p);
    let port = await freeForwardPort(this.heldPorts.keys());
    while (port !== null && this.heldPorts.has(port)) port = await freeForwardPort(this.heldPorts.keys());
    if (port === null) throw new Error('本机没有空闲的投屏转发端口（27183–27199）');
    if (reservePort) this.heldPorts.set(port, now);
    const running = await this.runningStates();
    const records = new Map(listAvds(this.avdHome()).map((r) => [r.name, r]));
    const adb = this.adb();
    const ctx: AdbCtx | null = adb ? { adb, runner: this.runner } : null;
    const devices = await Promise.all(
      [...running].map(async ([avd, { serial, state }]) => ({
        serial,
        avd,
        api: records.get(avd) ? apiOf(records.get(avd)!.config) : null,
        booted: Boolean(ctx && state === 'device' && (await isBooted(ctx, serial))),
      })),
    );
    return {
      machine,
      devices,
      forwardPort: port,
      adbVersion: ctx ? await adbVersion(ctx) : null,
    };
  }

  // ---------- 投屏端 ----------

  private async fetchShare(peer: CollabPeer, listOnly = false): Promise<AndroidShareInfo> {
    const res = await this.fetchFn(`${peer.url}/api/android/share${listOnly ? '?list=1' : ''}`, { signal: AbortSignal.timeout(5000) });
    if (res.status === 404) throw new Error('对方的 Cosyee 版本不支持安卓投屏');
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return (await res.json()) as AndroidShareInfo;
  }

  private peerList(): { peer: CollabPeer; self: boolean }[] {
    const peers = this.o.peers;
    if (!peers) return [];
    const out = peers.list().map((peer) => ({ peer, self: false }));
    if (this.shareAllowed()) out.push({ peer: peers.selfPeer(), self: true });
    return out;
  }

  private findPeer(machine: string, includeSelf: boolean): { peer: CollabPeer; self: boolean } | undefined {
    const key = machine.trim().toLowerCase();
    if (!key) return undefined;
    const list = this.peerList();
    if (includeSelf && this.o.peers && !list.some((p) => p.self)) list.push({ peer: this.o.peers.selfPeer(), self: true });
    const byName = list.find((p) => p.peer.name.toLowerCase() === key);
    if (byName) return byName;
    return list.find((p) => {
      try {
        return new URL(p.peer.url).hostname.toLowerCase() === key;
      } catch {
        return false;
      }
    });
  }

  private async resolvePeer(machine: string, includeSelf = false) {
    let entry = this.findPeer(machine, includeSelf);
    if (!entry) {
      await this.o.peers?.refresh().catch(() => null);
      entry = this.findPeer(machine, includeSelf);
    }
    return entry;
  }

  private async peerRequest(peer: CollabPeer, path: string, post = false): Promise<Response> {
    const res = await this.fetchFn(peer.url + path, {
      signal: AbortSignal.timeout(4000),
      ...(post && { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
    }).catch(() => { throw new HttpError(502, `无法连接到设备 ${peer.name}`); });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new HttpError(res.status >= 400 ? res.status : 502, typeof body?.error === 'string'
        ? body.error : `对方请求失败（HTTP ${res.status}），请检查对方的 Cosyee 版本`);
    }
    return res;
  }

  async remoteAvds(machine: string): Promise<AndroidRemoteAvds> {
    try {
      let state: AndroidState;
      if (machine.toLowerCase() === this.machineName().toLowerCase()) {
        state = await this.state();
      } else {
        const entry = await this.resolvePeer(machine, true);
        if (!entry) throw new Error(`找不到设备 ${machine}`);
        state = entry.self ? await this.state() : await (await this.peerRequest(entry.peer, '/api/android/state')).json().catch(() => null);
      }
      if (!Array.isArray(state?.avds) || !state.busy || typeof state.busy !== 'object' || Array.isArray(state.busy))
        throw new Error('对方的 Cosyee 版本不支持读取模拟器列表');
      const avds = state.avds.map((item) => {
        if (!item || typeof item.name !== 'string' || typeof item.running !== 'boolean' || typeof item.booted !== 'boolean' ||
            (item.serial !== null && typeof item.serial !== 'string')) throw new Error('对方的模拟器状态格式不正确');
        const { name, running, booted, serial } = item;
        const busy = Object.hasOwn(state.busy, name) ? state.busy[name] ?? null : null;
        if (busy !== null && typeof busy !== 'string') throw new Error('对方的模拟器状态格式不正确');
        return { name, running, booted, serial, busy };
      });
      return { machine, avds, error: null };
    } catch (e) {
      return { machine, avds: [], error: `读取模拟器失败：${errText(e)}` };
    }
  }

  async remoteStart(machine: string, avd: string): Promise<void> {
    assertAvdName(avd);
    const entry = await this.resolvePeer(machine, true);
    if (!entry) throw new HttpError(502, `找不到设备 ${machine}`);
    const { peer } = entry;
    await this.peerRequest(peer, '/api/android/share/grant', true);
    await this.peerRequest(peer, `/api/android/avd/${encodeURIComponent(avd)}/start`, true);
  }

  async remotes(): Promise<AndroidRemoteList> {
    await this.o.peers?.refresh().catch(() => null);
    const remotes: AndroidRemote[] = await Promise.all(
      this.peerList().map(async ({ peer, self }) => {
        if (!peer.online) return { machine: peer.name, self, online: false, error: '离线', info: null };
        try {
          return { machine: peer.name, self, online: true, error: null, info: await this.fetchShare(peer, true) };
        } catch (e) {
          return { machine: peer.name, self, online: true, error: errText(e), info: null };
        }
      }),
    );
    const adb = this.adb();
    return { remotes, adbVersion: adb ? await adbVersion({ adb, runner: this.runner }) : null };
  }

  mirrors(): AndroidMirror[] {
    return [...this.mirrorsById.values()].map((m) => m.info);
  }

  async mirror(machine: string, serial: string): Promise<AndroidMirror> {
    assertSerial(serial);
    const scrcpy = this.scrcpy();
    if (!scrcpy) throw new Error('本机没有 scrcpy，先在安卓模拟器组件里安装 scrcpy');
    const entry = await this.resolvePeer(machine);
    if (!entry) throw new Error(`找不到设备 ${machine}`);
    const peerName = entry.peer.name;
    const info = await this.fetchShare(entry.peer);
    if (info.disabled) throw new Error(`${peerName} 没有打开「允许其他设备投屏本机模拟器」`);
    const device = info.devices.find((d) => d.serial === serial);
    if (!device) throw new Error(`${peerName} 上没有运行中的 ${serial}`);
    const dup = this.mirrors().find((m) => m.machine === peerName && m.serial === serial);
    if (dup) throw new Error('这台模拟器已经在投屏');

    const bootingErr = () => new Error(`${peerName} 上的 ${device.avd} 还在开机，稍后再投屏`);
    if (device.booted === false) {
      const deadline = this.nowFn() + MIRROR_BOOT_WAIT_MS;
      for (;;) {
        if (this.nowFn() >= deadline) throw bootingErr();
        await this.sleepFn(MIRROR_BOOT_POLL_MS);
        const latest = await this.fetchShare(entry.peer, true);
        if (latest.disabled) throw new Error(`${peerName} 没有打开「允许其他设备投屏本机模拟器」`);
        const cur = latest.devices.find((d) => d.serial === serial);
        if (!cur) throw new Error(`${peerName} 上没有运行中的 ${serial}`);
        if (cur.booted !== false) break;
      }
    }

    const wsBase = entry.peer.url.replace(/^http/, 'ws');
    const id = randomUUID();
    const tunnel = `${wsBase}/api/android/share/tunnel?serial=${serial}&session=${id}`;
    const control = new WebSocket(tunnel + '&control=1', { handshakeTimeout: 5000 });
    control.on('error', () => control.terminate());
    await new Promise<void>((resolve, reject) => {
      control.once('open', resolve);
      control.once('error', reject);
    }).catch((e: unknown) => {
      // 旧版宿主机不认 control 通道，握手回 400
      if (/\b400\b/.test(String(e))) throw new Error(`${peerName} 上的 Cosyee 版本较旧，先把它更新到最新再投屏`);
      throw e;
    });
    const forwards: LocalForward[] = [];
    try {
      forwards.push(await openLocalForward(`${tunnel}&port=5037`));
      forwards.push(await openLocalForward(`${tunnel}&port=${info.forwardPort}`));
      if (control.readyState !== WebSocket.OPEN) throw new Error('投屏已被其他设备接管');
    } catch (e) {
      control.terminate();
      for (const f of forwards) f.close();
      throw e;
    }
    const [adbFwd, videoFwd] = forwards as [LocalForward, LocalForward];
    const env: NodeJS.ProcessEnv = { ...this.env.env, ADB_SERVER_SOCKET: `tcp:127.0.0.1:${adbFwd.port}` };
    const adb = this.adb();
    if (adb) env.ADB = adb;
    const title = `${peerName} · ${device.avd}`;
    const cleanup = () => {
      control.terminate();
      for (const f of forwards) f.close();
      this.mirrorsById.delete(id);
    };
    const args = [
      '-s', serial, '--port', String(info.forwardPort), '--tunnel-host=127.0.0.1',
      `--tunnel-port=${videoFwd.port}`, '--window-title', title, '--video-bit-rate', '6M',
    ];
    const waitRetry = (ms: number): Promise<void> => {
      if (control.readyState !== WebSocket.OPEN) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          control.off('close', done);
          resolve();
        };
        control.once('close', done);
        void this.sleepFn(ms).then(done, done);
      });
    };
    let offlineDeadline: number | null = null;
    try {
      for (;;) {
        if (control.readyState !== WebSocket.OPEN) throw new Error('投屏已被其他设备接管');
        const child = this.spawnFn(scrcpy, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
        const stop = () => { child.kill(); };
        control.once('close', stop);
        const m: MirrorEntry = { info: { id, machine: peerName, serial, avd: device.avd, startedAt: Date.now() }, child, control, forwards };
        this.mirrorsById.set(id, m);
        let output = '';
        const keep = (b: Buffer) => { output = (output + b.toString('utf8')).slice(-4000); };
        child.stdout?.on('data', keep);
        child.stderr?.on('data', keep);
        const early = await new Promise<boolean>((resolve, reject) => {
          const timer = setTimeout(() => resolve(false), 4000);
          child.once('error', e => { clearTimeout(timer); reject(e); });
          child.once('close', () => { clearTimeout(timer); resolve(true); });
        });
        if (!early) {
          child.once('close', cleanup);
          if (this.env.platform === 'darwin' && child.pid) this.bringToFront(child.pid);
          return m.info;
        }
        control.off('close', stop);
        if (control.readyState !== WebSocket.OPEN) throw new Error('投屏已被其他设备接管');
        if (output.includes('state=offline')) {
          if (offlineDeadline === null) offlineDeadline = this.nowFn() + MIRROR_BOOT_WAIT_MS;
          if (this.nowFn() >= offlineDeadline) throw bootingErr();
          await waitRetry(MIRROR_BOOT_POLL_MS);
          continue;
        }
        if (output.includes('No default audio device available') && !args.includes('--no-audio')) {
          args.push('--no-audio');
          continue;
        }
        const reason = output.split(/\r?\n/).filter(l => /error/i.test(l)).slice(-2).join(' ').trim();
        throw new Error(`scrcpy 启动失败${reason ? '：' + reason.slice(0, 300) : ''}`);
      }
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  /** 从服务端进程拉起的窗口在 Mac 上不一定到前台，用 System Events 按 pid 调上来（尽力而为） */
  private bringToFront(pid: number): void {
    void this.runner(
      'osascript',
      ['-e', `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`],
      { timeoutMs: 5000 },
    ).catch(() => null);
  }

  stopMirror(id: string): void {
    const m = this.mirrorsById.get(id);
    if (!m) throw new Error('投屏会话不存在');
    m.control.terminate();
    m.child.kill();
    for (const f of m.forwards) f.close();
    this.mirrorsById.delete(id);
  }

  dispose(): void {
    this.installer.dispose();
    for (const id of [...this.mirrorsById.keys()]) {
      try {
        this.stopMirror(id);
      } catch { /* 已结束 */ }
    }
  }
}

/**
 * 模拟器进程还占着这台 AVD 吗。模拟器退出后 multiinstance.lock 等文件会留下来，不能只看有没有：
 * 文件锁在 Windows 上被占用时打不开（EBUSY）；hardware-qemu.ini.lock 之类目录锁里的 pid 进程还活着才算占用。
 */
export function avdLockHeld(dir: string): boolean {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!/\.(lock|lck)$/i.test(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      let pid = NaN;
      try { pid = Number(fs.readFileSync(path.join(p, 'pid'), 'utf8').trim()); } catch { /* 没有 pid 文件 */ }
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return true;
      continue;
    }
    if (process.platform !== 'win32') continue;
    try {
      fs.closeSync(fs.openSync(p, 'r+'));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return true;
    }
  }
  return false;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
