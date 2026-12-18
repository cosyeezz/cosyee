# engine-v2 第 2 步契约只增包接线说明

本包只做契约的只增不改扩展与第 6 项 `RegistryOptions.onEvent` 的最小运行时接线，不改 bridge、main、cards、routes、operations、store、events 的行为。旧定义行号均按改动前 `HEAD` 核对（括号内为改动后的当前行号，便于在提交后的工作树定位）。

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

结论：旧 protocol 的 status 帧本身没有 `error.code`，故按任务书分支新增可选 `code?: EngineErrorCode`，不改 bridge。后续 P1-e1 在 `bridge.ts` 的 `status()` 中把 `event.data.error?.code` 填进 `code` 即可；注意当前 `statusKey()`（`bridge.ts:73-75`）只按 `status + error` 文本去重，若仅错误码变化而文本相同，后续补帧时需评估是否把 `code` 纳入去重键。另：旧 error 成员缺少 `epoch/seq` 的情况已在第 7 项补上可选类型，未改 bridge。

## onEvent 接线方式、diff 与影响

### 位置

- `server/src/engine/runtime/index.ts:26-31`：`RegistryOptions` 增加可选的 `onEvent`，注释约定「每个会话事件在持久化之后同步调用一次，按会话内事件顺序；监听器异常被隔离，不影响会话、事件持久化或其他监听器。监听器收到副本，修改它不会改变事件内容」。
- `server/src/engine/runtime/session.ts`：
  - `:46` 新增 `private deferNotify?: EngineEvent[]`；
  - `:57-73` 构造函数在创建 `SessionEvents` 后包装 `stream.publish` 实例方法；
  - `:142-150` `notifyEvent` 调用监听器并 `structuredClone` 事件、隔离异常；
  - `:153-163` `publishPersisted(emit, persist)` 先发布并持久化，再按序通知；
  - `:135-139` `closeRequests`、`:224-227` `exit` 的 stale request 分支、`:286-289` `receive` 的 `request`/`request.closed` 事件均走 `publishPersisted`。

未改 `runtime/events.ts` 与 `runtime/operations.ts`（不在允许修改范围）。为覆盖 `operations.ts:102` 直接调用 `s.stream.publish('settings', ...)` 的事件，以及 `events.ts` 中 `SessionEvents.publish` 生成的事件，采用替换实例上 `stream.publish` 包装器的方式：

```ts
// session.ts 构造函数（摘录）
const stream = this.stream;
const publish = SessionEvents.prototype.publish as (
  this: SessionEvents, kind: Exclude<keyof EngineEventMap, 'snapshot'>, data: unknown,
  ts?: number, envelopeTurnId?: string,
) => void;
stream.publish = ((
  kind: Exclude<keyof EngineEventMap, 'snapshot'>, data: unknown, ts = Date.now(), envelopeTurnId?: string,
) => {
  const turnId = envelopeTurnId
    ?? (kind === 'turn.start' ? (data as EngineEventMap['turn.start']).turnId : stream.state.turn?.turnId);
  const event = { v: 1, sessionId: this.sessionId, epoch: stream.epoch, seq: stream.seq + 1,
    ts, kind, data, turnId } as EngineEvent;
  publish.call(stream, kind, data, ts, envelopeTurnId);
  if (this.deferNotify) this.deferNotify.push(event);
  else this.notifyEvent(event);
}) as SessionEvents['publish'];
```

### 语义与顺序

- 所有会话事件先由 `SessionEvents.prototype.publish` 应用状态、入补发窗口，再通知 `onEvent`；事件对象与 `stream.publish` 生成的一致（`v/sessionId/epoch/seq/ts/kind/data/turnId`），每个事件恰好调用一次，`seq` 连续。
- `publishPersisted` 用于发布事件后还需要 `rememberRequests()` 落盘记录的路径：`receive` 的 `request`/`request.closed`、`closeRequests`（`turn.end`/`exit` 关闭请求）以及 `exit` 错误分支的 stale `request` 重发。它先临时收集事件，执行 `emit()` 与 `persist()`，再按序通知；监听器看到的是已写入 SQLite 的记录（例如 `request` 时 `store.get(...).requests` 已含该请求，`request.closed` 时已移除）。
- 其他事件（含 `operations.ts` 直接发布的 `settings`、`turn.start`、`message`、`usage`、`turn.end` 等）在 `receive`/`events.ts` 中已先持久化（如 `store.start`、`store.frame`、`store.usage` 在发布前完成），包装器发布后立即通知。
- `notifyEvent` 对监听器做 `try/catch`，异常只以 `warn` 记录（`this.registry.options.log?.('warn', '会话事件监听器执行失败')`），不影响会话、事件流、持久化或 registry 其他监听器；监听器收到 `structuredClone(event)` 副本，修改副本不会改变事件内容。
- 不配置 `onEvent` 时：`notifyEvent` 直接返回，`deferNotify` 仅在 `publishPersisted` 中短暂使用，会话与原行为一致；所有测试（含 runtime/consumers 回归）通过。
- 性能影响：配置了 `onEvent` 时每个事件多一次 `structuredClone`（事件 payload 含消息/计划等，大小随事件类型变化）；无监听器时零 clone、零额外通知。`onEvent` 同步执行，慢监听器会阻塞会话事件发布（与旧同步广播语义一致）。

### 改动 diff 摘录

