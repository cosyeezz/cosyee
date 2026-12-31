---
paths:
  - shared/src/engine/capabilities.ts
  - server/src/capabilities/
  - server/src/engine/tools/registry.ts
  - server/src/engine/host/appTools.ts
  - server/src/engine/host/appResources.ts
  - server/src/claude/manager.ts
  - server/src/server.ts
  - server/src/http.ts
  - web/src/app/MainApp.tsx
  - web/src/core/api.ts
  - web/src/ui/capabilities/
  - web/src/ui/context/ContextPanel.tsx
---

## 概要

- `engine/host/appResources.ts` 按普通宿主和管家两个范围调用 `promptEngineering/toolCatalog.ts`，从本次定义递归装配工具、参数文案，沿用 `engine/tools/registry.ts` 的出厂锁。声明名不是驱动已注册的证据，后续资源过滤和调用复核仍必需。

`capabilityDriver.ts` 的覆盖方法赋值和属性描述符读写均定位到包装层，防止包装 `start` 时修改底层驱动并递归申请同一租约。直接向会话注入退出事件不会触发驱动内部租约释放，连接生命周期测试须经驱动发出事件。该模块在启动阶段监听本次取消信号；底层适配器仍挂起时也撤销该代工具租约，旧代迟到的退出不能删除新代连接。`session.startCancel.test.ts` 在包装前的真实适配器接口注入挂起点，避免代理上的 spy 递归进入租约。

`capabilities/mcpSource.ts` 合并账号、项目与会话配置，`engine/resources/external.ts` 保留读取与环境映射。`toolRoutes.ts` 按名称绑定私有目标，只交付名称、说明和输入结构；重名使路由失效。`engine/resources/capabilityDriver.ts` 在本机与客体工厂接管执行端来源，`mcpProcess.ts` / `mcpWeb.ts` 负责 stdio、HTTP/SSE、取消和关闭。401/403 记 needs-auth，带会话的 404 使连接失效。`mcpClient.ts` 负责握手、分页、重名失效、有界 Schema 结构检查（非完整实例验证）及结果规范化。`invocation.ts` 按启动快照绑定私有路由；`capability.active` 在调用前后核对宿主当前账号、轮次、来源和策略。Codex 混合桥交互审批为 prompt；Agy 委派按原始身份复核。旧 `mcpToolSession.ts` 是 ACP/Pi stdio 兼容代理，不应与执行端发现双注册。`bridge.ts` 的模型搜索结果只投影 kind/name/description/use；管理接口保留身份和来源，模型摘要不按服务名分组。完整迁移见 `docs/architecture/unified-capabilities.md`。

- `MainApp` 按 `MAIN_ENGINES[engine].ui.capabilityPanel` 开放管理入口。回退和按消息分叉优先看会话能力，再看引擎目录，两者都没加载时仅 Claude、Pi 开放。Agy 的目录 `fork` 不开放消息分叉；已有会话能力时仍按通用 `fork`，两种分叉尚未拆开。SDK 专属的压缩设置和 MCP 控件按 `tools.route` 展示，手动压缩的忙碌与草稿限制不变。

`capabilityDriver.ts` 等待宿主复核期间也响应取消；调用发出后若无法确认结果，不交付上游正文，提示核实且不自动重试。已知敏感值过滤也检查 stdio 环境、参数里 HTTP(S) 地址的认证与查询值，不能代替凭据隔离。

`capabilities/delegateSource.ts` 读取本机委派来源，`delegate/mcpSync.ts` 按获准后端过滤；远端不用发起机器的配置。本机只生成资源增量，已移除未被生产引用的 ACP、Codex 直连转换器。VM 的 `external.ts:guestMcpRestriction` 在解析与 `runtime/sandbox.ts` 启动、更新两处限制敏感选项、环境、URL 和自定义头，清单 RPC 不传来源配置。规范化名称含双下划线或末尾下划线的服务会在活动清单中显示失败，需改名后重启；撤权后的恢复也需新启动。`invocationPolicy()` 只读复核，不提交工具注册、刷新技能或重新启动来源。

从已建立的本机会话右栏进入能力管理。主界面只传会话与工作区标识，服务端从当前绑定取得账号、引擎、环境、项目及账号执行代次。每个 startServer 持有一个 CapabilityService。Manager.openCapabilities 对接宿主，CapabilitySession 管理当轮许可、驱动回执和活动。在草稿或静态查询时不发消息、不启动 CLI。管理请求受会话登录、同源与本机检查限制。

