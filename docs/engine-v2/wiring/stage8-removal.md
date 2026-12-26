# 删除旧引擎：等价对照与删除顺序

> 现状：块 0–5 均已完成——新引擎与新用量开关、旧主会话执行器（含 `claude/runner.ts`、旧 Codex/Pi/Agy 引擎、`engine/kit/{core,events,shaper,plan,tools}.ts`、看门狗、`idleCompact.ts`）、旧用量写入、七家旧委派后端类、旧进程池（`AcpPool`/旧 `CodexPool`）与旧翻译执行器（`translate/{claude,codex,pi,acp}Runner.ts`）均已删除；六家账号测试与文本任务均已统一到新引擎。下文保留删除前的对照记录。

本文只做对照，不删代码。以 `f7ab8527` 为准。

路径省略 `server/src/` 前缀；以 `docs/`、`web/`、`shared/`、`server/`、`desktop/` 开头的是完整相对路径。

## 结论

- 现在还不能删。不设 `COSYEE_ENGINE_V2` 时仍走旧引擎，`server.ts` 也总会创建旧委派后端和进程池。
- 不能按目录整删。旧文件里有大量类型、解析和进程池被新引擎、账号服务、翻译共用，要先拆出来。
- 建议分六块，每块单独提交、单独撤销，顺序见“删除顺序”。
- 动手前有 9 个缺口要处理，见“缺口”。

## 一、旧主会话执行器

| 旧实现 | 创建处 | 新实现 | 新测试 |
|---|---|---|---|
| Claude：`claude/runner.ts:508`（`class Runner`），启动参数 `claude/runner.ts:426`（`buildArgs`） | `claude/manager.ts:5140`（`new Runner`） | `engine/adapters/claude/`、`engine/host/mainEngine.ts:95`（`createV2MainEngine`）、`engine/host/mainRuntime.ts:53`（`MainRuntime`） | `engine/adapters/claude/{driver,compaction,conformance}.test.ts`、`engine/host/{mainRuntime,mainCompaction,claude.delivery.integration,application}.test.ts` |
| Codex：`engine/codex/index.ts:146`（`CodexEngine`）、`engine/codex/{bridge,events,history}.ts` | `claude/manager.ts:5011`（`codex`） | `engine/adapters/codex/{index,driver,pool,items}.ts` | `engine/adapters/codex/{driver,pool,process}.test.ts`、`engine/host/{codexPi,mainUsage}.test.ts` |
| Pi：`engine/pi/index.ts:88`（`PiEngine`）、`engine/pi/{bridge,events}.ts` | `claude/manager.ts:5024`（`pi`） | `engine/adapters/pi/{index,driver,extension,tools,probe}.ts` | `engine/adapters/pi/{driver,compaction,piDirect}.test.ts`、`engine/host/{codexPi,routing}.test.ts` |
| Agy：`engine/agy/index.ts:51`（`AgyEngine`）、`engine/agy/{acp,bridge,hookCli,turn}.ts` | `claude/manager.ts:4999`（`agy`） | `engine/adapters/agy/{index,driver,host,agents,background,compact,hooks,usage}.ts` | `engine/adapters/agy/*.test.ts` |
| 共用骨架：`engine/kit/{core,events,shaper,plan,tools}.ts` | 只有上面三个旧引擎和测试 | `engine/runtime/`、`engine/consumers/` | `engine/runtime/*.test.ts`、`engine/consumers/*.test.ts` |

`claude/manager.ts` 不是旧文件，只删里面的旧分支。

旧测试：

- Claude：`runner.test.ts`、`claude/runner.evolve.test.ts`、`claude/runtimeAccounts.test.ts`、`compactFlow.test.ts`、`drain.test.ts`、`intentDecision.test.ts`、`queueStore.test.ts`、`promptStore.test.ts`、`stops.test.ts`
- 其他引擎：`engine/codex/codex.test.ts`、`engine/pi/pi.test.ts`、`piPure.test.ts`、`engine/agy/agy.test.ts`、`engine/kit/*.test.ts`
- 多引擎共用，要改写而不是直接删：`handoff.test.ts`、`autotitle.test.ts`、`systemPrompt/preview.test.ts`、`claude/accountUse.test.ts`、`claude/manager.piCapabilities.test.ts`、`engine/childLifecycle.test.ts`、`engine/toolParity.test.ts`

