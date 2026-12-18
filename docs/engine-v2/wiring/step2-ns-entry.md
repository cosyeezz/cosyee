# step2-ns-entry：Namespace 多路流隧道与宿主本地代理入口

本包新增：

- `server/src/egress/entry/`：协议常量/校验、paused 态精确读、宿主侧 Link 多路流隧道、每个 Namespace 的本地 HTTP/SOCKS5 代理入口、索引导出、测试与测试替身。
- `engine-host/egress-guest.ts`：guest 侧隧道处理器与默认拨号（同 netns 直连或 `nsenter` 桥接）。
- `engine-host/host.ts`：**唯一修改的已有文件**，只增加可选 `egressTunnel` 字段与一个注册点；不传时行为完全不变。
- `docs/engine-v2/wiring/step2-ns-entry.md`：本文件。

---

## 一、先查清的三项结论

### 1. Link 已经支持多路字节流，直接复用，不改已有消息语义

- `server/src/engine/transport/link.ts`
  - `MAX_STREAMS = 256`（第 12 行）；`openStream(name, meta)` 第 165-179 行；`onStream(name, cb)` 第 160-163 行；`acceptStream` 第 187-204 行；链路关闭时所有流 `stream.fail(TRANSPORT_LOST)`（第 72 行）。
  - `LinkStream extends Duplex`（`server/src/engine/transport/stream.ts`）：每流窗口 `WINDOW = 64 * 1024`（第 5 行），credit 流控/背压，`allowHalfOpen: true`，`_final` 发 `end`，reset 双向传播；销毁时非 `EngineFault` 错误统一变成 `CANCELLED/字节流已中止`（第 86-101 行）。
- `server/src/engine/transport/wire.ts`：`CHUNK_BYTES = 24 * 1024`（第 6 行）、`MAX_FRAME_BYTES = 16 * 1024 * 1024`（第 5 行），帧类型 `open/ready/data/credit/end/reset`。
- `server/src/engine/transport/channel.ts`：链路级缓冲上限 `maxBufferedFrames = 32768`、`maxBufferedBytes = 32 MiB`（第 108-109 行）。
- `server/src/vm/testkit.ts`：`memoryLink()`（`openStream` 用 `duplexPair`，无 Link 窗口）、`transportPair()`（真实 Link + 握手 + 流控）、`waitFor`。

结论：隧道不需要新建传输层或修改 Link 的帧语义，只新增 stream 名 `egress.namespace`，在流内做一字节 ack 确认与白名单校验。流控、背压、半关闭、reset 错误传播全部复用 Link 现有实现。

### 2. Namespace 内 mihomo 当前没有入站监听（本包不能改 gateway.ts，缺口必须后续补）

- `server/src/egress/gateway.ts:22-37` 的 `gatewayConfig` 目前只有 `tun.enable: true`、`allow-lan: false`、`mode: 'rule'`、规则 `MATCH,ONLY`，**没有任何 `mixed-port` / `port` / `socks-port` / `http` 入站配置**。因此当前 Namespace 内的 mihomo 只有 TUN，没有可被代理入口连接的本地回环入站。
- netns 由 `vmGateways.create()` 创建为 `/run/netns/ce-<24 位 hex>`（`gateway.ts:100,151-155`）；`GATEWAY` 脚本（`gateway.ts:41-98`）先 fork 并 `setns` 进入该 netns（第 55-59 行），建 `tun0` 与默认路由，再以 uid/gid 65534 启动 `mihomo`（第 83-87 行）。
- 后续必须：
  1. 在 `gatewayConfig` 增加 `mixed-port`（例如 `7890`，`allow-lan: false`，使监听落在目标 netns 的 `127.0.0.1`）。
  2. 在 `NamespaceNetwork` / 拓扑侧暴露 `namespaceId -> { netns, mixedPort }` 映射，供热线构造隧道白名单。
- 网络命名空间语义：`engine-host/sandbox.py:219-221` 用 `nsenter --net=/proc/self/fd/<net> -- setpriv ... bwrap` 启动 sandbox；`engine-host/host.ts` 进程因此**已在目标 Namespace netns 内**，可以直接连 `127.0.0.1:<mixed-port>`。VM 根 netns 中的 guest（例如不在此 netns 内的辅助进程）无法直接访问目标 netns 的 loopback，需要 `nsenter --net=<netns> -- ...` 进入后再连（与 `engine-host/sandbox.py:159,219,312` 的既有用法一致）；netns 路径沿用 `server/src/vm/sandbox.ts:217-219` 的严格校验。`engine-host/egress-guest.ts` 支持两种上游形态：省略 `netns` 时直连 `127.0.0.1`，提供 `netns` 时经 `nsenter` 子进程桥接。
- 本包入口不自行解析或连接任何目标地址：它只打开到白名单 `namespaceId` 对应 mihomo mixed 端口的隧道；失败一律返回 502 / SOCKS 失败码，绝不回退直连。若后续 gateway 未补 mixed-port，入口会在打开隧道后失败或无法得到 mihomo 应答，应作为接线前置条件处理。

