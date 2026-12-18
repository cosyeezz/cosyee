# I 组 · 出口与 Namespace 网络

## 当前进度 / 剩余事项

已实现 `server/src/egress/` 全部第 1 步代码与单元测试，类型检查本目录零错误。

- 存储与解析：`store.ts` 版本递增、单写锁、原子替换、完整校验、损坏阻止启动，并在持锁后只清理同目录符合标准 UUID 命名的 `network-topology.json.<uuid>.tmp` 旧数据临时文件（不碰 `.lock`/`.reclaim` 的临时文件）；`lock.ts` 提供可恢复的 JSON 写锁（锁只在单机内保证，不支持多台机器共享同一个 `COSYEE_HOME`；同 hostname 同 boot 且能确认持有进程已死的残留锁才经 `.reclaim` 守卫回收，守卫回收使用独立的 `.recovery` 恢复目录锁，损坏/不同 boot/不可判定/`damaged` 永不回收，正常获取后会在持有新锁期间顺带安全清理已确认死亡的恢复目录/守卫与死进程锁临时文件；非 Linux boot 用原始启动时刻估算值按 60 秒容差比较，同名主机在容差内可能被误判为同一次开机）；`nodes.ts` 节点协议/字段白名单、分享链接与 Clash YAML 解析、订阅下载限制、公开投影脱敏（URL 凭据同时匹配原始编码与解码两种形式，命中只替换命中片段为 `***`）、旧代理只读导入；`changes.ts` 覆盖全部拓扑操作的批量预览规划、共用登录态联动、锁定阻断和移动影响。
- 网络：`gateway.ts` 固定 mihomo v1.19.35 配置与 TUN FD 方案，`vmGateways` 经 VmHost 建/启/核验/删 netns，超时停止会终止进程并等待回收后再报错；`network.ts` 懒启动（快速路径复核网关引用与退出标记，避免崩溃竞态误复用）、核验阻断、换节点保留 netns 重连、测速临时 netns、VM 停止 `reset` 将已绑定 Namespace 标记为 fault、关闭清理。`NamespaceNetworks.attachBrowser` 生产实现（`network.ts`、`gateway.ts` 的 `verifyBrowser`）：只在浏览器身份 netns 建非持久 TUN 并挂到所属 Namespace 网关，核验 IPv6 关闭、只有 lo+TUN、默认路由唯一经 TUN，任何失败报可重试 `EGRESS_BLOCKED`、绝不回退直连；租约随 Namespace 停止/切换/重置/关闭联动关闭。
- 拓扑服务：`topology.ts` 实现 `TOPOLOGY_ROUTES` 的 view/preview/apply/test/vm，公开 view 不含密钥、订阅地址与旧配置秘密；预览令牌一次性、120 秒过期、最多 8 个；影响范围变化返回 409 + 最新 view + 新 impact（含新令牌），版本变化/令牌失效等返回 409 + 最新 view、无新 impact 需重新预览；账号与浏览器出口在无节点 Namespace 返回 `proxy/blocked`、网关故障或 VM 停止返回 `proxy/fault`，绝不回落 `direct`；应用按固定嵌套顺序经 `AccountGate.exclusive`，先停浏览器，再 `network.switch` + Kiro 迁移 + 提交，最后通知变更并合并推送；错误响应不回显请求或内部异常。
- Kiro：`kiro.ts` 实现 `KiroPool`（`KiroEndpoints`）：全宿主单写者 `kiro-instances/owner.lock`，每 Space 一个实例，启动前清洗代理字段（含 `direct`）并校验每账号恰好一组一条凭据，就绪后核对凭据表与端口；`transfer` 先停源/目标实例并等退出，再读取最后写回的凭据、校验唯一分组、原子移动、`publish` 后才提交；写入或提交失败回滚已写文件，回滚也失败写 `damaged:true` 与 `.damaged` 标记并永久保留锁。并发语义：`resolve` 捕获进入时的 `revision`，目标 Space 正在迁移或期间 `transfer` 改变了 `revision` 才返回可重试 `CONFLICT`；迁移期间新发起、针对无关 Space 的 `resolve` 会成功；`transfer` 进行中再次 `transfer` 返回 `CONFLICT`；`close` 在 `moving` 非空时返回 `CONFLICT`，否则关闭后 `resolve` 返回 `ENGINE_UNAVAILABLE`。
- 测试：`npx vitest run src/egress` 在 `F:/Cosyee-engine/server` 连续 3 轮通过 95 例、跳过 1 例（手动 WSL 集成测试）；`store.test.ts` 11、`lock.test.ts` 20、`nodes.test.ts` 14、`changes.test.ts` 8、`network.test.ts` 15、`kiro.test.ts` 14、`topology.test.ts` 13。锁测试含注入钩子的确定性交错（含 `afterRecoveryAcquired`）、跨 hostname/跨 boot 守卫不回收、持恢复目录锁重读守卫 nonce、staging/守卫临时文件清理、无锁/持锁正常获取清理死 owner 恢复目录/死亡守卫/死进程锁前缀标准 UUID `.tmp`（存活与无法判定现场保留）；变异 M7/M8/M13、去掉守卫内重读锁 nonce、release 去掉 nonce、恢复旧“移动/放回守卫”写法（30 轮 guard-reuse 压测残留 `.reclaim` 14 轮）及新增清理逻辑 M19/M20/M21 均被测试/压测捕获并按备份恢复（sha256 一致）。外部压力脚本 8 进程并发：plain/guard-dead/guard-reuse 各 100 轮均双成功 0、无成功 0、`.reclaim`/`.tmp`/`.recovery` 及 staging 残留 0；强杀持守卫进程 20 轮全部在守卫存在且原残留锁仍在时杀死，守卫全部回收、单成功 20、无残留、均可再次获取；强杀持恢复目录锁 D 进程 10 轮全部在 D 存在且 owner 为 victim 时杀死，单成功 10、无残留、均可再次获取。节点脱敏含 27 个常见节点名 × 4 个 URL 的误伤矩阵、敏感查询短值阈值和原始/解码双形式单测；性能无争用 acquire 中位 5.12ms（基线 5.03ms）、release 中位 1.01ms（基线 1.00ms），死 pid 残留锁回收 acquire 中位 18.77ms（基线 18.63ms）。
- 类型：在 `F:/Cosyee-engine` 执行 `npx tsc -p server/tsconfig.json --noEmit`，退出码 0、无任何输出，`server/src/egress` 与组外诊断均为 0 条（本轮未修改组外文件；此前记录的 `server/src/browser/vm/manager.ts` 8 条报错当前不再出现）。
- 真实 WSL2 隔离实验：复用已有发行版 `cosyee-engine-test-net-b033aebf-37e5-4cf3-9c0f-f68e207f9b90`（未新建发行版，未改 `Ubuntu-22.04`），用当前 `GATEWAY`/`gatewayConfig` 重新生成 `/opt/spike` 实验文件，运行 `python3 -I /opt/spike/network.py lab`（control/baseline/A/B 停节点/停网关/恢复/重启/switch 全部完成）及 `analyze.py`。`/var/tmp/spike-results/C.json`：`checks` 21 项全为 `true`，`nonNodePackets=0`，`wrong=0`；实验结束后已 `wsl --terminate` 该发行版。
- 剩余在第 2 步：真实 `KiroDriver`（启动 VM 内 kiro.rs）与实机验证、宿主 HTTP/WS 鉴权接线、真实 `VmHost`/`BrowserProfileLookup`/`EngineSessionLookup`/`AccountGate` 注入、契约新增项（见下）以及旧代理/旧 Kiro 单实例路径的替换与清理。macOS、真实订阅拉取和真实 kiro.rs 行为尚未实测（不支持多台机器共享 `COSYEE_HOME`）；近期修复未重跑真实 WSL 实验（仅用 fake 单测与多进程压测覆盖网关停止/网络重置/锁回收）。

