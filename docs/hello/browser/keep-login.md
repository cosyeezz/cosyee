---
paths:
  - server/src/browser/keepLogin.ts
  - server/src/browser/keepLoginPage.ts
  - server/src/browser/chrome.ts
  - shared/src/keepLogin.ts
  - server/src/browser/keepLoginCookies.ts
  - server/src/browser/keepLoginCredentials.ts
  - server/src/browser/profileMatch.ts
  - server/src/browser/cli.ts
  - server/src/browser/skill.ts
  - server/src/browser/keepLoginFlow.ts
---

## 概要
- Google 账号入口跳转到 HTTPS 个人主页时，核对可见账号标识与记录，未确认的主页保留未确认状态。观察到同一身份的新主页加载后可复核旧记录。其他域名继续执行原登录页和站点判断。

- 标题事件可能早于 DOMContentLoaded，主文档未就绪时延后复读一次。第三方资源可能长期阻塞 load，主文档完成且登录证据充分即可核验。

- 全站临时验证页只等当前导航自然完成，5 秒后复读一次。明确拒绝或限流保留原退避。启动与页签变化时，仅同身份同源、检查之后加载的成功页面，具有登录控件和有效登录 Cookie、匹配已知账号时，才清除临时验证退避。保留真实刷新时间和独立平台冷却。

- **AI 先找身份**（`profileMatch.ts`）：需登录时先用 `who <url> [--account x]` 查询 `GET /api/browser/agent/profiles/resolve`（`format=text|json`）。先按账号过滤，再按身份统计强匹配（保活检查成功且未退出、社交登录态为真）。已解锁保险箱绑定和运行中身份当前页仅供参考。唯一强匹配用 `--profile <id>`，否则先问用户，交接也沿用所选身份。检查可能滞后，看 `lastCheckAt` 并在打开后核实。未指定身份的 `open`、`tab new` 只提示非默认已登录身份，不自动切换。

