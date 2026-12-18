import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FakeVmHost } from './fakes.js';
import {
  blocked, browserSite, prepareNetwork, removeNetwork, verifyNetwork,
} from './network.js';

function findShell(): { exe: string; path: string } | undefined {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe']
    : ['/bin/sh', '/usr/bin/sh'];
  for (const exe of candidates) {
    if (!existsSync(exe)) continue;
    const path = exe.includes('Git')
      ? `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ''}`
      : process.env.PATH ?? '';
    return { exe, path };
  }
  const probe = spawnSync('sh', ['-c', ':'], { windowsHide: true });
  return probe.status === 0 ? { exe: 'sh', path: process.env.PATH ?? '' } : undefined;
}

const SHELL = findShell();

function quote(value: string): string {
  return "'" + value.replace(/'/g, `'\\''`) + "'";
}

function runVerify(script: string, links: string, route: string): number | null {
  const harness = [
    'sysctl() { printf "1\\n"; }',
    'readlink() { printf "net:[4242]\\n"; }',
    `IP_LINKS=${quote(links)}`,
    `IP_ROUTE=${quote(route)}`,
    'ip() {',
    '  case "$*" in',
    '    "-o link show") printf "%s\\n" "$IP_LINKS" ;;',
    '    "-d link show dev tun0") printf "%s\\n" "2: tun0: <POINTOPOINT,UP,LOWER_UP> mtu 1500 tun type tun" ;;',
    '    "-o -4 route show default") printf "%s\\n" "$IP_ROUTE" ;;',
    '    *) return 1 ;;',
    '  esac',
    '}',
    script,
  ].join('\n');
  const r = spawnSync(SHELL!.exe, ['-eu', '-c', harness], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    env: { ...process.env, PATH: SHELL!.path },
  });
  return r.status;
}

describe('浏览器身份网络命名空间', () => {
  it('身份 key 只由 profileId 派生，netns 路径与环境无关', () => {
    const site = browserSite('profile-a', 'ns-1');
    const key = createHash('sha256').update('profile-a').digest('hex');
    expect(site).toEqual({ key, namespaceId: 'ns-1', netns: '/run/netns/browser-' + key });
    expect(browserSite('profile-a', 'ns-1')).toEqual(site);
    expect(browserSite('profile-b', 'ns-1').key).not.toBe(key);
  });

  it('准备网络只在身份专属 netns 里操作，核验失败一律阻断', async () => {
    const vm = new FakeVmHost();
    const site = browserSite('profile-a', 'ns-1');
    await prepareNetwork(vm, site);
    expect(vm.execs).toHaveLength(1);
    expect(vm.execs[0].slice(0, 3)).toEqual(['sh', '-eu', '-c']);
    expect(vm.execs[0][3]).toContain('ip netns add');
    expect(vm.execs[0][4]).toBe('browser-net');
    expect(vm.execs[0][5]).toBe(site.netns);

    vm.execImpl = async () => ({ code: 1, stdout: '', stderr: '' });
    await expect(prepareNetwork(vm, site)).rejects.toMatchObject({
      error: { code: 'EGRESS_BLOCKED', retryable: true },
    });
    await expect(verifyNetwork(vm, site)).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED', retryable: true } });
  });

  it('核验只在身份 netns 内跑，要求返回 net:[inode]', async () => {
    const vm = new FakeVmHost();
    const site = browserSite('profile-a', 'ns-1');
    const inode = await verifyNetwork(vm, site);
    expect(inode).toBe('net:[4242]');
    const argv = vm.execs[0];
    expect(argv.slice(0, 3)).toEqual(['nsenter', '--net=' + site.netns, 'sh']);
    expect(argv.slice(3, 5)).toEqual(['-eu', '-c']);
    expect(argv[5]).toContain('disable_ipv6');
    expect(argv[5]).toContain('tun type tun');
    expect(argv[5]).toContain('links=$(ip -o link show)');
    expect(argv[5]).toContain('= "1 1"');
    expect(argv[5]).toContain('routes=$(ip -o -4 route show default)');
    expect(argv[5]).toContain('route_dev');
    expect(argv[5]).toContain('readlink /proc/self/ns/net');
    const controller = new AbortController();
    await verifyNetwork(vm, site, controller.signal);
    expect(vm.execOptions.at(-1)?.signal).toBe(controller.signal);

    vm.execImpl = async () => ({ code: 0, stdout: 'garbage\n', stderr: '' });
    await expect(verifyNetwork(vm, site)).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    vm.execImpl = async () => ({ code: 2, stdout: 'net:[4242]\n', stderr: '' });
    await expect(verifyNetwork(vm, site)).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
  });

  it('回收只删除身份 netns；失败抛出明确错误', async () => {
    const vm = new FakeVmHost();
    const site = browserSite('profile-a', 'ns-1');
    await removeNetwork(vm, site);
    expect(vm.execs[0][3]).toContain('ip netns del');
    expect(vm.execs[0][5]).toBe(site.netns);
    vm.execImpl = async () => ({ code: 1, stdout: '', stderr: '' });
    await expect(removeNetwork(vm, site)).rejects.toThrow('回收浏览器网络失败');
    const controller = new AbortController();
    await removeNetwork(vm, site, controller.signal).catch(() => {});
    expect(vm.execOptions.at(-1)?.signal).toBe(controller.signal);
  });

  it.skipIf(!SHELL)('核验脚本按真实 ip 输出样本区分缺失 UP 的 lo 与 tun', async () => {
    const vm = new FakeVmHost();
    const site = browserSite('profile-a', 'ns-1');
    await verifyNetwork(vm, site);
    const script = vm.execs[0][5];
    const lo = '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN\\    link/loopback 00:00:00:00:00:00';
    const tun = '2: tun0: <POINTOPOINT,UP,LOWER_UP> mtu 1500 qdisc noqueue state UNKNOWN\\    link/none';
    const route = 'default via 10.0.0.1 dev tun0';
    expect(runVerify(script, [lo, tun].join('\n'), route)).toBe(0);
    expect(runVerify(script, [lo.replace('LOOPBACK,UP,', 'LOOPBACK,'), tun].join('\n'), route)).not.toBe(0);
    expect(runVerify(script, [lo, tun.replace('POINTOPOINT,UP,', 'POINTOPOINT,')].join('\n'), route)).not.toBe(0);
  });

  it('阻断错误是带重试标记的引擎错误', () => {
    const error = blocked();
    expect(error.code).toBe('EGRESS_BLOCKED');
    expect(error.error.retryable).toBe(true);
  });
});
