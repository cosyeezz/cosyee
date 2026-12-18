# C 组接线

## 当前进度 / 剩余事项

- 驱动与宿主入口已接通。本组测试 **41 项全通过**（Codex driver 24 + Codex rpc 2 + Agy driver 15）；`COSYEE_ENGINE_CONFORMANCE=1` 下原版接口套件与驱动测试共 **123 项：121 通过 / 2 跳过 / 0 失败**：
  - Codex：67/67 通过（41 接口套件 + 24 驱动 + 2 rpc）。
  - Agy：56 项中 54 通过、2 跳过（41 接口套件 + 15 驱动）。跳过的是 `ToolPolicy ...` 与 `unattended ...`，原因均为 `tools 不可用：ACP 只能传整服 MCP 与系统提示词，无法从模型工具表移除或按名裁剪原生工具`；`tools/skills/mcp`、`ephemeral` 等其余用例已通过。
- 类型检查：`npx tsc -p server/tsconfig.json --noEmit` 当前 0 诊断（C 组与其他组均无输出）。
- 已完成独立验收 8 项缺陷整改：锁定桥工具改用共享 `isLockedTool/toolAllowed`；Agy 原生工具只按共享锁定表标 `locked`；Agy 能力声明为 `tools` 带 `disabledReason`；Codex `apply_patch` 无法隐藏时如实报 `visible:true` 与原因；Codex/Agy 迟到用量按原回合填 `EngineUsage.turnId` 不丢弃；Agy 外部 MCP 校验收紧到合法配置/整服策略；`Rpc.call` 的 `onSettle` 异常终结对应请求不悬空；`unattended` 驱动从 `resources.tools.unattended` 优先读取并兼容 `DriverStart.unattended`。
- 已完成 `EngineUsage.turnId`：`Session.usage` 在普通回合、压缩回合与驱动自发回合都填所属运行时 turnId（迟到修正归原回合），并有 Codex/Agy 驱动测试断言。
- Agy 后台自发续轮已按原版套件语义处理：空闲时收到实质 `session/update` 开启 `startedBy: 'engine'`、`messageIds: []` 的独立回合，40ms 空闲后收尾；迟到 `usage_update` 不误开回合。另修正 Agy prompt 响应与下一行 update 的微任务乱序（`Rpc.call` 可同步 settle），避免后台首段输出被并入上一回合。
- 剩余：接入真实宿主和真实 CLI 验证，见文末“未测项”；第 2 步旧入口迁移和真实账号/沙箱登录转发需由接线方验收。Agy 是否允许用于委派、自动化和一问一答，以及是否在执行时硬拦截提问/计划/写入类调用，待用户决定，本组未新增执行时拦截。

## 驱动与宿主结构

- 公共层：`server/src/engine/adapters/codex/common/`。
  - `rpc.ts`：stdio JSON-RPC/ACP 传输、进程环境清理、槽位、超时；`call` 可选同步 settle 回调，用于保持 Agy 响应与随后 update 的顺序，`onSettle` 抛异常只让对应请求以错误结束。
  - `session.ts`：会话公共状态机（turn、frame、compaction、watch、usage、inventory、configure、close）；实现契约 `DriverSession`。
  - `resources.ts`：工具目录与校验（共享锁定表/toolAllowed、`only` 原生隐藏判定、外部 MCP 校验）、桥接 127.0.0.1 HTTP MCP、Agy hook HTTP 入口、提问/计划卡片、Skill 展开、图片处理；`effectivePolicy/isUnattended` 统一读取 `resources.tools.unattended` 与 `DriverStart.unattended`。
  - `frames.ts`、`items.ts`：Codex/Agy 原生事件转统一渲染帧、工具输入归一化。
  - `host.ts`：Codex/Agy 共用的 `EngineAdapter` 宿主入口（账号、目录、能力、默认账号、guestInstall、hostCall、adopt、migrate、spawnLogin）；Agy 的 `tools` 能力带 `disabledReason`。
  - `conformance.ts`、`fixture.ts`：原版接口套件内存假 CLI 驱动测试夹具；`fixture.ts` 使用仓库现有假 CLI 脚本。
