---
paths:
  - server/src/engine/adapters/claude/mainCallProof.ts
  - server/src/engine/adapters/claude/mainCallProof.test.ts
---

## 概要

`createMainCallProof(current)` 仅为 Claude 管家工具提供主调用来源证明，未接生产。`current()` 从宿主获取已核准的 `sessionId/accountId/turnId/generation/turnGeneration`；后两项是与调用登记表共享的本地唯一 symbol。每个真实主回合新建一张表，不能仅因收到正文或自动 `begin` 就认定为已授权开轮。

- `observe(msg)`：通过旧消息过滤、确认原实例和回合后，在主子分流之前送入原始 `stream_event` 或 `assistant`。只认显式 `parent_tool_use_id: null` 的 `content_block_start.content_block` 或助手内容中的 `tool_use`，原名须为 `mcp__cosyee__hub_…`。同号子调用、来源不明或名称冲突永久拒绝。每轮最多 1024 个不同块号，超出整表关闭。
- `bind(req, controller.signal)`：在收到 `mcp_message` 时同步匹配原请求，不能等异步转发之后补查。失败返回 undefined，成功返回该次请求专属的只读 `mainCall()`，在调用作用域内供 `createCallRegistry` 使用。并发请求不能共享一个可覆盖的全局指针。请求完成或取消时释放调用登记并中止该 signal，回合结束或实例撤换时 `close()`。

## 踩坑

`subagentTools` 未命中不是主调用证据。MCP 先到即拒绝本次请求，不排队、不补签。读证明时仍要核验当前代次、取消和同号冲突。工具名去掉原生服务前缀后必须精确匹配 SDK 短名。证明不替代宿主开轮、原信、角色或业务授权；不能将对象身份或 symbol 当作可序列化的跨进程凭证。