### 3. mihomo 安装/升级链（只在文档记录，本包不处理）

- `server/src/egress/gateway.ts:48` 通过 `mihomo -v` 校验输出包含 `b'v1.19.35 '`；启动时 `PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin`（第 45 行），从 `PATH` 找 `mihomo`，配置经 `CLASH_CONFIG_STRING` base64 注入（第 83-86 行），uid/gid 65534，临时 HOME，管理 stdin 断开即退出。
- 仓库中没有面向新网关 mihomo 的自动安装/升级代码。现有线索：
  - `server/src/vm/vm.ts:44-50` 的 `provision` 只安装 `bubblewrap iproute2 nftables python3 python3-seccomp ripgrep git curl ca-certificates xz-utils`，**未安装 mihomo**，需要虚拟机镜像预装或后续补充安装步骤。
  - `server/src/egress/wsl.integration.test.ts:92` 的手动集成测试用 `gzip -dc >/usr/local/bin/mihomo && chmod 755` 注入固定版本，可作为实机验证参考。
  - 旧内置代理 `server/src/proxy/kernel/install.ts` 属于旧链路，不在本包处理。

---

## 二、本包文件与公共 API

| 文件 | 作用 |
| --- | --- |
| `server/src/egress/entry/protocol.ts` | 零运行时依赖的协议常量/类型/严格校验；可同时被 server 与 guest 打包 |
| `server/src/egress/entry/io.ts` | `readExact()`：暂停态精确读，不吞后续字节，支持 AbortSignal/超时/错误归一化 |
| `server/src/egress/entry/tunnel.ts` | 宿主侧 `createTunnelHost(link, opts)`：打开/跟踪/关闭 Link 流隧道 |
| `engine-host/egress-guest.ts` | guest 侧 `serveNamespaceTunnel(link, opts)` 与 `nsenterArgs()`；白名单、并发上限、默认拨号/nsenter 桥接 |
| `server/src/egress/entry/entry.ts` | 宿主侧 `createNamespaceEntries(opts)`：每个 Namespace 一个本地 HTTP/SOCKS5 代理入口 |
| `server/src/egress/entry/index.ts` | 公共导出与类型 |
| `server/src/egress/entry/testSupport.ts` | 测试用 fake mihomo、TCP echo server、带缓冲 socket 读取器 |
| `server/src/egress/entry/*.test.ts` | 隧道、入口、性能记录测试 |
| `engine-host/host.ts` | 唯一最小注册点：可选 `egressTunnel` |

### 宿主隧道 API（`tunnel.ts`）

```ts
const tunnel = createTunnelHost(link, { maxStreams?: 256, openTimeoutMs?: 10000, closeLink?: false });
const stream: Duplex = await tunnel.open({ namespaceId: 'ns-1' }, { signal });
tunnel.state();          // { state: 'up' | 'down', reason?: '隧道未连接' | '隧道已断开' | '隧道已关闭' }
tunnel.onState(cb);      // 返回取消订阅
tunnel.close();          // 终止活动流与打开中的流并解除监听；默认不关闭 Link
```

- `open()` 严格校验目标：只接受对象且唯一键为 `namespaceId`（格式 `/^[a-zA-Z0-9_-]{1,128}$/`）；带 `host`/`port` 等额外字段一律 `INVALID_ARGUMENT`。
- 只允许 Link `state === 'open'` 时打开；`opening + active >= maxStreams` 返回 `RATE_LIMITED`。
- 打开流程：`link.openStream('egress.namespace', { namespaceId })` → 精确读取 guest 发来的 1 字节 ack（必须为 `0x00`，不混入用户数据）→ 成功后才加入 active 并返回流。guest 拒绝/连不上会在 ack 前 reset，因此 `open()` 直接以对应 `EngineFault` 拒绝，不会产生半可用流。
- 链路进入非 open 状态（关闭/重连）时，所有活动流以 `TRANSPORT_LOST` 销毁并清理。
- 取消：`AbortSignal` 在 `openStream` 未 resolve 时会等 resolve 后立即销毁；读取 ack 期间取消/超时返回 `CANCELLED`/`TIMEOUT`。
- 收到非 `0x00` 的 ack 时，`open()` 以 `TRANSPORT_LOST/隧道确认帧无效` 拒绝，销毁该流并释放并发名额。
- `close()` 优先将 `state()` 置为 `down/隧道已关闭`，即使底层 Link 仍然打开。解除 Link 监听后，向订阅者发送一次最终状态并清空订阅，销毁活动流和等待 ack 的流（`CANCELLED/隧道已关闭`）。重复关闭或后续 Link 状态变化都不会再次通知。

