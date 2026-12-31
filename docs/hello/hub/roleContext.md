---
paths:
  - server/src/hub/roleContext.ts
  - server/src/hub/roleContext.test.ts
---

## 概要

`readHubRoleContext(deps, binding, page?)` 供受信宿主读取两主任务事实，不注册工具、不拼提示、不写库。每页由宿主重新核准真实主会话，提供 `authorizedMain`、原请求绑定的 sessionId、taskId、revision 和 workspaceId，不从模型或网页接收。按 `store.bySession` 反查唯一角色，再核对工作空间与 `workspaceAllowed`。版本变化拒绝续页，不能刷新版本后沿用旧偏移。

- 双方可读当前基线、阶段、业务版本和本页 `decisions`（卡号、类别、问题、选项及已有答案）。分析员另得原始要求和 `pendingChecks`，其中 `previous` 是旧卡失效前的问答，未答不造答案。旧答不是本次授权。
- 双方可见当前 `intentKey`、`deliveryKey` 和逐字段复制的 `proposal`、`reviewed`、`delivery`。复审照录提案（含接线顺序），验收对照已审契约和交付逐点核实；只给工件引用，不把正文或运行日志带入每页。卡号不授予用户操作权。
- 架构师另得按任务版本倒序的 `feedback`：原分析员复审、验收的结论与依据，以及 `mergeHost` 写入的 `mergeStale` 终证。失效项含终证 `revision`、需求与契约版本、`approvalRevision`、`pass: false` 和未合入原因，不使用复审或验收的 `version`。旧记录不代表当前许可。输出白名单不含负责人会话、工作空间登记、操作号、指纹或原信编号。
- 失效终证须回到 `build` 并清空批准、交付、交付卡和合入提交。额外点查前一版：须为同任务用户 `deliver/merge` 批准，卡号非空、处于 `merging`、有批准且未合入，需求、契约和提交序号不变。不符整页报 503。该点查不推进游标，任务重开后仍可翻到历史失效原因。
- 分页 `{offset,limit}` 默认 `{offset:0,limit:8}`，每组最多 16 条。非零 `offset` 只能原样传回 `nextOffset` 数字游标，绑定会话、任务版本、角色和授权 symbol。每个依赖实例最多保留 4096 个，淘汰或换代后须从首页重读。当前决定与待核项共用偏移；反馈按扫描的任务版本数推进。仅 `nextOffset === null` 表示结束，空反馈页也可能有后页。单页 JSON 超 64 KiB 明确报 503，可减小页长；单项仍超限需另行处理，不能按完整材料使用。

## 踩坑

`entryAt(taskId,revision)` 须从同库 `hub_journal` 按 `(task,revision)` 唯一键点查，缺版、串任务或归属不符阻断。当前 `TaskStore.history` 是全量查询，不可用它截页。运行总装经 `roleReader` 传入同库点查端口，本模块不自行打开数据库。

## 关键变更

旧卡创建后可能才收到回答。依据重分析只追加待核项、意图确认整批清除的规则，从创建版二分找该卡首次进入待核索引的位置，取前一版回答。卡号格式或索引顺序规则变化时需同步核对。
