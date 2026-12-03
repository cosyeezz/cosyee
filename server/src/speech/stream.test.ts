import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import zlib from 'node:zlib';
import { DEFAULT_SPEECH_SETTINGS } from '@cosyee/shared';
import { describe, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import {
  COMP_GZIP,
  COMP_NONE,
  DOUBAO_TTS_RESOURCE_ID,
  DOUBAO_TTS_SAMPLE_RATE,
  type DoubaoWebSocketLike,
  FRAME_VERSION_HEADER,
  MSG_ERROR_RES,
  MSG_FULL_SERVER_RES,
  SER_JSON,
  SER_RAW,
} from './doubao.js';
import { Speech } from './index.js';
import {
  attachTtsStream,
  decodeBidiServerFrame,
  DoubaoBidiTtsClient,
  encodeBidiEventFrame,
  EVENT_CANCEL_SESSION,
  EVENT_CONNECTION_FAILED,
  EVENT_CONNECTION_FINISHED,
  EVENT_CONNECTION_STARTED,
  EVENT_FINISH_CONNECTION,
  EVENT_FINISH_SESSION,
  EVENT_SESSION_CANCELED,
  EVENT_SESSION_FAILED,
  EVENT_SESSION_FINISHED,
  EVENT_SESSION_STARTED,
  EVENT_START_CONNECTION,
  EVENT_START_SESSION,
  EVENT_TASK_REQUEST,
  EVENT_TTS_RESPONSE,
  FLAG_WITH_EVENT,
  type FrontendWebSocketLike,
  MSG_AUDIO_ONLY_RES,
} from './stream.js';
import { IncrementalSpeechCleaner, speakable, speechText } from './text.js';

/** 构造模拟豆包服务端事件帧 */
function buildServerEventFrame(
  event: number,
  payload: Record<string, unknown>,
  opts: { id?: string; gzip?: boolean } = {},
): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const body = opts.gzip ? zlib.gzipSync(jsonBytes) : jsonBytes;
  const idBytes = opts.id !== undefined ? Buffer.from(opts.id, 'utf8') : null;
  const buf = Buffer.alloc(4 + 4 + (idBytes ? 4 + idBytes.length : 0) + 4 + body.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = (MSG_FULL_SERVER_RES << 4) | FLAG_WITH_EVENT;
  buf[2] = (SER_JSON << 4) | (opts.gzip ? COMP_GZIP : COMP_NONE);
  buf[3] = 0x00;
  let off = 4;
  buf.writeInt32BE(event, off);
  off += 4;
  if (idBytes) {
    buf.writeUInt32BE(idBytes.length, off);
    off += 4;
    idBytes.copy(buf, off);
    off += idBytes.length;
  }
  buf.writeUInt32BE(body.length, off);
  off += 4;
  body.copy(buf, off);
  return buf;
}

/** 构造模拟豆包服务端音频帧（message type = 0b1011） */
function buildServerAudioFrame(sessionId: string, pcm: Buffer, event = EVENT_TTS_RESPONSE): Buffer {
  const sidBytes = Buffer.from(sessionId, 'utf8');
  const buf = Buffer.alloc(4 + 4 + 4 + sidBytes.length + 4 + pcm.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = (MSG_AUDIO_ONLY_RES << 4) | FLAG_WITH_EVENT;
  buf[2] = (SER_RAW << 4) | COMP_NONE;
  buf[3] = 0x00;
  let off = 4;
  buf.writeInt32BE(event, off);
  off += 4;
  buf.writeUInt32BE(sidBytes.length, off);
  off += 4;
  sidBytes.copy(buf, off);
  off += sidBytes.length;
  buf.writeUInt32BE(pcm.length, off);
  off += 4;
  pcm.copy(buf, off);
  return buf;
}

/** 构造模拟豆包服务端错误帧（message type = 0b1111） */
function buildServerErrorFrame(code: number, bodyText: string, gzip = false): Buffer {
  const raw = Buffer.from(bodyText, 'utf8');
  const body = gzip ? zlib.gzipSync(raw) : raw;
  const buf = Buffer.alloc(12 + body.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = MSG_ERROR_RES << 4;
  buf[2] = (SER_JSON << 4) | (gzip ? COMP_GZIP : COMP_NONE);
  buf[3] = 0x00;
  buf.writeUInt32BE(code, 4);
  buf.writeUInt32BE(body.length, 8);
  body.copy(buf, 12);
  return buf;
}

/** 解码客户端发出的二进制帧（用于断言客户端发送内容） */
function inspectClientFrame(buf: Buffer): {
  header: number[];
  event: number;
  sessionId?: string;
  payload: Record<string, unknown>;
} {
  const header = [buf[0]!, buf[1]!, buf[2]!, buf[3]!];
  const event = buf.readInt32BE(4);
  let off = 8;
  let sessionId: string | undefined;
  if (event !== EVENT_START_CONNECTION && event !== EVENT_FINISH_CONNECTION) {
    const sidLen = buf.readUInt32BE(off);
    off += 4;
    sessionId = buf.subarray(off, off + sidLen).toString('utf8');
    off += sidLen;
  }
  const payloadLen = buf.readUInt32BE(off);
  off += 4;
  const payload = JSON.parse(buf.subarray(off, off + payloadLen).toString('utf8')) as Record<string, unknown>;
  return { header, event, ...(sessionId !== undefined ? { sessionId } : {}), payload };
}

class FakeDoubaoWs extends EventEmitter implements DoubaoWebSocketLike {
  readonly sent: Buffer[] = [];
  closed = false;

  send(data: Buffer): void {
    this.sent.push(Buffer.from(data));
  }
  close(): void {
    this.closed = true;
  }
  emitUpgrade(logid: string): void {
    this.emit('upgrade', { headers: { 'x-tt-logid': logid } } as unknown as IncomingMessage);
  }
  emitOpen(): void {
    this.emit('open');
  }
  emitFrame(buf: Buffer): void {
    this.emit('message', buf);
  }
}

class FakeFrontendWs extends EventEmitter implements FrontendWebSocketLike {
  readyState: number = WebSocket.OPEN;
  readonly texts: Array<Record<string, unknown>> = [];
  readonly binaries: Buffer[] = [];
  closed = false;

  send(data: string | Buffer): void {
    if (typeof data === 'string') {
      this.texts.push(JSON.parse(data) as Record<string, unknown>);
    } else {
      this.binaries.push(Buffer.from(data));
    }
  }
  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }
  recvClient(msg: Record<string, unknown>): void {
    this.emit('message', Buffer.from(JSON.stringify(msg), 'utf8') as RawData);
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('豆包双向流式 TTS 二进制帧编解码', () => {
  it('编码连接类事件（StartConnection / FinishConnection）不带 session_id', () => {
    const frame = encodeBidiEventFrame(EVENT_START_CONNECTION, {});
    expect([...frame.subarray(0, 4)]).toEqual([0x11, 0x14, 0x10, 0x00]);
    const parsed = inspectClientFrame(frame);
    expect(parsed.event).toBe(EVENT_START_CONNECTION);
    expect(parsed.sessionId).toBeUndefined();
    expect(parsed.payload).toEqual({});

    // 即使误传 sessionId，连接类事件也不写入 session_id
    const fin = encodeBidiEventFrame(EVENT_FINISH_CONNECTION, {}, 'ignored-sid');
    expect(inspectClientFrame(fin).sessionId).toBeUndefined();
  });

  it('编码会话类事件（StartSession / TaskRequest / FinishSession / CancelSession）带 uint32 session_id', () => {
    const sid = 'sess-abc-123';
    const frame = encodeBidiEventFrame(
      EVENT_TASK_REQUEST,
      { namespace: 'BidirectionalTTS', req_params: { text: '你好' } },
      sid,
    );
    expect([...frame.subarray(0, 4)]).toEqual([0x11, 0x14, 0x10, 0x00]);
    const parsed = inspectClientFrame(frame);
    expect(parsed.event).toBe(EVENT_TASK_REQUEST);
    expect(parsed.sessionId).toBe(sid);
    expect(parsed.payload).toEqual({ namespace: 'BidirectionalTTS', req_params: { text: '你好' } });
  });

  it('解码服务端连接类事件（含 connect_id 与省略 connect_id 两种形式）', () => {
    const started = decodeBidiServerFrame(
      buildServerEventFrame(EVENT_CONNECTION_STARTED, { ok: true }, { id: 'conn-1' }),
    );
    expect(started).toEqual({
      kind: 'event',
      event: EVENT_CONNECTION_STARTED,
      connectId: 'conn-1',
      payload: { ok: true },
    });

    const failedNoId = decodeBidiServerFrame(
      buildServerEventFrame(EVENT_CONNECTION_FAILED, { status_code: 403, message: 'forbidden' }),
    );
    expect(failedNoId).toEqual({
      kind: 'event',
      event: EVENT_CONNECTION_FAILED,
      payload: { status_code: 403, message: 'forbidden' },
    });

    const finished = decodeBidiServerFrame(
      buildServerEventFrame(EVENT_CONNECTION_FINISHED, {}, { id: 'conn-1', gzip: true }),
    );
    expect(finished).toEqual({
      kind: 'event',
      event: EVENT_CONNECTION_FINISHED,
      connectId: 'conn-1',
      payload: {},
    });
  });

  it('解码服务端会话事件、音频帧（0b1011）与错误帧（0b1111）', () => {
    const sessStarted = decodeBidiServerFrame(
      buildServerEventFrame(EVENT_SESSION_STARTED, {}, { id: 's-1' }),
    );
    expect(sessStarted).toEqual({
      kind: 'event',
      event: EVENT_SESSION_STARTED,
      sessionId: 's-1',
      payload: {},
    });

    const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    const audio = decodeBidiServerFrame(buildServerAudioFrame('s-1', pcm));
    expect(audio).toEqual({
      kind: 'audio',
      event: EVENT_TTS_RESPONSE,
      sessionId: 's-1',
      audio: pcm,
    });

    const errJson = decodeBidiServerFrame(
      buildServerErrorFrame(45000001, JSON.stringify({ message: 'quota exceeded' }), true),
    );
    expect(errJson).toEqual({ kind: 'error', code: 45000001, message: 'quota exceeded' });

    const errPlain = decodeBidiServerFrame(buildServerErrorFrame(500, 'internal error'));
    expect(errPlain).toEqual({ kind: 'error', code: 500, message: 'internal error' });
  });

  it('截断帧抛出 DoubaoError', () => {
    expect(() => decodeBidiServerFrame(Buffer.from([0x11, 0x94]))).toThrow();
    expect(() => decodeBidiServerFrame(Buffer.from([0x11, 0xf0, 0x10, 0x00, 0, 0]))).toThrow();
  });
});

describe('IncrementalSpeechCleaner 增量清洗', () => {
  function runIncremental(md: string, chunkSizes: number[]): string[] {
    const cleaner = new IncrementalSpeechCleaner();
    const emitted: string[] = [];
    let pos = 0;
    let idx = 0;
    while (pos < md.length) {
      const size = chunkSizes[idx % chunkSizes.length]!;
      idx++;
      const out = cleaner.push(md.slice(pos, pos + size));
      if (out) emitted.push(out);
      pos += size;
    }
    const tail = cleaner.flush();
    if (tail) emitted.push(tail);
    return emitted;
  }

  function fullExpected(md: string): string {
    return speechText(md)
      .split('\n')
      .map((line) => speakable(line))
      .join('\n');
  }

  it('普通段落低延迟边到边出，不必等到换行', () => {
    const cleaner = new IncrementalSpeechCleaner();
    const a = cleaner.push('我已经把代码');
    const b = cleaner.push('推到 GitHub 了。');
    const c = cleaner.flush();
    expect(a).toBe('我已经把代码');
    expect(b).toBe('推到 GitHub 了。');
    expect(c).toBe('');
  });

  it('未闭合的代码围栏、表格、链接、行内代码不会提前送出', () => {
    const cleaner = new IncrementalSpeechCleaner();
    // 链接未闭合时不吐出
    expect(cleaner.push('请看 [Cosyee 文档]')).toBe('请看 ');
    expect(cleaner.push('(https://example.com')).toBe('');
    expect(cleaner.push('/guide) 即可。')).toBe('Cosyee 文档 即可。');

    // 代码围栏跨块不吐代码内容，只输出一次「代码略。」
    expect(cleaner.push('\n``')).toBe('');
    expect(cleaner.push('`ts\nconst secret = 123;\n')).toBe('\n代码略。');
    expect(cleaner.push('console.log(secret);\n``')).toBe('');
    expect(cleaner.push('`\n完了。')).toBe('\n完了。');
    expect(cleaner.flush()).toBe('');
  });

  it('按 1 字、3 字、随机 3~8 字切片清洗复杂 Markdown 与整段清洗一致', () => {
    const md = [
      '## 改动说明',
      '',
      '1. 更新了 `useState` 状态管理，成功率提升到 87.5%。',
      '2. 查看 [server/src/http.ts](file:///F:/Cosyee/server/src/http.ts) 和 **TypeScript** 类型定义。',
      '3. 参考 https://github.com/cosyee/demo，以及 F:/Cosyee/server/src/speech/stream.ts 文件。',
      '',
      '```ts',
      'export const x = 1;',
      '```',
      '',
      '| 字段 | 说明 |',
      '| --- | --- |',
      '| format | pcm |',
      '',
      '---',
      '> 注意：直接用 `JSON` 格式即可；保持 `snake_case` 不变。',
    ].join('\n');

    const expected = fullExpected(md);
    for (const pattern of [[1], [3], [3, 7, 4, 8, 5, 6]]) {
      const joined = runIncremental(md, pattern).join('');
      expect(joined).toBe(expected);
    }
  });

  it('百分比数字跨块边界（87.5 + %）正确转为「百分之87.5」', () => {
    const cleaner = new IncrementalSpeechCleaner();
    const out1 = cleaner.push('完成度 87.5');
    const out2 = cleaner.push('% 左右');
    const out3 = cleaner.flush();
    expect(out1 + out2 + out3).toBe('完成度 百分之87.5 左右');
  });

  it('连续代码围栏只保留一个「代码略。」', () => {
    const md = '```js\na()\n```\n\n~~~py\nb()\n~~~\n结束了。';
    expect(runIncremental(md, [4, 5, 3]).join('')).toBe('代码略。\n结束了。');
  });
});

describe('DoubaoBidiTtsClient 生命周期与串行会话控制', () => {
  it('握手带鉴权头并记录 logid；SessionStarted 前的文本自动排队并按序发送', async () => {
    let fakeWs!: FakeDoubaoWs;
    let capturedHeaders: Record<string, string> = {};
    const client = new DoubaoBidiTtsClient({
      apiKey: 'secret-test-key',
      createWebSocket: (_url, headers) => {
        capturedHeaders = headers;
        fakeWs = new FakeDoubaoWs();
        return fakeWs;
      },
    });

    const connP = client.connect();
    fakeWs.emitUpgrade('logid-bidi-001');
    fakeWs.emitOpen();
    expect(inspectClientFrame(fakeWs.sent[0]!).event).toBe(EVENT_START_CONNECTION);
    fakeWs.emitFrame(buildServerEventFrame(EVENT_CONNECTION_STARTED, {}, { id: 'conn-1' }));
    await connP;

    expect(capturedHeaders['X-Api-Key']).toBe('secret-test-key');
    expect(capturedHeaders['X-Api-Resource-Id']).toBe(DOUBAO_TTS_RESOURCE_ID);
    expect(capturedHeaders['X-Api-Connect-Id']).toBeTruthy();
    expect(client.logid).toBe('logid-bidi-001');

    const audioChunks: Buffer[] = [];
    const onDone = vi.fn();
    const onError = vi.fn();
    const sid = await client.startSession({
      voice: 'zh_female_shuangkuaisisi_uranus_bigtts',
      speed: 1.2,
      sectionId: 'call-sec-1',
      onAudio: (b) => audioChunks.push(b),
      onDone,
      onError,
    });

    const startFrame = inspectClientFrame(fakeWs.sent[1]!);
    expect(startFrame.event).toBe(EVENT_START_SESSION);
    expect(startFrame.sessionId).toBe(sid);
    expect((startFrame.payload.req_params as Record<string, unknown>).speaker).toBe(
      'zh_female_shuangkuaisisi_uranus_bigtts',
    );
    const additions = JSON.parse(
      String((startFrame.payload.req_params as Record<string, unknown>).additions),
    ) as Record<string, unknown>;
    expect(additions).toEqual({ explicit_language: 'zh-cn', section_id: 'call-sec-1' });

    // SessionStarted 到达前发送增量文本与 finishSession：应先排队
    client.sendText('第一段');
    client.sendText('第二段');
    client.finishSession();
    expect(fakeWs.sent.length).toBe(2);

    // 收到 SessionStarted (150) 后立即冲刷 2 个 TaskRequest + 1 个 FinishSession
    fakeWs.emitFrame(buildServerEventFrame(EVENT_SESSION_STARTED, {}, { id: sid }));
    expect(fakeWs.sent.length).toBe(5);
    expect(inspectClientFrame(fakeWs.sent[2]!).event).toBe(EVENT_TASK_REQUEST);
    expect((inspectClientFrame(fakeWs.sent[2]!).payload.req_params as { text: string }).text).toBe('第一段');
    expect(inspectClientFrame(fakeWs.sent[3]!).event).toBe(EVENT_TASK_REQUEST);
    expect((inspectClientFrame(fakeWs.sent[3]!).payload.req_params as { text: string }).text).toBe('第二段');
    expect(inspectClientFrame(fakeWs.sent[4]!).event).toBe(EVENT_FINISH_SESSION);

    // 收到音频帧与 SessionFinished
    fakeWs.emitFrame(buildServerAudioFrame(sid, Buffer.from([10, 20, 30, 40])));
    fakeWs.emitFrame(buildServerEventFrame(EVENT_SESSION_FINISHED, {}, { id: sid }));
    expect(audioChunks).toEqual([Buffer.from([10, 20, 30, 40])]);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    client.close();
  });

  it('打断开启新一轮时先发 CancelSession 等 151/152 后再发下一轮 StartSession（绝不并发）', async () => {
    let fakeWs!: FakeDoubaoWs;
    const client = new DoubaoBidiTtsClient({
      apiKey: 'secret-test-key',
      createWebSocket: () => {
        fakeWs = new FakeDoubaoWs();
        return fakeWs;
      },
    });

    const connP = client.connect();
    fakeWs.emitOpen();
    fakeWs.emitFrame(buildServerEventFrame(EVENT_CONNECTION_STARTED, {}, { id: 'c1' }));
    await connP;

    const audio1: Buffer[] = [];
    const sid1 = await client.startSession({
      voice: 'v1',
      speed: 1.0,
      onAudio: (b) => audio1.push(b),
      onDone: vi.fn(),
      onError: vi.fn(),
    });
    fakeWs.emitFrame(buildServerEventFrame(EVENT_SESSION_STARTED, {}, { id: sid1 }));

    // 开启第二轮：此时应先发 CancelSession(sid1)，且尚未发第二轮 StartSession
    const start2P = client.startSession({
      voice: 'v1',
      speed: 1.0,
      onAudio: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    });
    await flush();
    const eventsBefore151 = fakeWs.sent.map((b) => inspectClientFrame(b).event);
    expect(eventsBefore151).toEqual([EVENT_START_CONNECTION, EVENT_START_SESSION, EVENT_CANCEL_SESSION]);

    // 取消过程中旧音频帧必须被丢弃
    fakeWs.emitFrame(buildServerAudioFrame(sid1, Buffer.from([1, 2])));
    expect(audio1).toHaveLength(0);

    // 服务端返回 SessionCanceled (151) 后，才发第二轮 StartSession
    fakeWs.emitFrame(buildServerEventFrame(EVENT_SESSION_CANCELED, {}, { id: sid1 }));
    const sid2 = await start2P;
    expect(sid2).not.toBe(sid1);
    const lastFrame = inspectClientFrame(fakeWs.sent[fakeWs.sent.length - 1]!);
    expect(lastFrame.event).toBe(EVENT_START_SESSION);
    expect(lastFrame.sessionId).toBe(sid2);

    client.close();
  });
});

describe('attachTtsStream 前端桥接与回退', () => {
  it('完整流式流程：start → ready → append 增量清洗 → 二进制 PCM → end → done', async () => {
    let fakeDoubao!: FakeDoubaoWs;
    const frontend = new FakeFrontendWs();
    const recordSuccess = vi.fn();

    attachTtsStream(frontend, {
      getSettings: () => ({ ...DEFAULT_SPEECH_SETTINGS, provider: 'doubao' }),
      getApiKey: () => 'fake-api-key',
      warnOnce: vi.fn(),
      recordCloudFailure: vi.fn(),
      recordCloudSuccess: recordSuccess,
      isEngineAllowed: (e) => e === 'tts2',
      createBidiClient: (apiKey) =>
        new DoubaoBidiTtsClient({
          apiKey,
          createWebSocket: () => {
            fakeDoubao = new FakeDoubaoWs();
            return fakeDoubao;
          },
        }),
    });

    frontend.recvClient({ t: 'start', turnId: 'turn-1', seq: 7, sectionId: 'call-1' });
    await flush();
    fakeDoubao.emitUpgrade('logid-xyz');
    fakeDoubao.emitOpen();
    fakeDoubao.emitFrame(buildServerEventFrame(EVENT_CONNECTION_STARTED, {}, { id: 'c1' }));
    await flush();

    expect(frontend.texts).toContainEqual({
      t: 'ready',
      turnId: 'turn-1',
      seq: 7,
      sampleRate: DOUBAO_TTS_SAMPLE_RATE,
      format: 'pcm_s16le',
      logid: 'logid-xyz',
    });

    const sid = inspectClientFrame(fakeDoubao.sent[1]!).sessionId!;
    fakeDoubao.emitFrame(buildServerEventFrame(EVENT_SESSION_STARTED, {}, { id: sid }));

    frontend.recvClient({ t: 'append', turnId: 'turn-1', text: '测试 **Type' });
    frontend.recvClient({ t: 'append', turnId: 'turn-1', text: 'Script** 好了。' });
    frontend.recvClient({ t: 'end', turnId: 'turn-1' });
    await flush();

    const taskTexts = fakeDoubao.sent
      .map(inspectClientFrame)
      .filter((f) => f.event === EVENT_TASK_REQUEST)
      .map((f) => (f.payload.req_params as { text: string }).text);
    expect(taskTexts.join('')).toBe('测试 TypeScript 好了。');
    expect(inspectClientFrame(fakeDoubao.sent[fakeDoubao.sent.length - 1]!).event).toBe(EVENT_FINISH_SESSION);

    fakeDoubao.emitFrame(buildServerAudioFrame(sid, Buffer.from([1, 2, 3, 4])));
    fakeDoubao.emitFrame(buildServerEventFrame(EVENT_SESSION_FINISHED, {}, { id: sid }));

    expect(frontend.binaries).toHaveLength(1);
    expect(frontend.binaries[0]!.readUInt32LE(0)).toBe(7);
    expect(frontend.binaries[0]!.subarray(4)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(recordSuccess).toHaveBeenCalled();
    expect(frontend.texts[frontend.texts.length - 1]).toEqual({ t: 'done', turnId: 'turn-1' });
  });

  it('provider=local 或无 Key 时直接回退（no-key 仅告警一次）', async () => {
    const warnings: string[] = [];
    const speech = new Speech({
      keyFile: 'F:/Cosyee/__nonexistent_doubao_key__.json',
      warn: (m) => warnings.push(m),
    });

    // 默认 provider='doubao' 但无 key
    const ws1 = new FakeFrontendWs();
    speech.attachStream(ws1);
    ws1.recvClient({ t: 'start', turnId: 't1' });
    ws1.recvClient({ t: 'start', turnId: 't2' });
    await flush();
    expect(ws1.texts).toEqual([
      { t: 'fallback', turnId: 't1', reason: 'no-key', message: '未配置豆包 API Key' },
      { t: 'fallback', turnId: 't2', reason: 'no-key', message: '未配置豆包 API Key' },
    ]);
    expect(warnings).toHaveLength(1);

    // 切到 local
    speech.updateSettings({ provider: 'local' });
    const ws2 = new FakeFrontendWs();
    speech.attachStream(ws2);
    ws2.recvClient({ t: 'start', turnId: 't3' });
    await flush();
    expect(ws2.texts).toEqual([
      { t: 'fallback', turnId: 't3', reason: 'provider-local', message: '当前使用本机语音' },
    ]);
  });

  it('会话尚未出声就失败时返回 fallback；取消时立刻停止转发音频并返回 canceled', async () => {
    let fakeDoubao!: FakeDoubaoWs;
    const frontend = new FakeFrontendWs();

    attachTtsStream(frontend, {
      getSettings: () => ({ ...DEFAULT_SPEECH_SETTINGS, provider: 'doubao' }),
      getApiKey: () => 'fake-api-key',
      warnOnce: vi.fn(),
      recordCloudFailure: vi.fn(),
      recordCloudSuccess: vi.fn(),
      isEngineAllowed: (e) => e === 'tts2',
      createBidiClient: (apiKey) =>
        new DoubaoBidiTtsClient({
          apiKey,
          createWebSocket: () => {
            fakeDoubao = new FakeDoubaoWs();
            return fakeDoubao;
          },
        }),
    });

    // 1. 首包前 SessionFailed → fallback
    frontend.recvClient({ t: 'start', turnId: 't-fail' });
    await flush();
    fakeDoubao.emitOpen();
    fakeDoubao.emitFrame(buildServerEventFrame(EVENT_CONNECTION_STARTED, {}, { id: 'c1' }));
    await flush();
    const sidFail = inspectClientFrame(fakeDoubao.sent[1]!).sessionId!;
    fakeDoubao.emitFrame(
      buildServerEventFrame(EVENT_SESSION_FAILED, { status_code: 500, message: 'boom' }, { id: sidFail }),
    );
    expect(frontend.texts.find((m) => m.t === 'fallback' && m.turnId === 't-fail')).toBeTruthy();

    // 2. cancel 立即停止音频转发
    frontend.recvClient({ t: 'start', turnId: 't-cancel' });
    await flush();
    const sidCancel = inspectClientFrame(fakeDoubao.sent[fakeDoubao.sent.length - 1]!).sessionId!;
    fakeDoubao.emitFrame(buildServerEventFrame(EVENT_SESSION_STARTED, {}, { id: sidCancel }));

    frontend.recvClient({ t: 'cancel', turnId: 't-cancel' });
    await flush();
    fakeDoubao.emitFrame(buildServerAudioFrame(sidCancel, Buffer.from([9, 9, 9, 9])));
    fakeDoubao.emitFrame(buildServerEventFrame(EVENT_SESSION_CANCELED, {}, { id: sidCancel }));
    await flush();

    expect(frontend.binaries).toHaveLength(0);
    expect(frontend.texts[frontend.texts.length - 1]).toEqual({ t: 'canceled', turnId: 't-cancel' });
  });

  it('handleStart 取消窗口内旧音频不下发，且新轮 PCM 带新 seq 头', async () => {
    const frontend = new FakeFrontendWs();
    let resolveCancel!: () => void;
    const onAudios: Array<(pcm: Buffer) => void> = [];
    const fakeClient = {
      logid: 'logid-win',
      startSession: vi.fn(async (p: { onAudio: (pcm: Buffer) => void; onDone: () => void; onError: (e: unknown) => void }) => {
        onAudios.push(p.onAudio);
        return `sid-${onAudios.length}`;
      }),
      sendText: vi.fn(),
      finishSession: vi.fn(),
      cancelSession: vi.fn(() => new Promise<void>((r) => { resolveCancel = r; })),
      close: vi.fn(),
    };

    attachTtsStream(frontend, {
      getSettings: () => ({ ...DEFAULT_SPEECH_SETTINGS, provider: 'doubao' }),
      getApiKey: () => 'fake-api-key',
      warnOnce: vi.fn(),
      recordCloudFailure: vi.fn(),
      recordCloudSuccess: vi.fn(),
      isEngineAllowed: (e) => e === 'tts3',
      createBidi3Client: () => fakeClient as unknown as never,
    });

    // 第一轮启动
    frontend.recvClient({ t: 'start', turnId: 'turn-1', seq: 1 });
    await flush();
    expect(onAudios).toHaveLength(1);

    // 开启第二轮：此时会先 await cancelSession（尚未 resolve）
    frontend.recvClient({ t: 'start', turnId: 'turn-2', seq: 2 });
    await flush();
    expect(fakeClient.cancelSession).toHaveBeenCalledTimes(1);

    // 取消窗口内旧会话回调吐出 PCM：必须被丢弃，绝不转发给前端
    onAudios[0]!(Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]));
    expect(frontend.binaries).toHaveLength(0);

    // 取消完成，第二轮启动并发出带 seq=2 头的 PCM
    resolveCancel();
    await flush();
    expect(onAudios).toHaveLength(2);
    onAudios[1]!(Buffer.from([1, 2, 3, 4]));
    expect(frontend.binaries).toHaveLength(1);
    expect(frontend.binaries[0]!.readUInt32LE(0)).toBe(2);
    expect(frontend.binaries[0]!.subarray(4)).toEqual(Buffer.from([1, 2, 3, 4]));
  });
});
