---
paths:
  - server/src/delegate/acpPool.ts
  - server/src/delegate/agyAcp.ts
  - server/src/accounts/agy-env.ts
  - server/src/accounts/agy-tool-guard-script.ts
  - server/src/server.ts
  - server/src/engine/agy/agy.test.ts
---

## 概要

以下路径相对 server/src。

- agyModelNotReady 逐行识别 MODEL_PLACEHOLDER_M 数字枚举报错和 plan model not specified。委派未调用工具时允许 close + load 一次，重载后即使模型相同也强制 set_model。仍失败则标记 replyIsError，由 failure.ts 优先判为 transient，按同账号 5/20/60 秒退避。
- [Agy 主会话](../engine/agy.md)自行启动 ACP 进程，模型发现复用委派侧 AcpPool（engine/agy/index.ts:168、server.ts:883）。缓存键包含可执行文件路径和账号 id。cachedModels() 只读委派列表，models() 在需要时通过临时会话查询，cachedRawModels() 读 flavor 解析后未分组的原始列表（delegate/acpPool.ts:1158、delegate/acpPool.ts:1163、delegate/acpPool.ts:1168）。
- 主会话先查 cachedModels()，缺失或 refresh 时调用 models()，把进程启动计入 10 秒等待上限。最后从 cachedRawModels() 取完整 id，另附 low、medium、high、xhigh（server.ts:887）。[账号模型缓存](../accounts/engine.md)还会保留最近非空表。
- ensureAgyToolGuard 将委派白名单和主会话 hook 合入同一份 config/hooks.json。先合并 cosyee-delegate-tools，再删除并重新插入 cosyeeMain，确保旧配置升级后守卫仍排在前面（accounts/agy-env.ts:175、accounts/agy-env.ts:312）。
- 两个脚本都用 stdin 的 conversationId 查 cosyee-main-hooks/<UUID>.json。登记含 sessionId 和 URL 时，守卫显式 allow，由主 hook 转发。无登记时守卫执行 decide，白名单内 allow，缺工具名或名单外 deny 并给 reason（accounts/agy-env.ts:275、accounts/agy-tool-guard-script.ts:10）。
- 守卫输入无法解析时默认拒绝。主 hook 识别到 PreToolUse 后，未登记、转发失败或结果缺 decision 时返回 allow。其他事件未命中可返回空对象（accounts/agy-env.ts:264、accounts/agy-env.ts:288）。测试覆盖两种身份及异常输入（engine/agy/agy.test.ts:254）。

## 踩坑

- 白名单内的工具被拒且 reason 为空 → CLI 顺序执行，缺 decision 即拒绝并短路 → 7902daed 让守卫和主 hook 在 PreToolUse 明确返回决定（accounts/agy-tool-guard-script.ts:11、engine/agy/fake.mjs:15）。

## 关键变更

- 11ddcdb5 用原生会话登记区分共用账号目录下的两类请求，避免委派白名单误拦主会话的桥工具（accounts/agy-env.ts:246、accounts/agy-env.ts:284）。
