---
paths:
  - server/src/hub/roleTools.ts
  - server/src/hub/roleTools.test.ts
  - server/src/hub/roleContext.ts
  - server/src/hub/roleContext.test.ts
---

## 概要

`createHubRoleTools` 由总装按运行实例绑定到 `roleChannel`；裸工具仅供隔离夹具，真实驱动尚未接通。注入 `roleReader` 后提供 `hub_context`，逐页复核角色、版本与原信，不提交命令、不结信。传与管家 API 同源的宿主依赖，另必传 `artifacts` 登记库和 `verifiedLetter` 核验端口。内部用 `artifactTransition` 装配 `HubApi`，不接受调用者替换规则。运行时角色工具和网页合并确认共用总装绑定的登记库只读端，不能由宿主替换。交回和验收通过都重查实时任务语义；决定改变后即便授权号、需求号和契约号未变，旧证据也不能复用。

- 可选 `artifactReader` 接本机登记库的 `reader`，未接不提供 `hub_read_artifact`。只收 `{ref,digest}`，重新核对主会话、绑定版本和原信，不落命令、不结信。架构师可用采集回执查设计 `content`、`wiring` 或交付 `version/requirement/contract/commit/base` 和单项 `evidence`，汇总后另填摘要、风险和选择。`entryObserved`、`covers` 仅供核实，不能混入交付项。
- `definitions(binding)` 在主会话获准时按受信 sessionId 反查任务和唯一角色，核对请求绑定任务号和版本。分析员可登记基线、复审和验收；架构师可提审和交回；双方可提出决定、报告范围变化。只返回逻辑定义，不是注册或可见回执。宿主仍需维护主会话专用登记、映射、实时授权，不能把模型参数当绑定。
- `execute(call, name, args)` 使用同一映射还原的逻辑名；参数只含操作材料。宿主提供稳定 operationId、原任务版本和实时主会话授权；原信关联由宿主查证，无关联返回 null，未知抛错。操作回执只含 recorded、任务号和该操作落库版本，不代表消息已送达或业务已实施。

架构师的 `hub_context.feedback` 除分析员复审、验收外，还保留 `mergeHost` 的 `mergeStale` 终证。按 `approvalRevision` 点查紧邻的用户合并批准，核对回退 `build`、清空批准、交付、交付卡及合入提交；不符整页返回 503。重开后仍可查原版本、批准版本、`pass: false` 和未合入原因，不发信、不派工。额外核对不推进倒序分页游标，仍按扫描版本数翻页，单页上限 64 KiB。

`hub_baseline` 的 `decisionChecks` 与 `baseline` 同级，仅分析员可提交。没有待复核项可省略；有则每次提交（包括意图确认前重提）都要逐一覆盖当前 `pendingChecks`，每项写旧 `key`、非空 `reason` 和 `replacement`。旧问题仍适用先重新提问，引用当前同类别新卡 key，一张新卡不能替代多项；不再适用显式填 `null`，不能漏字段。旧卡和旧答失效，新卡仍需用户亲自选择。宿主需让分析员可核对待复核索引、原决定记录和当前新卡 key，不能从操作回执猜卡号。

## 踩坑

不要在执行前把原请求版本刷新成最新版本，也不要预先拒绝所有旧版本：`HubApi.submit` 先处理同号同义重放，再拒绝旧版本新写。原信 ID 经第六参数绑定操作，重试不能换信或丢失关联。受理不等于处理；只在本次操作确实处理原信时关联，不能按最近来信猜测。

## 关键变更

工具名决定命令类型，不提供通用命令或用户确认工具。嵌套参数与阶段由业务规则复核，提审、复审通过、交回、验收通过还需宿主材料；退回不因工件不可用而被阻断。
