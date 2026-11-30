import { describe, expect, it, vi } from 'vitest';
import { Speech, SpeechNotReady } from './index.js';

describe('Speech.transcribeSamples & ensureStt', () => {
  it('模型未就绪时 transcribeSamples 抛 SpeechNotReady', async () => {
    const speech = new Speech();
    vi.spyOn(speech as unknown as { ready(k: string): boolean }, 'ready').mockReturnValue(false);
    await expect(speech.transcribeSamples(new Float32Array(16000), 16000)).rejects.toBeInstanceOf(
      SpeechNotReady,
    );
  });

  it('按低能量切块记录起止秒并丢弃空文本块', async () => {
    const speech = new Speech();
    // 构造 42 秒音频（16kHz），触发切块（每块 ≤ 25s）
    const sampleRate = 16000;
    const samples = new Float32Array(sampleRate * 42);
    samples.fill(0.1);
    // 在 18 秒处放一段静音，作为低能量切点
    samples.fill(0, sampleRate * 18, sampleRate * 18.2);

    const responses = ['第一段', '   ', '第三段'];
    let callIdx = 0;
    const fakeRec = {
      createStream: () => ({ acceptWaveform: vi.fn() }),
      decodeAsync: vi.fn(async () => ({ text: responses[callIdx++] ?? '' })),
    };
    vi.spyOn(speech as unknown as { loadStt(): Promise<unknown> }, 'loadStt').mockResolvedValue(
      fakeRec,
    );

    const pcts: number[] = [];
    const segs = await speech.transcribeSamples(samples, 16000, (p) => pcts.push(p));

    expect(callIdx).toBeGreaterThanOrEqual(2);
    // 空文本块被丢弃，保留的段落起止时间单调且块长 ≤ 25s
    expect(segs.length).toBeGreaterThanOrEqual(1);
    expect(segs[0]!.text).toBe('第一段');
    expect(segs[0]!.start).toBe(0);
    expect(segs[0]!.end).toBeLessThanOrEqual(25);
    for (const seg of segs) {
      expect(seg.text.trim().length).toBeGreaterThan(0);
      expect(seg.end).toBeGreaterThan(seg.start);
      expect(seg.end - seg.start).toBeLessThanOrEqual(25.1);
    }
    expect(pcts[pcts.length - 1]).toBe(100);
  });

  it('ensureStt 已就绪时直接返回', async () => {
    const speech = new Speech();
    vi.spyOn(speech as unknown as { ready(k: string): boolean }, 'ready').mockReturnValue(true);
    const prepSpy = vi.spyOn(speech, 'prepare');
    await speech.ensureStt();
    expect(prepSpy).not.toHaveBeenCalled();
  });

  it('ensureStt 下载失败时抛出错误', async () => {
    const speech = new Speech();
    vi.spyOn(speech as unknown as { ready(k: string): boolean }, 'ready').mockReturnValue(false);
    vi.spyOn(speech, 'prepare').mockReturnValue({
      tts: { phase: 'missing' },
      stt: { phase: 'error', error: '网络异常' },
    });
    vi.spyOn(speech, 'status').mockReturnValue({
      tts: { phase: 'missing' },
      stt: { phase: 'error', error: '网络异常' },
    });
    await expect(speech.ensureStt()).rejects.toThrow('网络异常');
  });
});
