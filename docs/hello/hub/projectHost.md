---
paths:
  - server/src/hub/projectHost.ts
  - server/src/hub/projectOperations.ts
  - server/src/hub/projectOperations.test.ts
  - server/src/hub/projectTools.ts
  - server/src/hub/projectSessions.ts
  - server/src/hub/projectEvidence.ts
  - server/src/hub/projectDelegates.ts
  - server/src/server.ts
  - server/src/index.ts
---

## 概要

普通桌面 `desktopProjects` 由 HTTP 同源项目会话懒开 `openProjectHub`，按本机工作空间路径的 SHA-256 分库存放于 `hub-projects/<hash>/`。需要 Git 仓库和本机可用的无工具模型绑定。远程只进入独立问答。注册的两个主会话使用 `ProjectOwnerGate`，不会伪装成 Claude 或取得普通 runner 的工具。每轮原信、模型输出、调用与收据落在同库，原信处理后才推进。恢复先重验物理树、登记与原双主，再对账和唤醒。

## 踩坑

- 项目前台、两名负责人和只读委派共用 `resolvePinned`，只使用当次通过原绑定核验的模型依赖。切换账号或失去工作空间后拒绝项目追问，不向新账号转发原项目历史。项目快照和提交的 `scope` 约束见 [routes.md](routes.md)。
- `hub_delegate` 仅实施阶段原架构师可调用。每批 1–3 个独立只读模型，只收目标和材料；实施建议由架构师核实并写入。`HubAssignments` 留存归属，结果由原调用收回，不作为测试证明。
- 任务树文件、提交、采集共用独占租约。首版 Git HEAD 与树凭据摘要保存在树外 `.start`，多次修复不能把最近一次提交的父提交当成原基线。凭据摘要不是运行实例 ID。
- 文件清单优先原需求显式路径，再取 Git 已跟踪文件，过滤敏感名称、扩展名和不安全路径，最多 128 项。`hub_verify` 由宿主执行固定模板，不接受自定义脚本；仅直接交付文本全文、直接导入 JSON 的匹配条件可作为数据入口。源码包含、下游调用等不可凭内容匹配判通过；需要另外接入受信运行探针。
- 已交付不等于已合并。原工作区不洁净、基线变化、版本过期或凭据不符不得覆盖。只在明确批准后执行，按原合并号对账，不推送。

## 关键变更

普通桌面加入项目会话、角色通道、审阅材料、委派、Git 提交和真实本地合并；显式受管宿主和无工具问答保持独立。
