---
paths:
  - server/src/proxy/
  - shared/src/proxy.ts
  - server/src/claude/bin.ts
  - server/src/engine/adapters/claude/session.ts
  - server/src/delegate/codexAppServer.ts
  - server/src/delegate/claudeBackend.ts
  - server/src/delegate/acpPool.ts
  - server/src/delegate/cliCommon.ts
  - server/src/delegate/codebuddyCli.ts
  - server/src/codebuddy/native/codebuddy/http.ts
  - server/src/accounts/codebuddy.ts
  - server/src/delegate/dshAcp.ts
  - server/src/delegate/piBackend.ts
  - server/src/delegate/piRpc.ts
  - server/src/childRegistry.ts
  - server/src/engine/host/directScope.ts
  - server/src/engine/host/localProcess.ts
  - server/src/engine/host/assemble.ts
  - server/src/engine/adapters/codex/pool.ts
  - server/src/speech/speechAgent.ts
  - server/src/speech/edge.ts
  - server/src/delegateProbe/assets/scripts/
  - server/src/pack/cli.ts
  - server/src/browser/chrome.ts
  - server/src/mail/imap.ts
  - server/src/video/service.ts
  - server/src/components/proxyKernel.ts
  - client/src-tauri/src/via_server.rs
  - client/src-tauri/src/updater.rs
---

## 概要

服务端内置代理（P1：网关 + 注入；P2：mihomo / Xray 内核与订阅；P3：进程树直连泄露监控与自检；P4：客户端经服务端代下载）。核心是本地网关作为服务端全部出网流量的唯一出口，fail-closed，不开全局 TUN。

