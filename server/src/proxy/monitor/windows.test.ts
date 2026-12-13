import { expect, it } from 'vitest';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { WindowsSampler, parseDnsCache, parseWindows } from './windows.js';

it('解析 DNS 缓存的空输出、单对象和 A/AAAA 数组', () => {
  expect(parseDnsCache('')).toEqual([]);
  expect(parseDnsCache('{"name":"A.test.","data":"1.2.3.4"}')).toEqual([{ name: 'a.test', ip: '1.2.3.4' }]);
  expect(parseDnsCache('[{"name":"a","data":"1.2.3.4"},{"name":"b","data":"::1"},{"name":"c","data":""}]'))
    .toEqual([{ name: 'a', ip: '1.2.3.4' }, { name: 'b', ip: '::1' }]);
});

it('解析 Windows JSON', () => {
  expect(parseWindows('{"procs":[{"pid":42}],"conns":[],"listens":[]}').procs[0].pid).toBe(42);
});

it.skipIf(process.platform !== 'win32')('Windows 常驻快照', async () => {
  const sampler = new WindowsSampler();
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const client = connect(port, '127.0.0.1');
  try {
    await once(client, 'connect');
    const times = [];
    const helpers = new Set<number>();
    for (let i = 0; i < 6; i++) {
      const start = performance.now();
      const s = await sampler.snapshot();
      times.push(Math.round((performance.now() - start) * 10) / 10);
      expect(s.procs.find(p => p.pid === process.pid)?.startTime).toBeGreaterThan(0);
      for (const p of s.procs) if (p.ppid === process.pid && /^powershell.exe$/i.test(p.name)) helpers.add(p.pid);
      expect(s.listens).toContainEqual({ pid: process.pid, localPort: port });
      expect(s.conns).toContainEqual(expect.objectContaining({ pid: process.pid, remotePort: port, remoteAddress: '127.0.0.1', localPort: client.localPort }));
    }
    console.log('Windows 冷启动及常驻快照 ms', times, '辅助进程数', helpers.size);
    expect(helpers.size).toBe(1);
  } finally {
    sampler.killSync();
    client.destroy();
    server.close();
  }
}, 20000);