- Codex：`codex/driver.ts` 负责 `thread/start|resume`、分页模型、轮次、steer、压缩、回退/分叉、审批与提问、usage 差分、`only` 的原生工具隐藏配置；`codex/pool.ts` 管理普通聊天下专用进程、委派/文本池复用、12 槽、TTL 与额度推送；`codex/index.ts` 为宿主适配器工厂。
- Agy：`agy/driver.ts` 负责 ACP 会话、模型变体映射、并发 prompt 插话、模型未就绪重试（`retryMs` 延迟重放当前回合，委派首次重试先 `session/load` 重载会话，`agy/driver.ts:268-286,299-314`）、权限/elicitation、上下文和用量分摊、空闲自发回合；`agy/protocol.ts` 负责启动、`session/new|load`、模型目录、额度日志端口查询和响应错误识别；`agy/hooks.ts` 安装主 hook/委派工具守卫并登记会话；`agy/usage.ts` 做 `usage_update` 去重与分摊；`agy/index.ts` 为宿主适配器工厂。
- 资源边界：驱动只接收 `DriverStart.resources`/`DriverContext`，不加载宿主 `resources/index.ts` 或旧 `engine/kit`；反向工具调用走 `HostServices.callTool`，账号目录由宿主 `AccountSite` 提供。桥对外 URL 含随机路径，未写入日志或输出。

## 旧入口 → 新入口

| 旧实现 | 新入口 | 保留行为与分工 |
| --- | --- | --- |
| `engine/codex/index.ts`、`engine/codex/events.ts`、`engine/codex/history.ts`、`delegate/codexAppServer.ts`、`delegate/usage/codexUsage.ts` | `adapters/codex/driver.ts`、`pool.ts`、`items.ts`、`common/{session,rpc,resources,frames}.ts`、`host.ts`、`index.ts` | 线程启动/续接、分页模型与缓存、进程/线程租约、steer、回退/分叉、压缩重点与边界、审批/提问/计划、MCP 桥与外部 MCP 配置、usage 差分、额度更新；宿主卡片、会话持久化、委派路由仍在上层。 |
| `engine/agy/index.ts`、`engine/agy/acp.ts`、`engine/agy/turn.ts`、`engine/agy/hookCli.ts`、`delegate/agyAcp.ts`、`delegate/acpPool.ts`（Agy 部分）、`delegate/usage/agyUsage.ts` | `adapters/agy/driver.ts`、`protocol.ts`、`hooks.ts`、`usage.ts`、`index.ts`，共用 `adapters/codex/common/` | ACP 启动与能力声明、`session/new|load` 提示追加、独立 hook 与提醒、并发 prompt/steer、模型档位变体、M437 重试与一次重载、委派白名单/12 槽、用量分摊、额度查询改走在线/短探针日志端口（不再复制令牌临时目录）。 |
| `accounts/codex-env.ts`、`accounts/agy-env.ts`、`delegate/migrate/{codex,agy}.ts`、`paths.ts` 的账号根 | `common/host.ts`、`codex/index.ts`、`agy/index.ts` | 宿主只传账号引用、目录和 CLI 位置；账号环境、目录映射、旧会话采纳和原生迁移仍在宿主侧复用旧实现，等迁移完成后可替换为独立模块。 |
| `shared/src/lockedTools.ts`（仓库根）、`engine/resources/tools.ts` 的 `toolAllowed` | `common/resources.ts` 的共享锁定/策略调用 | 驱动统一使用共享 `isLockedTool/canonicalCosyeeToolName` 与 E 组 `toolAllowed`：顺序 `only → unattended → locked → disable/disableCategories`；无法从模型请求移除的项标 `locked` 或返回 `UNSUPPORTED`。 |

## 目录外 import 与第 2 步去留

