// 工具箱「Tailscale」设备行「远程连接」：按本机系统 + 目标系统选连接方式，检测本机客户端、目标端口、已存凭据，
// 保存凭据并拉起系统 / 官方客户端。不在 Cosyee 里画桌面，也不集成第三方远程桌面源码。
//
// 方向与方式：
//   Windows → Windows  rdp      mstsc + 生成的 .rdp；密码存凭据管理器通用凭据 TERMSRV/<host>（不用 cmdkey /add：会存成
//                               Domain Password 被 Credential Guard 拦截）
//   Mac     → Windows  rdp      Windows App；`--script bookmark write` 把密码存进 Windows App（落在钥匙串），再 open .rdp
//   Windows → Mac      rustdesk RustDesk 直连 <ip>:21118；固定密码存凭据管理器 Cosyee/RustDesk/<nodeId>
//   Mac     → Mac      vnc      open vnc://<ip>，首次在系统弹窗勾选「记住密码」由钥匙串保存
//   任意    → Linux    ssh      终端里 ssh；不存密码，改为一键把本机公钥加进对方 authorized_keys
//
// 密码只进系统凭据库（Windows 凭据管理器 / Windows App 的钥匙串项），Cosyee 配置 remote-desktop.json 只记账号。
// 所有外部程序都用 execFile / spawn 直接启动，不经过 shell，不写日志。Windows App 与 RustDesk 只接受命令行传密码，
// 本机进程列表能短暂看到参数，这一点在 notes 里告知用户。
// 被控端的开启（远程桌面 / 屏幕共享 / RustDesk 直连）只能在被控机本地操作，这里只给指引。
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  RemoteAction,
  RemoteCheck,
  RemoteClientInfo,
  RemoteHostStatus,
  RemoteHostTuning,
  RemoteIssue,
  RemoteJob,
  RemoteMethod,
  RemoteResult,
  RemoteTuningItem,
  TailnetNode,
} from '@cosyee/shared';
import { cosyeeHome } from '../paths.js';
import { writeJsonAtomicSync } from '../state.js';

export const METHOD_PORT: Record<RemoteMethod, number> = { rdp: 3389, rustdesk: 21118, vnc: 5900, ssh: 22 };

export type LocalOs = 'windows' | 'macos' | 'linux' | 'other';
export type TargetOs = 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'other';

export function localOsOf(platform: NodeJS.Platform): LocalOs {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return 'other';
}

/** tailscale status 的 OS 字段：windows / macOS / linux / android / iOS */
export function normalizeOs(raw: string): TargetOs {
  const s = raw.trim().toLowerCase();
  if (s === 'windows') return 'windows';
  if (s === 'macos' || s === 'darwin') return 'macos';
  if (s === 'linux') return 'linux';
  if (s === 'android') return 'android';
  if (s === 'ios' || s === 'ipados' || s === 'tvos') return 'ios';
  return 'other';
}

export function pickMethod(local: LocalOs, target: TargetOs): RemoteMethod | null {
  if (target === 'linux') return local === 'other' ? null : 'ssh';
  if (target === 'windows') return local === 'windows' || local === 'macos' ? 'rdp' : null;
  if (target === 'macos') {
    if (local === 'windows') return 'rustdesk';
    if (local === 'macos') return 'vnc';
  }
  return null;
}

/** Windows / RDP 账号：不允许控制字符和 .rdp 里会断行的字符 */
export function validRdpUser(u: string): boolean {
  return u.length > 0 && u.length <= 256 && !/[\u0000-\u001f\u007f"]/.test(u);
}

/** SSH 账号：只允许常见 POSIX 用户名字符（会写进终端脚本） */
export function validSshUser(u: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(u);
}

/** 节点地址只接受 IP 或主机名字符（会写进 .rdp / 终端脚本 / URL） */
export function validHost(h: string): boolean {
  return /^[A-Za-z0-9.:-]{1,253}$/.test(h);
}

/** 生成 .rdp（字段见 learn.microsoft.com rdp-files）；不写密码 */
export function buildRdpFile(host: string, username: string | null): string {
  const lines = [
    `full address:s:${host}:3389`,
    'connection type:i:6',
    'use multimon:i:1',
    'dynamic resolution:i:1',
    'screen mode id:i:2',
    'authentication level:i:0',
    `prompt for credentials:i:${username ? 0 : 1}`,
    'enablecredsspsupport:i:1',
    'redirectclipboard:i:1',
    'audiomode:i:0',
  ];
  if (username) lines.push(`username:s:${username}`);
  return lines.join('\r\n') + '\r\n';
}

/** Windows App 安装包只接受微软域名（https） */
export function isMicrosoftUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    return u.protocol === 'https:' && (h === 'microsoft.com' || h.endsWith('.microsoft.com') || h.endsWith('.static.microsoft'));
  } catch {
    return false;
  }
}

export function safeFileName(name: string): string {
  return name.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(0, 64) || 'remote';
}

/** 比较 1.2.10 与 1.2.9 这类版本号；无法解析返回 0 */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split(/[.-]/).map((x) => Number.parseInt(x, 10));
  const pb = b.replace(/^v/, '').split(/[.-]/).map((x) => Number.parseInt(x, 10));
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i]! : 0;
    const y = Number.isFinite(pb[i]) ? pb[i]! : 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// ───────────── 系统调用（测试替换） ─────────────

export interface RunOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RemoteSystem {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  env: NodeJS.ProcessEnv;
  exists(p: string): boolean;
  /** execFile，不经过 shell；input 写入 stdin（用来传密码） */
  run(file: string, args: string[], opts?: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<RunOutput>;
  /** 脱离本进程启动 GUI / 终端程序 */
  launch(file: string, args: string[]): Promise<void>;
  probePort(host: string, port: number, timeoutMs: number): Promise<boolean>;
  fetchJson(url: string): Promise<unknown>;
  download(url: string, dest: string): Promise<void>;
  writeFile(p: string, data: string, mode?: number): void;
}

function runReal(file: string, args: string[], opts: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<RunOutput> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { windowsHide: true, timeout: opts.timeoutMs ?? 20_000, maxBuffer: 8 * 1024 * 1024, env: opts.env ?? process.env },
      (err, stdout, stderr) => {
        if (err && typeof (err as NodeJS.ErrnoException).code === 'string') {
          resolve({ code: 127, stdout: String(stdout ?? ''), stderr: (err as NodeJS.ErrnoException).code === 'ENOENT' ? `找不到 ${file}` : err.message });
          return;
        }
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(opts.input);
    }
  });
}