- 设置：`~/.cosyee/proxy/settings.json`（`proxy/settings.ts`），`mode: off|kernel|system|custom`，`gatewayPort` 首次分配后持久化，被占用时换端口并在状态里标 `portChanged`。
- 内核冷启动等待：ProxyService 在 kernel 模式启动、Vault 切换或重新应用节点时开启共享窗口（upstreamWaitMs 默认 15 秒）。仅代理请求缺上游时挂起，所选内核端口探测通过后重新分流。已解析的本地入站拒绝连接时每 100ms 重试。超时、停内核或退出该模式时挂起请求返回 502，不回退直连。服务启动不等待内核，避免阻塞 Vault 加载。
- 网关并发监听、系统代理读取、CONNECT、HTTP 提前断开、拨号撤销返回 502、切上游回收隧道、出口探测取消、健康检查、关停兜底与重启 → gateway.md
- CIDR 校验、单 IP、IPv4 映射地址、直连列表、域名分流、上游握手后复核拦截与 dispatcher → routing.md
- 分流规则集 proxy/rules.ts 由 RulesManager 管理，存于 ~/.cosyee/proxy/rules/。Loyalsoldier 的 direct-list.txt 和 reject-list.txt 校验 release SHA256，按域名后缀或 full 精确匹配，跳过正则等不支持的规则并计数。cn.txt 校验全部 CIDR，按 IPv4/IPv6 区间二分，只匹配字面 IP，网关不为分流查询 DNS。低于 10000 条国内域名、1000 条广告或 1000 条 IP 时拒绝替换。默认启用国内域名、国内 IP 和自动更新，广告默认关闭。启动及每 30 分钟检查，满 24 小时自动刷新，开启新集时立即尝试。自动只经健康网关，手动可回退系统 HTTP 代理，禁止直连。GET /api/proxy/rules 和 POST /api/proxy/rules/update 返回 ProxyRulesView。ProxyService 将同一判定用于网关和泄露监控，规则变化后回收不再允许的直连。分流规则集不写入 NO_PROXY、dispatcher 或 Chrome bypass。
- 内核进程、端口就绪、启动超时、停止重试、跨内核端口归属、安装中关闭、更新失败保留旧版 → kernel.md
- 内核 `proxy/kernel/`（P2）：
  - 订阅解析在 `server/src/egress/subscription.ts`（原 `proxy/kernel/subscription.ts` 已原样迁入，旧内核从新位置导入）解析订阅：Clash YAML、Xray JSON、分享链接列表（vless/vmess/trojan/ss/hy2/tuic，可 base64 整体编码）。格式判定 C1：Clash → mihomo；Xray JSON → xray；链接列表全部能转 Xray 则 xray，否则 mihomo；订阅 `kind` 可手动改 auto/mihomo/xray，强制的内核不支持的节点 `kernel=null`（列出但不能选）。节点 id = sha256(订阅 id + 名称 + 服务器 + 端口) 前 12 位，订阅更新后同名同地址的节点保持选中。
  - `config.ts` 生成配置：每节点一个 `127.0.0.1` HTTP 入站。mihomo 用 `listeners[{type:http,port,proxy:pN}]` + `rules: MATCH,REJECT`、无 external-controller、DoH 解析；Xray 入站 in-i → 出站 out-i，默认出站 blackhole。切节点只换网关上游端口，不重启内核。
  - `process.ts` 常驻进程：配置不落盘（mihomo 经环境变量 `CLASH_CONFIG_STRING` base64 + `-d runDir`，Xray `run -format json -c stdin:`），子进程环境去掉代理变量防环路；就绪 = 全部入站端口可连；崩溃退避重启 1s→30s 最多 5 次（稳定 15s 重置）；`killSync` 挂在服务端 `exit` 事件。
  - `install.ts` 运行时下载（D1）：GitHub release 最新版，按平台挑资产（amd64 优先 mihomo `compatible` 版），sha256 对比 release digest，装到 `~/.cosyee/proxy/bin/<kind>/`。作为组件 `mihomo` / `xray` 注册进组件更新（`components/proxyKernel.ts`，runtime 分组），更新前停内核、更新后 `apply()`。
  - net.ts 下载内核和拉取订阅按健康网关、系统 HTTP 代理依次尝试，均不可用则失败。只有显式点击「直连下载」传入 allowDirect=true 才追加一次直连尝试，不保存授权。定时刷新只经网关。
  - `secrets.ts` 订阅链接与正文（含节点密码 / UUID）是敏感数据：vault 启用时存 vault 条目 `proxy-sub-<id>`（类型 `proxy-subscription`，未注册到 BUILTIN_TYPES，经 `opts.secrets` 通道密封 `proxy.url` / `proxy.body`），否则 `~/.cosyee/proxy/subscriptions.json`（0600）；vault 启用时迁移并删本地文件。`settings.json` 里只有订阅 id / 名称 / kind / 更新时间和所选节点 id。
  - `manager.ts` `KernelManager`：按订阅所用内核分组各起一个进程，`apply()` 并发合并、内核没装自动下载、端口尽量沿用；测延迟经节点端口请求 `generate_204`（并发 8、6 秒超时）。
  - 接口（都返回 `ProxyKernelView`，业务错误 400）：`GET /api/proxy/kernel`、`POST /api/proxy/subscriptions {name,url,content,kind}`、`POST /api/proxy/subscriptions/:id/update`、`PATCH|DELETE /api/proxy/subscriptions/:id`、`POST /api/proxy/nodes/select {id}`、`POST /api/proxy/nodes/test {ids?}`、`POST /api/proxy/kernels/:kind/install`。
