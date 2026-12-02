// 本机系统级 tailscaled 的命令行封装：找程序、读状态、disco ping、取对端候选。
// 优先用 Cosyee 内置安装的那一份（见 client/src-tauri/src/tailnet/system.rs），其次是官方客户端、homebrew，最后是 PATH。
// 所有调用都只和本机 tailscaled 通信，不访问外部服务。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
  return new Promise((resolve, reject) => {
    execFile(tailscaleCli(), args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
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
