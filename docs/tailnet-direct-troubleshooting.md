# Tailscale 本机与远端打不通：按 UDP 出口与 NAT 网关排查

本文按工具包 tailnet 子技能（`server/src/toolkit/assets/tailnet/SKILL.md`）的判定思路整理排查方法。每一步附上 2026-12-02 至 12-03 实际遇到的情况，作为参考例子。脚本都在 `~/.cosyee/claude-plugin/skills/toolkit/scripts/tailnet/`，用 `python3 -I` 运行。

产品方案（待实现）：[一键优化直连：程序优先，AI 兜底，经验归用户](tailnet-direct-optimization.md)。

## 一、打通要满足什么

打洞走的是 tailscaled 自己的 UDP（内置版固定 41641）。一个包从本机到对端要经过四段：

```
本机 tailscaled ──① 本机 UDP 出口──② 本机 NAT 网关──── 公网 ────③ 对端 NAT 网关 / 防火墙──④ 对端 tailscaled
```

| 段 | 要求 | 不满足时的表现 |
|---|---|---|
| ① 本机 UDP 出口 | UDP 能通过公网出口打洞 | 候选命中已登记的代理出口。国内外 STUN 出口有差异时另查分流 |
| ② 本机 NAT 网关 | 映射端口稳定（锥形 NAT，最好端口保留） | `stun_split.py` 显示映射端口随目标变化（真对称 NAT） |
| ③ 对端 NAT 网关 / 防火墙 | 对端映射稳定，入站 UDP 不被安全组或主机防火墙丢弃 | 对端有公网候选，但 ping 一直 `via DERP` |
| ④ 对端 UDP 出口 | 对端的 UDP 同样不被它自己的代理接走 | 对端候选里只有代理出口 IP |

tailscaled 的 UDP 不读 `HTTPS_PROXY` / `ALL_PROXY`。给它套代理只影响控制面和 DERP 的 TCP 回落，不能改变 UDP 走哪个出口。所以修法都是「让 UDP 直连」或「让 NAT 网关放行」，不是「再套一层代理」。

## 二、排查顺序

### 第 0 步：节点本身可用

```bash
python3 -I tsnet.py status --probe
```

离线或 key 过期先处理，后面的步骤都没意义。

> 参考：hs-hn 的 node key 在 2026-11-24 过期，ping 返回 `peer's node key has expired`。重新 `tailscale up` 认证后，在后台关掉 key 过期。

### 第 1 步：本机 UDP 出口

```bash
python3 -I stun_split.py
```

用同一个本地端口向国内、海外 STUN 服务器各发一轮，看本机被看到的地址：

- 国内外 STUN 看到同一个出口，表示本次未观察到国内外分流。只有出口命中 `network.json` 中登记的 `proxyExits`，才判定相应 STUN 流量被代理接管。
- 国内外出口 IP 集合不同，即使只有部分不同，也提示按目标分流。是否走代理要核对出口，能否直连要看对端实际路径。
- 本机已有其他节点公网直连时，单凭代理进程只能作为线索。若本机候选命中登记的代理出口，仍可判定代理接管了该路径。

> 参考：本机的公司代理按目标分流 UDP。去国内直连，出口 `14.155.235.142`（偶尔 `14.155.183.233`，都是 CHINANET-GD）；去海外走新加坡 `203.117.118.133`。TCP 不论目标都去新加坡。本机没有运行代理软件，系统代理三项都关，代理在公司网关上，本机改不了。这种情况下国内对端可以打洞，本机这一段不用动。

### 第 2 步：本机 NAT 网关

还是看 `stun_split.py` 的输出：

- 至少两个响应目标都看到同一 IP:端口，表示端点无关映射（锥形 NAT）。映射端口等于本地端口时称为端口保留，端口改写可能由本机 TUN／代理或路由器 PAT 造成。
- 不同目标看到不同映射端口，提示对称 NAT（端点相关映射）。若国内外两组出口互不重叠且各组映射端口稳定，分流即可解释端口差异。确认对称 NAT 时，可在路由器开 UPnP 或静态转发 UDP 41641。

