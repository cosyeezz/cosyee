import fs from 'node:fs';
import path from 'node:path';
import { tmpdir, uptime } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createRouteMatcher } from '../gateway.js';
import { createDirectMatcher } from '../match.js';
import { setProxyRuntime, resetProxyRuntimeForTest } from '../runtime.js';
import { defaultProxySettings } from '../settings.js';
import { dnsHosts, LeakLog, ProxyMonitor } from './index.js';
import { parseStat, parseTcp, parseMac, type Snapshot } from './snapshot.js';
import { Journal, Tree, leaks } from './tracker.js';

afterEach(() => { vi.restoreAllMocks(); });

it('Linux stat 名称含括号，TCP 小端地址与 inode 归属', () => {
  expect(parseStat('11 (a) b) S 3 ' + '0 '.repeat(17) + '987')).toEqual({ pid: 11, ppid: 3, name: 'a) b', startTime: 987 });
  const s = parseTcp([
    '0: 0100007F:01BB 00000000:0000 0A 0 0 0 0 0 40',
    '1: 0100007F:1234 04030201:0050 01 0 0 0 0 0 41',
    '2: 00000000000000000000000001000000:1235 B80D0120000000000000000001000000:01BB 02 0 0 0 0 0 41',
  ].join('\n'), new Map([['40', [1]], ['41', [2]]]));
  expect(s.listens).toEqual([{ pid: 1, localPort: 443 }]);
  expect(s.conns[0]).toMatchObject({ pid: 2, remoteAddress: '1.2.3.4', remotePort: 80, state: 'ESTABLISHED' });
  expect(s.conns[1]).toMatchObject({ localAddress: '::1', remoteAddress: '2001:db8::1', state: 'SYN_SENT' });
});

it('macOS ps 和 lsof', () => {
  const s = parseMac(' 12  1 Sun Dec  6 02:03:04 2026 /usr/bin/a b',
    'p12\nca b\nn*:9000\nTST=LISTEN\nn[::1]:6000->[2001:db8::1]:443\nTST=ESTABLISHED');
  expect(s.procs[0]).toMatchObject({ pid: 12, ppid: 1, name: 'a b' });
  expect(s.procs[0].startTime).toBeGreaterThan(0);
  expect(s.listens[0]).toEqual({ pid: 12, localPort: 9000 });
  expect(s.conns[0]).toMatchObject({ pid: 12, remoteAddress: '2001:db8::1', remotePort: 443 });
});

const root = { pid: process.pid, ppid: 0, name: 'node', startTime: 1 };
const child = { pid: root.pid + 1, ppid: root.pid, name: 'shell', startTime: 2 };
const orphan = { pid: child.pid + 1, ppid: child.pid, name: 'curl', startTime: 3 };