文档：`docs/hello/engine/{codex,pi,agy,kit,local-dual,binding,engine-v2}.md`。

## 二、旧委派

| 旧实现 | 仍在直接使用它的地方（装配在 `server.ts` 之外） | 旧测试 |
|---|---|---|
| `delegate/claudeBackend.ts:634`（`ClaudeBackend`） | 无 | `claudeBackend.test.ts`、`delegateClaudeBugs.test.ts`、`delegateThinking.test.ts`、`subagent{Accounts,Routes,TypeConfig}.test.ts` |
| `delegate/codexAppServer.ts:813`（`CodexPool`）、`delegate/codexAppServer.ts:2226`（`CodexBackend`） | `accounts/codex.ts:1688`（`new CodexPool`）、旧 `engine/codex/`、`translate/codexRunner.ts` | `codexAppServer.test.ts`、`codexProcess.test.ts`、`codexAccounts.test.ts`、`codexLive*.test.ts` |
| `delegate/piBackend.ts:220`（`PiBackend`） | 无，类型和解析除外 | `piBackend.test.ts`、`piLive.test.ts` |
| `delegate/agyAcp.ts:229`（`AgyBackend`） | `sharedAgyBackend`：`claude/runner.ts:58`（`sharedAgyBackend`）、`engine/kit/delegateContext.ts:3`（`sharedAgyBackend`）、旧 `engine/agy/` | `acp.test.ts`、`acpFlavor.test.ts` |
| `delegate/codebuddyAcp.ts:345`（`CodeBuddyBackend`） | 无，`codebuddyAcpFlavor` 等除外 | `codebuddy.test.ts`、`codebuddyLive.test.ts` |
| `delegate/dshAcp.ts:566`（`DshBackend`） | 无，`dshAcpFlavor` 除外 | `dsh.test.ts`、`dshLive.test.ts` |
| `delegate/kirocliAcp.ts:608`（`KiroCliBackend`） | 无，`kirocliAcpFlavor` 等除外 | `kirocli.test.ts`、`kirocliLive.test.ts` |
| `delegate/acpPool.ts:874`（`AcpPool`）、`delegate/acpPool.ts:2419`（`AcpBackend`）、兼容层 `delegate/acp.ts` | `accounts/codebuddy.ts:1449`（`new AcpPool`）、`accounts/dsh.ts:1280`（`new AcpPool`）、`translate/acpRunner.ts:146`（`new AcpPool`） | `acp.test.ts`、`acpFlavor.test.ts` |

装配：`server.ts:541-784` 建池和后端，`server.ts:1038`（`delegateBackends`）登记。新引擎启动后由 `engine/host/bindLocalDelegates.ts` 替换本机后端。

新实现：`engine/host/delegateBackend.ts:86`（`createDelegateBackends`）、`engine/host/delegateBackend.ts:775`（`GenericDelegateBackend`），底下用 `engine/adapters/` 各家适配器。

新测试：`engine/host/delegateBackend{,.compact,.jobs}.test.ts`、`engine/host/{delegateRouting,claudeDelegate,codexPi,kiro,localProcess}.test.ts`、`engine/adapters/**/*.test.ts`。

任务层和路由（`delegate/{jobs,routes,record,store,remote}.ts`）新旧共用，不删。

文档：`docs/engine-v2/wiring/{step2-delegate-backend,step2-codex-pool,step2-codex-pool-stop,step2-agy-legacy,stage6-adapters,codex-version}.md`、`docs/cross-machine-delegate-plan.md`。

## 三、旧用量写入

