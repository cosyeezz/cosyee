---
paths:
  - web/src/ui/sidebar/QuotaBoard.tsx
  - web/src/ui/sidebar/quotaBoardData.ts
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountManagerRow.tsx
  - web/src/ui/sidebar/AccountManager.css
  - web/src/ui/designSystem/DesignPopover.tsx
  - server/src/quotaPanelRoute.ts
  - server/src/accountMaxRunsRoute.ts
---

## 概要

- 账户弹层（`AccountMenu`）= 只读额度看板 `QuotaBoard`：标题栏「额度 · N 分钟前更新 · 刷新」→ 按服务商分组（组标题右侧写一次口径：「剩余」，DeepSeek「余额」）→ 每账号第一行名字 + 套餐 + 异常标签，下面每个窗口一条「短名 · 细条 · 紧凑倒计时 · **剩余**百分比」（Claude / Codex 取 5h + 7d 两条，Claude 模型专属周额度不进看板；Antigravity 只看 Gemini 组的 5h + 7d；Kiro 本月、CodeBuddy 积分各一条）；读取中 / 失败 / DeepSeek 金额仍是「细条 + 右侧大号数字」。侧栏弹层只有约 300px，名字独占第一行，底部只有「管理账号 ›」。刷新按钮在各家列表都读回来前转圈（`AccountMenu` 的 `load` 返回 `Promise.allSettled`）。弹层里不能换号、没有模式切换和外观。
- 数据整理在 `quotaBoardData.ts`（纯函数）：剩余 = 100 − 已用（`remainingOf`），每个窗口一条 `BoardLine`（`sessionAndWeek` / `agyBoardWindows` 挑窗口），`row.left` 取各条最小剩余用于排序；倒计时 `fmtCountdown`（`4h09m` / `2d03h`，在 `usage/format.ts`）。阈值：剩余 ≤20 warn、0 danger（`remainTone`）。不写「额度用完」（红色 0% 已表达）。DeepSeek 大数字位置显示金额，余额 < ¥5 标红。组内按剩余升序。「N 分钟前更新」取各家最早一次拉取时间。数据源沿用各家现有接口，不走 `/api/accounts/quota`。
- 显示名单：只显示 `showInQuota !== false` 且未停用的账号；无额度数据的账号（API Key、Pi、Codex / DeepSeek 的 API Key 账号，`hasQuotaData`）不进看板。服务端 `PersistedState.quotaPanelAccounts?: string[]`（元素 `${family}:${id}`，Claude/API/Kiro 同属 family `claude`）；字段不存在 = 全部显示，首次 `POST /api/quota-panel-account {family,id,shown}`（`quotaPanelRoute.ts`）时按当时全部账号初始化成显式列表再改，之后新增账号默认不显示。各 list builder 给 entry 填 `showInQuota`（`StateStore.isShownInQuota`）。
- 管理账号（`AccountManager` + `AccountManagerRow`，样式 `AccountManager.css`）：左侧服务商导航 + 右侧两行账号列表；窄于 720px（容器查询 `cz-am`）导航变顶部横向标签。行尾眼睛按钮 = 在额度面板显示（无额度数据时 disabled 并提示），`⋯` 菜单（Radix DropdownMenu）收纳全部操作：设为委派默认、设为 Kiro CLI 默认、测试连通性 / 重置探测（Antigravity）、编辑、重新登录、模型映射、改名、类型、切换（仅非 Claude 族，且仅非当前、未停用、已登录的行显示；Claude 行没有）、用作主代理、同时运行上限、用量、续期（Claude 订阅专属，调 `onRelogin` 重新授权以延长登录有效期，正常 / 临期 / 失效 / 停用态均显示）、停用 / 启用、移除（一直可用，不再因默认账号 / 当前账号 / 执行中而禁用）。点「移除」先查 `GET /api/account-usage?family=&id=`，行内确认 `RemoveConfirm` 列出当前占用（执行中会话/委派、绑定会话、是否新会话默认/当前账号及移除后的回落账号、委派默认），有执行中任务时主按钮为「停止并移除」并带 `force: true` 先停掉任务再移除；移除本机 `default` 账号只记入 `PersistedState.hiddenLocalAccounts`（按本机登录身份标识隐藏，不动 `~/.claude` / `~/.codex` 凭据，token 刷新不复现，本机切到另一账号后自动重现）。Claude 订阅与 Codex 仅在本机已登录 / 有 auth 文件且未隐藏时才插入 `default` 行，不再无条件显示占位行。异常（没登录 / 登录失效）第二行只给一个主按钮；已停用整行变淡 + 虚线「已停用」；行默认展开详情（到期、映射说明、各窗口额度；展开时行头不再显示汇总细条 / 大号剩余 / 倒计时，点行收起后才显示汇总；收起状态存在 `closedRows`）。各窗口行（`AccountQuota.tsx` 的 `QuotaLines`，悬浮详情卡共用）按**剩余**口径：进度条为剩余，数字前小字「剩余」，Kiro 这类给了用量值的写「已用 x / y」。`⋯` 菜单每项都带图标（停用 pause / 启用 play 等），文字对齐。组标题「N 个 · M 个在额度面板」不计停用账号；没有账号的服务商显示「还没有 … 账号」。组级：添加、清理重复、组模型映射（API / Kiro 组）、kiro.rs / Kiro CLI 引擎状态（Kiro 组）。
- 「同时运行上限」子菜单可选 1/2/3/4/6/8/12/16/24。改值时只发一次 `POST /api/account-max-runs`，选「12（默认）」传 `maxRuns: null`。保存后重读对应服务商列表，重开菜单勾选当前值，非默认值在副标题显示「并发 N」。Radix 把子菜单单独挂到 Portal，`RowMenu` 将 `contentRef` 和 `subContentRef` 一起传给 `useDismiss`，避免 `mousedown` 被当成外点，在 `click` 保存前关闭菜单。
- 外观（跟随系统 / 白天 / 黑夜）与主题包在设计系统面板的浮层里（`web/src/ui/designSystem/DesignPopover.tsx` 的 `AppearanceSection`），不在账户弹层；复用 `core/theme.ts` 的 `setThemePref`。旧 `ThemeButton` / `ThemeSwitch` 已删。
- 按钮、标签一律用组件库 `Button` / `IconButton` / `Badge`，样式只补状态修饰（spec lint 会拦自造 `*-btn` / `*-badge` / `*-tag` 类）；颜色变量用 `color-mix(var(--text) …)` 混出，不写死 rgb。
