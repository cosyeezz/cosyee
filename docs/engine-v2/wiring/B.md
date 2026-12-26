# B Claude 接线

## 当前进度 / 剩余事项

- 第 1 步代码和测试已完成。主会话、委派走同一份驱动。假 CLI 单测 42 项通过（驱动 26、账号 7、历史 9），原版接口套件 40 项通过、1 项按能力跳过、0 项失败（跳过的是“未声明 subagents 时 invoke history 返回 UNSUPPORTED”，Claude 已声明 `subagents`）。锁定工具跳过 disable/disableCategories，only 仍可排除锁定工具（含 Cosyee SDK 锁定工具）；默认账号沙箱绑定回退为 `dir || CLAUDE_SECURESTORAGE_CONFIG_DIR || CLAUDE_CONFIG_DIR || home`（`accounts.ts:131`），普通会话在 `--settings` 下发 `skillOverrides`。本组类型检查 0 错。
- 已按 0072cd73 增补用量所属回合（含驱动自开回合），迟到修正只更新原请求，最多保留最近 256 条归属。压缩钩子已把宿主提醒接回 CLI：自动压缩前向宿主取清单，有则暂缓一次并在下次 `UserPromptSubmit`/`PostToolUse` 注入；压缩后 `SessionStart(compact)` 带 `additionalContext` 返回；宿主失败时放行或空响应。复测驱动 26 项、账号 7 项、历史 9 项通过，原版接口套件 40 项通过、1 项跳过，本组类型检查 0 错，esbuild 驱动打包通过且仅依赖 Node 内置模块。
- 第 2 步由宿主接入账号服务、固定账号网关、持久化消息元数据与旧绑定，H 组接入沙箱挂载和 CLI。真实 CLI、真实账号、网关和虚拟机未连测。只在 B 组目录实现，保留现有生产入口。

## 替换入口与生命周期

| 原入口 | 第 2 步接法 |
| --- | --- |
| `server/src/claude/manager.ts` 的 `buildRunner`、`server/src/claude/runner.ts` 的 `Runner` | 宿主从 `server/src/engine/adapters/claude/index.ts` 引入 `createClaudeAdapter(options)`，向运行时注册一次。主会话、模型、额度、工具目录均走注册表。 |
| `server/src/delegate/claudeBackend.ts` 的 `ClaudeBackend` 与委派独立压缩进程 | F 组经相同注册表打开 `kind: 'delegate'`，传入角色、资源策略和是否无人答复。没有显式账号时按委派默认账号选。 |
| `server/src/accounts/subagent-space.ts` 中复制及回写 Claude 凭据的路径 | 新会话直接用账号的 `site`。旧委派历史仍可导入。切完调用方后删除凭据副本相关逻辑，保留旧历史定位和其他引擎需要的部分。 |
| 原生记录查询、冷认领、换号、分叉 | A1 调用 `nativeHistory`、`adopt`、`migrate`。驱动用 `HostServices.call('fork', …)` 回到宿主 `hostCall`，新记录保留源会话 ID 链，锚点消息不包含在新记录中。 |

切完主会话和委派后，可移除旧 Runner 进程管理、双向协议分发和委派重复实现。保留通用控制请求跟踪器、转写解析与现有账号服务。队列、投递幂等、游标、持久化、交接及换号事务归运行时。驱动提供插话、撤回、审批和原生回退。回退需锚点，不回滚工作区。

驱动先关未答卡片和工具调用，再收束压缩及回合，最后发 `exit`。压缩先等旧进程退出，再开专用进程发送 `/compact`，收到边界和成功结果才认定完成，恢复普通进程后释放队列。每轮只发一次 `turn.end`。普通关闭中断当前轮，排空关闭等本轮结束。运行时切换账号或运行位置前必须等待关闭完成。

## 宿主组装

