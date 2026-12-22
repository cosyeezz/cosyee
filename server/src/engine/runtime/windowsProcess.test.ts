import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { DriverProcess } from '../contract.js';
import { createWindowsSpawn } from './windowsProcess.js';

it('没有可用的 Windows 绑定时明确失败', () => {
  expect(() => createWindowsSpawn(null)).toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
});

// 原生专项由隔离环境显式启用。启用后缺少依赖必须直接报错。
if (process.platform === 'win32' && process.env.COSYEE_TEST_WINDOWS_JOB === '1') describe('Windows Job 实机', async () => {
  const { loadWindowsNative } = await import('./windowsNative.js');
  const native = loadWindowsNative() as {
    load(name: string): { func(signature: string): (...args: (number | Buffer | null)[]) => number };
    address(buffer: Buffer): bigint;
  };
  const start = createWindowsSpawn(native);
  const lib = native.load('kernel32.dll');
  const open = lib.func('intptr_t OpenProcess(int, int, int)');
  const wait = lib.func('uint32 WaitForSingleObject(intptr_t, uint32)');
  const close = lib.func('int CloseHandle(intptr_t)');
  const tag = randomUUID();
  const base = process.env.COSYEE_HOME!;
  const relative = path.relative(tmpdir(), base);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !base.includes('cosyee-')) {
    throw new Error('Windows 探针需要隔离的 COSYEE_HOME');
  }
  const cwd = mkdtempSync(path.join(base, 'cosyee-引擎 空间-'));
  const script = path.join(cwd, '进程 probe.cjs');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
  Object.assign(env, {
    SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, USERPROFILE: cwd, COSYEE_HOME: cwd,
    W2_NODE: process.execPath, W2_SCRIPT: script, W2_TAG: tag, Path: cwd, PATHEXT: '.CMD;.BAT;.EXE',
  });
  const options = { cwd, env };
  // 探针只接受本次标识；即使测试本身异常也会自动退出。
  writeFileSync(script, String.raw`
const [token, role, ...args] = process.argv.slice(2);
if (token !== process.env.W2_TAG) process.exit(91);
const timer = setTimeout(() => process.exit(92), 12000);
const say = (...v) => console.log(JSON.stringify([token, process.pid, ...v]));
if (role === 'fast') {
  say(args, process.cwd(), process.env.W2_VALUE, process.env.W2_DROP ?? null);
  process.stderr.write('ok');
  process.exitCode = 37;
  clearTimeout(timer);
} else if (role === 'ignored') {
  process.stdout.write('a'.repeat(256 * 1024));
  process.stderr.write('b'.repeat(256 * 1024));
  process.exitCode = 38;
  clearTimeout(timer);
} else if (role === 'echo') {
  process.stdin.pipe(process.stdout);
  process.stdin.on('end', () => clearTimeout(timer));
} else if (role === 'idle') {
  say();
} else if (role === 'leaf') {
  say();
} else if (role === 'tree' || role === 'late') {
  const launch = async () => {
    const leaves = await Promise.all([true, false].map(async detached => {
      const leaf = require('node:child_process').spawn(process.execPath, [__filename, token, 'leaf'],
        { detached, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const [buf] = await require('node:events').once(leaf.stdout, 'data');
      require('node:assert/strict').deepEqual(JSON.parse(buf.toString()), [token, leaf.pid]);
      return leaf.pid;
    }));
    say(...leaves);
  };
  if (role === 'late') {
    process.stdin.resume();
    process.stdin.on('end', launch);
  } else {
    launch();
    process.stdin.once('data', () => process.exit(42));
  }
} else if (role === 'sealed') {
  const launch = () => require('node:child_process').spawn(process.execPath, [__filename, token, 'fast'],
    { detached: true, windowsHide: true, stdio: 'ignore' });
  launch().once('exit', code => {
    if (code !== 37) process.exit(96);
    say();
    process.stdin.once('data', () => {
      const blocked = error => process.exit(error.syscall?.startsWith('spawn') &&
        ['UNKNOWN', 'EACCES', 'EPERM'].includes(error.code) ? 39 : 97);
      try { launch().once('error', blocked).once('spawn', () => process.exit(98)); }
      catch (error) { blocked(error); }
    });
  });
} else if (role === 'holder') {
  const leaf = require('node:child_process').spawn(process.execPath, [__filename, token, 'leaf'],
    { windowsHide: true, detached: true, stdio: ['ignore','inherit','inherit'] });
  leaf.unref();
  process.stdin.once('data', () => {
    say('final');
    process.stdin.destroy();
    process.exitCode = 43;
    clearTimeout(timer);
  });
} else process.exit(93);
`);

  const probe = (role: string, signal?: AbortSignal) =>
    start(process.execPath, [script, tag, role], { ...options, signal });

  function withOverride(name: string, replacement: (...args: never[]) => number) {
    return createWindowsSpawn({
      address: native.address,
      load: () => ({
        func: (signature: string) => signature.includes(' ' + name + '(') ? replacement : lib.func(signature),
      }),
    });
  }

  async function ids(child: DriverProcess['child']) {
    const [buf] = await once(child.stdout!, 'data');
    const [token, ...pids] = JSON.parse(buf.toString());
    expect(token).toBe(tag);
    return pids as number[];
  }

  function observe(pids: number[]) {
    const handles: number[] = [];
    try {
      for (const pid of pids) {
        const handle = open(0x100000, 0, pid);
        expect(handle).toBeTruthy();
        handles.push(handle);
        expect(wait(handle, 0)).toBe(258);
      }
      return {
        gone: () => handles.every(h => wait(h, 0) === 0),
        release: () => handles.forEach(h => close(h)),
      };
    } catch (e) {
      handles.forEach(h => close(h));
      throw e;
    }
  }

  it('同步返回真实 PID；短进程保留 Unicode、引号、反斜线、空参数、环境和退出码', async () => {
    const args = ['', '空 格', 'a"b', 'a\\\\"b', '末尾\\', '%X% & | ^ !', '😀'];
    const proc = start(process.execPath, [script, tag, 'fast', ...args], {
      cwd, env: { ...env, w2_value: '旧', W2_VALUE: '新', W2_DROP: '旧', w2_drop: undefined },
    });
    expect(proc.pid).toBeGreaterThan(0);
    expect(proc.child.pid).toBe(proc.pid);
    const [out, err, result, exit] = await Promise.all([
      text(proc.child.stdout!), text(proc.child.stderr!), proc.exited, once(proc.child, 'exit'),
    ]);
    expect(JSON.parse(out)).toEqual([tag, proc.pid, args, cwd, '新', null]);
    expect(err).toBe('ok');
    expect(result).toEqual({ code: 37, signal: null });
    expect(exit).toEqual([37, null]);
    await proc.stop();
  });

  it('短进程自然退出后，暂停的最后一条 JSON 先于退出通知', async () => {
    const proc = probe('fast');
    const events: string[] = [];
    const stdout = proc.child.stdout!;
    const stderr = proc.child.stderr!;
    let last = '';
    stdout.setEncoding('utf8').on('data', chunk => { last += chunk; }).pause();
    stdout.once('end', () => events.push('stdout'));
    stderr.once('end', () => events.push('stderr'));
    stderr.resume();
    proc.child.once('exit', () => events.push('exit'));
    void proc.exited.then(() => events.push('exited'));
    try {
      await expect.poll(() => proc.child.exitCode, { interval: 10, timeout: 2900 }).toBe(37);
      expect(proc.child.stdin!.destroyed).toBe(true);
      await delay(0);
      expect(events).toEqual(['stderr']);
      stdout.resume();
      const result = await proc.exited;
      expect(JSON.parse(last)).toEqual([tag, proc.pid, [], cwd, null, null]);
      expect(result.code).toBe(37);
      expect(events).toEqual(['stderr', 'stdout', 'exit', 'exited']);
    } finally { await proc.stop(); }
  });

  it('没有输出消费者时，两路超过管道容量也能自然退出', async () => {
    const proc = probe('ignored');
    try {
      let code: number | null = null;
      void proc.exited.then(result => { code = result.code; });
      await expect.poll(() => [code, proc.child.stdout!.readableLength, proc.child.stderr!.readableLength],
        { interval: 20, timeout: 2900 }).toEqual([38, 0, 0]);
    } finally { await proc.stop(); }
  });

  it.each(['stop', 'abort'])('实机 %s 在末帧暂停时完成并回收流', async action => {
    const controller = new AbortController();
    const proc = probe('fast', controller.signal);
    const out = proc.child.stdout!;
    const err = proc.child.stderr!;
    out.on('data', () => {}).pause();
    err.on('data', () => {}).pause();
    try {
      await expect.poll(() => proc.child.exitCode, { interval: 10, timeout: 2900 }).toBe(37);
      const at = performance.now();
      if (action === 'abort') controller.abort();
      const first = proc.stop();
      expect(proc.stop()).toBe(first);
      await first;
      expect(performance.now() - at).toBeLessThan(3000);
      expect(out.destroyed && err.destroyed).toBe(true);
    } finally { out.resume(); err.resume(); await proc.stop(); }
  });

  it('按 PATH 与 PATHEXT 运行自建 cmd / bat 并拒绝二次解析', async () => {
    for (const ext of ['cmd', 'bat']) {
      const name = '脚本 ' + ext;
      writeFileSync(path.join(cwd, name + '.' + ext), '@"%W2_NODE%" "%W2_SCRIPT%" %*\r\n');
      const args = ['带 空格', '', '中文'];
      const proc = start(name, [tag, 'fast', ...args], options);
      const [out, err, exit] = await Promise.all([text(proc.child.stdout!), text(proc.child.stderr!), proc.exited]);
      expect(JSON.parse(out)).toEqual([tag, expect.any(Number), args, cwd, null, null]);
      expect(err).toBe('ok');
      expect(exit.code).toBe(37);
      expect(() => start(name, ['%PATH%'], options)).toThrowError(/安全/);
    }
  });

  it('输出暂停时写端收到背压，恢复后字节完整', async () => {
    const proc = probe('echo');
    try {
      const input = Buffer.alloc(2 * 1024 * 1024, 'ab');
      proc.child.stdout!.pause();
      let written = false;
      expect(proc.child.stdin!.write(input, () => { written = true; })).toBe(false);
      await delay(80);
      expect(written).toBe(false);
      const output = text(proc.child.stdout!);
      proc.child.stdin!.end();
      expect((await output) === input.toString()).toBe(true);
      expect((await proc.exited).code).toBe(0);
    } finally { await proc.stop(); }
  });

  it('预取消、缺失文件、错误 cwd 同步失败；运行取消打断宽限期', async () => {
    const controller = new AbortController();
    expect(() => probe('idle', AbortSignal.abort())).toThrowError(expect.objectContaining({ code: 'CANCELLED' }));
    expect(() => start('missing-' + tag, [], options)).toThrowError(/找不到/);
    expect(() => start(process.execPath, [script, tag, 'idle'], { env, cwd: path.join(cwd, tag) }))
      .toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
    const proc = probe('idle', controller.signal);
    await ids(proc.child);
    const stopped = proc.stop({ graceMs: 10000 });
    const at = performance.now();
    controller.abort();
    await stopped;
    expect(performance.now() - at).toBeLessThan(3000);
    expect((await proc.exited).code).toBe(1);
  });

  it.each(['stop', 'natural', 'late', 'holder'])('%s 等待树退出并保留同级', async mode => {
    const peer = probe('idle');
    const proc = probe(mode === 'late' || mode === 'holder' ? mode : 'tree');
    try {
      const stop = mode === 'late' ? proc.stop({ graceMs: 1200 }) : undefined;
      const pids = await ids(proc.child);
      expect(pids).toHaveLength(mode === 'holder' ? 1 : 3);
      if (mode !== 'holder') expect(pids[0]).toBe(proc.pid);
      const tree = observe(pids);
      try {
        const at = performance.now();
        let tail = '';
        if (mode === 'holder') {
          const stdout = proc.child.stdout!;
          stdout.on('data', chunk => { tail += chunk; }).pause();
          const delivered = vi.fn();
          void proc.exited.then(delivered);
          proc.child.stdin!.write('exit');
          await expect.poll(() => tree.gone() && proc.child.stdin!.destroyed,
            { interval: 10, timeout: 2900 }).toBe(true);
          expect(delivered).not.toHaveBeenCalled();
          stdout.resume();
        } else if (mode === 'natural') proc.child.stdin!.write('exit');
        else {
          const stopped = stop ?? proc.stop();
          expect(proc.stop()).toBe(stopped);
          await stopped;
        }
        expect((await proc.exited).code).toBe(mode === 'natural' ? 42 : mode === 'holder' ? 43 : 1);
        if (mode === 'holder') expect(JSON.parse(tail)).toEqual([tag, proc.pid, 'final']);
        expect(tree.gone()).toBe(true);
        expect(performance.now() - at).toBeLessThan(3000);
        expect(peer.child.exitCode).toBeNull();
        const sibling = observe([peer.pid]);
        sibling.release();
      } finally { tree.release(); }
    } finally { await Promise.all([proc.stop(), peer.stop()]); }
  });

  it('同一探针在停止前可派生，停止开始后即使终止动作延迟也不能再派生', async () => {
    const launch = withOverride('TerminateJobObject', () => 1);
    const proc = launch(process.execPath, [script, tag, 'sealed'], options);
    expect(await ids(proc.child)).toEqual([proc.pid]);
    const stopped = proc.stop();
    proc.child.stdin!.write('try');
    await stopped;
    expect((await proc.exited).code).toBe(39);
  });

  it('创建前验证管道身份和属性，创建后复核 Job，失败时清理已创建的成员', async () => {
    const args = [script, tag, 'idle'];
    const unavailable = expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' });
    const wrong = withOverride('GetNamedPipeClientProcessId', (_h: number, out: Buffer) => {
      out.writeUInt32LE(0);
      return 1;
    });
    expect(() => wrong(process.execPath, args, options)).toThrowError(unavailable);
    const attributes: number[][] = [];
    const update = lib.func('int UpdateProcThreadAttribute(void *, int, size_t, void *, size_t, void *, void *)');
    const refused = withOverride('UpdateProcThreadAttribute', (list: Buffer, flags: number, key: number, value: Buffer, size: number) => {
      attributes.push([key, size]);
      if (key === 0x20002) return 0;
      return update(list, flags, key, value, size, null, null);
    });
    expect(() => refused(process.execPath, args, options)).toThrowError(unavailable);
    expect(attributes).toEqual([[0x2000d, 8], [0x20002, 24]]);

    const getPid = lib.func('uint32 GetProcessId(intptr_t)');
    let child = 0;
    const denied = withOverride('IsProcessInJob', (h: number) => {
      child = open(0x100000, 0, getPid(h));
      return 0;
    });
    try {
      expect(() => denied(process.execPath, args, options)).toThrowError(unavailable);
      expect(child).toBeTruthy();
      await expect.poll(() => wait(child, 0), { interval: 10, timeout: 2900 }).toBe(0);
    } finally { if (child) close(child); }
  });

  it.each(['failure', 'timeout'])('终止异常 %s 报错且通过关闭 Job 回收', async mode => {
    const launch = withOverride('TerminateJobObject', () => mode === 'failure' ? 0 : 1);
    const proc = launch(process.execPath, [script, tag, 'idle'], options);
    const tree = observe(await ids(proc.child));
    const error = vi.fn();
    proc.child.on('error', error);
    try {
      if (mode === 'timeout') vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      const stopped = proc.stop();
      const rejected = expect(stopped).rejects.toMatchObject({ code: 'INTERNAL' });
      if (mode === 'timeout') vi.advanceTimersByTime(3100);
      await rejected;
      await expect(proc.exited).rejects.toMatchObject({ code: 'INTERNAL' });
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0].cause.message).toContain(mode === 'failure' ? 'TerminateJobObject' : '超时');
      vi.useRealTimers();
      await expect.poll(tree.gone, { interval: 10, timeout: 2900 }).toBe(true);
    } finally {
      vi.useRealTimers();
      tree.release();
    }
  });

  it('宿主直接退出后 Job 最后一个句柄关闭，连同 detached 孙进程一起回收', async () => {
    const { build }: typeof import('esbuild') = createRequire(import.meta.url)('esbuild');
    const loader = new URL('./windowsNative.ts', import.meta.url);
    const bundled = (await build({
      stdin: {
        contents: `export { createWindowsSpawn } from './windowsProcess.ts';
                   export { loadWindowsNative } from './windowsNative.ts';`,
        resolveDir: path.dirname(fileURLToPath(loader)),
      },
      // node -e 没有源码文件地址，按模块各自的 URL 替换，让每个原生组件从自己的目录加载并校验。
      plugins: [{
        name: 'module-url',
        setup(build) {
          build.onLoad({ filter: /\.ts$/ }, async ({ path: file }) => ({
            contents: (await readFile(file, 'utf8')).replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href)),
            loader: 'ts',
          }));
        },
      }],
      platform: 'node', format: 'cjs', bundle: true, write: false, minify: true,
    })).outputFiles[0].text;
    const code = bundled + '\n' + String.raw`
const [file, token] = process.argv.slice(1);
if (token !== process.env.W2_TAG) process.exit(94);
const proc = module.exports.createWindowsSpawn(module.exports.loadWindowsNative())(process.execPath, [file, token, 'tree']);
proc.child.stdout.pipe(process.stdout);
setTimeout(() => process.exit(95), 12000);
`;
    const argv = ['-e', code, script, tag];
    // libuv 默认参数转义：引号前和末尾的反斜杠加倍；Windows 上限含终止符。
    const command = [process.execPath, ...argv].map(arg => /[ \t"]/.test(arg)
      ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"` : arg).join(' ');
    console.log('Windows Job node -e UTF-16 units including NUL:', command.length + 1);
    expect(command.length + 1).toBeLessThanOrEqual(32767);
    const host = spawn(process.execPath, argv, {
      cwd, env, windowsHide: true, stdio: 'pipe',
    });
    const exit = once(host, 'exit');
    try {
      const pids = await ids(host);
      expect(pids).toHaveLength(3);
      const tree = observe(pids);
      try {
        const at = performance.now();
        expect(host.kill('SIGKILL')).toBe(true);
        await exit;
        await expect.poll(tree.gone, { interval: 10, timeout: 2900 }).toBe(true);
        expect(performance.now() - at).toBeLessThan(3000);
      } finally { tree.release(); }
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
      await exit;
    }
  });
});
