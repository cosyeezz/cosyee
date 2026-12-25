# 第七阶段 A3 新用量账本：接线说明

> 现状：已去掉新用量开关（`COSYEE_USAGE_V2` 不再读取）与手动 `adopt` 切换。生产入口改为 `server/src/autoUsageBooks.ts`（`openAutoUsageBooks`）：所有用量只写新账本，旧 `usage-ledger.sqlite` 后台只读导入并保留原文件；新账本打不开时报「用量账本不可用」，不影响启动和对话，也不补记（详见 [usage-service.md](../../hello/engine/usage-service.md)）。下文保留第七阶段接线记录。

原接线说明记录的是 `server/src/usageBooks.ts` 过渡方案；行号来自接线前的 engine-next `6656feb6`。

## 切换与恢复

- 新用量关闭时只用旧账本。开启且已有旧文件时双写、读旧；没有旧文件时直接正式。`GET /api/usage-v2/status` 的 `official` 表示当前读取口径，`adoption` 给出切换进度、核对报告和错误。
- 仅界面会话显式 `POST /api/usage-v2/adopt`（JSON `{}`）启动迁入，202 只表示已受理。先迁入，再暂扣旧写入、刷新旧账、补迁、核对；提交和逐笔投影不同步，缺笔时最多再核对四次。请求或额度快照仍有遗漏则不切换，暂扣项补回旧账。非零 `missing` 不允许跳过核对。成功写入 `usage-v2/official.json` 后只读写新账本，保留旧文件。
- 正式后新库打不开，暂记旧账，四个读取接口返回 503；恢复启动后补录旧文件中的新增量。核对期间进程崩溃，暂扣的旧写入可能缺失，新账仍走待投递表。

## 打开

```ts
const usage = await openOfficialUsageHost({
  dir: path.join(dataHome(), 'usage-v2'),
  price: () => pricing.table(),
  accountInfo,                       // 与现在传给 createLedger 的同一个函数
});
```

| 返回 | 用途 |
|---|---|
| `sink` | 交给 `setLedgerSink`。同步写入本机待投递表就返回，约 0.06 毫秒，从不抛错 |
| `engine({ registry, accountKind, metadata?, skip?, onIssue? })` | 返回 `{ onEvent, … }`，每个注册中心建一个，`onEvent` 传给 `RuntimeRegistry` |
| `reader` | 异步的 `list`、`detail`、`summary`、`sessionRequests`，公式与旧账本共用；账本不可用时抛错，不返回空账。含空格、中文等不合规的标识在账本里只存摘要，读取时换回原文；像密钥的和超过 1,024 字的不留原文，显示摘要（额度快照里的账号除外，它原样保存）。空字符串按没有处理，空的请求编号显示摘要。只读最近 180 天，与旧账本的清理期限相同 |
| `importLegacy(file, signal?)` | 只读旧库，补进新账本。可中断、可重跑，不自动启动 |
| `reconcile(file, signal?)` | 逐笔对账，只读不修正。`names.missing` 是还原不了的标识数 |
| `status()` | 待投递、丢失、入账异常、迁移进度 |
| `request`、`stop` | 与镜像方式相同。`stop` 可重复调用，没送完的留在待投递表，下次启动接着送 |

## 接线与验收

| 位置 | 改法 | 怎么验 |
|---|---|---|
| `server.ts` 2372-2410 | 改开 `openOfficialUsageHost`。对账期 `setLedgerSink` 传一个同时转给 `ledger.sink` 和 `usage.sink` 的对象，去掉 `onCommitted` 和 `backfill`；切换后只传 `usage.sink`，不再建 `createLedger` | 对账期跑一段后 `reconcile` 的 `missing`、`different` 为空，或能逐项解释 |
| `server.ts` 2413、`claude/manager.ts` 374、905、1303、3663-3700 | 先弹卡扣住消息，再异步查询窗口。只有同一张卡仍待答才补百分比；失败保留美元估算 | 订阅账号的压缩卡仍显示占额度的百分比；账本不可用时卡片照常弹出 |
| `server.ts` 2766、`http.ts` 219-221 | `usageV2` 和 `ledger` 分别使用 `UsageBooks` 的 `api` 和 `reader` | 类型检查 |
| `http.ts` 3854、4208、4229、4239 | 四处加 `await`；`reader` 抛错时回 503，不要回空列表 | 关闭账本后四个接口都是 503 |
| `server.ts` 3092、3106、3227 | 停服先停主会话、委派和注册中心，最后才 `setLedgerSink(null)` 和 `usage.stop()`，避免在途请求漏记 | 停服时正在跑的请求，重启后能在账里查到 |
| `engine/host/assemble.ts` 85、`localTypes.ts` | `LocalDualOptions` 加可选的 `onEvent`，传给 `RuntimeRegistry`。`registry` 用回调延后读取：`usage.engine({ registry: () => registry, … })` | 发一条 Codex 消息，账里正好一笔 |
| `accountKind(ref)` | Codex 用 `codexAccountKind`，Pi 用 `piAccountKind`，其余用 `resolveLedgerAccountKind`（`manager.ts` 4197）。查不到返回 `undefined`，不要猜 | `status().issues` 里没有 `missing-account` |
| `skip` | 传 `s => s.type === 'claude' && s.kind === 'chat'`，原因见下节 | Claude 主会话每个请求只有一笔 |
| `claude/manager.ts` 4981-5000 | 切换后去掉 Codex、Pi 的 `onMainUsage`。对账期可以留着，它与引擎事件用同一个请求号，会合并成一笔 | 切换前后同一段对话的笔数相同 |

