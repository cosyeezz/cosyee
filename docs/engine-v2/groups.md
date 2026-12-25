# 第 1 步分组任务书

> 现状：历史任务书；旧引擎、旧委派后端类、旧进程池与旧翻译执行器已全部删除，现行实现统一位于 `server/src/engine/**`。

主代理维护。每组开工前必读：`README.md`（安全约束）、`plan.md`、`contract-notes.md`、`capabilities.md`、本文件「共同规则」和本组小节、契约 `shared/src/engine/{contract,topology,api,state}.ts` 与 `server/src/engine/contract.ts`、本组列出的调研文件（`research/`）。

## 共同规则

1. **独占范围**：只在本组目录里新建和修改文件，另加本组接线说明 `docs/engine-v2/wiring/<组>.md`。别组目录、热点文件（`server/src/claude/manager.ts`、`server/src/{http,server,workspaces}.ts`、`server/src/delegate/{jobs,routes,agents}.ts`、`server/src/scheduler/{spec,executors/agent}.ts`、`shared/src/{protocol,ledger}.ts`、`web/src/app/*`、`docs/hello/`）一律不改。旧代码只读，可以照抄逻辑到本组目录。
2. **契约只读**：`shared/src/engine/*.ts`、`server/src/engine/contract.ts`、`server/src/engine/conformance/`、`server/src/engine/testing/` 不改。契约缺什么、对不上，写进汇报的「契约问题」，先在本组目录用局部类型顶上，等主代理改契约。
3. **依赖边界**：驱动代码（会打包进虚拟机的部分）只能 import `@cosyee/shared`、`server/src/engine/contract.ts`、本组目录、各 CLI 的定位/协议模块；禁止 `claude/manager`、`delegate/jobs`、`workspaces`、`sessions`、`node:sqlite`、`server/src/proxy/`。驱动不得直接用 `child_process`、不得判断自己是否在虚拟机里、不得关心代理（用 `DriverContext.spawn/fetch`）。适配器宿主侧代码不得自己联网或起进程（用 `Placement.fetch/spawn`）。本组目录对目录外的每个 import 都在接线说明里列出并说明是否会在第 2 步删除。
4. **别组的东西只认接口**：依赖别组时只依赖契约里的接口，自己写模拟实现做测试；不得等别组代码。
5. **检查**：类型检查用 `npx tsc -p server/tsconfig.json --noEmit`（或 web、shared），**只处理本组目录里的报错**，别组目录的报错不管、不改，汇报里列出。测试只跑本组目录：`npx vitest run <本组目录>`（在 server 或 web 目录下）。测试的临时目录、`COSYEE` 数据目录放系统临时目录，不放工作树；不用真实账号、不碰真实数据目录；需要 CLI 的用假 CLI（现有可复用：Agy `fake.mjs`、Codex `fake-app-server.mjs`、Pi `fake-pi.mjs`、`runner.test.ts` 假 stdin、`acp.test.ts` PassThrough）。
6. **不提交**：主代理验收后按组提交。不推送。
7. **交付**：代码；单元测试；接口测试结果（适配器组：A 组交付 `createHostTestRegistry` 后跑 `runEngineConformance`，之前先跑驱动级测试）；接线说明（哪个旧入口换成哪个新入口、可删哪些旧代码、目录外 import 清单、未完成项）；汇报写明改动文件、测试数与结果、契约问题、未测项、和能力表 `capabilities.md` 不一致之处。
8. **上下文长时**：把进度和剩余事项随时写进本组接线说明，压缩后从那里接着做，不重复已完成的。

## A 运行时 — `server/src/engine/runtime/`、`server/src/engine/transport/`

- 实现第一层 `EngineRegistry`/`Engine`/`EngineSession`：把 `EngineAdapter`+`EngineDriver` 包成会话；运行时职责（排队落盘、messageId 幂等、epoch/seq、快照、补发缓冲按条数和字节双上限、`cosyee_user` 帧交付后发一次、待答提问、`turn.end` 唯一与失联合成、非 Claude 转录 `history:'runtime'`、默认账号选择返回实际账号、指定账号不可用报错不换号、`unattended` 去掉提问计划工具、`EngineSessionInfo.paths` 路径转换）。
- `Placement`（读 `EgressBindings` 决定 host/vm；vm 时经 `SandboxHost` 取驱动；绑定了没节点或故障抛 `EGRESS_BLOCKED`，绝不回落宿主机）、`AccountGate`、`HostServices`（`callTool` 经注入的执行器调用 Cosyee 工具，接线时由第 2 步接到现有实现）、`EngineSessionLookup`。
- `transport/`：`Link` 实现（双向调用、事件、带流控字节流、断线重连补发不丢不重）；WebSocket 与「`wsl.exe --exec` 标准输入输出」两种承载；远程机器注册中心代理（其他机器的会话用同一接口）。
- **第一个里程碑（尽早交付并在汇报里单独写明）**：`server/src/engine/runtime/testing.ts` 导出 `createHostTestRegistry(adapters, o?)`，只用宿主机放置、模拟 `ResourceResolver` 和直连绑定，让适配器组能跑 `runEngineConformance`。用一个第二层模拟适配器（放本组目录）通过全部套件。
- 性能：补发 1 万条 ≤1 秒；直连首字额外延迟 ≤50 毫秒（给出测量方法和数据）。
- 调研：`research/04-events-history.md`、`06-consumers.md`、`09-vm-spike-s1.md`（链路实测）。

