---
paths:
  - server/src/hub/mainCallBinding.ts
  - server/src/hub/mainCallBinding.test.ts
  - server/src/hub/mainCallSettlementFlow.test.ts
---

## 概要

`createMainCallBinding({ original, current, letterById })` 是单个本机运行实例的宿主适配，未接生产。`original` 为管理器核准的原负责人和账号，`current()` 独立核验仍在册的同一实例，返回当前负责人及 `start`（运行时核准并保留的开轮原件，不能按查询字段重建）。`letterById` 同库点查实时信件。把返回的 `registration` 交给 `createRuntimeLease`。

- 在运行时核对信箱预留、提交开轮后调用 `start(event)`，传入与 `current().start` 同一对象。仅接受消息触发的单信回合，按原始消息 ID 核对实时已受理、同任务、同会话和同角色。信件创建版本须为正安全整数且不晚于实例版本；补充需求或连续回答决定卡后，新实例可接旧信，登记仍使用新实例版本。不挑首信，不从空列表推断无原信。失败返回 undefined。
- 成功返回当轮 `{ observe, run, close }`。`observe(msg)` 接收过滤迟到事件后的原始 Claude 消息，主子分流前调用。收到管家 MCP 请求立即 `run(req, controller.signal, invoke)`，由 `mainCallProof` 先核主调用，再用 `callRegistry` 登记。`invoke` 内完成宿主授权和执行，失证不调用并返回 undefined，业务异常原样抛出。每次请求用独立控制器，取消时中止。
- 回合收尾关闭当轮句柄；撤权、换版、驱动退出或实例替换关闭整个绑定。不得将旧消息或旧请求交给新句柄。

## 踩坑

依赖同进程异步上下文隔离并发调用，不跨 VM、RPC 或独立调度队列传递证明。开轮时任务库尚未标为 accepted 也拒绝，不能用引擎开轮直接代替任务库回执。只在开轮、登记和查询时点查原信，不按流式内容块查库。旧请求的异步后续不能在 invoke 返回后继续使用登记。
