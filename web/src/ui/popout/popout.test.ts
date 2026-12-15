// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getPopoutPref,
  hasPanelWindowBridge,
  isValidPanelName,
  mailWindowRedirect,
  openPanelWindow,
  panelWindowPage,
  panelWindowUrl,
  parsePanelWindowMessage,
  popoutPrefKey,
  requestPanelWindow,
  setPopoutPref,
} from './popout';
import { vaultUnlockClient } from '../../core/vault/memoClient';
import { setVaultUnlockToken } from '../../core/vault/unlockToken';
import { hubWindowPayload, windowTarget } from '../vault/hub/windowTarget';
import { getPanelWindowEntry, panelWindowDefaultOpts } from './registry';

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

afterEach(() => {
  vi.restoreAllMocks();
  setVaultUnlockToken('');
  vi.useRealTimers();
  localStorage.removeItem(popoutPrefKey('mail'));
  delete window.__cosyeePanelWindow;
});

describe('panel popout 地址、校验与偏好', () => {
  it('校验面板名格式', () => {
    expect(isValidPanelName('mail')).toBe(true);
    expect(isValidPanelName('file-preview-2')).toBe(true);
    expect(isValidPanelName('')).toBe(false);
    expect(isValidPanelName('Mail')).toBe(false);
    expect(isValidPanelName('1mail')).toBe(false);
    expect(isValidPanelName('mail_box')).toBe(false);
  });

  it('生成同源 /?panel=<name> 并编码额外参数，忽略 panel 覆盖键', () => {
    expect(panelWindowUrl('mail', undefined, 'http://100.64.0.2:7878/some/path?x=1#h')).toBe(
      'http://100.64.0.2:7878/?panel=mail',
    );
    expect(panelWindowUrl('mail', { message: 'a1:1:1000', panel: 'evil', empty: '' }, 'http://h:7878/')).toBe(
      'http://h:7878/?panel=mail&message=a1%3A1%3A1000',
    );
  });

  it('识别独立窗口页面 ?panel=<name>', () => {
    expect(panelWindowPage('?panel=mail')).toBe('mail');
    expect(panelWindowPage('?panel=mail&message=a1')).toBe('mail');
    expect(panelWindowPage('?panel=BadName')).toBeNull();
    expect(panelWindowPage('?mail=1')).toBeNull();
    expect(panelWindowPage('')).toBeNull();
  });

  it('读写独立窗口偏好 cz-popout-<name>', () => {
    expect(getPopoutPref('mail')).toBe(false);
    setPopoutPref('mail', true);
    expect(localStorage.getItem('cz-popout-mail')).toBe('1');
    expect(getPopoutPref('mail')).toBe(true);
    setPopoutPref('mail', false);
    expect(localStorage.getItem('cz-popout-mail')).toBeNull();
    expect(getPopoutPref('mail')).toBe(false);
  });

  it('检测桌面桥存在性', () => {
    expect(hasPanelWindowBridge()).toBe(false);
    window.__cosyeePanelWindow = { open: async () => {}, close: async () => {} };
    expect(hasPanelWindowBridge()).toBe(true);
  });
});

describe('保险箱独立窗口', () => {
  it.each(['message', 'digest'])('邮件别名保留 %s 并复用 vault 窗口', async key => {
    const url = new URL(mailWindowRedirect(`?panel=mail&${key}=m%3A1`)!);
    expect(url.search).toBe(`?panel=vault&tab=mail&${key}=m%3A1`);
    expect(windowTarget(url.searchParams, 2)).toMatchObject({ tab: 'mail', seq: 2, [key + 'Id']: 'm:1' });
    expect(mailWindowRedirect(url.search)).toBeNull();
    const open = vi.fn();
    window.__cosyeePanelWindow = { open, close: vi.fn() };
    await openPanelWindow('mail', { query: { [key]: 'm:1' } });
    expect(open).toHaveBeenCalledWith('vault', { query: { tab: 'mail', [key]: 'm:1' } });
  });

  it('交接只发送一次性码和定位参数，失败或锁定仍可打开', async () => {
    const handoff = vi.spyOn(vaultUnlockClient, 'handoff');
    const target = { tab: 'otp', seq: 1, itemId: 'x' } as const;
    const query = { tab: 'otp', item: 'x' };
    expect(await hubWindowPayload(target)).toEqual({ query });
    expect(handoff).not.toHaveBeenCalled();
    setVaultUnlockToken('secret');
    handoff.mockResolvedValueOnce({ code: 'once' }).mockRejectedValueOnce(new Error());
    expect(await hubWindowPayload(target)).toEqual({ query, code: 'once' });
    expect(await hubWindowPayload(target)).toEqual({ query });
  });
});

