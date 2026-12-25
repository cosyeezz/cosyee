# step2-oneshot：翻译 / 通用辅助文本改用新 Engine 会话

> 现状：历史接线记录；已接入生产，旧翻译执行器（`translate/{claude,codex,pi,acp}Runner.ts`）与旧进程池均已删除，纯文本任务一律拒绝工具权限请求。

本轮修复已通过相关测试和类型检查，尚未接入生产调用点。
本包没有改任何生产调用点，旧 `translate/*`、`mail/ai.ts`、`tabs/ai.ts`、`vault/ai.ts`、`evolve/*`、`server.ts` 等保持原样。

## 已实现

### `server/src/engine/host/oneshotRunner.ts`
- `EngineRouteStep`（`backend` 放宽为 `string`，仓库未见过的引擎类型也可作为路线）、`EngineRunnerFactoryOptions`、`EngineAccountOrder`。
- `EngineTranslateRunnerFactory extends TranslateRunnerFactory`（`create` 接受 `EngineRouteStep`，可直接注入旧 `TranslateEngine`）。
- `createEngineRunnerFactory` / 别名 `createEngineTranslateRunnerFactory`（297 行）：
  - `create()` 同步返回一次性的 `TranslateRunner`（`oneShot: true`，557 行），异步选号后 `openSession(..., 'oneshot')`（ephemeral、无人值守、无工具、无历史）并调用 `session.warm()`（447 行）。正常启动时 `ready` 在 warm 完成后 resolve，主动释放时也会唤醒等待者，详见取消时序。
  - 账号选择：`candidateEngineAccounts`（81 行）仅保留 `state === 'ready'`；**严格按组**：路线指定 `group` 时只取 `account.group === route.group` 的账号，组里没有账号返回空（由工厂抛 `NoTranslateAccountError`），绝不回退到其他组；路线未指定 `group` 时才取全部 ready 账号。默认账号优先；`orderedAccountIds`（100 行）支持注入旧 `accountCandidates`/`delegateQuota` 排序（同步返回值可在 `create()` 内立刻同步确定 `accountId`）。
  - 缓存上一次 `engine.accounts()`，后续 `create()` 可同步选号，满足 `TranslateEngine.acquire/release` 对 `runner.accountId` 的同步读取；首候选仍可能有短暂 `accountId === undefined`（见风险）。
  - `run()`：等待 `ready`（可被 `signal` 立即取消，抛「已取消」）；`rawMessage` 控制是否套 `translateUserMessage`；图片映射为 `{type:'image', data, mediaType}`；`runTurn` 流式转发 `onDelta`（沿用 `oneShot` 的增量/完整帧去重）；`EngineUsage` 经 `cachePointFromEngineUsage`（112 行）映射为 `CachePoint` 并回调 `onUsage`；每次运行结束自动 `dispose()` + 关闭会话，只能运行一次。
    - 预热尚未完成就被父 signal 取消 / `dispose` 时（`readyResolved` 仍为 false，548-552 行），不等待 `closeCurrent()`，先立即拒绝「已取消」；启动返回后由 runtime 串行队列继续关闭，避免取消被慢 `driver.start` 拖住。
  - `exited`：监听会话 `closed`/启动失败，非主动 dispose 的退出 resolve 原因，供 `TranslateEngine` 退避重启。
  - 图片预检 `assertImagesSupported`（226 行）：先看 `describe().capabilities` 中 `images` 是否声明且未禁用，再看 `models()` 中目标模型 `images === false`，不支持时抛明确 `UNSUPPORTED` 文案。
- `inferAccountKind`（138 行）：按注入回调或 account/route group 推断 `subscription/api/kiro`，不按引擎类型分支。

### `server/src/engine/host/auxiliary.ts`
- `runAuxiliaryText(deps, req)`（72 行）：与旧 `translate/auxiliaryText.ts` 的 `runAuxiliaryText` 同参数形状/返回形状，`AuxiliaryTextDeps`（25 行）改为 `{ registry, cwd, machine?, cliInstalled?, quota?, log?, order?, accountKind? }`，`req/result/usageInfo` 类型直接复用旧文件。
  - 内部全部走 `consumers/oneshot.ts` 的 `oneShot`（单账号单路线调用）；保留 `routeChain` 路线链、同候选按候选顺序换号、`quota.noteFailure/noteSuccess`、`validate` 清洗与无效时换下一路线、`timeoutMs` 传递、父 signal 取消（统一抛「已取消」）、`onUsage` 用量回调、无 route 可用时保留最后一个错误。
  - 失败处理：`emitted`（`onDelta` 已收到非空增量）后失败直接抛出，不再换号/换路线（170 行）；额度耗尽（`exhausted`）继续同路线下一候选（171 行）；`validate` 在 `noteSuccess` 之后执行，结果 `null`/空串换下一路线（183 行）。
  - 有图片时在每次尝试前调用 `assertImagesSupported`（112 行）。
