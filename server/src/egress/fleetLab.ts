// 仅由 fleet.wsl.test.ts 引用。两侧网卡均创建于实验 netns，绝不向 WSL 默认网络添加地址或路由。
import { once } from 'node:events';
import { expect } from 'vitest';
import type { AccountRef, VmInstance } from '@cosyee/shared';
import type { VmFleet } from '../engine/host/vmFleet.js';
import type { RuntimePlacement } from '../engine/runtime/placement.js';
import { vmGateways, type GatewayDriver } from './gateway.js';

type Machine = { row: VmInstance; unit: ReturnType<VmFleet['forVm']>; driver: GatewayDriver };
const fixture = String.raw`
import asyncio,base64,hashlib,shutil,ssl,subprocess,sys,tempfile
machine,side,run=sys.argv[1:]
def log(*fields):
    with open('/tmp/fleet-events','a') as f: print(machine,*fields,file=f)

async def relay(r,w):
    while data:=await r.read(65536):
        w.write(data); await w.drain()

reject=False
async def proxy(r,w,port):
    ver,n=await r.readexactly(2)
    if ver!=5 or 2 not in await r.readexactly(n): return
    w.write(b'\x05\x02'); await w.drain()
    ver,n=await r.readexactly(2)
    user=await r.readexactly(n)
    password=await r.readexactly((await r.readexactly(1))[0])
    valid=ver==1 and user==machine.encode() and password==('lab-'+str(port-1080)).encode()
    allowed=valid and not (reject and port==1081)
    log('auth',port,'ok' if allowed else 'denied' if valid else 'invalid')
    w.write(bytes([1,0 if allowed else 1])); await w.drain()
    if not allowed: return
    header=await r.readexactly(4)
    if header[:3]!=bytes([5,1,0]): return
    if header[3]==3:
        name=(await r.readexactly((await r.readexactly(1))[0])).decode('ascii')
        log('resolve',port,name)
        if name!='ok-'+run+'.example.test':
            w.write(bytes([5,4,0,1,0,0,0,0,0,0])); await w.drain(); return
    elif header[3]!=1 or await r.readexactly(4)!=bytes([10,89,0,8]): return
    dest=int.from_bytes(await r.readexactly(2),'big')
    if dest not in (8080,8443): return
    ip='10.88.0.'+str(5 if machine=='B' and port==1081 else port-1078)
    upstream,out=await asyncio.open_connection('10.89.0.8',dest,local_addr=(ip,0))
    # TLS 不解密；通过源端点和目标端口把隧道与观测端请求关联。
    log('tunnel',port,dest,ip,out.get_extra_info('sockname')[1])
    w.write(bytes([5,0,0,1,127,0,0,1,0,0]))
    async def forward():
        if dest==8080:
            while True:
                head=await r.readuntil(b'\r\n\r\n')
                log(port,w.get_extra_info('peername')[0],head.split()[1].decode())
                out.write(head); await out.drain()
                if b'upgrade: websocket' in head.lower(): break
        await relay(r,out)
    tasks=[asyncio.create_task(forward()),asyncio.create_task(relay(upstream,w))]
    try: await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
    finally:
        for t in tasks: t.cancel()
        out.close()
        await asyncio.gather(*tasks,return_exceptions=True)

async def websocket(r,w,headers,body):
    key=headers[b'sec-websocket-key']+b'258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
    accept=base64.b64encode(hashlib.sha1(key).digest())
    w.write(b'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+b'\r\n\r\n')
    op,size=await r.readexactly(2)
    if op!=129 or size!=132: return
    mask=await r.readexactly(4)
    if bytes(a^b for a,b in zip(mask,await r.readexactly(4)))!=b'ping': return
    w.write(bytes([129,len(body)])+body+b'\x88\x02\x03\xe8'); await w.drain()
    await r.read(128)

async def serve(r,w):
    port=w.get_extra_info('sockname')[1]
    try:
        if side=='lab': return await proxy(r,w,port)
        source,peer=w.get_extra_info('peername')
        while True:
            head=await r.readuntil(b'\r\n\r\n')
            tag=head.split()[1].decode()
            log(port,source,tag)
            log('peer',port,source,peer,tag[1:])
            body=(machine+':'+source+tag).encode()
            if tag.startswith('/ws-'):
                # 字段名不区分大小写，握手密钥区分。
                headers={k.lower():v.strip() for k,v in (line.split(b':',1) for line in head.split(b'\r\n')[1:] if line)}
                return await websocket(r,w,headers,body)
            if tag.startswith('/redirect-'):
                w.write(b'HTTP/1.1 307 Temporary Redirect\r\nLocation: /land-'+tag[10:].encode()+b'\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
                return
            if tag.startswith('/stream-'):
                w.write(b'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n6\r\nstart:\r\n')
                await w.drain(); await asyncio.sleep(0.1)
                w.write(b'%x\r\n'%len(body)+body+b'\r\n0\r\n\r\n'); return
            keep=tag.startswith('/keep-')
            w.write(b'HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: '%len(body)+(b'keep-alive' if keep else b'close')+b'\r\n\r\n'+body)
            await w.drain()
            if not keep: return
    except (asyncio.IncompleteReadError,ConnectionError): pass
    finally: w.close()

async def main():
    servers=[await asyncio.start_server(serve,'127.0.0.1' if side=='lab' else '10.89.0.8',p) for p in ((8080,) if side=='obs' else (1081,1082))]
    tls=side=='obs' and shutil.which('openssl')
    if tls:
        with tempfile.TemporaryDirectory() as d:
            cert='/tmp/fleet-'+run+'.crt'
            subprocess.run(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=fleet','-addext','subjectAltName=IP:10.89.0.8','-keyout',d+'/key','-out',cert],check=True,stderr=subprocess.PIPE)
            ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(cert,d+'/key')
            servers.append(await asyncio.start_server(serve,'10.89.0.8',8443,ssl=ctx))
    print('ready-tls' if tls else 'ready',flush=True)
    global reject
    if (await asyncio.to_thread(sys.stdin.readline)).strip()=='deny':
        reject=True
        print('denied',flush=True)
        await asyncio.to_thread(sys.stdin.readline)
    servers[0].close(); await servers[0].wait_closed()
    print('down',flush=True)
    await asyncio.to_thread(sys.stdin.readline)
asyncio.run(main())`;

