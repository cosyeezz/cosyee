---
paths:
  - server/src/hub/projectTools.ts
  - server/src/hub/projectTools.test.ts
  - server/src/hub/evidenceTool.ts
  - server/src/hub/evidenceTool.test.ts
  - server/src/hub/roleChannel.ts
  - server/src/hub/roleChannel.test.ts
---

## 概要

`createRoleChannel` 列工具、授权共用同一清单：仅在当前架构师主会话通过核验、角色清单可用且宿主提供对应端口时追加。`RoleChannelDeps.project` 优先，`projectDefinitions()` 提供三个项目工具及参数说明。只有未接项目端口且提供 `RoleChannelDeps.evidence` 时才追加 `evidenceDefinition()` 定义的 `hub_capture`。分析员和无端口会话不列出、也不能凭工具名调用。不新增系统段、角色、任务或提醒。

项目端口：`hub_commit {}` 请求宿主提交任务工作树，不等于合并。`hub_design {text,wiring}` 直接提交设计正文和接线清单，由宿主采集不可变文档并返回回执。`hub_verify {criterion,wiring,file,expected,mode}` 每次请求一条获准文件的静态断言（全文 equals、包含 contains、解析 JSON 比较 json），不执行模型代码，不能证明入口运行、测试通过或验收达标。`runProject` 只校验、复制输入并转交；文件授权、实际读取、断言和回执内容由宿主负责。任务、版本、会话及操作号取自已核验的调用，不接受模型覆盖。成功只序列化宿主返回值，端口不能返回私有日志。

非项目端口：架构师准备契约材料时传 `kind: 'proposal'`，需执行宿主预设验证并登记日志时传 `kind: 'run'`。任务名称变化不影响选择。没有默认值，不接受命令、路径、标识或其他字段。成功只返回 `{kind, artifact: {ref, digest}}`，供提交材料时原样引用。登记不等于测试或复审通过，不能据此宣称完成验收。

## 踩坑

`withLetter` 是同步作用域。`runProject` 和 `captureEvidence` 在作用域内启动宿主端口，不跨等待保存原信上下文。操作号来自宿主登记；端口应在实际副作用前重查 `current()` 并响应取消。通道在发起和异步返回前核对当前授权、调用代次、原信、端口身份及取消状态。异常、撤权、类型错配或引用不完整走固定的结果未确认提示，不转发日志，也不能推断宿主未发生副作用。

## 关键变更

采集是可选宿主能力，通道只负责授权、限参和回执投影。端口选择可信材料与验证方式，未注入时不提供替代操作。通道单测不代表真实引擎已注册或宿主已执行验证。
