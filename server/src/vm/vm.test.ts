import { describe, expect, it } from 'vitest';
import { createVmHost, wslConf } from './vm.ts';

const base = {
  name: 'cosyee-engine-test-h-unit-none',
  disk: 'F:/Cosyee-engine-vm/does-not-exist',
  rootfs: 'F:/Cosyee-engine-vm/rootfs.tar.gz',
  node: 'F:/Cosyee-engine-vm/node.tar.xz',
};

describe('专用虚拟机宿主安全边界', () => {
  it('只接受专用发行版名称', () => {
    for (const bad of ['Ubuntu-22.04', 'Ubuntu', 'cosyee-engine-test-', 'cosyee-engine-test-AbC',
      'cosyee-engine-test-' + 'a'.repeat(49), 'cosyee-engine-test-a/b', 'cosyee-engine-v1',
      'cosyee-engine-test-a_b', 'cosyee-engine-v2 ', '']) {
      expect(() => createVmHost({ ...base, name: bad }, 'linux'), bad)
        .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => createVmHost({ ...base, name: 'cosyee-engine-v2' }, 'linux')).not.toThrow();
    expect(() => createVmHost({ ...base, name: 'cosyee-engine-test-abc-123' }, 'linux')).not.toThrow();
  });

  it('非 Windows 平台返回不支持且不执行命令', async () => {
    const linux = createVmHost(base, 'linux');
    await expect(linux.status()).resolves.toMatchObject({ kind: 'none', state: 'unsupported' });
    await expect(linux.ensure()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(linux.exec(['true'])).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(() => linux.spawn(['true'])).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED' }));
    await expect(linux.stop()).resolves.toBeUndefined();
    const off = linux.onState(() => { throw new Error('不应收到状态'); });
    off();
    const mac = createVmHost(base, 'darwin');
    await expect(mac.status()).resolves.toMatchObject({ kind: 'macos', state: 'unsupported' });
    expect((await mac.status()).reason).toContain('macOS');
  });

  it('wsl.conf 禁用自动挂载、互操作和 Windows 路径', () => {
    expect(wslConf).toContain('[automount]\nenabled=false');
    expect(wslConf).toContain('[interop]\nenabled=false');
    expect(wslConf).toContain('appendWindowsPath=false');
    expect(wslConf).toContain('[boot]\nsystemd=false');
  });

  it.runIf(process.platform === 'win32')('Windows 上未启动时拒绝 exec/spawn，未拥有的发行版不终止', async () => {
    const vm = createVmHost(base, 'win32');
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(() => vm.spawn(['true'])).toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
    // 不存在的发行版只读注册表核对，不启动 WSL，也不会误 terminate。
    const status = await vm.status();
    expect(status).toMatchObject({ kind: 'wsl2', state: 'missing' });
    expect(status.diskBytes).toBeUndefined();
    await expect(vm.stop()).resolves.toBeUndefined();
  });
});
