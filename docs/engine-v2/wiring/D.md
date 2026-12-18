# D 组接线

## 当前进度 / 剩余事项

- 接手基线 642f9ee4；Node 24.22.3。当前本组生产 `.ts` 共 19 个：`acp/` 8 个（`adapter/driver/migrate/policy/resources/rpc/session/stdio`，不含 `fake.ts` 与两个测试文件）、`pi/` 4 个（`driver/extension/index/tools`）、`codebuddy/` 2 个（`index/protocol`）、`dsh/` 3 个（`index/profile/usage`）、`kirocli/` 2 个（`index/protocol`）。
- 已完成：四个引擎适配器与驱动、公共 ACP/Pi 行协议、会话私有管道工具桥、账号目录映射、原生历史迁移、模型/强度/资源策略、提问与计划审批、用量（活动回合含 `turnId`）、压缩、取消/超时/迟到隔离、dsh 版本检查、Kiro 实例接口。
- 本轮验收整改已完成：
  - CodeBuddy：`--settings` 写固定 deny（源码确认 deny 优先 allow），`only` 时 `--tools ''` 隐藏内置并保留 MCP 桥工具；系统提示 <=24000 字符走原生 `--append-system-prompt`，空提示不传，超长回退消息前缀并提示；确认 initialize 不声明 `toolModeSupport`、deny 含 `Skill`。假 CLI 只在存在 `--settings` 时读设置文件，并从 argv 认系统提示。
  - Kiro CLI：`skills` 能力声明 `disabledReason`（能力上限仍声明，接口套件跳过依赖用例）；补齐 `excludedTools` 9 项固定加 disable 追加项的假 CLI 测试。
  - dsh：默认挂载的技能插件 `skill/skill-filesystem/tool-skill/upstream-skills` 全部禁用；系统提示改为会话私有 `file:` 插件经 `--patch` insert 注册 `systemPrompt.section`（`interpolate:false`、`DEPLOYMENT_PERSONA_SUFFIX` 顺序），不再走用户消息前缀；删除 `disabledPlugins` 死分支并补 only/未知项语义测试。
  - 公共 ACP：`ToolBridge.update` 重算当前工具集，`inventory()`、`tools/list`、`mcp()`、`plan()` 反映 configure 后的策略；`AdapterOptions.disabledCapabilities` 与 `ACCOUNT_NOT_FOUND/ACCOUNT_UNAVAILABLE` 直接用例。
- 测试结果：`pi/driver.test.ts` 6 项、`acp/driver.test.ts` 45 项、`acp/conformance.test.ts` 164 项（Pi 41/41、CodeBuddy 41/41、dsh 41/41、Kiro CLI 40/41 并通过 1 项跳过），合计 214 项通过、1 项跳过；连续 3 轮通过。`tsc -p server/tsconfig.json --noEmit` 退出码 0，无诊断。
- 剩余：第 2 步接线（宿主账号目录/账号服务投影、kiro.rs 实例注入、运行时注册中心组装、替换旧入口与删除旧 ACP/Pi 重复实现）和第 3 步实机验证（真实 CLI、账号、网关、kiro.rs、虚拟机挂载）。不得把本页的假 CLI 结论当成真实 CLI 已实测。
- 本轮 P1-a 修复：Pi 适配器 `createPiAdapter` 选项新增可选 `returnReminders?(accountId, sessionId)`（`takeReminders` 返回类型兼容同步数组），`hostCall` 路由 `returnReminders`（缺 `sessionId` 报 `UNSUPPORTED`，未配置返回 `null`）；驱动在普通 chat 回合取出压缩后提醒后，若 `requireIdle` 抛错或 prompt RPC 同步抛错/异步失败则经 `returnReminders` 归还宿主，下一正常回合仍收到同一提醒；RPC 成功后不归还，避免重复下发。`adapters/pi` 下声明文件未改。

## 驱动与适配器入口

- 宿主工厂（`server/src/engine/adapters/`）：
  - `pi/index.ts` 的 `createPiAdapter(o?: AdapterOptions & { legacySessions?: string })`。
  - `codebuddy/index.ts` 的 `createCodeBuddyAdapter(o: AdapterOptions)`，另导出 `authDirectory(home, platform?)`。
  - `dsh/index.ts` 的 `createDshAdapter(o: AdapterOptions)`，`guestInstall()` 自动补 Node 范围。
  - `kirocli/index.ts` 的 `createKiroCliAdapter(o: AdapterOptions & { instances: KiroInstances })`；传 `disabledCapabilities.skills`（`kirocli/index.ts:27-30`）。
- 公共 ACP 层（`acp/`）：`adapter.ts` 组装 `EngineAdapter`（accounts/defaultAccount/site/guestInstall/createDriver/adopt/migrate/hostCall；`AdapterOptions.disabledCapabilities` 与能力声明映射在 `acp/adapter.ts:21-32,54-57`，账号错误分支在 `acp/adapter.ts:44-51`）；`session.ts` 是 `DriverSession` 基类及 `createDriver`；`driver.ts` 是 CodeBuddy/dsh/Kiro 共用的 `AcpSession`；`resources.ts` 是 `ToolBridge`（私有管道、HostServices/卡片、转 `createCosyeeMcp`、当前策略工具集）；`stdio.ts` 是私有管道地址与外部 stdio MCP 代理 `StdioRelay`；`policy.ts` 是共享工具策略适配（`effectivePolicy`/`policyAllowed`/`bridgeTool`）；`rpc.ts` 是行分隔 JSON-RPC、错误分类与子进程退出；`migrate.ts` 是安全路径、Pi 旧文件导入与历史迁移。
- 宿主组装要点（第 2 步）：
  1. 用 `createHostTestRegistry` 的方式把四个适配器注册进运行时；`AdapterOptions.accounts()` 只投影已有账号索引，不得调用会顺带直连刷额度的旧 `list()`；`watchAccounts` 订阅账号变化。`adapter.ts:44-51` 对不存在账号返回 `ACCOUNT_NOT_FOUND`，状态非 ready、home 非绝对路径或宿主目录不可访问返回 `ACCOUNT_UNAVAILABLE`（已有直接测试）。
  2. `locate()` 返回本机当前 CLI 的 `{command, args, version}`；dsh 要求 Node `^24.22.3 || >=26.13.1`，`probe()` 不满足返回 `ENGINE_UNAVAILABLE` 并写明版本范围与检测值；虚拟机里由 `guestInstall()` 的 `node` 字段安装对应 Node。
  3. `site(accountId, where)` 给出整份登录目录、环境清理（`unsetIdentity`）和沙箱挂载；`homeSite`（`acp/adapter.ts:103-106`）在宿主 `where==='host'` 时返回账号 `home`，在沙箱返回 `/home/engine/<name>` 并把宿主 `a.home` 挂载到该 guest 路径（`create` 仅在 `.kiro` 为 true）。`.pi/agent`、`.dsh`、`.kiro` 是沙箱内路径，不是宿主账号目录；Kiro 账号根是宿主 `~/.cosyee/kirocli/<id>`，不是用户 `~/.kiro`。CodeBuddy 必须把平台凭据目录和 `.codebuddy` 一起映射（见下）。账号登录/重登、删除、查额度、查模型、导出令牌都在该账号的 `AccountGate` 占用期内进行。
  4. 宿主替账号发 HTTP（CodeBuddy 网关/签到/余额、dsh 余额/模型目录、Kiro 登录与 OIDC）统一经 `Placement.fetch`；Kiro CLI 短期令牌和额度经 `hostCall` 的 `kiro.apiKey`、`kiro.accessToken`、`quota` 调用同一账号的 kiro.rs 实例。
  5. `resources` 解析器使用 E 组 `createResourceResolver`；驱动只接收 `ResolvedResources` 和 `HostServices`。

