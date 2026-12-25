# step2-delegate-backend：通用委派后端与 DelegateJobs 集成

> 现状：历史接线记录；通用委派后端已接入生产，旧委派后端类与旧进程池（`AcpPool`/旧 `CodexPool`）均已删除。

状态：**已完成实现、compact、DelegateJobs 集成测试、变异自证与接线说明；未接生产调用点**。
`server.ts`、`claude/manager.ts`、`claude/runner.ts`、各引擎 bridge 与契约文件均保持原样；旧 7 个本地后端与 `RemoteBackend` 原样保留。

## 已实现

### `server/src/engine/host/delegateBackend.ts`
- 目录：`createDelegateBackends(registry)`（62 行）同步返回 `DelegateBackendDirectory`；监听 `kind:'engines'` 自动刷新，`refresh()` 并发合并、期间监听变化补刷；每次刷新用 `registry.list(registry.machine)` 更新 `EngineDescriptor`，再用 `registry.get(type).accounts()` 更新账号缓存；注销时标记 `available=false`（`markGone`）。`list()` 等待初始/进行中刷新；`get(type)` 未命中时强制刷新再查；`byId(type)` 读同步缓存。`createDelegateBackend(registry,type,options?)`（154 行）按需创建单个后端。
- `GenericDelegateBackend`（692 行）实现 `DelegateBackend`。
  - `models()`（762 行）调用引擎 `models`，`efforts` 按 `DELEGATE_EFFORTS` 过滤排序，返回默认 `current`，结果按账号缓存；`cachedModels(accountId?)` 返回缓存副本。失败抛 `BackendError`。
  - `compact()`（835–861、996–1011 行）依次检查外部取消、压缩能力和 `busy`。同一 `sessionId` 已占用时立即返回 `{ok:false,detail:'会话正在执行中，无法压缩'}`，不恢复也不关闭会话。取得占用后，若 `closing` 中有该会话的在途关闭，则等待它完成，默认最多 30 秒。恢复后从 `lastSeq` 订阅事件，调用 `session.invoke('compact','start',{focus})`，转发更新、用量和警告。`done` 返回 `ok:true` 和可用的 token 计数，失败、关闭或 5 分钟超时返回 `ok:false` 和原因。外部取消抛 `BackendError('已取消')`。已恢复会话时，正常路径等待关闭完成才释放占用，取消或压缩超时则先登记关闭 Promise 再立即释放占用。等待旧关闭时取消或超时只释放本次占用，保留旧关闭。
  - `run()`（1024 行）续接遇到 `busy` 立即以 `CONFLICT` 拒绝。取得占用后也只对已登记的在途关闭做限时等待，随后调用 `resumeSession`、校验目录并按需 `configure`。新会话用 `openSession` 和 `routeAccountId`。`restrictedResources` 处理只读和工具限制，MCP 转为 `ResourcePolicy.mcp.add`。`runTurn` 消费事件，取消后停止回调。`finally` 清理监听、关闭会话并释放占用。事件翻译、用量点和故障映射分别见 279、471、526、589 行。
  - `steer`、`queue`、`stop`（1235、1241、1247 行）使用 `active` 和 `activeRuns` 操作在途回合。按设计省略池化后端的 `prewarm`、`hold`、`forgetSession`、`processFor` 和 `onPid`。
- 纯辅助函数均导出：`DelegateEventTranslator`、`cachePointFromUsage`、`normalizeFailureMessage`、`toBackendError`、`sendDelegateMessage`、`stopDelegateSession`。
- 设计偏差：
  - `replyIsError` 在规范公式外增加「与原始错误文本归一化相等」判断（1212-1223 行），避免错误文本被后缀改写后误判为非错误回复。
  - `accountAvailability(id)` 对缓存中不存在的账号返回不可用（`账号不存在`）；规范只列了 disabled/auth-required 与 ready/unknown。
  - `compact` 在 cwd 不一致或能力不可用时按接口约定返回 `{ok:false,detail}`。无压缩事件时的时限见下文「新旧行为差异」。
  - `compact` 收到 `snapshot` 且其 `state.compaction` 为终态时也会作为结果返回（游标失效重放时的兜底，见未测项）。
  - `compact` 入口顺序为外部取消 → 能力 → 占用：已取消仍抛 `BackendError('已取消')`，能力不支持优先返回不支持原因；占用冲突统一返回旧 Codex 文案 `{ok:false,detail:'会话正在执行中，无法压缩'}`。压缩期间也登记 `busy`，同会话 `run` 得到原文 `该 conversation_id 正在执行中`。
  - `CLOSE_WAIT_MS=30_000`（690、709 行）与 `DelegateJobs.prevRunWaitMs`（`jobs.ts:1079`）默认值相同，两处独立计时。`createDelegateBackends`、`createDelegateBackend` 与 `GenericDelegateBackend` 接受 `options.closeWaitMs`。`trackClosing` 仅在 `closing` 仍指向该 Promise 时删除对应条目。`waitClosing` 在 `finally` 中清理自己的计时器和取消监听（797–829 行）。
  - 目录监听未过滤 `change.machine`，其他机器引擎变化也会触发一次本机刷新（只列本机引擎）。

