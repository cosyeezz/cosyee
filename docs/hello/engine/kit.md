---
paths:
  - shared/src/protocol.ts
  - server/src/engine/types.ts
  - server/src/engine/adapters/declarations.ts
  - server/src/engine/kit/
  - server/src/engine/adapters/agy/catalog.ts
  - server/src/engine/adapters/codex/catalog.ts
  - server/src/engine/adapters/pi/catalog.ts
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
- 旧 `engine/kit/{core,events,shaper,plan,tools,mcpBridge,delegateContext}.ts` 已随旧引擎移除，当前 `server/src/engine/kit/` 仅保留 `catalog.ts`、`transcript.ts`、`routeReason.ts`。回合、队列、卡片、宿主工具和计划审批由 `server/src/engine/runtime/`、`server/src/engine/host/` 与 `server/src/engine/adapters/` 承担，详见 [local-dual.md](local-dual.md) 和 [tooling.md](tooling.md)。
- 非 CC 引擎由 `kit/catalog.ts` 的 `engineToolLoad` 独立分类。`eagerBridgeTool` 标记核心入口，按需工具还要满足驱动能力和当轮权限。统一发现入口 `CapabilitySearch` 只返回获准条目的简介与用法。具体调用和 Skill 正文读取仍由原通道复核，见 [能力管理](capabilities.md)。缺少实际回执时不推断加载状态。
- 接入新主会话引擎时手动调用内置 skill `cosyee:engine-onboarding`，参考 [SKILL.md](../../../server/src/engineOnboarding/assets/SKILL.md)、[alignment](../../../server/src/engineOnboarding/assets/references/alignment.md) 和 [pitfalls](../../../server/src/engineOnboarding/assets/references/pitfalls.md)。
- `shared/src/protocol.ts` 的 `MAIN_ENGINES` 定义引擎编号、显示名、账号族和 ACP 分组。主会话按键顺序，委派与费用按各自序号；Agy 虽用 ACP 协议，不属于共用 ACP 驱动的三家。
- `server/src/engine/types.ts` 定义`MainEngine` 与 `EngineCaps`（声明 steer、rewind、fork、压缩归属、控制请求、图片和模型查询）。`mainCaps` 从 `adapters/declarations.ts` 的静态声明投影，不加载驱动工厂。窗口触发来源也在此声明，宿主仍使用 `mainEngine.ts` 原表。
- `MAIN_ENGINES.tools` 声明注册通道及私有 MCP、未知 MCP 和 ls 的过滤规则。`adapterPolicy` 提供各家静态原生目录、启动技能与提示词策略；Agy、Codex、Pi 的原生工具说明和加载特例在各自 `catalog.ts`。静态目录不授予执行权限。
- 工具锁定与适用性收敛在 `shared/src/lockedTools.ts`：`LOCKED_TOOLS_BY_ENGINE` 定义核心必需原生工具，`FIXED_BUILTIN_TOOLS_BY_ENGINE` 定义 CLI 固定内置工具（agy 7 项），`HOST_BLOCKED_TOOLS_BY_ENGINE` 定义宿主永久封禁原生工具（agy 9 项），`UNIVERSAL_OPTIONAL_BRIDGE_TOOLS` 定义全引擎可选桥工具；通过 `canonicalCosyeeToolName`、`isLockedTool`、`isFixedBuiltinTool`、`isHostBlockedTool`、`isToolApplicableToEngine`、`filterDisabledToolsForEngine` 统一归一化与过滤。
- 静态目录与冷启动见 `engine/kit/catalog.ts`、`claude/manager.ts`。非 Claude 引擎冷启动时，`probeContext` 从缓存或静态目录构造工具清单，无需启动 CLI。会话存活时，`fetchContext` 使用当前权限和驱动回执补充状态。Pi 及无用量回执的 Claude 会话显示占用未知。详见 [tooling.md](tooling.md)。
- 工具展示名与入参映射由各家驱动自带（Pi 在 `engine/adapters/pi/tools.ts`，Codex 在 `engine/adapters/codex/items.ts`）；`engine/kit/transcript.ts` 提供 `TranscriptStore` 续读并串行追加到 `engine-projects/<编码 cwd>/<会话 id>.jsonl`；`engine/kit/routeReason.ts` 生成无可用委派路线时的原因说明。
- 前端 `ensureTool`（`web/src/core/reducer/core.ts`）原地同步工具展示名变化（如 `WebSearch`→`WebFetch`）；`toolSummary`（`web/src/core/reducer/util.ts`）对独立 `@'`/`@"` 开头的命令跳过定界符取首个正文非空行，对带正整数 `offset` 的 `delegate_result` 按 0 基字符位置追加 `· 从第 N 个字符续读`；`toolCallCounts`（`web/src/ui/context/tools.ts`）优先按 `rawTool` 计数，Codex `imageView` 独立映射为 `view_image` 不再混入 Read。
- `shared/src/agyFile.ts` 归一化 Agy 文件路径参数；`foreignTool` 将 `update_steps` 转为 `TodoWrite`。

## 踩坑

- 运行期停用工具若直接变更 `tools/list` 会破坏云端 Prompt Cache 前缀，且撤销停用不应触发无谓重建 → 宿主桥 `tools/list` 固定按启动快照、`tools/call` 按实时策略复核。

## 关键变更

- 11ddcdb5 将桥列名和界面显示分开。Agy 自行加服务名前缀，历史仍要兼容旧双前缀，见 [Agy](agy.md)。