| 旧实现 | 新实现 | 新测试 |
|---|---|---|
| `ledger/store.ts:229`（`LedgerStore`） | `usageService/{ledger,intake,outbox}.ts` | `usageService/{intake,flow,collect}.test.ts` |
| `ledger/service.ts:130`（`createLedger`） | `usageService/{host,reader}.ts` | `usageService/{host,official}.test.ts` |
| `usageBooks.ts:35`（`openUsageBooks`）里的旧账本和双写分支 | 同文件的新账本分支 | `usageBooks.test.ts` |
| `usageService/host.ts:103`（`openUsageHost`），镜像方式 | `usageService/host.ts:124`（`openOfficialUsageHost`） | `usageService/official.test.ts` |
| 旧主会话扫描 `ledger/collect/claudeSession.ts:109`（`ClaudeSessionCollector`） | `engine/host/usageLedger.ts:138`（`createUsageLedger`） | `engine/host/{usageLedger,mainUsage}.test.ts` |

`ledger/sink.ts` 是新旧共同入口，`ledger/collect/` 仍被新引擎、账号、翻译和邮件使用，都不能整目录删。`ClaudeSessionCollector` 要等旧会话不再由旧执行器运行后再判断。

旧测试：`ledger/{service,store}.test.ts`、`ledger/collect/collect.test.ts`、`usageEngine.test.ts`、`sharedUsage.test.ts`、`sessionUsage.test.ts`、`translateUsage.test.ts`、`delegateUsage.test.ts`。

文档：`docs/usage/README.md`、`docs/engine-v2/wiring/stage7-usage.md`、`docs/hello/engine/usage-service.md`。

## 四、开关

| 位置 | 现在 | 删除后 |
|---|---|---|
| `features.ts:12`（`COSYEE_ENGINE_V2`） | 环境变量和保存的设置决定是否启用、运行位置 | 恒启用。运行位置（本机或虚拟机）仍要能选 |
| `features.ts:20`（`COSYEE_USAGE_V2`） | 新用量开关 | 待定，见缺口 1 |
| `server.ts:335-388` | 选择运行位置；直连启动失败时关闭新引擎重试 | 去掉重试，直接报错；虚拟机失败仍不降级 |
| `server.ts:1141`（`engineText`） | 无新引擎时用旧翻译执行器 | 待定，见缺口 2 |
| `server.ts:1305-1365` | 有运行位置才建 `DualApplication`，再传给 Manager | 恒建，去掉 `piV2` |
| `server.ts:1986-1990` | 后端未替换时，Claude 委派进程数取 `subagentProcesses` 与 `ClaudeBackend` 的较大者 | 只留通用后端 |
| `server.ts:2300`（`legacy:`） | 绑定旧会话的定时任务走旧执行器 | 换成 `createLegacyAgent`，见 [schedule-legacy.md](schedule-legacy.md) |
| `server.ts:2480-2503` | 按开关打开账本 | 随缺口 1 |
| `server.ts:2779-2792` | 有新引擎才提供 `engineApi` | 恒提供 |
| `server.ts:3125-3140` | 有新引擎才替换本机委派后端 | 恒执行，失败直接抛错 |
| `claude/manager.ts:4750`（`dualFor`）及全部 `dual`、`isV2(`、`piV2` 分支 | 新旧两侧 | 只留新侧。行号会随改动变化，动手时用 `rg "isV2\(|dualFor\(|piV2|this\.dual" server/src/claude/manager.ts` 重新列 |
| `http.ts:3286-3301`、`workspaces.ts:1199-1202` | `/api/features` 和设置校验 | 去掉 `engineV2` |
| `shared/src/index.ts:47`（`FeatureId`） | 开关类型 | 同步收缩 |
| `web/src/core/features.ts`、`web/src/ui/features/FeatureSection.tsx`、`web/src/app/MainApp.tsx:1650`（`engineOn`）、`web/src/dev/features.tsx` | 开关界面，关闭时不请求引擎接口 | 去掉开关，保留运行位置和 `observability` |