- **会话 Cookie 跨重启**（`chrome.ts`）：`ensureRestoreOnStartup(profileDir)` 仅在 Chrome 未运行时读写 `<profileDir>/Default/Preferences`，保留原有键并只写入 `session.restore_on_startup = 1`（临时文件 + rename 原子写，JSON 解析失败记日志并放弃不覆盖），配合启动参数 `--restore-last-session` 保住会话 Cookie。调用点在 `doEnsure` 的 `waitUnlocked()` 之后 `spawn` 之前，以及 `doClose` 进程退出之后。`BrowserSession.close()` 关闭前会把子代理窗口（`owned` / `relayChildTargets`）和后台标签（`listBackgroundTargetIds()`）一并传入 `extraTargetIdsToClose`，避免下次启动被一并恢复。
- **按账号续期**（`keepLogin.ts`、`KeepLoginService`）：
  - 持久化至 `<dataHome>/browser/keep-login.json`（0600，原子写），只存元数据、状态、标题、cookie 快照（名称/域/到期/httpOnly，最多 50 条，**不含 value**）。旧文件缺字段按默认值读。
  - 自定义显示名 `alias` 允许社交条目修改，去首尾空白，空串清除，省略保留，邮箱和保险箱同步不会覆盖。分组通过 GET/PUT `/api/browser/keep-login/groups` 读写，沿用解锁检查。文件顶层缺少 groups 时默认包含所有支持 Cookie 登录的社交站点，显式空数组则保留。最多 30 组，名称 1–20 字且唯一，每组最多 200 个站点键，跨组重复归首组，保存后广播 browser.login.changed。
  - 站点身份备注 `profileNotes` 按 `siteKey`（`social:<platform>` / `host:<expectHost>`）+ `profile` 独立持久化在顶层 `profileNotes` 映射里，不污染其他站点或全局身份名；`GET /api/browser/keep-login` 列表项按所属 `siteKey + profile` 动态附带 `KeepLoginItem.profileNote?: string`。通过 `PUT /api/browser/keep-login/profile-note`（`{ id, note }`）按已有条目 ID 保存，去首尾空白、空串清除、上限 80 字，写盘失败回滚内存状态，成功后广播 `browser.login.changed`。删掉该 `siteKey + profile` 最后一条记录、条目切换站点/身份或 `removeProfile` 时自动清理悬空备注；旧文件缺 `profileNotes` 兼容为空。
  - 一个账号一条：去重键 `profile + expectHost + account.toLowerCase()`；手动与邮箱同步撞键时合并并保留 `mailAccountId`。`account` 为空时从页面标题按邮箱正则识别（Gmail 标题含邮箱）。
  - 多身份社交与自动同步：`listProfiles` 注入全部浏览器身份，社交固定条目按身份补齐（`default` 保持 `social_<platform>` 兼容 ID，其他身份为 `social_<profile>_<platform>`），`listView` 按各条目的 `profile` 分别查 `social.states(profile)`；`syncFromMail` 使用 `acc.profile || 'default'`；`syncFromVaultLogins` 仅对显式绑定了 `login.profile` 且带有效 HTTP(S) 网址的保险箱账号自动维护 `vault_<id>` 保活记录（保留原 `enabled` 与 `otpItemId`，不误删登录态页手动关联的无身份凭据）；`removeProfile(profileId)` 在删除非默认身份时清理该身份的全部记录并取消调度，`server.ts` 同步清空已解锁 Vault 中的悬空 `login.profile` / `mail.profile`。
  - 到期判定 `keepLoginCookies.ts` 纯函数 `pickLoginCookie`：只看同域 cookie；`loginCookie` 手动指定优先（找不到时按会话型处理，仍保留指定）；其次站点规则表（Google `SID`/`__Secure-1PSID`/`__Secure-3PSID`/`SAPISID`、Microsoft `ESTSAUTH*`、GitHub `user_session`、`sites.ts` 的 `loginCookies`）；否则启发式（排除统计 cookie 与剩余 <1h 的，优先 httpOnly，取最早到期）。全是会话 cookie → `expiryKind:'session'`。
  - 排期 `computeNextRefreshAt`：`min(到期−10 分钟, 上次检查+intervalHours(24h)+0–2h 抖动)`；会话型或 `renewState:'unchanged'` 只走例行检查；下限 `lastRefreshAt+30 分钟`；风控退避时不早于 `backoffUntil`。到期触发的刷新前后比较到期时间，没往后推 1 分钟以上记 `unchanged`、`error:'续期未生效'`（`lastResult` 可仍为 ok）并广播一次提醒。
  - 调度：每个条目一个 keyed 任务 `browser.keepLogin.refresh:<id>`（`schedule.kind:'nextAt'`，lane network，overlap skip，90s 超时，首次注册随机延后 1–5 分钟），`run` 末尾 `ctx.setNextAt`；增删改同步 upsert/unregister/reschedule。旧的 5 分钟扫描任务已删除。全局串行走服务内 `enqueue` 队列。
  - 暂停同步：`enabled=false` ↔ `scheduler.pause`。调度器新增可选 `InternalJob.onPauseChange`（定时任务面板暂停时回写 `enabled` 并广播）与 `beforeManualRun`（立即运行前预检，返回 409 `browser_busy` / `risk_backoff`）；`JobCtx.manual` 让手动刷新绕过 30 分钟下限，但不绕过风控退避。
  - `isUserControl()` 或 `display==='front'` 时不访问，记 `deferredSince` 并 60s 后复查（不发网络请求）；非 Windows 且非无界面主机时 30 分钟后再排。
  - 页面判定 `evaluateKeepLoginPage`：登录页域名 / 非 `expectHost` / 登录墙 → `logged_out`（之后只例行检查，绝不自动填密码）；429/403/`detectRisk` → `risk`（6h/24h/72h 退避）；超时 → `error`。广播 `browser.login`（`notifiedAt` 去重）与 `browser.login.changed`。
