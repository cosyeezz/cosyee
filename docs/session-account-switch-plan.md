# 会话级切换执行账号 实施方案

> 已拍板：任何账号模式都可切；执行中的会话在安全点停下再切，可强制停止；切换前确认风险；切换模式下分「单次」（换一次，之后跟随全局）与「固定」（不跟随全局），并行模式不分；全局切换账号也改为安全点停；额度用尽提示「切到某账号继续」；只做 Claude 主会话，委派不动。
> 线稿：`.ui-shots/session-account/sketch.png`（标题栏 A/B 两版待选）。

## 语义

| 模式 | 会话实际账号 | 单次 | 固定 |
|---|---|---|---|
| 切换模式 | pin ?? override ?? 全局当前 | 写一次性 override，下次全局切换时清除 → 跟随全局 | 写 pin，全局切换跳过该会话 |
| 并行模式 | pin ?? 绑定 ?? 全局当前 | 不区分，直接改绑定 | 同左 |

- pin / override 存 `state.accounts.pins: Record<sessionId, {account, kind:'pin'|'once'}>`，与现有 `sessions`（最近使用）分开。
- 账号被删除时清对应 pin/override（随 `removeOne` 清理）；`resolve` 遇到无效 pin 回落并清除。
- 用量：每次请求照旧记在实际执行账号；新增账号切换事件记录（时间、from、to、单次/固定、是否强制），会话详情显示「账号轨迹」。

## 服务端

### 1. 排空拆成按会话（manager.ts / runner.ts）

- `_draining`、`_holdForRestart` 由全局布尔改为「全局标志 + 会话集合」，判定统一走 `isDraining(id)` / `isHolding(id)`；rebuild 的全局排空保持原行为。
- 抽出 `drainSession(id, {timeoutMs?, force?})`：复用现有 waiter / grace / forceDrain 逻辑，只处理一个 runner；`drainSessions` 改为循环调用。
- 结果：`idle` / `waiting-user` 立即就绪；`tool-boundary`（PostToolUse 返回停止，工具结果已写入）；`text-done`（回复自然结束）；强制停止走 `interrupt`，记录当时阶段。
- 等待旧进程真正退出后再继续（照 `stopAccounts` 的轮询），避免两个进程同时写同一 transcript；已写入 stdin 的排队消息先撤回到 queueStore 再停。
- `releaseHeldRestartQueues(id?)` 支持单会话放行。
- `DRAIN_STOP_REASON` 参数化：切换账号 / 服务重启各自文案（模型可见文本不出现品牌名）。
- 排空期间该会话新消息、委派通知、压缩后续轮只对该会话暂存，其它会话不受影响。

### 2. 续接抽成 `resumeSession(id, phase, reason)`

- 从 `recoverInterrupted` 抽出：合并 `collectResumeExtras` + 该会话暂存消息 → `resumePromptText` → `sendInternal`；`recoverInterrupted` 改为复用它。
- 续接规则：`tool-boundary` 自动续跑；`text-done` / `idle` 不发续接，只投递暂存消息；`tool-running`（强制停止时工具在跑）附「先核实上次工具调用结果」；`waiting-user` 不续跑，待回应卡片照常显示（旧进程 shutdown 后走已有 stale prompt 回应路径）。
- 与 `pendingResume`、`compactFlows` 互斥：切换前取消该会话待续接定时器；压缩进行中先等压缩结束（压缩算一个安全点阶段）。

### 3. 账号解析与切换编排（accounts/index.ts、manager.ts）

- `resolve(sessionId)` 先读 pin/override，再走原有并行/切换逻辑；`createRunner` 自然带上新账号与账本采集器。
- 新增 `manager.switchSessionAccount(id, target, {mode:'once'|'pin', force})`：
  1. 校验目标账号存在、已登录；
  2. 广播 `account-switch` 状态 `waiting`；
  3. `drainSession`（force 时直接 interrupt）；
  4. 再次校验目标账号 → 写 pin/override → 删除旧 runner；
  5. 记录切换事件 → `resumeSession` → 广播 `done`（失败广播 `failed` 并恢复原账号设置，不丢暂存消息）。
- 取消：等待阶段可取消，清该会话 draining 并放行暂存消息。
- 同一会话同时只允许一个切换；正在切换时再次发起返回冲突。
- 全局 `doSwitch`：改为对受影响会话（未 pin 的执行中会话）并行 `drainSession` → 改 active → 清所有 `once` override → 逐个 `resumeSession`（错峰 1 秒）；全局等待期间前端显示等待状态，可强制停止（对剩余会话 interrupt）。不再调用 `resetAll` 硬停；`resetAll`/`stopAccounts` 不再删压缩暂存消息。
- 并行模式切换模式互转（`setMode`）同样走安全点。