### 测试
- `server/src/engine/host/delegateBackend.test.ts` 共 22 个测试，覆盖 D1–D7。D3 检查同一会话的并发续接、关闭期间的占用，以及正常结束、异常或取消后的释放。D5 检查带 id 和无 id 的流式去重、内容不同的补发和下一条消息的清理。
- `server/src/engine/host/delegateBackend.compact.test.ts` 共 25 例。原 16 例覆盖压缩结果与用量、能力与目录校验、调用失败、取消、无事件时的 5 分钟超时、同键双向互斥和关闭次数。`holdClose` 挂住驱动关闭，验证正常关闭期间拒绝冲突、取消或超时后限时等待和放行后续接。新增 9 例验证同键关闭的 Promise 身份、关闭排在压缩后面时的等待结果和资源清理，见下文补测。
- `server/src/engine/host/delegateBackend.jobs.test.ts` 共 5 个测试。真实 `DelegateJobs` 配合测试注册中心和假 codex 适配器，覆盖结果、事件、用量、续接、前台取消及自动压缩交接。第 229 行循环 `QUOTA_EXCEEDED` 和 `AUTH_REQUIRED` 验证换号及迁移失败后新开会话。第 255 行用 `RATE_LIMITED` 和 `ENGINE_UNAVAILABLE` 验证同账号重试，第 272 行验证致命错误不重试。`ACCOUNT_UNAVAILABLE` 只有 D6 的 `auth` 分类单测（`delegateBackend.test.ts:656,674`），没有集成换号用例。
- 前轮记录（补测前）在 `server` 下使用临时 `COSYEE_HOME` 和 `COSYEE_PORT=0`。当时 3 个文件 43 例通过，另跑 `src/delegate/jobs.compact.test.ts` 11 例及 `src/delegate.test.ts:1320,1355` 两个并发用例，共 56 例通过。
- 前轮在仓库根目录的 `npm run typecheck` 和 `npx tsc -p server/tsconfig.json --noEmit` 退出码均为 0。

### 独立验收复测

修复前，D5 两例重复输出，D3 四例未及时拒绝并发，压缩无事件时到达 5 分钟仍未返回。原实现会正常关闭，直接跑新计数断言通过。对原实现删掉正常路径的关闭调用后，旧断言 `closes >= 1` 通过，新断言检测到增量为 0。

以下每次变异前和恢复后 `delegateBackend.ts` 的 SHA-256 均为 `2DD0EB4F2B3580D0AF851F7E38F100DBC2FACBC99EDD56563D521448646E7B95`。每次只跑对应的单测文件。

| 变异 | 失败数 | 检出的行为 |
|---|---:|---|
| `message_stop` 清空两类 pending | 2 | 无 id 的正文和思考重复输出 |
| 删除正常压缩的 `close()` | 1 | 成功用例关闭增量为 0 |
| 仅跳过取消压缩的 `close()` | 1 | 第 5 例等不到关闭 |
| 删除 `run` 的占用检查 | 4 | 后到者进入续接或排队 |
| 删除 `finally` 内的占用释放 | 6 | 首轮退出后仍拒绝续接 |
| 超时延后 1 毫秒 | 1 | 到 5 分钟仍在等待 |

### 第二轮验收修复复测

