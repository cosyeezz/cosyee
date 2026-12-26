import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { once } from 'node:events';
import type { TopologyExit } from '@cosyee/shared';
import { fault, type VmHost, type VmUseTracker } from '../engine/contract.js';
import { proxySpec, type ProxySpec } from './nodes.js';
import { withReality } from './subscription.js';

export interface Gateway {
  exited: Promise<void>;
  verify(): Promise<TopologyExit>;
  stop(): Promise<void>;
}

/** 'direct' 是用户明确选的直连，只来自内置直连分组；节点缺失或故障时不会得到它。 */
export type Outbound = ProxySpec | 'direct';

export interface GatewayDriver {
  /** 真实使用等待后台建立期间占住虚拟机：没运行就启动，空闲到点不停；手动停机照常生效。 */
  hold(): Promise<{ release(): void }>;
  create(o?: { startVm?: boolean }): Promise<string>;
  start(netns: string, proxy: Outbound): Promise<Gateway>;
  remove(netns: string): Promise<void>;
  /** 浏览器身份 netns 的隔离核验；缺失时必须由调用方按断网处理，不能假成功。 */
  verifyBrowser?(netns: string): Promise<void>;
}

const base = {
  mode: 'rule', 'log-level': 'silent', ipv6: false, 'allow-lan': false,
  'find-process-mode': 'off', 'geo-auto-update': false,
  tun: {
    enable: true, device: 'tun0', stack: 'gvisor', mtu: 1500,
    'auto-route': false, 'auto-redirect': false, 'auto-detect-interface': false,
    'dns-hijack': ['any:53', 'tcp://any:53'],
  },
};

/** 直连也不能碰的地址：本机回环、链路本地（含云元数据）、组播和保留段。虚拟机自己的地址和网关启动时再加。 */
const DIRECT_DENIED = ['0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4', '240.0.0.0/4'];

/** 直连：同一套隔离网络，只把出站换成本机网络。 */
export function directConfig() {
  return {
    ...base,
    dns: {
      // 返回真实地址，连接时只按地址判断和拨号。假地址模式会在拨号时再解析一次，域名可以借此绕过拒绝规则。
      enable: true, ipv6: false, 'enhanced-mode': 'normal', 'use-hosts': false, 'use-system-hosts': false,
      nameserver: ['system'],
    },
    proxies: [],
    rules: [...DIRECT_DENIED.map(cidr => `IP-CIDR,${cidr},REJECT`), 'MATCH,DIRECT'],
  };
}

export function gatewayConfig(proxy: ProxySpec) {
  return {
    ...base,
    dns: {
      enable: true, ipv6: false, 'enhanced-mode': 'fake-ip', 'use-hosts': false, 'use-system-hosts': false,
      nameserver: ['https://1.1.1.1/dns-query#ONLY'],
      // 只用来解析节点自己的域名：走节点解析会互相等待，永远连不上。业务域名仍只走节点。
      'proxy-server-nameserver': ['system'],
    },
    proxies: [{ ...withReality(proxySpec(proxy)), name: 'ONLY' }], rules: ['MATCH,ONLY'],
  };
}

