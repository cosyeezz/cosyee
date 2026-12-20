import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SPEECH_EDGE_VOICE, DEFAULT_SPEECH_SETTINGS, DEFAULT_SPEECH_VOICE, DEFAULT_SPEECH_VOICE3 } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { StateStore, sanitizeSpeechSettings } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { writeDoubaoApiKey } from './config.js';
import { DOUBAO_TTS_CODE_OK, DoubaoError, DoubaoSpeech } from './doubao.js';
import {
  DOUBAO3_TTS_MODEL_ID,
  DOUBAO3_TTS_SAMPLE_RATE,
  Doubao3BidiTtsClient,
  Doubao3Speech,
  type Doubao3WebSocketLike,
  TTS3_FINAL_REASON_CLOSED,
  TTS3_FINAL_REASON_FLUSHED,
  buildPronunciationDictionary,
  doubao3HttpUrl,
  doubao3WsUrl,
  encodeDoubao3CloseEvent,
  encodeDoubao3FlushEvent,
  encodeDoubao3InitEvent,
  encodeDoubao3InterruptEvent,
  encodeDoubao3TextEvent,
  parseDoubao3EventLine,
  parseDoubao3Jsonl,
} from './doubao3.js';
import { LocalSpeech, Speech, computeTtsCacheId } from './index.js';
import { type FrontendWebSocketLike, type TtsStreamClientMsg, type TtsStreamServerMsg, attachTtsStream } from './stream.js';
import {
  FREE_QUOTA,
  INITIAL_USAGE_OFFSETS,
  SpeechUsageStore,
  countTts2Chars,
  countTts3Chars,
} from './usage.js';
import { encodeWav } from './wav.js';

const stores = new TestStores();
const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tts3-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await stores.close();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class FakeDoubao3Ws extends EventEmitter implements Doubao3WebSocketLike {
  sent: string[] = [];
  closed = false;

  send(data: string | Buffer): void {
    this.sent.push(typeof data === 'string' ? data : data.toString('utf8'));
  }

  close(): void {
    this.closed = true;
  }

  emitOpen(): void {
    this.emit('open');
  }

  emitEvent(obj: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(obj));
  }
}

class FakeFrontendWs extends EventEmitter implements FrontendWebSocketLike {
  readyState: number = WebSocket.OPEN;
  texts: TtsStreamServerMsg[] = [];
  binaries: Buffer[] = [];
  closed = false;

