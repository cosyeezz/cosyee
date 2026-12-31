import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fault, type VmHost } from '../engine/contract.js';
import type { createVmLifecycle } from './lifecycle.js';

async function launch(file: string, args: string[]) {
  const child = spawn(file, args, { detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
}

export function requireLocalTerminal(local: boolean) {
  if (!local) throw fault('UNSUPPORTED', '仅可从本机打开虚拟机终端');
}

export async function openTerminal(distro: string, vm: Pick<VmHost, 'status'>,
  lifecycle: Pick<ReturnType<typeof createVmLifecycle>, 'acquire' | 'manuallyStopped'>, platform = process.platform, run = launch) {
  if (platform !== 'win32') throw fault('UNSUPPORTED', platform === 'darwin'
    ? 'macOS 虚拟机现有控制通道不提供交互式终端' : '仅支持 Windows WSL 终端');
  if (lifecycle.manuallyStopped()) throw fault('vm_not_running', '虚拟机已手动停止');
  // 只在核对状态和交接窗口期间防止空闲回收，不把外部窗口登记为永久占用。
  const lease = await lifecycle.acquire({ kind: 'background', id: 'terminal' }, { start: false });
  try {
    if ((await vm.status()).state !== 'running' || lifecycle.manuallyStopped()) throw fault('vm_not_running', '虚拟机未运行');
    const args = ['wsl.exe', '--distribution', distro];
    try {
      await run('wt.exe', args);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await run('conhost.exe', args);
    }
  } finally { lease.release(); }
}