- 泄露监控 `proxy/monitor/`（P3，H1 只报警不拦截）：按 `settings.monitor.intervalMs`（默认 2 秒）轮询服务端进程树的 TCP 连接，排除网关、内核、上游和网关 `directSockets()` 后，远端 IP 和可用域名均未命中直连判定才算泄露。macOS 下调度下一轮时轮询间隔下限 5 秒（每轮要起 ps/lsof 子进程），其他平台按配置间隔。建立中直连仅排除服务端自身 PID 且远端 IP 和端口命中网关 `pendingDirectTargets()` 的连接。Windows 另用系统 DNS 缓存（15 秒刷新）把 IP 对应回域名，命中直连域名也排除。加入直连列表后，已记录的同类事件不再显示。TUN fake-ip（198.18.0.0/15）无法确定域名。
  - 进程树 `tracker.ts Tree`：服务端 pid 为根，加上子进程登记日志 `children/<pid>-<ownerStartMs>.jsonl`（`Journal` 只接受启动时间相符的实例，防 pid 复用）和内置浏览器 pid（`monitor.chromePids`）。
  - 采样 `snapshot.ts`：Windows 用独立的常驻 PowerShell 采样（Add-Type C#：Toolhelp32 进程表 + `GetExtendedTcpTable`，`windows.ts`），热采样约 30–40ms、冷启动约 640ms；Linux 读 `/proc/<pid>/stat` + `/proc/net/tcp{,6}` 的 inode；macOS 用 `ps` + `lsof`（Linux / macOS 只有解析器单测，未实机验证）。**不要用 Get-CimInstance**（慢且每次起进程）。
  - Journal 兼容旧记录。Tree 继承最近登记祖先的 kind、backend、cmd、direct，直连委派及其子孙跳过采样结果，事件展示身份和最多 200 字命令。
  - POST /api/proxy/monitor/handle 接收 id 和 action（ignore 或 direct），追加 handled、handledAt，返回当前视图。日志轮转时另存已处理 id 到 leaks.jsonl.handled，防止超出 200 条后同一进程同一目标重现。clear 同时清除。view 过滤已处理记录和当前直连后端的历史，再计算自检用的 recentCount。
  - 泄露提醒：LeakLog.record 每轮只回调新增且未处理、未命中直连后端的事件。ProxyService 经全局 WebSocket 广播 proxy.leaks，count 是本轮新增数，同一 id 重复命中或补全域名不提醒。前端 web/src/ui/app/ProxyLeakNotice.tsx 挂在 MainApp，启动、收到 proxy.leaks 和每 30 秒拉 GET /api/proxy/monitor 与设置，代理开启且监控开启时在顶部通知栈弹「发现 N 条直连」汇总卡：每条「加入直连」（leakDirectTarget 决定加域名、IP/32 或委派直连后端，复用 ProxySection 导出的 leakDirectPatch 静默保存，再 handle direct）、「忽略」、单条交给 AI；卡头「查看」打开网络页、「交给 AI 处理」用 optimizePrompt 开新会话；× 只本地收起，出现新 id 再弹。顶部通知栈 web/src/ui/app/topNotices.ts 的 topNoticeHost() 是 MailNotice、KeepLoginNotice、ProxyLeakNotice 共用的 fixed 纵向容器，各自根元素不再 fixed，避免互相遮挡。
  - 事件按 pid、进程启动时间、名称和远端去重计数，最多 200 条，追加写 `~/.cosyee/proxy/leaks.jsonl`（滚动 `.1`）。接口 `GET /api/proxy/monitor`（`ProxyMonitorView`）、`POST /api/proxy/monitor/clear`。
- 自检 `proxy/selfcheck.ts`：`POST /api/proxy/selfcheck` 现跑、`GET` 取上次结果（`ProxySelfCheckResult`）。项：服务端出口、子进程出口、浏览器出口（经运行中 profile 的 wsEndpoint）、WebRTC（srflx 候选不得暴露真实 IP）、浏览器代理参数是否需重启、ssh 代理命令、泄露事件、Claude 设置覆盖。代理关闭时只返回一项 skip。
- 客户端代下载（P4）：服务端 `GET /api/proxy/fetch?url=<https 地址>[&rewrite=manifest]`（`proxy/fetchProxy.ts`）只放行 https、无端口无账号、GitHub 六个主机（github.com、api / objects / raw / codeload / release-assets），重定向最多 5 跳且每跳重验，流式转发、透传 Range，失败 502 JSON；`rewrite=manifest` 把更新清单里的下载地址改写成经本服务端。服务端自身出网经全局 dispatcher → 网关。
  - 客户端 `client/src-tauri/src/via_server.rs`：记住当前服务端源与 Cookie（`cosyee_token_<port>`），桌面端未连接时退回本机 `http://127.0.0.1:<PORT>`；只向服务端源的 `/api/proxy/fetch` 发 Cookie、不跟随重定向。服务端 401/403/404/408/429/5xx 或连接失败时回退直连（客户端不自带代理，回退是可用性兜底）。
  - 更新 `updater.rs check_update`：经服务端取清单后 `restore_update`（要求签名的 trusted comment 带 `version:`，现有发版清单已满足），安装包经服务端下载后 `update.verify(&bytes)` 校验 minisign 签名再装；服务端不可用回退 `updater.check()`。组件下载（`local.rs`）、源码包（`source.rs`）、tailnet 清单（`tailnet/manifest.rs`）同样优先经服务端。安卓经 JNI `fetchToDownloads` 下 APK（未在真机验证）。手动本地安装路径会先停服务，所以那条路径直接直连。
