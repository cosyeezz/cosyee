// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AndroidAvd, AndroidMirror, AndroidSdkInfo, AndroidState } from '@cosyee/shared';
import AndroidPanel, { detectAndroidPanelMode, type AndroidPanelClient } from './AndroidPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}

function rerender(el: React.ReactElement) {
  act(() => root!.render(el));
}

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

const findBtn = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);

function mkSdk(patch: Partial<AndroidSdkInfo> = {}): AndroidSdkInfo {
  return {
    root: '/sdk',
    installed: true,
    adb: '/sdk/adb',
    emulator: '/sdk/emulator',
    scrcpy: '/scrcpy',
    platformToolsVersion: '37.0.3',
    emulatorVersion: '37.3.10',
    systemImages: ['system-images/android-37.0/google_apis_playstore/arm64-v8a/'],
    accel: null,
    ...patch,
  };
}

function mkAvd(patch: Partial<AndroidAvd> = {}): AndroidAvd {
  return {
    name: 'Pixel8',
    device: 'pixel_8',
    api: 37,
    abi: 'arm64-v8a',
    width: 1080,
    height: 2400,
    running: false,
    booted: false,
    serial: null,
    phoneNumber: null,
    carrier: null,
    proxy: { enabled: false, url: 'http://127.0.0.1:7890' },
    pendingRestart: false,
    startedByCosyee: false,
    lastError: null,
    ...patch,
  };
}

function mkState(patch: Partial<AndroidState> = {}): AndroidState {
  return {
    machine: 'server-b',
    sdk: mkSdk(),
    avds: [mkAvd({ running: true, booted: true, serial: 'emulator-5554' })],
    backups: [],
    backupDir: '/backups',
    share: { enabled: false, reachable: true },
    presets: [{ id: 'pixel_8', name: 'Pixel 8', device: 'pixel_8', width: 1080, height: 2400, density: 420 }],
    carriers: [],
    busy: {},
    ...patch,
  };
}

