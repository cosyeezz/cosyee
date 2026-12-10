// 混合逻辑时钟（HLC）：格式 `<13 位毫秒>-<4 位十六进制计数>-<设备 id>`，可直接按字典序比较

export interface ParsedHlc {
  ms: number;
  count: number;
  deviceId: string;
}

const HLC_RE = /^(\d{13})-([0-9a-f]{4})-(.+)$/;
const MAX_COUNT = 0xffff;

/** 格式化 HLC 字符串 */
export function formatHlc(ms: number, count: number, deviceId: string): string {
  const m = Math.max(0, Math.floor(ms));
  const c = Math.max(0, Math.min(MAX_COUNT, Math.floor(count)));
  return `${String(m).padStart(13, '0')}-${c.toString(16).padStart(4, '0')}-${deviceId}`;
}

/** 解析 HLC 字符串；非法返回 null */
export function parseHlc(hlc: string | null | undefined): ParsedHlc | null {
  if (typeof hlc !== 'string') return null;
  const m = HLC_RE.exec(hlc);
  if (!m) return null;
  return {
    ms: Number(m[1]),
    count: parseInt(m[2]!, 16),
    deviceId: m[3]!,
  };
}

/** 提取 HLC 中的毫秒时间戳；解析失败返回 0 */
export function hlcMs(hlc: string | null | undefined): number {
  return parseHlc(hlc)?.ms ?? 0;
}

/** 字典序比较两个 HLC（null / undefined / 空串视为最小） */
export function compareHlc(a: string | null | undefined, b: string | null | undefined): number {
  const sa = a ?? '';
  const sb = b ?? '';
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

/** 返回两个 HLC 中较大者；都为空返回 null */
export function maxHlc(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

/** 混合逻辑时钟：本地写入单调递增，收到远端 HLC 时推进高水位 */
export class HlcClock {
  private lastMs = 0;
  private lastCount = 0;
  private readonly nowFn: () => number;

  constructor(
    public readonly deviceId: string,
    opts: { initial?: string | null; now?: () => number } = {},
  ) {
    if (!deviceId || /[\s-]/.test(deviceId)) {
      throw new Error(`非法 deviceId：${deviceId}`);
    }
    this.nowFn = opts.now ?? Date.now;
    if (opts.initial) {
      const parsed = parseHlc(opts.initial);
      if (parsed) {
        this.lastMs = parsed.ms;
        this.lastCount = parsed.count;
      }
    }
  }

  /** 当前高水位 HLC 字符串 */
  current(): string {
    return formatHlc(this.lastMs, this.lastCount, this.deviceId);
  }

  /** 本地事件生成新 HLC：保证严格大于之前所有本地生成或观测到的 HLC */
  tick(): string {
    const phys = Math.max(0, Math.floor(this.nowFn()));
    if (phys > this.lastMs) {
      this.lastMs = phys;
      this.lastCount = 0;
    } else if (this.lastCount < MAX_COUNT) {
      this.lastCount += 1;
    } else {
      this.lastMs += 1;
      this.lastCount = 0;
    }
    return formatHlc(this.lastMs, this.lastCount, this.deviceId);
  }

  /** 收到远端 HLC 时推进本地高水位（下次 tick 保证严格大于该 HLC） */
  observe(remoteHlc: string | null | undefined): void {
    const parsed = parseHlc(remoteHlc);
    if (!parsed) return;
    const phys = Math.max(0, Math.floor(this.nowFn()));
    const nextMs = Math.max(phys, this.lastMs, parsed.ms);
    if (nextMs === this.lastMs && nextMs === parsed.ms) {
      this.lastCount = Math.max(this.lastCount, parsed.count);
    } else if (nextMs === this.lastMs) {
      // 保持 lastCount
    } else if (nextMs === parsed.ms) {
      this.lastCount = parsed.count;
    } else {
      this.lastCount = 0;
    }
    this.lastMs = nextMs;
  }
}
