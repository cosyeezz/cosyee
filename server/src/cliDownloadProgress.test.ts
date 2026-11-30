// 下载进度：定时读临时文件大小写进日志；kiro 下载临时文件的查找
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchContentLength, watchDownloadProgress } from './delegate/cliCommon.js';
import { findKiroDownload, pickKiroPackageSize } from './delegate/kirocliCli.js';
import { codebuddyNpmPrefix } from './delegate/codebuddy.js';
import { CodeBuddyCli } from './delegate/codebuddyCli.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dl-'));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('watchDownloadProgress', () => {
  it('文件变大时写一行已下载大小和速度，没变化不写，停止后不再写', () => {
    const file = path.join(dir, 'x.part');
    fs.writeFileSync(file, Buffer.alloc(1024 * 1024));
    const lines: string[] = [];
    let t = 0;
    const stop = watchDownloadProgress(() => file, (l) => lines.push(l), 1000, () => t);
    t += 1000;
    vi.advanceTimersByTime(1000); // 第一次只记基线
    expect(lines).toEqual([]);
    fs.writeFileSync(file, Buffer.alloc(3 * 1024 * 1024));
    t += 1000;
    vi.advanceTimersByTime(1000);
    expect(lines).toEqual(['下载中：已下载 3.0 MB，2.0 MB/s']);
    t += 1000;
    vi.advanceTimersByTime(1000); // 没变化
    expect(lines).toHaveLength(1);
    stop();
    fs.writeFileSync(file, Buffer.alloc(5 * 1024 * 1024));
    vi.advanceTimersByTime(5000);
    expect(lines).toHaveLength(1);
  });

  it('文件还没出现时不报错也不写', () => {
    const lines: string[] = [];
    const stop = watchDownloadProgress(() => null, (l) => lines.push(l), 1000);
    vi.advanceTimersByTime(3000);
    stop();
    expect(lines).toEqual([]);
  });
});

describe('findKiroDownload', () => {
  it('只取本次任务开始后改动的最新 .part，忽略旧残包', () => {
    const d = path.join(dir, 'kiro-cli-updates-501');
    fs.mkdirSync(d);
    const old = path.join(d, 'a.part');
    const cur = path.join(d, 'b.part');
    fs.writeFileSync(old, 'x');
    fs.writeFileSync(cur, 'x');
    fs.utimesSync(old, new Date(1_000_000), new Date(1_000_000));
    expect(findKiroDownload(2_000_000, dir)).toBe(cur);
    expect(findKiroDownload(Date.now() + 100_000, dir)).toBeNull();
  });

  it('临时目录里没有 kiro 目录返回 null', () => {
    expect(findKiroDownload(0, dir)).toBeNull();
  });
});

describe('codebuddyNpmPrefix', () => {
  it('从 npm 全局布局的入口路径推出 --prefix', () => {
    expect(codebuddyNpmPrefix('/h/.local/share/codebuddy-cli/2.179.0/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy')).toBe(
      '/h/.local/share/codebuddy-cli/2.179.0',
    );
    expect(codebuddyNpmPrefix('/usr/local/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy')).toBe('/usr/local');
    expect(codebuddyNpmPrefix('/c/Users/a/AppData/Roaming/npm/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy')).toBe(
      '/c/Users/a/AppData/Roaming/npm',
    );
  });
  it('不是 npm 全局布局返回 null', () => {
    expect(codebuddyNpmPrefix('/opt/codebuddy/bin/codebuddy')).toBeNull();
  });
  it('升级时 npm install 带上已安装位置的 --prefix', async () => {
    vi.useRealTimers();
    const execPath = '/h/p/2.179.0/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy';
    const calls: string[][] = [];
    const cli = new CodeBuddyCli({
      resolveCodeBuddy: () => ({ execPath, rawPath: '/h/.local/bin/codebuddy', installKind: 'npm' }),
      env: () => ({ PATH: '' }),
      statFile: () => ({ mtimeMs: 1, size: 1 }),
      runCommand: async (_c, args) => {
        calls.push(args);
        return { code: 0, stdout: '2.187.0', stderr: '' };
      },
      findNpm: () => '/usr/bin/npm',
    });
    await cli.update();
    await cli.waitForJob();
    expect(calls.find((a) => a[0] === 'install')).toEqual(['install', '-g', '--prefix', '/h/p/2.179.0', '@tencent-ai/codebuddy-code@latest']);
    cli.dispose();
  });
});

describe('带总大小的进度', () => {
  it('有总量时显示 已下载 / 总量（百分比）、速度和剩余时间', () => {
    const file = path.join(dir, 'y.part');
    fs.writeFileSync(file, Buffer.alloc(1024 * 1024));
    const lines: string[] = [];
    let t = 0;
    const stop = watchDownloadProgress(() => file, (l) => lines.push(l), 1000, () => t, () => 11 * 1024 * 1024);
    t += 1000;
    vi.advanceTimersByTime(1000);
    fs.writeFileSync(file, Buffer.alloc(3 * 1024 * 1024));
    t += 1000;
    vi.advanceTimersByTime(1000);
    stop();
    expect(lines).toEqual(['下载中：3.0 MB / 11.0 MB（27%），2.0 MB/s，剩余约 4 秒']);
  });
});

describe('fetchContentLength', () => {
  const mk = (res: () => Response | Promise<Response>) => (async () => res()) as unknown as typeof globalThis.fetch;
  it('读 Content-Length；失败或没有返回 null', async () => {
    vi.useRealTimers();
    expect(await fetchContentLength(mk(() => new Response(null, { headers: { 'content-length': '12345' } })), 'https://x')).toBe(12345);
    expect(await fetchContentLength(mk(() => new Response(null, { status: 404 })), 'https://x')).toBeNull();
    expect(await fetchContentLength(mk(() => { throw new Error('net'); }), 'https://x')).toBeNull();
  });
});

describe('pickKiroPackageSize', () => {
  const manifest = {
    packages: [
      { os: 'macos', architecture: 'universal', targetTriple: 'universal-apple-darwin', fileType: 'zip', size: 2 },
      { os: 'macos', architecture: 'universal', targetTriple: 'universal-apple-darwin', fileType: 'tarGz', size: 1 },
      { os: 'linux', architecture: 'x86_64', targetTriple: 'x86_64-unknown-linux-musl', fileType: 'tarGz', size: 3 },
      { os: 'linux', architecture: 'x86_64', targetTriple: 'x86_64-unknown-linux-gnu', fileType: 'tarGz', size: 4 },
    ],
  };
  it('按系统和架构挑 tar.gz 包', () => {
    expect(pickKiroPackageSize(manifest, 'darwin', 'arm64')).toBe(1);
    expect(pickKiroPackageSize(manifest, 'linux', 'x64')).toBe(4);
    expect(pickKiroPackageSize(manifest, 'linux', 'arm64')).toBeNull();
    expect(pickKiroPackageSize(manifest, 'win32', 'x64')).toBeNull();
    expect(pickKiroPackageSize({}, 'darwin', 'arm64')).toBeNull();
  });
});
