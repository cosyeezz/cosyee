import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { buildHotwords, doubaoKeyHint, readDoubaoConfig, writeDoubaoApiKey } from './config.js';
import {
  COMP_GZIP,
  COMP_NONE,
  DOUBAO_TTS_CODE_OK,
  DOUBAO_TTS_CODE_TEXT_TOO_LONG,
  DoubaoError,
  DoubaoSpeech,
  type DoubaoWebSocketLike,
  FLAG_LAST_NO_SEQ,
  FLAG_NEG_SEQ_LAST,
  FLAG_NONE,
  FLAG_POS_SEQ,
  FRAME_VERSION_HEADER,
  MSG_AUDIO_ONLY_REQ,
  MSG_ERROR_RES,
  MSG_FULL_CLIENT_REQ,
  MSG_FULL_SERVER_RES,
  SER_JSON,
  decodeServerFrame,
  encodeAudioOnlyRequest,
  encodeFullClientRequest,
  parseTtsNdjson,
  speedToSpeechRate,
} from './doubao.js';
import { Doubao3Speech, LocalSpeech, Speech, computeTtsCacheId } from './index.js';
import { encodeWav } from './wav.js';

const stores = new TestStores();
const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-speech-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await stores.close();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildServerResponseFrame(
  payload: Record<string, unknown>,
  opts: { flags?: number; sequence?: number; gzip?: boolean } = {},
): Buffer {
  const flags = opts.flags ?? FLAG_POS_SEQ;
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const body = opts.gzip ? zlib.gzipSync(raw) : raw;
  const hasSeq = (flags & FLAG_POS_SEQ) !== 0;
  const buf = Buffer.alloc(4 + (hasSeq ? 4 : 0) + 4 + body.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = (MSG_FULL_SERVER_RES << 4) | flags;
  buf[2] = (SER_JSON << 4) | (opts.gzip ? COMP_GZIP : COMP_NONE);
  buf[3] = 0x00;
  let offset = 4;
  if (hasSeq) {
    buf.writeInt32BE(opts.sequence ?? 1, offset);
    offset += 4;
  }
  buf.writeUInt32BE(body.length, offset);
  offset += 4;
  body.copy(buf, offset);
  return buf;
}

function buildServerErrorFrame(code: number, message: string): Buffer {
  const body = Buffer.from(JSON.stringify({ message }), 'utf8');
  const buf = Buffer.alloc(12 + body.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = (MSG_ERROR_RES << 4) | FLAG_NONE;
  buf[2] = (SER_JSON << 4) | COMP_NONE;
  buf[3] = 0x00;
  buf.writeUInt32BE(code, 4);
  buf.writeUInt32BE(body.length, 8);
  body.copy(buf, 12);
  return buf;
}

class MockWebSocket extends EventEmitter implements DoubaoWebSocketLike {
  sent: Buffer[] = [];
  closed = false;

  send(data: Buffer): void {
    this.sent.push(Buffer.from(data));
  }

  close(): void {
    this.closed = true;
  }
}

describe('Doubao SAUC 识别帧编解码', () => {
  it('正确编码 full client request 与 audio-only 帧', () => {
    const req = encodeFullClientRequest({ user: { uid: 'u1' } });
    expect(req[0]).toBe(0x11);
    expect(req[1]).toBe((MSG_FULL_CLIENT_REQ << 4) | FLAG_NONE);
    expect(req[2]).toBe((SER_JSON << 4) | COMP_NONE);
    expect(req[3]).toBe(0x00);
    const len = req.readUInt32BE(4);
    expect(JSON.parse(req.subarray(8, 8 + len).toString('utf8'))).toEqual({ user: { uid: 'u1' } });

    const pcm = Buffer.from([1, 2, 3, 4]);
    const mid = encodeAudioOnlyRequest(pcm, false);
    expect(mid[1]).toBe((MSG_AUDIO_ONLY_REQ << 4) | FLAG_NONE);
    expect(mid.readUInt32BE(4)).toBe(4);
    expect(mid.subarray(8)).toEqual(pcm);

    const last = encodeAudioOnlyRequest(pcm, true);
    expect(last[1]).toBe((MSG_AUDIO_ONLY_REQ << 4) | FLAG_LAST_NO_SEQ);
    expect(last.subarray(8)).toEqual(pcm);
  });

  it('正确解码带正序号、负序号最后一包与 gzip 压缩的服务端响应帧', () => {
    const midBuf = buildServerResponseFrame(
      { result: { text: '部分结果' } },
      { flags: FLAG_POS_SEQ, sequence: 2 },
    );
    const mid = decodeServerFrame(midBuf);
    expect(mid.kind).toBe('response');
    if (mid.kind === 'response') {
      expect(mid.sequence).toBe(2);
      expect(mid.isLast).toBe(false);
      expect(mid.text).toBe('部分结果');
    }

    const lastBuf = buildServerResponseFrame(
      { result: { text: '完整 TypeScript 结果' } },
      { flags: FLAG_NEG_SEQ_LAST, sequence: -3, gzip: true },
    );
    const last = decodeServerFrame(lastBuf);
    expect(last.kind).toBe('response');
    if (last.kind === 'response') {
      expect(last.sequence).toBe(-3);
      expect(last.isLast).toBe(true);
      expect(last.text).toBe('完整 TypeScript 结果');
    }
  });

  it('正确解码服务端错误帧', () => {
    const errBuf = buildServerErrorFrame(45000001, 'invalid api key');
    const decoded = decodeServerFrame(errBuf);
    expect(decoded).toEqual({ kind: 'error', code: 45000001, message: 'invalid api key' });
  });
});

describe('Doubao TTS NDJSON 解析与语速换算', () => {
  it('拼接多行 base64 音频并在 code=20000000 结束', () => {
    const a = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    const b = Buffer.from([0x05, 0x06]);
    const raw = [
      JSON.stringify({ code: 0, message: '', data: a.toString('base64') }),
      JSON.stringify({ code: 0, message: '', data: b.toString('base64') }),
      JSON.stringify({ code: DOUBAO_TTS_CODE_OK, message: 'ok', data: null }),
    ].join('\n');
    const pcm = parseTtsNdjson(raw, 'log-123');
    expect(pcm).toEqual(Buffer.concat([a, b]));
  });

  it('遇到业务错误码（如 45000000 / 40402003）抛 DoubaoError 并携带 code 与 logid', () => {
    const raw = JSON.stringify({ code: 45000000, message: 'voice unauthorized' });
    let caught: unknown;
    try {
      parseTtsNdjson(raw, 'log-err-1');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DoubaoError);
    expect((caught as DoubaoError).code).toBe(45000000);
    expect((caught as DoubaoError).logid).toBe('log-err-1');
  });

  it('缺少结束帧时报错', () => {
    const raw = JSON.stringify({ code: 0, data: Buffer.from([1, 2]).toString('base64') });
    expect(() => parseTtsNdjson(raw)).toThrow(DoubaoError);
  });

  it('语速换算覆盖边界 [-50, 100]', () => {
    expect(speedToSpeechRate(0.5)).toBe(-50);
    expect(speedToSpeechRate(1.0)).toBe(0);
    expect(speedToSpeechRate(1.5)).toBe(50);
    expect(speedToSpeechRate(2.0)).toBe(100);
    expect(speedToSpeechRate(3.0)).toBe(100);
    expect(speedToSpeechRate(0.1)).toBe(-50);
  });

  it('遇 40402003 文本超长自动切小重试并拼接 PCM', async () => {
    const calls: string[] = [];
    const fakeFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { req_params: { text: string } };
      const text = body.req_params.text;
      calls.push(text);
      if (text.length > 50) {
        return new Response(
          JSON.stringify({ code: DOUBAO_TTS_CODE_TEXT_TOO_LONG, message: 'text too long' }),
          { status: 200, headers: { 'x-tt-logid': 'log-long' } },
        );
      }
      const pcm = Buffer.alloc(4, calls.length);
      const ndjson = [
        JSON.stringify({ code: 0, data: pcm.toString('base64') }),
        JSON.stringify({ code: DOUBAO_TTS_CODE_OK }),
      ].join('\n');
      return new Response(ndjson, { status: 200, headers: { 'x-tt-logid': `log-ok-${calls.length}` } });
    });

    const doubao = new DoubaoSpeech({ fetch: fakeFetch as unknown as typeof fetch });
    const longText = '这是一段很长的测试文本，用来触发文本超长重试逻辑，前半段和后半段都会被拆开分别合成，最终拼在一起返回。';
    const res = await doubao.synthesizePcm(longText, {
      apiKey: 'fake-key-for-test-9999',
      voice: 'zh_female_shuangkuaisisi_uranus_bigtts',
      speed: 1.0,
    });
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(res.pcm.length).toBe((calls.length - 1) * 4);
  });
});