// 每个账号、每个阶段一个客体进程。故障阶段必须得到传输错误，不能把错误响应当成拒绝。
const client = String.raw`
const http = require('node:http'), https = require('node:https'), assert = require('node:assert/strict');
const [id, exit, cert, fail] = process.argv.slice(1);
const host = '10.89.0.8', base = 'http://' + host + ':8080/';
const tag = kind => kind + '-' + id;
const expected = kind => exit + '/' + tag(kind);
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const deadline = setTimeout(() => { console.error('deadline', id); process.exit(2); }, 20000);
function get(kind, options = {}) {
  const tls = kind === 'tls';
  return new Promise((resolve, reject) => {
    const req = (tls ? https : http).get({ host, port: tls ? 8443 : 8080, path: '/' + tag(kind),
      agent: tls ? false : agent, ...(tls && { ca: require('node:fs').readFileSync(cert) }), ...options }, res => {
      const socket = res.socket;
      let body = '';
      res.on('data', chunk => body += chunk).on('error', reject).on('end', () =>
        resolve({ socket, body, reused: req.reusedSocket, status: res.statusCode }));
    });
    req.on('error', reject);
  });
}
function ws() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://' + host + ':8080/' + tag('ws'));
    socket.onopen = () => socket.send('ping');
    socket.onmessage = e => resolve(e.data);
    socket.onerror = e => reject(e.error);
    socket.onclose = () => reject(Error('closed without echo'));
  });
}
async function main() {
  await assert.rejects(get('ipv6', { host: '2001:db8::8', family: 6, agent: false }),
    e => ['ENETUNREACH','EAFNOSUPPORT','EADDRNOTAVAIL'].includes(e.code));
  if (fail === 'yes') {
    const refused = e => ['ECONNRESET','ECONNREFUSED','EPIPE','ENETUNREACH','EHOSTUNREACH'].includes(e.code);
    await Promise.all(['keep','reconnect', ...(cert ? ['tls'] : [])].map(k => assert.rejects(get(k), refused)));
    return;
  }
  const first = await get('keep'), second = await get('reuse'), fresh = await get('reconnect');
  for (const [kind, res] of [['keep',first],['reuse',second],['reconnect',fresh]]) {
    assert.equal(res.status, 200); assert.equal(res.body, expected(kind));
  }
  assert.equal(second.reused, true); assert.equal(first.socket, second.socket);
  assert.notEqual(fresh.socket, second.socket); assert.equal(fresh.reused, false);
  const redirected = await fetch(base + tag('redirect'));
  assert.equal(redirected.redirected, true); assert.equal(redirected.url, base + tag('land'));
  assert.equal(await redirected.text(), expected('land'));
  const stream = await fetch(base + tag('stream'));
  const reader = stream.body.getReader();
  const firstChunk = await reader.read();
  assert.equal(Buffer.from(firstChunk.value).toString(), 'start:');
  let tail = '';
  for (;;) { const part = await reader.read(); if (part.done) break; tail += Buffer.from(part.value); }
  assert.equal(tail, expected('stream'));
  assert.equal(await ws(), expected('ws'));
  assert.equal((await get('tls')).body, expected('tls'));
  if (!id.endsWith('0')) {
    const resolver = new (require('node:dns').promises.Resolver)({ timeout: 1500, tries: 1 });
    resolver.setServers(['10.89.0.8']);
    for (const prefix of ['ok', 'missing']) {
      const name = prefix + '-' + id.slice(id.indexOf('-') + 1, -5) + '.example.test';
      const [ip] = await resolver.resolve4(name);
      assert.match(ip, /^198\.(18|19)\./);
      const result = get('dns-' + prefix, { host: ip, agent: false });
      if (prefix === 'ok') assert.equal((await result).body, expected('dns-ok'));
      else await assert.rejects(result, e => ['ECONNRESET','ECONNREFUSED','EPIPE','ENETUNREACH','EHOSTUNREACH'].includes(e.code));
    }
  }
}
main().then(() => { agent.destroy(); clearTimeout(deadline); console.log(id); }, e => { console.error(e); process.exit(1); });`;

