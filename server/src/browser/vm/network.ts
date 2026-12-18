import { createHash } from 'node:crypto';
import {
  fault, type EngineFault, type NamespaceNetwork, type SandboxHandle, type SandboxHost, type VmHost,
} from '../../engine/contract.js';

// 契约缺少浏览器专用的两个入口。禁止用账号沙箱或父 netns 代替。
export interface BrowserNetwork extends NamespaceNetwork {
  attachBrowser(spec: BrowserSite & { parentNetns: string; allowDirect: false }): Promise<{
    verified: boolean;
    close(): Promise<void>;
  }>;
}

export interface BrowserSandboxHost extends SandboxHost {
  /** 普通用户，私有 /tmp、IPC 和 PID，dataDir 仅挂到 /home/browser，不挂项目、宿主套接字。 */
  openBrowser(spec: BrowserSite & { dataDir: string }): Promise<SandboxHandle>;
}

export interface BrowserSite {
  key: string;
  namespaceId: string;
  netns: string;
}

export function browserSite(profileId: string, namespaceId: string): BrowserSite {
  const key = createHash('sha256').update(profileId).digest('hex');
  return { key, namespaceId, netns: '/run/netns/browser-' + key };
}

export function blocked(): EngineFault {
  return fault('EGRESS_BLOCKED', '隔离浏览器出口未核验或已阻断', { retryable: true });
}

// 创建后仅有 lo。I 组将此 netns 的非持久 TUN 交给所属网关；不能在根网络里建网卡、路由。
const prepare = `
name=$(basename "$1")
if ! test -e "$1"; then
  ip netns add "$name"
fi
test "$(readlink /proc/self/ns/net)" != "$(nsenter --net="$1" readlink /proc/self/ns/net)"
nsenter --net="$1" sysctl -qw net.ipv6.conf.all.disable_ipv6=1 net.ipv6.conf.default.disable_ipv6=1
nsenter --net="$1" ip link set lo up
`;

const verify = `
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

export async function prepareNetwork(vm: VmHost, site: BrowserSite, signal?: AbortSignal): Promise<void> {
  const r = await vm.exec(['sh', '-eu', '-c', prepare, 'browser-net', site.netns],
    signal ? { timeoutMs: 10000, signal } : { timeoutMs: 10000 });
  if (r.code !== 0) throw blocked();
}

export async function verifyNetwork(vm: VmHost, site: BrowserSite, signal?: AbortSignal): Promise<string> {
  const r = await vm.exec(['nsenter', '--net=' + site.netns, 'sh', '-eu', '-c', verify],
    signal ? { timeoutMs: 5000, signal } : { timeoutMs: 5000 });
  if (r.code !== 0 || !/^net:\[\d+\]$/.test(r.stdout.trim())) throw blocked();
  return r.stdout.trim();
}

export async function removeNetwork(vm: VmHost, site: BrowserSite, signal?: AbortSignal): Promise<void> {
  const r = await vm.exec(['sh', '-eu', '-c', 'if test -e "$1"; then ip netns del "${1##*/}"; fi',
    'browser-net', site.netns], signal ? { timeoutMs: 5000, signal } : { timeoutMs: 5000 });
  if (r.code !== 0) throw new Error('回收浏览器网络失败');
}
