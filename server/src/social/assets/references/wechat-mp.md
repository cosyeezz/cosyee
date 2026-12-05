## 微信公众号（wechat-mp）

- **入口**：搜索从搜狗微信 `https://weixin.sogou.com/` 进入，回车后跳到 `https://www.sogou.com/iweixin?tab=weixin_vertical&query=<关键词>…`；文章链接是 `https://mp.weixin.qq.com/s?...`。
- **实测状态**：2026-12 搜索流程已实测（含同一标签页连续换关键词），取结果的 DOM 脚本还没写，实际使用中摸索出来后再补。

### 登录要求

- 免登录（`sites` 里显示「免登录」，`loggedIn` 为 null）。不要让用户登录公众号后台。

### 入口与读取

1. `{{W}} tab new "https://weixin.sogou.com/"`，`snapshot -i` 找搜索框（首页是无名称的 `textbox`，旁边是「搜文章」按钮），按通用规则手工输入关键词并回车。
2. 结果页的搜索框是 `textbox "搜索关键词"`，框里留着上一次的关键词。换关键词时每次都是整页跳转，按通用规则先重新 `snapshot -i` 拿新 ref，清空后再输入，回车后确认标题变成「<新关键词> - 搜狗搜索」。
3. 结果标题直接链接到 `mp.weixin.qq.com/s?...`。结果列表和文章正文只用 `snapshot` 或 `get text` 被动读取，点开的文章可能在新标签页。
4. 不关注、不点赞、不在看、不评论。

### 风控

搜狗和公众号文章页都可能弹出验证码或「环境异常」。出现后立刻停止，并执行 `{{W}} sites block wechat-mp <原因>`；冷却记在 `wechat-mp` 这一个站点上，搜狗和公众号共用。
