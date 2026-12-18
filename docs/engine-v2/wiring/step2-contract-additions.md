# engine-v2 第 2 步契约只增包接线说明

初版 `5458fa0e` 增加可选契约字段和 `RegistryOptions.onEvent`。独立验收后修复了会话通知时机、顺序与 status 去重。下表旧定义行号以初版提交前为准，括号内为初版提交后的行号。

## 新增项一览

| # | 位置与最终类型定义 | 用途 | 旧定义依据 | 后续消费包 |
|---|---|---|---|---|
| 1 | `shared/src/engine/contract.ts:316` `ConfigureSession` 新增 `permissionMode?: EngineSettings['permissionMode'];`（321）与 `ultracode?: boolean;`（323）；未加 `engine?`（引擎选择留在宿主层） | 会话创建/修改配置时可携带权限模式与 ultracode；`permissionMode` 复用现有 `EngineSettings.permissionMode` 类型，避免两处漂移 | `EngineSettings.permissionMode`：`shared/src/engine/contract.ts:448`（当前 456，类型定义 `shared/src/protocol.ts:2330` 当前 2331，`PermissionMode = 'auto' \| 'plan'`）；`SessionConfig.ultracode`：`shared/src/protocol.ts:2337`（当前 2338） | P1-e2 会话配置持久化；运行时 `configure`/`open` 透传 |
| 2 | `shared/src/engine/contract.ts:502` `EngineCompaction` 新增 `origin?: 'manual' \| 'request' \| 'threshold' \| 'idle' \| 'presend' \| 'native';`（506）、`startedAt?: number;`（508）、`stage?: 'waiting' \| 'check' \| 'compact' \| 'restore';`（510）；`phase` 保持 `'running' \| 'done' \| 'failed'` | 压缩状态机可上报来源、开始时间与细阶段；注释已写明 `stage` 只在 `phase === 'running'` 时有意义 | `CompressionProgress`：`shared/src/protocol.ts:3800-3807`（当前 3805-3812）；`origin` :3801、`phase` :3802（细阶段）、`startedAt` :3803 | P1-d2 压缩状态机；后续 bridge/前端展示压缩进度 |
| 3 | `shared/src/engine/contract.ts:385` `EngineQueueItem` 新增 `heldReason?: 'compact' \| 'restart';`（393）与 `state?: 'pending' \| 'started' \| 'held';`（395） | 表示队列条目暂存原因与状态，支撑压缩/重启暂停队列后的恢复 | 旧 `QueueItem`：`shared/src/protocol.ts:3083-3091`（当前 3084-3092，`held?: 'compact' \| 'restart'` 在 3090 当前 3091，注意旧字段名是 `held`，本包按任务要求新增为 `heldReason`）；`QueuedMessageState`：`server/src/claude/queueStore.ts:9`；`QueuedMessageHeldReason`：`:10`；参考 `manager.ts:2491-2571`。`source?` 原本已存在于 `shared/src/engine/contract.ts:390`（`source?: EngineMessage['source']`，取值 `'user' \| 'system' \| 'peer'`），已覆盖旧 `QueuedMessage.source`（`queueStore.ts:19`，`CosyeeUserEvent['source']`：`shared/src/protocol.ts:3076` 当前 3077，取值 `'system' \| 'peer'`），故未改动 | P1-d2 held 队列 / 压缩状态机 |
| 4 | `shared/src/protocol.ts:3465` `status` 帧增加可选 `code?: EngineErrorCode`（保留 `error?: string`、`epoch?`、`seq?`） | 让引擎错误码可随状态帧传递，不必从文本反推；`code` 类型复用 `EngineErrorCode` | 见下节「第 4 项核查结论」 | P1-e1 bridge 补帧（在 `bridge.ts` 的 `status()` 中传 `event.data.error?.code`） |
| 5 | `server/src/engine/contract.ts:485` `ResourceRequest` 新增 `permissionMode?: PermissionMode;`（494，注释注明资源层按权限模式（例如 plan）裁剪工具） | 资源解析层（`resolveResources`、工具/Skill/MCP 清单）可按权限模式裁剪工具；仅服务端内部类型 | 同第 1 项：`EngineSettings.permissionMode`：`shared/src/engine/contract.ts:448`（当前 456），`PermissionMode`：`shared/src/protocol.ts:2330`（当前 2331） | 资源层权限模式（resolver / `resolveResources` 调用方接线，后续资源层与宿主装配包） |
| 6 | `server/src/engine/runtime/index.ts:31` `RegistryOptions` 新增 `onEvent?: (sessionId: string, event: EngineEvent) => void;`（28-30 注释）；运行时在 `session.ts` 最小接线 | 每个会话事件在持久化之后同步调用一次，供宿主做用量账本事件抽取与全局通知；监听器异常隔离、不改变事件内容 | 现有会话事件类型 `EngineEvent`（`shared/src/protocol.ts` / `shared/src/engine/contract.ts` 现有事件映射） | 宿主接线消费 `onEvent`：用量账本与全局通知（P1-e / 宿主装配） |
| 7 | `shared/src/protocol.ts:3597` 带 `sessionId` 的 `{ t: 'error'; message; sessionId }` 成员补 `epoch?: string; seq?: number` | 与经 `marked()` 发出的其他带会话帧保持一致；压缩失败等 error 帧运行时实际会带这两个字段 | `consumers/bridge.ts:428-431` 压缩失败 `error` 帧经 `add`→`marked`（`bridge.ts:69-71`）发出，运行时带 `epoch/seq`；旧 protocol 成员 `shared/src/protocol.ts:3592` 未声明 | P1-e1 bridge 补帧与前端错误帧类型消费 |

