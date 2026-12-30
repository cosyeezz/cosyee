import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { cliRoot } from '../../vm/install.js';
import { createVmHost } from '../../vm/vm.js';
import { placementGuestArch } from './processPlacement.js';
import { guestInstalls, placementVm } from './virtualPlacement.js';

vi.mock('../../vm/vm.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../vm/vm.js')>(), createVmHost: vi.fn(),
}));

const versions = { codex: '0.179.0', pi: '1.11.0' };

it('按后端选客体架构，旧版本回退只在本架构磁盘内查找', () => {
  expect(placementGuestArch('win32')).toBe('x64');
  expect(placementGuestArch('darwin')).toBe('arm64');
  const name = 'cosyee-engine-test-cli';
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', name);
  try {
    placementVm('/h', 'x64');
    expect(createVmHost).toHaveBeenLastCalledWith({ name, disk: path.join('/h', name) });
    placementVm('/h', 'arm64');
    expect(createVmHost).toHaveBeenLastCalledWith({ name, disk: path.join('/h', `${name}.arm64`) });
  } finally { vi.unstubAllEnvs(); }
});

it('ARM64 归档使用独立摘要，保留成员名和 Kiro 预解包方式', () => {
  const arm = guestInstalls('arm64', versions);
  expect(arm.claudeGuest).toMatchObject({
    url: 'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-arm64/-/claude-code-linux-arm64-2.1.357.tgz',
    sha512: '9e593a75d6349dadc6937bbbd1ec8bbff9093de01467e789a86498dfbeda94bdb3bd9fb7c896c2ae21e19901a0043f50b220202e3ac0a98b9f13c0e2fbed78a6',
  });
  expect(arm.agyGuest).toMatchObject({
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-arm/cli_linux_arm64.tar.gz',
    sha512: '4ccca64dd7eb8aafcc0513350f4d7f3b46c71c2a71751eca329a0c492b4c59fe627d9e741786dcba0fb02c70143747392eb1380573ce0629690868afee409265',
    member: 'antigravity',
  });
  expect(arm.kiroGuest).toMatchObject({
    url: 'https://prod.download.cli.kiro.dev/stable/3.14.0/kirocli-aarch64-linux.tar.gz',
    sha256: '91f0f9c65e30308d8b59a509ddcecda9f0c3c71cfa93750bff03468b53f4d02b', preunpack: 'kiro-runtime',
  });
});

it('七个 CLI 安装键按架构分离，x64 保留既有键，npm 包与版本不变', () => {
  const x64 = guestInstalls('x64', versions);
  const arm = guestInstalls('arm64', versions);
  for (const key of Object.keys(x64) as (keyof typeof x64)[]) {
    expect(cliRoot(arm[key])).not.toBe(cliRoot(x64[key]));
    if (x64[key].kind === 'npm') {
      expect(x64[key]).not.toHaveProperty('guestArch');
      expect(arm[key]).toEqual({ ...x64[key], guestArch: 'arm64' });
    }
  }
});
