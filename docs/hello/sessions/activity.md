# 会话活动汇总（/activity）

历史按轮懒加载后，前端已加载的轮次不全，会话级统计（子代理、技能、MCP、工具与技能次数）不能再从前端 conv.turns 聚合，改为以服务端汇总为准。

会话列表、单条摘要、草稿占位、账号、历史附加字段与跨分支用量由 `server/src/session/index.ts` 的 `createSessions` 只读拼装。`server/src/session/transcripts.ts` 保留文件扫描与缓存；列表先过滤隐藏和删除，再扫描。

## 接口
- `GET /api/sessions/:id/activity?cwd=<cwd>` → `SessionActivity`（类型见 `shared/src/activity.ts`）。
- 路由在 `server/src/http.ts`（搜 `/activity`），活动与历史技能正文统一经 `server/src/session/index.ts` 查询，共用一份活动缓存。服务实现在 `server/src/activity.ts` 的 `SessionActivityService`，纯计算函数是 `computeSessionActivity`。
- 历史技能展开：汇总的 `skills[].historyId` 关联调用时的正文。服务端在活动缓存中单独保存 kit 的 tool_result 和 Claude 的 isMeta 正文，汇总不传全文。前端 `sessionActivity.ts` 合并未加载轮次时保留标识，`SkillPanel.tsx` 展开时才请求 `GET /api/skills/content`（name、cwd、session、historyId）。命中原文返回 `fromHistory: true`，缺失时按内置技能注册表或磁盘扫描结果补读，并标注来自磁盘。只测完整历史会漏掉默认只加载末轮时的展开问题。
- 字段：`subagents[]`（原生子代理 + 委派，含已被内存淘汰的委派）、`skills[]`、`mcp[]`（不计 cosyee 内置 MCP）、`toolCalls{name:{main,sub}}`、`skillCalls{name:{model,user,sub}}`、`sessionMsgs[]`（会话间消息收发，见 collab/session-send「会话往来面板」）、`version`。
- `turn` 是全量活跃分支里从 0 开始的绝对轮序号，和 history 分页的 `range.startTurn`、前端 `turnOffset` 一致。rewind 后废弃的分支不计入；fork 会话沿 `forkSrcOf` 链合并源会话。

## 缓存与版本
- 缓存键 = 转录文件 `size.mtime` + 链上各会话委派 `index.json` 的 mtime（index 缺失回退 `jobs.json`），命中就不重算；LRU 默认若干会话；inflight 按 `id+cwd` 复用。
- 主转录解析复用 `Sessions.parsedHistory`（与 history 共享增量解析缓存）；原生子代理 jsonl+meta 按 mtime+size 模块级缓存（`NATIVE_SUBAGENT_CACHE_MAX`）。
- `DelegateJobs.writePersist` 约 200ms 一次，index 快照序列化没变就不调 `upsertIndex`；`upsertIndex` 合并后与盘上内容相同也不写——保持 index.json mtime 稳定，否则运行中会话 activity 缓存次次失效。
- `listUsage` 按单个 `<toolUseId>.jsonl` mtime+size 缓存、并发 16；`readIndexFile` / `readJobsAsync` 异步带缓存（同步版仅留给启动恢复）。
- 内存中实时委派状态（`Manager.liveDelegateIndex` → `DelegateJobs.indexSnapshot`）在返回前叠加，**不改变 `version`**。前端判断是否变化时不能只比 `version`。

## 委派不淘汰索引
- `~/.cosyee/delegates/<sid>/index.json`：每个委派一条（toolUseId、conversationId、描述、agent、background、state、起止时间、route），由 `DelegateJobs` 经 `persist.upsertIndex` 写入，**不受内存 `MAX_JOBS=50` 淘汰影响**。`jobs.json` 仍然只保留 50 条，用于重启续跑。
- 旧会话没有 index.json 时，首次读取用 `jobs.json` 加上 `<toolUseId>.jsonl` 回填一次（`DelegateRecorder.backfillIndex`）。
- 代码在 `server/src/delegate/record.ts`（`readIndex`、`upsertIndex`、`indexMtime`）。