说明：第 3 项中旧 `QueueItem` 的字段名是 `held?`，本包按任务书要求新增 `heldReason?`（与 `queueStore` 的 `heldReason` 命名一致），未修改旧 `QueueItem` 定义；`source?` 因已存在而未重复新增。

## 第 4 项核查结论

按仓库实际旧协议核对：

- 改动前 `HEAD` 的 `shared/src/protocol.ts:3462`：
  `{ t: 'status'; sessionId: string; status: RunStatus; error?: string; epoch?: string; seq?: number }`，确实只有 `error?: string`，没有 `error.code` 或 `code`。
- `EngineErrorCode` 与 `EngineError.code` 已存在于 `shared/src/engine/contract.ts:25-50`、`:52-60`（当前同位置）。
- 新 `bridge` 的 `status()`（`server/src/engine/consumers/bridge.ts:386-395`）只传 `error` 文本，未传错误码；会话状态事件本身带 `error?: EngineError`（含 `code`）。压缩失败 error 帧（`bridge.ts:428-431`）经 `marked()` 带上 `epoch/seq`。

协议增加可选 `code?: EngineErrorCode`。验收修复后，`bridge.ts:73-75,303-305,386-395,416-424` 对快照、`status`、`turn.end` 和 `closed` 使用同一去重键。键按顺序编码状态、错误文本和错误码，只有错误码变化也发帧。P1-e1 仍需在快照和增量的 status 帧中填入可选 `code`。

## onEvent 接线与提交时机

`server/src/engine/runtime/index.ts:26-31` 约定每个会话内按持久化顺序同步通知。宿主通过 `RegistryOptions.onEvent` 接收事件副本，用于用量账本和全局通知。

