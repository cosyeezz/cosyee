#!/usr/bin/env python3
"""用同一个本地 UDP 端口对多个 STUN 服务器做 binding request，
看本机的 UDP 公网映射是否随目标变化，从而区分三种情况:

  1. 映射 IP/端口恒定            -> 端口保留锥形 NAT，打洞友好
  2. 映射 IP 分成国内/海外两组   -> 代理层按目标分流（不是对称 NAT）
  3. 映射端口随目标变化          -> 真对称 NAT，打洞困难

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

# 公共 STUN 服务器经常单个失联，所以每组都放了几个冗余，只要每组各有一个
# 响应就能下判定。单个「无响应」是那台服务器的问题，不是本机网络的问题。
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

    seen = {}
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
            label, tag, ip, p, "" if p == local_port else "   <- 端口被改写"))
        seen.setdefault((ip, p == local_port), []).append(tag)

    print()
    if not seen:
        print("判定: 所有 STUN 都无响应，UDP 可能被完全阻断。先跑 tailscale netcheck 看 UDP 那一行。")
        return 1

    ips = sorted({ip for ip, _ in seen})
    preserved = all(ok for _, ok in seen)
    print("=== 判定 ===")
    print("映射 IP 共 %d 个: %s" % (len(ips), ", ".join(ips)))
    if preserved:
        print("映射端口始终等于本地端口 -> 端口保留锥形 NAT，对打洞友好。")
    else:
        print("映射端口被改写 -> 真对称 NAT，打洞成功率低，需要端口映射或 UPnP 兜底。")

    # 按「国内组 / 海外组」分，而不是按 IP 个数。同一组里出现多个 IP 很正常
    # （出口 IP 本身随目标变化），只要两组不重叠，分流前提就成立。
    cn = {ip for (ip, _), tags in seen.items() if "CN" in tags}
    ov = {ip for (ip, _), tags in seen.items() if "海外" in tags}
    print()
    if not cn:
        print("国内 STUN 全部无响应，这次测不出国内出口。换个时间重跑再信结论。")
    elif not ov:
        print("海外 STUN 全部无响应，无法对照，只能确认国内出口是 %s。" % ", ".join(sorted(cn)))
    elif cn & ov:
        print("国内和海外目标映射到同一个出口: %s" % ", ".join(sorted(cn & ov)))
        print("代理层在全量劫持 UDP，「对端在国内就能直连」这个前提不成立，")
        print("所有 peer 都只能走 DERP。要恢复打洞，得在代理上给 tailscaled 的 UDP 端口放直连。")
    else:
        print("UDP 按目标分流，两组出口不重叠:")
        print("  国内直连出口: %s" % ", ".join(sorted(cn)))
        print("  海外代理出口: %s" % ", ".join(sorted(ov)))
        if preserved:
            print("netcheck 的 MappingVariesByDestIP=true 是这两组并存造成的假象，不是对称 NAT。")
        print()
        print("结论: 对端公网出口落在「国内直连」那一组时可以打洞；")
        print("      出口被代理接管的 peer 永远只能走 DERP。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