const sourceOf = (machine: string, line: number) => machine === 'B' && line === 1 ? 5 : 2 + line;

export async function runLab(machines: Machine[], runtime: RuntimePlacement, refs: AccountRef[], run: string) {
  const clean: (() => Promise<void>)[] = [];
  const stops = new Map<string, (command: 'deny' | 'stop') => Promise<void>>();
  const url = 'http://10.89.0.8:8080/';
  const request = (m: Machine, ns: string, tag: string) => m.unit.vm.exec(['nsenter', '--net=' + ns, '--',
    '/usr/bin/curl', '-q', '-fsS', '--max-time', '4', url + tag]);
  try {
    for (const m of machines) {
      const { unit: { vm, topology }, row, driver } = m;
      const prefix = ['nsenter', '--net=/run/netns/lab', '--'];
      const setup = await vm.exec(['bash', '-ec', `ip netns add lab
ip netns add obs
ip -n lab link set lo up
ip -n obs link set lo up
ip -n lab link add external type veth peer name observer netns obs
ip -n lab link set external up
ip -n obs link set observer up
for i in 2 3 4 5; do ip -n lab addr add 10.88.0.$i/24 dev external; done
ip -n obs addr add 10.88.0.1/24 dev observer
ip -n obs addr add 10.89.0.8/32 dev lo
ip -n lab route add default via 10.88.0.1 src 10.88.0.2
ip -n lab route get 10.89.0.8`]);
      expect(setup.code, setup.stderr).toBe(0);
      console.info(row.name, setup.stdout.trim());
      const serve = (side: string) => {
        const proc = vm.spawn(['nsenter', '--net=/run/netns/' + side, '--', 'python3', '-I', '-u', '-c', fixture, row.name, side, run]);
        proc.child.stderr!.on('data', b => console.error(String(b)));
        clean.push(async () => { proc.child.stdin!.end(); await proc.exited; });
        return { proc, event: async () => String((await once(proc.child.stdout!, 'data', { signal: AbortSignal.timeout(5000) }))[0]).trim() };
      };
      const obs = serve('obs');
      const ready = await obs.event();
      expect(ready, '必须具备 openssl 并启动受控 HTTPS 观测端').toBe('ready-tls');
      const proxy = serve('lab');
      expect(await proxy.event()).toBe('ready');
      stops.set(row.name, async command => {
        const ack = proxy.event();
        proxy.proc.child.stdin!.write(command + '\n');
        expect(await ack).toBe(command === 'deny' ? 'denied' : 'down');
      });
      const lab = vmGateways({ ...vm, spawn: cmd => vm.spawn([...prefix, ...cmd]) }, topology.lifecycle);
      driver.start = async (ns, outbound) => {
        const gateway = await lab.start(ns, outbound);
        const source = outbound === 'direct' ? 2 : sourceOf(row.name, Number((outbound as { port: number }).port) - 1080);
        return { ...gateway, async verify() {
          const tag = `probe-${run}-${source}`;
          await expect.poll(async () => (await request(m, ns, tag)).stdout, { timeout: 8000 }).toBe(`${row.name}:10.88.0.${source}/${tag}`);
          return { ip: `10.88.0.${source}`, checkedAt: Date.now() };
        } };
      };
    }
    async function send(ref: AccountRef, phase: string, fails = false) {
      const target = await runtime.prepare(ref);
      if (target.mode !== 'vm') throw Error('禁止宿主请求');
      const m = machines.find(x => x.row.id === target.vmId)!;
      expect(m.row.name).toBe(ref.accountId[0]!.toUpperCase());
      const { netns } = await m.unit.topology.network.ensure(target.namespaceId);
      const tag = `${phase}-${run}-${ref.accountId}`;
      const result = await request(m, netns, tag);
      if (fails) expect(result.code).not.toBe(0);
      const exit = `${m.row.name}:10.88.0.${sourceOf(m.row.name, Number(ref.accountId.at(-1)))}`;
      if (!fails) expect(result.stdout, result.stderr).toBe(`${exit}/${tag}`);
      const node = await m.unit.vm.exec(['nsenter', '--net=' + netns, '--', 'node', '-e', client, tag, exit,
        `/tmp/fleet-${run}.crt`, fails ? 'yes' : 'no']);
      expect(node.code, `${tag}: ${node.stderr}`).toBe(0);
      expect(node.stdout.trim()).toBe(tag);
    }
    await Promise.all(refs.map(ref => send(ref, 'ok')));
    await stops.get('A')!('deny');
    await Promise.all(refs.map(ref => send(ref, 'auth', ref.accountId === 'avm1')));
    await stops.get('A')!('stop');
    await Promise.all(refs.map(ref => send(ref, 'down', ref.accountId === 'avm1')));
    for (const m of machines) {
      const log = await m.unit.vm.exec(['cat', '/tmp/fleet-events']);
      expect(log.code).toBe(0);
      console.info(log.stdout);
      expect(log.stdout).not.toContain(' invalid\n');
      expect(log.stdout).toContain('auth 1081 ok\n');
      expect(log.stdout.includes('auth 1081 denied\n')).toBe(m.row.name === 'A');
      expect(log.stdout).not.toContain('auth 1082 denied\n');
      expect(log.stdout).not.toContain(`auth-${run}-avm1`);
      expect(log.stdout).not.toContain(`down-${run}-avm1`);
      for (const ref of refs) {
        const mine = ref.accountId[0]!.toUpperCase() === m.row.name;
        const count = mine ? (ref.accountId.endsWith('0') ? 1 : 2) : 0;
        for (const phase of ['ok', 'auth', 'down']) {
          const id = `${phase}-${run}-${ref.accountId}`;
          const expected = phase !== 'ok' && ref.accountId === 'avm1' ? 0 : count;
          for (const kind of ['', 'keep-', 'reuse-', 'reconnect-', 'redirect-', 'land-', 'stream-', 'ws-']) {
            expect(log.stdout.split(`/${kind}${id}\n`).length - 1, kind + id).toBe(expected);
          }
          expect(log.stdout).not.toContain(`/dns-missing-${id}`);
          expect(log.stdout.split(`/dns-ok-${id}\n`).length - 1).toBe(expected === 2 ? 2 : 0);
          const peer = log.stdout.split('\n').filter(line => line.endsWith(` tls-${id}`));
          expect(peer).toHaveLength(expected ? 1 : 0);
          if (expected === 2) {
            const port = 1080 + Number(ref.accountId.at(-1));
            const [, , , ip, local] = peer[0]!.split(' ');
            expect(log.stdout).toContain(`tunnel ${port} 8443 ${ip} ${local}\n`);
            for (const result of ['ok', 'missing']) expect(log.stdout).toContain(`resolve ${port} ${result}-${run}.example.test\n`);
          }
        }
      }
    }
  } finally { await Promise.all(clean.map(f => f())); }
}
