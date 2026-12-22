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

进程里只建一个。停服时调 `close()`，它会注销清理任务并关库。

## 需要主开发接线

| 位置 | 改法 | 怎么验 |
|---|---|---|
| `HostServices.toolResult` | 直接用 `toolResults.toolResult`。返回 `{ content, notice }` 或 `null`，从不抛出，最长约 2 秒。契约只取 `content` 即可 | 超过 3,000 Token 的 Bash 返回变成头尾加编号 |
| 调用点（Claude、Codex、Pi） | 工具执行后、结果交给模型前调用。退出码放 `exitCode`；引擎已把全文存成文件时放 `storedPath`；引擎内子代理放 `subagent`。工具名用解析后的真实名：经 `call_mcp_tool` 转发的 Cosyee 工具要还原成 `mcp__cosyee__*`，否则隐私库内容会落盘 | `mcp__cosyee__vault_get` 的长返回不生成文件 |
| 只能追加、不能改写结果的失败命令 | 用返回里的 `notice`，它不带头尾 | 失败命令后面多一段提示和编号 |
| 界面和历史 | 给用户看的结果仍用引擎原文，只有交给模型的那份换成截短版 | 对话里展开工具结果是全文 |
| 工具定义 | `SEARCH_TOOL_SPEC` 加进 `engine/host/appResources.ts` 46-63；`engine/tools/hosted.ts` 的 `permissions` 加 `['tool_result_search', 'read']`，不要进 `mainOnly`；`shared/src/lockedTools.ts` 13 的 `COSYEE_BRIDGE_BARE_TOOLS` 加 `tool_result_search`；`engine/kit/catalog.ts` 19 加中文说明“在被截短的工具结果里查找” | 主会话和子代理都能看到、能调用 |
| 登记方式 | 直接登记，不走按需加载：`engine/kit/catalog.ts` 250 的 `coreBridge` 和 157 的 `hostBridgeTools` 都要加 `mcp__cosyee__tool_result_search`。漏了 `coreBridge`，`hosted.ts` 39 会把它定为 `deferred`，`engine/tools/session.ts` 183-196 对不支持按需加载的驱动再给 `withheld`，模型就看不到它，截短后没法查 | 七个引擎的工具清单里都有 |
| 执行 | `engine/host/appTools.ts` 28 的 `AppToolOptions` 现在没有入口，要加可选的 `recall?: ToolResults['recall']`，由创建 `ToolResults` 的地方传进来（`engine/host/application.ts` 46 建 `createAppTools`）；281-358 按名字转给 `recall(call, { signal })`，它不抛出。没有传入时不登记这个工具，也不要接 `HostServices.toolResult`。`call.subagent` 要如实传，主会话和子代理的额度不同 | 主会话同一份结果取回约 4,000 Token 后提示派子代理 |
| 永久删除 | `claude/manager.ts` 7378 的清理里调 `toolResults.deleteSession(id)`。移进回收站时不要调 | 永久删除后 `tool-results/<id>/` 消失 |
| HTTP | 见下表，三个路由都只许界面会话访问，照 `http.ts` 4128-4160 的判断 | 带 `x-cosyee-agent-token` 的请求被拒 |
| 打包 | `server/scripts/bundle.mjs`、`desktop/scripts/build.mjs` 我已各加一行 `tool-results-worker` 入口，合并时留意 | 打包后 `tool-results-worker.mjs` 与 server 同目录 |

| 路由 | 处理 |
|---|---|
| `GET /api/tool-results/settings` | 返回 `toolResults.settings()` |
| `PUT /api/tool-results/settings` | `const patch = parsePatch(body)`；`null` 回 400，否则返回 `toolResults.setSettings(patch)` |
| `GET /api/tool-results/stats?days=30` | `days` 取 1-365 的整数，返回 `toolResults.stats(days)` |

## 存在哪里

| 路径 | 内容 | 保留 |
|---|---|---|
| `<数据目录>/tool-results/<会话>/<编号>.txt` | 工具返回原文 | 30 天，或随会话永久删除 |
| `<数据目录>/tool-results/index.db` | 每份结果的大小、回查记录和遮盖后的查询词 | 同上 |
| `<数据目录>/observability/tool-results.db` | 每份一行数量，不含会话编号、正文、查询词 | 365 天 |
| `<数据目录>/tool-results.json` | 设置；头尾、上限、保留天数只能在这里改 | 一直 |

都是新增文件，main 版本不读，装回 main 不受影响。

## 已知限制

- 只能查本会话、上级会话和下级会话的结果。分支出来的会话查不到来源会话的结果，会提示重跑原命令。
- 引擎不报 `subagent` 时，引擎内的子代理按主会话额度算。
- 扫描错误行最多 200 毫秒，超大日志可能来不及扫完，这时只给头尾和编号，不会说“没有错误”。
- 遮盖只处理查询词，靠规则识别，不保证认出所有密钥。全文按原样存，权限为仅本人可读（Windows 上沿用数据目录的权限）。
- 估算 Token 对随机串偏低，只会少截，不会丢内容。