修复前提交 `14f0721b` 的 `delegateBackend.ts` SHA-256 为 `2DD0EB4F2B3580D0AF851F7E38F100DBC2FACBC99EDD56563D521448646E7B95`。用本轮修改后的 `delegateBackend.compact.test.ts` 跑该版本：9 例中 3 例失败——两例「run 进行中 compact 返回占用且不 resume、不 close」（驱动默认接受压缩时返回 `{ok:true}`，驱动忙抛 CONFLICT 时返回 `{ok:false,detail:'驱动会话正在执行中'}`），以及「compact 执行中拒绝同会话 run；压缩完成后释放占用并可续接」（反方向 run 先被 `serial()` 排队，未立即拒绝）。无事件超时用例在该版本上通过：`14f0721b` 已有 `timedOut` 时不等待 close 的分支；本轮新增的是用 `holdClose` 守护该分支（见下方变异 2）。

反方向实测：让 compact 的 hook 挂起后再发带 gate 的 run，run 的 `session.send` 排在 compact 的 `session.invoke` 后面；compact 收尾的 `close()` 排在 `send` 后、先于该 run 回合结束执行，run 返回 `{stopReason:'cancelled', response:''}`。因此采用「compact 执行期间也占用 `busy`」：同会话 run 立即得到原文 `该 conversation_id 正在执行中`，且不 resume、不 close；compact 结束后释放占用，会话可继续 `run`。对应用例见 `delegateBackend.compact.test.ts` 的双向占用测试。

本轮每次变异前和恢复后 `delegateBackend.ts` 的 SHA-256 均为 `5B972919F8EC1AAD2A945613500433560E1684C6122657E89555E70BA8EEE001`。

| 变异 | 变异后 sha256 | 失败数 | 检出的行为 |
|---|---|---:|---|
| 删除 `compact` 入口占用检查（787-791 行） | `5705935B18A974E3492C0A556F0E66BABC6431E0F3C3BD5DC468EB47229CF17C` | 2 | run 执行中压缩未被拒绝，进入驱动/关闭打断 run |
| `finally` 去掉 `timedOut`（`if (stopped \|\| o.signal.aborted)`） | `A4021DEA2D604B77FD1EA402A7D940759785793E44EE7693F0AA2C85D0EFF97E` | 1 | 超时等待被 `holdClose` 挂住的 close，5 分钟到点未返回 |

验收判为等价存活的 3 个变异及理由：

1. `CONFLICT` 改 `retryable:true`：`normalizeFailureMessage` 对 `FATAL_CODES`（含 `CONFLICT`）优先返回原文，`retryable` 不改变消息；`classifyFailure` 仍归 `fatal`，行为等价。
2. 计时起点移到首个事件后：当前驱动在发起压缩后很快产生 `invoke` 返回/运行事件，5 分钟窗口内的可观测结果不变；仅当 `compact.start` 的 `invoke` 本身永久不返回且无事件时会改变超时归属，该输入不在当前驱动契约与验收范围，判等价存活。
3. 调换 `catch` 中「已取消」与 `timedOut` 的判断顺序：仅当外部取消与 5 分钟超时同时发生时有差异；现有用例不会同时触发两者，单独取消/单独超时结果不变，且两者都按压缩失败处理，验收判等价存活（当前实现仍按「已取消」优先，见「压缩时限」）。

### 第三轮验收修复复测

基线提交 `ced8ff36` 的 `delegateBackend.ts` SHA-256 为 `5B972919F8EC1AAD2A945613500433560E1684C6122657E89555E70BA8EEE001`。用本轮 16 例 `delegateBackend.compact.test.ts` 跑该版本，5 例失败，均为问题 1 的在途 close 等待缺失：超时/取消后 close 挂起期间 run 等待并最终以 `SESSION_CLOSED` 失败、在途 close 超过等待上限的 run 用例、compact 入口等待在途 close 的成功/超限两例。M4「同一 tick 两个 compact」与 M5「正常路径 holdClose 期间 run」在 `ced8ff36` 上通过（该版本已具备正确行为），其守护由下列对应变异失败证明。

本轮每次变异前和恢复后 `delegateBackend.ts` 的 SHA-256 均为 `EDFE5A59F1839CEA54E6D6A4EC0652559E51329F071DABCA2B5C24A6C2F0C1E5`，每次只跑 `delegateBackend.compact.test.ts`（16 例）。

