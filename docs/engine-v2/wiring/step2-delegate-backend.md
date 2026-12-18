# step2-delegate-backend：通用委派后端与 DelegateJobs 集成

状态：**已完成实现、compact、DelegateJobs 集成测试、变异自证与接线说明；未接生产调用点**。
`server.ts`、`claude/manager.ts`、`claude/runner.ts`、各引擎 bridge 与契约文件均保持原样；旧 7 个本地后端与 `RemoteBackend` 原样保留。

## 已实现

### `server/src/engine/host/delegateBackend.ts`
- 目录：`createDelegateBackends(registry)`（57 行）同步返回 `DelegateBackendDirectory`；监听 `kind:'engines'` 自动刷新，`refresh()` 并发合并、期间监听变化补刷；每次刷新用 `registry.list(registry.machine)` 更新 `EngineDescriptor`，再用 `registry.get(type).accounts()` 更新账号缓存；注销时标记 `available=false`（`markGone`）。`list()` 等待初始/进行中刷新；`get(type)` 未命中时强制刷新再查；`byId(type)` 读同步缓存。`createDelegateBackend(registry,type,options?)`（146 行）按需创建单个后端。
- `GenericDelegateBackend`（680 行）实现 `DelegateBackend`：
  - `models()`（745 行）调用引擎 `models`，`efforts` 按 `DELEGATE_EFFORTS` 过滤排序，返回默认 `current`，结果按账号缓存；`cachedModels(accountId?)` 返回缓存副本。失败抛 `BackendError`。
  - `compact()`（784 行）：检查 descriptor 的 `compact` 能力（存在且未 `disabledReason`），恢复 delegate 会话并校验 `cwd`，以事件游标从当前 `lastSeq` 开始监听，调用 `session.invoke('compact','start',{focus})`，等待 `compaction` 终态（done → `ok:true` 带 before/after；failed/invoke 失败/closed → `ok:false` 带 detail），转发 `onUpdate`/`onUsage`/`onWarn`；外部 abort 抛 `BackendError('已取消')`；正常路径 `await session.close()`，取消路径关闭任务排在会话串行队列后不阻塞返回。
  - `run()`（944 行）：开头检查 abort；新会话走 `openSession(..., 'delegate')`（只用 `routeAccountId`，不用旧 `o.account` 兜底），续接走 `resumeSession` + cwd 校验 + `configure`；MCP 转 `ResourcePolicy.mcp.add`；`restrictedResources` 处理只读/工具限制；`runTurn` 消费事件流；事件翻译（`DelegateEventTranslator` 271 行）、用量点（`cachePointFromUsage` 464 行）、故障映射（`normalizeFailureMessage` 519 行 / `toBackendError` 582 行）；abort 设置 `stopped`，之后不再回调 `onUpdate/onUsage/onModel/onWarn`；finally 移除监听、清理 active、等待 `session.close()`。
  - `steer`/`queue`/`stop`（1134/1140/1146 行）维护 `active`/`activeRuns`；池化后端的 `prewarm`/`hold`/`forgetSession`/`processFor` 与 `onPid` 按设计省略。
- 纯辅助函数均导出：`DelegateEventTranslator`、`cachePointFromUsage`、`normalizeFailureMessage`、`toBackendError`、`sendDelegateMessage`、`stopDelegateSession`。
- 设计偏差：
  - `replyIsError` 在规范公式外增加「与原始错误文本归一化相等」判断（1110、1120 行附近），避免错误文本被后缀改写后误判为非错误回复。
  - `accountAvailability(id)` 对缓存中不存在的账号返回不可用（`账号不存在`）；规范只列了 disabled/auth-required 与 ready/unknown。
  - `compact` 的 cwd 不一致/能力不可用返回 `{ok:false,detail}` 而非抛错（遵循接口「失败返回 ok:false」）；内部不设独立超时，依赖 runtime 的 `CompactionWatchdog`（5 分钟）发布 `failed TIMEOUT`。
  - `compact` 收到 `snapshot` 且其 `state.compaction` 为终态时也会作为结果返回（游标失效重放时的兜底，见未测项）。
  - 目录监听未过滤 `change.machine`，其他机器引擎变化也会触发一次本机刷新（只列本机引擎）。

