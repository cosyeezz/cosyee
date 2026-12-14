---
paths:
  - server/src/browser/sites.ts
  - server/src/browser/loginState.ts
  - server/src/social/
  - server/src/video/gate.ts
  - server/src/video/service.ts
  - web/src/ui/video/VideoSection.tsx
---

## 概要

- 视频设置仅保留时长和每日上限，忽略旧 proxy。videoProxyFor 统一取内置网关，国内平台及 CDN 由可删的直连列表条目放行。删除后重新下载走上游，失败不回退。

- 站点表 `browser/sites.ts` 的 `SOCIAL_SITES`，顺序固定：bilibili、douyin、xiaohongshu、youtube、tiktok（`category: 'video'`），x、linuxdo、wechat-mp（`category: 'community'`）。`login: 'cookie'` 的站点靠 `loginCookies` 判断登录（X 是 `auth_token`，linux.do 是 `_t`，不能用游客也有的 `_forum_session`）；公众号 `login: 'none'`，`loggedIn` 恒为 null，搜索走 weixin.sogou.com，冷却记在 wechat-mp 上。`SocialPlatform` 类型在 shared。
- 视频解析链路（`video/source.ts` 的 `ALL_PLATFORMS`、`PLATFORM_HOME`、每日上限）只含视频平台，不要把社区站点加进去。
- 冷却：`video/gate.ts` 的 `GatePlatform` = 视频平台 + 社区站点，冷却状态、持久化、`status()`、`markBlocked` 覆盖全部站点；`acquire` / `pace` 只收视频平台，社区站点不计每日上限。旧 `gate.json` 缺键按空状态。
- 登录态 `browser/loginState.ts` 的 `createLoginStates`，任何路径都不启动浏览器：会话 `status().running` 为真 → CDP 读 Cookie（`source: 'cdp'`）；否则复制 `<profile>/Default/Network/Cookies` 到临时目录，`node:sqlite` 只读查登录 Cookie 的名、域、过期时间和值长度，不解密（`'file'`）；都失败 → 上次结果（`'cache'`，内存 + `<数据目录>/browser/login-cache.json`，状态没变时最多 10 分钟落一次盘）；从没检测过 → `'none'`。
- 接入：`/api/browser/agent/sites`（包装脚本 `sites`）支持传 `profile`（缺省 `'default'`）；`VideoService` 的 `VideoBrowser` 接口与 `POST /api/video/agent/inspect`（及 CLI `--profile`）支持指定 `profile` 并在任务生命周期内透传。
- skill 分工：browser 只管通用浏览器操作，抓取元素和脚本驱动在 `references/grab.md`、`scripting.md`；social（`server/src/social/`）写社交站点通用规则和站点表，每站一个 `references/<站点>.md`，操作哪个站点只读哪个；video 只管视频理解，小字和整条流程测试在 `references/small-text.md`、`testing.md`。
- 面板：固定社交站点登录态条目由 `KeepLoginService` 按全部浏览器身份生成，在保险箱「登录态」标签的「社交站点」分组中按所选身份查看与管理（旧上下文面板 `VideoSection.tsx` 已移除）。

## 踩坑

- Chrome Cookies 库的 `expires_utc` 约 1.3e16，超过 2^53，`node:sqlite` 直接读会抛 RangeError → SQL 里先 `expires_utc / 1000000` 换成秒再读。
- Windows 上 Chrome 运行时 Cookies 文件被独占，复制报 `Device or resource busy` → 浏览器运行时走 CDP；窗口登录模式下文件被锁、CDP 也拿不到时只能返回缓存。
- 本地 Cookie 只说明本机还有未过期的登录 Cookie，账号在别处退出或网站端让会话失效时仍显示已登录。