- `createEngineOneShot(deps, model = 'haiku', timeoutMs = 45_000, onUsage?)`（225 行）：与旧 `createClaudeOneShot` 用途等价；默认 `type='claude'` 按 `claude → api → kiro` 组尝试，`deps.routes`/`deps.groups`/`deps.type` 可指定其他引擎或路线；返回 `OneShotModelFn`（220 行）；每次尝试独立超时、失败换下一组、可回调 `onUsage`；全部无账号时抛「没有可用的 Claude / API / Kiro 账号执行触发评估」（自定义 type/routes 时为对应提示）。
  - 入口与循环内用 `if (signal.aborted) throw new Error('已取消')`（244、308 行），与 `runAuxiliaryText` / runner 的取消文案一致。

## 账号分组结论与证据（严格按组，无 fallback）

结论：旧生产实现就是严格按 `group` 取账号，组里没有 ready 账号时返回空并由上层沿路线链抛错，**不会**回退到其他组；新层 `candidateEngineAccounts` 已改为相同语义，并补 `eligibleAccount` 复用同一筛选（避免缓存指定账号绕过分组）。

以下旧实现均取自同一工作树。
- `server/src/server.ts:851`：`translateCandidates = (r) => accountCandidates(r.group, { model: r.model })`。
- `server/src/delegate/routes.ts:84-105`：`accountCandidates` 只从 `accountsForGroup(group)` 取账号；没有账号返回 `[]`（105 行）。
- `server/src/server.ts:776-831`：`delegateAccountsForGroup` 按 group 严格过滤（claude/api/kiro 等分支），无匹配组返回空。
- 各旧运行器取号失败即抛 `NoTranslateAccountError`：`translate/claudeRunner.ts:59-60`、`acpRunner.ts:153-155`、`codexRunner.ts:27-28`、`piRunner.ts:45-47`。
- 失败后沿路线链继续、最终抛最后错误：`translate/engine.ts:355-361,431`、`translate/auxiliaryText.ts:63-73,144`。

风险：新层适配器账号的 `group` 字符串与旧 route group 不完全一致（如 codex 新层为 `chatgpt`/`apiKey`，见 `adapters/codex/common/host.ts:77`；Claude 适配器为 `claude/api/kiro/wb/apiTag`，见 `adapters/claude/accounts.ts:68`；ACP 系透传 `a.group`）。生产接线必须让 `route.group` 与新层 `account.group` 对齐；旧 `route.group='codex'` 等在新层没有同名账号时会按严格语义报「没有可用的 Codex 账号（未登录或已停用）」（与旧语义一致，但需要接线时做映射）。

## 错误文案对照

下表的路径相对 `server/src/`。直接调用旧 runner，分别注入「有可用程序但候选为空」与「程序或后端为空」的依赖，实测 14 个分支。没有调用真实 CLI。翻译和 `runAuxiliaryText` 使用同一套文案。旧 `translate/auxiliaryText.ts:63-73,144` 透传最后一个工厂错误，工厂由 `server.ts:878-889` 按 backend 分派。

| 路线 | 旧代码与取名依据 | 新版无账号（NoTranslateAccountError） | 新版缺 CLI（普通 Error） |
| --- | --- | --- | --- |
| claude，包括 api、kiro 和不存在的组 | `translate/claudeRunner.ts:57-60` | 没有可用的 Claude 账号（未登录或已停用） | 未安装 Claude CLI |
| codex | `translate/codexRunner.ts:25-28` | 没有可用的 Codex 账号（未登录或已停用） | 没有安装 Codex CLI |
| pi | `translate/piRunner.ts:43-47` | 没有可用的 Pi 账号（未登录或已停用） | 未安装 Pi |
| agy | `translate/acpRunner.ts:151-155`、`delegate/agyAcp.ts:85` | 没有可用的 Antigravity 账号（未登录或已停用） | 没有安装 Antigravity CLI |
| codebuddy | `translate/acpRunner.ts:151-155`、`delegate/codebuddyAcp.ts:35,127` | 没有可用的 CodeBuddy 账号（未登录或已停用） | 没有安装 CodeBuddy CLI |
| dsh | `translate/acpRunner.ts:151-155`、`delegate/dshAcp.ts:452` | 没有可用的 DeepSeek 账号（未登录或已停用） | 没有安装 DeepSeek CLI |
| kirocli | `translate/acpRunner.ts:151-155`、`delegate/kirocliAcp.ts:49,367` | 没有可用的 Kiro CLI 账号（未登录或已停用） | 没有安装 Kiro CLI CLI |