### 测试
- `server/src/engine/host/delegateBackend.test.ts`：15 个测试，覆盖 D1-D7（目录/模型缓存、新会话与 MCP、续接与 cwd 校验、只读/工具限制、事件形状与纯函数、故障码映射、abort/stop/steer/queue）。
- `server/src/engine/host/delegateBackend.compact.test.ts`：5 个测试（成功与 token 前后值、失败/能力缺失、cwd 不一致与会话关闭、invoke 失败、取消与清理）。
- `server/src/engine/host/delegateBackend.jobs.test.ts`：5 个测试，使用真实 `DelegateJobs` + 假 `RuntimeRegistry`/adapter（type=codex 代表本地引擎）验证完整链路：结果、事件/用量/续接；`QUOTA_EXCEEDED`/`ACCOUNT_UNAVAILABLE` 换号与迁移失败兜底新开会话；`RATE_LIMIT`/临时错误重试与致命错误不重试；前台取消映射「已取消」与续接；宿主自动压缩交接/压缩/续接链路。
- 运行命令（`F:/Cosyee-engine/server`，临时 `COSYEE_HOME`、`COSYEE_PORT=0`）：
  `npx vitest run src/engine/host/delegateBackend.test.ts src/engine/host/delegateBackend.compact.test.ts src/engine/host/delegateBackend.jobs.test.ts` → **3 文件 / 25 测试全部通过**。
- `npx tsc -p server/tsconfig.json --noEmit`：本包文件 0 错误；并行 P1-a 包正在修改的 `server/src/engine/adapters/pi/driver.test.ts` 存在无关类型错误，未处理。

### 变异自证（基线 sha256 `30CDF07A8FB49EFB302A94CCDD817F2BA81C882981C7AD21AE598BC775B6F40A`）

| # | 覆盖点 | 变异 | 失败测试/断言 | 恢复后 sha256 |
|---|--------|------|---------------|---------------|
| 1 | 故障映射 | `ACCOUNT_UNAVAILABLE` 返回 `raw \|\| '执行失败'` 替代 `withSuffix('账号不可用')` | D6：`expected 'fatal' to be 'auth'`（`delegateBackend.test.ts:577`） | 一致 |
| 2 | 换号/额度 | 新会话 `openSession` 去掉 `accountId: o.routeAccountId` | jobs 集成：`expected ['a','a'] to deeply equal ['a','b']`（`delegateBackend.jobs.test.ts:245`） | 一致 |
| 3 | 事件 | 回答文本去重 `streamed` 恒为 false | D5：`full.updates` 预期 `[]` 实际多出 `agent_message_chunk`（`delegateBackend.test.ts:402`） | 一致 |
| 4 | 取消 | `run` 的 catch 去掉 `if (o.signal.aborted \|\| stopped) throw new BackendError('已取消', sid, aid)` | D7：`expected 'This operation was aborted' to be '已取消'`（`delegateBackend.test.ts:647`） | 一致 |
| 5 | compact | `compactResultOf` 将 `done` 改为 `{ok:false,detail:'mutated',...}` | compact：`ok:false` 与预期 `{ok:true,before:2000,after:320}` 不符（`delegateBackend.compact.test.ts:152`） | 一致 |

说明：取消路径有两层（`turnResult` 的 interrupted 分支与 `run` 的 catch 映射）；单独改前者测试仍被后者兜住，因此记录的是真正被测试覆盖的 catch 映射变异。

## 装配时要注入什么

