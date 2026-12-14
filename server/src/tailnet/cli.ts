// 本机系统级 tailscaled 的命令行封装：找程序、读状态、disco ping、取对端候选。
// 优先用 Cosyee 内置安装的那一份（见 client/src-tauri/src/tailnet/system.rs），其次是官方客户端、homebrew，最后是 PATH。
// netcheck 会探测 STUN 和 DERP，状态与重绑命令由本机 tailscaled 处理。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import type { NetcheckInfo } from '@cosyee/shared';
import { getProxyRuntime, onProxyRuntimeChange } from '../proxy/runtime.js';

/** 内置 tailscaled 自带的命令行（ts_include_cli 构建，程序名为 tailscale 时进入 CLI） */
export function builtinTailscalePath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Cosyee', 'tailscale', 'tailscale.exe');
  }
  return '/usr/local/bin/tailscale';
}

export function tailscaleCandidates(platform: NodeJS.Platform = process.platform): string[] {
  const builtin = builtinTailscalePath(platform);
  if (platform === 'win32') {
    return [builtin, path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')];
  }
  if (platform === 'darwin') {
    return [builtin, '/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale'];
  }
  return [builtin, '/usr/bin/tailscale'];
}

let override: string | null = null;
/** 测试用：固定命令行路径 */
export function setTailscaleCliForTest(p: string | null): void {
  override = p;
}
export function hasTailscaleCliOverride(): boolean { return override !== null; }
export function hasProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const values = Object.entries(env);
  return values.some(([k, v]) => {
    const key = k.toLowerCase();
    return (key === 'http_proxy' || key === 'https_proxy' || key === 'all_proxy') && !!v?.trim();
  }) || values.some(([k, v]) => k.toLowerCase() === 'node_use_env_proxy' && v?.trim() === '1');
}
export function isNetcheckBlockedByProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return getProxyRuntime().mode !== 'off' || hasProxyEnv(env);
}

export function tailscaleCli(): string {
  if (override) return override;
  return tailscaleCandidates().find((p) => fs.existsSync(p)) ?? 'tailscale';
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 执行 tailscale 子命令；退出码非 0 也返回输出（ping 打不通时 stdout 仍有每轮结果） */
export function runTailscale(args: string[], timeout = 20_000): Promise<RunResult> {
  // netcheck 的门户检测会绑定物理网卡直拨 DERP IP，无法用 HTTP_PROXY 约束。
  // 经网关测得的是出口网络，不能用作本机 NAT 诊断。两种输出格式都要拦截。
  const probe = args.some((a) => a === 'netcheck');
  if (probe && isNetcheckBlockedByProxy()) {
    return Promise.reject(new Error('代理已启用，无法安全执行 tailscale netcheck'));
  }
  return new Promise((resolve, reject) => {
    const child = execFile(tailscaleCli(), args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && typeof (err as NodeJS.ErrnoException).code === 'string') {
        // ENOENT 等：程序不存在
        reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? '找不到 tailscale 命令行' : err.message));
        return;
      }
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
      if (err && (err as { killed?: boolean }).killed) {
        resolve({ code: 124, stdout: String(stdout), stderr: String(stderr || '超时') });
        return;
      }
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    if (probe) {
      const unsubscribe = onProxyRuntimeChange(rt => {
        if (rt.mode !== 'off') child.kill();
      });
      child.once('close', unsubscribe);
    }
  });
}

/** 成功时返回 stdout，否则抛出 stderr 第一行 */
export async function tailscaleOut(args: string[], timeout?: number): Promise<string> {
  const r = await runTailscale(args, timeout);
  if (r.code !== 0) throw new Error(firstLine(r.stderr) || firstLine(r.stdout) || `tailscale ${args[0]} 失败（${r.code}）`);
  return r.stdout;
}

const firstLine = (s: string) => s.trim().split('\n')[0]?.trim() ?? '';

// ───────── status --json / debug netmap 里用到的字段 ─────────

export interface TsPeerStatus {
  ID: string;
  HostName: string;
  DNSName: string;
  OS: string;
  TailscaleIPs?: string[] | null;
  Addrs?: string[] | null;
  CurAddr?: string;
  Relay?: string;
  PeerRelay?: string;
  RxBytes?: number;
  TxBytes?: number;
  LastSeen?: string;
  LastHandshake?: string;
  Online?: boolean;
  Active?: boolean;
  KeyExpiry?: string;
  Expired?: boolean;
}

