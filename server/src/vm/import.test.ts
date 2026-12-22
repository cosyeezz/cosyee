import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createVmHost, wslConf } from './vm.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('./image.ts', () => ({ wslConf: 'isolated', prepareImage: vi.fn() }));
vi.mock('./assets.ts', async () => ({ ...await vi.importActual('./assets.ts'), ensureAsset: vi.fn() }));

const name = 'cosyee-engine-test-vmbase-unit';
async function fixture() {
  const disk = await mkdtemp(join(tmpdir(), 'cosyee-import-'));
  const state = { base: '', imports: 0, commands: [] as string[] };
  vi.mocked(spawn).mockImplementation(((file: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
    const command = args.join(' ');
    state.commands.push(command);
    queueMicrotask(() => {
      let code = 0;
      if (file.endsWith('powershell.exe')) child.stdout.write(state.base);
      else if (args[0] === '--import') {
        if (++state.imports === 1) code = 1;
        else state.base = disk;
      } else if (command.endsWith('cat /etc/wsl.conf')) child.stdout.write(wslConf);
      else if (command.endsWith('cat /opt/engine/version')) child.stdout.write('1-node24.24.0');
      child.emit('close', code);
    });
    return child;
  }) as unknown as typeof spawn);
  return { disk, state, vm: createVmHost({ name, disk }, 'win32') };
}

it('导入失败保留归属和原因，再次 ensure 恢复，不重复导入', async () => {
  const { disk, state, vm } = await fixture();
  await expect(vm.ensure()).rejects.toThrow('导入专用发行版失败');
  expect(await vm.status()).toMatchObject({ state: 'fault', reason: expect.stringContaining('导入') });
  expect(await readFile(join(disk, 'engine-owner'), 'utf8')).toBe(name);
  await vm.ensure();
  await vm.ensure();
  expect(state.imports).toBe(2);
  expect(state.commands.join('\n')).not.toMatch(/--unregister|apt-get/);
});

it('同名异目录、标记不匹配及未注册的磁盘均不启动、不删除', async () => {
  const { disk, state, vm } = await fixture();
  state.base = join(disk, 'foreign');
  await writeFile(join(disk, 'engine-owner'), name);
  await expect(vm.ensure()).rejects.toThrow('不属于');
  state.base = disk;
  await writeFile(join(disk, 'engine-owner'), 'someone');
  await expect(vm.ensure()).rejects.toThrow('不属于');
  state.base = '';
  await writeFile(join(disk, 'engine-owner'), name);
  await writeFile(join(disk, 'ext4.vhdx'), 'keep');
  await expect(vm.ensure()).rejects.toThrow('未注册');
  expect(await readFile(join(disk, 'ext4.vhdx'), 'utf8')).toBe('keep');
  expect(state.commands.every(cmd => cmd.startsWith('-NoProfile'))).toBe(true);
});
