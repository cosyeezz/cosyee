---
paths:
  - server/src/scheduler/tasks.ts
  - server/src/scheduler/db.ts
  - server/src/scheduler/routes.ts
  - server/src/scheduler/executors/
  - server/src/scheduler/legacySession.ts
  - server/src/engine/host/legacySession.ts
  - server/src/scheduler/remote.ts
  - server/src/scheduler/spec.ts
  - server/src/scheduler/timing.ts
  - server/src/scheduler/judge.ts
  - server/src/scheduler/notify.ts
  - server/src/claude/manager.ts
  - server/src/engine/host/automation.ts
---

## 概要

- 智能体任务按 `delegatePolicy` 的任务执行方式与委派档位校验，走会话的执行器不支持只读，服务端也拒绝，扩展档仍仅 Codex 可选。Kiro CLI 无强度，新建或编辑时拒绝指定；读取 SQLite 旧任务和接收旧设备的 `schedule.exec` 时都去掉强度，普通任务新建、复用和续接已绑定会话都不补 `none`。

- `ScheduleService` 将启用任务注册为 `user:<id>`，cron、interval、once 映射到引擎触发器。window 使用本地时区，支持跨午夜，星期按窗口起始日计算。跳过的运行不占执行次数。重启先结算中断的运行，不重投原 runId；错过的触发按 missed 补一次或跳过，连续失败默认 5 次暂停，开启 backoff 后等待 30 秒起、翻倍到 30 分钟。智能体每日配额随任务状态持久化。
- `scheduler.sqlite` 使用 WAL、busy_timeout 与版本化补列。`schedule_task` 保存 spec、状态、下次时间及创建/更新时间，`schedule_run` 保存状态、摘要、输出、会话、机器、指纹及跨机元数据，按任务保留最近 50 条。只有进行中的 runId 可以结算，重启前迟到的回写不覆盖已登记的结果；已登记的跨机请求重放只回传原结果。`schedule_internal` 保存内部任务暂停态和可选下次时间。
- script 用 PowerShell 或 bash 执行，解析 Vault 引用后才启动，stdout/stderr 中的 Vault 明文会掩码。remind 经宿主注入的通知发送器投递。agent 由 `createScheduledAgent` 按会话归属分派：新建和复用 automation 经 `HostSessions.run`，已绑定的其他会话走下述 legacy 分支。按 runId 等待本轮结束，投递不明记 attention，不换路径补发。新建和复用都通过 onSession 写回会话 ID 和实际账号；Codex 未指定强度时跟随模型，显式 `none` 保留。
- `legacySession.ts`：已绑定会话的任务经 `LegacySessionPort` 在原会话里继续，不新建、不改绑、不写迁移状态。接不上记 fail 并保留任务；投递不明记 attention，不触发退避，避免重复投递。会话层在 `engine/host/legacySession.ts`：按 runId 查引擎库定结果，先写投递标记再投，重启后查不到不补发；Claude 走 `Manager.entries.scheduled`；取消只交协调器按消息号撤回或中断所属轮次，不根据最近的用户事件猜测，不明确时复查持久结果；其他引擎经 `GenericDelegateBackend` 在原会话空闲后续接，消息号和任务号均取 runId；会话缺失不认领、不新建。细节见 `docs/engine-v2/wiring/schedule-legacy.md`。
- exit 按退出码，match 按输出正则，report 接受运行中的智能体汇报，缺少汇报时使用回合结果。change 比较移除时间、长数字与 UUID 后的 SHA-1，首次结果和变更结果记 attention，同指纹记 ok 且不发成功通知。
- 应用和系统通知走 `schedule.notify`，会话通知和提醒由宿主注入同一发送器，按运行编号与事件类型派生消息编号，重放不重复投递。聊天会话经协调器受理，自动化会话只投递到原归属。任务和内部状态变更以 `schedule.changed` 节流广播。
- 跨机邮件 `schedule.exec` 发运行 ID、任务名、payload、timeoutMs、judge、序号与截止时间，来源记 pending_remote。`schedule.result` 回传状态、摘要、输出与会话，来源完成判定和通知。默认等待任务超时加 5 分钟。两类邮件在 HTTP 信箱入口扩展校验，沿用来源 IP 校验和信箱持久化。跨机脚本仅接受目标机已登记工作区内的真实目录，Vault 在执行机解析。

## 踩坑

- 复用未绑定账号的 Claude 旧会话时，任务指定的账号只用于核对，不替会话补绑。`Manager.entryPorts().invalidAccount` 在配置等待结束后同步复核实际解析账号、绑定和租约代次。默认账号与租约不符、等待期间改绑或换代、无法核实账号时，按账号不可用拒绝，释放占用，不入箱、不启动运行器。

- Claude 已回复且汇报成功，运行仍超时。Runner 正常收尾和进程退出都会在回调前清空缓冲区。通过 `TurnEndInfo.turnEvents` 保留本轮事件，Manager.notifyTurnEnd 从中提取最后一条用户消息的 ID 和回复，执行器只接受与 runId 匹配的回合。
- Claude 定时投递返回 `sent` 后，宿主用 `finally` 归还本次账号占用，涵盖回读、接受回调、订阅和撤回。异常不删投递标记。同一 runId 只发一次；中止时共用一次撤回，等待撤回前先查终态，回合已结束就立即返回并归还占用；首次查询失败或未结束则最多等撤回 5 秒再查，终态优先。超时仍未确认则端口返回 `unknown` 并归还定时占用，撤回继续执行，不重发。运行器另持账号占用，直到退出才释放。调度层仍按中止原因记 cancelled 或 timeout；超时退避另用新 runId，旧消息没撤回时两条都可能执行。
- `schedule report` 仅暂存状态和摘要。runPayload 等执行器返回后合并汇报，超时中止时仍判 timeout。

## 路由

两套前缀 `/api/schedule` 与 `/api/toolkit/agent/schedule` 共用以下契约。

| 方法与子路径 | 结果 |
|---|---|
| GET tasks | `{tasks}` |
| POST tasks、GET/PUT tasks/:id | `{task}`。POST 和 PUT 传 `{spec}` |
| DELETE tasks/:id | `{ok:true}` |
| POST tasks/:id/pause、resume、run | `{task}` |
| GET tasks/:id/runs?limit=50 | `{runs}`，每条输出最多 2 KiB |
| GET runs/:runId | `{run}`，输出最多 64 KiB |
| POST runs/:runId/report | `{ok:true}`，接收 `{status,summary?}` |
| POST cron/preview | `{times}`，接收 `{expr,n?}`。非法表达式返回 400 bad_cron |
| GET internal | `{jobs}`，排除用户任务 |
| GET internal/:id/history | `{history}` |
| POST internal/:id/pause、resume、run | `{ok:true}`，关键任务拒绝暂停，观测项只读 |

输入错误用 `{error:{code,message}}`。toolkit 的 agent token 为服务级 token，由 CLI 将当前会话 ID 放在请求体中。
