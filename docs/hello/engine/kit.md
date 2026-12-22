---
paths:
  - server/src/engine/types.ts
  - server/src/engine/kit/
  - shared/src/agyFile.ts
  - shared/src/lockedTools.ts
  - web/src/core/reducer/foreignTool.ts
  - web/src/core/reducer/core.ts
  - web/src/core/reducer/util.ts
  - web/src/ui/context/tools.ts
  - web/src/ui/flow/format.ts
  - server/src/engineOnboarding/assets/
  - server/src/claude/manager.ts
---

## 概要
- 非 CC 引擎在 kit/catalog.ts 的 engineToolLoad 独立分类，不读取 CC 的会话记录与缓存。核心桥工具按 eagerBridgeTool 统一保留，delegate_agents 和 vault 系列按需发现。右栏与详情页对缺少依据的项目保留操作且不展示分类标签。

- 接入新主会话引擎时手动调用内置 skill `cosyee:engine-onboarding`。按 [接入顺序](../../../server/src/engineOnboarding/assets/SKILL.md) 第 16 行实施，用 [alignment](../../../server/src/engineOnboarding/assets/references/alignment.md) 和 [pitfalls](../../../server/src/engineOnboarding/assets/references/pitfalls.md) 对照 cc 场景和协议陷阱。
- 以下路径相对 server/src。engine/types.ts:20 定义引擎 id，cc 用 claude。MainEngine 统一发送、中断、回退和生命周期；EngineCaps 声明 steer、rewind、fork、压缩归属、控制请求、图片和模型查询。claude/manager.ts canRequest 按 controlRequests 判断能否发送控制请求。
- EngineCore（engine/kit/core.ts）管理回合、插话、队列、等待中的委派与启动输入快照。适配器提供 `inputSources`，启动时 `captureBootSnapshot` 记录基线，运行期配置变更经 `syncInputsChanged` 对比快照维护 `resetPending` 与 `liveChangedAt`；`bootTools`、`runningTools`（合并 `inFlightTools` 与桥运行态）与 `gateAlert` 透出给上下文面板。配置改动仅标记待重建，待排空空闲且压缩完成（`compactedAt > liveChangedAt && canReset()`）后由 `maybeResetRunner` 单次重建；若撤销停用回到启动快照，`syncInputsChanged` 清空 `liveChangedAt` 并将 `resetPending` 复原为 `false`，不触发重建。
- 四引擎工具锁定与适用性收敛在 `shared/src/lockedTools.ts`：`LOCKED_TOOLS_BY_ENGINE` 定义核心必需原生工具，`FIXED_BUILTIN_TOOLS_BY_ENGINE` 定义 CLI 固定内置工具（agy 7 项），`HOST_BLOCKED_TOOLS_BY_ENGINE` 定义宿主永久封禁原生工具（agy 9 项），`UNIVERSAL_OPTIONAL_BRIDGE_TOOLS` 定义全引擎可选桥工具；通过 `canonicalCosyeeToolName`、`isLockedTool`、`isFixedBuiltinTool`、`isHostBlockedTool`、`isToolApplicableToEngine`、`filterDisabledToolsForEngine` 统一归一化与过滤。
- 静态工具目录与冷启动（engine/kit/catalog.ts、claude/manager.ts:4491、4850）：非 Claude 引擎冷启动免拉 CLI 子进程，`probeContext` 走 `buildStaticEngineContext` 基于最近非空缓存或 `staticSessionTools` / `resolveEngineTools` 与 `buildToolCatalog` 组装完整工具清单（含说明、来源、锁定原因与激活态），并标 `toolTokensKnown: false`（仅 Claude 为 `true`）。
- MCP 桥（engine/kit/mcpBridge.ts）按令牌区分会话并实现发现/执行读写分离：`tools/list` 严格按启动期 `bootProfile` 过滤，保证存活期内工具定义与云端 Prompt Cache 前缀稳定；`tools/call` 按实时 `profile()` 与 `gate` 拦截已停用工具并返回 `isError: true`，同时追踪 `inFlight` 运行态。profile 的 `disabledAgents` 为单份已关闭角色名单（旧 `{delegate,native}` 只取 delegate）。cc 命名保留 Skill/AskUserQuestion/EnterPlanMode/ExitPlanMode 四个裸名，其余加 `mcp__cosyee__`，bare 全列裸名。
- 委派上下文（engine/kit/delegateContext.ts、engine/agy/bridge.ts）：没有可用委派路线时不用任意可用后端兜底，返回 `unavailable` 占位后端与 `routeUnavailableReason`（具体说明角色单独路线与默认路线的不可用原因）；只读工具和已有任务照常工作，新建无路线派发由 delegate/jobs.ts 拦截并返回原因。
- CcShaper（engine/kit/shaper.ts）输出 cc 格式初始化、工具块与消息，同时写入展示名（`ccTool`）与真实原生名 `rawTool`（`nativeToolName`，engine/kit/toolNames.ts）；已关闭工具（如并行 `webSearch`）补传 `toolStart` 时按 ID 更新并补发独立 `message.id`（空 `usage`）的 `assistant` 补丁，`toolEnd` 仅在无其它打开工具块或目标为当前打开块时 `finish()`，保持并行工具运行态；前端 `ensureTool`（web/src/core/reducer/core.ts:484）原地同步工具展示名变化（如 `WebSearch`→`WebFetch`）兼顾实时与转录回放，`toolSummary`（web/src/core/reducer/util.ts:117）对独立 `@'`/`@"` 开头的命令跳过定界符取首个正文非空行，对带正整数 `offset` 的 `delegate_result` 按 0 基字符位置追加 `· 从第 N 个字符续读`；前端 `toolCallCounts`（web/src/ui/context/tools.ts:126）优先按 `rawTool` 计数，Codex `imageView` 独立映射为 `view_image` 不再混入 Read。TranscriptStore 续读并串行追加到 `engine-projects/<编码 cwd>/<会话 id>.jsonl`。
- shared/src/agyFile.ts 归一化 Agy 文件路径参数；foreignTool 将 update_steps 转为 TodoWrite。计划模式共用 planReason 拒绝写类和危险命令（engine/kit/plan.ts）。批准计划时立即将后续消息切到 auto，Agy 和 Pi 的 request_compaction 都把 focus 提交给 CompactAdvisor 再标记压缩请求。

## 踩坑

- 限流后队列又启动、停止信息消失 → 新轮 beginTurn 清理状态 → ae59ec42 的 resume 在 stopped 时先收回排队输入再收尾（engine/kit/core.ts:917）。
- 运行期停用工具若直接变更 `tools/list` 会破坏云端 Prompt Cache 前缀，且撤销停用不应触发无谓重建 → 桥改为 `tools/list` 读 `bootProfile`、`tools/call` 读实时 `profile()`，并由 `syncInputsChanged` 按启动快照比对决定 `resetPending`（engine/kit/mcpBridge.ts:127、engine/kit/core.ts:201）。

## 关键变更

- 11ddcdb5 将桥列名和界面显示分开。Agy 自行加服务名前缀，历史仍要兼容旧双前缀，见 [Agy](agy.md)（engine/kit/toolNames.ts:63）。