- `engine/host/oneshotRunner.ts:246-286` 以 **backend** 查 `delegate/routes.ts:29-39,215-217` 的同名显示项。组仅用于筛选，空组也沿用所属 runner 的名称。ACP 原样追加 CLI，因此 Kiro CLI 会出现两次 CLI。新引擎没有旧 runner 时取描述中的 label，缺失时取引擎类型。
- `engine/host/auxiliary.ts:91-98,160-161,275,309` 共用前置检查和错误转换。触发评估沿用 `evolve/triggerEval.ts:133-146`，先跳过空组，再检查有候选的组。默认三组都空时抛普通 Error「没有可用的 Claude / API / Kiro 账号执行触发评估」。
- 工厂仍然同步返回 runner，初始化错误由 `ready` / `run` 拒绝。接线可通过 `cliInstalled(backend)` 注入旧版检查。返回 false 优先抛普通 Error，返回 true 时空组不重复探测，返回 undefined 或未注入时从 `open` 的错误或空组的 `describe()` 识别适配器报告的 CLI 缺失。只转换明确的缺失文案，保留其他引擎错误。没有默认账号时 `engine/runtime/engine.ts:42-54,69-78` 可能在 probe 前返回账号错误。这时若没有检查钩子，无法确认安装状态，仍按无账号处理。
- Codex 的前置条件是旧 backend 为空。旧生产 `server.ts:417,883` 始终构造 backend，因此真实 CLI 缺失还可能到 `delegate/codexAppServer.ts:2034-2036` 才暴露，文案相同。接线复现这个顺序时可按 backend 是否存在传入前置检查。

## 取消时序与待命补位

1. `engine/consumers/oneshot.ts:20-49` 在有父 signal 或超时时显式启动 `warm()`，只等待启动与取消中先到的结果。无取消条件的请求保留首次 send 启动的路径。启动成功才进入 `engine/consumers/turn.ts:25-30`，发送前再检查 signal。
2. 取消先到时不再调用 send。父 signal 经宿主转换为「已取消」，超时返回 `TIMEOUT`「辅助请求超时」。`oneshot.ts:92-102` 在后台等启动成功或失败后关闭会话。普通完成和已发送的请求仍等待关闭。没有改共享的 `turn.ts`。
3. 翻译原本就先 warm。旧 Claude 在进程关闭时才结算退出，主动 dispose 抑制 exited（`translate/claudeRunner.ts:129-135,149-177`），Pi 等 get_state（`translate/piRunner.ts:64-88`），两者都在 ready 之后监听请求取消。ACP 在等预热时单独拒绝 run，dispose 释放池引用（`translate/acpRunner.ts:180-188,224-239`）。Codex 的 ready 直接完成（`translate/codexRunner.ts:84-91`）。
4. 新 runner 主动释放时唤醒 ready 等待者，run 检查 disposed 或 signal 后拒绝「已取消」。已被占用的旧槽不会被 `translate/engine.ts:236-257` 判为失败，`release` 按 `:303-312` 立即补位。已排队的 close 等启动结束后执行。真实启动失败仍拒绝 ready，保留原退避。测试同时检查取消后 200ms 内返回、无 error、放行后 0 prompt、只关闭一次且注册中心已移除旧会话。

## 图片能力缓存

- `engine/host/oneshotRunner.ts:159-244` 在首次带图时为 registry 建立一份缓存，用机器、backend、accountId 区分条目。一次性 runner 用完即弃，后继 runner 和同一 registry 的辅助请求复用缓存。并发共享探测 Promise。缓存引擎不支持原因或模型列表，每次仍按当前模型检查 `images`。查询异常会移除本次探测，后继请求可重试。
- 每个 registry 只监听一次 `watch`。accounts 事件清同机同类型，engines 事件清同机全部。每份最多 64 项，满时淘汰最早写入项。为覆盖模型列表变化及未上报账号事件的适配器，另设 60 秒有效期，访问时判断，无定时器。监听器由 `engine/runtime/index.ts:274-280` 的 dispose 清理。
- 计数针对预检的 `Engine.describe()` 和 `Engine.models()`。首次和第二次带图合计各一次。每次新开会话仍由 `engine/runtime/engine.ts:143-153` 调用 `driver.probe()` 和 `driver.models()`。ACP 的内部模型查询仍可能建临时会话（`engine/adapters/acp/session.ts:268-277`）。

