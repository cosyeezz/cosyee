// 仅手动运行。每次从校验过的本地镜像新建独立发行版，所有实验端口只存在于自建 lab netns。
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import type { VmHost } from '../engine/contract.js';
import { GATEWAY, gatewayConfig, vmGateways } from './gateway.js';

// 存放发行版镜像和虚拟磁盘的目录。
const vmRoot = process.env.COSYEE_ENGINE_VM_DIR ?? '';
const spike = fileURLToPath(new URL('../../../spike/engine-vm/', import.meta.url));
const image = 'bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e';
const kernel = '798912cbd19709af3851cfa774870c60750f6475d78dbf3379b56c68cd81ed6f';

async function verified(sha: string) {
  const file = path.join(vmRoot, sha, 'asset');
  const digest = createHash('sha256');
  for await (const data of createReadStream(file)) digest.update(data);
  expect(digest.digest('hex')).toBe(sha);
  return file;
}

function run(cmd: string, args: readonly string[], input?: string | Buffer) {
  const r = spawnSync(cmd, args, { input, windowsHide: true, encoding: 'utf8', timeout: 220_000, maxBuffer: 8 << 20 });
  if (r.status !== 0) throw new Error(cmd + ' 失败 ' + r.status + ' ' + String(r.stderr || r.stdout || r.error).slice(-900));
  return r.stdout;
}

const proxy = { type: 'socks5', server: '10.89.0.11', port: 1080, udp: true };

// 复用 S1 独立接收端、协议和生命周期对照、抓包与判定。仅把原型网关替换为本组的实际启动器。
// 这里实验室自有 DNS 需观察目的端实收，改用 redir-host 转发全部查询。
function lab() {
  const fixture = (f: string) => readFileSync(path.join(spike, f), 'utf8').replaceAll('\r', '');
  const config = gatewayConfig(proxy);
  config.dns['enhanced-mode'] = 'redir-host';
  config.dns.nameserver = ['udp://10.89.0.80:53#ONLY'];
  const launch = String.raw`
def gateway(key, addr):
    cfg = json.loads(Path('/opt/spike/fixture.json').read_text())
    cfg['proxies'][0]['server'] = addr
    with (out/('C-gateway-'+key+'.log')).open('a') as f:
        p = sp.Popen(enter(lab)+python+[base/'gateway.py',f'/proc/{ns[key].pid}/ns/net'],
                     env=env,stdin=sp.PIPE,stdout=sp.PIPE,stderr=f)
        procs.append(p)
        p.stdin.write((json.dumps(cfg)+'\n').encode())
        p.stdin.flush()
        assert p.stdout.readline().strip()==b'started', (out/('C-gateway-'+key+'.log')).read_text()[-400:]
        gates[key]=p
`;
  const main = fixture('network.py').replace('from tun import acquire, config', '')
    .replace(/def gateway\([\s\S]*?(?=def node\()/, () => launch + '\n');
  if (!main.includes('gateway.py')) throw new Error('S1 脚本已变更');
  return JSON.stringify({
    ...Object.fromEntries(['node.py', 'client.py', 'receiver.py', 'guard.py'].map(f => [f, fixture(f)])),
    'fixture.json': JSON.stringify(config), 'gateway.py': GATEWAY, 'network.py': main,
    'analyze.py': fixture('analyze.py').replace("Path(__file__).resolve().parent/'evidence'", "Path('/var/tmp/spike-results')"),
  });
}

test.runIf(process.platform === 'win32' && process.env.COSYEE_TEST_NET_WSL === '1' && vmRoot !== '')(
  'WSL2 隔离实验，A/B 停节点、停网关、热恢复、切换与外部 X 对照', async () => {
    const name = 'cosyee-engine-test-net-' + randomUUID();
    const disk = path.join(vmRoot, name);
    const dir = mkdtempSync(path.join(tmpdir(), 'ce-net-'));
    const cfg = path.join(dir, 'wsl.conf');
    const tar = path.join(mkdtempSync(path.join(vmRoot, 'net-import-')), 'import.tar');
    const files = lab();
    const release = await verified(image);
    const binary = await verified(kernel);
    writeFileSync(cfg, '[boot]\nsystemd=false\n[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n');
    run('python.exe', ['-I', path.join(spike, 'image.py'), release, tar, cfg]);
    mkdirSync(disk);
    run('wsl.exe', ['--import', name, disk, tar, '--version', '2']);
    const prefix = ['-d', name, '--cd', '/', '-u', 'root', '--exec'];
    function guest(args: readonly string[], input?: string | Buffer) {
      return run('wsl.exe', [...prefix, ...args], input);
    }
    try {
      unlinkSync(tar);
      guest(['bash', '-ec', String.raw`
grep -q '^appendWindowsPath=false' /etc/wsl.conf
! test -d /mnt/c/Windows
useradd -m spike
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 update -qq
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 install --no-install-recommends -qy bubblewrap iproute2 python3 python3-aioquic python3-seccomp tcpdump curl ca-certificates openssl
mkdir -p /opt/spike
`]);
      guest(['bash', '-ec', 'gzip -dc >/usr/local/bin/mihomo && chmod 755 /usr/local/bin/mihomo'], readFileSync(binary));
      guest(['python3', '-I', '-c', 'import json,sys,pathlib\nfor k,v in json.load(sys.stdin).items(): (pathlib.Path("/opt/spike")/k).write_text(v)'], files);
      const driver = vmGateways({
        ensure: async () => {},
        exec: async (args: string[]) => ({ stdout: guest(args), code: 0, stderr: '' }),
        spawn(args: string[]) {
          const child = spawn('wsl.exe', [...prefix, ...args], { windowsHide: true });
          return { child, exited: new Promise(resolve => child.once('close', resolve)) };
        },
      } as unknown as VmHost, { async acquire() { return { release() {} }; } });
      const ns = await driver.create();
      try {
        const gw = await driver.start(ns, proxy);
        try {
          const inspect = (cmd: string) => guest(['nsenter', '--net=' + ns, '--', 'bash', '-ec', cmd]);
          expect(inspect('ls /sys/class/net || true; ip -o link show').includes('tun0')).toBe(true);
          expect(inspect('cat /proc/sys/net/ipv6/conf/all/disable_ipv6').trim()).toBe('1');
        } finally { await gw.stop(); }
        expect(guest(['nsenter', '--net=' + ns, '--', 'ip', 'route'])).not.toContain('default');
      } finally { await driver.remove(ns); }
      guest(['python3', '-I', '/opt/spike/network.py', 'lab']);
      const report = guest(['python3', '-I', '/opt/spike/analyze.py']);
      const data = JSON.parse(guest(['cat', '/var/tmp/spike-results/C.json']));
      expect(Object.values(data.checks).every(Boolean)).toBe(true);
      expect(data.nonNodePackets).toBe(0);
      expect(data.wrong).toBe(0);
      console.info(report);
    } finally {
      run('wsl.exe', ['--terminate', name]);
    }
  }, 650_000,
);