### guest 隧道 API（`engine-host/egress-guest.ts`）

```ts
const stop = serveNamespaceTunnel(link, {
  namespaces: { 'ns-1': { host: '127.0.0.1', port: 7890 } } // 或带 netns 的 Map/Record
  // maxStreams?: 1..256, dial?: (upstream, signal) => Promise<Duplex>
});
```

- `namespaces` 是静态白名单：`namespaceId` 必须合法，每个上游只能是回环 `host: '127.0.0.1'`（缺省即回环）、端口 `1..65535`、可选 `netns` 路径（只接受 `/proc/<pid>/ns/net` 或 `/run/netns/<name>`，拒绝 `.`/`..`）。配置非法时立即抛 `INVALID_ARGUMENT`，拒绝启动。
- 流 meta 只接受 `{ namespaceId }`；未知 id、额外字段、非对象 meta 都直接 `destroy(fault('EGRESS_BLOCKED', '目标不在允许列表'))`，不拨号。
- 并发上限超出返回 `RATE_LIMITED`；拨号成功后才写入 ack `0x00`，随后双向 pipe。
- 错误传播：宿主流 reset/关闭 → abort 拨号并销毁 guest socket；guest socket error → 以 `EGRESS_BLOCKED/Namespace 网关连接失败` 销毁流；guest socket 正常关闭 → pipe 结束流，不丢宿主尚未读完的尾部数据（保留流直到自身 close）。
- 默认拨号：无 `netns` 时 `net.connect({ host: '127.0.0.1', port, allowHalfOpen: true })`；有 `netns` 时 `nsenter --net=<netns> -- <node> -e <bridge> 127.0.0.1 <port>`，子进程 stdin/stdout 作为字节流，stderr 等待 `OK\n` 就绪，超时 10s，结束/销毁时 kill 子进程。`nsenterArgs()` 可纯单测。

### 入口 API（`entry.ts`）

```ts
const entries = createNamespaceEntries({
  tunnel,                 // TunnelHost
  maxConnections: 256,    // 可选，每个入口允许 1 到 256 条连接
  handshakeTimeoutMs: 10_000, // 可选，客户端握手总时限
  vmInitTimeoutMs: 10_000,    // 可选，首次读取 VM 状态的时限
  vm?,                    // Pick<VmHost, 'status' | 'onState'>
  network?,               // Pick<NamespaceNetwork, 'state' | 'onState'>
  unavailable?,           // (namespaceId) => string | null | undefined
  onState?,               // (event: { namespaceId, status: 'up'|'down'|'error', reason? }) => void
});
const entry = await entries.namespaceEntry('ns-1');
entry.httpProxyUrl;       // http://<随机用户>:<随机密码>@127.0.0.1:<端口>
entry.socksUrl;           // socks5://<随机用户>:<随机密码>@127.0.0.1:<端口>
entry.state();            // { status, reason? }
entry.onState(cb);        // 订阅该入口状态
await entry.close();      // 幂等
await entries.close();    // 关闭所有入口、解绑全部监听
```

- 每个 Namespace 一个独立 `net.Server({ allowHalfOpen: true })`，只监听 `127.0.0.1:0`。首字节 `0x05` 走 SOCKS5，ASCII 大写字母 `A–Z` 走 HTTP。其余首字节（包括 SOCKS4 的 `0x04`）立即断开，不应答、不拨号。
- 重复 `namespaceEntry(id)` 复用同一入口对象。`entry.close()` 完成后从管理表移除，再次获取会创建新端口和凭据。非法 id 返回 `INVALID_ARGUMENT`。管理器开始关闭时取消 VM 初始化等待，在途和后续的合法请求都以 `CANCELLED/入口管理器已关闭` 拒绝。新建与复用路径交付句柄前都会复核关闭状态。
- 每个入口生成独立随机凭据：用户 `c` + 18 字节 base64url，密码 24 字节 base64url；比较使用长度检查 + `timingSafeEqual`；**凭据只存在于 URL 与内存，不写入任何日志、错误信息或状态事件**。入口转发 HTTP 请求到 mihomo 前会剥离 `Proxy-Authorization` 头，避免本地入口凭据进入 Namespace。

---

## 三、入口协议语义

### HTTP（CONNECT 与普通 HTTP）