| 变异 | 改法 | 变异后 sha256 | 失败数 |
|---|---|---|---:|
| M3 | 取消或超时路径不释放 busy（`finally` 中仅在非取消/超时分支删除） | `A91561BE180C4AB012C85D2CDCBE1A3ED8029A324A63672381F78CA37F49C639` | 5 |
| M4 | compact 的 `busy.set` 从检查后移到 `await resumeSession` 之后 | `83C34807D02B95657A3BD442298C906F99E84182F46CA5B6826508318FF2661A` | 1 |
| M5 | 正常路径在 `await close` 之前先删除 busy | `536A0B84E752D06451CF197AE960E10D879BB15A23CBA1D120E8D0CC9EE807D5` | 1 |
| 去掉入口对 closing 的等待 | 删除 run 与 compact 中 `waitClosing` 调用及超时分支 | `F34F7E4F4BF9B86E7DE66A3FAAED40F93DBACFB4943A1916BAA67AB3E6542D96` | 5 |
| 去掉等待上限（无限等待） | `waitClosing` 计时器改为 `2147483647` ms | `B574AE60AE11D825C923034E8CD1791F344EF38A2F4127FE9123E0E181681B67` | 2 |

### 503f7a79 补测（基线 44655262）

`delegateBackend.compact.test.ts:666-701` 只用窄类型探针调用 `trackClosing`，给同一键先后登记两份可控 Promise。旧关闭先结算后，公开 `run` 仍未查询会话。新关闭结算后才查询一次并成功续接。公开流程未复现这两次登记重叠。

第 703–811 行让假驱动停在 `compact.start`，取消后关闭仍排在调用后面。分别对 `compact` 和 `run` 验证放行、等待超时（第 29,999 毫秒仍在等待，30 秒到期）、等待中取消、入口预取消。等待中取消必须拒绝为 `BackendError('已取消')` 并携带传入的 `sessionId` 和 `accountId`。入口预取消不登记计时器和监听，`run` 此时只校验错误类型与消息。恢复真实时钟前核对计时器数量、原句柄、同一信号上外层与等待层两个监听的移除，以及实际剩余监听。取消或超时后用同键重试确认占用释放、旧关闭仍有效且未提前恢复会话。

Vitest 2.1.9 定向执行 `delegateBackend.test.ts` 和 `delegateBackend.compact.test.ts`，补测前 38 例、补测后及撤去变异后 47 例通过。每次仅对 `delegateBackend.ts` 的完整路径应用一次内存变换，单独跑压缩测试文件或指定用例。变异前后逐文件核对 SHA-256，后端为 `EDFE5A59F1839CEA54E6D6A4EC0652559E51329F071DABCA2B5C24A6C2F0C1E5`，压缩测试为 `2A2F6D177E26462AC6344B27D310A233029E1D8C245CC9C9D46AB82BEFB20636`，原后端测试为 `8CB492B5C02E4B03C67E39E31A82B280EE876F1651F4641B098965D66379A671`。

