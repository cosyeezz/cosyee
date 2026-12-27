// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Socket } from './api';

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  close = vi.fn(() => { this.readyState = 3; });
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(raw: string) { this.sent.push(raw); }
  open() { this.readyState = 1; this.onopen?.(); }
  message(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  remoteClose() { this.readyState = 3; this.onclose?.(); }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('connect 幂等、保留并取消重连 timer，旧 socket 事件不干扰新实例', () => {
  const socket = new Socket();
  const reconnect = vi.fn();
  const messages: unknown[] = [];
  socket.onReconnect(reconnect);
  socket.on(m => messages.push(m));
  socket.connect();
  socket.connect();
  expect(FakeWebSocket.instances).toHaveLength(1);
  const first = FakeWebSocket.instances[0]!;
  first.open();
  expect(reconnect).not.toHaveBeenCalled();
  first.remoteClose();
  vi.advanceTimersByTime(299);
  expect(FakeWebSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(FakeWebSocket.instances).toHaveLength(2);
  const second = FakeWebSocket.instances[1]!;
  // 旧实例的 open/message/close 不能在重连后重新排 timer 或分发消息。
  first.onopen?.();
  first.onmessage?.({ data: JSON.stringify({ t: 'error', message: 'stale' }) });
  first.onclose?.();
  expect(messages).toEqual([]);
  second.open();
  expect(reconnect).toHaveBeenCalledTimes(1);
  second.message({ t: 'error', message: 'live' });
  expect(messages).toEqual([{ t: 'error', message: 'live' }]);
  vi.advanceTimersByTime(10_000);
  expect(FakeWebSocket.instances).toHaveLength(2);
  socket.close();
  expect(second.close).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(10_000);
  expect(FakeWebSocket.instances).toHaveLength(2);
});

it('断线期间按最终订阅集合重订一次，先重订再通知补拉，按序交付新连接的快照和增量', () => {
  const socket = new Socket();
  const sub = { t: 'subscribe', sessionId: 'a' } as const;
  const received: unknown[] = [];
  const off = socket.on(m => received.push(m));
  socket.connect();
  socket.send(sub);
  socket.send({ ...sub, sessionId: 'b' });
  const first = FakeWebSocket.instances[0]!;
  first.open();
  first.remoteClose();
  socket.send(sub);
  socket.send({ t: 'unsubscribe', sessionId: 'b' });
  vi.advanceTimersByTime(300);
  const next = FakeWebSocket.instances[1]!;
  socket.onReconnect(() => received.push(next.sent.slice()));
  next.open();
  const replay = { t: 'replay', sessionId: 'a', events: [{ id: 1 }], status: 'running' };
  const event = { t: 'event', sessionId: 'a', e: { id: 2 } };
  first.message(replay);
  next.message(replay);
  next.message(event);
  off();
  next.message(event);
  expect(received).toEqual([[JSON.stringify(sub)], replay, event]);
  socket.close();
});

it('手动 connect 清除等待中的重连 timer；独占 acquire 释放后停止重连，重复释放幂等', () => {
  const shared = new Socket();
  shared.connect();
  const first = FakeWebSocket.instances[0]!;
  first.open();
  first.remoteClose();
  shared.connect();
  expect(FakeWebSocket.instances).toHaveLength(2);
  vi.advanceTimersByTime(5_000);
  expect(FakeWebSocket.instances).toHaveLength(2);
  const second = FakeWebSocket.instances[1]!;
  second.open();
  const sharedRelease = shared.acquire();
  sharedRelease();
  expect(second.close).not.toHaveBeenCalled();

  const exclusive = new Socket();
  const release = exclusive.acquire();
  expect(FakeWebSocket.instances).toHaveLength(3);
  const third = FakeWebSocket.instances[2]!;
  third.open();
  third.remoteClose();
  release();
  release(); // 幂等
  vi.advanceTimersByTime(10_000);
  expect(FakeWebSocket.instances).toHaveLength(3);
});

it('close 取消 timer 并让旧 socket 的延迟 close 不再重连', () => {
  const socket = new Socket();
  socket.connect();
  const first = FakeWebSocket.instances[0]!;
  first.open();
  first.remoteClose();
  socket.connect();
  const second = FakeWebSocket.instances[1]!;
  second.open();
  socket.close();
  second.remoteClose();
  vi.advanceTimersByTime(10_000);
  expect(FakeWebSocket.instances).toHaveLength(2);
});
