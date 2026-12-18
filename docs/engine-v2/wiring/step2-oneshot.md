# step2-oneshot：翻译 / 通用辅助文本改用新 Engine 会话

状态：**已完成（实现、验收测试、性能实测、变异自证、文档均已通过；未接生产调用点）**。
本包没有改任何生产调用点，旧 `translate/*`、`mail/ai.ts`、`tabs/ai.ts`、`vault/ai.ts`、`evolve/*`、`server.ts` 等保持原样。

## 已实现

### `server/src/engine/host/oneshotRunner.ts`
- `EngineRouteStep`（`backend` 放宽为 `string`，仓库未见过的引擎类型也可作为路线）、`EngineRunnerFactoryOptions`、`EngineAccountOrder`。
- `EngineTranslateRunnerFactory extends TranslateRunnerFactory`（`create` 接受 `EngineRouteStep`，可直接注入旧 `TranslateEngine`）。
- `createEngineRunnerFactory` / 别名 `createEngineTranslateRunnerFactory`（218 行）：
  - `create()` 同步返回一次性的 `TranslateRunner`（`oneShot: true`，490 行），异步选号后 `openSession(..., 'oneshot')`（ephemeral、无人值守、无工具、无历史）并调用 `session.warm()`（372 行）；`ready` 在 warm 完成后 resolve。
  - 账号选择：`candidateEngineAccounts`（76 行）仅保留 `state === 'ready'`；**严格按组**：路线指定 `group` 时只取 `account.group === route.group` 的账号，组里没有账号返回空（由工厂抛 `NoTranslateAccountError`），绝不回退到其他组；路线未指定 `group` 时才取全部 ready 账号。默认账号优先；`orderedAccountIds`（95 行）支持注入旧 `accountCandidates`/`delegateQuota` 排序（同步返回值可在 `create()` 内立刻同步确定 `accountId`）。
  - 缓存上一次 `engine.accounts()`，后续 `create()` 可同步选号，满足 `TranslateEngine.acquire/release` 对 `runner.accountId` 的同步读取；首候选仍可能有短暂 `accountId === undefined`（见风险）。
  - `run()`：等待 `ready`（可被 `signal` 立即取消，抛「已取消」）；`rawMessage` 控制是否套 `translateUserMessage`；图片映射为 `{type:'image', data, mediaType}`；`runTurn` 流式转发 `onDelta`（沿用 `oneShot` 的增量/完整帧去重）；`EngineUsage` 经 `cachePointFromEngineUsage`（107 行）映射为 `CachePoint` 并回调 `onUsage`；每次运行结束自动 `dispose()` + 关闭会话，只能运行一次。
    - 预热尚未完成就被父 signal 取消 / `dispose` 时（`readyResolved` 仍为 false，481-486 行），不等待 `closeCurrent()`，先立即拒绝「已取消」；启动返回后由 runtime 串行队列继续关闭，避免取消被慢 `driver.start` 拖住。
  - `exited`：监听会话 `closed`/启动失败，非主动 dispose 的退出 resolve 原因，供 `TranslateEngine` 退避重启。
  - 图片预检 `assertImagesSupported`（158 行）：先看 `describe().capabilities` 中 `images` 是否声明且未禁用，再看 `models()` 中目标模型 `images === false`，不支持时抛明确 `UNSUPPORTED` 文案。
- `inferAccountKind`（133 行）：按注入回调或 account/route group 推断 `subscription/api/kiro`，不按引擎类型分支。

