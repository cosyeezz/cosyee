import { afterEach, describe, expect, it, vi } from 'vitest';
import { downsampleToInt16, effectiveRate, frameRms, openMic, Pcm16kChunker, STREAM_CHUNK_SAMPLES } from './recorder';

describe('downsampleToInt16', () => {
  it('48k → 16k 长度约为 1/3，并且是区间平均', () => {
    const out = downsampleToInt16([new Float32Array(480).fill(0.5), new Float32Array(480).fill(0.5)], 48000, 16000);
    expect(out.length).toBe(320);
    expect(out[0]).toBe(16384);
  });

  it('超出 [-1, 1] 的样本截断到 Int16 边界', () => {
    const out = downsampleToInt16([Float32Array.from([2, -2, 1, -1])], 16000, 16000);
    expect([...out]).toEqual([32767, -32768, 32767, -32768]);
  });

  it('空输入得到空结果', () => {
    expect(downsampleToInt16([], 48000, 16000).length).toBe(0);
    expect(downsampleToInt16([new Float32Array(0)], 48000, 16000).length).toBe(0);
  });

  it('effectiveRate 在输入 ≤16k 时保留原采样率，高于 16k 时返回 16000', () => {
    expect(effectiveRate(8000)).toBe(8000);
    expect(effectiveRate(12000)).toBe(12000);
    expect(effectiveRate(16000)).toBe(16000);
    expect(effectiveRate(44100)).toBe(16000);
    expect(effectiveRate(48000)).toBe(16000);
  });
});

describe('Pcm16kChunker', () => {
  it('48k → 16k 跨块有状态重采样按 3200 样本（200ms）分包，无块边界漂移', () => {
    const chunker = new Pcm16kChunker(48000, STREAM_CHUNK_SAMPLES);
    // 送入 1 秒（48000 样本）的斜坡，切成非整除的 4096 块（模拟 ScriptProcessorNode）
    const totalIn = 48000;
    const allChunks: Int16Array[] = [];
    for (let off = 0; off < totalIn; off += 4096) {
      const len = Math.min(4096, totalIn - off);
      const buf = new Float32Array(len).fill(0.5);
      allChunks.push(...chunker.push(buf));
    }
    const tail = chunker.flush();
    // 1 秒 @ 16kHz = 16000 样本 = 5 个完整 3200 包，无多余漂移
    expect(allChunks.length).toBe(5);
    for (const c of allChunks) {
      expect(c.length).toBe(STREAM_CHUNK_SAMPLES);
      expect(c[0]).toBe(16384);
      expect(c[c.length - 1]).toBe(16384);
    }
    expect(tail).toBeNull();
  });

  it('44.1k → 16k 非整数倍采样率跨块累计不漂移，flush 吐出尾部余量', () => {
    const chunker = new Pcm16kChunker(44100, STREAM_CHUNK_SAMPLES);
    // 0.5 秒 = 22050 样本 → 约 8000 样本 = 2 满包（6400）+ 约 1600 余量
    const emitted: Int16Array[] = [];
    for (let off = 0; off < 22050; off += 4096) {
      const len = Math.min(4096, 22050 - off);
      emitted.push(...chunker.push(new Float32Array(len).fill(0.25)));
    }
    const tail = chunker.flush();
    const totalOut = emitted.reduce((s, c) => s + c.length, 0) + (tail?.length ?? 0);
    expect(emitted.length).toBe(2);
    expect(totalOut).toBeGreaterThanOrEqual(7999);
    expect(totalOut).toBeLessThanOrEqual(8001);
  });

  it('frameRms 计算静音与有声帧能量', () => {
    expect(frameRms(new Float32Array(100))).toBe(0);
    expect(frameRms(new Float32Array(100).fill(0.5))).toBeCloseTo(0.5, 5);
  });
});

describe('openMic', () => {
  const origAudioContext = globalThis.window?.AudioContext;
  const origMediaDevices = navigator.mediaDevices;

  afterEach(() => {
    if (origAudioContext !== undefined) {
      (window as unknown as { AudioContext: typeof AudioContext }).AudioContext = origAudioContext;
    }
    Object.defineProperty(navigator, 'mediaDevices', { value: origMediaDevices, configurable: true });
  });

  function stubAudioEnv() {
    const getUserMedia = vi.fn(async () => ({
      getAudioTracks: () => [{ readyState: 'live', addEventListener: vi.fn(), removeEventListener: vi.fn(), stop: vi.fn() }],
      getTracks: () => [{ stop: vi.fn() }],
    }));
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    });
    class FakeAudioContext {
      sampleRate = 48000;
      state = 'running';
      destination = {};
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
    return { getUserMedia };
  }

  it('默认保持 echoCancellation / noiseSuppression / autoGainControl 三项全开（通话模式）', async () => {
    const { getUserMedia } = stubAudioEnv();
    const mic = await openMic(() => {});
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    mic.close();
  });

  it('支持按参数关闭 noiseSuppression 与 autoGainControl（输入框听写模式）', async () => {
    const { getUserMedia } = stubAudioEnv();
    const mic = await openMic(() => {}, undefined, {
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
    });
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: false },
    });
    mic.close();
  });
});
