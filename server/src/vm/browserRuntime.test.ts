import { describe, expect, it } from 'vitest';
import { EngineFault, type VmHost } from '../engine/contract.ts';
import {
  browserSchemeVersion, browserVersionPath, chromeSigningFingerprint, chromeSigningKey,
  dearmorPublicKey, ensureBrowserRuntime, publicKeyFingerprint,
} from './browserRuntime.ts';
import { drvfs } from './paths.ts';
import { waitFor } from './testkit.ts';

interface Recorded {
  argv: readonly string[];
  input?: string | Uint8Array;
  options?: Parameters<VmHost['exec']>[1];
}

interface FakeState {
  marker?: string;
  installed: boolean;
  probeVersion: string;
  probeFailures: number;
  failProbeAfterInstall: boolean;
  failKey: boolean;
  failInstall: boolean;
  stderr: string;
  gate?: Promise<void>;
  throwError?: boolean;
}

function fakeVm(initial: Partial<FakeState> = {}) {
  const calls: Recorded[] = [];
  const state: FakeState = {
    marker: undefined,
    installed: false,
    probeVersion: '143.0.7499.146',
    probeFailures: 0,
    failProbeAfterInstall: false,
    failKey: false,
    failInstall: false,
    stderr: '',
    ...initial,
  };
  const vm: VmHost = {
    paths: drvfs,
    async status() { return { kind: 'wsl2', state: 'running' }; },
    async ensure() {},
    async exec(argv, o) {
      calls.push({ argv, input: o?.input, options: o });
      if (state.throwError) throw new Error('secret internal failure');
      const script = argv[0] === 'sh' ? argv[3] : '';
      if (argv[0] === 'cat' && argv[1] === browserVersionPath) {
        return state.marker === undefined
          ? { code: 1, stdout: '', stderr: 'No such file' }
          : { code: 0, stdout: state.marker + '\n', stderr: '' };
      }
      if (argv[0] === 'sh' && script.includes('/usr/share/keyrings') && script.includes('google-chrome.list')) {
        if (state.gate) await state.gate;
        if (state.failKey) return { code: 1, stdout: '', stderr: state.stderr };
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'sh' && script.includes('apt-get') && script.includes('google-chrome-stable')) {
        state.marker = undefined;
        if (state.failInstall) return { code: 100, stdout: '', stderr: state.stderr };
        state.installed = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'sh' && script.includes('/usr/bin/Xvfb')) {
        if (state.probeFailures > 0) {
          state.probeFailures--;
          return { code: 1, stdout: '', stderr: state.stderr };
        }
        if (state.failProbeAfterInstall && state.installed) return { code: 1, stdout: '', stderr: state.stderr };
        return { code: 0, stdout: state.probeVersion + '\n', stderr: '' };
      }
      if (argv[0] === 'sh' && script.includes('.browser-version.')) {
        state.marker = argv[5];
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    spawn() { throw new Error('unused'); },
    async stop() {},
    onState() { return () => {}; },
  };
  return { vm, calls, state };
}

function scripts(calls: Recorded[]) {
  return calls.filter(call => call.argv[0] === 'sh').map(call => call.argv[3]);
}

function matches(calls: Recorded[], ...parts: string[]) {
  return calls.filter(call => call.argv[0] === 'sh' && parts.every(part => call.argv[3].includes(part)));
}

describe('虚拟机浏览器运行环境按需安装', () => {
  it('首次调用安装浏览器运行环境并写入含方案版本与 Chrome 版本的标记', async () => {
    const { vm, calls, state } = fakeVm();
    await ensureBrowserRuntime(vm);
    expect(calls[0].argv).toEqual(['cat', browserVersionPath]);
    const keys = matches(calls, '/usr/share/keyrings', 'google-chrome.list');
    expect(keys).toHaveLength(1);
    expect(Buffer.from(keys[0].input as Uint8Array)).toEqual(dearmorPublicKey(chromeSigningKey));
    expect(keys[0].argv[3]).toContain('signed-by=/usr/share/keyrings/google-chrome.gpg');
    expect(keys[0].argv[3]).toContain("printf 'deb [arch=%s signed-by=");
    expect(keys[0].argv[3]).toContain('https://dl.google.com/linux/chrome/deb/ stable main');
    const installs = matches(calls, 'apt-get', 'google-chrome-stable');
    expect(installs).toHaveLength(1);
    for (const pkg of ['xvfb', 'python3-xlib', 'python3-pil', 'xdotool', 'fonts-liberation', 'google-chrome-stable'])
      expect(installs[0].argv[3]).toContain(pkg);
    expect(installs[0].argv[3]).toContain('rm -f -- /opt/engine/browser-version');
    expect(installs[0].argv[3]).toContain('flock');
    expect(installs[0].argv[3].indexOf('flock')).toBeLessThan(
      installs[0].argv[3].indexOf('rm -f -- /opt/engine/browser-version'));
    expect(installs[0].argv[3]).not.toContain('/opt/engine/version');
    const probes = matches(calls, '/usr/bin/Xvfb');
    expect(probes).toHaveLength(1);
    expect(probes[0].argv[3]).toContain('test -x /usr/bin/Xvfb');
    expect(probes[0].argv[3]).toContain('test -x /usr/bin/xdotool');
    expect(probes[0].argv[3]).toContain("/usr/bin/python3 -I -c 'import Xlib, PIL'");
    expect(probes[0].argv[3]).toContain('uid=$(id -u nobody)');
    expect(probes[0].argv[3]).toContain('gid=$(id -g nobody)');
    expect(probes[0].argv[3]).toContain('test "$uid" -ne 0');
    expect(probes[0].argv[3]).toContain('setpriv --reuid="$uid" --regid="$gid" --clear-groups');
    expect(probes[0].argv[3]).toContain('/opt/google/chrome/chrome --version');
    const markers = matches(calls, '.browser-version.');
    expect(markers).toHaveLength(1);
    expect(markers[0].argv[5]).toBe(`${browserSchemeVersion} 143.0.7499.146`);
    expect(state.marker).toBe(`${browserSchemeVersion} 143.0.7499.146`);
    expect(calls.indexOf(keys[0])).toBeLessThan(calls.indexOf(installs[0]));
    expect(calls.indexOf(installs[0])).toBeLessThan(calls.indexOf(probes[0]));
    expect(calls.indexOf(probes[0])).toBeLessThan(calls.indexOf(markers[0]));
  });

  it('已安装且探测通过时跳过安装，只读标记并探测', async () => {
    const marker = `${browserSchemeVersion} 143.0.7499.146`;
    const { vm, calls, state } = fakeVm({ marker, installed: true });
    await ensureBrowserRuntime(vm);
    expect(calls).toHaveLength(2);
    expect(calls[0].argv).toEqual(['cat', browserVersionPath]);
    expect(calls[1].argv[0]).toBe('sh');
    expect(calls[1].argv[3]).toContain('setpriv --reuid="$uid"');
    expect(matches(calls, 'apt-get')).toHaveLength(0);
    expect(matches(calls, '.browser-version.')).toHaveLength(0);
    expect(state.marker).toBe(marker);
  });

  it('同一虚拟机安装成功后再次调用只探测不重装', async () => {
    const { vm, calls, state } = fakeVm();
    await ensureBrowserRuntime(vm);
    const before = calls.length;
    await ensureBrowserRuntime(vm);
    expect(calls.slice(before).map(call => call.argv)).toEqual([
      ['cat', browserVersionPath],
      ['sh', '-eu', '-c', expect.stringContaining('setpriv --reuid="$uid"')],
    ]);
    expect(matches(calls, 'apt-get')).toHaveLength(1);
    expect(matches(calls, '.browser-version.')).toHaveLength(1);
    expect(state.marker).toBe(`${browserSchemeVersion} 143.0.7499.146`);
  });

  it('探测失败时只重装浏览器部分，不触碰 Node 版本标记', async () => {
    const { vm, calls, state } = fakeVm({
      marker: `${browserSchemeVersion} 143.0.7499.146`,
      installed: true,
      probeFailures: 1,
      probeVersion: '144.0.1.2',
    });
    await ensureBrowserRuntime(vm);
    expect(matches(calls, '/usr/share/keyrings', 'google-chrome.list')).toHaveLength(1);
    expect(matches(calls, 'apt-get', 'google-chrome-stable')).toHaveLength(1);
    expect(matches(calls, '.browser-version.')).toHaveLength(1);
    for (const call of calls) {
      const text = call.argv.join(' ');
      expect(text).not.toContain('/opt/engine/version');
      expect(text).not.toContain('node -v');
      expect(text).not.toContain('tar -xJ');
    }
    expect(scripts(calls).some(script => script.includes('google-chrome-stable'))).toBe(true);
    expect(state.marker).toBe(`${browserSchemeVersion} 144.0.1.2`);
  });

  it('公钥指纹不符时拒绝安装且不改动虚拟机', async () => {
    const { vm, calls } = fakeVm();
    const bad = await ensureBrowserRuntime(vm, { signingFingerprint: '0'.repeat(40) }).catch(error => error);
    expect(bad).toBeInstanceOf(EngineFault);
    expect(bad).toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE' } });
    expect(bad.message).toContain('指纹');
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toEqual(['cat', browserVersionPath]);
    expect(matches(calls, '/usr/share/keyrings')).toHaveLength(0);
    expect(matches(calls, 'apt-get')).toHaveLength(0);
    expect(matches(calls, '.browser-version.')).toHaveLength(0);

    const tampered = chromeSigningKey.replace('mQINBFcMjNMBEAC6', 'mQINBFcMjNMBEAC7');
    expect(tampered).not.toBe(chromeSigningKey);
    const other = fakeVm();
    await expect(ensureBrowserRuntime(other.vm, { signingKey: tampered })).rejects.toMatchObject({
      error: { code: 'ENGINE_UNAVAILABLE' }, message: expect.stringContaining('指纹'),
    });
    expect(matches(other.calls, 'apt-get')).toHaveLength(0);
  });

  it('固定公钥指纹与内置 Google 公钥一致', () => {
    expect(publicKeyFingerprint(chromeSigningKey)).toBe(chromeSigningFingerprint);
    expect(chromeSigningFingerprint).toBe('EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796');
  });

  it('同一虚拟机并发调用只安装一次', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { vm, calls, state } = fakeVm({ gate });
    const first = ensureBrowserRuntime(vm);
    const second = ensureBrowserRuntime(vm);
    expect(second).toBe(first);
    try {
      await waitFor(() => matches(calls, '/usr/share/keyrings').length === 1);
      expect(matches(calls, 'apt-get')).toHaveLength(0);
    } finally {
      release();
    }
    await Promise.all([first, second]);
    expect(matches(calls, '/usr/share/keyrings', 'google-chrome.list')).toHaveLength(1);
    expect(matches(calls, 'apt-get', 'google-chrome-stable')).toHaveLength(1);
    expect(matches(calls, '/usr/bin/Xvfb')).toHaveLength(1);
    expect(matches(calls, '.browser-version.')).toHaveLength(1);
    expect(state.marker).toBe(`${browserSchemeVersion} 143.0.7499.146`);
  });

  it('安装中途失败时不写版本标记且不泄露命令输出', async () => {
    const { vm, calls, state } = fakeVm({
      marker: `${browserSchemeVersion} 143.0.7499.146`,
      installed: true,
      probeFailures: 1,
      failInstall: true,
      stderr: 'SECRET token=should-not-appear',
    });
    const error = await ensureBrowserRuntime(vm).catch(err => err);
    expect(error).toBeInstanceOf(EngineFault);
    expect(error).toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE' }, message: '浏览器运行环境安装失败' });
    expect(error.message).not.toContain('SECRET');
    expect(error.message).not.toContain('token');
    expect(matches(calls, '.browser-version.')).toHaveLength(0);
    expect(matches(calls, '/usr/bin/Xvfb')).toHaveLength(1);
    expect(state.marker).toBeUndefined();
  });

  it('安装后探测失败时不写版本标记', async () => {
    const { vm, calls, state } = fakeVm({ failProbeAfterInstall: true, stderr: 'hidden detail' });
    await expect(ensureBrowserRuntime(vm)).rejects.toMatchObject({
      error: { code: 'ENGINE_UNAVAILABLE' }, message: '浏览器运行环境安装后校验失败',
    });
    expect(matches(calls, '.browser-version.')).toHaveLength(0);
    expect(state.marker).toBeUndefined();
  });

  it('虚拟机命令抛出的普通异常包装为不含内部信息的 EngineFault', async () => {
    const { vm } = fakeVm({ throwError: true });
    const error = await ensureBrowserRuntime(vm).catch(err => err);
    expect(error).toBeInstanceOf(EngineFault);
    expect(error).toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE' }, message: '浏览器运行环境准备失败' });
    expect(error.message).not.toContain('secret');
  });
});
