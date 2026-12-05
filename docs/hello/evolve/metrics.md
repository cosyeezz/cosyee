---
paths:
  - server/src/evolve/helloEvents.ts
  - server/src/evolve/metrics.ts
  - server/src/evolve/service.ts
  - server/src/hello/skill.ts
  - web/src/ui/evolve/MetricsTab.tsx
  - shared/src/evolve.ts
---
# 指标与 hello 查询事件

## hello 查询事件

- hello CLI（`helloCliSource` 生成的脚本）在 root / open / read / section / miss 执行后调 `postEvent` → `POST /api/evolve/hello-event`（agent token 路由，在 `AGENT_EXACT_ROUTES`）。1 秒超时，任何失败都吞掉，不影响命令输出。
- 事件字段：`wsKey`（主仓库，worktree 归主仓库）、`cmd`、`sessionId`（`COSYEE_SESSION_ID`）、`args`、`leaves`（读到的叶子 rel）、`paths`（这些叶子 frontmatter 的 paths 合并）、`hit`。read --path 未匹配、section 没有补充、miss 时 `hit:false`。
- 存储 `<数据目录>/evolve/hello-events.jsonl`（`HelloEventStore`），保留 60 天，服务启动和每小时扫描时 `prune`。请求体由 `normalizeHelloEvent` 校验截断（列表 ≤50 项、每项 ≤300 字）。
- `COSYEE_SESSION_ID`：主会话由 manager 注入；委派的 claude 后端由 `BackendRunOptions.parentSessionId` 注入父会话 id。codex / acp 后端是共享长驻进程，不注入，它们的事件没有 sessionId（不进叶子准确率）。
- 自我优化开关关闭时也记录（只用于指标）。

## 指标页

- `GET /api/evolve/metrics` → `EvolveService.metrics()`，结果缓存 5 分钟；`?force=1`（面板顶部刷新）重算。纯计算在 `metrics.ts` 的 `computeMetrics`，近 7 天 / 30 天两个窗口。
- 会话归属工作区：`findCwd`（server.ts 传 `sessions.findCwd`）→ `helloWsKeyOf`（结果按 cwd 缓存）；拿不到时只按 hello 事件归属，标「样本偏」（`helloOnlySample`）。
- hello 每个工作区：
  - 使用率 = 第一次 Grep/Glob/Read 之前先查过 hello 的会话 / 有检索或 hello 的会话（只看主会话调用）。
  - 叶子准确率：hit 的 read 事件之后 30 分钟内（遇到同会话下一个 hello 事件截止）的 Read/Edit/Write 至少一个落在事件 paths 内；之后没开文件的事件不计。摘要里的路径去掉「 [范围]」后缀，相对工作区根比较；不在根下（worktree）时按路径段后缀匹配。
  - 改前检索：第一次写工具前的 Grep/Glob/Read 次数，用了 hello 的从首次 hello 起算，分两组求均值；之后没改文件的会话不计。主会话 Grep/Glob 摘要没有路径，只按次数算。
  - 可能过期（`staleLeafCount`）：只看文件级且只属于一个叶子的 paths，文件最近一次提交晚于叶子最近一次提交即算；一次 `git log --since=1.year`，只对有事件的工作区跑。
  - 未命中：`kbMiss` = 近 30 天 `hello:<ws>` 的 `hello.miss` 命中数；`missRate`（7 / 30 天窗口）= hello.miss 命中数 / 该窗口 hello 查询事件数。均按 (对象, 上报点) 数 `hits`（`metrics.ts` `pointHits`），legacy 记录不计。
- 子代理（`monitor.jobsSince`）：任务数、成功率（state=done）、平均重试 / 耗时 / 工具调用（按 jobId 数 calls）、上下文峰值中位数；重委派 / 越界 / 报错率 = `agent:X` 的 `sys.redelegated` / `sys.out_of_scope` / `sys.job_error` 在窗口内的 hits 数 / 任务数（按 (对象, 上报点) 计，legacy 不计）。
- 面板：「运行」页的「指标」子页（`RUN_TAB`）；`MetricsTab` 用 `cz-evolve-tbl` 两张表，格内「30 天 (7 天)」。dev 预览 `?dev=evolve&mock=src&tab=run` 有 `mockMetrics`。
