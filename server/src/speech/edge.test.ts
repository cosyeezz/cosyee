import EventEmitter from 'node:events';
import https from 'node:https';
import { getProxyRuntime, setProxyRuntime } from '../proxy/runtime.js';
import { describe, expect, it, vi } from 'vitest';
import {
  EDGE_OUTPUT_FORMAT,
  EdgeError,
  EdgeSpeech,
  type EdgeWebSocketLike,
  applyPronunciation,
  buildEdgeSsml,
  escapeXml,
  formatEdgeVoiceName,
  generateSecMsGecV2,
  parseEdgeBinaryFrame,
  parseEdgeTextFrame,
  removeIncompatibleChars,
  speedToEdgeRate,
  splitEscapedByUtf8Bytes,
} from './edge.js';

class FakeEdgeWs extends EventEmitter implements EdgeWebSocketLike {
  sent: string[] = [];
  closed = false;
  terminated = false;

  send(data: string | Buffer): void {
    this.sent.push(typeof data === 'string' ? data : data.toString('utf8'));
  }

  close(): void {
    this.closed = true;
  }

  terminate(): void {
    this.terminated = true;
  }

  emitOpen(): void {
    this.emit('open');
  }

  emitText(headers: Record<string, string>, body = ''): void {
    const head = Object.entries(headers)
      .map(([k, v]) => `${k}:${v}`)
      .join('\r\n');
    this.emit('message', `${head}\r\n\r\n${body}`, false);
  }

  emitBinary(headers: Record<string, string>, payload: Buffer): void {
    const headStr = Object.entries(headers)
      .map(([k, v]) => `${k}:${v}`)
      .join('\r\n') + '\r\n';
    const headBuf = Buffer.from(headStr, 'utf8');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(headBuf.length, 0);
    this.emit('message', Buffer.concat([lenBuf, headBuf, payload]), true);
  }
}

describe('generateSecMsGecV2', () => {
  it('三个官方测试向量完全吻合', () => {
    expect(generateSecMsGecV2(1700000000)).toBe(
      '2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2',
    );
    expect(generateSecMsGecV2(1765000000.5)).toBe(
      'B538F7BBB3CD8361-E46801D7149FAB338E06D8EE425515989069F4E177D2D6E7B0E7B586BD9F1D86',
    );
    expect(generateSecMsGecV2(1796900000)).toBe(
      '37D2611C3F035A53-7780AF2C51DE6AC53DEB8E0F7959F4E9585BCC74396A19E504BDE5EA386CB68B',
    );
  });
});

describe('Edge 帧解析、SSML 转义与文本工具', () => {
  it('解析文本帧与二进制音频帧', () => {
    const t = parseEdgeTextFrame('X-RequestId:abc\r\nPath:turn.end\r\n\r\n{}');
    expect(t.headers['X-RequestId']).toBe('abc');
    expect(t.headers.Path).toBe('turn.end');
    expect(t.body).toBe('{}');

    const head = Buffer.from('X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n', 'utf8');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(head.length, 0);
    const payload = Buffer.from([0xff, 0xf3, 0x44, 0xc4]);
    const b = parseEdgeBinaryFrame(Buffer.concat([len, head, payload]));
    expect(b.headers.Path).toBe('audio');
    expect(b.headers['Content-Type']).toBe('audio/mpeg');
    expect(b.audio.equals(payload)).toBe(true);

    expect(() => parseEdgeBinaryFrame(Buffer.from([0x00]))).toThrow(EdgeError);
    expect(() => parseEdgeBinaryFrame(Buffer.from([0x00, 0x99, 0x01]))).toThrow(EdgeError);
  });

  it('XML 转义、控制字符清理、发音词典与 SSML 构造', () => {
    expect(escapeXml(`a & b < c > "d" 'e'`)).toBe('a &amp; b &lt; c &gt; &quot;d&quot; &apos;e&apos;');
    expect(removeIncompatibleChars('hi\x0b\x00there\nok')).toBe('hi  there\nok');
    expect(
      applyPronunciation('GitHub 上的 TypeScript 和 Script', [
        { word: 'Script', say: '脚本' },
        { word: 'TypeScript', say: 'TS' },
        { word: 'GitHub', say: '吉特哈布' },
      ]),
    ).toBe('吉特哈布 上的 TS 和 脚本');

    expect(formatEdgeVoiceName('zh-CN-XiaoxiaoNeural')).toBe(
      'Microsoft Server Speech Text to Speech Voice (zh-CN, XiaoxiaoNeural)',
    );
    expect(formatEdgeVoiceName('zh-CN-liaoning-XiaobeiNeural')).toBe(
      'Microsoft Server Speech Text to Speech Voice (zh-CN-liaoning, XiaobeiNeural)',
    );
    expect(speedToEdgeRate(1.0)).toBe('+0%');
    expect(speedToEdgeRate(1.25)).toBe('+25%');
    expect(speedToEdgeRate(0.5)).toBe('-50%');
    expect(speedToEdgeRate(3.0)).toBe('+100%');

    const ssml = buildEdgeSsml('a &amp; b', 'zh-CN-XiaoxiaoNeural', 1.2);
    expect(ssml).toContain("name='Microsoft Server Speech Text to Speech Voice (zh-CN, XiaoxiaoNeural)'");
    expect(ssml).toContain("rate='+20%'");
    expect(ssml).toContain('a &amp; b');
  });

  it('超长文本按 UTF-8 字节安全切分且不截断 XML 实体', () => {
    const chunks = splitEscapedByUtf8Bytes('你好世界 &amp; hello world', 12);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(12);
      expect(c).not.toMatch(/&[^;]*$/);
    }
  });
});

