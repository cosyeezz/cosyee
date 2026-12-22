# 第四阶段 A2 大结果截短：接线说明

代码在 `server/src/toolResults/`，入口是 `index.ts` 的 `ToolResults`。不接线时没有任何行为变化，界面两处也不显示。行号是 `313fb800` 上的约数。

## 创建

```ts
const toolResults = new ToolResults({
  dataHome,                       // 与 StateStore 同一个数据目录
  describe: id => ({ engine, model }), // 只用于统计，不知道时返回 undefined
  parentOf: id => 上级会话 id,     // 委派会话返回发起它的会话，顶层会话返回 undefined
  scheduler,                      // 登记清理任务：启动 30 秒后、之后每 6 小时
});
```

进程里只建一个。停服时调 `close()`：注销清理任务，停掉在途的回查线程，等待中的回查返回“查找已取消”、截短返回 `null`，然后关库。

## 需要主开发接线

| 位置 | 改法 | 怎么验 |
|---|---|---|
| `HostServices.toolResult` | 直接用 `toolResults.toolResult`。返回 `{ content, notice }` 或 `null`，从不抛出，最长约 2 秒。契约只取 `content` 即可 | 超过 3,000 Token 的 Bash 返回变成头尾加编号 |
| `toolResult` 的转发链路 | 四处都要加，漏一处调用点就拿不到，也不会报错：`engine/runtime/index.ts` 的 `RegistryOptions`（25 行 `callTool` 旁）和 `host()`（116 行旁），没有传入时返回 `null`；`engine/host/assemble.ts` 84 传入；`engine/runtime/sandbox.ts` 24 的 `exposeHost` 加 `host.toolResult` 处理；`engine-host/host.ts` 155 旁加对应的 `link.call('host.toolResult', …)`，带上 `signal` | 沙箱内外各跑一次大返回，都能截短；取消时沙箱那侧也停 |
| 调用点（Claude、Codex、Pi） | 工具执行后、结果交给模型前调用。退出码放 `exitCode`；引擎已把全文存成文件时放 `storedPath`；引擎内子代理放 `subagent`。工具名用解析后的真实名：经 `call_mcp_tool` 转发的 Cosyee 工具要还原成 `mcp__cosyee__*`，否则隐私库内容会落盘 | `mcp__cosyee__vault_get` 的长返回不生成文件 |
| 只能追加、不能改写结果的失败命令 | 用返回里的 `notice`，它不带头尾 | 失败命令后面多一段提示和编号 |
| 界面和历史 | 给用户看的结果仍用引擎原文，只有交给模型的那份换成截短版 | 对话里展开工具结果是全文 |
| 工具定义 | `SEARCH_TOOL_SPEC` 加进 `engine/host/appResources.ts` 46-63；`engine/tools/hosted.ts` 的 `permissions` 加 `['tool_result_search', 'read']`，不要进 `mainOnly`；`shared/src/lockedTools.ts` 13 的 `COSYEE_BRIDGE_BARE_TOOLS` 加 `tool_result_search`；`engine/kit/catalog.ts` 19 加中文说明“在被截短的工具结果里查找” | 主会话和子代理都能看到、能调用 |
| 登记方式 | 按 deferred 提供，不进 `engine/kit/catalog.ts` 250 的 `coreBridge`；157 的 `hostBridgeTools` 要加 `mcp__cosyee__tool_result_search`。各引擎的实际表现见下面“按需加载” | 七个引擎的工具清单或搜索结果里都有 |
| 参数定义 | `engine/resources/catalog.ts` 21 的 `schemas` 加 `tool_result_search: SEARCH_TOOL_SPEC.inputSchema`。`defaultCosyeeTools` 按名字取它，漏了 `inputSchema` 就是 `undefined`；说明文字取自 `kit/catalog.ts` | `defaultCosyeeTools` 里该工具的 `inputSchema.required` 为 `['id']` |
| 处理器 | `engine/host/toolHandlers.ts` 的 `HostToolHandlerDeps` 加可选的 `recall`，传入时登记 `tool_result_search` 处理器；`toolHandlers.test.ts` 387-391 会拿 `defaultCosyeeTools` 和 `hostBridgeTools` 的名单逐个核对处理器，夹具要同步补上 | `toolHandlers.test.ts` 通过 |
| 执行 | `engine/host/appTools.ts` 28 的 `AppToolOptions` 现在没有入口，要加可选的 `recall?: ToolResults['recall']`，由创建 `ToolResults` 的地方传进来（`engine/host/application.ts` 46 建 `createAppTools`）；281-358 按名字转给 `recall(call, { signal })`，它不抛出。没有传入时不登记这个工具，也不要接 `HostServices.toolResult`。`call.subagent` 要如实传，主会话和子代理的额度不同 | 主会话同一份结果取回约 4,000 Token 后提示派子代理 |
| 永久删除 | `claude/manager.ts` 7378 的清理里调 `toolResults.deleteSession(id)`。移进回收站时不要调 | 永久删除后 `tool-results/<id>/` 消失 |
| HTTP | 见下表，三个路由都只许界面会话访问，照 `http.ts` 4128-4160 的判断 | 带 `x-cosyee-agent-token` 的请求被拒 |
| 打包 | `server/scripts/bundle.mjs`、`desktop/scripts/build.mjs` 我已各加一行 `tool-results-worker` 入口，合并时留意 | 打包后 `tool-results-worker.mjs` 与 server 同目录 |

