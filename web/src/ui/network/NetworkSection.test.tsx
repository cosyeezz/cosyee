// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOPOLOGY_ROUTES, type EngineVmStatus, type TopologyMemberInfo, type TopologyView } from '@cosyee/shared';

const reconnectListeners = new Set<() => void>();
const msgListeners = new Set<(msg: unknown) => void>();

vi.mock('../../core/api', () => ({
  socket: {
    on: (cb: (msg: unknown) => void) => {
      msgListeners.add(cb);
      return () => { msgListeners.delete(cb); };
    },
    onReconnect: (cb: () => void) => {
      reconnectListeners.add(cb);
      return () => { reconnectListeners.delete(cb); };
    },
  },
}));

import { NetworkSection } from './NetworkSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeView(vm: EngineVmStatus, opts?: { readOnly?: boolean; vmSessions?: number; members?: TopologyMemberInfo[]; version?: number }): TopologyView {
  return {
    machine: 'local',
    version: opts?.version ?? 1,
    readOnly: opts?.readOnly,
    vm, vmSessions: opts?.vmSessions,
    namespaces: [],
    nodes: [],
    subscriptions: [],
    members: opts?.members ?? [],
    importable: { nodes: 0, subscriptions: 0 },
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  reconnectListeners.clear();
  msgListeners.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const openFold = () => act(() => {
  host!.querySelector<HTMLButtonElement>('[aria-expanded]')!.click();
});

const btn = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);

