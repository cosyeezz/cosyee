---
paths:
  - server/src/proxy/
  - shared/src/proxy.ts
  - server/src/claude/bin.ts
  - server/src/delegate/acpPool.ts
  - server/src/browser/chrome.ts
  - server/src/mail/imap.ts
  - server/src/video/service.ts
---

## 概要

服务端内置代理（P1：网关 + 注入；内核 P2、泄露监控 P3 未做）。核心是本地网关作为服务端全部出网流量的唯一出口，fail-closed，不开全局 TUN。

- 设置：`~/.cosyee/proxy/settings.json`（`proxy/settings.ts`），`mode: off|kernel|system|custom`，`gatewayPort` 首次分配后持久化，被占用时换端口并在状态里标 `portChanged`。
- 网关 `proxy/gateway.ts`：`127.0.0.1:<port>` HTTP 正向代理（absolute-form + CONNECT）。路由顺序：mode=off 全部直连 → `Proxy-Authorization` 用户名 `direct`（`http://direct@127.0.0.1:<port>`，标记直连）→ 白名单（`DEFAULT_DIRECT_CIDRS/DOMAINS` + 用户）→ 上游；上游不可达返回 502「Cosyee 代理不可达」。直连 socket 登记在 `directSockets()`，供 P3 监控排除。
- 上游 `proxy/upstream.ts`：http CONNECT 与最小 SOCKS5（含用户名密码）。system 模式读 `android/sysproxy.ts` 的 `readSystemProxy`（30 秒刷新，PAC/纯 SOCKS 视为没有）；kernel 模式 P1 恒为「内置内核尚未就绪」（即断网）。
- 运行时快照 `proxy/runtime.ts`：`ProxyService.publish()` 写入，注入点只读；`proxyActive()` = mode≠off 且网关在听。
- 注入：
  - `applyProxyEnv()` 把 `HTTPS_PROXY/HTTP_PROXY/ALL_PROXY/NO_PROXY`（大小写两份）写进服务端 `process.env`，off 时恢复启动时原值；**TZ 不写进服务端 process.env**。
  - `cleanEnv()`（`claude/bin.ts`）与 acpPool 两处 spawn 环境经 `withProxyChildEnv()` 叠加代理变量和 `childExtraEnv()`：`TZ`（出口时区）、`JAVA_TOOL_OPTIONS`（追加 -Dhttp(s).proxyHost 等）、`GIT_SSH_COMMAND`（Windows 用 Git for Windows 的 connect.exe，找不到不设；mac/Linux 用 `nc -X connect`；用户已设则不动）。agy/codex/pi/dsh 等 env 构造都经 `cleanEnv`。
  - 全局 dispatcher `proxy/dispatcher.ts`：依赖 npm `undici`（~7.29，与 Node 24 内置 undici 主版本一致），代理首次生效时 `setGlobalDispatcher(CosyeeDispatcher)`，白名单直连、其余走网关；有测试证明内置 `fetch` 经过它。
  - Chrome：`chromeLaunchArgs({ proxyArgs })` 追加 `--proxy-server`、`--proxy-bypass-list`、`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`、`--disable-quic`、`--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE …`；启动前 `disableSecureDns()` 写 `Local State` 的 `dns_over_https.mode=off`。`ChromeProcess` 在自己的浏览器级 CDP 连接上 `Target.setAutoAttach`，对每个页面下发 `Emulation.setTimezoneOverride`，`keepChinese=false` 时再下发 locale 与 Accept-Language（`proxy/chrome.ts attachCdpOverrides`），出口变化时重发。启动参数签名存进 Chrome 状态文件 `proxySig`，与当前不一致时 `status.chromeNeedsRestart=true`。
  - 邮件 `auto` → 网关；视频「系统」档 → 网关，国内站点 → 标记直连；模拟器默认代理读 `HTTPS_PROXY`，自动指向网关。
- 出口探测 `proxy/exit.ts`：经网关请求 ipinfo.io → ipapi.co → 1.1.1.1 trace，国家映射 Accept-Language（默认 `en-US,en`）；10 分钟刷新、上游变化时重测。健康检查：5 秒 TCP、60 秒 `generate_204`。
- 接口：`GET /api/proxy/status`、`GET/POST /api/proxy/settings`（POST 返回 `{settings,status}`，校验失败 400）、`POST /api/proxy/exit/refresh`；`/api/evolve/network` 响应附加 `proxy: ProxyBrief`。
- 界面：网络页「应用代理」区块 `web/src/ui/evolve/ProxySection.tsx`（Tailscale 不可用时也显示；模式切换，选「自定义」且没填上游时先展开地址框，「保存并启用」一起提交；上游 / 出口 / 网关三行；端口变更、需重启浏览器提示；保持中文开关；直连白名单 Chip 编辑，单个 IP 自动补 /32、/128）。全局横幅 `web/src/ui/app/ProxyBanner.tsx`：15 秒轮询 status，mode≠off 且不可达时在输入框上方提示，断线 / 有通知 / 重启横幅时让位。调试页 `?dev=network&proxy=ok|down|off`。前端接口 `api.proxyStatus / proxySettings / saveProxySettings / proxyExitRefresh`。内置内核档位在 P2 前禁用。

## 踩坑

- 网关转发 absolute-form 时 `http.request` 不能传 `agent: false`：Node 只在没有 agent 时才用 `createConnection`，`agent:false` 会新建 Agent 直接解析目标域名（直连泄露）。
- Windows 的 `process.env` 不区分大小写，`HTTPS_PROXY` 与 `https_proxy` 是同一个变量；子进程 env 是普通对象，要用 envDel 去掉各种大小写的旧值。
- 切换模式只影响之后启动的子进程的 TZ/JAVA/GIT 变量；代理变量指向固定网关端口，运行中的会话随网关即时生效。启用/关闭代理需要重启内置浏览器。
