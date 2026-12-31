---
paths:
  - server/src/http.ts
  - server/src/hub/projectEntry.test.ts
  - server/src/hub/localSession.ts
  - server/src/hub/localSession.test.ts
  - server/src/hub/routes.ts
  - server/src/hub/routes.test.ts
---

## 概要

`createHandler` 在受保护的 HTTP 路由内调用 `hubRoute`。宿主通过 `HttpDeps.hubApi?: Pick<HubApi, 'handle'>` 注入处理器，不向 HTTP 暴露会话提交接口 `submit`。只接受 `GET /api/hub` 读取快照、`POST /api/hub/send` 发送和 `POST /api/hub/action` 操作卡片。请求字段、身份限制和最新快照见[命令契约](commands.md)。

- 读写共用访问控制。外层检查 Host、Origin 和已配置的访问令牌（请求头或本端口 Cookie）。管家要求 `authKind === 'session'`，只要出现 `x-cosyee-agent-token` 就拒绝，即使代理令牌无效或同时有界面凭据。
- 配置全局令牌时，任务宿主额外检查 `fromLocal`，要求连接来自回环地址，拒绝非空 `tailscale-user-login`；`x-forwarded-for` 首项非空时也必须是回环地址。未通过返回 403。
- 通过访问检查后，按去掉查询串的原始路径精确匹配。额外路径、尾斜杠及归一化后才匹配的 `extra/../action` 返回 404；已知路径方法不符返回 405；合法端点未装配服务返回 503。只有启动时明确停用管家（`hubDisabled`）且两个 API 均不可用，HTTP 层才给合法 GET 的 503 添加 `code: HUB_DISABLED`；已配置等待恢复、内部异常均不带此码。
- 仅已装配的 POST 读取请求体。运行总装的 `beginRequest()` 在读正文前固定可见工作空间集合，读完后任一身份变化拒绝整个请求（403），因为响应也包含全量可见快照。`readJson(req, BODY_LIMIT, true)` 限 1 MiB，超限 413，非法 JSON 或非对象 400；空请求体按 `{}` 交业务校验。路由透传 `handle` 的状态和响应体；意外同步抛错只回固定 503，不泄露异常原文。

- 普通服务 `index.ts` 启用 `desktopProjects`，并非 Electron `desktop-entry.ts` 的隔离试用。无全局令牌、无固定宿主时，通过本机会话校验的 GET 才可按当前登记项目惰性打开 `hubProject`，可能触发恢复；未选中宿主时回到独立问答。单看 200 空工作空间不能判断项目可用性。
- 项目快照含随机 `scope`，POST 必须原样带 `x-cosyee-hub-scope` 请求头。项目更换或服务重启后旧头无效；读正文后在提交前再次同步核对当前宿主，拒绝以相同任务号或卡号跨项目提交。POST 不负责打开新项目。此标识不代替 Cookie、Origin、工作空间授权或任务版本。
- `projectEntry.test.ts` 以临时 Git 和模拟无工具模型验证项目总装从复核、首信、用户决定、冷开恢复到架构师提问，不证明真实账号或合并可用。

## 踩坑

- 未配置 `authToken` 时，外层也可能将匿名请求标为 `session`。无令牌的桌面须随 `hubApi` 注入一次 `createLocalHubSession()` 返回的 `hubLocalSession`，否则任务读写均 403。回环直连、Host 为本端口 localhost 或 127.0.0.1、无转发标记、`Sec-Fetch-Site: same-origin` 的 GET `/api/hub` 可领取端口命名的随机 HttpOnly、SameSite=Strict、Path=/api/hub Cookie。写入必须带 Cookie 和与 Host 完全匹配的 HTTP Origin；读写均拒绝不一致的 Origin 或 Fetch Site。凭据在宿主实例内复用，重启失效。此机制隔离浏览器跨站请求，不证明本机进程身份。直接调用 `hubRoute` 不会执行 HTTP 认证。
- `hubFrontApi` 仅注入独立问答前台，不得传入任务宿主。问答读写与普通界面共用外层 Host、Origin 和已配置的令牌校验，允许受信远程直连及 Tailscale HTTPS 反代，不另设回环或 Fetch Metadata 门槛。桌面本机会话核验失败时只可转到此独立前台；显式令牌模式不降级。前台拒绝 `/action`，不受理派工。
- `routes.test.ts` 用内存流调用真实 `createHandler`，覆盖入口、拒绝条件、输入上限及服务异常。合并卡用例预期为 409，不证明合并成功，也不证明宿主已装配或真实引擎可用。