  send(data: string | Buffer): void {
    if (typeof data === 'string') {
      this.texts.push(JSON.parse(data) as TtsStreamServerMsg);
    } else {
      this.binaries.push(Buffer.from(data));
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }

  recvClient(msg: TtsStreamClientMsg): void {
    this.emit('message', Buffer.from(JSON.stringify(msg), 'utf8'));
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 10));

describe('TTS 3.0 URL、发音词典与 JSONL 解析', () => {
  it('正确编码 voice_id 路径段与发音词典', () => {
    expect(doubao3HttpUrl('voice/a b')).toBe(
      'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/voice%2Fa%20b/streaming',
    );
    expect(doubao3WsUrl(DEFAULT_SPEECH_VOICE3)).toBe(
      `wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/${DEFAULT_SPEECH_VOICE3}/streaming-input`,
    );
    expect(
      buildPronunciationDictionary([
        { word: '北京', say: '(bei3)(jing1)' },
        { word: 'omg', say: 'oh my god' },
        { word: 'bad/word', say: 'skip' },
        { word: ' ', say: 'empty' },
      ]),
    ).toEqual({
      tone: ['北京/(bei3)(jing1)', 'omg/oh my god'],
    });
    expect(buildPronunciationDictionary([])).toBeUndefined();
  });

  it('正确解析 ready / audio / alignment / final JSONL 响应', () => {
    const a = Buffer.from([1, 2, 3, 4]);
    const b = Buffer.from([5, 6, 7, 8]);
    const raw = [
      JSON.stringify({ event: 'ready', session_id: 'sess-001' }),
      JSON.stringify({ event: 'audio', audio: a.toString('base64') }),
      JSON.stringify({ event: 'alignment', text: '你好', words: [] }),
      JSON.stringify({ event: 'audio', audio: b.toString('base64') }),
      JSON.stringify({ event: 'final', is_final: true, reason: TTS3_FINAL_REASON_CLOSED }),
    ].join('\n');

    const res = parseDoubao3Jsonl(raw, 'req-1');
    expect(res.sessionId).toBe('sess-001');
    expect(res.pcm).toEqual(Buffer.concat([a, b]));
  });

  it('遇到 error 事件抛出带 code/request_id 的 DoubaoError；缺 final 帧报错', () => {
    const errRaw = JSON.stringify({
      event: 'error',
      error: {
        type: 'authentication_error',
        code: 'invalid_api_key',
        message: 'API key invalid',
        param: null,
        request_id: 'req-err-9',
      },
    });
    let caught: unknown;
    try {
      parseDoubao3Jsonl(errRaw);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DoubaoError);
    expect((caught as DoubaoError).logid).toBe('req-err-9');
    expect((caught as DoubaoError).reasonKey).toBe('tts3:invalid_api_key');

    const incomplete = JSON.stringify({ event: 'audio', audio: Buffer.from([1, 2]).toString('base64') });
    expect(() => parseDoubao3Jsonl(incomplete)).toThrow(DoubaoError);
    expect(() => parseDoubao3EventLine('{bad json')).toThrow(DoubaoError);
  });

  it('HTTP 请求体包含 model_id/output_format/voice_settings/pronunciation_dictionary 并支持 text_too_long 拆分重试', async () => {
    const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fakeFetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body,
      });
      const text = String(body.text ?? '');
      if (text.length > 50) {
        return new Response(
          JSON.stringify({
            event: 'error',
            error: { type: 'validation_error', code: 'text_too_long', message: 'too long', request_id: 'req-long' },
          }),
          { status: 400 },
        );
      }
      const pcm = Buffer.alloc(8, requests.length);
      const jsonl = [
        JSON.stringify({ event: 'ready', session_id: 's1' }),
        JSON.stringify({ event: 'audio', audio: pcm.toString('base64') }),
        JSON.stringify({ event: 'final', is_final: true, reason: TTS3_FINAL_REASON_CLOSED }),
      ].join('\n');
      return new Response(jsonl, { status: 200 });
    });

    const tts3 = new Doubao3Speech({ fetch: fakeFetch as unknown as typeof fetch });
    const longText =
      '这是一段明确超过五十个字的测试文本，用来验证豆包三点零遇到文本超长错误时会自动切分重试并把多段音频结果正确拼接起来返回给调用方。';
    const res = await tts3.synthesizePcm(longText, {
      apiKey: 'fake-key-3',
      voice: DEFAULT_SPEECH_VOICE3,
      speed: 1.2,
      languageCode: 'zh-CN',
      pronunciation: [{ word: 'Cosyee', say: 'co see' }],
    });

    expect(requests.length).toBeGreaterThanOrEqual(3);
    expect(requests[0]!.url).toBe(doubao3HttpUrl(DEFAULT_SPEECH_VOICE3));
    expect(requests[0]!.headers['X-Api-Key']).toBe('fake-key-3');
    expect(requests[0]!.headers['X-Request-Id']).toBeTruthy();
    expect(requests[0]!.body).toMatchObject({
      model_id: DOUBAO3_TTS_MODEL_ID,
      output_format: { format: 'pcm', sample_rate: DOUBAO3_TTS_SAMPLE_RATE },
      voice_settings: { speed: 1.2 },
      language_code: 'zh-CN',
      pronunciation_dictionary: { tone: ['Cosyee/co see'] },
    });
    expect(res.pcm.length).toBe((requests.length - 1) * 8);
  });
});

