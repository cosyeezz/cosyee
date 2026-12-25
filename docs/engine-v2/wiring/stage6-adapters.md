# 第六阶段 A4 四个引擎适配器：接线说明

Agy、CodeBuddy、DSH、Kiro 的适配器已补齐截短、真实用量与窗口、后台命令和宿主投影。不注册时没有行为变化。行号是 engine-next-a `0cd4969c` 上的，路径相对 `server/src/`。

## 建适配器

```ts
const legacy = (type: string) => (id: string) => legacyDelegate(type, id);

registry.register(createCodeBuddyAdapter(createCodeBuddyHost({ machine, accounts: codebuddyAccounts, watch, legacy: legacy('codebuddy') })));
registry.register(createDshAdapter(createDshHost({ machine, accounts: dshAccounts, watch, legacy: legacy('dsh') })));
registry.register(createAgyAdapter(createAgyHost({ machine, accounts: agyAccounts, watch, legacy: legacy('agy'), placement, takeReminders })));

const kiro = createKiroHost({ listKiroAccounts, accountSource: kirocliAccounts, pool, tokens, service, watch, install, legacy: legacy('kirocli') });
registry.register(createKiroCliAdapter({ ...kiro, machine }));
```

- 投影在 `engine/adapters/{codebuddy,dsh,agy}/host.ts` 和 `engine/host/kiro.ts`。只读旧账号服务，不另存状态，不复制凭据；列账号时一律 `probe: false`，不联网。
- `createAgyHost` 的 `cli` 每次读取都重新定位，返回值要原样传入，不要展开。
- DSH 定位首次会同步运行候选 Node 查版本（`resolveDshNodeDetailed`，之后有缓存）；其余三家只查文件。
- CodeBuddy、Agy、Kiro 不带版本号。需要时由宿主用已有的探测结果（`server.ts` 2269 的 `environment`，由 2282 的 `applyCli` 更新）补进 `ctx.cli.version`。
- Agy 的公共适配器只按停用拦目录，未登录的账号仍给目录（登录要用）；启动由运行时按账号状态拦。其余三家在适配器里就要求已登录。
- Kiro 额度沿用原实现：没有缓存时会联网查一次余额。

## 需要主开发接线

| 位置 | 改法 | 怎么验 |
|---|---|---|
| `engine/host/assemble.ts` 113-147、`LocalDualOptions` | 加四家的账号服务或适配器字段并注册。`localAdapter`（58 行起）把非 Claude 一律当 Codex 定位，四家不要经过它 | `registry.list()` 有七个引擎 |
| `engine/host/assemble.ts` 的 `directory`、`nativeId`、`checkRecord` | 现在只认 Claude、Codex、Pi。四家的原生编号类型：Agy 为 `session`，其余为 `acp` | 新建、关闭、继续四家会话 |
| `engine/sessionEngines.ts` 19、`EngineId` | 加 `codebuddy`、`dsh`、`kirocli` | 三家可以建主会话 |
| `engine/host/localProcess.ts` 101-105 | 非 Claude、非 Pi 的启动都要求 `CODEX_HOME`，四家会报“缺少 Codex 账号目录”。改为按引擎分支：在宿主环境上叠加 `options.env`，值为 `undefined` 的删除 | 四家能起进程，环境里没有其他引擎的密钥 |
| `engine/host/windowsCli.ts` 26-30 | 没有 `kirocli`；Agy 只认 `agy.exe`，而定位可能得到 `agy.cmd` | 两种安装方式都能启动 |
| `server.ts` 555、628、664、704 及 2071、2097、2236 | 旧账号服务只有构造时的 `onChanged`。每家建一个监听集合，在 `onChanged` 里逐个通知，`watch` 负责加入和移除，写法同 1239、1256 行 | 停用账号后新引擎的账号列表随即变化 |
| `install` | 四家都没有沙箱安装来源（版本、摘要）。不传时 `guestInstall()` 报 `ENGINE_UNAVAILABLE`，本机运行不受影响 | 沙箱里能装上并启动 |
| `engine/adapters/acp/stdio.ts` 92 的 `filter`、103 的 `observe` | 截短 Kiro 的外部工具结果，见下节 | 外部工具返回大结果，模型收到截短版并能回查 |

### Kiro 外部工具截短

Kiro 执行后的钩子不能替换结果，内置命令和读文件已在执行前改写，外部工具只能在中继里换。只对 `engine === 'kirocli'` 做；CodeBuddy 和 DSH 已由钩子和插件处理，再做会截两次。

- 在 `filter` 里记下 `tools/call` 的编号、工具名和参数，在 `observe` 里按编号找到响应。
- 本会话没有回查工具时不截（与 `ToolBridge.permitted('tool_result_search')` 同一判断）。
- 只有 `result.content` 全是文字才换；调用 `shorten(ctx.host, { sessionId, toolName: 'mcp__服务器__工具', input, text, isError }, signal)`，返回 `null` 就原样转发。`isError` 和其余字段保留。
- `shorten` 是异步的，最多等 3 秒，等待期间不要挡住其他响应。中继关闭时中止。

