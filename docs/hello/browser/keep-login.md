---
paths:
  - server/src/browser/keepLogin.ts
  - server/src/browser/keepLoginPage.ts
  - server/src/browser/chrome.ts
  - shared/src/keepLogin.ts
  - server/src/browser/keepLoginCookies.ts
  - server/src/browser/profileMatch.ts
  - server/src/browser/cli.ts
  - server/src/browser/skill.ts
---

## 概要

浏览器会话由浏览器身份自行保管。KeepLoginService 按隐私账号行读取本机判定。绑定、只读核验、规则和人工登录动作使用 /api/browser/keep-login 接口族。旧自动填表和凭据选择接口停用。profileMatch 只为近期自动核验一致的唯一账号推荐身份。

- **会话 Cookie 跨重启**（`chrome.ts`）：`ensureRestoreOnStartup(profileDir)` 仅在 Chrome 未运行时读写 `<profileDir>/Default/Preferences`，保留原有键并只写入 `session.restore_on_startup = 1`（临时文件 + rename 原子写，JSON 解析失败记日志并放弃不覆盖），配合启动参数 `--restore-last-session` 保住会话 Cookie。调用点在 `doEnsure` 的 `waitUnlocked()` 之后 `spawn` 之前，以及 `doClose` 进程退出之后。`BrowserSession.close()` 关闭前会把子代理窗口（`owned` / `relayChildTargets`）和后台标签（`listBackgroundTargetIds()`）一并传入 `extraTargetIdsToClose`，避免下次启动被一并恢复。
- `ensureRestoreOnStartup` 必须在 Chrome 进程未运行时执行，写入中如遇损坏的 `Preferences` 必须放弃覆盖以防丢失用户配置。

## 踩坑

打开或关闭标签不代表成功。账号标识不足、登录页证据矛盾、冷却或访问限制时不能根据 Cookie 期限维持绿色状态。列表、通知和 AI 查询使用相同的服务端结果。