1. 暂停态读到 `\r\n\r\n`（上限 64 KiB），保留头部之后的多余字节（普通 HTTP 请求体不会丢）。
2. 请求行要求 `METHOD target HTTP/1.0|1.1`，否则 400。
3. 校验 `Proxy-Authorization: Basic ...`（大小写不敏感）；缺失/错误返回 `407 Proxy Authentication Required` + `Proxy-Authenticate: Basic realm="cosyee-egress"`，直接关闭，不打开隧道。
4. 检查可用性（见下）；不可用返回 `502 Bad Gateway`，正文为简短中文原因，`Content-Length` + `Connection: close`，不拨号、不直连。
5. 可用时调用 `tunnel.open({ namespaceId })`。失败返回 502。隧道主动关闭时正文为“代理入口不可用：隧道已关闭”，入口保持 `down`。隧道仍为 `up` 时按 `EngineFault` 映射短原因并发出 `error` 事件。
6. 成功：剥离本地 `Proxy-Authorization` 后把**整条 HTTP 请求（含请求头与 leftover）**写入隧道，由 Namespace 内 mihomo 应答（CONNECT 的 `200 Connection Established`、普通 HTTP 的响应都由 mihomo 返回），入口双向 pipe。这样 mihomo 看到的仍是完整的代理请求，而不是裸字节。

### SOCKS5（RFC 1928 / RFC 1929）

1. greeting 必须包含方法 `0x02`（用户名/密码）；否则回 `[0x05, 0xff]` 并关闭，不拨号。选择 `[0x05, 0x02]`。
2. 读 RFC1929 认证帧（ver=1、ulen/user、plen/pass）；失败回 `[0x01, 0x01]` 并关闭，不拨号；成功回 `[0x01, 0x00]`。
3. 精确读取 CONNECT 请求帧（VER=5、CMD=1、RSV=0、ATYP 1/3/4 + addr + port）。ATYP=3 且域名长度为 0 时地址内容无效，沿用通用失败 REP `0x01`。未知 ATYP 用 `0x08`。非 CONNECT 命令（含 BIND、UDP ASSOCIATE）用 `0x07`。以上均由入口应答后关闭，不拨号。
4. 检查可用性。不可用时回 `[0x05, 0x01, 0x00, 0x01, 0,0,0,0, 0,0]` 并关闭，不拨号。
5. 可用则 `tunnel.open`；失败回 rep `0x01`。成功后向 mihomo 发送无认证握手 `[0x05, 0x01, 0x00]` 并精确读 2 字节确认 `[0x05, 0x00]`（失败回 rep `0x01`），再写入客户端原始 CONNECT 请求帧，随后双向 pipe；mihomo 的 SOCKS reply 与数据原样回客户端。

### 可用性判定顺序与原因

`availability(namespaceId)`：

1. 管理器已关闭 → `入口管理器已关闭`；入口关闭后请求 → `入口已关闭`。
2. 注入 `vm` 时立即订阅 `onState`，首次获取入口时调用 `status()`，并发创建共享一次初始化。状态事件优先于初始查询结果。仅 `running` 可用。`stopped`/`missing` 对应“虚拟机未运行”，`starting` 对应“虚拟机正在启动”，`installing` 对应“虚拟机未安装”，`unsupported` 对应“虚拟机不可用”，`fault` 对应“虚拟机故障”。
3. 注入的 `network`：`state(id) === 'ok'` 才可用；`idle`→`Namespace 已停止`；`blocked`→`Namespace 没有可用节点`；`applying`→`Namespace 正在切换出口`；`fault`→`Namespace 网关故障`。订阅 `onState(namespaceId, state)`，只刷新对应入口。
4. 没有 tunnel 或 tunnel 非 `up` 时使用 `隧道未连接`、`隧道已断开` 或 `隧道已关闭`。
5. `unavailable(namespaceId)` 返回非空字符串时使用它。

`NamespaceEntryEvent = { namespaceId, status: 'up' | 'down' | 'error', reason? }` 只在值变化时发送。入口创建时发一次初始状态，需在 `namespaceEntry()` 前订阅 `entries.onState`，之后可用 `state()` 读取当前值。VM、network 或 tunnel 变化会重新计算 up/down。隧道主动关闭时，等待打开或已建立的流被取消，入口保持 `down/隧道已关闭`。隧道可用但单次连接失败时触发 error，成功后回到 up。事件不含凭据、URL 或端口，入口自己的 `onState` 收到 `{ status, reason? }`。

关闭：`entry.close()` / `entries.close()` 幂等；销毁所有客户端 socket 与在途隧道流（`CANCELLED/入口已关闭`），关闭监听 server，解绑 VM/network/tunnel 监听；入口状态变为 `down/入口已关闭`。单入口关闭后可从管理器重建新入口。

### 资源上限