describe('Speech 门面回退、状态、设置与缓存 id', () => {
  it('云端 TTS 失败自动回退本机，且同一原因只警告一次', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('secret-api-key-1234', keyFile);

    const local = new LocalSpeech();
    vi.spyOn(local, 'ready').mockReturnValue(true);
    const localWav = encodeWav(new Float32Array(1600), 16000);
    const synthSpy = vi.spyOn(local, 'synthesizeSegment').mockResolvedValue(localWav);

    const failFetch = vi.fn(async () => new Response('quota exceeded', { status: 429, headers: { 'x-tt-logid': 'log-429' } }));
    const doubao = new DoubaoSpeech({ fetch: failFetch as unknown as typeof fetch });
    const doubao3 = new Doubao3Speech({ fetch: failFetch as unknown as typeof fetch });

    const warnings: string[] = [];
    const speech = new Speech({
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
      local,
      doubao,
      doubao3,
      warn: (m) => warnings.push(m),
    });
    speech.updateSettings({ edgeEnabled: false });

    // 云端初始有 key 且未出错时，status 直接报 ready（即使本机未下载）
    vi.spyOn(local, 'status').mockReturnValue({ tts: { phase: 'missing' }, stt: { phase: 'missing' } });
    expect(speech.status()).toMatchObject({
      provider: 'doubao',
      cloud: 'ok',
      tts: { phase: 'ready' },
      stt: { phase: 'ready' },
    });

    const prep = speech.ttsPrepare('第一句测试内容在这里。第二句测试内容在这里。');
    expect(prep.count).toBeGreaterThanOrEqual(1);
    const wav0 = await speech.ttsAudio(prep.id, 0);
    expect(wav0).toEqual(localWav);
    expect(synthSpy).toHaveBeenCalled();

    // 再触发一次同原因错误，不重复警告
    const prep2 = speech.ttsPrepare('另一句不同的测试文本。');
    const wav2 = await speech.ttsAudio(prep2.id, 0);
    expect(wav2).toEqual(localWav);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).not.toContain('secret-api-key-1234');
    expect(speech.status().cloud).toBe('error');
  });

  it('云端 STT 成功返回识别文本，失败自动回退本机', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('secret-api-key-5678', keyFile);

    const local = new LocalSpeech();
    const localTranscribe = vi.spyOn(local, 'transcribe').mockResolvedValue('本机兜底结果');

    let shouldFail = false;
    const doubao = new DoubaoSpeech({
      createWebSocket: () => {
        const ws = new MockWebSocket();
        queueMicrotask(() => {
          if (shouldFail) {
            ws.emit('error', new Error('ECONNREFUSED'));
            return;
          }
          ws.emit('upgrade', { headers: { 'x-tt-logid': 'log-stt-1' } });
          ws.emit('open');
          ws.emit('message', buildServerResponseFrame({ result: { text: '这个 API 返回 JSON' } }, { flags: FLAG_NEG_SEQ_LAST, sequence: -1 }));
        });
        return ws;
      },
    });

    const warnings: string[] = [];
    const speech = new Speech({
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
      local,
      doubao,
      warn: (m) => warnings.push(m),
    });
    const pcm = Buffer.alloc(16000 * 2); // 1 秒静音 PCM

    const okText = await speech.transcribe(pcm, 16000);
    expect(okText).toBe('这个 API 返回 JSON');
    expect(localTranscribe).not.toHaveBeenCalled();

    shouldFail = true;
    const fallbackText = await speech.transcribe(pcm, 16000);
    expect(fallbackText).toBe('本机兜底结果');
    expect(localTranscribe).toHaveBeenCalledTimes(1);
    expect(warnings.length).toBe(1);
  });

  it('设置读写持久化与 key 脱敏（只回末 4 位，留空不覆盖）', async () => {
    const dir = makeTempDir();
    const stateFile = path.join(dir, 'state.json');
    const keyFile = path.join(dir, 'doubao.json');
    fs.writeFileSync(keyFile, JSON.stringify({ apiKey: 'initial-secret-abcd', project: 'default', ttsVoice: 'v1' }));

    const store = stores.track(new StateStore(stateFile));
    const speech = new Speech({
      keyFile,
      settings: { get: () => store.getSpeechSettings(), set: (p) => store.setSpeechSettings(p) },
    });

    const view1 = speech.getSettings();
    expect(view1.provider).toBe('doubao');
    expect(view1.hasKey).toBe(true);
    expect(view1.keyHint).toBe('abcd');
    expect(JSON.stringify(view1)).not.toContain('initial-secret-abcd');

    // apiKey 留空不改原 key
    const view2 = speech.updateSettings({ apiKey: '   ', speed: 1.25, hotwords: ['Cosyee', 'Vitest'] });
    expect(view2.keyHint).toBe('abcd');
    expect(view2.speed).toBe(1.25);
    expect(view2.hotwords).toEqual(['Cosyee', 'Vitest']);
    expect(readDoubaoConfig(keyFile)?.apiKey).toBe('initial-secret-abcd');

    // 更新 apiKey 保留 project 等原有字段
    const view3 = speech.updateSettings({ apiKey: 'updated-secret-9876' });
    expect(view3.keyHint).toBe('9876');
    const saved = readDoubaoConfig(keyFile);
    expect(saved?.apiKey).toBe('updated-secret-9876');
    expect(saved?.project).toBe('default');
    expect(doubaoKeyHint('short')).toBe('');

    // 等待异步落盘后重新加载 StateStore 验证持久化
    await store.idle();
    const store2 = stores.track(new StateStore(stateFile));
    expect(store2.getSpeechSettings()).toEqual({
      provider: 'doubao',
      edgeEnabled: true,
      edgeVoice: 'zh-CN-XiaoxiaoNeural',
      voice3: 'multi_female_xiaohe_taiwan_v3_uranus_bigtts',
      voice: 'zh_female_shuangkuaisisi_uranus_bigtts',
      speed: 1.25,
      hotwords: ['Cosyee', 'Vitest'],
      pronunciation: [],
      endSilenceMs: 3000,
      billing: 'free-only',
      monthlyCapYuan: 30,
    });
  });

  it('缓存 id 区分 provider、voice 与 speed', () => {
    const segs = [{ text: '你好世界', pause: 'sentence' as const }];
    const idDoubao = computeTtsCacheId('doubao', 'voice_a', 1.0, segs);
    const idLocal = computeTtsCacheId('local', 'voice_a', 1.0, segs);
    const idVoiceB = computeTtsCacheId('doubao', 'voice_b', 1.0, segs);
    const idFast = computeTtsCacheId('doubao', 'voice_a', 1.2, segs);

    expect(new Set([idDoubao, idLocal, idVoiceB, idFast]).size).toBe(4);
    expect(idDoubao).toMatch(/^[0-9a-f]{16}$/);
  });

  it('热词合并去重并按 token 上限截断', () => {
    const words = buildHotwords(['MyCustomWord', 'github', 'Cosyee'], 100);
    expect(words[0]).toEqual({ word: 'MyCustomWord' });
    // 去重（大小写不敏感）
    const lowers = words.map((w) => w.word.toLowerCase());
    expect(new Set(lowers).size).toBe(lowers.length);
    // 截断测试
    const many = Array.from({ length: 120 }, (_, i) => `CustomLongTechnicalWord${i}`);
    const limited = buildHotwords(many, 20);
    expect(limited.length).toBeLessThan(20);
    expect(limited.length).toBeGreaterThan(0);
  });
});
