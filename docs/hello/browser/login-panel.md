---
paths:
  - web/src/ui/login/
  - web/src/dev/login-panel.tsx
  - design/boards/login-panel.json
  - web/src/ui/browser/ProfileMenu.tsx
  - web/src/ui/browser/KeepLoginNotice.tsx
---

## 概要

- **入口**：右上角工具箱「登录态」（`registry.ts` id `login`、图标 `key`）；`MainApp.tsx` lazy 加载 `LoginPanel`，`cosyee:login` 事件打开（`detail.id` 可选中某条），浏览器身份菜单「登录态…」和 `KeepLoginNotice` 都派发这个事件。打开其它面板时统一走 `closeOtherPanels(except)` 互斥关闭。`onOpenUrl(url, profile)` 通过 `openInPanel` 传递身份，停靠面板和独立窗口均先切换身份再打开网址。
- **提醒**：`KeepLoginNotice` 收到 `browser.login` 时，`renewState: unchanged` 即使 `lastResult: ok` 也提示续期未生效。点击「查看登录态」按条目 ID 重新挂载面板，确保再次跳转也能选中目标。
- **面板** `web/src/ui/login/LoginPanel.tsx`（外壳照抄 TasksPanel：createPortal + `useAlwaysPresence` + focus trap + `useDismiss`，scrim 105，≤600px 全屏单栏，列表 / 详情切换）：
  - 头部：汇总「N 正常 / 需登录 / 即将到期（24h 内）/ 风控退避」；条目跨多个浏览器身份时出现身份切换。
  - 左列表一行一个账号「站点 · 账号」（`displayName`，没账号时只显示站点名），状态点（需登录时呼吸）、副行 `listSub`（X 后刷新 / 风控退避 / 等你停手后续期 / 已暂停）、剩余时间按到期远近着色（`leftTone`）；`useNow(1000)` 每秒走字，排序只在数据变化时重算：需登录 > 风控 > 即将到期 > 出错 > 未检查 > 正常 > 暂停，同级按到期升序。
  - 右详情：一键登录（需登录时为主按钮；无关联凭据或风控退避时置灰）、立即刷新、在浏览器中打开、暂停/恢复（即 `enabled`，与定时任务暂停同步）、删除（`ConfirmActionButton`）；三张数字卡：剩余时间、下次自动刷新 + 原因（`nextInfo`：到期前 10 分钟 / 例行检查 / 风控退避中 / 等你停手后续期 / 到期前来不及续期）、上次刷新 + 结果（`lastInfo`）。
  - 一键登录凭据：账号密码 Select（首项「不关联」存 `''`），选中条目自带 OTP 时不再显示 2FA 选择器；邮箱同步条目只显示说明。保险箱锁定（403 `vault_locked`）走 `withUnlock` + `UnlockDialog` 解锁后重试。
  - Cookie 列表：当前判定到期的 cookie 置顶高亮并标「自动识别 / 手动指定」，其余行悬停出现「设为登录 cookie」，手动指定可「恢复自动」；指定的 cookie 这次没找到时给警告。刷新记录取定时任务 `internalHistory('browser.keepLogin.refresh:<id>')`，最多 20 条。
  - 添加：网址（http/https）、账号（可选，留空靠页面标题识别邮箱）、名称（可选），提交后 upsert + 立即检查。
- **纯函数** `loginFormat.ts`（单测 `loginFormat.test.ts`）：状态、剩余时间文案、下次 / 上次说明、排序、汇总、`activeCookie`、`refreshJobId`。
- **数据**：`LoginClient` 接口（list/upsert/remove/check/login/candidates/history/vault/subscribe），默认实现走 `api.keepLogin*`，订阅 `browser.login.changed` 与 `schedule.changed`，重连时重拉。
- **预览页** `?dev=login-panel`（`web/src/dev/login-panel.tsx`，假 client）：`scene=list|empty|error`、`detail=<id>`、`add=1`、`theme=light`。

## 踩坑

- 预览页的 `useLayoutEffect` 按 URL 设主题，会覆盖 `ui.mjs shot --themes`；浅色截图要在 URL 里加 `theme=light`。
- 面板里再开 kit `Dialog`（添加、解锁）会被 105 的 scrim 盖住：`LoginPanel.css` 用 `.cz-login-scrim ~ .ui-dialog__scrim` 和 `scrimClassName="cz-login-dialog-scrim"` 抬到 120。
- 剩余时间颜色要按到期时间算，不能跟状态走：风控退避的条目可能还有一百多天才到期。
