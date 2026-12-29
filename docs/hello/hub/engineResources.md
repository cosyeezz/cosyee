---
paths:
  - server/src/engine/host/appResources.ts
  - server/src/engine/host/appResources.hub.test.ts
---

## 概要

`appResources` 的可选宿主接口 `AppResourceContext.hubRoleTools(sessionId)` 只查可信登记。确认普通会话返回 `null`，管家角色返回工具定义数组（可为空），身份未知抛错。未接回调沿用普通路径，不代表已启用管家隔离。禁止用客户端角色、恢复记录或提示词判定权限。

管家请求须与宿主的会话、账号、引擎和目录一致。只从角色定义中按 `hub_*` 名称和原工具权限取交集，强制写入完整桥名 `only`，不加载普通宿主工具、技能配置或通用提示。调用时的身份与版本复核仍由执行入口负责。

## 踩坑

- `engine/resources/application.ts` 在绑定前读取 `spec.policy.discovery`。空技能覆盖和空 MCP 增量不能阻止发现。宿主须在进入解析器前为管家关闭 `skills`、`externalMcp`，否则拒绝；不要改共享请求。普通聊天的默认属性不满足此前提。
- `hub_*` 裸名不在通用别名表。Claude 的 `policy` 与资源解析器均按 `mcp__cosyee__hub_*` 匹配；白名单使用完整桥名，禁用同时核裸名。空交集必须保留 `only: []`，不能省略。

## 关键变更

隔离施工，未接生产入口。资源过滤与工具执行分开，避免仅凭工具可见性推断调用已授权。