## 替换旧入口

| 旧入口 | 新入口与分工 | 第 2 步可删的旧代码 |
| --- | --- | --- |
| `server/src/engine/pi/index.ts`、`events.ts`、`bridge.ts`、`ext/cosyee-pi.mjs`；`server/src/delegate/piBackend.ts`、`piRpc.ts`、`piEvents.ts`、`usage/piUsage.ts`、`migrate/pi.ts` | `adapters/pi/driver.ts`、`extension.ts`（内嵌等价扩展，私有管道调用 `ToolBridge`）、`tools.ts`；主会话和委派共用 `DriverSession`；系统提示经 `--append-system-prompt` 文件原生传入；历史投影与运行时转录由运行时负责，`adopt` 用 `acp/migrate.ts` 导入旧 file 定位并兼容 UUID 定位与旧提示旁档 | 旧 Pi RPC 包装、两套事件转译、委派短进程调度、固定回环端口桥和独立扩展加载；保留账号服务、账号模型探测策略与历史读取直到兼容验证完成 |
| `server/src/delegate/codebuddyAcp.ts`、`server/src/accounts/codebuddy-env.ts`（共享 `.codebuddy/settings.json` 写入部分）、`usage/codebuddyUsage.ts`、`migrate/codebuddy.ts` | `adapters/codebuddy/{index,protocol}.ts` + `adapters/acp/driver.ts`；每会话在工作目录写临时 `settings.json` 并传 `--settings`，不再写账号共享配置；`only` 传 `--tools ''`；系统提示 <=24000 字符传 `--append-system-prompt`，超长才回退 `<system-instructions>` 用户消息前缀并发 `PROMPT_PREFIX` 通知；续接后继续显式 `session/set_model`；取消后至少 3 秒再发 | 委派 ACP flavor、共享 deny 写入与旧用量转译；保留账号登录、签到、余额查询和 gateway 路由（改为固定账号 `Placement.fetch`） |
| `server/src/delegate/dshAcp.ts`、`dshPatch.ts`、`usage/dshUsage.ts`、`migrate/dsh.ts`、`server/src/accounts/dsh-env.ts` | `adapters/dsh/{index,profile,usage}.ts` + 公共 ACP；每次启动写会话私有 `cosyee.patch.yml`（含禁用 `skill/skill-filesystem/tool-skill/upstream-skills` 及需要时的系统提示插件 insert；压缩时另写临时补丁并在关闭时删除）；系统提示经 `file:` 插件原生注册 `systemPrompt.section`；`session/resume`；端到端用量在回合结束按本轮日志偏移读取精确值覆盖估算 | 委派 ACP 轮次/补丁/用量/迁移重复实现；保留 dsh 账号登录与余额 HTTP 服务（接入 `Placement.fetch`） |
| `server/src/delegate/kirocliAcp.ts`、`usage/kirocliUsage.ts`、`migrate/kirocli.ts`、`server/src/accounts/kirocli-env.ts`、`server/src/kiro/accessToken.ts` 中短期令牌导出 | `adapters/kirocli/{index,protocol}.ts` + 公共 ACP；自定义 agent `cosyee-delegate`、`tools:'*'` + `excludedTools`（9 项固定 + disable 追加）、load → 切回 agent → 设模型 → `contentCollection` 禁用的固定就绪顺序；`skills` 明确声明不可用原因；`_kiro/session/compact`；credits 与百分比用量；`loginId = kiro:<id>` 与 Claude Kiro 账号共用登录态 | 旧 Kiro CLI ACP flavor/用量/迁移实现与单实例令牌桥；保留 Kiro 登录服务（内部按账号走 I 组 `KiroEndpoints`） |
| `server/src/delegate/acpPool.ts` 中 ACP 传输、权限应答、load/resume、取消与 MCP 注入；`delegate/acp.ts` | `adapters/acp/{rpc,session,driver,resources,stdio,migrate,adapter}.ts`；一会话一进程（CodeBuddy 保持一进程一 prompt），取消发通知并等待原 prompt 收尾，超时关闭进程树；`ToolBridge.update` 重算当前工具并让 MCP `tools/list` 返回当前策略集 | 池内重复的 JSON-RPC/ACP 生命周期代码与 flavor 分支；委派任务容量队列和账号选择仍留上层，第 2 步接运行时 |
| `server/src/delegate/migrate/{pi,codebuddy,dsh,kirocli}.ts` | `acp/migrate.ts` 的 `migrateHistory`/`importPiFile`；只读受信任根下路径，跳过 `.lock`，临时目录原子替换，保留来源 | 旧迁移复制实现（保留旧历史读取以兼容未迁移会话） |

## 目录外 import 清单

下表按模块汇总（相对路径相对 `server/src/engine/adapters/`）。生产驱动只依赖驱动侧入口，不引宿主资源解析器或旧业务模块。

