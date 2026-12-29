---
paths:
  - shared/src/protocol.ts
  - web/src/ui/header/HandoffDialog.tsx
  - web/src/ui/header/SwitchAccountDialog.tsx
  - web/src/app/MainApp.tsx
  - web/src/app/useEngineData.ts
  - web/src/app/useDraftModelMemory.ts
  - web/src/core/effort.ts
  - web/src/ui/menus/modelMenuItems.ts
  - web/src/ui/header/modelPick.ts
  - shared/src/models.ts
  - web/src/app/useSessionAccount.tsx
  - web/src/ui/composer/Composer.tsx
  - web/src/ui/composer/DraftEnginePicker.tsx
  - web/src/ui/composer/DraftSetupPicker.tsx
  - web/src/core/features.ts
  - web/src/ui/features/FeatureSection.tsx
  - web/src/engine/
  - web/src/dev/features.tsx
---

## 概要

以下路径相对 web/src/app。

- 新会话底栏：工作空间路径已在顶栏标题下方展示，底栏不再重复显示工作空间名称——桌面并排 DraftEnginePicker + WorkspaceMenu（仅保留文件夹图标与展开箭头）+ DraftAccountPicker；窄屏（NARROW_QUERY）合成 DraftSetupPicker 一个按钮（收起态仅显示引擎名与箭头），点开分工作空间/主代理/账号三段，复用 WorkspaceMenuBody、DraftAccountDialog、ENGINE_ITEMS（仓库根目录 web/src/ui/composer/DraftSetupPicker.tsx）。右侧权限模式按钮 ModeMenu 采用 18px 图标与额度圆环 UsageMeter（18px SVG 内 15px 环）对齐，窄屏下隐藏「自动 / 计划」文字仅保留 28×24 图标按钮（仓库根目录 web/src/ui/menus/ModeMenu.tsx、ModeMenu.css）；额度圆环通过 loadUsage 传入当前引擎与所选账号实时联动（MainApp.tsx）。
- DraftEnginePicker / DraftSetupPicker 共用 changeDraftEngine 与 pickDraftAccount，记住上次选择的主代理类型与各类型独立账号（`lastDraftEngine` / `lastDraftAccounts` 存服务端 `state.json`，经 `/api/bootstrap` 下发、`POST /api/draft-prefs` 保存，Claude 账号仍走 `POST /api/sessions/:id/draft-account` 并与 `lastDraftAccount` 同步）。刷新、重新打开新建会话或切换主代理类型时按 `rememberedDraftEngine` / `rememberedDraftAccountForEngine` + `draftPreselect` 恢复，草稿预选与已有会话的绑定分开处理，已有绑定失效不能改用活动账号（useDraftModelMemory.ts、MainApp.tsx）。已有会话先读摘要 engine，再查会话配置、本地配置，最后回退 claude。
- `useEngineAccountLists` 读取[共享账号快照](../accounts/account-snapshot.md)，区分停用、登录未知和未登录。发送前检查非 Claude 草稿的账号和模型，发送时携带账号（MainApp.tsx）。模型列表还没加载时，`useSendWhenReady` 记下这次发送，触发加载，模型就绪后自动发出一次。等待中改了文字、切换会话 / 引擎 / 账号、加载失败、模型与界面显示的不同，都取消发送，保留文字并提示。
- `dispatchSend` 把需恢复的原文交给 `rejectedSends.ts`，按会话和消息 ID 暂存。收到同编号的 `cosyee_user`（含订阅补发）、`send.settled` 或撤回成功即释放；只有 `send.rejected` 才经 `draftWrites.restore` 写回所属草稿。配置等待期间尚未发出的文字留在编辑器，已取出的原文按所属会话追加。通用 error、断线、投递未确认、接收后执行失败都不恢复。`retryNew` 表示会话还没开始，前端把它退回草稿，下次仍按新会话发送并保留所选账号（MainApp.tsx）。服务端由 Manager 的 `rejectSend` 发出，只发给原连接，不带原文；消息仍在队列、已被引擎登记或排空中时不发（server/src/claude/manager.ts）。 退回草稿的会话会因停止提示留在置顶区，摘要带 `draft: true`（sessions.ts `placeholder`）；刷新恢复和点侧栏时 `selectSession` 按草稿打开，不读历史，配置和账号用服务端记下的。
- `useEngineData` 在展开模型菜单或草稿首次发送时按目标引擎、账号加载，复用同一身份下匹配 `modelKey` 的缓存和在途请求。`engineModels` 用 `undefined` 表示没有目录，成功返回 `[]` 表示已加载为空并覆盖旧表。请求失败保留同目标、同版本的旧表，无旧表则仍无目录。切换账号、身份或版本后旧回包不能覆盖新选择。Codex 保留实际档位与 defaultEffort，Pi 保留服务端顺序与全部字段（efforts、defaultEffort、effortDescriptions、unsupportedEfforts，off→none；efforts 缺失/空数组不补固定四档），Agy 仍四档。Pi 模型菜单 / 思考强度下拉按服务端顺序列出可用档位，defaultEffort 标「默认」，unsupportedEfforts 置灰并带原因（effortDescriptions 或「当前引擎暂不支持此档位」）；空模型表禁用确认。手动刷新才传 force（useEngineData.ts、MainApp.tsx）。
- rewindEnabled 优先读 caps.rewind，未加载时 Agy 关闭。逐消息分支还要求引擎不是 Agy 且 caps.fork 未明确关闭。对应入口分别传开关和回调（MainApp.tsx）。Ultracode 单独按 Claude 判断。
- 换号框以目标会话确定引擎，初开和切号不预取模型，展开下拉才查所选账号，从 engineConfigs 恢复偏好。`useSessionAccount` 的 `needModels` 缓存成功的空表，不缓存失败。非 Claude 需要模型时，目录未知且有加载回调可只换账号；无回调或已确认空表则禁止提交（`SwitchAccountDialog` 的 `modelBlocked`、`confirm`）。Codex 空默认 `'default'`，按模型实际档位收敛（`engineEmptyDefaults`）。见[换号和校验](../accounts/engine.md)。
- 主会话读 `shared/src/protocol.ts` 的 `MAIN_ENGINES[engine].model`。`core/effort.ts` 的 `catalogLevels`、`fitMainEffort`、`mainEffortOptions` 统一目录、草稿、换号、交接与菜单。Claude 有账号映射和内置回退；Agy 即使缺目录也不提供 max。Pi 未声明档位时保留合法且未禁用的原值，已声明但滤掉非法、禁用项后无可用档位时只接受 none（即使禁用列表含 none），none 不是默认占位；不符合服务端语法的档位保留原名并置灰。CodeBuddy、DSH 保留模型声明的安全自定义档位；Kiro 只用 default，不显示强度。
- Codex 的 `defaultMainEffort` 返回 medium，不用于修复缺 effort 的已存配置（`workspaces.ts` 读取时丢弃该条）。新草稿默认 `'default'`；能力未知或加载中保持、不支持回默认、支持保留。已有会话不支持强度时回默认并同步配置（MainApp.tsx）。菜单只列实际档位 + 默认项（备注真实默认），persistent 最后提示「适合长时间任务」，无推荐（modelMenuItems.ts）。

