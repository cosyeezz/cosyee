import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';

// Linux 也能验证路径、校验顺序和缓存。这里只替换文件与模块边界，不向系统加载测试字节。
const io = vi.hoisted(() => ({
  file: '', exists: vi.fn(), stat: vi.fn(), read: vi.fn(), require: vi.fn(), digest: vi.fn(),
}));
vi.mock('node:url', async original => ({
  ...await original<typeof import('node:url')>(), fileURLToPath: () => io.file,
}));
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(), existsSync: io.exists, statSync: io.stat, readFileSync: io.read,
}));
vi.mock('node:module', async original => ({
  ...await original<typeof import('node:module')>(), createRequire: () => io.require,
}));
vi.mock('node:crypto', async original => ({
  ...await original<typeof import('node:crypto')>(),
  createHash: () => ({ update: () => ({ digest: io.digest }) }),
}));

const root = join(tmpdir(), 'cosyee-windows-native-mock');
const release = join(root, 'server.mjs');
const binary = join(root, 'windows-native/koffi.node');
const source = join(root, 'server/src/engine/runtime/windowsNative.ts');
const addon = 'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node';

async function loader(file = release, platform = 'win32', arch = 'x64') {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform }, arch: { value: arch } }));
  io.file = file;
  io.stat.mockReturnValue({ size: 1_520_640 });
  io.digest.mockReturnValue('196305a93e64abcdbf4eec855df93546903c2dc31c511e076e609c9ceb7856e1');
  io.require.mockReturnValue({ version: '3.5.1', load: vi.fn(), address: vi.fn() });
  return (await import('./windowsNative.js')).loadWindowsNative;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

it.each([['linux', 'x64'], ['win32', 'arm64']])('拒绝 %s-%s 且不触碰原生文件', async (platform, arch) => {
  const load = await loader(source, platform, arch);
  expect(load).toThrow(`${platform}-${arch}`);
  expect(io.exists).not.toHaveBeenCalled();
  expect(io.stat).not.toHaveBeenCalled();
  expect(io.read).not.toHaveBeenCalled();
  expect(io.require).not.toHaveBeenCalled();
});

it.each([false, true])('开发树只取固定的本地平台包（server 内安装 %s）', async local => {
  io.exists.mockReturnValue(local);
  const load = await loader(source);
  load();
  expect(io.require).toHaveBeenCalledWith(join(root, local ? 'server' : '', addon));
});

it('发布包懒加载同级资源，成功后不重复读盘或加载', async () => {
  const load = await loader();
  expect(io.stat).not.toHaveBeenCalled();
  expect(io.read).not.toHaveBeenCalled();
  expect(io.require).not.toHaveBeenCalled();
  const first = load();
  expect(load()).toBe(first);
  expect(io.exists).not.toHaveBeenCalled();
  expect(io.stat).toHaveBeenCalledTimes(1);
  expect(io.read).toHaveBeenCalledWith(binary);
  expect(io.read).toHaveBeenCalledTimes(1);
  expect(io.require).toHaveBeenCalledWith(binary);
  expect(io.require).toHaveBeenCalledTimes(1);
});

it('缺件、截断或同尺寸篡改均在执行前拒绝，不回退 npm', async () => {
  const load = await loader();
  io.exists.mockReturnValue(true);
  io.stat.mockImplementationOnce(() => { throw new Error('ENOENT'); });
  expect(load).toThrow(/koffi 3\.5\.1.*windows-native.*ENOENT/);
  io.stat.mockReturnValueOnce({ size: 4 });
  expect(load).toThrow(/大小不匹配/);
  expect(io.read).not.toHaveBeenCalled();
  io.digest.mockReturnValueOnce('bad');
  expect(load).toThrow(/SHA-256/);
  expect(io.exists).not.toHaveBeenCalled();
  expect(io.require).not.toHaveBeenCalled();
});

it('报告 ABI、版本和接口错误，失败不缓存', async () => {
  const load = await loader();
  io.require.mockImplementationOnce(() => { throw new Error('ERR_DLOPEN_FAILED'); });
  expect(load).toThrow(/koffi 3\.5\.1.*ERR_DLOPEN_FAILED/);
  io.require.mockReturnValueOnce({ version: '3.5.0', load: vi.fn(), address: vi.fn() });
  expect(load).toThrow(/3\.5\.1.*3\.5\.0/);
  io.require.mockReturnValueOnce({ version: '3.5.1', address: vi.fn() });
  expect(load).toThrow(/接口不匹配/);
  io.require.mockReturnValueOnce({ version: '3.5.1', load: vi.fn() });
  expect(load).toThrow(/接口不匹配/);
  expect(load()).toMatchObject({ version: '3.5.1' });
});
