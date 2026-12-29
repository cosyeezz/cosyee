---
paths:
  - server/src/hub/api.ts
  - server/src/hub/api.test.ts
  - server/src/hub/contract.ts
  - server/src/hub/flow.test.ts
---

## 概要

`HubApi.handle` 是本机管家入口的同步请求处理器，不监听端口。宿主负责本机访问控制、请求解析、提供已授权工作空间与安全的展示快照。`GET /api/hub` 和成功的写请求只返回 `revision, items, flow, workspaces`。快照序号不是写任务时使用的任务版本。

- `POST /api/hub/send`：`{clientId,text,target}`。`new` 只收工作空间 ID，`task` 用正整数 `itemId` 补充原任务；`auto` 仅向可选同步端口 `routeAuto(op, text)` 传用户操作和原文，未接时返回 503。问答或澄清由端口在同库登记、去重、检查同号异义并通知；入口不伪造任务、不替端口通知，登记后重新读快照。没有单独的 reply 端点。
- `POST /api/hub/action`：`{clientId,action}`。仅接受意图确认或纠正、逐项决定、交付合并或修改或放弃。卡 key 精确定位，额外任务号不参与路由。合并确认不是实际合入，不允许推送或改工作空间。
- `HubApi.submit` 仅供宿主传入真实会话上下文，不能映射为 HTTP 路由。按会话登记查任务和负责人，核对期望任务版本；具体角色权限与业务状态由 `transition` 判断。`TaskStore.commit` 的事件就是原命令。仅宿主可用第六参数 `handledLetterId` 明确关联业务处理的来信，写入 `Operation` 和语义指纹，不接收 HTTP 或命令自报。由存储事务核验信件归属与状态，不能把投递受理当作业务完成。

## 踩坑

- 请求可能已提交但读快照失败。保留输入、原目标和原 `clientId` 重试；不能换号补发。操作号按用户或真实会话隔离，指纹不含刷新后状态。宿主 `submit` 先核当前工作空间授权，撤权后原号也不能取回旧任务。HTTP 原号重放只返回 `readSnapshot` 按当前授权生成的新快照，不返回原任务或旧答。重放先于卡片查找和当前版本检查，所以卡片收起后仍能对账。
- `notify(saved)` 只在首次提交后收到已保存任务，供总装唤醒投递或对已批准的合并进行核查，失败不会撤回已受理结果。重放不再通知，宿主应按持久化回执恢复，不能扫描任务状态派工。
- 400 为格式错误，403 为不允许，409 为操作或版本冲突，503 为暂不能核实。HTTP 只回固定错误文案，不转发底层异常。