- `runtime/events.ts:56-74` 的 `SessionEvents.publish` 更新状态、写入重放窗口并唤醒订阅者后，返回写入的事件。`runtime/session.ts:60-68` 绑定实例方法并使用它的返回值，因此 `operations.ts` 直接发布的 `settings` 也使用相同的事件封装。
- `session.ts:46-48,154-187` 维护会话内通知队列。每层 `publishPersisted` 记住进入时的队列长度，执行发布和持久化。内层成功只退出本层，失败截掉本层及其嵌套调用追加的通知并重新抛错。最外层成功后依次派发。监听器同步重入时，新事件等当前批次派发完再处理，已有的第二个 `request.closed` 会先于重入产生的 `request` 送达。
- `session.ts:130-135,248-250,310-316` 在 `rememberRequests()` 保存请求列表后才允许派发。普通消息和用量事件沿用先写入再发布的顺序。
- `store.ts:67-83` 的 `Store.transaction` 同步执行，根事务在 `COMMIT` 后返回，嵌套事务使用保存点，失败回滚并抛错。`session.ts:185-187,208-215,225-228,282` 将开始回合、结束回合和插话交付的事务调用整体包在 `publishPersisted` 内。这样 `turn.start`、`request.closed` 和事务中的队列、消息事件都等提交完成才通知。
- 回滚时丢弃的是 `onEvent` 的待发通知。既有的内存状态和重放窗口仍在 `publish` 时更新，SQLite 回滚不会撤回已写入窗口的事件。若将来要求回滚同步撤销内存状态和重放，需要单独处理这两个写入点。
- `session.ts:137-152` 在派发前执行一次 `structuredClone`。克隆失败用 `console.warn` 记录事件种类和序号，跳过该条，不输出载荷。监听器同步抛错走已有的可选日志，后续事件继续派发。未配置监听器时不入队、不克隆。同步回调会占用发布线程，耗时随载荷大小和监听器工作量增加。

### 已知边界

- 事务回滚后内存状态与重放窗口不恢复：这是初版之前的既有行为，与 `5458fa0e^` 一致。`publish` 会先更新内存状态和重放窗口，SQLite 回滚不会撤回这些写入。
  - `startTurn` 回滚：`state()` 仍为 `status: 'running'`、`turn` 为 `t1`，重放有 `turn.start`，而 store 中没有该回合。
  - `end` 回滚：重放有 `request.closed`，而 store 仍保留该请求；重启读回该过期请求（会话构造时置 `stale: true`）。
  - `steer.consumed` 回滚：重放有 `queue` 和 `message`，重启后队列又从 store 读回该消息。
- 本包新增的差异只有：回滚时 `onEvent` 通知被丢弃，而重放窗口仍保留未落盘事件。只在 SQLite 事务失败（IO/磁盘异常）时出现。定案：本包不改，列为后续待办。
- 对能通过 `JSON.stringify` 但无法被 `structuredClone` 克隆的载荷，`onEvent` 路径会用 `console.warn` 告警并跳过本条通知，持久化与后续通知不受影响。读取时是否抛出 `DataCloneError` 取决于克隆的内容（`runtime/events.ts:63-71,86-97`、`runtime/session.ts:116-119,137-146`）。
  - `contract.additions.test.ts:350-358` 的 `message` 含函数且没有 `turnId`。用较早的游标迭代 `events()`，读到这条消息时会抛错。用已越过它的游标继续读取、无游标读取快照或调用 `state()` 都不会因它抛错。
  - 带有效 `turnId` 的消息还会进入 `turnMessages`，只要该消息仍在其中，读取快照也会抛错。`turn.start` 和 `turn.end` 会清空这个窗口。`message` 本身不写入会话状态（`shared/src/engine/state.ts:74-77`）。如果其他事件把不可克隆的值写进状态，在该值移除前，`state()` 和读取快照都会抛错。

## 独立验收修复验证

`contract.additions.test.ts` 新增 6 例（因本轮补测插入，原 6 例现位于 `:228-389` 区间），覆盖同步重入、嵌套持久化、副本深改与返回值、克隆失败、开始与结束回合的事务回滚。`consumers/bridge.test.ts:82-100` 从含错误的快照开始，验证相同错误码仍去重，只有错误码变化时保留帧。

原实现上新增 7 例均失败。原实现已有克隆，深改用例在 `publish` 返回空值处失败。单独把原实现改为直传后，同一用例在重放的嵌套选项值处失败。

