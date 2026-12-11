---
paths:
  - server/src/browser/keepLogin.ts
  - server/src/browser/chrome.ts
  - shared/src/keepLogin.ts
---

## 概要

- **会话 Cookie 跨重启**（`chrome.ts`）：`ensureRestoreOnStartup(profileDir)` 仅在 Chrome 未运行时读写 `<profileDir>/Default/Preferences`，保留原有键并只写入 `session.restore_on_startup = 1`（临时文件 + rename 原子写，JSON 解析失败记日志并放弃不覆盖），配合启动参数 `--restore-last-session` 保住会话 Cookie。调用点在 `doEnsure` 的 `waitUnlocked()` 之后 `spawn` 之前，以及 `doClose` 进程退出之后。`BrowserSession.close()` 关闭前会把子代理窗口（`owned` / `relayChildTargets`）和后台标签（`listBackgroundTargetIds()`）一并传入 `extraTargetIdsToClose`，避免下次启动被一并恢复。
- **自动续期与掉线检测**（`keepLogin.ts`、`KeepLoginService`）：
  - 持久化至 `<dataHome>/browser/keep-login.json`（0600，原子写），只存条目元数据、状态、最终 URL、标题和最早持久 cookie 过期时间，不存 cookie 值或页面正文。
  - `browser.keepLogin.scan` 每 5 分钟扫描到期条目（`intervalHours` 默认 24h + 0–2h 随机抖动），同一时刻串行只跑一个；`isUserControl()`、`display==='front'` 或「非 Windows 且非无界面主机」时跳过且不写 `lastCheckAt`。
  - 通过 `withBackgroundTab`（45s 超时、2–4s 随机停留）访问目标页，由纯函数 `evaluateKeepLoginPage` 判定：`accounts.google.com` / `login.live.com` / `login.microsoftonline.com` / 自定义 `logoutHosts` 或非 `expectHost`（支持子域）或登录墙文案 → `logged_out`；HTTP 429/403 或 `detectRisk` 命中 → `risk`（按 6h / 24h / 72h 递增退避，恢复 `ok` 清零）；超时或导航失败 → `error`（不覆盖上次 `ok`/`logged_out` 判断）。
  - 状态从非 `logged_out` 变为 `logged_out` 时广播 `{ t: 'browser.login', item }`（以 `notifiedAt` 去重，同一次掉线只提醒一次）；任何条目或结果变化广播 `{ t: 'browser.login.changed' }`。
  - `syncFromMail(accounts)` 负责将开启 `keepLogin` 且配置了 `webLoginUrl` 的邮箱账号同步为 `source: 'mail'` 条目（默认身份），在服务启动与邮箱增改删后触发。
- **接口与前端调用**（`http.ts`、`web/src/core/api.ts`）：普通 session 路由（不进 agent 前缀）`GET /api/browser/keep-login?profile=`、`POST /api/browser/keep-login`、`POST /api/browser/keep-login/delete`、`POST /api/browser/keep-login/check`。

## 踩坑

- `evaluateKeepLoginPage` 必须先于 `detectRisk` 检查 `DEFAULT_LOGOUT_HOSTS`，否则 `accounts.google.com/v3/signin/challenge/pwd` 因路径含 `challenge` 会被误判为 `risk` 而非 `logged_out`。
- 登录墙正文匹配对通用词（`Sign in` / `登录`）需区分强登录墙文案与短页面，避免收件箱里含「登录」字样的正常邮件触发误报。
- `ensureRestoreOnStartup` 必须在 Chrome 进程未运行时执行，写入中如遇损坏的 `Preferences` 必须放弃覆盖以防丢失用户配置。