### 运行设置与引擎接入

以下路径相对 web/src。

- `core/features.ts` 和 `ui/features/FeatureSection.tsx` 只读写 `/api/features` 的 `observability`。账号管理中新建 Claude、API、Kiro、Agy 可选本机或虚拟机；重登沿用账号位置。未选位置的普通目录通过 `/api/account-place` 确认本机。
- 引擎始终启用，正常请求 `/api/engines*`、`/api/engine/sessions*`。
- `engine/queries.ts` 的 `useEngineCatalog` 给两个草稿选择器、交接框和账号 hook 提供可用性与原因。请求须带 `v=2`，不带时服务端返回旧格式；旧服务端不认这个参数，也会返回旧格式，按没有目录处理。目录外的引擎保持可选，当前选中不可用时只说明原因，不改选。
- `EngineResources` 默认清单只传所选引擎和 `defaultCwd`，不沿用会话或活跃账号；无工作空间不请求。默认只读，不查策略；仅已支持策略写入的宿主传 `defaultPolicyWritable` 保留原保存入口。服务端校验工作空间并解析明确配置的默认账号，清单能读不代表策略能写。
- 已有会话读取 `EngineSessionView`：`EngineSessionPanel` 显示出口与能力，传入的 `refreshKey` 变化时仅重查可见的 MCP 列表并取消旧请求，旧列表保留到新结果返回。`refreshKey` 由 `engine/useMcpRefreshKey.ts` 生成，只随运行状态、MCP 状态、配置保存或手动刷新变化，打开会话时的自动采集不触发；服务端不设 `toolsManaged=false`，`EngineResources` 正式界面走不到。会话 404 时隐藏并走旧通道。带会话的工具、Skill、MCP 查询返回 `SESSION_CLOSED`（未登记与已结束共用）时显示中性说明和「刷新」，其他错误写明读取的是哪一项（`engine/LoadFailure.tsx`）。
- 升级提示：移除公开的 `POST /api/engine/sessions/:id/invoke`；计划、回退、分叉、压缩等仍使用各自正式入口。内部引擎能力不变。
- 模型、强度、权限、ultracode 和单会话工具策略走 `PATCH /api/sessions/:id/config`。目录、发送和恢复共用服务端有效配置，依次取已存配置、历史模型与引擎或账号默认值，网页不从历史字段猜模型。单会话工具可附项目目录，省略时使用会话登记目录。同一会话串行提交，推送和回执共用版本，按字段回退失败项，404 也不转发到 WebSocket。草稿等待模型目录就绪后只提交一次。输入框、通话、浏览器继续、立即发送和计划或意图执行均等待配置确认，失败保留原文。升级提示：已移除 WS config 和引擎会话 PATCH；仅新建首条可带配置，旧页面向已有会话发送会被拒绝，请刷新。
- `engine/useSessionConfigure.ts` 按会话比较 `revision`。换号等 `session.config` 推送替换已确认值，旧请求失败不回滚推送，迟到的低版本回执不能覆盖它。队列清空后同步会话行与缓存，只更新仍选中该会话的输入框。连续成功的设置按字段合并提示，只保留与推送确认值一致的实际值与生效时机；后项失败优先提示错误。只有输入框提交才认领匿名草稿，连续提交沿用首条认领的会话编号，后续消息不再携带配置。通话首句保留拒发恢复原文，但不接管匿名输入框的在途文件或听写。
- 计划换号批准从点击起跟踪会话选择和同会话配置队列（含独立提交的工具设置），即使队列已清空也保留本次等待期间的失败，换号后复验；切走再切回或配置失败都不自动批准。输入框等待配置时若正文、引用（含来源与回复）或计划/意图目标改变，保留编辑，需重新发送。
- 预览：`?dev=features&view=<panel|capabilities|usage|health>&case=<normal|empty|loading|error|off>`，`view=panel` 可加 `&placement=wsl2`、`&resources=<closed|error>`。