每次只改一个文件并运行对应测试文件，Vitest 均以 1 退出。每次恢复后重新计算 SHA256，均与变异前一致。

| 变异 | 失败数 | 变异前与恢复后的 SHA256 | 变异时的 SHA256 |
|---|---:|---|---|
| 原版 session.ts 直传事件（含原有失败） | 6/12 | `CEBF0B917532E492DBFB057D62D597C305312C301B3C5F2591B507EF2E9BE480` | `685B746E542C2D1C458363DB5C6C67D3BE72BFEA106CD1A481637A64668FB3EF` |
| session.ts 直传事件（M2） | 2/12 | `5AC67741BA12CF28F72DB2E2C8D0F15F6650ED4660B437805A61CACDF0738514` | `2E458F8B02BC6A8FB726A22B50EA2F5CCD070AF6CFD7825E4EC70F0723BFECAE` |
| session.ts 重入时直接派发 | 1/12 | `5AC67741BA12CF28F72DB2E2C8D0F15F6650ED4660B437805A61CACDF0738514` | `288744065634F906B96396B4239996A7F4D172E818870CA920D40C0FB6CC31F8` |
| session.ts 内层清零持久化深度 | 2/12 | `5AC67741BA12CF28F72DB2E2C8D0F15F6650ED4660B437805A61CACDF0738514` | `755972DDFF239C13770B36DE4593449E30AF0E3F68E6968CAD0FDCF31DDB2A89` |
| session.ts 取消事务外的通知延迟 | 2/12 | `5AC67741BA12CF28F72DB2E2C8D0F15F6650ED4660B437805A61CACDF0738514` | `72C09CFA4241159C2981B488BF638AF33C94B2E7B2CE8832043C4493D4243A5F` |
| bridge.ts 去重键去掉 code | 1/21 | `71764C3D57F9A4C54265E208E9163285144C8EB22A2C9064529FA16191EBD07D` | `3B9979497ED44434FBCB6C47B6D9529AF1391376C6E3758DBBEB1EF6C60DEF30` |

恢复后，runtime 和 consumers 共 271 例、契约 12 例、shared 35 例全部通过。`npm run typecheck` 与 `npx tsc -p server/tsconfig.json --noEmit` 退出码均为 0。

## 通知语义补测（独立验收补漏）

`contract.additions.test.ts:267,287,391` 补 3 例，覆盖 3 处核心修复行（用例总数 12 → 15）：

- `:267` 监听器多层重入发布（level-1 → level-2 → level-3），此后不再 publish；断言最外层 publish 返回前 3 条通知全部送达，通知序号与 `events()` 重放序号完全一致且各恰好一次。
- `:287` 派发中监听器先发布会入队的普通事件 `queued-Q`，再执行持久化失败的内层 `turn.start` 事务（store.transaction 注入写入失败）；断言只撤销本层追加的 `turn.start` 通知，queued-Q 与随后 publish 的事件按序送达，store 无回滚回合。
- `:391` `steer.consumed` 所在事务回滚（注入 store 写入失败），断言 `queue` 与 `message` 通知均不发出，store 队列仍保留该消息。

变异记录（每次只改 `session.ts`，运行 `npx vitest run src/engine/contract.additions.test.ts`，变异前、变异时、恢复后均记 SHA256；基线 `5AC67741BA12CF28F72DB2E2C8D0F15F6650ED4660B437805A61CACDF0738514`）：

