import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SPEECH_EDGE_VOICE } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeSpeechSettings } from '../workspaces.js';
import { writeDoubaoApiKey } from './config.js';
import {
  EDGE_CIRCUIT_FAILURES,
  EDGE_CIRCUIT_MS,
  EdgeError,
  EdgeSpeech,
  Speech,
  SpeechNotReady,
  SpeechUsageStore,
} from './index.js';
import { encodeWav } from './wav.js';

describe('Speech.transcribeSamples & ensureStt', () => {
  it('模型未就绪时 transcribeSamples 抛 SpeechNotReady', async () => {
    const speech = new Speech();
    vi.spyOn(speech.local, 'ready').mockReturnValue(false);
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
    vi.spyOn(speech.local, 'loadStt').mockResolvedValue(fakeRec);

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
    vi.spyOn(speech.local, 'ready').mockReturnValue(true);
    const prepSpy = vi.spyOn(speech.local, 'prepare');
    await speech.ensureStt();
    expect(prepSpy).not.toHaveBeenCalled();
  });

  it('ensureStt 下载失败时抛出错误', async () => {
    const speech = new Speech();
    vi.spyOn(speech.local, 'ready').mockReturnValue(false);
    vi.spyOn(speech.local, 'prepare').mockReturnValue({
      tts: { phase: 'missing' },
      stt: { phase: 'error', error: '网络异常' },
    });
    vi.spyOn(speech.local, 'status').mockReturnValue({
      tts: { phase: 'missing' },
      stt: { phase: 'error', error: '网络异常' },
    });
    await expect(speech.ensureStt()).rejects.toThrow('网络异常');
  });
});

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-speech-edge-idx-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Edge 朗读引擎链、熔断、状态与设置迁移', () => {
  it('sanitizeSpeechSettings 兼容缺字段旧设置并清洗非法值', () => {
    const legacy = sanitizeSpeechSettings({ provider: 'doubao' }, {} as never);
    expect(legacy.edgeEnabled).toBe(true);
    expect(legacy.edgeVoice).toBe(DEFAULT_SPEECH_EDGE_VOICE);

    const bad = sanitizeSpeechSettings({ edgeEnabled: 'yes', edgeVoice: 'bad voice!' }, legacy);
    expect(bad.edgeEnabled).toBe(true);
    expect(bad.edgeVoice).toBe(DEFAULT_SPEECH_EDGE_VOICE);

    const updated = sanitizeSpeechSettings({ edgeEnabled: false, edgeVoice: 'zh-CN-YunxiNeural' }, legacy);
    expect(updated.edgeEnabled).toBe(false);
    expect(updated.edgeVoice).toBe('zh-CN-YunxiNeural');
  });

  it('无豆包 Key 时 Edge 仍首选成功，不计豆包额度，status() 不显示 quotaNotice', async () => {
    const dir = makeTempDir();
    const edge = new EdgeSpeech();
    const mp3 = Buffer.from([0xff, 0xf3, 0x44, 0xc4, 0x01, 0x02]);
    const synthSpy = vi.spyOn(edge, 'synthesizeMp3').mockResolvedValue(mp3);
    const usage = new SpeechUsageStore({ file: path.join(dir, 'usage.json') });
    usage.calibrate('tts3', 0);
    usage.calibrate('tts2', 0);

    const speech = new Speech({
      edge,
      usage,
      keyFile: path.join(dir, 'missing-key.json'),
    });
    vi.spyOn(speech.local, 'status').mockReturnValue({
      tts: { phase: 'missing' },
      stt: { phase: 'missing' },
    });

    const st = speech.status();
    expect(st.engine).toBe('edge');
    expect(st.tts.phase).toBe('ready');
    expect(st.cloud).toBe('no-key');
    expect(st.quotaNotice).toBeUndefined();

    const prep1 = speech.ttsPrepare('你好世界。');
    expect(prep1.count).toBe(1);
    const out = await speech.ttsAudio(prep1.id, 0);
    expect(out?.equals(mp3)).toBe(true);
    expect(synthSpy).toHaveBeenCalledTimes(1);
    expect(speech.getUsage().items.tts3.today).toBe(0);
    expect(speech.getUsage().items.tts2.today).toBe(0);

    // 发音词典纳入 Edge 缓存 id
    speech.updateSettings({ pronunciation: [{ word: '你好', say: '您好' }] });
    const prep2 = speech.ttsPrepare('你好世界。');
    expect(prep2.id).not.toBe(prep1.id);

    // test() 默认先试 Edge，试听 engine='edge' 返回 data:audio/mpeg;base64,...
    const testRes = await speech.test();
    expect(testRes).toEqual({ ok: true, provider: 'doubao', engine: 'edge' });
    const previewRes = await speech.test({ engine: 'edge', voice: 'zh-CN-YunxiNeural', text: '测试' });
    expect(previewRes.ok).toBe(true);
    expect(previewRes.engine).toBe('edge');
    expect(previewRes.audio).toMatch(/^data:audio\/mpeg;base64,/);
  });

  it('Edge 连续 2 段失败才停用 2 分钟且只告警一次，期满恢复', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('test-key-1234', keyFile);

    let now = 1_000_000;
    const warns: string[] = [];
    const edge = new EdgeSpeech();
    const edgeSpy = vi.spyOn(edge, 'synthesizeMp3').mockRejectedValue(
      new EdgeError('Edge 朗读连接异常：ECONNRESET', { reasonKey: 'edge-ws-error' }),
    );
    const wavBuf = encodeWav(new Float32Array(160), 24000);
    const speech = new Speech({
      edge,
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
      warn: (m) => warns.push(m),
      now: () => now,
    });
    const tts3Spy = vi.spyOn(speech.doubao3, 'synthesizeWav').mockResolvedValue({
      wav: wavBuf,
      requestId: 'req-1',
    });

    expect(EDGE_CIRCUIT_FAILURES).toBe(2);
    expect(EDGE_CIRCUIT_MS).toBe(2 * 60 * 1000);

    // 1. 第 1 段失败：只回退该段，不触发熔断，status().engine 仍为 edge
    const p1 = speech.ttsPrepare('第一句。');
    const audio1 = await speech.ttsAudio(p1.id, 0);
    expect(audio1?.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(edgeSpy).toHaveBeenCalledTimes(1);
    expect(tts3Spy).toHaveBeenCalledTimes(1);
    expect(speech.status().engine).toBe('edge');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('Edge 朗读暂不可用');

    // 2. 第 2 段连续失败：触发 2 分钟停用，告警仍只有一次
    const p2 = speech.ttsPrepare('第二句。');
    const audio2 = await speech.ttsAudio(p2.id, 0);
    expect(audio2?.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(edgeSpy).toHaveBeenCalledTimes(2);
    expect(tts3Spy).toHaveBeenCalledTimes(2);
    expect(speech.status().engine).toBe('tts3');
    expect(warns).toHaveLength(1);

    // 3. 停用期内 status() 和 ttsPrepare 直接跳过 edge，走 tts3
    const p3 = speech.ttsPrepare('第三句。');
    await speech.ttsAudio(p3.id, 0);
    expect(edgeSpy).toHaveBeenCalledTimes(2);
    expect(tts3Spy).toHaveBeenCalledTimes(3);

    // 4. 2 分钟熔断期满后恢复首选 edge
    now += EDGE_CIRCUIT_MS;
    expect(speech.status().engine).toBe('edge');
    edgeSpy.mockResolvedValueOnce(Buffer.from([0xff, 0xf3, 0x11]));
    const p4 = speech.ttsPrepare('第四句。');
    const audio4 = await speech.ttsAudio(p4.id, 0);
    expect(audio4?.equals(Buffer.from([0xff, 0xf3, 0x11]))).toBe(true);
    expect(edgeSpy).toHaveBeenCalledTimes(3);
  });

  it('Edge 失败、成功、失败不触发停用', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('test-key-1234', keyFile);

    const edge = new EdgeSpeech();
    const mp3 = Buffer.from([0xff, 0xf3, 0x33]);
    const wavBuf = encodeWav(new Float32Array(160), 24000);
    const edgeSpy = vi
      .spyOn(edge, 'synthesizeMp3')
      .mockRejectedValueOnce(new EdgeError('超时', { reasonKey: 'edge-timeout' }))
      .mockResolvedValueOnce(mp3)
      .mockRejectedValueOnce(new EdgeError('超时', { reasonKey: 'edge-timeout' }));

    const speech = new Speech({
      edge,
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
      warn: () => {},
    });
    vi.spyOn(speech.doubao3, 'synthesizeWav').mockResolvedValue({ wav: wavBuf, requestId: 'req-1' });

    const p1 = speech.ttsPrepare('第一句。');
    await speech.ttsAudio(p1.id, 0);
    expect(speech.status().engine).toBe('edge');

    const p2 = speech.ttsPrepare('第二句。');
    const a2 = await speech.ttsAudio(p2.id, 0);
    expect(a2?.equals(mp3)).toBe(true);
    expect(speech.status().engine).toBe('edge');

    const p3 = speech.ttsPrepare('第三句。');
    await speech.ttsAudio(p3.id, 0);
    expect(speech.status().engine).toBe('edge');
    expect(edgeSpy).toHaveBeenCalledTimes(3);
  });

  it('预取失败不调用豆包和本机、不计失败次数；正式请求该段时重新走 Edge 返回 MP3', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('test-key-1234', keyFile);

    const mp3_0 = Buffer.from([0xff, 0xf3, 0x01]);
    const mp3_1 = Buffer.from([0xff, 0xf3, 0x02]);
    const edge = new EdgeSpeech();
    const edgeSpy = vi
      .spyOn(edge, 'synthesizeMp3')
      .mockResolvedValueOnce(mp3_0) // 段 0 正式请求
      .mockRejectedValueOnce(new EdgeError('超时', { reasonKey: 'edge-timeout' })) // 段 1 预取失败
      .mockResolvedValueOnce(mp3_1); // 段 1 正式请求重试成功

    const speech = new Speech({
      edge,
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
      warn: () => {},
    });
    const tts3Spy = vi.spyOn(speech.doubao3, 'synthesizeWav');
    const tts2Spy = vi.spyOn(speech.doubao, 'synthesizeWav');
    const localSpy = vi.spyOn(speech.local, 'synthesizeSegment');

    const prep = speech.ttsPrepare('第一段足够长的内容用于验证分段。\n\n第二段足够长的内容用于验证分段。');
    expect(prep.count).toBe(2);

    const a0 = await speech.ttsAudio(prep.id, 0);
    expect(a0?.equals(mp3_0)).toBe(true);
    // 等待微任务让预取的 catch/finally 完成
    await Promise.resolve();
    await Promise.resolve();

    expect(edgeSpy).toHaveBeenCalledTimes(2);
    expect(tts3Spy).not.toHaveBeenCalled();
    expect(tts2Spy).not.toHaveBeenCalled();
    expect(localSpy).not.toHaveBeenCalled();
    expect(speech.status().engine).toBe('edge');

    // 正式请求段 1，应重新走 Edge 并拿到 MP3
    const a1 = await speech.ttsAudio(prep.id, 1);
    expect(a1?.equals(mp3_1)).toBe(true);
    expect(edgeSpy).toHaveBeenCalledTimes(3);
    expect(tts3Spy).not.toHaveBeenCalled();
    expect(localSpy).not.toHaveBeenCalled();
    expect(speech.ttsCacheable(prep.id, 1)).toBe(true);
  });

  it('正式请求撞上进行中的预取：预取成功只合成一次，预取失败则正式再试', async () => {
    const dir = makeTempDir();
    const mp3_0 = Buffer.from([0xff, 0xf3, 0x10]);
    const mp3_1 = Buffer.from([0xff, 0xf3, 0x11]);
    const mp3_2 = Buffer.from([0xff, 0xf3, 0x12]);

    // 场景 A：预取进行中时正式请求到来，预取成功 → 只合成一次
    {
      let resolveAhead!: (buf: Buffer) => void;
      const aheadPromise = new Promise<Buffer>((r) => {
        resolveAhead = r;
      });
      const edge = new EdgeSpeech();
      const edgeSpy = vi
        .spyOn(edge, 'synthesizeMp3')
        .mockResolvedValueOnce(mp3_0)
        .mockReturnValueOnce(aheadPromise);

      const speech = new Speech({
        edge,
        keyFile: path.join(dir, 'no-key.json'),
        usageFile: path.join(dir, 'usage-a.json'),
        warn: () => {},
      });
      const prep = speech.ttsPrepare('第一段足够长的内容用于测试。\n\n第二段足够长的内容用于测试。');
      expect(prep.count).toBe(2);

      await speech.ttsAudio(prep.id, 0);
      expect(edgeSpy).toHaveBeenCalledTimes(2);

      // 预取尚未完成时正式请求段 1
      const p1 = speech.ttsAudio(prep.id, 1)!;
      expect(edgeSpy).toHaveBeenCalledTimes(2);
      // 验证 background 回调已变为 false
      const bgFn = edgeSpy.mock.calls[1]![1].background;
      expect(bgFn?.()).toBe(false);

      resolveAhead(mp3_1);
      const a1 = await p1;
      expect(a1.equals(mp3_1)).toBe(true);
      expect(edgeSpy).toHaveBeenCalledTimes(2);
    }

    // 场景 B：预取进行中时正式请求到来，预取失败 → 正式再试一次 Edge 成功
    {
      let rejectAhead!: (err: Error) => void;
      const aheadPromise = new Promise<Buffer>((_r, rej) => {
        rejectAhead = rej;
      });
      const edge = new EdgeSpeech();
      const edgeSpy = vi
        .spyOn(edge, 'synthesizeMp3')
        .mockResolvedValueOnce(mp3_0)
        .mockReturnValueOnce(aheadPromise)
        .mockResolvedValueOnce(mp3_2);

      const speech = new Speech({
        edge,
        keyFile: path.join(dir, 'no-key.json'),
        usageFile: path.join(dir, 'usage-b.json'),
        warn: () => {},
      });
      const prep = speech.ttsPrepare('第一段足够长的内容用于测试。\n\n第二段足够长的内容用于测试。');
      expect(prep.count).toBe(2);

      await speech.ttsAudio(prep.id, 0);
      const p1 = speech.ttsAudio(prep.id, 1)!;
      rejectAhead(new EdgeError('超时', { reasonKey: 'edge-timeout' }));

      const a1 = await p1;
      expect(a1.equals(mp3_2)).toBe(true);
      expect(edgeSpy).toHaveBeenCalledTimes(3);
    }
  });

  it('回退音频 ttsCacheable 为 false，同文重新 ttsPrepare 后该段重新走 Edge', async () => {
    const dir = makeTempDir();
    const mp3 = Buffer.from([0xff, 0xf3, 0x55]);
    const localWav = encodeWav(new Float32Array(160), 22050);

    const edge = new EdgeSpeech();
    const edgeSpy = vi
      .spyOn(edge, 'synthesizeMp3')
      .mockRejectedValueOnce(new EdgeError('超时', { reasonKey: 'edge-timeout' }))
      .mockResolvedValueOnce(mp3);

    const speech = new Speech({
      edge,
      keyFile: path.join(dir, 'no-key.json'),
      usageFile: path.join(dir, 'usage.json'),
      warn: () => {},
    });
    const localSpy = vi.spyOn(speech.local, 'synthesizeSegment').mockResolvedValue(localWav);

    const text = '这是一段用于测试回退不缓存的中文文本。';
    const prep1 = speech.ttsPrepare(text);
    const a1 = await speech.ttsAudio(prep1.id, 0);
    expect(a1?.equals(localWav)).toBe(true);
    expect(localSpy).toHaveBeenCalledTimes(1);
    expect(speech.ttsCacheable(prep1.id, 0)).toBe(false);

    // 同文重新 ttsPrepare，应清掉旧的回退缓存与标记，再次请求重新走 Edge
    const prep2 = speech.ttsPrepare(text);
    expect(prep2.id).toBe(prep1.id);
    expect(speech.ttsCacheable(prep2.id, 0)).toBe(true);

    const a2 = await speech.ttsAudio(prep2.id, 0);
    expect(a2?.equals(mp3)).toBe(true);
    expect(edgeSpy).toHaveBeenCalledTimes(2);
    expect(localSpy).toHaveBeenCalledTimes(1);
    expect(speech.ttsCacheable(prep2.id, 0)).toBe(true);
  });
});