| 来源 | 使用文件 | 去留 |
| --- | --- | --- |
| `@cosyee/shared` | 驱动、协议、用量、宿主、测试 | 保留契约类型、渲染/工具/用量常量、锁定表。 |
| `server/src/engine/contract.ts`（相对 `../../contract.js`、`../../../contract.js`） | 全部驱动与公共层 | 保留分层契约及 `fault`/类型。 |
| `server/src/delegate/codexProtocol.ts` | `codex/driver.ts`、`pool.ts` | 保留到协议常量/分页解析迁入 engine 层；第 2 步删除旧 delegate 前先搬走 `MIN_CODEX_VERSION`、`parseModelPage`、`versionLess`、`N/SR`。 |
| `server/src/paths.ts` | `codex/index.ts`、`agy/index.ts` | 保留账号根路径函数；第 2 步若账号层重命名再同步。 |
| `server/src/delegate/migrate/{codex,agy}.ts` | `codex/index.ts`、`agy/index.ts` | 旧原生会话跨账号迁移，保留到旧数据兼容验证结束；需要与旧数据迁移一起删除。 |
| `server/src/engine/conformance/suite.ts`、`server/src/engine/conformance/fixture.ts`、`server/src/engine/runtime/testing.ts` | `codex/common/conformance.ts`、`driver.test.ts` | 仅测试；第 2 步保留验收夹具。 |
| `server/src/engine/codex/fake-app-server.mjs`、`server/src/engine/agy/fake.mjs` | `codex/common/fixture.ts`（URL 指向） | 旧假 CLITest 资产暂未移动，避免影响旧测试；第 2 步若删除旧 engine 目录需一并复制到适配器测试目录。 |
| `server/src/engine/resources/tools.ts`（仅纯策略函数 `toolAllowed`/`EffectiveToolPolicy`） | `codex/common/resources.ts`、`codex/driver.ts`、`agy/driver.ts` | 不引入宿主解析器 `resources/index.ts`、目录/Skill/MCP 实现；只共享工具策略纯函数，避免 E、C 两套语义漂移。 |
| `shared/src/lockedTools.ts` | `codex/common/resources.ts`、`common/host.ts`（经 `@cosyee/shared` 导出） | 共享锁定/固定内置/宿主封禁表与 `isLockedTool`/`canonicalCosyeeToolName`，四引擎统一。 |
| 测试依赖 `vitest`、`node:child_process/fs/promises/os/path/readline/stream/url`、`node:http/events/crypto` | 适配器及测试 | 保留。 |

## 能力表一致性

- 宿主声明能力：`REQUIRED_CAPS` + `steer/fork/compact/images/ask/plan/effort/quota/login`，Codex 另声明 `rewind`；Agy 不声明 `rewind`，两者都不声明 `subagents/background`。Agy 的 `tools` 带 `disabledReason: ACP 只能传整服 MCP 与系统提示词，无法从模型工具表移除或按名裁剪原生工具`；`mcp/skills/ask/plan` 照常声明（整服 MCP 开关、宿主 Skill、交互式 elicitation 提问和计划切换可用）。
- Codex：
  - `tools`：E 目录/共享锁定规则标出 `exec_command/write_stdin/apply_patch/web_search/view_image` 等原生项；`disable/disableCategories` 不关闭 locked；`only` 可系统级排除 locked，驱动在 `configFor` 用 `features.shell_tool=false`、`features.view_image=false`、`web_search='disabled'`、`features.multi_agent_v2.disable_native_tools=true` 隐藏对应原生工具，并在 live `inventory` 把被 `only` 排除的原生项标 `visible:false`。`apply_patch` 没有独立启动开关，无法隐藏时如实报 `visible:true` 且 locked 原因写明无法移除（`codexNativeHidden` 始终不把它当已隐藏）。真实 CLI 是否逐项隐藏需实测（`capabilities.md` 2.2 / 实机表仍列待验）。
  - `ask/plan`：启动参数关闭原生 `tools.experimental_request_user_input.enabled` 和 `features.multi_agent`；提问/计划通过 Cosyee 桥 `AskUserQuestion/ExitPlanMode`，`unattended` 由桥裁剪（同时认 `resources.tools.unattended` 与 `DriverStart.unattended`），`turn/start` 的 `approvalPolicy` 也按有效 unattended 置 `never`。原生 `request_user_input` 默认不可见已有旧参数证据，真实 CLI 仍需实机抓取工具表。
  - `background`：未声明原生后台任务可观察/停止；但驱动处理了 Codex 通知里的引擎自发回合（`turn/started` 新 turnId）与原版套件语义。
  - `mcp`：外部 MCP 配置在 `thread/start|resume` 生成 `mcp_servers`；`configFor` 按 `only` 生成 `enabled_tools`、按名 `disable` 生成 `disabled_tools`，`disableCategories` 含 `other` 时把该外部服务置 `enabled:false`（外部 MCP 工具类别为 `other`）；校验拒绝畸形配置、非法服务名、占用 `cosyee`、未知传输与 Codex 不支持的 SSE（`codex/common/resources.ts:150-195`）；热 `configure` 只更新桥/调用权限，外部工具实际从模型表移除需重建进程，属“下次启动”边界。
