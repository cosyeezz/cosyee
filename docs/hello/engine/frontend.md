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
  - web/src/ui/composer/DraftEnginePicker.tsx
  - web/src/ui/composer/DraftSetupPicker.tsx
---

## 概要

以下路径相对 web/src/app。

- 新会话底栏：工作空间路径已在顶栏标题下方展示，底栏不再重复显示工作空间名称——桌面并排 DraftEnginePicker + WorkspaceMenu（仅保留文件夹图标与展开箭头）+ DraftAccountPicker；窄屏（NARROW_QUERY）合成 DraftSetupPicker 一个按钮（收起态仅显示引擎名与箭头），点开分工作空间/主代理/账号三段，复用 WorkspaceMenuBody、DraftAccountDialog、ENGINE_ITEMS（仓库根目录 web/src/ui/composer/DraftSetupPicker.tsx）。右侧权限模式按钮 ModeMenu 采用 18px 图标与额度圆环 UsageMeter（18px SVG 内 15px 环）对齐，窄屏下隐藏「自动 / 计划」文字仅保留 28×24 图标按钮（仓库根目录 web/src/ui/menus/ModeMenu.tsx、ModeMenu.css）；额度圆环通过 loadUsage 传入当前引擎与所选账号实时联动（MainApp.tsx）。
- DraftEnginePicker / DraftSetupPicker 共用 changeDraftEngine 与 pickDraftAccount，记住上次选择的主代理类型与各类型独立账号（`lastDraftEngine` / `lastDraftAccounts` 存服务端 `state.json`，经 `/api/bootstrap` 下发、`POST /api/draft-prefs` 保存，Claude 账号仍走 `POST /api/sessions/:id/draft-account` 并与 `lastDraftAccount` 同步）。刷新、重新打开新建会话或切换主代理类型时按 `rememberedDraftEngine` / `rememberedDraftAccountForEngine` + `draftPreselect` 恢复，草稿预选与已有会话的绑定分开处理，已有绑定失效不能改用活动账号（useDraftModelMemory.ts、MainApp.tsx）。已有会话先读摘要 engine，再查会话配置、本地配置，最后回退 claude。
- `useEngineAccountLists` 读取[共享账号快照](../accounts/account-snapshot.md)，区分停用、登录未知和未登录。发送前检查非 Claude 草稿的账号和模型，发送时携带账号（MainApp.tsx）。
- `useEngineData` 在展开模型菜单时按目标引擎、账号加载，复用同一身份下匹配 `modelKey` 的缓存和在途请求。`engineModels` 用 `undefined` 表示没有目录，成功返回 `[]` 表示已加载为空并覆盖旧表。请求失败保留同目标、同版本的旧表，无旧表则仍无目录。切换账号、身份或版本后旧回包不能覆盖新选择。Codex 保留实际档位与 defaultEffort，Pi 保留服务端顺序与全部字段（efforts、defaultEffort、effortDescriptions、unsupportedEfforts，off→none；efforts 缺失/空数组不补固定四档），Agy 仍四档。Pi 模型菜单 / 思考强度下拉按服务端顺序列出可用档位，defaultEffort 标「默认」，unsupportedEfforts 置灰并带原因（effortDescriptions 或「当前引擎暂不支持此档位」）；空模型表禁用确认。手动刷新才传 force（useEngineData.ts、MainApp.tsx）。
- rewindEnabled 优先读 caps.rewind，未加载时 Agy 关闭。逐消息分支还要求引擎不是 Agy 且 caps.fork 未明确关闭。对应入口分别传开关和回调（MainApp.tsx）。Ultracode 单独按 Claude 判断。
- 换号框以目标会话确定引擎，初开和切号不预取模型，展开下拉才查所选账号，从 engineConfigs 恢复偏好。`useSessionAccount` 的 `needModels` 缓存成功的空表，不缓存失败。非 Claude 需要模型时，目录未知且有加载回调可只换账号；无回调或已确认空表则禁止提交（`SwitchAccountDialog` 的 `modelBlocked`、`confirm`）。Codex 空默认 `'default'`，按模型实际档位收敛（`engineEmptyDefaults`）。见[换号和校验](../accounts/engine.md)。
- Codex 新草稿 effort 默认 `'default'`；草稿/换号/交接框按模型实际档位收敛，未知或加载中保持、不支持回默认、支持保留（`useDraftModelMemory`、`fitCodexEffort`）；已有会话不支持强度时回默认并同步配置（MainApp.tsx）。主会话菜单只列实际档位 + 默认项（备注真实默认），persistent 最后提示「适合长时间任务」，无推荐（modelMenuItems.ts）。

## 踩坑

- 手机端合并选择器切换引擎时面板跳动、模型名闪「选择模型」→ 新引擎账号列表（useSessionAccount draftAccounts 依赖 list）和草稿模型（changeDraftEngine 先清空、useDraftModelMemory 再补）都要隔一两帧才到 → 账号段按 draftAccountsLoading 占位，账号行与 ModelMenu 触发按钮用 web/src/ui/menus/useHeldValue.ts 短暂沿用旧显示。
- 快速换号后显示旧模型 → 异步返回顺序与选择顺序不同 → 11ddcdb5 按账号隔离请求；现在 `useEngineData` 只接收 `pending.current` 仍指向的请求结果。

## 关键变更

- b4fc666c 单独限制 Agy 的消息分支，因为 fork 能力也涵盖整会话复制（MainApp.tsx、server/src/claude/manager.ts）。
