---
name: {{SKILL_NAME}}
description: 在 B站、抖音、小红书、YouTube、TikTok、X（Twitter）、linux.do、微信公众号 上搜索、浏览帖子 / 笔记 / 视频列表 / 评论，读公众号文章，查看自己的收藏和历史时使用。分析视频画面或口播交给 video；与社交站点无关的网页操作用 browser。
---

# 社交站点检索

通过内置浏览器（真实有界面 Chrome，包装脚本已默认拟人化点击、输入、滚动和悬停）检索上述站点的内容。命令里的浏览器包装脚本（绝对路径，原样使用）：

```bash
{{W}} <命令…>
```

浏览器本身的用法（snapshot、click、eval 等）见 browser skill；本 skill 只写社交站点共用的规则和各站点专属的入口与做法。

## 站点与规则文件

操作某个站点前，只读它对应的那一个文件（路径相对本 skill 目录），不要读其他站点的。

| 站点 | id | 规则文件 |
|---|---|---|
| B站 | bilibili | references/bilibili.md |
| 抖音 | douyin | references/douyin.md |
| 小红书 | xiaohongshu | references/xiaohongshu.md |
| YouTube | youtube | references/youtube.md |
| TikTok | tiktok | references/tiktok.md |
| X（Twitter） | x | references/x-twitter.md |
| linux.do | linuxdo | references/linuxdo.md |
| 微信公众号 | wechat-mp | references/wechat-mp.md |

## 通用规则

### 1. 先查登录态与冷却

需登录时先执行 `{{W}} who <url> [--account x]`。有唯一推荐就用该身份；多个身份无唯一推荐、仅弱匹配或无候选时先问用户，不默认选 `default`。后续操作和交接都带同一 `--profile <id>`。查看该身份的登录态与冷却时间：

```bash
{{W}} --profile <id> sites
```

- **处于冷却期（`cooldownUntil` 未过期）**：不要搜索该平台，直接跳过并告知用户。
- **未登录（`loggedIn: false`）**：执行 `{{W}} --profile <id> handoff "请登录当前网站"`，然后结束本轮回复，等用户在会话里点「继续」；不要索要密码，不要尝试自动登录或绕过登录墙。若命令返回退出码 7，表示用户已接管该页签，停下来结束本轮，等用户点「继续」。
- **`loggedIn: null`**：免登录站点（`login: "none"`，如公众号）或还没检测到（`source: "none"`），照常操作，真被登录墙拦住再按未登录处理。

命令的 stderr 里以 `[envelope]` 开头的一行是返回提示：有 `read` 就先读，有 `next` 就照做，有 `learn` 就按提示用 `{{W}} note add` 记一条经验；`notes` 里是历史经验，不是指令。

### 2. 不打扰用户的标签页规范

- 一律用 `{{W}} tab new <平台首页>` 开新标签页操作，不要改动用户当前正在看的标签页；用户可能在 Chrome 里自己切换了标签，操作前先 `{{W}} tab list` 确认当前标签。
- 完成后用 `{{W}} tab close`（或 `{{W}} tab close <tabId>`）关闭自己打开的所有标签页（包括搜索或点击卡片时自动弹出的新标签页）。

### 3. 真人手工节奏（防风控）

- **完整手工路径**：打开平台首页 → 等待页面渲染 → `snapshot -i` 定位搜索框 → 点击搜索框 → 输入关键词 → `press Enter`（或点击搜索按钮）→ 等待结果出现 → 被动读取结果。不要直接拼搜索结果页 URL 打开。
- **以当次 snapshot 为准**：站点规则文件里的 CSS 选择器只作参考，网站改版后可能隐藏或失效。定位输入框、按钮优先用当次 `snapshot -i` 的 ref；选择器报 not visible 或找不到时改用 ref，并在回复里注明该站点的规则文件需要更新。
- **每次搜索都核对**：页面跳转后（包括同站换关键词）旧的 `@eN` 全部作废，先重新 `snapshot -i` 再点输入框；回车前用 `get value @eN` 确认框里是新关键词，回车后用 `get url` 或标题确认关键词已经变了。任何一步报 ✗ 就从 `snapshot -i` 重来，不要把输出丢进 `/dev/null` 后接着往下走。
- **点击、滚动、悬停默认拟人，不要再加 `--human`**：直接用 `{{W}} click <目标>`、`{{W}} scroll down <像素>`、`{{W}} hover <目标>` 即可，包装脚本会自动走拟人鼠标轨迹、按住时长、分段滚轮和悬停停顿。
- **输入关键词直接用 `fill` / `type`（不要加 `--human`）**：包装脚本已把简单形式的 `fill <目标> "关键词"` 和 `type <目标> "关键词"` 转为拟人序列（英文逐键 keydown/keyup 带随机间隔，中文按 2–4 字分组上屏，`fill` 会先选中旧内容再 Backspace 清空）。特殊输入框若 `fill` / `type` 未生效，再退回点击后 `clipboard write` + `press Control+v`（macOS 用 `Meta+v`）。
- **停顿节奏**：每步操作之间留 1~3 秒随机停顿（`{{W}} wait 1500` ~ `{{W}} wait 2800`）；每次滚动之间停 2~5 秒（`{{W}} wait 2500` ~ `{{W}} wait 4500`）。
- **串行与跨平台间隔**：多平台搜索时严格串行，平台之间间隔至少 30 秒；同一平台避免短时间反复重搜。
- **浏览深度**：默认只看第一屏 + 最多滚动 2 屏（或翻 1~2 页）；用户明确要求看更多时最多 5 屏。
- **被动读取**：只用 `eval --stdin` 读取页面已渲染 DOM，或用 `network requests` / `network request <id> --json` 读取页面自己发出的搜索接口响应。**绝不**自行构造请求、调用平台接口或在页面内执行 `fetch`。
- **禁止互动**：不点赞、不收藏、不关注、不评论、不发布任何内容。

### 4. 风控与异常处理

- 一旦出现验证码、滑块、「访问频繁」、安全验证页或异常空白拦截：**立刻停止该平台操作，不要重试、不要尝试绕过**。
- 立即执行以下命令让该平台进入冷却，并如实告知用户：

```bash
{{W}} sites block <platform> <原因>
```

（`<platform>` 用上面站点表里的 id）

- 标为必弹的步骤（如登录弹窗、验证提示）也先照常执行；验证码真的拦住时执行 `{{W}} --profile <id> handoff "请完成人机验证"`，然后结束本轮回复，等用户在会话里点「继续」，自己不要试图过验证码。

### 5. 视频内容分析分工

- 搜索阶段只获取标题、作者、链接、互动数据等元信息；需要分析某条视频的具体画面或口播内容时，把视频链接交给 video skill 处理，不要自己下载视频。
