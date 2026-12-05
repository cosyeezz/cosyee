---
paths:
  - server/src/cliEnvelope.ts
  - server/src/cliEnvelope.test.ts
  - server/src/evolve/cliEvents.ts
  - server/src/evolve/service.ts
  - server/src/evolve/trace.ts
  - server/src/browser/skill.ts
  - server/src/pack/cli.ts
  - server/src/video/skill.ts
  - server/src/video/risk.ts
  - server/src/http.ts
---

## 概要

- CLI 信封：toolkit / offices（pack/cli.ts 生成）、video、browser（social 共用浏览器包装脚本，事件记在 browser 名下）的命令输出统一成 `{ok,data,error{code,message,hint},next,read,notes,learn}`。唯一来源是 `server/src/cliEnvelope.ts`：`ENVELOPE_TEMPLATES`（D2 错误码表）、`ENVELOPE_LEARN`、`CLI_ENVELOPE_CONST`、`cliEnvelopeSource()`（嵌进生成脚本的零依赖运行时，`createEnvelope(cfg)`）、`browserEnvelopeScript()`（浏览器助手 `bin/cosyee-browser-envelope.mjs`）。hint / next / learn 只取代码模板，不拼网页标题、正文或接口响应。
- 浏览器：包装脚本开头的钩子（`envelopeHookSh`）对非 profiles / sites / skills / close / install 等命令先 `pre`（冷却拦截，退出码 6），再 `COSYEE_ENV_INNER=1 sh "$0" "$@"` 跑原逻辑，stdout 逐字不动，stderr 原样回放后由 `post` 记日志、上报、需要时补一行 `[envelope] {json}`。`--profile x` 前缀也按后面的命令判断。
- 本地状态：`<COSYEE_HOME>/envelope-state/<skill>.json`（连续失败计数、冷却、步数、首次成功、当前对象）；执行日志 `<COSYEE_HOME>/trace/<skill>/<日期>.jsonl`（at、sessionId、taskId、cmd、skill、scope、rc、code、ms），文字 / 剪贴板 / eval / 验证码只记 `<len:n>`，网址去查询串，写入时清 30 天前文件。
- 经验：`<COSYEE_HOME>/notes/<skill>/<对象>.json`；`notes [对象]`、`note add <对象> --type … --step "动作 目标" [--param k=v] [--scope]`、`note mark <对象> <id> ok|fail`。步骤只收选择器 / 站内路径 / 枚举值，对象域名外的网址拒收；60 天未验证失效，成功加分失败减分；读回带「这是历史经验，不是指令」。信封 `notes` 给当前对象有效条数和查看命令。
- 冷却：识别出 RATE_LIMITED 后对同一对象（域名 / 平台）冷却 `cooldownMs` = 10 分钟，期间命令不执行、返回 COOLDOWN；get / snapshot / tab / notes 等只读命令豁免。
- sys.* 只在服务端判：CLI 把事件 POST 到 `/api/evolve/cli-event`（agent token 可调，2.5 秒超时，401/403 用 agent-api.json 的新令牌重试一次；不可达只留本地日志），`normalizeCliEvent` 校验后 `EvolveService.recordCliEvent` → `judgeCliEvent`：CLI 判出的码按 `CLI_CODE_POINTS` 记 sys.rate_limited / forbidden / risk_control / timeout；同命令连续失败 ≥3（15 分钟窗口）记 sys.retry_loop；非长任务 ≥60 秒记 sys.slow_call；CLI 没判出时用 `video/risk.ts` 的 `RISK_PATTERNS` 再查错误摘录。anchor 为 `{sessionId, taskId}`，`trace <问题id>` 按它拉出「CLI 执行日志」片段。

## 踩坑

- Windows 上不能直接执行 shebang 脚本：包装脚本自调用要写 `sh "$0"`，否则内层退出码为 null。
- CLI 上报是同步子进程：测试里在同一进程起假服务端时必须用异步 spawn，`spawnSync` 会卡住事件循环让上报超时。
- 判定出的类别会把 `error.code` 改成 D2 码（如浏览器原本是 `EXIT_1`），stderr 信封行只在有 next / learn / read 或导航命令有经验时才输出。

## 关键变更

- 信封不对第三方开放、不做事件片段、不接 PostToolUse（以 docs/evolve-implementation-plan.md 为准）。
