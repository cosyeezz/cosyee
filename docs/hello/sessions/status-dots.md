---
paths:
  - server/src/state.ts
  - server/src/stops.ts
  - server/src/session/coordinator/retry.ts
  - server/src/session/coordinator/retryPolicy.ts
  - server/src/session/coordinator/concurrencyGate.ts
  - web/src/ui/flow/StopNotice.tsx
  - shared/src/protocol.ts
  - web/src/ui/sidebar/SessionRow.tsx
  - web/src/ui/sidebar/PinnedRail.tsx
  - web/src/ui/sidebar/SessionCard.tsx
  - web/src/ui/sidebar/SessionCard.css
  - web/src/ui/header/SessionHeader.tsx
  - web/src/ui/header/SessionHeader.css
  - web/src/ui/kit/SessionAvatar.tsx
  - web/src/ui/kit/SessionAvatar.css
  - web/src/ui/kit/portraits/
---

## 概要

- 侧栏、协作、详情卡、换号与交接只用 `running` 判断执行，非当前会话的可操作停止读 `actionableStop`（停止记录存在且非 retrying、compacting；缺省为否），待答可遮住停止点，不能从点色推断。当前流仍使用引擎业务帧。
- `SessionSummary.phase` 来自协调器。目录与置顶批读待投递和暂扣，推送在文件核验结束后按会话现读 `state(id)`，不缓存队列结论；遇到损坏记录或读取异常按目录校正。全局排空只在开始、撤销真正改变状态时各通知一次已列出的目录及置顶、阶段两个集合；仅 hold 不通知。引擎上报、压缩、交接即使不改点色也通知。待答读内存标记；读取信箱失败仅查询降级，流程判断仍抛错。流程阶段与执行事实不能互推：仅排队或重试可能没有进程，待答、交接、压缩可能仍在执行。
- 摘要直接调用 `DotState.indicators`（server/src/state.ts），由纯函数 `sessionIndicators` 派生 `running` 与 `dot`（`SessionDot`，shared/src/protocol.ts），计入原生与委派活跃后台，不计常驻。
- 交接中断时 `markHandoffUnread` 将每个来源最近的交接编号和提醒次数随蓝点原子保存（缺省 0）。查看只清蓝点，记账前重启或从正式入口同目标重试都保留去重键，确认再失败不复亮。重试清进度不算忽略；同目标正式重试再失败仍向实时订阅发送 `clear → preparing → failed`，不能用蓝点去重拦截终态。冷恢复用 `hasHandoffNotice` 只读核对已保存的提醒键，即使交接库尚未记账，恢复失败快照时也向已有订阅广播 `failed`，中途和之后订阅读到同一失败，不重亮蓝点。已同步的相同失败不重复广播；确认错误变化、改选目标或显式忽略后下次重试失败才再次标未读。「知道了」和普通消息消费旧失败并同步 `clear`，不打断补确认。当前交接成功仍广播 `done`；同来源较新的中断提示被消费后，历史交接静默完成，不覆盖当前进度。永久删除一并清除去重键和内存失败快照。
- 运行点只读执行器最近一次 `onStatus` 上报的 `reportedStatus`。热进程投递等待开轮时，`status` 可临时从 idle 变为 starting 而没有状态通知；订阅和协调阶段仍用 `status`，运行点不据此置顶或阻止未读。
- 优先级：attention（待回应）> waiting（等后台）> running（执行中）> error（出错停下）/ retry（等待自动重试）> unread（已完成未查看）；null 为空闲。
- error / retry 来自停止记录 `StopStore`（state.json 的 stops）。waiting、retrying、compacting 显示 retry，运行中优先显示 running。gave_up、stopped 显示 error。
  - `DotState` 内部 `stopMarks` 镜像 stops：构造时从 state.json 载入，运行时由 manager 订阅 `stops.onChange` 调 `dots.setStop`，变化后交给 `sessions.changed` 合并发布。队列业务帧顺带记录待投和暂扣原因，即使状态点未变也通知阶段变化。
  - 重试通过本机系统头发送，预留前复核同一条 `retrying` 记录、账号、目录、实例和关停代次。未决投递先查命令行历史：已收到则确认并续跑，明确没收到才按原批次重投，无法判定时停下让用户选。保留停止记录的外部通知可凭信箱来源恢复投递，仍受未决、待答卡和流程暂扣限制。
  - 重试系统头写出后失联，等原进程退出、确认仍未决后，停止记录按系统头编号提示重新发送或放弃。用户处置前不会自动再发；断电重启后仍先查历史。
  - 协调器按 `retryPolicy` 分类、排期并在启动规划完成后注册轮询。交接先撤排期再校验，不等普通空闲；切号、借号压缩和普通重试先核对空闲与引擎可用性。持久化待答卡和错峰恢复也算忙碌；到点压缩尚未开始就遇忙，原排期留到下一轮，只有真正失败才记错误。选完换号配置再核对排期，手动重试和换号不能同时占用。发送失败和账号诊断按开始时的停止快照收尾，包括当时没有记录的情况。
  - 停止不排在重试发送后面：驱动启动中取消本次启动信号，已开轮但发送未返回时直接中断该轮；投递确认仍由信箱处理。
  - `StopStore` 每次写入都换记录身份，异步收尾通过 `replaceIfCurrent` 只改自己持有的快照，写后仍归属才标未读。取消、改期、同值重写都会使旧操作失效；回合成功不清除回合中另写的记录。
  - 发送失败和账号诊断收尾时，受理已清空旧记录就按空位处理：未确认投递提示重发或放弃，缺配置提示设置，普通失败报错，不复活已清掉的重试。同一投递的引擎写停成功后，投递改用新快照收尾；即使进程先退出，也只提示仍未决的同一预留。用户改期、同值重写或别的流程写下的记录不能覆盖，队列仍刷新；账号诊断不接手引擎写停。归属在本会话引擎轮到执行该次投递时登记（早于冷启动），同一引擎上多次投递重叠时写停归最早登记的一次。队首投递失败的原因一直保留到处置；用户又发消息后只允许同一原因再提示一次，自动唤醒不重复提示。
  - 查看会话（viewed / subscribe）只清 unread，不清 error / retry；停止记录被清除（用户发消息、回退、删除、重试成功）后才消失。
