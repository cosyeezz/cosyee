#!/usr/bin/env python3
"""本机 tailscaled 的直连诊断。只用标准库，通过本机 tailscale CLI 获取诊断数据。

用法:
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" status [--probe]          每个节点走直连 / 对端中继 / DERP，以及对端候选；--probe 先对未直连的在线节点各 ping 一轮
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" diag <节点名|100.x>       单节点根因诊断：先 ping 触发打洞，再按候选给结论和处置
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" watch <节点名> [间隔秒]   持续采样，直连与中继切换时打时间戳，Ctrl-C 给汇总
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" exits [IP ...]            查看或覆盖登记的代理出口（存应用数据目录，「网络」页也读它）

已知代理出口登记在 network.json 的 proxyExits 里；节点候选出现这些 IP，就说明那台机器的 Tailscale UDP 被代理接走了。
"""
import datetime
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import time

CONFIG = os.environ.get("COSYEE_NET_CONFIG") or "{{NET_CONFIG}}"


def find_ts():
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


TS = find_ts()


def run(args, timeout=25):
    try:
        p = subprocess.run([TS] + args, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except FileNotFoundError:
        sys.exit("找不到 tailscale 命令行（本机没有系统级 Tailscale）")
    except subprocess.TimeoutExpired as e:
        return 124, (e.stdout or b"").decode() if isinstance(e.stdout, bytes) else (e.stdout or ""), "超时"


def load_json(args):
    code, out, _ = run(args)
    try:
        return json.loads(out) if code == 0 and out.strip() else {}
    except ValueError:
        return {}


# ───────── 地址分类 ─────────

def strip_port(a):
    a = a.strip()
    if a.startswith("["):
        return a[1:a.index("]")]
    return a.rsplit(":", 1)[0] if a.count(":") == 1 else a


def addr_class(a):
    a = (a or "").strip()
    if not a or a == "-":
        return "skip"
    if a.startswith("[") or a.count(":") > 1:
        ip = strip_port(a)
        return "v6-public" if re.match(r"^[23][0-9a-f]{0,3}:", ip, re.I) else "v6"
    try:
        o = [int(x) for x in strip_port(a).split(".")]
    except ValueError:
        return "skip"
    if len(o) != 4 or any(n < 0 or n > 255 for n in o):
        return "skip"
    x, y = o[0], o[1]
    if x in (10, 127) or (x == 169 and y == 254) or (x == 192 and y == 168) or (x == 172 and 16 <= y <= 31):
        return "private"
    if x == 100 and 64 <= y <= 127:
        return "cgnat"
    return "public"


def public_ips(eps):
    out = []
    for e in eps:
        if addr_class(e) == "public" and strip_port(e) not in out:
            out.append(strip_port(e))
    return out


def public_ip_ports(eps):
    """按公网 IP 保留去重后的候选端口。"""
    by_ip = {}
    for endpoint in eps:
        host, sep, port = endpoint.strip().rpartition(":")
        if not sep or not port.isascii() or not port.isdecimal():
            continue
        if ":" in host:
            if not (host.startswith("[") and host.endswith("]")):
                continue
            host = host[1:-1]
        try:
            ip = ipaddress.ip_address(host)
            port = int(port)
        except ValueError:
            continue
        if not ip.is_global or ip.is_multicast or not 0 < port <= 65535:
            continue
        by_ip.setdefault(str(ip), set()).add(port)
    return by_ip


def peer_symmetric_nat(eps):
    """同一公网 IP 出现 ≥2 个不同端口，返回 [(ip, [ports...]), ...]"""
    return [(ip, sorted(ports)) for ip, ports in public_ip_ports(eps).items() if len(ports) >= 2]


def parse_netcheck_json(text):
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    values = [data.get(k) for k in ("UPnP", "PMP", "PCP")]
    if any(value is True for value in values):
        return True
    if all(value is False for value in values):
        return False
    return None


def parse_netcheck_text(text):
    for line in text.splitlines():
        m = re.match(r"^\s*\*?\s*PortMapping:\s*(.*)$", line)
        if m:
            value = m.group(1).strip()
            if not value:
                return False
            if {"UPnP", "NAT-PMP", "PCP"}.intersection(part.strip() for part in value.split(",")):
                return True
            return None
    return None


def has_port_mapping():
    """探测本机自动端口映射协议的可用性，优先 JSON，失败回退文本。"""
    # netcheck 自行拨号，不能依赖 CLI 遵守代理变量。阻断态也会注入回环代理。
    if any(v for k, v in os.environ.items() if k.upper() in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY")):
        return None
    code, out, _ = run(["netcheck", "--format=json"], timeout=25)
    if code == 0 and out:
        pm = parse_netcheck_json(out)
        if pm is not None:
            return pm
    code, out, _ = run(["netcheck"], timeout=25)
    if code == 0 and out:
        return parse_netcheck_text(out)
    return None


def machine_lan(eps):
    # 以 .1 结尾的多是网桥 / 网关，各台机器都一样，不能用来认同一台机器
    return {strip_port(e) for e in eps if addr_class(e) == "private" and not strip_port(e).endswith(".1")}


def load_exits():
    try:
        with open(CONFIG, encoding="utf-8") as f:
            return set(json.load(f).get("proxyExits") or [])
    except (OSError, ValueError):
        return set()


def proxy_procs():
    names = ["mihomo", "verge-mihomo", "verge-mihomo-alpha", "clash", "clash-meta", "clash-verge", "clashx", "clashx pro",
             "clash for windows", "sing-box", "v2rayn", "v2ray", "xray", "surge", "shadowrocket", "nekoray", "hiddify",
             "flclash", "stash", "quantumult x"]
    try:
        if os.name == "nt":
            out = subprocess.run(["tasklist", "/fo", "csv", "/nh"], capture_output=True, text=True, timeout=5).stdout
            procs = [l.split('","')[0].strip('"') for l in out.splitlines()]
        else:
            out = subprocess.run(["ps", "-axo", "comm="], capture_output=True, text=True, timeout=5).stdout
            procs = out.splitlines()
    except Exception:
        return []
    found = set()
    for p in procs:
        base = re.split(r"[\\/]", p.strip())[-1]
        base = re.sub(r"\.exe$", "", base, flags=re.I).lower()
        if base in names:
            found.add(base)
    return sorted(found)


# ───────── 采集 ─────────

ZERO = "0001-01-01"


def collect():
    st = load_json(["status", "--json"])
    if not st:
        sys.exit("拿不到 tailscale 状态，确认 tailscaled 在运行")
    if st.get("BackendState") not in (None, "Running"):
        sys.exit("本机 Tailscale 状态为 %s（NeedsLogin 表示没有登录）" % st.get("BackendState"))
    nm = load_json(["debug", "netmap"])
    eps = {p.get("StableID"): p.get("Endpoints") or [] for p in nm.get("Peers") or []}
    s = st.get("Self") or {}
    me = {
        "name": (s.get("DNSName") or "").split(".")[0] or s.get("HostName", ""),
        "ip": (s.get("TailscaleIPs") or [""])[0],
        "addrs": (nm.get("SelfNode") or {}).get("Endpoints") or s.get("Addrs") or [],
        "derp": s.get("Relay") or "",
    }
    peers = []
    for p in (st.get("Peer") or {}).values():
        online = bool(p.get("Online"))
        if not online:
            path = "offline"
        elif p.get("CurAddr"):
            path = "direct"
        elif p.get("PeerRelay"):
            path = "peer-relay"
        elif p.get("Active"):
            path = "derp"
        else:
            path = "idle"
        exp = p.get("KeyExpiry") or ""
        peers.append({
            "id": p.get("ID"),
            "name": (p.get("DNSName") or "").split(".")[0] or p.get("HostName", ""),
            "dns": (p.get("DNSName") or "").rstrip("."),
            "ip": (p.get("TailscaleIPs") or [""])[0],
            "online": online,
            "path": path,
            "cur": p.get("CurAddr") or "",
            "relay": p.get("Relay") or "",
            "peer_relay": p.get("PeerRelay") or "",
            "expiry": "" if exp.startswith(ZERO) else exp,
            "expired": bool(p.get("Expired")),
            "last_seen": "" if (p.get("LastSeen") or ZERO).startswith(ZERO) else p.get("LastSeen"),
            "eps": eps.get(p.get("ID"), []),
        })
    peers.sort(key=lambda q: (not q["online"], q["name"]))
    return me, peers


PONG = re.compile(r"^pong from .* via (\S+) in ([\d.]+)(µs|us|ms|s)$")


def ping(ip, count=10):
    _, out, _ = run(["ping", "--c", str(count), "--timeout", "3s", ip], timeout=count * 4 + 10)
    lines = [l.strip() for l in out.strip().splitlines() if l.strip()]
    for l in reversed(lines):
        m = PONG.match(l)
        if not m:
            continue
        via = m.group(1)
        n = float(m.group(2))
        ms = n * 1000 if m.group(3) == "s" else n if m.group(3) == "ms" else n / 1000
        if via.startswith("peer-relay("):
            return "peer-relay", via[11:-1], ms, lines
        if via.startswith("DERP("):
            return "derp", via[5:-1], ms, lines
        return "direct", via, ms, lines
    return "timeout", "", None, lines


def apply_probe(p, kind, via):
    if kind == "direct":
        p["path"], p["cur"] = "direct", via
    elif kind == "peer-relay":
        p["path"], p["peer_relay"] = "peer-relay", via
    elif kind == "derp":
        p["path"] = "derp"


# ───────── 判定顺序 ─────────
# 1.离线 2.key过期 3.已直连/对端中继/闲置 4.与本机重复 5.对端无公网候选
# 6.对端命中代理出口 7.同公网IP另一节点直连 8.同机另一节点异出口直连
# 9.对端对称NAT（同一公网IP≥2端口，结合本机netcheck PortMapping）
# 10.本机命中代理出口 或 (本机跑代理且无其他节点公网直连反证)
# 11.本机已有其他节点公网直连（反证本机侧正常） 12.兜底

def expired(p):
    if p["expired"]:
        return True
    if not p["expiry"]:
        return False
    try:
        t = datetime.datetime.fromisoformat(p["expiry"].replace("Z", "+00:00"))
        return t < datetime.datetime.now(datetime.timezone.utc)
    except ValueError:
        return False


def diagnose(p, me, peers, exits, procs, port_mapping=None):
    """返回 (结论, 依据, 建议列表, 问题在哪台：local / peer / none)"""
    if not p["online"]:
        return "节点离线", "最后在线 %s" % (p["last_seen"] or "未知"), ["确认那台机器开机且 tailscaled 在运行"], "peer"
    if expired(p):
        return "node key 已过期", "过期时间 %s" % p["expiry"], ["在那台机器上重新认证：tailscale up", "认证后在后台关闭它的 key 过期"], "peer"
    if p["path"] == "direct":
        lan = addr_class(p["cur"]) == "private"
        return ("已直连（局域网）" if lan else "已直连（公网）"), p["cur"], [], "none"
    if p["path"] == "peer-relay":
        return "经对端中继", p["peer_relay"], [], "none"
    if p["path"] == "idle":
        return "闲置未测", "最近没有流量", ["加 --probe 或用 diag 主动探测"], "none"

    mine = machine_lan(p["eps"])
    if mine & machine_lan(me["addrs"]):
        return "与本机是同一台机器的重复节点", "内网候选和本机相同", ["一台机器只保留一个节点，删掉这个"], "none"
    twin = next((q for q in peers if q["id"] != p["id"] and q["online"] and mine & machine_lan(q["eps"])), None)
    twin_adv = ["它和 %s 是同一台物理机上的两个实例，最省事的做法是删掉重复节点" % twin["name"]] if twin else []

    pubs = public_ips(p["eps"])
    v6 = any(addr_class(e) == "v6-public" for e in p["eps"])
    if not pubs and not v6:
        return "对端没有公网候选", "对端的 STUN 探测全部失败，UDP 出站被阻断", [
            "在对端执行 tailscale netcheck，看是否 UDP: false",
            "放开对端的 UDP 出站，至少放开 tailscaled 的端口",
        ] + twin_adv, "peer"
    hits = [ip for ip in pubs if ip in exits]
    if hits:
        return "对端候选里有代理出口", "%s 是登记的代理出口，对端把 Tailscale 的 UDP 交给了代理" % "、".join(hits), [
            "在对端的代理软件里让 tailscaled 直连（规则写法见 SKILL.md「代理软件」一节）",
            "把 *.tailscale.com 和 UDP 3478 也加进直连",
        ] + twin_adv, "peer"
    same = next((q for q in peers if q["id"] != p["id"] and q["path"] == "direct"
                 and addr_class(q["cur"]) == "public" and strip_port(q["cur"]) in pubs), None)
    if same:
        return "同一公网出口的另一节点能直连，问题在对端这个实例", "%s 从同一出口 %s 直连成功" % (same["name"], same["cur"]), [
            "查对端防火墙入站：Windows 上每个 tailscaled 程序或端口要各自放行"
            "（netsh advfirewall firewall show rule name=all | findstr /i tailscale）",
            "确认它没有跑在 userspace-networking 模式",
            "确认两个实例没有共用 state 目录或 socket",
        ] + twin_adv, "peer"
    if twin and twin["path"] == "direct" and addr_class(twin["cur"]) == "public" and pubs and strip_port(twin["cur"]) not in pubs:
        return "同机另一节点能直连，这个实例走了别的出口", "%s 在同一台机器上从 %s 直连成功，这个实例的公网候选却是 %s" % (
            twin["name"], strip_port(twin["cur"]), "、".join(pubs)), [
            "如果 %s 是代理节点的出口，用 exits 登记" % "、".join(pubs),
            "在那台机器的代理软件里让这个实例的 tailscaled 直连（见 SKILL.md「代理软件」一节）",
        ] + twin_adv, "peer"
    sym = peer_symmetric_nat(p["eps"])
    if sym:
        sym_desc = "；".join("%s 出现 %d 个端口（%s）" % (ip, len(ports), "、".join(map(str, ports[:5]))) for ip, ports in sym)
        sym_adv = [
            "本机路由器开 UPnP，或手动转发 UDP 41641 到本机",
            "本机若开代理 TUN，升级 Cosyee 的 Tailscale 组件（新版会自动让打洞流量绕开 TUN）",
            "或在 tailnet 内选一台公网可直连的节点开对端中继（tailscale set --relay-server-port=41642，放行 UDP 41642，访问策略加 grant tailscale.com/cap/relay）",
        ] + twin_adv
        if port_mapping is False:
            return (
                "对端对称 NAT，本机无端口映射（UPnP/NAT-PMP/PCP 均未生效），打洞基本必败",
                "对端候选 %s（端点相关映射）。本机 netcheck 未探测到自动端口映射协议，手动转发需另行核对。" % sym_desc,
                sym_adv,
                "local",
            )
        if port_mapping is True:
            return (
                "对端对称 NAT，本机检测到端口映射协议但仍未打通",
                "对端候选 %s（端点相关映射）。本机 netcheck 检测到自动端口映射协议，可检查 UDP 41641 的实际映射。" % sym_desc,
                sym_adv,
                "local",
            )
        return (
            "对端对称 NAT（本机端口映射状态未知）",
            "对端候选 %s（端点相关映射）；未能获取本机 netcheck 的 PortMapping 状态" % sym_desc,
            ["请在本机路由器核对端口映射，代理环境下不执行 netcheck"] + sym_adv,
            "local",
        )
    wan_ok = next((q for q in peers if q["id"] != p["id"] and q["online"] and q["path"] == "direct"
                   and addr_class(q["cur"]) in ("public", "v6-public")), None)
    self_hits = [ip for ip in public_ips(me["addrs"]) if ip in exits]
    if self_hits or (procs and not wan_ok):
        why = ("本机候选里有代理出口 %s" % "、".join(self_hits)) if self_hits else \
            ("本机正在运行代理软件（%s），且没有其他节点公网直连作反证，TUN 模式或 UDP 规则可能接走了 tailscaled 的流量" % "、".join(procs))
        return "本机 UDP 可能被代理接管", why, ["按 SKILL.md「代理软件」一节改本机代理配置"] + twin_adv, "local"
    if wan_ok:
        return "对端有公网候选但没打通", "对端候选 %s。本机已和 %s（%s）公网直连，本机侧能打洞，问题多半在对端" % (
            "、".join(pubs) or "IPv6", wan_ok["name"], wan_ok["cur"]), [
            "对端是云主机：安全组加入站规则 UDP 41641，来源 0.0.0.0/0",
            "对端主机防火墙放行 tailscaled 的 UDP 入站；对端 tailscaled 最好固定端口 41641",
            "在对端跑 tailscale ping --c 10 <本机名>，从对端反向打洞",
        ] + twin_adv, "peer"
    return "对端有公网候选但没打通", "对端候选 %s，本机侧没发现代理接管，也没有别的节点公网直连作对照" % ("、".join(pubs) or "IPv6"), [
        "刚换过网络或重启过代理时候选可能是旧的，等 30 秒再 diag",
        "跑 stun_split.py 区分真对称 NAT 和多出口假象；本机正常就去查对端安全组和防火墙的 UDP 41641 入站",
        "路由器开 UPnP，或给 UDP 41641 做静态端口映射",
    ] + twin_adv, "local"


PATH_LABEL = {"direct": "直连", "peer-relay": "对端中继", "derp": "DERP", "idle": "闲置", "offline": "离线"}


def find_peer(peers, key):
    k = key.lower()
    for p in peers:
        if k in (p["ip"], p["name"].lower(), p["dns"].lower()):
            return p
    return next((p for p in peers if k in p["name"].lower()), None)


def cmd_status(args):
    me, peers = collect()
    if "--probe" in args:
        for p in peers:
            if p["online"] and p["path"] != "direct" and not expired(p):
                kind, via, _, _ = ping(p["ip"])
                apply_probe(p, kind, via)
    exits, procs = load_exits(), proxy_procs()
    need_pm = any(p["online"] and p["path"] == "derp" and not expired(p) and peer_symmetric_nat(p["eps"]) for p in peers)
    pm = has_port_mapping() if need_pm else None
    print("本机 %s %s  DERP %s" % (me["name"], me["ip"], me["derp"] or "-"))
    print("本机候选：%s" % (", ".join(me["addrs"]) or "无"))
    if procs:
        print("本机代理软件：%s" % "、".join(procs))
    print()
    print("%-24s %-10s %-28s %s" % ("节点", "路径", "地址", "结论"))
    print("-" * 90)
    for p in peers:
        where = p["cur"] or p["peer_relay"] or (p["relay"] if p["path"] == "derp" else "")
        title, _, _, scope = diagnose(p, me, peers, exits, procs, port_mapping=pm)
        print("%-24s %-10s %-28s %s%s" % (p["name"], PATH_LABEL[p["path"]], where, title, "  ← 本机" if scope == "local" else ""))
    if "--probe" not in args and any(p["path"] == "idle" for p in peers):
        print("\n闲置节点的路径要主动探测才准：加 --probe")


def cmd_diag(args):
    if not args:
        sys.exit("用法: tsnet.py diag <节点名|100.x>")
    me, peers = collect()
    p = find_peer(peers, args[0])
    if not p:
        sys.exit("找不到节点：%s" % args[0])
    print("=== %s (%s) ===" % (p["name"], p["ip"]))
    if p["online"] and not expired(p) and p["path"] != "direct":
        print("-- tailscale ping（最多 10 轮，直连成立就停）--")
        kind, via, ms, lines = ping(p["ip"])
        print("\n".join(lines[-3:]) or "（无输出）")
        apply_probe(p, kind, via)
        print()
    pm = has_port_mapping() if (p["online"] and p["path"] == "derp" and not expired(p) and peer_symmetric_nat(p["eps"])) else None
    title, detail, advice, scope = diagnose(p, me, peers, load_exits(), proxy_procs(), port_mapping=pm)
    print("结论：%s" % title)
    print("依据：%s" % detail)
    print("对端候选：%s" % (", ".join(p["eps"]) or "无"))
    print("本机候选：%s" % (", ".join(me["addrs"]) or "无"))
    if advice:
        print("处置%s：" % ("（在本机）" if scope == "local" else "（在对端）" if scope == "peer" else ""))
        for i, a in enumerate(advice, 1):
            print("  %d. %s" % (i, a))


def cmd_watch(args):
    if not args:
        sys.exit("用法: tsnet.py watch <节点名> [间隔秒]")
    interval = int(args[1]) if len(args) > 1 else 20
    _, peers = collect()
    p = find_peer(peers, args[0])
    if not p:
        sys.exit("找不到节点：%s" % args[0])
    print("监控 %s (%s)，每 %ds 一次，Ctrl-C 结束" % (p["name"], p["ip"], interval))
    counts = {"direct": 0, "relay": 0}
    flips, prev, start = 0, None, time.strftime("%F %T")
    try:
        while True:
            st = load_json(["status", "--json"])
            cur = next((q for q in (st.get("Peer") or {}).values() if q.get("ID") == p["id"]), {})
            state = "direct" if cur.get("CurAddr") else "relay"
            counts[state] += 1
            if state != prev:
                if prev:
                    flips += 1
                print("%s  -> %-6s %s" % (time.strftime("%F %T"), state, cur.get("CurAddr") or "DERP " + (cur.get("Relay") or "?")))
                prev = state
            time.sleep(interval)
    except KeyboardInterrupt:
        total = counts["direct"] + counts["relay"]
        print("\n=== 汇总（%s 起）===" % start)
        print("采样 直连 %d 次 / 中继 %d 次 / 切换 %d 次%s" % (
            counts["direct"], counts["relay"], flips, "，直连占比 %d%%" % (counts["direct"] * 100 // total) if total else ""))
        if flips > 2:
            print("切换频繁：查本机是否在多条默认路由之间漂移（Wi-Fi 和有线同时在线），以及代理软件重启 / 切节点的时间点")


def cmd_exits(args):
    if not args:
        print("\n".join(sorted(load_exits())) or "（没有登记）")
        return
    ips = sorted(set(a.strip() for a in args if a.strip()))
    for ip in ips:
        if addr_class(ip) not in ("public", "private", "cgnat"):
            sys.exit("不是 IPv4 地址：%s" % ip)
    os.makedirs(os.path.dirname(CONFIG), exist_ok=True)
    try:
        with open(CONFIG, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        data = {}
    data["proxyExits"] = ips
    with open(CONFIG, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("已登记：%s" % ", ".join(ips))


def main():
    if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help"):
        print(__doc__)
        return
    cmd, rest = sys.argv[1], sys.argv[2:]
    fn = {"status": cmd_status, "diag": cmd_diag, "watch": cmd_watch, "exits": cmd_exits}.get(cmd)
    if not fn:
        sys.exit("未知子命令：%s（status / diag / watch / exits）" % cmd)
    fn(rest)


if __name__ == "__main__":
    main()
