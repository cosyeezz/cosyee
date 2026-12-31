import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createVmHost, unregisterVm } from './vm.ts';
import type { MacVmHost } from './macVm.ts';
import type { MacHostOptions, MacHostPlan } from './macHost.ts';

// 全部路径与客体均在内存中，不执行 vfkit、网络请求或真实文件操作。
const lab = vi.hoisted(() => ({ files: new Map<string, string>(), boots: [] as MacHostOptions[],
  commands: [] as { socketPath: string; script: string; input?: unknown }[], seeds: 0, fail: false }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => '/Users/test' }));
vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>(), existsSync: (p: string) => lab.files.has(p) }));
vi.mock('node:fs/promises', async original => {
  const get = (p: string) => {
    if (!lab.files.has(p)) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    return lab.files.get(p)!;
  };
  const move = (p: string, next?: string) => {
    for (const [key, value] of [...lab.files]) if (key === p || key.startsWith(p + '/')) {
      lab.files.delete(key);
      if (next) lab.files.set(next + key.slice(p.length), value);
    }
  };
  return { ...await original<typeof import('node:fs/promises')>(),
    readFile: async (p: string | URL) => typeof p === 'string' ? get(p) : 'guest-source',
    writeFile: async (p: string, v: string) => { lab.files.set(p, v); },
    realpath: async (p: string) => p,
    lstat: async (p: string) => {
      const body = get(p);
      return { isDirectory: () => body === 'dir', isFile: () => body !== 'dir', mode: 0o700, uid: 501, nlink: 1, size: body.length };
    },
    mkdir: async (p: string, o: { recursive?: boolean }) => {
      if (lab.files.has(p) && !o.recursive) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      lab.files.set(p, 'dir');
    },
    mkdtemp: async (p: string) => { const dir = p + ++lab.seeds; lab.files.set(dir, 'dir'); return dir; },
    rename: async (p: string, next: string) => move(p, next), rm: async (p: string) => move(p), rmdir: async (p: string) => move(p),
  };
});
vi.mock('./macAssets.ts', () => ({ prepareMacAssets: async (disk: string) => ({ vfkit: disk + '/vfkit',
  kernel: disk + '/Image', initrd: disk + '/initrd', nodeArchive: '/node', mihomoArchive: '/mihomo' }) }));
vi.mock('./macDisk.ts', () => ({ prepareMacDisk: async (disk: string) => {
  const root = disk + '/mac-instance', instanceId = disk.split('/').at(-2)!;
  lab.files.set(root, 'dir'); lab.files.set(root + '/root.img', 'raw'); lab.files.set(root + '/instance-id', instanceId);
  return { rootDisk: root + '/root.img', instanceId };
} }));
vi.mock('./macHost.ts', async original => {
  const { buildVfkitArgs } = await original<typeof import('./macHost.ts')>();
  return { createMacHost(o: MacHostOptions) {
    let running = false;
    return { async start(plan: MacHostPlan) {
      expect(buildVfkitArgs({ ...o, shares: plan.shares })).toContain('virtio-net,nat');
      lab.boots.push(o); running = true;
    }, isRunning: () => running, async stop() { running = false; } };
  } };
});
vi.mock('./macTransport.ts', () => ({ createMacTransport: ({ socketPath }: { socketPath: string }) => ({
  async exec(argv: string[], o?: { input: unknown }) {
    lab.commands.push({ socketPath, script: argv.join(' '), input: o?.input });
    return { code: lab.fail ? 1 : 0, stdout: socketPath, stderr: '' };
  }, async drain() {},
}) }));
function machine(key: string) {
  const id = key.repeat(32), name = `cosyee-engine-test-${id}`;
  const options = { name, disk: `/Users/test/service/vm-instances/${id}/${name}.arm64` };
  return { options, host: createVmHost(options, 'darwin') as MacVmHost };
}
beforeEach(() => {
  vi.stubGlobal('process', Object.defineProperties(Object.create(process), {
    platform: { value: 'darwin' }, arch: { value: 'arm64' }, getuid: { value: () => 501 },
  }));
  lab.files.clear(); lab.boots.length = lab.commands.length = 0; lab.fail = false;
  lab.files.set('/node', 'node-archive'); lab.files.set('/mihomo', 'mihomo-archive');
});
afterEach(() => vi.unstubAllGlobals());

