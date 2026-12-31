---
paths:
  - server/src/toolkit/assets/scripts/tailnet/stun_split.py
  - server/src/toolkit/assets/scripts/tailnet/tsnet.py
  - server/src/toolkit/assets/tailnet/SKILL.md
  - docs/tailnet-direct-troubleshooting.md
  - server/src/tailnet/cli.ts
  - server/src/tailnet/diagnose.ts
  - server/src/tailnet/bypassWatch.ts
  - server/src/tailnet/heal.ts
  - server/src/tailnet/watch.ts
  - server/src/tailnet/nodes.ts
  - server/src/tailnet/api.ts
  - server/src/http.ts
  - web/src/ui/evolve/NetworkTab.tsx
  - web/src/dev/network.tsx
---

## 概要

- 服务器「优化直连」与后台巡检共用 `NetworkService.serializeDirect` 串行队列；双端实收、同 socket STUN、AI 与个人经验见 [direct.md](direct.md)，不是旧的网络页探测。

代理阻断同时检查 ProxyRuntime 与继承的 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY、NODE_USE_ENV_PROXY 环境变量，避免独立子进程或冷启动时绕过内置代理。服务启动先发布 ProxyService 再启动 NetworkService。Vitest 中 TransferService 未注入测试 CLI 时跳过接收进程启动，注入 `setTailscaleCliForTest` 后仍执行原有测试。

Tailscale 直连诊断可从「自我优化 → 网络 → Tailscale」查看，也可用工具包脚本排查。

- **代理边界**。netcheck 的门户检测向 DERP IP 的 80 端口自行拨号，代理出口的探测结果也不能代表本机 NAT。内置代理启用（含网关未就绪）时，服务端停止在途 netcheck，不启动新探测或使用旧样本，保留本机状态查询。工具包 tsnet.py 在存在代理环境变量时将端口映射报告为未知。测试只用注入的探测器。
- **网络页诊断**。`server/src/tailnet/cli.ts` 采集本机 `tailscale netcheck`，优先用 JSON，必要时回退到文本。`watch.ts` 的 `status` 汇总采样和节点路径，交给 `diagnose.ts` 的 `diagnoseAll`。对端同一公网 IP 出现多个候选端口时，可判为 `peer_symmetric_nat`，并结合本机端口映射给出建议。仅自愈重绑后再次打洞失败且判定对端对称 NAT 时，`relayCandidates` 推荐在线、公网直连的非移动端节点，`watch.ts` 探测候选的管理可达性后区分可托管与手动配置。
- **直连自愈**。`watch.ts` 每分钟调用 `heal.ts` 的 `DirectHealer`。在线未过期的 DERP 或闲置节点用 `ping --c 10` 打洞，按 1/2/5/10/30 分钟退避。另一绕行状态曾直连，或无记忆且 UDP 不通时才试切。有直连时，另一状态必须覆盖全部直连且至少多一个。20 秒后复测，直连减少则回滚并记失败。无直连且连续三轮失败才单独重绑，每网络半小时一次，自动操作不重启服务。25 秒保活仅在手机直连时覆盖手机。
- **网络记忆**。`bypassWatch.ts` 按物理 IPv4、默认网关及 ARP 网关 MAC 区分网络。`tailnet/direct-memory.json` 保留最近 20 个网络，每网络 50 个节点，换网按记忆恢复绕行并立即打洞。`tailnet/bypass-tun.json` 保留手动关闭选择，换网也不自动打开。netcheck 后台刷新，状态请求只读缓存。组件不支持绕行时 `self.bypassTun` 为 null。
- **后台调度**。启动时刷新 netcheck，`tailnet.watch` 每分钟刷新缓存并串行执行自愈。默认开启的 `tailnet.keepalive` 每 25 秒保活。未启动巡检时，状态请求通过 `tailnet.idleProbe` 探测闲置节点。三者共用 `tailnet.watch` owner，停止时统一注销。本机身份首次读取后由 `tailnet.identity.refresh` 每 30 秒更新。
- **接口**。`GET /api/evolve/network` 在状态可用时返回 `netcheck`、`self.bypassTun`、`bypassAutoOff`（自动关闭的时间与原因）。`POST /api/tailnet/bypass-tun` 切换目标节点开关。`POST /api/tailnet/relay` 切换节点中继端口，由 `server/src/tailnet/api.ts` 使用 OAuth `policy_file` 权限在 HuJSON 策略中增删对端中继 grant，写回时以 `If-Match` 防并发覆盖。未配置凭据或缺少权限时，返回可手动添加的 grant 文本。
- `server/src/toolkit/assets/scripts/tailnet/stun_split.py` 复用同一本地 UDP 源端口探测国内外 STUN。`analyze(entries, local_port, exits)` 比较各目标的公网 IP 和映射端口，代理出口以 `{{NET_CONFIG}}`（`network.json`）中的 `proxyExits` 为准。
- `server/src/toolkit/assets/scripts/tailnet/tsnet.py` 采集本机 `tailscale status --json` 与 `debug netmap`，用 `diagnose(p, me, peers, exits, procs, port_mapping)` 生成单节点诊断。对端同一公网 IP 至少有两个不同候选端口时，`has_port_mapping` 优先读取 `tailscale netcheck --format=json` 中的 `UPnP`、`PMP`、`PCP`，必要时回退到文本 `PortMapping:` 行。
- `server/src/toolkit/assets/tailnet/SKILL.md` 与 `docs/tailnet-direct-troubleshooting.md`：记录判定顺序、代理软件配置及 Windows 下 Cosyee 新版 Tailscale 组件自动绕开第三方代理 TUN（开关 `%ProgramData%\Cosyee\tailscale\bypass-tun`，内容 `0` 关闭）的机制。

## 踩坑

- **端口改写被误判为对称 NAT**。同一源端口对 4 个国内外 STUN 都映射到同一 IP:端口时，判端点无关映射。两个出口组内端口分别稳定时，组间的端口差异可由分流解释。
- **国内外同出口被误判为代理全量接管 UDP**。国内外 STUN 的出口 IP 集合有差异时提示分流，部分重叠也可能出现。只有命中登记的 `proxyExits` 才判相应流量被代理接管。
- **本机跑代理进程压过公网直连反证与对端对称 NAT**。优先看对端同一公网 IP 的候选端口，再结合本机 `PortMapping`。本机已有其他节点公网直连时，代理进程仅作线索。本机候选命中登记出口仍可作为接管证据。
- **端口映射状态读错**。`netcheck` 探测自动映射协议，手动转发需另外检查。JSON 中只有明确的布尔值用于判定，文本中空的 `PortMapping:` 表示未探测到协议，未检测或输出不可识别时保留未知状态。
- **代理软件 `PROCESS-NAME DIRECT` 无法保住 41641 端口**：如 sing-box 的 `direct` 出站会重发 UDP 改写源端口；Windows 需升级 Cosyee Tailscale 组件使用 TUN 绕行或在代理中排除进程出 TUN。

## 关键变更

- 自动回退持久化触发时的网络特征，服务重启后仍能区分换网可重试的自动关闭和应保留的手动关闭（`0e2891f4`）。
- `stun_split.py` 与 `tsnet.py` 将核心判定收敛为可单测纯函数（`analyze`、`diagnose`），`has_port_mapping` 仅在存在 `derp` 且命中对端多端口的节点时按需调用 `tailscale netcheck`，避免拖慢常规 `status`。