## B Claude — `server/src/engine/adapters/claude/`

- Claude 适配器与驱动，来源 `server/src/claude/runner.ts` 与相关模块；主会话和委派用同一份。去掉 Claude 子代理空间的凭据副本（`accounts/subagent-space.ts:472-563` 的做法不再需要，登录态按 S2 定案映射）。
- `site()`：宿主机按现有规则；沙箱按 S2：`CLAUDE_SECURESTORAGE_CONFIG_DIR` 指向整个账号登录目录绑定位置，`CLAUDE_CONFIG_DIR` 指向虚拟机本地临时配置（只放完成引导标记）；`projectMounts` 把虚拟机路径的历史目录别名到宿主路径的历史；`nativeHistory`、`adopt`（旧会话认领）、`migrate`。
- Claude API 账号桥接到 CodeBuddy / Kiro 时，上游请求用被桥接账号的 `AccountRef` 走 `Placement.fetch`；CodeBuddy 指定账号失败就报错，不换号。
- macOS：沙箱不可用，`site(..., 'sandbox')` 抛 `UNSUPPORTED` 并写明「macOS 的 Claude 暂只支持直连」。
- 调研：`research/01-claude.md`、`04-events-history.md`、`05-credentials.md`、`10-vm-spike-s2.md`。

## C Codex、Agy — `server/src/engine/adapters/codex/`、`server/src/engine/adapters/agy/`

- 各合并主会话（`server/src/engine/{codex,agy}/`）与委派（`server/src/delegate/{codex,agy}*.ts`）两套实现为一份适配器加驱动。去掉 Agy 查额度的临时令牌副本（`usage.ts:279-303`）和委派探测脚本里的凭据复制思路（新实现不得复制凭据）。
- Codex 登录回调 1455 端口在虚拟机里需要转发，写进 `site().loopback` 或接线说明。Agy 工具禁用必须证明模型看不到（以实际请求为准），做不到在能力里标不支持并汇报。
- 调研：`research/02-codex-agy.md`、`05-credentials.md`。

## D Pi、CodeBuddy、dsh、Kiro CLI — `server/src/engine/adapters/{pi,codebuddy,dsh,kirocli,acp}/`

- 四个适配器加驱动；ACP 公共部分放 `adapters/acp/`（来源 `delegate/acp.ts`、`acpPool.ts`）。登录目录映射按 `contract-notes.md`「登录态」节；CodeBuddy 的 `.workbuddy.lock` 规则；Kiro CLI 用 `loginId`，与 Claude Kiro 共用同一个 kiro.rs 写入者（kiro.rs 实例由 I 组管，D 只通过接口取该账号所在 Namespace 的 kiro.rs 地址——接口缺失就报契约问题）。
- dsh 需要 Node `^24.22.3 || >=26.13.1`，`probe()` 不满足时报 `ENGINE_UNAVAILABLE` 并写原因。
- 调研：`research/03-pi-codebuddy-dsh-kiro.md`、`05-credentials.md`、`11-kiro-rs.md`。

## E 工具与 Skill — `server/src/engine/resources/`

- 实现 `ResourceResolver`：工具目录与按名/按类别禁用（`ToolPolicy.only`、`disableCategories`，类别含 `edit`）、Skill 三种模式（`on`/`user-invocable-only`/`off`，沿用现有默认规则，覆盖用户和项目目录）、MCP 列举与接入、系统提示词追加（续接仍有效）、`unattended` 与 `ephemeral` 规则、沙箱路径映射与 `mounts`、`revision` 内容哈希。
- 给驱动用的 Cosyee 工具接入件：一个可在沙箱里运行的 MCP 服务器入口，把 `cosyeeTools` 转发到 `HostServices.callTool`（驱动组按需引用）。
- 来源：`server/src/engine/kit/{catalog,mcpBridge,tools}.ts`、`shared/src/lockedTools.ts`、`server/src/systemPrompt/`、`SkillMode`。
- 调研：`research/01-claude.md`、`capabilities.md` §4。

## F 上层服务 — `server/src/engine/consumers/`

- 主会话、委派、自动化、一问一答对 Engine 的调用层，只用第一层接口；对着 `server/src/engine/testing/mock-engine.ts` 测。委派的候选排序、并发槽位、额度用尽换号留在委派服务，选好后显式传账号；续接和自动化指定账号不可用就报错。委派和自动化 `unattended: true`。
- 页面 HTTP 处理函数（`ENGINE_ROUTES`）与浏览器 WebSocket 桥（继续用现有 `ServerMsg`，只加 `seq/epoch` 游标）；`StopInfo`、倒计时、确认意图、保险箱、浏览器卡片归上层，不进 Engine。
- 注册一个上层从未见过的测试引擎，不改上层代码就能跑通主会话、委派和自动化——写成测试。
- 调研：`research/06-consumers.md`、`00-delegate-scheduler-proxy.md`、`00-server-hardcoded.md`。