- Link：单链路 256 条并发流（`link.ts:12`），每流 64 KiB 窗口，chunk 24 KiB，单帧上限 16 MiB，链路缓冲上限 32768 帧 / 32 MiB。
- 隧道：`maxStreams` 默认 256（不得超过 256），打开超时 10s，ack 1 字节。
- `MAX_CONNECTIONS = 256`，`maxConnections` 可调低至 1。HTTP 请求头上限仍为 64 KiB。入口拒绝请求时写完失败应答即销毁 socket，无需等待客户端关闭写端。
- `HANDSHAKE_TIMEOUT_MS = 10_000`，可传 `handshakeTimeoutMs`。每条连接从接入起共用一个计时器，覆盖首字节、HTTP 请求头或 SOCKS5 的方法协商、认证和请求。分片和阶段切换都不续期。到期销毁 socket，关闭时释放名额。打开隧道前清除该计时器，等待 ack 和上游 SOCKS5 协商各用原有时限，后续数据转发没有握手时限。
- `VM_INIT_TIMEOUT_MS = 10_000`，可传 `vmInitTimeoutMs`。超时以 `TIMEOUT/虚拟机状态初始化超时` 拒绝（`retryable: true`），清除本次初始化，下一次获取可重试。`VmHost.status()` 不接受取消信号，超时或关闭后入口管理器停止等待并忽略迟到结果。普通查询异常沿用 `fault` 状态。
- 两个超时选项均以毫秒计，接受 1 到 2,147,483,647 的整数。无效超时或连接数在创建管理器时抛 `INVALID_ARGUMENT`。

---

## 四、接线方式

### 1. `engine-host/host.ts`（本包已完成的最小注册点）

`Launch` 增加可选字段：

```ts
egressTunnel?: { namespaceId: string; host?: string; port: number; netns?: string }[];
```

- 未提供该字段时：guest 代码虽因静态 import 被打包进 `host.mjs`，但不会调用 `serveNamespaceTunnel`、不会注册任何流处理器，行为与原来完全一致。
- 提供时：校验数组与非空对象、拒绝重复 `namespaceId`，把每项整理成 `MihomoUpstream` 后调用 `serveNamespaceTunnel(link, { namespaces })` 并压入 `cleanups`；配置非法时启动失败并走既有清理路径。
- 静态 import 让 esbuild 将 `egress-guest.ts` 打进既有 `host.mjs`（`bundleHost` 依赖清单包含 `engine-host/egress-guest.ts` 与 `server/src/egress/entry/protocol.ts`）。**没有修改 `server/src/vm/install.ts` 的固定部署文件列表**，也没有新增部署产物。

### 2. 后续网关/gateway 与 start.json 接线（本包未改）

1. `server/src/egress/gateway.ts`：给 `gatewayConfig` 增加 `mixed-port: 7890`（或配置项），保持 `allow-lan: false`，确认监听在 Namespace netns 内 `127.0.0.1`。
2. 让 Namespace 网络驱动暴露 `{ namespaceId, netns, mixedPort }` 映射；在需要为 sandbox 生成 `/start.json` 时（当前 `server/src/vm/sandbox.ts:250-256` 的 `start` 对象）补充 `egressTunnel` 白名单：
   - sandbox 的 host 进程已经由 `engine-host/sandbox.py:219` `nsenter --net` 进入 Namespace netns，条目可写 `{ namespaceId, host: '127.0.0.1', port: mixedPort }`（无需 `netns`，guest 直接拨号）。
   - 若宿主/辅助 guest 位于 VM 根 netns，则写 `{ namespaceId, host: '127.0.0.1', port: mixedPort, netns: '/run/netns/ce-...' }`，guest 使用 `nsenter` 桥接（目标 netns 路径必须来自受信任映射并符合 protocol 校验）。
   - 不要把用户提供的任意 `host`/`port` 写进白名单；`host` 只能是 `127.0.0.1`，目标端口来自网关配置。
3. 服务成员（账号/会话/浏览器出口等调用方）通过 `createNamespaceEntries({ tunnel, vm, network })` 创建入口管理器，按账号绑定的 `namespaceId` 取 `entry.httpProxyUrl` / `entry.socksUrl` 注入对应进程环境或浏览器代理设置；不要在调用方重新拼接端口或绕过入口直连。入口管理器需与 VM/网络生命周期一致地 `close()`。

### 3. 后续 CDP 桥如何复用这条隧道

后续浏览器 CDP 桥不需要重新造传输或控制面：

- 继续复用同一 Link 的多路字节流能力（`MAX_STREAMS=256`、每流 64 KiB 窗口/credit 背压、`allowHalfOpen` 半关闭、`reset` 双向错误传播、链路级 32 MiB 缓冲上限）。
- 两种接入方式均可：
  1. 新增专用流名（如 `egress.cdp`）并在 `protocol.ts` 增加对应的白名单目标类型（仍只从 meta 接收 `namespaceId` 等不透明标识，由 guest 静态白名单决定实际 CDP 回环端口），guest 侧复用 `serveNamespaceTunnel` 的校验/拨号/错误语义；
  2. 或按现有 `TUNNEL_STREAM` 协议扩展 target 类型（需要保持严格对象形状校验，绝不允许 meta 携带 host:port）。
