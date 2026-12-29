---
paths:
  - server/src/session/coordinator/handoff.ts
  - server/src/session/coordinator/planHandoff.ts
  - server/src/session/coordinator/handoffNote.ts
  - server/src/claude/runnerTypes.ts
  - server/src/session/coordinator/handoffInstruction.ts
  - server/src/session/coordinator/handoffStore.ts
  - server/src/session/coordinator/updateContext.ts
  - server/src/session/coordinator/retry.ts
  - server/src/engine/host/mainEngine.ts
  - server/src/engine/host/handoff.crash.test.ts
  - server/src/engine/runtime/session.ts
  - server/src/engine/adapters/
  - server/src/delegate/jobs.ts
  - server/src/handoff.test.ts
  - server/src/claude/manager.ts
  - server/src/collab/sessionMsg.ts
  - server/src/collab/db.ts
  - server/src/http.ts
  - server/src/server.ts
  - server/src/workspaces.ts
  - shared/src/protocol.ts
  - shared/src/peerHeader.ts
  - web/src/app/useSessionAccount.tsx
  - web/src/app/MainApp.tsx
  - web/src/core/api.ts
  - web/src/ui/header/HandoffDialog.tsx
  - web/src/ui/header/accountAvail.ts
  - web/src/ui/header/AccountAvailRow.tsx
  - web/src/ui/sidebar/SessionRowMenu.tsx
  - web/src/ui/header/handoffDefaults.ts
  - web/src/ui/header/modelPick.ts
  - web/src/core/effort.ts
  - web/src/ui/header/SessionHeader.tsx
  - web/src/ui/flow/StopNotice.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/dev/shell.tsx
  - web/src/dev/flow.tsx
---

## 概要

「更新上下文」保留会话编号、信箱、纪要目录和委派归属，换的是活动段和原生会话。新请求不再新建异号交接，也不因换号失败改走异号整理。计划卡的 `promptId` 分支仍由 `planHandoff.ts` 读计划并再次核对卡片，不是上下文更新。

## 网页入口和偏好

- `SessionHeader` → `useSessionAccount` → `HandoffDialog`。`POST /api/sessions/:id/handoff` 沿用 `{organize,target}`，协调器受理同号请求返回 202，不跳转新会话。未装配同号入口时拒绝发起旧异号交接。历史已受理待确认的请求优先补确认。
- 直接重建只需要目标可用。来源账号失效或没有整理模型时，不要求为整理组加载模型。设置模式仍校验两组，`GET /api/handoff-prefs` 读整表，`PUT /api/handoff-prefs/:account` 只保存。`handoffPrefKey` 按来源引擎和账号区分；`target.engine` 缺省为来源引擎。不同引擎的 default 账号不共享模型记忆。
- `handoffDefaults.ts` 优先使用保存的选择，再用当前配置和账号默认。`HandoffTargetSource` 使用[共享快照](account-snapshot.md)，按引擎和账号复用模型目录及在途请求。展开下拉才请求模型，切换后不套用旧回包。Pi 强度取实际动态档，Codex 保留 default，其他引擎按声明校验。无可用目标时禁用提交。

## 同号重建与额度重试