## G 会话界面 — `web/src/engine/`

- 引擎选择、能力显示（未声明的可选能力不显示入口）、模型与思考强度、工具和 Skill 面板（三种模式）、出口状态显示；数据只来自 `ENGINE_ROUTES` 与 `applyEngineEvent` 状态镜像，不按引擎名分支。能执行命令的只读智能体仍可能写文件，界面要写明。
- 组件以接线时能替换 `DraftEnginePicker`、`HandoffDialog`、`SessionCard`、`BrandIcon` 中的写死部分为目标；本组不改这些旧文件。
- 调研：`research/00-web-hardcoded.md`。

## H 虚拟机 — `server/src/vm/`、`engine-host/`（仓库根新目录）

- `VmHost`（WSL2 独立发行版，关盘符自动挂载和互操作；macOS 先返回 `unsupported` 并写原因）、`SandboxHost`（每「Namespace+账号」一个沙箱：`nsenter` 进 I 组给的 netns、`bwrap`+seccomp、普通用户，只挂该账号登录目录和项目目录）、引擎宿主程序 `engine-host/`（在虚拟机里加载同一份驱动代码，经 `Link` 与宿主机通信，`wsl.exe --exec` 标准输入输出，不开 TCP 端口）、打包（驱动代码打包与依赖清单测试，出现边界外依赖就失败）、按 `GuestInstall` 装 CLI、宿主机回环端口同号转发。
- S3 定案：项目目录保留默认 DrvFS 挂载；`rg`、`git status`、`git diff` 由宿主机受限只读、禁联网进程代跑，参数白名单、禁 hooks 和外部程序、路径限制、24 KiB 分块流控，VM 里用包装命令替代（Claude 设 `USE_BUILTIN_RIPGREP=0`）；隔离做不到时回退虚拟机内执行并报告。
- 不得修改全局 `.wslconfig`，不碰用户已有发行版，禁止 `wsl --shutdown`。真实虚拟机测试只用自己新建的测试发行版（名称以 `cosyee-engine-test-` 开头），结束时 `wsl --terminate`。
- 调研：`research/07-test-build-linux.md`、`09-vm-spike-s1.md`、`10-vm-spike-s2.md`、`12-macos.md`、`13-vm-spike-s3.md`；本机脚本参考 `spike/engine-vm/`（不入库）。

## I 网络 — `server/src/egress/`

- 拓扑存储 `~/.cosyee/network-topology.json`（测试用临时 `COSYEE` 目录；写入带版本号，过期拒绝；节点密钥不返回前端）、节点与订阅解析、旧内置代理节点和订阅只读导入（不删原文件）、`EgressBindings`、`BrowserEgress`、`NamespaceNetwork`（每 Namespace 一个 netns，只有 `lo`+TUN，描述符交给专属 mihomo v1.19.35、gVisor、MTU 1500、`tun.file-descriptor`、关自动路由；IPv6 关闭；规则只在自己的命名空间）、出口核验、拓扑 HTTP 处理函数（`TOPOLOGY_ROUTES`：view/preview/apply/test/vm，预览用 `EngineSessionLookup` 与 `BrowserProfileLookup`，应用前经 `AccountGate.exclusive` 停掉占用者）。
- 每 Namespace 一个 kiro.rs 实例、每账号一组恰好一条凭据、迁移凭据前旧实例先失去写权（`research/11-kiro-rs.md`）；给 B、D 组一个按账号取 kiro.rs 地址的接口（先在本组定义并在汇报里提给主代理入契约）。
- 调研：`research/09-vm-spike-s1.md`、`11-kiro-rs.md`、`00-delegate-scheduler-proxy.md`；`docs/network-proxy-decisions.md` 验收标准。

## J 拓扑页 — `web/src/ui/evolve/topology/`

- 把演示页（`web/src/ui/evolve/network-topology.html`、`NetworkTopology.tsx`）改为真实数据：`TOPOLOGY_ROUTES` 与 `engine.topology` 推送；新建、改名、删除 Namespace，节点与订阅管理，拖入/移出账号与浏览器身份，`locked` 成员禁止拖入并显示原因，故障与阻断状态，虚拟机安装与状态；所有修改先预览影响（列出会停止的会话和浏览器），确认后带令牌应用，版本冲突按返回的最新视图重放。
- 节点密钥只写不读。本组不改旧演示文件，接线时替换入口。
- 调研：`research/00-web-hardcoded.md`。

## K 隔离浏览器 — `server/src/browser/vm/`

- 虚拟机里有界面的 Chrome：每个浏览器身份独立的网络命名空间和虚拟显示，挂在所属 Namespace 的网关下；画面传输与用户接管；实现 `BrowserProfileLookup`；只读 `BrowserEgress`；依赖 `VmHost`、`NamespaceNetwork`、`SandboxHost` 接口，先用模拟实现。
- 依据 `docs/engine-architecture-plan.md` 第七节浏览器决策。不碰用户正在用的 Chrome。