it('登记日志不会把时间容差内复用的 PID 重新加入', () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'proxy-journal-'));
  const file = path.join(dir, 'children.jsonl');
  try {
    const journal = new Journal(file);
    const p = { ...child, startTime: process.platform === 'linux' ? Math.round(uptime() * 100) : Date.now() };
    fs.writeFileSync(file, JSON.stringify({ pid: p.pid, recordedAt: Date.now() }));
    expect(journal.roots([p])).toEqual([{ pid: p.pid }]);
    expect(journal.roots([{ ...p, startTime: p.startTime + 1 }])).toEqual([]);
    const meta = { pid: p.pid, kind: 'acp', cmd: 'codebuddy --acp', backend: 'codebuddy', direct: true };
    fs.appendFileSync(file, '\n' + JSON.stringify({ ...meta, recordedAt: Date.now() + 1 }));
    expect(journal.roots([p])).toEqual([meta]);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

it('断树保留链，PID 复用与消失移出，补充根继续扩展', () => {
  const tree = new Tree();
  tree.update([orphan, child, root], []);
  expect(tree.update([root, orphan], []).get(orphan.pid)?.chain).toEqual(['node', 'shell', 'curl']);
  expect(tree.update([root, { ...orphan, startTime: 4 }], []).size).toBe(1);
  expect(tree.update([root, { ...child, ppid: 0 }, orphan], [child.pid]).size).toBe(3);
  expect(tree.update([], []).size).toBe(0);
});

it('父 PID 复用时，创建时间不可读的旧进程不能把整棵服务树接到新父进程', () => {
  const tree = new Tree();
  const system = { ...orphan, name: 'wininit.exe', startTime: 0 };
  const service = { pid: system.pid + 1, ppid: system.pid, name: 'service', startTime: 4 };
  const cli = { ...child, name: 'tailscale.exe' };
  const real = { ...service, pid: service.pid + 1, ppid: cli.pid, startTime: cli.startTime };
  const tracked = tree.update([root, cli, system, service, real], []);
  expect(tracked.get(real.pid)?.chain).toEqual(['node', 'tailscale.exe', 'service']);
  expect(tracked.has(system.pid)).toBe(false);
  expect(tracked.has(service.pid)).toBe(false);
  expect(tree.update([root, system, service], []).has(service.pid)).toBe(false);
});

it('未知时间的独立登记只在当轮有效，不能从可疑父链继承直连豁免', () => {
  const tree = new Tree();
  const unknown = { ...orphan, startTime: 0 };
  const procs = [root, child, unknown];
  const tracked = tree.update(procs, [{ pid: child.pid, direct: true }, unknown.pid]);
  expect(tracked.has(unknown.pid)).toBe(true);
  expect(tracked.get(unknown.pid)?.root).toBeUndefined();
  expect(tree.update([root, unknown], []).has(unknown.pid)).toBe(false);
});

const c = { pid: root.pid, localAddress: '10.0.0.1', localPort: 6000, remoteAddress: '1.2.3.4', remotePort: 443, state: 'ESTABLISHED' };
const snapshot: Snapshot = { procs: [root], listens: [], conns: [c] };
const ctx = { matcher: createDirectMatcher(['10.0.0.0/8'], []), kernel: [], direct: [], upstream: [] };
const tracked = new Tree().update([root], []);
const dialing = { ...ctx, selfPid: root.pid, pending: [{ remoteAddress: '::ffff:1.2.3.4', remotePort: 443 }] };

it('建立中直连排除服务端自身同目标的 SYN_SENT 和 ESTABLISHED', () => {
  const conns = [c, { ...c, state: 'SYN_SENT' }];
  expect(leaks({ ...snapshot, conns }, tracked, dialing, 1)).toEqual([]);
});

it('子进程连接建立中直连的同一目标仍报警', () => {
  const procs = [root, child];
  const s = { ...snapshot, procs, conns: [{ ...c, pid: child.pid }] };
  expect(leaks(s, new Tree().update(procs, []), dialing, 1)).toHaveLength(1);
});

it('服务端自身连接其他端口或 IP 仍报警', () => {
  const conns = [{ ...c, remotePort: 80 }, { ...c, remoteAddress: '1.2.3.5', state: 'SYN_SENT' }];
  expect(leaks({ ...snapshot, conns }, tracked, dialing, 1)).toHaveLength(2);
});


it('子孙继承最近登记的身份，直连整树排除，晚到登记覆盖上次身份', () => {
  const tree = new Tree();
  const s = { ...snapshot, procs: [orphan, child, root], conns: [{ ...c, pid: orphan.pid }] };
  const direct = { pid: root.pid, direct: true };
  expect(leaks(s, tree.update(s.procs, [direct]), ctx, 1)).toEqual([]);
  const meta = { pid: child.pid, kind: 'acp', backend: 'agy', cmd: 'x'.repeat(250), direct: false };
  expect(leaks(s, tree.update(s.procs, [direct, meta]), ctx, 2)[0]).toMatchObject({
    kind: 'acp', backend: 'agy', cmd: 'x'.repeat(200),
  });
  expect(tree.update([orphan], []).get(orphan.pid)?.root).toEqual(meta);
});

it('后端直连动态隐藏历史，处理后重载及同目标重连不再计数', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'proxy-handle-'));
  vi.stubEnv('COSYEE_HOME', dir);
  try {
    const file = path.join(dir, 'proxy', 'leaks.jsonl');
    const hit = { ...leaks(snapshot, tracked, ctx, Date.now())[0], backend: 'agy' };
    const onFresh = vi.fn();
    const initial = new LeakLog(file);
    initial.record([hit], onFresh);
    expect(onFresh).toHaveBeenCalledWith([hit]);
    initial.record([hit], onFresh);
    expect(onFresh).toHaveBeenCalledTimes(1);
    const make = () => new ProxyMonitor(() => ({ ...ctx, upstream: null }));
    const monitor = make();
    setProxyRuntime({ directBackends: ['agy'] });
    initial.record([{ ...hit, id: 'direct' }], onFresh);
    expect(onFresh).toHaveBeenCalledTimes(1);
    initial.handle('direct', 'direct');
    expect(monitor.view()).toMatchObject({ events: [], recentCount: 0 });
    setProxyRuntime({ directBackends: [] });
    expect(monitor.view().recentCount).toBe(1);
    expect(monitor.handle(hit.id, 'ignore').events).toEqual([]);
    const log = new LeakLog(file);
    expect(log.list()[0]).toMatchObject({ handled: 'ignore', handledAt: expect.any(Number) });
    log.record([hit], onFresh);
    expect(onFresh).toHaveBeenCalledTimes(1);
    expect(make().view()).toMatchObject({ events: [], recentCount: 0 });
    for (let i = 0; i < 2; i++) {
      fs.appendFileSync(file, 'x'.repeat(1 << 20) + '\n');
      log.record(Array.from({ length: 201 }, (_, n) => ({ ...hit, id: i + '-' + n })));
    }
    const restored = new LeakLog(file);
    restored.record([hit], onFresh);
    expect(onFresh).toHaveBeenCalledTimes(1);
    expect(restored.list().some(e => e.id === hit.id)).toBe(false);
  } finally {
    resetProxyRuntimeForTest();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true });
  }
});

