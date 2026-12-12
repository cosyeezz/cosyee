#!/usr/bin/env python3
"""用同一个本地 UDP 端口对多个 STUN 服务器做 binding request，
对照各目标看到的 UDP 公网映射。同一 IP:端口表示端点无关映射（锥形 NAT），
映射端口随目标变化提示对称 NAT。国内外出口不同时单独报告分流，
区分各组端口稳定的多出口与映射端口随目标变化的情况。

必须复用同一个本地端口，否则看不出映射是否随目标变化，所以请求是批量发出、
统一按 transaction id 收回的，不能用多线程各开 socket。

用法:
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/stun_split.py"                  内置国内/海外 STUN 列表
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/stun_split.py" --derp           改为探测 DERP map 里的全部节点（含官方，较慢）
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/stun_split.py" --port 41641     指定本地源端口
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/stun_split.py" --one host:port  只打印一个映射的 IP（脚本内部用）
"""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import time

MAGIC = 0x2112A442
CONFIG = os.environ.get("COSYEE_NET_CONFIG") or "{{NET_CONFIG}}"


def load_exits():
    try:
        with open(CONFIG, encoding="utf-8") as f:
            return set(json.load(f).get("proxyExits") or [])
    except (OSError, ValueError):
        return set()


def _find_ts():
    # 与服务端 tailnet/cli.ts 的查找顺序一致：Cosyee 内置 → 官方客户端 → homebrew → PATH
    if os.name == "nt":
        pf = os.environ.get("ProgramFiles", r"C:\Program Files")
        cands = [os.path.join(pf, "Cosyee", "tailscale", "tailscale.exe"), os.path.join(pf, "Tailscale", "tailscale.exe")]
    else:
        cands = ["/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
                 "/opt/homebrew/bin/tailscale", "/usr/bin/tailscale"]
    for c in cands:
        if os.path.exists(c):
            return c
    return shutil.which("tailscale") or "tailscale"


TS = _find_ts()

# 每组有多个公共 STUN 服务器，单个无响应时仍可用其余响应作对照。
DEFAULT_TARGETS = [
    ("stun.chat.bilibili.com", 3478, "CN"),
    ("stun.hitv.com", 3478, "CN"),
    ("stun.miwifi.com", 3478, "CN"),
    ("stun.qq.com", 3478, "CN"),
    ("stun.l.google.com", 19302, "海外"),
    ("stun.cloudflare.com", 3478, "海外"),
    ("stun.linphone.org", 3478, "海外"),
]


def parse_mapped(data):
    i = 20
    while i + 4 <= len(data):
        at, al = struct.unpack(">HH", data[i:i + 4])
        v = data[i + 4:i + 4 + al]
        if at == 0x0020 and len(v) >= 8:  # XOR-MAPPED-ADDRESS
            p = struct.unpack(">H", v[2:4])[0] ^ (MAGIC >> 16)
            ip = bytes(b ^ c for b, c in zip(v[4:8], struct.pack(">I", MAGIC)))
            return (socket.inet_ntoa(ip), p)
        if at == 0x0001 and len(v) >= 8:  # MAPPED-ADDRESS
            return (socket.inet_ntoa(v[4:8]), struct.unpack(">H", v[2:4])[0])
        i += 4 + al + ((4 - al % 4) % 4)
    return None


def resolve(targets):
    out = []
    for host, port, tag in targets:
        try:
            addr = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_DGRAM)[0][4]
            out.append((host, port, tag, addr))
        except Exception:
            out.append((host, port, tag, None))
    return out


def probe(sock, resolved, rounds=2, wait=2.5):
    """批量发 + 统一收，返回 {(host,port): (ip,port) 或 None}"""
    result = {k[:2]: None for k in resolved}
    pending = {}
    for host, port, _tag, addr in resolved:
        if addr is None:
            continue
        pending[(host, port)] = addr

    for _ in range(rounds):
        if not pending:
            break
        tids = {}
        for key, addr in pending.items():
            tid = os.urandom(12)
            tids[tid] = key
            try:
                sock.sendto(struct.pack(">HHI", 0x0001, 0, MAGIC) + tid, addr)
            except Exception:
                pass
        deadline = time.time() + wait
        while time.time() < deadline and tids:
            sock.settimeout(max(0.05, deadline - time.time()))
            try:
                data, _src = sock.recvfrom(2048)
            except socket.timeout:
                break
            except Exception:
                break
            if len(data) < 20:
                continue
            key = tids.pop(data[8:20], None)
            if key is None:
                continue
            m = parse_mapped(data)
            if m:
                result[key] = m
                pending.pop(key, None)
    return result


def derp_targets(only_custom=True):
    """从 DERPMap 取各节点的 STUN 地址。only_custom 时只保留自建节点。

    只在 --derp 下用。derper 不响应本脚本构造的 binding request（带不带
    FINGERPRINT 都一样），所以结果一律是「无响应」，不能当判据。
    """
    out = []
    try:
        p = subprocess.run([TS, "debug", "derp-map"], capture_output=True, text=True, timeout=20)
        dm = json.loads(p.stdout)
    except Exception:
        return out
    for rid, reg in sorted((dm.get("Regions") or {}).items(), key=lambda kv: int(kv[0])):
        code = reg.get("RegionCode") or rid
        for n in reg.get("Nodes") or []:
            host = n.get("HostName") or n.get("IPv4")
            if not host:
                continue
            if only_custom and "tailscale.com" in host:
                continue
            out.append((host, n.get("STUNPort") or 3478, "DERP:%s" % code))
    return out


