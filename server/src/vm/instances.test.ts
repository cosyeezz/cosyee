import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createInstanceHost, unregisterInstance, VmRegistry } from './instances.js';
import { unregisterVm } from './vm.js';

vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn() }));
let home: string;
const legacy = 'cosyee-engine-test-registry';
beforeEach(async () => {
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', legacy);
  home = await mkdtemp(join(tmpdir(), 'cosyee-engine-test-registry-'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(spawn).mockReset();
  await rm(home, { recursive: true, force: true });
});

it('旧机只登记一次，空表重开和同名新建不复用身份；移除登记不碰磁盘', async () => {
  const registry = await VmRegistry.open(home);
  const old = registry.get('legacy');
  expect(old.distro).toBe(legacy);
  expect(registry.homeFor('legacy')).toBe(home);
  await mkdir(join(home, legacy));
  await writeFile(join(home, legacy, 'engine-owner'), legacy);
  await registry.remove(old.id);
  expect(await readFile(join(home, legacy, 'engine-owner'), 'utf8')).toBe(legacy);
  const reopened = await VmRegistry.open(home);
  expect(reopened.list()).toEqual([]);
  expect(() => reopened.get(old.id)).toThrow('不存在');
  expect(() => reopened.homeFor('../')).toThrow('不存在');
  const fresh = await reopened.create(old.name);
  expect(fresh.id).not.toBe(old.id);
  expect(fresh.distro).not.toBe(old.distro);
  await expect(unregisterInstance(old, home)).rejects.toThrow('登记');
  expect(spawn).not.toHaveBeenCalled();
});

it('并发创建和修改串行落盘，重命名与目录只影响选中实例，不泄露引用', async () => {
  const registry = await VmRegistry.open(home);
  const [a, b] = await Promise.all([registry.create(' A '), registry.create('B')]);
  expect(a.name).toBe('A');
  expect(registry.homeFor(a.id)).not.toBe(registry.homeFor(b.id));
  expect(createInstanceHost(a, home)).not.toBe(createInstanceHost(b, home));
  await expect(registry.rename(a.id, 'b')).rejects.toThrow('重复');
  await expect(registry.create('  ')).rejects.toThrow('名称');
  expect(registry.get(a.id)).toEqual(a);
  const dirs = [{ host: join(home, 'data'), guest: '/data', readOnly: true }];
  await Promise.all([registry.rename(a.id, '新名称'), registry.setDirectories(a.id, dirs)]);
  registry.get(a.id).directories.length = 0;
  registry.list().length = 0;
  expect(registry.get(a.id).directories).toEqual(dirs);
  const reopened = await VmRegistry.open(home);
  expect(reopened.get(a.id)).toEqual({ ...a, name: '新名称', directories: dirs });
  expect(reopened.get(b.id)).toEqual(b);
  await expect(unregisterInstance({ ...a, distro: b.distro }, home)).rejects.toThrow('不匹配');
  expect(spawn).not.toHaveBeenCalled();
});

it('测试登记从空表建两机，不能跨根复用、混入正式名或在释放后注销', async () => {
  const lab = await VmRegistry.createTestHome();
  try {
    const registry = await VmRegistry.open(lab.home);
    expect(registry.list()).toEqual([]);
    const [a, b] = await Promise.all([registry.create('A'), registry.create('B')]);
    expect(a.distro).toBe(`cosyee-engine-test-${a.id}`);
    expect(b.distro).toBe(`cosyee-engine-test-${b.id}`);
    expect((await VmRegistry.open(lab.home)).list()).toEqual([a, b]);
    expect(() => createInstanceHost(a, home)).toThrow('不匹配');
    await expect(unregisterInstance({ ...a, distro: `cosyee-engine-vm-${a.id}` }, lab.home)).rejects.toThrow('不匹配');
    await expect(unregisterInstance({ ...a, distro: b.distro }, lab.home)).rejects.toThrow('不匹配');
    lab.release();
    await expect(unregisterInstance(a, lab.home)).rejects.toThrow('不匹配');
    expect(spawn).not.toHaveBeenCalled();
  } finally { lab.release(); await rm(lab.home, { recursive: true, force: true }); }
});

it('损坏的登记拒绝重建', async () => {
  await writeFile(join(home, 'vm-instances.json'), '{');
  await expect(VmRegistry.open(home)).rejects.toThrow();
  expect(await readFile(join(home, 'vm-instances.json'), 'utf8')).toBe('{');
});

it('注销核对登记、磁盘、归属和停机状态，仅对匹配的发行版发出注销命令', async () => {
  const registry = await VmRegistry.open(home);
  const row = registry.get('legacy');
  const disk = join(home, legacy);
  await mkdir(disk);
  let base = home, running = '', code = 0;
  const commands: string[][] = [];
  vi.mocked(spawn).mockImplementation(((_file: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      if (args[0] === '-NoProfile') child.stdout.write(base);
      else if (args[0] === '--list') child.stdout.write(running);
      else commands.push(args);
      child.emit('close', args[0] === '--unregister' ? code : 0);
    });
    return child;
  }) as unknown as typeof spawn);
  const remove = () => process.platform === 'win32' ? unregisterInstance(row, home) : unregisterVm({ name: legacy, disk }, 'win32');
  await expect(remove()).rejects.toThrow('不属于');
  base = disk;
  await expect(remove()).rejects.toThrow('不属于');
  await writeFile(join(disk, 'engine-owner'), legacy);
  running = legacy;
  await expect(remove()).rejects.toThrow('停止');
  expect(commands).toEqual([]);
  running = '';
  code = 1;
  await expect(remove()).rejects.toThrow('注销');
  code = 0;
  await remove();
  expect(commands).toEqual([['--unregister', legacy], ['--unregister', legacy]]);
  expect((await VmRegistry.open(home)).get(row.id)).toEqual(row);
  base = '';
  await remove();
  expect(commands).toHaveLength(2);
  await writeFile(join(disk, 'ext4.vhdx'), 'synthetic');
  await expect(remove()).rejects.toThrow('未登记');
  expect(commands).toHaveLength(2);
});