## 交付物与接线

| 文件 | 职责 |
|---|---|
| `server/src/egress/store.ts` | `Configuration` 落盘到 `<home>/network-topology.json`；版本必须恰好 +1、经 `lock.ts` 获取 `network-topology.json.lock`、持锁后只清理同目录 `network-topology.json.<标准 UUID>.tmp` 旧数据残留（不删除 `.lock`/`.reclaim` 临时文件与无关文件）、先写临时文件再在 `around` 内 rename；读取/校验失败抛 `EGRESS_BLOCKED`，绝不当作空拓扑。 |
| `server/src/egress/lock.ts` | JSON 写锁协议：`{pid, startedAt, host, boot, nonce, kind, damaged?}`，临时文件 + `link` 原子发布（`link` 遇 ENOENT 视为失败返回 false）；锁只在单机内保证，不支持多台机器共享同一个 `COSYEE_HOME`，同名主机在 boot 容差内可能被误判为同一次开机。仅同 hostname 同 boot、内容完整未损坏且能确认持有进程已死（ESRCH 或启动时间不匹配）的残留锁才先以 `link` 独占创建 `.reclaim` 守卫（字段结构与锁记录相同，`nonce` 始终是独立新生成的 UUID），持守卫重读锁文件、确认 nonce 仍等于判定残留时的 nonce 才精确 unlink 残留锁，再用 `link` 独占发布自己的锁，最后核对守卫 nonce/kind 后释放；不移动、不放回锁文件或守卫，`release` 也只在核对自身 nonce/kind 且未损坏后精确 `unlink` 自己的锁；守卫只在持有者确认死亡时才回收。回收旧守卫必须先取得恢复目录锁 `D = <guardFile>.recovery`：在唯一 staging 目录 `D+'.stage-'+uuid` 写入 `owner-<sha256(nonce) 前 32 位>`（内容为独立 `LockRecord`）后 `rename(stage, D)` 原子发布；rename 失败时读 D，空目录 rmdir 后重试（兼容 Windows 不能 rename 覆盖已有目录与 POSIX 替换空目录语义），单个 owner 校验记录完整、未 damaged、kind/hostname/同 boot 且文件名等于 `owner-<sha256(owner.nonce) 前 32 位>` 后 probeProcess，存活/未知/不同 hostname/不同 boot/损坏/文件名不符 → held，确认死亡才 unlink 该精确 owner 路径并尝试 rmdir(D)（新 owner 占住时 ENOTEMPTY 失败，新锁安全），随后重试。持有 D 后重读当前守卫：ENOENT 直接创建自己的守卫；记录无效/损坏/kind 不符/不同 hostname/不同 boot → held；nonce 不等于判定残留时看到的 nonce（已被换成新守卫）→ 不删除，held；仍相等才 unlink 守卫、清理该守卫前缀 `<guardFile>.<标准 UUID>.tmp`，再用 `createExclusive` 发布自己的守卫；finally 核对 owner nonce 后删 owner 文件、rmdir(D) 并 rm 自己的 staging 目录。回收旧守卫前清理确认 owner 已死的遗留 staging 目录（无 owner 或 owner 不可判定的保留）。正常 `acquireLock` 成功（含快速路径与经守卫回收路径）在持有新锁期间顺带清理同前缀遗留物：对 `D = <guardFile>.recovery` 仅在通过恢复目录协议确认 owner 已死时回收；对 `.reclaim` 守卫仅在确认原持有者已死、取得 D 并重读守卫 nonce 相同后精确 unlink；对 `<lockFile>.<标准 UUID>.tmp` 仅在内容为合法 `LockRecord`、kind/hostname/同 boot 匹配且确认持有进程已死或 pid 复用后删除；存活、未知、损坏、跨机或无法判定的现场一律保留，清理失败不影响已取得的锁。boot：Linux 用 `boot_id`，macOS 优先 `sysctl -n kern.boottime`，其他平台记录原始估算启动时刻（毫秒）并按 60 秒容差比较同一 boot。不可判定、损坏、`damaged` 锁一律拒绝；`markDamaged` 写锁内标记和独立 `.damaged` 标记。残余风险：同名主机在 60 秒 boot 容差内可能被误判为同一次开机（仍由 pid 存活/启动时间兜底）；进程在 staging 写入 owner 文件前被强杀会留下无 owner 的空 staging 目录，无法确认死亡只能保留；锁临时文件内容损坏/截断或无法确认持有者死亡时保留；D 中 owner 损坏/不可判定、跨 boot 或含额外条目时返回 held 需人工清理。 |
| `server/src/egress/nodes.ts` | `proxySpec` 白名单与 32 KiB 上限、`parseNodes` 4 MiB 正文/4096 节点上限、`manualNode`、`publicNode`/`publicSubscription` 公开投影；`containsSecret`/`redact` 递归检查嵌套字段，URL 对每个凭据片段同时收集原始编码与解码两种形式，查询串从 URL 原文解析键值对后解码判断（键解码后匹配敏感键）；username/password 与 hash 片段仅长度 ≥ 6（不过滤常见结构词）、路径段与非敏感查询值长度 ≥ 6 且非常见结构词、敏感查询键（token/key/password/secret/uuid/auth/sub 等）的值长度 ≥ 3（不过滤常见结构词）才当凭据（短值不脱敏是有意取舍，避免误伤短名称）；命中时只把命中片段替换为 `***`，不把整名换成协议/订阅名；`downloadSubscription` 禁止跳转、15 秒超时、流式大小上限、用量头；`legacySource(home, vault?)` 只读旧 `proxy/settings.json` 与 `proxy/subscriptions.json`（或注入的 vault `get`），不删改原文件。 |
| `server/src/egress/changes.ts` | `plan` 处理 namespace/node/subscription/legacy/bind 全部操作；`loginId` 共用登录态成员一起移动并标 `linked`；锁定成员阻断；删除节点/订阅缺替换或替换独占校验；未知成员、坏 id、拆分共用登录态报错。 |
| `server/src/egress/gateway.ts` | `gatewayConfig` 只带一个白名单代理出站；`GATEWAY` 在 netns 内建 TUN 并把 FD 交给宿主 mihomo（v1.19.35、gVisor、MTU 1500、关闭自动路由、非持久 TUN、管理断开即退出）；`vmGateways(vm)` 用 `VmHost` 建/启/核验/删除 netns；`stop` 超时会终止子进程（`proc.stop`/`child.kill`）并等待退出回收后才抛超时错误。 |
| `server/src/egress/network.ts` | `NamespaceNetworks` 懒启动 `ensure`（复用前复核 gateway 引用、退出标记与状态）、`state`/`onState`、`switch` 暂停并重建变更空间、临时 netns `test`、VM 停止 `reset`（清句柄，将配置中已绑定的 Namespace 置为 fault 并通知直到重新 ensure）、`close`、`changedSpaces`。 |
| `server/src/egress/kiro.ts` | `KiroPool`/`KiroEndpoints`/`KiroEndpoint` 单写者实例管理与迁移（启动前清理 `proxyUrl`/`proxyUsername`/`proxyPassword`/`proxyTemporaryDirect`/`direct`；`owner.lock` 走 `lock.ts` 回收规则，`damaged` 锁永久保留），以及待真实实现的 `KiroDriver` 接口。 |
| `server/src/egress/topology.ts` | `TopologyService.open`、`view`、`preview`/`apply`、`test`、`handle`、`changed`、`invalidateLegacy`、`close`；构造时创建 `NamespaceNetworks` 和只读 `bindings`/`browserEgress`。 |
| `server/src/egress/*.test.ts` | 上述模块单元测试（含 `lock.test.ts` 的守卫回收、恢复目录锁与 staging 清理、跨 hostname/跨 boot 守卫不回收、持恢复目录锁重读守卫 nonce、确定性交错（`afterStaleDecision`/`afterGuardStaleDecision`/`afterGuardAcquired`/`afterRecoveryAcquired`）、release/回收 nonce、正常获取清理死 owner 的 D/死亡守卫/锁前缀标准 UUID `.tmp`（含存活与损坏现场保留）、boot 容差测试，`store.test.ts` 的精确 UUID `.tmp` 清理，以及 `nodes.test.ts` 的 27×4 误伤矩阵、敏感查询短值阈值和原始/解码双形式脱敏）；`wsl.integration.test.ts` 保留为手动 WSL2 实验（默认跳过）。 |