`tailscale netcheck` 的 `MappingVariesByDestIP: true` 也会出现在多出口环境里，结合 `stun_split.py` 的出口和端口对照判断。只有一个 STUN 响应，或映射 IP 有变化但端口相同，均不足以判定 NAT 类型。

> 参考：本机 7 个 STUN 目标看到国内、新加坡两个出口，映射端口都等于本地端口。两个出口并存会触发 `MappingVariesByDestIP: true`。当时 `PortMapping` 为空，已有可直连路径，开 UPnP 可以多一条退路。

第 1、2 步都通过，说明本机侧没问题，接下来查对端。

### 第 3 步：对端 UDP 出口

```bash
python3 -I tsnet.py diag <节点名>
```

看「对端候选」里的公网地址：

- 同一公网 IP 出现至少两个不同端口，按**对端对称 NAT**（端点相关映射）诊断。本机 `tailscale netcheck` 的 `PortMapping` 为空时，表示未探测到 UPnP、NAT-PMP 或 PCP。如也没有手动转发，打洞基本必败。可在本机路由器开 UPnP 或静态转发 UDP 41641。本机有代理 TUN 时，可升级 Cosyee 的 Tailscale 组件启用绕行。也可选一台公网可直连节点，用 `tailscale set --relay-server-port=41642` 开对端中继、放行 UDP 41642，并在访问策略添加 `tailscale.com/cap/relay` grant。[Tailscale 对端中继文档](https://tailscale.com/docs/features/peer-relay)
- 没有公网候选：对端 UDP 出站被阻断，在对端跑 `tailscale netcheck` 看是否 `UDP: false`。
- 候选是代理出口（已用 `tsnet.py exits` 登记的 IP 会直接识别）：对端把 tailscaled 的 UDP 交给了代理，在对端的代理软件里改成直连。
- 候选是海外 IP 时，结合第 1 步核对本机到该目标的出口，再用对端实际路径验证。

Windows 上，新版 Cosyee Tailscale 组件默认让打洞 UDP 和 UPnP 绕开第三方代理 TUN。`%ProgramData%\Cosyee\tailscale\bypass-tun` 内容为 `0` 时关闭绕行。只加 `PROCESS-NAME DIRECT` 规则无法保住源端口 41641，例如 sing-box 的 `direct` 出站会用新 socket 重发 UDP。

> 参考：`cosyee-desktop-3q5541l`（DESKTOP-3Q5541L 上的内置 tsnet 实例）起初唯一的公网候选是 `192.255.136.61`，这是用户自己代理链的 US 出口。那台 Windows 的代理把这个实例的 UDP 端口分流到了美国，同机的 home-server 用 41641 落进了国内直连规则，所以一个通一个不通。`192.255.136.61` 已登记在 `~/.cosyee/tailnet/network.json` 的 `proxyExits`。

### 第 4 步：对端 NAT 网关与防火墙

对端有国内公网候选、本机第 1、2 步也通过，但 ping 仍然 `via DERP`，问题就在对端的 NAT 网关或防火墙。先做对照：

- 有没有另一个节点从同一个公网出口直连成功？有的话对端 NAT 网关也排除了，问题在这个实例自己：主机防火墙入站规则、是否 userspace-networking、是否和另一实例共用 state 目录。
- 对端是云主机时，NAT 网关是云厂商的弹性公网 IP，入站由安全组控制。安全组没放行 UDP 41641，打洞会失败，或者只在本机先发包的短时间内成立、映射超时后又断。

在对端执行：

```bash
tailscale netcheck              # UDP 是否 true，IPv4 映射端口是否等于 41641
tailscale ping --c 10 <本机名>   # 从对端反向打洞
```

Linux 对端再看 `ss -ulpn | grep 41641`，Windows 对端看防火墙里有没有放行 tailscaled 的 UDP 入站规则。

> 参考：`cosyee-desktop-3q5541l` 后来候选变成 `183.15.4.230`，和已直连的 home-server 是同一个公网 IP，却仍然走中继。本机能穿过同一个 NAT 直连 home-server，所以本机侧和对端 NAT 网关都排除了。当时怀疑是 Windows 防火墙：官方安装包会建入站放行规则，内置 tsnet 的 exe 没有，exe 文件名还带版本号。这一点没在机器上验证，后来改用系统级 tailscaled（固定 41641，安装时加防火墙规则「Cosyee Tailscale UDP 41641」）绕开了，重复节点已删除。

### 第 5 步：复测

```bash
tailscale ping --c 10 <对端 100.x>    # 最后一行是 via <ip:port>，不是 DERP(...)，才算直连
python3 -I tsnet.py watch <节点名> 5   # 时好时坏时用，看切换的时间点
```

## 三、当前状态（2026-12-03 14:28 实测）

| 节点 | 路径 | 卡在哪一步 |
|---|---|---|
| home-server | 直连 `183.15.12.58:49267`，4 ms | 已打通 |
| hs-hn | DERP volc-gz，9 ms | 第 4 步，未解决 |
| home-win、office-win、cosyee-android、oppo-find-x9-pro | 离线 | 上线后从第 0 步开始 |

**hs-hn 的情况**：

- 它是火山云 Linux 主机（`iv-yeg0ulx43kobzsyfp1vx`），公网 `118.145.116.112`，内网 `172.31.0.2`，和自建 DERP `volc-gz` 是同一台机器。
- 对端候选 `118.145.116.112:41641`，端口固定、出口在国内，第 3 步通过。
- 本机第 1、2 步通过：去国内的 UDP 直连，端口保留锥形 NAT。本机 `netcheck` 能收到 `118.145.116.112:3478` 的 STUN 回包，说明本机到这台机器的 UDP 是通的。
- 14:22 曾短暂直连 `118.145.116.112:41641`，14:25 起 20 次 ping 都 `via DERP(volc-gz)`，60 秒 watch 全程中继，`LastHandshake` 为空。
- 时通时断、本机到它的 3478 通，最可能是火山云安全组没有放行 UDP 41641 入站。需要在火山云控制台给这台机器的安全组加入站规则 UDP 41641、来源 `0.0.0.0/0`，再在 hs-hn 上跑 `tailscale ping --c 10 dane-mac` 复测。

「自我优化 → 网络」页对 hs-hn 给的结论是「问题在本机配置」，`tsnet.py diag` 的处置也写着「在本机」。按上面第 1、2 步的实测，本机侧已经排除，这个结论不对，应该去查对端。

## 四、容易误判的地方

| 误判 | 实际 |
|---|---|
| 看到 `MappingVariesByDestIP: true` 就认定对称 NAT，去网关加 UDP 白名单 | 多出口也会触发该标志，用 `stun_split.py` 比较各目标的出口和映射端口 |
| `stun_split.py` 映射端口 ≠ 本地端口就认定对称 NAT | 先比较各目标看到的公网 IP 和端口。都映射到同一 IP:端口时属于端点无关映射，本地端口可以被改写 |
| 国内外 STUN 出口相同就认定代理全量劫持 UDP | 相同出口表示这次未观察到国内外分流。只有命中已登记的 `proxyExits` 才判相应流量被代理接管 |
| 本机检测到代理进程就认定本机 UDP 被代理接管 | 代理进程只是线索；本机已有其他节点公网直连即构成反证，问题多半在对端（如对端对称 NAT + 本机无 PortMapping） |
| 本机套一层国内代理，让 Tailscale 不走新加坡 | tailscaled 的 UDP 不读代理环境变量，套了只会让 DERP 绕远 |
| 同一台 Windows 上的两个节点是两台机器 | 看 `tailscale debug netmap` 里的 HostName 和内网候选，相同就是同一台 |
| `stun_split.py --derp` 无响应，判定 DERP 坏了 | derper 不响应外部构造的 binding request，官方节点也一样。DERP 是否正常只看 `netcheck` 延迟表 |
| 自建 `volc-gz` 用不上，可以删 | 海外对端和打不通的对端都靠它兜底（8~9 ms，官方 sin 46~186 ms），不要删 |

## 五、不属于打洞的问题

Windows 上系统级 Tailscale 登录卡在 `unexpected state: NoState`（那台用户目录是 `C:\Users\sky` 的机器）走的是控制面 TCP，不在上面四段里，不能按 UDP 和 NAT 的方式排查。目前的怀疑是 SYSTEM 身份的服务拿不到用户的系统代理，连不上 `controlplane.tailscale.com`，还没用服务日志确认。