| import | 使用文件 | 用途与第 2 步处理 |
| --- | --- | --- |
| `@cosyee/shared` | 生产：`acp/{adapter,driver,policy,resources,session,stdio}.ts`、`pi/driver.ts`、`codebuddy/protocol.ts`、`dsh/{profile,usage}.ts`、`kirocli/{index,protocol}.ts`；测试/假 CLI 另用 | 契约类型、`CapabilityId`、`canonicalCosyeeToolName`、`isLockedTool`、能力常量；保留 |
| `../../contract.js` | 生产：`acp/{adapter,driver,migrate,resources,rpc,session,stdio}.ts`、`pi/{driver,index}.ts`、`codebuddy/protocol.ts`、`dsh/{index,profile}.ts`、`kirocli/{index,protocol}.ts`；测试另用 | 第二层接口、`fault`、错误类型、`DriverContext` 等；保留 |
| `../../resources/mcp.js` | `acp/resources.ts` | E 组驱动侧 `createCosyeeMcp`；保留（不要改引宿主 `resources/index.ts`） |
| `../../resources/tools.js` | `acp/{policy,resources,stdio}.ts` | `acp/policy.ts:2-14` 用共享 `toolAllowed`/`toolCategory`/`EffectiveToolPolicy` 统一四引擎工具策略（按引擎类型传入 `isLockedTool`）；`acp/resources.ts` 透传 `ToolPolicy` 类型；`acp/stdio.ts:7,93` 用 `toolCategory` 与共享判定过滤外部 MCP 工具；保留（不要改引宿主 `resources/index.ts`） |
| 本组相对模块 | 全部适配器目录内互引：`acp/driver.ts` 引 codebuddy/dsh/kirocli 模块与 `acp/{migrate,resources,rpc,session}.js`；`pi/driver.ts` 引 `acp/{migrate,policy,resources,rpc,session}.js` 与 `./{extension,tools}.js`；`codebuddy/protocol.ts` 引 `../acp/{policy,rpc,session}.js`；`dsh/{index,profile,usage}.ts` 引 `../acp/*`；`kirocli/{index,protocol}.ts` 引 `../acp/*`；`pi/driver.test.ts` 引 `../acp/fake.js` | 保留 |
| Node 内置 | 生产：`node:crypto`、`node:fs/promises`、`node:net`、`node:path`、`node:stream`、`node:timers/promises`、`node:url`、`node:util`、`node:zlib`；Pi 内嵌扩展字符串在 CLI 中执行时用 `node:net`、`node:readline`；测试/假 CLI 另用 `node:fs`、`node:os`、`node:child_process` | 运行时文件、私有管道、假 CLI 与测试。驱动生产代码不引 `child_process`，不判断虚拟机 |
| 测试专用：`../../conformance/{suite,fixture}.js`、`../../runtime/testing.js`、`vitest` | `acp/{driver.test,conformance.test}.ts`、`pi/driver.test.ts` | 原版接口套件与夹具；仅测试，不进入虚拟机驱动包 |

## 能力表对照与待实测项结论（capabilities.md §2.4–2.7）

所有引擎都声明 9 项必备能力；`history` 均为 `runtime`（宿主转录）。可选能力：

- Pi：`compact, images, steer, rewind, fork, ask, plan, effort, login`；不声明 `quota, subagents, background`。
- CodeBuddy：`compact, ask, plan, effort, login`（注入 `AdapterOptions.quota` 时另声明 `quota`）；不声明 `steer, rewind, fork, images, background, subagents`。
- dsh：`compact, ask, plan, effort, login`（注入 `quota` 时声明）；不声明 `steer, rewind, fork, images, background, subagents`。
- Kiro CLI：`compact, ask, plan, login`（注入 `quota` 时声明）；不声明 `effort, steer, rewind, fork, images, background, subagents`（`efforts: []`，用量 token 分项为 `null`）。

### 最终能力表：disabledReason

能力声明由 `acp/adapter.ts:54-57` 生成，`AdapterOptions.disabledCapabilities` 中非空原因写入 `{ id, version:1, disabledReason }`；有 `disabledReason` 仍算已声明，但接口套件把该能力视为不支持并跳过相关用例（`conformance/capabilities.ts`）。当前唯一带原因的是 Kiro CLI `skills`（`kirocli/index.ts:27-30`）：

| 引擎 | 能力 | disabledReason 原文 |
| --- | --- | --- |
| Pi | 无 | — |
| CodeBuddy | 无 | — |
| dsh | 无 | — |
| Kiro CLI | `skills` | `Kiro 文档对自定义 agent 是否默认继承 skills 互相矛盾，chat.disableInheritingDefaultResources 是 CLI 全局/工作区设置，ACP _meta 无法按会话传入，excludedTools 只排除工具不等于关闭原生 skills 资源发现` |

Kiro 依据：`https://kiro.dev/docs/skills.md` 与 `https://kiro.dev/docs/custom-agents/configuration-reference.md` 对自定义 agent 默认继承 skills 的说明矛盾；`chat.disableInheritingDefaultResources` 只在 CLI 全局/工作区设置中，`https://kiro.dev/docs/cli/v3/acp-migration.md` 没有 ACP `_meta` 按会话传设置的入口；`excludedTools:['skill']` 只排除工具，不等于关闭原生 skills 资源发现。不写账号/工作区设置绕过。接口套件实际跳过 `Kiro CLI > policy/setPolicy 的 Skill 默认值可覆盖，手动模式只在点名时加载，关闭后不加载`，跳过注为 `skills 不可用：` + 上表原文。

本次用假 CLI/协议与源码确定的结论与差距：

- **`tools`**：
  - 策略判断顺序统一为 `only → unattended → locked → disable/disableCategories`，走共享 `toolAllowed` 并按各引擎类型传 `isLockedTool(id, engineType)`（`acp/policy.ts:6-21`，`acp/resources.ts:83-102`）。锁定工具（共享 `COMMON_LOCKED_BRIDGE_TOOLS` + 各引擎表；Pi 另有原生 `read/write/edit/bash/powershell/grep/find/tool_search`）不能被 `disable`/`disableCategories` 关掉，`only` 白名单仍可排除锁定工具；`unattended` 移除提问/计划类，不受 locked 豁免；`ephemeral` 由上游解析器生成 `only:[]`、空 Skill/MCP，驱动不另行强制。
  - Pi 用 `--exclude-tools` 隐藏未允许原生工具，扩展按 `BOOT_ACTIVE_NATIVE` 和桥工具设活动集（`pi/driver.ts:60-73`）；CodeBuddy 按会话写 `--settings` 的 `permissions.deny`（跳过桥工具与锁定项，`codebuddy/protocol.ts:24-36`），`only` 传 `--tools ''`，不写账号共享 `.codebuddy/settings.json`。基于 CodeBuddy 2.191.3 源码：`buildTools`（约偏移 8,305,910）先按 deny 整工具规则从内置工具过滤，权限检查链（约偏移 15,890,842）先 `checkDenyRules` 再 `checkAllowRules`，因此 deny 优先于 allow，无需额外 `--setting-sources`；`--settings` 与 `--tools` 选项定义约偏移 8,672,841，`parseSettingsOption` 约 14,707,174、`readMergedSettings` 约 14,729,608、`initializeContext` 约 15,907,539、`checkDenyRules` 约 15,911,016。
  - dsh 写会话私有启动补丁禁用插件（`dsh/profile.ts:52-72`），只支持插件粒度；`only` 存在时忽略冗余/未知的逐项 `disable`/`disableCategories`（空操作并在有 `only` 时禁用全部原生插件组），无 `only` 时未知插件/类别或非 MCP 白名单返回 `UNSUPPORTED`；已删除 `edit/tool-fs` 死分支。Kiro CLI 用自定义 agent `tools:'*'` + `excludedTools`（`kirocli/protocol.ts:12-13,37-43`）：固定 9 项为 `invoke_sub_agent, delegate, run_workflow, subagent_*, update_session_information, ask_user_question, enter_plan_mode, exit_plan_mode, skill`，再追加非桥/非锁定的 `policy.disable`；`only` 时 `tools:[]`（不支持项返回 `UNSUPPORTED`，`disable` 在无工具表时无实际效果）。Kiro 官方语义（`https://kiro.dev/docs/custom-agents/configuration-reference.md`）：`tools:'*'` 允许全部内置与 MCP 工具，`excludedTools` 即使被 `tools` 允许也排除，`tools:[]` 不给任何工具；假 CLI 测试验证 9 项固定项、追加 `fs_write` 与请求工具表同步移除。
  - 公共桥动态更新（`acp/resources.ts:97-102,104-119,197-201`）：`ToolBridge.update()` 按当前 `resources.cosyeeTools` 和策略重算 `this.tools` 并 `service.update`；`inventory()`、`mcp()`、`plan()` 与 Pi `seen` 分支随之更新。由于 `resources/mcp.ts` 的 `tools/list` 在创建时快照固定（范围外只读，不能修改），`ToolBridge.handle` 在 `tools/list` 成功后用当前 `this.tools` 重写响应（Pi 保留 `exposure` 映射），使 configure 资源后 `inventory` 与 MCP `tools/list` 都反映当前策略；运行时仍按契约把 tools/skills/mcp 生效点标为 `next-start`，真实 CLI 进程需重启驱动更新原生工具表。conformance 的 `only`、按名禁用、`disableCategories:['edit']`、四引擎锁定断言及 `ephemeral` 携带 `tools.disable` 均以假 CLI 实际收到的启动参数/配置/协议工具表验证；真实 CLI 的模型请求工具定义、`--settings` 权限 schema 与 Kiro `excludedTools` 对全部内置/MCP 的隐藏范围仍未实测。