describe('TTS 3.0 WebSocket 事件编解码与 Doubao3BidiTtsClient', () => {
  it('正确编码 init / text / flush / interrupt / close 事件', () => {
    expect(
      JSON.parse(
        encodeDoubao3InitEvent({
          speed: 1.1,
          sessionId: 'call-1',
          pronunciation: [{ word: 'npm', say: 'N P M' }],
        }),
      ),
    ).toEqual({
      event: 'init',
      model_id: DOUBAO3_TTS_MODEL_ID,
      output_format: { format: 'pcm', sample_rate: 24000 },
      voice_settings: { speed: 1.1 },
      session_id: 'call-1',
      pronunciation_dictionary: { tone: ['npm/N P M'] },
    });
    expect(JSON.parse(encodeDoubao3TextEvent('你好'))).toEqual({ event: 'text', content: '你好' });
    expect(JSON.parse(encodeDoubao3FlushEvent())).toEqual({ event: 'flush' });
    expect(JSON.parse(encodeDoubao3InterruptEvent())).toEqual({ event: 'interrupt' });
    expect(JSON.parse(encodeDoubao3CloseEvent())).toEqual({ event: 'close' });
  });

  it('完成 init→ready→text→flush 生命周期并复用连接，cancel 时发 interrupt 并重连', async () => {
    const sockets: FakeDoubao3Ws[] = [];
    const client = new Doubao3BidiTtsClient({
      apiKey: 'fake-key-ws3',
      createWebSocket: () => {
        const ws = new FakeDoubao3Ws();
        sockets.push(ws);
        return ws;
      },
    });

    const audio1: Buffer[] = [];
    const onDone1 = vi.fn();
    const startP1 = client.startSession({
      voice: DEFAULT_SPEECH_VOICE3,
      speed: 1.0,
      sectionId: 'sec-1',
      onAudio: (b) => audio1.push(b),
      onDone: onDone1,
      onError: vi.fn(),
    });

    const ws1 = sockets[0]!;
    ws1.emitOpen();
    expect(JSON.parse(ws1.sent[0]!).event).toBe('init');
    ws1.emitEvent({ event: 'ready', session_id: 'srv-sess-1' });
    await startP1;

    client.sendText('第一句');
    client.finishSession();
    expect(JSON.parse(ws1.sent[1]!)).toEqual({ event: 'text', content: '第一句' });
    expect(JSON.parse(ws1.sent[2]!)).toEqual({ event: 'flush' });

    ws1.emitEvent({ event: 'audio', audio: Buffer.from([10, 20]).toString('base64') });
    ws1.emitEvent({ event: 'final', is_final: true, reason: TTS3_FINAL_REASON_FLUSHED });
    expect(audio1).toEqual([Buffer.from([10, 20])]);
    expect(onDone1).toHaveBeenCalledTimes(1);

    // 同配置第二轮：直接复用 ws1
    await client.startSession({
      voice: DEFAULT_SPEECH_VOICE3,
      speed: 1.0,
      sectionId: 'sec-1',
      onAudio: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    });
    expect(sockets).toHaveLength(1);

    // cancel 时发 interrupt 并关闭连接
    await client.cancelSession();
    expect(JSON.parse(ws1.sent[ws1.sent.length - 1]!)).toEqual({ event: 'interrupt' });
    expect(ws1.closed).toBe(true);

    // 下一轮会新建 ws2
    const startP3 = client.startSession({
      voice: DEFAULT_SPEECH_VOICE3,
      speed: 1.0,
      sectionId: 'sec-1',
      onAudio: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    });
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitOpen();
    sockets[1]!.emitEvent({ event: 'ready', session_id: 'srv-sess-2' });
    await startP3;
    client.close();
  });
});