## 验收测试

本包 6 个测试文件共 63 条，另有两个引用 `oneShot` 的消费者测试文件共 17 条。合计 80 条通过。测试仅使用契约夹具、静态适配器声明和注入的启动闸门。测试计数包含共享工作树中同时更新的自动化用例。

在仓库根目录使用本地依赖运行。每次指定 `COSYEE_PORT=0` 和独立临时目录，Vitest 的 setup 还会按文件隔离。

```powershell
$testHome = Join-Path ([IO.Path]::GetTempPath()) ("cosyee-oneshot-" + [guid]::NewGuid().ToString('N'))
$env:COSYEE_HOME = $testHome
$env:COSYEE_PORT = '0'
npx --offline vitest run --root server `
  src/engine/host/oneshotRunner.test.ts src/engine/host/oneshotRunner.more.test.ts `
  src/engine/host/auxiliary.test.ts src/engine/host/auxiliary.more.test.ts `
  src/engine/host/oneshotImages.test.ts src/engine/host/oneshotRunner.perf.test.ts `
  src/engine/consumers/automation-oneshot.test.ts src/engine/consumers/unseen.test.ts
npx --offline tsc -p server/tsconfig.json --noEmit
```

| 文件 | 条数 | 覆盖内容 |
| --- | --- | --- |
| `oneshotRunner.test.ts` | 2 | ephemeral、无工具、warm、一次性、提示模板和用后补位 |
| `oneshotRunner.more.test.ts` | 12 | 预热命中、冷启动、并发、启动失败与意外退出退避、首增量前后切换、额度、记账、严格分组、取消补位、直接 dispose 后迟到的启动失败 |
| `auxiliary.test.ts` | 2 | oneShot、systemPrompt、validate、无工具、非 Claude 引擎 |
| `auxiliary.more.test.ts` | 33 | 路线链、增量、清洗、换号、超时、取消、记账、新引擎、逐 runner 文案及错误类型、CLI 优先级、触发评估、启动挂起时取消及超时 |
| `oneshotImages.test.ts` | 13 | 7 个适配器声明、禁用原因、模型限制、图片映射、只探测一次、账号和引擎隔离及事件失效、并发合并、失败重试和过期 |
| `oneshotRunner.perf.test.ts` | 1 | 直接调用、预热命中、关闭预热，P50 和 P95 额外开销均须 ≤50ms |
| `automation-oneshot.test.ts`、`unseen.test.ts` | 16 + 1 | 消费者回归，包括单轮路线回退、增量去重、取消与关闭、陌生引擎 |

服务端类型检查退出码 0，无诊断。

## 性能实测

方法：`createMockFixture`（`type='scripted'`，账号 `first`，路线无 group），每轮一个剧本 `[{kind:'text',text:'译文'},{kind:'end'}]`；用 `performance.now()` 从调用 `engine.translate()` / 直接 `oneShot()` 前开始，到第一个非空 `onDelta` 收到为止；每场景 40 次（≥30）；P50/P95 用 nearest-rank `sorted[ceil(p*n)-1]`。预热命中场景先等 `TranslateEngine.state().status === 'ready'`，每轮完成后再等 ready 补位；未命中场景 `warm:false` 每次临时会话；基线用同一 fixture 直接调用 `oneShot(registry, { cwd, systemPrompt: translateSystemPromptHot(), content:[{type:'text', text: translateUserMessage('zh','原文')}], routes:[{type, accountId:'first', model:'small'}], onDelta })`。

独立运行 `oneshotRunner.perf.test.ts`，Node v24.22.3，win32 x64，16 CPU。下表单位为 ms，额外开销为两组相同分位数之差。

| 版本 | 直接 oneShot P50 / P95 | warm 命中 P50 / P95 | warm 关闭 P50 / P95 | 命中额外 P50 / P95 |
| --- | --- | --- | --- | --- |
| 原接线文档 0ca0edf8 | 0.177 / 0.468 | 0.312 / 1.034 | 0.547 / 2.431 | +0.135 / +0.566 |
| 本轮修复前 | 0.101 / 0.294 | 0.185 / 0.281 | 0.298 / 0.382 | +0.084 / −0.013 |
| 本轮修复后 | 0.148 / 0.509 | 0.373 / 0.778 | 0.529 / 0.800 | **+0.225 / +0.269** |