def analyze(entries, local_port, exits=None):
    """纯函数判定：entries 为 [(tag, ip, mapped_port), ...]，返回结构化判定 dict。"""
    exits = set(exits or ())
    if not entries:
        return {
            "nat": "none",
            "nat_text": "所有 STUN 都无响应，UDP 可能被完全阻断。先跑 tailscale netcheck 看 UDP 那一行。",
            "ips": [],
            "ports": [],
            "split": "none",
            "split_lines": [],
        }

    ips = sorted({ip for _, ip, _ in entries})
    ports = sorted({p for _, _, p in entries})
    cn = {ip for tag, ip, _ in entries if tag == "CN"}
    ov = {ip for tag, ip, _ in entries if tag == "海外"}
    cn_ports = {p for tag, _, p in entries if tag == "CN"}
    ov_ports = {p for tag, _, p in entries if tag == "海外"}

    if len(entries) == 1:
        nat = "unknown"
        nat_text = "只有一个 STUN 目标响应，无法判断映射是否随目标变化。"
    elif len(ips) == len(ports) == 1:
        if ports[0] == local_port:
            nat = "eim_preserved"
            nat_text = "端点无关映射（端口保留）：各响应目标看到同一 IP:端口，映射端口等于本地端口。"
        else:
            nat = "eim_rewritten"
            nat_text = (
                "端点无关映射（端口被改写）：各响应目标看到同一 IP:端口。"
                "本地端口 %d 映射为 %d，可能由本机 TUN/代理或路由器 PAT 改写。"
            ) % (local_port, ports[0])
    elif len(ports) == 1:
        nat = "unknown"
        nat_text = "映射 IP 有变化，各响应目标看到的端口相同。当前结果不足以判定 NAT 类型。"
    elif cn and ov and cn.isdisjoint(ov) and len(cn_ports) == len(ov_ports) == 1 and set(ports) == cn_ports | ov_ports:
        nat = "unknown"
        nat_text = "国内外出口不同，各组映射端口稳定。端口差异可由分流解释，当前结果不足以判定对称 NAT。"
    else:
        nat = "symmetric"
        nat_text = "不同目标映射到不同端口（%s）-> 真对称 NAT（端点相关映射），打洞成功率低，需要端口映射或 UPnP 兜底。" % (
            ", ".join(str(p) for p in ports)
        )

    split_lines = []
    if not cn:
        split = "no_cn"
        split_lines.append("国内 STUN 全部无响应，这次测不出国内出口。换个时间重跑再信结论。")
    elif not ov:
        split = "no_ov"
        split_lines.append("海外 STUN 全部无响应，无法对照，只能确认国内出口是 %s。" % ", ".join(sorted(cn)))
    elif cn == ov:
        split = "same_exit_proxy" if cn & exits else "same_exit"
        split_lines.append("国内外 STUN 出口相同（%s），未观察到按国内外目标分流。" % ", ".join(sorted(cn)))
    else:
        split = "split"
        split_lines.append("国内外 STUN 出口不同，提示 UDP 按目标分流。")
        split_lines.append("  国内目标的出口: %s" % ", ".join(sorted(cn)))
        split_lines.append("  海外目标的出口: %s" % ", ".join(sorted(ov)))

    proxy_hits = sorted(set(ips) & exits)
    if proxy_hits:
        split_lines.append("出口 %s 命中登记的代理出口，表示代理接管了这些 STUN 流量。" % ", ".join(proxy_hits))

    return {
        "nat": nat,
        "nat_text": nat_text,
        "ips": ips,
        "ports": ports,
        "split": split,
        "split_lines": split_lines,
    }


def main():
    args = sys.argv[1:]
    bind_port = int(args[args.index("--port") + 1]) if "--port" in args else 0

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.bind(("0.0.0.0", bind_port))
    except OSError:
        sock.bind(("0.0.0.0", 0))
    local_port = sock.getsockname()[1]

    if "--one" in args:
        spec = args[args.index("--one") + 1]
        host, _, port = spec.rpartition(":")
        r = probe(sock, resolve([(host, int(port), "-")]), rounds=1)
        m = r.get((host, int(port)))
        if m:
            print(m[0])
            return 0
        return 1

    targets = list(DEFAULT_TARGETS)
    if "--derp" in args:
        targets += derp_targets(only_custom=False)
        print("注意：derper 不响应外部构造的 binding request，官方和自建节点都会显示「无响应」，")
        print("      这不代表 DERP 故障。DERP 是否正常看 tailscale netcheck 的延迟表。\n")
    resolved = resolve(targets)
    res = probe(sock, resolved)

    print("本地源端口 %d，同一端口对 %d 个目标探测\n" % (local_port, len(targets)))
    print("%-34s %-11s %s" % ("STUN 目标", "区域", "本机被看到的地址"))
    print("-" * 74)

    entries = []
    for host, port, tag, addr in resolved:
        label = "%s:%d" % (host, port)
        if addr is None:
            print("%-34s %-11s × DNS 解析失败" % (label, tag))
            continue
        m = res.get((host, port))
        if not m:
            print("%-34s %-11s × 无响应" % (label, tag))
            continue
        ip, p = m
        print("%-34s %-11s %s:%d%s" % (
            label, tag, ip, p, "" if p == local_port else "   (端口相对本地端口被改写)"))
        entries.append((tag, ip, p))

    print()
    verdict = analyze(entries, local_port, exits=load_exits())
    if verdict["nat"] == "none":
        print("判定: %s" % verdict["nat_text"])
        return 1

    print("=== 判定 ===")
    print("映射 IP 共 %d 个: %s" % (len(verdict["ips"]), ", ".join(verdict["ips"])))
    print(verdict["nat_text"])
    if verdict["split_lines"]:
        print()
        for line in verdict["split_lines"]:
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
