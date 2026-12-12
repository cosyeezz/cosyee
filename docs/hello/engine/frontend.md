---
paths:
  - web/src/ui/header/SwitchAccountDialog.tsx
  - web/src/app/MainApp.tsx
  - web/src/app/useEngineData.ts
  - web/src/app/useSessionAccount.tsx
  - web/src/ui/composer/DraftEnginePicker.tsx
  - web/src/ui/composer/DraftSetupPicker.tsx
---

## 概要

以下路径相对 web/src/app。

- 新会话底栏：桌面并排 DraftEnginePicker + WorkspaceMenu + DraftAccountPicker；窄屏（NARROW_QUERY）合成 DraftSetupPicker 一个按钮（显示「引擎 · 工作空间」），点开分主代理/工作空间/账号三段，复用 WorkspaceMenuBody、DraftAccountDialog、ENGINE_ITEMS（仓库根目录 web/src/ui/composer/DraftSetupPicker.tsx）。
- DraftEnginePicker 默认 claude。新建和草稿读 draftEngine，已有会话先读摘要 engine，再查会话配置、本地配置，最后回退 claude（MainApp.tsx:464、MainApp.tsx:1543、MainApp.tsx:3506）。
- useEngineAccounts 分别拉 Agy、Pi 账号并转换为统一列表。modelAccount 综合草稿选择、当前会话账号和默认来源（useEngineData.ts:15、MainApp.tsx:2387）。发送前检查非 Claude 草稿的账号和模型，发送时携带账号（MainApp.tsx:2711、MainApp.tsx:1938）。
- useEngineData 对非 Claude 取引擎列表，按 id 选 caps 和模型。切换账号或版本后使旧请求失效，只展示与当前账号相符的表。手动刷新才传 force（useEngineData.ts:36、MainApp.tsx:3502）。
- rewindEnabled 优先读 caps.rewind，未加载时 Agy 关闭。逐消息分支还要求引擎不是 Agy 且 caps.fork 未明确关闭。对应入口分别传开关和回调（MainApp.tsx:2389、MainApp.tsx:3358、MainApp.tsx:3477）。Ultracode 单独按 Claude 判断（MainApp.tsx:3495）。
- 换号框以目标会话确定引擎，按候选账号重新请求模型并从 engineConfigs 恢复偏好（useSessionAccount.tsx:307、useSessionAccount.tsx:331）。需要选择模型时，空表禁用确认（仓库根目录 web/src/ui/header/SwitchAccountDialog.tsx:182）。见[换号和校验](../accounts/engine.md)。

## 踩坑

- 手机端合并选择器切换引擎时面板跳动、模型名闪「选择模型」→ 新引擎账号列表（useSessionAccount draftAccounts 依赖 list）和草稿模型（changeDraftEngine 先清空、useDraftModelMemory 再补）都要隔一两帧才到 → 账号段按 draftAccountsLoading 占位，账号行与 ModelMenu 触发按钮用 web/src/ui/menus/useHeldValue.ts 短暂沿用旧显示。
- 快速换号后显示旧模型 → 异步返回顺序与选择顺序不同 → 11ddcdb5 用请求序号和账号双重校验（useEngineData.ts:41、useEngineData.ts:52）。

## 关键变更

- b4fc666c 单独限制 Agy 的消息分支，因为 fork 能力也涵盖整会话复制（MainApp.tsx:2390、仓库根目录 server/src/claude/manager.ts:5165）。