it('正式入口两机独立启动、通信、停机重启与注销，不能抢占运行盘', async () => {
  const a = machine('a'), b = machine('b');
  expect(await a.host.status()).toMatchObject({ kind: 'macos', state: 'missing' });
  await expect(a.host.ensure({ install: false })).rejects.toMatchObject({ error: { detail: { installRequired: true } } });
  expect(lab.boots).toHaveLength(0);
  await Promise.all([a.host.ensure(), a.host.ensure(), b.host.ensure()]);
  expect(lab.boots).toHaveLength(2);
  expect(new Set(lab.boots.map(o => o.disk)).size).toBe(2);
  expect(new Set(lab.boots.map(o => o.socketPath)).size).toBe(2);
  expect(a.host.macGeneration()).not.toBe(b.host.macGeneration());
  expect(a.host.macGuestId).not.toBe(b.host.macGuestId);
  expect(a.host.macMounts().shares).toEqual([]);
  expect((await a.host.exec(['true'])).stdout).not.toBe((await b.host.exec(['true'])).stdout);
  for (const { socketPath } of lab.boots) {
    const commands = lab.commands.filter(c => c.socketPath === socketPath);
    expect(commands.filter(c => c.input).map(c => c.input)).toEqual(['node-archive', 'mihomo-archive']);
    expect(commands.some(c => c.script.includes('unshare -n -- nft'))).toBe(true);
  }
  await expect(unregisterVm(a.options, 'darwin')).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(machine('a').host.ensure()).rejects.toMatchObject({ code: 'CONFLICT' });
  const generation = a.host.macGeneration();
  await a.host.stop();
  await expect(a.host.exec(['true'])).rejects.toThrow();
  await a.host.ensure({ install: false });
  expect(a.host.macGeneration()).not.toBe(generation);
  await a.host.stop();
  await unregisterVm(a.options, 'darwin');
  expect(lab.files.has(a.options.disk)).toBe(false);
  expect((await b.host.status()).state).toBe('running');
  await b.host.stop(); await b.host.drain();
  expect([...lab.files.keys()].some(p => p.startsWith('/private/tmp/'))).toBe(false);
});

it('开机前按 key 暂存挂载，重复申请逐个释放，不把撤回的目录带进启动计划', async () => {
  const { host } = machine('c');
  const mount = { host: '/Users/test/project', guest: '/Users/test/project', mode: 'ro' as const };
  const first = host.stageMacGrants('one', [mount]);
  const second = host.stageMacGrants('one', [mount]);
  first(); first();
  expect(() => host.stageMacGrants('one', [])).toThrow();
  expect(() => host.stageMacGrants('two', [{ ...mount, host: '/Users/test/Library/Keychains' }])).toThrow();
  second();
  await host.ensure();
  expect(host.macMounts().shares).toEqual([]);
  await host.stop(); await host.drain();
});

it('能力缺失不发布就绪，拒绝错盘、越权共享和篡改归属', async () => {
  const { host, options } = machine('a');
  await expect(createVmHost({ ...options, disk: machine('b').options.disk }, 'darwin').ensure()).rejects.toThrow();
  host.setMacGrants([{ key: 'a', mount: { host: '/Users/test/Library/Keychains', guest: '/Users/test/Library/Keychains', mode: 'rw' } }]);
  await expect(host.ensure()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(lab.boots).toHaveLength(0);
  host.setMacGrants([]); lab.fail = true;
  await expect(host.ensure()).rejects.toThrow(/隔离能力/);
  expect(lab.files.has(options.disk + '/engine-ready')).toBe(false);
  expect(lab.files.has(options.disk + '/.running')).toBe(false);
  lab.files.set(options.disk + '/engine-owner', 'another');
  await expect(unregisterVm(options, 'darwin')).rejects.toThrow();
  expect(lab.files.has(options.disk)).toBe(true);
});