| 编号 | 变异 | 失败数 | 变异时 SHA256 | 新用例抓到的结果 |
|---|---|---:|---|---|
| S3 | `flushNotifications` 的 `while (this.notifications.length)` 改为 `if (...)` | 1/15 | `81DF34C7832F3E8B830F0670FFD82118723D61D2D2FA64D28A6F96A8C5DD1989` | `监听器多层重入发布时在最外层返回前按序送达且不重复` 失败（只收到 seq 1，缺 2、3） |
| S4 | `publishPersisted` 的 `const start = this.notifications.length` 改为 `const start = 0` | 1/15 | `65774FBFDE4057A53B24B4050D5E9845A1461A9D4666BC96C215A79913634E9F` | `派发中内层持久化失败只撤销本层通知，已入队的通知仍送达` 失败（queued-Q 丢失，只收到 seq 1、4） |
| S13 | `steer.consumed` 的 `this.transaction(...)` 改回 `this.store.transaction(...)` | 1/15 | `B278A2A4242CD575EB717A3C43E5D27091EC6B458FC9837FFF2CC136C4D0B32D` | `steer.consumed 事务回滚时 queue 与 message 通知均不发出` 失败（收到 `queue`、`queue`、`message`） |
| S8 | 包装器返回事件的浅拷贝（下方 diff） | 0/15（弱等价存活） | `2936C609482700FD2BCD41C30EF987AFE734EE8840E79C73E8675C8B331E1B8B` | `contract.additions.test.ts:329-346` 比较返回值与重放事件的字段。外层对象身份变化不影响字段，监听器和重放仍各自收到克隆副本。 |

S8 复现时仅替换 `server/src/engine/runtime/session.ts:67`，保持 UTF-8、LF 和文件末尾换行不变。

```diff
--- a/server/src/engine/runtime/session.ts
+++ b/server/src/engine/runtime/session.ts
@@ -64,5 +64,5 @@
         this.notifications.push(event);
         this.flushNotifications();
       }
-      return event;
+      return { ...event };
     };
```

本次用 Vitest 的 Vite `load` 钩子加载上述变异后的完整源码，按转换前的文件字节计算 SHA256。契约测试 15 例通过、0 例失败，退出码 0，1 个变异中存活 1 个。卸载钩子后重读原文件，SHA256 与变异前一致。

每个变异恢复后 `session.ts` SHA256 均回到基线 `5AC67741BA12CF28F72DB2E2C8D0F15F6650ED4660B437805A61CACDF0738514`。未变异代码上 15 例全部通过。

补测后复跑：`contract.additions.test.ts` 15 例、`runtime` 8 个文件 179 例、`consumers` 7 个文件 93 例全部通过；`npx tsc -p server/tsconfig.json --noEmit` 与 `npm run typecheck` 退出码均为 0。

## 原提交 5458fa0e 的测试与验证

新建 `server/src/engine/contract.additions.test.ts`（6 例）：

- 类型层：`expectTypeOf` 双向/等价断言与编译期赋值对照，`@ts-expect-error` 负例，验证所有新字段可选、旧字面量不加新字段仍可编译、取值联合与旧定义一致（含 `engine` 未加入 `ConfigureSession`、`status.code` 与 `EngineError.code` 一致、error 帧 `epoch/seq` 类型、`onEvent` 函数签名、`ResourceRequest.permissionMode` 等）。
- 运行时 `onEvent`：
  1. 一个回合的事件调用一次、`seq` 从 1 连续递增，与 `session.events({ epoch, seq: 0 })` 重放逐条一致；在监听器回调中检查持久化先于通知（`turn.start` 已有 turn、assistant message 已在 history、`usage` 已挂到 turn、`turn.end` outcome 为 ok）；持久化事件顺序与 history entries 正确。
  2. `request`/`request.closed` 事件：通知时 `store.get(...).requests` 已落盘 / 已移除，`seq` 连续。
  3. 监听器在每个事件都抛错：会话连跑两个回合均 ok，`usage`/`turn.end` 照常出现，history 为 4 条 entries、2 个 ok turns 且每 turn 有 1 条 usage，`registry.watch` 仍收到 session 变更，重放事件流完整；关闭并重开同一 SQLite 文件后 history/turns/usage 仍在。
  4. 不配置 `onEvent`：事件 kind 序列为 `['status','status','turn.start','message','message','usage','turn.end']`，history 与 turn 结果不变。

执行结果（工作树内执行，均使用临时 `COSYEE_HOME`、`COSYEE_PORT=0`，测试内部临时 SQLite 目录用完即删）：

