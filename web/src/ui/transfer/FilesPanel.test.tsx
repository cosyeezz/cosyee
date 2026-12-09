// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TransferState, TransferTarget } from '@cosyee/shared';
import FilesPanel, { formatSize, receiverText, receiverOptions } from './FilesPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
const flush = async () => { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); };
const button = (text: string) => {
  const b = [...document.body.querySelectorAll('button')].find((x) => x.textContent?.includes(text));
  if (!b) throw new Error(`没有按钮：${text}`);
  return b;
};
const click = async (text: string) => {
  const b = button(text);
  await act(async () => { b.click(); });
  await flush();
};

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.unstubAllGlobals();
});

const targets: TransferTarget[] = [
  { ip: '100.64.0.3', name: 'phone', online: false, detail: 'last seen 7m0s ago' },
  { ip: '100.64.0.2', name: 'win', online: true, detail: '' },
];
const state: TransferState = {
  receiveDir: '/Users/x/Downloads/Cosyee', autoReceive: true, receiver: 'running', receiverError: null, local: true,
  history: [
    { id: 'r1', dir: 'in', name: '照片.jpg', size: 2048, peer: null, path: '/Users/x/Downloads/Cosyee/照片.jpg', at: new Date().toISOString(), ok: true },
    { id: 'r2', dir: 'out', name: 'a.txt', size: 1, peer: 'phone', path: null, at: new Date().toISOString(), ok: false, error: 'target is offline' },
  ],
};

function stub(st: TransferState = state) {
  const f = vi.fn(async (url: string, init?: RequestInit) => ({
    ok: true, status: 200,
    json: async () => (String(url).includes('/targets') ? targets : String(url).includes('/settings') ? { ...st, ...JSON.parse(String(init?.body)) } : st),
  }));
  vi.stubGlobal('fetch', f);
  return f;
}

/** 假 XHR：记下请求，手动触发进度与完成 */
class FakeXhr {
  static last: FakeXhr | null = null;
  url = '';
  body: unknown = null;
  status = 0;
  response: unknown = null;
  responseType = '';
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  aborted = false;
  open(_m: string, url: string) { this.url = url; }
  setRequestHeader() {}
  send(body: unknown) { this.body = body; FakeXhr.last = this; }
  abort() { this.aborted = true; this.onabort?.(); }
}

describe('FilesPanel 工具函数', () => {
  it('切换发送方后排除自身，只有从桌面发送时才加入服务器', () => {
    const a = { ips: [targets[1].ip], name: 'win' };
    const b = { ips: ['100.64.0.1'], name: 'server' };
    expect(receiverOptions(targets, b)).toEqual(targets);
    const desktopTargets = [...targets, { ...targets[1], ip: b.ips[0], name: b.name }];
    expect(receiverOptions(desktopTargets, a).map(t => t.name)).toEqual(['phone', 'server']);
  });
  it('文件大小与接收状态', () => {
    expect(formatSize(12)).toBe('12 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(300 * 1024 * 1024)).toBe('300 MB');
    expect(receiverText({ ...state, receiver: 'off' })).toBe('未开启自动接收');
    expect(receiverText({ ...state, receiver: 'error', receiverError: 'x' })).toBe('接收出错：x');
  });
});

describe('FilesPanel', () => {
  it('列出设备（默认选第一台在线的）、接收状态与记录', async () => {
    stub();
    mount(<FilesPanel open onClose={vi.fn()} />);
    await flush();
    const text = document.body.textContent!;
    expect(text).toContain('自动接收中 · /Users/x/Downloads/Cosyee');
    expect(document.body.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe('win');
    expect(text).toContain('拖入文件从 本机 发送到 win');
    expect(text).toContain('照片.jpg');
    expect(text).toContain('收到 · 2.0 KB');
    expect(text).toContain('发给 phone · 1 B');
    expect(text).toContain('target is offline');
  });

  it('选择文件后上传到所选设备，显示进度，可取消', async () => {
    stub();
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    mount(<FilesPanel open onClose={vi.fn()} />);
    await flush();
    const input = document.body.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['hello'], '报告.pdf');
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    const xhr = FakeXhr.last!;
    expect(xhr.url).toBe(`/api/transfer/send?target=100.64.0.2&name=${encodeURIComponent('报告.pdf')}&peer=win`);
    expect(xhr.body).toBe(file);
    await act(async () => { xhr.upload.onprogress!({ lengthComputable: true, loaded: 5, total: 10 }); });
    expect(document.body.querySelector<HTMLElement>('.cz-ft-bar > span')!.style.width).toBe('50%');
    await click('取消');
    expect(xhr.aborted).toBe(true);
    expect(document.body.querySelector('.cz-ft-job')).toBeNull();
  });

  it('本机可关自动接收；远程访问时不显示本机操作', async () => {
    const f = stub();
    mount(<FilesPanel open onClose={vi.fn()} />);
    await flush();
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
    await flush();
    const call = f.mock.calls.find(([u]) => String(u).includes('/api/transfer/settings'))!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ autoReceive: false });
    act(() => root?.unmount());
    host?.remove();

    stub({ ...state, local: false });
    mount(<FilesPanel open onClose={vi.fn()} />);
    await flush();
    expect(document.body.querySelector('[role="switch"]')).toBeNull();
    expect(() => button('修改')).toThrow();
    expect(document.body.textContent).toContain('只能在那台机器上修改');
  });
});