| 后端行号与独立变异 | 失败/执行 | 压缩测试捕获点 | 变异源码 SHA-256 |
|---|---:|---|---|
| 800 去掉 Promise 身份比较 | 1/25 | 687 行，旧关闭结算后提前查会话 1 次 | `359A5C32A44B68EE36BF3AE93A18FBAD9223C8AAD52309FD8C01FF6D21D86771` |
| 826 删除 `clearTimeout` | 9/25 | 694、765、799 行，残留 1 个计时器。768 行，超时后未显式清理原句柄 | `37237841A2DE5885661146180320B977739AB244736F77EC2E9EE0CB7695DAB9` |
| 827 删除等待层 `removeEventListener` | 6/25 | 766 行，仍有 `onAbort`。769 行，取消时缺少对应监听的移除调用 | `5FDED401C6E7C8D9746BF056577EC5C94FCEE4D991018AC2B28482BE62CB7D23` |
| 858 等待中取消改为返回 `{ok:false}` | 1/25 | 775 行，Promise 成功返回，未拒绝 | `2A3F35F611B2EC9E2EDF018F187394E06150B4E51943701C26FB97F7F17E147B` |
| 1010 `compact` 等待取消后保留 `busy` | 1/25 | 790 行，再次压缩立即返回占用 | `4CA195641C52698D3A909DFEA0B5F0590123E3B64B4A7302F1CB8A4232DAB4EE` |
| 1188 `run` 等待取消后保留 `busy` | 1/25 | 790 行，再次续接立即抛占用冲突 | `8E6E58D9A36F3A14E43F4175505B54EB8649F8F14F6B40B21BAE7A1525209541` |
| 858 `compact` 等待取消时删除 `closing` | 1/25 | 791 行，重试提前查会话 1 次 | `F4A06083067F198D5A05E5D35885F3BF50B430204B052EBD87795BB172CF0848` |
| 1043 `run` 等待取消时删除 `closing` | 1/25 | 791 行，重试提前查会话 1 次 | `208A0AE6ACEF9A4620708021016C4C180806EE15E63107BC8E1598F950AA213C` |
| 1002 压缩取消时同步等待关闭 | 1/1 | 728 行，首次取消仍在等待 | `1F42D4513939264F914F3F5CEDFFB41850E7F115EEEC1EB414BEADCF2646CAA7` |
| 1043 `run` 等待取消时丢弃两个 ID | 1/25 | 777–778 行，会话和账号 ID 均为 `undefined` | `8C431D392866E6F5DEF65A3D62B5869F2062195B8715BEE484BA8D71838887C0` |
| 836 移除 `compact` 入口预取消检查 | 1/1 | 750 行，提前登记 1 个监听 | `17B5DD5F688DF604EF135C33CE80846472F7E98A5C41DC2B451DAEDEF7885D0D` |
| 1025 移除 `run` 入口预取消检查 | 1/1 | 750 行，提前登记 1 个监听 | `BA7B17DE873E5AF1617F0ECC50C64E544C850DBC4E4665BEA9E8846512426DA1` |
| 858 `compact` 等待取消时丢弃两个 ID | 1/1 | 777–778 行，会话和账号 ID 均为 `undefined` | `2F4E8DAEFE33CA6011DA86ADD75B18D520C810BFE5E56ACDB7573BDA1A0CDE5E` |
| 1010 任意压缩取消后保留 `busy` | 1/1 | 750 行，首次取消后新请求无法进入等待 | `CAAFA3F158DB30E04B493DE4CF8CFF71D6CEE0CCD641FAE8D16B0DC7BEB89412` |

### 原提交 a3af029c 变异自证，行号按该提交（基线 sha256 `30CDF07A8FB49EFB302A94CCDD817F2BA81C882981C7AD21AE598BC775B6F40A`）

| # | 覆盖点 | 变异 | 失败测试/断言 | 恢复后 sha256 |
|---|--------|------|---------------|---------------|
| 1 | 故障映射 | `ACCOUNT_UNAVAILABLE` 返回 `raw \|\| '执行失败'` 替代 `withSuffix('账号不可用')` | D6：`expected 'fatal' to be 'auth'`（`delegateBackend.test.ts:577`） | 一致 |
| 2 | 换号/额度 | 新会话 `openSession` 去掉 `accountId: o.routeAccountId` | jobs 集成：`expected ['a','a'] to deeply equal ['a','b']`（`delegateBackend.jobs.test.ts:245`） | 一致 |
| 3 | 事件 | 回答文本去重 `streamed` 恒为 false | D5：`full.updates` 预期 `[]` 实际多出 `agent_message_chunk`（`delegateBackend.test.ts:402`） | 一致 |
| 4 | 取消 | `run` 的 catch 去掉 `if (o.signal.aborted \|\| stopped) throw new BackendError('已取消', sid, aid)` | D7：`expected 'This operation was aborted' to be '已取消'`（`delegateBackend.test.ts:647`） | 一致 |
| 5 | compact | `compactResultOf` 将 `done` 改为 `{ok:false,detail:'mutated',...}` | compact：`ok:false` 与预期 `{ok:true,before:2000,after:320}` 不符（`delegateBackend.compact.test.ts:152`） | 一致 |

说明：取消路径有两层（`turnResult` 的 interrupted 分支与 `run` 的 catch 映射）；单独改前者测试仍被后者兜住，因此记录的是真正被测试覆盖的 catch 映射变异。

## 装配时要注入什么