it('只计出站 TCP，按进程和端口精确排除，每轮同目标计一次', () => {
  const conns = [c, { ...c, localPort: 6001 }, { ...c, state: 'SYN_SENT', remotePort: 80 },
    ...['127.1.2.3', '::1', '::', '0.0.0.0', '::ffff:127.0.0.1', '10.1.2.3'].map(remoteAddress => ({ ...c, remoteAddress })),
    { ...c, pid: 0 }, { ...c, remotePort: 11, state: 'TIME_WAIT' }, { ...c, remotePort: 12, state: 'CLOSE_WAIT' }];
  expect(leaks({ ...snapshot, conns }, tracked, ctx, 1).map(e => e.remotePort)).toEqual([443, 80]);
  expect(leaks({ ...snapshot, listens: [c] }, tracked, ctx, 1)).toEqual([]);
  expect(leaks(snapshot, tracked, { ...ctx, kernel: [root.pid] }, 1)).toEqual([]);
  expect(leaks(snapshot, tracked, { ...ctx, direct: [c] }, 1)).toEqual([]);
  expect(leaks(snapshot, tracked, { ...ctx, upstream: [c.remoteAddress], port: 443 }, 1)).toEqual([]);
  expect(leaks(snapshot, tracked, { ...ctx, upstream: [c.remoteAddress], port: 80 }, 1)).toHaveLength(1);
});

it('规则集直连的字面 IP 和缓存域名都不报警', () => {
  for (const id of ['cnIp', 'cnDomains']) {
    const matcher = createRouteMatcher({ ...defaultProxySettings(), mode: 'system' }, {
      match: (key, host) => key === id && host === (id === 'cnIp' ? c.remoteAddress : 'a.test'),
    });
    expect(leaks(snapshot, tracked, { ...ctx, matcher, hostFor: () => 'a.test' }, 1)).toEqual([]);
  }
});

it('同 IP 优先直连域名并跳过泄露，否则取末项，忽略 fake-ip', () => {
  const lookup = dnsHosts([{ name: 'a.test', ip: c.remoteAddress }, { name: 'b.test', ip: c.remoteAddress },
    { name: 'fake.test', ip: '198.19.1.2' }]);
  expect(lookup(c.remoteAddress, ctx.matcher)).toBe('b.test');
  expect(lookup('198.19.1.2', ctx.matcher)).toBeUndefined();
  const matcher = createDirectMatcher([], ['a.test']);
  expect(leaks(snapshot, tracked, { ...ctx, matcher, hostFor: remote => lookup(remote, matcher) }, 1)).toEqual([]);
});