function mkClient(overrides: Partial<AndroidPanelClient> = {}): AndroidPanelClient {
  return {
    androidState: vi.fn(async () => mkState()),
    androidLocalState: vi.fn(async () => mkState({ machine: 'local-a', sdk: mkSdk({ scrcpy: '/a/scrcpy' }) })),
    androidShareGrant: vi.fn(async () => ({ ok: true as const })),
    androidInstallLocalScrcpy: vi.fn(async () => ({}) as never),
    androidLocalLog: vi.fn(async () => ({ lines: [], next: 0 })),
    androidCreate: vi.fn(async () => ({ ok: true as const })),
    androidStart: vi.fn(async () => ({ ok: true as const })),
    androidStop: vi.fn(async () => ({ ok: true as const })),
    tailnetDevices: vi.fn(async () => ({ managed: false, tailnet: '', devices: [] })),
    androidRename: vi.fn(async () => ({ ok: true as const })),
    androidClone: vi.fn(async () => ({ ok: true as const })),
    androidBackup: vi.fn(async () => ({ ok: true as const })),
    androidRestore: vi.fn(async () => ({ ok: true as const })),
    androidSetPhone: vi.fn(async () => ({ ok: true as const })),
    androidSetCarrier: vi.fn(async () => ({ ok: true as const })),
    androidSetProxy: vi.fn(async () => ({ ok: true as const })),
    androidDelete: vi.fn(async () => ({ ok: true as const })),
    androidSms: vi.fn(async () => ({ ok: true as const })),
    androidOpen: vi.fn(async () => ({ ok: true as const })),
    androidScreenshotUrl: vi.fn((s) => `/shot/${s}`),
    androidInstallApk: vi.fn(async () => ({ ok: true as const })),
    androidSetShare: vi.fn(async () => ({ ok: true as const })),
    androidRemotes: vi.fn(async () => ({ remotes: [], adbVersion: '37.0.3' })),
    androidMirrors: vi.fn(async () => [] as AndroidMirror[]),
    androidMirror: vi.fn(async (machine, serial) => ({ id: 'mir-1', machine, serial, avd: 'Pixel8', startedAt: Date.now() })),
    androidStopMirror: vi.fn(async () => ({ ok: true as const })),
    components: vi.fn(async () => ({ list: [] })),
    updateComponent: vi.fn(async () => ({}) as never),
    installComponentPart: vi.fn(async () => ({}) as never),
    componentLog: vi.fn(async () => ({ lines: [], next: 0 })),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  delete window.__cosyeeLocalRemote;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AndroidPanel 模式分流与远程投屏', () => {
  it('detectAndroidPanelMode 正确识别三种模式', () => {
    vi.stubGlobal('location', new URL('http://127.0.0.1:7878/'));
    expect(detectAndroidPanelMode()).toBe('local');

    vi.stubGlobal('location', new URL('http://100.64.0.2:7878/'));
    expect(detectAndroidPanelMode()).toBe('remote-no-bridge');

    window.__cosyeeLocalRemote = { request: vi.fn() };
    expect(detectAndroidPanelMode()).toBe('remote-bridge');
  });

  it('本机全局代理（TUN）时代理行给出提示，开着模拟器代理时标红', async () => {
    const hostTun = { iface: 'singbox_tun', procs: ['sing-box'] };
    const client = mkClient({ androidState: vi.fn(async () => mkState({ hostTun })) });
    mount(<AndroidPanel open onClose={() => {}} client={client} mode="local" />);
    await flush();
    const expand = () => act(() => (document.querySelector('.cz-an-avd__main') as HTMLButtonElement).click());
    expand();
    const hintOf = () => [...document.querySelectorAll('.cz-tn-hint')].find((e) => e.textContent?.includes('全局代理'));
    expect(hintOf()?.textContent).toBe('本机已开全局代理（sing-box，网卡 singbox_tun），模拟器不用开代理。');
    expect(hintOf()?.classList.contains('is-bad')).toBe(false);
    act(() => root?.unmount());

    const on = mkClient({
      androidState: vi.fn(async () => mkState({ hostTun, avds: [mkAvd({ proxy: { enabled: true, url: 'http://127.0.0.1:10808' } })] })),
    });
    mount(<AndroidPanel open onClose={() => {}} client={on} mode="local" />);
    await flush();
    expand();
    expect(hintOf()?.textContent).toContain('开着模拟器代理会让 HTTPS 网页打不开，建议关掉');
    expect(hintOf()?.classList.contains('is-bad')).toBe(true);
  });

  it('没有全局代理时不显示提示', async () => {
    mount(<AndroidPanel open onClose={() => {}} client={mkClient()} mode="local" />);
    await flush();
    act(() => (document.querySelector('.cz-an-avd__main') as HTMLButtonElement).click());
    expect(document.body.textContent).toContain('走本机代理');
    expect(document.body.textContent).not.toContain('全局代理');
  });

  it('local 模式：运行中设备行不显示投屏按钮，也不查 androidLocalState', async () => {
    const client = mkClient();
    mount(<AndroidPanel open onClose={() => {}} client={client} mode="local" />);
    await flush();
    expect(document.body.textContent).toContain('Pixel8');
    expect(client.androidLocalState).not.toHaveBeenCalled();
    expect(findBtn('投屏')?.closest('.cz-an-remote')).toBeTruthy();
  });

  it('remote-no-bridge 模式：投屏按钮置灰提示，不请求远程投屏接口', async () => {
    const client = mkClient();
    mount(<AndroidPanel open onClose={() => {}} client={client} mode="remote-no-bridge" />);
    await flush();

    const mirrorBtn = findBtn('投屏');
    expect(mirrorBtn).toBeTruthy();
    expect(mirrorBtn!.disabled).toBe(true);
    expect(mirrorBtn!.title).toContain('投屏需要在桌面客户端里打开');
    expect(document.body.textContent).toContain('投屏需要在桌面客户端里打开。');
    expect(client.androidRemotes).not.toHaveBeenCalled();
    expect(client.androidMirrors).not.toHaveBeenCalled();
    expect(client.androidLocalState).not.toHaveBeenCalled();
  });

  it('remote-bridge 模式：点投屏先临时授权再投屏，投屏后可停止；本机缺 scrcpy 时安装走桥', async () => {
    let mirrors: AndroidMirror[] = [];
    let localScrcpy: string | null = null;
    const client = mkClient({
      androidLocalState: vi.fn(async () => mkState({ machine: 'local-a', sdk: mkSdk({ scrcpy: localScrcpy }) })),
      androidMirrors: vi.fn(async () => mirrors),
      androidMirror: vi.fn(async (machine, serial) => {
        const m = { id: 'mir-9', machine, serial, avd: 'Pixel8', startedAt: Date.now() };
        mirrors = [m];
        return m;
      }),
      androidStopMirror: vi.fn(async () => {
        mirrors = [];
        return { ok: true as const };
      }),
      androidLocalLog: vi.fn(async () => {
        localScrcpy = '/a/scrcpy';
        return { lines: ['[scrcpy] 已安装 3.1'], next: 1 };
      }),
    });

    mount(<AndroidPanel open onClose={() => {}} client={client} mode="remote-bridge" />);
    await flush();
    expect(document.body.textContent).toContain('投屏需要在本机安装 scrcpy。');

    // 本机没装 scrcpy 时投屏按钮不可点
    expect(findBtn('投屏')?.disabled).toBe(true);

    // 点「安装 scrcpy」走桥
    act(() => findBtn('安装 scrcpy')!.click());
    await flush();
    expect(client.androidInstallLocalScrcpy).toHaveBeenCalledTimes(1);
    await flush();
    expect(document.body.textContent).not.toContain('投屏需要在本机安装 scrcpy。');

    // 装好后点「投屏」：先 share/grant 再 mirror
    const mirrorBtn = findBtn('投屏')!;
    expect(mirrorBtn.disabled).toBe(false);
    act(() => mirrorBtn.click());
    await flush();
    expect(client.androidShareGrant).toHaveBeenCalledTimes(1);
    expect(client.androidMirror).toHaveBeenCalledWith('server-b', 'emulator-5554');

    // 切换成「停止投屏」并可停止
    const stopMirrorBtn = findBtn('停止投屏')!;
    expect(stopMirrorBtn).toBeTruthy();
    act(() => stopMirrorBtn.click());
    await flush();
    expect(client.androidStopMirror).toHaveBeenCalledWith('mir-9');
  });

  it('remote-bridge 模式：点启动后关闭面板仍等待开机完成并自动投屏', async () => {
    let phase: 'off' | 'booting' | 'booted' = 'off';
    const client = mkClient({
      androidState: vi.fn(async () =>
        mkState({
          avds: [
            mkAvd({
              name: 'Pixel8',
              running: phase !== 'off',
              booted: phase === 'booted',
              serial: phase === 'off' ? null : 'emulator-5554',
            }),
          ],
        }),
      ),
    });

    mount(<AndroidPanel open onClose={() => {}} client={client} mode="remote-bridge" />);
    await flush();
    const startBtn = findBtn('启动')!;
    expect(startBtn).toBeTruthy();

    act(() => startBtn.click());
    await flush();
    expect(client.androidStart).toHaveBeenCalledWith('Pixel8');

    // 关闭面板，等待依然继续
    rerender(<AndroidPanel open={false} onClose={() => {}} client={client} mode="remote-bridge" />);

    // 还在启动中（booted=false）：不触发投屏
    phase = 'booting';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(client.androidMirror).not.toHaveBeenCalled();

    // 开机完成（booted=true）：自动 grant + mirror
    phase = 'booted';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(client.androidShareGrant).toHaveBeenCalledTimes(1);
    expect(client.androidMirror).toHaveBeenCalledWith('server-b', 'emulator-5554');
  });

  it('remote-bridge 模式：等待开机 3 分钟超时放弃', async () => {
    const client = mkClient({
      androidState: vi.fn(async () =>
        mkState({
          avds: [mkAvd({ name: 'Pixel8', running: false, booted: false, serial: null })],
          busy: { Pixel8: '启动' },
        }),
      ),
    });

    mount(<AndroidPanel open onClose={() => {}} client={client} mode="remote-bridge" />);
    await flush();
    // 让按钮可点先返回不 busy
    (client.androidState as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      mkState({ avds: [mkAvd({ name: 'Pixel8', running: false, booted: false, serial: null })], busy: {} }),
    );
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="刷新"]')!.click());
    await flush();

    act(() => findBtn('启动')!.click());
    await flush();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(182_000);
    });
    expect(client.androidMirror).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('等待开机超时');
  });

  it('远程列表：booted=false 显示「开机中」并禁用投屏按钮，随轮询开完机后自动可点且停止额外轮询', async () => {
    let booted = false;
    const androidRemotes = vi.fn(async () => ({
      adbVersion: '37.0.3',
      remotes: [
        {
          machine: 'peer-c',
          self: false,
          online: true,
          error: null,
          info: {
            machine: 'peer-c',
            devices: [{ serial: 'emulator-5554', avd: 'RemoteDev', api: 37, booted }],
            forwardPort: 27183,
            adbVersion: '37.0.3',
          },
        },
      ],
    }));
    const client = mkClient({
      androidState: vi.fn(async () => mkState({ avds: [] })),
      androidRemotes,
    });

    mount(<AndroidPanel open onClose={() => {}} client={client} mode="local" />);
    await flush();

    expect(androidRemotes).toHaveBeenCalledTimes(1);
    const devRow = document.querySelector('.cz-an-remote__dev')!;
    expect(devRow.textContent).toContain('RemoteDev');
    expect(devRow.textContent).toContain('开机中');
    const btn = devRow.querySelector<HTMLButtonElement>('button')!;
    expect(btn.textContent?.trim()).toBe('投屏');
    expect(btn.disabled).toBe(true);

    // 轮询期间远程设备开机完成
    booted = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    await flush();
    expect(androidRemotes).toHaveBeenCalledTimes(2);
    expect(devRow.textContent).not.toContain('开机中');
    expect(btn.disabled).toBe(false);

    // 开机完成后不再额外轮询远程列表
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    await flush();
    expect(androidRemotes).toHaveBeenCalledTimes(2);
  });
});
