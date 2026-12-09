// Windows 被控端 RDP 实时性能采样（RemoteFX Graphics / Network 计数器 + EventLog 168 分辨率）。
// 先用便宜的 netstat.exe 检查本机 3389 有无 ESTABLISHED 连接；没有连接时不启动 PowerShell。
// 有连接时拉起一个常驻 PowerShell 子进程每秒采样并输出一行 JSON，闲置 15 秒自动结束。
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { RemoteHostSessions, RemoteQuality, RemoteSessionStats } from '@cosyee/shared';
import { plainAddr } from '../security.js';

/** 远程桌面连接质量分级阈值 */
export const RDP_QUALITY_THRESHOLDS = {
  poor: { rttMs: 150, lossPct: 5, skipRatio: 0.3, encodeMs: 50 },
  fair: { rttMs: 60, lossPct: 1, skipRatio: 0.1, encodeMs: 25 },
  idleMaxFps: 0.5,
} as const;

export type QualityInput = Pick<RemoteSessionStats, 'fps' | 'inputFps' | 'skipped' | 'encodeMs' | 'rttMs' | 'lossPct'>;

/** 根据延迟、丢包、跳帧比、编码耗时与帧率评定连接质量 */
export function gradeQuality(stats: QualityInput): RemoteQuality {
  const skippedTotal = (stats.skipped.client ?? 0) + (stats.skipped.network ?? 0) + (stats.skipped.server ?? 0);
  const fps = stats.fps ?? 0;
  const denom = fps + skippedTotal;
  const skipRatio = denom > 0 ? skippedTotal / denom : 0;

  const { poor, fair, idleMaxFps } = RDP_QUALITY_THRESHOLDS;
  if (
    (stats.rttMs !== null && stats.rttMs > poor.rttMs) ||
    (stats.lossPct !== null && stats.lossPct > poor.lossPct) ||
    skipRatio > poor.skipRatio ||
    (stats.encodeMs !== null && stats.encodeMs > poor.encodeMs)
  ) {
    return 'poor';
  }
  if (
    (stats.rttMs !== null && stats.rttMs > fair.rttMs) ||
    (stats.lossPct !== null && stats.lossPct > fair.lossPct) ||
    skipRatio > fair.skipRatio ||
    (stats.encodeMs !== null && stats.encodeMs > fair.encodeMs)
  ) {
    return 'fair';
  }
  const outFps = stats.fps ?? 0;
  const inFps = stats.inputFps ?? 0;
  if (outFps <= idleMaxFps && inFps <= idleMaxFps) {
    return 'idle';
  }
  return 'good';
}

/** 拆分 Windows netstat 的 host:port（兼容 IPv4 与 [IPv6]:port） */
export function splitWinHostPort(endpoint: string): { host: string; port: number } | null {
  const s = endpoint.trim();
  if (!s) return null;
  let host: string;
  let portStr: string;
  if (s.startsWith('[')) {
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(s);
    if (!m) return null;
    host = m[1]!;
    portStr = m[2]!;
  } else {
    const idx = s.lastIndexOf(':');
    if (idx <= 0) return null;
    host = s.slice(0, idx);
    portStr = s.slice(idx + 1);
  }
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  return { host: plainAddr(host), port };
}

/** 解析 Windows `netstat.exe -an -p TCP` 输出：返回本机 3389 端口 ESTABLISHED 连接的远端客户端 IP（去重，去掉 ::ffff:） */
export function parseNetstatIncomingRdp(stdout: string): string[] {
  const ips = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 4) continue;
    if (parts[0]!.toUpperCase() !== 'TCP') continue;
    if (parts[3]!.toUpperCase() !== 'ESTABLISHED') continue;
    const local = splitWinHostPort(parts[1]!);
    const remote = splitWinHostPort(parts[2]!);
    if (!local || !remote || local.port !== 3389) continue;
    if (remote.host) ips.add(remote.host);
  }
  return [...ips];
}

export interface RawCounterEntry {
  p?: unknown;
  v?: unknown;
}

export interface RawCounterPayload {
  res?: unknown;
  samples?: unknown;
}