1. 在服务装配处创建 `RuntimeRegistry`（`server/src/engine/runtime/index.ts:280` `createEngineRegistry(options)`，需 `machine`、`database`、`resources`，以及 `gate`/`callTool`/`api` 等），并为每种引擎 `register(adapter)`（`claude`、`agy`、`codex`、`codebuddy`、`dsh`、`pi`、`kirocli`；后续新引擎类型会自动纳入目录）。
2. `const delegateDirectory = createDelegateBackends(registry)`；启动时在构建旧同步映射前 `await delegateDirectory.list()`，让 `byId(id)` 同步缓存就绪。目录监听 `kind:'engines'` 自动刷新；注销时旧对象 `markGone()`；关闭时调用 `delegateDirectory.dispose()`（先于/随 registry dispose）。
3. 组装旧调用方需要的 `delegateBackends` 映射：
   - 7 个本地 id 取 `delegateDirectory.byId(id)`（返回的对象在刷新时原地 `update`，可直接持有引用）；`remote` 继续用旧 `RemoteBackend`。
   - `byId` 只识别已注册类型且初始为空，因此必须先 `await list()`；若担心启动时序，可让 `routeDeps.backendFor` / getter 直接调用 `delegateDirectory.byId`。
   - 旧的 `Partial<Record<DelegateBackendId | 'remote', DelegateBackend>>` 是固定键类型；新引擎类型要通过目录/放宽后的 `routeDeps.backendFor` 接入，不在旧固定映射里。
4. 账号/路线依赖：
   - `RouteDeps` 的 `accountsForGroup` / `defaultAccountForGroup` / `quota` / `cachedModels` 保持原有数据源；只把本地 `backendFor(id)` 指向 `delegateDirectory.byId(id)`（`remote` 不变）。
   - 旧账号列表 id 必须与新 `EngineAccountInfo.ref.accountId` 对齐（路线选号与 `GenericDelegateBackend.accountAvailability` 分别读两边缓存）。
   - 注意：目录只在 `kind:'engines'` 或显式 `refresh()` 时刷新账号缓存；账号状态/登录态变化后装配方应调用 `delegateDirectory.refresh()`（或后续扩展监听 `kind:'accounts'`，属于契约/本包范围外变更）。
   - `models()`/`cachedModels()` 可直接用通用后端的缓存，替代 `delegateModels` 回调里对旧实例的直接调用。
5. `DelegateJobs`：无需改接口；把上面的 `backend`/`routeDeps` 注入 `DelegateCtx` 与 `DelegateJobsOptions`。可选方法缺失由调用方按可选处理：
   - `prewarm`：runner 的 `prewarm?.(...)` 变成 no-op（不预热引擎进程）。
   - `hold`/`forgetSession`/`processFor`：无进程池缓存需持有/清理，`processFor` 返回 undefined，`onPid` 不回调。
   - `compact`：已实现，`jobs.ts:4122/4128` 会自动使用。
   - 取消：`jobs` 通过 `AbortSignal` 取消本轮；`stop/steer/queue` 是通用后端额外方法，`jobs` 当前不直接调用。
6. 旧实例专有的管理能力（`runningCount`、`stopAccount`、`invalidate`、`retireAll`、`dispose`、`clearIncompatible`、`processes`）不在 `DelegateBackend` 接口内，切换时需把对应能力迁到 adapter/runtime 或保留旧实例直至下线（见下方调用点）。

## 旧调用点切换清单

