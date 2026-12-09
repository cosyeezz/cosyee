# tailnet 直连诊断与修复

Tailscale 节点之间优先打洞直连；打不通时走 DERP 中继（延迟高、限速）或 tailnet 内的对端中继。本页用来查清某个节点为什么没直连，并在问题出在**本机**时修好它。

应用的「自我优化 → 网络」页用的是同一套判定，页面上点「交给模型修复」时会带着诊断结论打开本页。

- **配置 Tailscale OAuth 凭据（面板管理设备用）** → 读 `{{TOOLKIT_DIR}}/tailnet/references/oauth-setup.md`

## 目录

- [脚本](#脚本)
- [判定规则](#判定规则)
- [代理软件](#代理软件)
- [注意](#注意)

## 脚本

都在本机跑，只和本机 tailscaled 通信，不查 IP 归属、不把地址发给第三方。macOS / Linux 用 `python3 -I <脚本>`，Windows 用 `py -3 -I <脚本>`（没有 py 启动器时用 `python -I`，Windows 上的 python3 可能是应用商店占位程序）。

| 命令 | 作用 |
|---|---|
| `python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" status [--probe]` | 每个节点当前走直连、对端中继还是 DERP，附结论。闲置节点要加 `--probe` 主动探测才准 |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" diag <节点名>` | 单节点：先 `tailscale ping` 触发打洞，再按候选给根因和处置 |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" watch <节点名> [间隔秒]` | 持续采样，直连和中继切换时打时间戳。查「时好时坏」用，Ctrl-C 结束 |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/tsnet.py" exits [IP ...]` | 查看或覆盖登记的代理出口 |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/stun_split.py"` | 同一个本地 UDP 端口对国内、海外 STUN 探测，区分真对称 NAT 和代理分流造成的多出口假象 |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/save_cred.py" [--status]` | 从 stdin 读 Tailscale OAuth 凭据 JSON 写回本机服务并验证权限（兼容 `cosyee-browser eval` 输出，不打印 Secret）；`--status` 查现状 |

代理出口登记在 `{{NET_CONFIG}}` 的 `proxyExits`。用户说过「某某 IP 是我的代理节点」时用 `exits` 记下来，之后节点候选里出现它就能直接判定。

## 判定规则

按顺序，命中即停：

1. **离线 / key 过期**：先让那台机器上线，或 `tailscale up` 重新认证，再到后台关掉 key 过期。
2. **已直连**：`CurAddr` 是内网地址说明两台机器在同一网段；是公网地址说明打洞成功。不用处理。
3. **与本机内网候选相同**：同一台机器注册了两个节点，删掉一个。
4. **对端没有公网候选**：对端 UDP 出站被阻断，在对端跑 `tailscale netcheck` 看 `UDP: false`。
5. **对端候选里有代理出口**：对端把 Tailscale 的 UDP 交给了代理，代理出口上没有反向映射，打洞必败。在对端按下面「代理软件」一节改规则。
6. **另一个节点从同一公网出口直连成功**：本机侧、对端 NAT 都已排除，问题在对端这个实例自己，查它的防火墙入站、是否 userspace-networking、是否和另一实例共用 state 目录。
7. **同一台机器的另一节点从公网直连，这个实例的公网出口却不同**：这个实例的 UDP 被代理或另一条线路接走了。问那个 IP 是不是用户的代理节点，是就用 `exits` 登记，再在那台机器上按「代理软件」一节改。
8. **本机候选里有代理出口，或本机在跑代理软件**：本机的 UDP 被接走了，按「代理软件」一节改本机。
9. **其他**：跑 `stun_split.py`。映射端口被改写是真对称 NAT，去路由器开 UPnP 或给 UDP 41641 做静态端口映射；端口没被改写只是多出口，回去查对端。

`tailscale netcheck` 报 `MappingVariesByDestIP: true` 不一定是对称 NAT：代理按目标国内 / 海外分流 UDP 时也会出现。以 `stun_split.py` 的结论为准。

## 代理软件

打洞走的是 tailscaled 自己的 UDP（Cosyee 内置版固定 41641 端口），它**不读** `HTTPS_PROXY` / `ALL_PROXY`。代理软件只有在 TUN 模式或系统级 UDP 规则把它接走时才会影响直连，修法是让它直连。

### 识别

先看本机在跑哪个代理：`tsnet.py status` 第三行会列出检测到的进程。常见的配置位置：

| 软件 | 进程名 | 配置 |
|---|---|---|
| Clash Verge Rev / mihomo | `verge-mihomo`、`mihomo` | Clash Verge 的「订阅 → 全局扩展覆写配置（Merge）」或「全局扩展脚本」；配置目录 macOS `~/Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/`，Windows `%APPDATA%\io.github.clash-verge-rev.clash-verge-rev\`，Linux `~/.local/share/io.github.clash-verge-rev.clash-verge-rev/` |
| FlClash / ClashX / Clash for Windows | `flclash`、`clashx`、`clash` | 各自的覆写或 Mixin 配置 |
| sing-box（含 SFM / SFA / Hiddify / NekoBox） | `sing-box`、`hiddify`、`nekoray` | 当前使用的 JSON 配置文件 |
| v2rayN | `v2rayn`、`xray` | 「设置 → 路由设置」 |
| Surge | `surge` | 当前配置文件的 `[Rule]` 段 |

订阅生成的主配置每次更新会被覆盖，**改覆写 / Merge / 自定义规则**，不要直接改订阅文件。

### 规则写法

Clash / mihomo（放在 `rules` 最前面；Merge 里用 `prepend-rules`）：

```yaml
prepend-rules:
  - PROCESS-NAME,tailscaled,DIRECT
  - PROCESS-NAME,tailscale,DIRECT
  - PROCESS-NAME,tailscaled.exe,DIRECT
  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve
  - IP-CIDR6,fd7a:115c:a1e0::/48,DIRECT,no-resolve
  - AND,((NETWORK,UDP),(DST-PORT,41641)),DIRECT
  - AND,((NETWORK,UDP),(DST-PORT,3478)),DIRECT
  - DOMAIN-SUFFIX,tailscale.com,DIRECT
```

TUN 模式下再把 tailscaled 整个排除出 TUN（mihomo 1.18+）：

```yaml
tun:
  exclude-process:
    - tailscaled
  route-exclude-address:
    - 100.64.0.0/10
    - fd7a:115c:a1e0::/48
```

sing-box：`route.rules` 最前面加

```json
{ "process_name": ["tailscaled", "tailscaled.exe", "tailscale"], "outbound": "direct" },
{ "ip_cidr": ["100.64.0.0/10", "fd7a:115c:a1e0::/48"], "outbound": "direct" },
{ "network": "udp", "port": [41641, 3478], "outbound": "direct" }
```

TUN 入站里加 `"route_exclude_address": ["100.64.0.0/10", "fd7a:115c:a1e0::/48"]`；新版（1.11+）规则动作写 `"action": "route", "outbound": "direct"`。

v2rayN：路由设置里新建一条直连规则，进程填 `tailscaled`（新版支持 process），IP 填 `100.64.0.0/10`，端口填 `41641,3478`，放到最上面。

Surge：`[Rule]` 段最前面加

```
PROCESS-NAME,tailscaled,DIRECT
IP-CIDR,100.64.0.0/10,DIRECT,no-resolve
DEST-PORT,41641,DIRECT
```

并在 `[General]` 的 `tun-excluded-routes` 里加 `100.64.0.0/10`。

不确定某个字段在当前版本是否支持时，先用工具包的 find-docs 查该软件最新文档。

### 操作顺序

1. **只改本机**（当前会话所在机器）的配置。问题在对端时，把要改的内容告诉用户，不要远程登录别人的机器去改。
2. 改之前备份：`cp <配置> <配置>.bak-cosyee-<时间>`。
3. 改完让代理软件重载：Clash Verge 在界面里点刷新或调它的 API `PUT /configs?force=true`；sing-box 重启服务；v2rayN、Surge 在界面里重载。需要用户在界面上点的，攒到最后一次说。
4. 复测：`tailscale ping --c 10 <对端 100.x>`，最后一行出现 `via <ip:port>`（不是 `DERP(...)`）才算直连；再跑一次 `tsnet.py status` 确认。
5. 没打通就恢复备份并重载，再按「判定规则」继续查；打通后删掉自己做的备份，告诉用户删了什么。

## 注意

- 不要给 tailscaled 套代理来「绕开」中继。代理设置只影响控制面和 DERP 的 TCP 回落，打洞的 UDP 不受影响，套上去只会让 DERP 绕远。
- 自建 DERP 是海外对端的兜底，即使打洞成功也不要删。
- derper 不响应外部构造的 STUN binding request，`stun_split.py --derp` 显示「无响应」不代表 DERP 坏了。DERP 是否正常只看 `tailscale netcheck` 的延迟表，延迟单次波动很大，看多次。
- 公共 STUN 服务器会单个失联，`stun_split.py` 每组放了冗余，国内、海外各有一个响应就能下结论。