interface InstanceBucket {
  id: string;
  fps: number | null;
  inputFps: number | null;
  skippedClient: number | null;
  skippedNetwork: number | null;
  skippedServer: number | null;
  encodeMs: number | null;
  frameQuality: number | null;
  udpRtt: number | null;
  udpBw: number | null;
  tcpRtt: number | null;
  tcpBw: number | null;
  lossPct: number | null;
  sentKbps: number | null;
  hasNetwork: boolean;
}

function finiteNum(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.round(v * 100) / 100;
}

const COUNTER_PATH_RE = /\\(remotefx graphics|remotefx network)\(([^)]+)\)\\(.+)$/i;

/** 将一轮采样载荷组装为 RemoteSessionStats[]（大小写不敏感合并同名 Graphics / Network 实例） */
export function parseCounterSample(payload: RawCounterPayload, clientIps: readonly string[], at: number): RemoteSessionStats[] {
  const resolution = typeof payload.res === 'string' && payload.res.trim() ? payload.res.trim() : null;
  const samples = Array.isArray(payload.samples) ? (payload.samples as RawCounterEntry[]) : [];
  const buckets = new Map<string, InstanceBucket>();

  for (const entry of samples) {
    if (!entry || typeof entry.p !== 'string') continue;
    const m = COUNTER_PATH_RE.exec(entry.p);
    if (!m) continue;
    const cat = m[1]!.toLowerCase();
    const rawInstance = m[2]!.trim();
    if (!rawInstance) continue;
    const key = rawInstance.toLowerCase();
    const metric = m[3]!.trim().toLowerCase();
    const val = finiteNum(entry.v);

    let b = buckets.get(key);
    if (!b) {
      b = {
        id: rawInstance,
        fps: null,
        inputFps: null,
        skippedClient: null,
        skippedNetwork: null,
        skippedServer: null,
        encodeMs: null,
        frameQuality: null,
        udpRtt: null,
        udpBw: null,
        tcpRtt: null,
        tcpBw: null,
        lossPct: null,
        sentKbps: null,
        hasNetwork: false,
      };
      buckets.set(key, b);
    }

    if (cat === 'remotefx graphics') {
      if (metric === 'output frames/second') b.fps = val;
      else if (metric === 'input frames/second') b.inputFps = val;
      else if (metric === 'average encoding time') b.encodeMs = val;
      else if (metric === 'frame quality') b.frameQuality = val;
      else if (metric === 'frames skipped/second - insufficient client resources') b.skippedClient = val;
      else if (metric === 'frames skipped/second - insufficient network resources') b.skippedNetwork = val;
      else if (metric === 'frames skipped/second - insufficient server resources') b.skippedServer = val;
    } else if (cat === 'remotefx network') {
      b.hasNetwork = true;
      if (metric === 'current udp rtt') b.udpRtt = val;
      else if (metric === 'current udp bandwidth') b.udpBw = val;
      else if (metric === 'current tcp rtt') b.tcpRtt = val;
      else if (metric === 'current tcp bandwidth') b.tcpBw = val;
      else if (metric === 'loss rate') b.lossPct = val;
      else if (metric === 'total sent rate') b.sentKbps = val;
    }
  }

  const list = [...buckets.values()];
  // Win11 客户版同一时间只有一个远程会话：仅当会话实例数与 netstat 客户端 IP 数均为 1 时配对
  const pairedIp = list.length === 1 && clientIps.length === 1 ? clientIps[0]! : null;

  return list.map((b) => {
    let transport: 'udp' | 'tcp' | null = null;
    let rttMs: number | null = null;
    let bandwidthKbps: number | null = null;

    if (b.hasNetwork) {
      if ((b.udpRtt !== null && b.udpRtt > 0) || (b.udpBw !== null && b.udpBw > 0)) {
        transport = 'udp';
        rttMs = b.udpRtt;
        bandwidthKbps = b.udpBw;
      } else {
        transport = 'tcp';
        // 实测：RemoteFX Network 的 TCP 计数器未使用时返回占位值 RTT=400、Bandwidth=512
        const isPlaceholder = b.tcpRtt === 400 && (b.tcpBw === 512 || b.tcpBw === null);
        rttMs = isPlaceholder ? null : b.tcpRtt;
        bandwidthKbps = null;
      }
    }

    const base: Omit<RemoteSessionStats, 'quality'> = {
      id: b.id,
      clientIp: pairedIp,
      resolution,
      fps: b.fps,
      inputFps: b.inputFps,
      skipped: {
        client: b.skippedClient,
        network: b.skippedNetwork,
        server: b.skippedServer,
      },
      encodeMs: b.encodeMs,
      frameQuality: b.frameQuality,
      rttMs,
      bandwidthKbps,
      lossPct: b.lossPct,
      sentKbps: b.sentKbps,
      transport,
      at,
    };
    return { ...base, quality: gradeQuality(base) };
  });
}

