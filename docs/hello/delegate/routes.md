---
paths:
  - server/src/delegate/routes.ts
  - server/src/delegate/jobs.ts
  - server/src/delegate/limiter.ts
  - server/src/delegate/failure.ts
  - server/src/delegate/quota.ts
  - shared/src/protocol.ts
  - web/src/ui/context/Subagents.tsx
---

## 概要

委派路线 = 账号类型（group，唯一决定 backend）+ 模型 + 强度，配在 `SubagentConfig.delegate`：`default` 是默认路线，`agents[类型名]` 是代理类型自己的路线。生效优先级：类型自己的路线 > 智能体定义 > 默认路线。

- 路线解析（`routes.ts`）：`resolveRoute` 先走类型自己的路线链，取第一个可用类型；整条链不可用才退到默认路线链（原因写进 `fallbackReason`）；默认路线都不可用返回 null。可用 = 该 group 下有可用账号（`accountCandidates` 非空）且额度没被回避。默认路线先按看额度挑，链上全部额度用完时退回不看额度、取第一个有账号的（默认路线额度用完也没别的可退，照样跑）。
- 类型内账号挑选：`accountCandidates` 按「pinAccount → 默认账号 → 其余账号」排，额度用完的挪到末尾。运行中的同账号退避重试（最多 3 次）、同类型换号续接会话（`switchAccount`）都在 `jobs.ts`，与链无关。
- 链式回退：`SubagentRoute.fallbacks?: SubagentRouteStep[]`（`{group, model, effort}`，各项自己选模型与强度）。同一条路线里 group 只能出现一次（主类型也算，按 group 去重，不是按 backend：claude / api / kiro 三个 group 同属 backend claude）。`sanitizeRoute` / `sanitizeRouteSteps`（workspaces.ts）丢非法项与重复 group，数量上限 = group 总数 - 1。`routeChain` 把路线展开成单步路线数组（主类型去掉 fallbacks，备选由 `backendForGroup` 推 backend）；`ResolvedRoute.route` 永远是选中的那一步，不带 fallbacks，`chainIndex` / `chainSkipped` 记录第几项与被跳过的原因。`routeAvailability` / `ownRouteAvailability` / `routeStatus` 按链判断（任一类型可用即 ok，`routeStatus[*].chainIndex` 告诉界面生效的是第几项）。
- 启动失败（任务还没开始：`initialIsNewSession && responses.length===0 && notStarted`）：同类型全部账号失败后，`jobs.ts` 记下 `chainFailed`（`{group, own}`）调 `ctx.fallbackRoute`。`fallbackRoute` 顺序：自己链里下一个类型（kind=chain）→ 默认链第一个没失败的类型（kind=default；已经在默认路线上时 kind=chain）→ 同账号默认模型（kind=accountDefault，只做一次）。从自己的路线改走默认路线后传 `afterDefault`，之后只剩默认链里的下一个类型。没配备选的路线行为与旧版完全一致（没有 `chainInfo` 时 jobs 不传 `failed`）。
- 持久化：job 的 `persistedRoute` 记实际选中的那一步（单步路线）。需要原链时用 agent 名在当前配置里查（`nextChainGroup`：自己的链里有该 group 就用自己的链，否则用默认链），不把链写进 jobs.json。
- 路线固定：新会话在 `jobs.ts` 的 `start()` 接到委派时即解析并固定路线（存入 `gen.initialRouted`），立即发 `cosyee_delegate_route` 事件、写 `job.runRoute` 并落盘；排队等名额期间修改子代理设置不影响已派出的委派，`loop()` 直接使用固定路线（运行中换账号 / 回退 / 后端上报实际模型时仍正常更新）。前端委派卡片（`resolveDelegateRoute` / `runParams` / `inferRunSource` / `isSubSourceSubscription` / `SubagentList`）一律不读当前子代理设置兜底，未收到路线且无模型/用量时显示中性图标占位。
- 并发上限（`limiter.ts` / `jobs.ts`）：本地委派按「工作区 + 代理类型」（`${pathKey(cwd)}|agent:${agentName}`）分别计数，不同类型互不占名额；上限配在 `SubagentConfig.delegate.maxRuns`（默认同时运行上限，整数 1..64，缺省 `DEFAULT_DELEGATE_MAX_RUNS = 12`）与 `agentMaxRuns`（代理类型单独上限，缺省跟随默认），由 `delegateMaxRunsFor` 解析并经 `DelegateCtx.maxRuns` 传入。`WorkspaceLimiter` 按 key 记录最新上限：调大时下一次获取或归还按 FIFO 放行队首等待者，调小不打断已运行任务。远端机器（`remote:<machine>`）仍按目标机器单独计数、沿用默认上限 12。

## 中途失效

任务已有输出或工具调用后断掉：同类型换号续接沿用旧行为；同类型全部账号失败后**不切换到其他类型**，路线链配了备选（`ctx.chainInfo(agent, group).hasChain`）时按「账号中途失效」结束。没配备选时仍是普通报错。
- 通知 `error` 字段（`formatDelegateNotification` 截 200 字）只放摘要：`账号中途失效：Kiro 全部账号不可用（额度已用完）；链里下一个可用类型：CodeBuddy。详情见 result_id`（`staleSummary`）。
- 结果正文（`storeResult`、`delegate_result`、前台 `format()` 同一份 `staleBody`）写全：失效的账号类型、各账号报错、已有部分输出（`collectPartialOutput`）、已改文件、链里下一个可用类型（没有写无），以及给主代理的指引（核实工作区和部分输出，再决定交给下一个类型、自己完成或先修正）。
- `delegate_send` 续接前的账号检查：同类型换号保持现状；同类型全部不可用且配了备选时不跨类型迁移，同样按「账号中途失效」结束。

## 界面

`Subagents.tsx` 的 `RouteCards`（基于 kit `SortableList`）把路线画成 [主类型, ...fallbacks] 的折叠卡片，卡片 id = 账号类型：收起一行「把手 · 主类型 / 备选 N · 品牌图标 · 类型 · 模型 · 强度 · 删除」，展开后是账号类型 / 模型 / 思考强度下拉；主卡片默认展开，新加或换了类型的卡片自动展开。拖把手（键盘 ↑↓）改优先级：重排后第 1 张成为主类型，`backend` 由 `backendForGroup` 推出，类型没变才保留主路线专属字段（`accountId` / `pinAccount`）；删掉主卡片时第一个备选升为主；只剩一张不可删。代理类型行第 1 张的账号类型菜单多「跟随默认」（选它删掉单独路线）；跟随默认时只显示账号类型下拉，不显示卡片。本路线已用的类型在各下拉里置灰（`buildGroupMenuItems` 的 `usedGroups`）。`formatRouteSummary` 的 `fallbackTexts` 给摘要加「→ 备选」。

「同时运行上限」（`MaxRunsField`，选项 1/2/3/4/6/8/12/16/24 个）：默认路线卡片里写 `delegate.maxRuns`（选回 12 = 删字段），代理类型行写 `agentMaxRuns[name]`（「跟随默认（N 个）」= 删键，空对象删字段）；`useToolDraft.sameSubagentConfig` 比较这两个字段。

## 踩坑

- 回退类型 `DelegateRunFallback.to` 新增 `chain`：`shared/src/protocol.ts`、`record.ts`、`mcp.ts`、`SubagentStatsDock.tsx` 四处校验 / 文案要一起改，漏一处历史记录里的链式回退会被丢掉。
- 中途失效判断用 `classifyFailure` 的 kind（quota / auth / transient / rate_limit）；fatal（如模型错误）不算账号失效，仍是普通报错。