较本轮修复前，额外开销 P50 增加 0.141ms，P95 增加 0.282ms。P50 仍在独立验收原测 +0.12～0.31ms 范围内，两个分位数均通过 50ms 上限。数据仅反映 mock 下调用至首个非空增量的延迟。

### 验收数据（640fec07）

- 变异：16 处变异全部被测试抓到。
- 性能：deltaP95 +0.19～+0.46ms。
- 无 signal 时调用顺序与旧版一致：open / start / prompt / close 各 1 次，不预热。

## 本轮变异自证

每次只改一处，运行表中目标测试，均仅该用例失败且退出码为 1。随后在 finally 中恢复原始字节，逐次比较 SHA-256。下表 A 和 B 分别表示改前与恢复后的相同哈希。

- A `server/src/engine/host/oneshotRunner.ts` `9B32E844762B63A12821623CC0C629DFDAED6716C0F953102777510A619D011B`
- B `server/src/engine/consumers/oneshot.ts` `08A10A5E0656919E643C4B6960DD60AF5BFC169A5AB0F52E3A8ED9AD3C8B4D77`

| 问题 | 改坏处 | 失败证据 | SHA-256 |
| --- | --- | --- | --- |
| 1 | `oneshotRunner.ts:284` 直接显示 engine.type | `auxiliary.more.test.ts:359` 的 claude / api 期望 Claude，得到 claude | A = A |
| 1 | `oneshotRunner.ts:285` 无账号改抛普通 Error | 同一断言，文案相同但构造函数不符 | A = A |
| 2 | `oneshot.ts:46` 直接 await warming | `auxiliary.more.test.ts:230` 的启动中取消超过 200ms | B = B |
| 2 | `oneshot.ts:95` 去掉后台 close | `auxiliary.more.test.ts:236` 的 40ms 超时用例放行后等待关闭超时 | B = B |
| 3 | `oneshotRunner.ts:376` 恢复主动拒绝 ready | `oneshotRunner.more.test.ts:392` 状态再次出现 error | A = A |
| 4 | `oneshotRunner.ts:211` 跳过命中返回 | `oneshotImages.test.ts:158` 期望 describe/models 各 1 次，实际各 2 次 | A = A |

### 原提交 0ca0edf8 的 5 处变异记录（行号和哈希均属当时版本）

基线 sha256：
- `server/src/engine/host/oneshotRunner.ts`：`B7FB58E7998A773E59AA10B0054BAF871F25C26509ADAEDE793EF9E9FA573A39`
- `server/src/engine/host/auxiliary.ts`：`A7BF6AD5E1B2B2271D6F12A155E7F4CE0E688F5F6F6C5E665948595F5DA751B0`

| # | 变异 | 相关测试（失败） | 失败证据 | 恢复后 sha256 |
| --- | --- | --- | --- | --- |
| 1 | `oneshotRunner.ts:490` `oneShot: true` → `false` | `oneshotRunner.more.test.ts` -t「预热命中」 | 期望计数 open/warm/start=2/2/2，实际 1/1/1（不补位） | 与基线一致（`B7FB…3A39`） |
| 2 | `auxiliary.ts:173` 删除 `if (emitted) throw e;` | `auxiliary.more.test.ts` -t「首个非空增量后失败」 | 期望 reject「中途挂了」，实际返回 fallback 结果「备用」 | 与基线一致（`A7BF…51B0`） |
| 3 | `auxiliary.ts:174` `continue` → `break` | `auxiliary.more.test.ts` -t「同候选额度用尽」 | 期望换到 b 成功，实际抛 `EngineFault: quota exceeded` | 与基线一致（`A7BF…51B0`） |
| 4 | `auxiliary.ts:186` 跳过 validate，改为 `const cleaned = rawText.trim();` | `auxiliary.more.test.ts` -t「validate 返回」 | 期望 `备用-好`，实际返回 `RAW` | 与基线一致（`A7BF…51B0`） |
| 5 | `oneshotRunner.ts:78` 恢复旧回退（matched 为空取全部 ready） | `oneshotRunner.more.test.ts` -t「分组严格」 | `candidateEngineAccounts({group:'api'})` 期望 `[]`，实际返回 claude 组账号 `sub` | 与基线一致（`B7FB…3A39`） |

## 图片支持矩阵（已由 `oneshotImages.test.ts` 自动覆盖）