- 宿主侧复用 `createTunnelHost` 相同的 open/ack/超时/断链清理模式；入口侧复用 `readExact` 做 CDP 握手帧。由于 CDP 端口在 Namespace/浏览器 netns 内，guest 白名单同样只允许回环监听地址，并通过 `netns` 字段或 `nsenter` 桥接访问，不允许直连任意目标。

---

## 五、实机验证步骤（未在本环境执行）

1. 确认镜像/测试虚拟机 `/usr/local/bin/mihomo -v` 包含 `v1.19.35 `（与 `gateway.ts:48` 一致）；若镜像未预装，按 `wsl.integration.test.ts:92` 的方式注入固定版本。
2. 按上文给 `gateway.ts` 加 `mixed-port`（建议 `7890`，`allow-lan: false`）并构造 `namespaceId -> { netns, mixedPort }` 映射；在 VM 内启动 Namespace 网络，确认目标 netns 中 `ss -ltnp` 看到 `127.0.0.1:7890`，且根 netns/其它 netns 不直接暴露该端口。
3. `npm run build:engine-host`，确认 `server/dist/engine-host/dependencies.json` 含 `engine-host/egress-guest.ts`、`server/src/egress/entry/protocol.ts`，且无禁止路径；把构建产物部署到 sandbox（不改变 install.ts 文件列表）。
4. 在 sandbox 的 `/start.json` 中加入 `egressTunnel: [{ namespaceId, port: 7890 }]`（若宿主不在目标 netns，再加 `netns: '/run/netns/ce-...'`），启动 sandbox/引擎宿主，确认 `host.mjs` 注册成功且无异常。
5. 在 host 侧创建 `createTunnelHost(link)` 与 `createNamespaceEntries({ tunnel, vm, network })`，取 `entry.httpProxyUrl` 和 `entry.socksUrl`：
   - HTTP：`curl -x "$HTTP_PROXY" https://<可控测试站点>`（以及 `curl -x "$HTTP_PROXY" -X CONNECT` 风格的 HTTPS 请求），确认出口流量走 Namespace TUN/代理，本地入口返回 200；再用错误/缺失凭据确认 407 且无 mihomo 连接。
   - SOCKS5：`curl --socks5-hostname "$SOCKS_URL" https://<可控测试站点>`（或 `curl -x "$SOCKS_URL"`），确认握手成功、流量经 Namespace 出口；用错凭据/无 0x02 方法确认拒绝。
6. 故障不直连：分别停止 Namespace 网络（`network.state=idle`）、停止 VM、断开 Link/隧道，确认 HTTP 返回 502 含对应短原因、SOCKS 返回非零 rep，抓包/连接计数确认目标 origin 与 mihomo 均无连接、没有直连回退。
7. 检查日志与状态事件：订阅 `entries.onState` / `entry.onState`，确认只有 `{ namespaceId, status, reason? }` / `{ status, reason? }`，不含用户名、密码、代理 URL、端口；抓取服务日志确认没有凭据输出。
8. 若使用根 netns + `netns` 字段：确认 guest 内 `nsenter` 可执行且能进入 `/run/netns/ce-...`，验证桥接子进程在流关闭/取消/宿主关闭时被 kill（检查无孤儿 node/nsenter）。若直接使用 sandbox host 同 netns 模式，则无需 nsenter。
9. 关闭 Namespace/账号时调用 `entry.close()` / `entries.close()`，确认端口释放、在途连接关闭、重开新入口端口和凭据变化、无遗留 mihomo/nsenter 连接。

---

## 六、未测项与风险

- **实机缺口**：本包按约束未修改 `gateway.ts`，因此 Namespace mihomo 的 `mixed-port` 尚不存在，真实 VM/WSL + mihomo + netns 链路未做端到端实机验证；当前测试用本地 `127.0.0.1:0` fake mihomo 与 `transportPair`/`memoryLink` 验证协议与隧道语义。
- **nsenter 路径未实机执行**：`dialThroughNetns`/`ChildBridge` 与 `nsenterArgs` 仅做参数/配置/协议单测；真实 `nsenter` 权限、target netns 路径、子进程退出与背压行为需按实机步骤验证（受测试约束未启 VM/不访问 WSL）。
- **mihomo 安装/升级链**：镜像预装版本与 `v1.19.35 ` 校验、以及未来自动安装/升级未在本包实现或验证。
- **HTTP 解析边界**：入口按单请求读取请求头并转发；同一客户端连接上的 pipelining/keep-alive 多请求依赖 mihomo 与双向 pipe 的行为，未专门做多请求复用测试；请求头限制 64 KiB，超出返回错误/关闭。
- **状态一致性**：入口的可用性来自注入的 `VmHost`/`NamespaceNetwork`/tunnel 状态；真实接线时这些状态源的更新顺序与网络切换时点未做联合压测。
- **已知备注（SOCKS5 检查顺序）**：BIND/UDP 同时带 ATYP=3 且 `len=0` 时，`len=0` 检查先命中并返回 `0x01` 而非 `0x07`；规范未规定优先级，保持现状不改。
- **性能数据落条件**：见下节，仅作记录不设硬门槛；低并发并发数较高时 RTT 受事件循环批量调度影响，extra 值可能为负（噪声范围内）。
- **Windows 与其他平台差异**：测试只在当前环境运行；`nsenter` 逻辑面向 Linux guest，未在 Linux 实机执行。

