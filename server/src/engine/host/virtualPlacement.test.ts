import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const created: { name: string; disk: string }[] = [];
vi.mock('../../vm/vm.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../vm/vm.js')>();
  return { ...real, createVmHost: (options: { name: string; disk: string }) => {
    const vm = real.createVmHost(options);
    created.push(options);
    return vm;
  } };
});
const { placementVm } = await import('./virtualPlacement.js');

afterEach(() => { vi.unstubAllEnvs(); created.length = 0; });

it('默认用固定名，设了 COSYEE_ENGINE_VM_NAME 就换名和磁盘目录', () => {
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', '');
  placementVm('/h');
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'cosyee-engine-test-next');
  placementVm('/h');
  expect(created).toEqual([
    { name: 'cosyee-engine-v2', disk: path.join('/h', 'cosyee-engine-v2') },
    { name: 'cosyee-engine-test-next', disk: path.join('/h', 'cosyee-engine-test-next') },
  ]);
});

it.each(['Ubuntu-22.04', 'cosyee-engine-test-../x', 'cosyee-engine-other'])('拒绝不是引擎专用的名字：%s', name => {
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', name);
  expect(() => placementVm('/h')).toThrow('仅允许专用引擎发行版');
});