| 引擎 | 引擎 capability | 更细校验/实现 | 本包行为 |
| --- | --- | --- | --- |
| claude | `images`（`adapters/claude/index.ts:19`） | 模型 `images:false` 时 `resources.userFrame` 抛 `UNSUPPORTED 当前模型不支持图片`；mime 仅 png/jpeg/gif/webp、base64 ≤7,000,000 字符、`INVALID_ARGUMENT` | 有图片先预检 capability + 模型 `images===false`，否则交给适配器 |
| codex | `images`（`adapters/codex/common/host.ts:123`） | 模型 `images===false` 抛 `UNSUPPORTED 模型不接受图片`；mime png/jpeg/gif/webp、≤20 MiB、否则 `UNSUPPORTED/INVALID_ARGUMENT` | 同上 |
| agy | `images`（复用 codex common host） | `agy/protocol.ts` 用 `imageBlock`（mime/≤20 MiB 校验）；未发现模型级 `images===false` 拒绝 | 预检 capability；模型 `images===false` 时由本包预检拒绝；其余交给适配器 |
| pi | `images`（`adapters/pi/index.ts:10`） | 格式 png/jpeg/gif/webp、data/path、总字节 ≤16 MiB；`models()` 给出 `images` 标记但 driver prompt 未按 `images===false` 拒绝 | 本包预检模型 `images===false` 补上拒绝；其余交给适配器 |
| codebuddy | 无 `images`（`adapters/codebuddy/index.ts:11`） | ACP driver 收到 image 抛 `UNSUPPORTED 未确认该 CLI 的图片能力`；runtime `submit` 对无 capability 抛通用不支持 | 本包 `assertImagesSupported` 在 open 前返回明确文案「引擎「…」不支持图片输入」 |
| dsh | 无 `images`（`adapters/dsh/index.ts:6`） | 同上 | 同上 |
| kirocli | 无 `images`（`adapters/kirocli/index.ts:23`） | 同上 | 同上 |
| 未知/新引擎 | 读 `describe().capabilities` 的 `images` 声明与 `disabledReason` | 模型 `images===false` 经 `models()` 拒绝；`models()` 抛错暂放行交给 openSession 报更准确错误 | 通用判断，不按引擎名分支 |

缓存命中与失效见上文「图片能力缓存」。

## 切换调用点清单（本次均未修改）

- 翻译运行器工厂：
  - `server/src/server.ts:850` `translateCwd`；`:878-889` `makeTextFactory`（旧 `routeFactory` 按 backend 分派）；`:892-898` `TranslateEngine` 注入 `factory`；`:906` `titleTextFactory`。
  - 切换：用 `createEngineRunnerFactory({ registry, cwd: translateCwd, cliInstalled, order })` 取代 `makeTextFactory`（翻译/标题/mail 可共用一个工厂或按 cwd 分）；`TranslateEngine` 的 `quota: delegateQuota`、`accountLabel` 保持不变；`order` 需注入 `accountCandidates`/`delegateQuota` 排序（见风险）。
- 通用辅助文本 `runAuxiliaryText`：
  - `server/src/server.ts:130` import；`:966-967`（自动标题）；`:1793-1794`（keep-login 规则）。旧 `translate/auxiliaryText.ts`。
  - 切换：改从新 `host/auxiliary.ts` 导入同名 `runAuxiliaryText`，deps 从 `{factory: titleTextFactory, quota: delegateQuota}` 改为 `{registry, cwd: translateCwd, cliInstalled, quota: delegateQuota, accountKind?}`。
- `createClaudeOneShot` → `createEngineOneShot`：
  - `server/src/evolve/triggerEval.ts:6` import old `createClaudeRunner`；`:96-148` `createClaudeOneShot`（`claude→api→kiro`，`rawMessage`）。
  - `server/src/server.ts:163` import；`:859`（`'sonnet'`,120000，conflictScan）；`:860`（`'haiku'`, oneShotModel）。
  - `server/src/mail/ai.ts:7` import；`:502`（`'haiku'`, `MAIL_AI_TIMEOUT_MS`, onUsage）。
  - `server/src/tabs/ai.ts:3` import；`:73`（`'haiku'`,60000）。
  - `server/src/vault/ai.ts:3` import；`:266`（`'haiku'`,60000）。
  - 切换：这些位置改为 `createEngineOneShot({registry, cwd: translateCwd, cliInstalled, accountKind?}, model, timeout, onUsage)`；或长期把 mail/tabs/vault 的 route 分支改走新 `runAuxiliaryText`。
