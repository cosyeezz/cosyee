# 服务重启续接 + 排空 + 编译重启（rebuild）实施方案

> 调研依据：`docs/restart-recovery.md`（D/Q/P 编号沿用）以及本轮四份调研（主会话中断、委派后端中断、客户端守护进程与回退、toolkit 子命令接入）。
> 已拍板：委派续跑完成后自动拉起主会话；主会话被打断后自动续跑；计划模式按 restart-recovery.md 待决策 3 恢复；委派限流处理本次不动；客户端总是开放仅本机回环的管理端口。

## 目标

1. 任何形式的重启（rebuild、客户端按钮、崩溃）后，主会话、委派子代理、待确认交互都能自动续接，不丢消息、不丢结果。
2. 模型改完代码后调用 `{{W}} rebuild`：拉取合并 → 编译到暂存目录 → 排空所有会话（在工具边界停下）→ 客户端换版本重启（失败回退上一版）→ 全部续接，发起会话收到编译重启结果。

## 阶段 0：前提实测（verify，只测不改）

1. claude CLI 的 PostToolUse / PreToolUse 钩子能否返回「停止本轮」（`continue:false` / `stopReason`），CLI 实际行为与返回格式；PreToolUse 停止后 transcript 里该 tool_use 是否有收尾、`--resume` 是否正常。
2. 工具边界停下（或 interrupt）后 `--resume`，模型能否看到该工具结果；工具执行中被杀留下孤儿 tool_use 时 `--resume` 的表现。
3. ACP 类后端（agy / codebuddy / dsh / kirocli）进程被杀后，新进程 `session/load`/`session/resume` 能否恢复原会话。

不成立的项改用「等工具结果事件后中断」或「续接提示里说明需核实」。

## 阶段 1：底座修复

- D1 关闭顺序：先 `manager.shutdown()`（silent abort 委派 + 停主会话），再 dispose 各进程池；或 dispose 前置关闭标志，job 循环把此时的错误当 silent abort。补测试：关闭中进程池报错，`jobs.json` 仍为 `running`。
- Q1：`retrying` 保留原 `retryAt`/`resetsAt`，恢复时按原值排期。
- Q2：cwd 写入 `StopInfo` 落盘；`executeRetry` 失败转 `gave_up` 并通知前端。
- P2：`prompt.reply` 返回 ok / stale；前端收到 ok 才切配置，stale 时把输入退回输入框。

## 阶段 2：自动续接

- 主会话：inflight 扩展为 `{ cwd, at, phase: 'tool-boundary' | 'generating' | 'tool-running' | 'waiting-user', queued: [...] }`；启动后对 inflight 会话自动 `--resume` 并注入续接消息（不含品牌名），工具执行中被强杀的附「先核实上次工具调用结果」；排队消息续接后投递。多会话错峰拉起。
- D3：放开 `fromRestart` 的 `allowSpawn` 限制，委派结果可拉起主会话送达；同步改 `delegateManager.test.ts`。
- D2：委派被中断时把已有尾部输出与最后一条回答摘要写进结果，工具调用计数跨 gen 累计。
- D4：前台委派被重启打断时给主会话写明确的中断结果，续跑完成后以通知注入并注明对应的前台调用。

### 持久化消息队列

- 每个会话一份服务端队列 `<state>/queues/<sessionId>.json`，条目 `{ id, text, attachments, mode: next|later, createdAt, state: pending|started }`。
- 接收消息时先同步落盘再回执前端；平时照旧立即写入 CLI stdin（行为不变），CLI `command_lifecycle started` / 回显后标 `started`，`completed` 后删除。
- 排空期间新消息只落盘（`held`），不写 stdin；前端显示「重启后发送」，可撤回 / 编辑（复用现有撤回）。
- 重启后：已 `started` 的已进 transcript，丢弃；`pending`/`held` 按原顺序投递。有用户消息时，续接说明与用户消息合并成同一轮，不额外开一轮「继续」。
- 压缩流程暂存（`CompactFlow.held`）并入同一队列；按消息 id 去重，前端重连时从服务端拿队列快照。

### 恢复状态存哪里

- 不进数据库，继续用 JSON 文件 + 临时文件 rename 原子写（与 `state.json`、`jobs.json`、`ids/*.json` 一致）：数据量小、按会话读写、无查询需求；现有 SQLite 是账本专用，写失败会自动停用，不适合承载关键恢复状态。
- 新增 `<state>/restart.json` 记录排空 / rebuild 进度（发起会话、阶段、编译结果、暂存目录）。
- 关键节点改为同步落盘（fsync + rename）：接收消息、排空开始、每个会话停下、委派转「待续接」。不走 200ms 防抖，避免崩溃丢最后一笔。

## 阶段 3：计划与问答恢复

- P1/P5：待回应请求（kind、toolUseId、计划正文 / 问题）与 `PLAN_APPROVED_NOTE` 落盘；重启后照常显示卡片并标「重启前未确认」。
- 批准：`--resume` + 「计划已批准，按计划执行」+ 切 auto；继续完善 / 回答问题：作为普通消息发出。
- P3：「新会话执行」改为依赖落盘的计划正文。

