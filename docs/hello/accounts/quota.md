---
paths:
  - server/src/claude/manager.ts
  - server/src/stops.ts
  - server/src/workspaces.ts
  - server/src/server.ts
  - server/src/accounts/pi.ts
  - server/src/engine/pi/index.ts
  - server/src/engine/agy/index.ts
  - server/src/usage.ts
  - server/src/accounts/quotaWindows.ts
  - server/src/http.ts
  - shared/src/protocol.ts
---

## 概要

- GET /api/usage?session=&account=&engine= 按 `engine` 优先、未传时按会话绑定分发（server/src/http.ts:3703、server/src/server.ts:1307）；前端 `MainApp.tsx` 的 `loadUsage` 在草稿态传当前草稿引擎与 `draftPick`，在已有会话态传会话引擎与会话账号，并随 `[selId, engine, usageAccount, accountVersion]` 联动刷新额度圆环。Agy 按账号缓存 UsageProvider，fetchAgyUsage 用临时 HOME 执行 agy usage --json，解析各 bucket 的 remaining_fraction 和 reset_time。结束先清理令牌，再重试清理目录（server/src/usage.ts:280、server/src/usage.ts:300）。Agy 主会话命中额度时，从回复原文的 `Resets in …` 解析重置时长，换算为 Unix 秒写入停止信息和 `rateLimit` 事件的 `resetsAt`。原文未写时长时，仍按 5 分钟兜底重试（server/src/engine/agy/index.ts:376、server/src/claude/manager.ts:5852）。
- Pi 无额度查询接口。账号返回 `quota: null`，会话 usage 直接返回 null，表示未知。RPC 错误或回复开头的 429 等文本仍可触发 rate_limit 停止（server/src/engine/pi/events.ts:94、server/src/accounts/pi.ts:341、server/src/server.ts:1269、server/src/engine/pi/index.ts:290）。

- `GET /api/accounts/quota[?refresh=1]`（http.ts accountRoutes）：返回 `{ [账号 id]: UsageInfo | null }`，让换号弹框、账户菜单用同一套窗口渲染各类账号额度。未登录 / 普通 API 账号 null。
- 订阅账号：`deps.usage.get(refresh, null, id)` 的订阅额度。Kiro：一个「本月」窗口（`kiroUsage`，used / limit 取百分比，`resetsAt` 透传；limit ≤ 0 返回 null）。CodeBuddy 主代理账号：`codebuddyUsage` = 积分窗口（有今日切片取「今日」，否则取积分总量「积分」，与前端 `creditBriefWindow` 同口径）+ 未过期的按模型观测额度。
- 所有账号经 `dropExpiredWindows` 去掉 `resetsAt ≤ now` 的窗口（已重置的旧百分比不可信）。
- `refresh=1`：订阅账号强制刷新、Kiro 调 `balance()`、CodeBuddy `list({refresh})`；不带则 Kiro 用 `cachedBalance`。单个账号出错只让它返回 null。
- 手动建议账号 `suggestAccountFromQuota`（stop 记录的 `suggest`）保留，换号弹框默认选中它；rate_limit 仍记 `delegateQuota.noteFailure`（委派路线用），下一轮成功 `noteSuccess`。
- 前端：`api.accountsQuota`（`useSessionAccount.tsx` `loadQuota`）供会话换号、账户选择使用。

### 额度停止后压缩再继续

- `Manager.executeQuotaCompact` 处理 `retry.compact` 和到点的 `executeResetCompact`。只接受等待额度重置的空闲会话，核对同一主引擎下的其它已登录账号及模型。先把 `state: 'compacting'` 和 `quotaCompact` 写入停止记录并等落盘，再临时换号。快照记切出、压缩、切回阶段，以及原账号、绑定形态、完整配置和目标；cloneQuotaCompact/workspaces 清洗保留 Pi 动态 effort（none/minimal/自定义安全值）与 Codex 扩展档位，其他引擎仍保持原档位规则，重启恢复不丢原配置。
- `startDirectCompact` 直接发 `/compact`，等待上限 10 分钟。只有回合正常完成并收到主线程压缩边界才算成功。切回后恢复停止记录，由 `executeRetry` 用原配置续跑，再放行暂存消息。原账号仍超限时生成新停止记录。
- 失败、中断、取消或重启均尝试切回，回到 `waiting` 并显示 `error`。已到点而失败的动作等用户重新选择，避免每轮轮询重复借号。重启时先按实际绑定判断是否需要反向迁移，避免重复覆盖原生历史。

## 踩坑

- 停用 / 未登录账号的额度判断不要在这里过滤，只做窗口过期裁剪；「选用」入口的拦截见 disable.md。

## 关键变更

- 额度用尽时默认只建议其它账号，避免未经选择就切换并重写缓存。用户显式选了到点换号或借号压缩时，由服务端按停止记录执行。
