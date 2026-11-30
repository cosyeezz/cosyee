// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPopoutPage, parseMessage, popoutInitialLink, popoutUrl, request } from './popout';

/** 两端互通的假 BroadcastChannel：postMessage 发给对端 */
function pair() {
  const make = () => {
    const ls = new Set<(e: MessageEvent) => void>();
    const ch = {
      peer: null as null | { emit: (d: unknown) => void },
      emit: (d: unknown) => ls.forEach((l) => l({ data: d } as MessageEvent)),
      addEventListener: (_: string, l: (e: MessageEvent) => void) => ls.add(l),
      removeEventListener: (_: string, l: (e: MessageEvent) => void) => ls.delete(l),
      postMessage: (d: unknown) => ch.peer?.emit(d),
      listeners: ls,
    };
    return ch;
  };
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b] as const;
}

afterEach(() => vi.useRealTimers());

describe('popout 地址', () => {
  it('同源的 /?browser=1，只带 http(s) 初始网址', () => {
    expect(popoutUrl(null, 'http://100.64.0.2:7878/some/path?x=1#h')).toBe('http://100.64.0.2:7878/?browser=1');
    expect(popoutUrl('https://example.com/a?b=1', 'http://h:1/')).toBe('http://h:1/?browser=1&open=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1');
    expect(popoutUrl('javascript:alert(1)', 'http://h:1/')).toBe('http://h:1/?browser=1');
  });
  it('识别独立窗口页面和初始网址', () => {
    expect(isPopoutPage('?browser=1')).toBe(true);
    expect(isPopoutPage('?browser=0')).toBe(false);
    expect(isPopoutPage('')).toBe(false);
    expect(popoutInitialLink('?browser=1&open=https%3A%2F%2Fa.com%2F')).toBe('https://a.com/');
    expect(popoutInitialLink('?browser=1&open=file%3A%2F%2F%2Fetc')).toBeNull();
  });
});

describe('parseMessage', () => {
  it('只认格式正确的消息', () => {
    expect(parseMessage({ type: 'hello' })).toEqual({ type: 'hello' });
    expect(parseMessage({ type: 'link', url: 'https://a.com/' })).toEqual({ type: 'link', url: 'https://a.com/' });
    expect(parseMessage({ type: 'link', url: 'javascript:1' })).toBeNull();
    expect(parseMessage({ type: 'pick', id: '1', text: 'x' })).toEqual({ type: 'pick', id: '1', text: 'x' });
    expect(parseMessage({ type: 'pick', id: 1, text: 'x' })).toBeNull();
    expect(parseMessage({ type: 'ack', id: '1', ok: 'yes' })).toBeNull();
    expect(parseMessage({ type: 'other' })).toBeNull();
    expect(parseMessage(null)).toBeNull();
    expect(parseMessage('hello')).toBeNull();
  });
});

describe('request', () => {
  it('收到对应 id 的 ack 就返回结果并移除监听', async () => {
    const [popup, main] = pair();
    main.addEventListener('message', (e: MessageEvent) => {
      const m = parseMessage(e.data);
      if (m?.type === 'pick') {
        main.postMessage({ type: 'ack', id: 'other', ok: true }); // 别人的回复不算
        main.postMessage({ type: 'ack', id: m.id, ok: m.text === 'el' });
      }
    });
    await expect(request(popup as unknown as BroadcastChannel, { type: 'pick', text: 'el' })).resolves.toBe(true);
    await expect(request(popup as unknown as BroadcastChannel, { type: 'pick', text: 'no' })).resolves.toBe(false);
    expect(popup.listeners.size).toBe(0);
  });
  it('没有主窗口回复时超时返回 false', async () => {
    vi.useFakeTimers();
    const [popup] = pair();
    const p = request(popup as unknown as BroadcastChannel, { type: 'dock' }, 1000);
    vi.advanceTimersByTime(1000);
    await expect(p).resolves.toBe(false);
    expect(popup.listeners.size).toBe(0);
  });
});