- `AgentList`、`AgentStart`、`AgentAppend`、`AgentCancel`、`AgentResult` 仅由主会话获得，禁止覆盖。`appResources.ts` 按委派授权、信箱和角色生成定义；`appTools.ts` 执行时复核。只有普通信箱时仅提供独立启动和普通追加。`engine/shared/agentToolNames.ts` 的 `agentRegistration` 统一提供引擎可见名，宿主定义、主指引和驱动 `agentToolInScope` 共用登记；未声明映射时不下发、不推荐，已有快照也不能调用。`runtime/session.ts` 在启动解析前分配独立版本，热配置沿用当前绑定。`resources/application.ts` 将同一张登记表交给指引和驱动，启动时核对清单、实际名、可用状态和版本。`resources/invocation.ts` 从驱动快照附带实际名称和版本，`runtime/index.ts` 复核当前绑定和回合。版本不进模型参数，内容哈希相同也不能复用前一代回调。
- `shared/src/engine/capabilities.ts` 分开定义、可选策略、驱动能力和当前事实。宿主工具元数据统一登记在 `server/src/engine/tools/registry.ts`（纯引擎层、不依赖业务代码，引擎原生工具不入表），由该表派生宿主权限（`hosted.ts`）、桥目录（`engine/kit/catalog.ts`）、委派工具列表与规范名（`delegate/mcp.ts`）、主会话专属拦截（`engine/host/appTools.ts`）、上下文自带工具说明（`context.ts`）、启动下发清单与顺序（`engine/host/appResources.ts`）、提示词预览（`systemPrompt/preview.ts`）及可覆盖工具白名单（`evolve/targets.ts`、`evolve/apply.ts`）。`tools.json` 工具说明覆盖由 `delegate/mcp.ts:applyToolOverride` 统一校验与应用，生产路径在 `engine/host/appTools.ts` 按会话登记实例连同来源标记一起冻结（首次解析读盘一次，会话中途改文件不影响已启动会话也不重复上报），`appResources.ts:definitions()` 与 `systemPrompt/preview.ts` 共用同一函数。`tools.json` 仅支持覆盖 `delegate` 系列 5 项与 `request_compaction`，旧配置的 `confirm_intent` 已属未知工具；若包含 `record_decision` 等不可改宿主工具，会按「这个工具的说明不支持修改」上报并跳过。目录层（`capabilities/catalog.ts`）保留技能自身的全局/用户默认模式，内置技能与外部技能的重叠隐藏唯一算法在能力会话（`CapabilitySession.overlapHidden()`，按本会话实际生效的完整内置技能集合动态计算），管理页（`manager.ts`）只引用该结果不再二次推算。宿主工具、原生工具、外部 MCP、内置和共享技能共用目录。稳定标识包含受信来源与范围。设置按执行环境、引擎、账号和项目区分。内存中只有同一范围的会话共用策略和关键词，授权与调用不跨会话。
- `capabilities/http.ts` 提供 `/api/capabilities/` 下的 view、events、update、preferences、search、scan、sync。修改需提交对应的版本。目录展示管理可见、允许、可搜索、已注册、模型可见、可调用和受限原因。没有驱动回执时保持未知。筛选和试搜不执行目标工具。
- 常驻工具提供参数定义，常驻技能只给名称简介。按需条目进入索引。仅手动依赖本机用户当轮明确点名。禁用拒绝摘要、检索、加载、直调和旧句柄。强制工具、全局禁用及执行器的原有审批继续生效。执行前重查身份、授权、版本和当前策略。删除、换号和关闭撤销待执行的授权。
- `ingress.ts` 和 `access.ts` 用可信消息编号、正文摘要及当前绑定核对来源。引用块、工具输出、转交文本和模型生成的名称不能代替用户授权。相同点名按轮去重。排队、恢复或无法确定消息所属轮次时保守拒绝借用许可。历史中已经注入的内容不可主动抹除。
- `engineTools().route` 区分 SDK、宿主和原生激活；`adapterPolicy().startupSkills` 区分启动清单固定和斜杠点名，避免重复注入。搜索返回少量元数据和入口用法。Pi 可按扩展回执激活原生工具，失败及取消单独记录。Claude 的 SDK MCP 清单启动时固定。外部 MCP 和 CLI 自行加载的条目只能按实际观测展示。Codex 继续使用现有宿主工具接口。详见 [工具接入](tooling.md)、[技能](skills.md)、[决策与本地发现](decision-engine.md)。

## 踩坑

- 决策服务配置读取失败（storageError）时，页面只留「重新读取」，不允许编辑或测试，避免覆盖原文件（web/src/ui/capabilities/DecisionServices.tsx）。
- `generator.ts` 只接受 `singleUseText` 及与后端匹配的合法账号组；生成前后仍需核对运行器单次性、账号、代次、当前授权与路线，不由静态声明替代实证。
- `activity.ts` 用关联编号记录发现、命中、加载、审批、执行和终态。仅保留必要元数据、数量、耗时和受控原因。聊天继续复用原工具卡。请求取消后执行器仍可能写入，结果被拦截也要保留完成事实。禁止据此自动重试。
- 修改开关不等于从已运行 CLI 的上下文中移除定义。无注册证明、被原生接管或需要重开时，管理页必须显示限制。静态定义、进程是否启动、实际可见性和模型计费四项分别验收。

## 关键变更

本机隔离候选尚未提交。按范围保存可继承的偏好，把单轮授权、活动与驱动确认留在当前会话。避免开第二条投递、调用或历史通道。
