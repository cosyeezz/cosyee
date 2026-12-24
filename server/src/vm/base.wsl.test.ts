import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createVmHost } from './vm.ts';

const name = process.env.COSYEE_ENGINE_WSL_DISTRO ?? '';
const root = process.env.COSYEE_ENGINE_VM_DIR ?? '';
const enabled = process.platform === 'win32' && process.env.COSYEE_ENGINE_WSL === '1' && root && /^cosyee-engine-test-vmbase-[a-f0-9]{8}$/.test(name);

it.runIf(enabled)('专用发行版可在导入后重启初始化，重复 ensure 不重装', async () => {
  const vm = createVmHost({ name, disk: join(root, name) });
  vm.onState(status => console.log(name, status));
  try {
    await vm.ensure();
    const probe = ['bash', '-ec', 'node -v; mihomo -v; bwrap --version; nft --version; python3 --version; stat -c %z /opt/engine/version /usr/local/bin/mihomo'];
    const first = await vm.exec(probe);
    console.log(first);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('v24.24.0');
    expect(first.stdout).toContain('v1.19.35 ');
    await vm.ensure();
    expect(await vm.exec(probe)).toEqual(first);
  } finally {
    await vm.stop();
  }
  // 服务重启后仍认得出已经装好，不会显示“上次安装没有完成”。
  const { version } = await vm.status();
  expect(version).toBeTruthy();
  const later = await createVmHost({ name, disk: join(root, name) }).status();
  expect(later).toMatchObject({ kind: 'wsl2', state: 'stopped', version });
  expect(later.reason).toBeUndefined();
}, 900_000);
