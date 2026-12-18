import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { create } from 'tar';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as native from '../src/engine/runtime/windowsNative.ts';
import { packageWindowsNative } from './windowsNative.ts';

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

const pkg = '@koromix/koffi-win32-x64';
const url = 'https://registry.npmjs.org/@koromix/koffi-win32-x64/-/koffi-win32-x64-3.5.1.tgz';
const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')).packages;
const pinned = lock[`node_modules/${pkg}`];
const fetchMock = vi.fn();
const parent = realpathSync(tmpdir());
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(parent, 'cosyee-windows-native-'));
  fetchMock.mockImplementation(async () => new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  const target = realpathSync(dir);
  expect(dirname(target)).toBe(parent);
  expect(basename(target)).toMatch(/^cosyee-windows-native-/);
  rmSync(target, { recursive: true, force: true, maxRetries: 5 });
});

it('锁定主包和 Windows x64 可选包的版本、来源与完整性', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(manifest.dependencies.koffi).toBe('3.5.1');
  expect(lock.server.dependencies.koffi).toBe(native.KOFFI_VERSION);
  expect(lock['node_modules/koffi']).toMatchObject({
    version: '3.5.1', integrity: expect.stringMatching(/^sha512-/), optionalDependencies: { [pkg]: '3.5.1' },
  });
  expect(pinned).toMatchObject({
    version: '3.5.1', resolved: url, cpu: ['x64'], os: ['win32'], optional: true,
    integrity: 'sha512-bQum9wgEKRQKlMSRdbt2AMFO14SJLgOqKiJUdoQLwQXu1Qx9nbj8lAVezayDk68ZbSSI+CyXLQYp0PD2OI06yg==',
  });
});

it('本地包遇到篡改直接失败，不联网补装', async () => {
  const file = join(dir, 'koffi.node');
  writeFileSync(file, 'broken');
  vi.spyOn(native, 'windowsNativePath').mockReturnValue(file);
  await expect(packageWindowsNative(dir)).rejects.toThrow(/原生文件 SHA-256/);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(existsSync(join(dir, 'windows-native'))).toBe(false);
});

it('许可不完整时不产出原生文件', async () => {
  const file = join(dir, 'koffi.node');
  writeFileSync(file, 'fixture');
  vi.spyOn(native, 'windowsNativePath').mockReturnValue(file);
  vi.spyOn(native, 'verifyWindowsNative').mockReturnValueOnce(undefined);
  vi.mocked(readFile).mockResolvedValueOnce(Buffer.from('fixture')).mockResolvedValueOnce(Buffer.from('broken'));
  await expect(packageWindowsNative(dir)).rejects.toThrow(/许可 SHA-256/);
  expect(existsSync(join(dir, 'windows-native'))).toBe(false);
});

it.each([{ version: '3.5.0' }, { resolved: 'https://example.invalid/archive.tgz' }, { integrity: '' }])(
  '非 Windows 构建在下载前拒绝无效锁 %j', async change => {
    vi.spyOn(native, 'windowsNativePath').mockReturnValue(join(dir, 'missing'));
    vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify({ packages: {
      [`node_modules/${pkg}`]: { ...pinned, ...change },
    } }));
    await expect(packageWindowsNative(dir)).rejects.toThrow(/package-lock/);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it('下载失败和超大响应均在解包前中止', async () => {
  vi.spyOn(native, 'windowsNativePath').mockReturnValue(join(dir, 'missing'));
  await expect(packageWindowsNative(dir)).rejects.toThrow(/HTTP 403/);
  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(2 * 1024 * 1024 + 1)));
  await expect(packageWindowsNative(dir)).rejects.toThrow(/归档过大/);
});

async function testArchive() {
  const file = join(dir, 'test.tgz');
  mkdirSync(join(dir, 'package/win32_x64'), { recursive: true });
  writeFileSync(join(dir, 'package/koffi.node'), 'decoy');
  writeFileSync(join(dir, 'package/win32_x64/koffi.node'), 'sample');
  await create({ cwd: dir, file, gzip: true }, ['package']);
  return readFileSync(file);
}

it('非 Windows 构建在解包前拒绝未通过 SHA-512 的归档', async () => {
  vi.spyOn(native, 'windowsNativePath').mockReturnValue(join(dir, 'missing'));
  fetchMock.mockResolvedValueOnce(new Response(await testArchive()));
  await expect(packageWindowsNative(dir)).rejects.toThrow(/SHA-512 不匹配/);
  expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'error' }));
  expect(existsSync(join(dir, 'windows-native'))).toBe(false);
});

it('归档校验后只取指定的普通文件，仍需通过解包后的 SHA-256', async () => {
  vi.spyOn(native, 'windowsNativePath').mockReturnValue(join(dir, 'missing'));
  const verify = vi.spyOn(native, 'verifyWindowsNative');
  const data = await testArchive();
  const integrity = 'sha512-' + createHash('sha512').update(data).digest('base64');
  vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify({ packages: {
    [`node_modules/${pkg}`]: { ...pinned, integrity },
  } }));
  fetchMock.mockResolvedValueOnce(new Response(data));
  await expect(packageWindowsNative(dir)).rejects.toThrow(/SHA-256/);
  expect(verify).toHaveBeenCalledWith(Buffer.from('sample'));
  expect(existsSync(join(dir, 'windows-native'))).toBe(false);
});

it.runIf(process.platform === 'win32' && process.arch === 'x64' && existsSync(native.windowsNativePath()))(
  'Windows npm ci 后开发与独立 bundle 均可调用 GetCurrentProcessId', async () => {
    const ffi = native.loadWindowsNative() as { load(name: string): { func(decl: string): () => number } };
    expect(ffi.load('kernel32.dll').func('uint32_t GetCurrentProcessId()')()).toBe(process.pid);
    const out = join(dir, 'server');
    await packageWindowsNative(out);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readdirSync(join(out, 'windows-native')).sort()).toEqual(['LICENSE.txt', 'koffi.node']);
    expect(readFileSync(join(out, 'windows-native/LICENSE.txt'), 'utf8')).toMatch(/MIT License[\s\S]*Copyright/);
    const outfile = join(out, 'server.mjs');
    await build({
      entryPoints: [fileURLToPath(new URL('../src/engine/runtime/windowsNative.ts', import.meta.url))],
      bundle: true, format: 'esm', platform: 'node', target: 'node22', minify: true, outfile,
    });
    // 子进程退出后再清理临时目录，避免 Windows 对已加载 DLL 的文件锁。
    const script = `import { loadWindowsNative } from ${JSON.stringify(pathToFileURL(outfile).href)};
      const pid = loadWindowsNative().load('kernel32.dll').func('uint32_t GetCurrentProcessId()')();
      if (pid !== process.pid) throw Error('PID mismatch');`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, windowsHide: true, timeout: 10_000 });
  },
);
