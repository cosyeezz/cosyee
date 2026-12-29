---
paths:
  - server/src/session/segmentSources.ts
  - server/src/session/segmentHistory.ts
  - server/src/session/index.ts
  - server/src/session/segmentUsage.ts
  - server/src/session/segmentAnchors.ts
  - server/src/session/forkScope.ts
  - server/src/engine/adapters/declarations.ts
  - web/src/ui/flow/EngineSwitchBoundary.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/core/reducer/history.ts
  - web/src/core/reducer/delegate.ts
  - web/src/app/useSessionStream.ts
  - web/src/core/historyCache.ts
  - web/src/ui/flow/sessionActivity.ts
  - web/src/ui/context/usageTree.ts
---

## 概要

- `Sessions.history` → `historyVersioned`：无段沿用 `Transcripts.historyVersioned`。生产分段历史走 `numericSegmentHistory`；祖先按链上最早截止时间（每层取 `until ?? at`）只取连续封存前缀，再接本会话目录。有前缀但自身无段时尝试 `forkHead`，仍无自身段则不单独返回祖先。数字 `before` 排除该行及之后的记录，取上页 `range.startLine`；高位为拼接目录下标，低 32 位为非零行号，超出安全整数范围拒绝。尾部追加不重排旧页。前缀增删或换段使首页版本失效；旧游标越界会拒绝，须重新取首页。单独的数字游标不带目录版本，无法识别仍在界内的错位；跨页可比对响应的目录摘要。轮次、缓存点和压缩标记按前段开轮总数偏移。
- 缺失、损坏、身份不符或重复文件在 `entries` 原位返回一条 `system / segment_unavailable`，计一条、不计轮，不返回文件路径；空段和未打开段不占位。网页 reducer 在本地 `historyNotices(meta)` 保存提示，以全局轮次 `beforeTurn` 定位，前插时按段去重；纯提示页也保留，不创建对话轮。`ConversationView` 在缺段处断开插话分组，复用系统提示分隔线；首尾和纯占位页均可显示。首页重连两处 `unchanged` 均比较完整版本，健康命中免读正文；异常版先重读再判断。
- 分段 `version` 内部为 `s4.<目录摘要>.<页面摘要>`，两段各 43 位 base64url。目录摘要按最终拼接顺序纳入祖先和自身段身份、封存时间、定位状态、可用物理文件键与读到的异常段位置和原因；不含查询、大小或修改时间。正常向同一非空末段追加记录只改变页面摘要，新增段会改变目录。页面摘要保留查询、全部文件版本和异常版本。目录相同不代表正文快照一致：同文件原地重写、无 inode 时同路径替换、健康版本命中时未重读的异常都可能无法区分。无段沿用单文件版本。
- `segmentSources` 按根惰性定位，投影编号与文件名取 `segmentProjectionFile`（零段用宿主号）。原生段包括零段读正式原生编号，分叉可与宿主号不同；历史、用量、删除及共享核对共用 `fileId`，旧零段另保护宿主同名文件，不据此删除。历史与用量的解析端口须返回坏行和身份校验结果。历史每次请求从新到旧，在自身与所有入选祖先间统一认领物理文件（设备号和 inode，无 inode 时用规范化路径），不按宿主内段号去重。最新通过身份核对的段优先，身份不符不读正文、不占文件；重复处仍保留断点。消息与轮数定位共用 `locateHistoryTurns`。
- `Sessions.usage` 有段时已接 `segmentUsage`，主用量只在自身真实目录内认领，不拼历史前缀或 `forkHead`；委派和翻译另按费用链截止。无段时仍走原用量路径。运行库仅传 main 点，找不到回合的点计入主合计并单列 `unassigned`，此时已开始的运行段只能是部分或缺失。正式编号未补时，运行段按回合照计库中主用量和费用；原生段不以库点补算。已有首轮或所属主用量但无可计数据时标缺失；两者都没有的未补号空段不读文件、不计费且完整。
- `segmentUsage` 按请求编号在整个会话去重主用量，跨文件同号正文归最新匹配段并按该段计价。`readJsonlPoints` 对无编号点用内存 `WeakSet` 标记，接线须传原点对象，不能克隆；匿名点不按占位号合并或映射，显式 `#数字` 仍是正式编号，协议和落盘格式不变。原生正文已计入的同号迟到点不再列为未归段，也不使运行段降级；运行投影副本仍以库为准。只对本段已有主用量的运行段跳过 v2 投影；未归段点不影响其他段读投影。投影消息号不保证是请求号，接线方须在写入时保留对应关系，读端以 `projectionRequests` 提供消息号到运行库请求号的映射。没有映射的点须已按请求号标识或确属独立历史；不能用时间、金额或同回合猜测，旧数据缺证据时不能保证精确去重。
- `segmentPurgeTargets(sources, { otherBindings, readIdentity })` 异步交付 `targets` 和 `skipped`。`BindingSegments.otherBindings` 一批遍历其他会话的段及正式绑定，按根和实际文件编号保护共享引用，包括零段宿主名；正式绑定有原生引用时以适配器 `storageFor` 校验种类，不匹配、查询失败或绑定损坏时整批标为 `unknown`。`readPurgeIdentity` 单次读头 64 KiB，去 BOM、跳过空白行后检查所有完整行的顶层 `sessionId`，原生比文件编号，投影比宿主编号；身份冲突为 `mismatch`，坏行或无身份为 `unknown`，均保留文件。截断的末行不作证据。执行删除时仍须复核文件与引用。
- `segmentCaps` 从适配器声明投影 `forkScope`，`checkSegmentAnchor` 只准操作当前段，非零段首轮拒绝分叉（`first-turn`），不能从回退能力推断按消息分叉。