it('日志回填域名并保留，view 按当前 CIDR 和域名过滤并重算计数', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'proxy-view-'));
  vi.stubEnv('COSYEE_HOME', dir);
  try {
    const log = new LeakLog(path.join(dir, 'proxy', 'leaks.jsonl'));
    const hits = leaks(snapshot, tracked, ctx, Date.now());
    log.record(hits);
    log.record(leaks(snapshot, tracked, { ...ctx, hostFor: () => 'a.test' }, Date.now()));
    log.record(hits);
    expect(log.list()[0]).toMatchObject({ host: 'a.test', hostSource: 'dns-cache', count: 3 });
    let matcher = ctx.matcher;
    const monitor = new ProxyMonitor(() => ({ ...ctx, matcher, upstream: null }));
    expect(monitor.view().recentCount).toBe(1);
    matcher = createDirectMatcher([c.remoteAddress], []);
    expect(monitor.view()).toMatchObject({ events: [], recentCount: 0 });
    matcher = createDirectMatcher([], ['a.test']);
    expect(monitor.view()).toMatchObject({ events: [], recentCount: 0 });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true });
  }
});

it('日志首次命中写一次，200 条上限、轮转恢复与清空', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'proxy-log-'));
  const file = path.join(dir, 'leaks.jsonl');
  try {
    const log = new LeakLog(file);
    log.record(leaks(snapshot, tracked, ctx, 1));
    log.record(leaks(snapshot, tracked, ctx, 2));
    expect(log.list()[0]).toMatchObject({ count: 2, firstAt: 1, lastAt: 2 });
    expect(warn).toHaveBeenCalledTimes(1);
    fs.appendFileSync(file, 'x'.repeat(1 << 20) + '\n');
    const hit = log.list()[0];
    log.record(Array.from({ length: 201 }, (_, i) => ({ ...hit, id: String(i) })));
    expect(log.list()).toHaveLength(200);
    expect(fs.existsSync(file + '.1')).toBe(true);
    const restored = new LeakLog(file);
    expect(restored.list()).toEqual(log.list());
    restored.clear();
    expect(new LeakLog(file).list()).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

it('关闭代理或监控时不轮询', () => {
  const m = new ProxyMonitor(() => ({ ...ctx, upstream: null }));
  const settings = defaultProxySettings();
  m.configure(settings);
  expect(m.view()).toMatchObject({ enabled: true, running: false, method: 'poll' });
  settings.mode = 'system';
  settings.monitor.intervalMs = 800;
  m.configure(settings);
  expect(m.view()).toMatchObject({ running: true, intervalMs: 800 });
  settings.monitor.enabled = false;
  m.configure(settings);
  expect(m.view().running).toBe(false);
});

it('macOS 轮询调度间隔下限为 5 秒，其他平台沿用设置', async () => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'proxy-monitor-'));
  vi.stubEnv('COSYEE_HOME', dir);
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value, configurable: true });
  const monitors: ProxyMonitor[] = [];
  const run = async (platform: string, intervalMs: number, expectedDelay: number) => {
    setPlatform(platform);
    const monitor = new ProxyMonitor(() => ({ ...ctx, upstream: null }));
    monitors.push(monitor);
    const source = (monitor as unknown as { source: { snapshot: () => Promise<Snapshot> } }).source;
    const snap = vi.spyOn(source, 'snapshot').mockResolvedValue({ procs: [root], conns: [], listens: [] });
    const settings = defaultProxySettings();
    settings.mode = 'system';
    settings.monitor.intervalMs = intervalMs;
    monitor.configure(settings);
    expect(monitor.view()).toMatchObject({ running: true, intervalMs });
    await vi.advanceTimersByTimeAsync(0);
    expect(snap).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(expectedDelay - 1);
    expect(snap).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(snap).toHaveBeenCalledTimes(2);
    monitor.stop();
    snap.mockRestore();
  };
  try {
    await run('darwin', 800, 5000);
    await run('darwin', 9000, 9000);
    await run('linux', 800, 800);
  } finally {
    for (const monitor of monitors) monitor.stop();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', originalPlatform);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