- 旧 `routeFactory` / 运行器调用点：
  - `server/src/mail/ai.ts:268,284`（factory/accountKind 选项）、`:516` factory.create、`:530` noteFailure、`:541` noteSuccess；`:488-546` invokeModel。
  - `server/src/tabs/ai.ts:24` deps、`:84` factory.create、`:103` noteSuccess、`:111` noteFailure。
  - `server/src/vault/ai.ts:27` factory、`:277` factory.create、`:296` noteSuccess、`:304` noteFailure。
  - `server/src/server.ts:1604-1610` `VaultAi`（含 `imageRoute` pi 路线）、`:1611-1613` `TabsAi`、`:1634-1646` `MailService` 的 `aiDeps/aiFactory/aiQuota/aiAccountKind`（构造 `MailAi` 在 `server/src/mail/service.ts:270-281`）。
  - 这些调用点仍依赖旧工厂接口与 `NoTranslateAccountError`；新工厂的 `create` 选号异步，首次调用可能同步暴露不了 `accountId`（见风险），建议后续统一改走新 `runAuxiliaryText` 的显式账号循环或给 mail/tabs/vault 增加异步候选接口后再切换。
- `evolve/*`：`server/src/evolve/triggerEval.ts` 的 `createClaudeOneShot` 可保留旧实现，调用方逐步替换为 `createEngineOneShot`；本次未改。

## 残余风险与接线注意事项

1. **`order` 必须同步注入额度排序**：`TranslateEngine.release` 重建待命时按 `order` 选号；必须把旧 `accountCandidates`/`delegateQuota.check` 的排序传进来（测试中已用 `QuotaMemory` + 同步 `order` 验证：换号后 starts 为 `a,b,b` 且第二次仍用 b）。不注入时默认顺序会在 `a` 额度耗尽后再次选中 `a`（补位待命留 `a`、本次临时 runner 才选 `b`）。`order` 若返回 Promise，`create()` 内无法同步确定首个 `accountId`，`TranslateEngine.acquire` 对排除账号的同步检查可能失效；建议生产接线保持同步 `order`。
2. **异步首候选 `accountId`**：工厂首个 runner 在 `engine.accounts()` 返回前 `runner.accountId` 为 `undefined`（后续靠缓存同步）；mail/tabs/vault 现有循环同步读取 `runner.accountId`，切换前需改走显式候选循环或先预热一次 accounts 缓存。
3. **新层 group 命名差异**。接线时需对齐 route.group 与 account.group。排序回调只接收组内候选，无法补入已被筛除的账号。
4. **取消的边界**。启动挂起时调用方可立即结束。驱动没有可中断的 start 接口，后台释放要等 start 返回或失败。账号枚举、图片探测及登记会话的耗时没有包含在这项启动竞速中。
5. **超时与 fallback 语义**：`timeoutMs` 超时抛 `TIMEOUT 辅助请求超时`；若尚未输出任何增量，`runAuxiliaryText` 会像其他失败一样继续尝试后续路线（已测 fallback 成功），与旧辅助文本沿路线链继续的语义一致；全部超时则抛最后错误。
6. **CLI 状态**。要在完全没有默认账号时优先报告 CLI 缺失，生产接线需提供上文的 `cliInstalled`，并按目标机器检查。
7. **未测项**：未跑真实 CLI / 真实账号 / 网络；测试只用自定义契约 adapter 与 `createMockFixture`，真实适配器只静态读取能力声明并与 `assertImagesSupported` 联测（不启动 CLI），因此真实 warm 进程行为、真实进程启动耗时与真实参数校验仍待接生产后验证。未修改 `docs/hello`（任务范围限制）。

## 已知限制 / 接线待办

以下为验收提出的后续项，均为非阻塞项；行号按当前工作树核对。

1. **【中，runtime 后续项】`driver.start` 永不返回时会话与可能已起的进程泄漏**
   - 现象：取消/超时能很快返回且不发 prompt，但 `close` 排在挂住的 `start` 后面的串行队列里执行不了：consumer 侧 close=0；host 侧 close=1 但底层 `closed=false`，放行 `start` 后才真正关闭。根因是 `driver.start` 没有取消契约。
   - 位置：`server/src/engine/consumers/oneshot.ts:92-98`、`server/src/engine/host/oneshotRunner.ts:547-553`、`server/src/engine/runtime/session.ts:91-98,319-367,370,573-588`（`start()` 在 352-356 行等待 `driver.start`，`warm()` 与 `close()` 都走 `serial` 串行队列，`stop()` 仅在 `this.live` 存在时关闭）。
   - 影响：慢启动或永不返回的 driver 会让临时会话和可能已起的进程长期泄漏；取消/超时只解决调用方等待，不解决资源回收。
   - 处理归属：runtime 后续项，补启动超时或强杀，与进程托管（整树回收）一并处理。

