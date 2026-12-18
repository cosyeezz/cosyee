# step2-oneshot：翻译 / 通用辅助文本改用新 Engine 会话

状态：**部分完成（仅两个模块与 4 条冒烟测试已自测通过并提交；完整验收测试、性能实测、变异自证尚未完成）**。
本包没有改任何生产调用点，旧 `translate/*`、`mail/ai.ts`、`tabs/ai.ts`、`vault/ai.ts`、`evolve/*`、`server.ts` 等保持原样。

## 已实现

### `server/src/engine/host/oneshotRunner.ts`
- `EngineRouteStep`（`backend` 放宽为 `string`，仓库未见过的引擎类型也可作为路线）、`EngineRunnerFactoryOptions`、`EngineAccountOrder`。
- `EngineTranslateRunnerFactory extends TranslateRunnerFactory`（`create` 接受 `EngineRouteStep`，可直接注入旧 `TranslateEngine`）。
- `createEngineRunnerFactory` / 别名 `createEngineTranslateRunnerFactory`（215 行）：
  - `create()` 同步返回一次性的 `TranslateRunner`（`oneShot: true`，486 行），异步选号后 `openSession(..., 'oneshot')`（ephemeral、无人值守、无工具、无历史）并调用 `session.warm()`（373 行）；`ready` 在 warm 完成后 resolve。
  - 账号选择：`candidateEngineAccounts`（72 行）仅保留 `state === 'ready'`，存在 `account.group === route.group` 的账号时优先该组，否则回退全部 ready；默认账号优先；`orderedAccountIds`（92 行）支持注入旧 `accountCandidates`/`delegateQuota` 排序（同步返回值可在 `create()` 内立刻同步确定 `accountId`）。
  - 缓存上一次 `engine.accounts()`，后续 `create()` 可同步选号，满足 `TranslateEngine.acquire/release` 对 `runner.accountId` 的同步读取；首候选仍可能有短暂 `accountId === undefined`（见风险）。
  - `run()`：等待 `ready`（可被 `signal` 立即取消，抛「已取消」）；`rawMessage` 控制是否套 `translateUserMessage`；图片映射为 `{type:'image', data, mediaType}`；`runTurn` 流式转发 `onDelta`（沿用 `oneShot` 的增量/完整帧去重）；`EngineUsage` 经 `cachePointFromEngineUsage`（104 行）映射为 `CachePoint` 并回调 `onUsage`；每次运行结束自动 `dispose()` + 关闭会话，只能运行一次。
  - `exited`：监听会话 `closed`/启动失败，非主动 dispose 的退出 resolve 原因，供 `TranslateEngine` 退避重启。
  - 图片预检 `assertImagesSupported`（155 行）：先看 `describe().capabilities` 中 `images` 是否声明且未禁用，再看 `models()` 中目标模型 `images === false`，不支持时抛明确 `UNSUPPORTED` 文案。
- `inferAccountKind`（130 行）：按注入回调或 account/route group 推断 `subscription/api/kiro`，不按引擎类型分支。

### `server/src/engine/host/auxiliary.ts`
- `runAuxiliaryText(deps, req)`（77 行）：与旧 `translate/auxiliaryText.ts` 的 `runAuxiliaryText` 同参数形状/返回形状，`AuxiliaryTextDeps`（27 行）改为 `{ registry, cwd, machine?, quota?, log?, order?, accountKind? }`，`req/result/usageInfo` 类型直接复用旧文件。
  - 内部全部走 `consumers/oneshot.ts` 的 `oneShot`（单账号单路线调用）；保留 `routeChain` 路线链、同候选按候选顺序换号、`quota.noteFailure/noteSuccess`、`validate` 清洗与无效时换下一路线、`timeoutMs` 传递、父 signal 取消（统一抛「已取消」）、`onUsage` 用量回调、无 route 可用时保留最后一个错误。
  - 失败处理：`emitted`（`onDelta` 已收到非空增量）后失败直接抛出，不再换号/换路线（173 行）；额度耗尽（`exhausted`）继续同路线下一候选（174 行）；`validate` 在 `noteSuccess` 之后执行，结果 `null`/空串换下一路线（186 行）。
  - 有图片时在每次尝试前调用 `assertImagesSupported`（116 行）。
