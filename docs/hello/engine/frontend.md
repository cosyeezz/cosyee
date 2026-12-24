---
paths:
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
- 拒发恢复接口 `ComposerHandle.restoreRejectedText(sessionId, text)` 仅向当前可编辑会话追加原文并保存草稿，不抢焦点。调用方按会话和消息 ID 匹配明确拒发，成功后消费一次；切会话、输入法组合中或禁用时返回 false，需保留待恢复记录。不能把投递未确认当作拒发。
- 拒发原文由 `rejectedSends.ts` 按会话和消息 ID 暂存（最多 100 条），`dispatchSend` 发出前记下输入框原文，语音和界面代发的文字不记。收到同编号的 `cosyee_user`（含订阅补发）或撤回成功即释放；只有 `send.rejected` 才写回，写不进去就留到重渲染或输入法组合结束后重试。通用 error、断线、投递未确认、接收后执行失败都不恢复。`retryNew` 表示会话还没开始，前端把它退回草稿，下次仍按新会话发送并保留所选账号（MainApp.tsx）。服务端由 Manager 的 `rejectSend` 发出，只发给原连接，不带原文；消息仍在队列、已被引擎登记或排空中时不发（server/src/claude/manager.ts）。
- `useEngineData` 在展开模型菜单或草稿首次发送时按目标引擎、账号加载，复用同一身份下匹配 `modelKey` 的缓存和在途请求。`engineModels` 用 `undefined` 表示没有目录，成功返回 `[]` 表示已加载为空并覆盖旧表。请求失败保留同目标、同版本的旧表，无旧表则仍无目录。切换账号、身份或版本后旧回包不能覆盖新选择。Codex 保留实际档位与 defaultEffort，Pi 保留服务端顺序与全部字段（efforts、defaultEffort、effortDescriptions、unsupportedEfforts，off→none；efforts 缺失/空数组不补固定四档），Agy 仍四档。Pi 模型菜单 / 思考强度下拉按服务端顺序列出可用档位，defaultEffort 标「默认」，unsupportedEfforts 置灰并带原因（effortDescriptions 或「当前引擎暂不支持此档位」）；空模型表禁用确认。手动刷新才传 force（useEngineData.ts、MainApp.tsx）。
- rewindEnabled 优先读 caps.rewind，未加载时 Agy 关闭。逐消息分支还要求引擎不是 Agy 且 caps.fork 未明确关闭。对应入口分别传开关和回调（MainApp.tsx）。Ultracode 单独按 Claude 判断。
- 换号框以目标会话确定引擎，初开和切号不预取模型，展开下拉才查所选账号，从 engineConfigs 恢复偏好。`useSessionAccount` 的 `needModels` 缓存成功的空表，不缓存失败。非 Claude 需要模型时，目录未知且有加载回调可只换账号；无回调或已确认空表则禁止提交（`SwitchAccountDialog` 的 `modelBlocked`、`confirm`）。Codex 空默认 `'default'`，按模型实际档位收敛（`engineEmptyDefaults`）。见[换号和校验](../accounts/engine.md)。
- Codex 新草稿 effort 默认 `'default'`；草稿/换号/交接框按模型实际档位收敛，未知或加载中保持、不支持回默认、支持保留（`useDraftModelMemory`、`fitCodexEffort`）；已有会话不支持强度时回默认并同步配置（MainApp.tsx）。主会话菜单只列实际档位 + 默认项（备注真实默认），persistent 最后提示「适合长时间任务」，无推荐（modelMenuItems.ts）。

### 功能开关与新引擎接入

以下路径相对 web/src。