- 前端主会话头像：侧栏行、置顶、搜索与收起置顶栏复用同一枚动漫头像，根节点是 `<span class="ui-avatar ui-session-avatar">`（`web/src/ui/kit/SessionAvatar.tsx`，七个引擎 × 七种状态的立绘在 `web/src/ui/kit/portraits/<引擎>/<状态>.svg`，共用角标在 `web/src/ui/kit/portraits/mark/`，按项目资产以 URL 引用并用 `<img>` 加载，不内联 SVG）。首个子元素是 `<img class="portrait" width={size} height={size}>`，非空闲态另叠一个 `<span class="corner">`（内含 `<img class="signal">`，running 时再加两个 `<img class="beat">`）；常规 28px、收起栏根加 `is-compact` 时为 22px。根节点 `role="img"`，带 `data-engine="claude|agy|pi|codex|kirocli|codebuddy|dsh"` 与 `data-state="idle|attention|waiting|running|error|retry|unread"`；可访问名格式为「引擎名，状态文案」，收起栏行按钮的可访问名同时保留行名称。引擎取有效值 `s.engine ?? s.config?.engine ?? 'claude'`（web/src/app/useSessionAccount.tsx:65-67），头像组件对缺失或未知引擎值回退 Claude；dot 为 null 时 `data-state="idle"`。旧状态点 `.cz-sidebar__dot--*` / `.cz-prail__dot--*` 与标题后的非 Claude 类型胶囊 `.cz-sidebar__engine` 已移除，跨机 / 互动 / 常驻后台标记、时间与行菜单保持不变。
- 聊天标题和会话悬停详情卡用 [SessionPortrait](../ui/tool-icons.md)，始终取对应引擎的 `idle.svg`。人物只标识引擎，不带角标、动效或空闲播报。标题左侧 24px，窄屏 22px，改名时保留。详情卡标题与状态行左侧 36px，真实状态仍由 `cz-scard__dot--*` 和文字表达，非 Claude 会话另显示「引擎」事实。已删除卡与账号卡不加人物。
- `SessionRow` 行内头像和卡片共用有效引擎。`MainApp` 把当前引擎传给 `SessionHeader`。草稿用 `draftEngine`，已有会话依次取会话引擎、摘要配置、该会话的缓存配置，最后回退 Claude。单独使用标题组件且没传引擎时，依次取 `session.engine`、`session.config?.engine` 和 Claude。标题和浮卡共用该值，悬停计时中和打开后都跟随更新。切到草稿会取消待弹的卡片，草稿改引擎时保留改名输入焦点。
- 等待后台时，侧栏头像显示紫底白沙漏，浮卡保留等待点和状态文字，标题行显示等待明细。窄屏不超过 599px 时，带返回、等待或账号切换提示的标题独占一行，分支和目录紧随其下。改名时保留布局。窄屏允许等待明细随标题一起收窄，桌面优先省略长标题。桌面显示等待时，标题行宽度不超过 640px 就用紧凑账号按钮，切换时保留「切换中」。不足 512px 时返回只留箭头，长标题至少留一字和省略号，短标题按内容占宽，等待明细可收窄，保留状态点和「等待后台」。完整等待明细保留在提示中。
- 颜色 token `--dot-error`（= --danger）、`--dot-retry`（= --warn）。
- 状态点非 null 时会话自动置顶（manager `wireStatusPins`），所以出错未处理的会话会一直留在置顶区。