- 就绪与等待闸门：ProxyService 构造即安装全局 dispatcher 并发布运行时。runtime.ts 的 proxyActive 只表示端口已分配。真正放行看 ProxyStatus.readiness（state、error、since），网关监听、存在上游且 health.reachable 为 true，kernel 模式还需 selectedReady()。激活后 30 秒内为 connecting，超时为 failed，监听错误立即 failed。已就绪的同一上游连续两次 TCP 检查失败才降级。网关失败后按 5、10、20、40、60 秒退避重试，成功重置。
- waitProxyReady 默认等 30 秒，超时提示到「网络 → 代理」处理。仅 localhost、127.0.0.0/8、::1 免等，局域网、tailnet、用户直连域名和直连委派也等。ready 或 off 放行，dispatcher 此时才分流。CLI、Chrome、语音、邮件、视频和模拟器在创建进程或连接前等待，assertProxyReady 和端口 1 保留作同步兜底。网关自身的内核冷启动窗口独立。
- 启动自动任务：server.ts 用无限等待延后 startAutoWork，包括 Evolve 检查、Manager.startRecovery 与委派恢复、价格、组件、保持登录、语音预下载、双重验证、签到、翻译、邮件、调度、协作扫描和重编译通知。HTTP/WS 不等此闸门。vault.start 先加载本机密钥，经 onEnabled 迁移订阅并触发内核应用，远端探测和同步等放行。
- WS 新连接首条及状态或错误变化下发 proxy.state，携带 readiness。useProxyReadiness 首次拉取 /api/proxy/status，随后以 WS 推送为准。MainApp 在 connecting / failed 时锁定输入、发送、停止、通话和队列操作，ready / off 解锁。
- Node 子进程不会继承服务端的全局 dispatcher。代理启用或阻断期间，`proxy/env.ts` 同步注入 `NODE_USE_ENV_PROXY=1` 和代理地址，使支持该选项的 Node 内置 fetch 在启动时读取代理。关闭后恢复原环境。自检使用同一份子进程环境。
- 用户直连域名经本机网关分流。Windows DNS 缓存可能为空，CodeBuddy 按 NO_PROXY 自行连接时，监控只看见 IP，无法判断它属于已放行的域名。子进程 NO_PROXY、Java nonProxyHosts、Chrome bypass/EXCLUDE、dispatcher 和 speechAgent 只绕过本机、.local、tailnet 等默认项及允许网段。用户域名经网关 CONNECT 或 HTTP 转发，网关用完整列表判定并登记 directSockets，网关不可用时阻断。运行中的 Chrome 要重启才能换参数。
- 委派直连 directBackends 默认空数组。读取时丢弃未知 id，更新时拒绝非法值。ProxyService.publish 发布列表，server.ts 只回收选项改变的后端池，空闲立即退出，忙进程跑完退出。Claude 和 Pi 每任务独立启动。无需重启服务。
  - delegateEnv 在委派启动前按后端删除代理变量、Java 代理参数和注入的 Git SSH 命令，保留 TZ。Claude 的 --settings 同时清空代理变量，避免共享设置覆盖。Codex 仅委派池传 backend，主会话不使用此策略。
  - 新引擎宿主层经 `engine/host/directScope.ts`（AsyncLocalStorage）标记来源：`delegate`（`delegateBackend.ts`）、`automation`（`automation.ts`）对全部七类后端生效，`text`（`oneshotRunner.ts` / `auxiliary.ts`）仅对 codex/agy/codebuddy/dsh/kirocli 生效，Claude 与 Pi 文本链路始终走代理；主会话与宿主工具调用通过 `withoutDirectScope` 切断继承。`localSpawn` 与 `CodexPool` 的 `directKey` 共用 `resolveSpawnDirect`，统一决定环境清理（`delegateEnv` 与 Claude `--settings`）、跳过 `watchProxyChild`、`recordChild({ backend, direct })` 及池分组键（含 `probe`，使委派探测与主会话探测分属不同组互不复用），并在 `withoutDirectScope` 内 spawn 防回调泄漏。`CodexPool` 在等待槽位与 `locate` 后复核直连判定以防异步切换造成跨态复用；`assemble.ts` 订阅 `onProxyRuntimeChange` 在 codex 直连开关切换时退役 `['delegate', 'text']`，关闭直连时额外退役直连 `['probe']`（空闲即退、忙完再退，不触碰非直连探测与主会话）。