it('Edge WS 按运行时阻断、经网关或直连', async () => {
  const prev = getProxyRuntime();
  const request = vi.spyOn(https, 'request').mockImplementation(() => { throw new Error('stop'); });
  const speak = () => new EdgeSpeech().synthesizeMp3('hello', { voice: 'zh-CN-XiaoxiaoNeural', speed: 1 });
  try {
    setProxyRuntime({ mode: 'system', gatewayPort: null, directDomains: ['bing.com'] });
    await expect(speak()).rejects.toThrow('网关');
    expect(request).not.toHaveBeenCalled();
    setProxyRuntime({ gatewayPort: 12345 });
    await expect(speak()).rejects.toThrow('stop');
    expect(request.mock.calls[0]?.[0]).toMatchObject({ agent: { proxy: { port: '12345' } } });
    setProxyRuntime({ mode: 'off' });
    await expect(speak()).rejects.toThrow('stop');
    expect(request.mock.calls[1]?.[0]).toMatchObject({ agent: false });
  } finally {
    request.mockRestore();
    setProxyRuntime(prev);
  }
});

describe('EdgeSpeech 合成流程（注入假 WebSocket）', () => {
  it('成功发送 speech.config 与 ssml，拼接多帧 MP3 并在 turn.end 返回', async () => {
    const urls: string[] = [];
    const headersList: Record<string, string>[] = [];
    const sockets: FakeEdgeWs[] = [];

    const edge = new EdgeSpeech({
      nowSec: () => 1700000000,
      createWebSocket: (url, headers) => {
        urls.push(url);
        headersList.push(headers);
        const ws = new FakeEdgeWs();
        sockets.push(ws);
        queueMicrotask(() => {
          ws.emitOpen();
          ws.emitText({ Path: 'turn.start' });
          ws.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0xff, 0xf3, 0x01]));
          ws.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0x02, 0x03]));
          ws.emitBinary({ Path: 'audio' }, Buffer.alloc(0));
          ws.emitText({ Path: 'turn.end' });
        });
        return ws;
      },
    });

    const mp3 = await edge.synthesizeMp3('a < b', { voice: 'zh-CN-XiaoxiaoNeural', speed: 1.1 });
    expect(mp3.equals(Buffer.from([0xff, 0xf3, 0x01, 0x02, 0x03]))).toBe(true);
    expect(urls[0]).toContain(
      'Sec-MS-GEC=2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2',
    );
    expect(headersList[0]!.Cookie).toMatch(/^muid=[0-9A-F]{32};$/);
    expect(sockets[0]!.sent).toHaveLength(2);
    expect(sockets[0]!.sent[0]).toContain(`"outputFormat":"${EDGE_OUTPUT_FORMAT}"`);
    expect(sockets[0]!.sent[1]).toContain('a &lt; b');
    expect(sockets[0]!.sent[1]).toContain("rate='+10%'");
  });

  it('握手 403 带 Date 响应头时校正时钟偏差并重试一次成功', async () => {
    let attempt = 0;
    const urls: string[] = [];
    const edge = new EdgeSpeech({
      nowSec: () => 1700000000,
      createWebSocket: (url) => {
        attempt++;
        urls.push(url);
        const ws = new FakeEdgeWs();
        queueMicrotask(() => {
          if (attempt === 1) {
            // 服务端时间比本地快 600 秒
            const serverDate = new Date((1700000000 + 600) * 1000).toUTCString();
            ws.emit('unexpected-response', {}, { statusCode: 403, headers: { date: serverDate } });
          } else {
            ws.emitOpen();
            ws.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0xff, 0xf3, 0xaa]));
            ws.emitText({ Path: 'turn.end' });
          }
        });
        return ws;
      },
    });

    const mp3 = await edge.synthesizeMp3('你好', { voice: 'zh-CN-XiaoxiaoNeural' });
    expect(attempt).toBe(2);
    expect(mp3.equals(Buffer.from([0xff, 0xf3, 0xaa]))).toBe(true);
    expect(Math.round(edge.getClockSkewSec())).toBe(600);
    expect(urls[1]).not.toBe(urls[0]);
  });

  it('超时重试一次后仍超时：恰好 2 次连接后抛出可读中文 EdgeError 并终止连接', async () => {
    const sockets: FakeEdgeWs[] = [];
    const edge = new EdgeSpeech({
      timeoutMs: 30,
      createWebSocket: () => {
        const ws = new FakeEdgeWs();
        sockets.push(ws);
        return ws;
      },
    });

    await expect(edge.synthesizeMp3('你好', { voice: 'zh-CN-XiaoxiaoNeural' })).rejects.toThrow(/超时/);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.terminated).toBe(true);
    expect(sockets[1]!.terminated).toBe(true);
  });

  it('第一次超时、第二次成功时自动重试并返回音频，共 2 次连接', async () => {
    let attempts = 0;
    const sockets: FakeEdgeWs[] = [];
    const edge = new EdgeSpeech({
      timeoutMs: 30,
      createWebSocket: () => {
        attempts++;
        const ws = new FakeEdgeWs();
        sockets.push(ws);
        if (attempts === 2) {
          queueMicrotask(() => {
            ws.emitOpen();
            ws.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0xff, 0xf3, 0xbb]));
            ws.emitText({ Path: 'turn.end' });
          });
        }
        return ws;
      },
    });

    const mp3 = await edge.synthesizeMp3('你好', { voice: 'zh-CN-XiaoxiaoNeural' });
    expect(attempts).toBe(2);
    expect(sockets[0]!.terminated).toBe(true);
    expect(mp3.equals(Buffer.from([0xff, 0xf3, 0xbb]))).toBe(true);
  });

  it('持续有进展时总耗时超过超时值也不算超时，不重试', async () => {
    let attempts = 0;
    const edge = new EdgeSpeech({
      timeoutMs: 200,
      createWebSocket: () => {
        attempts++;
        const ws = new FakeEdgeWs();
        const audio = () => ws.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0x01]));
        // 每步间隔 100ms（< 200ms），总耗时约 500ms（> 200ms）
        const steps = [() => ws.emitOpen(), audio, audio, audio, () => ws.emitText({ Path: 'turn.end' })];
        steps.forEach((step, i) => setTimeout(step, 100 * (i + 1)));
        return ws;
      },
    });

    const mp3 = await edge.synthesizeMp3('你好', { voice: 'zh-CN-XiaoxiaoNeural' });
    expect(mp3).toHaveLength(3);
    expect(attempts).toBe(1);
  });

  it('非超时错误不重试，仅建立 1 次连接', async () => {
    let attempts = 0;
    const edge = new EdgeSpeech({
      createWebSocket: () => {
        attempts++;
        const ws = new FakeEdgeWs();
        queueMicrotask(() => {
          ws.emit('error', new Error('ECONNRESET'));
        });
        return ws;
      },
    });

    await expect(edge.synthesizeMp3('你好', { voice: 'zh-CN-XiaoxiaoNeural' })).rejects.toThrow(/连接异常/);
    expect(attempts).toBe(1);
  });

  it('两段同时请求串行排队，第二个连接在第一个结束后创建；前一个失败后队列继续', async () => {
    const sockets: FakeEdgeWs[] = [];
    const events: string[] = [];
    const edge = new EdgeSpeech({
      createWebSocket: () => {
        const idx = sockets.length;
        events.push(`create:${idx}`);
        const ws = new FakeEdgeWs();
        sockets.push(ws);
        return ws;
      },
    });

    const p1 = edge.synthesizeMp3('第一段', { voice: 'zh-CN-XiaoxiaoNeural' });
    const p2 = edge.synthesizeMp3('第二段', { voice: 'zh-CN-XiaoxiaoNeural' });

    // p1 已建立连接，p2 仍在排队未创建连接
    expect(sockets).toHaveLength(1);

    // p1 失败，队列应继续跑 p2
    events.push('fail:0');
    sockets[0]!.emit('error', new Error('boom'));
    await expect(p1).rejects.toThrow(/boom/);

    // p2 此时已建立第二个连接
    expect(sockets).toHaveLength(2);
    expect(events).toEqual(['create:0', 'fail:0', 'create:1']);

    sockets[1]!.emitOpen();
    sockets[1]!.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0xff, 0xf3, 0x22]));
    sockets[1]!.emitText({ Path: 'turn.end' });

    const out2 = await p2;
    expect(out2.equals(Buffer.from([0xff, 0xf3, 0x22]))).toBe(true);
  });

  it('预取排队时正式请求优先执行，且预取的 background 变为 false 后能提前', async () => {
    const sockets: FakeEdgeWs[] = [];
    const order: string[] = [];
    const edge = new EdgeSpeech({
      createWebSocket: () => {
        const ws = new FakeEdgeWs();
        sockets.push(ws);
        return ws;
      },
    });

    const finishWs = (ws: FakeEdgeWs, byte: number) => {
      ws.emitOpen();
      ws.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0xff, 0xf3, byte]));
      ws.emitText({ Path: 'turn.end' });
    };

    // 0 号占位运行
    const p0 = edge.synthesizeMp3('占位段', { voice: 'zh-CN-XiaoxiaoNeural' });
    let bg2 = true;
    // 依次入队：预取1、预取2、正式请求
    const pBg1 = edge
      .synthesizeMp3('预取一', { voice: 'zh-CN-XiaoxiaoNeural', background: () => true })
      .then((b) => {
        order.push('bg1');
        return b;
      });
    const pBg2 = edge
      .synthesizeMp3('预取二', { voice: 'zh-CN-XiaoxiaoNeural', background: () => bg2 })
      .then((b) => {
        order.push('bg2');
        return b;
      });
    const pFg = edge.synthesizeMp3('正式段', { voice: 'zh-CN-XiaoxiaoNeural' }).then((b) => {
      order.push('fg');
      return b;
    });

    expect(sockets).toHaveLength(1);
    finishWs(sockets[0]!, 0x00);
    await p0;

    // 队列里 fg 是唯一非 background，必须先于 bg1、bg2 执行
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.sent).toHaveLength(0);
    finishWs(sockets[1]!, 0x01);
    expect(sockets[1]!.sent[1]).toContain('正式段');

    // 在 fg 完成前将 bg2 提升为非 background，下一轮应先跑 bg2 再跑 bg1
    bg2 = false;
    await pFg;

    expect(sockets).toHaveLength(3);
    finishWs(sockets[2]!, 0x02);
    expect(sockets[2]!.sent[1]).toContain('预取二');
    await pBg2;

    expect(sockets).toHaveLength(4);
    finishWs(sockets[3]!, 0x03);
    expect(sockets[3]!.sent[1]).toContain('预取一');
    await pBg1;

    expect(order).toEqual(['fg', 'bg2', 'bg1']);
  });

  it('turn.end 前提前关闭抛出 EdgeError', async () => {
    const edgeNoAudio = new EdgeSpeech({
      createWebSocket: () => {
        const ws = new FakeEdgeWs();
        queueMicrotask(() => {
          ws.emitOpen();
          ws.emit('close', 1007, Buffer.alloc(0));
        });
        return ws;
      },
    });
    await expect(edgeNoAudio.synthesizeMp3('你好', { voice: 'zh-CN-XiaoxiaoNeural' })).rejects.toThrow(
      /返回音频前关闭/,
    );

    const edgePartial = new EdgeSpeech({
      createWebSocket: () => {
        const ws = new FakeEdgeWs();
        queueMicrotask(() => {
          ws.emitOpen();
          ws.emitBinary({ Path: 'audio', 'Content-Type': 'audio/mpeg' }, Buffer.from([0xff, 0xf3]));
          ws.emit('close', 1006, Buffer.alloc(0));
        });
        return ws;
      },
    });
    await expect(edgePartial.synthesizeMp3('你好', { voice: 'zh-CN-XiaoxiaoNeural' })).rejects.toThrow(
      /音频不完整/,
    );
  });
});