限制：HTTP 和 SSE 类外部工具由 Kiro 直连，不经过中继，截不到。

## 登录

| 引擎 | 现状 |
|---|---|
| Agy | 公共适配器已有登录，传入 `placement` 就能用；不传时报 `UNSUPPORTED` |
| CodeBuddy、DSH、Kiro | 旧 `startLogin` 返回状态对象，不返回进程，也不收取消信号和方式，套不进新接口。投影不注入，因此不声明登录能力，登录继续走旧账号页 |

## 后台命令

| 引擎 | 列出 | 单独停止 | 输出位置 |
|---|---|---|---|
| CodeBuddy | 有 | 有，用引擎自己的停止接口 | 引擎写的日志，文件存在才给 |
| DSH | 有 | 有，连子进程一起停。做不到时返回 `false`，不谎报 | 会话私有目录里另存一份 |
| Kiro | 有 | 有，用引擎自己的停止接口 | 引擎给的文件 |
| Agy | 有 | **没有** | 账号目录里的任务日志 |

列表只含运行中的命令，结束状态随一次列表报出后移除，与 Claude 一致。有常驻后台命令时，Claude（手动/请求/到线压缩均拒绝并说明原因，靠命令行自动压缩兜底，见 [local-dual.md](../../hello/engine/local-dual.md)）、DSH 和 Agy 均拒绝压缩。

**Agy 请主开发判断是否通过。** Agy 1.6.1 的接口没有停止单个后台命令的方法，只有取消整轮，而取消会停掉本会话全部后台命令。一致性测试要求声明 `background` 的引擎能单独停止，所以 Agy 不声明该能力，但照常上报编号、用途、状态和输出位置。界面对 Agy 不要显示单独停止。

## 用量与窗口

| 引擎 | 已用量 | 窗口 | 压缩线 `compactAt` |
|---|---|---|---|
| CodeBuddy | 会话记录里的真实值；接口上报的只作中间值 | 引擎上报 | 不填：记录和接口里都没有 |
| DSH | 会话记录里的真实值 | 引擎上报 | 插件按引擎的规则算出：窗口的 90% 与“窗口 − 预留输出 − 65,536”取较小的 |
| Kiro | 每轮积分；占用由百分比乘窗口 | 由占用明细反推并按模型记住；没有时报空，不再退回 100 万 | 窗口乘引擎上报的压缩百分比，没上报时按启动时设给它的 80%；窗口未知时不填 |
| Agy | 相邻两次累计值相减，得到每个请求的精确值；旧版没有累计字段时仍按轮分摊 | 引擎上报 | 不填：接口不给最大输出 |

- `EngineUsage.final`：会话记录和精确值为 `true`，流式中间值为 `false`。Agy 旧版按轮分摊的值不带这个字段，靠 `estimated`、`allocated` 区分。
- Kiro 的实测窗口存在 `<KIRO_HOME>/cosyee-compact.json` 的 `windows`，格式与 main 相同。写前重新读取并合并，先写临时文件再改名，保留不认识的字段。main 用整文件覆盖、不加锁，两边同时写时可能丢一条实测值，下次测到会补上。

## 大结果截短

四家都走 `ctx.host.toolResult`，要求会话登记了 `tool_result_search`，出错、超时或缺少能力时用原结果。Cosyee 自带工具不截。

- CodeBuddy：会话私有的设置文件加执行后钩子。
- DSH：会话私有插件。
- Kiro：钩子写在 `<KIRO_HOME>/hooks/cosyee.json`，执行前把前台命令和不带范围的大文件读取改写成包装脚本，界面还原成原命令。命令接近 60 秒时改为直接输出原文，因为 Kiro 到 60 秒会把它转到后台。
- Agy：执行后钩子由服务端实验开关控制，账号没有开放时不触发，结果保持原样。外部工具的大结果由 Agy 自己存文件，不再截。

工具分类补了 `pwsh`，原来会落到“其他”。

## 权限

Agy 的 `auto` 模式按账号开放。引擎列出的模式里有 `auto` 才用，否则用 `default`，授权请求由驱动按宿主策略回答。引擎没给列表时仍用 `auto`。

## 未测

- 所有真实账号场景。测试只用合成模型和合成账号。
- 四家的沙箱安装、账号变化订阅：只测了注入后能透传。
- CodeBuddy：网页抓取、网页搜索结果的截短；真正触发自动压缩。
- DSH：`bash` 工具（本机用 `pwsh`）。
- Agy：真正触发自动压缩；带 `placement` 的登录。
- Kiro：前台命令自动转后台；经 `kiro-cli` 包装在隔离环境里启动。