- Agy：
  - `tools`：原生工具目录只按共享锁定表把核心/固定内置项（`read_file/write_file/edit_file/run_command/search_web`、`ask_question`、`schedule`、`update_steps` 等）标 `locked`，宿主封禁项（`invoke_subagent`/`enter_plan_mode` 等）不标 `locked`；桥工具按共享 `toolAllowed` 裁剪（锁定桥工具不受 `disable/disableCategories` 影响，`only` 可排除，`unattended` 移除 ask/plan 类）。非 ephemeral 的 `only` 和 `unattended` 要求移除锁定原生工具时在 `validate`/`start` 明确抛 `UNSUPPORTED`（不拿 PreToolUse hook 冒充模型不可见）；`unattended` 同时认 `resources.tools.unattended` 与 `DriverStart.unattended`。`ephemeral` 启动时传入 `_textOnly=true` 跳过原生 `only` 拒绝（`resources.ts:156`、`agy/driver.ts:522-524`），因此可在 `tools` 能力不可用时可运行（`agy/driver.test.ts:213-222` 期望可运行且桥不暴露工具）。能力声明 `tools` 因协议无法从模型工具表隐藏原生工具而带 `disabledReason`。`agy/hooks.ts` 现有执行时拦截保留不改：安装主 hook 与委派白名单守卫，PreInvocation 注入提醒、PreToolUse 经桥做权限/计划/宿主封禁检查、PostToolUse 回收搜索反馈，委派默认只放行 `read_file/write_file/edit_file/run_command/search_web`；这些都只在执行时 gate，不改变模型工具表。
  - 外部 MCP：只接受合法配置（非空安全服务名、未占用 `cosyee`、stdio 命令/参数/环境变量或 http|sse 地址/请求头类型正确），整服经 ACP `mcpServers` 传入；只有挂了外部 MCP（`resources.mcp` 非空）时，`only`、`disableCategories` 或 `disable` 中指向该服务工具的项才抛 `UNSUPPORTED` 并说明原因（`codex/common/resources.ts:150-195`）；未挂外部 MCP 时不会进入该拒绝分支。`disable` 匹配用 `canonicalCosyeeToolName` 归一化，但对非 `cosyee` 服务的 `mcp__<name>__<tool>` 该函数是恒等变换，实际就是按服务前缀匹配。
  - `ask/plan`：主会话 `ask_question` 经 elicitation 转卡片，原生计划工具执行时 gate；`unattended` 因无法移除固定原生 `ask_question` 直接拒绝（`UNSUPPORTED`），因此虽然能力表声明了普通会话的 `ask/plan`，无人值守场景不承诺隐藏。
  - `system-prompt`：`session/new` 与 `session/load` 都传 `_meta.antigravity.systemPrompt.append`，覆盖旧委派 load 缺口。
  - `background`：未声明原生后台任务；ACP 无后台回合结束通知，驱动把空闲时收到的实质 `session/update` 作为引擎自发回合并在无待处理请求/活动工具后收尾（原版套件 Agy 该项通过），但不能据此宣称原生后台任务可观察/停止。
  - `quota`：从同账号在线 ACP 日志端口查语言服务，或起短探针；不写/复制登录凭据。
  - 已知待复核：`capabilities.md` 2.3 的 `tools` 行仍写“原生隐藏待实测”；本组结论是当前协议/假 CLI 只能证明执行时 gate，模型表移除无证据，因此能力声明 `tools` 带 `disabledReason`、对系统级排除返回 `UNSUPPORTED`。Agy 的 `ask/plan/mcp` 能力声明与 `unattended` 拒绝之间的自洽问题暂不动，等 Agy 无人值守方案调研出来后统一处理。