委派、标题、翻译、邮件仍走 `emitLedgerRequest`，不用改。永久删除会话时不删账目，与现在一致。

工作线程仍是现有的 `storage-worker`，打包脚本不用改。

## Claude 主会话为什么先不走引擎事件

引擎事件的用量没有以下内容，帧采集 `ClaudeSessionCollector` 都有：

- 快速模式和美国地域，影响单价；
- 每轮总量与逐笔之和的差额，即 CLI 自己发的内部请求；
- 子代理结束后从会话记录补齐的请求；
- 额度事件，以及 Kiro 账号轮末的余额查询。

两边的请求号也不同：帧采集用 `message.id`，适配器优先用 `requestId`，同时开会记两次。所以主会话继续由帧采集写，经 `sink` 进新账本；Claude 自动化没有帧采集，走引擎事件。以后要统一到引擎事件，得先在契约里补上前三项。

`final` 目前对 Claude 主会话不起作用，它按精确值取较大者，与旧账本相同。

## 七个引擎的口径

| 引擎 | Token 和缓存 | 费用 | 额度快照 |
|---|---|---|---|
| Claude | 输入、5 分钟写、1 小时写、读、输出、推理 | 按价格表；快速模式和美国地域单独计价 | 5 小时、周、按模型的周 |
| Codex | 缓存写入不报，记为未知；计价时按没有写入算，并附警告 | 按价格表 | 按服务端给的窗口时长分 5 小时或周 |
| Agy | 先记临时估算，轮末用整轮分摊替换，都标为估算 | 按价格表，标为估算 | 按模型组分 5 小时和周 |
| Pi | 推理量不报，记为未知；模型名去掉“供应商/”前缀 | API 账号有自报美元时记为实际花费，其余按价格表 | 无 |
| CodeBuddy | 按上报记 | 积分单独记，同一请求取较大值 | 有，来自账号额度查询 |
| DSH | 按上报记 | 按价格表；不认识的模型标为未计价 | 无 |
| Kiro | 只报积分时，全部 Token 记为未知，不写成 0 | 积分 | 月度积分的已用和上限 |

订阅账号自报的美元只作参考，不算实际花费。

## 合并和迁移

- 同一请求按“临时估算 < 整轮分摊 < 精确 < 最终”合并，低的盖不掉高的。同为精确各字段取较大值；同为最终以后到的为准，可以下修。发生时间、账号、会话以首次为准。
- 积分和美元按同样的等级取：同为估算或同为精确取较大值，否则以等级高的为准，没有才用另一方；最终值报 0 就是 0。估算的美元不会补进精确值，否则会变成实际花费。
- 归类（主会话、子代理、委派）、快速模式、美国地域跟随等级高的那次上报。等级低的或什么量都没报的后到时不改这三项，子代理名、模型和强度只补空。
- 迁移对旧库只读。旧库主文件逐字节不变，旁边可能多出空的 `-wal` 和 `-shm`。回退就是装回 main，旧库可以直接用；之后再升级，重跑迁移只补新增部分。
- 切换时的顺序：停旧账本写入 → `importLegacy` → `reconcile` → 开放读取。迁移前读新账本，历史会不全。
- `usage-v2` 目录多一个 `intake.db`（待投递和请求归属）和一个 `import.json`（迁移进度）。用量库运行时占用 64 MB 预留日志。

## 限制

- 整机断电可能丢最后几笔还没送达账本的用量；进程崩溃不会丢。
- 首次入账时没有会话、后来才知道的，新账本保留首次的值，旧账本会补上。`reconcile` 会列为差异。
- 等级低的后到、或等级变化时，归类、快速模式、地域、名称和积分的取法比旧账本严（旧账本一律后到覆盖，积分一律取较大）。这类请求 `reconcile` 会列为差异，以新账本为准。
- `request` 的明细查询直接读账本，不合规的标识在那里仍显示摘要。镜像方式遇到不合规的账号或会话会整笔拒收，新入口不会。
- 订阅账号的参考美元：同一请求有几次上报，其中有的什么用量都没报，恰好又在提交后、清除待投递前崩溃，重放可能多出一个版本并改动参考美元。用量、积分和实际花费不受影响。
- 本阶段不清理热数据，所以清理前的源端决定协议只有测试，没有接线。
- 旧链路的非 Claude 自动化没有找到记账入口，A5 核对。
