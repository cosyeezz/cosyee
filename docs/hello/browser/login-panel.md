---
paths:
  - web/src/ui/login/
  - web/src/dev/login-panel.tsx
  - design/boards/login-panel.json
  - web/src/ui/browser/ProfileMenu.tsx
  - web/src/ui/browser/KeepLoginNotice.tsx
---

## 概要

- **入口** `MainApp.tsx` 加载 `VaultHub`，处理 `cosyee:login` 事件，将可选的 `detail.id` 转为 sessions 的 loginId。浏览器身份菜单和 `KeepLoginNotice` 都派发这个事件。详情通过 `openInPanel(url, profile)` 传递条目身份。
- **提醒**：`KeepLoginNotice` 收到 `browser.login` 时，`renewState: unchanged` 即使 `lastResult: ok` 也提示续期未生效。点击「查看登录态」按条目 ID 和新的 seq 定位，确保再次跳转也能选中目标。
- **面板** 保险箱 `sessions` 标签由 `ui/vault/hub/tabs.tsx` 分发到 `ui/login/LoginTab.tsx`。弹层、锁屏和窄屏抽屉由 `VaultHub` 管理。
  - `registerActions` 注册头部「添加登录态」。`useLoginData` 接入 `useBrowserProfiles(!locked)`，合并全部浏览器身份与已有登录态条目身份，上锁时清空为 `[]`；`LoginList` 支持搜索网站和账号、筛选全部 / 正常 / 需处理 / 暂停。
  - 列表按分组显示（`LoginList`）：分组存服务端（`GET/PUT /api/browser/keep-login/groups`，keep-login.json 顶层 `groups`，未保存过默认一组「社交站点」），末尾虚拟组「其他」兜底且不能改删。分组头是 `button[aria-expanded]` + `chevron`，显示站点数，折叠时有问题标状态点；悬停出改名（`GroupNameField`，1–20 字不重名）与删除（站点回「其他」）；底部图标按钮新建分组。折叠状态存本机 `localStorage` `cz-login-groups-open`，默认全折叠；搜索或状态筛选时匹配的组全部展开，选中项所在组临时展开（不写回）。列表行不显示身份。组内社交按平台顺序、其余按状态与到期时间排列。列表和详情每秒更新倒计时。
  - 新增默认使用 default。useLoginData 并行加载全部身份条目和 siteGroups，保存分组失败时回滚。mergeGroups 将社交按平台、其余按 expectHost 和小写账号合并为 rows，rowOf 返回同行全部身份，默认身份在前。bucketRows 按 social:平台 或 host:主机 分组，不拆分同站点的不同账号，未分组的行进入末尾虚拟组「其他」。displayName 优先显示 alias，urlLock 提供同步来源的网址只读原因。
  - 身份卡片里的铅笔可改身份名称，Enter 保存，Esc 或失焦取消。useBrowserProfiles.renameProfile 成功刷新名称，窗口聚焦时重新加载。地球按钮打开 LoginTabsPopover，按身份分组，点击派发 cosyee:browser-focus，MainApp.focusBrowserTab 与浏览器卡片共用独立窗口、本机前台、远程面板三路逻辑。
  - 右详情标题：铅笔进入编辑名称 + 网址（`TitleEditor`）。名称存 `alias`，写到同行全部身份条目，同步不覆盖，等于默认名时清空；网址只有 `urlLock` 为空的手动条目可改，社交 / 邮箱 / 隐私账号来源置灰并显示原因。改网址前前端预检同身份 host + 账号冲突（服务端 `mergeDuplicate` 会静默删掉对方），host 变后用 `migrateSiteKey` / `moveSite` 把分组里的 `host:` 键跟过去。状态行末尾「分组」Select（含「新建分组…」就地输入）。
  - 「浏览器身份」卡片（`ProfilesCard`，所有条目都有）：同站点同账号每个身份一行（状态点、身份名、状态、剩余、登录 / 打开），点行切到该身份条目；底部「其他身份」`BrowserProfilePicker` 只列还没有这条登录态的身份，可新建。社交站点：服务端 ensureSocial 已给每个身份补条目，`client.list()` 找 `social_<profile>_<platform>` 后 openInPanel；手动站点：不带 id upsert 新条目再 openInPanel 并定位。原「把条目搬到另一个身份」已删除，邮箱条目改身份去「管理邮箱」。
  - 右详情按钮：一键登录（需登录时为主按钮；无关联凭据或风控退避时置灰）、立即刷新、在浏览器中打开、暂停/恢复（即 `enabled`，与定时任务暂停同步）、删除（`ConfirmActionButton`）；三张数字卡：剩余时间、下次自动刷新 + 原因（`nextInfo`：到期前 10 分钟 / 例行检查 / 风控退避中 / 等你停手后续期 / 到期前来不及续期）、上次刷新 + 结果（`lastInfo`）。
  - 一键登录凭据：账号密码 Select（首项「不关联」存 `''`），选中条目自带 OTP 时不再显示 2FA 选择器。
  - 邮箱同步条目（`MailCredentials`）：账号框（`webUsername`，留空或等于邮箱地址存 `null`）+ 密码框（已存时占位「已保存，留空不改」，可「清除密码」），保存经 `LoginClient.mailUpdate` 写回邮箱账号的网页密码（与「管理邮箱 → 网页登录」同一份）；保险箱有同站点账号时多一个「登录凭据」Select 可改用保险箱账号（存 `vaultItemId`）；邮箱登录页与条目站点不一致时提示用不上邮箱密码。`LoginClient` 新增 `mailAccount` / `mailUpdate`。保险箱锁定（403 `vault_locked`）走 `gate.withUnlock` 与保险箱锁屏 解锁后重试。
  - Cookie 列表：当前判定到期的 cookie 置顶高亮并标「自动识别 / 手动指定」，其余行悬停出现「设为登录 cookie」，手动指定可「恢复自动」；指定的 cookie 这次没找到时给警告。刷新记录取定时任务 `internalHistory('browser.keepLogin.refresh:<id>')`，最多 20 条。
  - 添加：网址（http/https）、账号（可选，留空靠页面标题识别邮箱）、名称（可选）、浏览器身份（`BrowserProfilePicker`，可从全部身份中选择或就地新建），提交后 upsert + 立即检查。
