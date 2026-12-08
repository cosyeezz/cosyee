// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, shouldUseLocalRemoteBridge } from './api';

function setLocationUrl(url: string) {
  window.history.replaceState({}, '', '/');
  vi.stubGlobal('location', new URL(url));
}

afterEach(() => {
  delete window.__cosyeeLocalRemote;
  vi.unstubAllGlobals();
});

describe('api 远程连接本机桥分流', () => {
  it('shouldUseLocalRemoteBridge：仅在有桥且非本机源时返回 true', () => {
    const bridge = { request: vi.fn() };
    expect(shouldUseLocalRemoteBridge('100.64.0.2', bridge)).toBe(true);
    expect(shouldUseLocalRemoteBridge('my-box.ts.net', bridge)).toBe(true);
    expect(shouldUseLocalRemoteBridge('127.0.0.1', bridge)).toBe(false);
    expect(shouldUseLocalRemoteBridge('localhost', bridge)).toBe(false);
    expect(shouldUseLocalRemoteBridge('LOCALHOST', bridge)).toBe(false);
    expect(shouldUseLocalRemoteBridge('[::1]', bridge)).toBe(false);
    expect(shouldUseLocalRemoteBridge('::1', bridge)).toBe(false);
    expect(shouldUseLocalRemoteBridge('100.64.0.2', undefined)).toBe(false);
  });

  it('有桥 + 远程页面：5 个 remote 接口均走 __cosyeeLocalRemote，不走 fetch', async () => {
    setLocationUrl('http://100.64.0.2:7878/');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const requestMock = vi.fn().mockResolvedValue({ status: 200, body: JSON.stringify({ ok: true }) });
    window.__cosyeeLocalRemote = { request: requestMock };

    await api.remoteCheck('node-1');
    await api.remoteSaveCredential('node-1', { username: 'alice', password: 'secret' });
    await api.remoteForgetCredential('node-1');
    await api.remoteConnect('node-1');
    await api.remoteAction('node-1', 'install-client');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestMock.mock.calls).toEqual([
      ['GET', '/api/remote/node-1/check', undefined],
      ['POST', '/api/remote/node-1/credential', JSON.stringify({ username: 'alice', password: 'secret' })],
      ['DELETE', '/api/remote/node-1/credential', undefined],
      ['POST', '/api/remote/node-1/connect', undefined],
      ['POST', '/api/remote/node-1/action', JSON.stringify({ action: 'install-client' })],
    ]);
  });

  it('有桥 + 本机页面（127.0.0.1 / localhost / [::1]）：走 fetch，不走桥', async () => {
    const requestMock = vi.fn();
    window.__cosyeeLocalRemote = { request: requestMock };

    for (const url of ['http://127.0.0.1:7878/', 'http://localhost:7878/', 'http://[::1]:7878/']) {
      setLocationUrl(url);
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
      vi.stubGlobal('fetch', fetchMock);

      await api.remoteConnect('node-1');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toBe('/api/remote/node-1/connect');
      expect(requestMock).not.toHaveBeenCalled();
    }
  });

  it('无桥 + 远程页面：走 fetch', async () => {
    setLocationUrl('http://100.64.0.2:7878/');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ready: true }) });
    vi.stubGlobal('fetch', fetchMock);

    const res = await api.remoteCheck('node-1');
    expect(res).toEqual({ ready: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/remote/node-1/check');
  });

  it('桥返回 4xx：抛出与 req() 相同形态的 ApiError', async () => {
    setLocationUrl('http://100.64.0.2:7878/');
    window.__cosyeeLocalRemote = {
      request: vi
        .fn()
        .mockResolvedValueOnce({ status: 403, body: JSON.stringify({ error: '只能在 Cosyee 所在的电脑上操作', code: 'LOCAL_ONLY' }) })
        .mockResolvedValueOnce({ status: 404, body: 'not json' }),
    };

    try {
      await api.remoteConnect('node-1');
      expect.unreachable('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      const err = e as ApiError;
      expect(err.message).toBe('只能在 Cosyee 所在的电脑上操作');
      expect(err.status).toBe(403);
      expect(err.data).toEqual({ error: '只能在 Cosyee 所在的电脑上操作', code: 'LOCAL_ONLY' });
    }

    try {
      await api.remoteCheck('node-1');
      expect.unreachable('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      const err = e as ApiError;
      expect(err.message).toBe('HTTP 404');
      expect(err.status).toBe(404);
      expect(err.data).toEqual({});
    }
  });

  it('有桥 + 远程页面：安卓投屏与本机 scrcpy 走桥，管理与 share/grant 走 fetch', async () => {
    setLocationUrl('http://100.64.0.2:7878/');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    vi.stubGlobal('fetch', fetchMock);
    const requestMock = vi.fn().mockResolvedValue({ status: 200, body: JSON.stringify({ ok: true }) });
    window.__cosyeeLocalRemote = { request: requestMock };

    await api.androidRemotes();
    await api.androidMirrors();
    await api.androidMirror('mac-b', 'emulator-5554');
    await api.androidStopMirror('m-1');
    await api.androidLocalState();
    await api.androidInstallLocalScrcpy();
    await api.androidLocalLog(12);

    expect(requestMock.mock.calls).toEqual([
      ['GET', '/api/android/remote', undefined],
      ['GET', '/api/android/remote/mirror', undefined],
      ['POST', '/api/android/remote/mirror', JSON.stringify({ machine: 'mac-b', serial: 'emulator-5554' })],
      ['DELETE', '/api/android/remote/mirror/m-1', undefined],
      ['GET', '/api/android/state', undefined],
      ['POST', '/api/components/android/parts/scrcpy/install', undefined],
      ['GET', '/api/components/android/log?from=12', undefined],
    ]);
    expect(fetchMock).not.toHaveBeenCalled();

    await api.androidShareGrant();
    await api.androidState();
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/android/share/grant', '/api/android/state']);
  });
});