- `createEngineOneShot(deps, model = 'haiku', timeoutMs = 45_000, onUsage?)`（227 行）：与旧 `createClaudeOneShot` 用途等价；默认 `type='claude'` 按 `claude → api → kiro` 组尝试，`deps.routes`/`deps.groups`/`deps.type` 可指定其他引擎或路线；返回 `OneShotModelFn`（222 行）；每次尝试独立超时、失败换下一组、可回调 `onUsage`；全部无账号时抛「没有可用的 Claude / API / Kiro 账号执行触发评估」（自定义 type/routes 时为对应提示）。

### 测试（已提交）
- `server/src/engine/host/oneshotRunner.test.ts`：2 条冒烟测试（ephemeral 无工具、warm、一次性、systemPrompt/原文模板；`TranslateEngine` 待命预热命中 + 用后状态回到 ready）。
- `server/src/engine/host/auxiliary.test.ts`：2 条冒烟测试（`runAuxiliaryText` 走 oneShot、显式 systemPrompt/validate 清洗/无工具；`createEngineOneShot` 非 Claude 类型 `scripted` 成功）。
- 运行方式（已通过，4/4）：`server` 目录下 `vitest run src/engine/host/oneshotRunner.test.ts src/engine/host/auxiliary.test.ts --root F:/Cosyee-engine/server`，`COSYEE_PORT=0`、临时 `COSYEE_HOME`。
- 类型检查：`tsc -p server/tsconfig.json --noEmit` 对本任务 4 个文件零错误；全仓 `npm run typecheck` 尚未运行，当前存在其他并行包的既有类型错误（如 `engine-host/egress-guest.ts`、若干 adapter 测试、`server/src/egress/entry/entry.ts`），与本次文件无关。

## 验收标准对照（当前）

| 验收项 | 状态 | 说明 |
| --- | --- | --- |
| 工厂兼容旧 `TranslateRunnerFactory`、未知引擎类型可作路线 | 部分已测 | 类型兼容；冒烟测试用 `scripted` 经 `TranslateEngine`/`createEngineOneShot` 跑通；未用独立 `unseen` adapter 测试 |
| 待命预热命中 | 已测冒烟 | `TranslateEngine` warm 后 `translate()` 成功，用后状态回 ready；未断言底层只启动一次/warm 调用次数 |
| 待命预热未命中（`warm:false`/并发） | 未测 | 实现由工厂 `create()+warm()` 支持 |
| 用后补位 | 已测冒烟（间接） | 初次翻译后再次等待 `state().status === 'ready'` 再翻译成功；未统计新会话/新 warm 次数 |
| 预热失败退避 | 未测 | 复用 `TranslateEngine` 既有退避；`runner.exited`/`ready` 失败路径实现但未覆盖 |
| 首增量前失败换路线 / 首增量后不换路线 | 未测 | `auxiliary.ts:173` 有此判断；`TranslateEngine` 侧由 runner 的 `onDelta` 驱动 |
| 同候选额度耗尽换号 + noteFailure/noteSuccess | 未测 | `auxiliary.ts:174` 与工厂 `exclude`/`order` 已实现；生产需注入 `order` 以让补位待命跳过额度耗尽账号 |
| validate 清洗 | 已测冒烟 | 仅测非空清洗；无效/空串换路线未测 |
| timeout / 取消 | 未测 | 依赖 `oneShot` 的 `timeoutMs`/signal；取消统一「已取消」 |
| 图片支持矩阵与明确错误 | 未测 | 实现 `assertImagesSupported`；矩阵见下 |
| 陌生引擎类型作翻译路线（扩展 adapter 测试） | 未测 | 代码不按 backend 分派，`registry.get(route.backend)` 直接取 |
| 性能（translate→首 delta，命中/未命中各 ≥30 次，P50/P95，命中额外开销 ≤50ms） | **未测** | 未编写/运行性能测量，无数据可报 |
| 变异自证 4 处 + sha256 前后一致 | **未完成** | 尚未改坏/恢复验证 |
| 文档 | 已完成 | 本文件 |

## 图片支持矩阵（按适配器代码核对；自动矩阵测试尚未写）

