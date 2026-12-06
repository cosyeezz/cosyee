---
paths:
  - web/src/ui/sidebar/QuotaBoard.tsx
  - web/src/ui/sidebar/quotaBoardData.ts
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountManagerRow.tsx
  - web/src/ui/sidebar/AccountManager.css
  - web/src/ui/header/ThemeButton.tsx
  - server/src/quotaPanelRoute.ts
---

## 概要

- 账户弹层（`AccountMenu`）= 只读额度看板 `QuotaBoard`：标题栏「额度 · N 分钟前更新 · 刷新」→ 按服务商分组（组标题写一次默认窗口 / 单位：Claude、Codex、Agy 为 5h，Kiro 本月，CodeBuddy 积分，DeepSeek 余额）→ 每账号两行（名字 + 套餐 + 异常标签 / 细条 + 紧凑倒计时，右侧大号**剩余**百分比；倒计时放第二行是因为侧栏弹层只有约 300px，第一行要整行让给名字），底部只有「管理账号 ›」。刷新按钮在各家列表都读回来前转圈（`AccountMenu` 的 `load` 返回 `Promise.allSettled`）。弹层里不能换号、没有模式切换和外观。
- 数据整理在 `quotaBoardData.ts`（纯函数）：剩余 = 100 − 已用（`remainingOf`），一行取剩余最少的窗口（`tightestWindow`），和组默认窗口不同时前置小标签（如 `7d`）；倒计时 `fmtCountdown`（`4h09m` / `2d03h`，在 `usage/format.ts`）。阈值：剩余 ≤20 warn、0 danger（`remainTone`）。不写「额度用完」（红色 0% 已表达）。DeepSeek 大数字位置显示金额，余额 < ¥5 标红。组内按剩余升序。「N 分钟前更新」取各家最早一次拉取时间。数据源沿用各家现有接口，不走 `/api/accounts/quota`。
- 显示名单：只显示 `showInQuota !== false` 且未停用的账号；无额度数据的账号（API Key、Pi、Codex / DeepSeek 的 API Key 账号，`hasQuotaData`）不进看板。服务端 `PersistedState.quotaPanelAccounts?: string[]`（元素 `${family}:${id}`，Claude/API/Kiro 同属 family `claude`）；字段不存在 = 全部显示，首次 `POST /api/quota-panel-account {family,id,shown}`（`quotaPanelRoute.ts`）时按当时全部账号初始化成显式列表再改，之后新增账号默认不显示。各 list builder 给 entry 填 `showInQuota`（`StateStore.isShownInQuota`）。
- 管理账号（`AccountManager` + `AccountManagerRow`，样式 `AccountManager.css`）：左侧服务商导航 + 右侧两行账号列表；窄于 720px（容器查询 `cz-am`）导航变顶部横向标签。行尾眼睛按钮 = 在额度面板显示（无额度数据时 disabled 并提示），`⋯` 菜单（Radix DropdownMenu）收纳全部操作：设为委派默认、设为 Kiro CLI 默认、编辑、重新登录、模型映射、改名、类型、切换、用作主代理、用量、停用 / 启用、移除（行内确认）。异常（没登录 / 登录失效）第二行只给一个主按钮；已停用整行变淡 + 虚线「已停用」；点行展开详情（到期、映射说明、各窗口额度；详情沿用各家额度组件显示**已用**，顶部标「以下为各窗口已用」）。组标题「N 个 · M 个在额度面板」不计停用账号；没有账号的服务商显示「还没有 … 账号」。组级：添加、清理重复、组模型映射、kiro.rs / Kiro CLI 引擎状态（API 组）。
- 外观（跟随系统 / 浅色 / 深色）在顶栏工具箱右侧 `ThemeButton`，图标随选择（半圆 / 太阳 / 月亮），复用 `core/theme.ts` 的 `setThemePref`；旧 `ThemeSwitch` 已删。
- 按钮、标签一律用组件库 `Button` / `IconButton` / `Badge`，样式只补状态修饰（spec lint 会拦自造 `*-btn` / `*-badge` / `*-tag` 类）；颜色变量用 `color-mix(var(--text) …)` 混出，不写死 rgb。