describe('panel registry', () => {
  it('已登记 mail 并提供默认标题与尺寸', () => {
    const entry = getPanelWindowEntry('mail');
    expect(entry).not.toBeNull();
    expect(panelWindowDefaultOpts('mail', { query: { message: 'm1' } })).toEqual({
      title: '邮件',
      width: 1100,
      height: 780,
      minWidth: 480,
      minHeight: 360,
      query: { message: 'm1' },
    });
    expect(getPanelWindowEntry('__proto__')).toBeNull();
    expect(getPanelWindowEntry('unknown')).toBeNull();
  });
});

describe('parsePanelWindowMessage', () => {
  it('只认格式正确的消息', () => {
    expect(parsePanelWindowMessage({ type: 'hello' })).toEqual({ type: 'hello' });
    expect(parsePanelWindowMessage({ type: 'bye' })).toEqual({ type: 'bye' });
    expect(parsePanelWindowMessage({ type: 'ping' })).toEqual({ type: 'ping' });
    expect(parsePanelWindowMessage({ type: 'pong' })).toEqual({ type: 'pong' });
    expect(parsePanelWindowMessage({ type: 'host-bye' })).toEqual({ type: 'host-bye' });
    expect(parsePanelWindowMessage({ type: 'open', payload: { messageId: 'a1:1:10' } })).toEqual({
      type: 'open',
      payload: { messageId: 'a1:1:10' },
    });
    expect(parsePanelWindowMessage({ type: 'open' })).toEqual({ type: 'open' });
    expect(parsePanelWindowMessage({ type: 'open-browser', url: 'https://example.com/a', profile: 'work' })).toEqual({
      type: 'open-browser',
      url: 'https://example.com/a',
      profile: 'work',
    });
    expect(parsePanelWindowMessage({ type: 'open-browser', url: 'http://example.com/', profile: '' })).toEqual({
      type: 'open-browser',
      url: 'http://example.com/',
    });
    expect(parsePanelWindowMessage({ type: 'open-browser', url: 'javascript:alert(1)' })).toBeNull();
    expect(parsePanelWindowMessage({ type: 'open-browser' })).toBeNull();
    expect(parsePanelWindowMessage({ type: 'dock', id: '1' })).toEqual({ type: 'dock', id: '1' });
    expect(parsePanelWindowMessage({ type: 'close', id: '2' })).toEqual({ type: 'close', id: '2' });
    expect(parsePanelWindowMessage({ type: 'ack', id: '1', ok: true })).toEqual({ type: 'ack', id: '1', ok: true });
    expect(parsePanelWindowMessage({ type: 'ack', id: '1', ok: 'yes' })).toBeNull();
    expect(parsePanelWindowMessage({ type: 'other' })).toBeNull();
    expect(parsePanelWindowMessage(null)).toBeNull();
  });
});

describe('requestPanelWindow', () => {
  it('收到对应 id 的 ack 返回结果并移除监听', async () => {
    const [popup, main] = pair();
    main.addEventListener('message', (e: MessageEvent) => {
      const m = parsePanelWindowMessage(e.data);
      if (m?.type === 'dock' || m?.type === 'close') {
        main.postMessage({ type: 'ack', id: 'other', ok: false });
        main.postMessage({ type: 'ack', id: m.id, ok: true });
      }
    });
    await expect(requestPanelWindow(popup as unknown as BroadcastChannel, { type: 'dock' })).resolves.toBe(true);
    await expect(requestPanelWindow(popup as unknown as BroadcastChannel, { type: 'close' })).resolves.toBe(true);
    expect(popup.listeners.size).toBe(0);
  });

  it('超时未收到 ack 返回 false', async () => {
    vi.useFakeTimers();
    const [popup] = pair();
    const p = requestPanelWindow(popup as unknown as BroadcastChannel, { type: 'dock' }, 1000);
    vi.advanceTimersByTime(1000);
    await expect(p).resolves.toBe(false);
    expect(popup.listeners.size).toBe(0);
  });
});
