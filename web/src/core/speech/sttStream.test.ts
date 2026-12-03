import { describe, expect, it, vi } from 'vitest';
import {
  buildSttContext,
  chunksDurationSeconds,
  computeSttEndCapMs,
  computeSttFinalWaitMs,
  startSession,
} from './sttStream';

class FakeBrowserWs {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  binaryType = '';
  sent: Array<string | ArrayBuffer> = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  triggerOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  triggerJson(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
  }
}

describe('sttStream 前端客户端与辅助函数', () => {
  it('start 消息携带 context，收到 flushed 触发 onFlushed 回调', () => {
    let ws!: FakeBrowserWs;
    const onFlushed = vi.fn();
    const onFinal = vi.fn();

    const sess = startSession(
      { onFlushed, onFinal },
      {
        rate: 16000,
        context: ['最近回复', '最近提问'],
        createWebSocket: () => {
          ws = new FakeBrowserWs();
          return ws as unknown as WebSocket;
        },
      },
    );
    expect(sess).not.toBeNull();
    ws.triggerOpen();

    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      t: 'start',
      rate: 16000,
      context: ['最近回复', '最近提问'],
    });

    sess!.end();
    ws.triggerJson({ t: 'flushed' });
    expect(onFlushed).toHaveBeenCalledTimes(1);

    ws.triggerJson({ t: 'final', text: '完整文本' });
    expect(onFinal).toHaveBeenCalledWith('完整文本');
  });

  it('buildSttContext 提取最近 3 轮对话（从新到旧）并截断总长至 800 字', () => {
    const turns = [
      { userText: '第1轮问', answer: '第1轮答' },
      { userText: '第2轮问', answer: '第2轮答' },
      { userText: '第3轮问', answer: '第3轮答' },
      { userText: '第4轮问', answer: '第4轮答' },
    ];
    expect(buildSttContext(turns)).toEqual([
      '第4轮答',
      '第4轮问',
      '第3轮答',
      '第3轮问',
      '第2轮答',
      '第2轮问',
    ]);

    const longTurns = [{ userText: 'A'.repeat(600), answer: 'B'.repeat(500) }];
    const ctx = buildSttContext(longTurns);
    expect(ctx.reduce((n, s) => n + s.length, 0)).toBe(800);
    expect(ctx[0]).toBe('B'.repeat(500));
    expect(ctx[1]).toBe('A'.repeat(300));
  });

  it('超时计算与音频时长对齐', () => {
    expect(chunksDurationSeconds([new Float32Array(16000), new Float32Array(16000)], 16000)).toBe(2);
    expect(computeSttFinalWaitMs(2)).toBe(13_000);
    expect(computeSttFinalWaitMs(20)).toBe(21_000);
    expect(computeSttEndCapMs(2)).toBe(40_000);
    expect(computeSttEndCapMs(20)).toBe(48_000);
  });
});