### 第 2 步接线方式

1. **构造与生命周期**：宿主启动时在监听 HTTP 前 `await TopologyService.open(options)`。`open` 抛 `EGRESS_BLOCKED` 时必须阻止启动或禁用相关功能，不能回落为空拓扑或直连。`options` 必须注入真实 `machine`、`home`、`accounts()`、`sessions`、`browsers`、`gate`、`vm`、`subscriptionFetch`，以及（有 VM 时）`gateways`/`kiro`/`push`。服务关闭时 `await topology.close()`（先清 preview、关 kiro、关网络；正常停机时不要让 `close` 与正在进行的迁移并发，否则会得到可重试 `CONFLICT`）。
2. **HTTP 路由**：把 `TOPOLOGY_ROUTES` 的五个路径接到现有已鉴权 HTTP 层，调用 `topology.handle(method, path, body)` 并原样返回 `{ status, body }`。路径映射：`GET /api/engine/topology` → view；`POST .../preview`、`.../apply`、`.../test`、`POST /api/engine/vm`。路由本身必须鉴权；`handle` 不负责鉴权、请求体大小限制和 CSRF。未知路径/方法返回 400。
3. **推送**：`push: ({ t: 'engine.topology', view }) => broadcast(...)`；`TopologyService` 在配置提交、账号/浏览器绑定变化、VM 状态/进度变化、测速状态变化和 `changed()` 时合并微任务推送整份 view。接线需把该帧加入 `ServerMsg`（见契约问题）。
4. **A 组（含循环依赖与变更通知）**：
   - 构造顺序建议：先定义 `let registry!: EngineRegistry` 和惰性 `sessions: EngineSessionLookup`（`byAccounts(refs)` 转发到 `registry.byAccounts(refs)`，仅在拓扑真正预览/应用时才被调用；若此时 registry 尚未就绪则返回 `[]` 或抛可诊断错误，不能在 `TopologyService.open` 期间解引用未初始化变量），再 `TopologyService.open({ machine, home, accounts, sessions, browsers, gate, vm, ... })` 完成，然后 `registry = createEngineRegistry({ ... })`。`TopologyService` 构造时只订阅 `vm.onState`/`browsers.onChange` 并创建只读 `bindings`/`browserEgress`，不会在 `open` 内调用 `sessions`。
   - 注入 registry 的完整选项：`machine: topology.machine`（或拓扑实际使用的同一 `machine` 名）、`database`、`resources`、`spawn`、`callTool`、`api`、`log`、`bindings: topology.bindings`、`sandbox: { host: sandboxHost, paths: vmPaths, network: topology.network, ...(connect ? { connect } : {}) }`、`gate`（与传给 `TopologyService.open` 的必须是同一个 `AccountGate` 实例）。`topology.network` 必须放进 sandbox/Placement 的网络依赖，否则 A 组无法按绑定 ensure/隔离；Placement 以 `bindings.info` 判定出口：直连为 `direct/ok`，无节点 Namespace 为 `proxy/blocked`，网关故障或 VM 停止为 `proxy/fault`，blocked/fault 时不得回退直连（A1 已按该语义阻断并展示原因）。
   - `EngineSessionLookup` 直接由 registry 实现：`byAccounts` 按 `machine + type + accountId` 精确匹配、只返回非临时且处于占用中的会话（用于预览影响与 `AccountGate.exclusive` 排空）；拓扑关闭时不会泄漏会话引用。`browsers` 注入 K 组 `BrowserProfileLookup`（`list/byProfiles/stop/onChange`）。
   - 通知：`TopologyService` 已订阅 `vm.onState` 与 `browsers.onChange`，接线还需在账号目录变化（账号适配器 watch/登录列表更新）和 registry 会话变化（`registry.watch(() => topology.changed())` 或等价事件，包括启动/停止/占用状态变化）时调用 `topology.changed()`；`changed()` 已做微任务合并并推送整份 view，无需额外重复推送。`topology.bindings.onChange`/`browserEgress.onChange` 分别通知受影响账号与浏览器，`bindings.onChange` 应转发给 registry 的 Placement 以更新会话出口，K 组订阅 `browserEgress.onChange`。
   - 锁与关闭：A 组 `gate.exclusive`、拓扑应用与重登必须共用同一个 `gate`；正常停机先停止新会话/接收请求，再按构造的逆序关闭（registry 停止会话、`topology.close()` 清预览/关 Kiro/关网络），不要在迁移进行中并发调用 `topology.close()`（会得到可重试 `CONFLICT`）。
