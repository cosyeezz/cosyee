# 会话活动汇总（/activity）

历史按轮懒加载后，前端已加载的轮次不全，会话级统计（子代理、技能、MCP、工具与技能次数）不能再从前端 conv.turns 聚合，改为以服务端汇总为准。

## 接口
- `GET /api/sessions/:id/activity?cwd=<cwd>` → `SessionActivity`（类型见 `shared/src/activity.ts`）。
- 路由在 `server/src/http.ts`（搜 `/activity`），服务实现在 `server/src/activity.ts` 的 `SessionActivityService`，纯计算函数是 `computeSessionActivity`。
- 字段：`subagents[]`（原生子代理 + 委派，含已被内存淘汰的委派）、`skills[]`、`mcp[]`（不计 cosyee 内置 MCP）、`toolCalls{name:{main,sub}}`、`skillCalls{name:{model,user,sub}}`、`version`。
- `turn` 是全量活跃分支里从 0 开始的绝对轮序号，和 history 分页的 `range.startTurn`、前端 `turnOffset` 一致。rewind 后废弃的分支不计入；fork 会话沿 `forkSrcOf` 链合并源会话。

## 缓存与版本
- 缓存键 = 转录文件 `size.mtime` + 链上各会话委派 `index.json` 的 mtime，命中就不重算；LRU 默认若干会话。
- 内存中实时委派状态（`Manager.liveDelegateIndex` → `DelegateJobs.indexSnapshot`）在返回前叠加，**不改变 `version`**。前端判断是否变化时不能只比 `version`。

## 委派不淘汰索引
- `~/.cosyee/delegates/<sid>/index.json`：每个委派一条（toolUseId、conversationId、描述、agent、background、state、起止时间、route），由 `DelegateJobs` 经 `persist.upsertIndex` 写入，**不受内存 `MAX_JOBS=50` 淘汰影响**。`jobs.json` 仍然只保留 50 条，用于重启续跑。
- 旧会话没有 index.json 时，首次读取用 `jobs.json` 加上 `<toolUseId>.jsonl` 回填一次（`DelegateRecorder.backfillIndex`）。
- 代码在 `server/src/delegate/record.ts`（`readIndex`、`upsertIndex`、`indexMtime`）。

## 测试
`server/src/activity.test.ts`