```diff
 // server/src/engine/runtime/index.ts
-import type { AccountRef, EngineSessionInfo, OpenSession, TopologyImpact } from '@cosyee/shared';
+import type { AccountRef, EngineEvent, EngineSessionInfo, OpenSession, TopologyImpact } from '@cosyee/shared';
@@
   api?: HostServices['api'];
+  /**
+   * 每个会话事件在持久化之后同步调用一次，按会话内事件顺序；监听器异常被隔离，
+   * 不影响会话、事件持久化或其他监听器。监听器收到副本，修改它不会改变事件内容。
+   */
+  onEvent?: (sessionId: string, event: EngineEvent) => void;
 }
```

```diff
 // server/src/engine/runtime/session.ts
-import type {
+import type {
-  AccountRef, ConfigureSession, EgressInfo, EngineEventMap, EngineMessage, EngineQueueItem, EngineReply,
+  AccountRef, ConfigureSession, EgressInfo, EngineEvent, EngineEventMap, EngineMessage, EngineQueueItem, EngineReply,
@@
   private readonly compaction: CompactionWatchdog;
+  private deferNotify?: EngineEvent[];
@@
+    const stream = this.stream;
+    const publish = SessionEvents.prototype.publish as (...);
+    stream.publish = (...) => { ... publish.call(stream, ...); if (this.deferNotify) ... else this.notifyEvent(event); };
@@
   private closeRequests(reason: string) {
-    for (const request of this.current.requests) {
-      if (!request.stale) this.stream.publish('request.closed', { requestId: request.requestId, reason });
-    }
-    this.rememberRequests();
+    this.publishPersisted(() => { ... }, () => this.rememberRequests());
   }
@@
   private notifyEvent(event: EngineEvent) {
     const listener = this.registry.options.onEvent;
     if (!listener) return;
     try {
       listener(this.sessionId, structuredClone(event));
     } catch {
       this.registry.options.log?.('warn', '会话事件监听器执行失败');
     }
   }
+
+  private publishPersisted(emit: () => void, persist: () => void) {
+    const deferred: EngineEvent[] = [];
+    this.deferNotify = deferred;
+    try { emit(); persist(); } finally { this.deferNotify = undefined; }
+    for (const event of deferred) this.notifyEvent(event);
+  }
@@
-    this.stream.publish(event.kind, event.data, ts);
-    if (event.kind === 'request' || event.kind === 'request.closed') this.rememberRequests();
+    if (event.kind === 'request' || event.kind === 'request.closed') {
+      this.publishPersisted(() => { this.stream.publish(event.kind, event.data, ts); }, () => this.rememberRequests());
+    } else {
+      this.stream.publish(event.kind, event.data, ts);
+    }
```

## 测试与验证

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

## 变异自证（3 处，均已恢复并核对 SHA256）

备份位于系统临时目录 `C:\Users\dane\AppData\Local\Temp\engine-v2-contract-mut\`（不在工作树内）。备份时：
- `server/src/engine/runtime/session.ts` SHA256：`CEBF0B917532E492DBFB057D62D597C305312C301B3C5F2591B507EF2E9BE480`
- `shared/src/engine/contract.ts` SHA256：`DF2FE1C42A119EB60DB80F969D1721483EDEBDF35A571C2B2562D244108CD8B7`

1. **onEvent 去掉异常隔离**：删除 `notifyEvent` 的 `try/catch`，直接 `listener(...)`。运行 `npx vitest run src/engine/contract.additions.test.ts` → 1 例失败（「监听器抛错被隔离：会话继续运行，事件照常持久化」，退出码 1；监听器异常中断会话，测试清理时 SQLite 句柄未关闭报 EBUSY）。恢复 `session.ts` 后 SHA256 与备份一致，6 例通过。
2. **origin 改名**：将 `shared/src/engine/contract.ts:506` 的 `'presend'` 改为 `'presendX'`。运行 `cd server && npx tsc -p tsconfig.json` → 退出码 2，`src/engine/contract.additions.test.ts(22,10)` 与 `(88,62)` 类型断言失败（`origin` 与旧 `CompressionProgress['origin']` 不再一致）。恢复后 SHA256 与备份一致。
3. **通知移到持久化之前**：把 `publishPersisted` 改为先 `emit()` → 通知监听器 → 最后 `persist()`。运行 `npx vitest run src/engine/contract.additions.test.ts` → 「request 类事件先落盘再通知」失败，记录到 `request 通知早于落盘` 与 `request.closed 通知早于落盘` 两项。恢复 `session.ts` 后 SHA256 与备份一致，6 例通过。

（第 3 处首轮修正前，测试在监听器回调内直接 `expect`，被 `notifyEvent` 的隔离 `catch` 吞掉导致未失败；已将回调内断言改为收集 `failures` 并在回调外 `expect(failures).toEqual([])`，重新在变异下确认失败后再恢复。）

## 未测项与说明

- 未接线真实宿主入口、`server.ts`、`http.ts` 或旧 `Manager`；未验证 `bridge`/`main`/`operations` 下游对新字段的实际消费（后续 P1-e1、P1-d2、P1-e2 包）。
- 未修改 `consumers/**`（bridge 补帧、无泄漏的 status `code` 透传尚未实现）；未改 `runtime/events.ts`、`runtime/operations.ts`、`host/**`、`adapters/**`、`web/**`、`progress.md`、`docs/hello/`（均不在本包允许文件范围）。
- 未测试真实 CLI 进程、真实账号、网络、VM/远程链路；未运行全仓所有测试（仅运行契约测试、runtime 与 consumers 回归及 typecheck）。
- `onEvent` 的同步监听器若耗时过长会阻塞事件发布；当前未做异步调度或背压（符合任务要求的同步语义）。