- **`skills`**：
  - 驱动只把 `mode:'on'` 的 Skill 写进系统提示；用户消息句首 `/name` 读取解析器提供的（含 `user-invocable-only`）`SKILL.md` 正文（上限 512 KiB，拒绝超长/不可读），`off` 由解析器排除。Pi 传 `--no-skills`。
  - CodeBuddy 保持支持：固定 deny 含 `Skill`、`SkillManage`、`REPL`（`codebuddy/protocol.ts:9-19`），且 initialize 的 `clientCapabilities` 不声明 `codebuddy.ai.toolModeSupport`（`acp/driver.ts:88-91`）。基于 2.191.3 源码：`renderToolDescriptionFromProduct`（line 4838，offset 15,349,366）只在 Skill 工具描述渲染目录；`renderSkillCatalogSection`（line 5229，offset 16,504,021）只由 REPL 工具参数描述调用（line 5225，offset 16,499,620）；`SkillManage` 类在 line 5072（`this.name` offset 15,837,030），`isEnabled` 读 `productFeatures.SkillManage ?? false`（offset 15,837,324），`handleList()`（offset 15,838,006）直接列出 product configuration 全部 skills、无三态过滤；其默认 cli agent 工具表含 `SkillManage`（line 7286 枚举 `SKILL_MANAGE=SkillManage`，offset 23,704,783），此前仅靠 `productFeatures.SkillManage=false` 关闭。Code Mode 需 initialize 的 `clientCapabilities._meta["codebuddy.ai"].toolModeSupport === true`（toolMode 默认 `cli`，读取约偏移 6,658,803）；`REPL` 加入固定 deny 后，CLI 默认与 Code Mode 两条技能目录路径均被隐藏。`SlashCommand`（line 5070）只执行 productManager.commands、不列技能；`ToolSearch` 只列工具，未见技能目录来源。
  - dsh 保持支持：默认 `acp` profile 只挂载 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-acp-app`（`dsh-official-bundles/src/bundles.ts` 的 `PROFILE_TEMPLATES.acp.bundles`）。`dsh-base/cordis.patch.yml:328-340` 的全部技能相关项是 `skill`、`skill-filesystem`、`tool-skill`、`upstream-skills`；`dsh/profile.ts:40-45,52-72` 已将四项全部加入禁用集合。`dsh-skill-office` 只在 `dsh-web-app:345-363` 与 `dsh-sdk-app:53-69` 挂载，`dsh-action-cards` 只在 `dsh-web-app:457-459` 与 `dsh-sdk-app:37-40` 挂载；`@deepseek-ai/dsh-experimental-badge-skill-bundle` 属 `OPTIONAL_BUNDLES` 不在任何默认模板，`dsh-skill-badge` README 也说明默认组合不含它。`dsh-tool-skill/README.md`：只有它负责向模型暴露 skill 工具、目录与 `/name`；`dsh-skill`/`dsh-upstream-skills` 自身无模型工具（upstream 在无注册者时不下载内容，保守仍禁用）。残余风险：用户自行在 profile 里添加的第三方技能插件不在默认组合保证范围内。
  - Kiro CLI 声明 `skills` 不可用（`disabledReason` 见上表），接口套件跳过依赖用例。
  - 假 CLI/conformance 验证三态与点名加载（CodeBuddy/dsh/Pi），Kiro 的禁用原因由单元测试断言并在套件跳过；真实 CLI 的原生 Skill 额外发现索引是否全部关闭未真实实测。
- **`mcp`**：Cosyee 工具经会话私有管道由 Pi 扩展或 ACP `stdio.mjs`（stdio MCP 桥接）调用 `ToolBridge`，不开放 TCP 固定端口、不把宿主凭据传给 CLI；`ToolBridge` 用 `createCosyeeMcp`、活动回合 `turnId`、`HostServices.callTool`，提问/计划卡片经同一管道；`ToolBridge.update` 与 `tools/list` 重写见上。外部 stdio MCP 由 `StdioRelay` 过滤 `tools/list` 与 `tools/call` 并记 inventory/state；非 stdio（http/sse）在 ACP 只有协商 `agentCapabilities.mcpCapabilities` 支持时才传，否则 `UNSUPPORTED`；Pi 写会话目录 `mcp.json` 或 `--no-mcp`。资源变更返回 `next-start`，运行时重启驱动后生效；conformance 的移除服务、白名单与 configure 重启验证通过。真实 CLI 对 HTTP/SSE、MCP 进程清理与热变更的最终行为待实测。
- **`system-prompt`**：
  - Pi：每次启动/重启/续接写新 `--append-system-prompt` 文件，随会话私有目录重建。
  - CodeBuddy：`codeBuddyArgs`（`codebuddy/protocol.ts:24-36`）在系统提示非空且 `length <= 24000` 时传 `--append-system-prompt <text>`；空提示不传；超过 `SYSTEM_PROMPT_ARG_LIMIT=24000` 时回退为用户消息 `<system-instructions>` 前缀并仅此时发 `PROMPT_PREFIX` 通知（`acp/driver.ts:64-67,112-115`，`acp/driver.ts` 的 `send` 只在该回退路径使用前缀并在发送后清空）。每次 `boot`（首次启动、load 续接、取消后重试重启、压缩后重建）都会重新传参。源码依据（2.191.3）：`--append-system-prompt <prompt> "Append additional content to the system prompt"` 约偏移 8,671,803；`collectSystemPromptOptions`（:2032，offset 11,655,059）只有 appendSystemPrompt 时也返回它；`buildSystemPromptAgentOverride`（:2032，offset 11,654,025/11,655,176/11,658,211）生成 appendInstructions；`appendInstructionsIfMissing`（:1449，声明 offset 约 8,093,875；导出映射 offset 8,092,471）追加进系统提示；单独看 `getCliSystemPromptOverride` 会误判（renderDefaultAgentInstructions 调用点 :1547，offset 约 8,339,842；定义 :1551）。24000 是保守值，低于 Windows 命令行约 32767 字符上限；超长边界与回退行为由驱动单测覆盖。
  - dsh：`patchArgs`（`dsh/profile.ts:74-112`）在系统提示非空时于会话私有目录写 `cosyee.system-prompt.mjs`（mode 0o600），导出 `name`、`inject = ['systemPrompt']`、`apply(ctx)` 调 `ctx.systemPrompt.section({ name:'cosyee:system-prompt', order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'), text: <JSON.stringify 字面量>, interpolate:false })`，并向普通 `--patch` 追加 `{ insert: [{ id:'cosyee-system-prompt', name: pathToFileURL(plugin).href }] }`；空文本不插插件；不改用户 profile。dsh 不再使用 `<system-instructions>` 用户消息前缀，`this.prefix` 只服务于 CodeBuddy 超长回退。每次 boot（启动/续接/压缩前临时进程/压缩后恢复进程）重写插件与补丁，临时 compact 补丁仍最后 push 以保持关闭时删除逻辑。源码依据：`cordis-plugin-loader/README.md` 的 Module resolution 接受 bare/relative/node: 内置/absolute URLs（Windows 盘符转 file URL），`cordis-plugin-loader/src/config/tree.ts:226-261` 对 drive-letter 路径转 `pathToFileURL` 后动态 import；`dsh-app-boot/src/compatibility-preflight.ts:39-40` 接受 `file:`/绝对/相对 specifier；`cordis-plugin-include/src/patch.ts` 支持 `--patch` 的 `{ insert: [{ id, name }] }`；`dsh-system-prompt/src/index.ts` 的 `PromptSection` 支持 `text` 与 `interpolate:false`，`getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') === 10200`；`dsh-mcp-client/src/server-context.ts` 有同 API 用法；`dsh-acp/src/index.ts:199-280` 的 newSession/resumeSession 不处理 `_meta` 系统提示。假 CLI 动态 import 生成插件并断言 `interpolate:false`、`{{model}}`/`{{未知}}` 原样保留、用户消息无前缀、压缩与续接重写；残余风险：`renderPrompt` 会对每个 section 文本做首尾 `.trim()` 再以 `\n\n` 连接（内部空白保留），未经真实 CLI 验证。
  - Kiro CLI：写进 `_meta.kiro.customAgents[]` 的 prompt（`kirocli/protocol.ts:25-44`），旧会话可读 `cosyee-session-prompts/<sid>.txt` 旁档；每次启动/续接重新生成 `_meta`。
  - `configure({systemPrompt})` 返回 `next-start`，运行时重启驱动后重新生成；conformance/驱动测试验证打开、续接、重启与实际文件/参数/协议一致。`dsh` 原文含 `{{...}}` 按字面量保留（`interpolate:false`）；真实 CLI 在 resume 后的实际提示行为待实测。
- **`models` / `effort`**：模型列表由驱动创建临时会话探测真实 CLI 配置（空资源、ephemeral），不缓存跨模块；切换走 `set_model`（CodeBuddy 续接后即使相同也重设）或 `session/set_config_option model`；强度走 Pi `set_thinking_level`、CodeBuddy `thought_level`、dsh `reasoning_effort`，按模型档位就近选择并在 `apply` 后读回实际值；Kiro CLI 不支持强度。假 CLI 实际协议/配置验证 conformance；真实模型列表/复合 ID/档位映射与 Kiro 模型 credits 倍率待实测。
- **`ask` / `plan`**：四引擎都通过 Cosyee 工具在会话私有管道上实现提问与计划审批（`AskUserQuestion`/`EnterPlanMode`/`ExitPlanMode`），保留原生工具隐藏路线：Pi 扩展 UI 请求按 id 自动取消；CodeBuddy 默认 deny 含 `AskUserQuestion/EnterPlanMode/ExitPlanMode`；dsh 禁用 `user-questions/plan-mode/goal` 等插件；Kiro CLI `excludedTools` 含对应工具。conformance 与驱动测试验证答复、`approve`/`revise`、`request.closed`、重复答复 `stale`，真实 `fake-pi` 扩展也走同一管道；真实 CLI 原生提问/计划报文未抓到，按能力表回退为 Cosyee 工具，原生工具是否在模型侧完全不可见仍需真实验收。
- **`usage`**：驱动发出的 `usage` 在活动回合内一律带 `turnId`（`Session.point`，`acp/session.ts:146-150`）；自发生成回合同样带自生成 `turnId`。空闲时手动 `compact()`（`acp/session.ts:146-150` 的 `this.turn` 未设置）发出的用量不带 `turnId`，这是已接受的边界，写入本页留待运行时按请求归属处理。Pi 读 `message_end` 的 token/cache/cost 与 `get_session_stats.contextUsage`（缺失时按最近用量估算并标估算）；CodeBuddy 按 `usage_update` 解析 token/cache/reasoning/credits，合并同一请求只带 cost 的后续帧并观察额度；dsh 实时 `usage_update` 发估算点，回合收尾按本轮开始时的日志偏移读取原生 JSONL/`.zstd` 精确用量（支持多帧 zstd、≤8 MiB、稳定 ID 覆盖，约 1.5 秒内轮询，读不到保留估算并提示）；Kiro CLI 从 `turn_completion.promptTurnSummaries` 累加 credits，token 分项为 `null`，上下文由 `context_usage` 百分比与 breakdown 估算窗口。conformance/驱动单测通过；真实 CLI 的迟到修正时点、单位与字段差异待实测。
- **`compact`**：Pi 调 `compact` RPC 带重点并等 `compaction_end`（120 秒超时）；CodeBuddy 发 `/compact` 并依据内部压缩帧/上下文回落判定；dsh 用兼容实现：关闭原进程释放 writer，临时降低阈值的补丁启动新进程 resume（系统提示插件随临时补丁重启一并重新生成），发 `ok` 触发，再恢复普通进程、重写系统提示插件并删除临时补丁（`focus` 返回 `UNSUPPORTED`，上下文不足返回 `INVALID_ARGUMENT`）；Kiro CLI 调 `_kiro/session/compact` 并等 `summarization_completed` 标记（5 秒等待）。conformance 与假 CLI 验证终态事件、重启顺序和临时文件清理；真实 CLI 的标记字段、计费与实际压缩效果待实测。
- **`accounts` / `adopt` / `migrate`**：登录目录按账号整体映射：Pi `PI_CODING_AGENT_DIR`（沙箱 `.pi/agent`）；CodeBuddy 假 home + `CODEBUDDY_CONFIG_DIR`，沙箱同时挂 `auth` 目录与 `.codebuddy`（创建），不复制单凭据文件、保留 `.workbuddy.lock` 与原子 rename 同目录；dsh `DSH_HOME`（沙箱 `.dsh`，启动时 mkdir `agents`，读 `cosyee-account.json` 取 API Key baseURL）；Kiro CLI `KIRO_HOME`、`KIRO_TEST_DB_PATH`（沙箱 `.kiro`，`homeSite` 挂载宿主账号 home），`loginId` 固定 `kiro:<id>`。宿主 `site()` 返回账号 home 本身（如 Kiro 账号根 `~/.cosyee/kirocli/<id>`，不是 `~/.kiro`）；`.pi/agent`、`.dsh`、`.kiro` 只作为沙箱 guest 路径在 `homeSite` 中出现。环境身份变量由 `unsetIdentity` 清掉；`migrateHistory` 只复制受信任根内历史（跳过锁文件、临时目录 + 原子替换、保留来源），Pi 支持 file/uuid 旧定位与提示旁档导入。真实跨 Windows/Linux 路径、沙箱挂载与共享登录态待虚拟机实测（macOS 未测）。
- **`quota` / `login` / `observeQuota`**：Pi 不声明 quota 并返回 `null`；CodeBuddy/dsh 经宿主注入的 `quota`/`observeQuota` 回调，Kiro CLI 经实例 `quota()`；都不在驱动内联网。`login` 只声明在能力表里，`EngineAdapter` 尚无统一 login 操作（同 B 组），登录仍由账号服务在对应账号位置完成，需主代理补契约入口。
- **`steer` / `rewind` / `fork` / `images`**：Pi 原生 `steer`（RPC `steer` + `steer.consumed`）、`rewind/fork`（`get_fork_messages` → `fork`/`clone` → `get_state` 取新 sessionFile/`switch_session`，返回 file 定位）、图片输入（文本 `@"png/jpeg/gif/webp"` 仅限项目内 + 结构化图片校验 ≤16 MiB/格式/base64，传 Pi RPC `images`）由 fake-pi 与 conformance 验证；不声明工作区文件回滚。三个 ACP 引擎不声明 `steer/rewind/fork/images`，图片在运行时和驱动均明确拒绝；真实 CLI 的 ACP 插话/回退/分叉/图片能力仍待实测。
- **`background` / `subagents`**：均未声明；`subagents` 调 `invoke('subagents','history')` 返回 `UNSUPPORTED`。CodeBuddy 固定 deny 另覆盖原生子代理/团队/Agent Home/出站 A2A 工具：`ListAgents`（line 5208，offset 16,393,339）、`InterruptAgent`（line 5208，offset 16,394,617）、`CreateColleague`（line 5169，offset 16,190,667）、`ManageColleague`（line 5171，offset 16,225,945）、`DeleteColleague`（line 5171，offset 16,221,969）、`ListColleagues`（line 5171，offset 16,206,879）、`MessageColleague`（line 5158，offset 16,118,465）、`CreateChannel`（line 5171，offset 16,197,526，描述含 kickoff 唤醒 teammate）、`ManageChannel`（line 5171，offset 16,214,655）、`SpeakInChannel`（line 5164，offset 16,137,892，`wakeAfterSpeech` offset 16,142,448）、`ChannelTasks`（line 5166，offset 16,168,999）、`A2AGetAgentCard`（line 5235，offset 16,640,310）、`A2AGetTask`（line 5236，offset 16,649,107）、`A2ASendMessage`（line 5261，offset 16,668,214）、`A2ACancelTask`（line 5261，offset 16,677,389）；枚举均在 line 7286。为通过原版接口套件，假 CLI 用 Pi 真实 `agent_start` 事件与 ACP 假通知 `cosyee/turn/start|end` 模拟引擎自发回合（`turn.start.startedBy:'engine'`、`messageIds:[]`、独立 `turnId`），不代表真实 CLI 后台任务生命周期已接；真实后台观测、停止与子代理历史读取列为待实测/未声明。

## 假 CLI 与测试

- `acp/fake.ts`：`FakeProcess`/`FakeCli` 用内存 `PassThrough` 模拟 Pi RPC 与 ACP/MCP 协议，只观察驱动实际收到的 argv、环境变量、启动配置、协议消息和私有管道 `tools/list`/`tools/call`，不反推策略对象；支持 gate、text、tool、question、plan、fail、crash、background（自发续轮）与 `fixture-mcp` 外部 stdio MCP；CodeBuddy 仅在 argv 有 `--settings` 时读取其 deny，并从 `--append-system-prompt` 取系统提示、按 `--tools ''` 隐藏内置而保留桥工具；dsh 读取 `--patch` 的 disabled 项，并动态 import `insert` 中 `file:` 插件（带 cache-busting 查询参数）按 `interpolate:false` 校验与组装系统提示；`callCosyee()` 供测试直接观察 MCP 响应。每例用 `os.tmpdir()` 下的 `engine-D-*` 临时目录，结束清理并抛出假进程错误；`conformance.test.ts` 另登记活跃 `FakeCli` 并用 `afterAll` 兜底清理动态 `ctx.skip()` 未走 `afterEach` 的目录（根因在原版 `conformance/suite.ts` 的 `beforeEach`/`afterEach` 与 Vitest skip 提前返回；范围外未改 `suite.ts`，建议其在 `afterAll` 兜底或调整 skip 路径）。
- 测试文件与结果：
  - `pi/driver.test.ts`：6 项（真实 `server/src/engine/pi/fake-pi.mjs` 跑生成扩展；加 FakeCli 提问/计划管道测试）。验证锁定写工具在 `disableCategories:['edit']` 下保留、思考/正文/工具进度帧、真实用量与上下文、计划审批门禁与限额分类、取消只收尾一次、旧 file/UUID 定位导入与 sandbox 挂载、扩展 UI 请求一律取消、原版 fake-pi 中计划模式/提问/审批经同一私有管道往返与 cosyee mcp 清单。
  - `acp/driver.test.ts`：45 项。在原有 36 项（dsh Node 版本边界、三引擎续接顺序与回放忽略、取消冷却与 CodeBuddy 重试、会话私有 settings 与 auth 挂载、CodeBuddyUsage/dsh 用量、dsh 压缩、Kiro 令牌/mode/credits、不可验证策略、四引擎提问/计划/后台自发回合、锁定与 only/unattended 断言）基础上新增 9 项：CodeBuddy 固定 deny 全量与 `--tools ''` 保留桥工具（并断言 initialize 无 `toolModeSupport`、deny 含 `Skill`/`SkillManage`/`REPL` 及子代理/Agent Home/A2A 工具）；CodeBuddy `--append-system-prompt` 正常/续接/空提示；CodeBuddy 超 24000 回退与恰好 24000 边界；Kiro `skills` disabledReason 与其余能力未禁用；Kiro 固定 9 项 + 追加 `fs_write` 的 `excludedTools` 与假 CLI 工具表；dsh 四项技能插件禁用与 only/未知项语义；dsh 系统提示会话私有 `file:` 插件、字面量 `{{...}}`、压缩与续接重写；configure 后 inventory 与 MCP `tools/list` 反映动态工具策略；`ACCOUNT_NOT_FOUND` 与 `ACCOUNT_UNAVAILABLE` 直接用例。
  - `acp/conformance.test.ts`：原版 `runEngineConformance` 经 `createHostTestRegistry` + 假 CLI + 假 demo Skill/MCP + `cosyeeTools`：Pi 41/41、CodeBuddy 41/41、dsh 41/41、Kiro CLI 40/41 并通过 1 项跳过（`policy/setPolicy 的 Skill 默认值可覆盖，手动模式只在点名时加载，关闭后不加载`），合计 163 通过、1 跳过；每引擎 3 个 CodeBuddy 取消冷却用例各约 3 秒，整套约 14–16 秒。
- 变异自证（均先备份原文件，变异后跑对应新测试记录失败，再用备份恢复并核对 SHA-256 与备份前一致）：CodeBuddy `--settings` 参数名改错；Kiro 删 `...excluded`；`ACCOUNT_NOT_FOUND` 改错误码；`ToolBridge.update` 改回启动工具列表；CodeBuddy 系统提示改回用户消息前缀；撤回 dsh 系统提示插件机制；去掉 Kiro `skills` 的 `disabledReason`；本轮追加删除 CodeBuddy 固定 deny 的 `SkillManage`（固定 deny 断言失败）。八项均已恢复。
- 运行命令与结果：
  - `cd F:/Cosyee-engine/server; npx vitest run src/engine/adapters/acp src/engine/adapters/pi src/engine/adapters/codebuddy src/engine/adapters/dsh src/engine/adapters/kirocli`（设置临时 `COSYEE_HOME` 与 `COSYEE_PORT=0`）→ 3 个测试文件，214 项通过、1 项跳过（215 项），连续 3 轮通过；接口套件四引擎无失败，仅 Kiro `skills` 1 项按上面原因跳过。
  - `cd F:/Cosyee-engine; npx tsc -p server/tsconfig.json --noEmit` → 退出码 0，server 类型检查（含本组）无诊断。
- 测试只用临时目录、假 CLI 与内存协议，不启动真实 CLI、不连真实账号、不写用户数据目录、不占用固定端口（仅会话私有命名管道/Unix 套接字）。

## 契约问题 / 缺口清单

1. **`KiroEndpoints` 按账号取 kiro.rs 地址尚未进契约（与 I 组协调）**：I 组已在 `server/src/egress/kiro.ts:13-23,172-206` 定义局部类型并在 `wiring/I.md` 第 1 条提议进入 `server/src/engine/contract.ts`：
   ```ts
   export interface KiroEndpoint {
     namespaceId: string | null;
     baseUrl: string;
     group: string;
     credentialId: number;
   }
   export interface KiroEndpoints {
     /** 仅在账号 AccountGate 占用期内使用；每次按当前位置刷新 */
     resolve(account: AccountRef): Promise<KiroEndpoint>;
   }
   ```
   语义：`resolve` 只在账号 `AccountGate` 占用期内调用，可能触发实例启动/Namespace `ensure`；地址与 credentialId 不得跨迁移或出口切换缓存，迁移进行中返回可重试 `CONFLICT`；不向驱动或前端返回凭据/URL；错误码 `ACCOUNT_UNAVAILABLE`（凭据缺失/损坏/分组不唯一）、`EGRESS_BLOCKED`（无节点/网关故障/出口断开）、`ENGINE_UNAVAILABLE`（池关闭/损坏/启停失败）、`CONFLICT`（交接中/另一写者占用）。
   D 组 `kirocli/index.ts:11-19` 目前用局部 `KiroInstances.forAccount(account): Promise<KiroEndpoint>` 把地址和该账号凭据操作合在一起：`apiKey()`、`accessToken({refreshBelowMs: 300000})`（返回 `{accessToken, expiresAt, profileArn?, authMethod:'social'|'IdC', provider}`，剩余不足 3 分钟拒绝 `AUTH_REQUIRED`）、`quota(): Promise<QuotaWindow[] | null>`；还需与 `KiroPool` 的 `baseUrl/credentialId` 对齐，并确保 `quota`/`accessToken`/`apiKey` 使用同一 `AccountGate` 占用期内解析的当前实例，不能只看账号 ID 读取旧配置。建议主代理在契约中把地址接口和这些账号操作（或一个绑定 `resolve` 结果的宿主服务接口）一起定稿；D 侧本地类型按契约定名迁移并为 `KiroEndpoint` 适配转换，不把地址存入驱动或长期配置。Kiro CLI 账号与 Claude 的 Kiro 账号共享 `loginId = kiro:<id>`，B 组桥接 CodeBuddy/Kiro 需按相同 ID 与出口绑定。
2. **`ToolPolicy` 锁定语义已与定案对齐（本轮解决）**：主代理定案为 `only → unattended → locked → disable/disableCategories`，锁定工具不可被 `disable`/`disableCategories` 关闭、`only` 白名单仍可排除、`unattended` 移除提问/计划类且不受 locked 豁免。E 组 `resources/tools.ts` 的共享 `toolAllowed` 已按此实现；D 组删除 `acp/resources.ts`、`acp/stdio.ts`、`pi/driver.ts` 的字面过滤，统一经 `acp/policy.ts:6-21` 调用共享 `toolAllowed` 并按引擎类型传入 `isLockedTool`；CodeBuddy `deny`、dsh 插件禁用、Kiro `excludedTools` 过滤均跳过桥工具与锁定项（`codebuddy/protocol.ts:24-36`、`dsh/profile.ts:52-72`、`kirocli/protocol.ts:33-42`）。驱动信任上游 `ResolvedResources` 的最终结果（包括 `unattended:true` 标记与 `ephemeral` 空 `only/Skill/MCP`），不另行强制 ephemeral；`DriverStart.unattended` 仅在直连驱动测试等上游未带标记时补 marker（`acp/policy.ts:7-10`）。原版接口套件已同步定案，四引擎全部通过（Kiro `skills` 因声明不可用按能力跳过）。
3. **`EngineUsage.turnId` 已增补（0072cd73）**：D 组所有驱动 `Session.point` 都会在活动回合（含自发回合）填入 `turnId` 并有测试；空闲手动压缩（`acp/session.ts:146-150`，`this.turn` 未设置）发出的 usage 不带 `turnId`。提醒 A1：`runtime/session.ts` 目前 `receive` 对 usage 仍用 `current.turn ?? current.lastTurn` 的 `turnId` 调 `store.usage`，跨回合迟到修正若要按驱动 `data.turnId` 归属，需要运行时消费该字段（本组不改契约与运行时）。
4. **`login` 能力无契约操作（同 B 组）**：四个适配器按能力表在 `capabilities` 中声明 `login`，但 `EngineAdapter` 没有 `login()`/`invoke('login')` 入口；当前登录仍由旧账号服务驱动并需按账号经 `Placement.fetch`/`spawn` 与 `AccountGate.exclusive` 完成。请主代理确定统一登录入口后再接。
5. **`dsh` 兼容压缩不支持 `focus`**：`compact({focus})` 对 dsh 返回 `UNSUPPORTED`（能力表目标是显式声明兼容实现语义；若要求必须转发重点，需要 dsh 侧可验证的原生压缩 RPC 或补丁参数，目前未证）。
6. **Kiro CLI 原生 Skill 发现无法关闭已确认为能力上限**：能力表 §4.1 要求先证明关闭额外发现或让模型不可见；Kiro 官方文档对自定义 agent 默认继承 skills 说法矛盾，`chat.disableInheritingDefaultResources` 是 CLI 全局/工作区设置，ACP `_meta` 无按会话入口，`excludedTools:['skill']` 只排除工具。现已在 `kirocli/index.ts:27-30` 为 `skills` 声明 `disabledReason`，接口套件跳过依赖用例，宿主应据此向用户展示不可用原因；若第 3 步实机发现可按会话关闭，再移除 `disabledReason` 并恢复完全支持。
7. **`Engine.mcp(scope)` 只返回驱动 inventory**：运行时 `LocalEngine.mcp` 不使用 E 解析器的 `mcp(r, seen)`（E.md 已提契约缺口），因此冷查询的服务状态/配置来源依赖驱动 `inventory().mcp`；D 组 Pi 已自行在 `bridge.seen` 中补 `cosyee` 服务条目，ACP `ToolBridge.inventory` 包含 `cosyee`、外部 stdio relay 和非 stdio MCP，但策略 `mcp.add/remove` 的配置来源信息仍需第 2 步由运行时合并 E 结果。
8. **ACP 自发回合的测试协议**：真实 ACP 规范没有后台任务触发回合的通用事件；`acp/driver.ts` 识别 `cosyee/turn/start`、`cosyee/turn/end` 仅用于假 CLI/引擎宿主模拟自发回合（`agent_start` 是 Pi 的真实 RPC 事件）。四个引擎均未声明 `background`，真实 CLI 后台续轮的触发事件待实测；若主代理不希望驱动保留该测试钩子，可把此行为限定在测试夹具或等真实协议证据后再替换。

## 未测项与验证边界

- 未运行任何真实 CLI、真实账号、登录流程、CodeBuddy 网关、dsh 余额 API、kiro.rs 实例、Provider 模型请求或代理故障演练；所有结论来自临时目录假 CLI/假 MCP、仓库协议文档、本机安装包源码（CodeBuddy 2.191.3 与 dsh 0.3.0-rc.3 及其依赖）与冻结契约测试。
- CodeBuddy 的 `--settings` deny 优先 allow、`--tools ''` 隐藏内置并保留 MCP、`--append-system-prompt` 正常追加、initialize 无 `toolModeSupport`、固定 deny 覆盖 `Skill`/`SkillManage`/`REPL` 及原生子代理/Agent Home/A2A 工具均基于 2.191.3 源码推导，未经真实 CLI 抓请求验证；24000 字符命令行上限是保守工程值（Windows 约 32767），超长回退行为未在真实 Windows 命令行验证；已按源码将 `REPL` 加入固定 deny，但真实 CLI 对 deny 后 Code Mode/REPL 隐藏及本轮新增工具的行为未实机抓包验证。
- dsh 的默认技能插件禁用集合与系统提示 `file:` 插件机制基于安装包源码/README 推导，未经真实 CLI 验证；`renderPrompt` 会 trim 每个 section 的首尾空白并以 `\n\n` 连接，内容中间空白与 `{{...}}` 字面量按 `interpolate:false` 保留；用户自定义 profile 中额外挂载的技能插件不在默认组合保证内；dsh 的 `--patch` insert 路径与 Node ESM 导入在 Windows/Linux 实机的行为待第 3 步确认。
- Kiro CLI `skills` 已声明不可用并跳过依赖接口用例，`excludedTools` 对原生工具/MCP 的实际隐藏范围、ACP `_meta` 是否支持按会话设置及官方文档矛盾仍待实机核验；`tools:[]` 与 `excludedTools` 的最终模型可见性未真实抓包。
- 真实模型侧工具表与 Skill 清单、Pi `--exclude-tools` 对写/执行工具的隐藏、原生提问/计划 ACP 报文与取消路径、MCP HTTP/SSE 传输与热变更、ACP 图片/steer/rewind/fork 支持、真实后台任务生命周期、dsh 压缩阈值/用量迟到与 writer 释放、Kiro 令牌/额度实例联动、真实用量字段与计费单位、Windows/Linux 跨系统账号目录挂载与锁共享均待第 2、3 步实机验证。
- `ToolBridge.handle` 的 `tools/list` 重写是为了弥补只读范围外 `resources/mcp.ts` 的启动快照；运行时对 CLI 的原生工具表更新仍按 `next-start` 重启驱动生效，MCP 客户端在进程内即时看到策略变化不等同于真实 CLI 已验证热更新。
- `hostCall` 的额度/令牌/签到实现、账号登录与删除事务、`Placement.fetch` 注入和 kiro.rs 实例池接线属于第 2 步宿主工作，本页仅提供接口和假实现测试。