- `machine` 用当前机器 ID。将账号服务按 `accounts.ts` 的 `ClaudeAccounts` 注入 `accounts`，将变更订阅接到 `watchAccounts`。`baseHome` 缺省使用原始 Claude 根目录。显式指定的账号不可用时返回错误。宿主保留原账号目录、分组模型和 API 环境规则。
- `version()` 由组件服务返回宿主 CLI 的三段版本号，`guestInstall()` 按该版本安装 `@anthropic-ai/claude-code`。H 组仅打包 `driver.ts` 的异步 `createDriver(ctx)`。优先使用 `ctx.cli`，否则依次查环境覆盖、PATH 和用户安装目录。Windows 下 npm 批处理入口解析到同级包的 `cli.js`，不通过 shell 转发。非标准批处理覆盖需改为可执行文件。
- `placement: () => placement` 提供当前运行位置。宿主账号服务在账号闸门内调用适配器局部方法 `login(id, signal)`，经 `Placement.spawn` 返回进程，服务负责交互、等待退出和刷新账号。API 账号在来源处登录。契约有 `login` 能力但 `EngineAdapter` 尚无对应操作，需主代理确定统一入口。
- S2 将整个登录目录读写绑定到 `/storage`，由 `CLAUDE_SECURESTORAGE_CONFIG_DIR` 指向它。默认账号没有独立目录时，绑定源为 `dir || CLAUDE_SECURESTORAGE_CONFIG_DIR || CLAUDE_CONFIG_DIR || home`（`accounts.ts:131`）：账号目录 → 外部 `CLAUDE_SECURESTORAGE_CONFIG_DIR` → `CLAUDE_CONFIG_DIR` → 默认 home，空串按未设置；与旧 `credStorageDirFor`（`server/src/claude/bin.ts:58-59`）的差异是旧实现用 `!== undefined` 判断 `CLAUDE_SECURESTORAGE_CONFIG_DIR`，空串会直接返回空串，新实现用 `||`。另有账号仍绑定各自目录，宿主机侧环境规则不变。临时 `CLAUDE_CONFIG_DIR` 为 `/home/self/.claude`，首次启动仅排他创建引导标记。H 组按 `projectMounts` 追加共享 `projects/<宿主 cwd 编码>` 到临时配置下的 `projects/<客体 cwd 编码>`，转发 `site.loopback` 中的端口。`toHost` 注入反向路径映射，供冷认领和分叉使用。macOS 沙箱抛 `UNSUPPORTED`，提示“macOS 的 Claude 暂只支持直连”。
- `legacy(id)` 应从旧的账号绑定、会话配置和委派记录返回原账号 ID、宿主 cwd、kind、模型、强度和标题。优先提供原始绑定，避免已禁用账号被旧选择逻辑改为默认账号。旧委派需指定 `kind: 'delegate'` 和账号 ID，找不到共享记录时只导入独立目录中的会话 JSONL。原文件保留。换号验证目标账号的 projects 与共享根指向同一处，失败不修改源。分页复用同版本活动分支，缓存最多 8 份、估算共 32 MiB，超限不驻留。

### 固定账号的桥接

宿主提供 `bindBridge({ claude, upstream, fetch })`，按绑定注册或更新专用路由，返回带端口的 HTTP 回环地址，主机名限定为 `127.0.0.1`。没有绑定入口时返回 `EGRESS_BLOCKED`。网关需要随账号移除和服务关闭释放路由。

- CodeBuddy 的上游是 `codebuddy` 加配置中的 `accountId`。将鉴权后的上游请求和模型列表都交给注入的 `fetch`，它只调用该账号的 `Placement.fetch`。指定账号失败直接返回。现有 `server/src/codebuddy/gateway.ts` 的候选池会换号，不能直接复用这条选择逻辑。公共路由可以保留原有行为。
- Kiro 交给 D 组同 ID 的 `kirocli` 账号，登录态标识为 `kiro:<id>`。宿主需将此绑定连到对应实例，出站同样只经给定的 `fetch`。本组验证了绑定回调及失败路径，未修改两个网关。

### 历史元数据契约缺口

`DriverMessage` 没有用户消息的 `meta`，Claude JSONL 也不保存它。A1 已在 fe6d86d4 按 messageId 合并 Store 中的用户 meta（`server/src/engine/runtime/session.ts:448-463` 的 `mergeNativeMeta`，`history()` 在 436-446 调用），本组局部 `messageMeta(native, ids)` 接线时可删。仍成立的是 `DriverMessage` 无 `meta`；分叉后原生 ID 与运行时会话 ID 可能不同，需要维护映射。

接口用例从公开事件流的 `cosyee_user` 帧读取元数据来模拟宿主查询。事件缓冲有保留期限，生产环境需要持久化来源。这个回调只补历史，不把元数据发送给模型。

## 契约问题清单

