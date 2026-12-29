---
paths:
  - server/src/http.ts
  - server/src/hub/routes.ts
  - server/src/hub/routes.test.ts
---

## 概要

`createHandler` 在受保护的 HTTP 路由内调用 `hubRoute`。宿主通过 `HttpDeps.hubApi?: Pick<HubApi, 'handle'>` 注入处理器，不向 HTTP 暴露会话提交接口 `submit`。只接受 `GET /api/hub` 读取快照、`POST /api/hub/send` 发送和 `POST /api/hub/action` 操作卡片。请求字段、身份限制和最新快照见[命令契约](commands.md)。

- 读写共用访问控制。外层检查 Host、Origin 和已配置的访问令牌（请求头或本端口 Cookie）。管家要求 `authKind === 'session'`，只要出现 `x-cosyee-agent-token` 就拒绝，即使代理令牌无效或同时有界面凭据。
- `fromLocal` 要求连接来自回环地址，拒绝非空 `tailscale-user-login`；`x-forwarded-for` 首项非空时也必须是回环地址。未通过返回 403。
- 通过访问检查后，按去掉查询串的原始路径精确匹配。额外路径、尾斜杠及归一化后才匹配的 `extra/../action` 返回 404；已知路径方法不符返回 405；合法端点未装配服务返回 503。
- 仅已装配的 POST 读取请求体。运行总装的 `beginRequest()` 在读正文前固定可见工作空间集合，读完后任一身份变化拒绝整个请求（403），因为响应也包含全量可见快照。`readJson(req, BODY_LIMIT, true)` 限 1 MiB，超限 413，非法 JSON 或非对象 400；空请求体按 `{}` 交业务校验。路由透传 `handle` 的状态和响应体；意外同步抛错只回固定 503，不泄露异常原文。

## 踩坑

- 未配置 `authToken` 时，外层也可能将匿名请求标为 `session`。已装配 `hubApi` 而无令牌时，连 GET 也返回 403；不能只检查本机地址或会话标记。直接调用 `hubRoute` 不会执行 HTTP 认证。
- `routes.test.ts` 用内存流调用真实 `createHandler`，覆盖入口、拒绝条件、输入上限及服务异常。合并卡用例预期为 409，不证明合并成功，也不证明宿主已装配或真实引擎可用。