- 应用层边界：只约束经过这些入口的流量。模型 Bash 自行使用 curl --noproxy、ssh 或原始 socket 只能尽力监控。Claude、Codex、agy、pi、kiro-rs 是否遵守代理变量待关闭 TUN 后实测。Chrome 后台更新和 tailscaled 守护进程不受此网关控制。
- 注入：
  - 启用代理不会改变存量进程的环境。Claude 和 Codex 启动后由 `watchProxyChild` 订阅网关变化，启用时回收无网关的旧进程，网关换端口或原有直连项被移除时也回收受影响的进程。下一轮按当前环境启动。正在运行的任务可能中断。Claude 的 `--settings` 同步写入代理变量，防止共享设置覆盖。网关同步取消不再允许的直连拨号并关闭对应的旧隧道。
  - 告警次数按轮询命中累计。多个已建立连接同毫秒首次出现时，先核对子进程启动时间、网关启用时间和监控启动时间。仅凭进程链经过 Bash 不能认定命令主动绕过代理。
  - `applyProxyEnv()` 把 `HTTPS_PROXY/HTTP_PROXY/ALL_PROXY/NO_PROXY`（大小写两份）写进服务端 `process.env`，off 时恢复启动时原值；**TZ 不写进服务端 process.env**。
  - `cleanEnv()`（`claude/bin.ts`）与 acpPool 两处 spawn 环境经 `withProxyChildEnv()` 叠加代理变量和 `childExtraEnv()`：`TZ`（出口时区）、`JAVA_TOOL_OPTIONS`（追加 -Dhttp(s).proxyHost 等，旧的同名 -D 先去掉不重复；nonProxyHosts 由 `javaNonProxyHosts()` 生成，CIDR 按字节展开成 `10.*` / `192.168.*`，展开超 16 项或 IPv6 跳过）、`GIT_SSH_COMMAND`（Windows 用 Git for Windows 的 connect.exe，找不到则阻断；mac/Linux 用 `nc -X connect`，PATH 上没有 nc 则阻断；用户已设则不动）。agy/codex/pi/dsh 等 env 构造都经 `cleanEnv`。
  - 全局 dispatcher `proxy/dispatcher.ts`：依赖 npm `undici`（~7.29，与 Node 24 内置 undici 主版本一致），ProxyService 构造时 `setGlobalDispatcher(CosyeeDispatcher)`（applyGlobals≠false），默认域名与允许网段直连、其余走网关；有测试证明内置 `fetch` 经过它。
  - Chrome：`chromeLaunchArgs({ proxyArgs })` 追加 `--proxy-server`、`--proxy-bypass-list`、`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`、`--disable-quic`、`--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE …`；启动前 `disableSecureDns()` 写 `Local State` 的 `dns_over_https.mode=off`。`ChromeProcess` 在自己的浏览器级 CDP 连接上 `Target.setAutoAttach`，仅代理生效时通过 CDP 下发出口时区和浏览器语言（`browserLang` 默认 zh-CN，auto 跟随出口），出口或语言变化时重发（`proxy/chrome.ts attachCdpOverrides`）；`syncCdpOverrides()` 按 session 记已下发项，切 off 时只撤销自己下发过的（时区 `timezoneId:''`、locale `{}`、Accept-Language 用同一真实 UA 重发不带 acceptLanguage），从未下发过的不发命令。覆盖走 ChromeProcess 自己的连接，不经 relay，relay 对客户端 UA 覆盖的短路不受影响。启动参数签名存进 Chrome 状态文件 `proxySig`，与当前不一致时 `status.chromeNeedsRestart=true`。
  - 邮件 IMAP、视频 yt-dlp、模拟器启动参数统一取 gatewayUrl()，旧 proxy 字段忽略。OAuth 走全局 fetch。豆包四条 WS 共用 speechAgent，用户域名经网关 CONNECT。delegateProbe 通过 Node HTTPS Agent 的 proxyEnv 使用 HTTPS_PROXY。