- `cd server && npx vitest run src/engine/contract.additions.test.ts` → **1 个文件、6 例全部通过**。
- 回归 `cd server && npx vitest run src/engine/runtime src/engine/consumers` → **15 个文件、265 例全部通过**。
- 全仓 `npm run typecheck`：开发过程中 server 工作区曾因并行改动包未提交的 `src/engine/adapters/pi/driver.test.ts(204,63): TS2769` 报错（非本包）；该改动包随后已自行提交，提交前最终复跑 `npm run typecheck` 在 shared、server、web、desktop 四个工作区全部通过（退出码 0），本包文件 0 条类型错误（修正测试中可选字段的 `| undefined` 与 `Exclude<..., undefined>` 断言后确认）。
- 未运行真实 CLI、未启动服务、未联网；测试进程均已结束，无常驻进程。

## 原提交 5458fa0e 的变异自证（3 处，均已恢复并核对 SHA256）

备份位于系统临时目录 `C:\Users\dane\AppData\Local\Temp\engine-v2-contract-mut\`（不在工作树内）。备份时：
- `server/src/engine/runtime/session.ts` SHA256：`CEBF0B917532E492DBFB057D62D597C305312C301B3C5F2591B507EF2E9BE480`
- `shared/src/engine/contract.ts` SHA256：`DF2FE1C42A119EB60DB80F969D1721483EDEBDF35A571C2B2562D244108CD8B7`

1. **onEvent 去掉异常隔离**：删除 `notifyEvent` 的 `try/catch`，直接 `listener(...)`。运行 `npx vitest run src/engine/contract.additions.test.ts` → 1 例失败（「监听器抛错被隔离：会话继续运行，事件照常持久化」，退出码 1；监听器异常中断会话，测试清理时 SQLite 句柄未关闭报 EBUSY）。恢复 `session.ts` 后 SHA256 与备份一致，6 例通过。
2. **origin 改名**：将 `shared/src/engine/contract.ts:506` 的 `'presend'` 改为 `'presendX'`。运行 `cd server && npx tsc -p tsconfig.json` → 退出码 2，`src/engine/contract.additions.test.ts(22,10)` 与 `(88,62)` 类型断言失败（`origin` 与旧 `CompressionProgress['origin']` 不再一致）。恢复后 SHA256 与备份一致。
3. **通知移到持久化之前**：把 `publishPersisted` 改为先 `emit()` → 通知监听器 → 最后 `persist()`。运行 `npx vitest run src/engine/contract.additions.test.ts` → 「request 类事件先落盘再通知」失败，记录到 `request 通知早于落盘` 与 `request.closed 通知早于落盘` 两项。恢复 `session.ts` 后 SHA256 与备份一致，6 例通过。

（第 3 处首轮修正前，测试在监听器回调内直接 `expect`，被 `notifyEvent` 的隔离 `catch` 吞掉导致未失败；已将回调内断言改为收集 `failures` 并在回调外 `expect(failures).toEqual([])`，重新在变异下确认失败后再恢复。）

## 原提交 5458fa0e 的未测项与说明

- 未接线真实宿主入口、`server.ts`、`http.ts` 或旧 `Manager`；未验证 `bridge`/`main`/`operations` 下游对新字段的实际消费（后续 P1-e1、P1-d2、P1-e2 包）。
- 未修改 `consumers/**`（bridge 补帧、无泄漏的 status `code` 透传尚未实现）；未改 `runtime/events.ts`、`runtime/operations.ts`、`host/**`、`adapters/**`、`web/**`、`progress.md`、`docs/hello/`（均不在本包允许文件范围）。
- 未测试真实 CLI 进程、真实账号、网络、VM/远程链路；未运行全仓所有测试（仅运行契约测试、runtime 与 consumers 回归及 typecheck）。
- `onEvent` 的同步监听器若耗时过长会阻塞事件发布；当前未做异步调度或背压（符合任务要求的同步语义）。