## 前端会话列表摘要
- 普通删除保留网页本地草稿，迟到撤回仍归原会话。单个和批量永久删除都返回实际清除的 `purgedIds`（含关联会话）。单个删除关联组中途失败时，HTTP 错误响应也带上已删的编号，界面仍提示失败并重拉已删除列表。发起页只清这些编号的草稿、待确认发送、暂存原文、回退和回复记录，失败项保留；发起页在本页存续期间拦截永久删除编号的迟到写入，断线不清；其他浏览器页面不拦。详见[输入框草稿](composer-draft.md)。
- 与 `/activity` 统计分开：`web/src/app/useSessionSummaries.ts` 按会话编号保存 `SessionSummary`。目录（含协作）、置顶、阶段列表和单独打开的阶段只存编号；最后一个引用消失才回收。换号与交接框也按编号取最新摘要。
- `replaceList` 按列表替换顺序，同列表只接受最后发出的请求。完整快照和 `updateSummary` 共用本地发起序号。每个会话记录快照序号和局部写入的字段序号；不比快照新的整行忽略，否则只保留晚于该请求写入的字段，清掉其余字段序号。内容相同沿用原对象。单条更新不创建成员；列表或阶段单查在途时，所有完整行都按编号暂存最新版本，等响应确认成员再合并。打开的阶段视图单独引用该行，阶段列表为空也不移除。关闭阶段视图、主动切换或新建会话、切换工作空间、整体刷新时，旧的阶段单查失效；没有其他请求在途时清空暂存。阶段单查核验通过后同步落地，选择和阶段视图写入时同步更新引用。关闭或换阶段时同步释放旧阶段的临时引用，即使同批打开又关闭也不残留；其他列表仍引用的摘要保留。启动恢复、自动选中置顶或第一行、删除后自动切走不作废单查。阶段打开时，外层目标优先取 `stageView.prev.replacement`，未替换才取进入前的 `prev.sel`；阶段关闭时取当前选择。启动只补空的外层会话。核对上次会话时，同目录连续重拉就跟随最新请求，不等被取代的旧响应；请求失败、曾连上后断开（连接订阅按通知顺序累计，含同批连接再断开、登记前断开）或目录移除都结束等待，首次尚未连接仍等目录响应，不定时重试，也不再补读移除的目录。核对或跨目录切换结束后，按最新的目录成员、置顶顺序和摘要重新判断，首项消失则看下一项，置顶已空则回到当前目录列表，不打断嵌入或最大化的阶段。
- 分支前后、计划交接和异步配置记忆用 `watchSelection` 核对选择次数；内部恢复或刷新同一编号不计，用户再点同一编号仍计。切走又切回也不自动跳转，已建会话提示见侧栏。单会话自身配置仍按编号更新。
- 单删、批删在发出时取票。只有此后发起的列表重新列出该行才保留，推送、局部修改和单查不算。删除确认时，较早发出的列表和所有在途阶段单查都要过滤已删编号。外层会话被删，按确认时最新的当前目录显示顺序、置顶顺序依次选下一项（含同批尚未渲染的变化，跳过本批删除目标），没有则用草稿。阶段打开时只记替换目标（会话编号和目录，或新草稿目录）。移除工作空间不关闭阶段，即使移除的是阶段目录；只有外层目标所在目录被移除，才改记新当前目录的草稿，没有目录则清空目标。目标再次被删就重新选，只有阶段本身被删才退出阶段。退出时，未替换的恢复原选择和进入前的配置，本页或服务端对该会话自身的配置更新优先，阶段改过的默认值不参与恢复，不重复记已读；替换的走正常打开流程，届时才预取历史、清未读或按摘要恢复草稿。新草稿在记下的目录按引擎和账号记忆初始化，不用阶段目录。
- 工作空间本地变更时若尚无完整列表或重拉在途，立即另取完整列表，不让旧应答覆盖。首次读取本身失败，或还没有完整列表且补拉失败时连接在线，都显示启动失败页。断线期间补拉失败则等待连接；首次连上或重连时，若仍缺完整列表且没有在途读取，补拉一次。已有完整列表时保留列表，只按 WebSocket 连接状态决定是否提示：断线静默，在线失败均提示（含 502/503/504 和 TypeError）。改名、清未读失败时，仅当字段序号仍属于该次乐观写入才回退。
- 会话通知只用 `sessions.changed`。`server/src/session/changes.ts` 在首次标脏后固定 150ms 发一批，按编号去重，进程共用随机 `epoch` 和递增 `seq`。核验期间的新变化进入下一批，串行发布，发出时才取序号。
- 单行还是目录：已列出时，`Sessions.cachedSummary` 复用 `summary`。监听版本一致直接用内存扫描结果；刚写过 JSONL 时只按缓存路径异步 `stat`，复用 `Transcripts.scanFile` 核验这一个文件，不重新定位或枚举目录。核验完成后同步现读标题、账号、互动和协调器阶段；目录及置顶则整批查标题和互动。`server/src/session/summaryAccounts.ts` 接入各引擎的账号来源，判断默认账号和绑定账号是否缺失。目录、置顶（含执行中占位）及推送各自在最后一次同步拼装中按引擎和账号复用可用性结果，不跨异步等待或批次。每批最多 20 条，跨批最多 4 个核验，整批最多等 100ms。慢文件退到 `dirs`，已就绪的行仍随本帧发出；未结束的读取继续占名额，不再补发。未列出、文件缺失、读取失败、事实不确定或超过 20 条均按目录校正。已确定要重拉的目录不再单独核验。
- 新建、删除、恢复和移动按目录失效，移动含两端；核验中同一会话又标脏且换目录，本帧不发旧行，下一批校正两端；目录未变仍现读发布。受影响集合列入 `scopes`（pins、stage、deleted、workspaces）。找不到目录且无可靠摘要时四项一起失效，网页整体校正，包括所有已加载目录。
- `useSessionSummaries` 按服务端序号丢旧批，不因跳号重拉。`items` 用新的本地票覆盖已有完整行（省略字段清除），不增删成员。`MainApp.tsx` 按批立即重拉指定目录和集合；断线重连或进程变化时作废旧请求，整体刷新。改名、置顶、删除和恢复成功不再额外刷新。