### `server/src/engine/host/auxiliary.ts`
- `runAuxiliaryText(deps, req)`（77 行）：与旧 `translate/auxiliaryText.ts` 的 `runAuxiliaryText` 同参数形状/返回形状，`AuxiliaryTextDeps`（27 行）改为 `{ registry, cwd, machine?, quota?, log?, order?, accountKind? }`，`req/result/usageInfo` 类型直接复用旧文件。
  - 内部全部走 `consumers/oneshot.ts` 的 `oneShot`（单账号单路线调用）；保留 `routeChain` 路线链、同候选按候选顺序换号、`quota.noteFailure/noteSuccess`、`validate` 清洗与无效时换下一路线、`timeoutMs` 传递、父 signal 取消（统一抛「已取消」）、`onUsage` 用量回调、无 route 可用时保留最后一个错误。
  - 失败处理：`emitted`（`onDelta` 已收到非空增量）后失败直接抛出，不再换号/换路线（173 行）；额度耗尽（`exhausted`）继续同路线下一候选（174 行）；`validate` 在 `noteSuccess` 之后执行，结果 `null`/空串换下一路线（186 行）。
  - 有图片时在每次尝试前调用 `assertImagesSupported`（116 行）。
- `createEngineOneShot(deps, model = 'haiku', timeoutMs = 45_000, onUsage?)`（227 行）：与旧 `createClaudeOneShot` 用途等价；默认 `type='claude'` 按 `claude → api → kiro` 组尝试，`deps.routes`/`deps.groups`/`deps.type` 可指定其他引擎或路线；返回 `OneShotModelFn`（222 行）；每次尝试独立超时、失败换下一组、可回调 `onUsage`；全部无账号时抛「没有可用的 Claude / API / Kiro 账号执行触发评估」（自定义 type/routes 时为对应提示）。
  - 入口与循环内用 `if (signal.aborted) throw new Error('已取消')`（246、308 行），与 `runAuxiliaryText` / runner 的取消文案一致。

## 账号分组结论与证据（严格按组，无 fallback）

结论：旧生产实现就是严格按 `group` 取账号，组里没有 ready 账号时返回空并由上层沿路线链抛错，**不会**回退到其他组；新层 `candidateEngineAccounts` 已改为相同语义，并补 `eligibleAccount` 复用同一筛选（避免缓存指定账号绕过分组）。

旧实现证据（主线只读代码）：
- `server/src/server.ts:851`：`translateCandidates = (r) => accountCandidates(r.group, { model: r.model })`。
- `server/src/delegate/routes.ts:84-105`：`accountCandidates` 只从 `accountsForGroup(group)` 取账号；没有账号返回 `[]`（105 行）。
- `server/src/server.ts:776-831`：`delegateAccountsForGroup` 按 group 严格过滤（claude/api/kiro 等分支），无匹配组返回空。
- 各旧运行器取号失败即抛 `NoTranslateAccountError`：`translate/claudeRunner.ts:59-60`、`acpRunner.ts:153-155`、`codexRunner.ts:27-28`、`piRunner.ts:45-47`。
- 失败后沿路线链继续、最终抛最后错误：`translate/engine.ts:355-361,431`、`translate/auxiliaryText.ts:63-73,144`。

风险：新层适配器账号的 `group` 字符串与旧 route group 不完全一致（如 codex 新层为 `chatgpt`/`apiKey`，见 `adapters/codex/common/host.ts:77`；Claude 适配器为 `claude/api/kiro/wb/apiTag`，见 `adapters/claude/accounts.ts:68`；ACP 系透传 `a.group`）。生产接线必须让 `route.group` 与新层 `account.group` 对齐；旧 `route.group='codex'` 等在新层没有同名账号时会按严格语义报「没有可用的 codex 账号」（与旧语义一致，但需要接线时做映射）。

## 验收测试（38 条全部通过）

运行命令（`server` 目录下，`COSYEE_PORT=0`，vitest setup 已隔离临时 `COSYEE_HOME`）：

```powershell
npx vitest run src/engine/host/oneshotRunner.test.ts src/engine/host/oneshotRunner.more.test.ts `
  src/engine/host/auxiliary.test.ts src/engine/host/auxiliary.more.test.ts `
  src/engine/host/oneshotImages.test.ts src/engine/host/oneshotRunner.perf.test.ts `
  --root F:/Cosyee-engine/server
