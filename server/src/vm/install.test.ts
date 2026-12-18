import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fault, type VmHost } from '../engine/contract.ts';
import { checkInstall, deployHost, installCli } from './install.ts';
import { drvfs } from './paths.ts';
import { tempDir } from './testkit.ts';

const sha = (data: string) => createHash('sha256').update(data).digest('hex');

interface Recorded {
  argv: readonly string[];
  input?: string | Uint8Array;
}

function fakeVm(handler: (argv: readonly string[], input?: string | Uint8Array) =>
  { code: number; stdout?: string; stderr?: string } = () => ({ code: 0 })): VmHost & { calls: Recorded[] } {
  const calls: Recorded[] = [];
  const vm: VmHost = {
    paths: drvfs,
    async status() { return { kind: 'wsl2', state: 'running' }; },
    async ensure() {},
    async exec(argv, o) {
      calls.push({ argv, input: o?.input });
      const result = handler(argv, o?.input);
      return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', code: result.code };
    },
    spawn() { throw Error('unused'); },
    async stop() {},
    onState() { return () => {}; },
  };
  return { ...vm, calls };
}

describe('CLI 安装描述校验', () => {
  it('接受 npm 和 https 归档，并校验 Node 版本范围', () => {
    expect(() => checkInstall({ kind: 'npm', package: 'pkg', version: '1.2.3', bin: 'pkg' })).not.toThrow();
    expect(() => checkInstall({ kind: 'npm', package: '@scope/pkg-name', version: '1.2.3', bin: 'pkg', node: '>=24' }))
      .not.toThrow();
    expect(() => checkInstall({ kind: 'archive', url: 'https://example.invalid/x.tgz',
      sha256: 'a'.repeat(64), version: '1.0.0', bin: 'x' })).not.toThrow();
  });

  it('拒绝不安全或缺失字段的描述', () => {
    const bad: unknown[] = [
      null,
      { kind: 'npm', package: 'pkg', version: '1.0.0', bin: '../pkg' },
      { kind: 'npm', package: 'pkg', version: '', bin: 'pkg' },
      { kind: 'npm', package: 'pkg name', version: '1.0.0', bin: 'pkg' },
      { kind: 'npm', package: 'pkg', version: 'not-semver', bin: 'pkg' },
      { kind: 'archive', url: 'http://example.invalid/x.tgz', sha256: 'a'.repeat(64), version: '1', bin: 'x' },
      { kind: 'archive', url: 'https://user:pass@example.invalid/x.tgz', sha256: 'a'.repeat(64), version: '1', bin: 'x' },
      { kind: 'archive', url: 'https://example.invalid/x.tgz', sha256: 'abc', version: '1', bin: 'x' },
      { kind: 'archive', url: 'not a url', sha256: 'a'.repeat(64), version: '1', bin: 'x' },
    ];
    for (const spec of bad) {
      expect(() => checkInstall(spec as never), JSON.stringify(spec)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => checkInstall({ kind: 'npm', package: 'pkg', version: '1.0.0', bin: 'pkg', node: '>=25' }))
      .toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
    expect(() => checkInstall({ kind: 'unknown', url: 'x', version: '1', bin: 'x' } as never))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});

describe('虚拟机 CLI 与宿主部署', () => {
  it('installCli 使用内容哈希目录并执行降权安装脚本', async () => {
    const spec = { kind: 'npm', package: '@scope/cli', version: '2.0.0', bin: 'cli' } as const;
    const vm = fakeVm();
    const result = await installCli(vm, spec);
    const root = '/opt/engine/cli-' + sha(JSON.stringify(spec));
    expect(result).toEqual({ root, command: '/cli/bin/cli', version: '2.0.0' });
    expect(vm.calls).toHaveLength(1);
    expect(vm.calls[0].argv.slice(0, 5)).toEqual(['bash', '-c', expect.stringContaining('flock 9'), 'install', root]);
    expect(vm.calls[0].argv.slice(5)).toEqual(['cli', 'npm', '@scope/cli@2.0.0']);
    expect(vm.calls[0].argv[2]).toContain('setpriv --reuid=65534');
    expect(vm.calls[0].argv[2]).toContain('--ignore-scripts');
  });

  it('installCli 拒绝不合法描述、上传失败和返回非零', async () => {
    const vm = fakeVm(() => ({ code: 1 }));
    await expect(installCli(vm, { kind: 'npm', package: 'pkg', version: '1', bin: '../x' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(vm.calls).toHaveLength(0);
    await expect(installCli(vm, { kind: 'npm', package: 'pkg', version: '1.0.0', bin: 'x' }))
      .rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  });

  it('deployHost 计算部署目录、逐文件传输并校验哈希，最后清理临时目录', async () => {
    const dir = await tempDir('cosyee-deploy-');
    const files = ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py'];
    const contents = files.map((file, i) => `content-${i}-${file}`);
    await Promise.all(files.map((file, i) => writeFile(join(dir.path, file), contents[i])));
    try {
      const vm = fakeVm(argv => {
        if (argv[0] === 'test') return { code: 1 };
        if (argv[0] === 'mktemp') return { code: 0, stdout: '/opt/engine/host.abcd1234\n' };
        if (argv[0] === 'bash' && argv[2].startsWith('cat >')) return { code: 0 };
        if (argv[0] === 'bash' && argv[2].includes('ln -s ../wrapper.py')) return { code: 0 };
        if (argv[0] === 'rm') return { code: 0 };
        return { code: 1 };
      });
      const root = await deployHost(vm, dir.path);
      const expected = '/opt/engine/host-' + sha(contents.map(sha).join(':'));
      expect(root).toBe(expected);
      const uploads = vm.calls.filter(call => call.argv[0] === 'bash' && call.argv[2].startsWith('cat >'));
      expect(uploads).toHaveLength(4);
      expect(uploads.map(call => call.argv[4])).toEqual(files.map(file => `/opt/engine/host.abcd1234/${file}`));
      expect(uploads.map(call => Buffer.from(call.input as Uint8Array).toString())).toEqual(contents);
      expect(uploads.map(call => call.argv[5])).toEqual(contents.map(sha));
      expect(vm.calls.at(-1)?.argv).toEqual(['rm', '-rf', '--', '/opt/engine/host.abcd1234']);

      const cached = fakeVm(argv => ({ code: argv[0] === 'test' ? 0 : 1 }));
      expect(await deployHost(cached, dir.path)).toBe(expected);
      expect(cached.calls).toEqual([{ argv: ['test', '-x', expected + '/bin/rg'], input: undefined }]);
    } finally { await dir.remove(); }
  });

  it('deployHost 失败时清理临时目录并抛出 ENGINE_UNAVAILABLE', async () => {
    const dir = await tempDir('cosyee-deploy-');
    for (const file of ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py'])
      await writeFile(join(dir.path, file), file);
    try {
      const vm = fakeVm(argv => {
        if (argv[0] === 'test') return { code: 1 };
        if (argv[0] === 'mktemp') return { code: 0, stdout: '/opt/engine/host.abcd1234\n' };
        if (argv[0] === 'bash' && argv[2].startsWith('cat >')) {
          return { code: argv[4].endsWith('guard.py') ? 1 : 0 };
        }
        if (argv[0] === 'rm') return { code: 0 };
        return { code: 1 };
      });
      await expect(deployHost(vm, dir.path)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(vm.calls.at(-1)?.argv).toEqual(['rm', '-rf', '--', '/opt/engine/host.abcd1234']);
      expect(vm.calls.some(call => call.argv[0] === 'bash' && call.argv[2].includes('ln -s'))).toBe(false);
    } finally { await dir.remove(); }
  });

  it('deployHost 对非法 mktemp 输出和缺失文件报错', async () => {
    const dir = await tempDir('cosyee-deploy-');
    await writeFile(join(dir.path, 'host.mjs'), 'x');
    try {
      await expect(deployHost(fakeVm(() => ({ code: 0 })), dir.path))
        .rejects.toMatchObject({ code: 'ENOENT' });
      const complete = await tempDir('cosyee-deploy-');
      for (const file of ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py'])
        await writeFile(join(complete.path, file), file);
      try {
        const vm = fakeVm(argv => {
          if (argv[0] === 'test') return { code: 1 };
          if (argv[0] === 'mktemp') return { code: 0, stdout: '/tmp/not-allowed\n' };
          return { code: 0 };
        });
        await expect(deployHost(vm, complete.path)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      } finally { await complete.remove(); }
    } finally { await dir.remove(); }
  });

  it('deployHost 可按需部署 browser-guest.mjs 并区分内容哈希', async () => {
    const dir = await tempDir('cosyee-deploy-browser-');
    const baseFiles = ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py'];
    const files = [...baseFiles, 'browser-guest.mjs'];
    const contents = files.map((file, i) => `browser-content-${i}-${file}`);
    await Promise.all(files.map((file, i) => writeFile(join(dir.path, file), contents[i])));
    try {
      const vm = fakeVm(argv => {
        if (argv[0] === 'test') return { code: 1 };
        if (argv[0] === 'mktemp') return { code: 0, stdout: '/opt/engine/host.abcd1234\n' };
        if (argv[0] === 'bash' && argv[2].startsWith('cat >')) return { code: 0 };
        if (argv[0] === 'rm') return { code: 0 };
        return { code: 0 };
      });
      const root = await deployHost(vm, dir.path, { browser: true });
      const expected = '/opt/engine/host-' + sha(contents.map(sha).join(':'));
      expect(root).toBe(expected);
      expect(root).not.toBe('/opt/engine/host-' + sha(contents.slice(0, 4).map(sha).join(':')));
      const uploads = vm.calls.filter(call => call.argv[0] === 'bash' && call.argv[2].startsWith('cat >'));
      expect(uploads).toHaveLength(5);
      expect(uploads.map(call => call.argv[4])).toEqual(files.map(file => `/opt/engine/host.abcd1234/${file}`));
      expect(uploads.map(call => Buffer.from(call.input as Uint8Array).toString())).toEqual(contents);

      const plainVm = fakeVm(argv => {
        if (argv[0] === 'test') return { code: 1 };
        if (argv[0] === 'mktemp') return { code: 0, stdout: '/opt/engine/host.abcd1234\n' };
        if (argv[0] === 'bash' && argv[2].startsWith('cat >')) return { code: 0 };
        return { code: 0 };
      });
      const plain = await deployHost(plainVm, dir.path);
      expect(plain).toBe('/opt/engine/host-' + sha(contents.slice(0, 4).map(sha).join(':')));
      expect(plainVm.calls.filter(call =>
        call.argv[0] === 'bash' && call.argv[2].startsWith('cat >'))).toHaveLength(4);
    } finally { await dir.remove(); }
  });
});