| 路由 | 处理 |
|---|---|
| `GET /api/tool-results/settings` | 返回 `toolResults.settings()` |
| `PUT /api/tool-results/settings` | `const patch = parsePatch(body)`；`null` 回 400，否则返回 `toolResults.setSettings(patch)` |
| `GET /api/tool-results/stats?days=30` | `days` 取 1-365 的整数，返回 `toolResults.stats(days)` |

## 按需加载

以下按代码核对，没有用真实引擎跑过。

| 引擎 | 不进 `coreBridge` 时 |
|---|---|
| Claude | 定义全部交给 CLI，由它自己决定是否按需加载，不会扣下 |
| Codex | 定义全部交给 CLI，由它按模型能力决定，不会扣下 |
| Agy | 没有 `alwaysLoad` 标记，由 CLI 决定是否按需加载，不会扣下 |
| Pi（新适配器） | 有 `tool_search` 时按需加载；没有时 `adapters/pi/extension.ts` 208-210 自动改为直接登记，不会扣下 |
| CodeBuddy、DSH、Kiro | `adapters/acp/resources.ts` 201 直接列出全部工具，不会扣下 |
| Pi（旧链路 `engine/pi/bridge.ts`） | 唯一会扣下的地方：`tool_search`、动态更新、可见性回执缺任何一项，`tools/session.ts` 183-196 就给 `withheld`。旧链路不接截短，不受影响 |

## 存在哪里

| 路径 | 内容 | 保留 |
|---|---|---|
| `<数据目录>/tool-results/<会话>/<编号>.txt` | 工具返回原文 | 30 天，或随会话永久删除 |
| `<数据目录>/tool-results/index.db` | 每份结果的大小、回查记录和遮盖后的查询词 | 同上 |
| `<数据目录>/observability/tool-results.db` | 每份一行数量，不含会话编号、正文、查询词 | 365 天 |
| `<数据目录>/tool-results.json` | 设置；头尾、上限、保留天数只能在这里改 | 一直 |

都是新增文件，main 版本不读，装回 main 不受影响。

## 已知限制

- 只能查本会话及其下级会话的结果。下级不能查上级，回复与编号不存在时相同；委派任务要用上级的内容时，由上级查好写进任务书。分支出来的会话查不到来源会话的结果，会提示重跑原命令。
- 引擎不报 `subagent` 时，引擎内的子代理按主会话额度算。
- 扫描错误行最多 200 毫秒，超大日志可能来不及扫完，这时只给头尾和编号，不会说“没有错误”。
- 遮盖只处理查询词，靠规则识别，不保证认出所有密钥。全文按原样存，权限为仅本人可读（Windows 上沿用数据目录的权限）。
- 估算 Token 对随机串偏低，只会少截，不会丢内容。

## 接线进度

- 已接：建服务与关闭（`server.ts`）、转发链路四处、工具定义与登记、参数定义、处理器、`appTools` 执行、永久删除、三个 HTTP 路由。未配置执行环境时不建服务，接口回 404。
- 上级会话由 `DualApplication.record(id)` 查引擎库的 `parent`，不为此启动引擎服务。
- Cosyee 自带工具按 `kind.ts` 一律不截短，所以自有工具出口不另设调用点；外部 MCP 由各引擎的钩子处理。
- 已接调用点：Claude、Codex、Pi。共用 `engine/shared/toolOutput.ts` 的 `shorten`，最多等 3 秒，出错、超时、取消都用原结果；本会话没有回查工具 `tool_result_search` 时不截短。运行中的界面一律显示原文。
- 待接：Agy、CodeBuddy、DSH、Kiro 的调用点。

| 引擎 | 在哪里换 | 不处理的 |
|---|---|---|
| Claude | PostToolUse 钩子返回同形状的 `updatedToolOutput` | 失败的命令（官方只允许追加提示）、图片、引擎已存全文的结果、未确认形状的工具 |
| Codex | `mcp_tool` 类型的 PostToolUse 钩子，走现有 cosyee 通道；只信任自己这一条，用户和项目自带的钩子照旧不运行 | 0.179.0 以下或版本未知、含图片的 MCP 结果、有管理员下发的钩子时、引擎托管的网页搜索 |
| Pi | 扩展的 `tool_result` 事件 | 超过 300 万字符的结果 |

Codex 用真实 0.179.0 程序、假模型服务和空登录目录跑通了主会话和委派；Claude、Pi 只用假程序测过。

重新打开会话后，引擎自己的历史里存的是截短版，界面从引擎历史重建时看到的也是截短版（按代码推断，未实测）。
