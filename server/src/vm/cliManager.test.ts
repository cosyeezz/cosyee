import { MAIN_ENGINES, MAIN_ENGINE_IDS, type MainEngineId } from '@cosyee/shared';
import { expect, it, vi } from 'vitest';
import type { VmHost } from '../engine/contract.js';
import { CliManager } from './cliManager.js';
import { cliRoute } from './cliRoute.js';
import { InstallRequired } from './vm.js';

const spec = { kind: 'npm', package: 'tool', version: '2.0.0', bin: 'tool' } as const;
const old = '/opt/engine/cli-' + 'a'.repeat(64);
const net = '/run/netns/test';
/** 登记表里没开放虚拟机的类型，外加一个不存在的类型（全部开放后仍有得测） */
const closed = [...MAIN_ENGINE_IDS.filter((id) => !MAIN_ENGINES[id].vm), 'nope' as MainEngineId];
function fixture(root = '') {
  const release = vi.fn();
  const acquire = vi.fn(async (_use, { start }) => {
    if (!start && !f.running) throw Error();
    return { release };
  });
  const refreshPolicy = vi.fn(async () => {});
  const installs: string[][] = [];
  const cleanups: string[][] = [];
  const f = { running: true, fail: false, hang: false, installs, cleanups, acquire, release, refreshPolicy };
  const vm = { async exec(argv: string[], opts: { signal?: AbortSignal }) {
    if (argv[3] === 'cleanup-cli') cleanups.push(argv);
    if (argv[3] === 'check-cli') return { code: 0, stdout: root };
    if (argv[0] === 'setsid') {
      installs.push(argv.slice(2));
      if (f.hang) await new Promise<void>(resolve => opts.signal!.addEventListener('abort', () => resolve(), { once: true }));
      if (f.fail || opts.signal?.aborted) throw Error('private raw output');
      root = argv[6];
    }
    return { code: 0, stdout: '' };
  } } as unknown as VmHost;
  const manager = new CliManager(vm, { acquire, refreshPolicy, policy: () => ({ resident: false, idleMinutes: 5 }) }, async () => spec);
  return Object.assign(f, { manager });
}
it('状态展示实际版本与本地授权目标，读取不唤醒或下载', async () => {
  const f = fixture(old + '\n1.3.0');
  const status = () => cliRoute(f.manager, 'GET', 'claude');
  expect(await status()).toMatchObject({ state: 'old', version: '1.3.0', latest: '2.0.0' });
  expect(f.acquire).toHaveBeenCalledWith(expect.anything(), { start: false });
  expect(f.installs).toHaveLength(0);
  f.fail = true;
  expect(await f.manager.start('claude')).toMatchObject({ state: 'fallback', version: '1.3.0', latest: '2.0.0' });
  expect(await status()).toMatchObject({ state: 'fallback', version: '1.3.0', latest: '2.0.0' });
  f.fail = false;
  await f.manager.start('claude');
  expect(await status()).toMatchObject({ state: 'current', version: '2.0.0', latest: '2.0.0' });
});

