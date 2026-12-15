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
- 账户菜单的「切换模式 / 全局切换 / 自动换号开关」前后端都已删除；弹层现在是只读额度看板，管理账号改成左导航 + 两行列表，外观移到顶栏（见 quota-panel.md）。
- 账号弹窗（`*AccountDialog`、`ModelMapDialog`）都用 kit `Dialog`（行为见 ui/design-system.md），登录方式用 `MethodList`，公用件在 `accountDialogParts.tsx`：表单有内容关闭前问 `KEEP_FORM`，登录 starting / waiting 时问 `KEEP_LOGIN`，确认放弃才调 `cancelXxxLogin`。
- 添加账号弹窗顶部有服务商切换 `AddTargetSeg`（`AccountMenu` 的 `switchTarget` → `add(kind, { enter: false })`，换弹窗不重播入场）；重新登录与接续进行中的登录不显示。
- 「移除账号」是居中确认卡（`AccountManagerRow` 的 `RemoveConfirm`）：逐条列占用；有执行中任务时按钮为「停止并移除」并带 `force:true`。
- 授权浏览器身份（`web/src/ui/sidebar/authProfile.ts`）：导出 `startAccountAuth(profile, kind)`（`kind` 支持 `login/agy/codex/codebuddy/kiro/pi/dsh`，默认 `codex`）与 `useAuthProfile()`（`{ profile, select, opened }`）。主窗口经 `cosyee:account-auth` 触发（`MainApp` 自动收起停靠态保险箱、`LazyAccountMenu` 拦截并透传 `authRequest` 触发懒加载），弹出保险箱页经 `BroadcastChannel('cosyee-account-auth')` 转发到主窗口。`AccountMenu` 用 `AuthProfileProvider` 包裹全部 7 个官方授权弹窗并在切换服务商时延续 `authProfile`；仅当点击内置浏览器一键授权（`opened`）且 `onDone(accountId)` 成功时写入 `localStorage['cz-account-auth-profiles']`（按 `authProfileFamily` 归类，重登时预选，取消/失败不写入，移除账号时清理）。

## 踩坑

- 点账户模块整页白屏 → 账户菜单渲染出错或分块加载失败时没有错误边界兜底 → 加两层 ErrorBoundary、lazyRetry、额度字段判空（b4d1223）。
- 空闲时后台查额度白耗请求 → 改为打开弹层先显示已保存值再刷新、轮末节流刷新（86b9e24）。
- 额度 0% 仍提示「可能很快再次用尽」→ 改为「已用尽，切过去请求会被限制，N 后重置」（b569723）。