## 阶段 4：排空

- 服务端新增排空状态（进程内，毫秒级，不经过模型），入口供 rebuild 使用，也可供 `/api/shutdown` 之前调用。
- 主会话：
  - 正在跑工具 → 让它跑完，PostToolUse 钩子返回停止本轮。
  - 正在生成、最终是纯文本回复 → 不打断，等这一轮自然结束（结束后不会再有模型请求）。
  - 生成中途要调新工具 → PreToolUse 钩子直接停本轮，新工具不开始（缩短排空时间，也不会留下做了一半的工具）。
  - 一轮结束后的续轮（排队消息、委派通知注入、压缩后自动继续）→ 排空期间不开，落盘待续接后投递。
  - 等待用户回应 → 直接算就绪；空闲 → 不管。
  - 卡住不结束（CLI 内部重试退避、超长生成）→ 超时后 `control_request interrupt` 兜底。
- 委派（规则与主会话一致，手段按后端不同）：
  - 纯文本回复中 → 不打断，等本次 prompt 自然返回（任务正常完成，结果照常交付）。
  - 工具在跑 → 等终态工具结果事件，立即协议级取消（codex `turn/interrupt`、ACP `session/cancel`、pi `abort`）。
  - 中途开始新工具：ACP / codex / pi 没有「工具开始前」的拦截点（权限全放行，不走审批），只能让它跑完再取消，由超时兜底。
  - claude 委派：改为 stream-json 双向模式并注册与主会话相同的 PreToolUse / PostToolUse 钩子；做不到时等工具结果事件后杀进程。
  - 新增「待续接」状态（落盘，不按「已取消」报错），重启后用原会话续接。
- 新消息：排空开始后落盘暂存，续接后投递。
- 全部就绪或 3 分钟超时 → 进入重启；超时未停的按强杀处理，续接时说明。
- 客户端停服务只等 15 秒，排空必须在调用 shutdown 之前完成。

## 阶段 5：rebuild

服务端：
- 新接口（toolkit agent API）+ `PackManager` 方法；判断源码 / 安装包模式（复用 `sourceRepo`）与本机客户端管理端口可达性。
- 源码模式：在源码目录 `git pull`（合并，非 ff-only）；有冲突或未提交改动导致失败 → 原样返回给模型处理后重跑；锁文件变化才 `npm install`；`bundle.mjs` 支持输出到暂存目录（服务照常运行）；编译失败返回报错，服务不动；成功 → 排空 → 调客户端「用暂存版本重启」。
- 当前目录不是源码目录时提示先推送，不自动推送。
- 安装包模式：排空 → 调客户端 `/install`。
- 发起会话续接时附结果：成功，或「新版本启动失败，已回退旧版本」+ 报错尾部。

toolkit：
- `server/src/pack/cli.ts` CLI 模板加 `rebuild` 子命令（仅 toolkit 包生效）、`server/src/pack/api.ts` 路由、入口 `server/src/toolkit/assets/SKILL.md` 用法与规则（改了 server/web 要生效时用它，不要自己杀进程），同步 description；更新 `pack/cli.test.ts`、`api.test.ts`、`manager.test.ts`、`toolkit/pack.test.ts`。

客户端（Rust）：
- 新管理路由「用暂存版本重启」：停服务 → dist→prev、暂存→dist → 启动 → 启动失败换回 prev 再启动。
- 源码模式 `install_source`：编译成功后保留 prev 直到启动成功；启动失败回退 prev。
- 安装包模式：升级前备份旧包，新包启动失败时还原再启动。
- GUI 未开远程管理时也开放仅本机回环的管理端口（复用守护进程代码，与守护进程互斥）。

## 阶段 6：收尾

- D6 `resuming` / `interrupted` 状态、D7 unread 落盘、Q5 有 stop 记录就显示提示条、Q6 倒计时与「正在自动重试」——前端改动用 ui-design 截图验收。
- D5 孤儿进程：先实测，再决定 Job Object / pid 落盘清理。
- P6 权限模式持久化不受 2000 条淘汰影响。

## 执行方式

- 阶段 0 三个实测并行派 verify。
- 阶段 1 中 D1、Q1/Q2、P2 互不重叠可并行；阶段 2–4 都改 `manager.ts` / `runner.ts` / `jobs.ts`，按顺序派 implement。
- 阶段 5 客户端 Rust 与 toolkit CLI 可与阶段 2–4 并行（文件不重叠）；服务端 rebuild 编排在阶段 4 之后。
- 每阶段 typecheck + 相关测试通过后提交；全部完成后实测一次完整 rebuild（含编译失败回退、启动失败回退、有会话和委派在跑时的排空与续接）。

## 约束

- npm workspaces，不用 pnpm。
- 模型可见文本不出现产品品牌名。
- UI 改动截图对比验收。
