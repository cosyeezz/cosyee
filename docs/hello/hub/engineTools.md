---
paths:
  - server/src/engine/host/appTools.ts
  - server/src/engine/host/appTools.hub.test.ts
---

## 概要

`createAppTools.register` 只为受信宿主显式传入 `AppToolContext.hub` 的持久 SDK 主会话开管家通道。`definitions(sessionId)` 返回角色裸名清单，经 `appResources` 的 `hubRoleTools` 分支隔离普通资源，须关闭技能及外部 MCP 发现。撤权返回空清单，不能移除通道改作普通会话。工具按写入、仅主会话注册，不开放普通技能接口。

`callTool` 接受 `hub_*` 和准确的 `mcp__cosyee__hub_*`。`dispatch` 复核实时禁用、计划模式、来源、当前定义和参数字段，再调用 `authorize({sessionId, accountId, turnId, toolUseId, name})`。宿主须独立核实主会话、原任务版本、操作号与来信关联，返回 `{ authorizedMain: true, operationId, execute }`，执行闭包绑定原调用，接收业务参数和取消信号，返回宿主工具结果。未知返回 undefined。未装配真实授权端口前不开放。

## 踩坑

- 动态裸名不在共享桥工具表；SDK 注册、白名单及调用用标准名，业务分发用裸名，实时禁用两种均检查。
- Claude 的 `subagent: false` 也可能是未登记或已淘汰的编号，不能证明主会话。轮次和工具编号只作查证线索，不得派生授权或以随机编号补缺。过期版本的结果对账由宿主按原操作号处理，不用最新版本重发。

## 关键变更

- 管家清单与普通宿主工具分开，避免把动态角色工具加入所有会话共享的静态登记表。
