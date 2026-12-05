---
paths:
  - web/src/ui/kit/ErrorBoundary.tsx
  - web/src/main.tsx
  - web/src/core/lazyRetry.ts
  - web/src/ui/sidebar/
  - server/src/usage.ts
---

## 概要

- 白屏防护两层，组件 `ui/kit/ErrorBoundary`（`fallback(reset, error)`，`resetKey` 变化自动清错）：`main.tsx` 根部包住 App，出错显示「界面出错了」与刷新按钮；`Sidebar.tsx` 包住懒加载的 `AccountMenu`，出错仍显示账户按钮、副标题换成「加载失败，点击重试」，点击重建懒组件并 reset。
- 懒加载分块失败：`core/lazyRetry.ts` 等 300ms 重试一次，再失败整页刷新一次（sessionStorage 标记防循环），仍失败抛给错误边界。账户菜单用 `makeAccountMenu`，空闲时 `scheduleIdle` 预加载，Suspense 期间显示账户按钮。
- 额度字段一律判空：`AccountQuota` 的 `limits` / `groups`、`AccountMenu` 的 `info?.limits`，`AccountCard`、`AccountManager`、`KiroAccountDialog` 对 groups / accounts / imports / service 同样兜底；新增额度字段照此处理。
- 额度显示：`AccountMenu` 先 `api.usage(…, 'cached')` 显示已保存值，再强制刷新覆盖，失败保留旧值（Kiro 同理，服务端直接返回 `cachedBalance`）。服务端 `fetchUsageByMode`：cached 返回 `peek()`，turn 调 `afterTurn()`（3 分钟节流）；`UsageProvider.mergeEvent` 合并 Claude `rate_limit_event` 的 5 小时 / 每周窗口（保留 `weekly.shares`、不更新 fetchedAt），接线在 `server.ts` 的 `setClaudeRateLimitListener`。
- 换号确认框额度文案在 `SwitchAccountDialog` 的 `lowText`。
- 账户菜单里的「切换模式 / 全局切换 / 自动换号开关（`AutoSwitchToggle`）」对应的 `/api/accounts/switch`、`mode`、`auto-switch` 服务端已删除，前端待跟进移除；账号额度改读 `GET /api/accounts/quota`（见 quota.md），选账号只设新会话默认账号（`Accounts.setDefaultAccount`，不打断会话）。

## 踩坑

- 点账户模块整页白屏 → 账户菜单渲染出错或分块加载失败时没有错误边界兜底 → 加两层 ErrorBoundary、lazyRetry、额度字段判空（b4d1223）。
- 空闲时后台查额度白耗请求 → 改为打开弹层先显示已保存值再刷新、轮末节流刷新（86b9e24）。
- 额度 0% 仍提示「可能很快再次用尽」→ 改为「已用尽，切过去请求会被限制，N 后重置」（b569723）。