- `ManagerOptions.thresholdRebuild` 仅供具备工具闸门和可核验授权的 Claude 宿主显式指定换段 Token 线。默认未启用，不复用原生压缩线；当前本机试开身份仍为 unknown，不可冒充已核验。活动轮首次越线同步暂扣信箱、拒绝新工具，等主轮最后一个工具结果暂停后才查目录、试开。独立后台委派不在等待条件内；同步工具不因超时强停；换轮、换实例、停止、换号或帧截断时撤销等待，重复工具编号不重开。重启、撤销或授权变化后旧许可不能提交。
- `Manager.rebuildSegment` 复核停止记录、绑定代次、目标账号、位置及模型。普通换号经 `SwitchAccount.start` 统一登记、同目标合并，只暂扣本会话。等待主轮安全点可取消；排空返回后复核取消再进入不可取消的试开，取消释放本次排空与账号占用，不切段。试开用独立非持久身份，不发测试轮、不认领 S1。工具边界暂停只认排空开始时同一执行器、同一轮的真实中断事件；强制排空结果不是暂停凭据。试开或提交失败仍保留旧绑定和中断恢复记录，撤销排空不能代为清除。正式提交在同一 SQLite 事务内核销本次暂停轮、切段、换绑定代次、迁移排队原件并登记首轮恢复令牌；配置镜像由切换日志恢复。后续段的 Claude 回报核对活动段正式编号，重启续接该编号，不能覆盖封存的 S1 文件。
- `run:true` 必须有当前、非 retrying 的停止记录；正在执行时拒绝直接重跑。`Retry.reset` 到点选新账号与手动换号执行共用此路径。提交后解除本次排空，再由 `Retry.execute` 在新账号受理重试头，进入 retrying。锁已释放不代表失败，必须核对原排期是否仍有效。普通换号不发空轮。临时借号压缩仍按原配置切回，显式原生压缩不换段。
- 首个可控输入（含本次重试头）带原会话 `notes.md` 实际路径，要求先读核心全文及分界线下追加，按需查 `#<id>` 详情。不复制、不内联纪要。系统重试头随原件持久化 `meta.retryHead` 和创建时的 `meta.retryHeadEpoch`。只有创建代次与当前 `bindingEpoch` 一致的重试头可新占恢复令牌。同段未知投递选择 `resend` 后新消息号继承预留，重启后重新渲染纪要路径和最新委派简报，真实确认才消费。旧版无代次的头只能复用本消息号、本代次已有的预留。跨段排队只换投递代次，不改创建代次；旧段重试头和普通系统消息都不能抢占新段令牌。
- 不等待、冻结或迁移独立委派。`sameSessionBrief` 只恢复本会话仍拥有的在办任务、排队追加和最近 steer（已交付也可恢复，但不重发）；临投递重查已签收、终态、已保存可读、未读的结果编号。通知签收不是已读，结果正文由 `delegate_result` 读到末页才清对应未读。

## 历史异号记录与来信

- 旧 `handoffs` 中 prepared、delivering、delivered 不能单独证明已投递。通过目标信箱原件或真实回执核实受理后，启动恢复或用户重试只补登记、配置和确认；不重复发说明。确认落盘后才通知，清旧意图和暂扣，不唤醒旧模型。未受理不续投；损坏记录隔离，中断提醒和已查看状态按持久记录去重。旧整理轮正文提取、纪要包导入等只用于识别和恢复存量，不是新入口。
- `HandoffStore.recipient` 只沿已确认异号关系寻址，逐跳先查同一 msgId 的受理事实。A→B→C 直投 C；删除、隔离、循环、冲突或跨机撤权不能回落旧模型。清理正文不等于删除已确认边。同号重建不创建转发关系。
- 本机 `SessionMessenger.send` 入箱前每次异步查目录后都从原目标重新寻址。若 B→C 已确认，不论 B 是否存在，都重新检查 C；最多查目录 8 次，终点持续变化则提示稍后重试。收件侧 `entries.session` 在异步查目录后、临投递前复核接收方，`SessionMessenger` 在上报永久失败前再核对。查 B 期间若链延长至 C，即使 B 目录已失效也保留来信重试，不通知发送方失败、不唤醒 B。若 A→B 的未受理来信重试时延长到 C，仅 `mail_in.type='session.msg'` 且 `processed_at IS NULL` 可更新预登记的 `local_turn.session_id` 与 `origin.actual`。保留原来源、`origin.toSession`、msgId、正文、模式和创建时间。已有受理回执优先去重，已完成记录不得改址。

## 踩坑

- 试开成功不等于正式 native 落盘。检查 `engine/host/handoff.crash.test.ts` 的首次开段和二次重启；重启夹具须使用合法账号 ID，并在同进程恢复前释放旧写锁。
- 交接故障回归直接预置历史记录及回执，不通过重新开放旧执行器造前置。`handoff.test.ts` 覆盖目标校验、独立委派、同库回滚、HTTP 和借号压缩；`recoveryMatrix.crash.test.ts` 覆盖中断提醒、确认落盘、缺目录和损坏隔离。