## 测试与接口套件结果

- 本组测试：`cd F:/Cosyee-engine/server; npx vitest run src/engine/adapters/codex src/engine/adapters/agy` → **3 files / 41 tests 通过**（Codex driver 24、Codex rpc 2、Agy driver 15），连续 3 轮通过。
  - Codex 新增/覆盖：分页模型与用量 `turnId`、写入者/steer/fork/rewind、审批/计划/提问、压缩 8 模式、热停用与重建 tools/list、`only` 隐藏原生工具与 `visible:false`、`apply_patch` 无法隐藏时 `visible:true` 及原因、锁定桥工具不受 disable 影响、资源/DriverStart 两种 unattended 生效与 Bridge 卡片跳过、外部 MCP 校验拒绝畸形项与 Codex SSE、外部 MCP `disableCategories` 含 `other` 时整服禁用、跨回合迟到用量归原回合且空闲不丢、`onSettle` 抛异常时请求以错误结束且不影响其他在途请求、通知回调异常不阻断、watch/中断/崩溃、各驱动接口。
  - Agy 新增/覆盖：原生锁定只标核心与固定内置（宿主封禁不标）、只读策略拒绝、能力声明 `tools.disabledReason`、桥锁定工具不受禁用影响、资源 unattended 拒绝、外部 MCP 拒绝畸形配置/逐工具策略/类别禁用并接受合法整服配置、只放行委派白名单/重载保留提示、并发 prompt 与 usage `turnId`、额度日志端口复用、压缩失败/成功、原生工具不重放/取消、用量分摊、跨回合迟到 prompt 响应归原回合、空闲自发回合与迟到 `usage_update` 不误开回合、空闲迟到用量归上一回合。
- 原版接口套件：`$env:COSYEE_ENGINE_CONFORMANCE='1'; npx vitest run src/engine/adapters/codex src/engine/adapters/agy` → **3 files / 123 tests：121 通过 / 2 跳过 / 0 失败**（Codex 67 通过；Agy 54 通过、2 跳过，跳过原因见上）。
- 类型检查：`cd F:/Cosyee-engine; npx tsc -p server/tsconfig.json --noEmit` → 0 诊断。

## 契约问题与取舍（未改契约）