---

## 七、验证与性能记录

### 初版（5c38dc2a）

- 定向测试：`cd server && npx vitest run src/egress/entry src/vm/engine-host.test.ts` → 4 个测试文件、34 项通过、1 项跳过（`tunnel.test.ts` 11、`entry.test.ts` 8、`perf.test.ts` 1、`engine-host.test.ts` 14 通过 + 1 既有跳过）。
- 类型检查：`npx tsc -p server/tsconfig.json --noEmit` → 退出码 0、无输出；本包 `engine-host/egress-guest.ts`、`engine-host/host.ts`、`server/src/egress/entry/*` 零错误。
- `npm run build:engine-host` 成功：`server/dist/engine-host` 依赖清单 143 项，包含 `engine-host/egress-guest.ts`、`server/src/egress/entry/protocol.ts`，无禁止路径。
- 性能记录（`perf.test.ts`，memoryLink + 真实 localhost TCP echo，当前 Windows 测试环境；单流 16 MiB、chunk 64 KiB、write/drain 背压；100 并发流 × 5 轮 = 500 样本，payload 64 B；只记录不设门槛）：
  - 最终一轮吞吐约 128.7 MiB/s（124.3 ms / 16 MiB）；重复运行在约 105-172 MiB/s 间波动。
  - 最终一轮 RTT：tunnel p50 23.300 ms / p95 48.444 ms，直连 p50 24.554 ms / p95 48.236 ms，额外延迟 p50 -1.253 ms / p95 +0.208 ms（重复运行额外 p50 -1.25..+14.07 ms；受本机调度影响，只作记录）。
- 新增测试覆盖：关闭清理（host.close 终止活动流与打开中的流、解除监听；stopGuest 断开活动流并关闭上游）、单流背压时其它流不阻塞、HTTP 请求头超 64 KiB 直接关闭且不拨号。
- 变异自证（每处：备份并计算 sha256 → 改坏 → 定向测试失败 → 恢复 → sha256 与改前一致；定向测试为 `cd server && npx vitest run src/egress/entry/entry.test.ts` 或 `src/egress/entry/tunnel.test.ts`）：
  1. **凭据校验**：`entry.ts` 的 `sameBytes()` 恒真 → `entry.test.ts`「HTTP 缺/错凭据返回 407...」失败（`expected false to be true`）。
  2. **白名单**：`egress-guest.ts` 未知/非法 `namespaceId` 回退到首个白名单目标 → `tunnel.test.ts`「白名单拒绝未知 namespace...」失败（`dialed` 期望 0 实际 1）。
  3. **故障不直连**：`entry.ts` 的 HTTP 可用性失败分支临时直接连接请求目标 → `entry.test.ts`「Namespace 停止、VM 未运行、隧道断开...不直连」失败（origin 连接数期望 0 实际 1）。
  4. **隧道关闭清理**：`tunnel.ts` 的 `close()` 去掉销毁 opening/active 流 → `tunnel.test.ts`「隧道关闭清理...」失败（等待流错误超时）。
  5. **背压**：`egress-guest.ts` 把 `socket.pipe(stream)` 换成忽略 `write()` 返回值的 `data` 写入 → `tunnel.test.ts`「背压...」失败（`sent` 8388608 不小于 4194304 阈值）。
- 变异涉及文件的原始 sha256（每处恢复后一致）：
  - `engine-host/egress-guest.ts` `DA224452F0544C0C3496853D1D990F0C0B0678F394384C3CB181A301AE424157`
  - `server/src/egress/entry/entry.ts` `4255D184C2DFCD8FE9C11D9A3FDA4D3B2A3697EEAA4EFF7028C6A67DAA874A7A`
  - `server/src/egress/entry/tunnel.ts` `D080A33B7ADE22407DDF566B61C2A6B79D4CA1A7E1A5023DE2DB9A9FCFDD5296`

### 独立验收修复复测

Windows、Node 24.22.3、Vitest 2.1.9。使用临时 `COSYEE_HOME` 和 `COSYEE_PORT=0`，本包仅使用进程内 Link 和本地回环替身。未启动 VM、WSL 或真实 mihomo。