- 状态点清除后，`Pins` 按最早的置顶到期时间排程，触发后清理已满 15 分钟的条目并更新侧栏。

## 踩坑
- `concurrency` 是账号并发占满，不是额度耗尽。主会话按 5/10/20/30 秒加抖动重试，尊重上游最早重试时间；同协调器同账号自动重试间隔至少 2 秒。主引擎空闲时后台委派不阻塞该类续跑，前台任务、待答、交接等仍拦截。历史 `ENGINE_UNAVAILABLE` 不猜原因、不补发。

- 新增 dot 取值时 `PinnedRail.tsx` 的 `STATUS` 是穷举 Record，漏写会类型报错；`SessionAvatar.tsx` 的 `labels`、状态到立绘/角标文件的映射（`portraits/<引擎>/<状态>.svg`、`portraits/mark/<状态>.svg` 与 running 的两张 beat 角标）和 `SessionAvatar.css` 的状态选择器、动效也要补齐，否则状态不可辨；漏文件会在取图时直接报错。
- 头像动效只在 `prefers-reduced-motion: no-preference` 下播放，按会话 id 哈希错开相位；`[data-motion="reduce"]` 下全部停掉。动画只作用在 `<img>` 的 `transform` 上（`.portrait` / `.signal` / `.beat`），不驱动 SVG 内部元素逐帧布局——SVG 内部做动画会让 Chromium 每帧重排；根 span 用 grid 叠放立绘与角标，立绘显式写 `width`/`height`，角标容器 `.corner` 保持 `grid-template: 100% / 100%` 的正方形外框（旋转时角标不会偏移），空闲不动，其余状态在静止时也靠表情和角标轮廓区分。仅 28px 的 running、unread、error 角标取消 `translate` 并相对定位右移 2px，running 下移 2px，unread 下移 1px 以免弹跳峰值贴到 34px 行下沿，error 上移 1px，其他状态和 22px 角标保留百分比偏移。

## 关键变更

- 出错停下原先只标蓝点，用户一点开就消失，未处理的出错会话无从辨认；改为由停止记录驱动、查看不清除的 error / retry 状态点。