1. `EngineUsage.turnId` 已按提交 0072cd73 使用：`Session.usage` 发 `{ ...point, turnId: point.turnId ?? this.turn?.turnId, ... }`；Codex/Agy 驱动为每个原生回合记录所属运行时 turnId，迟到用量显式填 `turnId` 归原回合。请求 `requestId` 仍用引擎原生轮次/请求编号，避免与运行时 turnId 混用。
2. 已定案、待主代理写入契约：`ResolvedResources.tools` 增加可选字段 `unattended?: true`（上游 `resolveResources` 已在 `runtime/common.ts:33-38` 写入，局部类型为 `server/src/engine/resources/tools.ts:29` 的 `EffectiveToolPolicy`）。驱动已优先读取 `resources.tools.unattended`，同时兼容 `DriverStart.unattended`（`codex/common/resources.ts:47-54` 的 `effectivePolicy/isUnattended`）。建议同时把 `toolAllowed/toolCategory` 纯策略与 `EffectiveToolPolicy` 正式纳入共享契约，避免 E、C 两套类型。
3. 锁定工具定案：`shared/src/lockedTools.ts` 与 `resources/tools.ts` 的 `toolAllowed` 规定顺序为 `only → unattended → locked → disable/disableCategories`；驱动已统一改用共享函数。接口套件已按定案调整并由主代理维护，本组未改套件。
4. Agy 原生工具隐藏的协议限制：ACP `session/new|load` 只能传整服 `mcpServers` 与系统提示追加（`agy/protocol.ts:55-67`），无法从模型工具表按名裁剪原生工具；旧实现 `engine/agy/index.ts`/`accounts/agy-env.ts`/`hookCli.ts` 与当前 `agy/hooks.ts` 都只在执行时 gate。因此能力声明 `tools` 带 `disabledReason`，`only`/`unattended` 等策略返回 `UNSUPPORTED`；真实 CLI 是否新增隐藏机制需实机验证。
5. 外部 MCP：Codex 内部通过 `mcp_servers.<name>.enabled_tools/disabled_tools` 和 `enabled:false` 支持逐工具/整服策略，但热改配置仍要新进程；Agy 只发送整服 `mcpServers`，不支持 `only`/逐工具禁用/`disableCategories` 对外部 MCP 的模型侧裁剪，按 `UNSUPPORTED` 处理。
6. 契约现状：`LoginPlacement.forwardLogin` 仍是宿主 `codex/common/host.ts:35-37` 的局部可选接口，未进入 `Placement` 契约；`AccountSite.loopback` 注释只表达“沙箱里要能访问的宿主机回环端口”（沙箱→宿主），与 Codex 登录回调所需方向（宿主→沙箱）相反，需接线方实现时注意并考虑补契约或改注释。

## 未测项 / 风险

- 未运行真实 Codex/Agy CLI、未登录真实账号、未访问真实 `~/.cosyee`/`~/.codex`/`~/.gemini` 或用户会话；全部结论来自内存假 CLI、旧假 CLI 和原版接口套件。
- Codex 真实 CLI 的 `features.shell_tool/view_image`、`web_search='disabled'`、`features.multi_agent_v2.disable_native_tools` 是否在当前版本按假 CLI/旧文本配置语义逐项隐藏工具、强制 `multi_agent_v2` 是否会绕过，需实机抓模型请求工具表验证。
- Agy 真实 CLI 是否能通过新参数或配置从模型工具表移除原生工具未证实；当前仅能保证执行时 hook 拦截、`UNSUPPORTED` 拒绝和 `tools.disabledReason` 声明。`agy/hooks.ts` 未改动，其执行时行为见上。
- Windows 下 Agy hook 的文件名/命令引号、Linux/VM 中 Node 路径未在本组实机验证；未测试真实迁移、真实额度服务响应字段、真实多进程回收。
- Codex ChatGPT 浏览器登录 1455 端口方向按代码更正为：**宿主 `127.0.0.1:1455` 转发到沙箱内同号 `127.0.0.1:1455`**（`common/host.ts:141-143` 在 `vm && mode==='chatgpt'` 时调用 `placement.forwardLogin(account, 1455)`，缺省抛 `UNSUPPORTED 沙箱浏览器登录需要宿主回环端口 1455 转发`）；沙箱里 CLI/app-server 监听 1455 等待浏览器 OAuth 回调，而浏览器与回调在宿主侧，所以方向与 `AccountSite.loopback` 注释的“沙箱访问宿主机回环端口”相反。该转发实现（`LoginPlacement.forwardLogin`）尚未由本组实现或实机验证，需接线方提供。
- Agy 真实 `background` 原生调度/任务停止未实现也未声明能力；Agy 是否允许用于委派、自动化和一问一答及执行时硬拦截待用户决定，本次未实现执行时拦截。
- 已知边界：Agy 的 `usage_update` 报文不带回合或请求 id，旧回合的 `usage_update` 在新回合开始后才到时只能归当前或最近回合（协议限制）；会话关闭后到达的迟到用量丢弃；Codex `turnIds` 与 Agy `usageStates` 各有 256 项上限。