- **一键登录**（用户点击触发，后台续期不用）：
  - `GET /api/browser/keep-login/:id/credentials-candidates` 返回 `{ items }`，只有 id/标题/用户名/hasPassword/hasOtp/kind，**无任何密文或明文**（`keepLoginCredentials.ts` 按 `extractLoginHost` + `hostMatches` 筛 login 条目，优先只取绑定当前身份的同域凭据，没有时只取未绑定的；用户名等于 account 的排前；otp 条目按 issuer/账号文本匹配；`source:'mail'` 用邮箱的 webPassword 与 otpItemId）。
  - `POST /api/browser/keep-login/login {id}` → `{ ok, step, message }`；流程失败（白名单拒绝、验证码、iframe、凭据不可用）是 200 + `ok:false`。409 `login_busy`/`browser_busy`/`risk_backoff`，403 `vault_locked`。
  - 邮箱条目的用户名取邮箱账号的 `webUsername`（网页登录用户名，如与邮箱不同的 Apple ID），没填用邮箱地址。
  - 白名单 iframe：主帧有可见 iframe 时，`runLoginSteps` 只在主帧直接子帧里挑 HTTPS 且 host 属白名单（`expectHost`/`DEFAULT_LOGOUT_HOSTS`/`logoutHosts`）且有输入框的帧；同进程帧直接 `Page.createIsolatedWorld`，跨站 OOPIF 经 `FrameAccess.attach`（`Target.attachToTarget`，frameId 即 targetId）挂子会话；鼠标坐标加 `DOM.getFrameOwner`+`DOM.getBoxModel` 的偏移，子帧输入框先点一下再 `insertText`（Input 走页面会话），结束时断开子会话。其它 iframe 照旧 `stop('iframe')`；主帧只有 iframe 且页面判定已登录时算成功。没有输入框且未登录时，主帧的「登录」按钮最多点一次（iCloud 落地页）。`DEFAULT_LOGOUT_HOSTS` 含 `idmsa.apple.com`、`appleid.apple.com`。Apple 双重认证无 `getCode` 时提示到设备上确认。
  - `BrowserSession.runLoginFlow`（`keepLoginFlow.ts`）：可见标签打开并调到前台；最多 6 步、90s；`Runtime.evaluate` 只定位可见输入框/按钮（表达式不拼接凭据），用 `Input.insertText` 输入，动作间随机 400–1200ms；只在 HTTPS 且 host 属 `expectHost`/登录页域名/`logoutHosts` 时填写；遇风控/验证码/可见 iframe 立即停并交给用户；OTP 剩余 <5s 等下一周期，六格逐格填；成功后立即检查一次。全局同时只允许一个。
- **接口**（`http.ts`，普通 session 路由，设主密码后，锁定时查看登录态返回 403 `vault_locked`，后台续期不受影响）：`GET/POST /api/browser/keep-login`、`/delete`、`/check`、`GET/PUT /groups`、`PUT /profile-note`，以及上述两个凭据路由（第一行 `assertVaultSessionOnly`）。`api.ts` 对 `/api/browser/keep-login` 根路径及其子路径自动带保险箱解锁头。`upsert` 时 `account/loginCookie/vaultItemId/otpItemId` 传 `''` 清除、省略保留，`url` 必填。
- **界面**：保险箱 `sessions` 标签（见 login-panel.md）；浏览器身份菜单的「登录态…」与 `KeepLoginNotice` 派发 `cosyee:login` 打开该标签。

## 踩坑

- `evaluateKeepLoginPage` 必须先于 `detectRisk` 检查 `DEFAULT_LOGOUT_HOSTS`，否则 `accounts.google.com/v3/signin/challenge/pwd` 因路径含 `challenge` 会被误判为 `risk` 而非 `logged_out`。
- 登录墙正文匹配对通用词（`Sign in` / `登录`）需区分强登录墙文案与短页面，避免收件箱里含「登录」字样的正常邮件触发误报。
- `ensureRestoreOnStartup` 必须在 Chrome 进程未运行时执行，写入中如遇损坏的 `Preferences` 必须放弃覆盖以防丢失用户配置。
- 取同域所有 cookie 最早到期当到期时间会被 `_ga`、`__cf_bm` 等短期统计 cookie 带偏，导致频繁访问触发风控；改为 `pickLoginCookie` 只认登录 cookie。
- Google 等登录 cookie 有效期约 400 天，「到期前 10 分钟」基本不触发，主要靠 24h 例行检查确认没掉线。
