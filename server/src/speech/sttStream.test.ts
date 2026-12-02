import { EventEmitter } from 'node:events';
import { DEFAULT_SPEECH_SETTINGS, type SpeechSettings } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import {
  COMP_NONE,
  DOUBAO_STT_CHUNK_BYTES,
  FLAG_LAST_NO_SEQ,
  FLAG_NEG_SEQ_LAST,
  FLAG_POS_SEQ,
  FRAME_VERSION_HEADER,
  MSG_AUDIO_ONLY_REQ,
  MSG_ERROR_RES,
  MSG_FULL_CLIENT_REQ,
  MSG_FULL_SERVER_RES,
  SER_JSON,
  type DoubaoWebSocketLike,
} from './doubao.js';
import type { FrontendWebSocketLike } from './stream.js';
import {
  DOUBAO_STT_CODE_IDLE_TIMEOUT,
  UtteranceTracker,
  attachSttStream,
  type SttStreamServerMsg,
} from './sttStream.js';

class FakeDoubaoWs extends EventEmitter implements DoubaoWebSocketLike {
  sent: Buffer[] = [];
  closed = false;

  send(data: Buffer): void {
    this.sent.push(Buffer.from(data));
  }

  close(): void {
    this.closed = true;
  }
}

class FakeFrontendWs extends EventEmitter implements FrontendWebSocketLike {
  readyState: number = WebSocket.OPEN;
  sent: Array<string | Buffer> = [];
  closed = false;

  send(data: string | Buffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }

  jsonMessages(): SttStreamServerMsg[] {
    return this.sent
      .filter((x): x is string => typeof x === 'string')
      .map((s) => JSON.parse(s) as SttStreamServerMsg);
  }

  receiveJson(msg: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(msg), 'utf8'), false);
  }

  receiveBinary(buf: Buffer): void {
    this.emit('message', buf, true);
  }
}

function encodeServerRes(payload: Record<string, unknown>, opts: { seq?: number; isLast?: boolean } = {}): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const flags = opts.isLast ? FLAG_NEG_SEQ_LAST : FLAG_POS_SEQ;
  const seq = opts.seq ?? (opts.isLast ? -1 : 1);
  const buf = Buffer.alloc(12 + body.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = (MSG_FULL_SERVER_RES << 4) | flags;
  buf[2] = (SER_JSON << 4) | COMP_NONE;
  buf[3] = 0x00;
  buf.writeInt32BE(seq, 4);
  buf.writeUInt32BE(body.length, 8);
  body.copy(buf, 12);
  return buf;
}