export const realSystem: RemoteSystem = {
  platform: process.platform,
  arch: process.arch,
  home: os.homedir(),
  env: process.env,
  exists: (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  },
  run: runReal,
  launch: (file, args) =>
    new Promise((resolve, reject) => {
      // detached：Windows 上给控制台程序开新窗口，GUI 程序脱离服务进程
      const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', (e) => reject(new Error(`启动 ${path.basename(file)} 失败：${e.message}`)));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    }),
  probePort: (host, port, timeoutMs) =>
    new Promise((resolve) => {
      const sock = net.connect({ host, port });
      const done = (ok: boolean) => {
        sock.removeAllListeners();
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(timeoutMs, () => done(false));
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
    }),
  fetchJson: async (url) => {
    const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'cosyee' }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  download: async (url, dest) => {
    const res = await fetch(url, { headers: { 'User-Agent': 'cosyee' }, signal: AbortSignal.timeout(15 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  },
  writeFile: (p, data, mode) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data, mode === undefined ? undefined : { mode });
    if (mode !== undefined) fs.chmodSync(p, mode);
  },
};

// ───────────── Windows 凭据管理器（PowerShell P/Invoke，密码走 stdin） ─────────────

const CRED_PS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CzCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWrite(ref CREDENTIAL c, int flags);
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredRead(string target, int type, int flags, out IntPtr c);
  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr p);
  public static void Write(string t, string u, string p) {
    byte[] b = Encoding.Unicode.GetBytes(p);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = t; c.UserName = u; c.Persist = 3; c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(Math.Max(b.Length, 1));
    try {
      Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
      if (!CredWrite(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static string[] Read(string t) {
    IntPtr p;
    if (!CredRead(t, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      string pw = c.CredentialBlobSize > 0 ? Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2) : "";
      return new string[] { c.UserName == null ? "" : c.UserName, pw };
    } finally { CredFree(p); }
  }
  public static bool Delete(string t) { return CredDelete(t, 1, 0); }
}
"@
$t = $env:CZ_CRED_TARGET
switch ($env:CZ_CRED_OP) {
  'write' { [CzCred]::Write($t, $env:CZ_CRED_USER, [Console]::In.ReadToEnd()); '{"ok":true}' }
  'exists' { $r = [CzCred]::Read($t); if ($r) { @{ exists = $true; user = $r[0] } | ConvertTo-Json -Compress } else { '{"exists":false}' } }
  'read' { $r = [CzCred]::Read($t); if ($r) { @{ exists = $true; user = $r[0]; password = $r[1] } | ConvertTo-Json -Compress } else { '{"exists":false}' } }
  'delete' { [void][CzCred]::Delete($t); '{"ok":true}' }
}
`;

const CRED_PS_B64 = Buffer.from(CRED_PS, 'utf16le').toString('base64');

export interface WinCredEntry {
  exists: boolean;
  user?: string;
  password?: string;
}

function powershellPath(sys: RemoteSystem): string {
  const root = sys.env.SystemRoot || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export async function winCred(
  sys: RemoteSystem,
  op: 'write' | 'exists' | 'read' | 'delete',
  target: string,
  user?: string,
  password?: string,
): Promise<WinCredEntry> {
  const env = { ...sys.env, CZ_CRED_OP: op, CZ_CRED_TARGET: target, CZ_CRED_USER: user ?? '' };
  const r = await sys.run(powershellPath(sys), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', CRED_PS_B64], {
    input: op === 'write' ? (password ?? '') : '',
    env,
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new Error(`凭据管理器操作失败：${(r.stderr || r.stdout).trim().split(/\r?\n/)[0] || `退出码 ${r.code}`}`);
  const line = r.stdout.trim().split(/\r?\n/).pop() ?? '';
  try {
    const j = JSON.parse(line) as { exists?: boolean; user?: string; password?: string; ok?: boolean };
    return { exists: j.exists ?? j.ok === true, user: j.user, password: j.password };
  } catch {
    throw new Error('凭据管理器返回内容无法解析');
  }
}

// ───────────── 设备配置（只记账号，不记密码） ─────────────

interface DeviceConf {
  username?: string;
  /** Mac → Windows：Windows App 书签 ID */
  bookmarkId?: string;
  /** 保存时的地址（Windows 凭据目标随地址走） */
  host?: string;
  updatedAt: number;
}

interface ConfFile {
  version: 1;
  devices: Record<string, DeviceConf>;
  /** 本机最近一次通过 Cosyee 写入远程桌面流畅度优化项的时间（毫秒时间戳） */
  hostTunedAt?: number;
}

export interface WinRdpTuningSpec {
  readonly regKey: string;
  readonly key: string;
  readonly label: string;
  readonly want: number;
}

const WIN_RDP_WINSTATIONS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations';
const WIN_RDP_POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services';

/**
 * Windows 被控端远程桌面流畅度优化项（全部为 DWORD，不含 bEnumerateHWBeforeSW）：
 * - DWMFRAMEINTERVAL=15：帧率上限 60（未设置时系统上限 30）
 * - AVC444ModePreferred=1：优先 AVC444
 * - AVCHardwareEncodePreferred=1：GPU 硬件编码
 * - GraphicsProfile=1：不自动切省带宽（枚举：1=可伸缩性 2=系统选择 3=最低带宽）
 * - ImageQuality=2：画质：高（枚举：1=无损 2=高 3=中默认 4=低）
 */
export const WIN_RDP_TUNING: readonly WinRdpTuningSpec[] = [
  { regKey: WIN_RDP_WINSTATIONS_KEY, key: 'DWMFRAMEINTERVAL', label: '帧率上限 60', want: 15 },
  { regKey: WIN_RDP_POLICY_KEY, key: 'AVC444ModePreferred', label: '优先 AVC444', want: 1 },
  { regKey: WIN_RDP_POLICY_KEY, key: 'AVCHardwareEncodePreferred', label: 'GPU 硬件编码', want: 1 },
  { regKey: WIN_RDP_POLICY_KEY, key: 'GraphicsProfile', label: '不自动切省带宽', want: 1 },
  { regKey: WIN_RDP_POLICY_KEY, key: 'ImageQuality', label: '画质：高', want: 2 },
] as const;

function parseRegDword(stdout: string, name: string): number | null {
  const re = new RegExp(`^\\s*${name}\\s+REG_DWORD\\s+0x([0-9a-f]+)\\b`, 'im');
  const m = re.exec(stdout);
  if (!m) return null;
  const n = Number.parseInt(m[1]!, 16);
  return Number.isFinite(n) ? n : null;
}

// ───────────── 客户端位置与上游版本 ─────────────

export const WINDOWS_APP = '/Applications/Windows App.app';
const WINDOWS_APP_BIN = `${WINDOWS_APP}/Contents/MacOS/Windows App`;
const MAC_RUSTDESK = '/Applications/RustDesk.app';
const BREW_CASK_WINDOWS_APP = 'https://formulae.brew.sh/api/cask/windows-app.json';
const GITHUB_RUSTDESK = 'https://api.github.com/repos/rustdesk/rustdesk/releases/latest';
const RUSTDESK_RELEASE_PREFIX = 'https://github.com/rustdesk/rustdesk/releases/download/';
/** Microsoft 的 Developer ID Team ID（Windows App 安装包签名） */
const MICROSOFT_TEAM_ID = 'UBF8T346G9';
const LATEST_TTL_MS = 6 * 3600_000;
const PORT_TIMEOUT_MS = 2500;

/** Mac 上 Windows App 书签的显示名 */
export function macBookmarkName(name: string): string {
  return `${name} (Cosyee)`;
}

export const PASSWORD_ARG_NOTE = '密码通过命令行参数交给客户端，本机进程列表里能短暂看到；不经过 shell、不写日志。';

const WINDOWS_APP_BUNDLE_ID = 'com.microsoft.rdc.macos';

/**
 * Windows App 没有「按书签连接」的命令行，只能经辅助功能（System Events）在主窗口「设备」页找到书签并 AXPress。
 * 结构按 Windows App 11.4 实测：主窗口 splitterGroups[0] 左侧 scrollAreas[0].tables[0] 是侧栏（第 2 行「设备」），
 * 右侧 groups[0].scrollAreas[0].lists[0].lists[0] 是书签网格，每格的子元素 AXDescription = 书签友好名。
 * 用法：osascript -l JavaScript -e <脚本> press <书签名> | quit；输出一行 JSON：
 *   press → {state:'pressed'|'missing'|'no-window', others: 主窗口以外的窗口数（远程会话窗口）}
 *   quit  → {state:'quit'|'timeout'}
 * 没有辅助功能权限时 System Events 报错（-1719 / -25211 /「辅助访问」），由调用方按 denied 处理。
 */
export const WINDOWS_APP_JXA = `function run(argv) {
  const mode = argv[0], name = argv[1];
  const se = Application('System Events');
  const proc = () => se.processes.whose({ bundleIdentifier: '${WINDOWS_APP_BUNDLE_ID}' })()[0];
  const listOf = (w) => w.splitterGroups[0].groups[0].scrollAreas[0].lists[0].lists[0];
  if (mode === 'quit') {
    const p = proc();
    if (!p) return JSON.stringify({ state: 'quit' });
    const items = p.menuBars[0].menuBarItems[1].menus[0].menuItems();
    items[items.length - 1].click();
    for (let i = 0; i < 40; i++) { delay(0.25); if (!proc()) { delay(1.5); return JSON.stringify({ state: 'quit' }); } }
    return JSON.stringify({ state: 'timeout' });
  }
  let others = 0;
  for (let i = 0; i < 40; i++) {
    const p = proc();
    if (p) {
      const wins = p.windows();
      const main = wins.find((w) => { try { return listOf(w).exists(); } catch (e) { return false; } });
      others = wins.length - (main ? 1 : 0);
      if (main) {
        try {
          const row = main.splitterGroups[0].scrollAreas[0].tables[0].rows[1];
          if (!row.selected()) { row.uiElements[0].buttons[0].actions.byName('AXPress').perform(); delay(0.5); }
        } catch (e) {}
        for (const g of listOf(main).uiElements()) {
          for (const c of g.uiElements()) {
            let d = null;
            try { d = c.description(); } catch (e) {}
            if (d === name) { c.actions.byName('AXPress').perform(); return JSON.stringify({ state: 'pressed', others }); }
          }
        }
        return JSON.stringify({ state: 'missing', others });
      }
    }
    delay(0.25);
  }
  return JSON.stringify({ state: 'no-window', others });
}`;

type MacBookmarkPress = 'pressed' | 'missing' | 'no-window' | 'denied' | 'error';

function isAxDenied(text: string): boolean {
  return /-1719|-25211|-1743|辅助访问|assistive access|not allowed to send keystrokes|不允许发送按键/i.test(text);
}

export interface RemoteNodeSource {
  findById(id: string): Promise<TailnetNode | null>;
}

export interface RemoteDesktopOptions {
  nodes: RemoteNodeSource;
  system?: RemoteSystem;
  confFile?: string;
  now?: () => number;
  /** 本次开机时间（毫秒时间戳），默认 now() - os.uptime()*1000；测试可注入 */
  bootTime?: () => number;
}

export class RemoteError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class RemoteDesktop {
  private readonly nodes: RemoteNodeSource;
  private readonly sys: RemoteSystem;
  private readonly confFileOverride: string | undefined;
  private readonly now: () => number;
  private readonly bootTime: () => number;
  private readonly latestCache = new Map<string, { at: number; value: { version: string; url?: string; sha256?: string; assets?: Array<{ name: string; url: string }> } | null }>();
  private readonly jobs = new Map<string, RemoteJob>();

  constructor(o: RemoteDesktopOptions) {
    this.nodes = o.nodes;
    this.sys = o.system ?? realSystem;
    this.confFileOverride = o.confFile;
    this.now = o.now ?? Date.now;
    this.bootTime = o.bootTime ?? (() => this.now() - os.uptime() * 1000);
  }

  get localOs(): LocalOs {
    return localOsOf(this.sys.platform);
  }

  private confFile(): string {
    return this.confFileOverride ?? path.join(cosyeeHome(), 'remote-desktop.json');
  }

  private readConf(): ConfFile {
    try {
      const j = JSON.parse(fs.readFileSync(this.confFile(), 'utf8')) as Partial<ConfFile>;
      if (j && typeof j.devices === 'object' && j.devices) {
        const out: ConfFile = { version: 1, devices: j.devices };
        if (typeof j.hostTunedAt === 'number' && Number.isFinite(j.hostTunedAt)) out.hostTunedAt = j.hostTunedAt;
        return out;
      }
    } catch {
      /* 没有或损坏 */
    }
    return { version: 1, devices: {} };
  }

  private writeConf(c: ConfFile): void {
    writeJsonAtomicSync(this.confFile(), c, 'remote');
  }

  private device(id: string): DeviceConf | null {
    return this.readConf().devices[id] ?? null;
  }

  private setDevice(id: string, d: DeviceConf | null): void {
    const c = this.readConf();
    if (d) c.devices[id] = d;
    else delete c.devices[id];
    this.writeConf(c);
  }

  private async node(id: string): Promise<TailnetNode> {
    const n = await this.nodes.findById(id);
    if (!n) throw new RemoteError(404, 'tailnet 里没有这台设备');
    return n;
  }

  private hostOf(n: TailnetNode): string {
    const h = n.ip || n.dns;
    if (!validHost(h)) throw new RemoteError(400, '设备地址不合法');
    return h;
  }

  private dataDir(): string {
    return path.join(path.dirname(this.confFile()), 'remote');
  }

  // ── 客户端检测 ──

  private winRustdeskPath(): string | null {
    const pf = this.sys.env.ProgramFiles || 'C:\\Program Files';
    const cands = [path.win32.join(pf, 'RustDesk', 'rustdesk.exe')];
    if (this.sys.env.LOCALAPPDATA) cands.push(path.win32.join(this.sys.env.LOCALAPPDATA, 'Programs', 'RustDesk', 'rustdesk.exe'));
    return cands.find((p) => this.sys.exists(p)) ?? null;
  }

  private async winFileVersion(p: string): Promise<string | null> {
    const r = await this.sys.run(
      powershellPath(this.sys),
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:CZ_FILE).VersionInfo.ProductVersion'],
      { env: { ...this.sys.env, CZ_FILE: p } },
    );
    const v = r.stdout.trim();
    return r.code === 0 && v ? v : null;
  }

  private async macAppVersion(app: string): Promise<string | null> {
    const r = await this.sys.run('/usr/bin/defaults', ['read', `${app}/Contents/Info`, 'CFBundleShortVersionString']);
    const v = r.stdout.trim();
    return r.code === 0 && v ? v : null;
  }

  private async latest(kind: 'windows-app' | 'rustdesk'): Promise<{ version: string; url?: string; sha256?: string; assets?: Array<{ name: string; url: string; sha256?: string }> } | null> {
    const hit = this.latestCache.get(kind);
    if (hit && this.now() - hit.at < LATEST_TTL_MS) return hit.value;
    let value: { version: string; url?: string; sha256?: string; assets?: Array<{ name: string; url: string; sha256?: string }> } | null = null;
    try {
      if (kind === 'windows-app') {
        const j = (await this.sys.fetchJson(BREW_CASK_WINDOWS_APP)) as { version?: string; url?: string; sha256?: string };
        if (typeof j.version === 'string') value = { version: j.version, url: j.url, sha256: j.sha256 };
      } else {
        const j = (await this.sys.fetchJson(GITHUB_RUSTDESK)) as { tag_name?: string; assets?: Array<{ name?: string; browser_download_url?: string; digest?: string }> };
        if (typeof j.tag_name === 'string') {
          value = {
            version: j.tag_name.replace(/^v/, ''),
            assets: (j.assets ?? []).filter((a) => a.name && a.browser_download_url).map((a) => ({
                name: a.name!,
                url: a.browser_download_url!,
                sha256: typeof a.digest === 'string' && a.digest.startsWith('sha256:') ? a.digest.slice(7).toLowerCase() : undefined,
              })),
          };
        }
      }
    } catch {
      value = null;
    }
    this.latestCache.set(kind, { at: this.now(), value });
    return value;
  }

  private async clientInfo(method: RemoteMethod): Promise<RemoteClientInfo> {
    const lo = this.localOs;
    if (method === 'rdp' && lo === 'windows') {
      const mstsc = path.win32.join(this.sys.env.SystemRoot || 'C:\\Windows', 'System32', 'mstsc.exe');
      return { name: '远程桌面连接', installed: this.sys.exists(mstsc), version: null, latest: null, source: 'system' };
    }
    if (method === 'rdp' && lo === 'macos') {
      const installed = this.sys.exists(WINDOWS_APP_BIN);
      const appstore = installed && this.sys.exists(`${WINDOWS_APP}/Contents/_MASReceipt`);
      const [version, latest] = await Promise.all([installed ? this.macAppVersion(WINDOWS_APP) : null, this.latest('windows-app')]);
      return { name: 'Windows App', installed, version, latest: latest?.version ?? null, source: installed ? (appstore ? 'appstore' : 'pkg') : null };
    }
    if (method === 'rustdesk') {
      const p = this.winRustdeskPath();
      const [version, latest] = await Promise.all([p ? this.winFileVersion(p) : null, this.latest('rustdesk')]);
      return { name: 'RustDesk', installed: !!p, version, latest: latest?.version ?? null, source: p ? 'msi' : null };
    }
    if (method === 'vnc') {
      return { name: '屏幕共享', installed: true, version: null, latest: null, source: 'system' };
    }
    const ssh = lo === 'windows' ? path.win32.join(this.sys.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
    return { name: 'OpenSSH', installed: this.sys.exists(ssh), version: null, latest: null, source: 'system' };
  }

  private sshBin(): string {
    return this.localOs === 'windows' ? path.win32.join(this.sys.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
  }

  private sshKeygenBin(): string {
    return this.localOs === 'windows' ? path.win32.join(this.sys.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe') : '/usr/bin/ssh-keygen';
  }

  private sshPubKey(): string | null {
    const dir = path.join(this.sys.home, '.ssh');
    for (const f of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
      const p = path.join(dir, f);
      if (this.sys.exists(p)) return p;
    }
    return null;
  }

  // ── 凭据状态 ──

  private rdpTarget(host: string): string {
    return `TERMSRV/${host}`;
  }

  private rustdeskTarget(nodeId: string): string {
    return `Cosyee/RustDesk/${nodeId}`;
  }

  private async savedCredential(n: TailnetNode, method: RemoteMethod, host: string): Promise<{ saved: boolean; user: string | null }> {
    const conf = this.device(n.id);
    if (method === 'rdp' && this.localOs === 'windows') {
      const e = await winCred(this.sys, 'exists', this.rdpTarget(host)).catch(() => ({ exists: false }) as WinCredEntry);
      return { saved: e.exists, user: e.exists ? (e.user ?? conf?.username ?? null) : (conf?.username ?? null) };
    }
    if (method === 'rdp' && this.localOs === 'macos') {
      if (!conf?.bookmarkId || !this.sys.exists(WINDOWS_APP_BIN)) return { saved: false, user: conf?.username ?? null };
      const r = await this.sys.run(WINDOWS_APP_BIN, ['--script', 'bookmark', 'list']);
      const has = r.code === 0 && r.stdout.toLowerCase().includes(conf.bookmarkId.toLowerCase());
      return { saved: has, user: conf.username ?? null };
    }
    if (method === 'rustdesk') {
      const e = await winCred(this.sys, 'exists', this.rustdeskTarget(n.id)).catch(() => ({ exists: false }) as WinCredEntry);
      return { saved: e.exists, user: null };
    }
    if (method === 'ssh') {
      const user = conf?.username ?? null;
      if (!user) return { saved: false, user: null };
      // 能免密登录才算「已保存」：BatchMode 不会弹密码
      const r = await this.sys.run(this.sshBin(), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new', `${user}@${host}`, 'true'], {
        timeoutMs: 10_000,
      });
      return { saved: r.code === 0, user };
    }
    return { saved: true, user: conf?.username ?? null };
  }

  // ── 本机作为被控端 ──

  private async readWinTuning(): Promise<RemoteHostTuning> {
    const regKeys = [...new Set(WIN_RDP_TUNING.map((t) => t.regKey))];
    const outputs = new Map<string, string>();
    await Promise.all(
      regKeys.map(async (regKey) => {
        const r = await this.sys.run('reg.exe', ['query', regKey]);
        outputs.set(regKey, r.code === 0 ? r.stdout : '');
      }),
    );
    const items: RemoteTuningItem[] = WIN_RDP_TUNING.map((spec) => {
      const value = parseRegDword(outputs.get(spec.regKey) ?? '', spec.key);
      return { key: spec.key, label: spec.label, value, want: spec.want, ok: value === spec.want };
    });
    const ok = items.every((i) => i.ok);
    const hostTunedAt = this.readConf().hostTunedAt;
    const pendingReboot = ok && typeof hostTunedAt === 'number' && hostTunedAt > this.bootTime();
    return { items, ok, pendingReboot };
  }

  private async hostStatus(): Promise<RemoteHostStatus | null> {
    const lo = this.localOs;
    if (lo === 'windows') {
      const [r, listening, tuning] = await Promise.all([
        this.sys.run('reg.exe', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server', '/v', 'fDenyTSConnections']),
        this.sys.probePort('127.0.0.1', 3389, PORT_TIMEOUT_MS),
        this.readWinTuning(),
      ]);
      const denied = /fDenyTSConnections\s+REG_DWORD\s+0x1\b/i.test(r.stdout);
      return { native: { name: '远程桌面', enabled: !denied && listening, port: 3389 }, rustdesk: null, tuning };
    }
    if (lo === 'macos') {
      const [vnc, direct] = await Promise.all([this.sys.probePort('127.0.0.1', 5900, PORT_TIMEOUT_MS), this.sys.probePort('127.0.0.1', 21118, PORT_TIMEOUT_MS)]);
      const installed = this.sys.exists(MAC_RUSTDESK);
      return {
        native: { name: '屏幕共享', enabled: vnc, port: 5900 },
        rustdesk: { installed, version: installed ? await this.macAppVersion(MAC_RUSTDESK) : null, directPort: direct },
        tuning: null,
      };
    }
    return null;
  }

  private hostIssues(h: RemoteHostStatus): RemoteIssue[] {
    const out: RemoteIssue[] = [];
    if (this.localOs === 'windows') {
      if (!h.native.enabled) {
        out.push({
          code: 'host-rdp-off',
          text: '本机没有开启远程桌面：设置 → 系统 → 远程桌面 → 打开（Windows 家庭版不支持被远程桌面连接）。',
        });
      } else if (h.tuning && !h.tuning.ok) {
        out.push({
          code: 'host-tuning',
          text: '远程桌面没有开启流畅度优化：帧率上限 30、CPU 软件编码，连上后还会自动切到省带宽模式。开启后需重启电脑生效。',
          action: 'tune-host',
        });
      } else if (h.tuning?.ok && h.tuning.pendingReboot) {
        out.push({
          code: 'host-tuning-reboot',
          text: '流畅度优化已写入，重启电脑后生效。',
        });
      }
    }
    if (this.localOs === 'macos') {
      if (!h.native.enabled) {
        out.push({ code: 'host-vnc-off', text: '本机没有开启屏幕共享（Mac 连本机需要）：系统设置 → 通用 → 共享 → 打开「屏幕共享」。' });
      }
      if (h.rustdesk && !h.rustdesk.installed) {
        out.push({ code: 'host-rustdesk-missing', text: 'Windows 连本机需要 RustDesk。', action: 'install-host' });
      } else if (h.rustdesk && !h.rustdesk.directPort) {
        out.push({
          code: 'host-rustdesk-direct',
          text: 'RustDesk 未开启直连：在本机终端执行下面的命令（需要管理员密码），设固定密码，并在 系统设置 → 隐私与安全性 里给 RustDesk 打开屏幕录制、辅助功能、输入监控。',
          command:
            "sudo /Applications/RustDesk.app/Contents/MacOS/RustDesk --option direct-server Y && sudo /Applications/RustDesk.app/Contents/MacOS/RustDesk --option direct-access-port 21118 && sudo /Applications/RustDesk.app/Contents/MacOS/RustDesk --password '<固定密码>'",
        });
      }
    }
    return out;
  }

  // ── 对外接口 ──

  async check(nodeId: string, local: boolean): Promise<RemoteCheck> {
    const n = await this.node(nodeId);
    const target = normalizeOs(n.os);
    const host = this.hostOf(n);
    const conf = this.device(n.id);
    const base: RemoteCheck = {
      nodeId: n.id,
      name: n.name,
      host,
      dnsName: n.dns,
      targetOs: target,
      online: n.online,
      local,
      method: null,
      port: null,
      portOpen: null,
      client: null,
      credential: { needed: false, password: false, username: false, saved: false, savedUser: conf?.username ?? null },
      ready: false,
      issues: [],
      notes: [],
      rdpDownload: target === 'windows',
      hostStatus: null,
      job: this.jobs.get(n.id) ?? null,
    };

    if (n.self) {
      if (!local) {
        base.issues.push({ code: 'not-local', text: '本机被控设置只能在这台电脑上打开 Cosyee 查看。' });
        return base;
      }
      const hs = await this.hostStatus();
      base.hostStatus = hs;
      if (hs) base.issues.push(...this.hostIssues(hs));
      else base.issues.push({ code: 'unsupported', text: '这台设备的系统暂不支持被远程控制设置。' });
      return base;
    }

    if (!local) {
      base.issues.push({
        code: 'not-local',
        text: target === 'windows' ? '这个页面不是在 Cosyee 所在电脑上打开的，不能直接拉起远程桌面；可以复制地址或下载 .rdp 用本机客户端打开。' : '这个页面不是在 Cosyee 所在电脑上打开的，不能直接拉起；可以复制地址自行连接。',
      });
      return base;
    }

    const method = pickMethod(this.localOs, target);
    base.method = method;
    if (!method) {
      base.issues.push({ code: 'unsupported', text: `暂不支持从本机连接这类设备（${n.os || '未知系统'}）。` });
      return base;
    }
    base.port = METHOD_PORT[method];
    base.credential.needed = method !== 'vnc';
    base.credential.username = method === 'rdp' || method === 'ssh';
    base.credential.password = method === 'rdp' || method === 'rustdesk';

    const [client, portOpen, cred] = await Promise.all([
      this.clientInfo(method),
      n.online ? this.sys.probePort(host, METHOD_PORT[method], PORT_TIMEOUT_MS) : Promise.resolve(false),
      this.savedCredential(n, method, host).catch(() => ({ saved: false, user: conf?.username ?? null })),
    ]);
    base.client = client;
    base.portOpen = portOpen;
    base.credential.saved = method === 'vnc' ? true : cred.saved;
    base.credential.savedUser = cred.user;

    const issues = base.issues;
    if (!n.online) issues.push({ code: 'offline', text: `${n.name} 当前离线。` });
    if (!client.installed) {
      if (method === 'rdp' && this.localOs === 'macos') {
        issues.push({ code: 'client-missing', text: '本机没有安装 Windows App（微软官方远程桌面客户端）。', action: 'install-client' });
      } else if (method === 'rustdesk') {
        issues.push({ code: 'client-missing', text: '本机没有安装 RustDesk（Windows 连 Mac 用）。', action: 'install-client' });
      } else if (method === 'ssh') {
        issues.push({ code: 'client-missing', text: '本机没有 OpenSSH 客户端：Windows 在 设置 → 系统 → 可选功能 里添加「OpenSSH 客户端」。' });
      } else {
        issues.push({ code: 'client-missing', text: `本机找不到${client.name}。` });
      }
    } else if (client.latest && client.version && compareVersions(client.latest, client.version) > 0) {
      if (client.source === 'appstore') {
        issues.push({ code: 'client-outdated', text: `${client.name} 有新版本 ${client.latest}（App Store 安装的版本请在 App Store 更新）。` });
      } else {
        issues.push({ code: 'client-outdated', text: `${client.name} 有新版本 ${client.latest}（当前 ${client.version}）。`, action: 'update-client' });
      }
    }
    if (n.online && !portOpen) issues.push(this.portIssue(method, n.name));
    if (base.credential.needed && !base.credential.saved) {
      if (method === 'ssh') {
        issues.push(
          cred.user
            ? { code: 'ssh-key', text: `还不能用密钥登录 ${cred.user}@${n.name}：点「配置密钥登录」，在弹出的终端里输入一次对方密码。`, action: 'setup-ssh-key' }
            : { code: 'credential-missing', text: '填写对方的登录账号。' },
        );
      } else {
        issues.push({ code: 'credential-missing', text: method === 'rustdesk' ? '填写对方 RustDesk 的固定密码。' : '填写对方 Windows 的账号和密码，保存后连接不用再输。' });
      }
    }

    if (method === 'rdp' && this.localOs === 'windows') {
      base.notes.push(
        '密码保存在 Windows 凭据管理器（TERMSRV/' + host + '）。以下情况仍会要求输入密码：本机开了 Credential Guard、对方组策略要求总是提示密码（fPromptForPassword=1）、对方账户只用 Windows Hello 没有密码。',
      );
    }
    if (method === 'rdp' && this.localOs === 'macos') base.notes.push('密码保存在 Windows App 的书签「' + macBookmarkName(n.name) + '」里（macOS 钥匙串）；点连接会打开 Windows App 并直接连接这个书签，需要在 系统设置 → 隐私与安全性 → 辅助功能 里允许 Cosyee，没允许时连接结果带 guide=accessibility，界面会显示授权引导，也可以自己双击书签。首次连接需确认对方证书，在证书弹窗「显示证书」里勾选始终信任后不再询问。' + PASSWORD_ARG_NOTE);
    if (method === 'rustdesk') base.notes.push('密码保存在 Windows 凭据管理器。' + PASSWORD_ARG_NOTE + ' 带密码直连属于 RustDesk 的未写入文档能力，新版本可能变化。');
    if (method === 'vnc') base.notes.push('第一次连接时在系统弹窗输入对方 Mac 的账号密码，并勾选「在我的钥匙串中记住此密码」，之后免密。');

    base.ready = n.online && client.installed && portOpen && (!base.credential.needed || base.credential.saved);
    return base;
  }

  private portIssue(method: RemoteMethod, name: string): RemoteIssue {
    if (method === 'rdp') {
      return {
        code: 'port-closed',
        text: `连不上 ${name} 的远程桌面端口 3389：需要在 ${name} 本机打开 设置 → 系统 → 远程桌面（Windows 家庭版不支持被连接）。在那台电脑上打开 Cosyee 的「远程连接」可以查看本机状态。`,
      };
    }
    if (method === 'rustdesk') {
      return {
        code: 'port-closed',
        text: `连不上 ${name} 的 RustDesk 直连端口 21118：需要在 ${name} 上安装 RustDesk、开启直连并设置固定密码（在那台 Mac 上打开 Cosyee 的「远程连接」有安装和指引）。`,
        command:
          "sudo /Applications/RustDesk.app/Contents/MacOS/RustDesk --option direct-server Y && sudo /Applications/RustDesk.app/Contents/MacOS/RustDesk --option direct-access-port 21118 && sudo /Applications/RustDesk.app/Contents/MacOS/RustDesk --password '<固定密码>'",
      };
    }
    if (method === 'vnc') {
      return { code: 'port-closed', text: `连不上 ${name} 的屏幕共享端口 5900：需要在 ${name} 上打开 系统设置 → 通用 → 共享 → 屏幕共享。` };
    }
    return { code: 'port-closed', text: `连不上 ${name} 的 SSH 端口 22：确认对方已安装并启动 sshd。` };
  }

  async saveCredential(nodeId: string, input: { username?: unknown; password?: unknown }): Promise<{ ok: true; message: string }> {
    const n = await this.node(nodeId);
    if (n.self) throw new RemoteError(400, '不能给本机保存远程凭据');
    const method = pickMethod(this.localOs, normalizeOs(n.os));
    if (!method || method === 'vnc') throw new RemoteError(400, '这种连接方式不需要在 Cosyee 里保存凭据');
    const host = this.hostOf(n);
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    const password = typeof input.password === 'string' ? input.password : '';
    if (password.length > 512) throw new RemoteError(400, '密码太长');

    if (method === 'ssh') {
      if (!validSshUser(username)) throw new RemoteError(400, '账号只能包含字母、数字、点、下划线和短横线');
      this.setDevice(n.id, { ...(this.device(n.id) ?? {}), username, host, updatedAt: this.now() });
      return { ok: true, message: '已保存账号' };
    }
    if (method === 'rustdesk') {
      if (!password) throw new RemoteError(400, '请填写对方 RustDesk 的固定密码');
      await winCred(this.sys, 'write', this.rustdeskTarget(n.id), 'rustdesk', password);
      this.setDevice(n.id, { ...(this.device(n.id) ?? {}), host, updatedAt: this.now() });
      return { ok: true, message: '已保存到 Windows 凭据管理器' };
    }
    // rdp
    if (!validRdpUser(username)) throw new RemoteError(400, '账号不合法');
    if (!password) throw new RemoteError(400, '请填写密码');
    if (this.localOs === 'windows') {
      await winCred(this.sys, 'write', this.rdpTarget(host), username, password);
      this.setDevice(n.id, { ...(this.device(n.id) ?? {}), username, host, updatedAt: this.now() });
      return { ok: true, message: '已保存到 Windows 凭据管理器' };
    }
    if (!this.sys.exists(WINDOWS_APP_BIN)) throw new RemoteError(409, '请先安装 Windows App');
    const prev = this.device(n.id);
    const bookmarkId = prev?.bookmarkId ?? randomUUID().toUpperCase();
    const r = await this.sys.run(
      WINDOWS_APP_BIN,
      ['--script', 'bookmark', 'write', bookmarkId, '--hostname', host, '--username', username, '--password', password, '--friendlyname', macBookmarkName(n.name)],
      { timeoutMs: 30_000 },
    );
    if (r.code !== 0) throw new RemoteError(500, `Windows App 保存失败：${(r.stderr || r.stdout).trim().split(/\r?\n/)[0] || `退出码 ${r.code}`}`);
    this.setDevice(n.id, { ...(prev ?? {}), username, host, bookmarkId, updatedAt: this.now() });
    return { ok: true, message: '已保存到 Windows App' };
  }

  async forgetCredential(nodeId: string): Promise<{ ok: true; message: string }> {
    const n = await this.node(nodeId);
    const conf = this.device(n.id);
    const method = pickMethod(this.localOs, normalizeOs(n.os));
    const host = conf?.host || this.hostOf(n);
    if (method === 'rdp' && this.localOs === 'windows') await winCred(this.sys, 'delete', this.rdpTarget(host)).catch(() => undefined);
    if (method === 'rustdesk') await winCred(this.sys, 'delete', this.rustdeskTarget(n.id)).catch(() => undefined);
    if (method === 'rdp' && this.localOs === 'macos' && conf?.bookmarkId && this.sys.exists(WINDOWS_APP_BIN)) {
      await this.sys.run(WINDOWS_APP_BIN, ['--script', 'bookmark', 'delete', conf.bookmarkId]);
    }
    this.setDevice(n.id, null);
    return { ok: true, message: '已忘记这台设备的账号和密码' };
  }

  /** 下载用 .rdp（不含密码） */
  async rdpFile(nodeId: string): Promise<{ name: string; content: string }> {
    const n = await this.node(nodeId);
    if (normalizeOs(n.os) !== 'windows') throw new RemoteError(400, '只有 Windows 设备可以下载 .rdp');
    return { name: `${safeFileName(n.name)}.rdp`, content: buildRdpFile(this.hostOf(n), this.device(n.id)?.username ?? null) };
  }

  private async windowsAppJxa(args: string[]): Promise<{ state: string; others: number } | { state: 'denied' | 'error' }> {
    const r = await this.sys.run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', WINDOWS_APP_JXA, ...args], { timeoutMs: 30_000 });
    if (r.code !== 0) return { state: isAxDenied(`${r.stderr}\n${r.stdout}`) ? 'denied' : 'error' };
    try {
      const o = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '') as { state?: unknown; others?: unknown };
      return { state: String(o.state), others: typeof o.others === 'number' ? o.others : 0 };
    } catch {
      return { state: 'error' };
    }
  }

  /** Mac → Windows：打开 Windows App 并按下书签。书签在应用运行后才写入时界面不显示，没有远程会话就重启一次应用 */
  private async connectMacBookmark(name: string, bookmarkId: string): Promise<RemoteResult> {
    const label = macBookmarkName(name);
    const press = async (): Promise<{ state: MacBookmarkPress; others: number }> => {
      await this.sys.launch('/usr/bin/open', ['-a', 'Windows App']);
      const r = await this.windowsAppJxa(['press', label]);
      return { state: r.state as MacBookmarkPress, others: 'others' in r ? r.others : 0 };
    };
    let r = await press();
    if (r.state === 'missing' && r.others === 0) {
      const list = await this.sys.run(WINDOWS_APP_BIN, ['--script', 'bookmark', 'list']);
      if (list.code === 0 && list.stdout.toLowerCase().includes(bookmarkId.toLowerCase())) {
        const q = await this.windowsAppJxa(['quit']);
        if (q.state === 'quit') r = await press();
      }
    }
    if (r.state === 'pressed') return { ok: true, message: `已在 Windows App 连接 ${name}` };
    const manual = `已打开 Windows App，双击「${label}」即可连接（密码已保存）`;
    if (r.state === 'denied') return { ok: true, message: `已打开 Windows App，可以先双击「${label}」连接（密码已保存）`, guide: 'accessibility' };
    if (r.state === 'missing' && r.others > 0) return { ok: true, message: `${manual}；没看到这个书签时，先关掉远程窗口并退出 Windows App 再点连接` };
    return { ok: true, message: manual };
  }

  async connect(nodeId: string): Promise<RemoteResult> {
    const n = await this.node(nodeId);
    if (n.self) throw new RemoteError(400, '不能连接本机');
    const method = pickMethod(this.localOs, normalizeOs(n.os));
    if (!method) throw new RemoteError(400, '暂不支持从本机连接这类设备');
    const host = this.hostOf(n);
    const conf = this.device(n.id);
    const lo = this.localOs;

    if (method === 'rdp') {
      if (lo === 'windows') {
        // 不用 .rdp：Windows 对未签名 .rdp 每次弹安全警告（勾选放行会对所有 .rdp 生效）；/v: 直接连同样读 TERMSRV/<host> 凭据
        await this.sys.launch(path.win32.join(this.sys.env.SystemRoot || 'C:\\Windows', 'System32', 'mstsc.exe'), [`/v:${host}:${METHOD_PORT.rdp}`]);
        return { ok: true, message: `已打开远程桌面连接 ${n.name}` };
      }
      if (!this.sys.exists(WINDOWS_APP_BIN)) throw new RemoteError(409, '请先安装 Windows App');
      // Windows App 的 --script 只能管理书签（write/delete/list/export），没有按书签连接的命令；
      // 用 open 打开 .rdp / rdp:// 不会复用书签里的密码（实测弹密码框），所以有书签时经辅助功能按下书签；
      // 没权限或找不到书签时退回让用户双击
      if (conf?.bookmarkId) return this.connectMacBookmark(n.name, conf.bookmarkId);
      const file = path.join(this.dataDir(), `${safeFileName(n.name)}.rdp`);
      this.sys.writeFile(file, buildRdpFile(host, conf?.username ?? null));
      await this.sys.launch('/usr/bin/open', ['-a', 'Windows App', file]);
      return { ok: true, message: `已在 Windows App 打开 ${n.name}` };
    }
    if (method === 'rustdesk') {
      const exe = this.winRustdeskPath();
      if (!exe) throw new RemoteError(409, '请先安装 RustDesk');
      const cred = await winCred(this.sys, 'read', this.rustdeskTarget(n.id));
      if (!cred.exists || !cred.password) throw new RemoteError(409, '请先填写对方 RustDesk 的固定密码');
      await this.sys.launch(exe, ['--connect', `${host}:${METHOD_PORT.rustdesk}`, '--password', cred.password]);
      return { ok: true, message: `已在 RustDesk 打开 ${n.name}` };
    }
    if (method === 'vnc') {
      await this.sys.launch('/usr/bin/open', [`vnc://${host}`]);
      return { ok: true, message: `已在屏幕共享打开 ${n.name}` };
    }
    // ssh
    const user = conf?.username;
    if (!user || !validSshUser(user)) throw new RemoteError(409, '请先填写对方的登录账号');
    await this.openTerminal(`ssh-${safeFileName(n.name)}`, [`ssh -o StrictHostKeyChecking=accept-new ${user}@${host}`]);
    return { ok: true, message: `已在终端打开 ssh ${user}@${n.name}` };
  }

  /** 写一个终端脚本并在新窗口运行（Windows .cmd / macOS .command），避免命令行拼接引号 */
  private async openTerminal(name: string, lines: string[], pauseAtEnd = false): Promise<void> {
    const dir = this.dataDir();
    if (this.localOs === 'windows') {
      const file = path.join(dir, `${name}.cmd`);
      const body = ['@echo off', 'chcp 65001 >nul', ...lines, ...(pauseAtEnd ? ['pause'] : [])].join('\r\n') + '\r\n';
      this.sys.writeFile(file, body);
      await this.sys.launch(path.win32.join(this.sys.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/k', file]);
      return;
    }
    if (this.localOs === 'macos') {
      const file = path.join(dir, `${name}.command`);
      const body = ['#!/bin/bash', ...lines, ...(pauseAtEnd ? ['read -n 1 -s -r -p "按任意键关闭窗口"'] : [])].join('\n') + '\n';
      this.sys.writeFile(file, body, 0o700);
      await this.sys.launch('/usr/bin/open', [file]);
      return;
    }
    throw new RemoteError(400, '这台电脑上不能自动打开终端，请手动运行：' + lines.join(' && '));
  }

  // ── 安装 / 更新 / 配置密钥（后台任务，进度在 check 的 job 里） ──

  /** Mac：打开 系统设置 → 辅助功能，给 Cosyee 授权按书签；同步执行，不建后台任务 */
  async openAccessibility(): Promise<RemoteResult> {
    if (this.localOs !== 'macos') throw new RemoteError(400, '只有 Mac 需要辅助功能授权');
    await this.sys.launch('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']);
    return { ok: true, message: '已打开 系统设置 → 辅助功能' };
  }

  startAction(nodeId: string, action: RemoteAction): { ok: true; message: string } {
    const running = [...this.jobs.values()].find((j) => j.state === 'running');
    if (running) throw new RemoteError(409, `已有任务在进行：${running.message}`);
    const job: RemoteJob = { action, state: 'running', message: '准备中…', at: this.now() };
    this.jobs.set(nodeId, job);
    const set = (state: RemoteJob['state'], message: string) => {
      job.state = state;
      job.message = message;
      job.at = this.now();
    };
    void this.runAction(nodeId, action, (m) => set('running', m)).then(
      (msg) => set('done', msg),
      (e) => set('failed', e instanceof Error ? e.message : String(e)),
    );
    return { ok: true, message: '已开始' };
  }

  private async runAction(nodeId: string, action: RemoteAction, progress: (m: string) => void): Promise<string> {
    const n = await this.node(nodeId);
    if (action === 'setup-ssh-key') return this.setupSshKey(n, progress);
    if (action === 'install-host') {
      if (!n.self || this.localOs !== 'macos') throw new Error('只能在被控 Mac 本机安装 RustDesk');
      return this.installMacRustdesk(progress);
    }
    if (action === 'tune-host') {
      if (!n.self || this.localOs !== 'windows') throw new Error('只能在被控的 Windows 本机开启');
      return this.tuneWinHost(progress);
    }
    const method = pickMethod(this.localOs, normalizeOs(n.os));
    if (method === 'rdp' && this.localOs === 'macos') return this.installWindowsApp(progress);
    if (method === 'rustdesk') return this.installWinRustdesk(action === 'update-client', progress);
    throw new Error('这种连接方式不需要安装客户端');
  }

  private async setupSshKey(n: TailnetNode, progress: (m: string) => void): Promise<string> {
    const user = this.device(n.id)?.username;
    if (!user || !validSshUser(user)) throw new Error('请先填写对方的登录账号');
    const host = this.hostOf(n);
    let pub = this.sshPubKey();
    if (!pub) {
      progress('生成本机密钥…');
      const key = path.join(this.sys.home, '.ssh', 'id_ed25519');
      fs.mkdirSync(path.dirname(key), { recursive: true });
      const r = await this.sys.run(this.sshKeygenBin(), ['-q', '-t', 'ed25519', '-N', '', '-C', `cosyee@${os.hostname()}`, '-f', key]);
      if (r.code !== 0) throw new Error(`生成密钥失败：${(r.stderr || r.stdout).trim()}`);
      pub = `${key}.pub`;
    }
    progress('已打开终端，请在终端里输入一次对方密码');
    const remoteCmd = 'umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys';
    const target = `${user}@${host}`;
    if (this.localOs === 'windows') {
      await this.openTerminal(
        `ssh-key-${safeFileName(n.name)}`,
        [
          `echo 把本机公钥加入 ${target} 的 authorized_keys，请输入一次对方的登录密码。`,
          `type "${pub}" | ssh -o StrictHostKeyChecking=accept-new ${target} "${remoteCmd}"`,
          'if errorlevel 1 (echo 失败，请检查账号密码后重试) else (echo 完成，可以关闭此窗口，回到 Cosyee 点连接)',
        ],
        true,
      );
    } else {
      await this.openTerminal(
        `ssh-key-${safeFileName(n.name)}`,
        [
          `echo "把本机公钥加入 ${target} 的 authorized_keys，请输入一次对方的登录密码。"`,
          `cat '${pub.replace(/'/g, "'\\''")}' | ssh -o StrictHostKeyChecking=accept-new ${target} '${remoteCmd}' && echo "完成，可以关闭此窗口，回到 Cosyee 点连接" || echo "失败，请检查账号密码后重试"`,
        ],
        true,
      );
    }
    return '已在终端里发起密钥配置，完成后重新检测';
  }

  /** Windows 被控端：UAC 提权写入 5 项远程桌面流畅度优化注册表值（全部来自常量，不拼用户输入） */
  private async tuneWinHost(progress: (m: string) => void): Promise<string> {
    progress('正在写入远程桌面流畅度优化，请在系统弹窗里授权…');
    const regCmd = WIN_RDP_TUNING
      .map((item) => `reg.exe add "${item.regKey}" /v ${item.key} /t REG_DWORD /d ${item.want} /f`)
      .join(' && ');
    const r = await this.sys.run(
      powershellPath(this.sys),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `try { $p = Start-Process -FilePath cmd.exe -ArgumentList ('/c ' + $env:CZ_CMD) -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode } catch { exit 1223 }`,
      ],
      { env: { ...this.sys.env, CZ_CMD: regCmd }, timeoutMs: 2 * 60_000 },
    );
    if (r.code === 1223) throw new Error('已取消授权');
    if (r.code !== 0) throw new Error(`写入注册表失败（退出码 ${r.code}）`);
    progress('正在校验写入结果…');
    const tuning = await this.readWinTuning();
    if (!tuning.ok) throw new Error('写入后校验未通过');
    const conf = this.readConf();
    conf.hostTunedAt = this.now();
    this.writeConf(conf);
    return '已开启远程桌面流畅度优化，重启电脑后生效';
  }

  /** RustDesk 已不在 winget 源里：从官方 GitHub 发布页下载 MSI，校验 sha256（GitHub digest）与 Authenticode 签名（Purslane）后提权静默安装 */
  private async installWinRustdesk(update: boolean, progress: (m: string) => void): Promise<string> {
    const latest = await this.latest('rustdesk');
    const asset = latest?.assets?.find((a) => /^rustdesk-[\d.]+-x86_64\.msi$/.test(a.name));
    if (!latest || !asset) throw new Error('查不到 RustDesk 的 Windows 安装包');
    if (!asset.url.startsWith(RUSTDESK_RELEASE_PREFIX)) throw new Error('安装包地址不是 RustDesk 官方发布页');
    if (!asset.sha256) throw new Error('发布页没有给出安装包校验和，已停止安装');
    const dir = this.tmpDir();
    const msi = path.join(dir, 'RustDesk.msi');
    try {
      progress(`正在下载 RustDesk ${latest.version}…`);
      await this.sys.download(asset.url, msi);
      progress('校验安装包…');
      if ((await this.sha256(msi)) !== asset.sha256) throw new Error('安装包校验和不一致，已停止安装');
      const sig = await this.sys.run(
        powershellPath(this.sys),
        ['-NoProfile', '-NonInteractive', '-Command', '$s=Get-AuthenticodeSignature -LiteralPath $env:CZ_FILE; "$($s.Status)|$($s.SignerCertificate.Subject)"'],
        { env: { ...this.sys.env, CZ_FILE: msi }, timeoutMs: 60_000 },
      );
      const [status, subject = ''] = sig.stdout.trim().split('|');
      if (sig.code !== 0 || status !== 'Valid' || !/^CN=Purslane,/.test(subject)) throw new Error('RustDesk 安装包签名校验未通过，已停止安装');
      progress(update ? '正在更新 RustDesk，请在系统弹窗里授权…' : '正在安装 RustDesk，请在系统弹窗里授权…');
      const r = await this.sys.run(
        powershellPath(this.sys),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `try { $p = Start-Process -FilePath msiexec.exe -ArgumentList @('/i', ('"' + $env:CZ_FILE + '"'), '/qn', '/norestart') -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }`,
        ],
        { env: { ...this.sys.env, CZ_FILE: msi }, timeoutMs: 20 * 60_000 },
      );
      // 1223=用户取消 UAC；3010=需要重启但已装好
      if (r.code === 1223) throw new Error('已取消授权');
      if (r.code !== 0 && r.code !== 3010) throw new Error(`安装失败（msiexec 退出码 ${r.code}）`);
      if (!this.winRustdeskPath()) throw new Error('安装程序已结束，但没有找到 rustdesk.exe');
      this.latestCache.delete('rustdesk');
      return `RustDesk ${latest.version} 已${update ? '更新' : '安装'}`;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private tmpDir(): string {
    const d = path.join(os.tmpdir(), `cosyee-remote-${randomUUID()}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  private async sha256(file: string): Promise<string> {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }

  /** 安装包签名校验：pkgutil --check-signature 输出里要有指定 Team ID */
  private async checkPkgTeam(file: string, team: string): Promise<void> {
    const r = await this.sys.run('/usr/sbin/pkgutil', ['--check-signature', file]);
    if (r.code !== 0 || !r.stdout.includes(`(${team})`) || !/signed by a developer certificate issued by Apple|Signed with a trusted timestamp/i.test(r.stdout)) {
      throw new Error('安装包签名校验失败，已停止安装');
    }
  }

  private async installWindowsApp(progress: (m: string) => void): Promise<string> {
    if (this.sys.exists(`${WINDOWS_APP}/Contents/_MASReceipt`)) throw new Error('Windows App 是 App Store 安装的，请在 App Store 更新');
    const latest = await this.latest('windows-app');
    if (!latest?.url || !latest.sha256) throw new Error('查不到 Windows App 的官方安装包地址');
    if (!isMicrosoftUrl(latest.url)) throw new Error(`安装包地址不是微软官方域名：${latest.url}`);
    const dir = this.tmpDir();
    const pkg = path.join(dir, 'WindowsApp.pkg');
    if (/["\\]/.test(pkg)) throw new Error('临时目录路径含特殊字符，无法安装');
    try {
      progress(`正在下载 Windows App ${latest.version}…`);
      await this.sys.download(latest.url, pkg);
      progress('校验安装包…');
      if ((await this.sha256(pkg)) !== latest.sha256.toLowerCase()) throw new Error('安装包校验和不一致，已停止安装');
      await this.checkPkgTeam(pkg, MICROSOFT_TEAM_ID);
      progress('请在系统弹窗里授权安装…');
      const script = `do shell script "/usr/sbin/installer -pkg " & quoted form of "${pkg}" & " -target /" with administrator privileges`;
      const r = await this.sys.run('/usr/bin/osascript', ['-e', script], { timeoutMs: 15 * 60_000 });
      if (r.code !== 0) throw new Error(/-128|User canceled|用户已取消/i.test(r.stderr) ? '已取消授权' : `安装失败：${r.stderr.trim()}`);
      this.latestCache.delete('windows-app');
      return `Windows App ${latest.version} 已安装`;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async installMacRustdesk(progress: (m: string) => void): Promise<string> {
    const latest = await this.latest('rustdesk');
    const arch = this.sys.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const asset = latest?.assets?.find((a) => a.name.endsWith(`-${arch}.dmg`));
    if (!latest || !asset) throw new Error('查不到 RustDesk 的 macOS 安装包');
    if (!asset.url.startsWith(RUSTDESK_RELEASE_PREFIX)) throw new Error('安装包地址不是 RustDesk 官方发布页');
    const dir = this.tmpDir();
    const dmg = path.join(dir, 'RustDesk.dmg');
    const mnt = path.join(dir, 'mnt');
    if (/["\\]/.test(mnt)) throw new Error('临时目录路径含特殊字符，无法安装');
    let attached = false;
    try {
      progress(`正在下载 RustDesk ${latest.version}…`);
      await this.sys.download(asset.url, dmg);
      progress('校验安装包…');
      const att = await this.sys.run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mnt, dmg], { timeoutMs: 120_000 });
      if (att.code !== 0) throw new Error(`挂载失败：${att.stderr.trim()}`);
      attached = true;
      const app = path.join(mnt, 'RustDesk.app');
      if (!this.sys.exists(app)) throw new Error('安装包里没有 RustDesk.app');
      // Gatekeeper：要求 Developer ID 签名并已公证
      const sp = await this.sys.run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-v', app]);
      if (sp.code !== 0 || !/Notarized Developer ID/i.test(sp.stdout + sp.stderr)) throw new Error('RustDesk 签名 / 公证校验未通过，已停止安装');
      progress('正在复制到「应用程序」…');
      const cp = await this.sys.run('/usr/bin/ditto', [app, MAC_RUSTDESK], { timeoutMs: 300_000 });
      if (cp.code !== 0) {
        const script = `do shell script "/usr/bin/ditto " & quoted form of "${app}" & " " & quoted form of "${MAC_RUSTDESK}" with administrator privileges`;
        const r = await this.sys.run('/usr/bin/osascript', ['-e', script], { timeoutMs: 600_000 });
        if (r.code !== 0) throw new Error(`复制失败：${r.stderr.trim()}`);
      }
      return `RustDesk ${latest.version} 已安装；还需要开启直连并设置固定密码`;
    } finally {
      if (attached) await this.sys.run('/usr/bin/hdiutil', ['detach', mnt, '-force']);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