1. `DriverMessage` 没有 `meta`，Claude JSONL 也不保存；A1 已在 fe6d86d4 按 messageId 从 Store 合并用户 meta（`runtime/session.ts:448-463` 的 `mergeNativeMeta`），本组局部 `ClaudeOptions.messageMeta(native, ids)` 接线时可删；生产环境仍需宿主持久化元数据并按原生会话/消息 ID 对齐，分叉后还要维护 ID 映射。
2. 能力声明包含 `login`，但 `EngineAdapter` 尚未定义统一登录操作。本组局部提供 `createClaudeAdapter(...).login(id, signal)`，宿主账号服务需直接调用它，等待主代理确定统一入口。
3. `EngineUsage.turnId` 已由驱动在 `usage.data.turnId` 中填写（含跨回合迟到修正保留原回合）；A1 运行时 `session.ts` 的 `usage` 分支与 `events.ts` 的事件信封尚未消费 `data.turnId`，跨回合归属问题 A1 修复中。
4. 压缩前后提醒通过本组局部 `hostCall` 操作 `compactContext`（`{ phase: 'before' | 'after', planMode }`）回调宿主，契约没有通用的压缩上下文提醒操作；第 2 步宿主需在 `hostCall` 中实现该操作，并保证返回文本只进入 CLI 上下文、不记录敏感信息。
5. `ResolvedResources.skills` 不含已关闭 Skill（`resources/index.ts:201-206` 过滤掉 `off`），`skillOverrides` 无法显式下发 `off`；手动压缩进程不带 `--disable-slash-commands`，关闭的项目 Skill 会被 CLI 按缺省 `on` 发现（见下文未决风险）。建议给 `ResolvedResources` 增加可选关闭 Skill 名单（例如 `disabledSkills?: { id: string; name: string }[]`，由解析器填入所有 `mode: 'off'` 项；或保留完整 `skillOverrides` 映射），驱动把全部关闭名以 `"off"` 写入 `--settings.skillOverrides`，覆盖压缩进程及其他不带该开关的启动路径。本组未改契约，待主代理决定。

## E 组资源与模型请求

驱动仅接收 `ResolvedResources` 和 `HostServices`。E 组提供按运行位置映射的目录、最终系统提示、MCP 服务和工具定义。内置工具用 `--tools` 和禁用列表筛选。外部服务通过 `--strict-mcp-config` 加临时配置传入，按需查 `mcp_status` 并回读上下文校验白名单。SDK 服务 `cosyee` 走原有双向 JSON-RPC，本组处理协议帧和取消，调用 `HostServices.callTool`。按共同规则 3 不直接引用 E 组实现。`ResolvedResources` 视为最终结果，驱动不自行强制 `ephemeral`；临时会话的工具、Skill、MCP 是否关闭由上游解析器决定，保持现状。

普通会话传 `--disable-slash-commands`。官方 CLI 参考写明该参数为“Disable all skills and commands for this session”（https://code.claude.com/docs/en/cli-reference#cli-flags），关闭本次会话的全部 Skill 与命令（含磁盘发现和 Skill/斜杠入口）；CHANGELOG 2.0.60 新增“Added --disable-slash-commands CLI flag to disable all slash commands”，2.1.304 修正帮助文案“Fixed `claude --help` text for `--tools`, `--resume`, `--debug`, `--json-schema`, `--disable-slash-commands`, `--system-prompt-snapshot` and `claude update` to match actual behavior”（https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md）。并按旧主会话做法在 `--settings.skillOverrides` 中下发 `ResolvedResources.skills` 的 `on` / `user-invocable-only` 映射。官方文档写明 `skillOverrides` 取值为 `on`、`name-only`、`user-invocable-only`、`off`，缺省按 `on`，`off` 对模型和 `/` 隐藏，设置优先级为 managed > 命令行（`--settings`）> project local > project > user，marketplace 安装的插件 Skill 不受 `skillOverrides` 影响（https://code.claude.com/docs/en/skills#override-skill-visibility-from-settings、https://code.claude.com/docs/en/settings#settings-precedence）。文档未逐字说明该 flag 与 `skillOverrides` 的叠加顺序；按“关闭本次会话全部 Skill 与命令”的语义，普通会话下 `on` 不会重新打开磁盘发现。开启项由本适配器注入：仅把开启项加入系统提示，仅对用户消息展开解析器允许的点名项，手动项不出现在自动清单。Skill 脚本通过 `HostServices.api` 获取会话级环境。系统提示在启动、恢复、重建时重新传入。热收紧工具时立即按新策略拒绝执行，工具表、Skill、MCP、系统提示返回 `next-start`，运行时应在空闲时重建。CLI 返回的模型和强度设置按下一轮生效处理。

