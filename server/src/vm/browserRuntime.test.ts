import { spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it, onTestFinished } from 'vitest';
import { EngineFault, fault, type VmHost } from '../engine/contract.ts';
import {
  browserSchemeVersion, browserVersionPath, chromeSigningFingerprint, chromeSigningKey,
  dearmorPublicKey, ensureBrowserRuntime, publicKeyFingerprint,
} from './browserRuntime.ts';
import { drvfs } from './paths.ts';
import { tempDir, waitFor } from './testkit.ts';

const bash = process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/usr/bin/bash.exe')
  : '/bin/bash';
const version = '143.0.7499.146';
const marker = `${browserSchemeVersion} ${version}`;
const source = 'etc/apt/sources.list.d/google-chrome.list';

function abortableGate(gate: Promise<void>, signal?: AbortSignal) {
  if (!signal) return gate;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(fault('CANCELLED', '虚拟机操作已取消'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    void gate.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

// 安装仍暂停时，取消的调用必须在下一轮事件循环前收到错误。
async function expectCancelled(result: Promise<unknown>) {
  const error = await Promise.race([result, new Promise<void>(resolve => setImmediate(resolve))]);
  expect(error).toBeInstanceOf(EngineFault);
  expect(error).toMatchObject({ code: 'CANCELLED', message: '虚拟机操作已取消' });
}

interface FakeState {
  distro?: string;
  marker?: string;
  markerOnLock?: string;
  probeVersion?: string;
  failProbe?: boolean;
  probeTimeout?: boolean;
  failInstall?: boolean;
  failSource?: boolean;
  failMarker?: boolean;
  gate?: Promise<void>;
  error?: Error;
}

// 在独立临时目录执行实际控制流和文件操作。锁桩可模拟等待期间另一进程完成安装。
// apt 只观察旧标记是否仍存在，绝不替被测脚本删除它。
const probeMocks = String.raw`
observe() {
  if test -f opt/engine/browser-version; then echo "$1:marked"; else echo "$1:empty"; fi >> events
}
id() { echo 65534; }
setpriv() {
  observe probe
  if test -f fail-first-probe; then rm fail-first-probe; return 1; fi
  test "$FAIL_PROBE" = 0 || return 1
  echo "Google Chrome $CHROME_VERSION"
}
`;

const mocks = String.raw`
PATH=/usr/bin:/bin
flock() {
  echo lock >> events
  if test -n "$ON_LOCK"; then echo "$ON_LOCK" > opt/engine/browser-version; fi
}
dpkg() { echo amd64; }
timeout() {
  if test "$PROBE_TIMEOUT" = 1; then echo 'hidden command output' >&2; return 124; fi
  shift
  "$@"
}
apt-get() {
  case " $* " in
    *" update "*) observe update ;;
    *" install "*) observe install ;;
    *" clean "*) echo clean >> events ;;
  esac
  if test "$FAIL_INSTALL" = 1; then echo 'hidden command output' >&2; return 100; fi
}
mv() {
  test "$(dirname "$3")" = "$(dirname "$4")" || return 1
  case "$4" in
    */google-chrome.list) echo source >> events; test "$FAIL_SOURCE" = 0 || return 1 ;;
    */browser-version) echo marker >> events; test "$FAIL_MARKER" = 0 || return 1 ;;
  esac
  command mv "$@"
}
`;

async function fakeVm(initial: FakeState = {}) {
  const dir = await tempDir('cosyee-browser-runtime-');
  onTestFinished(() => dir.remove());
  const path = (file: string) => join(dir.path, file);
  const read = (file: string) => existsSync(path(file)) ? readFileSync(path(file), 'utf8').trim() : undefined;
  await mkdir(path('run'));
  await mkdir(path('opt/engine'), { recursive: true });
  await mkdir(path('opt/google/chrome'), { recursive: true });
  await writeFile(path('opt/google/chrome/chrome'), '');
  if (initial.marker) await writeFile(path(browserVersionPath), initial.marker + '\n');

  const state = { distro: 'cosyee-engine-test-img-12345678', ...initial };
  const calls: { argv: readonly string[]; options: Parameters<VmHost['exec']>[1] }[] = [];
  const vm: VmHost = {
    paths: drvfs,
    async status() { return { kind: 'wsl2', state: 'running' }; },
    async ensure() {},
    async exec(argv, options) {
      calls.push({ argv, options });
      if (argv[0] === 'printenv' && argv[1] === 'WSL_DISTRO_NAME')
        return { code: 0, stdout: state.distro + '\n', stderr: 'hidden command output' };
      if (state.error) throw state.error;
      if (argv[0] === 'cat' && argv[1] === browserVersionPath) {
        const value = read(browserVersionPath);
        return { code: value ? 0 : 1, stdout: value ?? '', stderr: '' };
      }
      if (argv[0] !== 'bash' && argv[0] !== 'sh') throw new Error('unexpected command');
      if (state.gate) await abortableGate(state.gate, options?.signal);
      if (options?.signal?.aborted) throw fault('CANCELLED', '虚拟机操作已取消');
      const local = (script: string) => script
        .replaceAll(/(?<!=)\/(opt|run|etc|usr\/share)\//g, './$1/')
        .replaceAll('/usr/bin/python3', ':')
        .replaceAll(/\/usr\/bin\/(Xvfb|xdotool)/g, '/bin/sh');
      const command = mocks + probeMocks + local(argv[3]);
      const params = argv.slice(4).map(arg => arg.includes('setpriv') ? probeMocks + local(arg) : arg);
      const result = spawnSync(bash, [argv[1], '-c', command, ...params], {
        cwd: dir.path, input: options?.input, encoding: 'utf8', windowsHide: true, timeout: 10_000,
        env: {
          ...process.env, ON_LOCK: state.markerOnLock ?? '', CHROME_VERSION: state.probeVersion ?? version,
          FAIL_PROBE: state.failProbe ? '1' : '0', PROBE_TIMEOUT: state.probeTimeout ? '1' : '0',
          FAIL_INSTALL: state.failInstall ? '1' : '0',
          FAIL_SOURCE: state.failSource ? '1' : '0', FAIL_MARKER: state.failMarker ? '1' : '0',
        },
      });
      if (result.error) throw result.error;
      return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
    },
    spawn() { throw new Error('unused'); },
    async stop() {},
    async drain() {},
    onState() { return () => {}; },
  };
  const events = () => read('events')?.split(/\r?\n/) ?? [];
  return { vm, calls, state, events, read, path };
}

async function pausedInstall(...signals: (AbortSignal | undefined)[]) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = await fakeVm({ gate });
  onTestFinished(release);
  const scripts = () => fake.calls.filter(call => call.argv[0] === 'bash');
  const results = signals.map(signal =>
    ensureBrowserRuntime(fake.vm, { signal }).catch((error: unknown) => error));
  await waitFor(() => scripts().length > 0);
  const shared = scripts()[0].options?.signal;
  expect(shared).toBeInstanceOf(AbortSignal);
  return { ...fake, scripts, results, shared: shared!, release };
}

// 模拟底层命令晚于取消才返回，由用例决定退出时机和退出码。
async function pausedCommand(command: 'printenv' | 'bash') {
  const { vm, state } = await fakeVm();
  const calls: string[] = [];
  const paused: { signal?: AbortSignal; finish: (code: number) => void }[] = [];
  vm.exec = async ([name], options) => {
    if (name !== 'printenv' && name !== 'bash') throw new Error('unexpected command');
    calls.push(name);
    const code = name === command ? await new Promise<number>(finish => {
      paused.push({ signal: options?.signal, finish });
    }) : 0;
    return { code, stdout: name === 'printenv' ? state.distro + '\n' : '', stderr: '' };
  };
  onTestFinished(() => { for (const call of paused) call.finish(0); });
  return { vm, calls, paused };
}

describe('虚拟机浏览器运行环境按需安装', () => {
  it('首次调用安装浏览器运行环境并写入含方案版本与 Chrome 版本的标记', async () => {
    const { vm, calls, events, read, path } = await fakeVm();
    await ensureBrowserRuntime(vm);
    expect(events()).toEqual(['lock', 'source', 'update:empty', 'install:empty', 'clean', 'probe:empty', 'marker']);
    expect(calls.map(call => call.argv[0])).toEqual(['printenv', 'bash']);
    expect(read(browserVersionPath)).toBe(marker);
    expect(readFileSync(path('usr/share/keyrings/google-chrome.gpg'))).toEqual(dearmorPublicKey(chromeSigningKey));
    expect(read(source)).toContain('deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg]');
    expect(read(source)).toContain('https://dl.google.com/linux/chrome/deb/ stable main');
    const script = calls.at(-1)!.argv.join(' ');
    expect(script).toContain('flock -w 600 9');
    for (const pkg of ['xvfb', 'python3-xlib', 'python3-pil', 'xdotool', 'fonts-liberation', 'google-chrome-stable'])
      expect(script).toContain(pkg);
    expect(script).toContain('test -x /usr/bin/Xvfb');
    expect(script).toContain('test -x /usr/bin/xdotool');
    expect(script).toContain("/usr/bin/python3 -I -c 'import Xlib, PIL'");
    expect(script).toContain('uid=$(id -u nobody)');
    expect(script).toContain('gid=$(id -g nobody)');
    expect(script).toContain('test "$uid" -ne 0');
    expect(script).toContain('setpriv --reuid="$uid" --regid="$gid" --clear-groups');
    expect(script).toContain('/opt/google/chrome/chrome --version');
  });

  it('已安装且探测通过时跳过安装，不重写标记', async () => {
    const { vm, events, read } = await fakeVm({ marker });
    await ensureBrowserRuntime(vm);
    expect(events()).toEqual(['lock', 'probe:marked']);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('同一虚拟机安装成功后再次调用只探测不重装', async () => {
    const { vm, events } = await fakeVm();
    await ensureBrowserRuntime(vm);
    const before = events().length;
    await ensureBrowserRuntime(vm);
    expect(events().slice(before)).toEqual(['lock', 'probe:marked']);
  });

  it('取锁后重查命中其他进程刚写的标记，只探测不执行 apt', async () => {
    const { vm, events, read } = await fakeVm({ markerOnLock: marker });
    await ensureBrowserRuntime(vm);
    expect(events()).toEqual(['lock', 'probe:marked']);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('Chrome 版本变化只原子更新标记，不重装', async () => {
    const { vm, events, read } = await fakeVm({ marker, probeVersion: '144.0.1.2' });
    await ensureBrowserRuntime(vm);
    expect(events()).toEqual(['lock', 'probe:marked', 'marker']);
    expect(read(browserVersionPath)).toBe(`${browserSchemeVersion} 144.0.1.2`);
  });

  it('探测失败时只重装浏览器部分，不触碰 Node 版本标记', async () => {
    const { vm, calls, events, read, path } = await fakeVm({ marker });
    await writeFile(path('opt/engine/version'), '1-node24.24.0');
    const before = statSync(path('opt/engine/version')).mtimeMs;
    await writeFile(path('fail-first-probe'), '');
    await ensureBrowserRuntime(vm);
    expect(events()).toEqual(['lock', 'probe:marked', 'source', 'update:empty', 'install:empty', 'clean', 'probe:empty', 'marker']);
    expect(read(browserVersionPath)).toBe(marker);
    expect(read('opt/engine/version')).toBe('1-node24.24.0');
    expect(statSync(path('opt/engine/version')).mtimeMs).toBe(before);
    for (const call of calls) {
      const text = call.argv.join(' ');
      expect(text).not.toContain('/opt/engine/version');
      expect(text).not.toContain('node -v');
      expect(text).not.toContain('tar -xJ');
    }
  });

  it('公钥指纹不符时拒绝安装且不改动虚拟机', async () => {
    const { vm, calls } = await fakeVm();
    const tampered = chromeSigningKey.replace('mQINBFcMjNMBEAC6', 'mQINBFcMjNMBEAC7');
    expect(tampered).not.toBe(chromeSigningKey);
    for (const options of [{ signingFingerprint: '0'.repeat(40) }, { signingKey: tampered }]) {
      await expect(ensureBrowserRuntime(vm, options)).rejects.toMatchObject({
        error: { code: 'ENGINE_UNAVAILABLE' }, message: expect.stringContaining('指纹'),
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('固定公钥指纹与内置 Google 公钥一致', () => {
    expect(publicKeyFingerprint(chromeSigningKey)).toBe(chromeSigningFingerprint);
    expect(chromeSigningFingerprint).toBe('EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796');
  });

  it.each([false, true])('同一发行版并发调用只执行一次锁内脚本（不同 VmHost=%s）', async distinct => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { vm, calls, events, read } = await fakeVm({ gate });
    const other: VmHost = distinct ? { ...vm, exec: (argv, o) => vm.exec(argv, o) } : vm;
    const first = ensureBrowserRuntime(vm);
    const second = ensureBrowserRuntime(other);
    try {
      await waitFor(() => calls.some(call => call.argv[0] === 'bash' || call.argv[0] === 'sh'));
    } finally {
      release();
    }
    await Promise.all([first, second]);
    expect(events().filter(event => event === 'install:empty')).toHaveLength(1);
    expect(events().filter(event => event === 'lock')).toHaveLength(1);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('不同发行版并发时各自安装', async () => {
    const a = await fakeVm();
    const b = await fakeVm({ distro: 'cosyee-engine-test-img-87654321' });
    await Promise.all([ensureBrowserRuntime(a.vm), ensureBrowserRuntime(b.vm)]);
    expect(a.read(browserVersionPath)).toBe(marker);
    expect(b.read(browserVersionPath)).toBe(marker);
  });

  it('先到者取消时只拒绝先到者，后到者继续并成功且共享脚本只执行一次', async () => {
    const first = new AbortController();
    const { results, shared, release, scripts, events, read } = await pausedInstall(first.signal, undefined);
    first.abort();
    await expectCancelled(results[0]);
    expect(shared.aborted).toBe(false);
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(0);

    release();
    await expect(results[1]).resolves.toBeUndefined();
    expect(scripts()).toHaveLength(1);
    expect(events().filter(event => event === 'lock')).toHaveLength(1);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('两方都带 signal 时只有第二个取消后才中止共享任务', async () => {
    const first = new AbortController();
    const second = new AbortController();
    const { results, shared, release, vm, scripts, read } = await pausedInstall(first.signal, second.signal);
    first.abort();
    await expectCancelled(results[0]);
    expect(shared.aborted).toBe(false);
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(second.signal, 'abort')).toHaveLength(1);

    second.abort();
    await expectCancelled(results[1]);
    expect(shared.aborted).toBe(true);
    expect(getEventListeners(second.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(shared, 'abort')).toHaveLength(0);
    expect(read(browserVersionPath)).toBeUndefined();

    release();
    await ensureBrowserRuntime(vm);
    expect(scripts()).toHaveLength(2);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('两方取消后旧安装迟到的失败不会移除同一发行版的新准备', async () => {
    const { vm, paused: scripts } = await pausedCommand('bash');
    const first = new AbortController();
    const second = new AbortController();
    const a = ensureBrowserRuntime(vm, { signal: first.signal });
    const b = ensureBrowserRuntime(vm, { signal: second.signal });
    await nextTurn();
    expect(scripts).toHaveLength(1);
    for (const caller of [first, second])
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(1);

    first.abort();
    await expect(a).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(scripts[0].signal?.aborted).toBe(false);
    second.abort();
    await expect(b).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(scripts[0].signal?.aborted).toBe(true);

    const third = ensureBrowserRuntime(vm);
    await nextTurn();
    expect(scripts).toHaveLength(2);
    expect(scripts[1].signal?.aborted).toBe(false);
    scripts[0].finish(1);
    // 旧命令失败经 run、prepare 到清理去重表只经过微任务，下一轮再加入第四方。
    await nextTurn();
    const last = new AbortController();
    const fourth = ensureBrowserRuntime(vm, { signal: last.signal });
    await nextTurn();
    expect(getEventListeners(last.signal, 'abort')).toHaveLength(1);
    expect(scripts).toHaveLength(2);
    scripts[1].finish(0);
    await expect(Promise.all([third, fourth])).resolves.toEqual([undefined, undefined]);
    expect(scripts).toHaveLength(2);
  });

  it('后到者取消时先到者继续并成功，不中止共享任务', async () => {
    const first = new AbortController();
    const second = new AbortController();
    const { results, shared, release, scripts, read } = await pausedInstall(first.signal, second.signal);
    second.abort();
    await expectCancelled(results[1]);
    expect(shared.aborted).toBe(false);
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(1);
    expect(getEventListeners(second.signal, 'abort')).toHaveLength(0);

    release();
    await expect(results[0]).resolves.toBeUndefined();
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(0);
    expect(scripts()).toHaveLength(1);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('共享任务结束后清空去重表并移除所有 abort 监听', async () => {
    const first = new AbortController();
    const second = new AbortController();
    const { results, shared, release, scripts, vm } = await pausedInstall(first.signal, second.signal);
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(1);
    expect(getEventListeners(second.signal, 'abort')).toHaveLength(1);
    release();
    await expect(Promise.all(results)).resolves.toEqual([undefined, undefined]);
    for (const signal of [first.signal, second.signal, shared])
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(scripts()).toHaveLength(1);
    await ensureBrowserRuntime(vm);
    expect(scripts()).toHaveLength(2);
  });

  it('单个调用方取消时中止共享安装，失败后可重试且不留标记', async () => {
    const caller = new AbortController();
    const { results, shared, release, vm, scripts, events, read } = await pausedInstall(caller.signal);
    caller.abort();
    await expectCancelled(results[0]);
    expect(shared.aborted).toBe(true);
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(shared, 'abort')).toHaveLength(0);
    expect(read(browserVersionPath)).toBeUndefined();
    expect(events()).not.toContain('marker');

    release();
    await ensureBrowserRuntime(vm);
    expect(scripts()).toHaveLength(2);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('读取发行版名期间取消，即使随后读到有效名称也不启动安装', async () => {
    const { vm, calls, paused } = await pausedCommand('printenv');
    const caller = new AbortController();
    const result = ensureBrowserRuntime(vm, { signal: caller.signal });
    expect(calls).toEqual(['printenv']);
    expect(paused[0].signal).toBe(caller.signal);
    caller.abort();
    paused[0].finish(0);
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(calls).toEqual(['printenv']);
  });

  it('取不到发行版名时拒绝共用空键', async () => {
    const { vm, events } = await fakeVm({ distro: '' });
    await expect(ensureBrowserRuntime(vm)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(events()).toEqual([]);
  });

  it('锁内探测时旧标记仍在，第一条 apt 之前已删除，失败不泄露输出且可重试', async () => {
    const { vm, state, events, read } = await fakeVm({ marker, failProbe: true, failInstall: true });
    const error = await ensureBrowserRuntime(vm).catch(err => err);
    expect(error).toBeInstanceOf(EngineFault);
    expect(error).toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '浏览器运行环境安装失败' });
    expect(error.message).not.toContain('hidden command output');
    expect(events()).toEqual(['lock', 'probe:marked', 'source', 'update:empty']);
    expect(read(browserVersionPath)).toBeUndefined();
    state.failProbe = state.failInstall = false;
    await ensureBrowserRuntime({ ...vm });
    expect(events().filter(event => event === 'update:empty')).toHaveLength(2);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it('源配置原子替换失败时旧源保持完整，不执行 apt', async () => {
    const { vm, events, path, read } = await fakeVm({ failSource: true });
    await mkdir(path('etc/apt/sources.list.d'), { recursive: true });
    await writeFile(path(source), 'previous source');
    await expect(ensureBrowserRuntime(vm)).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE', message: 'Chrome 安装源配置失败',
    });
    expect(read(source)).toBe('previous source');
    expect(events()).toEqual(['lock', 'source']);
  });

  it('标记原子替换失败时保留原内容', async () => {
    const { vm, read } = await fakeVm({ marker, probeVersion: '144.0.1.2', failMarker: true });
    await expect(ensureBrowserRuntime(vm)).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE', message: '浏览器运行环境版本标记写入失败',
    });
    expect(read(browserVersionPath)).toBe(marker);
  });

  it.each([
    { failProbe: true },
    { probeVersion: '143.0.7499.146bad' },
  ])('安装后探测失败时不写版本标记 %j', async failure => {
    const { vm, events, read } = await fakeVm(failure);
    await expect(ensureBrowserRuntime(vm)).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE', message: '浏览器运行环境安装后校验失败',
    });
    expect(events()).not.toContain('marker');
    expect(read(browserVersionPath)).toBeUndefined();
  });

  it('已有标记时探测超时报 TIMEOUT，不触发重装或泄露命令输出', async () => {
    const { vm, events, read } = await fakeVm({ marker, probeTimeout: true });
    await expect(ensureBrowserRuntime(vm)).rejects.toMatchObject({ code: 'TIMEOUT', message: '虚拟机命令超时' });
    expect(events()).toEqual(['lock']);
    expect(read(browserVersionPath)).toBe(marker);
  });

  it.each([
    ['TIMEOUT', '虚拟机命令超时'],
    ['CANCELLED', '虚拟机操作已取消'],
  ] as const)('透传宿主的 %s 和固定文案，不泄露命令输出', async (code, message) => {
    const original = fault(code, message);
    const { vm, calls } = await fakeVm({ error: original });
    const signal = new AbortController().signal;
    const error = await ensureBrowserRuntime(vm, { signal }).catch(err => err);
    expect(error).toBe(original);
    expect(error).toMatchObject({ code, message });
    expect(error.message).not.toContain('hidden command output');
    expect(calls).toHaveLength(2);
    expect(calls[0].options?.signal).toBe(signal);
    expect(calls[1].options?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1].options?.signal).not.toBe(signal);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(calls[1].options!.signal!, 'abort')).toHaveLength(0);
  });

  it('虚拟机命令抛出的普通异常包装为不含内部信息的 EngineFault', async () => {
    const { vm } = await fakeVm({ error: new Error('secret internal failure') });
    const error = await ensureBrowserRuntime(vm).catch(err => err);
    expect(error).toBeInstanceOf(EngineFault);
    expect(error).toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE' }, message: '浏览器运行环境准备失败' });
    expect(error.message).not.toContain('secret');
  });
});
