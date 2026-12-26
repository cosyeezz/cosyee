import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import type { TopologyChange } from '@cosyee/shared';
import { RuntimeGate } from '../engine/runtime/gate.js';
import { createVmHost, nodeDigest, ubuntuDigest } from '../vm/vm.js';
import { vmGateways } from './gateway.js';
import { TopologyService } from './topology.js';

// 独立实验网络只有 lo。直接访问目标会命中计数器，两个 SOCKS 服务只应答指定测试目标，不转发。
const fixture = String.raw`
import asyncio,sys
async def serve(r,w):
    port=w.get_extra_info('sockname')[1]
    try:
        if port==8080:
            open('/tmp/direct','a').write('x')
        else:
            ver,n=await r.readexactly(2)
            await r.readexactly(n)
            w.write(b'\x05\x00')
            assert await r.readexactly(10)==bytes([5,1,0,1,10,89,0,8,31,144])
            w.write(bytes([5,0,0,1,127,0,0,1,0,0]))
        await r.readuntil(b'\r\n\r\n')
        w.write(b'HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n'+str(port).encode())
        await w.drain()
    finally:
        w.close()
async def main():
    servers=[await asyncio.start_server(serve,'127.0.0.1' if p!=8080 else '10.89.0.8',p) for p in (1081,1082,8080)]
    print('ready',flush=True)
    await asyncio.to_thread(sys.stdin.readline)
    servers[0].close()
    await servers[0].wait_closed()
    print('stopped',flush=True)
    await asyncio.to_thread(sys.stdin.readline)
asyncio.run(main())`;

const root = process.env.COSYEE_ENGINE_VM_DIR;
const sha = '798912cbd19709af3851cfa774870c60750f6475d78dbf3379b56c68cd81ed6f';
test.runIf(process.platform === 'win32' && root && process.env.COSYEE_TEST_VMNET === '1')(
  'WSL2 真实 TUN 按绑定分流，停节点不直连，切换后复用原 netns', async () => {
    const name = 'cosyee-engine-test-vmnet-' + randomUUID();
    const disk = join(root!, name);
    const asset = (hash: string) => join(root!, hash, 'asset');
    const vm = createVmHost({ name, disk, rootfs: asset(ubuntuDigest), node: asset(nodeDigest) });
    const home = await mkdtemp(join(tmpdir(), 'cosyee-vmnet-'));
    expect((await vm.status()).state).toBe('missing');
    console.info('import', name, disk);
    try {
      await vm.ensure({ onProgress: s => console.info(s.state, s.progress) });
      const binary = await readFile(asset(sha));
      expect(createHash('sha256').update(binary).digest('hex')).toBe(sha);
      const lab = 'lab-' + randomUUID();
      const prefix = ['nsenter', '--net=/run/netns/' + lab, '--'];
      const setup = await vm.exec(['bash', '-ec', `gzip -dc >/usr/local/bin/mihomo && chmod 755 /usr/local/bin/mihomo
ip netns add ${lab}
${prefix.join(' ')} ip link set lo up
${prefix.join(' ')} ip addr add 10.89.0.8/32 dev lo`], { input: binary });
      expect(setup.code, setup.stderr).toBe(0);
      const server = vm.spawn([...prefix, 'python3', '-I', '-u', '-c', fixture]);
      server.child.stderr!.resume();
      const event = async () => String((await once(server.child.stdout!, 'data', { signal: AbortSignal.timeout(5000) }))[0]).trim();
      expect(await event()).toBe('ready');
      const vmUse = { async acquire(_u: unknown, o: { start: boolean }) { if (o.start) await vm.ensure(); return { release() {} }; } };
      const driver = vmGateways({ ...vm, spawn: cmd => vm.spawn([...prefix, ...cmd]) }, vmUse);
      const request = (ns: string) => vm.exec(['nsenter', '--net=' + ns, '--', 'env', '-i', '/usr/bin/curl', '-q', '-fsS',
        '--max-time', '3', 'http://10.89.0.8:8080/']);
      const refs = ['a', 'b'].map(accountId => ({ machine: 'local', type: 'codex', accountId }));
      const topology = await TopologyService.open({ home, machine: 'local', vm, gate: new RuntimeGate(), subscriptionFetch: fetch,
        accounts: async () => refs.map(ref => ({ ref, label: ref.accountId, groupLabel: 'test', state: 'ready', isDefault: false })),
        sessions: { byAccounts: async () => [] }, browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} },
        gateways: { ...driver, async start(ns, proxy) {
          const gateway = await driver.start(ns, proxy);
          // 仅替换公网探针，核实真实响应来自指定代理。
          return { ...gateway, async verify() {
            await expect.poll(async () => (await request(ns)).stdout, { timeout: 8000 }).toBe(String((proxy as { port: number }).port));
            return { ip: '127.0.0.1', checkedAt: Date.now() };
          } };
        } },
      });
      async function apply(version: number, changes: TopologyChange[]) {
        const { token } = await topology.preview({ version, changes });
        await topology.apply({ version, changes, token });
      }
      try {
        await apply(0, refs.flatMap<TopologyChange>(({ accountId, type }, i) => [
          { op: 'node.add', id: 'node' + i, uri: `socks5://127.0.0.1:${1081 + i}` },
          { op: 'namespace.create', id: 'ns' + i, name: 'space' + i, nodeId: 'node' + i },
          { op: 'bind', member: { kind: 'account', accountId, type }, namespaceId: 'ns' + i },
        ]));
        const [a, b] = await Promise.all(refs.map(ref => topology.network.ensure(topology.bindings.namespaceOf(ref)!)));
        expect(a.netns).not.toBe(b.netns);
        const responses = async () => Promise.all([a, b].map(async x => (await request(x.netns)).stdout));
        expect(await responses()).toEqual(['1081', '1082']);
        console.info('A=1081 B=1082');
        const stopped = event();
        server.child.stdin!.write('stop\n');
        expect(await stopped).toBe('stopped');
        expect((await request(a.netns)).code).not.toBe(0);
        expect((await request(b.netns)).stdout).toBe('1082');
        console.info('A=blocked B=1082');
        await apply(1, [{ op: 'namespace.node', id: 'ns0', nodeId: 'node1' }]);
        expect(await topology.network.ensure('ns0')).toEqual(a);
        expect(await responses()).toEqual(['1082', '1082']);
        expect((await vm.exec(['test', '!', '-e', '/tmp/direct'])).code).toBe(0);
        console.info('A=1082 B=1082 direct=0');
      } finally {
        server.child.stdin!.end();
        await topology.close();
      }
    } finally {
      await vm.stop();
      const query = `(Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss | Get-ItemProperty | Where-Object DistributionName -eq '${name}').BasePath`;
      const base = execFileSync('powershell.exe', ['-NoProfile', '-Command', query], { encoding: 'utf8' }).trim();
      if (base) {
        expect(resolve(base.replace(/^\\\\\?\\/, '')).toLowerCase()).toBe(resolve(disk).toLowerCase());
        expect(await readFile(join(disk, 'engine-owner'), 'utf8')).toBe(name);
        execFileSync('wsl.exe', ['--unregister', name]);
        console.info('unregistered', name);
      }
    }
  }, 900_000);