- `core/features.ts` 读写 `/api/features` 的 engineV2、usageV2、observability。`saved` 是已保存设置，`active` 是当前进程实际状态，`locked` 由环境变量固定。404 或格式不对时整节隐藏。开关在上下文面板「全局设置」的「新功能」（`ui/features/FeatureSection.tsx`），改后只提示手动重启。
- 新引擎运行位置取 `engineV2.placement`（`saved`、`active`，值为 `direct` 或 `wsl2`），新引擎已保存开启或正在生效时才显示。旧服务端没有这一项或格式不对时只隐藏位置选择。切换时连同 `enabled` 一起 PUT，普通开关不带 `placement`。`locked` 时显示实际生效的位置并禁用。选虚拟机不弹确认，限制直接列在选项下方。
- 新引擎总闸是 `features.engineV2.active`。关闭时不发 `/api/engines*`、`/api/engine/sessions*` 请求，相关 prop 全为 undefined。
- `engine/queries.ts` 的 `useEngineCatalog` 给两个草稿选择器、交接框和账号 hook 提供可用性与原因。请求须带 `v=2`，不带时服务端返回旧格式；旧服务端不认这个参数，也会返回旧格式，按没有目录处理。目录外的引擎保持可选，当前选中不可用时只说明原因，不改选。
- `EngineResources` 默认清单只传所选引擎和 `defaultCwd`，不沿用会话或活跃账号；无工作空间不请求。默认只读，不查策略；仅已支持策略写入的宿主传 `defaultPolicyWritable` 保留原保存入口。服务端校验工作空间并解析明确配置的默认账号，清单能读不代表策略能写。
- 已有会话读取 `EngineSessionView`：`EngineSessionPanel` 显示出口与能力，传入的 `refreshKey` 变化时仅重查可见的 MCP 列表并取消旧请求，旧列表保留到新结果返回。`refreshKey` 由 `engine/useMcpRefreshKey.ts` 生成，只随运行状态、MCP 状态、配置保存或手动刷新变化，打开会话时的自动采集不触发；服务端不设 `toolsManaged=false`，`EngineResources` 正式界面走不到。会话 404 时隐藏并走旧通道。带会话的工具、Skill、MCP 查询返回 `SESSION_CLOSED`（未登记与已结束共用）时显示中性说明和「刷新」，其他错误写明读取的是哪一项（`engine/LoadFailure.tsx`）。
- 改模型、强度等走 `engine/useSessionConfigure.ts` 的 PATCH，不与 socket 双发。服务端确认后按引擎 `revision` 序号保护写回会话配置并广播 `session.config`（不触发二次下发、被拒字段不写回）。请求按序提交，404 退回旧通道。提交失败才把界面退回已确认的值，全部成功时不回写，避免盖掉服务端推送。期间改的其他配置排在其后走旧通道，只带已确认的模型、强度和这次自己的改动。
- 预览：`?dev=features&view=<panel|capabilities|usage|health>&case=<normal|empty|loading|error|off>`，`view=panel` 可加 `&placement=wsl2`、`&resources=<closed|error>`。

## 踩坑

- Codex / Pi 新草稿第一次回车不发送 → 列表在这时才开始加载，加载完没有续发 → `useSendWhenReady` 在 `useDraftModelMemory` 选好模型后自动补发。
- 等待发送时改了字，提示已取消却仍发出 → 只清 state，模型刚就绪时旧 effect 会先于重新渲染执行 → 取消时同步把这次等待记为已处理（`useSendWhenReady` 的 `handled`）。
- 首次打开自动进入会话后显示「选择模型」、回车报「model 不合法」且文字丢失 → 启动 effect 里 `selectSession` 恢复了配置，新的 `sel` 提交前 `useDraftModelMemory` 仍按未选会话清空模型（同一轮靠后的 effect，或账号快照触发的同步渲染）→ `selecting` 标记到 `sel` 提交才清除，草稿记忆经 `superseded` 判断后跳过；只写 `selRef` 不够，同步渲染会把它重置；已有会话模型为空时 `beforeSend` 拦下并保留文字（服务端拒绝时输入框已清空，不会恢复）。
- 模型名 g、p 下半截被切掉 → 按钮行高为 1，文字又设了溢出隐藏 → 文字单独设行高（ModelMenu.css）。
- Codex 强度自动修正在提交失败后反复提交 → 退回旧值又触发修正 → 同一会话、模型、强度组合只试一次（MainApp.tsx 的 `fittedRef`）。

- 手机端合并选择器切换引擎时面板跳动、模型名闪「选择模型」→ 新引擎账号列表（useSessionAccount draftAccounts 依赖 list）和草稿模型（changeDraftEngine 先清空、useDraftModelMemory 再补）都要隔一两帧才到 → 账号段按 draftAccountsLoading 占位，账号行与 ModelMenu 触发按钮用 web/src/ui/menus/useHeldValue.ts 短暂沿用旧显示。
- 快速换号后显示旧模型 → 异步返回顺序与选择顺序不同 → 11ddcdb5 按账号隔离请求；现在 `useEngineData` 只接收 `pending.current` 仍指向的请求结果。

## 关键变更

- b4fc666c 单独限制 Agy 的消息分支，因为 fork 能力也涵盖整会话复制（MainApp.tsx、server/src/claude/manager.ts）。