| 引擎 | 引擎 capability | 更细校验/实现 | 本包行为 |
| --- | --- | --- | --- |
| claude | `images`（`adapters/claude/index.ts:19`） | 模型 `images:false` 时 `resources.userFrame` 抛 `UNSUPPORTED 当前模型不支持图片`；mime 仅 png/jpeg/gif/webp、base64 ≤7,000,000 字符、`INVALID_ARGUMENT` | 有图片先预检 capability + 模型 `images===false`，否则交给适配器 |
| codex | `images`（`adapters/codex/common/host.ts:117`） | 模型 `images===false` 抛 `UNSUPPORTED 模型不接受图片`；mime png/jpeg/gif/webp、≤20 MiB、否则 `UNSUPPORTED/INVALID_ARGUMENT` | 同上 |
| agy | `images`（复用 codex common host） | `agy/protocol.ts` 用 `imageBlock`（mime/≤20 MiB 校验）；未发现模型级 `images===false` 拒绝 | 预检 capability；模型 `images===false` 时由本包预检拒绝；其余交给适配器 |
| pi | `images`（`adapters/pi/index.ts:10`） | 格式 png/jpeg/gif/webp、data/path、总字节 ≤16 MiB；`models()` 给出 `images` 标记但 driver prompt 未按 `images===false` 拒绝 | 本包预检模型 `images===false` 补上拒绝；其余交给适配器 |
| codebuddy | 无 `images`（`adapters/codebuddy/index.ts:11`） | ACP driver 收到 image 抛 `UNSUPPORTED 未确认该 CLI 的图片能力`；runtime `submit` 对无 capability 抛通用不支持 | 本包 `assertImagesSupported` 在 open 前返回明确文案「引擎「…」不支持图片输入」 |
| dsh | 无 `images`（`adapters/dsh/index.ts:6`） | 同上 | 同上 |
| kirocli | 无 `images`（`adapters/kirocli/index.ts:23`） | 同上 | 同上 |
| 未知/新引擎 | 读 `describe().capabilities` 的 `images` 声明与 `disabledReason` | 模型 `images===false` 经 `models()` 拒绝 | 通用判断，不按引擎名分支 |

注意：`assertImagesSupported` 仅在请求含图片时调用 `engine.describe()` 与 `engine.models()`；真实引擎的 `describe()`/`models()` 可能触发探测 CLI（ACP 的 `models()` 会起临时会话），后续接线时需评估这层开销或缓存。

## 切换调用点清单（本次均未修改）

- 翻译运行器工厂：
  - `server/src/server.ts:850` `translateCwd`；`:878-889` `makeTextFactory`（旧 `routeFactory` 按 backend 分派）；`:892-898` `TranslateEngine` 注入 `factory`；`:906` `titleTextFactory`。
  - 切换：用 `createEngineRunnerFactory({ registry, cwd: translateCwd, order })` 取代 `makeTextFactory`（翻译/标题/mail 可共用一个工厂或按 cwd 分）；`TranslateEngine` 的 `quota: delegateQuota`、`accountLabel` 保持不变；`order` 需注入 `accountCandidates`/`delegateQuota` 排序（见下风险）。
- 通用辅助文本 `runAuxiliaryText`：
  - `server/src/server.ts:130` import；`:966-967`（自动标题）；`:1793-1794`（keep-login 规则）。旧 `translate/auxiliaryText.ts`。
  - 切换：改从新 `host/auxiliary.ts` 导入同名 `runAuxiliaryText`，deps 从 `{factory: titleTextFactory, quota: delegateQuota}` 改为 `{registry, cwd: translateCwd, quota: delegateQuota, accountKind?}`。
- `createClaudeOneShot` → `createEngineOneShot`：
  - `server/src/evolve/triggerEval.ts:6` import old `createClaudeRunner`；`:96-148` `createClaudeOneShot`（`claude→api→kiro`，`rawMessage`）。
  - `server/src/server.ts:163` import；`:859`（`'sonnet'`,120000，conflictScan）；`:860`（`'haiku'`，oneShotModel）。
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

## 剩余工作（给下一位开发）

