## linux.do（linuxdo）

- **首页**：`https://linux.do/`
- **实测状态**：**未实测**。以下只写入口和被动读取方式，没有取结果的 DOM 脚本，实际使用中摸索出来后再补。

### 登录要求

- 游客可以读部分公开帖子和列表；搜索、部分板块和个人内容需要登录。`{{W}} sites` 里 `linuxdo` 的 `loggedIn` 为 false 时，先按游客可读的范围做，需要登录的部分请用户在浏览器面板里登录。

### 入口与读取

1. `{{W}} tab new "https://linux.do/"`，`snapshot -i` 找搜索入口，按通用规则手工输入关键词。
2. 帖子列表和帖子正文只用 `snapshot` 或 `get text` 被动读取。
3. 不回复、不点赞、不发帖。

### 风控

出现 Cloudflare 验证、「访问频繁」等拦截时，立刻停止并执行 `{{W}} sites block linuxdo <原因>`。
