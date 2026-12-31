---
paths:
  - server/src/hub/frontText.ts
  - server/src/hub/frontText.test.ts
  - server/src/hub/frontRunner.test.ts
---

## 概要

`createFrontTextPort(db, deps)` 是 `FrontInbox` 的单轮文本端口。普通服务由 `openLocalFront` 接入独立 `hub-front.sqlite`，按收件序号取之前最多 8 轮完整问答（原文和回复 JSON 总长不超过 12000 字符），与当前原文分别放入 history、message。历史只供理解追问，不代表任务事实或授权。查证仍使用原号、原文和时间，未提供 history 的宿主保持原文直传。宿主持有独立、自动提交的连接并在停止屏障结束后关闭。`hub_front_text` 发送前以原号唯一占位，完成后保存答复。`inspect` 只核原号、原文和首次时间；未命中、未完成和不同请求均为 unknown。不能清表重发；没有引擎原号查询证据时，即使预热失败也不返回 absent。每次首次请求最多两次同步写，历史记录随收件增长。

`FrontTextDeps` 只允许受信宿主装配。显式绑定后端、账号组、模型、账号、正代次和本机 host 无工具权限；`authorize()` 核实时授权，`authorize(runner)` 在预热后和答复后还要核实际绑定。`textFactory(pin)` 只能提供隔离的无工具 oneshot，不能使用候选链或自动换号。每次只运行一次并释放；`signal` 与 `timeoutMs` 覆盖预热和执行。`onUsage(id, info)` 接真实点和原始 meta，按操作号和点号交辅助账本，不能拿配置冒充实际用量。

统一装配的 `systemPrompt` 必填，用户原文单独发送。问答或澄清只接受 JSON 两字段：kind 为 answer 或 clarify，text 为非空正文。独立前台还识别只有 kind 的 new 和 supplement，将其转为固定的未执行说明；附带任务号或空间等参数的输出无效，不自动建单或投递。操作号只取本地记录；不推断开工、补单或工具操作。

`stop()` 幂等，阻止新回答、取消在途等待，并等待停止时仍活动的调用清理。`answer` 返回 unknown 不代表底层已停止。优先等 runner 的 `stop()`，否则 `dispose()`，与运行结果一起等待，清理限时 5.5 秒；清理失败或超时会使停止屏障拒绝。返回的 `FrontStopReceipt` 分列发送进度和回合证据，`interrupted` 不是原生驱动确认，也不能换号重发。

收尾期间继续接收用量。同一操作、同一点只跳过与上次成功记账完全相同的帧；估算修正、最终值和失败重放仍交账本。

## 踩坑

`TranslateRunner.oneShot=false` 也可能是每次开新会话的待命槽。该字段不能证明工具权限或运行位置；通用 runner 不暴露完整实际绑定，宿主无证据时不得接入。超时和取消不能证明引擎未受理。等待中的原号需要另行对账，不启动新调用。
