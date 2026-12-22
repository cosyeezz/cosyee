import { it, expect } from 'vitest';
import { join } from 'node:path';
import { createVmHost, ensureBrowserRuntime, nodeDigest, ubuntuDigest } from '../../vm/vm.ts';

const root = process.env.COSYEE_ENGINE_VM_DIR;
const name = process.env.COSYEE_ENGINE_WSL_DISTRO;

// 仅操作显式指定且由本次测试专用的发行版；由调用方核对磁盘并注销。
it.skipIf(!root || !name || process.env.COSYEE_ENGINE_WSL_BROWSER !== '1')('安装并验证虚拟机浏览器运行环境', async () => {
  expect(name).toMatch(/^cosyee-engine-test-vmbrowser-[a-f0-9]{12}$/);
  const vm = createVmHost({ name: name!, disk: join(root!, name!),
    rootfs: join(root!, ubuntuDigest, 'asset'), node: join(root!, nodeDigest, 'asset') });
  await vm.ensure({ onProgress: s => console.log(s.state, s.progress) });
  await ensureBrowserRuntime(vm);
  const version = await vm.exec(['head', '-1', '/opt/engine/browser-version']);
  expect(version.stdout).toMatch(/^1 \d+\./);
  console.log('浏览器运行环境', version.stdout.trim());
}, 1_500_000);