describe('用量计数、免费额度 98% 阈值、校准与计费策略', () => {
  it('3.0 汉字与全角计 2、ASCII/空格计 1；2.0 每字计 1', () => {
    // "这个" (2*2=4) + " bug" (4*1=4) + "。" (全角标点=2) = 10
    expect(countTts3Chars('这个 bug。')).toBe(10);
    expect(countTts3Chars('GitHub')).toBe(6);
    expect(countTts3Chars('ＡＢ')).toBe(4);
    expect(countTts2Chars('这个 bug。')).toBe(7);
  });

  it('初始校准值准确：tts2 已用 1506 剩 18494，tts3 已用 0，asr 已用 0.03 小时（108 秒）', () => {
    const dir = makeTempDir();
    const store = new SpeechUsageStore({
      file: path.join(dir, 'usage.json'),
      now: () => new Date(2026, 11, 2, 12, 0, 0), // 2026-12-02
    });
    const v = store.view({ billing: 'free-only', monthlyCapYuan: 30 });

    expect(v.quotaStartDate).toBe('2026-12-02');
    expect(v.quotaExpireDate).toBe('2027-06-02');
    expect(v.quotaExpired).toBe(false);
    expect(v.items.tts3.used).toBe(INITIAL_USAGE_OFFSETS.tts3);
    expect(v.items.tts3.remaining).toBe(20_000);
    expect(v.items.tts2.used).toBe(1506);
    expect(v.items.tts2.remaining).toBe(18_494);
    expect(v.items.asr.used).toBe(108);
    expect(v.items.asr.remaining).toBe(FREE_QUOTA.asr - 108);
    expect(v.days).toHaveLength(30);
    expect(v.days[29]!.date).toBe('2026-12-02');
    expect(v.anyStopped).toBe(false);
  });

  it('free-only 达到 98% 即停；allow-paid 超额按单价估算月费用并在 monthlyCapYuan 停用', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'usage.json');
    const store = new SpeechUsageStore({
      file,
      now: () => new Date(2026, 11, 5, 10, 0, 0),
    });

    // 记录 19599 字符（< 98% = 19600）→ 未停
    store.record('tts3', 19_599);
    expect(store.isStopped('tts3', { billing: 'free-only', monthlyCapYuan: 30 })).toBe(false);

    // 再记 1 字符（= 19600 = 98%）→ 停用
    store.record('tts3', 1);
    const vFree = store.view({ billing: 'free-only', monthlyCapYuan: 30 });
    expect(vFree.items.tts3.stopped).toBe(true);
    expect(vFree.items.tts3.stopReason).toBe('free-quota');
    expect(vFree.items.tts2.stopped).toBe(false);
    expect(vFree.ttsStopped).toBe(false);

    // allow-paid：超免费额度 20000 后按 1.5 元/万字符计费
    // 再记 20400（总 40000，超出免费 20000 → 估算费用 3.0 元 < 30 元上限）
    store.record('tts3', 20_400);
    const vPaid1 = store.view({ billing: 'allow-paid', monthlyCapYuan: 5 });
    expect(vPaid1.items.tts3.monthEstimatedYuan).toBe(3);
    expect(vPaid1.monthEstimatedYuan).toBe(3);
    expect(vPaid1.items.tts3.stopped).toBe(false);

    // 再记 20000（总 60000，超出 40000 → 估算费用 6.0 元 >= 5 元上限）→ 停用全部云端
    store.record('tts3', 20_000);
    const vPaid2 = store.view({ billing: 'allow-paid', monthlyCapYuan: 5 });
    expect(vPaid2.monthEstimatedYuan).toBe(6);
    expect(vPaid2.items.tts3.stopped).toBe(true);
    expect(vPaid2.items.tts3.stopReason).toBe('monthly-cap');
    expect(vPaid2.items.tts2.stopped).toBe(true);
    expect(vPaid2.items.asr.stopped).toBe(true);

    // 落盘重读一致
    const reloaded = new SpeechUsageStore({
      file,
      now: () => new Date(2026, 11, 5, 10, 0, 0),
    });
    expect(reloaded.view({ billing: 'allow-paid', monthlyCapYuan: 5 }).items.tts3.used).toBe(60_000);
  });

  it('支持按控制台剩余量校准偏移（正向与负向偏移均准确）', () => {
    const dir = makeTempDir();
    const store = new SpeechUsageStore({
      file: path.join(dir, 'usage.json'),
      now: () => new Date(2026, 11, 3, 10, 0, 0),
    });
    store.record('tts3', 500);
    expect(store.view({ billing: 'free-only', monthlyCapYuan: 30 }).items.tts3.remaining).toBe(19_500);

    // 控制台实际只剩 10000 → 校准后 remaining=10000, used=10000
    store.calibrate('tts3', 10_000);
    let v = store.view({ billing: 'free-only', monthlyCapYuan: 30 });
    expect(v.items.tts3.remaining).toBe(10_000);
    expect(v.items.tts3.used).toBe(10_000);

    // 之后再消费 200 → remaining=9800, used=10200
    store.record('tts3', 200);
    v = store.view({ billing: 'free-only', monthlyCapYuan: 30 });
    expect(v.items.tts3.remaining).toBe(9_800);
    expect(v.items.tts3.used).toBe(10_200);
  });

  it('免费额度到期（>= 2027-06-02）在 free-only 下停用', () => {
    const dir = makeTempDir();
    const store = new SpeechUsageStore({
      file: path.join(dir, 'usage.json'),
      now: () => new Date(2027, 5, 2, 0, 0, 0), // 2027-06-02
    });
    const v = store.view({ billing: 'free-only', monthlyCapYuan: 30 });
    expect(v.quotaExpired).toBe(true);
    expect(v.ttsStopped).toBe(true);
    expect(v.asrStopped).toBe(true);
    expect(v.items.tts3.stopReason).toBe('expired');
  });
});

