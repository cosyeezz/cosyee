---
paths:
  - server/src/accounts/autoSwitch.ts
  - server/src/accounts/index.ts
  - server/src/claude/manager.ts
  - server/src/stops.ts
  - server/src/http.ts
  - server/src/workspaces.ts
  - web/src/ui/sidebar/AutoSwitchToggle.tsx
  - web/src/ui/flow/AccountSwitchNotice.tsx
  - web/src/app/useSessionAccount.tsx
---
## 概要
- 主会话所用账号额度用尽 / 限流时，自动换到同类型分组内的另一个账号继续（对应子代理的同组换号）。开关 `state.json autoSwitchAccount`（默认 true，`sanitize` 只收布尔），`Accounts.autoSwitchEnabled / setAutoSwitch`，`POST /api/accounts/auto-switch {enabled}`，`AccountList.autoSwitch` 下发；账号下拉菜单 `AutoSwitchToggle`。
- 识别：`stops.ts RATE_LIMIT_RE` 除订阅用量上限外还认 429 / too many requests / quota exceeded / credit balance / insufficient balance / 402 / 「额度…已用完」等，API 账号和 CodeBuddy 网关（额度用尽回 429 `rate_limit_error`）的报错据此归为 rate_limit，不再判 fatal。`resetsAt` 解析与 waiting / retryAt 语义不变。
- 触发：`Manager.onRunnerStopped` 写入 stop 后，对 rate_limit 记 `delegateQuota.noteFailure('claude', 账号)`，并 `void maybeAutoSwitchAccount(id, stop)`。条件：开关开；`resetsAt` 已知且 ≤2 分钟不换（`resetsSoon`）；会话没有进行中的账号切换；有候选。
- 分组与候选（`accounts/autoSwitch.ts`，纯函数）：API 接入账号按 `apiTagOf` 分组（`api:<tag>`），无 tag 不参与；订阅账号同属 `claude` 组。候选排除自身、停用 / 未登录（`validateTarget` 不通过）、本回合已失败过、`delegateQuota.check` 已知额度用完（直接剔除，不排末尾）。`Accounts.autoSwitchMembers(failedId)` 给出同组可用成员，`Manager` 再按失败集合与额度过滤。
- 换号方式：切换模式 + 会话没有任何 pin + 失败账号就是全局当前账号 → `accounts.switchTo(next)`（与手动全局切换一致，同账号的其它会话一起换），完成后写 switchLog、发带 `auto` 的 account-switch 事件，并对本会话立即 `executeRetry`（全局切换只续跑执行中的会话）；全局切换抛错时退回单会话切换。其它情况（并行模式 / 已固定 / 单次覆盖 / 失败账号不是全局账号）→ `switchSessionAccount(id, next, { mode })`，并行或原 pin 为 `pin` 时用 `pin`，否则 `once`；该方法自带「有 stop 记录则立即重试」。
- 防循环：`autoSwitchState`（会话 → 本回合已失败账号集合 + 已换次数 + 时间）；单回合最多换 3 次（`AUTO_SWITCH_MAX_PER_TURN`），超过 30 分钟没动静作废；回合成功（`onTurnOk` → `noteAutoSwitchTurnOk`）清空并 `noteSuccess`。全部候选失败后落回原有 waiting / gave_up，手动 suggest（`suggestAccountFromQuota`，跳过 API 账号）不变。
- 提示：事件 `account-switch` 新增 `auto?: true`（`Manager.autoSwitching` 集合内的会话事件自动带上），switchLog 条目同样带 `auto`。前端 `useSessionStream` 记 `autoSwitched`，`AccountSwitchNotice` 显示「额度用尽，正在自动切换到 X…」/「额度用尽，已自动切换到 X」（可关闭）。

## 踩坑
- 菜单已有测试断言账号菜单里没有 `role="switch"`，开关用普通 checkbox。
- 正则里写 `\b` 时别经 Python 非原始字符串落盘，会变成退格字符。