- `entry.test.ts` 21 项、`tunnel.test.ts` 12 项、`perf.test.ts` 1 项全部通过。握手测试覆盖无首字节、SOCKS4、半包、阶段切换不续期，以及 `maxConnections=1`、`handshakeTimeoutMs=250` 下的回收和数据传输。
- 附加 `engine-host.test.ts` 实测 15 项：14 项通过、1 项跳过（Windows 自动跳过 `serveWrappers`）；`listenLoopback 可在指定的回环地址监听`（`127.0.0.2`，238-261 行）实际运行并通过。
- `npx tsc -p server/tsconfig.json --noEmit` 和 `npm run typecheck` 均通过。`npm run build:engine-host` 成功，依赖清单共 143 项，包含 guest 和隧道协议文件，未发现禁止路径。

单独运行原 `perf.test.ts`，使用 memoryLink 和回环 TCP echo。单流 16 MiB、64 KiB 分块，按 write/drain 背压写入。100 并发流各往返 5 轮，每次 64 B，隧道和回环各 500 个样本。extra 为两组相同分位数之差。

| 测量 | 吞吐 MiB/s | extra p50（ms） | extra p95（ms） |
| --- | ---: | ---: | ---: |
| 独立验收区间 | 201–279 | 未提供 | +0.88 至 +2.83 |
| 本次修复前 | 327.9 | +0.783 | +1.355 |
| 本次修复后 | 334.9 | −0.198 | +2.318 |

修复后单流耗时 47.8 ms，隧道 p50/p95 为 10.947/16.254 ms，回环为 11.145/13.936 ms。吞吐高于验收区间，extra p95 在区间内，较同机修复前单次测量增加 0.963 ms。此测法测量已打开的流，未经过入口的 HTTP/SOCKS5 握手。单次差值受调度影响。

### 拒绝应答释放名额回归补测

`entry.test.ts` 新增用例「拒绝应答后不依赖客户端关闭写端即释放连接名额，后续连接可正常握手拨号」：`maxConnections=1`，首条连接以 407 被拒绝后保持写端打开，第二条连接正常完成 CONNECT 握手和回显。`entry.test.ts` 22 项、`tunnel.test.ts` 12 项、`perf.test.ts` 1 项全部通过；`npx tsc -p server/tsconfig.json --noEmit` 与 `npm run typecheck` 退出码均为 0。

### 修复变异验证

每行单独改动一处，运行对应 Vitest 测试并确认退出码为 1，随后按原始字节恢复并重新计算 SHA-256。表中 E、T 分别表示以下文件，每行恢复后的摘要均与该次改动前一致。

- E `server/src/egress/entry/entry.ts` `941F16D8450B38E4591F70BBB336EC60DFA0DA96E933A79E8F9E26DBEB922C21`
- T `server/src/egress/entry/tunnel.ts` `13234AD369F39D7F2482BBE3275EF17E13F6A8CD156CB37A252215FF4CB932EB`

| 问题 | 文件 | 临时改动 | 对应失败 |
| --- | --- | --- | --- |
| 1 | E | 去掉 ATYP=3 的零长度检查 | 空域名请求收到 `05 00`，预期 `05 01` |
| 2 | E | 所有非 SOCKS5 首字节走 HTTP | SOCKS4 首包等待断开超时 |
| 2 | E | 清空握手计时器回调 | 首字节及 HTTP、SOCKS5 半包等待断开超时 |
| 2 | E | 握手超时仅 `socket.end()`，不销毁连接 | 客户端保留写端时唯一名额未释放，新连接收到 ECONNRESET |
| 2 | E | 打开隧道前保留握手计时器 | 250 ms 时限到期后已建立的连接被关闭 |
| 3 | E | 超时后保留失败的 `vmInit` | 第二次获取入口仍被拒绝 |
| 3 | E | 删除 `close()` 中的 `cancelVmInit?.()` | 悬挂状态查询使关闭测试超过 1500 ms |
| 3 | E | 删除 `getHandle()` 中的管理器关闭检查 | 并发获取结果为 fulfilled，预期 rejected |
| 4 | T | `snapshot()` 忽略 `closed` | 关闭后仍为 up |
| 4 | E | 隧道失败统一按单流错误处理 | 在途请求 502 原因变成“请求已取消” |
| 5 | E | 删除 `command !== 0x01` 拦截分支 | BIND 和 UDP ASSOCIATE 两例都收到 `0x07`，但各拨号 1 次，预期 0 |
| 5 | T | 删除 `ack[0] !== TUNNEL_ACK` 校验 | `0xff` 被接受，打开返回 LinkStream，预期拒绝 |
| S6 | E | `rejectClient` 去掉 `destroy` 回调，改为 `socket.end(reply)` | 新用例「拒绝应答后不依赖客户端关闭写端即释放连接名额，后续连接可正常握手拨号」失败：`read ECONNRESET`（1 failed / 21 passed） |