5. **H/K 组**：`VmHost` 提供 status/ensure/exec/spawn/stop/onState；`vmGateways` 默认使用它。K 组注入 `BrowserProfileLookup`（list/byProfiles/stop/onChange）并只读 `browserEgress`。浏览器专属网络已由 `NamespaceNetwork.attachBrowser`（I 组生产实现，见下）提供；`SandboxHost.openBrowser` 已完成（提交 55b91f8e，补测试待复验）。
6. **B/D 组（Kiro）**：`topology` 的 `kiro` 目前注入具体 `KiroPool`。建议构造顺序：先定义惰性转发网络和 `locate` 闭包，再 `TopologyService.open`，避免循环：
   ```ts
   let topology!: TopologyService;
   const pool = new KiroPool(home, driver, {
     ensure: id => topology.network.ensure(id),
     state: id => topology.network.state(id),
     onState: cb => topology.network.onState(cb),
   }, async account => ({
     id: await kiroGroupOf(account),          // 由 D/B 提供该账号在 kiro.rs 的分组 ID
     namespaceId: topology.bindings.namespaceOf(account),
   }));
   topology = await TopologyService.open({ /* ... */ kiro: pool });
   ```
   `open` 失败时不要继续使用 `pool`；若已创建则 `pool.close()`（未 resolve 前不会占用 `owner.lock`）。每个账号通过 `KiroEndpoints.resolve(account)` 在 `AccountGate` 占用期内取地址，绝不把地址写进长期配置或跨出口缓存；地址在迁移后失效，重取即可（目标 Space 正在迁移或调用开始后发生 `transfer` 时返回可重试 `CONFLICT`；迁移期间新发起且不涉及该 Space 的 `resolve` 可以成功）。B/D 的登录、换登、删除、额度、模型、Kiro CLI 短期令牌导出都必须经同账号实例，并维持每账号恰好一组一条凭据；重登期间旧实例/旧凭据清理失败时不得让该账号进入可用状态。Kiro CLI 子进程与 kiro.rs 必须在同一出网边界（CLI 侧仍待实机验证）。
7. **旧代理/Vault**：`legacySource(home, { get(id) })` 只调用注入的 `VaultService.get`，不会调用会迁移删除原文件的 `attachVault`；无 vault 时才读本地 `proxy/subscriptions.json`。旧代理原文件保持不动，导入后的订阅保留 `legacyId` 只作为内部标识（不投影给前端）。
8. **VM 操作**：`POST /api/engine/vm` 的 `install`/`start` 调 `vm.ensure({ onProgress: () => topology.changed() })`，`stop` 调 `vm.stop()`；`TopologyService` 自己订阅 `vm.onState`，停止/缺失会 `network.reset()` 并推送。该路由独立于预览令牌（见契约问题，若产品要求纳入预览需主代理扩展契约）。

### 替换旧入口