- **纯函数** `loginFormat.ts`（单测 `loginFormat.test.ts`）：状态、剩余时间文案、下次 / 上次说明、排序、汇总、`activeCookie`、`refreshJobId`。
- **数据** `loginClient.ts` 调用 `api.keepLogin*`，订阅 `browser.login.changed` 和 `schedule.changed`，重连时重拉。`useLoginData` 在锁定和 generation 变化时清空列表并使旧请求失效。详情和凭据随标签卸载。
- **预览页** `?dev=vault-hub-live&tab=sessions&loginId=ms` 定位 Work 身份，复用 `dev/login-panel.tsx` 的内存数据。
- **预览页** `?dev=login-panel`（`web/src/dev/login-panel.tsx`，假 client）：`scene=list|empty|error`、`detail=<id>`、`add=1`、`theme=light`。

## 踩坑

- 预览页的 `useLayoutEffect` 按 URL 设主题，会覆盖 `ui.mjs shot --themes`；浅色截图要在 URL 里加 `theme=light`。
- 深链先在完整列表查找 loginId，再清除搜索和状态筛选并选中目标。先按默认身份回退会丢失其他身份的目标。每个 seq 只消费一次。
- 添加对话框和删除确认气泡通过 `LoginPanel.css` 抬到 120，避免被 105 的保险箱遮罩盖住。
- 剩余时间颜色要按到期时间算，不能跟状态走：风控退避的条目可能还有一百多天才到期。