测试：`engineSwitch.test.ts`、`features.test.ts`、`workspaces.test.ts`、`egress/topologyHttp.test.ts`、`vm/{browserChain,proxyDownload,vmchain}.wsl.test.ts`、`usageService/host.test.ts`、`web/src/ui/features/FeatureSection.test.tsx`、`engine/acceptance/direct.ts`、`engine/acceptance/official.test.ts`。

文档：`docs/engine-v2/integration-20261221.md`、`docs/hello/engine/{frontend,local-dual}.md`。

打包脚本里的 `secure-pipe.node` 和 `engine-host/` 是新引擎的产物，不是开关，必须保留：`server/scripts/bundle.mjs`、`server/scripts/build-acp-pipe.mjs`、`desktop/scripts/build.mjs`、`.github/workflows/server-dist.yml`。其中“不设开关时用不到”的提示要改成缺少即失败。

## 五、旧文件里要保留的部分

| 文件 | 保留 | 使用者 |
|---|---|---|
| `claude/runner.ts` | `RunnerInit`、`RunnerHooks`、`RunnerTimings`、`DEFAULT_TIMINGS`、`RunnerStopInfo`、`TurnEndInfo`、`DrainReason`、`DRAIN_STOP_REASONS`、`validateConfig`、`toolCallSummary`、`reportPrompt` | `engine/host/`、`engine/types.ts`、`engine/validate.ts`、`engine/kit/`、`collab/executor.ts`、`server.ts` |
| `delegate/claudeBackend.ts` | `ClaudeStreamTranslator`、`CLAUDE_DELEGATE_DISALLOWED_TOOLS`、`resolveClaudeDelegateParams`、`mapDefaultModel`、`mappedDelegateModels`、`cachedMappedDelegateModels`、`kiroModelCheck`、`isAuthRetry`、`extractCompactUsage`、`claudeNativeCompactWindow` | `engine/host/{delegateBackend,localProcess}.ts`、`delegate/{remote,tuningView}.ts`、`translate/claudeRunner.ts` |
| `delegate/piBackend.ts` | `parsePiModels`、`fitPiLevel`、`PiAccountRef`、`PiAccountSource` | `accounts/{pi,reset-probe}.ts`、`translate/piRunner.ts` |
| `delegate/agyAcp.ts` | `agyAcpFlavor`、`agyQuotaError`、`agyUpstreamError` | `accounts/agy.ts`、`translate/acpRunner.ts` |
| `delegate/codebuddyAcp.ts`、`delegate/dshAcp.ts`、`delegate/kirocliAcp.ts` | 各家 flavor、`parseCodeBuddyModels`、`setCodeBuddyQuotaSink`、`setKiroCliAuth`、`KIROCLI_AGENT_ID` | `accounts/{codebuddy,dsh,reset-probe}.ts`、`translate/acpRunner.ts`、`server.ts` |
| `engine/adapters/codex/protocol.ts`、`delegate/codexEvents.ts`、`delegate/pi{,Rpc,Events,Levels}.ts`、`delegate/migrate/`、`delegate/*Cli.ts` | 整个文件 | 新适配器、账号、组件管理 |
| `engine/kit/{catalog,toolNames,transcript,delegateContext,mcpBridge}.ts` | 整个文件 | `engine/host/`、`engine/tools/hosted.ts`、`context.ts`、`http.ts` |
| `claude/notices.ts`、`claude/promptStore.ts` | `PLAN_APPROVED_NOTE`、`sanitizeQuestions` | `engine/shared/planReply.ts`（Codex、Pi、Agy 等的计划与提问回复）、`engine/adapters/claude/session.ts` |
| `ledger/store.ts` | `requestFromRow`、`snapshotFromRow`、`RETENTION_MS` | `usageService/{migration,reader}.ts`、`engine/host/usageLedgerIndex.ts` |
| `ledger/{sink,compute,windows}.ts`、`ledger/service.ts` 的 `buildAccountUsageSegments` | 如左 | `usageService/`、`http.ts` |
| `engine/codex/fake-app-server.mjs`、`engine/pi/fake-pi.mjs`、`engine/agy/fake.mjs`、`engine/pi/ext/cosyee-pi.mjs` | 整个文件，可迁到新测试夹具目录 | 新适配器、宿主和虚拟机测试 |