| 旧入口 | 接线后 |
|---|---|
| `server/src/proxy/service.ts`、`proxy/gateway.ts`、`proxy/kernel/*`、`proxy/settings.ts`、`proxy/upstream.ts`、`proxy/secrets.ts` 等全局单网关/系统代理路径 | 由 `TopologyService` + `NamespaceNetworks` + `gateway.ts` 的每 Namespace netns/mihomo 替代；订阅解析器已迁到 `server/src/egress/subscription.ts`（01782f19），`nodes.ts` 与旧 `proxy/kernel/*` 都从新位置导入，旧代理子系统其余部分待其全部消费者迁出后删除。 |
| `server/src/kiro/proxy.ts`（单 kiro.rs 进程、单 `service/` 目录、统一改写账号 Base URL）、`server/src/kiro/index.ts`、`server/src/kiro/service-admin.ts`、`server/src/kiro/accessToken.ts` 中的单实例假设 | 由 `KiroPool` + 真实 `KiroDriver` 替代：每 Namespace 一实例、按账号定位实例和凭据组；B/D 通过 `KiroEndpoints.resolve(account)` 取地址。旧登录/管理员/令牌桥的接口可以保留但内部实现必须按账号走池，不能继续写全局 `proxyUrl`/统一 Base URL。 |
| `web/src/ui/evolve/NetworkTopology.tsx`（旧 iframe 壳）与 `network-topology.html` 演示页 | J 组已用 `web/src/ui/evolve/topology/NetworkTopology.tsx` 替换并接入 `EvolvePanel.tsx` / `dev/network.tsx`，旧 iframe 壳与旧 `Routes`/`Editors`/`topology.css`/`host.svg` 已删；`network-topology.html` 暂留对照，第 2 步清理（详见 J.md）。本组只提供 `TOPOLOGY_ROUTES` 与 `engine.topology` 推送。 |
| 旧代理设置中的节点/订阅 | 通过 `legacy.import` 只读导入到新存储；原文件保留，直到主代理决定迁移策略。 |

### 目录外依赖

| import | 用途 / 第 2 步处理 |
|---|---|
| `@cosyee/shared` | 拓扑/账号/网络/引擎状态与错误类型；保留。 |
| `../engine/contract.js`（`EngineFault`、`fault`、`AccountGate`、`EgressBindings`、`EngineSessionLookup`、`BrowserProfileLookup`、`VmHost`、`NamespaceNetwork`、`DriverProcess` 等） | 允许的第三层接口；保留。若主代理按提议把 `KiroEndpoints` 移入契约，`kiro.ts` 改为从该文件导入，删除本组重复定义。 |
| `yaml` | 解析用户粘贴的 Clash 节点 YAML；保留（已有依赖）。 |
| 无（已内迁 `./subscription.ts`） | 订阅解析格式已从 `../proxy/kernel/subscription.js` 原样迁入 `server/src/egress/subscription.ts`（01782f19），`nodes.ts` 与旧内核都从新位置导入，不再依赖 `server/src/proxy/`。 |
| Node 内置 `node:crypto`、`node:fs/promises`、`node:net`、`node:path`、`node:events`、`node:os`、`node:child_process` | 哈希/文件存储/IP 校验/路径/等待流事件；`lock.ts` 用 `node:os` 取 hostname/uptime；Linux 读 `/proc/sys/kernel/random/boot_id`、`/proc/stat`、`/proc/<pid>/stat` 使用的是 `node:fs/promises`，`node:child_process` 只用于 Windows（PowerShell `Get-Process` 查询其他存活进程启动时间）和 macOS（`ps` 查询启动时间、`sysctl -n kern.boottime`）；查询失败按不可判定持有，不用于启动网关；保留。 |
| `vitest`（测试文件）与 Node 测试内置模块 `node:child_process`、`node:crypto`、`node:fs`、`node:fs/promises`、`node:os`、`node:path`、`node:stream`、`node:url` | 单元测试与手动 WSL 集成测试（`node:stream` 用于网关停止的 fake 进程，`wsl.integration.test.ts` 用 `node:child_process`/`node:fs`/`node:url`）；保留。 |

## KiroDriver 待实现要求（真实 kiro.rs）

`kiro.ts` 定义的是驱动边界，不是真实实现。第 2 步实现必须满足：

