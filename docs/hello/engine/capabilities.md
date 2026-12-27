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

- `MainApp` 按 `MAIN_ENGINES[engine].ui.capabilityPanel` 开放管理入口。回退和按消息分叉优先看会话能力，再看引擎目录，两者都没加载时仅 Claude、Pi 开放。Agy 的目录 `fork` 不开放消息分叉；已有会话能力时仍按通用 `fork`，两种分叉尚未拆开。SDK 专属的压缩设置和 MCP 控件按 `tools.route` 展示，手动压缩的忙碌与草稿限制不变。

从已建立的本机会话右栏进入能力管理。主界面只传会话与工作区标识，服务端从当前绑定取得账号、引擎、环境、项目及账号执行代次。每个 startServer 持有一个 CapabilityService。Manager.openCapabilities 对接宿主，CapabilitySession 管理当轮许可、驱动回执和活动。在草稿或静态查询时不发消息、不启动 CLI。管理请求受会话登录、同源与本机检查限制。

- `shared/src/engine/capabilities.ts` 分开定义、可选策略、驱动能力和当前事实。宿主工具元数据统一登记在 `server/src/engine/tools/registry.ts`（纯引擎层、不依赖业务代码，引擎原生工具不入表），由该表派生宿主权限（`hosted.ts`）、桥目录（`engine/kit/catalog.ts`）、委派工具列表与规范名（`delegate/mcp.ts`）、主会话专属拦截（`engine/host/appTools.ts`）、上下文自带工具说明（`context.ts`）、启动下发清单与顺序（`engine/host/appResources.ts`）、提示词预览（`systemPrompt/preview.ts`）及可覆盖工具白名单（`evolve/targets.ts`、`evolve/apply.ts`）。`tools.json` 工具说明覆盖由 `delegate/mcp.ts:applyToolOverride` 统一校验与应用，生产路径在 `engine/host/appTools.ts` 按会话登记实例连同来源标记一起冻结（首次解析读盘一次，会话中途改文件不影响已启动会话也不重复上报），`appResources.ts:definitions()` 与 `systemPrompt/preview.ts` 共用同一函数。`tools.json` 仅支持覆盖 `delegate` 系列 5 项与 `request_compaction`，旧配置里若包含 `confirm_intent`、`record_decision` 等不可改宿主工具，会按「这个工具的说明不支持修改」上报并跳过。目录层（`capabilities/catalog.ts`）保留技能自身的全局/用户默认模式，内置技能与外部技能的重叠隐藏唯一算法在能力会话（`CapabilitySession.overlapHidden()`，按本会话实际生效的完整内置技能集合动态计算），管理页（`manager.ts`）只引用该结果不再二次推算。宿主工具、原生工具、外部 MCP、内置和共享技能共用目录。稳定标识包含受信来源与范围。设置按执行环境、引擎、账号和项目区分。内存中只有同一范围的会话共用策略和关键词，授权与调用不跨会话。
- `capabilities/http.ts` 提供 `/api/capabilities/` 下的 view、events、update、preferences、search、scan、sync。修改需提交对应的版本。目录展示管理可见、允许、可搜索、已注册、模型可见、可调用和受限原因。没有驱动回执时保持未知。筛选和试搜不执行目标工具。
- 常驻工具提供参数定义，常驻技能只给名称简介。按需条目进入索引。仅手动依赖本机用户当轮明确点名。禁用拒绝摘要、检索、加载、直调和旧句柄。强制工具、全局禁用、计划只读及执行器的原有审批继续生效。执行前重查身份、授权、版本和当前策略。删除、换号和关闭撤销待执行的授权。
- `ingress.ts` 和 `access.ts` 用可信消息编号、正文摘要及当前绑定核对来源。引用块、工具输出、转交文本和模型生成的名称不能代替用户授权。相同点名按轮去重。排队、恢复或无法确定消息所属轮次时保守拒绝借用许可。历史中已经注入的内容不可主动抹除。
- `engineTools().route` 区分 SDK、宿主和原生激活；`adapterPolicy().startupSkills` 区分启动清单固定和斜杠点名，避免重复注入。搜索返回少量元数据和入口用法。Pi 可按扩展回执激活原生工具，失败及取消单独记录。Claude 的 SDK MCP 清单启动时固定。外部 MCP 和 CLI 自行加载的条目只能按实际观测展示。Codex 继续使用现有宿主工具接口。详见 [工具接入](tooling.md)、[技能](skills.md)、[决策与本地发现](decision-engine.md)。

## 踩坑

- 决策服务配置读取失败（storageError）时，页面只留「重新读取」，不允许编辑或测试，避免覆盖原文件（web/src/ui/capabilities/DecisionServices.tsx）。
- `generator.ts` 只接受 `singleUseText` 及与后端匹配的合法账号组；生成前后仍需核对运行器单次性、账号、代次、当前授权与路线，不由静态声明替代实证。
- `activity.ts` 用关联编号记录发现、命中、加载、审批、执行和终态。仅保留必要元数据、数量、耗时和受控原因。聊天继续复用原工具卡。请求取消后执行器仍可能写入，结果被拦截也要保留完成事实。禁止据此自动重试。
- 修改开关不等于从已运行 CLI 的上下文中移除定义。无注册证明、被原生接管或需要重开时，管理页必须显示限制。静态定义、进程是否启动、实际可见性和模型计费四项分别验收。

## 关键变更

本机隔离候选尚未提交。按范围保存可继承的偏好，把单轮授权、活动与驱动确认留在当前会话。避免开第二条投递、调用或历史通道。