describe('NetworkSection', () => {
  it('探测返回 404 时整块不渲染；卸载时中止在途探测', async () => {
    let probeSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      probeSignal = init?.signal ?? undefined;
      return Promise.resolve(jsonRes({ error: 'not found' }, 404));
    }));
    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    // 未探测完返回 null
    expect(host!.innerHTML).toBe('');
    await flush();
    expect(host!.innerHTML).toBe('');
    expect(probeSignal).toBeDefined();

    // 卸载中止在途探测
    let pendingSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      pendingSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }));
    act(() => root!.unmount());
    root = createRoot(host!);
    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    expect(pendingSignal?.aborted).toBe(false);
    act(() => root!.unmount());
    expect(pendingSignal?.aborted).toBe(true);
    root = null;
  });

  it('5xx 和网络错误不隐藏，显示读取失败并可重试', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ error: { message: '服务暂不可用' } }, 503)));
    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    await flush();
    expect(host!.querySelector('.cz-ctx__fold-text')?.textContent).toBe('读取失败');
    openFold();
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain('服务暂不可用');
    expect(btn('重试')).toBeTruthy();
    expect(btn('打开')).toBeTruthy();

    // 网络错误同样渲染
    act(() => root!.unmount());
    root = createRoot(host!);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    await flush();
    expect(host!.querySelector('.cz-ctx__fold-text')?.textContent).toBe('读取失败');
  });

  it('socket 重连时重新探测', async () => {
    let status = 404;
    const view = makeView({ kind: 'wsl2', state: 'running', version: '1.0.0' });
    vi.stubGlobal('fetch', vi.fn(async () => (status === 404 ? jsonRes({}, 404) : jsonRes(view))));
    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    await flush();
    expect(host!.innerHTML).toBe('');

    status = 200;
    await act(async () => {
      reconnectListeners.forEach((fn) => fn());
    });
    await flush();
    expect(host!.querySelector('.cz-ctx__fold-text')?.textContent).toBe('运行中');
  });

  it.each([
    ['运行中', makeView({ kind: 'wsl2', state: 'running', version: '1.0.0' }), true],
    ['已关闭', makeView({ kind: 'wsl2', state: 'stopped', version: '1.0.0' }), true],
    ['启动中', makeView({ kind: 'wsl2', state: 'starting', progress: 0.5 }), true],
    ['安装中 42%', makeView({ kind: 'wsl2', state: 'installing', progress: 0.42 }), true],
    ['启动失败', makeView({ kind: 'wsl2', state: 'fault', reason: '启动超时' }), false],
    ['未安装', makeView({ kind: 'wsl2', state: 'missing' }), false],
    ['网络只读', makeView({ kind: 'wsl2', state: 'stopped', version: '1.0.0' }, { readOnly: true }), false],
    ['需要重启电脑', makeView({ kind: 'wsl2', state: 'missing', needs: 'restart' }, { readOnly: true }), false],
    ['安装未完成', makeView({ kind: 'wsl2', state: 'stopped' }, { readOnly: true }), false],
    ['不可用', makeView({ kind: 'none', state: 'unsupported', reason: '不支持' }), false],
  ])('状态展示：%s', async (expectedText, view, expectSwitch) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(view)));
    const onOpen = vi.fn();
    act(() => root!.render(<NetworkSection onOpen={onOpen} />));
    await flush();
    expect(host!.querySelector('.cz-ctx__fold-text')?.textContent).toBe(expectedText);
    openFold();
    expect(!!host!.querySelector('[role="switch"]')).toBe(expectSwitch);
    const openButton = btn('打开')!;
    expect(openButton).toBeTruthy();
    act(() => openButton.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('没有虚拟机会话时直接关闭，进行中显示正在关闭且 aria-disabled 不丢焦点', async () => {
    const view = makeView(
      { kind: 'wsl2', state: 'running', version: '1.0.0' },
      {
        vmSessions: 0,
        members: [
          { member: { kind: 'account', type: 'claude', accountId: 'c1' }, label: 'Claude', groupLabel: 'Claude', namespaceId: null, active: 3 },
          { member: { kind: 'browser', profileId: 'default' }, label: '浏览器', groupLabel: '内置浏览器', namespaceId: null, active: 2 },
          { member: { kind: 'account', type: 'codex', accountId: 'x1' }, label: 'Codex', groupLabel: 'Codex', namespaceId: null, active: 0 },
        ],
      },
    );
    let resolveStop!: (r: Response) => void;
    const vmCalls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (String(url).includes(TOPOLOGY_ROUTES.vm)) {
        vmCalls.push(JSON.parse(String(init?.body ?? '{}')));
        return new Promise<Response>((resolve) => { resolveStop = resolve; });
      }
      return Promise.resolve(jsonRes(view));
    }));

    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    await flush();
    openFold();
    const sw = host!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => {
      sw.focus();
      sw.click();
    });
    // 不弹确认框，直接发起 stop
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(vmCalls).toEqual([{ action: 'stop' }]);
    expect(host!.querySelector('.cz-ctx__fold-text')?.textContent).toBe('正在关闭');
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    expect(sw.disabled).toBe(false);
    expect(document.activeElement).toBe(sw);

    // 进行中重复点击忽略
    act(() => { sw.click(); });
    expect(vmCalls).toHaveLength(1);

    await act(async () => {
      resolveStop(jsonRes({ kind: 'wsl2', state: 'stopped', version: '1.0.0' }));
    });
    await flush();
    expect(host!.querySelector('.cz-ctx__fold-text')?.textContent).toBe('已关闭');
  });

  it.each([
    [3, '关闭后，3 个正在用的会话会断开。'],
    [undefined, '关闭后，正在使用虚拟机的会话可能会断开。'],
  ] as const)('虚拟机会话数为 %s 时弹 alertdialog，取消为默认焦点，确认后才关闭', async (vmSessions, warning) => {
    const view = makeView(
      { kind: 'wsl2', state: 'running', version: '1.0.0' },
      {
        vmSessions,
        members: [
          { member: { kind: 'account', type: 'claude', accountId: 'x1' }, label: 'Claude', groupLabel: 'Claude', namespaceId: 'work', active: 2 },
          { member: { kind: 'account', type: 'pi', accountId: 'p1' }, label: 'Pi', groupLabel: 'Pi', namespaceId: 'work', active: 1 },
          { member: { kind: 'browser', profileId: 'default' }, label: '浏览器', groupLabel: '内置浏览器', namespaceId: null, active: 4 },
        ],
      },
    );
    const vmCalls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes(TOPOLOGY_ROUTES.vm)) {
        vmCalls.push(JSON.parse(String(init?.body ?? '{}')));
        return jsonRes({ kind: 'wsl2', state: 'stopped', version: '1.0.0' });
      }
      return jsonRes(view);
    }));

    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    await flush();
    openFold();
    const sw = host!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => { sw.click(); });

    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(warning);
    const cancelBtn = btn('取消')!;
    const confirmBtn = btn('关闭虚拟机')!;
    expect(document.activeElement).toBe(cancelBtn);
    expect(confirmBtn.className).toContain('ui-btn--danger');
    expect(vmCalls).toHaveLength(0);

    // 点取消不发请求
    act(() => { cancelBtn.click(); });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(vmCalls).toHaveLength(0);

    // 再点关闭并确认
    act(() => { sw.click(); });
    act(() => { btn('关闭虚拟机')!.click(); });
    await flush();
    expect(vmCalls).toEqual([{ action: 'stop' }]);
  });

  it('启动失败点重试调用 install，重试按钮消失后焦点移到打开按钮', async () => {
    const faultView = makeView({ kind: 'wsl2', state: 'fault', reason: '启动超时' }, { version: 1 });
    const vmCalls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes(TOPOLOGY_ROUTES.vm)) {
        vmCalls.push(JSON.parse(String(init?.body ?? '{}')));
        return jsonRes({ kind: 'wsl2', state: 'starting', progress: 0.3 });
      }
      return jsonRes(faultView);
    }));

    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    await flush();
    openFold();
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe('启动超时');
    const retryBtn = btn('重试')!;
    act(() => { retryBtn.focus(); });
    expect(document.activeElement).toBe(retryBtn);

    act(() => { retryBtn.click(); });
    await flush();
    expect(vmCalls).toEqual([{ action: 'install' }]);
    expect(btn('重试')).toBeUndefined();
    expect(document.activeElement).toBe(btn('打开'));
  });

  it('开关因状态切换消失时，焦点移到打开按钮', async () => {
    const runningView = makeView({ kind: 'wsl2', state: 'running', version: '1.0.0' }, { version: 1 });
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(runningView)));

    act(() => root!.render(<NetworkSection onOpen={vi.fn()} />));
    await flush();
    openFold();
    const sw = host!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => { sw.focus(); });
    expect(document.activeElement).toBe(sw);

    // 服务端推送变为 fault，开关消失
    act(() => {
      msgListeners.forEach((fn) => fn({
        t: 'engine.topology',
        view: makeView({ kind: 'wsl2', state: 'fault', reason: '异常退出' }, { version: 2 }),
      }));
    });
    expect(host!.querySelector('[role="switch"]')).toBeNull();
    expect(document.activeElement).toBe(btn('打开'));
  });
});