1. **补齐验收测试**（在 `oneshotRunner.test.ts` / `auxiliary.test.ts` 中继续加）：
   - 预热：统计真实 start/warm 次数验证预热命中（不再 open/warm）、`warm:false` 未命中、并发临时运行器、用后补位新会话、启动失败/`exited` 退避重试（可参考 `translate.test.ts:390-430` 的 fake timers 写法，或真实短 backoff）；核对 `runner.ready` 失败/`exited` 期间不重复触发 `onStandbyFailed`。
   - 首增量：`TranslateEngine` 下首候选先 `text` 后 `fail` 不换路线（且 `auxiliary.ts:173` 首增量后直接抛出）；首增量前失败换路线。
   - 额度：`auxiliary.ts:174` 同候选 `noteFailure` 返回非 null 换下一账号并最终 `noteSuccess`；`TranslateEngine` 侧配合注入 `order`（如用 `QuotaMemory.check` 模拟 `accountCandidates`）验证换号与补位待命跳过耗尽账号。
   - timeout（`timeoutMs` 触发 `TIMEOUT`；带 fallback 时是否继续下一路线的预期需先定）、父 signal 取消（等待预热期间取消立即抛「已取消」且不发 prompt）。
   - `validate` 返回 null/空串换下一路线、`onUsage` 回调字段（`EngineUsage`→`CachePoint`: turn=0、rate、input/create/read/output/model/create1h/at/estimated，scope 非 main 忽略）与异常不影响主流程。
   - 独立 `unseen` adapter（参考 `consumers/unseen.test.ts:34-130`）跑工厂/auxiliary/`createEngineOneShot`，证明无 backend 分支。
   - 图片矩阵自动化：table 覆盖 claude/codex/agy/pi/codebuddy/dsh/kirocli + 未知引擎，断言 `assertImagesSupported` 明确文案与真实适配器声明能力一致；补充模型 `images:false` 用例与 `image` content 实际送到 driver 的消息形状。
2. **性能实测**：写临时/独立脚本（不提交或作为 `.perf.test.ts`）用 `createMockFixture`，计时 `performance.now()` 从调用 `engine.translate()` 到首个非空 `onDelta`；场景：预热命中（`warm:true`，等待 `state().status==='ready'` 后测量）、未命中（`warm:false` 或并发临时运行器），各 ≥30 次；基线用同 fixture 直接 `oneShot` 一次请求到首 delta；报 P50/P95、次数、机器负载、计时方法；目标：命中相对 mock 基线额外开销 ≤50ms。结果回填本文件与最终报告。
3. **变异自证 4 处**（每次改坏→对应测试失败→恢复→`sha256` 前后一致；保留记录写入报告/文档）：
   - 预热补位：`oneshotRunner.ts:486` `oneShot: true` 改 `false`（或去掉 `await session.warm()` 373 行），验证补位/预热测试失败。
   - 首增量后不换路：`auxiliary.ts:173` 删除 `if (emitted) throw e;`，验证 fallback 被误触发测试失败。
   - 额度换号：`auxiliary.ts:174` `continue` 改 `break`（或去掉 `exhausted` 判断），验证换号测试失败。
   - validate：`auxiliary.ts:186` 改为跳过 `req.validate` 直接 `rawText.trim()`（或放宽空串判断），验证清洗/无效换路线测试失败。
4. **文档与提交**：产出完整性能/测试/切换数据后更新本文件；全仓 `npm run typecheck`（需先处理其他并行包现有错误或确认本包零错误）并只提交自有文件。
5. **生产接线注意点/风险**：
   - `order` 必须接 `accountCandidates`（同旧 `server.ts` 的 `translateCandidates`）并把 `delegateQuota.check` 排后的账号顺序传入；否则 `TranslateEngine.release` 重建待命时默认顺序可能又选中刚额度耗尽的账号，`acquire` 的 `tried` 同步 `accountId` 检查也可能在首次异步选号未完成时失效（当前实现靠 accounts 缓存缓解第二次及以后；首个 runner 在 accounts 返回前 `accountId` 为 undefined）。
   - 账号分组严格性：`candidateEngineAccounts` 只有在存在 `account.group === route.group` 时才按组筛选，否则回退全部 ready。codex/agy 新层 account.group 可能是 `chatgpt`/`apiKey`（`codex/common/host.ts:73`）而 route.group 是 `codex`/`agy`，Claude 选择 `api` 组但无 api 账号时也可能错误回退到订阅账号；生产接线若要求严格匹配，需要在调用前校验或给工厂增加显式选号器/显式 `order`（建议后续扩展 `selectAccounts` 钩子而非在模块里写引擎名分支）。
   - ACP 的 `engine.models()` 会起临时会话探测模型，已在 `engine.open` 中存在；本包图片预检又额外调用 `describe()/models()`，图片请求需关注开销。
   - 工厂 `create` 选号异步：`ready` 才保证 `accountId` 已确定；mail/tabs/vault 现有同步读取 `runner.accountId` 的循环首次调用可能拿不到账号，切到本包前应改走辅助模块的显式候选循环或先预热一次 accounts 缓存。
   - 本次未运行真实 CLI/账号，未验证真实适配器 warm 进程行为；只有 mock 引擎冒烟。
   - 未修改 docs/hello（任务限定文件范围且本包尚未接生产）。