/** 解析 PowerShell 采样进程输出的一行 JSON */
export function parseCounterLine(line: string): RawCounterPayload | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const j = JSON.parse(trimmed) as RawCounterPayload;
    if (!j || typeof j !== 'object') return null;
    return j;
  } catch {
    return null;
  }
}

/** 常驻 PowerShell 采样脚本（不拼接任何外部输入） */
const SAMPLER_PS_SCRIPT = [
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$counters = @(',
  "  '\\RemoteFX Graphics(*)\\Output Frames/Second',",
  "  '\\RemoteFX Graphics(*)\\Input Frames/Second',",
  "  '\\RemoteFX Graphics(*)\\Average Encoding Time',",
  "  '\\RemoteFX Graphics(*)\\Frame Quality',",
  "  '\\RemoteFX Graphics(*)\\Frames Skipped/Second - Insufficient Client Resources',",
  "  '\\RemoteFX Graphics(*)\\Frames Skipped/Second - Insufficient Network Resources',",
  "  '\\RemoteFX Graphics(*)\\Frames Skipped/Second - Insufficient Server Resources',",
  "  '\\RemoteFX Network(*)\\Current UDP RTT',",
  "  '\\RemoteFX Network(*)\\Current UDP Bandwidth',",
  "  '\\RemoteFX Network(*)\\Current TCP RTT',",
  "  '\\RemoteFX Network(*)\\Current TCP Bandwidth',",
  "  '\\RemoteFX Network(*)\\Loss Rate',",
  "  '\\RemoteFX Network(*)\\Total Sent Rate'",
  ')',
  '$round = 0',
  '$res = $null',
  'while ($true) {',
  '  if ($round % 30 -eq 0) {',
  '    try {',
  "      $ev = Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-RemoteDesktopServices-RdpCoreTS/Operational'; Id=168} -MaxEvents 1 -ErrorAction SilentlyContinue",
  "      if ($ev -and $ev.Message -match '(\\d{3,5})\\s*x\\s*(\\d{3,5})') { $res = \"$($Matches[1])x$($Matches[2])\" }",
  '    } catch {}',
  '  }',
  '  $round++',
  '  $items = @()',
  '  try {',
  '    $s = Get-Counter -Counter $counters -ErrorAction SilentlyContinue',
  '    if ($s -and $s.CounterSamples) {',
  '      foreach ($cs in $s.CounterSamples) { $items += @{ p = $cs.Path; v = $cs.CookedValue } }',
  '    }',
  '  } catch {}',
  '  $line = @{ res = $res; samples = $items } | ConvertTo-Json -Compress -Depth 4',
  '  [Console]::Out.WriteLine($line)',
  '  [Console]::Out.Flush()',
  '  if ($items.Count -eq 0) { Start-Sleep -Milliseconds 500 }',
  '}',
].join('\n');

export interface SamplerExecOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SpawnedSamplerProcess {
  stdout: Readable | null;
  kill(): boolean | void;
  once(event: 'exit' | 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface RdpStatsSamplerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  execFileFn?: (file: string, args: string[]) => Promise<SamplerExecOutput>;
  spawnFn?: (file: string, args: string[]) => SpawnedSamplerProcess;
  idleTimeoutMs?: number;
  netstatCacheMs?: number;
  firstSampleWaitMs?: number;
}

function defaultExecFile(file: string, args: string[]): Promise<SamplerExecOutput> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function defaultSpawn(file: string, args: string[]): SpawnedSamplerProcess {
  return spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

export class RdpStatsSampler {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly execFileFn: (file: string, args: string[]) => Promise<SamplerExecOutput>;
  private readonly spawnFn: (file: string, args: string[]) => SpawnedSamplerProcess;
  private readonly idleTimeoutMs: number;
  private readonly netstatCacheMs: number;
  private readonly firstSampleWaitMs: number;

  private netstatCache: { at: number; ips: string[] } | null = null;
  private proc: SpawnedSamplerProcess | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUsed = 0;
  private latest: { payload: RawCounterPayload; at: number } | null = null;
  private lineBuf = '';
  private waiters: Array<() => void> = [];

  constructor(opts: RdpStatsSamplerOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.execFileFn = opts.execFileFn ?? defaultExecFile;
    this.spawnFn = opts.spawnFn ?? defaultSpawn;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 15_000;
    this.netstatCacheMs = opts.netstatCacheMs ?? 2_000;
    this.firstSampleWaitMs = opts.firstSampleWaitMs ?? 2_500;
  }

  private powershellPath(): string {
    const root = this.env.SystemRoot || 'C:\\Windows';
    return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }

  private async incomingClientIps(): Promise<string[]> {
    const now = this.now();
    if (this.netstatCache && now - this.netstatCache.at < this.netstatCacheMs) {
      return this.netstatCache.ips;
    }
    const r = await this.execFileFn('netstat.exe', ['-an', '-p', 'TCP']);
    const ips = r.code === 0 ? parseNetstatIncomingRdp(r.stdout) : [];
    this.netstatCache = { at: this.now(), ips };
    return ips;
  }

  private flushWaiters(): void {
    if (this.waiters.length === 0) return;
    const list = this.waiters;
    this.waiters = [];
    for (const fn of list) fn();
  }

  private touchIdle(): void {
    this.lastUsed = this.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.now() - this.lastUsed >= this.idleTimeoutMs) {
        this.killProc();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private killProc(): void {
    const p = this.proc;
    this.proc = null;
    this.lineBuf = '';
    this.latest = null;
    this.flushWaiters();
    if (p) {
      try {
        p.kill();
      } catch {
        /* 进程可能已退出 */
      }
    }
  }

  private ensureProcess(): void {
    if (this.proc) return;
    this.lineBuf = '';
    const child = this.spawnFn(this.powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', SAMPLER_PS_SCRIPT]);
    this.proc = child;

    const onEnd = () => {
      if (this.proc === child) {
        this.proc = null;
        this.lineBuf = '';
      }
      this.flushWaiters();
    };
    child.once('exit', onEnd);
    child.once('error', onEnd);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.proc !== child) return;
      this.lineBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl: number;
      while ((nl = this.lineBuf.indexOf('\n')) !== -1) {
        const line = this.lineBuf.slice(0, nl);
        this.lineBuf = this.lineBuf.slice(nl + 1);
        const parsed = parseCounterLine(line);
        if (parsed) {
          this.latest = { payload: parsed, at: this.now() };
          this.flushWaiters();
        }
      }
    });
  }

  private waitFirstSample(): Promise<void> {
    if (this.latest || !this.proc) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(finish, this.firstSampleWaitMs);
      t.unref?.();
      this.waiters.push(finish);
    });
  }

  async sample(): Promise<RemoteHostSessions> {
    if (this.platform !== 'win32') {
      return { supported: false, sessions: [] };
    }
    const clientIps = await this.incomingClientIps();
    if (clientIps.length === 0) {
      return { supported: true, sessions: [] };
    }
    this.touchIdle();
    this.ensureProcess();
    if (!this.latest) {
      await this.waitFirstSample();
    }
    if (!this.latest) {
      return { supported: true, sessions: [] };
    }
    const sessions = parseCounterSample(this.latest.payload, clientIps, this.latest.at);
    return { supported: true, sessions };
  }

  stop(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.killProc();
  }
}