// 只有 fork 出的子进程进 netns。内核只把 TUN 的 FD 传回来，不在共享网络增删任何接口或规则。
// 以空环境启动 mihomo，配置走 stdin → 内存。管理连接断开时关闭网关，非持久 TUN 同步消失。
export const GATEWAY = String.raw`
import base64, ctypes, fcntl, json, os, select, signal, socket, struct, subprocess as sp, sys, tempfile

os.environ.clear()
os.environ['PATH'] = '/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin'
os.umask(0o077)
config = json.loads(sys.stdin.readline())
if b'v1.19.35 ' not in sp.check_output(['mihomo','-v']):
    raise RuntimeError('mihomo version')
target = sys.argv[1]
if config['rules'][-1] == 'MATCH,DIRECT':
    # 虚拟机自己的地址和网关后面是管理通道和宿主机，直连也不放行。取不到就不启动。
    own = [a['local'] for i in json.loads(sp.check_output(['ip','-j','-4','addr'])) for a in i.get('addr_info',[])]
    gate = [r['gateway'] for r in json.loads(sp.check_output(['ip','-j','-4','route'])) if r.get('gateway')]
    if not gate:
        raise RuntimeError('no gateway')
    config['rules'][:0] = ['IP-CIDR,'+ip+'/32,REJECT' for ip in sorted({*own,*gate})]
if os.path.samefile(target, '/proc/self/ns/net'):
    raise RuntimeError('root network')
recv, send = socket.socketpair()
child = os.fork()
if not child:
    recv.close()
    try:
        with open(target) as ns:
            os.setns(ns.fileno(), os.CLONE_NEWNET)
        if {name for _,name in socket.if_nameindex()} != {'lo'}:
            raise RuntimeError('unexpected interfaces')
        for name in ['default','all']:
            with open('/proc/sys/net/ipv6/conf/'+name+'/disable_ipv6','w') as f:
                f.write('1')
        tun = os.open('/dev/net/tun', os.O_RDWR)
        fcntl.ioctl(tun, 0x400454ca, struct.pack('16sH', b'tun0', 0x1001))
        for cmd in ['link set lo up', 'addr add 198.18.0.1/30 dev tun0',
                    'link set tun0 mtu 1500 up', 'route add default dev tun0']:
            sp.run(['ip', *cmd.split()], check=True)
        socket.send_fds(send, [b'x'], [tun])
    finally:
        os._exit(0)
send.close()
_, fds, _, _ = socket.recv_fds(recv, 1, 1)
os.waitpid(child, 0)
recv.close()
fd, = fds
config['tun']['file-descriptor'] = fd
parent = os.getpid()
def guard():
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != parent:
        os._exit(1)
with tempfile.TemporaryDirectory(prefix='egress-') as home:
    os.chown(home, 65534, 65534)
    env = dict(os.environ, HOME=home, CLASH_CONFIG_STRING=base64.b64encode(json.dumps(config).encode()).decode())
    p = sp.Popen(['mihomo','-d',home], pass_fds=(fd,), env=env, user=65534, group=65534, extra_groups=[],
                 stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL, preexec_fn=guard)
    os.close(fd)
    try:
        if p.poll() is None:
            print('started', flush=True)
        while p.poll() is None and not select.select([sys.stdin],[],[],0.25)[0]:
            pass
    finally:
        if p.poll() is None:
            p.kill()
        p.wait()
`;

const prefix = '/run/netns/';
const blocked = () => fault('EGRESS_BLOCKED', '网关或出口未通过核验，已阻断网络');
export const browserBlocked = () =>
  fault('EGRESS_BLOCKED', '隔离浏览器出口未核验或已阻断', { retryable: true });

// 与 K 组 verifyNetwork 相同标准：身份 netns 只有 lo + 非持久 TUN、默认路由经 TUN、IPv6 关闭。
const BROWSER_VERIFY = `
test "$(sysctl -n net.ipv6.conf.all.disable_ipv6)" = 1
links=$(ip -o link show)
test "$(printf '%s\\n' "$links" | awk 'NF {n++} END {print n+0}')" = 2
test "$(printf '%s\\n' "$links" | awk -F': ' '
  {
    name=$2; sub(/@.*/, "", name);
    if (name != "lo") next;
    count++;
    if (match($0, /<[^>]*>/)) {
      flags=substr($0, RSTART+1, RLENGTH-2);
      n=split(flags, parts, ",");
      for (i=1; i<=n; i++) if (parts[i]=="UP") up=1;
    }
  }
  END { print count+0, up+0 }')" = "1 1"
tun=$(printf '%s\\n' "$links" | awk -F': ' '
  {
    name=$2; sub(/@.*/, "", name);
    if (name == "lo") next;
    count++;
    if (count == 1) out=name;
    if (match($0, /<[^>]*>/)) {
      flags=substr($0, RSTART+1, RLENGTH-2);
      n=split(flags, parts, ",");
      for (i=1; i<=n; i++) if (parts[i]=="UP") up=1;
    }
  }
  END { if (count == 1 && up == 1) print out }')
test -n "$tun"
ip -d link show dev "$tun" | grep -q 'tun type tun'
routes=$(ip -o -4 route show default)
test "$(printf '%s\\n' "$routes" | awk 'NF {n++} END {print n+0}')" = 1
route_dev=$(printf '%s\\n' "$routes" | awk '{for (i=1; i<NF; i++) if ($i=="dev") {print $(i+1); exit}}')
test "$route_dev" = "$tun"
readlink /proc/self/ns/net
`;