export interface TsStatus {
  Version?: string;
  BackendState?: string;
  Self?: TsPeerStatus;
  Peer?: Record<string, TsPeerStatus> | null;
  MagicDNSSuffix?: string;
}

export interface TsNetmapNode {
  Name?: string;
  StableID?: string;
  Endpoints?: string[] | null;
  HomeDERP?: number;
}

export interface TsNetmap {
  SelfNode?: TsNetmapNode;
  Peers?: TsNetmapNode[] | null;
  DERPMap?: { Regions?: Record<string, { RegionID: number; RegionCode: string; RegionName?: string }> };
}

export async function readStatus(): Promise<TsStatus> {
  return JSON.parse(await tailscaleOut(['status', '--json'])) as TsStatus;
}

/** debug netmap 拿对端上报的候选端点；失败（老版本、无权限）时返回空，不影响主流程 */
export async function readNetmap(): Promise<TsNetmap> {
  try {
    const r = await runTailscale(['debug', 'netmap'], 25_000);
    return r.code === 0 && r.stdout.trim() ? (JSON.parse(r.stdout) as TsNetmap) : {};
  } catch {
    return {};
  }
}

export interface PingResult {
  /** 最后一轮的路径：直连地址 / DERP 区域代码 / 对端中继地址 */
  kind: 'direct' | 'derp' | 'peer-relay' | 'timeout';
  via: string;
  latencyMs: number | null;
  /** 原始输出的最后几行，界面上展开看 */
  tail: string;
}

/** 解析 tailscale ping 的输出（cmd/tailscale/cli/ping.go：pong from X (ip) via V in 12ms） */
export function parsePing(out: string): PingResult {
  const lines = out.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-3).join('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^pong from .* via (\S+) in ([\d.]+)(µs|us|ms|s)$/.exec(lines[i]!);
    if (!m) continue;
    const via = m[1]!;
    const n = Number(m[2]);
    const latencyMs = m[3] === 's' ? n * 1000 : m[3] === 'ms' ? n : n / 1000;
    const pr = /^peer-relay\((.+)\)$/.exec(via);
    if (pr) return { kind: 'peer-relay', via: pr[1]!, latencyMs, tail };
    const d = /^DERP\((.+)\)$/.exec(via);
    if (d) return { kind: 'derp', via: d[1]!, latencyMs, tail };
    return { kind: 'direct', via, latencyMs, tail };
  }
  return { kind: 'timeout', via: '', latencyMs: null, tail };
}

/** disco ping：最多 count 轮，直连成立就提前结束（CLI 默认 --until-direct） */
export async function pingPeer(ip: string, count = 10): Promise<PingResult> {
  const r = await runTailscale(['ping', '--c', String(count), '--timeout', '3s', ip], (count * 4 + 10) * 1000);
  return parsePing(r.stdout);
}

// ───────── netcheck 解析与采集 ─────────

function parseHostPortV4(raw: string): { ip: string; port: number } | undefined {
  const s = raw.trim();
  const idx = s.lastIndexOf(':');
  if (idx <= 0 || s.indexOf(':') !== idx) return undefined;
  const ip = s.slice(0, idx);
  const port = Number(s.slice(idx + 1));
  if (!isIPv4(ip) || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return { ip, port };
}

/** 解析 `tailscale netcheck --format=json` 输出（允许 JSON 前带 Warning / 日志行） */
export function parseNetcheckJson(out: string, now = Date.now()): NetcheckInfo | null {
  const start = out.indexOf('{');
  if (start < 0) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(out.slice(start)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || typeof obj.UDP !== 'boolean') return null;
  const ipv4 = typeof obj.GlobalV4 === 'string' && obj.GlobalV4.trim() ? parseHostPortV4(obj.GlobalV4) : undefined;
  const mappingVariesByDestIP = typeof obj.MappingVariesByDestIP === 'boolean' ? obj.MappingVariesByDestIP : undefined;
  const portMapping: string[] = [];
  if (obj.UPnP === true) portMapping.push('UPnP');
  if (obj.PMP === true) portMapping.push('NAT-PMP');
  if (obj.PCP === true) portMapping.push('PCP');
  return {
    udp: obj.UDP,
    ...(ipv4 ? { ipv4 } : {}),
    ...(mappingVariesByDestIP !== undefined ? { mappingVariesByDestIP } : {}),
    portMapping,
    at: now,
  };
}

/** 解析 `tailscale netcheck` 文本输出（老版本或回退路径） */
export function parseNetcheckText(out: string, now = Date.now()): NetcheckInfo | null {
  let udp: boolean | undefined;
  let ipv4: { ip: string; port: number } | undefined;
  let mappingVariesByDestIP: boolean | undefined;
  let portMapping: string[] = [];
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*\*\s*/, '').trim();
    if (!line) continue;
    const mUdp = /^UDP:\s*(true|false)\b/i.exec(line);
    if (mUdp) {
      udp = mUdp[1]!.toLowerCase() === 'true';
      continue;
    }
    const mV4 = /^IPv4:\s*yes,\s*([^\s,]+)/i.exec(line);
    if (mV4) {
      ipv4 = parseHostPortV4(mV4[1]!);
      continue;
    }
    const mMap = /^MappingVariesByDestIP:\s*(true|false)\b/i.exec(line);
    if (mMap) {
      mappingVariesByDestIP = mMap[1]!.toLowerCase() === 'true';
      continue;
    }
    const mPm = /^PortMapping:\s*(.*)$/i.exec(line);
    if (mPm) {
      portMapping = mPm[1]!
        .split(/[,\s]+/)
        .map((x) => x.trim())
        .filter((x) => x && x.toLowerCase() !== 'none' && x !== '-');
    }
  }
  if (udp === undefined) return null;
  return {
    udp,
    ...(ipv4 ? { ipv4 } : {}),
    ...(mappingVariesByDestIP !== undefined ? { mappingVariesByDestIP } : {}),
    portMapping,
    at: now,
  };
}