**未决风险：手动压缩进程仍可能发现关闭的 Skill。** 手动压缩换进程时 `session.ts:572-591` 的 `replace(true)` → `open(true)` → `launch(..., compact=true)` 不带 `--disable-slash-commands`（`cli.ts:63`，为了让 `/compact` 斜杠命令可用；`driver.test.ts:156` 固定普通/压缩/恢复三进程该参数为 `[true, false, true]`）。该压缩进程会按普通 CLI 启动从磁盘发现 Skill，而契约的 `ResolvedResources.skills` 不含 `off` 项（`resources/index.ts:201-206`），`cli.ts:73-76` 下发的 `skillOverrides` 只有开启项；按官方文档缺省按 `on`，所以项目目录中的 `.claude/skills`（以及子目录 `.claude/skills`、`.claude/commands`、项目内技能插件和沙箱内可同步/发现的同名 Skill）里已关闭的 Skill 在该进程可能被当作 `on` 发现。按文档 Skill 发现位置为 enterprise 托管设置目录、personal `~/.claude/skills`（受 `CLAUDE_CONFIG_DIR` 重定向）、project `.claude/skills`、nested `<subdir>/.claude/skills`、`--add-dir` 目录、plugin `<plugin>/skills` 和 claude.ai 同步 Skill（https://code.claude.com/docs/en/skills#where-skills-live；`CLAUDE_CONFIG_DIR` 重定向 personal 设置/历史/插件见 https://code.claude.com/docs/en/claude-directory#directory-locations 与 https://code.claude.com/docs/en/settings）。本适配器沙箱的 `CLAUDE_CONFIG_DIR` 是虚拟机本地临时目录 `/home/self/.claude`，宿主 `~/.claude` 只把凭据目录挂到 `/storage`（`CLAUDE_SECURESTORAGE_CONFIG_DIR`），personal `skills/` 与 `plugins/` 不在沙箱里；但项目目录挂载进来，项目 `.claude/skills`、嵌套 `.claude/skills`、`.claude/commands` 和项目设置文件可见，是上述风险的具体来源；`--disable-slash-commands` 只覆盖普通会话和自动压缩所在进程。压缩请求是否实际把 Skill 清单送入模型无法在本环境验证。建议按契约问题清单第 5 条补关闭 Skill 名单并在 `--settings.skillOverrides` 下发 `off`。

## 能力和验证边界

与 `capabilities.md` §2.1 一致，共 20 项，版本均为 1。

- 必备 9 项为 `session`、`queue`、`tools`、`skills`、`mcp`、`system-prompt`、`models`、`accounts`、`usage`。
- 可选 11 项为 `steer`、`rewind`、`fork`、`compact`、`images`、`ask`、`plan`、`effort`、`quota`、`login`、`subagents`。保留原生后台任务观察和自动续轮，停止操作尚未确认，不声明 `background`。额度只按 CLI 的 `get_usage` 结果上报，无窗口返回未知。

在独立临时目录中使用假进程，模型请求取自 CLI 收到的启动参数、配置文件与 stdin。驱动 26 项、账号 7 项、历史 9 项（共 42 项）。接口夹具仅经 `createHostTestRegistry` 跑原版 `runEngineConformance`，40 项通过、1 项跳过、0 项失败；跳过的是仅适用于未声明 `subagents` 引擎的拒绝用例，原生子代理两种关联由历史单测覆盖。真实版本的控制请求、工具实际可见性、`skillOverrides` 与 `--disable-slash-commands` 对 Skill 的关闭边界（含手动压缩进程未决风险）、额度、账号登录、网关和沙箱挂载需第 2 步另行联调。

## 目录外 import 清单

下表逐项列出目录外模块。同一模块在各层重复使用时分别列出。

| 范围 | 模块 | 第 2 步 |
| --- | --- | --- |
| 驱动 | `@cosyee/shared`、`../../contract.js`、`../../../engine/adapters/claude/control.js`、`node:fs/promises`、`node:os`、`node:path`、`node:readline` | 全部保留。仅引用控制协议跟踪器，不打包旧 Runner。 |
| 宿主 | `@cosyee/shared`、`../../contract.js`、`../../../accounts/api-config.js`、`../../../paths.js`、`../../../transcript.js`、`node:fs`、`node:fs/promises`、`node:path`、`node:readline` | 全部保留。旧委派记录导入完毕后可单独去掉 `subagentAccountDir` 符号。 |
| 假 CLI 与测试 | `vitest`、`@cosyee/shared`、`../../contract.js`、`../../conformance/fixture.js`、`../../conformance/suite.js`、`../../runtime/testing.js`、`../../../paths.js`、`node:events`、`node:stream`、`node:fs`、`node:fs/promises`、`node:os`、`node:path` | 全部保留在测试内，不进入生产包。 |
