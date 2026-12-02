import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as streamPlayer from './streamPlayer';

interface FakeSource {
  buffer: { duration: number; length: number; sampleRate: number; data: Float32Array } | null;
  startedAt: number | null;
  stopped: boolean;
  disconnected: boolean;
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

class FakeAudioContext {
  state: AudioContextState = 'running';
  currentTime = 1.0;
  destination = {};
  readonly sources: FakeSource[] = [];
  closed = false;

  resume = vi.fn(async () => {
    this.state = 'running';
  });
  close = vi.fn(async () => {
    this.state = 'closed';
    this.closed = true;
  });
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return {
      length,
      sampleRate,
      duration: length / sampleRate,
      data,
      getChannelData: () => data,
    };
  }
  createBufferSource(): FakeSource {
    const src: FakeSource = {
      buffer: null,
      startedAt: null,
      stopped: false,
      disconnected: false,
      onended: null,
      connect: vi.fn(),
      disconnect: vi.fn(() => {
        src.disconnected = true;
      }),
      start: vi.fn((when = 0) => {
        src.startedAt = when;
      }),
      stop: vi.fn(() => {
        src.stopped = true;
      }),
    };
    this.sources.push(src);
    return src;
  }
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'blob';
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
  }
  triggerOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  triggerJson(obj: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  triggerBinary(buf: ArrayBuffer): void {
    this.onmessage?.({ data: buf });
  }
  triggerClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

function makePcm(samples: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(samples.length * 2);
  const dv = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    dv.setInt16(i * 2, samples[i]!, true);
  }
  return buf;
}

describe('streamPlayer 流式 PCM 播放与通道控制', () => {
  let fakeCtx: FakeAudioContext;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    fakeCtx = new FakeAudioContext();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('AudioContext', function () {
      return fakeCtx;
    });
  });

  afterEach(() => {
    streamPlayer.dispose();
    vi.unstubAllGlobals();
  });

  it('按块无缝排队播放 24kHz s16le PCM（含奇数字节跨块拼接），播完自动回到 idle', () => {
    const states: streamPlayer.StreamSpeakState[] = [];
    const off = streamPlayer.subscribe(() => states.push(streamPlayer.getState()));

    expect(streamPlayer.startTurn('turn-1', { sectionId: 'sec-1' })).toBe(true);
    expect(streamPlayer.isBusy()).toBe(true);
    expect(streamPlayer.getState()).toEqual({ active: true, playing: false, turnId: 'turn-1' });

    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toMatch(/\/api\/tts\/stream$/);
    // CONNECTING 期间消息排队，open 后一并发出
    streamPlayer.appendText('turn-1', '你好');
    streamPlayer.endTurn('turn-1');
    expect(ws.sent).toHaveLength(0);

    ws.triggerOpen();
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { t: 'start', turnId: 'turn-1', sectionId: 'sec-1' },
      { t: 'append', turnId: 'turn-1', text: '你好' },
      { t: 'end', turnId: 'turn-1' },
    ]);

    ws.triggerJson({ t: 'ready', turnId: 'turn-1', sampleRate: 24000, format: 'pcm_s16le' });

    // 把 4 个采样（8 字节）拆成 5 字节 + 3 字节测试奇数字节拼接
    const full = new Uint8Array(makePcm([16384, -16384, 8192, -8192]));
    ws.triggerBinary(full.slice(0, 5).buffer);
    expect(streamPlayer.getState()).toEqual({ active: true, playing: true, turnId: 'turn-1' });
    expect(fakeCtx.sources).toHaveLength(1);
    expect(fakeCtx.sources[0]!.buffer!.length).toBe(2);
    expect(fakeCtx.sources[0]!.buffer!.data[0]).toBeCloseTo(0.5, 4);
    expect(fakeCtx.sources[0]!.buffer!.data[1]).toBeCloseTo(-0.5, 4);

    ws.triggerBinary(full.slice(5).buffer);
    expect(fakeCtx.sources).toHaveLength(2);
    expect(fakeCtx.sources[1]!.buffer!.length).toBe(2);
    expect(fakeCtx.sources[1]!.buffer!.data[0]).toBeCloseTo(0.25, 4);
    expect(fakeCtx.sources[1]!.buffer!.data[1]).toBeCloseTo(-0.25, 4);
    // 第二块无缝紧接第一块结尾
    expect(fakeCtx.sources[1]!.startedAt).toBeCloseTo(
      fakeCtx.sources[0]!.startedAt! + fakeCtx.sources[0]!.buffer!.duration,
      6,
    );

    // 服务端发 done 时音频还在播，仍保持 busy；等最后一块 onended 才回 idle
    ws.triggerJson({ t: 'done', turnId: 'turn-1' });
    expect(streamPlayer.isBusy()).toBe(true);
    fakeCtx.sources[0]!.onended?.();
    expect(streamPlayer.isBusy()).toBe(true);
    fakeCtx.sources[1]!.onended?.();
    expect(streamPlayer.isBusy()).toBe(false);
    expect(streamPlayer.getState()).toEqual({ active: false, playing: false, turnId: null });
    expect(states.length).toBeGreaterThanOrEqual(3);

    off();
  });

  it('cancel 立刻停播所有已调度节点并通知服务端取消', () => {
    streamPlayer.startTurn('turn-2');
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerBinary(makePcm([1000, 2000, 3000, 4000]));
    expect(fakeCtx.sources).toHaveLength(1);

    streamPlayer.cancel();
    expect(fakeCtx.sources[0]!.stopped).toBe(true);
    expect(fakeCtx.sources[0]!.disconnected).toBe(true);
    expect(streamPlayer.isBusy()).toBe(false);
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ t: 'cancel', turnId: 'turn-2' });
  });

  it('服务端返回 fallback 或首包前断连时触发 onFallback', () => {
    const onFallback = vi.fn();
    streamPlayer.startTurn('turn-3', { onFallback });
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerJson({ t: 'fallback', turnId: 'turn-3', reason: 'no-key', message: '未配置豆包 API Key' });
    expect(onFallback).toHaveBeenCalledWith('no-key', '未配置豆包 API Key');
    expect(streamPlayer.isBusy()).toBe(false);

    // 首包前断连同样触发 onFallback
    const onFallback2 = vi.fn();
    streamPlayer.startTurn('turn-4', { onFallback: onFallback2 });
    ws.triggerClose();
    expect(onFallback2).toHaveBeenCalledWith('ws-closed', expect.any(String));
    expect(streamPlayer.isBusy()).toBe(false);
  });
});