| 位置 | 现状 | 切换动作 |
|------|------|----------|
| `server/src/server.ts:34-47,115` | 导入 7 个旧本地后端类与 `RemoteBackend` | 保留旧导入到下线；新增 `createDelegateBackends` 导入 |
| `server/src/server.ts:369,412,417,432,458,495,498,517` | 构造 7 个旧本地后端实例（417 是翻译用 `textCodexBackend`） | 本地委派实例由目录对象替代；翻译专用 `textCodexBackend` 不在本包范围 |
| `server/src/server.ts:749` | 构造 `RemoteBackend` | 保持不动 |
| `server/src/server.ts:775` | `delegateBackends` 映射（7 本地 + remote） | 本地项换成 `delegateDirectory.byId(...)`（先 await list）；remote 保留 |
| `server/src/server.ts:844-848`（845 `backendFor`） | `setDefaultRouteDeps` 读本地映射/remote | 本地分支改读 `delegateDirectory.byId`；账号与默认账号回调沿用 |
| `server/src/server.ts:924-1025`（1025 `delegateBackends`） | `new Manager({ delegateBackends, ... })` | 注入包含目录后端的映射；确保异步目录已就绪 |
| `server/src/server.ts:1629` | `ScheduleService` 的 `backendFor: (id) => delegateBackends[id]` | 换用目录/更新后的映射；`scheduler/executors/agent.ts:68` 的 `backend.run` 与 `BackendError.sessionId/accountId`（87-88）兼容通用后端 |
| `server/src/server.ts:1990` | `delegateModels` 直接调旧实例 `.models()` | 可改走通用后端 `models({cwd,refresh,accountId})`，或随旧实例下线一并迁移 |
| `server/src/server.ts:1427,1433,1670-1673,1842,1877,1892,2329,2368` | 旧实例专有方法（claude running/stopDelegate/retireAll、pi invalidate/stopAccount、codex clearIncompatible、dispose） | 通用后端未提供；迁到对应 adapter/runtime 或保留旧实例处理 |
| `server/src/claude/manager.ts:202,875,993,3637-3642,3664,3676-3691,4120,5173-5175,5204-5206` | `DelegateBackend` 字段、`jobsFor` 的 `routeDeps`、`buildResumeCtx` 后端选择与 fallback、runner 注入、`routeDeps()`/`snapshotRouteDeps()` 的 `backendFor` | 注入的映射指向通用后端后行为自动切换；3676-3691 的「任意可用本地后端」fallback 需确保目录已 `list()`；5173/5204 的 remote 分支不变 |
| `server/src/claude/runner.ts:60,200,626,991-1002,1153,1186,1204,1210` | 导入 `sharedAgyBackend`、默认回退 `{agy: sharedAgyBackend()}`、`backendFor`/`routeDeps`、`prewarmRoutes`（1153）、`localJobs` 兜底（1186）、`ctx().backendFor`（1204）、remote（1210） | 生产由 Manager 传入通用映射；测试/无注入路径的旧 fallback 可保留到下线；`prewarm?.(...)` 对通用后端是 no-op |
| `server/src/engine/agy/bridge.ts:7,20-22,64` | `routeDeps.backendFor` 与 `ctx` 后端默认回退 `sharedAgyBackend()` | 传入通用映射；`remote`（74）不变 |
| `server/src/engine/kit/delegateContext.ts:3,11,23` | 默认 `{agy: sharedAgyBackend()}` 回退（被 `engine/codex/bridge.ts:47`、`engine/pi/bridge.ts:61` 复用） | 同上，由 `RunnerInit.delegateBackends` 注入 |
| `server/src/delegate/jobs.ts` | 旧任务层 | **不改**；通过 `DelegateBackend` 接口消费通用后端 |
| `server/src/delegate/remote.ts` | 跨机 remote 后端 | **不改** |

## 新旧行为差异