describe('引擎链切换（3.0 → 2.0 → 本机）与缓存 id', () => {
  it('单向朗读按 3.0 → 2.0 → 本机切换，并在 3.0 额度用完时自动跳过 3.0 用 2.0', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('secret-chain-key-1234', keyFile);

    const local = new LocalSpeech();
    vi.spyOn(local, 'ready').mockReturnValue(true);
    const localWav = encodeWav(new Float32Array(800), 16000);
    const localSpy = vi.spyOn(local, 'synthesizeSegment').mockResolvedValue(localWav);

    const pcm3 = Buffer.alloc(4800, 1);
    const pcm2 = Buffer.alloc(4800, 2);
    let tts3Called = 0;
    let tts2Called = 0;

    const doubao3 = new Doubao3Speech({
      fetch: (async () => {
        tts3Called++;
        const jsonl = [
          JSON.stringify({ event: 'ready', session_id: 's3' }),
          JSON.stringify({ event: 'audio', audio: pcm3.toString('base64') }),
          JSON.stringify({ event: 'final', is_final: true, reason: TTS3_FINAL_REASON_CLOSED }),
        ].join('\n');
        return new Response(jsonl, { status: 200 });
      }) as unknown as typeof fetch,
    });

    const doubao2 = new DoubaoSpeech({
      fetch: (async () => {
        tts2Called++;
        const ndjson = [
          JSON.stringify({ code: 0, data: pcm2.toString('base64') }),
          JSON.stringify({ code: DOUBAO_TTS_CODE_OK }),
        ].join('\n');
        return new Response(ndjson, { status: 200 });
      }) as unknown as typeof fetch,
    });

    const warnings: string[] = [];
    const speech = new Speech({
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
      local,
      doubao: doubao2,
      doubao3,
      warn: (m) => warnings.push(m),
    });
    speech.updateSettings({ edgeEnabled: false });

    // 1. 初始走 3.0
    expect(speech.status().engine).toBe('tts3');
    const prep1 = speech.ttsPrepare('你好世界。');
    const wav1 = await speech.ttsAudio(prep1.id, 0);
    expect(wav1).toBeTruthy();
    expect(tts3Called).toBe(1);
    expect(tts2Called).toBe(0);
    expect(speech.getUsage().items.tts3.used).toBeGreaterThan(0);

    // 2. 校准 tts3 剩余 0（>=98%）→ 自动跳过 3.0 改走 2.0
    speech.calibrateUsage('tts3', 0);
    const st2 = speech.status();
    expect(st2.engine).toBe('tts2');
    expect(st2.stopped?.tts3).toBe(true);
    expect(st2.quotaNotice).toContain('3.0');
    const prep2 = speech.ttsPrepare('你好世界。');
    // 同文本但引擎不同，缓存 id 必须不同
    expect(prep2.id).not.toBe(prep1.id);
    await speech.ttsAudio(prep2.id, 0);
    expect(tts3Called).toBe(1);
    expect(tts2Called).toBe(1);

    // 3. 再校准 tts2 剩余 0 → 全部云端朗读停用，回退本机且只提示一次
    speech.calibrateUsage('tts2', 0);
    const stAll = speech.status();
    expect(stAll.engine).toBe('local');
    expect(stAll.quotaExhausted).toBe(true);
    expect(stAll.quotaNotice).toBeTruthy();

    const prep3 = speech.ttsPrepare('第三句本地朗读。');
    const wav3 = await speech.ttsAudio(prep3.id, 0);
    expect(wav3).toEqual(localWav);
    expect(localSpy).toHaveBeenCalledTimes(1);

    // 再准备一次不会重复警告
    speech.ttsPrepare('第四句本地朗读。');
    expect(warnings).toHaveLength(1);
  });

  it('流式朗读 /api/tts/stream 优先走 3.0，建连失败自动降级 2.0 并计入用量', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('secret-stream-key-1234', keyFile);

    const speech = new Speech({
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
    });

    const frontend = new FakeFrontendWs();
    const bidi3Client = {
      logid: 'req-3-fail',
      startSession: vi.fn(async () => {
        throw new DoubaoError('3.0 暂时不可用', { reasonKey: 'tts3:internal_error' });
      }),
      sendText: vi.fn(),
      finishSession: vi.fn(),
      cancelSession: vi.fn(async () => {}),
      close: vi.fn(),
    };

    let capturedOnAudio: ((b: Buffer) => void) | undefined;
    let capturedOnDone: (() => void) | undefined;
    const bidi2Sent: string[] = [];
    const bidi2Client = {
      logid: 'logid-2-ok',
      startSession: vi.fn(async (p) => {
        capturedOnAudio = p.onAudio;
        capturedOnDone = p.onDone;
        return 'sid-2';
      }),
      sendText: vi.fn((t: string) => bidi2Sent.push(t)),
      finishSession: vi.fn(() => {
        capturedOnAudio?.(Buffer.from([1, 2, 3, 4]));
        capturedOnDone?.();
      }),
      cancelSession: vi.fn(async () => {}),
      close: vi.fn(),
    };

    speech.attachStream(frontend, {
      createBidi3Client: () => bidi3Client,
      createBidiClient: () => bidi2Client as unknown as never,
    });

    frontend.recvClient({ t: 'start', turnId: 't1' });
    await flush();
    expect(bidi3Client.startSession).toHaveBeenCalledTimes(1);
    expect(bidi2Client.startSession).toHaveBeenCalledTimes(1);
    expect(frontend.texts).toContainEqual({
      t: 'ready',
      turnId: 't1',
      seq: 1,
      sampleRate: 24000,
      format: 'pcm_s16le',
      logid: 'logid-2-ok',
    });

    const beforeTts2 = speech.getUsage().items.tts2.used;
    frontend.recvClient({ t: 'append', turnId: 't1', text: '流式测试' });
    frontend.recvClient({ t: 'end', turnId: 't1' });
    await flush();

    expect(bidi2Sent.join('')).toBe('流式测试');
    expect(speech.getUsage().items.tts2.used).toBe(beforeTts2 + 4);
    expect(frontend.texts[frontend.texts.length - 1]).toEqual({ t: 'done', turnId: 't1' });
  });

  it('识别额度用完时 transcribe 自动回退本机', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    writeDoubaoApiKey('secret-asr-key-1234', keyFile);

    const local = new LocalSpeech();
    const localStt = vi.spyOn(local, 'transcribe').mockResolvedValue('本机识别结果');

    const speech = new Speech({
      keyFile,
      usageFile: path.join(dir, 'usage.json'),
      local,
      warn: vi.fn(),
    });
    speech.calibrateUsage('asr', 0);
    expect(speech.status().stopped?.asr).toBe(true);

    const text = await speech.transcribe(Buffer.alloc(16000 * 2), 16000);
    expect(text).toBe('本机识别结果');
    expect(localStt).toHaveBeenCalledTimes(1);
  });

  it('缓存 id 区分引擎、音色、语速与发音词典', () => {
    const segs = [{ text: '你好', pause: 'sentence' as const }];
    const id3 = computeTtsCacheId('tts3', DEFAULT_SPEECH_VOICE3, 1.0, segs);
    const id2 = computeTtsCacheId('tts2', DEFAULT_SPEECH_VOICE, 1.0, segs);
    const id3Dict = computeTtsCacheId('tts3', DEFAULT_SPEECH_VOICE3, 1.0, segs, [{ word: '你好', say: 'ni hao' }]);
    expect(new Set([id3, id2, id3Dict]).size).toBe(3);
  });

  it('attachTtsStream 全部云端额度用完时直接返回 fallback', async () => {
    const frontend = new FakeFrontendWs();
    attachTtsStream(frontend, {
      getSettings: () => ({ ...DEFAULT_SPEECH_SETTINGS, provider: 'doubao' }),
      getApiKey: () => 'fake-key',
      warnOnce: vi.fn(),
      recordCloudFailure: vi.fn(),
      recordCloudSuccess: vi.fn(),
      isEngineAllowed: () => false,
    });
    frontend.recvClient({ t: 'start', turnId: 't-quota' });
    await flush();
    expect(frontend.texts).toEqual([
      { t: 'fallback', turnId: 't-quota', reason: 'quota-exhausted', message: '豆包云端朗读额度已用完' },
    ]);
  });
});