### 4. 协议与接口（shared/protocol.ts、http.ts、server.ts）

- `POST /api/sessions/:id/account` `{account, mode, force?}`；`DELETE` 同路径取消等待；`POST /api/sessions/:id/account/unpin`（改回跟随全局）。
- WS `{t:'account-switch', sessionId, state:'waiting'|'done'|'failed'|'cancelled', from, to, mode, phase?, error?}`；全局切换用 `sessionId:'*'` 汇总。
- `SessionSummary.account` 两种模式都返回实际账号（`accountOf` 去掉并行限制），新增 `accountPin?: 'pin'|'once'`。
- `StopInfo` 补 `account`，额度用尽时附 `suggest?: {account, remainPct}`（服务端按各账号额度缓存挑剩余最多的已登录订阅账号；无候选不给）。
- 新增 `GET /api/accounts/quota`：所有 Claude 订阅账号的各窗口剩余百分比（复用 `usage.ts` 按账号缓存），供菜单和确认框一次取齐。
- 账本：`GET /api/sessions/:id/usage/by-account`，对 `requests` 按 `session, account` 分组（起止时间、token、费用），结合切换事件给出分段。

## 前端

### 5. 标题栏操作菜单（SessionHeader.tsx）

- 标题栏原有操作（改名、复制分支名、复制工作目录、内置终端、在文件管理器中显示）收进一个操作图标，菜单用项目自研 `ui/menus/Menu.tsx`（已支持子菜单向右展开、窄屏钻入）；每项前图标后名称。
- 菜单项：改名、切换账号 ›（各账号 + 剩余额度，当前账号打勾；已固定时末尾有「改回跟随全局」）、复制 ›（分支名 / 工作目录）、内置终端、在文件管理器中显示。
- 布局 A/B 待选（见线稿）。标题悬停卡保留，账号行显示「固定 / 单次」标记。
- 桌面原生标题栏（titlebar.js）不动：这些操作原本就在网页标题区。
- 按 ui-design 闭环：选定布局 → 方向稿 → 实现 → shot/check/compare 验收。

### 6. 切换确认框

- 显示：目标账号各窗口剩余；缓存失效提示——当前上下文 token（`ContextUsage.usedTokens`）与重新写缓存估算费用（新增 `recacheCost(table, model, tokens, ttl)`，基于 `requestCost` 的 write 部分）；会话执行中时说明「将在安全点暂停后切换」。
- 切换模式显示「单次 / 固定」分段，默认单次；并行模式不显示。
- 目标账号额度不足（任一窗口剩余 <5%）时加醒目警告，不禁止。

### 7. 等待状态与额度提示条（ConversationView / StopNotice）

- 等待安全点：对话末尾提示条「等待安全点，切到账号 B…（工具执行中 / 生成中）」+「取消」「强制停止并切换」；会话列表行同时显示切换中标记。
- 全局切换等待：侧栏账号菜单处显示「N 个会话等待安全点」+ 强制停止。
- `StopNotice` 额度用尽时增加「切到 B 继续（余 xx%）」，点击走确认框（预选单次），确认后直接切换并续跑。
- 会话详情「用量与花费」加「账号轨迹」小节（账号、起止时间、用量、费用，单次/固定/强制标记）。

## 测试

- 单元：`resolve` 的 pin/once/并行组合；全局切换清 once、跳过 pin；删除账号清 pin；`drainSession` 各阶段结果与只影响单会话；切换期间新消息暂存与放行；`waiting-user` / 压缩中 / pendingResume 并发；强制停止后续接文案；失败回滚。
- 集成（mock CLI）：执行中切号 → 工具边界停 → 新账号目录 `--resume` → 自动续跑；全局切换多会话安全点停与续接；rebuild 全局排空回归不变。
- 实测：两个真实账号，执行中切换、强制停止、额度提示一键切换各一次，核对 transcript 连续、账本分段正确。
- UI：shot --check 宽窄两档、明暗两主题；compare 标题栏前后对比。

## 执行顺序

1. 服务端 1→2→3→4 顺序派 implement（都改 manager.ts，不并行），每步 typecheck + 相关测试后提交。
2. 前端 6、7 的逻辑部分可在 4 完成后派 implement；5 的标题栏菜单与视觉由主会话按 ui-design 自做（与 6/7 文件不重叠可并行）。
3. 全部完成后实测、发版并验证。

## 风险

- CLI 在 PostToolUse 返回停止后对已入队消息的时序未实测：第 1 步先派 verify 用真实 CLI 验证「停止 → 换 CLAUDE_CONFIG_DIR `--resume` → 工具结果可见、无重复消息」，不成立则改为「等工具结果事件后 interrupt」。
- 跨组织换号缓存必然失效，费用由确认框告知，不做补偿。