## 六、要继续能读的数据

删代码时不动任何数据文件，回退到 main 时还要用。

| 数据 | 要保留的读取代码 |
|---|---|
| 旧账本 `usage-ledger.sqlite` | `usageService/migration.ts`、`ledger/store.ts` 的行解析 |
| Claude 会话记录 `~/.claude/projects/` | `sessions.ts`、`engine/adapters/claude/history.ts` |
| 旧引擎会话投影 `~/.cosyee/engine-projects/` | `engine/kit/transcript.ts`、`engine/host/legacySessionSource.ts` |
| 旧 Pi 会话 `~/.cosyee/pi-sessions/` | `engine/host/assemble.ts`、`engine/adapters/acp/migrate.ts` |
| Codex、Agy 原生会话 | `delegate/migrate/` |
| 委派记录 `~/.cosyee/delegates/`、`delegates-v2.sqlite` | `delegate/{record,store}.ts` |
| 会话绑定 `session-engines.json` | `engine/sessionEngines.ts` |
| 队列、待答卡片、决策、停止记录 | `claude/{queueStore,promptStore,decisionStore}.ts`、`stops.ts` |
| 定时任务 `scheduler.sqlite` | `scheduler/{db,legacySession}.ts` |

## 七、缺口

| 编号 | 缺口 | 影响的块 |
|---|---|---|
| 1 | 新用量开关是否一起去掉没有定。去掉后旧账本历史是启动时自动迁入，还是保留手动确认，也没有定 | 1、4 |
| 2 | 旧翻译执行器 `translate/{claude,codex,pi,acp}Runner.ts` 是否在删除范围没有定。`evolve/triggerEval.ts` 还直接用 `createClaudeRunner` | 1、5 |
| 3 | 账号服务和翻译直接使用旧 `CodexPool`、`AcpPool`，没有新实现可换 | 3、5 |
| 4 | 通用委派后端没有 `prewarm`、`hold`、`forgetSession`（前两个只有旧 `claude/runner.ts` 调用，随它删除；`forgetSession` 由 `delegate/jobs.ts` 按可选方法调用）。`GenericDelegateBackend` 已支持全部 7 个委派引擎经 `EngineSession.processInfo` / `options.processInfo` 上报 `onPid` 并实现 `processFor`（含独占性判断，不含旧进程池的 `browserCaller`；核对 `main` 可知旧链路仅 `AcpPool`/`CodexPool` 进程池需 `processFor.browserCaller`，新引擎各适配器均无进程级 `newProcessCaller()`，保持由 `DelegateJobs` 统一管理任务级 caller 即可）。`engine/contract.ts`、`engine/runtime/session.ts` 与各适配器的 `processInfo()` 已在路5（`a7acf592`）补齐，只用假 CLI 验证，真实 CLI 未测 | 3 |
| 5 | `LegacySessionPort` 已由 `engine/host/legacySession.ts` 实现并在 `server.ts` 接线。删除前用合成旧会话和假 CLI 覆盖绑定旧会话的定时任务；打不开的旧会话要明确报错，不得静默开成空会话。真实旧会话加真实 CLI 不在本次范围，写进未测项 | 1、2 |
| 6 | 旧主会话测试没有和新适配器测试逐条对应，尤其是 `runner.test.ts`、`engine/codex/codex.test.ts`、`engine/pi/pi.test.ts`、`engine/agy/agy.test.ts`。删之前要列清哪些行为没有新测试 | 2 |
| 7 | 旧执行器承载的会话切到新引擎后的续接，目前只有合成数据测试。删除前用合成旧会话覆盖续接，打不开的要明确报错，不得静默开成空会话。真实旧会话样本不在本次范围，写进未测项 | 2 |
| 8 | 去掉开关和降级后，新引擎启动失败时没有办法进界面修复。必须保留一个修复入口：能进界面改运行位置、解除账号绑定；会话一律明确报“引擎未启动”，不得走本机网络。仍绑定出口的账号和浏览器也不得在后台走本机网络，包括定时任务、浏览器登录保活、文本服务。已经保存为关闭、但仍有绑定的状态（以前关过，或 `state.json` 被重置）也要覆盖：现在会直接走旧引擎和本机网络，没有提示。做法在块 1 开工前提出并审定 | 1 |
| 9 | CodeBuddy 账号连通性测试、登录探测（`accounts/codebuddy.ts`）和版本探测（`delegate/codebuddyCli.ts`）目前仍走旧代码并依赖 `withGatewayDomainEnv`（`NO_PROXY` 仅保留默认域名，代理开启时清除 `WORKBUDDY_PROXY_SOURCE`）；新引擎进程启动路径已在 `engine/host/localProcess.ts` 对齐，删旧委派与旧池时不得丢掉上述探测入口的域名规则 | 3、5 |

