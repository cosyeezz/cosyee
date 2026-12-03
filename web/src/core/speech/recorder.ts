// 麦克风录音：ScriptProcessorNode 虽已弃用，但所有 WebView 都支持（AudioWorklet 在部分 WebView 不可用）。

export const TARGET_RATE = 16000;
/** 流式识别每包 200ms @ 16kHz = 3200 样本（6400 字节） */
export const STREAM_CHUNK_SAMPLES = 3200;

export function frameRms(f: Float32Array): number {
  let s = 0;
  for (let i = 0; i < f.length; i++) s += f[i]! * f[i]!;
  return Math.sqrt(s / Math.max(1, f.length));
}

function floatToInt16(v: number): number {
  return v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32768);
}

/**
 * 有状态流式重采样与分包器：
 * - 跨 Float32Array 块保持分数采样游标与尾样本，避免块边界相位漂移；
 * - 下采样（fromRate > targetRate）用区间平均抗混叠，上采样用线性插值，16k 直通；
 * - 攒满 chunkSamples（默认 3200 = 200ms @ 16kHz）再吐出一个 Int16Array 块。
 */
export class Pcm16kChunker {
  readonly fromRate: number;
  readonly targetRate: number;
  readonly chunkSamples: number;
  private readonly ratio: number;
  private carry: Float32Array = new Float32Array(0);
  private srcPos = 0;
  private pending: number[] = [];

  constructor(fromRate: number, chunkSamples = STREAM_CHUNK_SAMPLES, targetRate = TARGET_RATE) {
    this.fromRate = fromRate;
    this.targetRate = targetRate;
    this.chunkSamples = chunkSamples;
    this.ratio = fromRate / targetRate;
  }

  /** 喂入一帧原始 Float32 样本，返回 0 个或多个满 chunkSamples 的 16k Int16 块 */
  push(frame: Float32Array): Int16Array[] {
    if (frame.length === 0) return [];

    if (this.fromRate === this.targetRate) {
      for (let i = 0; i < frame.length; i++) {
        this.pending.push(floatToInt16(frame[i]!));
      }
    } else {
      const carryLen = this.carry.length;
      const total = carryLen + frame.length;
      const sampleAt = (idx: number): number => (idx < carryLen ? this.carry[idx]! : frame[idx - carryLen]!);

      if (this.ratio > 1) {
        let pos = this.srcPos;
        while (pos + this.ratio <= total) {
          const start = Math.floor(pos);
          const end = Math.min(total, Math.max(start + 1, Math.floor(pos + this.ratio)));
          let sum = 0;
          for (let j = start; j < end; j++) sum += sampleAt(j);
          this.pending.push(floatToInt16(sum / (end - start)));
          pos += this.ratio;
        }
        const drop = Math.floor(pos);
        const rem = total - drop;
        const nextCarry = new Float32Array(rem);
        for (let i = 0; i < rem; i++) nextCarry[i] = sampleAt(drop + i);
        this.carry = nextCarry;
        this.srcPos = pos - drop;
      } else {
        // 上采样（fromRate < targetRate）：线性插值
        let pos = this.srcPos;
        while (pos + 1 < total) {
          const i0 = Math.floor(pos);
          const frac = pos - i0;
          const v = sampleAt(i0) * (1 - frac) + sampleAt(i0 + 1) * frac;
          this.pending.push(floatToInt16(v));
          pos += this.ratio;
        }
        const drop = Math.floor(pos);
        const rem = total - drop;
        const nextCarry = new Float32Array(rem);
        for (let i = 0; i < rem; i++) nextCarry[i] = sampleAt(drop + i);
        this.carry = nextCarry;
        this.srcPos = pos - drop;
      }
    }

    const out: Int16Array[] = [];
    while (this.pending.length >= this.chunkSamples) {
      out.push(Int16Array.from(this.pending.splice(0, this.chunkSamples)));
    }
    return out;
  }

  /** 吐出尾部不足一整包的剩余样本（无剩余返回 null），并清空状态 */
  flush(): Int16Array | null {
    // 若 carry 中有残留且 ratio > 1，补算最后一小段（至少有半个输出样本时）
    if (this.carry.length > 0 && this.ratio > 1) {
      const start = Math.floor(this.srcPos);
      if (start < this.carry.length && this.carry.length - start >= Math.max(1, Math.floor(this.ratio / 2))) {
        let sum = 0;
        for (let j = start; j < this.carry.length; j++) sum += this.carry[j]!;
        this.pending.push(floatToInt16(sum / (this.carry.length - start)));
      }
    }
    const rest = this.pending.length > 0 ? Int16Array.from(this.pending) : null;
    this.reset();
    return rest;
  }