## 踩坑

- Codex / Pi 新草稿第一次回车不发送 → 列表在这时才开始加载，加载完没有续发 → `useSendWhenReady` 在 `useDraftModelMemory` 选好模型后自动补发。
- 等待发送时改了字，提示已取消却仍发出 → 只清 state，模型刚就绪时旧 effect 会先于重新渲染执行 → 取消时同步把这次等待记为已处理（`useSendWhenReady` 的 `handled`）。
- 首次打开自动进入会话后显示「选择模型」、回车报「model 不合法」且文字丢失 → 启动 effect 里 `selectSession` 恢复了配置，新的 `sel` 提交前 `useDraftModelMemory` 仍按未选会话清空模型（同一轮靠后的 effect，或账号快照触发的同步渲染）→ `selecting` 标记到 `sel` 提交才清除，草稿记忆经 `superseded` 判断后跳过；`useCommittedState` 同步更新选择和配置引用；已有会话模型为空时 `beforeSend` 拦下并保留文字。
- 模型名 g、p 下半截被切掉 → 按钮行高为 1，文字又设了溢出隐藏 → 文字单独设行高（ModelMenu.css）。
- Codex 强度自动修正在提交失败后反复提交 → 退回旧值又触发修正 → 同一会话、模型、强度组合只试一次（MainApp.tsx 的 `fittedRef`）。

- 手机端合并选择器切换引擎时面板跳动、模型名闪「选择模型」→ 新引擎账号列表（useSessionAccount draftAccounts 依赖 list）和草稿模型（changeDraftEngine 先清空、useDraftModelMemory 再补）都要隔一两帧才到 → 账号段按 draftAccountsLoading 占位，账号行与 ModelMenu 触发按钮用 web/src/ui/menus/useHeldValue.ts 短暂沿用旧显示。
- 快速换号后显示旧模型 → 异步返回顺序与选择顺序不同 → 11ddcdb5 按账号隔离请求；现在 `useEngineData` 只接收 `pending.current` 仍指向的请求结果。

## 关键变更

- b4fc666c 单独限制 Agy 的消息分支，因为 fork 能力也涵盖整会话复制（MainApp.tsx、server/src/claude/manager.ts）。