## 八、删除顺序

每块一个或几个提交，用 `git revert` 撤销。撤销时从后往前，跳着撤销会有冲突。

| 块 | 内容 | 前置 | 要跑的测试 |
|---|---|---|---|
| 0 拆共享导出 | 把第五节里 `claude/runner.ts` 和各委派后端要保留的部分移到新文件，原处先转导出。行为不变 | 无 | server 类型检查、`engine/`、`delegate*`、`accounts/`、`translate*` 定向测试 |
| 1 固化新引擎 | 去掉第四节的开关和旧分支，旧实现文件还在 | 块 0；缺口 1、2、5、8 | 第四节列的测试、`http.test.ts`、前端类型检查 |
| 2 删旧主会话 | 先删 Codex、Pi、Agy 三个旧引擎和 `engine/kit` 五个旧文件，再单独提交删 `Runner` | 块 1；缺口 6、7；假 CLI 已保留或迁走 | `engine/{adapters,host,runtime,consumers}/`、第一节里要改写的共用测试 |
| 3 删旧委派 | 每家后端一个提交，连同 `server.ts` 里的装配。`CodexPool`、`AcpPool` 先留 | 块 2；缺口 4 | `engine/host/delegate*`、`delegate*.test.ts`、`subagent*.test.ts` |
| 4 删旧用量写入 | 删 `LedgerStore`、`createLedger`、`openUsageHost` 和双写分支，保留迁移和读取 | 块 1；缺口 1 | `usageService/`、`usageBooks.test.ts`、`ledger/`、`engine/host/{usageLedger,mainUsage}.test.ts` |
| 5 收尾 | 账号服务和翻译换掉旧池后，删 `CodexPool`、`AcpPool`、`delegate/acp.ts`；清理测试和文档 | 块 3；缺口 2、3 | `accounts/`、`translate*`、`acp*.test.ts` |

- 块 4 不依赖块 2、3，可以提前。
- 块 1 之后旧代码不再运行但还在，是最适合停下来观察一段时间的位置。
- 会启动服务的用例只在关闭 Tailscale 和 GitHub 登录的全量回归里跑，跑整个目录前先排除它们。上表涉及的有 `engineSwitch`、`features`、`http`、`usageEngine`、`sessionUsage`、`intentDecision`、`delegateClaudeBugs`、`components`、`accounts/account-service`、`ledger/service`、`usageService/host`、`egress/topologyHttp` 各测试，以及 `vm/*.wsl.test.ts` 和 `engine/acceptance/`。完整清单用 `rg -l "startServer\(" server/src -g "*.test.ts"` 重新列。

## 核对方式

入口、引用和行号由只读调研得出（基于 `dcf21fa8`），带符号名的行号已用脚本在 `f7ab8527` 上核对，只写范围的行号已人工核对。没有运行测试，没有读取真实账号和会话数据。