1. 在服务装配处创建 `RuntimeRegistry`（`server/src/engine/runtime/index.ts:308` `createEngineRegistry(options)`，需 `machine`、`database`、`resources`，以及 `gate`/`callTool`/`api` 等），并为每种引擎 `register(adapter)`（`claude`、`agy`、`codex`、`codebuddy`、`dsh`、`pi`、`kirocli`；后续新引擎类型会自动纳入目录）。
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
| `server/src/server.ts:1629` | `ScheduleService` 的 `backendFor: (id) => delegateBackends[id]` | 换用目录或更新后的映射。`server/src/scheduler/executors/agent.ts:68` 取后端，71–77 调 `backend.run`，87–88 读取 `BackendError.sessionId/accountId` |
| `server/src/server.ts:1989-1990` | 第 1989 行定义 `delegateModels`，第 1990 行调用旧实例 `.models()` | 可改走通用后端 `models({cwd,refresh,accountId})`，或随旧实例下线一并迁移 |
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
- **压缩时限**。旧 Codex 在请求 `thread/compact/start` 前启动 5 分钟计时，启动成功后仍等完成通知，超时中断并返回 `上下文压缩超时`（`server/src/delegate/codexAppServer.ts:736,1596,1645-1669`）。Pi 也默认 5 分钟（`piBackend.ts:242,799-818`）。Claude 按无输出计时，默认 10 分钟，有输出重置（`claudeBackend.ts:657,1363-1393,1500,1529`）。
- **通用后端的选择**。沿用同样需要等待异步完成通知的 Codex 时限。`delegateBackend.ts:885-889,969,982,996-1011` 从调用 `compact.start` 前起计 5 分钟，即使没有任何 `compaction` 事件也会中止订阅并返回 `{ok:false,detail:'上下文压缩超时'}`。`runtime/compactionWatchdog.ts:4-5,24-30` 只在 `running` 后开始计时，不能覆盖这段空窗。退出时清除计时器和监听。超时或取消时发起关闭，不等待可能阻塞在 `invoke` 后面的关闭操作，并把 close Promise 登记进 `closing`；单测用 `holdClose` 挂住 close，验证到点仍立即返回。`catch` 中「已取消」判断（`:979-980`）在 `timedOut` 判断（`:982`）之前：外部取消与 5 分钟超时同时发生时会抛 `BackendError('已取消')`，优先于返回 `上下文压缩超时`。

## 接线前必须有结论

下列旧后端和任务层路径均相对 `server/src/delegate/`。

### a. 首次更新和空闲超时由哪一层负责

`claudeBackend.ts:657-658,1028-1066` 按无输出时长计时，默认 10 分钟，有工具运行时为 30 分钟。`codexAppServer.ts:1339-1354` 和 `acpPool.ts:1616-1631` 分别处理首包、输出和工具停滞。通用 `run` 没有针对首次更新、持续无输出或工具停滞的看门狗，本地任务层只有 `jobs.ts:2706-2709` 的 `maxJobMs` 总时限兜底。接线前要决定由通用后端还是运行时补齐，并明确首包、输出和工具活动各自的重置条件。

### b. 同会话并发与占用范围

`DelegateJobs` 在单个实例内按 `conversation_id` 防重复启动。`jobs.ts:998,1972-1989,2299` 在读记录前后都检查 `running` 和 `resuming`，`delegate` 拒绝续跑。`delegate_send` 对活跃任务改为追加（2116–2133）。但停止后的上一轮最多等 `prevRunWaitMs`，默认 30 秒（1079、2494–2507）。真正传给后端的是记录里的 `sessionId`（3467–3468、3704）。任务层不能保证同一个 `sessionId` 的所有调用互斥。

`busy` 和 `closing` 只属于一个 `GenericDelegateBackend` 实例，按 `sessionId` 索引（`delegateBackend.ts:696-698`）。`run` 续接和 `compact` 在首次 `await` 前检查并登记占用，新会话在 `onSession` 前登记。`run` 及正常压缩都等自己的 `close()` 完成才释放占用（1089–1091、1178–1189、996–1011 行）。

| 同键状态 | `run` 续接 | `compact` |
|---|---|---|
| `busy` 已占用，含正常关闭或另一请求等待旧关闭期间 | 立即抛 `BackendError('该 conversation_id 正在执行中')`（`CONFLICT`） | 立即返回 `{ok:false,detail:'会话正在执行中，无法压缩'}` |
| 空闲且有已登记的在途关闭 | 占用后等待，关闭完成才续接。默认 30 秒到期抛 `BackendError('等待会话关闭超时，无法继续该会话')`（`CONFLICT`） | 占用后等待，关闭完成才压缩。到期返回 `{ok:false,detail:'等待会话关闭超时，无法压缩'}` |
| 等待期间调用方取消 | 抛 `BackendError('已取消')`，保留传入的会话和账号 ID | 同左 |

等待到期或取消都不触发恢复、重复关闭或移除旧关闭。新请求可再次取得占用，并继续等待原关闭。旧 Pi 的 `waitPrevProc`（`piBackend.ts:323-345`）先等 10 秒、强杀后再等 3 秒。通用后端的 30 秒上限只约束 `closing` 等待。

