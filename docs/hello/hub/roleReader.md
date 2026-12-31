---
paths:
  - server/src/hub/roleReader.ts
  - server/src/hub/roleReader.test.ts
---

## 概要

`createRoleReader(deps)` 返回逻辑工具定义 `spec` 和同步只读入口 `read(binding, args)`。`hub_context` 仅供宿主已授权的负责人主会话，定义不是注册或授权回执。宿主按真实请求提供 `HubRoleBinding`，每次重核 `authorizedMain`，保留原任务号和版本。`workspaceId` 只从 `bySession` 取得，再由 `readHubRoleContext` 独立复核唯一负责人、版本与工作空间授权。历史用同一 `HubStore.entryAt` 点查，传端口时保留实例绑定。

- 模型只传分页对象，`{}` 从首页读，每组默认 8 条；`offset` 与 `limit` 可单独省略，页长 1–16。未知字段、身份、信件参数和非整数拒绝。只读不需要操作号，不调用命令提交或原信处理。
- 只返回角色上下文。提案 `artifact`、交付 `evidence[].log` 的 `ref` 和 `digest` 可在开放 `hub_read_artifact` 时原样传入点查。分析员按旧卡原问答核对适用性，用当前卡号区分替代问题；架构师按需求、契约和交付版本辨认历史反馈。旧答和反馈都不是当前授权。

## 踩坑

只用同一授权代次、同一版本上页的 `nextOffset` 续读，不以条数计算游标，值为 `null` 才结束。反馈按扫描的版本数分页，空页不能判断没有更早反馈。撤权拒绝，版本冲突重新取得受信绑定并从首页读取，不能自动代换版本。

## 关键变更

读取与处理信件分离。查上下文不会把已受理的来信标成已处理，也不向模型返回内部操作号、收件会话或工作空间登记。