2. **【中，接线前提】必须注入真实 `cliInstalled` 钩子并完成分组对齐**
   - 现象：必须注入真实 `cliInstalled` 钩子（Codex 还要保留旧 backend 为空的前置条件），且 `route.group` 与账号 `group` 对齐；否则「无默认账号 + CLI 未安装」会报无账号而非缺 CLI。旧 `triggerEval` 路径先跳过空组（`server/src/engine/host/auxiliary.ts:268-275`），与旧版一致。
   - 位置：`server/src/engine/host/oneshotRunner.ts:81-100,253-258,277-286`、`server/src/engine/runtime/engine.ts:42-54`。
   - 影响：漏注入钩子或分组未对齐时，CLI 缺失会被误报为「没有可用账号」，用户难以定位是未安装 CLI 还是未登录/停用。
   - 处理归属：第 2 步接线前提，在 `createEngineRunnerFactory` / `runAuxiliaryText` / `createEngineOneShot` 装配真实 `cliInstalled`、保留 Codex 旧 backend 为空前置条件，并把旧 `route.group` 映射到新层 account `group`。

3. **【低】图片预检不参与取消竞速**
   - 现象：图片预检 `await assertImagesSupported(...)` 在 `waitForReady` 之后执行，不参与取消竞速；取消后要等预检结束。预检失败时报 `UNSUPPORTED`「不支持图片输入」而非「已取消」；两种情况下均不发 prompt。
   - 位置：`server/src/engine/host/oneshotRunner.ts:469-476`（预检调用）、`:226-244`（`assertImagesSupported`）。
   - 影响：取消响应可能被慢预检延迟；取消与预检失败同时发生时错误文案优先报图片不支持，但不会发送 prompt。
   - 处理归属：oneshot 包（host runner）后续优化；不影响当前正确性，接线前无需阻塞。

4. **【低】consumer 的 `openSession` 阶段不参与取消竞速**
   - 现象：consumer 在 `openSession` 前检查取消，但 `openSession` 本身不接收 `signal`，也不参与取消竞速；取消/超时要等 `open` 返回才结束，不发 prompt，最后由 `finally` 关闭一次会话。
   - 位置：`server/src/engine/consumers/oneshot.ts:38-45,92-98`。
   - 影响：打开会话较慢时，取消/超时返回会被延迟；不会发送 prompt，会话最终只关闭一次。
   - 处理归属：oneshot 包（consumer）/runtime 后续优化；若后续 `openSession` 支持取消可改为竞速，当前不影响功能正确性。

5. **【低】host runner 预热因非取消原因失败时，`run()` 在 `close` 完成前返回**
   - 现象：host runner 预热（init）因非取消原因失败时，catch 中 `void closeCurrent()`（`server/src/engine/host/oneshotRunner.ts:450-456`）；`run()` 的 `finally` 在 `readyResolved=false` 时也只 `void closeCurrent()`（`:547-553`），因此 `run()` 在 close 完成前返回。consumer 同场景会等待 close（`server/src/engine/consumers/oneshot.ts:92-98`）。`close` 最终完成、会话被移除。
   - 位置：`server/src/engine/host/oneshotRunner.ts:450-456,547-553`；对照 `server/src/engine/consumers/oneshot.ts:92-98`。
   - 影响：调用方收到失败时，底层关闭/移除尚未完成，短时间内可能仍有未释放的句柄/资源；不会长期残留。
   - 处理归属：oneshot 包（host runner）后续优化；可在失败路径返回前等待 `closeCurrent()`，不影响当前验收结论。

6. **【低，设计取舍】模型列表变化无事件，图片能力缓存只靠 60 秒 TTL 失效**
   - 现象：图片能力缓存按 machine/type/accountId 保存 `describe()` 与 `models()` 探测结果，仅监听 `accounts`/`engines` 事件失效；模型列表变化没有事件，只能靠 60 秒 TTL（`IMAGE_CACHE_TTL_MS = 60_000`）过期，TTL 内会放行旧结果。账号变化、默认账号切换、引擎注册/注销都会正确失效。
   - 位置：`server/src/engine/host/oneshotRunner.ts:159-170,192-223`（缓存与事件失效）、`:226-244`（按缓存结果检查图片能力）。
   - 影响：模型列表更新后最多 60 秒内仍可能按旧模型列表判断图片能力（放行或拒绝延迟），其他账号/引擎变化不受影响。
   - 处理归属：设计取舍，保持现状；若后续要求模型列表实时生效，可引入模型变化事件或缩短 TTL（需权衡探测量）。
