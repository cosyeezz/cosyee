# 会话活动汇总（/activity）

历史按轮懒加载后，前端已加载的轮次不全，会话级统计（子代理、技能、MCP、工具与技能次数）不能再从前端 conv.turns 聚合，改为以服务端汇总为准。

## 接口
- `GET /api/sessions/:id/activity?cwd=<cwd>` → `SessionActivity`（类型见 `shared/src/activity.ts`）。
- 路由在 `server/src/http.ts`（搜 `/activity`），服务实现在 `server/src/activity.ts` 的 `SessionActivityService`，纯计算函数是 `computeSessionActivity`。
- 字段：`subagents[]`（原生子代理 + 委派，含已被内存淘汰的委派）、`skills[]`、`mcp[]`（不计 cosyee 内置 MCP）、`toolCalls{name:{main,sub}}`、`skillCalls{name:{model,user,sub}}`、`sessionMsgs[]`（会话间消息收发，见 collab/session-send「会话往来面板」）、`version`。
- `turn` 是全量活跃分支里从 0 开始的绝对轮序号，和 history 分页的 `range.startTurn`、前端 `turnOffset` 一致。rewind 后废弃的分支不计入；fork 会话沿 `forkSrcOf` 链合并源会话。

## 缓存与版本
- 缓存键 = 转录文件 `size.mtime` + 链上各会话委派 `index.json` 的 mtime，命中就不重算；LRU 默认若干会话。
- 内存中实时委派状态（`Manager.liveDelegateIndex` → `DelegateJobs.indexSnapshot`）在返回前叠加，**不改变 `version`**。前端判断是否变化时不能只比 `version`。

## 委派不淘汰索引
- `~/.cosyee/delegates/<sid>/index.json`：每个委派一条（toolUseId、conversationId、描述、agent、background、state、起止时间、route），由 `DelegateJobs` 经 `persist.upsertIndex` 写入，**不受内存 `MAX_JOBS=50` 淘汰影响**。`jobs.json` 仍然只保留 50 条，用于重启续跑。
- 旧会话没有 index.json 时，首次读取用 `jobs.json` 加上 `<toolUseId>.jsonl` 回填一次（`DelegateRecorder.backfillIndex`）。
- 代码在 `server/src/delegate/record.ts`（`readIndex`、`upsertIndex`、`indexMtime`）。

## 前端
- 汇总放在 `web/src/core/activitySummary.ts` 这个小 store 里（`useActivitySummary`、`setActivitySummary`）。`web/src/app/MainApp.tsx` 在首载、一轮结束、委派快照变化时拉取（搜 `sessionActivity`）；重连不触发拉取。内容整体比较，没变化就不替换引用。
- 会话流 SessionDock：`web/src/ui/flow/sessionActivity.ts` 的 `mergeActivitySummary` 处理三类数据：
  - 子代理按汇总顺序排列。未加载轮建占位行（`turnId = t<turn>`、`placeholder`），点开时 MainApp 的 `onOpenSubagent` 先 `ensureLoaded` 到那一轮。
  - 已加载的委派行缺 `route` 时（`withSummaryRoute`）用汇总里的 route / model / effort / 类型补上。路线事件 `cosyee_delegate_route` 只随实时流推送、不写进主会话 jsonl，重开会话后从历史还原的委派没有 route，SubagentList 会判为路线未定、行首画通用 `tool-agent` 图标（d028d7d9）。
  - 更早的技能从汇总补到前面。
  - MCP 未加载的调用次数记在 `hidden` 上，McpPanel 详情里会提示。
- 统计页：`web/src/ui/context/usageTree.ts` 列出没有用量的子代理（`noUsage`，金额显示 —）。`tools.ts` 的 `sessionToolCallCounts`、`sessionSkillCallCounts` 取「汇总 + 进行中轮」与本地两者中的较大值，供 ContextPanel 与 CallsCard 使用。
- 测试：`web/src/ui/flow/sessionActivity.test.ts`、`web/src/ui/context/usageTree.test.ts`、`web/src/ui/context/tools.test.ts`。

## 测试
`server/src/activity.test.ts`
