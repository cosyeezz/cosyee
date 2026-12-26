---
paths:
  - web/src/ui/kit/ErrorBoundary.tsx
  - web/src/main.tsx
  - web/src/core/lazyRetry.ts
  - web/src/ui/sidebar/
  - server/src/usage.ts
  - server/src/kiro/index.ts
  - web/src/ui/sidebar/KiroAccountDialog.tsx
---

## 概要

- 白屏防护两层，组件 `ui/kit/ErrorBoundary`（`fallback(reset, error)`，`resetKey` 变化自动清错）：`main.tsx` 根部包住 App，出错显示「界面出错了」与刷新按钮；`Sidebar.tsx` 包住懒加载的 `AccountMenu`，出错仍显示账户按钮、副标题换成「加载失败，点击重试」，点击重建懒组件并 reset。
- 懒加载分块失败：`core/lazyRetry.ts` 等 300ms 重试一次，再失败整页刷新一次（sessionStorage 标记防循环），仍失败抛给错误边界。账户菜单用 `makeAccountMenu`，空闲时 `scheduleIdle` 预加载，Suspense 期间显示账户按钮。
- 额度字段一律判空。`AccountQuota` 的 `limits` / `groups`、悬浮卡和管理行的窗口或余额缺失都不能当成 0%。
- `AccountMenu` 读[账号快照](account-snapshot.md)。展开菜单、管理账号、悬浮或热切不拉各族列表、不先读 cached 再强刷。用户点刷新才按目标请求，看板与管理行共享在途和失败状态。轮末补读与事件合并见[额度](quota.md)。
- 换号确认框额度文案在 `SwitchAccountDialog` 的 `lowText`。
- 账户菜单的「切换模式 / 全局切换 / 自动换号开关」前后端都已删除；弹层现在是只读额度看板，管理账号改成左导航 + 两行列表，外观移到顶栏（见 quota-panel.md）。
- 账号弹窗（`*AccountDialog`、`ModelMapDialog`）都用 kit `Dialog`（行为见 ui/design-system.md），登录方式用 `MethodList`，公用件在 `accountDialogParts.tsx`：表单有内容关闭前问 `KEEP_FORM`，登录 starting / waiting 时问 `KEEP_LOGIN`，确认放弃才调 `cancelXxxLogin`。
- 添加账号弹窗顶部有服务商切换 `AddTargetSeg`（`AccountMenu` 的 `switchTarget` → `add(kind, { enter: false })`，换弹窗不重播入场）；重新登录与接续进行中的登录不显示。
- 六族的 `families` 在生产中只提示 `starting / waiting`，`accountId` 为 `null`，结束即清空。不要把它当成行上的登录观测。显式选添加、重登或续接才由界面会话查 `GET /api/accounts/current-login?family=…`，只接进行中且与指定目标相符的登录。读取失败提示重试。换入口、离开分区后丢弃迟到结果。授权详情和逐次进度只在登录流程读，不从快照还原。普通 API 没有登录进度。
- 没有本机 Kiro 账号时也可手动安装、启停或重启 kiro.rs；自动安装和启动只看本机账号，余额查询仍检查账号和网络。
- Kiro 单独走 `GET /api/kiro?loginOnly=1`。打开表单、重试和安装轮询串行读取。进行中只返回 `login`，核对目标和续接的 `loginId` 后按 `/api/kiro/login/:id` 跟进。空闲才读 `enabled / imports / installed / job`，读失败提示重试，不猜空闲。看引擎须显式点开，`/api/components?scope=kiro` 只查 kiro.rs 与 Kiro CLI。安装、代理运行、凭据可用和余额成功是四件事。
- Kiro 弹窗默认 Google，IDE / CLI 导入与 API Key 收在「其他方式」；`acceptsCallback` 为真时可粘贴回调链接。完成页用 `/api/kiro/balance` 显示套餐和额度：重登刚完成时服务端还在回收旧凭据，会返回 409，需重试；查不到不算登录失败。
- 「移除账号」先[核对占用](quota-panel.md)，只从列表移除，保留目录、凭据和历史。占用不明或仍在执行就取消后重查，不附带停任务。「已移除」里的彻底清理另行确认。
- 授权浏览器身份（`web/src/ui/sidebar/authProfile.ts`）：导出 `startAccountAuth(profile, kind)`（`kind` 支持 `login/agy/codex/codebuddy/kiro/pi/dsh`，默认 `codex`）与 `useAuthProfile()`（`{ profile, select, opened }`）。主窗口经 `cosyee:account-auth` 触发（`MainApp` 自动收起停靠态保险箱、`LazyAccountMenu` 拦截并透传 `authRequest` 触发懒加载），弹出保险箱页经 `BroadcastChannel('cosyee-account-auth')` 转发到主窗口。`AccountMenu` 用 `AuthProfileProvider` 包裹全部 7 个官方授权弹窗并在切换服务商时延续 `authProfile`；仅当点击内置浏览器一键授权（`opened`）且 `onDone(accountId)` 成功时写入 `localStorage['cz-account-auth-profiles']`（按 `authProfileFamily` 归类，重登时预选，取消/失败不写入，移除账号时清理）。

## 踩坑

- 弹窗里看不到服务端的具体报错 → `core/api.ts` 对账号类请求只保留状态码，原文不进界面 → 需要具体提示时由弹窗按状态码自己写（如 `callbackError`），登录任务的失败原因走进度里的 `error`。
- 点账户模块整页白屏 → 账户菜单渲染出错或分块加载失败时没有错误边界兜底 → 加两层 ErrorBoundary、lazyRetry、额度字段判空（b4d1223）。
- 空闲时后台查额度白耗请求 → 旧版改为打开弹层先显示已保存值再刷新、轮末节流刷新（86b9e24）。现在打开弹层只消费共享数据。
- 额度 0% 仍提示「可能很快再次用尽」→ 改为「已用尽，切过去请求会被限制，N 后重置」（b569723）。