describe('旧版 SpeechSettings 兼容迁移与新字段校验', () => {
  it('从旧版 state.json（仅 provider/voice/speed/hotwords）迁移并补齐新默认值', () => {
    const dir = makeTempDir();
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        workspaces: [],
        current: null,
        unread: {},
        speech: {
          provider: 'doubao',
          voice: 'custom_2_voice',
          speed: 1.3,
          hotwords: ['Cosyee'],
        },
      }),
    );

    const store = stores.track(new StateStore(stateFile));
    expect(store.getSpeechSettings()).toEqual({
      provider: 'doubao',
      edgeEnabled: true,
      edgeVoice: DEFAULT_SPEECH_EDGE_VOICE,
      voice3: DEFAULT_SPEECH_VOICE3,
      voice: 'custom_2_voice',
      speed: 1.3,
      hotwords: ['Cosyee'],
      pronunciation: [],
      endSilenceMs: 3000,
      billing: 'free-only',
      monthlyCapYuan: 30,
    });
  });

  it('校验 pronunciation / endSilenceMs（500-5000）/ billing / monthlyCapYuan', () => {
    const s = sanitizeSpeechSettings({
      voice3: 'custom_3_voice',
      pronunciation: [
        { word: 'Cosyee', say: 'co see' },
        { word: 'bad/slash', say: 'ignored' },
        { word: 'Cosyee', say: 'dup' },
      ],
      endSilenceMs: 1800,
      billing: 'allow-paid',
      monthlyCapYuan: 50,
    });
    expect(s.voice3).toBe('custom_3_voice');
    expect(s.pronunciation).toEqual([{ word: 'Cosyee', say: 'co see' }]);
    expect(s.endSilenceMs).toBe(1800);
    expect(s.billing).toBe('allow-paid');
    expect(s.monthlyCapYuan).toBe(50);

    // 越界值回落默认
    const invalid = sanitizeSpeechSettings({
      endSilenceMs: 100,
      billing: 'invalid' as never,
      monthlyCapYuan: -5,
    });
    expect(invalid.endSilenceMs).toBe(3000);
    expect(invalid.billing).toBe('free-only');
    expect(invalid.monthlyCapYuan).toBe(30);
  });
});
