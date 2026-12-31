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
  const state = { base: '', imports: 0, commands: [] as string[], wsl: 0, install: 0, afterInstall: 0, importError: '', installs: 0, held: 0 };
  vi.mocked(spawn).mockImplementation(((file: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), unref() {} });
    const command = args.join(' ');
    state.commands.push(command);
    // 占位进程和真的 cat 一样，输入管道关闭才退出。
    if (command.endsWith('LANG=C.UTF-8 cat')) {
      state.held++;
      child.stdin.once('finish', () => { state.held--; child.emit('close', 0); });
      return child;
    }
    queueMicrotask(() => {
      let code = 0;
      if (command.includes('runas')) {
        state.installs++;
        code = state.install;
        if (!code) state.wsl = state.afterInstall;
      } else if (args[0] === '--status') code = state.wsl;
      else if (file.endsWith('powershell.exe')) child.stdout.write(state.base);
      else if (args[0] === '--import') {
        if (++state.imports === 1) {
          code = 1;
          child.stdout.write(Buffer.from(state.importError, 'utf16le'));
        }
        else state.base = disk;
      } else if (command.endsWith('cat /etc/wsl.conf')) child.stdout.write(wslConf);
      else if (command.endsWith('cat /opt/engine/version')) child.stdout.write('1-node24.24.0');
      child.emit('close', code);
    });
    return child;
  }) as unknown as typeof spawn);
  return { disk, state, vm: createVmHost({ name, disk }, 'win32') };
}

it('隔离测试拒绝更改 Windows 组件，启动器不传 WSLENV、账号或宿主代理', async () => {
  const { disk, state } = await fixture();
  state.wsl = 1;
  const vm = createVmHost({ name, disk, forbidComponentInstall: true }, 'win32');
  vi.mocked(spawn).mockClear();
  await expect(vm.ensure()).rejects.toThrow('禁止修改系统组件');
  expect(state.installs).toBe(0);
  for (const call of vi.mocked(spawn).mock.calls) {
    const env = (call[2] as { env: NodeJS.ProcessEnv }).env;
    expect(env.PATH).toBeTruthy();
    expect(Object.keys(env).join(' ')).not.toMatch(/WSLENV|proxy|token|key|cosyee/i);
  }
});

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

it('打开期间留一个进程，免得 WSL 把空闲的发行版关掉；停止后释放，再打开重新留', async () => {
  const { state, vm } = await fixture();
  state.imports = 1;
  await vm.ensure();
  await vm.ensure();
  // 新的留守进程先起来，旧的随后退出，最后只剩一个。
  await vi.waitFor(() => expect(state.held).toBe(1));
  await vm.stop();
  await vi.waitFor(() => expect(state.held).toBe(0));
  await vm.ensure();
  expect(state.held).toBe(1);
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

const install = (commands: string[]) => commands.filter(c => c.includes('runas'));

it('缺 WSL 组件：提示、安装后同一次操作继续导入', async () => {
  const { disk, state, vm } = await fixture();
  state.wsl = 1;
  state.imports = 1;
  expect(await vm.status()).toMatchObject({ state: 'missing', needs: 'wsl' });
  await vm.ensure();
  expect(install(state.commands)).toHaveLength(1);
  expect(install(state.commands)[0]).toContain('--install --no-distribution');
  expect(state.imports).toBe(2);
  expect(await readFile(join(disk, 'engine-ready'), 'utf8')).toBe('1-node24.24.0');
  expect(await vm.status()).toMatchObject({ version: '1-node24.24.0' });
});

it('拒绝管理员确认：说明原因，可以重试', async () => {
  const { state, vm } = await fixture();
  state.wsl = 1;
  state.install = 1223;
  await expect(vm.ensure()).rejects.toThrow('已取消管理员确认');
  expect(await vm.status()).toMatchObject({ state: 'fault', reason: expect.stringContaining('已取消管理员确认') });
  state.install = 0;
  state.imports = 1;
  await vm.ensure();
  expect(state.installs).toBe(2);
});

it('装完仍不可用要重启：重启前不再弹确认，重启后仍不行给出手动命令', async () => {
  const { disk, state, vm } = await fixture();
  state.wsl = state.afterInstall = 1;
  await expect(vm.ensure()).rejects.toThrow('需要重启电脑');
  expect(await vm.status()).toMatchObject({ state: 'missing', needs: 'restart' });
  await expect(vm.ensure()).rejects.toThrow('需要重启电脑');
  expect(state.installs).toBe(1);
  // 另开一个宿主（服务重启）也认得，直到电脑真的重启过。
  const next = createVmHost({ name, disk }, 'win32');
  expect(await next.status()).toMatchObject({ needs: 'restart' });
  await writeFile(join(disk, 'wsl-restart'), '1');
  expect(await next.status()).toMatchObject({ needs: 'wsl' });
  await expect(next.ensure()).rejects.toThrow('wsl --install --no-distribution');
});

it('没开虚拟机平台：装组件并要求重启，重启后仍失败才提示 BIOS', async () => {
  const { disk, state, vm } = await fixture();
  state.importError = 'Wsl/Service/RegisterDistro/CreateVm/HCS/HCS_E_HYPERV_NOT_INSTALLED';
  await expect(vm.ensure()).rejects.toThrow('需要重启电脑');
  expect(state.installs).toBe(1);
  await writeFile(join(disk, 'wsl-restart'), '1');
  state.imports = 0;
  await expect(vm.ensure()).rejects.toThrow('BIOS');
  expect(state.installs).toBe(1);
  await vm.ensure();
  await expect(readFile(join(disk, 'wsl-restart'))).rejects.toThrow();
});

it('装到一半后重启服务：显示没有完成，不带版本', async () => {
  const { disk, state } = await fixture();
  await writeFile(join(disk, 'engine-owner'), name);
  state.base = disk;
  const vm = createVmHost({ name, disk }, 'win32');
  expect(await vm.status()).toMatchObject({ state: 'stopped', version: undefined, reason: '上次安装没有完成' });
  await writeFile(join(disk, 'engine-ready'), '1-node24.24.0');
  const done = await vm.status();
  expect(done).toMatchObject({ state: 'stopped', version: '1-node24.24.0' });
  expect(done.reason).toBeUndefined();
});