it('首次打开只检查，点安装共用一次虚拟机网络下载，安装后可打开', async () => {
  const f = fixture();
  await expect(f.manager.open('claude', net)).rejects.toMatchObject({ code: 'VM_CLI_REQUIRED' });
  expect(f.installs).toHaveLength(0);
  await Promise.all([f.manager.start('claude'), f.manager.start('claude')]);
  expect(f.installs).toHaveLength(1);
  expect(f.installs[0][7]).toBe('vm');
  expect(await f.manager.open('claude', net)).toMatchObject({ version: spec.version });
  expect(f.release).toHaveBeenCalledOnce();
});
it('旧版并发打开共享沙箱网络更新，安装脚本不清理使用中的旧目录', async () => {
  const f = fixture(old);
  const opened = await Promise.all([f.manager.open('claude', net), f.manager.open('claude', net)]);
  expect(opened[0].version).toBe(spec.version);
  expect(f.installs).toHaveLength(1);
  expect(f.installs[0].slice(7, 9)).toEqual(['netns', 'test']);
  expect(f.installs[0][2]).not.toContain('cli-*');
});
it('开始等安装或更新时通知一次，不用等时不通知', async () => {
  const f = fixture();
  f.hang = true;
  const waits = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
  const manual = f.manager.start('claude');
  await vi.waitFor(() => expect(f.installs).toHaveLength(1));
  const joined = f.manager.open('claude', net, true, waits[0]).catch(e => e);
  await vi.waitFor(() => expect(waits[0]).toHaveBeenCalledOnce());
  await f.manager.cancel('claude');
  await manual;
  expect(await joined).toMatchObject({ code: 'VM_CLI_REQUIRED' });
  const g = fixture(old);
  g.fail = true;
  await g.manager.open('claude', net, true, waits[1]);
  expect(waits[1]).toHaveBeenCalledOnce();
  await g.manager.open('claude', net, true, waits[2]);
  await fixture('/opt/engine/cli-' + '0'.repeat(64)).manager.open('claude', net, false, waits[3]).catch(() => {});
  expect(waits[2]).not.toHaveBeenCalled();
  expect(waits[3]).not.toHaveBeenCalled();
});
it('后台读取不下载也不等在途更新，冷却期内仍可用旧版读取', async () => {
  const f = fixture(old);
  await expect(f.manager.open('claude', net, false)).rejects.toMatchObject({ code: 'vm_not_running' });
  expect(f.installs).toHaveLength(0);
  f.hang = true;
  const opening = f.manager.open('claude', net);
  await vi.waitFor(() => expect(f.installs).toHaveLength(1));
  await expect(f.manager.open('claude', net, false)).rejects.toMatchObject({ code: 'vm_not_running' });
  await f.manager.cancel('claude');
  expect((await opening).root).toBe(old);
  expect((await f.manager.open('claude', net, false)).root).toBe(old);
  expect(f.installs).toHaveLength(1);
  // 冷却期内用户又点了安装：读取仍不等
  const manual = f.manager.start('claude');
  await vi.waitFor(() => expect(f.installs).toHaveLength(2));
  await expect(f.manager.open('claude', net, false)).rejects.toMatchObject({ code: 'vm_not_running' });
  await f.manager.cancel('claude');
  await manual;
});
it('从未安装时后台读取不等在途安装', async () => {
  const f = fixture();
  f.hang = true;
  const done = f.manager.start('claude');
  await vi.waitFor(() => expect(f.installs).toHaveLength(1));
  await expect(f.manager.open('claude', net, false)).rejects.toMatchObject({ code: 'VM_CLI_REQUIRED' });
  await f.manager.cancel('claude');
  await done;
});
it('更新失败沿用旧版、隐藏原始输出，十分钟后才重试', async () => {
  const f = fixture(old);
  f.fail = true;
  const now = vi.spyOn(Date, 'now');
  try {
    now.mockReturnValue(1);
    expect(await f.manager.open('claude', net)).toMatchObject({ root: old, version: spec.version });
    now.mockReturnValue(600000);
    expect((await f.manager.open('claude', net)).root).toBe(old);
    expect(f.installs).toHaveLength(1);
    const status = await f.manager.status('claude');
    expect(status.state).toBe('fallback');
    expect(JSON.stringify(status)).not.toContain('private');
    now.mockReturnValue(600001);
    await f.manager.open('claude', net);
    expect(f.installs).toHaveLength(2);
  } finally { now.mockRestore(); }
});
it.each(['cancel', 'shutdown'])('%s 中断安装并释放占用', async action => {
  const f = fixture();
  f.hang = true;
  const done = f.manager.start('claude');
  await vi.waitFor(() => expect(f.installs).toHaveLength(1));
  if (action === 'cancel') await f.manager.cancel('claude'); else await f.manager.shutdown();
  await done;
  expect(f.cleanups).toHaveLength(1);
  expect(f.cleanups[0][4]).toBe('/opt/engine/stage.' + f.installs[0][3]);
  expect(f.release).toHaveBeenCalledOnce();
  expect((await f.manager.status('claude')).state).not.toBe('installing');
});
it('停机后不再受理安装，旧版也不再打开', async () => {
  const f = fixture(old);
  await f.manager.shutdown();
  await expect(f.manager.start('claude')).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(f.manager.open('claude', net)).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(f.installs).toHaveLength(0);
});
it('未安装虚拟机时只申请按需启动，提示先启用，不下载', async () => {
  const f = fixture();
  f.acquire.mockRejectedValue(new InstallRequired('private'));
  expect(await f.manager.start('claude')).toMatchObject({ state: 'failed', reason: '请先启用虚拟机' });
  expect(f.installs).toHaveLength(0);
  expect(await f.manager.status('claude')).toMatchObject({ state: 'unknown', reason: expect.stringContaining('请先启用虚拟机') });
});
it('路由拒绝未开放类型，手动安装与自动更新共享在途任务', async () => {
  const f = fixture(old);
  f.hang = true;
  for (const type of closed) await expect(cliRoute(f.manager, 'POST', type)).rejects.toMatchObject({ status: 400 });
  expect((await cliRoute(f.manager, 'POST', 'claude')).state).toBe('installing');
  await vi.waitFor(() => expect(f.installs).toHaveLength(1));
  const opening = f.manager.open('claude', net);
  expect((await cliRoute(f.manager, 'GET', 'claude')).state).toBe('installing');
  expect((await cliRoute(f.manager, 'DELETE', 'claude')).state).toBe('fallback');
  expect((await opening).root).toBe(old);
  expect(f.installs).toHaveLength(1);
  f.hang = false;
  expect((await f.manager.start('claude')).state).toBe('current');
});
it('拒绝未开放类型，未运行查询不启动，策略不可读拒绝安装', async () => {
  const f = fixture();
  f.running = false;
  for (const type of closed) await expect(f.manager.start(type)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect((await f.manager.status('claude')).state).toBe('unknown');
  expect(f.acquire).toHaveBeenCalledWith(expect.anything(), { start: false });
  f.refreshPolicy.mockRejectedValue(Error('private'));
  expect((await f.manager.start('claude')).state).toBe('failed');
  expect(f.installs).toHaveLength(0);
});