  reset(): void {
    this.carry = new Float32Array(0);
    this.srcPos = 0;
    this.pending = [];
  }
}

export type MicSupport = { ok: true } | { ok: false; reason: string };

export function micSupport(): MicSupport {
  if (!window.isSecureContext) {
    return { ok: false, reason: '远程语音输入需要 HTTPS 地址（如 https://机器名.xxx.ts.net，用 tailscale serve 反代）' };
  }
  if (!navigator.mediaDevices?.getUserMedia) return { ok: false, reason: '当前环境不支持录音' };
  return { ok: true };
}

/** downsampleToInt16 实际输出采样率：输入 ≤ toRate 时原样输出，保留原采样率 */
export function effectiveRate(fromRate: number, toRate = TARGET_RATE): number {
  return fromRate <= toRate ? fromRate : toRate;
}

/** 把若干 Float32 块重采样（区间平均）到 toRate 并转 16 位整数；超出 [-1,1] 的样本截断 */
export function downsampleToInt16(chunks: Float32Array[], fromRate: number, toRate: number): Int16Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (total === 0) return new Int16Array(0);
  const all = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }

  const ratio = fromRate / toRate;
  const n = ratio <= 1 ? total : Math.floor(total / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let v: number;
    if (ratio <= 1) {
      v = all[i]!;
    } else {
      const start = Math.floor(i * ratio);
      const end = Math.min(total, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += all[j]!;
      v = sum / (end - start);
    }
    out[i] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32768);
  }
  return out;
}

export interface Recorder {
  stop(): Promise<{ pcm: Int16Array; rate: number }>;
  cancel(): void;
}

/** 打开麦克风，每块原始采样（AudioContext 的采样率）交给 onFrame，直到 close() */
export interface Mic {
  rate: number;
  /** 麦克风音频轨道是否仍处于 live 状态 */
  alive(): boolean;
  /** AudioContext 若为 suspended，尝试恢复 */
  resume(): void;
  close(): void;
}

export interface OpenMicOptions {
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

export async function openMic(
  onFrame: (f: Float32Array) => void,
  onEnded?: () => void,
  opts?: OpenMicOptions,
): Promise<Mic> {
  // 必须在用户点击的同步调用栈里先创建并 resume AudioContext，再 await getUserMedia（iOS Safari / WebView 手势要求）
  const Ctx: typeof AudioContext =
    window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {});

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: opts?.echoCancellation ?? true,
        noiseSuppression: opts?.noiseSuppression ?? true,
        autoGainControl: opts?.autoGainControl ?? true,
      },
    });
  } catch (e) {
    void ctx.close().catch(() => {});
    throw e;
  }

  if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  const source = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  proc.onaudioprocess = (e) => onFrame(new Float32Array(e.inputBuffer.getChannelData(0)));
  source.connect(proc);
  proc.connect(ctx.destination); // 部分浏览器不接到输出就不触发回调（输出缓冲是静音的）

  let done = false;
  const tracks = stream.getAudioTracks();
  const handleEnded = () => {
    if (!done) onEnded?.();
  };
  tracks.forEach((t) => t.addEventListener('ended', handleEnded));

  return {
    rate: ctx.sampleRate,
    alive() {
      return !done && tracks.length > 0 && tracks.every((t) => t.readyState === 'live');
    },
    resume() {
      if (!done && ctx.state === 'suspended') void ctx.resume().catch(() => {});
    },
    close() {
      if (done) return;
      done = true;
      proc.onaudioprocess = null;
      tracks.forEach((t) => t.removeEventListener('ended', handleEnded));
      try { source.disconnect(); proc.disconnect(); } catch { /* 已断开 */ }
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => {});
    },
  };
}

export async function startRecording(): Promise<Recorder> {
  const chunks: Float32Array[] = [];
  const mic = await openMic((f) => chunks.push(f));
  return {
    async stop() {
      mic.close();
      return {
        pcm: downsampleToInt16(chunks, mic.rate, TARGET_RATE),
        rate: effectiveRate(mic.rate, TARGET_RATE),
      };
    },
    cancel: () => mic.close(),
  };
}