- **进程与会话生命周期**：旧本地后端各自维护常驻/池化进程、预热、hold、会话缓存与 `processFor`/`onPid`；通用后端每次 `run` 通过 `openSession`/`resumeSession` + `configure` 获取引擎会话，结束后 `close()` 结束运行实例（会话仍可续接），进程生命周期由运行时/adapter 管理。因此 `prewarm` 变成 no-op、`hold`/`forgetSession`/`processFor` 省略、`onPid` 不回调；`DelegateJobs` 的孤儿进程检测与基于 `processFor().browserCaller` 的任务级 caller 关联对通用后端拿不到，需由新运行时/后续接入补齐。
- **账号**：新会话只用 `routeAccountId`（不再拿旧 `o.account` 兜底）；续接用会话绑定的 `accountId`。`accountAvailability` 读目录缓存的账号：`disabled`/`auth-required`/不存在为不可用，`ready`/`unknown` 为可用。账号变化不会自动触发目录刷新（仅引擎列表变化或显式刷新）。
- **模型/资源**：`models()` 调新引擎接口并过滤排序 efforts，`current` 取默认模型加 `defaultEffort`，按账号缓存；`cachedModels` 返回副本。`SyncedMcp` 转 `ResourcePolicy.mcp.add`；只读把 `edit` 类工具禁用，`tools`/`disallowedTools` 合并进策略。
- **事件与用量**：通用事件翻译保持 ACP `session/update` 形状；流式增量按消息 id（或 pending 文本）去重，thinking/text 不重复；`model` 变化即回调（旧 Claude 只在首次记录）；同时处理 `system/compact_boundary` 与运行时 `compaction done`，可能各发一次 `compact_boundary`；`result` 帧错误文案为通用文案；用量点经 `cachePointFromUsage` 计算，不通过 `BackendResult.usage` 重复返回（`jobs` 用 `onUsage` 累计）。
- **故障**：统一按 `failure.ts` 分类写后缀；`CANCELLED` 固定为「已取消」；`ENGINE_UNAVAILABLE` 原始文本含 `未安装`/`当前不可用`/`ENOENT` 时因 `FATAL_RE` 先行归为 fatal；`INTERNAL`/未知错误且 `retryable` 为真时追加 `temporarily unavailable`；`BackendError` 尽量携带 `sessionId`/`accountId` 以便续接/换号；`replyIsError` 见设计偏差。
- **compact**：由后端能力声明决定是否支持；不支持直接返回 `ok:false` 不启动会话；成功/失败以运行时 `compaction` 事件终态为准；外部取消抛 `BackendError('已取消')` 且不等待关闭完成；超时依赖运行时 watchdog（本层不另设超时）。旧后端各自的超时/用量回落识别语义未逐一复刻，但 `DelegateJobs` 交接/续接链路已测通。
- **并发/清理**：目录刷新并发合并且 dispose 后不再更新；`run`/`compact` 在 finally 移除 abort 监听并关闭会话；取消时 `compact` 的关闭排在会话串行队列后避免拖住取消返回。

## 未测项与风险

- 未运行任何真实 CLI、真实账号或网络；测试仅用 `createMockFixture` / `fakeAdapter` / `createHostTestRegistry`。7 个真实 adapter 的完整事件形状、compact 行为、进程启动/关闭耗时均未端到端验证；集成测试用 codex 类型代表通用后端逻辑。
- `compact` 的 `snapshot`、`closed` 分支与游标失效重放、重复并发调用未单独测试；真实驱动的 watchdog 超时路径（5 分钟）未测试。
- 目录监听只覆盖 `kind:'engines'`，账号状态变化/刷新失败保留旧缓存的时序、其他机器引擎变化触发的额外刷新未测；`byId` 启动竞态依赖装配方 `await list()`。
- `DelegateJobs` 的进程级健康检查、孤儿进程检测、browser caller PID 关联、重启恢复中的 `forgetSession`/迁移成功路径（fake adapter 未实现 migrate）未在集成测试覆盖；这些在省略可选方法后会退化或依赖新运行时。
- 同一会话并发 run、abort 与 open/resume 慢启动重叠、`close()` 阻塞取消等边界未测；无性能/加载时间基准。
- 全局 `npx tsc -p server/tsconfig.json --noEmit` 当前受并行 P1-a 包 `server/src/engine/adapters/pi/driver.test.ts` 改动影响有 1 处无关类型错误；本包文件单独无报错。