export function vmGateways(vm: VmHost, lifecycle: VmUseTracker): GatewayDriver {
  async function command(argv: string[]) {
    const r = await vm.exec(argv, { timeoutMs: 15_000 });
    if (r.code !== 0) throw blocked();
    return r.stdout;
  }
  return {
    hold: () => lifecycle.acquire({ kind: 'node-test', id: 'gateway-join:' + randomBytes(6).toString('hex') }, { start: true }),
    async create(o?: { startVm?: boolean }) {
      const name = 'ce-' + randomBytes(12).toString('hex');
      const start = o?.startVm !== false;
      const lease = await lifecycle.acquire(
        { kind: start ? 'node-test' : 'background', id: 'gateway:' + name },
        { start },
      );
      try {
        await command(['ip', 'netns', 'add', name]);
        return prefix + name;
      } finally {
        lease.release();
      }
    },
    async remove(netns) {
      if (!/^\/run\/netns\/ce-[0-9a-f]{24}$/.test(netns)) throw blocked();
      await command(['ip', 'netns', 'del', netns.slice(prefix.length)]);
    },
    async verifyBrowser(netns) {
      if (!/^\/run\/netns\/browser-[A-Za-z0-9_-]{1,128}$/.test(netns)) throw browserBlocked();
      let result;
      try {
        result = await vm.exec(['nsenter', '--net=' + netns, 'sh', '-eu', '-c', BROWSER_VERIFY], { timeoutMs: 5000 });
      } catch {
        throw browserBlocked();
      }
      if (result.code !== 0 || !/^net:\[\d+\]$/.test(result.stdout.trim())) throw browserBlocked();
    },
    async start(netns, proxy) {
      const config = proxy === 'direct' ? directConfig() : gatewayConfig(proxy);
      const proc = vm.spawn(['/usr/bin/python3', '-I', '-u', '-c', GATEWAY, netns]);
      const { stdin, stdout, stderr } = proc.child;
      const exited = proc.exited.then(() => {}, () => {});
      stderr?.resume();
      stdin?.on('error', () => {});
      async function stop() {
        stdin?.end();
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([exited, new Promise<void>((_, reject) => {
            timer = setTimeout(() => reject(blocked()), 5000);
          })]);
        } catch (e) {
          // 超时不能只报错丢下仍在运行的网关：终止整个进程树并等 close 回收后再抛出。
          try {
            if (typeof proc.stop === 'function') await proc.stop({ graceMs: 500 });
            else proc.child.kill();
          } catch {
            try { proc.child.kill(); } catch { /* 子进程可能已退出 */ }
          }
          await exited;
          throw e;
        } finally {
          clearTimeout(timer);
        }
      }
      try {
        if (!stdin || !stdout) throw blocked();
        const ready = once(stdout, 'data', { signal: AbortSignal.timeout(10_000) });
        stdin.write(JSON.stringify(config) + '\n');
        if (!await Promise.race([ready, exited])) throw blocked();
      } catch {
        await stop();
        throw blocked();
      }
      return {
        exited, stop,
        async verify() {
          // 核验请求也必须进入工作负载所在的 netns，不能读取宿主代理环境。
          const trace = await command(['nsenter', '--net=' + netns, '--', '/usr/bin/env', '-i',
            '/usr/bin/curl', '-q', '-4', '-fsS', '--max-time', '10', '--retry', '1', '--retry-connrefused',
            '--max-filesize', '4096', 'https://www.cloudflare.com/cdn-cgi/trace']);
          const ip = /^ip=([0-9.]+)$/m.exec(trace)?.[1];
          if (!ip || !isIPv4(ip)) throw blocked();
          return { ip, country: /^loc=([A-Z]{2})$/m.exec(trace)?.[1], checkedAt: Date.now() };
        },
      };
    },
  };
}