**跨任务冲突。** 两个 `DelegateJobs` 通过同一后端实例续接同一个 `sessionId` 时，即便 `conversation_id` 不同，后到的 `run` 也可能立即得到占用冲突。两种 `CONFLICT` 文案都落到 `failure.ts:192` 默认的 `fatal`，不会按暂时故障自动重试或换号（`jobs.ts:3864-3876,3894-3895,3922`）。接线时应复用目录中的实例，独立创建后端无法共享占用和关闭记录。

**ACP / Pi 关闭排队。** `runtime/session.ts:94-100,617-618,632-636` 将 `invoke` 和 `close` 串行执行，`runtime/operations.ts:122-125` 等待驱动完成压缩。ACP 和 Pi 可能仍在等待 RPC 或完成事件（`adapters/acp/driver.ts:348-365`、`adapters/pi/driver.ts:274-288`，均相对 `server/src/engine/`）。若宿主取消压缩或压缩超时，驱动却还未返回，排在后面的关闭就无法执行。此时同键 `run` 等满默认 30 秒会得到上述关闭超时 `CONFLICT`，任务可能直接失败。

### c. 运行中注销引擎的返回值

运行中注销引擎会触发会话关闭（`server/src/engine/runtime/index.ts:169-181`、`runtime/engine.ts:31-35`、`runtime/session.ts:270,620-631`）。若在途回合以 `interrupted` 结束且调用方未取消，`delegateBackend.ts:1203-1205` 的 `run` 正常返回 `{stopReason:'cancelled'}`，保留已有回复和会话信息，不抛错。若调用方已取消，则抛 `BackendError('已取消')`。调用方须检查 `stopReason`。`jobs.ts:3764-3772` 对尚无产出且非主动取消的情形有单独处理。

### d. 流式消息去重依赖 `message_start` 或 id

`DelegateEventTranslator` 对无 id 流式消息用 `pendingText`/`pendingThink` 去重；`message_stop` 只清空 `currentMsgId`，保留 pending 内容，直到下一条消息的 `message_start`（`delegateBackend.ts:352-355`）或 assistant 帧消费后（`:425-426`）才清空。因此前提是「下一条消息必须有 `message_start` 或 `id`」：若前一条无 id 流式消息在 `message_stop` 后、下一条无 id 完整帧出现前没有 `message_start`，而新内容相同或为旧内容的子串，会被 pending 的 `includes` 判断（`:391`、`:397`；累计见 `:369`、`:374`；`message_stop` 见 `:359-363`）误吞。当前 7 个 adapter 的正常路径都会发 `message_start` 或带 id，该路径不可达；接线时核对每个 adapter/新驱动是否满足此前提。不改代码。

## 未测项与风险

- 未运行任何真实 CLI、真实账号或网络；测试仅用 `createMockFixture` / `fakeAdapter` / `createHostTestRegistry`。7 个真实 adapter 的完整事件形状、compact 行为、进程启动/关闭耗时均未端到端验证；集成测试用 codex 类型代表通用后端逻辑。
- `compact` 的 `snapshot`、`closed` 分支和游标失效重放未单测。假驱动已覆盖关闭卡在驱动内和排在 `compact.start` 之后两种情况。真实 ACP / Pi 压缩中止后多久能执行关闭、运行时看门狗能否使底层操作及时退出，仍需实机验证。
- 目录监听只覆盖 `kind:'engines'`，账号状态变化/刷新失败保留旧缓存的时序、其他机器引擎变化触发的额外刷新未测；`byId` 启动竞态依赖装配方 `await list()`。
- `DelegateJobs` 的进程级健康检查、孤儿进程检测、browser caller PID 关联、重启恢复中的 `forgetSession`/迁移成功路径（fake adapter 未实现 migrate）未在集成测试覆盖；这些在省略可选方法后会退化或依赖新运行时。
- 同键两次登记关闭只用探针构造，公开流程未复现。入口预取消覆盖公开方法的提前退出，未直接触发私有 `waitClosing` 的预取消分支。未覆盖多个后端实例操作同一会话、跨 `DelegateJobs` 实例冲突、运行中注销引擎、取消与慢启动交错或 `run` 自身的关闭长期阻塞。未做真实引擎性能与加载时间基准。