- 会话历史按轮分页：首页 `HISTORY_PAGE_TURNS` 轮，向上翻页 `useSessionStream.fetchOlder` → `prependHistory`（`reducer/history.ts` 的 `prependFromHistory`）把更早一页拼到前面。
- 按目标定位：`api.history(..., { locate })` 带上 msgId 或 toolUseId，服务端 `Sessions` 分页会返回从目标所在提问轮到当前页的连续区间，不留轮次空洞。`ensureLoaded(predicate, locate?)` 先翻一页，没命中再用 locate 拉一次；引用回跳和回复跳转都会传目标 id。
- 重连与缓存：`keepOlderTurns` 只在边界轮已到终态、且重叠消息 id 一致时保留旧轮；断线时边界轮还在运行的，重拉覆盖它的那一页。有效响应（包括 unchanged）会清空 `loadError`。历史请求带 `signal`，切会话或卸载时 abort；消费预取时，消费者的 signal 会接管取消。
- 服务端续读校验：分页缓存记录旧 offset 前 4KB 的 `endHash` 和文件 `dev/ino`，对不上就整份重读。claude、pi、codex 的 rewind 完成后调用 `Sessions.invalidateHistory(file)` 主动失效；首尾都没变、只改了中段的外部改写识别不了。
- 后台委派的最终状态只来自两处：完成 / 停止通知（`processEntries` 里 `noteDelegate` → `settleFromNotification`）和服务端任务快照（`applyDelegates`，快照只保留最近 50 个任务）。
- 每页解析时把本页通知收进 `DelegateNoteAt[]`（`buildFromHistory` 的 `notesOut`），会话流状态 `cur.delegateNotes` 累积已加载页的通知，并随 `historyCache` 一起缓存。
- 翻页时 `prependFromHistory(conv, older, startTurn, newerNotes, notesOut)` 先用已加载页的通知落定更早一页里的委派，再 `applyJobs()` 用任务快照兜底。

## 踩坑

- 子代理视图一直显示「进行中」、用时持续上涨（看起来像子代理跑了 1 小时以上）→ 委派调用在更早一页、完成通知在后面的页（中途 /compact 或用户续问后才完成），翻页只用本页条目构建，后台委派停在 running；翻页后也没重放任务快照 → 通知随页累积、翻页时重放，并在翻页后 applyJobs。
- 自我优化面板「看不到长任务」：长任务上报正常（`DelegateJobs.reportLongRun`，阈值 `monitor.longJobMs` 默认 20 分钟），优化后被转入「观察中」标签，不在「待处理」里。
- 服务重启 / 重连后会话流尾部子代理数变少 → 历史按轮懒加载（`HISTORY_PAGE_TURNS=1`），SessionDock 只用本地 `collectActivity(turns)` 统计，`keepOlderTurns` 对不上时整段换成首页，未加载轮的子代理全丢 → `mergeActivitySummary` 按服务端 `/activity` 汇总补 `PlaceholderRun` 占位行（e54500f，服务端汇总 5e4a0f8）。
- 统计页用量树只列有用量的子代理 → 树只从 `computeTokenUsage` / `sessionCost` 合并的 `merged` 建节点 → `addNoUsage` 把 `activity.subagents` 与 `byTool` 里剩余运行补成 `noUsage` 节点（金额 —、不计合计）（e54500f）。