/** 优先按 JSON 解析 netcheck 输出，失败时按文本解析 */
export function parseNetcheck(out: string, now = Date.now()): NetcheckInfo | null {
  return parseNetcheckJson(out, now) ?? parseNetcheckText(out, now);
}

/** 执行本机 `tailscale netcheck`，优先 --format=json，不支持时回退文本格式 */
export async function readNetcheck(now = Date.now()): Promise<NetcheckInfo | null> {
  try {
    const r = await runTailscale(['netcheck', '--format=json'], 25_000);
    if (r.code === 0) return parseNetcheck(r.stdout, now);
    if (/unknown flag|flag provided but not defined|unknown option|invalid.*format/i.test(r.stderr + r.stdout)) {
      return parseNetcheckText(await tailscaleOut(['netcheck'], 25_000), now);
    }
    return null;
  } catch {
    return null;
  }
}

// ───────── Windows 绕开代理 TUN 开关文件与重绑 ─────────

/** 1.3.0 起的 Cosyee 组件支持 Windows 物理网卡绑定。 */
export function supportsBypassTun(version: string): boolean {
  const match = /-cosyee-?(\d+)\.(\d+)\./i.exec(version);
  return !!match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 3));
}

export function bypassTunFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.ProgramData || 'C:\\ProgramData', 'Cosyee', 'tailscale', 'bypass-tun');
}

/** 读取本机绕开代理 TUN 状态；非 Windows 返回 null，缺省文件视为开启（true），内容为 "0" 视为关闭（false） */
export function readBypassTunState(
  platform: NodeJS.Platform = process.platform,
  filePath: string = bypassTunFilePath(),
): boolean | null {
  if (platform !== 'win32') return null;
  try {
    return fs.readFileSync(filePath, 'utf8').trim() !== '0';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? true : null;
  }
}

/** 写/删本机绕开代理 TUN 开关文件：开 = 删除文件，关 = 写入 "0" */
export function writeBypassTunFile(enabled: boolean, filePath: string = bypassTunFilePath()): void {
  if (enabled) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '0\n', 'utf8');
}

function runSc(args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile('sc.exe', args, { windowsHide: true, timeout: 15_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export async function rebindTailscale(): Promise<void> {
  const r = await runTailscale(['debug', 'rebind'], 15_000);
  if (r.code !== 0) throw new Error(firstLine(r.stderr) || firstLine(r.stdout) || `tailscale debug rebind 失败（${r.code}）`);
}

/** 手动切换失败时才回退重启 Windows 服务 */
export async function rebindOrRestartTailscale(): Promise<void> {
  try {
    await rebindTailscale();
  } catch (error) {
    if (process.platform !== 'win32') throw error;
    await runSc(['stop', 'Tailscale']);
    await new Promise((res) => setTimeout(res, 1500));
    const start = await runSc(['start', 'Tailscale']);
    if (start.code !== 0) throw error;
  }
}
