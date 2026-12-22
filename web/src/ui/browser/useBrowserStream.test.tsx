// @vitest-environment jsdom
import { act, createRef, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useBrowserStream, type BrowserStream } from './useBrowserStream';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeWs {
  static OPEN = 1;
  static all: FakeWs[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(public url: string) {
    FakeWs.all.push(this);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  message(body: object) {
    this.onmessage?.({ data: JSON.stringify(body) });
  }
  frame(seq: number, data: string) {
    this.onmessage?.({ data: JSON.stringify({ type: 'frame', seq, data, metadata: { deviceWidth: 800, deviceHeight: 600 } }) });
  }
}

let hidden = false;
let pending: Array<() => void> = [];
const drawn: number[] = [];

beforeEach(() => {
  FakeWs.all = [];
  hidden = false;
  pending = [];
  drawn.length = 0;
  vi.stubGlobal('WebSocket', FakeWs);
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  // 解码挂起，直到测试手动放行：用来模拟「正在画」
  const realAtob = globalThis.atob;
  // 记录真正被解码（开始画）的帧
  vi.stubGlobal('atob', (s: string) => {
    drawn.push(Number(realAtob(s)));
    return realAtob(s);
  });
  vi.stubGlobal('createImageBitmap', () => new Promise((resolve) => {
    pending.push(() => resolve({ width: 800, height: 600, close() {} }));
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mount(view: 'full' | 'state') {
  const canvas: RefObject<HTMLCanvasElement> = createRef<HTMLCanvasElement>() as RefObject<HTMLCanvasElement>;
  (canvas as { current: HTMLCanvasElement }).current = document.createElement('canvas');
  const out: { current?: BrowserStream } = {};
  function Harness() {
    out.current = useBrowserStream(canvas, 'default', true, { view });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Harness />));
  return { ws: FakeWs.all.at(-1)!, out, unmount: () => act(() => root.unmount()) };
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

it('full：连上即报可见性，切后台/回来各报一次；卸载后不再监听', () => {
  const { ws, unmount } = mount('full');
  act(() => ws.open());
  expect(ws.sent).toContainEqual({ type: 'cast_visible', visible: true });
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  expect(ws.sent.filter((m) => m.type === 'cast_visible').map((m) => m.visible)).toEqual([true, false, true]);
  unmount();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(ws.sent.filter((m) => m.type === 'cast_visible')).toHaveLength(3);
});

it('state 视图不报可见性', () => {
  const { ws, unmount } = mount('state');
  act(() => ws.open());
  document.dispatchEvent(new Event('visibilitychange'));
  expect(ws.sent.some((m) => m.type === 'cast_visible')).toBe(false);
  unmount();
});

it('收帧立即 ack，正在画时只保留最新一帧', async () => {
  const { ws, unmount } = mount('full');
  act(() => ws.open());
  // data 是 base64：'MQ==' = '1'，'Mg==' = '2'，'Mw==' = '3'
  act(() => {
    ws.frame(1, 'MQ==');
    ws.frame(2, 'Mg==');
    ws.frame(3, 'Mw==');
  });
  expect(ws.sent.filter((m) => m.type === 'ack').map((m) => m.seq)).toEqual([1, 2, 3]);
  expect(pending).toHaveLength(1);
  pending.shift()!();
  await flush();
  expect(pending).toHaveLength(1); // 帧 2 被丢弃，直接画帧 3
  pending.shift()!();
  await flush();
  expect(drawn).toEqual([1, 3]);
  expect(pending).toHaveLength(0);
  unmount();
});

it('准备期间的状态缺字段时补默认值，收到页签列表后清掉进度', () => {
  const { ws, out, unmount } = mount('full');
  act(() => ws.open());
  act(() => ws.message({ type: 'cosyee_state', display: 'closed', progress: '正在下载浏览器' }));
  expect(out.current!.status).toEqual({
    display: 'closed', progress: '正在下载浏览器', viewing: null, paused: false, tabOwner: null, ai: { active: false },
  });
  act(() => ws.message({ type: 'cosyee_tabs', tabs: [] }));
  expect(out.current!.status?.progress).toBeUndefined();
  expect(out.current!.status?.display).toBe('closed');
  // 完整状态原样采用
  act(() => ws.message({ type: 'cosyee_state', display: 'headless', viewing: 't1', paused: true, tabOwner: 'user', ai: { active: true } }));
  expect(out.current!.status).toEqual({ display: 'headless', viewing: 't1', paused: true, tabOwner: 'user', ai: { active: true } });
  unmount();
});