function encodeErrorFrame(code: number, message: string): Buffer {
  const body = Buffer.from(JSON.stringify({ message }), 'utf8');
  const buf = Buffer.alloc(12 + body.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = MSG_ERROR_RES << 4;
  buf[2] = (SER_JSON << 4) | COMP_NONE;
  buf[3] = 0x00;
  buf.writeUInt32BE(code, 4);
  buf.writeUInt32BE(body.length, 8);
  body.copy(buf, 12);
  return buf;
}

function makeDeps(overrides: {
  settings?: Partial<SpeechSettings>;
  apiKey?: string | null;
  isAsrAllowed?: () => boolean;
  recordUsage?: (seconds: number) => void;
  createWebSocket?: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
  paceMs?: number;
} = {}) {
  const settings: SpeechSettings = { ...DEFAULT_SPEECH_SETTINGS, ...(overrides.settings ?? {}) };
  return {
    getSettings: () => settings,
    getApiKey: () => (overrides.apiKey === undefined ? 'test-key' : overrides.apiKey),
    warnOnce: vi.fn(),
    recordCloudFailure: vi.fn(),
    recordCloudSuccess: vi.fn(),
    isAsrAllowed: overrides.isAsrAllowed,
    recordUsage: overrides.recordUsage,
    createWebSocket: overrides.createWebSocket,
    paceMs: overrides.paceMs,
  };
}

describe('UtteranceTracker', () => {
  it('按 start_time 覆盖二遍识别结果，不追加重复文本', () => {
    const tracker = new UtteranceTracker();

    const u1 = tracker.apply({
      result: {
        text: '你好世',
        utterances: [{ text: '你好世', start_time: 0, end_time: 500, definite: false }],
      },
    });
    expect(u1).toEqual({
      fullText: '你好世',
      definiteText: '',
      partialChanged: true,
      definiteChanged: false,
    });

    const u2 = tracker.apply({
      result: {
        text: '你好世界',
        utterances: [{ text: '你好世界', start_time: 0, end_time: 900, definite: true }],
      },
    });
    expect(u2).toEqual({
      fullText: '你好世界',
      definiteText: '你好世界',
      partialChanged: true,
      definiteChanged: true,
    });

    // 二遍识别修正同一分句（start_time=0），应覆盖而非拼接成「你好世界你好，世界。」
    const u3 = tracker.apply({
      result: {
        text: '你好，世界。',
        utterances: [{ text: '你好，世界。', start_time: 0, end_time: 900, definite: true }],
      },
    });
    expect(u3.fullText).toBe('你好，世界。');
    expect(u3.definiteText).toBe('你好，世界。');
    expect(u3.definiteChanged).toBe(true);

    // 第二句开始（start_time=1200）
    const u4 = tracker.apply({
      result: {
        text: '你好，世界。帮我跑测试',
        utterances: [
          { text: '你好，世界。', start_time: 0, end_time: 900, definite: true },
          { text: '帮我跑测试', start_time: 1200, end_time: 2100, definite: false },
        ],
      },
    });
    expect(u4.fullText).toBe('你好，世界。帮我跑测试');
    expect(u4.definiteText).toBe('你好，世界。');
    expect(u4.partialChanged).toBe(true);
    expect(u4.definiteChanged).toBe(false);
  });
});

describe('attachSttStream', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('发送 full client request（含 show_utterances/end_window_size/enable_nonstream/热词）、按 200ms 节奏分包并记录 asr 用量', () => {
    vi.useFakeTimers();
    const fe = new FakeFrontendWs();
    let doubaoWs: FakeDoubaoWs | null = null;
    const recordUsage = vi.fn();

    attachSttStream(
      fe,
      makeDeps({
        settings: { hotwords: ['Cosyee'] },
        recordUsage,
        paceMs: 200,
        createWebSocket: () => {
          doubaoWs = new FakeDoubaoWs();
          return doubaoWs;
        },
      }),
    );

    fe.receiveJson({ t: 'start', rate: 16000 });
    expect(doubaoWs).not.toBeNull();

    // 模拟建连成功
    doubaoWs!.emit('open');
    expect(fe.jsonMessages()).toEqual([{ t: 'ready' }]);
    expect(doubaoWs!.sent.length).toBe(1);

    // 校验 full client request
    const fullFrame = doubaoWs!.sent[0]!;
    expect((fullFrame[1]! >> 4) & 0x0f).toBe(MSG_FULL_CLIENT_REQ);
    const fullLen = fullFrame.readUInt32BE(4);
    const fullJson = JSON.parse(fullFrame.subarray(8, 8 + fullLen).toString('utf8')) as {
      request: Record<string, unknown>;
    };
    expect(fullJson.request.show_utterances).toBe(true);
    expect(fullJson.request.end_window_size).toBe(800);
    expect(fullJson.request.force_to_speech_time).toBe(1000);
    expect(fullJson.request.result_type).toBe('full');
    expect(fullJson.request.enable_nonstream).toBe(true);
    expect(fullJson.request.corpus).toBeDefined();

    // 一次性推入 2.5 包（16000 字节 = 0.5 秒）：应按 200ms 节奏先发第 1 包，200ms 后发第 2 包
    fe.receiveBinary(Buffer.alloc(DOUBAO_STT_CHUNK_BYTES * 2 + 3200, 1));
    expect(doubaoWs!.sent.length).toBe(2); // full + chunk1
    expect((doubaoWs!.sent[1]![1]! >> 4) & 0x0f).toBe(MSG_AUDIO_ONLY_REQ);
    expect(doubaoWs!.sent[1]![1]! & 0x0f).toBe(0);
    expect(doubaoWs!.sent[1]!.readUInt32BE(4)).toBe(DOUBAO_STT_CHUNK_BYTES);

    vi.advanceTimersByTime(199);
    expect(doubaoWs!.sent.length).toBe(2);
    vi.advanceTimersByTime(1);
    expect(doubaoWs!.sent.length).toBe(3); // chunk2

    // 服务端返回 partial 与 definite
    doubaoWs!.emit(
      'message',
      encodeServerRes({
        result: {
          text: '测试一下',
          utterances: [{ text: '测试一下', start_time: 0, definite: true }],
        },
      }) as RawData,
    );
    expect(fe.jsonMessages().slice(1)).toEqual([
      { t: 'partial', text: '测试一下', definiteText: '测试一下' },
      { t: 'definite', text: '测试一下', definiteText: '测试一下' },
    ]);

    // 前端发 end，200ms 后发剩余 3200 字节并带 flags=0b0010
    fe.receiveJson({ t: 'end' });
    vi.advanceTimersByTime(200);
    expect(doubaoWs!.sent.length).toBe(4);
    const lastFrame = doubaoWs!.sent[3]!;
    expect((lastFrame[1]! >> 4) & 0x0f).toBe(MSG_AUDIO_ONLY_REQ);
    expect(lastFrame[1]! & 0x0f).toBe(FLAG_LAST_NO_SEQ);
    expect(lastFrame.readUInt32BE(4)).toBe(3200);

    // 服务端返回最后一包
    doubaoWs!.emit(
      'message',
      encodeServerRes(
        {
          result: {
            text: '测试一下。',
            utterances: [{ text: '测试一下。', start_time: 0, definite: true }],
          },
        },
        { isLast: true },
      ) as RawData,
    );

    const msgs = fe.jsonMessages();
    expect(msgs[msgs.length - 1]).toEqual({ t: 'final', text: '测试一下。' });
    expect(doubaoWs!.closed).toBe(true);
    // 16000 字节 / 32000 B/s = 0.5 秒
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith(0.5);
  });

  it('provider=local / 无 Key / 额度停用时返回 fallback，不建上游连接', () => {
    const createWebSocket = vi.fn();

    const feLocal = new FakeFrontendWs();
    attachSttStream(feLocal, makeDeps({ settings: { provider: 'local' }, createWebSocket }));
    feLocal.receiveJson({ t: 'start' });
    expect(feLocal.jsonMessages()[0]).toMatchObject({ t: 'fallback', reason: 'provider-local' });

    const feNoKey = new FakeFrontendWs();
    attachSttStream(feNoKey, makeDeps({ apiKey: null, createWebSocket }));
    feNoKey.receiveJson({ t: 'start' });
    expect(feNoKey.jsonMessages()[0]).toMatchObject({ t: 'fallback', reason: 'no-key' });

    const feQuota = new FakeFrontendWs();
    attachSttStream(feQuota, makeDeps({ isAsrAllowed: () => false, createWebSocket }));
    feQuota.receiveJson({ t: 'start' });
    expect(feQuota.jsonMessages()[0]).toMatchObject({ t: 'fallback', reason: 'quota-asr' });

    expect(createWebSocket).not.toHaveBeenCalled();
  });

  it('豆包返回 45000081 超时错误帧时映射为 fallback 并记录已送音频用量', () => {
    const fe = new FakeFrontendWs();
    let doubaoWs: FakeDoubaoWs | null = null;
    const recordUsage = vi.fn();
    const deps = makeDeps({
      recordUsage,
      paceMs: 0,
      createWebSocket: () => {
        doubaoWs = new FakeDoubaoWs();
        return doubaoWs;
      },
    });

    attachSttStream(fe, deps);
    fe.receiveJson({ t: 'start' });
    doubaoWs!.emit('open');
    fe.receiveBinary(Buffer.alloc(DOUBAO_STT_CHUNK_BYTES, 2)); // 0.2s

    doubaoWs!.emit('message', encodeErrorFrame(DOUBAO_STT_CODE_IDLE_TIMEOUT, 'idle timeout') as RawData);

    const msgs = fe.jsonMessages();
    expect(msgs[msgs.length - 1]).toMatchObject({
      t: 'fallback',
      reason: `code:${DOUBAO_STT_CODE_IDLE_TIMEOUT}`,
    });
    expect(deps.recordCloudFailure).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith(0.2);
  });
});
