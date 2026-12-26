---
paths:
  - shared/src/engine/tooling.ts
  - server/src/engine/tools/
  - server/src/engine/resources/tools.ts
  - server/src/engine/adapters/declarations.ts
  - server/src/engine/host/appResources.ts
  - server/src/engine/host/application.ts
  - server/src/engine/host/appTools.ts
  - server/src/engine/adapters/pi/
  - web/src/ui/context/ContextPanel.tsx
---

## 概要

`resources/tools.ts` 统一准入和拒绝原因：先限定名单，再排除无人值守提问与计划，再保护锁定项，最后看类别、单项和委派从属停用。纯文本默认空名单；计划下外部 MCP 必须明确声明只读。启动清单不能代替执行和审批时的复核。`adapters/declarations.ts` 各家 `policy` 记录差异与原因，`adapters/policyMatrix.test.ts` 独立比对。Claude 委派沿用角色限制；Agy 委派默认五项，Pi 主会话仍只激活 read/bash/edit/write；CodeBuddy、Kiro 用排除表，DSH 按插件，Codex 按功能。

资源请求只按 `SessionSpec` 的来源、交互性、持久性决定是否装配主会话工具和允许交互，请求本身不再带会话种类、无人值守、临时会话三个字段。

Claude 驱动使用公共准入，旧桥裸名和完整 Cosyee 编号同样停用，不影响外部服务器的同名工具。SDK 仍按实际登记和服务来源二次核对。

Codex 进程池始终关闭整组原生子代理，会话目录按组报告不可见，不支持逐项开关。`apply_patch` 无隐藏开关，纯文本下仍可见，由沙箱和审批拒绝写入。

Kiro 的 `ask_user_question` 属于公共 ask 类，无人值守先拒绝；CLI 排除表仍保留该项，委派调优不能放开。

Codex 的 MCP delegate 未提供有效 toolUseId 时，宿主为每次委派生成独立的 host-delegate- UUID，供 delegates 列表按会话停止作业。原生编号存在时沿用。该本地编号不能证明原生工具卡关联或原生回执。

普通工具继续走 Claude V2 和 Pi 的既有入口，路径相对 server/src/engine。上层定义、仅手动授权、注册事实和时间线见 [统一能力](capabilities.md)。两者共用原调用链，未切换在用服务。

- shared/src/engine/tooling.ts 定义驱动注册、发现、更新、可见性和调用编号能力。tools/session.ts 的 EngineTools 绑定引擎、会话、账号和工作目录。定义按来源和规范名唯一，外部 MCP 带服务名。宿主提供权限声明，工具描述和搜索结果不能授予权限。
- tools/hosted.ts 只收录明确声明的宿主普通工具。resident、deferred、disabled 描述策略。enabled 表示当下能否调用，registered 和 visible 分别表示登记与激活回执，缺少证据保留 null。管理目录可以解释停用原因。search 只返回有限名称，definition 和 invoke 分别复核权限。
- host/application.ts 复用当前登记，host/appTools.ts 生成 Claude SDK MCP 启动清单，调用前按实际账号、配置、主会话或子代理身份过滤。计划模式下禁止 session_send 和 vault_save，原有控制操作仍按原审批执行。Codex 只共用宿主写入检查，原生端可能仍展示不能执行的项目。
- adapters/pi/driver.ts、adapters/pi/extension.ts 与 adapters/acp/resources.ts（ToolBridge）通过私有管道向 Pi 扩展登记普通工具。扩展在 `session_start` 拉取 `tools/list`：`tool_search` 可用时保留 `deferred`，不可用时按 `direct` 登记，并在 `ready` 与 `tool_search` 后回报活动集；运行期 `tool_call` 走宿主 `gate` 实时拦截。
- Manager.fetchContext 经 tools/presentation.ts 补充会话状态。ContextPanel 区分用户开关、临时限制与实际加载。只投影工具名和状态，不附参数、返回值和调用编号。原聊天事件负责卡片、历史、计数，避免重复。旧会话没有运行时字段时仍按原协议显示。
- disabledTools 继续表示全局开关。仅对新会话生效的变更可能与历史会话或分支的绑定不同。sessionDisabled 只标出配置差异，实际能否调用还要看当轮权限、计划限制和驱动状态。进入计划的来源包括界面设置和驱动 onMode，两处都需更新在途授权。

## 踩坑

- SDK 的 tools/list 或静态目录包含工具，仅能证明宿主提供了定义。Claude 是否把定义放进模型上下文由 CLI 决定，不能把缓存、估算或登记清单当作当前会话的回执。Pi 的活动集同样不提供计费 token。
- 更新权限时先撤销在途许可。执行开始后仍要复核，恢复开关不会放行此前已被撤销的结果。处理器可能已产生副作用，禁止自动再投。调用编号用于同时在途去重，不保证跨重启幂等。
- Pi 更新只接受当前版本的有效确认。回执缺失或仍暴露停用项时，面板显示未知并告警。扩展部分更新失败时保留待修复的定义，下一次更新再校准。宿主继续拦截，不等待界面确认。

## 关键变更

当前候选未提交。启动时允许的最大集合与每次实际授权分离，避免重建会话或在启用时扩大权限。原外部 MCP 仍由 CLI 管理。统一代理和服务懒启动只有离线比较，未接入生产。

## 可选的 Agent 工具

五项 Agent 工具的裸名与 Cosyee 前缀名共用禁用规则。外部 MCP 同名项保留服务身份。仅会话的可信工厂（`LocalDualOptions.agentTools`）可以提供定义；静态名称和常驻分类不表示已登记或模型可见。