- **一 Space 一实例**：每个 Namespace（含直连空间 `namespaceId: null`）最多一个 kiro.rs 实例；同一账号的 Claude 与 Kiro CLI 共享该实例、凭据组和凭据 ID。每账号恰好一组、组内恰好一条凭据（`credentialMap` 也会拒绝无组、多组、重复组、重复 ID 和异常字段）。
- **启动位置与隔离**：Namespace 非空时在对应 netns 内启动 kiro.rs（由宿主在 VM 中以 `nsenter --net=<netns>` 等方式进入），监听 `127.0.0.1` 随机空闲端口，只把端口和就绪后的凭据表交给 `ready()`；直连空间按其实际运行位置启动但不走任何代理出口。启动环境清除继承的代理环境变量（`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 等），不继承宿主代理发现；只保留受控最小环境。
- **关闭直连与轮换**：`clean()` 已在启动/迁移前删除凭据里的 `proxyUrl`、`proxyUsername`、`proxyPassword`、`proxyTemporaryDirect`、`direct` 等代理字段；真实 `KiroDriver` 生成/传入 kiro.rs 配置时仍须关闭账号级自动轮换和直连回退（`proxyAutoRotateEnabled=false`、`proxyDirectFallbackEnabled=false`），账号级出口固定由 Namespace 网络边界保证（不依赖单个 `proxyUrl` 字段）。网关/节点故障时不能回落直连，上游错误应导致 `EGRESS_BLOCKED` 或引擎不可用。
- **目录与端口映射**：`spec.directory` 是 `KiroPool` 管理的宿主目录（`<home>/kiro-instances/<sha256(namespaceId 或 direct)>`），驱动需把该目录映射给 kiro.rs 所在 guest（如经 VM 共享挂载/路径转换），使宿主 `KiroPool` 与 guest 看到同一份 `credentials.json`；端口需按架构约束映射到账号调用方可用的宿主回环地址（VM 内回环/桥接按 H 组约定，不能对局域网/根网络开放 TCP）。`ready()` 必须在服务真实监听且凭据表已加载后返回，退出时 `process.exited` 必须可靠 resolve。
- **写者与退出**：任何实例在 `KiroPool.transfer` 迁移前必须先被 `process.stop()` 并等 `exited`，确保最后一次刷新已落盘；驱动不得自己并发重启同一 Space 实例，也不得自行改凭据文件。凭据目录写入统一由 `KiroPool` 的 `replaceJson`（临时文件 + rename、0600）负责；启动前清洗旧代理字段。`owner.lock` 使用 `lock.ts` 的 JSON 锁协议：锁只在单机内保证，不支持共享同一个 `COSYEE_HOME`，同名主机在 60 秒 boot 容差内可能被误判为同一次开机；仅同 hostname 同 boot、内容完整未损坏且能确认原持有进程已死（pid 不存在或启动时间不匹配）的残留锁可在持有 `.reclaim` 守卫（独立新 nonce，字段结构同锁记录，旧守卫经 `.recovery` 恢复目录锁回收）并复核 nonce 后回收；不同 hostname/不同 boot、损坏/旧空文件、权限不足无法探测的锁不回收并返回可重试 `CONFLICT`；`transfer` 回滚失败写 `damaged:true` 与 `.damaged` 标记，之后永远保留锁并返回 `ENGINE_UNAVAILABLE`，需人工修复。`TopologyStore.write` 使用同一套回收规则，锁被占用/损坏统一返回 `CONFLICT`。
- **错误映射**：凭据缺失/损坏/分组异常/服务就绪后凭据表与文件不一致 → `ACCOUNT_UNAVAILABLE`；Space 出口无节点、网关故障或 `NamespaceNetwork.ensure` 失败/断开 → `EGRESS_BLOCKED`；启停/交接/损坏 → `ENGINE_UNAVAILABLE`；迁移交接中或另一个宿主写入者占用 → `retryable CONFLICT`。`resolve` 不返回任何凭据明文/令牌/URL，只返回 `{ namespaceId, baseUrl, group, credentialId }`。
- **实机验证点**：真实 kiro.rs 在 namespaces 内推理/刷新/登录/额度/模型请求的抓包与停网关/停节点不直连；迁移中途退出/写入失败恢复；重登窗口只有同组一条凭据；Kiro CLI 的 ACP 令牌和推理出网边界；宿主机与 VM 端口/目录映射。

## 契约问题 / 缺口清单

1. **`KiroEndpoints` 尚未进入主契约**：目前 `KiroEndpoint` 定义在 `server/src/egress/kiro.ts:14-19`、`KiroEndpoints` 定义在 `server/src/egress/kiro.ts:22-24`，B/D 不能从 `server/src/engine/contract.ts` 导入。建议主代理在 `contract.ts` 增加（并与 `shared` 的 `AccountRef` 配套）：
   ```ts
   export interface KiroEndpoint {
     /** 账号当前所在 Namespace；null 表示直连位置 */
     namespaceId: string | null;
     /** 账号所在位置可见的 kiro.rs 回环地址 */
     baseUrl: string;
     /** 该账号独占的 kiro.rs 分组 ID */
     group: string;
     /** 该分组唯一凭据 ID */
     credentialId: number;
   }

   export interface KiroEndpoints {
     /** 仅在账号 AccountGate 占用期内使用；可能按需启动所属 Namespace 实例；每次按当前位置刷新 */
     resolve(account: AccountRef): Promise<KiroEndpoint>;
   }
   ```
   语义：`resolve` 可能触发实例启动和网络 `ensure`；返回地址不得跨迁移/出口切换缓存；不返回凭据；调用方须在 `AccountGate.enter`/`exclusive` 占用内使用，迁移后重新调用。并发语义按实现：`resolve` 进入时捕获 `revision`，只有目标 Space 在 `moving` 中或 `transfer` 改变了 `revision` 时抛可重试 `CONFLICT`；迁移期间新发起、针对无关 Space 的 `resolve` 会成功；`close()` 后或关闭中 `resolve` 返回 `ENGINE_UNAVAILABLE`，`transfer` 进行中再次 `transfer` 返回 `CONFLICT`，`close()` 在迁移中调用返回 `CONFLICT`。错误码：`ACCOUNT_UNAVAILABLE`（凭据文件缺失/损坏/分组不唯一/组缺失/服务就绪后凭据表不一致）、`EGRESS_BLOCKED`（Namespace 无节点、网关故障、出口断开）、`ENGINE_UNAVAILABLE`（池关闭/损坏/`damaged` 锁/实例启停或交接失败）、`CONFLICT`（retryable，目标 Space 迁移中/调用后发生迁移/另一宿主写入者占用或损坏锁以外的残留锁）。B/D 需把 `TopologyAccount.kiroId` 对应的分组 ID 提供给 `locate`；若接线暂时无法提供，真实账号迁移不会被识别。
2. **`TopologyAccount` 是 I 组局部形状**：它扩展 `EngineAccountInfo`，另需 `groupLabel`、`icon?`、`locked?`、`kiroId?`。`EngineAccountInfo` 目前只有 `group` 等字段；第 2 步账号目录提供方必须补齐这些字段（或主代理把它们加入共享/契约），否则页面缺少分组名/图标/锁定原因，且 Kiro 迁移无法触发。
3. **K 组浏览器网络入口（已补契约与实现）**：契约已在 `server/src/engine/contract.ts` 增加可选 `NamespaceNetwork.attachBrowser`；K 组在 `server/src/browser/vm/network.ts:7-12` 的局部 `BrowserNetwork` 用 `NonNullable` 保持必填：
   ```ts
   interface BrowserNetwork extends NamespaceNetwork {
     attachBrowser(spec: { key: string; namespaceId: string; netns: string; parentNetns: string; allowDirect: false }):
       Promise<{ verified: boolean; close(): Promise<void> }>;
   }
   ```
   I 组已生产实现该入口（`server/src/egress/network.ts` 的 `NamespaceNetworks.attachBrowser` + `gateway.ts` 的 `vmGateways.verifyBrowser`，01782f19）：只在身份 netns 建 TUN，核验 IPv6 关闭、只有 lo+TUN、默认路由唯一经 TUN，任何失败报可重试 `EGRESS_BLOCKED`、绝不回退直连，随 Namespace 停止/切换/重置/关闭联动；K 组单测仍用 fake 覆盖，生产接线待后续。`openBrowser` 属 H 组 `SandboxHost`，已完成（提交 55b91f8e，补测试待复验）。
4. **WebSocket 推送帧已入 `ServerMsg`**：`shared/src/protocol.ts` 的 `ServerMsg` 已包含 `{ t: 'engine.topology'; view }`，J 组 `topology.ts` 已直接使用 `ServerMsg` 监听、不再维护局部 `Push` 类型（J.md 已记录）。
5. **独立 VM 路由**：`POST /api/engine/vm` 不经过预览令牌，`install`/`start`/`stop` 可能停止会话但契约没有 VM 影响模型；J 组页面已按独立确认实现，如果产品要求将 VM 操作纳入影响预览，需要扩展 `TopologyChange`/`TopologyImpact` 和令牌语义。
6. **`KiroPool` 注入类型**：`TopologyOptions.kiro?: KiroPool` 目前是具体类而非契约接口，第 2 步可直接用真实 `KiroDriver` 构造；若跨进程或测试需替换实现，可改用 `KiroEndpoints & { transfer(...); close(): Promise<void> }` 的公共接口，待主代理确认。
7. **`Network.stop` / 快速路径语义**：本组修正为主动停止前摘除 gateway 引用，避免 `exited` 回调把正常 `stop` 误判为故障并调度重连；`ensure` 快速路径在让出一个微任务后复核 gateway 引用/退出标记/状态，避免刚崩溃的网关被误复用；`network.reset()` 在 VM 停止后清空句柄，并将配置中已绑定的 Namespace 标记为 fault 通知直到重新 `ensure`。旧代码/其他组若有自己的 NamespaceNetwork 实现需对齐这一语义。
8. **存储写锁残留、守卫回收与 boot 判定**：`TopologyStore.write` 与 Kiro `owner.lock` 使用 `lock.ts` 的 JSON 锁 `{pid, startedAt, host, boot, nonce, kind, damaged?}`，锁只在单机内保证，不支持多台机器共享同一个 `COSYEE_HOME`；同名主机在 60 秒 boot 容差内可能被误判为同一次开机。临时文件 + `link` 独占发布（`link` 遇 ENOENT 视为失败返回 false），正常路径 `finally` 释放；`TopologyStore` 持锁后只清理同目录符合标准 UUID 命名的 `network-topology.json.<uuid>.tmp` 旧数据临时文件，不删除 `.lock`/`.reclaim` 临时文件与无关文件。残留回收条件：锁记录完整、kind 匹配、同 hostname 同 boot、未 `damaged`，且 pid 不存在（ESRCH）或存活 pid 的启动时间与 `startedAt` 不一致（pid 复用，2 秒容差）；不同 hostname/不同 boot、内容损坏/旧空格式、EPERM/启动时间不可判定、`damaged` 标记存在或锁内 `damaged:true` 一律不回收。回收不移动锁文件：先以 `link` 独占创建 `<file>.reclaim` 守卫（字段结构与锁记录相同，`nonce` 为独立新 UUID；无守卫时用 `createExclusive` 原子创建），持守卫重读锁文件，仅当 nonce 仍等于判定残留时看到的 nonce 才 `unlink(file)`，再用 `link` 独占发布自己的锁，最后核对守卫 nonce/kind 后释放守卫；`release()` 核对锁内 nonce 与 kind（及 `damaged`）后才删除，回收和释放的 nonce 校验各有单测及变异捕获。守卫本身只在确认持有者已死（ESRCH 或启动时间不匹配）时才回收，绝不覆盖活守卫；回收旧守卫不移动/放回原文件，而是先取得恢复目录锁 `D = <guardFile>.recovery`：在唯一 staging 目录 `D+'.stage-'+uuid` 内写入 `owner-<sha256(nonce) 前 32 位>`（内容为独立 `LockRecord`）后 `rename(stage, D)` 原子发布；rename 失败时读 D，空目录 rmdir 后重试（兼容 Windows 不能 rename 覆盖已有目录与 POSIX 替换空目录语义），单个 owner 校验记录完整、未 damaged、kind/hostname/同 boot 且文件名等于 `owner-<sha256(owner.nonce) 前 32 位>` 后 probeProcess，存活/未知/不同 hostname/不同 boot/损坏/文件名不符 → held，确认死亡才 unlink 该精确 owner 路径并尝试 rmdir(D)（新 owner 已占住时因 ENOTEMPTY 失败，新锁安全），随后重试；持有 D 后重读当前守卫：ENOENT 直接创建自己的守卫；记录无效/损坏/kind 不符/不同 hostname/不同 boot → held；nonce 不等于判定残留时看到的 nonce（已被换成新守卫）→ 不删除并 held；仍相等才 unlink 守卫、清理该守卫前缀 `<guardFile>.<标准 UUID>.tmp`，再用 `createExclusive` 发布自己的守卫；finally 核对 owner nonce 后删 owner 文件、rmdir(D) 并 rm 自己的 staging 目录。回收旧守卫前清理确认 owner 已死的遗留 staging 目录（无 owner 文件或 owner 不可判定的保留）。正常 `acquireLock` 成功（含快速路径与经守卫回收路径）在持有新锁期间顺带清理同前缀遗留物：对 `D = <guardFile>.recovery` 仅在通过恢复目录协议确认 owner 已死时回收；对 `.reclaim` 守卫仅在确认原持有者已死、取得 D 并重读守卫 nonce 相同后精确 unlink；对 `<lockFile>.<标准 UUID>.tmp` 仅在内容为合法 `LockRecord`、kind/hostname/同 boot 匹配且确认持有进程已死或 pid 复用后删除；存活、未知、损坏、跨机或无法判定的现场一律保留，清理失败不影响已取得的锁。并发 8 回收器只有一个成功；三种 100 轮多进程压测（plain、guard-dead、guard-reuse）与强杀持守卫进程 20 轮均为 0 双成功、0 无成功、0 残留。残余风险：不支持共享 home，同名主机在 boot 容差内可能被误判同一 boot（仍受 hostname/pid 存活与启动时间兜底：原进程已死 ESRCH 回收安全，pid 复用启动时间差 >2 秒视为死亡，恰好相近视为存活不回收，EPERM/未知不回收）；进程在 staging 写入 owner 文件前被强杀会留下无 owner 的空 staging 目录，无法确认死亡只能保留；锁临时文件内容损坏/截断或无法确认持有者死亡时保留；D 中 owner 损坏/不可判定、跨 boot 或含额外条目时返回 held 需人工清理。boot 判定：Linux 使用 `/proc/sys/kernel/random/boot_id` 精确值；macOS 优先 `sysctl -n kern.boottime`；其他平台记录 `Date.now() - os.uptime()*1000` 的原始毫秒估算值并按 60 秒容差比较（避免旧 10 秒分桶边界造成永不回收；60 秒远大于毫秒级估算抖动并容忍小幅时钟调整）。TopologyStore 统一映射 `CONFLICT`「拓扑正在修改，请稍后刷新」，Kiro 对 `damaged` 返回 `ENGINE_UNAVAILABLE`、其余冲突返回可重试 `CONFLICT`。`transfer` 回滚失败通过 `markDamaged` 写 `damaged:true` 与同目录 `.damaged` 标记，之后永不自动回收。仍无法确认持有者存活（如 EPERM）时宁可返回冲突也不抢占。
9. **macOS/虚拟机格式**：`EngineVmStatus` 不限定 `kind: 'none'` 与 `state` 组合；平台不支持时宿主应返回 `state: 'unsupported'` 并给出原因（本组按 `vm.state === 'unsupported'` 禁止绑定）。macOS 暂未实测，按架构 Mac 仅支持直连。

## 知识库待补内容（不改 `docs/hello/`，供主代理统一补录）

- 出口与 Namespace：每个 Namespace 独立 Linux netns（仅 lo + TUN），TUN FD 交给专属 mihomo v1.19.35（gVisor/MTU 1500/关闭自动路由/非持久），网关退出即断网；成员绑定由 `EgressBindings`/`BrowserEgress` 暴露，未绑定为直连，绑定无节点或网关故障阻断而不回落直连。
- 拓扑变更流程：存储 `<home>/network-topology.json` 带版本与可恢复 JSON 写锁；预览返回受影响会话/浏览器/移动成员（`stop`/`reconnect`）和一次性令牌（120s、最多 8 个），应用经 `AccountGate.exclusive` 排空后停浏览器/切网/迁移 Kiro/原子提交；影响范围变化返回 409 + 最新 view + 新 impact（含新令牌），版本冲突或预览失效返回 409 + 最新 view、无新 impact/令牌，需重新预览。
- 旧代理导入：`legacy.import` 只读旧 `proxy/settings.json`、`proxy/subscriptions.json`（或 Vault `get`），不删改原文件；公开投影脱敏节点密钥、嵌套插件凭据、订阅 URL/令牌（URL 凭据同时匹配原始编码与解码两种形式），显示名命中凭据片段时只把命中片段替换为 `***`（不再整名回退为协议/“旧订阅”）。
- 节点与订阅：支持 Clash YAML、socks5 链接、base64 分享链接解析，字段白名单限制、大小/节点数上限；订阅下载不跟随重定向、15s 超时、4 MiB 正文上限、解析用量头；节点测速使用独立临时 netns，不改业务网关与配置版本。公开名脱敏把 URL 凭据的原始编码与解码两种形式都纳入匹配，查询串从 URL 原文解析键值对并解码后判断；敏感查询键 token/key/password/secret/uuid/auth/sub 等的值长度 ≥ 3（不过滤常见结构词）视为凭据，username/password 与 hash 片段仅长度 ≥ 6（不过滤常见结构词），路径段与非敏感查询值长度 ≥ 6 且非常见结构词才视为凭据（短于阈值不脱敏是有意取舍，避免误伤短名称），命中只替换片段为 `***`。
- Kiro 多实例：每 Namespace 一 kiro.rs 实例、每账号一组恰好一条凭据，宿主 `KiroPool` 通过 `owner.lock` 单写者仲裁（锁只在单机内保证，不支持共享 home，同名主机在 60 秒 boot 容差内可能被误判为同一次开机；同 hostname 同 boot 且确认原进程已死的残留锁经 `.reclaim` 守卫回收，旧守卫经 `.recovery` 恢复目录锁回收；不同 hostname/不同 boot、损坏/不可判定/`damaged` 锁不回收）；迁移先停旧实例等最后一次刷新落盘、原子移动凭据、提交失败回滚，回滚失败标记损坏并永久保留锁；B/D 经 `KiroEndpoints.resolve(account)` 只在 `AccountGate` 占用内取当前地址（迁移涉及目标 Space 或期间发生迁移时返回 `CONFLICT`，无关 Space 的新 `resolve` 可成功）。
- 关键路径：`server/src/egress/{store,lock,nodes,changes,gateway,network,kiro,topology}.ts`；契约 `shared/src/engine/topology.ts`、`server/src/engine/contract.ts`；页面 `web/src/ui/evolve/topology/`（J 组）；旧入口 `server/src/proxy/`、`server/src/kiro/`（第 2 步替换后清理）。