- 接口：`GET /api/proxy/status`、`GET/POST /api/proxy/settings`（POST 返回 `{settings,status,restartRequired}`，校验失败 400）、`POST /api/proxy/exit/refresh`；`/api/evolve/network` 响应附加 `proxy: ProxyBrief`。
- 界面：一级页签「网络」→ 子页「代理」（默认，另一子页 Tailscale 即 NetworkTab）`web/src/ui/evolve/ProxySection.tsx`：「内置代理」总开关，关闭时只剩这一行（mode=off，保留 `lastMode`，再开恢复上次方式，没有则跟随系统）；开启后方式分段 跟随系统 / 自定义上游 / 内置内核，各方式只显示自己的设置（选「自定义」且没填上游时先展开地址框，「保存并启用」一起提交）；上游 / 出口 / 网关三行；网关阻断或上游不可达时卡内红色提示；端口变更、需重启浏览器提示；浏览器语言；分流规则集和自定义分流规则。全局横幅 `web/src/ui/app/ProxyBanner.tsx`：使用 MainApp 传入的 readiness，连接中或失败时在输入框上方提示，失败时提供代理设置入口，断线 / 有通知 / 重启横幅时让位。调试页 `?dev=network&proxy=ok|down|off|blocked`（`&net=tailscale` 切子页）。前端接口 `api.proxyStatus / proxySettings / saveProxySettings / proxyExitRefresh`。内置内核档位 `web/src/ui/evolve/ProxyKernelPanel.tsx`：内核状态（未安装可手动下载，安装中 2 秒轮询）、订阅列表（主机名脱敏、节点数、更新时间、获取经由、拉取失败与解析跳过条数；内核 Select 自动 / mihomo / Xray；更新；删除二次确认）、导入框（单行 http(s) 按链接，多行粘贴自动切多行框按正文）、节点单选列表（按订阅分组、不支持的节点置灰、延迟分档着色、测速）。还没有订阅时点「内置内核」先展开导入框，「导入并启用」成功后才切模式，避免一切就断网。前端接口 `api.proxyKernel / proxyAddSubscription / proxyUpdateSubscription / proxyPatchSubscription / proxyRemoveSubscription / proxySelectNode / proxyTestNodes / proxyInstallKernel`；调试页 `&proxy=kernel|kernel-new`。泄露监控面板 `web/src/ui/evolve/ProxyMonitorPanel.tsx`（挂在白名单下方）：「监控直连」开关存 `settings.monitor.enabled`，5 秒轮询状态；「自检」按钮逐项显示结果；「优化」按钮把直连事件与自检未通过项拼成提示词（`optimizePrompt`）经 `onOptimize` → EvolvePanel `onStartInNewSession` 开新会话，无事件也无问题时禁用；泄露事件列表（进程名、进程链、远端、次数、最近时间，默认 8 条可展开，可清空）。前端接口 `api.proxyMonitor / proxyMonitorClear / proxySelfCheck / proxySelfCheckLast`；调试页 `&leak=on|none|err`。