## 前端
- 汇总放在 `web/src/core/activitySummary.ts`：按 sessionId 的 12 条 LRU + `activeId` 指针（`setActiveActivitySession` / `keepActivitySummaryFor` 只切指针，不清其他会话），切回立即显示缓存再后台刷新；比较用 `version + delegateOverlayKey`，没变化不替换引用。`web/src/app/MainApp.tsx` 只在首载 / 切会话、轮结束（running true→false，轮开始不拉）、委派快照变化、重连（`reconnectEpoch`）时拉取（搜 `sessionActivity`）。
- 右栏其他数据同样按会话 12 条缓存：subCosts / sessionUsage（MainApp）、账号轨迹（useSessionAccount）、useSubagents。
- 右栏渲染：ContextPanel 等 memo；`useThrottledTurns` 在运行中把 turns 节流到约 1s；`ContextPanel hidden` 收起时自定义比较器跳过重渲染，展开立即更新。
- 会话流 SessionDock：`web/src/ui/flow/sessionActivity.ts` 的 `mergeActivitySummary` 处理三类数据：
  - 子代理按汇总顺序排列。未加载轮建占位行（`turnId = t<turn>`、`placeholder`），点开时 MainApp 的 `onOpenSubagent` 先 `ensureLoaded` 到那一轮。
  - 子代理列表（`SubagentList.tsx`）按 `resolveDelegateState` / `isDelegateUnfinished` 分组：未结束（running / resuming / paused）始终置顶逐行显示；已结束（done / error / stopped）保持原顺序，超过 3 条时在未结束行下方折叠成一行「已结束 N · ✓a · ⚠b · ⊘c ▸」（只列非零计数，⚠ 用错误红 `--tk-err`），点击展开 / 收起，默认收起；≤3 条不折叠平铺。跑完自动并入已结束组，不改展开状态；展开状态存组件 state，切会话随 `SessionDock` 的 key 复位；`SubagentOverlay` 复用同一组件。汇总行展开时加 `is-sticky`，吸在面板标题行下方（`top: calc(var(--dock-sticky-top) + var(--dock-head-h))`，不透明底 + 底边线）；收起时若它正吸顶，`useCollapseAnchor` 会在点击前记下位置、收起后在 layout effect 里修正最近滚动容器的 `scrollTop`，让视图停在该行，未吸顶时不改滚动。dev 场景 `/?dev=flow&many=1` 有 44 个子代理（3 进行中、41 已结束）。
  - 已加载的委派行缺 `route` 时（`withSummaryRoute`）用汇总里的 route / model / effort / 类型补上。路线事件 `cosyee_delegate_route` 只随实时流推送、不写进主会话 jsonl，重开会话后从历史还原的委派没有 route，SubagentList 会判为路线未定、行首画通用 `tool-agent` 图标（d028d7d9）。
  - 更早的技能从汇总补到前面。
  - MCP 未加载的调用次数记在 `hidden` 上，McpPanel 详情里会提示。
  - 纪要面板（`DecisionPanel.tsx`）同样挂在 `SessionDock` 末尾，数据来自 `core/decisions` 按会话缓存。面板始终默认收起（`live` 固定 `false`），活动轮含 `record_decision` 工具步骤时只让标题流光、图标书写并显示「正在记录纪要 … 共 N 条」，不自动展开；标题为「已记录 N 条纪要」，有归档时追加「 · 已归档 M 条」（`useDecisionArchived`）。展开后列表底部在 M > 0 时有「查看归档 ▸」，点击才请求 `GET /api/sessions/:id/decisions/archive`，按版本只读列出已不在当前纪要中的条目，无纠正按钮、不回写纪要；会话切换 / 卸载时作废在途请求并复位展开状态。所有 `DockPanel`（子代理、技能、MCP、纪要）标题行展开时加 `is-sticky`，吸在会话滚动区顶部（主会话流在顶栏下沿，由 `.cz-app__flow .cz-dock { --dock-sticky-top: var(--top-h, 52px) }` 让位；子代理浮层为 0），不透明底 + 底边线；收起时与子代理汇总行共用 `useCollapseAnchor`，仅在吸顶状态下先修正 `scrollTop` 再收起，未吸顶不动滚动，收起态外观不变。`useCollapseAnchor.ts` 向上查找最近可滚动祖先，找不到时回退页面视口（`/?dev=flow` 的文档滚动）。行尾 `#3` 点击后由 `SessionDock` 的 `loadDetail` 读 `/api/sessions/:id/notes/3`；正文、详情和旧归档见 [会话纪要](../plan/intent-and-decisions.md)。
- 统计页：`web/src/ui/context/usageTree.ts` 列出没有用量的子代理（`noUsage`，金额显示 —）。`tools.ts` 的 `sessionToolCallCounts`、`sessionSkillCallCounts` 取「汇总 + 进行中轮」与本地两者中的较大值，供 ContextPanel 与 CallsCard 使用。
- 测试：`web/src/ui/flow/sessionActivity.test.ts`、`web/src/ui/context/usageTree.test.ts`、`web/src/ui/context/tools.test.ts`。

## 测试
`server/src/activity.test.ts`