```

测试文件（新增测试辅助 `server/src/engine/host/oneshotTestKit.ts`，仅用第一层契约的自定义 adapter，可统计 `open/warm/start/prompt/close`、编排延迟/失败/挂起/退出）：

| 文件 | 条数 | 覆盖内容 |
| --- | --- | --- |
| `oneshotRunner.test.ts` | 2 | 冒烟：ephemeral 无工具、warm、一次性、systemPrompt/原文模板；`TranslateEngine` 预热命中与用后回 ready |
| `oneshotRunner.more.test.ts` | 11 | 预热命中计数（请求时 open/warm/start=1/1/1，完成后补位=2/2/2 且新 sessionId、旧会话 closed）；`warm:false` 无预热/单临时会话/不补位；并发两请求第二路临时会话、计数 2/2/2、输出不串流；启动失败按 100ms 退避重启且 ready reject 不与 exited 双计；`exited`（crashed）状态报「引擎进程意外退出」并退避补位；TranslateEngine 首增量后失败不换路线、首增量前换 fallback 并给 onSwitch 文案；同候选额度耗尽换号（`QuotaMemory` + order 注入），断言 starts 账号序列 `['a','b','b']`、hooks 参数、耗尽记录、第二次仍用 b；等待预热时父 signal 取消立即抛「已取消」且 0 prompt；usage 映射（忽略 subagent、main 映射字段与 `accountKind:'api'`、onUsage 抛错不影响结果）；分组严格（单元 + 工厂 create 报「没有可用的 api 账号」且 0 open） |
| `auxiliary.test.ts` | 2 | 冒烟：`runAuxiliaryText` oneShot/systemPrompt/validate/无工具；`createEngineOneShot` 非 Claude 类型 |
| `auxiliary.more.test.ts` | 11 | 首增量前失败切 fallback；首个非空增量后失败不换路线、fallback 0 prompt；`validate` 返回 null/空串/缺省空白换下一路线且主路线只试一次；validate 正常清洗/trim；同候选额度耗尽 `noteFailure` 非 null 换 b 且 `noteSuccess(b)`、prompts `[a,b]`；非额度错误不换号；超时（30ms/200ms）抛「辅助请求超时」，带 fallback 时超时后换下一路线成功；父 signal 预先取消 0 open/0 prompt、运行中取消抛「已取消」；usage 映射与 onUsage 抛错；未知引擎 `unseen` 跑通 factory / `runAuxiliaryText` / `createEngineOneShot`（含 onUsage、预取消 0 新会话）；分组严格报「没有可用的 api 账号」且 0 open |
| `oneshotImages.test.ts` | 11 | 7 个真实适配器（claude/codex/agy/pi/codebuddy/dsh/kirocli）静态能力声明与 `assertImagesSupported` 一致：有 `images` 时模型开启通过、模型 `images:false` 拒绝（显式模型与默认模型）、无 `images` 拒绝并给引擎文案；disabledReason 文案；`models()` 抛错交 openSession；`runAuxiliaryText` 与 runner 把图片映射为 `[{type:'text'...},{type:'image',data,mediaType}]`；模型 `images:false` 在发送前拒绝（辅助 0 open/0 prompt，runner prompt=0）；未声明 images 的引擎 0 open |
| `oneshotRunner.perf.test.ts` | 1 | 性能实测与断言（见下表） |

类型检查：`npx tsc -p F:/Cosyee-engine/server/tsconfig.json --noEmit` 本包所有文件（含新测试与 helper）零错误；本次运行该命令整体无输出（退出码 0）。

## 性能实测

方法：`createMockFixture`（`type='scripted'`，账号 `first`，路线无 group），每轮一个剧本 `[{kind:'text',text:'译文'},{kind:'end'}]`；用 `performance.now()` 从调用 `engine.translate()` / 直接 `oneShot()` 前开始，到第一个非空 `onDelta` 收到为止；每场景 40 次（≥30）；P50/P95 用 nearest-rank `sorted[ceil(p*n)-1]`。预热命中场景先等 `TranslateEngine.state().status === 'ready'`，每轮完成后再等 ready 补位；未命中场景 `warm:false` 每次临时会话；基线用同一 fixture 直接调用 `oneShot(registry, { cwd, systemPrompt: translateSystemPromptHot(), content:[{type:'text', text: translateUserMessage('zh','原文')}], routes:[{type, accountId:'first', model:'small'}], onDelta })`。

最近一次运行（单位 ms）：

| 场景 | N | min | P50 | P95 | max | mean |
| --- | --- | --- | --- | --- | --- | --- |
| 基线直接 `oneShot` | 40 | 0.133 | 0.177 | 0.468 | 4.128 | 0.310 |
| 预热命中（`warm:true` 待命） | 40 | 0.212 | 0.312 | 1.034 | 1.995 | 0.433 |
| 未命中（`warm:false` 临时会话） | 40 | 0.442 | 0.547 | 2.431 | 48.899 | 2.780 |

- 命中相对基线额外开销：P50 = **+0.135ms**，P95 = **+0.566ms**（≤50ms 目标通过）。前一次完整运行同口径为 P50 +0.196ms / P95 -0.292ms（命中 P50 0.381 / P95 0.714，基线 P50 0.185 / P95 1.006，未命中 P50 0.488 / P95 0.623），两次均远低于 50ms。未命中场景本轮有一个 48.899ms 的单次离群值（P95 仍为 2.431ms），之前运行未复现，推测为测试进程的 OS 调度/GC 抖动，不作为预热路径指标。
- 环境：Node v24.22.3，win32 x64，16 CPU，空闲内存 82.53GB / 总内存 127.89GB；`os.loadavg()` 在 Windows 固定为 `[0,0,0]`（仅供参考）。测量期间只运行本 vitest 进程，无网络/真实 CLI。
- 结论：mock 引擎下 warm 命中省掉 open + warm(driver.start) 的路径达到预期，首增量没有额外同步开销；真实进程启动是否命中主要取决于 driver.start 的耗时（未用真实 CLI 实测，见风险）。

## 变异自证（5 处，全部改坏→对应测试失败→恢复→sha256 一致）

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

每次均在恢复后重新校验了文件 sha256 与改前完全相等；最终工作树文件即上述基线内容。

## 本次修复的问题

1. **严格分组**：`candidateEngineAccounts` 去掉「组内无账号回退全部 ready」，`eligibleAccount` 也复用同一筛选，与旧 `accountCandidates`/`delegateAccountsForGroup` 语义一致。
2. **取消文案统一**：`createEngineOneShot` 入口的 `signal.throwIfAborted()`（DOMException）改为 `if (signal.aborted) throw new Error('已取消')`，与同文件循环内、`runAuxiliaryText`、runner 一致。
3. **慢启动时等待预热的取消不再被关闭流程阻塞**：runner `run()` 的 `finally` 原先总是 `await closeCurrent()`，而 `EngineSession.close()` 串行排在未完成的 `warm()`/`driver.start` 之后；父 signal 取消等待预热会一直卡到 driver.start 返回。现在若 `ready` 尚未 resolve（`readyResolved === false`）则不等待关闭（关闭仍在后台串行完成），立即抛「已取消」。正常请求完成/已就绪后仍等待关闭，保证一次性会话释放。
4. **既有测试适配严格分组与类型**：mock fixture 账号无 `group`，原有测试路线去掉不存在的 `group`；`f.lastRequest()` 按类型 `await`。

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

注意：`assertImagesSupported` 仅在请求含图片时调用 `engine.describe()` 与 `engine.models()`；真实引擎（尤其 ACP 系）的 `describe()`/`models()` 可能触发 CLI 探测或临时会话，接线时需评估开销或缓存。

## 切换调用点清单（本次均未修改）

- 翻译运行器工厂：
  - `server/src/server.ts:850` `translateCwd`；`:878-889` `makeTextFactory`（旧 `routeFactory` 按 backend 分派）；`:892-898` `TranslateEngine` 注入 `factory`；`:906` `titleTextFactory`。
  - 切换：用 `createEngineRunnerFactory({ registry, cwd: translateCwd, order })` 取代 `makeTextFactory`（翻译/标题/mail 可共用一个工厂或按 cwd 分）；`TranslateEngine` 的 `quota: delegateQuota`、`accountLabel` 保持不变；`order` 需注入 `accountCandidates`/`delegateQuota` 排序（见风险）。
- 通用辅助文本 `runAuxiliaryText`：
  - `server/src/server.ts:130` import；`:966-967`（自动标题）；`:1793-1794`（keep-login 规则）。旧 `translate/auxiliaryText.ts`。
  - 切换：改从新 `host/auxiliary.ts` 导入同名 `runAuxiliaryText`，deps 从 `{factory: titleTextFactory, quota: delegateQuota}` 改为 `{registry, cwd: translateCwd, quota: delegateQuota, accountKind?}`。
- `createClaudeOneShot` → `createEngineOneShot`：
  - `server/src/evolve/triggerEval.ts:6` import old `createClaudeRunner`；`:96-148` `createClaudeOneShot`（`claude→api→kiro`，`rawMessage`）。
  - `server/src/server.ts:163` import；`:859`（`'sonnet'`,120000，conflictScan）；`:860`（`'haiku'`, oneShotModel）。
  - `server/src/mail/ai.ts:7` import；`:502`（`'haiku'`, `MAIL_AI_TIMEOUT_MS`, onUsage）。
  - `server/src/tabs/ai.ts:3` import；`:73`（`'haiku'`,60000）。
  - `server/src/vault/ai.ts:3` import；`:266`（`'haiku'`,60000）。
  - 切换：这些位置改为 `createEngineOneShot({registry, cwd: translateCwd, accountKind?}, model, timeout, onUsage)`；或长期把 mail/tabs/vault 的 route 分支改走新 `runAuxiliaryText`。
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
3. **新层 group 命名差异**：见前文分组结论；严格按组后，若 route.group 与新层 account.group 不一致会直接报无可用账号，接线时需对齐（或注入显式排序/选号器）。
4. **慢启动时取消的边界**：
   - `oneshotRunner` 的翻译路径已修复为立即拒绝（不等待关闭）；
   - `runAuxiliaryText` / `createEngineOneShot` 走 `consumers/oneshot.ts`（不在本包可改范围），其 `finally` 的 `await binding.session.close()` 会排在未完成的 `warm/start` 之后；`runTurn` 的 `await session.send(message)` 在 runtime `driver.start` 慢时也不会立即响应 abort。因此辅助路径在 driver 启动挂起时取消/超时可能要等 start 返回或 runtime 支持可取消启动后才返回；正常启动后取消/超时已测通过。建议后续在 runtime/session 或 oneShot consumer 层补可取消启动。
5. **超时与 fallback 语义**：`timeoutMs` 超时抛 `TIMEOUT 辅助请求超时`；若尚未输出任何增量，`runAuxiliaryText` 会像其他失败一样继续尝试后续路线（已测 fallback 成功），与旧辅助文本沿路线链继续的语义一致；全部超时则抛最后错误。
6. **图片预检探测开销**：每次带图尝试调用 `describe()` + `models()`（ACP 可能额外起临时会话）；生产图片高频场景建议缓存 `describe()`/`models()` 结果或下沉到账号路由层。
7. **未测项**：未跑真实 CLI / 真实账号 / 网络；测试只用自定义契约 adapter 与 `createMockFixture`，真实适配器只静态读取能力声明并与 `assertImagesSupported` 联测（不启动 CLI），因此真实 warm 进程行为、真实进程启动耗时与真实参数校验仍待接生产后验证。未修改 `docs/hello`（任务范围限制）。