## 踩坑

- Windows 父 PID 复用：旧系统进程的父 PID 可能重新分给 CLI，读取创建时间失败时快照返回 0。仅在双方创建时间可核验、父不晚于子时展开进程树和继承直连身份。时间未知的进程只接受当轮显式登记，不跨轮续用。未登记且时间不可读的子进程可能漏报。告警次数为轮询命中次数，同一长连接可重复计数。
- Edge 语音 WS 用 speechAgent 先检查运行时；Google 探测和 toolkit 重编译是独立 Node 命令，继承 NODE_USE_ENV_PROXY=1 时必须校验对应网关变量，缺失或端口为阻断占位 1 时连接前失败，重编译仅按默认域名和 NO_PROXY 中的 CIDR 绕过网关。

- 启动后偶见 CodeBuddy 直连，部分 PID 无登记。排查时对齐进程创建时间、账号日志和 children 日志。网关监听成功后才发布端口，内核上游另行启动。日志里的 OTLP 代理地址只证明该模块拿到了代理，不能据此认定所有请求都经过网关，也不能把直连归因于监听竞态。
- 网关监听失败时，旧逻辑仍会用端口 1 拉起 CLI。CodeBuddy 对 system 来源的不可达代理可回落直连。委派、ACP 预热、账号和版本探测在 spawn 前先等待就绪，再用 assertProxyReady 同步检查，代理开启时连直连委派也要等网关就绪，关闭时直接放行。注入 CodeBuddy 网关环境时清除继承的 WORKBUDDY_PROXY_SOURCE，让显式代理按 env 处理。账号探测和登录共用的一次性 ACP、异步版本探测都登记 backend 和实际直连状态。

- CodeBuddy native 曾在代理环境变量缺失或 NO_PROXY 命中时用 `agent: false` 直拨。生产请求先等待就绪，再用 gatewayUrl 检查运行时，仅关闭代理或命中默认域名、允许网段时直连，用户域名经网关登记。
- 网关转发 absolute-form 时 `http.request` 不能传 `agent: false`：Node 只在没有 agent 时才用 `createConnection`，`agent:false` 会新建 Agent 直接解析目标域名（直连泄露）。
- Windows 的 `process.env` 不区分大小写，`HTTPS_PROXY` 与 `https_proxy` 是同一个变量；子进程 env 是普通对象，要用 envDel 去掉各种大小写的旧值。
- mode、自定义上游或直连列表变化时返回 restartRequired。正式版 Electron 确认后通过 beginQuit 停后端并 relaunch。开发版、Tauri 服务端网页和纯浏览器提示手动重启服务与客户端。单独调用 shutdown 没有拉起保证。
- Xray 26 已移除 `allowInsecure`（配置里出现即启动失败），跳过证书校验的节点只能交给 mihomo（`specToXray` 返回 null）。
- 节点不可达时内核 HTTP 入站仍先回 `200 Connection established` 再断开：端口可连 ≠ 节点可用，真实可用性看测延迟 / 出口探测。
- 冒烟脚本做法：用 tsx 起 `KernelManager`，`installs` 用假对象指向已下载的 exe、`procs` 传 `runDir` 到临时目录，不碰 `~/.cosyee` 与运行中的服务。
- ETW 可行性（P5 实测，2026-12）：Kernel-Network 走 SystemTraceProvider，需要管理员。非管理员 `StartTraceW` 返回 5（ERROR_ACCESS_DENIED）；按文档仅加入 Performance Log Users 也不够，还要 SeSystemProfilePrivilege（https://learn.microsoft.com/en-us/windows/win32/etw/configuring-and-starting-a-systemtraceprovider-session）。结论：不实现 ETW，`monitor.method` 固定 `poll`，`settings.monitor.etw` 保留不用；`GetExtendedTcpTable` 轮询在 50ms 间隔下约 78ms 发现新连接，足够做报警。
